/**
 * Drift-skydd: säkerställer att mcp-discovery-manifestet har EN single source
 * of truth (api/mcp-manifest.ts) och att en framtida PR inte oavsiktligt
 * återinför den statiska .well-known/mcp.json-filen som tidigare orsakade
 * dual-SoT-drift (PR #39 / fix/mcp-manifest-single-sot).
 *
 * Run: npx tsx --test src/mcp-manifest-singleton.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("mcp-manifest singleton", () => {
  it("(a) has no static .well-known/mcp.json file in repo root", () => {
    const staticPath = resolve(REPO_ROOT, ".well-known/mcp.json");
    assert.equal(
      existsSync(staticPath),
      false,
      "A static .well-known/mcp.json file would shadow the Vercel rewrite to /api/mcp-manifest and re-introduce dual-SoT drift. Delete the file and let the handler be the single source of truth."
    );
  });

  it("(b) keeps the vercel.json rewrite from /.well-known/mcp.json to /api/mcp-manifest", () => {
    const vercelPath = resolve(REPO_ROOT, "vercel.json");
    const cfg = JSON.parse(readFileSync(vercelPath, "utf8")) as {
      rewrites?: { source: string; destination: string }[];
    };
    const rewrites = cfg.rewrites ?? [];
    const found = rewrites.find(
      (r) => r.source === "/.well-known/mcp.json" && r.destination === "/api/mcp-manifest"
    );
    assert.ok(
      found,
      "vercel.json must rewrite '/.well-known/mcp.json' → '/api/mcp-manifest' so the handler serves the manifest."
    );
  });

  it("(c) /api/mcp-manifest exports a default function", async () => {
    const mod = await import("../api/mcp-manifest.js");
    assert.equal(typeof mod.default, "function", "mcp-manifest.ts must default-export a Vercel handler function.");
  });

  it("(d) handler runtime output contains all required manifest fields (regression guard)", async () => {
    const mod = await import("../api/mcp-manifest.js");
    const captured: Record<string, unknown> = {};
    const fakeRes = {
      setHeader: () => {},
      json: (body: Record<string, unknown>) => Object.assign(captured, body),
    };
    await mod.default({} as never, fakeRes as never);

    // Pre-existing fields (must not be dropped)
    const baseFields = [
      "schema_version",
      "protocol",
      "protocol_version",
      "name",
      "description",
      "mcp_endpoint",
      "transport",
      "homepage",
      "icon",
      "registry",
      "tools",
      "authentication",
    ];
    // Fields migrated from the deleted static .well-known/mcp.json
    const migratedFields = ["version", "trust"];
    // ChatGPT Apps directory fields added in PR #39
    const directoryFields = [
      "developer",
      "privacy_policy_url",
      "terms_of_service_url",
      "categories",
      "safety_disclosures",
      "sample_prompts",
    ];

    for (const f of [...baseFields, ...migratedFields, ...directoryFields]) {
      assert.ok(
        captured[f] !== undefined && captured[f] !== null,
        `Manifest is missing required field: ${f}`
      );
    }

    // version must come from package.json (single source of truth)
    const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8")) as { version: string };
    assert.equal(captured.version, pkg.version, "manifest.version must match package.json.version");

    // trust keeps commission and data_ownership; payment is gone with the
    // connector's money movement (CEO decision 2026-10-01).
    const trust = captured.trust as Record<string, unknown>;
    assert.equal("payment" in trust, false);
    assert.equal(trust.commission, "0%");
    assert.equal(trust.data_ownership, "host");
  });

  it("(e) authentication advertises oauth2 + registration, never a client_credentials flow", async () => {
    const mod = await import("../api/mcp-manifest.js");
    const captured: Record<string, unknown> = {};
    const fakeRes = {
      setHeader: () => {},
      json: (body: Record<string, unknown>) => Object.assign(captured, body),
    };
    await mod.default({ headers: { "x-forwarded-proto": "https", "x-forwarded-host": "example.test" } } as never, fakeRes as never);

    const auth = captured.authentication as Record<string, unknown>;
    assert.equal(auth.type, "oauth2");
    const registration = auth.registration as Record<string, unknown>;
    assert.equal(registration.endpoint, "https://example.test/oauth/register", "registration.endpoint must stay");
    assert.equal(
      "flows" in auth,
      false,
      "authentication.flows (clientCredentials tokenUrl) must not come back: Anthropic's connector client never uses client_credentials and its docs list the grant as unsupported on a connector AS. Endpoint discovery is the RFC 8414 document's job. /oauth/token itself still serves operator-provisioned clients."
    );
    assert.doesNotMatch(JSON.stringify(auth), /clientCredentials|client_credentials|tokenUrl/, "no client_credentials advertisement anywhere in authentication");
  });

  it("(f) safety_disclosures and trust say what is true: no host-own Supabase, no payments, no hemmabo_role", async () => {
    const mod = await import("../api/mcp-manifest.js");
    const captured: Record<string, unknown> = {};
    const fakeRes = {
      setHeader: () => {},
      json: (body: Record<string, unknown>) => Object.assign(captured, body),
    };
    await mod.default({} as never, fakeRes as never);

    const disclosures = captured.safety_disclosures as Record<string, unknown>;
    const trust = captured.trust as Record<string, unknown>;
    // Bookings live in HemmaBo's Supabase project (host = controller, HemmaBo =
    // processor), and the connector has no booking or payment tool.
    assert.equal(disclosures.handles_payments, false, "the connector handles no payment");
    assert.equal("hemmabo_role" in trust, false, "trust.hemmabo_role is struck");
    const served = JSON.stringify({ safety_disclosures: disclosures, trust });
    for (const phrase of [
      "host's own Supabase",
      "HemmaBo-owned database",
      "host's own Stripe + Supabase",
      "infrastructure and federation",
    ]) {
      assert.equal(served.includes(phrase), false, `safety_disclosures/trust must not carry: ${phrase}`);
    }
  });

  it("(g) the search summary promises no price: search is price-free, the price comes from the verified stay offer", async () => {
    const mod = await import("../api/mcp-manifest.js");
    const captured: Record<string, unknown> = {};
    const fakeRes = {
      setHeader: () => {},
      json: (body: Record<string, unknown>) => Object.assign(captured, body),
    };
    await mod.default({} as never, fakeRes as never);

    const tools = captured.tools as { name: string; description: string }[];
    const search = tools.find((tool) => tool.name === "hemmabo_search_properties");
    assert.ok(search, "the manifest must list hemmabo_search_properties");
    assert.doesNotMatch(search.description, /pricing/i, "search returns no price (lib/tool-definitions-base.ts: price-free)");
    assert.match(
      search.description,
      /Search finds available homes\. Request a verified stay offer for the host's total price and direct booking link\.$/
    );
  });
});
