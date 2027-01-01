/**
 * Review point 1 (2026-12-19): «Samma italienska stad får olika svar på tre
 * språk». A host who wrote «Firenze» was found with «Firenze + Italia» but
 * not with «Florence + Italie», «Florencia + Italia» or «Florencja + Włochy».
 *
 * This file pins the MECHANISM with a hand-made table in the format of
 * lib/city-names-data.ts. The places, names and coordinates below are
 * fictional test data, not GeoNames data. The cases on the real table
 * (Firenze, Roma) are pinned in src/city-names-geonames.contract.test.ts,
 * which comes with the generated table.
 *
 * Pinned:
 *  - every name of the host's place matches, in Latin and Arabic script,
 *    diacritics and case folded, whole words only;
 *  - the country check is unchanged: the same name with another country,
 *    or a place of the same name in another country, never matches;
 *  - another city in the same country never matches;
 *  - two places with the same name in one country: the host's coordinates
 *    pick one, and without coordinates neither is guessed;
 *  - the host's own text, region names and directional phrases keep working;
 *  - an empty table changes nothing (the state before the table exists).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { propertyMatchesLocation } from "../lib/tools-base.js";
import {
  cityMatchNames,
  CITY_PICK_RADIUS_KM,
  nearbyDistanceKm,
  NEARBY_RADIUS_KM,
  resolveNearbyCity,
} from "../lib/city-names.js";
import type { CityNamesData } from "../lib/city-names-data.js";

/** Fictional places. */
const TABLE: CityNamesData = {
  IT: [
    [43.5, 11.0, "Vellora", "Vellore", "Velloria", "Wellora", "فيلورا"],
    [41.0, 12.0, "Sanmarco Alto", "Saint-Marc-le-Haut", "San Marcos Alto"],
    // Two places with one name in one country, far apart.
    [45.0, 9.0, "Pontedoro", "Goldbridge"],
    [38.0, 15.5, "Pontedoro", "Ponte d'Oro Sud"],
  ],
  US: [[34.8, -87.7, "Vellora", "Vellora City"]],
};

describe("nearby destinations use the guest's complete place name", () => {
  it("rejects ambiguous, partial, missing and contradictory destinations", () => {
    assert.equal(resolveNearbyCity("Vellora", undefined, TABLE), null);
    assert.equal(resolveNearbyCity("Pontedoro", "IT", TABLE), null);
    assert.equal(resolveNearbyCity("Vellor", "IT", TABLE), null);
    assert.equal(resolveNearbyCity("Vellora", "unknown", TABLE), null);
    assert.equal(resolveNearbyCity("Vellore", "US", TABLE), null);
    assert.equal(resolveNearbyCity("Vellora", "Italy", TABLE)?.countryCode, "IT");
    assert.equal(resolveNearbyCity("فيلورا", undefined, TABLE)?.city, "Vellora");
  });

  it("checks country, valid coordinates and the raw radius before display rounding", () => {
    const target = resolveNearbyCity("Vellore", "Italia", TABLE)!;
    const at = (latitude: number | null, longitude: number | null = 11, country = "IT") =>
      nearbyDistanceKm(target, { latitude, longitude, country });
    assert.equal(NEARBY_RADIUS_KM, 25);
    assert.equal(at(43.5), 0);
    assert.equal(at(43.724), 25); // 24.91 km north
    assert.equal(at(43.726), null); // 25.13 km north
    assert.equal(at(43.5, 11, "US"), null);
    assert.equal(at(43.5, 11, ""), null);
    assert.equal(at(null), null);
    assert.equal(at(43.5, null), null);
    assert.equal(at(NaN), null);
    assert.equal(at(43.5, 371), null);
  });
});

const host = (city: string, country: string, region: string | null = null, lat: number | null = null, lon: number | null = null) => ({
  city, country, region, latitude: lat, longitude: lon,
});
const match = (p: ReturnType<typeof host>, region?: string, country?: string, data: CityNamesData = TABLE) =>
  propertyMatchesLocation(p, region, country, data);

