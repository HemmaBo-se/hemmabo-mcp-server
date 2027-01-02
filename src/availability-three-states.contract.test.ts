/**
 * Yes, no and unknown are three answers (Vacation Rental Protocol Core v0.1 §9).
 *
 * The guest used to be told that the dates were taken when a signed
 * availability value was missing, when a calendar read failed and when a price
 * was missing. These cases pin what the guest is told, in twelve languages, on
 * /mcp and /mcp/chatgpt. The sentences are written out here on purpose, so
 * that the test does not repeat whatever the implementation says.
 *
 * Synthetic data only: no host, database or network is contacted.
 */
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { runInNewContext } from "node:vm";
import { handleJsonRpc } from "../api/mcp.js";
import { VERIFIED_STAY_OFFER_HTML } from "../lib/apps-widget-html.js";
import { shapeChatgptToolResult } from "../lib/chatgpt-surface.js";
import { primeHostOwnedLists } from "../lib/host-owned-lists.js";
import { executeTool, type ToolClients } from "../lib/tools-base.js";

type Json = Record<string, any>;

/** [the host says no, availability unknown, price unknown, expired] */
const SENTENCES: Record<string, readonly [string, string, string, string]> = {
  en: [
    "The home is not available for these dates and this number of guests.",
    "I could not confirm whether the home is available for those dates.",
    "I could not confirm the total price for the stay.",
    "The offer has expired, so I cannot confirm whether the home is available for those dates. Ask for a new offer.",
  ],
  sv: [
    "Boendet är inte tillgängligt för de här datumen och antalet gäster.",
    "Jag kunde inte bekräfta om boendet är ledigt de datumen.",
    "Jag kunde inte bekräfta totalpriset för vistelsen.",
    "Erbjudandet har gått ut, så jag kan inte bekräfta om boendet är ledigt de datumen. Be om ett nytt erbjudande.",
  ],
  de: [
    "Die Unterkunft ist für diese Daten und diese Gästezahl nicht verfügbar.",
    "Ich konnte nicht bestätigen, ob die Unterkunft an diesen Daten frei ist.",
    "Ich konnte den Gesamtpreis für den Aufenthalt nicht bestätigen.",
    "Das Angebot ist abgelaufen, daher kann ich nicht bestätigen, ob die Unterkunft an diesen Daten frei ist. Bitte frage ein neues Angebot an.",
  ],
  fr: [
    "Le logement n’est pas disponible pour ces dates et ce nombre de voyageurs.",
    "Je n’ai pas pu confirmer si le logement est disponible à ces dates.",
    "Je n’ai pas pu confirmer le prix total du séjour.",
    "L’offre a expiré, je ne peux donc pas confirmer si le logement est disponible à ces dates. Demandez une nouvelle offre.",
  ],
  da: [
    "Boligen er ikke ledig på disse datoer til dette antal gæster.",
    "Jeg kunne ikke bekræfte, om boligen er ledig på de datoer.",
    "Jeg kunne ikke bekræfte den samlede pris for opholdet.",
    "Tilbuddet er udløbet, så jeg kan ikke bekræfte, om boligen er ledig på de datoer. Bed om et nyt tilbud.",
  ],
  no: [
    "Boligen er ikke ledig på disse datoene for dette antallet gjester.",
    "Jeg kunne ikke bekrefte om boligen er ledig på de datoene.",
    "Jeg kunne ikke bekrefte totalprisen for oppholdet.",
    "Tilbudet har utløpt, så jeg kan ikke bekrefte om boligen er ledig på de datoene. Be om et nytt tilbud.",
  ],
  fi: [
    "Majoitus ei ole vapaana näinä päivinä tälle vierasmäärälle.",
    "En voinut vahvistaa, onko majoitus vapaana näinä päivinä.",
    "En voinut vahvistaa majoituksen kokonaishintaa.",
    "Tarjous on vanhentunut, joten en voi vahvistaa, onko majoitus vapaana näinä päivinä. Pyydä uusi tarjous.",
  ],
  nl: [
    "De accommodatie is niet beschikbaar voor deze data en dit aantal gasten.",
    "Ik kon niet bevestigen of de accommodatie op die data vrij is.",
    "Ik kon de totaalprijs van het verblijf niet bevestigen.",
    "De aanbieding is verlopen, dus ik kan niet bevestigen of de accommodatie op die data vrij is. Vraag een nieuwe aanbieding aan.",
  ],
  es: [
    "El alojamiento no está disponible para estas fechas y este número de huéspedes.",
    "No he podido confirmar si el alojamiento está libre en esas fechas.",
    "No he podido confirmar el precio total de la estancia.",
    "La oferta ha caducado, así que no puedo confirmar si el alojamiento está libre en esas fechas. Solicita una oferta nueva.",
  ],
  it: [
    "L’alloggio non è disponibile per queste date e questo numero di ospiti.",
    "Non è stato possibile confermare se l’alloggio è libero in quelle date.",
    "Non è stato possibile confermare il prezzo totale del soggiorno.",
    "L’offerta è scaduta, quindi non posso confermare se l’alloggio è libero in quelle date. Richiedi una nuova offerta.",
  ],
  pl: [
    "Obiekt nie jest dostępny w tych terminach dla tej liczby gości.",
    "Nie udało mi się potwierdzić, czy obiekt jest wolny w tych terminach.",
    "Nie udało mi się potwierdzić całkowitej ceny pobytu.",
    "Oferta wygasła, więc nie mogę potwierdzić, czy obiekt jest wolny w tych terminach. Poproś o nową ofertę.",
  ],
  ar: [
    "مكان الإقامة غير متاح لهذه التواريخ وهذا العدد من الضيوف.",
    "تعذّر عليّ تأكيد ما إذا كان مكان الإقامة متاحًا في تلك التواريخ.",
    "تعذّر عليّ تأكيد السعر الإجمالي للإقامة.",
    "انتهت صلاحية العرض، لذلك لا يمكنني تأكيد ما إذا كان مكان الإقامة متاحًا في تلك التواريخ. اطلب عرضًا جديدًا.",
  ],
};
const LANGUAGES = Object.keys(SENTENCES);
const SURFACES = ["full", "chatgpt"] as const;

