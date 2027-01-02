import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { parseFragment } from "parse5";
import { runInNewContext } from "node:vm";
import { handleJsonRpc, readResource } from "../api/mcp.js";
import { CHATGPT_WIDGET_MODEL_LINE, HEMMABO_ALL_WIDGET_URIS, HEMMABO_NATIVE_WIDGET_URI } from "../lib/apps-widget.js";
import { CHATGPT_NO_HOLD_CLAIM, CHATGPT_WIDGET_TOOL_NAMES, WIDGET_PAYLOAD_META_KEY } from "../lib/chatgpt-surface.js";
import { GUEST_MESSAGE_LANGUAGES, bookableGuestMessage, formatGuestTotal, guestMessageLanguage } from "../lib/chatgpt-guest-message.js";
import { BLOCKED_AGENT_CLAIMS } from "../lib/vrp.js";
import { primeHostOwnedLists } from "../lib/host-owned-lists.js";

// VRP Core §2: the verifier reads the Public Suffix List and ICANN's gTLD list;
// these fetch mocks answer 404 for them, so the lists are seeded here.

// ADR 0020. A tool result outranks the server instructions, so on
// /mcp/chatgpt a widget tool's result must not order the model to present
// the offer itself, and must not hand it image URLs. The widget presents.

afterEach(() => mock.restoreAll());

const CTX_CHATGPT = { agent: "test", mcpEndpointUrl: "https://example.test/mcp", surface: "chatgpt" as const };
const CTX_FULL = { ...CTX_CHATGPT, surface: "full" as const };

const PRESENTATION_ORDER = /VERBATIM|relay|introduce|quote/i;
const IMAGE_URL = /https?:\/\/[^\s"]+?\.(?:jpe?g|png|webp|gif|avif)\b|\/property-images\//i;
// A node is a host-owned domain (VRP §2): never a name under another domain.
const DOMAIN = "stay-example.com";
const PHOTO = "https://vfalgymbhyfqsyxkvpqg.supabase.co/storage/v1/object/public/property-images/properties/test/other/hero.jpg";

type CallResult = {
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  isError?: boolean;
};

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
    property: { property_id: "prop-test", name: "Test Stay", domain: DOMAIN },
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

async function requestOffer(ctx: typeof CTX_CHATGPT | typeof CTX_FULL, language?: string): Promise<CallResult> {
  const res = (await handleJsonRpc(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "vrp_get_verified_stay_offer", arguments: { domain: DOMAIN, checkIn: "2027-02-14", checkOut: "2027-02-16", guests: 2, ...(language ? { language } : {}) } },
    },
    ctx,
  )) as unknown as { result: CallResult };
  return res.result;
}

async function callOffer(ctx: typeof CTX_CHATGPT | typeof CTX_FULL, language?: string): Promise<CallResult> {
  mockHostNode();
  const result = await requestOffer(ctx, language);
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  return result;
}