const FIRST = host("Vellora", "Italy", "Toscana", 43.51, 11.02);

describe("point 1: a city's names in other languages find the host's city", () => {
  for (const [region, country] of [
    ["Vellora", "Italia"],
    ["Vellore", "Italie"],
    ["Velloria", "Italia"],
    ["Wellora", "Włochy"],
    ["فيلورا", "إيطاليا"],
    ["VELLÓRE", "italie"],
    ["Velloria", undefined],
  ] as const) {
    it(`«${region}» + «${country ?? "(no country)"}» finds the host who wrote «Vellora»`, () => {
      assert.equal(match(FIRST, region, country), true);
    });
  }

  it("the host may write any of the place's names: «Vellore» is the same place as «Velloria»", () => {
    assert.equal(match(host("Vellore", "IT"), "Velloria", "Italia"), true);
  });

  it("whole words only: «Velloreville» is not «Vellore»", () => {
    // (A part of the host's OWN text, «Vell», matches by the older substring
    // rule in propertyMatchesLocation; that rule is not changed here.)
    assert.equal(match(FIRST, "Velloreville", "Italia"), false);
  });
});

describe("point 1: what must still be excluded", () => {
  it("the right city name with the wrong country is excluded", () => {
    assert.equal(match(FIRST, "Vellore", "Spain"), false);
    assert.equal(match(FIRST, "Velloria", "Estados Unidos"), false);
  });

  it("a place of the same name in another country is another place", () => {
    const us = host("Vellora", "United States", "Alabama");
    assert.equal(match(us, "Velloria", undefined), false);
    assert.equal(match(us, "Vellora City", "USA"), true);
    assert.equal(match(FIRST, "Vellora City", undefined), false);
  });

  it("another city in the same country is excluded", () => {
    assert.equal(match(FIRST, "San Marcos Alto", "Italia"), false);
    assert.equal(match(host("Sanmarco Alto", "Italy"), "Vellore", "Italia"), false);
    assert.equal(match(host("Sanmarco Alto", "Italy"), "Saint-Marc-le-Haut", "Italie"), true);
  });
});

describe("point 1: two places with one name in one country", () => {
  it(`the host's coordinates pick the place within ${CITY_PICK_RADIUS_KM} km`, () => {
    assert.equal(match(host("Pontedoro", "Italy", null, 45.01, 9.02), "Goldbridge", "Italia"), true);
    assert.equal(match(host("Pontedoro", "Italy", null, 38.01, 15.49), "Goldbridge", "Italia"), false);
    assert.equal(match(host("Pontedoro", "Italy", null, 38.01, 15.49), "Ponte d'Oro Sud", "Italia"), true);
  });

  it("without coordinates neither place is guessed; the host's own text still matches", () => {
    const p = host("Pontedoro", "Italy");
    assert.deepEqual(cityMatchNames("IT", "Pontedoro", null, null, TABLE), []);
    assert.equal(match(p, "Goldbridge", "Italia"), false);
    assert.equal(match(p, "Pontedoro", "Italia"), true);
  });
});

describe("point 1: what already worked is kept", () => {
  it("an empty table changes nothing: own text and region still match, a translation does not", () => {
    assert.equal(match(FIRST, "Vellora", "Italia", {}), true);
    assert.equal(match(FIRST, "Toscana", "Italia", {}), true);
    assert.equal(match(FIRST, "Vellore", "Italie", {}), false);
  });

  it("the host's region in other languages still matches (CLDR, lib/subdivision-names.ts)", () => {
    assert.equal(match(FIRST, "Toscane", "Italie"), true);
    assert.equal(match(FIRST, "Toskania", "Włochy"), true);
  });

  it("no region given still matches on country alone", () => {
    assert.equal(match(FIRST, undefined, "Italia"), true);
    assert.equal(match(FIRST, undefined, "Spain"), false);
  });
});
