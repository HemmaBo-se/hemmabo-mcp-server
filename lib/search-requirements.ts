/**
 * One vocabulary for what search returns and what search accepts.
 *
 * Found 2026-12-17 (independent review in ChatGPT, 110 terms and 14
 * combinations against villaakerlyckan.se): search returned `allows_pets`,
 * `allows_dogs`, `pet_friendly`, `infants_allowed`, `outdoor_smoking_only`
 * and `remote_work_friendly` as positive signals, but the same names sent
 * back as `amenities` made the property disappear. The signals were read
 * from the old checkboxes (`property_detected_amenities`), the requirement
 * only from the claims ledger, so a name from the first list was "not
 * answered" in the second. The topic page words (`golf`, `remote-work`,
 * `dog-hot-tub`, `hen-party`) had the same fault.
 *
 * Here each name an agent can send is resolved to the host's own answer,
 * from the same source and by the same rule the host's own pages use:
 *
 *  - a claim key: the claims ledger, as before (amenity-requirements.ts);
 *  - a policy name: the host's policy answer (`properties.pet_policy`,
 *    `host_policies.smoking_policy`, `host_policies.parties_events`) and the
 *    per-species / smoking claims, by the rules of smart-stays
 *    contracts/ts/pet-request-match.ts, parties-policy.ts and
 *    property-claims-core.ts;
 *  - a derived name: the facts it is derived from (remote work = wifi and a
 *    workspace, both the host's yes; golf nearby = the host's own golf course
 *    row within GOLF_RADIUS_KM, smart-stays contracts/ts/discovery-intents.ts);
 *  - a topic page word: the topic page's own rule (discovery-intents.ts
 *    PAGE_INTENTS), so the page and the search say the same thing.
 *
 * States: `affirmed` (yes), `negated` (no), `unknown` (no answer) and
 * `conditional` (the host allows it with conditions or on request). Only
 * `affirmed` meets a requirement and only `negated` meets an exclusion;
 * `conditional` meets neither and is never turned into a yes.
 *
 * The signals a search returns are computed from the same resolver, so a
 * signal sent back as a requirement gives the same answer.
 */
import {
  amenityClaimState,
  canonicalAmenityClaimKey,
  normalizeAmenityRequirement,
  type NodeClaims,
} from "./amenity-requirements.js";
import { localizedAmenityLabel } from "./amenity-labels.js";

export type RequirementState = "affirmed" | "negated" | "unknown" | "conditional";

/**
 * Verbatim from smart-stays contracts/ts/discovery-intents.ts (GOLF_RADIUS_KM,
 * golfNearbyFromSoT). The radius is golf's own; no other category uses it.
 */
export const GOLF_RADIUS_KM = 5;

/** The host's answers that are not amenity claims, per node. */
export type PolicyFacts = {
  /** properties.pet_policy */
  petPolicy: "allowed" | "by_request" | "not_allowed" | null;
  /** host_policies.smoking_policy */
  smokingPolicy: "allowed" | "outdoor_only" | "not_allowed" | null;
  /** host_policies.parties_events (one answer for parties and events) */
  partiesEvents: "allowed" | "with_conditions" | "not_allowed" | null;
  /** distance_km of the host's own `golf_course` rows (property_nearby_attractions) */
  golfCourseKm: number[];
};

export const NO_POLICY_FACTS: PolicyFacts = {
  petPolicy: null,
  smokingPolicy: null,
  partiesEvents: null,
  golfCourseKm: [],
};

function token<T extends string>(raw: unknown, allowed: readonly T[]): T | null {
  const lower = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return (allowed as readonly string[]).includes(lower) ? (lower as T) : null;
}

/**
 * A stored distance in km, or null when the host gave none.
 *
 * smart-stays stores travel time («15 min by car») as `distance_km` null
 * (contracts/ts/location-chips-core.ts attractionDistanceKm), and the host's
 * own pages count only a number ≥ 0 (discovery-intents.ts golfNearbyFromSoT).
 * `Number(null)` and `Number("")` are 0, so they are never converted: an
 * unknown distance stays unknown (review point 2, 2026-12-19). A numeric
 * string ("1.80", as PostgREST may send NUMERIC) is still read.
 */
