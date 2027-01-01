import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ANON_TOOLS, isAuthRequiredMessage, TOOLS } from "../api/mcp.js";
import { normalizeToolName } from "../lib/tools.js";

const ANON_CANONICAL_NAMES = [
  "hemmabo_search_properties",
  "hemmabo_check_availability",
  "hemmabo_check_host_readiness",
  "hemmabo_get_host_onboarding_link",
  "vrp_verify_node",
  "vrp_get_verified_stay_offer",
] as const;

const ANON_ALIASES = [
  "search.properties",
  "search.availability",
  // Names before the 6.0.0 rename (ADR 0001 amendment 2026-10-11)
  "hemmabo_search_availability",
  "hemmabo_host_readiness_check",
  "hemmabo_host_onboarding_link",
  "verify_vacation_rental_node",
  "get_verified_stay_offer",
] as const;

// The booking tools removed from the platform connector (ADR 0019), canonical
// and legacy dotted. They are unknown names now and must fail closed.
const REMOVED_TOOL_NAMES = [
  "hemmabo_booking_quote",
  "hemmabo_booking_create",
  "hemmabo_booking_negotiate",
  "hemmabo_booking_checkout",
  "hemmabo_booking_cancel",
  "hemmabo_booking_reschedule",
  "hemmabo_booking_status",
  "booking.quote",
  "booking.create",
  "booking.negotiate",
  "booking.checkout",
  "booking.cancel",
  "booking.reschedule",
  "booking.status",
] as const;

describe("anonymous tool allowlist contract", () => {
  it("ANON_TOOLS contains exactly the 6 canonical names plus 7 aliases", () => {
    assert.equal(ANON_TOOLS.size, 13);
    for (const n of [...ANON_CANONICAL_NAMES, ...ANON_ALIASES]) {
      assert.ok(ANON_TOOLS.has(n), `expected ANON_TOOLS to contain ${n}`);
    }
  });

  it("every alias resolves to a canonical tool and is never listed in tools/list", () => {
    const listed = TOOLS.map((t) => t.name);
    for (const alias of ANON_ALIASES) {
      const canonical = normalizeToolName(alias);
      assert.ok((ANON_CANONICAL_NAMES as readonly string[]).includes(canonical), `${alias} must resolve to a canonical tool, got ${canonical}`);
      assert.ok(!listed.includes(alias), `${alias} must not be listed in tools/list`);
    }
  });

  // Every anonymous tool is read-only, with one named exception:
  // vrp_get_verified_stay_offer. Since hemmabo-smart-stays #4039 the host node
  // may store a copy of the signed price until the offer expires, so it is not
  // read-only. It stays anonymous: the host's own offer endpoint that stores
  // the copy is itself a public GET, so a token here would protect nothing.
  // It books nothing and moves no money, and it must stay non-destructive.
  // Any other anonymous tool that stops being read-only fails here.
  const ANON_NOT_READ_ONLY = new Set<string>(["vrp_get_verified_stay_offer"]);

  it("every anon canonical tool is read-only, except the named offer tool, and none is destructive", () => {
    for (const name of ANON_CANONICAL_NAMES) {
      const tool = TOOLS.find((t) => t.name === name);
      assert.ok(tool, `tool ${name} not found in TOOLS`);
      assert.equal(tool!.annotations?.readOnlyHint, !ANON_NOT_READ_ONLY.has(name), `tool ${name} readOnlyHint`);
      assert.equal(tool!.annotations?.destructiveHint, false, `tool ${name} must have destructiveHint:false`);
    }
    for (const name of ANON_NOT_READ_ONLY) {
      assert.ok((ANON_CANONICAL_NAMES as readonly string[]).includes(name), `${name} must be a canonical anon tool`);
    }
  });

  it("no removed booking tool name is in ANON_TOOLS", () => {
    for (const name of REMOVED_TOOL_NAMES) {
      assert.ok(!ANON_TOOLS.has(name), `${name} must NOT be anonymous`);
    }
  });
});

describe("isAuthRequiredMessage decision function", () => {
  it("returns false for initialize/tools/list/prompts/ping", () => {
    assert.equal(isAuthRequiredMessage({ jsonrpc: "2.0", id: 1, method: "initialize" }), false);
    assert.equal(isAuthRequiredMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }), false);
    assert.equal(isAuthRequiredMessage({ jsonrpc: "2.0", id: 1, method: "prompts/list" }), false);
    assert.equal(isAuthRequiredMessage({ jsonrpc: "2.0", id: 1, method: "prompts/get" }), false);
    assert.equal(isAuthRequiredMessage({ jsonrpc: "2.0", id: 1, method: "ping" }), false);
  });

  it("returns false for tools/call to anon canonical tools", () => {
    for (const name of ANON_CANONICAL_NAMES) {
      assert.equal(
        isAuthRequiredMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
        false,
        `${name} must be callable without auth`
      );
    }
  });

  it("returns false for tools/call to anon legacy aliases", () => {
    for (const name of ANON_ALIASES) {
      assert.equal(
        isAuthRequiredMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
        false,
        `${name} must be callable without auth`
      );
    }
  });

  it("returns true for every removed booking tool name (fail closed)", () => {
    for (const name of REMOVED_TOOL_NAMES) {
      assert.equal(
        isAuthRequiredMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
        true,
        `${name} must require auth`
      );
    }
  });

  it("returns true for missing, non-string, or unknown tool names", () => {
    assert.equal(isAuthRequiredMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }), true);
    assert.equal(isAuthRequiredMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: 42 } }), true);
    assert.equal(isAuthRequiredMessage({ jsonrpc: "2.0", id: 1, method: "tools/call" }), true);
    assert.equal(isAuthRequiredMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search.properties.evil", arguments: {} } }), true);
  });

  it("ignores malformed non-tool messages safely", () => {
    assert.equal(isAuthRequiredMessage(null), false);
    assert.equal(isAuthRequiredMessage(undefined), false);
    assert.equal(isAuthRequiredMessage("not an object"), false);
    assert.equal(isAuthRequiredMessage(42), false);
  });
});