/** Every string the model reads: content text, structuredContent keys and values. */
function modelVisible(result: CallResult): Array<[path: string, text: string]> {
  const out: Array<[string, string]> = result.content.map((c, i) => [`content[${i}]`, c.text]);
  const walk = (value: unknown, path: string): void => {
    if (typeof value === "string") out.push([path, value]);
    else if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${path}[${i}]`));
    else if (value && typeof value === "object") {
      for (const [key, v] of Object.entries(value)) {
        out.push([`${path}.${key} (key)`, key]);
        walk(v, `${path}.${key}`);
      }
    }
  };
  walk(result.structuredContent, "structuredContent");
  return out;
}

// blocked_claims are prohibitions ("Do not …"), the claims the model must not make.
function isBlockedClaim(path: string, text: string): boolean {
  return /^structuredContent\.blocked_claims\[\d+\]$/.test(path)
    && text.startsWith("Do not ")
    && ([...BLOCKED_AGENT_CLAIMS, CHATGPT_NO_HOLD_CLAIM] as readonly string[]).includes(text);
}

describe("ChatGPT widget surface: what the model reads (ADR 0020)", () => {
  it("the stay offer gives the model one line and a short summary: no presentation orders, no image URLs", async () => {
    const result = await callOffer(CTX_CHATGPT);
    const message = bookableGuestMessage({ language: "en", name: "Test Stay", guests: 2, total: 900, currency: "EUR" });
    assert.deepEqual(result.content, [{ type: "text", text: `${message}\n\n${CHATGPT_WIDGET_MODEL_LINE}` }]);
    assert.equal(result.structuredContent?.guest_message, message);
    for (const [path, text] of modelVisible(result)) {
      if (!isBlockedClaim(path, text)) assert.doesNotMatch(text, PRESENTATION_ORDER, `${path} orders the model to present: ${text}`);
      assert.doesNotMatch(text, IMAGE_URL, `${path} hands the model an image URL: ${text}`);
    }
    const summary = result.structuredContent ?? {};
    for (const key of ["guest_welcome", "agent_guardrails", "agent_citation", "widget_media", "official_offer_summary"]) {
      assert.equal(key in summary, false, `${key} must not reach the model on /mcp/chatgpt`);
    }
    assert.equal(summary.verified, true);
    assert.deepEqual(summary.property, { property_id: "prop-test", name: "Test Stay" });
    assert.deepEqual(summary.price, { currency: "EUR", exact: true, total: 900 });
    assert.equal(summary.direct_booking_url, `https://${DOMAIN}/book?offer=test`);
    assert.ok((summary.facts as Record<string, unknown>).policy_claims, "facts for follow-up questions stay");
    assert.deepEqual(summary.blocked_claims, [...BLOCKED_AGENT_CLAIMS, CHATGPT_NO_HOLD_CLAIM]);
  });

  it("a bookable offer gives the guest a short message in each of the twelve languages, with the card's total", async () => {
    for (const language of GUEST_MESSAGE_LANGUAGES) {
      const result = await callOffer(CTX_CHATGPT, language);
      const message = result.structuredContent?.guest_message;
      assert.equal(typeof message, "string", `${language}: no guest_message`);
      const text = message as string;
      assert.ok(text.includes("Test Stay"), `${language}: the stay's name`);
      assert.ok(text.includes(formatGuestTotal(900, "EUR", language)), `${language}: the card's total, formatted as the card formats it: ${text}`);
      assert.equal(result.content[0]!.text.startsWith(text), true, `${language}: the message opens the model's text`);
      assert.doesNotMatch(text, /confirm|bekräft|bestätig|bevestig|confirm|bekræft|bekreft|vahvist|conferm|potwierdz|reserv|held|hålls|book(ed|ing)? (has|is) made|\d{1,2}:\d{2}/i,
        `${language}: no booking, hold or expiry time: ${text}`);
      assert.doesNotMatch(text, PRESENTATION_ORDER, `${language}: ${text}`);
    }
    assert.equal(guestMessageLanguage("nb-NO"), "no");
    assert.equal(guestMessageLanguage("xx"), "en");
  });

  it("the guest message follows the guest count in each language's plural forms", () => {
    const de = (guests: number) => bookableGuestMessage({ language: "de", name: "Lakeview Home", guests, total: 5400, currency: "SEK" });
    assert.equal(de(2), `Lakeview Home ist für diese Daten verfügbar. Der verifizierte Gesamtpreis für 2 Gäste beträgt ${formatGuestTotal(5400, "SEK", "de")}.`);
    assert.match(de(1) ?? "", /für 1 Gast beträgt/);
    const pl = (guests: number) => bookableGuestMessage({ language: "pl", name: "X", guests, total: 1, currency: "EUR" }) ?? "";
    assert.match(pl(1), /dla 1 gościa/);
    assert.match(pl(5), /dla 5 gości/);
    const ar = (guests: number) => bookableGuestMessage({ language: "ar", name: "X", guests, total: 1, currency: "EUR" }) ?? "";
    assert.match(ar(1), /ضيف واحد/);
    assert.match(ar(2), /ضيفين/);
    assert.equal(bookableGuestMessage({ language: "de", name: "", guests: 2, total: 1, currency: "SEK" }), null, "no name, no message");
  });

  it("an offer that is not bookable carries no guest message and no total", async () => {
    mockHostNode({ availability: { available: false, source: "official_host_domain", reason: "not_available" } });
    const result = await requestOffer(CTX_CHATGPT, "de");
    assert.equal(result.structuredContent?.guest_message, undefined);
    assert.doesNotMatch(result.content[0]!.text, /verfügbar\. Der verifizierte/);
  });

  it("the widget still gets the full offer, photos included, only in _meta", async () => {
    const result = await callOffer(CTX_CHATGPT);
    const full = result._meta?.[WIDGET_PAYLOAD_META_KEY] as Record<string, any>;
    assert.equal(full.widget_media.images[0].url.startsWith(PHOTO), true);
    assert.ok(full.guest_welcome, "the widget payload is the unshaped result");
    assert.equal(result._meta?.["openai/outputTemplate"], HEMMABO_NATIVE_WIDGET_URI);
    assert.equal(result._meta?.["ui/resourceUri"], HEMMABO_NATIVE_WIDGET_URI);
    assert.deepEqual(result._meta?.ui, { resourceUri: HEMMABO_NATIVE_WIDGET_URI });
  });

  it("/mcp is not shaped", async () => {
    const result = await callOffer(CTX_FULL);
    assert.ok(result.structuredContent?.agent_guardrails);
    assert.ok(result.structuredContent?.guest_welcome);
    assert.equal(result._meta?.[WIDGET_PAYLOAD_META_KEY], undefined);
  });

  it("every widget tool on /mcp/chatgpt has a model view", async () => {
    const res = (await handleJsonRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, CTX_CHATGPT)) as unknown as {
      result: { tools: Array<{ name: string; _meta?: Record<string, unknown> }> };
    };
    const widgetTools = res.result.tools.filter((t) => t._meta?.["openai/outputTemplate"]).map((t) => t.name);
    assert.ok(widgetTools.length > 0);
    for (const name of widgetTools) assert.ok(CHATGPT_WIDGET_TOOL_NAMES.has(name), `${name} renders a widget but has no model view`);
  });

  it("tools/list on /mcp/chatgpt gives no order on how to present a price", async () => {
    const res = (await handleJsonRpc({ jsonrpc: "2.0", id: 3, method: "tools/list" }, CTX_CHATGPT)) as unknown as {
      result: { tools: Array<{ name: string; outputSchema?: unknown }> };
    };
    const tools = res.result.tools;
    assert.doesNotMatch(JSON.stringify(tools.map((t) => t.outputSchema)), /user-facing copy|Describe directBookingTotal/);
    const offerSchema = JSON.stringify(tools.find((t) => t.name === "vrp_get_verified_stay_offer")?.outputSchema);
    assert.doesNotMatch(offerSchema, PRESENTATION_ORDER);
  });

  it("the widget resource on /mcp/chatgpt describes itself with the same line; /mcp keeps its own", async () => {
    const listed = (await handleJsonRpc({ jsonrpc: "2.0", id: 4, method: "resources/list" }, CTX_CHATGPT)) as unknown as {
      result: { resources: Array<{ _meta: Record<string, unknown> }> };
    };
    assert.equal(listed.result.resources[0]._meta["openai/widgetDescription"], CHATGPT_WIDGET_MODEL_LINE);
    const read = async (ctx: typeof CTX_CHATGPT | typeof CTX_FULL) =>
      ((await handleJsonRpc({ jsonrpc: "2.0", id: 5, method: "resources/read", params: { uri: HEMMABO_NATIVE_WIDGET_URI } }, ctx)) as unknown as {
        result: { contents: Array<{ _meta: Record<string, unknown> }> };
      }).result.contents[0]._meta["openai/widgetDescription"];
    assert.equal(await read(CTX_CHATGPT), CHATGPT_WIDGET_MODEL_LINE);
    assert.notEqual(await read(CTX_FULL), CHATGPT_WIDGET_MODEL_LINE);
  });

  it("no widget template carries demo data or a node of its own, and each reads the _meta payload", async () => {
    for (const uri of HEMMABO_ALL_WIDGET_URIS) {
      const res = (await handleJsonRpc({ jsonrpc: "2.0", id: 6, method: "resources/read", params: { uri } }, CTX_CHATGPT)) as unknown as {
        result: { contents: Array<{ text: string }> };
      };
      const html = res.result.contents[0].text;
      assert.doesNotMatch(html, /demoData|searchParams|villaakerlyckan|3ef1d46d/, `${uri} still carries demo data or one node`);
      assert.ok(html.includes(`"${WIDGET_PAYLOAD_META_KEY}"`), `${uri} must read the full offer from _meta`);
    }
  });
});

