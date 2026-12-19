/**
 * Point 2 of the guest-journey review (2026-12-19): «Fem kilometer till golf
 * kan godkännas utan känt avstånd».
 *
 * A host enters a golf course as travel time («15 minutes by car», «45
 * minutes on foot»). smart-stays stores travel time as no verified distance:
 * `distance_km` is null (contracts/ts/location-chips-core.ts
 * attractionDistanceKm: minute units → null). Search read that row with
 * `Number(r.distance_km)`, and `Number(null)` is 0, so an unknown distance
 * became 0 km and met golf's 5 km rule. The host's own pages
 * (smart-stays contracts/ts/discovery-intents.ts golfNearbyFromSoT) count
 * only a row whose distance is a number ≥ 0 and ≤ 5.
 *
 * Pinned here, through the real search tool and the real resolver:
 *  - a golf row without km (null, empty, missing, travel time only) is no
 *    distance: golf is `unknown`, never `affirmed`, and the property does
 *    not meet `golf` / `near_golf_course`;
 *  - real distances 0, 2 and 5 km meet it, 9 km does not;
 *  - two fictional hosts in two countries never borrow each other's row;
 *  - the host's own yes (near_golf_course) still counts without a row.
 *
 * All hosts, domains and rows are fictional test data.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { executeTool } from "../lib/tools.js";
import type { ToolClients } from "../lib/tools-base.js";
import {
  GOLF_RADIUS_KM,
  normalizeSearchTerm,
  policyFactsFromRows,
  termState,
  type NodeFacts,
} from "../lib/search-requirements.js";

type Row = Record<string, unknown>;

const HOST_IT = "00000000-0000-4000-8000-0000000000a1";
const HOST_ES = "00000000-0000-4000-8000-0000000000b2";

const prop = (id: string, domain: string, region: string, city: string, country: string) => ({
  id, name: `Test stay ${domain}`, domain, published: true, region, city, country,
  latitude: null, longitude: null, max_guests: 4, currency: "EUR", property_type: "house",
  direct_booking_discount: null, min_nights: 1, buffer_nights_before: 0, buffer_nights_after: 0,
  pet_policy: null,
});

/** Golf rows per host: `undefined` = no row at all; otherwise the stored distance_km. */
function fixture(itKm: unknown[], esKm: unknown[], claims: Row[] = []): Record<string, Row[]> {
  const rows = (pid: string, kms: unknown[]) =>
    kms.map((km, i) => {
      const row: Row = { id: `${pid}-g${i}`, property_id: pid, type: "golf_course" };
      if (km !== undefined) row.distance_km = km;
      return row;
    });
  return {
    properties: [
      prop(HOST_IT, "test-golf-it.example", "Toscana", "Firenze", "Italy"),
      prop(HOST_ES, "test-golf-es.example", "Andalucía", "Marbella", "Spain"),
    ],
    property_attested_claims: claims,
    property_detected_amenities: [],
    host_policies: [],
    property_nearby_attractions: [...rows(HOST_IT, itKm), ...rows(HOST_ES, esKm)],
    // Closed in May, as in search-requirements.contract.test.ts: every match
    // is reported in unavailableMatches with the node's next window, so the
    // test reads the match decision without a price calculation.
    property_blocked_dates: [HOST_IT, HOST_ES].map((id) => ({ property_id: id, start_date: "2027-05-01", end_date: "2027-05-31", source: "manual" })),
  };
}

let tables: Record<string, Row[]> = fixture([], []);

function clients(): ToolClients {
  const q = (table: string) => {
    const ops: Array<(r: Row) => boolean> = [];
    let single = false;
    let win: [number, number] | null = null;
    const query: any = {
      select: () => query,
      eq: (c: string, v: unknown) => (ops.push((r) => r[c] === v), query),
      lt: (c: string, v: unknown) => (ops.push((r) => String(r[c]) < String(v)), query),
      gt: (c: string, v: unknown) => (ops.push((r) => String(r[c]) > String(v)), query),
      lte: (c: string, v: unknown) => (ops.push((r) => String(r[c]) <= String(v)), query),
      gte: (c: string, v: unknown) =>
        (ops.push((r) => (typeof v === "number" ? Number(r[c]) >= v : String(r[c]) >= String(v))), query),
      in: (c: string, vs: unknown[]) => (ops.push((r) => vs.includes(r[c])), query),
      or: () => query, neq: () => query, is: () => query, not: () => query, order: () => query, limit: () => query,
      range: (f: number, t: number) => ((win = [f, t]), query),
      maybeSingle: () => ((single = true), query),
      single: () => ((single = true), query),
      insert: () => query,
      then: (resolve: (v: unknown) => unknown) => {
        const all = (tables[table] ?? []).filter((r) => ops.every((op) => op(r)));
        const [f, t] = win ?? [0, Infinity];
        const data = all.slice(f, t + 1);
        return Promise.resolve(single ? { data: data[0] ?? null, error: null } : { data, error: null }).then(resolve);
      },
    };
    return query;
  };
  const c = { from: (t: string) => q(t) } as any;
  return { supabase: c, reader: c };
}

