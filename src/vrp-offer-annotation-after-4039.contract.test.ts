/**
 * vrp_get_verified_stay_offer after hemmabo-smart-stays #4039.
 *
 * Since #4039 (ADR 2026-12-15 checkout-holds-the-signed-offer) the host node
 * that signs a bookable offer may store a copy of its price in
 * property_quote_snapshots, keyed by the offer's own offer_id and valid until
 * the offer's valid_until; the node's checkout then charges that total. The
 * node does this on its own GET /api/verified-stay-offer, before this server
 * has verified anything. So the tool is not read-only (MCP 2025-11-25
 * ToolAnnotations: readOnlyHint "the tool does not modify its environment";
 * OpenAI plugin guidelines 6.3: "Use `false` for external-state changes,
 * persisting artifacts"). It is additive (one new row per offer, never an
 * overwrite or a delete), so not destructive, and every call is a new offer
 * with a new offer_id, so not idempotent. Dates are never reserved.
 *
 * Every network call here is mocked. No host node, no database, no payment.
 */
import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { handleJsonRpc, type McpSurface } from "../api/mcp.js";
import { primeHostOwnedLists } from "../lib/host-owned-lists.js";

afterEach(() => mock.restoreAll());

const DOMAIN = "stay-example.com";
const OFFER_TOOL = "vrp_get_verified_stay_offer";
const OFFER_ANNOTATIONS = {
  title: "Get Verified Stay Offer",
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};
// Tools whose own behaviour #4039 did not change keep their values.
const UNCHANGED: Record<string, { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean }> = {
  hemmabo_search_properties: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  hemmabo_check_availability: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  vrp_verify_node: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
};

function ctx(surface: McpSurface) {
  return { agent: "test", mcpEndpointUrl: `https://example.test/mcp/${surface}`, surface };
}
type Rpc = { result?: any; error?: { code: number; message: string } };
async function rpc(surface: McpSurface, method: string, params?: Record<string, unknown>): Promise<Rpc> {
  return (await handleJsonRpc({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }, ctx(surface))) as unknown as Rpc;
}
async function listTools(surface: McpSurface): Promise<Array<{ name: string; description: string; annotations: Record<string, unknown> }>> {
  return (await rpc(surface, "tools/list")).result.tools;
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

/**
 * A mocked host node that, like #4039's node, issues a NEW offer (new
 * offer_id, new signed booking link) on every GET of its offer endpoint.
 * Returns the list of offer-endpoint URLs it was asked for, and the signed
 * booking URLs it issued, in order.
 */
function mockHostNode(): { offerRequests: string[]; issuedUrls: string[] } {
  primeHostOwnedLists({ icannRules: ["com"], specification13Tlds: [] });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "test-key", alg: "EdDSA", use: "sig" };
  const offerRequests: string[] = [];
  const issuedUrls: string[] = [];
  mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.hostname !== DOMAIN) return new Response("not found", { status: 404 });
    if (url.pathname === "/.well-known/vacation-rental.json") {
      return jsonResponse({
        protocol: "vacation-rental-protocol",
        protocol_version: "0.1",
        canonical_domain: DOMAIN,
        jwks_uri: `https://${DOMAIN}/.well-known/jwks.json`,
        verified_stay_offer_endpoint: `https://${DOMAIN}/api/verified-stay-offer`,
      });
    }
    if (url.pathname === "/.well-known/jwks.json") return jsonResponse({ keys: [jwk] });
    if (url.pathname === "/api/verified-stay-offer") {
      offerRequests.push(url.toString());
      const n = offerRequests.length;
      const offerId = `vrp_prop-test_2027-02-14_2027-02-16_2_${1_800_000_000_000 + n}`;
      // A signed link with characters a careless rebuild would change.
      const directBookingUrl = `https://${DOMAIN}/book?check_in=2027-02-14&check_out=2027-02-16&guests=2&channel=agent&offer_id=${offerId}`;
      issuedUrls.push(directBookingUrl);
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
        booking: { direct_booking_url: directBookingUrl, offer_id: offerId },
        agent_permission: { may_quote_as_official_direct_offer: true },
      };
      return jsonResponse({
        kind: "signed_verified_stay_offer",
        protocol_version: "0.1",
        offer,
        signature: { format: "jws_compact", alg: "EdDSA", kid: "test-key", jws: compactJws(offer, privateKey) },
      });
    }
    return new Response("not found", { status: 404 });
  });
  return { offerRequests, issuedUrls };
}

async function callOffer(surface: McpSurface): Promise<any> {
  const res = await rpc(surface, "tools/call", {
    name: OFFER_TOOL,
    arguments: { domain: DOMAIN, checkIn: "2027-02-14", checkOut: "2027-02-16", guests: 2, language: "en" },
  });
  assert.notEqual(res.result?.isError, true, res.result?.content?.[0]?.text);
  return res.result;
}

const SURFACES: McpSurface[] = ["full", "chatgpt", "muse"];