// ── Signed offers ────────────────────────────────────────────────────────────

const DOMAIN = "stay-example.com";
const NOW = Date.parse("2031-01-10T12:00:00.000Z");
const STAY = { check_in: "2031-02-14", check_out: "2031-02-16", guests: 2 };
const LINK = `https://${DOMAIN}/book?offer=t1`;
const iso = (t: number) => new Date(t).toISOString();
const b64 = (v: Buffer | string) => Buffer.from(v).toString("base64url");

function offer(overrides: Json = {}, without: string[] = []): Json {
  const out: Json = {
    kind: "verified_stay_offer", protocol_version: "0.1", canonical_domain: DOMAIN, node_id: DOMAIN,
    generated_at: iso(NOW - 1000), valid_until: iso(NOW + 600_000), request: STAY,
    property: { property_id: "p1", name: "Test Stay" },
    availability: { available: true, reason: null },
    price: { currency: "EUR", total: 900, public_total: 900, agent_total: 900, exact: true },
    booking: { direct_booking_url: LINK },
    agent_permission: { may_quote_as_official_direct_offer: true },
    source_authority: { payment_recipient: "host", booking_model: "direct_with_host" },
    ...overrides,
  };
  for (const key of without) delete out[key];
  return out;
}

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const JWK = { ...(publicKey.export({ format: "jwk" }) as Json), kid: "k", alg: "EdDSA", use: "sig" };

function serve(signed: Json, opts: { unsigned?: Json; tamper?: boolean; offerStatus?: number; down?: boolean } = {}): void {
  primeHostOwnedLists({ icannRules: ["com"], specification13Tlds: [] });
  const input = `${b64(JSON.stringify({ alg: "EdDSA", kid: "k" }))}.${b64(JSON.stringify(signed))}`;
  const jws = `${input}.${b64(sign(null, Buffer.from(input), privateKey))}`;
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
  mock.method(globalThis, "fetch", async (raw: string | URL | Request) => {
    const { pathname } = new URL(String(raw));
    if (pathname === "/.well-known/vacation-rental.json") {
      return json({
        protocol: "vacation-rental-protocol", protocol_version: "0.1", canonical_domain: DOMAIN,
        jwks_url: `https://${DOMAIN}/.well-known/jwks.json`,
        verified_stay_offer_endpoint: `https://${DOMAIN}/api/verified-stay-offer`,
      });
    }
    if (pathname === "/.well-known/jwks.json") return json({ keys: [JWK] });
    if (pathname === "/api/verified-stay-offer") {
      if (opts.down) throw new DOMException("timed out", "TimeoutError");
      if (opts.offerStatus) return json({ error: "availability_unverifiable" }, opts.offerStatus);
      return json({
        offer: signed, signature: { jws: opts.tamper ? `${jws.slice(0, -6)}AAAAAA` : jws }, ...opts.unsigned,
      });
    }
    return json({}, 404);
  });
}

