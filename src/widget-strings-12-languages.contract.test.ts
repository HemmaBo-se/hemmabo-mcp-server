import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { VERIFIED_STAY_OFFER_HTML } from "../lib/apps-widget-html.js";
import { AMENITY_LABEL_LANGUAGES } from "../lib/amenity-labels.js";

// The offer card speaks the guest's language in all twelve languages:
// every language carries every key English has, so no line falls back
// to English on the card.

const LANGUAGES = ["sv", "en", "de", "fr", "da", "no", "fi", "nl", "es", "it", "pl", "ar"] as const;

function objectLiteral(name: string): Record<string, Record<string, unknown>> {
  const start = VERIFIED_STAY_OFFER_HTML.indexOf(`var ${name} = {`);
  assert.ok(start > -1, `${name} not found in the widget`);
  const end = VERIFIED_STAY_OFFER_HTML.indexOf("\n  };", start);
  const literal = VERIFIED_STAY_OFFER_HTML.slice(start + `var ${name} = `.length, end + "\n  }".length);
  return runInNewContext(`(${literal})`) as Record<string, Record<string, unknown>>;
}

describe("offer card: twelve languages", () => {
  it("WIDGET_STRINGS has every English key in each of the twelve languages", () => {
    const strings = objectLiteral("WIDGET_STRINGS");
    const keys = Object.keys(strings.en!);
    for (const lang of LANGUAGES) {
      assert.ok(strings[lang], `${lang} missing`);
      for (const key of keys) assert.ok(key in strings[lang]!, `${lang} lacks ${key}`);
    }
  });

  it("TERM_LABELS has every term in each of the twelve languages", () => {
    const terms = objectLiteral("TERM_LABELS");
    for (const [term, byLang] of Object.entries(terms)) {
      for (const lang of LANGUAGES) assert.equal(typeof byLang[lang], "string", `${term}: ${lang} missing`);
    }
  });

  it("the amenity table covers the same twelve languages", () => {
    assert.deepEqual([...AMENITY_LABEL_LANGUAGES].sort(), [...LANGUAGES].sort());
  });

  it("an Arabic card reads right to left and keeps the price in one piece", () => {
    assert.match(VERIFIED_STAY_OFFER_HTML, /root\.dir = baseLanguage\(offer\.language\) === "ar" \? "rtl" : "ltr"/);
    assert.match(VERIFIED_STAY_OFFER_HTML, /\[dir="rtl"\] \.price \{ unicode-bidi: isolate; direction: ltr; \}/);
  });
});