let originalFetch: typeof globalThis.fetch;
before(() => {
  originalFetch = globalThis.fetch;
  // The node's own availability answer: closed, with a next window.
  globalThis.fetch = (async () => {
    const body = { available: false, reasonCode: "host_blocked", nextAvailable: { checkIn: "2027-06-07", checkOut: "2027-06-10", nights: 3 } };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) } as Response;
  }) as typeof globalThis.fetch;
});
after(() => {
  globalThis.fetch = originalFetch;
});

/** Domains that meet the requirement (available or not). */
async function golfMatches(term: string): Promise<string[]> {
  const r = await executeTool(
    "hemmabo_search_properties",
    { guests: 2, checkIn: "2027-05-10", checkOut: "2027-05-13", amenities: [term] },
    clients(),
  );
  assert.notEqual(r.isError, true, r.content[0]?.text);
  const json = JSON.parse(r.content[0]?.text ?? "{}");
  return [...(json.properties ?? []), ...(json.unavailableMatches ?? [])]
    .map((p: Row) => String(p.domain))
    .sort();
}

const golfState = (rows: Row[], claimKeys: string[] = []): string => {
  const facts: NodeFacts = {
    claims: { affirmed: new Set(claimKeys), negated: new Set<string>() },
    policy: policyFactsFromRows(undefined, undefined, rows),
  };
  return termState(normalizeSearchTerm("golf")!, facts);
};

describe("point 2: a golf course without km is not 0 km", () => {
  it(`golf's radius is still ${GOLF_RADIUS_KM} km`, () => {
    assert.equal(GOLF_RADIUS_KM, 5);
  });

  for (const [label, value] of [
    ["null (travel time: 15 min by car)", null],
    ["null (travel time: 45 min on foot)", null],
    ["empty string", ""],
    ["blank string", "  "],
    ["missing column", undefined],
    ["not a number", "about 5"],
    ["a boolean", true],
  ] as const) {
    it(`${label}: the distance stays unknown and golf is not a yes`, () => {
      const row: Row = { type: "golf_course" };
      if (value !== undefined) row.distance_km = value;
      assert.deepEqual(policyFactsFromRows(undefined, undefined, [row]).golfCourseKm, []);
      assert.equal(golfState([row]), "unknown");
    });
  }

  for (const [km, want] of [[0, "affirmed"], [2, "affirmed"], [5, "affirmed"], [9, "unknown"], ["2.00", "affirmed"], ["9.00", "unknown"]] as const) {
    it(`a real distance of ${JSON.stringify(km)} km gives ${want}`, () => {
      assert.equal(golfState([{ type: "golf_course", distance_km: km }]), want);
    });
  }

  it("the host's own yes still counts without any distance", () => {
    assert.equal(golfState([{ type: "golf_course", distance_km: null }], ["near_golf_course"]), "affirmed");
  });
});

describe("point 2 through the search tool, two fictional hosts in two countries", () => {
  it("travel time only (km null) for both hosts: neither meets golf ≤ 5 km", async () => {
    tables = fixture([null], [null]);
    assert.deepEqual(await golfMatches("golf"), []);
    assert.deepEqual(await golfMatches("near_golf_course"), []);
  });

  it("2 km in Italy, 9 km in Spain: only the Italian stay meets it", async () => {
    tables = fixture([2], [9]);
    assert.deepEqual(await golfMatches("golf"), ["test-golf-it.example"]);
  });

  it("0 km and exactly 5 km are real distances and meet it", async () => {
    tables = fixture([0], [5]);
    assert.deepEqual(await golfMatches("golf"), ["test-golf-es.example", "test-golf-it.example"]);
  });

  it("an unknown row beside a known 9 km row is still no yes; a host's unknown row never borrows the other host's 2 km", async () => {
    tables = fixture([null, 9], [2]);
    assert.deepEqual(await golfMatches("golf"), ["test-golf-es.example"]);
  });

  it("the host's yes for near_golf_course still meets it without km", async () => {
    tables = fixture([null], [null], [{ property_id: HOST_IT, claim_key: "near_golf_course", state: "affirmed" }]);
    assert.deepEqual(await golfMatches("golf"), ["test-golf-it.example"]);
  });
});
