/**
 * The Meta Muse surface (/mcp/muse, lib/muse-surface.ts).
 *
 * Muse's Connector Guidelines §3.2 (platform.muse.ai/docs): tool descriptions
 * must be factual and must not be used to instruct Muse. The Connector
 * Policies forbid concealed instructions and using descriptions or responses
 * to override Muse's rules. This surface lists the four read-only tools with
 * factual text, and its results carry the facts without agent-directed keys.
 * /mcp and /mcp/chatgpt are pinned unchanged by their own tests.
 */
import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { handleJsonRpc, CHATGPT_TOOL_NAMES, type McpSurface } from "../api/mcp.js";
import { primeHostOwnedLists } from "../lib/host-owned-lists.js";
import {
  MUSE_DIRECTIVE_KEYS,
  MUSE_TOOL_NAMES,
  shapeMuseToolResult,
} from "../lib/muse-surface.js";

afterEach(() => mock.restoreAll());

const CTX_MUSE: { agent: string; mcpEndpointUrl: string; surface: McpSurface } = { agent: "test", mcpEndpointUrl: "https://example.test/mcp/muse", surface: "muse" };
const CTX_FULL = { ...CTX_MUSE, surface: "full" as const };
const CTX_CHATGPT = { ...CTX_MUSE, surface: "chatgpt" as McpSurface };
const DOMAIN = "stay-example.com";
const PHOTO = "https://vfalgymbhyfqsyxkvpqg.supabase.co/storage/v1/object/public/property-images/properties/test/other/hero.jpg";

// Words that order an agent to do or say something. Facts do not need them.
const ORDER = /VERBATIM|\brelay\b|\bdo not\b|\bdon't\b|\bnever\b|\balways\b|\bmust\b|\bshould\b|\bcall (?:vrp_|hemmabo_)|\buse this\b|\binstead\b|\bask (?:the|for|whether)\b|\bsay\b|\btell\b|\boffer (?:those|the)\b|\broute\b/i;

type Rpc = { result?: any; error?: { code: number; message: string } };
async function rpc(method: string, params: Record<string, unknown> | undefined, ctx = CTX_MUSE): Promise<Rpc> {
  return (await handleJsonRpc({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }, ctx)) as unknown as Rpc;
}

/** Every string in a value, keys included, with its path. */
function strings(value: unknown, path = "$"): Array<[string, string]> {
  if (typeof value === "string") return [[path, value]];
  if (Array.isArray(value)) return value.flatMap((v, i) => strings(v, `${path}[${i}]`));
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => [[`${path}.${k} (key)`, k] as [string, string], ...strings(v, `${path}.${k}`)]);
  }
  return [];
}

function keysDeep(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysDeep);
  if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => [k, ...keysDeep(v)]);
  return [];
}

function b64url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

function compactJws(payload: Record<string, unknown>, privateKey: KeyObject): string {
  const header = { alg: "EdDSA", kid: "test-key", typ: "JWT" };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  return `${signingInput}.${b64url(sign(null, Buffer.from(signingInput), privateKey))}`;
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
}