function knownDistanceKm(raw: unknown): number | null {
  let value: number;
  if (typeof raw === "number") value = raw;
  else if (typeof raw === "string" && /^\s*\d+(?:\.\d+)?\s*$/.test(raw)) value = Number(raw);
  else return null;
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** Normalize the raw database values; anything else is no answer. */
export function policyFactsFromRows(
  property: Record<string, unknown> | undefined,
  hostPolicies: Record<string, unknown> | undefined,
  golfRows: ReadonlyArray<Record<string, unknown>>,
): PolicyFacts {
  return {
    petPolicy: token(property?.pet_policy, ["allowed", "by_request", "not_allowed"] as const),
    smokingPolicy: token(hostPolicies?.smoking_policy, ["allowed", "outdoor_only", "not_allowed"] as const),
    // parties-policy.ts: only the three canonical tokens are an answer.
    partiesEvents: token(hostPolicies?.parties_events, ["allowed", "with_conditions", "not_allowed"] as const),
    golfCourseKm: golfRows
      .map((r) => knownDistanceKm(r.distance_km))
      .filter((d): d is number => d !== null),
  };
}

export type NodeFacts = { claims: NodeClaims | undefined; policy: PolicyFacts };

type Rule = {
  /** Where the answer comes from, told to the agent with every requirement. */
  basis: "host_policy" | "derived" | "topic_page" | "no_host_source";
  /** What the agent can say about it, in one line. */
  meaning: string;
  /** Whether evaluating it needs the policy facts (one extra read). */
  needsPolicy: boolean;
  state: (f: NodeFacts) => RequirementState;
};

const claim = (f: NodeFacts, key: string) => amenityClaimState(f.claims, key);

/** All of them yes ⇒ yes; any no ⇒ no; else conditional if any is, else unknown. */
function all(...states: RequirementState[]): RequirementState {
  if (states.every((s) => s === "affirmed")) return "affirmed";
  if (states.some((s) => s === "negated")) return "negated";
  if (states.some((s) => s === "conditional")) return "conditional";
  return "unknown";
}

/**
 * «A pet», no animal named: the category answer decides
 * (pet-request-match.ts). The old checkbox is never read.
 */
function petsCategory(f: NodeFacts): RequirementState {
  const p = f.policy.petPolicy;
  const dogs = claim(f, "pets_dogs");
  const cats = claim(f, "pets_cats");
  if (p === "not_allowed") return "negated";
  if (p === "by_request") return "conditional";
  if (p === "allowed") return dogs === "negated" && cats === "negated" ? "negated" : "affirmed";
  // No category answer: a species yes is a stored yes, both species no is a no.
  if (dogs === "affirmed" || cats === "affirmed") return "affirmed";
  if (dogs === "negated" && cats === "negated") return "negated";
  return "unknown";
}

/** A named animal: only the host's yes for that animal (pet-request-match.ts). */
function species(key: "pets_dogs" | "pets_cats") {
  return (f: NodeFacts): RequirementState => {
    const p = f.policy.petPolicy;
    if (p === "not_allowed") return "negated";
    if (p === "by_request") return "conditional";
    return claim(f, key);
  };
}

/** The dog topic pages: dogs yes and pets allowed (domain-gate dogsWelcome). */
function dogsWelcome(f: NodeFacts): RequirementState {
  const p = f.policy.petPolicy;
  const dogs = claim(f, "pets_dogs");
  if (p === "not_allowed" || dogs === "negated") return "negated";
  if (p === "by_request") return "conditional";
  if (p === "allowed" && dogs === "affirmed") return "affirmed";
  return "unknown";
}

/** parties-policy.ts: with_conditions is permission with conditions, not a plain yes. */
function parties(f: NodeFacts): RequirementState {
  switch (f.policy.partiesEvents) {
    case "allowed": return "affirmed";
    case "with_conditions": return "conditional";
    case "not_allowed": return "negated";
    default: return "unknown";
  }
}

/** Smoking outdoors and never indoors: the two smoking claims together. */
function outdoorSmokingOnly(f: NodeFacts): RequirementState {
  const outdoor = claim(f, "smoking_outdoor");
  const indoor = claim(f, "smoking_indoor");
  if (outdoor === "affirmed" && indoor === "negated") return "affirmed";
  if (indoor === "affirmed" || outdoor === "negated") return "negated";
  if (f.policy.smokingPolicy === "not_allowed") return "negated";
  return "unknown";
}

/** Smoking allowed somewhere (indoors or outdoors). */
function smokingAllowed(f: NodeFacts): RequirementState {
  const outdoor = claim(f, "smoking_outdoor");
  const indoor = claim(f, "smoking_indoor");
  if (outdoor === "affirmed" || indoor === "affirmed") return "affirmed";
  if (f.policy.smokingPolicy === "not_allowed") return "negated";
  if (outdoor === "negated" && indoor === "negated") return "negated";
  return "unknown";
}

/** No smoking anywhere: the host's policy answer. */
function noSmoking(f: NodeFacts): RequirementState {
  switch (f.policy.smokingPolicy) {
    case "not_allowed": return "affirmed";
    case "allowed":
    case "outdoor_only": return "negated";
    default: {
      const s = smokingAllowed(f);
      return s === "affirmed" ? "negated" : "unknown";
    }
  }
}

/** golfNearbyFromSoT: the host's yes, or the host's own golf course row within the radius. */
function golfNearby(f: NodeFacts): RequirementState {
  const stated = claim(f, "near_golf_course");
  if (stated === "affirmed") return "affirmed";
  if (f.policy.golfCourseKm.some((d) => d <= GOLF_RADIUS_KM)) return "affirmed";
  if (stated === "negated") return "negated";
  return "unknown";
}

const remoteWork = (f: NodeFacts) => all(claim(f, "wifi"), claim(f, "workspace"));

const PETS: Rule = {
  basis: "host_policy",
  meaning: "Pets in general, by the host's pet policy. Not a yes for every animal: the species answers (pets_dogs, pets_cats) decide for a named animal.",
  needsPolicy: true,
  state: petsCategory,
};
const DOGS: Rule = {
  basis: "host_policy",
  meaning: "Dogs: the host's own yes for dogs (pets_dogs), and pets not refused.",
  needsPolicy: true,
  state: species("pets_dogs"),
};
const CATS: Rule = {
  basis: "host_policy",
  meaning: "Cats: the host's own yes for cats (pets_cats), and pets not refused.",
  needsPolicy: true,
  state: species("pets_cats"),
};
const PARTIES: Rule = {
  basis: "host_policy",
  meaning: "Parties and events, by the host's one answer for both. Allowed with conditions is 'conditional': ask the host, never a plain yes.",
  needsPolicy: true,
  state: parties,
};
const GOLF: Rule = {
  basis: "derived",
  meaning: `A golf course near the stay: the host's own golf course within ${GOLF_RADIUS_KM} km, or the host's yes.`,
  needsPolicy: true,
  state: golfNearby,
};
const NO_SMOKING: Rule = {
  basis: "host_policy",
  meaning: "No smoking anywhere on the property, by the host's smoking policy.",
  needsPolicy: true,
  state: noSmoking,
};
const REMOTE_WORK: Rule = {
  basis: "derived",
  meaning: "Remote work: the host's yes for both wifi and a workspace. Says nothing about internet speed.",
  needsPolicy: false,
  state: remoteWork,
};

/**
 * Names that are not amenity claims. Keyed by the normalized name
 * (normalizeAmenityRequirement: lower case, '-' and ' ' to '_').
 */
const RULES: Readonly<Record<string, Rule>> = {
  // Pets in general (A: names of the same answer)
  allows_pets: PETS,
  pets_allowed: PETS,
  pet_friendly: PETS,
  pets: PETS,
  // Named animals (A)
  allows_dogs: DOGS,
  dogs_allowed: DOGS,
  dogs: DOGS,
  allows_cats: CATS,
  cats_allowed: CATS,
  cats: CATS,
  // Smoking (B: composites of the two smoking claims)
  outdoor_smoking_only: {
    basis: "host_policy",
    meaning: "Smoking outdoors only: the host's yes for smoking outdoors and no for smoking indoors.",
    needsPolicy: true,
    state: outdoorSmokingOnly,
  },
  smoking_allowed: {
    basis: "host_policy",
    meaning: "Smoking allowed somewhere, indoors or outdoors. For outdoors only, use outdoor_smoking_only.",
    needsPolicy: true,
    state: smokingAllowed,
  },
  no_smoking: NO_SMOKING,
  non_smoking: NO_SMOKING,
  smoke_free: NO_SMOKING,
  // Parties and events (E: conditional permission stays conditional)
  allows_parties: PARTIES,
  parties_allowed: PARTIES,
  allows_events: PARTIES,
  events_allowed: PARTIES,
  bachelorette_party_friendly: PARTIES,
  bachelor_party_friendly: PARTIES,
  // Infants (G): no host answer exists in the platform
  infants_allowed: {
    basis: "no_host_source",
    meaning: "Hosts are not asked whether infants are allowed, so no stay can confirm it. crib_available and high_chair are equipment answers, not an infant policy: ask the host.",
    needsPolicy: false,
    state: () => "unknown",
  },
  // Derived (C, D)
  remote_work_friendly: REMOTE_WORK,
  near_golf_course: GOLF,
  // Topic page words (C): the topic page's own rule
  golf: GOLF,
  remote_work: REMOTE_WORK,
  dog_friendly: {
    basis: "topic_page",
    meaning: "The dog-friendly topic: the host's yes for dogs and pets allowed.",
    needsPolicy: true,
    state: dogsWelcome,
  },
  dog_hot_tub: {
    basis: "topic_page",
    meaning: "The dog and hot tub topic: dogs welcome (as dog_friendly) and the host's yes for a hot tub.",
    needsPolicy: true,
    state: (f) => all(dogsWelcome(f), claim(f, "hot_tub")),
  },
  hen_party: {
    basis: "topic_page",
    meaning: "The hen party topic: parties allowed (as allows_parties) and the host's yes for a hot tub. Allowed with conditions is 'conditional'.",
    needsPolicy: true,
    state: (f) => all(parties(f), claim(f, "hot_tub")),
  },
};

/** Policy claim keys (property-claims-core.ts): answered in the ledger. */
const POLICY_CLAIM_KEYS = new Set(["pets_dogs", "pets_cats", "smoking_indoor", "smoking_outdoor"]);

/** Claim keys the ledger is known to carry that have no label yet. */
const LEDGER_ONLY_CLAIM_KEYS = new Set(["long_term_stays", "near_golf_course", "lake_view"]);

export type TermBasis = "host_claim" | Rule["basis"] | "unrecognized";

export type ResolvedTerm = { term: string; basis: TermBasis; meaning?: string; needsPolicy: boolean };

/** The canonical term for a name, or null when it is not a usable name. */
export function normalizeSearchTerm(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const pre = input.trim().toLowerCase().replace(/[\s-]+/g, "_").replace(/_{2,}/g, "_").replace(/^_+|_+$/g, "");
  if (RULES[pre]) return pre;
  return normalizeAmenityRequirement(input);
}

export function resolveTerm(term: string): ResolvedTerm {
  const rule = RULES[term];
  if (rule) return { term, basis: rule.basis, meaning: rule.meaning, needsPolicy: rule.needsPolicy };
  const known =
    POLICY_CLAIM_KEYS.has(term) ||
    LEDGER_ONLY_CLAIM_KEYS.has(term) ||
    localizedAmenityLabel(term, "en") !== null ||
    canonicalAmenityClaimKey(term) !== term;
  return { term, basis: known ? "host_claim" : "unrecognized", needsPolicy: false };
}

/** The node's state for one term. Unrecognized terms are looked up in the ledger, as before. */
export function termState(term: string, facts: NodeFacts): RequirementState {
  const rule = RULES[term];
  if (rule) return rule.state(facts);
  return claim(facts, term);
}

export type SearchTermsParse =
  | { ok: true; terms: string[] }
  | { ok: false; error: string };

/** Parse `amenities` / `excludedAmenities`: absent ⇒ none; names normalized, de-duplicated, sorted. */
export function parseSearchTerms(value: unknown, field: "amenities" | "excludedAmenities"): SearchTermsParse {
  if (value === undefined || value === null) return { ok: true, terms: [] };
  if (!Array.isArray(value)) {
    return { ok: false, error: `${field} must be an array of amenity names, e.g. ["hot_tub"].` };
  }
  const terms = new Set<string>();
  for (const item of value) {
    const term = normalizeSearchTerm(item);
    if (!term) return { ok: false, error: `${field} contains a value that is not an amenity name: ${JSON.stringify(item)}.` };
    terms.add(term);
  }
  return { ok: true, terms: Array.from(terms).sort() };
}

/** Every required term yes, every excluded term no. Conditional and unknown meet neither. */
export function meetsSearchTerms(facts: NodeFacts, required: readonly string[], excluded: readonly string[]): boolean {
  return (
    required.every((t) => termState(t, facts) === "affirmed") &&
    excluded.every((t) => termState(t, facts) === "negated")
  );
}

/** True when the node misses only because a term is conditional (the rest is met). */
export function missesOnlyOnConditional(facts: NodeFacts, required: readonly string[], excluded: readonly string[]): boolean {
  let conditional = false;
  for (const t of required) {
    const s = termState(t, facts);
    if (s === "conditional") conditional = true;
    else if (s !== "affirmed") return false;
  }
  for (const t of excluded) {
    const s = termState(t, facts);
    if (s === "conditional") conditional = true;
    else if (s !== "negated") return false;
  }
  return conditional;
}

export function termFacts(facts: NodeFacts, terms: readonly string[]): Record<string, RequirementState> {
  const out: Record<string, RequirementState> = {};
  for (const t of terms) out[t] = termState(t, facts);
  return out;
}

/**
 * The non-amenity signal names a search returns, computed by the same rules
 * as a requirement. A name is returned only when its rule says yes, so it
 * can be sent back unchanged. `infants_allowed` has no host source and is
 * never returned.
 */
export const RULE_SIGNALS: Readonly<Record<"policies" | "suitability" | "setting", readonly string[]>> = {
  policies: [
    "allows_pets", "allows_dogs", "allows_cats", "pet_friendly",
    "allows_parties", "allows_events", "smoking_allowed", "outdoor_smoking_only",
  ],
  suitability: ["bachelor_party_friendly", "bachelorette_party_friendly", "remote_work_friendly"],
  setting: ["near_golf_course"],
};

/** Old checkbox names the rules replace: never read for a signal. */
export const RULE_REPLACED_COLUMNS: ReadonlySet<string> = new Set([
  ...RULE_SIGNALS.policies,
  ...RULE_SIGNALS.suitability,
  ...RULE_SIGNALS.setting,
  "infants_allowed",
]);

/** A short note per term for the agent: where the answer comes from. */
export function describeTerms(terms: readonly string[]): Record<string, { basis: TermBasis; meaning?: string }> {
  const out: Record<string, { basis: TermBasis; meaning?: string }> = {};
  for (const t of terms) {
    const r = resolveTerm(t);
    out[t] = r.meaning ? { basis: r.basis, meaning: r.meaning } : { basis: r.basis };
  }
  return out;
}

export function termsNeedPolicy(terms: readonly string[]): boolean {
  return terms.some((t) => resolveTerm(t).needsPolicy);
}