async function ask(surface: (typeof SURFACES)[number], language: string): Promise<Json> {
  const res = (await handleJsonRpc({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: {
      name: "vrp_get_verified_stay_offer",
      arguments: { domain: DOMAIN, checkIn: STAY.check_in, checkOut: STAY.check_out, guests: STAY.guests, language },
    },
  }, { agent: "test", mcpEndpointUrl: "https://example.test/mcp", surface })) as unknown as { result: Json };
  return res.result;
}

/** Everything the result says to the guest: the chat text, the structured message. */
function guestText(result: Json): string {
  const body = result.structuredContent as Json;
  return String(body.guest_message ?? body.agent_citation?.guest_message ?? result.content[0].text);
}

/** What the card prints for this result. */
function cardText(result: Json): { text: string; dir?: string; html: string } {
  const root: Json = { innerHTML: "", querySelectorAll: () => [] };
  const window: Json = Object.assign(new EventTarget(), {
    openai: { toolResponseMetadata: { mcp_tool_result: result } }, parent: { postMessage() {} },
  });
  const html = VERIFIED_STAY_OFFER_HTML;
  const source = html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));
  class Clock extends Date { static now() { return NOW; } }
  runInNewContext(source, {
    window, URL, Intl, Date: Clock, setTimeout: () => 0, clearTimeout: () => {},
    document: { getElementById: (id: string) => (id === "root" ? root : null), title: "" },
    navigator: { language: "en" },
  });
  return { text: String(root.textContent ?? ""), dir: root.dir, html: String(root.innerHTML) };
}

const NO = 0, UNKNOWN = 1, PRICE = 2, EXPIRED = 3;
const DENIED = "permission";

const CASES: Array<{ name: string; says: number | typeof DENIED; available: boolean | null | undefined; serve: () => void }> = [
  { name: "an explicit signed no", says: NO, available: false, serve: () => serve(offer({ availability: { available: false, reason: "not_available" }, agent_permission: { may_quote_as_official_direct_offer: false } })) },
  { name: "no signed availability, an unsigned yes", says: UNKNOWN, available: null, serve: () => serve(offer({}, ["availability"]), { unsigned: { availability: { available: true } } }) },
  { name: "no signed availability, an unsigned no with other dates", says: UNKNOWN, available: null, serve: () => serve(offer({}, ["availability"]), { unsigned: { availability: { available: false }, host_alternatives: { next_available: { check_in: "2031-03-01", check_out: "2031-03-03" } } } }) },
  { name: 'availability as the string "false"', says: UNKNOWN, available: null, serve: () => serve(offer({ availability: { available: "false" } })) },
  { name: "availability null", says: UNKNOWN, available: null, serve: () => serve(offer({ availability: { available: null } })) },
  { name: "the host could not confirm its own calendar", says: UNKNOWN, available: null, serve: () => serve(offer({ availability: { available: false, reason: "calendar_sync_stale" }, agent_permission: { may_quote_as_official_direct_offer: false } })) },
  { name: "another guest count", says: UNKNOWN, available: undefined, serve: () => serve(offer({ request: { ...STAY, guests: 3 } })) },
  { name: "other dates", says: UNKNOWN, available: undefined, serve: () => serve(offer({ request: { ...STAY, check_in: "2031-02-13" } })) },
  { name: "a signed no for other dates", says: UNKNOWN, available: undefined, serve: () => serve(offer({ request: { ...STAY, check_in: "2031-02-13" }, availability: { available: false, reason: "not_available" } })) },
  { name: "expired", says: EXPIRED, available: undefined, serve: () => serve(offer({ generated_at: iso(NOW - 900_000), valid_until: iso(NOW) })) },
  { name: "an invalid signature", says: UNKNOWN, available: undefined, serve: () => serve(offer(), { tamper: true }) },
  { name: "generated 61 seconds ahead", says: UNKNOWN, available: undefined, serve: () => serve(offer({ generated_at: iso(NOW + 61_000), valid_until: iso(NOW + 600_000) })) },
  { name: "a lifetime of 901 seconds", says: UNKNOWN, available: undefined, serve: () => serve(offer({ generated_at: iso(NOW - 1000), valid_until: iso(NOW + 900_000) })) },
  { name: "the host answers 503", says: UNKNOWN, available: undefined, serve: () => serve(offer(), { offerStatus: 503 }) },
  { name: "the host times out", says: UNKNOWN, available: undefined, serve: () => serve(offer(), { down: true }) },
  { name: "no price, and the permission withheld with it", says: PRICE, available: true, serve: () => serve(offer({ price: { currency: "EUR", total: null, exact: false }, agent_permission: { may_quote_as_official_direct_offer: false } })) },
  { name: "a total that is not exact", says: PRICE, available: true, serve: () => serve(offer({ price: { currency: "EUR", total: 900, exact: false } })) },
  { name: "an exact price the host does not allow to be quoted", says: DENIED, available: true, serve: () => serve(offer({ agent_permission: { may_quote_as_official_direct_offer: false } })) },
];

