/** No live data. The two fictitious homes and their calendars live in memory. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { executeTool, type ToolClients } from "../lib/tools-base.js";

type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;

function fixtures(): Tables {
  const home = (id: string, latitude: number, longitude: number) => ({
    id, name: id, domain: null, published: true, city: "Test village", region: "Skåne", country: "Sweden",
    latitude, longitude, max_guests: 6, min_nights: 1, buffer_nights_before: 0, buffer_nights_after: 0,
    pet_policy: "allowed", currency: "SEK",
  });
  return {
    properties: [home("cabin", 55.8, 13.17), home("house", 56.3, 13.19)],
    property_attested_claims: ["pets_dogs", "hot_tub"].map((claim_key) =>
      ({ property_id: "cabin", claim_key, state: "affirmed" })),
    property_blocked_dates: ["cabin", "house"].map((property_id) =>
      ({ property_id, start_date: "2027-02-01", end_date: "2027-02-28", source: "manual" })),
  };
}

// A read-only adapter for the queries exercised here. No host URLs or fetch.
class Query {
  private one = false;
  constructor(private rows: Row[]) {}
  select() { return this; }
  order() { return this; }
  limit() { return this; }
  or() { return this; }
  neq() { return this; }
  is() { return this; }
  not() { return this; }
  eq(key: string, value: unknown) { return this.where((row) => row[key] === value); }
  in(key: string, values: unknown[]) { return this.where((row) => values.includes(row[key])); }
  lt(key: string, value: string) { return this.where((row) => String(row[key]) < value); }
  gt(key: string, value: string) { return this.where((row) => String(row[key]) > value); }
  lte(key: string, value: string) { return this.where((row) => String(row[key]) <= value); }
  gte(key: string, value: string | number) {
    return this.where((row) => typeof value === "number" ? Number(row[key]) >= value : String(row[key]) >= value);
  }
  where(fn: (row: Row) => boolean) { this.rows = this.rows.filter(fn); return this; }
  range(from: number, to: number) { this.rows = this.rows.slice(from, to + 1); return this; }
  single() { this.one = true; return this; }
  maybeSingle() { return this.single(); }
  then(done: (result: unknown) => unknown) {
    return Promise.resolve({ data: this.one ? this.rows[0] ?? null : this.rows, error: null }).then(done);
  }
}

function clients(tables: Tables): ToolClients {
  const client = { from: (table: string) => new Query(tables[table] ?? []) };
  return { reader: client, supabase: client } as unknown as ToolClients;
}

describe("radius search through hemmabo_search_properties", () => {
  // Synthetic coordinates and calendar. No host or geocoder is contacted.
  async function run(region: string, extra: Row = {}, setup?: (rows: Tables) => void) {
    const tables = fixtures();
    setup?.(tables);
    const result = await executeTool("hemmabo_search_properties", {
      guests: 6, region, checkIn: "2027-02-19", checkOut: "2027-02-21", ...extra,
    }, clients(tables));
    return JSON.parse(result.content[0].text);
  }

  const requirements = { amenities: ["hot_tub", "allows_dogs"] };
  for (const region of ["nära Lund", "near Lund", "in der Nähe von Lund", "tæt på Lund", "Lund"]) {
    it(`${region} keeps the host city, requirements and calendar result`, async () => {
      const json = await run(region, requirements);
      assert.equal(json.proximity.mode, region === "Lund" ? "fallback" : "requested");
      assert.equal(json.proximity.city, "Lund");
      assert.equal(json.proximity.countryCode, "SE");
      assert.equal(json.proximity.radiusKm, 25);
      assert.deepEqual(json.properties, []);
      assert.equal(json.unavailableMatches.length, 1);
      const [hit] = json.unavailableMatches;
      assert.equal(hit.propertyId, "cabin");
      assert.equal(hit.city, "Test village");
      assert.equal(hit.approximateDistanceKm, 10);
      assert.equal(hit.available, false);
      assert.doesNotMatch(JSON.stringify(json), /"(latitude|longitude)"/);
    });
  }

  it("includes the distance for an available stay and excludes the farther host", async () => {
    const json = await run("near Lund", { country: "Sverige" }, (rows) => {
      rows.property_blocked_dates = [];
      rows.property_seasons = ["cabin", "house"].map((property_id) => ({
        property_id, name: "test", type: "low", date_from: "2027-02-01", date_to: "2027-02-28",
      }));
      rows.property_price_blocks = ["cabin", "house"].map((property_id) => ({
        property_id, guests: 6, low_weekday: 100, low_weekend: 100, high_weekday: 100, high_weekend: 100,
      }));
    });
    assert.equal(json.properties.length, 1);
    assert.equal(json.properties[0].propertyId, "cabin");
    assert.equal(json.properties[0].approximateDistanceKm, 10);
    assert.deepEqual(json.unavailableMatches, []);
  });

  it("keeps ordinary matches and never broadens when an amenity fails", async () => {
    const ordinary = await run("Skåne");
    assert.equal(ordinary.unavailableMatches.length, 2);
    assert.equal(ordinary.proximity, undefined);
    const direct = await run("Lund", requirements, (rows) => { rows.properties[1].city = "Lund"; });
    assert.equal(direct.proximity, undefined);
    assert.deepEqual(direct.properties, []);
    assert.deepEqual(direct.unavailableMatches, []);
  });

  it("does not mistake a substring in a different town for a direct hit", async () => {
    const json = await run("Lund", {}, (rows) => { rows.properties[1].city = "Lundby"; });
    assert.equal(json.proximity.mode, "fallback");
    assert.deepEqual(json.unavailableMatches.map((r: Row) => r.propertyId), ["cabin"]);
  });

  it("keeps the minimum stay rule even at zero distance", async () => {
    const json = await run("near Lund", {}, (rows) => {
      Object.assign(rows.properties[0], { latitude: 55.71, longitude: 13.19, min_nights: 3 });
    });
    assert.equal(json.unavailableMatches[0].reasonCode, "min_nights_violation");
    assert.equal(json.unavailableMatches[0].approximateDistanceKm, 0);
    assert.deepEqual(json.properties, []);
  });

  it("rejects unclear proximity and never infers missing coordinates", async () => {
    assert.match((await run("near Lund", { country: "Germany" })).error, /city/i);
    assert.match((await run("near Unknownville")).error, /city/i);
    const missing = await run("near Lund", {}, (rows) => { rows.properties[0].latitude = null; });
    assert.deepEqual(missing.unavailableMatches, []);
    assert.deepEqual(missing.properties, []);
  });
});