function openGuestCard(accepted: CallResult) {
  const uri = String(accepted._meta?.["openai/outputTemplate"]);
  const html = readResource(uri)!.contents[0].text;
  const script = parseFragment(html).childNodes.find(node => node.nodeName === "script");
  assert.ok(script && "childNodes" in script);
  const source = script.childNodes[0];
  assert.ok(source && "value" in source);
  const window = Object.assign(new EventTarget(), {
    openai: { toolResponseMetadata: accepted._meta },
    parent: { postMessage() {} },
  });
  // textContent replaces child elements, including links, in a real DOM.
  const root = { innerHTML: "", set textContent(s: string) { this.innerHTML = s; }, querySelectorAll: () => [] };
  const document = { getElementById: (id: string) => id === "root" ? root : null };
  runInNewContext(source.value, { window, document, URL, Date, setTimeout, clearTimeout });
  const deliver = (result: Partial<CallResult>) => window.dispatchEvent(Object.assign(new Event("message"), {
    data: { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: result }, source: window.parent,
  }));
  return { root, deliver };
}

it("keeps the selected room when a previous room has identical dates, price, link and expiry", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2027, 1, 1) });
  mockHostNode({ property: { property_id: "B", name: "Room B" } });
  const previous = await requestOffer(CTX_CHATGPT);
  mockHostNode({ property: { property_id: "A", name: "Room A" } });
  const current = await requestOffer(CTX_CHATGPT);
  const { deliver, root } = openGuestCard(current);
  deliver(previous);
  assert.match(root.innerHTML, /Room B/);
  deliver({ ...current, _meta: previous._meta });
  assert.match(root.innerHTML, /Room A/);
  assert.doesNotMatch(root.innerHTML, /Room B/);
  assert.ok(!root.innerHTML.includes(PHOTO), "no photo from the previous room");
  deliver(current);
  assert.ok(root.innerHTML.includes(PHOTO), "same-room metadata is still shown");
  assert.match(root.innerHTML, /id="bookLink"/);
});