describe("a signed offer: the guest hears yes, no or unknown", () => {
  beforeEach(() => mock.timers.enable({ apis: ["Date"], now: NOW }));
  afterEach(() => { mock.timers.reset(); mock.restoreAll(); });

  for (const surface of SURFACES) for (const c of CASES) {
    it(`${surface}: ${c.name}, in twelve languages`, async () => {
      for (const language of LANGUAGES) {
        c.serve();
        const result = await ask(surface, language);
        const own = SENTENCES[language];
        const text = guestText(result);
        const card = cardText(result);
        if (c.says === DENIED) {
          for (const sentence of own) assert.notEqual(text, sentence, language);
        } else {
          assert.equal(text, own[c.says as number], `${language}: chat`);
        }
        assert.equal(card.text, text, `${language}: card`);
        assert.equal(card.dir, language === "ar" ? "rtl" : "ltr", `${language}: direction`);

        const body = result.structuredContent as Json;
        const summary = surface === "full" ? body.official_offer_summary : body;
        const expected = surface === "chatgpt" && c.available === null ? undefined : c.available;
        assert.equal(summary?.available, expected, `${language}: available`);
        if (c.says === UNKNOWN || c.says === EXPIRED) {
          assert.equal(summary?.availability ?? body.availability, "unknown");
          assert.equal(body.agent_next_step, undefined, "no other dates are suggested without a no");
          assert.equal(body.host_alternatives, undefined);
        }
        const all = JSON.stringify(result.structuredContent) + result.content[0].text + card.html;
        assert.ok(!all.includes(LINK), `${language}: no booking link`);
        assert.doesNotMatch(all, /"total":\s*900|900[  ]?€|€[  ]?900/, `${language}: no total`);
      }
      mock.restoreAll();
    });
  }

  const QUOTEABLE: Array<[string, Json, RegExp]> = [
    ["a valid offer", {}, /900/],
    ["a valid offer in minor units", { price: { currency: "EUR", total: 29100, agent_total: 29100, exact: true, minor_unit: true } }, /291/],
    ["a minor-unit offer in a currency without decimals", { price: { currency: "JPY", total: 29100, agent_total: 29100, exact: true, minor_unit: true } }, /29[.,\s  ’]?100/],
    ["generated 60 seconds ahead", { generated_at: iso(NOW + 60_000), valid_until: iso(NOW + 600_000) }, /900/],
    ["a lifetime of 900 seconds", { generated_at: iso(NOW - 1000), valid_until: iso(NOW + 899_000) }, /900/],
  ];
  for (const surface of SURFACES) for (const [name, overrides, amount] of QUOTEABLE) {
    it(`${surface}: ${name} is still quoted with its link, in twelve languages`, async () => {
      for (const language of LANGUAGES) {
        serve(offer(overrides));
        const result = await ask(surface, language);
        const body = result.structuredContent as Json;
        const summary = surface === "full" ? body.official_offer_summary : body;
        assert.equal(summary.available, true);
        assert.equal(summary.bookable, true);
        assert.equal(summary.direct_booking_url, LINK);
        const price = summary.price as Json;
        assert.equal(price.total, name.includes("minor units") ? 291 : name.includes("decimals") ? 29100 : 900);
        if (surface === "chatgpt") {
          const western = String(body.guest_message).replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d))).replace(/٬/g, ",");
          assert.match(western, amount, language);
        }
        for (const sentence of SENTENCES[language]) assert.notEqual(result.content[0].text, sentence);
      }
      mock.restoreAll();
    });
  }
});

