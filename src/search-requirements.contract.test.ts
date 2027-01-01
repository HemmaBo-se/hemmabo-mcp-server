/**
 * One vocabulary for what search returns and what search accepts.
 *
 * Independent review 2026-12-17 (ChatGPT, through the connected HemmaBo app,
 * region Südschweden, 6 guests, 12–15 Feb 2027, MCP f4949ec): 79 of 79 host
 * yes codes matched, 57 host no codes matched together as exclusions, but
 * 16 names did not, six of them names search had itself returned as
 * positive signals (allows_pets, allows_dogs, pet_friendly, infants_allowed,
 * outdoor_smoking_only, remote_work_friendly). The signals came from the old
 * checkboxes, the requirement only from the claims ledger.
 *
 * The fixture is the two published nodes as read in production 2026-12-17
 * (Supabase, read only): the villa's 79 yes and 57 no claims, pet policy
 * allowed (dogs yes, cats no), smoking outdoors only, parties with
 * conditions, a golf course 1.8 km away; Kaj with dogs yes, smoking outdoors
 * only, parties not allowed, no hot tub. The checkboxes are as in production.
 *
 * Pinned here: each of the 16 names and the 14 combinations, before (what
 * the review saw) and after; the 79 / 57 / 15 that already worked; every
 * signal can be sent back as a requirement; the policy rules for pets,
 * smoking, parties, infants, remote work and golf, including the cases the
 * villa does not have.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { executeTool } from "../lib/tools.js";
import { buildPropertySignals, type ToolClients } from "../lib/tools-base.js";
import { claimKeysAnswered } from "../lib/amenity-requirements.js";
import {
  GOLF_RADIUS_KM,
  NO_POLICY_FACTS,
  normalizeSearchTerm,
  resolveTerm,
  termState,
  type NodeFacts,
  type PolicyFacts,
} from "../lib/search-requirements.js";

type Row = Record<string, unknown>;
const KEYS = JSON.parse(
  readFileSync(new URL("./fixtures/sokprov-2026-12-17-keys.json", import.meta.url), "utf8"),
) as { yes: string[]; alt: string[]; no: string[] };

const VILLA = "3ef1d46d-5c23-46fe-86cb-8e714abf734f";
const KAJ = "2ef6c790-8930-4f94-a265-6582e4c5f17e";
const prop = (id: string, name: string, domain: string, max: number, pet: string) => ({
  id, name, domain, published: true, region: "Skåne län", city: "Kävlinge", country: "Sweden",
  max_guests: max, min_nights: 1, buffer_nights_before: 0, buffer_nights_after: 0, pet_policy: pet,
});
const claimRows = (pid: string, ks: string[], state: string) => ks.map((k) => ({ property_id: pid, claim_key: k, state }));

function production(): Record<string, Row[]> {
  return {
    properties: [
      prop(VILLA, "Villa Åkerlyckan", "villaakerlyckan.se", 6, "allowed"),
      prop(KAJ, "Lakeview Home", "lakeviewhome.se", 8, "allowed"),
    ],
    property_attested_claims: [
      ...claimRows(VILLA, Array.from(new Set([...KEYS.yes, "pets_dogs", "smoking_outdoor"])), "affirmed"),
      ...claimRows(VILLA, KEYS.no, "negated"),
      ...claimRows(KAJ, ["crib_available", "high_chair", "long_term_stays", "pets_dogs", "smoking_outdoor", "wifi", "workspace"], "affirmed"),
      ...claimRows(KAJ, ["hot_tub", "smoking_indoor"], "negated"),
    ],
    property_detected_amenities: [
      { property_id: VILLA, allows_pets: true, allows_dogs: true, allows_cats: false, pet_friendly: true, infants_allowed: true, smoking_allowed: true, outdoor_smoking_only: true, remote_work_friendly: true, near_golf_course: false, allows_parties: false, allows_events: false, bachelorette_party_friendly: false, long_term_stays: true },
      { property_id: KAJ, allows_pets: true, allows_dogs: true, allows_cats: false, pet_friendly: true, infants_allowed: true, smoking_allowed: true, outdoor_smoking_only: true, remote_work_friendly: false, near_golf_course: false, long_term_stays: true },
    ],
    host_policies: [
      { property_id: VILLA, smoking_policy: "outdoor_only", parties_events: "with_conditions" },
      { property_id: KAJ, smoking_policy: "outdoor_only", parties_events: "not_allowed" },
    ],
    property_nearby_attractions: [
      { id: "a1", property_id: VILLA, type: "golf_course", distance_km: 1.8 },
      { id: "a2", property_id: VILLA, type: "beach", distance_km: 3.2 },
      { id: "a3", property_id: VILLA, type: "hiking_trail", distance_km: 2.0 },
    ],
    // Closed in February: each match is reported in unavailableMatches.
    property_blocked_dates: [VILLA, KAJ].map((id) => ({ property_id: id, start_date: "2027-02-01", end_date: "2027-02-28", source: "manual" })),
  };
}

let tables = production();
let failTable: string | null = null;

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
        if (table === failTable) return Promise.resolve({ data: null, error: { message: "permission denied" } }).then(resolve);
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
  globalThis.fetch = (async () => {
    const body = { available: false, reasonCode: "host_blocked", nextAvailable: { checkIn: "2027-03-05", checkOut: "2027-03-08", nights: 3 } };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) } as Response;
  }) as typeof globalThis.fetch;
});
after(() => {
  globalThis.fetch = originalFetch;
});

const STAY = { region: "Südschweden", guests: 6, checkIn: "2027-02-12", checkOut: "2027-02-15" };

async function search(amenities: string[], excluded: string[] = []) {
  tables = production();
  failTable = null;
  const args: Row = { ...STAY };
  if (amenities.length) args.amenities = amenities;
  if (excluded.length) args.excludedAmenities = excluded;
  const r = await executeTool("hemmabo_search_properties", args, clients());
  const json = JSON.parse(r.content[0]?.text ?? "{}");
  const all = [...(json.properties ?? []), ...(json.unavailableMatches ?? [])] as Row[];
  return { isError: r.isError, json, villa: all.find((p) => p.domain === "villaakerlyckan.se") };
}

describe("the 16 names the review found, after the fix", () => {
  // Each is a match now: the host's own answer says yes.
  const NOW_MATCH = [
    "allows_pets", "allows_dogs", "pet_friendly", "pets_allowed", // A: pet policy allowed, dogs yes
    "outdoor_smoking_only", // B: smoking outdoors yes, indoors no
    "remote_work_friendly", "remote-work", // C/D: wifi and workspace, both yes
    "dog-friendly", "dog-hot-tub", // C: the topic pages' own rules
    "golf", "near_golf_course", // C/D: the host's golf course 1.8 km ≤ 5 km
  ];
  for (const term of NOW_MATCH) {
    it(`${term}: the villa matches, and amenityFacts says affirmed`, async () => {
      const { villa } = await search([term]);
      assert.ok(villa, term);
      const key = normalizeSearchTerm(term)!;
      assert.equal((villa.amenityFacts as Row)[key], "affirmed");
    });
  }

  for (const term of ["hen-party", "bachelorette_party_friendly", "allows_parties", "allows_events"]) {
    it(`${term}: parties with conditions is not a match, and the answer says conditional, not "no stay"`, async () => {
      const { villa, json } = await search([term]);
      assert.equal(villa, undefined);
      assert.equal(json.amenityRequirement.nodesWithConditionalAnswer, 1);
      assert.match(json.agentGuidance, /allow it with conditions or on request/);
      assert.match(json.agentGuidance, /Do NOT call it a yes/);
      assert.doesNotMatch(json.agentGuidance, /No property in this location and capacity has a host-declared yes/);
    });
  }

  it("infants_allowed: no host answer exists, so no match, and the answer does not say that no stay exists", async () => {
    const { villa, json } = await search(["infants_allowed"]);
    assert.equal(villa, undefined);
    assert.deepEqual(json.amenityRequirement.noHostSourceTerms, ["infants_allowed"]);
    assert.equal(json.amenityRequirement.terms.infants_allowed.basis, "no_host_source");
    assert.match(json.agentGuidance, /Do NOT tell the guest that no stay exists/);
  });

  it("a crib or a high chair never stands in for an infant policy", async () => {
    const { villa } = await search(["infants_allowed", "crib_available", "high_chair"]);
    assert.equal(villa, undefined);
    const crib = await search(["crib_available", "high_chair"]);
    assert.ok(crib.villa);
  });
});

describe("the 14 combinations, before → after", () => {
  // [amenities, excluded, the review's result (before), after]
  const CASES: Array<[string[], string[], boolean, boolean]> = [
    [["pets_dogs", "hot_tub"], [], true, true],
    [["pets_dogs", "hot_tub", "remote_work_friendly"], [], false, true],
    [["pets_dogs", "hot_tub", "wifi", "workspace"], [], true, true],
    [["pets_dogs", "hot_tub", "near_golf_course"], [], false, true],
    [["pets_dogs", "hot_tub", "outdoor_smoking_only"], [], false, true],
    [["pets_dogs", "hot_tub", "smoking_outdoor"], ["smoking_indoor"], true, true],
    [["hot_tub", "allows_dogs"], [], false, true],
    [["hot_tub", "pets_allowed"], [], false, true],
    [["hot_tub", "allows_pets"], [], false, true],
    [["pets_dogs", "hot_tub", "infants_allowed"], [], false, false],
    [["pets_dogs", "hot_tub", "long_term_stays"], [], true, true],
    [["hot_tub", "ev_charging", "pets_dogs", "wifi", "workspace"], [], true, true],
    [["wifi", "workspace"], [], true, true],
    [["smoking_outdoor"], ["smoking_indoor"], true, true],
  ];
  for (const [amenities, excluded, , expected] of CASES) {
    it(`${amenities.join(" + ")}${excluded.length ? ` without ${excluded.join(", ")}` : ""} → ${expected ? "match" : "no match"}`, async () => {
      const { villa } = await search(amenities, excluded);
      assert.equal(Boolean(villa), expected);
    });
  }
});

describe("what already worked is kept", () => {
  it("each of the 79 host yes codes alone finds the villa", async () => {
    for (const term of KEYS.yes) assert.ok((await search([term])).villa, term);
  });

  it("the 79 together find the villa, as 76 conditions", async () => {
    const { villa, json } = await search(KEYS.yes);
    assert.ok(villa);
    // 75 until 2026-12-18; free_parking_onsite is now its own condition,
    // no longer folded into parking (VD review 2026-12-18).
    assert.equal(json.amenities.length, 76);
  });

  it("the 57 host no codes together, as exclusions, find the villa", async () => {
    const { villa } = await search([], KEYS.no);
    assert.ok(villa);
  });

  it("the 15 spellings that worked still work", async () => {
    assert.equal(KEYS.alt.length, 15);
    for (const term of KEYS.alt) assert.ok((await search([term])).villa, term);
  });

  it("a plain search returns both nodes and no requirement fields", async () => {
    const { json } = await search([]);
    assert.equal(json.amenityRequirement, undefined);
    assert.equal([...json.properties, ...json.unavailableMatches].length, 2);
  });

  it("Kaj has no hot tub: a hot-tub requirement still leaves it out", async () => {
    const { json } = await search(["hot_tub", "allows_dogs"]);
    const domains = json.unavailableMatches.map((p: Row) => p.domain);
    assert.deepEqual(domains, ["villaakerlyckan.se"]);
  });
});

describe("a failed read is an error, never a yes and never a no", () => {
  for (const table of ["host_policies", "property_nearby_attractions"]) {
    it(table, async () => {
      tables = production();
      failTable = table;
      const r = await executeTool("hemmabo_search_properties", { ...STAY, amenities: ["allows_dogs"] }, clients());
      assert.equal(r.isError, true);
      assert.match(JSON.parse(r.content[0].text).error, /cannot be read right now/);
    });
  }

  it("a claim-only requirement does not read the policy tables", async () => {
    tables = production();
    failTable = "host_policies";
    const r = await executeTool("hemmabo_search_properties", { ...STAY, amenities: ["hot_tub"] }, clients());
    assert.notEqual(r.isError, true);
  });
});

// ── The rules, including cases the villa does not have ─────────────────────

const claims = (affirmed: string[], negated: string[] = []) => ({
  affirmed: new Set(affirmed),
  negated: new Set(negated),
  known: new Set([...affirmed, ...negated]),
});
const facts = (c: ReturnType<typeof claims> | undefined, p: Partial<PolicyFacts> = {}): NodeFacts => ({
  claims: c,
  policy: { ...NO_POLICY_FACTS, ...p },
});
const state = (term: string, f: NodeFacts) => termState(normalizeSearchTerm(term)!, f);

describe("pets: the category answer and the species answers stay apart", () => {
  it("dogs yes, cats no, pets allowed: pets yes, dogs yes, cats no", () => {
    const f = facts(claims(["pets_dogs"], ["pets_cats"]), { petPolicy: "allowed" });
    assert.equal(state("allows_pets", f), "affirmed");
    assert.equal(state("allows_dogs", f), "affirmed");
    assert.equal(state("allows_cats", f), "negated");
  });

  it("cats yes, dogs no: the reverse", () => {
    const f = facts(claims(["pets_cats"], ["pets_dogs"]), { petPolicy: "allowed" });
    assert.equal(state("allows_cats", f), "affirmed");
    assert.equal(state("dog-friendly", f), "negated");
    assert.equal(state("allows_dogs", f), "negated");
  });

  it("pets allowed with no species answer: pets yes, but no animal is a yes", () => {
    const f = facts(claims([]), { petPolicy: "allowed" });
    assert.equal(state("pets_allowed", f), "affirmed");
    assert.equal(state("allows_dogs", f), "unknown");
    assert.equal(state("allows_cats", f), "unknown");
    assert.equal(state("dog-friendly", f), "unknown");
  });

  it("pets on request: conditional for every animal, never a yes", () => {
    const f = facts(claims(["pets_dogs"]), { petPolicy: "by_request" });
    for (const t of ["allows_pets", "allows_dogs", "allows_cats", "dog-friendly"]) assert.equal(state(t, f), "conditional", t);
  });

  it("pets not allowed: no for every animal, even with an old dog yes", () => {
    const f = facts(claims(["pets_dogs"]), { petPolicy: "not_allowed" });
    for (const t of ["allows_pets", "allows_dogs", "allows_cats"]) assert.equal(state(t, f), "negated", t);
  });

  it("no answer at all: unknown, and the old checkbox is never read", () => {
    assert.equal(state("allows_pets", facts(undefined)), "unknown");
    const signals = buildPropertySignals({ allows_pets: true, allows_dogs: true, pet_friendly: true }, undefined, NO_POLICY_FACTS);
    assert.equal(signals?.policies, undefined);
  });

  it("a guest who needs a stay without pets: only the host's no matches", () => {
    assert.equal(state("allows_pets", facts(claims([]), { petPolicy: "not_allowed" })), "negated");
    assert.equal(state("allows_pets", facts(claims([]), { petPolicy: "allowed" })), "affirmed");
  });
});

describe("smoking: five answers kept apart", () => {
  const cases: Array<[string, NodeFacts, Record<string, string>]> = [
    ["indoors allowed", facts(claims(["smoking_indoor", "smoking_outdoor"]), { smokingPolicy: "allowed" }),
      { smoking_allowed: "affirmed", outdoor_smoking_only: "negated", no_smoking: "negated" }],
    ["outdoors only", facts(claims(["smoking_outdoor"], ["smoking_indoor"]), { smokingPolicy: "outdoor_only" }),
      { smoking_allowed: "affirmed", outdoor_smoking_only: "affirmed", no_smoking: "negated" }],
    ["outdoors yes, indoors unanswered", facts(claims(["smoking_outdoor"]), {}),
      { smoking_allowed: "affirmed", outdoor_smoking_only: "unknown", no_smoking: "negated" }],
    ["not allowed", facts(claims([]), { smokingPolicy: "not_allowed" }),
      { smoking_allowed: "negated", outdoor_smoking_only: "negated", no_smoking: "affirmed" }],
    ["unknown", facts(claims([]), {}),
      { smoking_allowed: "unknown", outdoor_smoking_only: "unknown", no_smoking: "unknown" }],
  ];
  for (const [name, f, want] of cases) {
    it(name, () => {
      for (const [t, s] of Object.entries(want)) assert.equal(state(t, f), s, `${name}: ${t}`);
    });
  }
});

describe("parties and events: allowed, with conditions, not allowed, unknown", () => {
  const terms = ["allows_parties", "allows_events", "bachelorette_party_friendly", "bachelor_party_friendly"];
  const want: Record<string, string> = { allowed: "affirmed", with_conditions: "conditional", not_allowed: "negated" };
  for (const [answer, s] of Object.entries(want)) {
    it(answer, () => {
      const f = facts(claims(["hot_tub"]), { partiesEvents: answer as PolicyFacts["partiesEvents"] });
      for (const t of terms) assert.equal(state(t, f), s, t);
      assert.equal(state("hen-party", f), s);
    });
  }
  it("no answer is unknown, and a hot tub is no permission to party", () => {
    const f = facts(claims(["hot_tub"]), {});
    for (const t of [...terms, "hen-party"]) assert.equal(state(t, f), "unknown", t);
  });
  it("hen-party also needs the hot tub, as its topic page does", () => {
    assert.equal(state("hen-party", facts(claims([], ["hot_tub"]), { partiesEvents: "allowed" })), "negated");
  });
});

describe("remote work: wifi and a workspace, and no speed", () => {
  it("both yes is a yes; one missing is not", () => {
    assert.equal(state("remote_work_friendly", facts(claims(["wifi", "workspace"]))), "affirmed");
    assert.equal(state("remote_work_friendly", facts(claims(["wifi"]))), "unknown");
    assert.equal(state("remote-work", facts(claims(["wifi"], ["workspace"]))), "negated");
  });
  it("a speed test alone never makes the signal", () => {
    const s = buildPropertySignals({ remote_work_friendly: true, wifi_download_mbps: 98.1 }, claims([]), NO_POLICY_FACTS);
    assert.equal(s?.suitability, undefined);
  });
  it("its meaning says it promises no speed", () => {
    assert.match(resolveTerm("remote_work_friendly").meaning ?? "", /nothing about internet speed/);
  });
});

describe("golf: the host's own golf course within golf's own radius", () => {
  it(`radius is ${GOLF_RADIUS_KM} km, the same as smart-stays discovery-intents.ts`, () => {
    assert.equal(GOLF_RADIUS_KM, 5);
  });
  it("1.8 km and exactly 5 km are near; 5.1 km is not", () => {
    assert.equal(state("golf", facts(claims([]), { golfCourseKm: [1.8] })), "affirmed");
    assert.equal(state("golf", facts(claims([]), { golfCourseKm: [5] })), "affirmed");
    assert.equal(state("near_golf_course", facts(claims([]), { golfCourseKm: [5.1] })), "unknown");
  });
  it("the host's yes counts without a row", () => {
    assert.equal(state("golf", facts(claims(["near_golf_course"]))), "affirmed");
  });
  it("the 5 km rule is golf's only: a beach row 3 km away does not make near_beach a yes", () => {
    const f = facts(claims([]), { golfCourseKm: [] });
    assert.equal(state("near_beach", f), "unknown");
    assert.equal(resolveTerm("near_beach").basis, "host_claim");
  });
});

describe("every signal returned can be sent back with the same answer", () => {
  const nodes: Array<[string, ReturnType<typeof claims>, Partial<PolicyFacts>]> = [
    ["villa", claims([...KEYS.yes, "pets_dogs", "smoking_outdoor"], KEYS.no), { petPolicy: "allowed", smokingPolicy: "outdoor_only", partiesEvents: "with_conditions", golfCourseKm: [1.8] }],
    ["kaj", claims(["pets_dogs", "smoking_outdoor", "wifi", "workspace", "long_term_stays"], ["hot_tub", "smoking_indoor"]), { petPolicy: "allowed", smokingPolicy: "outdoor_only", partiesEvents: "not_allowed" }],
    ["party house", claims(["hot_tub", "pets_cats", "smoking_indoor", "smoking_outdoor"], ["pets_dogs"]), { petPolicy: "allowed", smokingPolicy: "allowed", partiesEvents: "allowed" }],
  ];
  for (const [name, c, p] of nodes) {
    it(name, () => {
      const policy = { ...NO_POLICY_FACTS, ...p };
      const mirror = { allows_pets: true, allows_dogs: true, pet_friendly: true, infants_allowed: true, remote_work_friendly: true, outdoor_smoking_only: true, smoking_allowed: true };
      const signals = buildPropertySignals(mirror, c, policy) ?? {};
      const f = { claims: c, policy };
      for (const group of ["amenities", "policies", "suitability", "setting"]) {
        for (const term of (signals[group] ?? []) as string[]) {
          assert.equal(termState(normalizeSearchTerm(term)!, f), "affirmed", `${name}: ${group}.${term}`);
        }
      }
      assert.equal(((signals.policies ?? []) as string[]).includes("infants_allowed"), false);
    });
  }

  it("the villa's signals: the host's answers, golf now included, infants gone", () => {
    const [, c, p] = nodes[0];
    const s = buildPropertySignals({ infants_allowed: true, remote_work_friendly: true }, c, { ...NO_POLICY_FACTS, ...p })!;
    assert.deepEqual([...s.policies].sort(), ["allows_dogs", "allows_pets", "long_term_stays", "outdoor_smoking_only", "pet_friendly"]);
    assert.deepEqual(s.suitability, ["remote_work_friendly"]);
    assert.deepEqual(s.setting, ["near_golf_course"]);
  });
});

describe("names", () => {
  it("topic page addresses and their spellings resolve to one name", () => {
    for (const [input, want] of [["dog-hot-tub", "dog_hot_tub"], ["Hen party", "hen_party"], ["remote-work", "remote_work"], ["GOLF", "golf"]]) {
      assert.equal(normalizeSearchTerm(input), want);
    }
  });
  it("a name no host answers is reported as unrecognized, not as a host's no", async () => {
    const { json } = await search(["helipad"]);
    assert.deepEqual(json.amenityRequirement.unrecognizedTerms, ["helipad"]);
    assert.match(json.agentGuidance, /not because hosts said no/);
  });
});

/**
 * VD review 2026-12-18 (ChatGPT, 140 calls, MCP 90797ef): the base answer
 * showed 19 of the villa's 75 yes keys and 16 of its 57 no keys, while the
 * guidance called anything missing UNKNOWN. Proven case, call 138: a targeted
 * search gave dishwasher and washing_machine affirmed, baby_bath negated,
 * none of them in the base answer. And free_parking_onsite was folded into
 * parking, so a match did not prove the parking was free.
 */