for (const ctx of [CTX_CHATGPT, CTX_FULL]) {
  it(ctx.surface + " only presents a current, bookable offer across consecutive results", async t => {
    const now = Date.UTC(2027, 1, 1);
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
    mockHostNode();
    const accepted = await requestOffer(ctx);
    assert.notEqual(accepted.isError, true, accepted.content[0].text);
    const { deliver, root } = openGuestCard(accepted);
    const assertBlocked = (reason: RegExp) => {
      assert.match(root.innerHTML, reason);
      assert.doesNotMatch(root.innerHTML, /id="bookLink"|id="verifySeal"|900|href=/);
    };
    deliver(accepted);
    assert.match(root.innerHTML, /id="verifySeal"/);
    assert.match(root.innerHTML, /class="price">[^<]*900/);
    assert.ok(root.innerHTML.includes('href="https://' + DOMAIN + '/book?offer=test"'));
    t.mock.timers.tick(600_000);
    assertBlocked(/expired/i);

    const expired = await requestOffer(ctx);
    assert.equal(expired.isError, true);
    deliver(expired);
    assertBlocked(/expired/i);
    assert.doesNotMatch(expired.content[0].text, /900 EUR|book\?offer=test/);

    mockHostNode();
    const renewed = await requestOffer(ctx);
    deliver(renewed);
    assert.match(root.innerHTML, /id="bookLink"/);

    for (const [override, reason] of [
      [{ agent_permission: { may_quote_as_official_direct_offer: false } }, /not allowed/i],
      [{ booking: {} }, /booking link/i],
    ] as const) {
      mockHostNode(override);
      const denied = await requestOffer(ctx);
      assert.notEqual(denied.isError, true);
      assert.doesNotMatch(JSON.stringify([denied.content, denied.structuredContent]), /"total":900|book\?offer=test/);
      const summary = (denied.structuredContent?.official_offer_summary ?? denied.structuredContent) as Record<string, unknown>;
      assert.equal(summary.bookable, false);
      assert.ok(summary.direct_booking_url == null);
      assert.ok((summary.price as Record<string, unknown> | undefined)?.total == null);
      if (ctx.surface === "chatgpt") assert.match(denied.content[0].text, reason);
      deliver(denied);
      assertBlocked(reason);
      // Cached success metadata must not replace a newer refusal.
      deliver({ ...denied, _meta: renewed._meta });
      assertBlocked(reason);
    }
    deliver({ structuredContent: { ...renewed.structuredContent, official_offer_summary: undefined,
      bookable: undefined, valid_until: new Date(Date.now() + 600_000).toISOString() }, _meta: renewed._meta });
    assertBlocked(/could not confirm whether the home is available/i);
  });
}

