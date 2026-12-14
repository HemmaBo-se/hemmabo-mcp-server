import assert from "node:assert/strict";
import { it } from "node:test";
import { runInNewContext } from "node:vm";
import { parseFragment } from "parse5";
import { readResource } from "../api/mcp.js";
import { HEMMABO_NATIVE_WIDGET_URI, HEMMABO_WIDGET_URI } from "../lib/apps-widget.js";

const offer = {
  domain: "villaakerlyckan.se",
  property: { name: "Villa Åkerlyckan" },
  direct_booking_url: "https://villaakerlyckan.se/book?guests=2",
  price: { total: 11210, currency: "SEK" },
  language: "sv",
  verified: true,
  fresh: true,
  bookable: true,
  valid_until: new Date(Date.now() + 600_000).toISOString(),
};

type Message = { method: string; id?: number };

function widgetScript(uri: string): string {
  const html = readResource(uri)!.contents[0].text;
  const script = parseFragment(html).childNodes.find(node => node.nodeName === "script");
  assert.ok(script && "childNodes" in script, "served widget must include its inline script");
  const source = script.childNodes[0];
  assert.ok(source && "value" in source, "inline script must contain JavaScript");
  return source.value;
}

for (const delivery of ["preloaded", "late globals", "late tool-result", "Claude tool-result"] as const) {
  it(`initializes once and renders the stay offer with ${delivery}`, () => {
    const uri = delivery === "Claude tool-result" ? HEMMABO_WIDGET_URI : HEMMABO_NATIVE_WIDGET_URI;

    const messages: Message[] = [];
    const window = Object.assign(new EventTarget(), {
      parent: { postMessage: (message: Message) => messages.push(message) },
      openai: delivery === "preloaded" ? { toolOutput: offer } : undefined,
    });
    const root = { innerHTML: "", textContent: "", querySelectorAll: () => [] };
    const document = { getElementById: (id: string) => id === "root" ? root : null };
    const receive = (data: object) => window.dispatchEvent(Object.assign(new Event("message"), {
      data: { jsonrpc: "2.0", ...data }, source: window.parent,
    }));
    const assertCard = () => {
      assert.ok(root.innerHTML.includes(offer.property.name));
      assert.match(root.innerHTML, /class="price">11\s210\skr</);
      assert.match(root.innerHTML, /id="bookLink"[^>]+href="https:\/\/villaakerlyckan\.se\/book\?guests=2"/);
    };

    runInNewContext(widgetScript(uri), { window, document, URL, setTimeout: () => 1, clearTimeout: () => {} });
    if (delivery === "preloaded") assertCard();
    else assert.equal(root.innerHTML, "");

    assert.deepEqual(messages.map(m => m.method), ["ui/initialize"]);
    const id = messages[0].id;
    assert.equal(typeof id, "number");
    receive({ id: 99, result: {} });
    assert.equal(messages.length, 1, "ignore responses to other requests");
    receive({ id, result: { protocolVersion: "2026-01-26" } });
    receive({ id, result: { protocolVersion: "2026-01-26" } });

    if (delivery === "late globals") {
      window.dispatchEvent(Object.assign(new Event("openai:set_globals"), {
        detail: { globals: { toolOutput: offer } },
      }));
    } else if (delivery !== "preloaded") {
      receive({ method: "ui/notifications/tool-result", params: { structuredContent: offer } });
    }
    assertCard();
    assert.deepEqual(messages.map(m => m.method), ["ui/initialize", "ui/notifications/initialized"]);
  });
}

// Reviewer case 5: exact dates and two guests. Deliberately use a different
// host/browser language to catch accidental fallback in either card layout.
for (const displayMode of ["inline", "fullscreen"]) {
  it(`renders the complete German Lakeview offer in ${displayMode} mode`, () => {
    const data = {
      ...offer, domain: "lakeviewhome.se", language: "de-DE",
      checkIn: "2027-01-22", checkOut: "2027-01-24", guests: 2,
      official_offer_summary: {
        bookable: true, valid_until: offer.valid_until, minimum_guest_age: 21,
        property: { name: "Lakeview Home", amenities: ["WLAN", "Kamin"] },
        direct_booking_url: "https://lakeviewhome.se/book?guests=2",
        price: { total: 5400, currency: "SEK" },
        terms: { service_included: ["final_cleaning_included", "wifi"], service_not_included: ["breakfast_included"],
          policy_claims: { negated: ["smoking_indoor"] } },
        refund_schedule: [{ hours_before_checkin: 120, refund_percent: 100 }, { hours_before_checkin: 0, refund_percent: 50 }],
        stay_details: { check_in_time: "16:00", check_out_time: "11:00" },
      },
    };
    const window = Object.assign(new EventTarget(), {
      parent: { postMessage() {} }, openai: { toolOutput: data, displayMode },
    });
    const root = { innerHTML: "", lang: "", querySelectorAll: () => [] };
    const document = { documentElement: { lang: "en" }, getElementById: (id: string) => id === "root" ? root : null };
    runInNewContext(widgetScript(HEMMABO_NATIVE_WIDGET_URI), {
      window, document, navigator: { language: "sv-SE" }, URL, setTimeout: () => 1, clearTimeout() {},
    });
    assert.equal(root.lang, "de-DE");
    for (const label of [
      "2 Nächte · 2 Gäste", "Kostenlose Stornierung bis 120 Stunden vor der Anreise", "Mindestalter: 21+",
      "Zur Website des Gastgebers", "Mehr zur Unterkunft", "Willkommen", "Im Preis inbegriffen",
      "Endreinigung · WLAN", "Frühstück: nein", "Rauchen im Haus: nein", "Gut zu wissen", "Bedingungen",
      "50 % Erstattung bei Stornierung bis zur Anreise", "Anreise 16:00", "Abreise 11:00",
      "Ferienunterkunft", 'aria-label="Verifiziertes Unterkunftsangebot"',
    ]) assert.ok(root.innerHTML.includes(label), label);
    assert.match(root.innerHTML, /class="price">5\.400\sSEK</);
    assert.match(root.innerHTML, /id="bookLink"[^>]+href="https:\/\/lakeviewhome\.se\/book\?guests=2"/);
    assert.doesNotMatch(root.innerHTML, /Free cancellation|Welcome to|More about the stay|Open direct booking URL|Vacation rental/);
  });
}
