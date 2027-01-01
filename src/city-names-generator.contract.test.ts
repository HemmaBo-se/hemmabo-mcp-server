/**
 * scripts/generate-city-names.mjs: what is kept from a GeoNames
 * cities15000 line. The lines below are hand-made in the GeoNames column
 * order (fictional places, not GeoNames data).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error — plain .mjs script without type declarations
import { SOURCE, buildTable, cityRow, keepName } from "../scripts/generate-city-names.mjs";

const line = (id: number, name: string, ascii: string, alternates: string, lat: number, lon: number, cc: string) =>
  [id, name, ascii, alternates, lat, lon, "P", "PPLA", cc, "", "", "", "", "", 50000, "", 100, "Europe/Rome", "2026-01-01"].join("\t");

describe("generate-city-names: one line", () => {
  it("keeps the name, Latin and Arabic alternate names, folded duplicates once", () => {
    const row = cityRow(line(1, "Vellora", "Vellora", "Vellore,VELLORE,Velloria,Wellora,فيلورا,Веллора,ヴェローラ,VLR1,https://x.example", 43.5123, 11.0987, "IT"));
    assert.deepEqual(row, ["IT", 43.51, 11.1, "Vellora", "Vellore", "Velloria", "Wellora", "فيلورا"]);
  });

  it("a place with no name beyond its own is left out", () => {
    assert.equal(cityRow(line(2, "Ortaccio", "Ortaccio", "ORTACCIO,Ortàccio", 41, 12, "IT")), null);
  });

  it("names with digits, too short or too long are dropped; three letters are kept", () => {
    assert.equal(keepName("Rom"), true);
    assert.equal(keepName("X"), false);
    assert.equal(keepName("Area 51"), false);
    assert.equal(keepName("a".repeat(61)), false);
    assert.equal(keepName("Saint-Marc-le-Haut"), true);
    assert.equal(keepName("Ponte d'Oro"), true);
  });

  it("a broken line is skipped", () => {
    assert.equal(cityRow("1\tOnly two"), null);
    assert.equal(cityRow(line(3, "Nowhere", "Nowhere", "Elsewhere", Number.NaN, 1, "IT")), null);
    assert.equal(cityRow(line(4, "Nowhere", "Nowhere", "Elsewhere", 1, 1, "italy")), null);
  });
});

describe("generate-city-names: the table", () => {
  it("groups per country in a fixed order, whatever the input order", () => {
    const a = line(20, "Bravia", "Bravia", "Bravie", 1, 2, "FR");
    const b = line(10, "Vellora", "Vellora", "Vellore", 3, 4, "IT");
    const c = line(5, "Ardo", "Ardo", "Ardeau", 5, 6, "FR");
    const want = { FR: [[5, 6, "Ardo", "Ardeau"], [1, 2, "Bravia", "Bravie"]], IT: [[3, 4, "Vellora", "Vellore"]] };
    assert.deepEqual(buildTable([a, b, c].join("\n")), want);
    assert.deepEqual(buildTable([c, a, b].join("\n")), want);
  });

  it("the source is pinned to one archived file", () => {
    assert.equal(SOURCE.original, "https://download.geonames.org/export/dump/cities15000.zip");
    assert.match(SOURCE.archived, /^https:\/\/web\.archive\.org\/web\/20261110090942id_\//);
    assert.match(SOURCE.sha256, /^[0-9a-f]{64}$/);
  });
});