// ── Search and availability over the registry ────────────────────────────────

type Row = Json;
const ERROR = { code: "57014", message: "canceling statement due to statement timeout" };

/** A read-only stand-in for the database. `fail` makes one table's reads fail. */
class Query {
  private one = false;
  private ids: unknown[] = [];
  constructor(private rows: Row[], private fail: (ids: unknown[]) => unknown) {}
  select() { return this; } order() { return this; } limit() { return this; } or() { return this; } neq() { return this; }
  eq(k: string, v: unknown) { this.ids.push(v); return this.where((r) => r[k] === v); }
  in(k: string, v: unknown[]) { return this.where((r) => v.includes(r[k])); }
  lt(k: string, v: string) { return this.where((r) => String(r[k]) < v); }
  gt(k: string, v: string) { return this.where((r) => String(r[k]) > v); }
  lte(k: string, v: string) { return this.where((r) => String(r[k]) <= v); }
  gte(k: string, v: string | number) { return this.where((r) => (typeof v === "number" ? Number(r[k]) >= v : String(r[k]) >= v)); }
  where(f: (r: Row) => boolean) { this.rows = this.rows.filter(f); return this; }
  range(a: number, b: number) { this.rows = this.rows.slice(a, b + 1); return this; }
  single() { this.one = true; return this; }
  maybeSingle() { return this.single(); }
  then(ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) {
    const failure = this.fail(this.ids);
    if (failure === "throw") return Promise.reject(new Error("fetch failed")).then(ok, bad);
    if (failure === "malformed") return Promise.resolve({ data: null, error: null }).then(ok);
    if (failure) return Promise.resolve({ data: null, error: failure }).then(ok);
    return Promise.resolve({ data: this.one ? this.rows[0] ?? null : this.rows, error: null }).then(ok);
  }
}

const SEARCH = { guests: 2, region: "Skåne", checkIn: "2031-06-10", checkOut: "2031-06-13" };

function registry(names: string[]): Record<string, Row[]> {
  return {
    properties: names.map((id) => ({
      id, name: id, domain: null, published: true, region: "Skåne", city: "Testby", country: "Sweden",
      max_guests: 6, min_nights: 1, max_nights: null, currency: "SEK", buffer_nights_before: 0, buffer_nights_after: 0,
      channex_property_id: null,
    })),
    property_price_blocks: names.map((property_id) => ({
      property_id, guests: 6, low_weekday: 100, low_weekend: 100, high_weekday: 100, high_weekend: 100,
      low_week: null, high_week: null, low_two_weeks: null, high_two_weeks: null,
    })),
    property_seasons: names.map((property_id) => ({ property_id, name: "All", date_from: "2031-01-01", date_to: "2031-12-31", type: "low" })),
  };
}

type Fail = { table: string; id?: string; how?: unknown };
function clients(tables: Record<string, Row[]>, fails: Fail[] = []): ToolClients {
  const client = {
    from: (table: string) => new Query(tables[table] ?? [], (ids) =>
      fails.find((f) => f.table === table && (!f.id || ids.includes(f.id)) && (f.how ?? ERROR))?.how ??
      (fails.some((f) => f.table === table && !f.how && (!f.id || ids.includes(f.id))) ? ERROR : null)),
    rpc: async (_name: string, args: Row) =>
      fails.some((f) => f.table === "rpc" && (!f.id || f.id === args.p_property_id)) ? { data: null, error: ERROR } : { data: null, error: null },
  };
  return { supabase: client, reader: client } as unknown as ToolClients;
}

async function search(surface: (typeof SURFACES)[number], tables: Record<string, Row[]>, fails: Fail[] = []) {
  const raw = await executeTool("hemmabo_search_properties", SEARCH, clients(tables, fails));
  const result = surface === "chatgpt" ? shapeChatgptToolResult("hemmabo_search_properties", raw) : raw;
  return { isError: result.isError, body: JSON.parse(result.content[0].text) as Json };
}
async function check(tables: Record<string, Row[]>, fails: Fail[] = [], id = "a") {
  const result = await executeTool("hemmabo_check_availability",
    { propertyId: id, checkIn: SEARCH.checkIn, checkOut: SEARCH.checkOut, guests: 2 }, clients(tables, fails));
  return { isError: result.isError, body: JSON.parse(result.content[0].text) as Json };
}

