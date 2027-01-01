import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { propertyMatchesLocation } from "../lib/tools-base.js";
import { subdivisionCode, countryIsoFromName, countryIsoFromText } from "../lib/subdivision-names.js";
import DATA from "../lib/subdivision-names-data.js";

// CEO 2026-12-06: «HemmaBo är global» — a host in any country is found by a
// guest writing the place in any of the twelve page languages, in every
// direction (a Swedish guest looking for Bayern, a German guest for
// California). Measured on main d05c16f before this change: 35 of 96 region
// names and 47 of 96 country names missed for the eight hosts below, and any
// Arabic phrase matched every host (it folded to nothing).

const LANGS = ["sv", "en", "de", "fr", "da", "no", "fi", "nl", "it", "es", "pl", "ar"] as const;

const HOSTS = [
  { region: "California", country: "United States", code: "US-CA" },
  { region: "Florida", country: "USA", code: "US-FL" },
  { region: "Provence-Alpes-Côte d’Azur", country: "France", code: "FR-PAC" },
  { region: "Andalucía", country: "España", code: "ES-AN" },
  { region: "Bayern", country: "Deutschland", code: "DE-BY" },
  { region: "Toscana", country: "Italia", code: "IT-52" },
  { region: "Skåne län", country: "Sweden", code: "SE-M" },
  { region: "Södermanlands län", country: "Sverige", code: "SE-D" },
] as const;

const nameIn = (lang: string, code: string): string =>
  ((DATA[lang] as Record<string, string>)[code] ?? (DATA.en as Record<string, string>)[code]) as string;

describe("search finds a host in any country, in all twelve languages", () => {
  for (const h of HOSTS) {
    const row = { region: h.region, city: null, country: h.country };

    it(`${h.region}, ${h.country} resolves to ${h.code}`, () => {
      assert.equal(subdivisionCode(h.country, h.region), h.code);
    });

    it(`${h.code}: the region in each language matches`, () => {
      for (const lang of LANGS) {
        const q = nameIn(lang, h.code);
        assert.equal(propertyMatchesLocation(row, q), true, `${lang} «${q}» must match ${h.region}`);
      }
    });

    it(`${h.code}: the country in each language matches`, () => {
      const iso = h.code.slice(0, 2);
      for (const lang of LANGS) {
        const q = new Intl.DisplayNames([lang], { type: "region" }).of(iso) as string;
        assert.equal(propertyMatchesLocation(row, undefined, q), true, `${lang} «${q}» must match ${h.country}`);
      }
    });
  }

  it("Schonen (curated, Wikipedia «Scania» § Name) still finds Skåne", () => {
    assert.equal(propertyMatchesLocation({ region: "Skåne län", city: "Kävlinge", country: "Sweden" }, "Schonen"), true);
  });

  it("no false positives: another region, another country, an Arabic name of another place", () => {
    const ca = { region: "California", city: null, country: "United States" };
    for (const q of ["Bayern", "Kalifornia Bawaria", "Toskana", "سودرمانلاند", "بافاريا"]) {
      assert.equal(propertyMatchesLocation(ca, q), false, `«${q}» must not match California`);
    }
    for (const q of ["Deutschland", "Allemagne", "ألمانيا"]) {
      assert.equal(propertyMatchesLocation(ca, undefined, q), false, `«${q}» must not match the United States`);
    }
  });

  it("a region text that names no subdivision keeps the host's own text (no guess)", () => {
    const row = { region: "Lake District", city: "Keswick", country: "United Kingdom" };
    assert.equal(subdivisionCode(row.country, row.region), null);
    assert.equal(propertyMatchesLocation(row, "Lake District"), true);
    assert.equal(propertyMatchesLocation(row, "Bayern"), false);
  });

  it("country names resolve for every country, codes only from host text", () => {
    assert.equal(countryIsoFromName("Vereinigte Staaten"), "US");
    assert.equal(countryIsoFromName("États-Unis"), "US");
    assert.equal(countryIsoFromName("US"), null);
    assert.equal(countryIsoFromText("US"), "US");
    assert.equal(countryIsoFromText("Sverige"), "SE");
  });
});