describe("the base answer shows every yes and no the host has given", () => {
  // The fixture's February is closed, so the signals are built the way the
  // search builds them for an open stay: the villa's checkbox row, its
  // ledger rows folded as readPropertyClaims folds them, its policy facts.
  const villaSignals = () => {
    const t = production();
    const claims = { affirmed: new Set<string>(), negated: new Set<string>(), known: new Set<string>() };
    for (const r of t.property_attested_claims.filter((r) => r.property_id === VILLA)) {
      for (const k of claimKeysAnswered(String(r.claim_key))) {
        claims.known.add(k);
        (r.state === "affirmed" ? claims.affirmed : claims.negated).add(k);
      }
    }
    const policy: PolicyFacts = {
      petPolicy: "allowed", smokingPolicy: "outdoor_only", partiesEvents: "with_conditions", golfCourseKm: [1.8],
    };
    const row = t.property_detected_amenities.find((r) => r.property_id === VILLA);
    return buildPropertySignals(row, claims, policy) as Record<string, string[]>;
  };

  it("dishwasher, washing machine and the parking answers are in amenities, baby bath in amenities_negated", () => {
    const sig = villaSignals();
    for (const k of ["dishwasher", "washing_machine", "free_parking_onsite", "free_street_parking", "paid_parking_onsite"]) {
      assert.ok(sig.amenities.includes(k), k);
    }
    assert.ok(sig.amenities_negated.includes("baby_bath"));
  });

  it("every one of the villa's 79 yes and 57 no answers is in the base answer", () => {
    const sig = villaSignals();
    const shown = new Set(Object.values(sig).flat().map((v) => normalizeSearchTerm(v)));
    // Policy claims are shown in the policy lists under the policy name.
    const SHOWN_AS_POLICY: Record<string, string> = { pets_dogs: "allows_dogs", smoking_outdoor: "outdoor_smoking_only" };
    const missingYes = KEYS.yes.filter((k) => !shown.has(normalizeSearchTerm(SHOWN_AS_POLICY[k] ?? k)));
    const missingNo = KEYS.no.filter((k) => !shown.has(normalizeSearchTerm(k)));
    assert.deepEqual(missingYes, []);
    assert.deepEqual(missingNo, []);
  });

  it("every added name is a host answer, and a yes and its no never appear together", () => {
    const sig = villaSignals();
    const yes = new Set(sig.amenities);
    for (const k of sig.amenities_negated) assert.ok(!yes.has(k), k);
    const before = buildPropertySignals(production().property_detected_amenities[0], {
      affirmed: new Set(), negated: new Set(), known: new Set(),
    }, NO_POLICY_FACTS) as Record<string, string[]> | null;
    const old = new Set(Object.values(before ?? {}).flat());
    const answered = new Set([...KEYS.yes, ...KEYS.no].flatMap((k) => claimKeysAnswered(k)));
    for (const k of [...sig.amenities, ...sig.amenities_negated]) {
      assert.ok(answered.has(k) || old.has(k), `${k} is neither a host answer nor shown before`);
    }
  });

  it("no answers, no added names: a node without ledger rows shows only what it showed before", () => {
    const row = production().property_detected_amenities[0];
    const empty = { affirmed: new Set<string>(), negated: new Set<string>(), known: new Set<string>() };
    const sig = buildPropertySignals(row, empty, NO_POLICY_FACTS) as Record<string, string[]>;
    assert.ok(!(sig.amenities ?? []).includes("dishwasher"));
    assert.equal(sig.amenities_negated, undefined);
  });

  it("every new name can be sent back as a requirement and gives the same answer", async () => {
    for (const k of ["dishwasher", "washing_machine", "free_parking_onsite"]) {
      const r = await search([k]);
      assert.equal((r.villa!.amenityFacts as Row)[k], "affirmed", k);
    }
    const r = await search([], ["baby_bath"]);
    assert.ok(r.villa);
  });

  it("the guidance sends the agent to a targeted search before it calls anything unknown", async () => {
    const { json } = await search(["hot_tub"]);
    assert.doesNotMatch(json.signalsGuidance, /absent from both lists the answer is UNKNOWN/);
    assert.match(json.signalsGuidance, /do NOT call it unknown yet/);
    assert.match(json.signalsGuidance, /Only when amenityFacts says unknown/);
  });
});

