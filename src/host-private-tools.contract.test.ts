/**
 * The private host tools against the shared A/B/C contract, version 1
 * (CEO order 2026-12-19). B is simulated here (src/host-private-fixture.ts):
 * this proves what C passes on and how it words it, not B's real rules.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { HostServiceError, type HostContext, type HostStayService } from "../lib/host-private/contract.js";
import { HOST_LANGUAGES, HOST_STRINGS } from "../lib/host-private/i18n.js";
import { runHostTool, type HostToolResult } from "../lib/host-private/tools.js";
import { createFixture, standardProperties, type FixtureProperty } from "./host-private-fixture.js";

const NOW = new Date("2027-01-20T10:00:00Z");

function setup(mutate?: (props: FixtureProperty[]) => void) {
  const props = standardProperties();
  mutate?.(props);
  const fx = createFixture({ now: () => NOW, properties: props });
  return { fx, hostA: fx.hostContext("acct-host-a"), hostB: fx.hostContext("acct-host-b") };
}

const text = (r: HostToolResult) => r.content.map((c) => c.text).join("\n");
const sc = (r: HostToolResult) => r.structuredContent as Record<string, any>;
const json = (r: HostToolResult) => JSON.stringify(r);

const EXAMPLE = { propertyId: "p-1", checkIn: "2027-02-05", checkOut: "2027-02-07", guests: 2 };

describe("shared example: p-1, 2 guests, 2027-02-05 to 2027-02-07, minimum 3 nights, 2 950 SEK a night", () => {
  it("history: the recorded row says min_nights with 3 required, and nothing about the guest", async () => {
    const { fx, hostA } = setup();
    const r = await runHostTool("hemmabo_list_host_knocks", { propertyId: "p-1", from: "2027-02-01", to: "2027-03-01", language: "sv" }, hostA, fx.service, NOW);
    assert.equal(r.isError, undefined);
    assert.deepEqual(sc(r).items, [
      { check_in: "2027-02-05", check_out: "2027-02-07", guests: 2, observed_at: "2027-01-15T12:00:00.000Z", outcome_code: "min_nights", min_nights_required: 3 },
    ]);
    assert.equal(sc(r).kind, "history");
    assert.equal(sc(r).truncated, false);
    assert.match(text(r), /2 nätter, 2 gäster: för kort vistelse, minst 3 nätter krävdes/);
    assert.match(text(r), /Då \(/);
    assert.match(text(r), /kan vara automatisk/);
    for (const leak of ["should-never-pass", "203.0.113.7", "k-internal-1", "acct-host-a"]) assert.ok(!json(r).includes(leak), leak);
  });

  it("an explicit extra night: requested stays min_nights without price or link; the alternative is 3 nights, 8850 SEK", async () => {
    const { fx, hostA } = setup();
    const r = await runHostTool("hemmabo_check_host_stay", { ...EXAMPLE, tryOneExtraNight: true, language: "sv" }, hostA, fx.service, NOW);
    const s = sc(r);
    assert.equal(s.kind, "current_check");
    assert.equal(s.requested.outcome_code, "min_nights");
    assert.equal(s.requested.min_nights_required, 3);
    assert.equal(s.requested.total, null);
    assert.equal(s.requested.booking_url, null);
    assert.equal(s.alternative_status, "checked");
    assert.equal(s.alternative.check_in, "2027-02-05");
    assert.equal(s.alternative.check_out, "2027-02-08");
    assert.equal(s.alternative.nights, 3);
    assert.equal(s.alternative.outcome_code, "bookable");
    assert.equal(s.alternative.total, "8850");
    assert.equal(s.alternative.currency, "SEK");
    assert.equal(s.alternative.booking_url, null);
    assert.equal(s.alternative.price_basis, "current_rules_no_price_guarantee");
    assert.equal(s.requested.price_basis, null);
    const t = text(r);
    assert.match(t, /5 feb\. 2027 – 7 feb\. 2027/);
    assert.match(t, /avresa 8 feb\. 2027/);
    assert.match(t, /totalt för hela vistelsen 8\s850,00\skr/);
    assert.match(t, /prisuppgift utan prisgaranti/);
    assert.match(t, /ingen giltig bokningslänk/);
  });

  it("without the host asking, no night is added, even if B sends one", async () => {
    const { fx, hostA } = setup();
    const eager: HostStayService = {
      listKnocks: fx.service.listKnocks,
      async checkStay(h, a) {
        const r = await fx.service.checkStay(h, { ...a, try_one_extra_night: true });
        return r;
      },
    };
    const r = await runHostTool("hemmabo_check_host_stay", EXAMPLE, hostA, eager, NOW);
    assert.equal(sc(r).alternative, null);
    assert.equal(sc(r).alternative_status, "not_requested");
    assert.ok(!text(r).includes("2027") || !/extra|Feb 8, 2027/.test(text(r)));
  });

  it("with a one-night minimum the original stay is 5900", async () => {
    const { fx, hostA } = setup((p) => (p[0]!.minNights = 1));
    const r = await runHostTool("hemmabo_check_host_stay", EXAMPLE, hostA, fx.service, NOW);
    assert.equal(sc(r).requested.outcome_code, "bookable");
    assert.equal(sc(r).requested.total, "5900");
  });

  it("an expensive third night changes the total (B's number, passed on exactly)", async () => {
    const { fx, hostA } = setup((p) => (p[0]!.nightlyByDate = { "2027-02-07": "4100.50" }));
    const r = await runHostTool("hemmabo_check_host_stay", { ...EXAMPLE, tryOneExtraNight: true }, hostA, fx.service, NOW);
    assert.equal(sc(r).alternative.total, "10000.5");
    assert.match(text(r), /10,000\.50/);
  });

  it("third night blocked: the alternative is reported as not bookable, without price", async () => {
    const { fx, hostA } = setup((p) => (p[0]!.blocked = ["2027-02-07"]));
    const r = await runHostTool("hemmabo_check_host_stay", { ...EXAMPLE, tryOneExtraNight: true }, hostA, fx.service, NOW);
    assert.equal(sc(r).alternative.outcome_code, "calendar_conflict");
    assert.equal(sc(r).alternative.total, null);
  });
});

describe("links and prices C refuses to pass on", () => {
  it("a link and price B sends for a denied stay are dropped", async () => {
    const { fx, hostA } = setup((p) => (p[0]!.linkMode = "leaky"));
    const r = await runHostTool("hemmabo_check_host_stay", EXAMPLE, hostA, fx.service, NOW);
    assert.equal(sc(r).requested.booking_url, null);
    assert.equal(sc(r).requested.valid_until, null);
    assert.equal(sc(r).requested.total, null);
    assert.equal(sc(r).requested.currency, null);
    assert.equal(sc(r).requested.link_withheld, true);
    assert.ok(!json(r).includes("https://"));
  });

  it("an expired offer's link is dropped; the price stays marked without guarantee", async () => {
    const { fx, hostA } = setup((p) => ((p[0]!.linkMode = "expired"), (p[0]!.minNights = 1)));
    const r = await runHostTool("hemmabo_check_host_stay", EXAMPLE, hostA, fx.service, NOW);
    assert.equal(sc(r).requested.booking_url, null);
    assert.equal(sc(r).requested.link_withheld, true);
    assert.equal(sc(r).requested.price_basis, "current_rules_no_price_guarantee");
    assert.ok(!json(r).includes("https://"));
  });

  it("a link on another domain (unknown source) is dropped", async () => {
    const { fx, hostA } = setup((p) => ((p[0]!.linkMode = "foreign"), (p[0]!.minNights = 1)));
    const r = await runHostTool("hemmabo_check_host_stay", EXAMPLE, hostA, fx.service, NOW);
    assert.equal(sc(r).requested.booking_url, null);
    assert.equal(sc(r).requested.link_withheld, true);
    assert.ok(!json(r).includes("elsewhere.example"));
  });

  it("even a well-formed link on the property's own domain with time left is never passed on (read-only check)", async () => {
    const { fx, hostA } = setup((p) => ((p[0]!.linkMode = "verified"), (p[0]!.minNights = 1)));
    const r = await runHostTool("hemmabo_check_host_stay", { ...EXAMPLE, language: "en" }, hostA, fx.service, NOW);
    assert.equal(sc(r).requested.booking_url, null);
    assert.equal(sc(r).requested.valid_until, null);
    assert.equal(sc(r).requested.link_withheld, true);
    assert.equal(sc(r).requested.total, "5900");
    assert.ok(!json(r).includes("https://"));
    assert.match(text(r), /price information without a price guarantee, nothing is booked; no valid booking link/);
  });

  it("review 2026-12-19 point 5: a link on the right domain for other dates and nine guests is not called verified", async () => {
    const { fx, hostA } = setup((p) => (p[0]!.minNights = 1));
    const wrong: HostStayService = {
      listKnocks: fx.service.listKnocks,
      async checkStay(h, a) {
        const r = await fx.service.checkStay(h, a);
        return {
          ...r,
          requested: {
            ...r.requested,
            booking_url: "https://provhuset.example/book?in=2027-03-01&out=2027-03-09&guests=9",
            valid_until: "2027-01-20T11:00:00Z",
          },
        };
      },
    };
    const r = await runHostTool("hemmabo_check_host_stay", EXAMPLE, hostA, wrong, NOW);
    assert.equal(sc(r).requested.booking_url, null);
    assert.equal(sc(r).requested.valid_until, null);
    assert.ok(!json(r).includes("guests=9"));
    assert.ok(!/verifierad|verified/.test(text(r)));
  });

  it("an outcome code outside the contract becomes unknown; extra fields from B never pass", async () => {
    const { fx, hostA } = setup((p) => (p[0]!.extraFields = { guest_email: "x@example.invalid", internal_key: "k-123" }));
    const weird: HostStayService = {
      listKnocks: fx.service.listKnocks,
      async checkStay(h, a) {
        const r = await fx.service.checkStay(h, a);
        return { ...r, requested: { ...r.requested, outcome_code: "sold_elsewhere" as never } };
      },
    };
    const r = await runHostTool("hemmabo_check_host_stay", EXAMPLE, hostA, weird, NOW);
    assert.equal(sc(r).requested.outcome_code, "unknown");
    assert.ok(!json(r).includes("x@example.invalid"));
    assert.ok(!json(r).includes("k-123"));
  });

  it("an answer for other dates than asked is refused as unreadable, not shown", async () => {
    const { fx, hostA } = setup();
    const shifted: HostStayService = {
      listKnocks: fx.service.listKnocks,
      async checkStay(h, a) {
        const r = await fx.service.checkStay(h, a);
        return { ...r, requested: { ...r.requested, check_out: "2027-02-09", nights: 4 } };
      },
    };
    const r = await runHostTool("hemmabo_check_host_stay", EXAMPLE, hostA, shifted, NOW);
    assert.equal(sc(r).error, "temporarily_unavailable");
  });

  it("an unknown first result is not followed by an extra-night check", async () => {
    const { fx, hostA } = setup((p) => (p[0]!.unknownOutcome = true));
    const r = await runHostTool("hemmabo_check_host_stay", { ...EXAMPLE, tryOneExtraNight: true }, hostA, fx.service, NOW);
    assert.equal(sc(r).requested.outcome_code, "unknown");
    assert.equal(sc(r).alternative, null);
    assert.equal(sc(r).alternative_status, "unavailable_to_check");
  });
});

describe("access: identity from the server, never from arguments", () => {
  it("another host's property and a property that does not exist get the same answer", async () => {
    const { fx, hostB } = setup();
    const a = await runHostTool("hemmabo_check_host_stay", EXAMPLE, hostB, fx.service, NOW);
    const b = await runHostTool("hemmabo_check_host_stay", { ...EXAMPLE, propertyId: "p-nope" }, hostB, fx.service, NOW);
    assert.deepEqual(a, b);
    assert.equal(sc(a).error, "access_denied");
  });

  it("B's own access check stops a call even if C's list says yes (revoked in between)", async () => {
    const { fx, hostA } = setup();
    const stale: HostContext = { ...hostA, account_ref: "acct-revoked" };
    const r = await runHostTool("hemmabo_list_host_knocks", { propertyId: "p-1", from: "2027-02-01", to: "2027-03-01" }, stale, fx.service, NOW);
    assert.equal(sc(r).error, "access_denied");
  });

  for (const extra of [{ hostId: "acct-host-b" }, { apiKey: "secret" }, { serviceUrl: "https://evil.example" }, { domain: "casaprova.example" }]) {
    it(`an argument the tool does not have is refused: ${Object.keys(extra)[0]}`, async () => {
      const { fx, hostA } = setup();
      const r = await runHostTool("hemmabo_check_host_stay", { ...EXAMPLE, ...extra }, hostA, fx.service, NOW);
      assert.equal(sc(r).error, "invalid_input");
      assert.equal(fx.counters.calls, 0);
    });
  }
});

describe("asking instead of guessing", () => {
  it("several properties and none named: the tool asks which", async () => {
    const { fx, hostA } = setup();
    const r = await runHostTool("hemmabo_check_host_stay", { checkIn: "2027-02-05", checkOut: "2027-02-07", guests: 2 }, hostA, fx.service, NOW);
    assert.equal(sc(r).status, "needs_clarification");
    assert.deepEqual(sc(r).options, [{ propertyId: "p-1", name: "Provhuset" }, { propertyId: "p-2", name: "Sjöstugan" }]);
    assert.equal(fx.counters.calls, 0);
  });

  it("one property: it is used without asking", async () => {
    const { fx, hostB } = setup();
    const r = await runHostTool("hemmabo_list_host_knocks", { from: "2027-02-01", to: "2027-03-01" }, hostB, fx.service, NOW);
    assert.equal(sc(r).property.propertyId, "p-9");
  });

  for (const [label, args, missing] of [
    ["no year", { ...EXAMPLE, checkIn: "02-05", checkOut: "02-07" }, ["checkIn", "checkOut"]],
    ["a date that does not exist", { ...EXAMPLE, checkIn: "2027-02-30" }, ["checkIn"]],
    ["departure before arrival", { ...EXAMPLE, checkOut: "2027-02-04" }, ["checkIn", "checkOut"]],
    ["no guests", { propertyId: "p-1", checkIn: "2027-02-05", checkOut: "2027-02-07" }, ["guests"]],
  ] as const) {
    it(`${label}: the tool asks`, async () => {
      const { fx, hostA } = setup();
      const r = await runHostTool("hemmabo_check_host_stay", args, hostA, fx.service, NOW);
      assert.equal(sc(r).status, "needs_clarification");
      assert.deepEqual(sc(r).missing, missing);
      assert.equal(fx.counters.calls, 0);
    });
  }

  it("a range over 31 days is refused before B is called", async () => {
    const { fx, hostA } = setup();
    const r = await runHostTool("hemmabo_list_host_knocks", { propertyId: "p-1", from: "2027-02-01", to: "2027-03-05" }, hostA, fx.service, NOW);
    assert.equal(sc(r).reason, "range_too_long");
    assert.equal(fx.counters.calls, 0);
  });

  it("tryOneExtraNight as a string is refused", async () => {
    const { fx, hostA } = setup();
    const r = await runHostTool("hemmabo_check_host_stay", { ...EXAMPLE, tryOneExtraNight: "true" }, hostA, fx.service, NOW);
    assert.equal(sc(r).error, "invalid_input");
  });
});

describe("no requests versus unreadable", () => {
  it("zero hits says no recorded requests", async () => {
    const { fx, hostA } = setup();
    const r = await runHostTool("hemmabo_list_host_knocks", { propertyId: "p-2", from: "2027-02-01", to: "2027-03-01", language: "en" }, hostA, fx.service, NOW);
    assert.deepEqual(sc(r).items, []);
    assert.match(text(r), /^No recorded requests with arrival/);
  });

  it("an unreadable source is never shown as zero requests", async () => {
    const { fx, hostA } = setup((p) => (p[1]!.calendarReadable = false));
    const r = await runHostTool("hemmabo_list_host_knocks", { propertyId: "p-2", from: "2027-02-01", to: "2027-03-01", language: "en" }, hostA, fx.service, NOW);
    assert.equal(r.isError, true);
    assert.equal(sc(r).error, "temporarily_unavailable");
    assert.match(text(r), /does not mean there were no requests/);
    assert.equal(sc(r).items, undefined);
  });

  it("B's own error class with the agreed name and code keeps its code; another name does not", async () => {
    const { hostA } = setup();
    class HostServiceError extends Error { readonly code = "access_denied"; constructor() { super("x"); this.name = "HostServiceError"; } }
    const foreign: HostStayService = {
      async listKnocks() { throw new HostServiceError(); },
      async checkStay() { throw Object.assign(new Error("y"), { name: "OtherError", code: "access_denied" }); },
    };
    const a = await runHostTool("hemmabo_list_host_knocks", { propertyId: "p-1", from: "2027-02-01", to: "2027-03-01" }, hostA, foreign, NOW);
    assert.equal(sc(a).error, "access_denied");
    const b = await runHostTool("hemmabo_check_host_stay", EXAMPLE, hostA, foreign, NOW);
    assert.equal(sc(b).error, "temporarily_unavailable");
  });

  it("an unexpected failure in B leaks nothing", async () => {
    const { hostA } = setup();
    const broken: HostStayService = {
      async listKnocks() { throw new Error("relation agent_knocks: password=hunter2 host=db.internal"); },
      async checkStay() { throw new HostServiceError("temporarily_unavailable"); },
    };
    const r = await runHostTool("hemmabo_list_host_knocks", { propertyId: "p-1", from: "2027-02-01", to: "2027-03-01" }, hostA, broken, NOW);
    assert.equal(sc(r).error, "temporarily_unavailable");
    assert.ok(!json(r).includes("hunter2"));
    assert.ok(!json(r).includes("db.internal"));
  });

  it("review 2026-12-19 point 4: 50 rows C cannot show, truncated: never 'no requests'", async () => {
    const { hostA } = setup();
    const bad: HostStayService = {
      async listKnocks() {
        return {
          version: 1,
          items: Array.from({ length: 50 }, () => ({
            check_in: "2027-02-10", check_out: "2027-02-10", guests: 2, observed_at: "2027-01-10T00:00:00Z", outcome_code: "unknown" as const, min_nights_required: null,
          })),
          truncated: true,
        };
      },
      async checkStay() { throw new HostServiceError("temporarily_unavailable"); },
    };
    for (const language of ["sv", "en"]) {
      const r = await runHostTool("hemmabo_list_host_knocks", { propertyId: "p-1", from: "2027-02-01", to: "2027-03-01", language }, hostA, bad, NOW);
      assert.deepEqual(sc(r).items, []);
      assert.equal(sc(r).complete, false);
      assert.ok(!/Inga sparade|No recorded/.test(text(r)), text(r));
      assert.match(text(r), /inte läsas fullständigt|could not be read in full/);
    }
  });

  it("one row C cannot show among good ones: the list says it is incomplete", async () => {
    const { hostA } = setup();
    const mixed: HostStayService = {
      async listKnocks() {
        return {
          version: 1,
          truncated: false,
          items: [
            { check_in: "2027-02-05", check_out: "2027-02-07", guests: 2, observed_at: "2027-01-15T12:00:00Z", outcome_code: "min_nights" as const, min_nights_required: 3 },
            { check_in: "2027-02-10", check_out: "2027-02-09", guests: 2, observed_at: "2027-01-15T12:00:00Z", outcome_code: "unknown" as const, min_nights_required: null },
          ],
        };
      },
      async checkStay() { throw new HostServiceError("temporarily_unavailable"); },
    };
    const r = await runHostTool("hemmabo_list_host_knocks", { propertyId: "p-1", from: "2027-02-01", to: "2027-03-01", language: "en" }, hostA, mixed, NOW);
    assert.equal(sc(r).items.length, 1);
    assert.equal(sc(r).complete, false);
    assert.match(text(r), /more requests than the 50 shown|Choose a shorter period/);
  });

  it("more than 50 rows: 50 shown and truncated says so", async () => {
    const { fx, hostA } = setup((p) => {
      p[1]!.knocks = Array.from({ length: 60 }, (_, i) => ({
        check_in: `2027-02-${String(1 + (i % 28)).padStart(2, "0")}`, check_out: "2027-03-02", guests: 2,
        observed_at: `2027-01-${String(1 + (i % 28)).padStart(2, "0")}T00:00:${String(i % 60).padStart(2, "0")}Z`,
        outcome_code: "unknown" as const, min_nights_required: null,
      }));
    });
    const r = await runHostTool("hemmabo_list_host_knocks", { propertyId: "p-2", from: "2027-02-01", to: "2027-03-01" }, hostA, fx.service, NOW);
    assert.equal(sc(r).items.length, 50);
    assert.equal(sc(r).truncated, true);
  });
});

describe("today's check is not history", () => {
  for (const [lang, bad, good] of [
    ["sv", /orsaken är inte sparad/, /kalendern kunde inte läsas eller är inte aktuell/],
    ["en", /reason not recorded/, /calendar could not be read or is not up to date/],
    ["ar", /السبب غير محفوظ/, /تعذّرت قراءة التقويم/],
  ] as const) {
    it(`${lang}: an unreadable calendar now is said as a failed check now, never as a reason not recorded`, async () => {
      const { fx, hostA } = setup((p) => (p[0]!.calendarReadable = false));
      const r = await runHostTool("hemmabo_check_host_stay", { ...EXAMPLE, checkOut: "2027-02-08", language: lang }, hostA, fx.service, NOW);
      assert.ok(!bad.test(text(r)), text(r));
      assert.match(text(r), good);
      assert.equal(sc(r).requested.total, null);
    });
  }

  it("unknown now reads as 'could not be decided right now' in every language, unlike history", () => {
    for (const lang of HOST_LANGUAGES) {
      assert.notEqual(HOST_STRINGS[lang].reasonNow.unknown, HOST_STRINGS[lang].reason.unknown, lang);
      assert.notEqual(HOST_STRINGS[lang].reasonNow.stale_calendar, HOST_STRINGS[lang].reason.stale_calendar, lang);
    }
  });
});

describe("languages: the host's words, the property's currency", () => {
  it("all twelve languages carry every key", () => {
    const keys = (o: object): string[] => Object.entries(o).flatMap(([k, v]) => (typeof v === "object" ? keys(v).map((x) => `${k}.${x}`) : [k])).sort();
    const en = keys(HOST_STRINGS.en).filter((k) => !/^(nights|guests|requests)\./.test(k));
    for (const lang of HOST_LANGUAGES) {
      const got = keys(HOST_STRINGS[lang]);
      for (const k of en) assert.ok(got.includes(k), `${lang} lacks ${k}`);
      for (const p of ["nights", "guests", "requests"] as const) assert.ok(HOST_STRINGS[lang][p].other.includes("{n}") || lang === "ar");
    }
  });

  const cases: [string, RegExp, RegExp][] = [
    ["sv", /för kort vistelse, minst 3 nätter/, /8\s850,00\skr/],
    ["en", /too short, at least 3 nights required/, /SEK\s8,850\.00/],
    ["fr", /séjour trop court, au moins 3 nuits requises/, /8\s850,00\sSEK/],
    ["es", /estancia demasiado corta, se exigen al menos 3 noches/, /8850,00\sSEK/],
    ["pl", /za krótki pobyt, wymagane co najmniej: 3 noce/, /8\s?850,00\sSEK/],
    ["ar", /إقامة قصيرة جدًا، المطلوب 3 ليالٍ على الأقل/, /SEK/],
  ];
  for (const [lang, reason, money] of cases) {
    it(`${lang}: the reason in the host's words, the total in SEK`, async () => {
      const { fx, hostA } = setup();
      const r = await runHostTool("hemmabo_check_host_stay", { ...EXAMPLE, tryOneExtraNight: true, language: lang }, hostA, fx.service, NOW);
      assert.match(text(r), reason);
      assert.match(text(r), money);
      assert.equal(sc(r).alternative.currency, "SEK");
      assert.equal(sc(r).alternative.total, "8850");
    });
  }

  it("a Swedish host with a property priced in KWD sees KWD with three decimals", async () => {
    const { fx, hostB } = setup();
    const r = await runHostTool("hemmabo_check_host_stay", { checkIn: "2027-02-06", checkOut: "2027-02-09", guests: 2, language: "sv" }, hostB, fx.service, NOW);
    assert.equal(sc(r).requested.total, "135.375");
    assert.match(text(r), /135,375\sKWD/);
  });

  it("an unsupported language falls back to English words without changing the data", async () => {
    const { fx, hostA } = setup();
    const r = await runHostTool("hemmabo_check_host_stay", { ...EXAMPLE, language: "xx-invalid-tag-!!" }, hostA, fx.service, NOW);
    assert.match(text(r), /^Checked now/);
  });
});
