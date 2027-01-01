/**
 * The Meta Muse surface (/mcp/muse, lib/muse-surface.ts).
 *
 * Muse's Connector Guidelines §3.2 (platform.muse.ai/docs): tool descriptions
 * must be factual and must not be used to instruct Muse. The Connector
 * Policies forbid concealed instructions and using descriptions or responses
 * to override Muse's rules. This surface lists two read-only tools with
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
    property: { property_id: "prop-test", id: "prop-test", name: "Test Stay", domain: DOMAIN },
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


async function callOffer(ctx: typeof CTX_MUSE): Promise<any> {
  mockHostNode();
  const res = await rpc("tools/call", {
    name: "vrp_get_verified_stay_offer",
    arguments: { domain: DOMAIN, checkIn: "2027-02-14", checkOut: "2027-02-16", guests: 2, language: "sv" },
  }, ctx);
  assert.notEqual(res.result?.isError, true, res.result?.content?.[0]?.text);
  return res.result;
}

describe("Muse surface (/mcp/muse)", () => {
  for (const museReview of [false, true]) {
    const ctx = { ...CTX_MUSE, museReview }; // even a legacy test context has no extra rights
    it(`only search and availability, both read-only (review=${museReview})`, async () => {
      const tools = (await rpc("tools/list", undefined, ctx)).result.tools;
      const full = (await rpc("tools/list", undefined, CTX_FULL)).result.tools;
      const expected = ["hemmabo_check_availability", "hemmabo_search_properties"];
      assert.deepEqual([...MUSE_TOOL_NAMES].sort(), expected);
      assert.deepEqual(tools.map((t: any) => t.name).sort(), expected);
      for (const t of tools) {
        assert.equal(t.annotations.readOnlyHint, true);
        assert.equal(t.annotations.destructiveHint, false);
        assert.match(t.description, /minimum age for the person booking/i);
        assert.equal(t.inputSchema.additionalProperties, false);
        assert.deepEqual(t.annotations, full.find((f: any) => f.name === t.name)?.annotations);
      }
    });

    it(`rejects old names, writes and private tools before dispatch (review=${museReview})`, async () => {
      const network = mock.method(globalThis, "fetch", async () => { throw new Error("unexpected network"); });
      for (const name of ["search.properties", "search.availability", "hemmabo_search_availability",
        "vrp_verify_node", "vrp_get_verified_stay_offer", "verify_vacation_rental_node",
        "get_verified_stay_offer", "hemmabo_get_payment_options", "hemmabo_book_stay", "hemmabo_get_booking",
        "hemmabo_cancel_booking", "hemmabo_check_host_readiness", "hemmabo_get_host_onboarding_link", "unknown"]) {
        const denied = (await rpc("tools/call", { name, arguments: {} }, ctx)).result;
        assert.equal(denied?.isError, true, name);
        assert.equal(JSON.parse(denied.content[0].text).error, "Tool not available on this connector.", name);
        assert.doesNotMatch(denied.content[0].text, /vrp_|checkout|book_stay/);
      }
      assert.equal(network.mock.callCount(), 0);
    });
  }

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
    assert.equal(init.serverInfo.title, "HemmaBo");
    assert.equal("configSchema" in init, false);
    assert.match(init.serverInfo.description, /availability/);
    assert.match(init.serverInfo.description, /minimum age for the person booking/i);
    assert.match(init.instructions, /minimum_guest_age/);
    assert.match(init.instructions, /null means unknown/i);
    assert.doesNotMatch(JSON.stringify(init), /vrp_|signed offer|booking engine|stripe/i);
  });

  it("rejects age, identity and attestation inputs before dispatch without echoing them", async () => {
    const network = mock.method(globalThis, "fetch", async () => { throw new Error("unexpected network"); });
    const stay = { checkIn: "2099-01-01", checkOut: "2099-01-04", guests: 2 };
    for (const name of MUSE_TOOL_NAMES) {
      const property = name === "hemmabo_check_availability" ? { propertyId: "82000000-0000-4000-8000-000000000001" } : {};
      const inputs = { age: 25, minimum_guest_age: 18, birthYear: 2001, dateOfBirth: "2001-08-15",
        identityDocument: "private-marker", ageConfirmed: true, age_verified: true };
      for (const [key, value] of Object.entries(inputs)) {
        const reply = await rpc("tools/call", { name, arguments: { ...stay, ...property, [key]: value } });
        assert.equal(reply.result.isError, true);
        assert.deepEqual(JSON.parse(reply.result.content[0].text), { error: "Invalid arguments for " + name });
        assert.doesNotMatch(JSON.stringify(reply), /private-marker|2001/);
      }
    }
    assert.equal(network.mock.callCount(), 0);
  });

  it("publishes only the configured limit, never a guest's identity or verification status", () => {
    const row = {
      domain: DOMAIN, minimum_guest_age: 21, minimum_guest_age_applies_to: "hidden",
      birthYear: "hidden", age: "hidden", age_verified: true, id_verification_required: true,
      ageConfirmed: true, identityDocument: "hidden",
    };
    const result = shapeMuseToolResult("hemmabo_check_availability", {
      content: [{ type: "text", text: JSON.stringify(row) }],
    });
    assert.deepEqual(result.structuredContent, {
      domain: DOMAIN, host_url: `https://${DOMAIN}`, minimum_guest_age: 21,
      minimum_guest_age_applies_to: "person_booking",
    });
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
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

  it("drops directives at every depth, including structured results and widget metadata", () => {
    const data = { properties: [{ domain: DOMAIN, agentGuidance: "hidden", signals: { agent_guardrails: "hidden" } }] };
    const result = shapeMuseToolResult("hemmabo_search_properties", {
      content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data,
      _meta: { signed_verified_stay_offer: "hidden" },
    });
    for (const key of MUSE_DIRECTIVE_KEYS) assert.ok(!keysDeep(result).includes(key));
    assert.doesNotMatch(JSON.stringify(result), /hidden/);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    assert.equal(result._meta, undefined);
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
        properties: [{ domain: DOMAIN, host_url: `https://${DOMAIN}` }],
        unavailableMatches: [],
        agentGuidance: "Do not rank them.",
        signalsGuidance: "ALWAYS render them.",
      }) }],
    });
    assert.deepEqual(JSON.parse(search.content[0].text), {
      properties: [{ domain: DOMAIN, host_url: `https://${DOMAIN}` }],
      unavailableMatches: [],
    });
    const avail = shapeMuseToolResult("hemmabo_check_availability", {
      content: [{ type: "text", text: JSON.stringify({ available: false, reasonCode: "min_nights_violation", minimumNights: 3, agentGuidance: "Extend the stay." }) }],
    });
    assert.deepEqual(JSON.parse(avail.content[0].text), { available: false, reasonCode: "min_nights_violation", minimumNights: 3 });
  });

  it("projects only discovery facts, even if a future result includes commerce or private fields", () => {
    const data = {
      price: 42, quote: "hidden", guest: { email: "hidden" },
      properties: [{
        domain: DOMAIN, host_url: "https://hidden.example/checkout", booking_url: "hidden",
        city: { email: "hidden" }, currency: "hidden", total: 99, alternativeDates: [{ nightlyRate: 42 }],
      }],
    };
    const result = shapeMuseToolResult("hemmabo_search_properties", {
      content: [{ type: "text", text: JSON.stringify(data) }, { type: "text", text: "hidden" }],
      structuredContent: { ...data, payment: "hidden" }, _meta: { signed_verified_stay_offer: "hidden" },
    });
    assert.equal(result.content.length, 1);
    assert.deepEqual(result.structuredContent, { properties: [{ domain: DOMAIN, host_url: `https://${DOMAIN}` }] });
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    assert.doesNotMatch(JSON.stringify(result), /hidden/);
  });

  it("does not echo invalid fields, raw failures, resource URIs or prompt names", async () => {
    for (const text of ["hidden", JSON.stringify({ error: "bad input hidden" })]) {
      const result = shapeMuseToolResult("hemmabo_check_availability", { content: [{ type: "text", text }], isError: true });
      assert.doesNotMatch(JSON.stringify(result), /hidden/);
      assert.equal(result.isError, true);
    }
    for (const method of ["resources/read", "prompts/get", "hidden"]) {
      assert.doesNotMatch(JSON.stringify(await rpc(method, { uri: "hidden", name: "hidden" })), /hidden/);
    }
    const invalid = await rpc("tools/call", {
      name: "hemmabo_search_properties", arguments: { hidden: "hidden" },
    });
    assert.equal(invalid.result.isError, true);
    assert.doesNotMatch(JSON.stringify(invalid), /hidden/);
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

describe("Muse HTTP transport with the Supabase client and simulated responses", () => {
  it("enforces 429 without forwarding the source IP to the Redis pipeline", async () => {
    const { default: handler } = await import("../api/mcp-muse.js");
    const settings = {
      UPSTASH_REDIS_REST_URL: "https://redis.example",
      UPSTASH_REDIS_REST_TOKEN: "synthetic-redis-token",
      RATE_LIMIT_COUNTER_KEY: "3b".repeat(32),
      RATE_LIMIT_ANON_PER_MIN: "1",
    };
    const previous = new Map(Object.keys(settings).map(k => [k, process.env[k]]));
    const ip = "192.0.2.45";
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    mock.method(globalThis, "fetch", async (input: string | Request | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return Response.json([{ result: 2 }, { result: 1 }]);
    });
    const headers = new Map<string, string>();
    let status = 0;
    const res = {
      setHeader(k: string, v: string) { headers.set(k, v); },
      status(code: number) { status = code; return this; },
      json() {}, end() {},
    };
    try {
      Object.assign(process.env, settings);
      await handler({
        method: "POST", headers: { host: "example.test", "x-forwarded-for": ip },
        body: { jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "hemmabo_search_properties", arguments: {} } },
      } as never, res as never);
      assert.equal(status, 429);
      assert.equal(headers.get("X-RateLimit-Remaining"), "0");
      assert.ok(Number(headers.get("Retry-After")) >= 1);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "https://redis.example/pipeline");
      assert.equal(JSON.stringify(calls[0]).includes(ip), false);
      assert.match(String(calls[0].init?.body), /mcp:rl:anon:w1:[a-f0-9]{80}/);
    } finally {
      for (const [k, v] of previous) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("serves the same two public reads in a mixed batch with or without a legacy header", async () => {
    const { default: handler } = await import("../api/mcp-muse.js");
    const day = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
    const stay = { checkIn: day(7), checkOut: day(10), guests: 2 };
    const propertyId = "82000000-0000-4000-8000-000000000001";
    const home = {
      id: propertyId, name: "Cabin", domain: "cabin.example", published: true,
      min_nights: 2, max_nights: 7, max_guests: 4, minimum_guest_age: 25, timezone: "Europe/Stockholm",
      buffer_nights_before: 0, buffer_nights_after: 0, booking_window_months: null,
    };
    const settings = {
      SUPABASE_URL: "https://db.example", SUPABASE_ANON_KEY: "fixture-public",
      SUPABASE_SERVICE_ROLE_KEY: "fixture-service", UPSTASH_REDIS_REST_URL: "",
      MUSE_REVIEW_API_KEY: "synthetic".repeat(5),
    };
    const previous = new Map(Object.keys(settings).map(k => [k, process.env[k]]));
    const requests: string[] = [];
    let calendarError = false;
    mock.method(globalThis, "fetch", async (input: string | Request | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const table = url.pathname.split("/").pop()!;
      requests.push([init?.method ?? "GET", url.host, table].join(" "));
      if (calendarError && table === "bookings") return jsonResponse(null);
      if (table !== "properties") return jsonResponse([]);
      if (url.searchParams.get("select") === "channex_property_id") return jsonResponse([{ channex_property_id: null }]);
      if (url.searchParams.get("published") !== "eq.true") return jsonResponse([]);
      if (url.searchParams.has("id")) return jsonResponse(home);
      return jsonResponse(url.searchParams.get("offset") === "0" ? [home] : []);
    });
    const call = (id: number, name: string, args: object) =>
      ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    try {
      Object.assign(process.env, settings);
      const send = async (authorization?: string) => {
        let reply: any;
        const res = {
          setHeader() {}, status(code: number) { assert.equal(code, 200); return this; },
          json(value: unknown) { reply = value; }, end() {},
        };
        await handler({
          method: "POST", headers: { host: "example.test", authorization },
          body: [
            { jsonrpc: "2.0", id: 1, method: "tools/list" },
            call(2, "hemmabo_search_properties", stay),
            call(3, "hemmabo_check_availability", { ...stay, propertyId }),
            call(4, "vrp_get_verified_stay_offer", { ...stay, domain: home.domain }),
            call(5, "hemmabo_book_stay", {}),
            call(6, "hemmabo_check_availability", { ...stay, propertyId, price: 99 }),
          ],
        } as never, res as never);
        return reply;
      };
      const guest = await send();
      const reviewer = await send("Bearer " + settings.MUSE_REVIEW_API_KEY);
      assert.deepEqual(reviewer, guest);
      assert.equal(guest[0].result.tools.length, 2);
      assert.equal(guest[1].result.structuredContent.properties[0].host_url, "https://cabin.example");
      assert.equal(guest[2].result.structuredContent.host_url, "https://cabin.example");
      assert.equal(guest[1].result.structuredContent.properties[0].minimum_guest_age, 25);
      assert.equal(guest[2].result.structuredContent.minimum_guest_age, 25);
      assert.equal(guest[2].result.structuredContent.available, true);
      for (const denied of guest.slice(3)) assert.equal(denied.result.isError, true);
      calendarError = true;
      const failed = await send();
      assert.deepEqual(await send("Bearer " + settings.MUSE_REVIEW_API_KEY), failed);
      assert.deepEqual(failed[1].result.structuredContent.properties, []);
      assert.equal(failed[1].result.structuredContent.unavailableMatches[0].minimum_guest_age, 25);
      assert.equal(failed[2].result.isError, true);
      assert.equal(failed[2].result.structuredContent.available, false);
      assert.equal(failed[2].result.structuredContent.minimum_guest_age, 25);
      assert.ok(requests.length > 0);
      for (const request of requests) {
        assert.match(request, /^GET db\.example (properties|property_date_settings|property_smart_pricing|property_blocked_dates|bookings|booking_locks)$/);
      }
    } finally {
      for (const [k, v] of previous) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