describe("vrp_get_verified_stay_offer annotations after #4039", () => {
  for (const surface of SURFACES) {
    it(`A/C/D: tools/list on ${surface} declares the offer tool not read-only, not destructive, not idempotent, open world`, async () => {
      const tool = (await listTools(surface)).find((t) => t.name === OFFER_TOOL);
      assert.ok(tool, `${OFFER_TOOL} must be listed on ${surface}`);
      assert.deepEqual(tool.annotations, OFFER_ANNOTATIONS);
    });

    it(`B/D: tools/list on ${surface} keeps the other tools' classification`, async () => {
      const tools = await listTools(surface);
      for (const t of tools) {
        if (t.name === OFFER_TOOL) continue;
        const expected = UNCHANGED[t.name];
        if (!expected) continue; // host onboarding tools: src/mcp-tool-annotations.contract.test.ts
        assert.equal(t.annotations.readOnlyHint, expected.readOnlyHint, `${surface} ${t.name}.readOnlyHint`);
        assert.equal(t.annotations.destructiveHint, expected.destructiveHint, `${surface} ${t.name}.destructiveHint`);
        assert.equal(t.annotations.openWorldHint, expected.openWorldHint, `${surface} ${t.name}.openWorldHint`);
        assert.equal("idempotentHint" in t.annotations, false, `${surface} ${t.name}: read-only, no idempotentHint`);
      }
    });
  }

  it("E: /mcp/chatgpt still lists exactly its three tools, none that books or pays", async () => {
    const names = (await listTools("chatgpt")).map((t) => t.name).sort();
    assert.deepEqual(names, ["hemmabo_search_properties", OFFER_TOOL, "vrp_verify_node"].sort());
    for (const n of names) assert.doesNotMatch(n, /book|checkout|pay|cancel|reserve|negotiate/i);
  });

  it("F: the ChatGPT submission declares the offer tool as the server does, with a justification that says why", () => {
    const submission = JSON.parse(readFileSync(new URL("../submission/chatgpt-app-submission.json", import.meta.url), "utf8"));
    const entry = submission.tools[OFFER_TOOL];
    assert.deepEqual(entry.annotations, { readOnlyHint: false, openWorldHint: true, destructiveHint: false });
    assert.doesNotMatch(entry.justifications.read_only_justification, /without mutating|^Fetches and verifies/);
    assert.match(entry.justifications.read_only_justification, /valid_until/);
    assert.match(entry.justifications.read_only_justification, /does not reserve dates, create a booking, collect guest details or take payment/);
    assert.match(entry.justifications.destructive_justification, /Additive only/);
  });

  it("G: no served text says the offer tool is read-only or never stores, and none promises that it always does", async () => {
    const stale = [
      /Read-only: must not lock a quote/,
      /read-only and must not lock a quote/,
      /\b(?:three|four|six) read-only tools\b/i,
      /All six tools only read/,
      /Read-only: it does not hold the dates/,
    ];
    const overclaim = /\b(?:always|will) store|is always held|guaranteed? (?:the )?price/i;
    for (const surface of SURFACES) {
      const init = (await rpc(surface, "initialize", { protocolVersion: "2025-06-18" })).result;
      const texts: Array<[string, string]> = [
        [`${surface} instructions`, String(init.instructions ?? "")],
        [`${surface} description`, String(init.serverInfo?.description ?? "")],
        ...(await listTools(surface)).map((t) => [`${surface} ${t.name}`, t.description] as [string, string]),
      ];
      for (const [where, text] of texts) {
        for (const re of stale) assert.doesNotMatch(text, re, `${where}: ${re}`);
        assert.doesNotMatch(text, overclaim, `${where}: must not promise the price is always stored`);
      }
      const offer = (await listTools(surface)).find((t) => t.name === OFFER_TOOL)!;
      assert.match(offer.description, /may store the quoted price/, `${surface}: the offer tool says the host may store the price`);
      assert.match(offer.description, /(?:does not reserve the dates|does not hold the dates)/, `${surface}: price hold is not a date hold`);
    }
    for (const file of ["README.md", "llms.txt", "glama.json", "submission/README.md"]) {
      const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
      for (const re of stale) assert.doesNotMatch(text, re, `${file}: ${re}`);
    }
  });

  for (const surface of ["full", "muse"] as McpSurface[]) {
    it(`H: on ${surface} the signed booking link comes back exactly as the node issued it`, async () => {
      const node = mockHostNode();
      const result = await callOffer(surface);
      const body = result.structuredContent ?? JSON.parse(result.content[0].text);
      assert.equal(node.offerRequests.length, 1);
      assert.equal(body.official_offer_summary.direct_booking_url, node.issuedUrls[0]);
    });
  }

  it("I: price, validity and availability keep their own meaning in the offer tool's description", async () => {
    const offer = (await listTools("full")).find((t) => t.name === OFFER_TOOL)!;
    assert.match(offer.description, /until the offer's valid_until/);
    assert.match(offer.description, /does not reserve the dates, create a booking or take payment/);
    assert.match(offer.description, /host capacity check/);
    assert.match(offer.description, /Route booking only to the signed direct_booking_url/);
  });

  it("J: two identical calls are two offers: this server neither caches nor deduplicates them (idempotentHint false)", async () => {
    const node = mockHostNode();
    const first = await callOffer("full");
    const second = await callOffer("full");
    assert.equal(node.offerRequests.length, 2, "each call asks the host node for a new offer");
    assert.equal(node.offerRequests[0], node.offerRequests[1], "with the same arguments");
    const a = first.structuredContent.official_offer_summary.direct_booking_url;
    const b = second.structuredContent.official_offer_summary.direct_booking_url;
    assert.notEqual(a, b, "each offer carries its own offer_id");
    assert.deepEqual([a, b], node.issuedUrls);
  });
});