for (const [currency, digits, signed, expected, minorUnit] of [
  ["JPY", 0, 30000, 30000, true],
  ["EUR", 2, 29150, 291.50, true],
  ["KWD", 3, 12345, 12.345, true],
  ["IQD", 3, 12345, 12.345, true],
  ["CLF", 4, 12345, 1.2345, true],
  ["SEK", 2, 250000, 250000, false],
] as const) {
  it(`both model views and served cards keep the signed ${currency} price`, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2027, 1, 1) });
    const divisor = minorUnit ? 10 ** digits : 1;
    const price = {
      currency, minor_unit: minorUnit, exact: true, agent_total: signed, total: signed, public_total: signed + 1,
      breakdown: [{ nightly_rate: signed + 1 }],
      adjustments: [{ amount: -1 }],
      reconciliation: { nightly_subtotal: signed + 1, adjustments_total: -1, computed_total: signed, matches_quoted_total: true },
    };
    mockHostNode({ price });
    const displayDigits = Number.isInteger(expected) ? 0 : digits;
    const formatted = new Intl.NumberFormat("en-GB", {
      style: "currency", currency, minimumFractionDigits: displayDigits, maximumFractionDigits: displayDigits,
    }).format(expected);
    for (const ctx of [CTX_CHATGPT, CTX_FULL]) {
      const result = await requestOffer(ctx, "en");
      assert.notEqual(result.isError, true, result.content[0].text);
      assert.deepEqual((result._meta?.offer as { price: unknown }).price, price);
      if (ctx.surface === "full") {
        const full = JSON.parse(result.content[0].text);
        const summary = full.official_offer_summary.price;
        assert.equal(summary.total, expected);
        assert.equal(summary.public_total, (signed + 1) / divisor);
        assert.equal(summary.breakdown[0].nightly_rate, (signed + 1) / divisor);
        assert.equal(summary.adjustments[0].amount, -1 / divisor);
        assert.equal(summary.reconciliation.computed_total, expected);
        assert.equal(summary.reconciliation.nightly_subtotal, (signed + 1) / divisor);
        assert.equal(summary.reconciliation.adjustments_total, -1 / divisor);
        assert.ok(full.agent_citation.agent_message.endsWith(formatted + "."));
      } else {
        assert.deepEqual(result.structuredContent?.price, { total: expected, currency, exact: true });
      }
      const { root, deliver } = openGuestCard(result);
      deliver(result);
      assert.ok(root.innerHTML.includes('class="price">' + formatted + '</span>'), formatted);
    }
  });
}

it("withholds the offer when a signed minor-unit amount has no defined denomination", async () => {
  for (const currency of ["ZZZ", "XAU"]) {
    mockHostNode({ price: { currency, minor_unit: true, total: 30000, exact: true } });
    const result = await requestOffer(CTX_CHATGPT);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /no known ISO 4217 minor unit/);
    assert.doesNotMatch(result.content[0].text, /30000|book\?offer=/);
  }
});
