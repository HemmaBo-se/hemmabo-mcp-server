/**
 * Isolate the extra matches contributed by GeoNames. The old fallback to
 * the property's own city, region and country text is unchanged.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { propertyMatchesLocation } from "../lib/tools-base.js";
import type { CityNamesData } from "../lib/city-names-data.js";

describe("GeoNames never turns part of an alias into another destination", () => {
  for (const [country, city, latitude, longitude, query] of [
    // The Sicilian form is "Parma di Muntichiaru".
    ["Italy", "Palma di Montechiaro", 37.19, 13.77, "Parma"],
    // "Augusta Taurinorum" and "Augusta Praetoria" are historical names.
    ["Italy", "Torino", 45.07, 7.69, "Augusta"],
    ["Italy", "Aosta", 45.74, 7.32, "Augusta"],
    // "Vence" is both an alias in this row and a separate French town.
    ["France", "Saint-Égrève", 45.23, 5.68, "Vence"],
  ] as const) {
    it(`${query} must not find ${city}`, () => {
      const host = { country, region: null, city, latitude, longitude };
      assert.equal(propertyMatchesLocation(host, query, country, {}), false);
      assert.equal(propertyMatchesLocation(host, query, country), false);
      assert.equal(propertyMatchesLocation({ ...host, city: query, latitude: null, longitude: null }, query, country), true);
    });
  }

  it("still accepts a complete multiword name with different case and spacing", () => {
    const host = { country: "Italy", region: null, city: "Palma di Montechiaro" };
    assert.equal(propertyMatchesLocation(host, "PARMA  DI MUNTICHIARU", "Italia"), true);
  });
});

describe("ambiguous aliases and isolated country tables", () => {
  const table: CityNamesData = {
    IT: [
      [43.0, 10.1, "Altadoro", "Valloria", "Pianoro", "San Vallo"],
      [45.1, 8.3, "Belverde", "Valloria", "Valleve"],
      [40.0, 15.0, "Pianoro", "Chiaria"],
    ],
  };
  const host = { city: "Altadoro", country: "Italy", region: null, latitude: 43.0, longitude: 10.1 };

  it("an alias shared by several places is insufficient for a guest query", () => {
    assert.equal(propertyMatchesLocation(host, "Valloria", "Italy", table), false);
  });

  it("a primary name takes precedence over another place's alias", () => {
    assert.equal(propertyMatchesLocation(host, "Pianoro", "Italy", table), false);
    assert.equal(propertyMatchesLocation({ ...host, city: "Chiaria" }, "Pianoro", "Italy", table), true);
  });

  it("matching a full name supports hyphens but does not drop words", () => {
    assert.equal(propertyMatchesLocation(host, "San-Vallo", "Italia", table), true);
    assert.equal(propertyMatchesLocation(host, "Vallo", "Italia", table), false);
  });

  it("different input tables for the same country cannot share matches", () => {
    const other: CityNamesData = { IT: [[43.0, 10.1, "Altadoro", "Solea"]] };
    assert.equal(propertyMatchesLocation(host, "Solea", "Italia", table), false);
    assert.equal(propertyMatchesLocation(host, "Solea", "Italia", other), true);
    assert.equal(propertyMatchesLocation(host, "Solea", "Italia", table), false);
  });
});