/** A host node that signs one available two-night offer. */
function mockHostNode(overrides: Record<string, unknown> = {}): void {
  primeHostOwnedLists({ icannRules: ["com", "se", "si"], specification13Tlds: [] });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "test-key", alg: "EdDSA", use: "sig" };
  const offer = {
    kind: "verified_stay_offer",
    protocol_version: "0.1",
    canonical_domain: DOMAIN,
    node_id: DOMAIN,
    generated_at: new Date().toISOString(),
    valid_until: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    request: { check_in: "2027-02-14", check_out: "2027-02-16", nights: 2, guests: 2 },
    property: { id: "prop-test", name: "Test Stay", domain: DOMAIN },
    availability: { available: true, source: "official_host_domain", reason: null },
    price: {
      currency: "EUR",
      total: 900,
      public_total: 900,
      agent_total: 900,
      exact: true,
      no_add_on_fees: true,
      breakdown: [
        { date: "2027-02-14", nightly_rate: 450 },
        { date: "2027-02-15", nightly_rate: 450 },
      ],
      adjustments: [],
      reconciliation: { nightly_subtotal: 900, adjustments_total: 0, computed_total: 900, matches_quoted_total: true },
    },
    source_authority: { model: "host_verified_direct_source", payment_recipient: "host", booking_model: "direct_with_host" },
    booking: { direct_booking_url: `https://${DOMAIN}/book?offer=test`, offer_id: "test" },
    rules: { pets: "allowed", refund_schedule: [{ hours_before_checkin: 24, refund_percent: 100 }], minimum_guest_age: 21 },
    terms: { policy_claims: { affirmed: ["pets_dogs"], negated: ["pets_cats"] }, service_included: ["wifi"], service_not_included: [] },
    agent_permission: { may_quote_as_official_direct_offer: true },
    ...overrides,
  };
  const jws = compactJws(offer, privateKey);
  mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === "/.well-known/vacation-rental.json") {
      return jsonResponse({
        protocol: "vacation-rental-protocol",
        protocol_version: "0.1",
        canonical_domain: DOMAIN,
        jwks_uri: `https://${DOMAIN}/.well-known/jwks.json`,
        verified_stay_offer_endpoint: `https://${DOMAIN}/api/verified-stay-offer`,
        media: { images: [{ url: PHOTO, alt: "Exterior", category: "exterior" }] },
        claims: [
          { claim: "pets_dogs", state: "affirmed", verified_at: null },
          { claim: "pets_cats", state: "negated", verified_at: null },
        ],
        availability: { check_in_time: "16:00", check_out_time: "11:00" },
      });
    }
    if (url.pathname === "/.well-known/jwks.json") return jsonResponse({ keys: [jwk] });
    if (url.pathname === "/api/verified-stay-offer") {
      return jsonResponse({
        kind: "signed_verified_stay_offer",
        protocol_version: "0.1",
        offer,
        signature: { format: "jws_compact", alg: "EdDSA", kid: "test-key", jws },
      });
    }
    return new Response("not found", { status: 404 });
  });
}


async function callOffer(ctx = CTX_MUSE): Promise<any> {
  mockHostNode();
  const res = await rpc("tools/call", {
    name: "vrp_get_verified_stay_offer",
    arguments: { domain: DOMAIN, checkIn: "2027-02-14", checkOut: "2027-02-16", guests: 2, language: "sv" },
  }, ctx);
  assert.notEqual(res.result?.isError, true, res.result?.content?.[0]?.text);
  return res.result;
}

