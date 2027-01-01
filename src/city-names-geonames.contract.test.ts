/**
 * Real generated GeoNames table and two fictional properties. No network.
 * An empty table must fail the translated-name cases.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { propertyMatchesLocation } from "../lib/tools-base.js";

const firenze = { city: "Firenze", region: "Toscana", country: "Italy", latitude: 43.78, longitude: 11.25 };
const roma = { city: "Roma", region: "Lazio", country: "Italy", latitude: 41.89, longitude: 12.51 };

describe("GeoNames city names in actual location searches", () => {
  for (const [country, florence, rome] of [
    ["Italia", "Firenze", "Roma"], // Italian
    ["Italie", "Florence", "Rome"], // French
    ["Italia", "Florencia", "Roma"], // Spanish
    ["Włochy", "Florencja", "Rzym"], // Polish
    ["إيطاليا", "فلورنسا", "روما"], // Arabic
  ] as const) {
    it(`Firenze matches ${florence} in ${country}`, () => {
      assert.equal(propertyMatchesLocation(firenze, florence, country), true);
    });
    it(`Roma matches ${rome} in ${country}`, () => {
      assert.equal(propertyMatchesLocation(roma, rome, country), true);
    });
  }

  it("rejects a translated city in the wrong country", () => {
    assert.equal(propertyMatchesLocation(firenze, "Florence", "United States"), false);
    assert.equal(propertyMatchesLocation(roma, "Rome", "France"), false);
  });

  it("rejects the wrong city within the same country", () => {
    assert.equal(propertyMatchesLocation(firenze, "Rzym", "Włochy"), false);
    assert.equal(propertyMatchesLocation(roma, "Florencja", "Włochy"), false);
  });
});