describe("free parking is answered only by the host's yes to free parking", () => {
  const withClaims = async (affirmed: string[], amenities: string[]) => {
    tables = production();
    tables.property_attested_claims = claimRows(VILLA, affirmed, "affirmed");
    failTable = null;
    const r = await executeTool("hemmabo_search_properties", { ...STAY, amenities }, clients());
    const json = JSON.parse(r.content[0]?.text ?? "{}");
    const all = [...(json.properties ?? []), ...(json.unavailableMatches ?? [])] as Row[];
    return { json, villa: all.find((p) => p.domain === "villaakerlyckan.se") };
  };

  it("parking alone does not match free_parking_onsite", async () => {
    const { villa, json } = await withClaims(["parking"], ["free_parking_onsite"]);
    assert.equal(villa, undefined);
    assert.deepEqual(json.amenities, ["free_parking_onsite"]);
  });

  it("paid parking on site does not match free_parking_onsite", async () => {
    const { villa } = await withClaims(["paid_parking_onsite"], ["free_parking_onsite"]);
    assert.equal(villa, undefined);
  });

  it("the host's yes to free parking on site matches free_parking_onsite, and parking too", async () => {
    const free = await withClaims(["free_parking_onsite"], ["free_parking_onsite"]);
    assert.ok(free.villa);
    const parking = await withClaims(["free_parking_onsite"], ["parking"]);
    assert.ok(parking.villa);
    assert.equal((parking.villa!.amenityFacts as Row).parking, "affirmed");
  });

  it("other aliases still fold as before (bbq is grill)", async () => {
    const { villa, json } = await withClaims(["bbq"], ["bbq"]);
    assert.ok(villa);
    assert.deepEqual(json.amenities, ["grill"]);
  });
});