describe("Muse surface (/mcp/muse)", () => {
  it("tools/list serves exactly the four tools, three read-only, with the /mcp annotations", async () => {
    const tools = (await rpc("tools/list", undefined)).result.tools as Array<{ name: string; annotations: Record<string, unknown> }>;
    const full = (await rpc("tools/list", undefined, CTX_FULL)).result.tools as Array<{ name: string; annotations: Record<string, unknown> }>;
    assert.deepEqual(tools.map((t) => t.name).sort(), [...MUSE_TOOL_NAMES].sort());
    for (const t of tools) {
      // Since hemmabo-smart-stays #4039 the offer tool's host node may store
      // the signed price until the offer expires: a Write in Muse §3.2.
      assert.equal(t.annotations.readOnlyHint, t.name !== "vrp_get_verified_stay_offer", `${t.name} readOnlyHint`);
      assert.equal(t.annotations.destructiveHint, false, `${t.name} is not destructive`);
      assert.deepEqual(t.annotations, full.find((f) => f.name === t.name)?.annotations, `${t.name}: same annotations as /mcp`);
    }
  });

  it("tool descriptions and parameter descriptions state facts, no orders", async () => {
    const tools = (await rpc("tools/list", undefined)).result.tools;
    for (const [path, text] of strings(tools)) {
      assert.doesNotMatch(text, ORDER, `${path}: ${text}`);
    }
    for (const t of tools) {
      assert.equal("_meta" in t, false, `${t.name}: no widget _meta`);
      assert.equal("outputSchema" in t, false, `${t.name}: results are shaped here`);
    }
  });

  it("initialize states facts, no orders", async () => {
    const init = (await rpc("initialize", { protocolVersion: "2025-06-18" })).result;
    assert.doesNotMatch(init.serverInfo.description, ORDER);
    assert.doesNotMatch(init.instructions, ORDER);
    assert.match(init.serverInfo.description, /host is the seller/);
  });

  it("serves no prompts and no widget resource", async () => {
    assert.deepEqual((await rpc("prompts/list", undefined)).result.prompts, []);
    assert.deepEqual((await rpc("resources/list", undefined)).result.resources, []);
    assert.equal((await rpc("prompts/get", { name: "trip_plan", arguments: {} })).error?.code, -32602);
  });

  it("rejects an off-surface tool without running it", async () => {
    const res = await rpc("tools/call", { name: "hemmabo_check_host_readiness", arguments: {} });
    assert.equal(res.result.isError, true);
    assert.doesNotMatch(res.result.content[0].text, ORDER);
  });

  it("the verified offer keeps every fact and drops every directive key", async () => {
    const result = await callOffer();
    const body = JSON.parse(result.content[0].text);
    for (const container of [body, result.structuredContent]) {
      const keys = keysDeep(container);
      for (const k of MUSE_DIRECTIVE_KEYS) assert.equal(keys.includes(k), false, `${k} must not reach Muse`);
      for (const [path, text] of strings(container)) assert.doesNotMatch(text, /VERBATIM|\brelay\b/i, `${path}: ${text}`);
    }
    const s = body.official_offer_summary;
    assert.equal(body.verified, true);
    assert.equal(s.price.total, 900);
    assert.equal(s.price.currency, "EUR");
    assert.equal(s.direct_booking_url, `https://${DOMAIN}/book?offer=test`);
    assert.deepEqual(s.refund_schedule, [{ hours_before_checkin: 24, refund_percent: 100 }]);
    assert.equal(s.source_authority.payment_recipient, "host");
    assert.equal(body.offer_status.quote_status, "official_host_domain_verified_offer");
    assert.equal(body.offer_status.blocked_reason, null);
    assert.deepEqual(result.structuredContent, body, "text and structuredContent carry the same facts");
    assert.ok(result._meta.signed_verified_stay_offer, "the signed offer stays for re-verification");
    assert.deepEqual(Object.keys(result._meta), ["signed_verified_stay_offer"]);
  });

  it("/mcp and /mcp/chatgpt still carry their own result shape", async () => {
    const full = await callOffer(CTX_FULL);
    assert.ok(full.structuredContent.guest_welcome);
    assert.ok(full.structuredContent.agent_guardrails);
    assert.equal((await rpc("tools/list", undefined, CTX_CHATGPT)).result.tools.length, CHATGPT_TOOL_NAMES.size);
  });

  it("search and availability results lose their agentGuidance and keep the facts", () => {
    const search = shapeMuseToolResult("hemmabo_search_properties", {
      content: [{ type: "text", text: JSON.stringify({
        properties: [{ domain: DOMAIN, booking_url: `https://${DOMAIN}` }],
        unavailableMatches: [],
        agentGuidance: "Do not rank them.",
        signalsGuidance: "ALWAYS render them.",
      }) }],
    });
    assert.deepEqual(JSON.parse(search.content[0].text), {
      properties: [{ domain: DOMAIN, booking_url: `https://${DOMAIN}` }],
      unavailableMatches: [],
    });
    const avail = shapeMuseToolResult("hemmabo_check_availability", {
      content: [{ type: "text", text: JSON.stringify({ available: false, reasonCode: "min_nights_violation", minimumNights: 3, agentGuidance: "Extend the stay." }) }],
    });
    assert.deepEqual(JSON.parse(avail.content[0].text), { available: false, reasonCode: "min_nights_violation", minimumNights: 3 });
  });

  it("an error result stays an error, without directive keys", () => {
    const err = shapeMuseToolResult("hemmabo_check_availability", {
      content: [{ type: "text", text: JSON.stringify({ error: "Property not found", agentGuidance: "Ask again." }) }],
      isError: true,
    });
    assert.equal(err.isError, true);
    assert.deepEqual(JSON.parse(err.content[0].text), { error: "Property not found" });
  });
});