/** Exactly these outcomes are put into words, each in every language. */
function saysOnly(body: Json, ...codes: string[]): void {
  assert.deepEqual(Object.keys(body.guestMessages ?? {}).sort(), [...codes].sort());
  const column: Record<string, number> = { not_available: NO, availability_unknown: UNKNOWN, price_not_exact: PRICE };
  for (const code of codes) {
    assert.deepEqual(Object.keys(body.guestMessages[code]).sort(), [...LANGUAGES].sort());
    if (code in column) for (const l of LANGUAGES) assert.equal(body.guestMessages[code][l], SENTENCES[l][column[code]]);
  }
}
const ASKS_TO_CHANGE = /Ask whether the guest can change|unavailable and the host node|Offer the alternativeDates/;

describe("hemmabo_search_properties and hemmabo_check_availability keep unknown apart from no", () => {
  beforeEach(() => mock.method(console, "error", () => {}));
  afterEach(() => mock.restoreAll());

  const TAKEN: Array<[string, string, Row]> = [
    ["blocked dates", "property_blocked_dates", { property_id: "a", start_date: "2031-06-01", end_date: "2031-06-30", source: "manual" }],
    ["a booking", "bookings", { property_id: "a", check_in_date: "2031-06-09", check_out_date: "2031-06-12", status: "confirmed" }],
    ["a checkout in progress", "booking_locks", { id: "l", property_id: "a", check_in: "2031-06-09", check_out: "2031-06-12", locked_until: "2999-01-01T00:00:00Z" }],
  ];
  for (const [name, table, row] of TAKEN) {
    it(`${name} is still a plain no`, async () => {
      for (const surface of SURFACES) {
        const { body } = await search(surface, { ...registry(["a"]), [table]: [row] });
        assert.deepEqual(body.properties, []);
        assert.equal(body.unavailableMatches[0].available, false);
        assert.equal(body.unverifiedMatches, undefined);
        saysOnly(body, "not_available");
      }
      const { isError, body } = await check({ ...registry(["a"]), [table]: [row] });
      assert.equal(isError, undefined);
      assert.equal(body.available, false);
      saysOnly(body, "not_available");
    });
  }

  for (const table of ["property_blocked_dates", "bookings", "booking_locks", "property_smart_pricing", "rpc"]) {
    for (const how of table === "rpc" || table === "property_smart_pricing" ? [undefined] : [undefined, "throw", "malformed"]) {
      it(`a ${how ?? "failed"} read of ${table} is unknown, never taken and never free`, async () => {
        for (const surface of SURFACES) {
          const { body } = await search(surface, registry(["a"]), [{ table, how }]);
          assert.deepEqual(body.properties, []);
          assert.deepEqual(body.unavailableMatches, []);
          assert.equal(body.unverifiedMatches.length, 1);
          assert.equal(body.unverifiedMatches[0].availability, "unknown");
          assert.ok(!("available" in body.unverifiedMatches[0]));
          saysOnly(body, "availability_unknown");
          assert.doesNotMatch(body.agentGuidance, ASKS_TO_CHANGE);
          assert.match(body.unconfirmedGuidance, /not a no/);
        }
        const { isError, body } = await check(registry(["a"]), [{ table, how }]);
        assert.equal(isError, true);
        assert.equal(body.available, null);
        assert.equal(body.availability, "unknown");
        assert.equal(body.alternativeDates, undefined);
        saysOnly(body, "availability_unknown");
      });
    }
  }

  it("a calendar sync that is stale or unread is unknown in both tools", async () => {
    const tables = registry(["a"]);
    tables.properties[0].channex_property_id = "mapped";
    for (const fails of [[], [{ table: "property_channex_sync_state" }]] as Fail[][]) {
      for (const surface of SURFACES) {
        const { body } = await search(surface, tables, fails);
        assert.deepEqual(body.properties, []);
        assert.equal(body.unverifiedMatches.length, 1);
        saysOnly(body, "availability_unknown");
      }
      const { isError, body } = await check(tables, fails);
      assert.equal(isError, true);
      assert.equal(body.available, null);
      saysOnly(body, "availability_unknown");
    }
  });

  it("no price, or a price source that cannot be read, is a price answer and stays out of the results", async () => {
    const unpriced = { ...registry(["a"]), property_price_blocks: [] };
    const cases: Array<[Record<string, Row[]>, Fail[]]> = [
      [unpriced, []],
      ...["property_price_blocks", "property_seasons", "property_channel_discounts", "property_stay_discounts"]
        .map((table): [Record<string, Row[]>, Fail[]] => [registry(["a"]), [{ table }]]),
    ];
    for (const surface of SURFACES) for (const [tables, fails] of cases) {
      const { body } = await search(surface, tables, fails);
      assert.deepEqual(body.properties, []);
      assert.deepEqual(body.unavailableMatches, []);
      assert.equal(body.priceUnconfirmed, 1, JSON.stringify(fails));
      saysOnly(body, "price_not_exact");
      assert.doesNotMatch(body.agentGuidance, ASKS_TO_CHANGE);
      assert.doesNotMatch(JSON.stringify(body), /publicTotal|"total"/);
    }
  });

  it("a stay longer than the host's maximum names the maximum, not taken dates", async () => {
    const tables = registry(["a"]);
    tables.properties[0].max_nights = 2;
    const { body } = await search("full", tables);
    assert.equal(body.unavailableMatches[0].reasonCode, "max_nights_violation");
    assert.equal(body.unavailableMatches[0].maximumNights, 2);
    assert.match(body.agentGuidance, /longer than the property's maximum/);
  });

  it("no match, a failed registry read and an unknown id are three different answers", async () => {
    for (const surface of SURFACES) {
      const none = await search(surface, registry([]));
      assert.equal(none.isError, undefined);
      saysOnly(none.body, "no_match");
      const broken = await search(surface, registry(["a"]), [{ table: "properties" }]);
      assert.equal(broken.isError, true);
      assert.equal(broken.body.reasonCode, "search_failed");
      saysOnly(broken.body, "search_failed");
      assert.notEqual(broken.body.guestMessages.search_failed.sv, none.body.guestMessages.no_match.sv);
    }
    const unread = await check(registry(["a"]), [{ table: "properties" }]);
    assert.equal(unread.body.availability, "unknown");
    assert.doesNotMatch(JSON.stringify(unread.body), /not found/i);
    assert.match((await check(registry(["a"]), [], "other")).body.error, /not found/i);
  });

  it("mixed answers stay apart: one free, one taken, one unread, one without a price", async () => {
    const mixed = (names: string[]) => {
      const tables = registry(names);
      tables.property_blocked_dates = [{ property_id: "taken", start_date: "2031-06-01", end_date: "2031-06-30", source: "manual" }];
      tables.property_price_blocks = tables.property_price_blocks.filter((b) => b.property_id !== "unpriced");
      return tables;
    };
    const fails = [{ table: "bookings", id: "unread" }];
    for (const surface of SURFACES) {
      const some = (await search(surface, mixed(["free", "taken", "unread", "unpriced"]), fails)).body;
      assert.deepEqual(some.properties.map((p: Row) => p.name), ["free"]);
      assert.deepEqual(some.unavailableMatches.map((p: Row) => p.name), ["taken"]);
      assert.deepEqual(some.unverifiedMatches.map((p: Row) => p.name), ["unread"]);
      assert.equal(some.priceUnconfirmed, 1);
      assert.match(some.agentGuidance, /^Each result is a matching host domain/);
      saysOnly(some, "availability_unknown", "price_not_exact");

      const none = (await search(surface, mixed(["taken", "unread", "unpriced"]), fails)).body;
      saysOnly(none, "not_available", "availability_unknown", "price_not_exact");
      assert.match(none.unconfirmedGuidance, /unverifiedMatches \(1\).*priceUnconfirmed \(1\)/);
      assert.match(none.agentGuidance, /could not be confirmed/);
      assert.doesNotMatch(none.agentGuidance, ASKS_TO_CHANGE);
    }
  });

  it("when every home was read and is free, nothing is added to the answer", async () => {
    const { body } = await search("full", registry(["a", "b"]));
    assert.equal(body.properties.length, 2);
    for (const key of ["unverifiedMatches", "priceUnconfirmed", "guestMessages", "unconfirmedGuidance"]) assert.ok(!(key in body), key);
  });
});
