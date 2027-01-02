/**
 * Shared tool execution — single source of truth for the 2 HemmaBo tools.
 *
 * The MCP transport (api/mcp.ts) is a thin wrapper that:
 *  1. Constructs its own Supabase clients (service-role + anon reader).
 *  2. Validates inputs (JSON-Schema).
 *  3. Delegates tool execution to `executeTool` below.
 *  4. Preserves its own error-handling semantics.
 *
 * This module does NOT catch errors — errors bubble up to the caller so the
 * transport can apply its own error-handling rules unchanged.
 *
 * MCP-06 invariant: bookings-dependent reads (checkAvailability, resolveQuote's
 * gap detection) MUST use the service-role client, because anon is denied on
 * the `bookings` table by RLS (`USING (false)`).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { parseDate } from "./vrp-offer-rules.js";
import { NO_ROWS, resolveQuote } from "./pricing.js";
import { guestStatusByLocale, type GuestStatusCode } from "./offer-status.js";
import { checkAvailability, resolveEffectiveMinNights, type BufferNights } from "./availability.js";
import { checkMuseCalendar, MUSE_PROPERTY_FIELDS, hostDomain } from "./muse-calendar.js";
import { DEFAULT_MIN_NIGHTS, nightsBetween, maxNightsRefusalReason, minNightsRefusalReason } from "./availability-core.js";
import {
  checkIcalImportFreshness,
  checkChannelMirrorState,
  calendarFreshnessUnavailablePayload,
  type CalendarFreshnessResult,
} from "./ical-freshness.js";
import { ID_BATCH, readAllInOrder } from "./read-all.js";
import { normalizeCountryToIso } from "./geo-directional-core.js";
import { claimKeysAnswered, normalizeAmenityRequirement } from "./amenity-requirements.js";
import {
  NO_POLICY_FACTS,
  RULE_REPLACED_COLUMNS,
  describeTerms,
  meetsSearchTerms,
  missesOnlyOnConditional,
  parseSearchTerms,
  policyFactsFromRows,
  resolveTerm,
  termFacts,
  termState,
  termsNeedPolicy,
  type PolicyFacts,
} from "./search-requirements.js";
import { localizedAmenityLabel } from "./amenity-labels.js";
import { resolveDirectionalTarget, propertyResolvesToRegion } from "./geo-directional-query.js";
import {
  bareKey,
  countryIsoFromName,
  countryIsoFromText,
  subdivisionCode,
  subdivisionMatchNames,
} from "./subdivision-names.js";
import {
  cityMatchNames,
  cityNameKey,
  nearbyCityPhrase,
  nearbyDistanceKm,
  NEARBY_RADIUS_KM,
  resolveNearbyCity,
} from "./city-names.js";
import type { CityNamesData } from "./city-names-data.js";

export interface ToolClients {
  /** Service-role client — bypasses RLS. Required for bookings reads + all writes. */
  supabase: SupabaseClient;
  /** Anon client — subject to RLS. Used for published property/snapshot reads. */
  reader: SupabaseClient;
  /** Set by the Muse transport only. Never read from tool arguments. */
  discoveryOnly?: boolean;
}

// ── Discovery signals: canonical, language-independent amenity / policy / suitability /
// setting flags surfaced on the search hit so an agent can match requests like dog-friendly,
// hot tub, crib, or hen party WITHOUT hitting a wall. TRUE flags only (compact, low-noise);
// free-text / keyword / embedding columns are deliberately excluded (over-matching/noise).
// Keys are canonical (English) — the agent renders them in the USER's language; never
// localised in the payload. These are host-declared discovery SIGNALS for matching — the
// signed verified-stay-offer and the property's own page remain authoritative.
const SIGNAL_GROUPS: Record<string, readonly string[]> = {
  amenities: [
    "wifi_included", "has_pool", "private_pool", "shared_pool", "has_sauna", "has_hot_tub",
    "spa_access", "gym_access", "has_fireplace", "has_workspace", "has_grill", "has_outdoor_dining",
    "has_terrace", "has_balcony", "has_garden", "has_parking", "has_ev_charging", "game_room",
    "cinema_room", "library", "wine_cellar", "baby_equipment", "high_chair", "crib_available",
    "playground", "breakfast_included", "coffee_tea_included", "linens_included", "towels_included",
    "bathrobes_included", "toiletries_included", "cleaning_included", "cleaning_service",
    "self_checkin", "wheelchair_accessible", "elevator_access", "ground_floor", "kayak_canoe",
    "bike_rental", "fishing_equipment", "ski_in_ski_out", "chef_available", "concierge_service",
    "airport_transfer", "firewood_included", "welcome_gift", "fruit_basket",
  ],
  policies: [
    "allows_pets", "allows_dogs", "allows_cats", "pet_friendly", "infants_allowed",
    "allows_parties", "allows_events", "smoking_allowed", "outdoor_smoking_only", "quiet_hours",
    "instant_booking", "long_term_stays",
  ],
  suitability: [
    "child_friendly", "senior_friendly", "bachelor_party_friendly", "bachelorette_party_friendly",
    "business_travel_ready", "remote_work_friendly", "allergy_friendly", "hypoallergenic",
    "eco_friendly", "solar_powered", "recycling_available",
  ],
  setting: [
    "has_sea_view", "has_lake_view", "has_mountain_view", "panoramic_view", "sunset_view",
    "stargazing", "near_beach", "near_ski_slope", "near_hiking_trails", "near_city_center",
    "near_public_transport", "near_golf_course", "near_national_park", "near_vineyard",
    "secluded_location", "waterfront", "private_beach", "coastal", "countryside",
    "forest_location", "mountain_area", "island_location", "lakeside", "horse_riding",
    "hunting_area", "fishing_area", "historic_building", "cultural_heritage", "design_interior",
  ],
};
const SIGNAL_ARRAY_FIELDS: Record<string, string> = {
  best_for_occasions: "bestForOccasions",
  target_audience: "targetAudience",
};
const SIGNAL_SELECT_COLUMNS = [
  "property_id",
  ...Object.values(SIGNAL_GROUPS).flat(),
  ...Object.keys(SIGNAL_ARRAY_FIELDS),
].join(",");

type PropertySignals = Record<string, string[]>;

/**
 * Display-format a canonical amenity token for human/agent-visible text
 * ("hot_tub" -> "Hot tub", "wifi" -> "WiFi"). Raw snake_case keys must never
 * render in guest-facing prose or the stay-offer widget (same rule as
 * smart-stays contracts/ts/amenity-labels.ts).
 */
const AMENITY_DISPLAY_SPECIAL: Record<string, string> = {
  wifi: "WiFi",
  bbq: "BBQ",
  tv: "TV",
  ev_charging: "EV charging",
};

/**
 * Real, previously-reviewed amenity-token translations, ported verbatim from
 * hemmabo-smart-stays/src/lib/amenityTranslations.ts (one vocabulary by test,
 * not by import — separate deployables, same pattern as TERM_LABELS in
 * hemmabo-mcp-server/lib/apps-widget-html.ts). 2026-07-26: found via a guest
 * recording where the widget's headline amenity row stayed English inside an
 * otherwise-Swedish card, because formatAmenityLabel never saw the requested
 * language. Tokens/languages absent here fall back to the English label
 * below — never a guessed/unreviewed translation.
 */
const AMENITY_LABEL_TRANSLATIONS: Record<string, Record<string, string>> = {
  wifi: { sv: "WiFi", de: "WLAN", fr: "WiFi", da: "WiFi", nl: "WiFi", no: "WiFi" },
  hot_tub: { sv: "Spabad", de: "Whirlpool", fr: "Jacuzzi", da: "Boblebad", nl: "Jacuzzi", no: "Boblebad" },
  fireplace: { sv: "Öppen spis", de: "Kamin", fr: "Cheminée", da: "Pejs", nl: "Open haard", no: "Peis" },
  garden: { sv: "Trädgård", de: "Garten", fr: "Jardin", da: "Have", nl: "Tuin", no: "Hage" },
  terrace: { sv: "Terrass", de: "Terrasse", fr: "Terrasse", da: "Terrasse", nl: "Terras", no: "Terrasse" },
  ev_charging: { sv: "Elbilsladdning", de: "E-Auto Ladestation", fr: "Borne de recharge", da: "Elbil-opladning", nl: "Elektrisch opladen", no: "Elbil-lading" },
  breakfast_included: { sv: "Frukost ingår", de: "Frühstück inklusive", fr: "Petit-déjeuner inclus", da: "Morgenmad inkluderet", nl: "Ontbijt inbegrepen", no: "Frokost inkludert" },
  air_conditioning: { sv: "Luftkonditionering", de: "Klimaanlage", fr: "Climatisation", da: "Aircondition", nl: "Airconditioning", no: "Klimaanlegg" },
  // grill/bbq are the same real-world amenity (CANONICAL_AMENITY_CLAIM_ALIASES
  // in smart-stays merges them) — both canonical keys share the bbq translation.
  grill: { sv: "Grill", de: "Grill", fr: "Barbecue", da: "Grill", nl: "BBQ", no: "Grill" },
  bbq: { sv: "Grill", de: "Grill", fr: "Barbecue", da: "Grill", nl: "BBQ", no: "Grill" },
};

export function formatAmenityLabel(token: string, language?: string): string {
  const t = String(token || "").trim();
  if (!t) return "";
  // The platform's twelve-language table first (lib/amenity-labels.ts), the
  // same words the host's own pages use; the older tables below only for a
  // key that table does not know.
  const platform = localizedAmenityLabel(t, language || "en");
  if (platform) return platform;
  const lang = String(language || "").trim().toLowerCase().slice(0, 2);
  if (lang && lang !== "en") {
    const translated = AMENITY_LABEL_TRANSLATIONS[t.toLowerCase()]?.[lang];
    if (translated) return translated;
  }
  const special = AMENITY_DISPLAY_SPECIAL[t.toLowerCase()];
  if (special) return special;
  const words = t.replace(/_/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}


/**
 * Amenity signal column → canonical attested-claim token
 * (`property_attested_claims.claim_key`).
 *
 * The claims ledger is the WRITE-MASTER for amenity truth (one-truth program,
 * ADR hemmabo-smart-stays docs/DECISIONS/2026-07-02-claims-ledger-tri-state-attested).
 * The legacy boolean columns on property_detected_amenities are a derived mirror
 * that DRIFTS STALE — a host save can update the claim (`hot_tub` = affirmed) while
 * the boolean column (`has_hot_tub`) stays false, which made spa/hot-tub nodes
 * invisible to agent discovery even though the signed offer and property page showed
 * the amenity. So for any amenity that HAS a claim we trust the claim (affirmed = on,
 * negated = off) and only fall back to the boolean column when the node has NO claim
 * row for that token (un-migrated node). Amenity signals with no claim token stay
 * column-sourced. Mirrors AMENITY_FLAG_MAP + the backfill token map in smart-stays;
 * keep in sync when that vocabulary changes.
 */
const AMENITY_COLUMN_TO_CLAIM: Record<string, string> = {
  wifi_included: "wifi",
  has_pool: "pool",
  has_sauna: "sauna",
  has_hot_tub: "hot_tub",
  gym_access: "gym_access",
  has_fireplace: "fireplace",
  has_workspace: "workspace",
  has_grill: "grill",
  has_outdoor_dining: "outdoor_dining",
  has_terrace: "terrace",
  has_balcony: "balcony",
  has_garden: "garden",
  has_parking: "parking",
  has_ev_charging: "ev_charging",
  game_room: "game_room",
  cinema_room: "cinema_room",
  library: "library",
  high_chair: "high_chair",
  crib_available: "crib_available",
  playground: "playground",
  breakfast_included: "breakfast_included",
  linens_included: "linens_included",
  towels_included: "towels_included",
  cleaning_service: "cleaning_service",
  self_checkin: "self_checkin",
  wheelchair_accessible: "wheelchair_accessible",
  elevator_access: "elevator_access",
  ground_floor: "ground_floor",
  kayak_canoe: "kayak_canoe",
  bike_rental: "bike_rental",
  ski_in_ski_out: "ski_in_ski_out",
};

/**
 * Canonical claim keys of the amenities discovery signals can show: the
 * column-backed ones plus the claims-only ones. A host's explicit NO on one
 * of these is emitted as `signals.amenities_negated`, so "is there a hot
 * tub?" gets the host's no instead of an unknown.
 */
function amenitySignalClaimKeys(): string[] {
  return Array.from(new Set([...Object.values(AMENITY_COLUMN_TO_CLAIM), ...CLAIMS_ONLY_AMENITY_SIGNALS])).sort();
}

/** Per-property attested-claim state: which amenity tokens are affirmed, which are explicitly negated, and which are known (affirmed or negated). */
type PropertyClaims = { affirmed: Set<string>; negated: Set<string>; known: Set<string> };

/**
 * Guest-safety policy questions ("can I bring a cat?", "is smoking allowed?")
 * need the host's explicit NO, not just the absence of a yes — an agent that
 * only sees `allows_pets` will tell a cat owner "probably fine" when the host
 * has said no. These claim keys are emitted under `signals.policies_negated`
 * when the ledger marks them negated. Deliberately a small whitelist: matching
 * stays affirmed-only (CEO decision, one-truth program); negations are for
 * answering policy questions, not for filtering.
 */
const POLICY_NEGATION_CLAIM_KEYS = [
  "pets_dogs",
  "pets_cats",
  "smoking_indoor",
  "smoking_outdoor",
] as const;

/**
 * Amenity claims guests search for by name but that have NO boolean column on
 * property_detected_amenities (so the column-driven SIGNAL_GROUPS can never
 * emit them). Affirmed claims from this whitelist are appended to the
 * amenities signal group. The villa incident: blackout_curtains was live in
 * the node file since PR A but invisible to agent search. Keep the list
 * deliberately short — signals stay compact.
 */
const CLAIMS_ONLY_AMENITY_SIGNALS = [
  "blackout_curtains",
  "air_conditioning",
] as const;

/**
 * Resolve a single discovery signal to on/off. For the `amenities` group the
 * attested-claims ledger (write-master) wins over the stale boolean column: if the
 * node has ANY claim for the amenity, affirmed = on / negated = off; only when no
 * claim row exists (un-migrated node, or a column-only amenity with no claim token)
 * do we fall back to the legacy boolean column. Non-amenity groups are unchanged.
 */
function signalIsOn(
  group: string,
  col: string,
  row: Record<string, unknown>,
  claims: PropertyClaims | undefined,
): boolean {
  if (group === "amenities") {
    const token = AMENITY_COLUMN_TO_CLAIM[col];
    if (token && claims && claims.known.has(token)) {
      return claims.affirmed.has(token);
    }
  } else if (claims && claims.known.has(col)) {
    // A policy / suitability / setting name the host has answered in the
    // ledger (long_term_stays, near_beach, lakeside …): the answer decides,
    // as for amenities, so the signal matches the requirement.
    return claims.affirmed.has(col);
  }
  return row[col] === true;
}

/**
 * A policy / suitability / setting name the search resolver also accepts as
 * a requirement (search-requirements.ts) is returned only when that rule
 * says yes for this node, from the host's own answers, never from the old
 * checkbox. So every such signal can be sent back as a requirement with the
 * same answer. Without the policy facts (`policy` undefined: not read, or
 * the read failed) a rule that needs them is not returned: no answer is
 * never shown as a yes.
 */
function ruleSignalIsOn(
  col: string,
  claims: PropertyClaims | undefined,
  policy: PolicyFacts | undefined,
): boolean {
  if (resolveTerm(col).needsPolicy && !policy) return false;
  return termState(col, { claims, policy: policy ?? NO_POLICY_FACTS }) === "affirmed";
}

export function buildPropertySignals(
  row: Record<string, unknown> | undefined,
  claims?: PropertyClaims,
  policy?: PolicyFacts,
): PropertySignals | null {
  if (!row && !claims && !policy) return null;
  row = row ?? {};
  const out: PropertySignals = {};
  for (const [group, cols] of Object.entries(SIGNAL_GROUPS)) {
    let on = cols.filter((c) =>
      RULE_REPLACED_COLUMNS.has(c) ? ruleSignalIsOn(c, claims, policy) : signalIsOn(group, c, row!, claims),
    );
    if (group === "amenities") {
      // Emit the CANONICAL claim token (hot_tub), never the internal column
      // name (has_hot_tub) — signalsGuidance promises canonical keys, and
      // agents were quoting the raw column names to guests.
      const tokens = new Set(on.map((c) => AMENITY_COLUMN_TO_CLAIM[c] ?? c));
      // Claims-only amenities (no boolean column): affirmed ledger claims
      // like blackout_curtains join the group directly.
      if (claims) {
        for (const key of CLAIMS_ONLY_AMENITY_SIGNALS) {
          if (claims.affirmed.has(key)) tokens.add(key);
        }
      }
      on = Array.from(tokens);
    }
    if (group === "policies" && on.includes("outdoor_smoking_only")) {
      // outdoor_smoking_only IS the accurate smoking signal; emitting
      // smoking_allowed alongside it reads as a contradiction.
      on = on.filter((c) => c !== "smoking_allowed");
    }
    if (on.length > 0) out[group] = on;
  }
  if (claims) {
    // Explicit host NOs on policy questions. Sourced from the claims ledger
    // only — the boolean columns default to false and cannot distinguish
    // "host said no" from "never asked".
    const negated = POLICY_NEGATION_CLAIM_KEYS.filter((k) => claims.negated.has(k));
    if (negated.length > 0) out.policies_negated = negated;
    // Explicit host NOs on amenities, from the ledger only: a negated claim
    // is a known no; a missing claim stays unknown and is not listed.
    const amenitiesNegated = amenitySignalClaimKeys().filter((k) => claims.negated.has(k));
    if (amenitiesNegated.length > 0) out.amenities_negated = amenitiesNegated;
  }
  if (claims) addEveryAnsweredClaim(out, claims);
  for (const [col, label] of Object.entries(SIGNAL_ARRAY_FIELDS)) {
    const v = row[col];
    if (Array.isArray(v)) {
      const items = v.filter((x): x is string => typeof x === "string" && x.length > 0);
      if (items.length > 0) out[label] = items;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Every yes and no the host has given in the claims ledger, not only the
 * fixed lists above (VD review 2026-12-18: dishwasher and washing machine
 * affirmed, baby bath negated, all missing from the base answer, while the
 * guidance called anything missing UNKNOWN). A claim joins `amenities`
 * (affirmed) or `amenities_negated` (negated) when its key is a name search
 * accepts (it has a label, the same test resolveTerm uses), when no group
 * already shows it, and when it is not a policy claim (those have their own
 * lists). Source: the host's own ledger rows. Nothing is inferred.
 */
function addEveryAnsweredClaim(out: PropertySignals, claims: PropertyClaims): void {
  const shown = new Set<string>();
  for (const [group, values] of Object.entries(out)) {
    if (!Array.isArray(values)) continue;
    for (const v of values) {
      shown.add(v);
      if (group !== "policies_negated") {
        const k = normalizeAmenityRequirement(v);
        if (k) shown.add(k);
      }
    }
  }
  const policyKeys = new Set<string>(POLICY_NEGATION_CLAIM_KEYS);
  const searchable = (k: string) =>
    !shown.has(k) && !policyKeys.has(k) && localizedAmenityLabel(k, "en") !== null;
  const yes = Array.from(claims.affirmed).filter(searchable).sort();
  const no = Array.from(claims.negated).filter(searchable).sort();
  if (yes.length > 0) out.amenities = [...(out.amenities ?? []), ...yes];
  if (no.length > 0) out.amenities_negated = [...(out.amenities_negated ?? []), ...no];
}

/**
 * Fetch affirmed/known amenity-claim tokens per property from the write-master
 * (property_attested_claims). Failure degrades to an empty map so amenity signals
 * fall back to the legacy boolean columns — never breaks core search.
 */
async function fetchPropertyClaims(
  client: SupabaseClient,
  propertyIds: string[],
): Promise<Map<string, PropertyClaims>> {
  return (await readPropertyClaims(client, propertyIds)).byId;
}

/**
 * The same read, telling a failed read apart from "no claims". A required
 * amenity can only be confirmed by a claim, so a failed read must not be
 * taken as "the host declared nothing" (that would turn a read error into a
 * no) nor ignored (that would turn it into a yes).
 */
async function readPropertyClaims(
  client: SupabaseClient,
  propertyIds: string[],
  discoveryOnly = false,
): Promise<{ byId: Map<string, PropertyClaims>; failed: boolean }> {
  const byId = new Map<string, PropertyClaims>();
  if (propertyIds.length === 0) return { byId, failed: false };
  // Every row, because a missing row changes the answer: an unread affirmed
  // row turns a yes into unknown, an unread contradicting alias row turns an
  // unknown into a yes (review of 1d76fbe: one unpaged query, 100 nodes with
  // 11 claims each gave 90 matches). Ids in batches; each batch in the
  // table's unique order (property_id, claim_key), range by range to its end.
  const ids = Array.from(new Set(propertyIds)).sort();
  const data: Array<Record<string, unknown>> = [];
  for (let start = 0; start < ids.length; start += ID_BATCH) {
    const batch = ids.slice(start, start + ID_BATCH);
    const read = await readAllInOrder<Record<string, unknown>>((from, to) =>
      client
        .from("property_attested_claims")
        .select("property_id, claim_key, state")
        .in("property_id", batch)
        .order("property_id", { ascending: true })
        .order("claim_key", { ascending: true })
        .range(from, to),
    );
    if (read.failed) {
      console.error("[search] property claims query error:", discoveryOnly ? "Details omitted" : read.message);
      return { byId: new Map<string, PropertyClaims>(), failed: true };
    }
    data.push(...read.rows);
  }
  for (const r of data) {
    const pid = typeof r.property_id === "string" ? r.property_id : null;
    const key = typeof r.claim_key === "string" ? r.claim_key : null;
    if (!pid || !key) continue;
    let entry = byId.get(pid);
    if (!entry) {
      entry = { affirmed: new Set<string>(), negated: new Set<string>(), known: new Set<string>() };
      byId.set(pid, entry);
    }
    // Canonical key (bbq → grill), as the web core and the offer view read
    // it, so a requirement and a claim always meet under one name. A
    // narrower alias (free_parking_onsite) also keeps its own key.
    for (const k of claimKeysAnswered(key)) {
      entry.known.add(k);
      if (r.state === "affirmed") entry.affirmed.add(k);
      if (r.state === "negated") entry.negated.add(k);
    }
  }
  // A key the node states both ways (an alias row and its canonical row
  // disagree) is neither a yes nor a no: unknown. It stays in `known`, so
  // the stale boolean mirror is not consulted for it either.
  for (const entry of byId.values()) {
    for (const k of Array.from(entry.affirmed)) {
      if (entry.negated.has(k)) {
        entry.affirmed.delete(k);
        entry.negated.delete(k);
      }
    }
  }
  return { byId, failed: false };
}

/**
 * The host's answers that are not amenity claims (search-requirements.ts
 * PolicyFacts): the pet policy, the smoking and parties answers, and the
 * host's own golf course rows. Read in full, like the claims: a failed read
 * is reported, never taken as "no answer".
 */
async function readPolicyFacts(
  client: SupabaseClient,
  propertyIds: string[],
  discoveryOnly = false,
): Promise<{ byId: Map<string, PolicyFacts>; failed: boolean }> {
  const byId = new Map<string, PolicyFacts>();
  const ids = Array.from(new Set(propertyIds)).sort();
  if (ids.length === 0) return { byId, failed: false };
  const props: Array<Record<string, unknown>> = [];
  const policies: Array<Record<string, unknown>> = [];
  const golf: Array<Record<string, unknown>> = [];
  for (let start = 0; start < ids.length; start += ID_BATCH) {
    const batch = ids.slice(start, start + ID_BATCH);
    const [p, h, g] = await Promise.all([
      readAllInOrder<Record<string, unknown>>((from, to) =>
        client.from("properties").select("id, pet_policy").in("id", batch).order("id", { ascending: true }).range(from, to),
      ),
      readAllInOrder<Record<string, unknown>>((from, to) =>
        client
          .from("host_policies")
          .select("property_id, smoking_policy, parties_events")
          .in("property_id", batch)
          .order("property_id", { ascending: true })
          .range(from, to),
      ),
      readAllInOrder<Record<string, unknown>>((from, to) =>
        client
          .from("property_nearby_attractions")
          .select("id, property_id, type, distance_km")
          .in("property_id", batch)
          .eq("type", "golf_course")
          .order("property_id", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to),
      ),
    ]);
    for (const read of [p, h, g]) {
      if (read.failed) {
        console.error("[search] policy facts query error:", discoveryOnly ? "Details omitted" : read.message);
        return { byId: new Map<string, PolicyFacts>(), failed: true };
      }
    }
    props.push(...p.rows);
    policies.push(...h.rows);
    golf.push(...g.rows);
  }
  for (const id of ids) {
    byId.set(
      id,
      policyFactsFromRows(
        props.find((r) => r.id === id),
        policies.find((r) => r.property_id === id),
        golf.filter((r) => r.property_id === id && r.type === "golf_course"),
      ),
    );
  }
  return { byId, failed: false };
}

async function fetchPropertySignals(
  client: SupabaseClient,
  propertyIds: string[],
  claimsAlreadyRead?: Map<string, PropertyClaims>,
  policyAlreadyRead?: Map<string, PolicyFacts>,
): Promise<Map<string, PropertySignals>> {
  const byId = new Map<string, PropertySignals>();
  if (propertyIds.length === 0) return byId;
  // Discovery signals are ADDITIVE. They must NEVER break core search: any failure
  // (query error, throw, schema/permission issue) degrades to "no signals" and search
  // continues. The error is logged so the root cause is diagnosable without an outage.
  try {
    // Amenity truth comes from the claims ledger (write-master); the detected-amenities
    // row supplies policy/suitability/setting signals + column-only amenities. Fetch both
    // in parallel — a claims-query failure degrades amenities to the legacy columns.
    const [detected, claimsById, policyRead] = await Promise.all([
      client
        .from("property_detected_amenities")
        .select(SIGNAL_SELECT_COLUMNS)
        .in("property_id", propertyIds),
      claimsAlreadyRead ? Promise.resolve(claimsAlreadyRead) : fetchPropertyClaims(client, propertyIds),
      policyAlreadyRead
        ? Promise.resolve({ byId: policyAlreadyRead, failed: false })
        : readPolicyFacts(client, propertyIds).catch(() => ({ byId: new Map<string, PolicyFacts>(), failed: true })),
    ]);
    const { data, error } = detected;
    if (error) {
      console.error("[search] property signals query error:", error.message);
      return byId;
    }
    const rows = new Map<string, Record<string, unknown>>();
    for (const row of (data ?? []) as unknown as Array<Record<string, unknown>>) {
      if (typeof row.property_id === "string") rows.set(row.property_id, row);
    }
    // Every property, also one without a checkbox row: its signals come
    // from the host's own answers.
    for (const pid of propertyIds) {
      const signals = buildPropertySignals(
        rows.get(pid),
        claimsById.get(pid),
        policyRead.failed ? undefined : policyRead.byId.get(pid),
      );
      if (signals) byId.set(pid, signals);
    }
  } catch (e) {
    console.error("[search] property signals threw:", e instanceof Error ? e.message : String(e));
  }
  return byId;
}

export type ToolResult = {
  content: { type: "text"; text: string }[];
  /** Machine-readable data shared with the model and Apps SDK widget. */
  structuredContent?: Record<string, unknown>;
  /** Widget-only metadata, when a transport or UI needs non-model context. */
  _meta?: Record<string, unknown>;
  /**
   * MCP-05: when true, the client must treat this as a tool-level failure
   * rather than a successful tool call whose `content` happens to describe
   * an error. Required by the MCP spec for tool errors; JSON-RPC protocol
   * errors go through a separate channel (`-32603`) and are not set here.
   */
  isError?: boolean;
};

const TOOL_NAME_ALIASES: Record<string, string> = {
  // Search tree
  "search.properties": "hemmabo_search_properties",
  "search.availability": "hemmabo_check_availability",
  // Names before the 6.0.0 rename (ADR 0001 amendment 2026-10-11). A client
  // still holding an old tool list gets the tool instead of an auth error.
  // Never listed in tools/list.
  "hemmabo_search_availability": "hemmabo_check_availability",
  "hemmabo_host_readiness_check": "hemmabo_check_host_readiness",
  "hemmabo_host_onboarding_link": "hemmabo_get_host_onboarding_link",
  "verify_vacation_rental_node": "vrp_verify_node",
  "get_verified_stay_offer": "vrp_get_verified_stay_offer",
};

/**
 * Normalize an inbound tool name to the canonical snake_case form.
 *
 * Background (#59): The wire-level canonical names are snake_case
 * (`hemmabo_search_properties`) so they pass the claude.ai web frontend
 * regex `^[a-zA-Z0-9_-]{1,64}$`. The original dotted names
 * (`search.properties`) remain accepted as inbound aliases for backwards
 * compatibility — every dispatcher, validator, and auth gate funnels
 * names through this function so dotted callers continue to work.
 */
export function normalizeToolName(name: string): string {
  return TOOL_NAME_ALIASES[name] ?? name;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Returns an error string if any of the provided date strings are not YYYY-MM-DD. */
export function validateDates(...dates: (string | undefined)[]): string | null {
  for (const d of dates) {
    if (d !== undefined && !ISO_DATE_RE.test(d)) {
      return `Invalid date format "${d}" — expected YYYY-MM-DD`;
    }
  }
  return null;
}

/** Returns an error string if checkOut is not strictly after checkIn. */
export function validateDateOrder(checkIn: string, checkOut: string): string | null {
  if (checkOut <= checkIn) {
    return `checkOut (${checkOut}) must be strictly after checkIn (${checkIn})`;
  }
  return null;
}

/**
 * Returns an error string listing any required keys whose value is `undefined`
 * or `null` in `args`. Prevents missing-arg values from reaching Supabase
 * filters as the literal string "undefined" (Postgres int parser rejects it
 * with `invalid input syntax for type integer: "undefined"`).
 *
 * Note: this does NOT validate types — JSON-Schema in TOOLS metadata is the
 * source of truth for shapes. This is a fail-fast guard against the most
 * common AI-agent error: omitting required fields entirely.
 */
export function validateRequiredArgs(
  args: Record<string, unknown>,
  required: readonly string[]
): string | null {
  const missing = required.filter((k) => args[k] === undefined || args[k] === null);
  if (missing.length === 0) return null;
  return `Missing required argument(s): ${missing.join(", ")}`;
}

/** Wrap tool errors in the standard MCP tool-error envelope. */
function toolError(message: string): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify({ error: message }) }], isError: true };
}

/** Guest sentences in every language: these tools are not told the guest's language. */
function guestMessages(...codes: GuestStatusCode[]): Record<string, unknown> {
  return Object.fromEntries(codes.map((code) => [code, guestStatusByLocale(code)]));
}

const GUEST_MESSAGES_RULE =
  "guestMessages holds the sentence for each outcome in every language: use the guest's own.";

const UNKNOWN_AVAILABILITY_RULE =
  "Availability could not be confirmed. That is not a no: do not say the dates are free or taken, and do not ask the guest to change dates or guest count because of it.";

/** A failed availability check for one property: an error, never `available: false`. */
function availabilityUnknownResult(stay: Record<string, unknown>): ToolResult {
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        ...stay,
        error: "Availability could not be confirmed right now.",
        available: null,
        availability: "unknown",
        reasonCode: "availability_unknown",
        guestMessages: guestMessages("availability_unknown"),
        agentGuidance: `${UNKNOWN_AVAILABILITY_RULE} ${GUEST_MESSAGES_RULE} The same check can be made again shortly.`,
      }, null, 2),
    }],
    isError: true,
  };
}

async function calendarFreshnessToolBlock(
  supabase: SupabaseClient,
  propertyId: string,
  checkIn: string,
  checkOut: string,
): Promise<{ block: ToolResult | null; freshness: CalendarFreshnessResult }> {
  const calendarFreshness = await checkIcalImportFreshness(supabase, propertyId, new Date());
  if (calendarFreshness.safe) return { block: null, freshness: calendarFreshness };
  return {
    freshness: calendarFreshness,
    block: {
      content: [{
        type: "text",
        text: JSON.stringify(
          {
            ...calendarFreshnessUnavailablePayload(propertyId, checkIn, checkOut, calendarFreshness),
            guestMessages: guestMessages("availability_unknown"),
          },
          null,
          2,
        ),
      }],
      isError: true,
    },
  };
}

type SearchPropertyRow = {
  id: string;
  name: string;
  domain: string | null;
  region: string | null;
  city: string | null;
  country: string | null;
  latitude: number | null;
  longitude: number | null;
  max_guests: number | null;
  minimum_guest_age?: number | null;
  currency?: string | null;
  property_type: string | null;
  direct_booking_discount?: number | null;
  min_nights: number | null;
  max_nights?: number | null;
  booking_window_months?: number | null;
  timezone?: string | null;
  buffer_nights_before: number | null;
  buffer_nights_after: number | null;
};

const LOCATION_ALIASES: Record<string, readonly string[]> = {
  se: ["sweden", "sverige"],
  sverige: ["sweden"],
  sweden: ["sverige"],
  skane: ["skane lan", "southern sweden", "south sweden", "sodra sverige"],
  "skane lan": ["skane"],
  "southern sweden": ["skane", "skane lan"],
  "south sweden": ["skane", "skane lan"],
  "sodra sverige": ["skane", "skane lan"],
  // ── Multilingual region aliases ──────────────────────────────────────────
  // So a German/Danish/French guest finds the same node as a Swedish one.
  // Extend per region: add localized names as keys pointing at the canonical
  // normalized region. Diacritics are already folded by normalizeLocationTerm
  // (ö→o, å→a, ü→u, ø→o), so "Schönen"→"schonen", "Südschweden"→"sudschweden".
  scania: ["skane", "skane lan"], // English / Latin
  scanie: ["skane", "skane lan"], // French
  skaane: ["skane", "skane lan"], // alt spelling
  schonen: ["skane", "skane lan"], // German (Schonen / Schönen)
  sudschweden: ["skane", "skane lan"], // German (Südschweden)
  sydsverige: ["skane", "skane lan"], // Danish / Norwegian
  // Country aliases (international guests searching by country name)
  schweden: ["sweden", "sverige"], // German
  suede: ["sweden", "sverige"], // French (Suède)
  zweden: ["sweden", "sverige"], // Dutch
  svezia: ["sweden", "sverige"], // Italian
  suecia: ["sweden", "sverige"], // Spanish
  kavlinge: [],
};

function repairCommonLocationMojibake(value: string): string {
  return value
    .replace(/\u00c3\u00a5/g, "\u00e5")
    .replace(/\u00c3\u00a4/g, "\u00e4")
    .replace(/\u00c3\u00b6/g, "\u00f6")
    .replace(/\u00c3\u2026/g, "\u00c5")
    .replace(/\u00c3\u0085/g, "\u00c5")
    .replace(/\u00c3\u201e/g, "\u00c4")
    .replace(/\u00c3\u0084/g, "\u00c4")
    .replace(/\u00c3\u2013/g, "\u00d6")
    .replace(/\u00c3\u0096/g, "\u00d6");
}

export function normalizeLocationTerm(value: string | null | undefined): string {
  return repairCommonLocationMojibake(value ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u00f8\u00f6]/g, "o")
    .replace(/[\u00e6\u00e4]/g, "a")
    .replace(/\u00e5/g, "a")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function expandLocationTerms(...values: Array<string | null | undefined>): string[] {
  const terms = new Set<string>();
  const visit = (value: string | null | undefined) => {
    const normalized = normalizeLocationTerm(value);
    if (!normalized || terms.has(normalized)) return;
    terms.add(normalized);
    for (const alias of LOCATION_ALIASES[normalized] ?? []) visit(alias);
  };
  for (const value of values) visit(value);
  return [...terms];
}

function fieldMatchesAnyTerm(value: string | null | undefined, terms: readonly string[], whole = false): boolean {
  const normalized = normalizeLocationTerm(value);
  return normalized.length > 0 && terms.some((term) =>
    whole ? ` ${normalized} `.includes(` ${term} `) : normalized.includes(term)
  );
}

/** Words of a place name: letters and digits in any script, diacritics folded. */
function placeWords(value: string): string[] {
  return bareKey(value).split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
}

/** True when every word of `requested` appears whole, in order, in `stored`. */
function placeWordsMatch(stored: string, requested: string): boolean {
  const want = placeWords(requested);
  const have = placeWords(stored);
  if (want.length === 0) return false;
  for (let start = 0; start + want.length <= have.length; start++) {
    if (want.every((word, i) => have[start + i] === word)) return true;
  }
  return false;
}

export function propertyMatchesLocation(
  property: Pick<SearchPropertyRow, "region" | "city" | "country"> &
    Partial<Pick<SearchPropertyRow, "latitude" | "longitude">>,
  region?: string,
  country?: string,
  cityData?: CityNamesData,
  wholeRegionTerms = false,
): boolean {
  const searchable = [
    property.region,
    property.city,
    property.country,
    [property.city, property.region].filter(Boolean).join(" "),
    [property.region, property.country].filter(Boolean).join(" "),
  ];

  const regionTerms = expandLocationTerms(region);
  const countryTerms = expandLocationTerms(country);
  const regionGiven = typeof region === "string" && region.trim() !== "";
  const countryGiven = typeof country === "string" && country.trim() !== "";

  // A2 (ADR 0017): a directional destination phrase ("southern Spain",
  // "södra Spanien", "Sydsverige") resolves to ONE band from the vendored
  // canon and matches when the property's OWN country + coordinates sit in
  // that band. Additive — it never removes a name/alias match; a property
  // without a known country or finite coordinates never directional-matches
  // (omitted, not guessed). The region slot may borrow the country parameter
  // for its ISO ("södra" + country "Spanien"); a directional phrase in the
  // country slot pins its own country, so it may satisfy countryOk itself.
  const regionTarget = resolveDirectionalTarget(region, country);
  const countryTarget = resolveDirectionalTarget(country, undefined);
  const inRegionBand =
    regionTarget != null &&
    propertyResolvesToRegion(property.country, property.latitude, property.longitude, regionTarget.id);
  const inCountryBand =
    countryTarget != null &&
    propertyResolvesToRegion(property.country, property.latitude, property.longitude, countryTarget.id);

  // Every country (CEO 2026-12-06): the host's region resolves to ONE ISO
  // 3166-2 code inside the host's own country (CLDR r49, lib/subdivision-names.ts),
  // and every name that code carries in the twelve languages matches —
  // «Kalifornien» / «Californie» ↔ a host's «California», «Beieren» ↔
  // «Bayern», «سودرمانلاند» ↔ «Södermanlands län». Whole words, in order.
  const regionCode = regionGiven ? subdivisionCode(property.country, property.region) : null;
  const inSubdivision =
    regionCode != null &&
    subdivisionMatchNames(regionCode).some((name) => placeWordsMatch(name, region as string));

  // Every country (review point 1, 2026-12-19): the host's city resolves to
  // ONE GeoNames place inside the host's own country (lib/city-names.ts), and
  // a complete, unambiguous name of that place matches — «Florence» / «Florencia» /
  // «Florencja» ↔ a host's «Firenze», «Rzym» ↔ «Roma».
  // The country check below is unchanged, so a name never crosses a border.
  const cityQuery = regionGiven ? cityNameKey(region) : "";
  const inCity =
    cityQuery.length > 0 &&
    cityMatchNames(countryIsoFromText(property.country), property.city, property.latitude, property.longitude, cityData)
      .some((name) => cityNameKey(name) === cityQuery);

  // A phrase that folds to nothing in the Latin folding (Arabic script) is
  // still a phrase: it never widens to «no region given».
  const regionOk =
    (!regionGiven && regionTerms.length === 0) ||
    (regionTerms.length > 0 && searchable.some((field) => fieldMatchesAnyTerm(field, regionTerms, wholeRegionTerms))) ||
    inRegionBand ||
    inSubdivision ||
    inCity;
  // Free-text query country and free-text host country also compare as ISO
  // ("Spanien" matches a node storing "Spain"), for every country: a name in
  // any of the twelve languages («Vereinigte Staaten», «الولايات المتحدة»).
  const isoQueryCountry = countryGiven
    ? normalizeCountryToIso(country) ?? countryIsoFromName(country)
    : null;
  const countryOk =
    (!countryGiven && countryTerms.length === 0) ||
    (countryTerms.length > 0 && fieldMatchesAnyTerm(property.country, countryTerms)) ||
    (isoQueryCountry != null && isoQueryCountry === countryIsoFromText(property.country)) ||
    inCountryBand;

  return regionOk && countryOk;
}

/** Upper bound on the one node round-trip an alternative window may cost. */
const NODE_NEXT_AVAILABLE_TIMEOUT_MS = 8_000;
const NODE_DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * The host node's own "next available" window for a closed stay
 * (VAKTHUND B, 2026-09-16). The platform MCP must never invent a different
 * "next free" than the node: live 2026-09-16 for 2026-10-18→19 / 6 guests the
 * node (/api/availability and the node MCP) answered host_blocked with
 * nextAvailable 2026-10-26→27 at 3 800 SEK, while www.hemmabo.com/mcp
 * offered three month-scan gaps starting 2026-10-01→03 at 8 600 SEK — a
 * second truth for the same property. So the alternative is now lifted
 * VERBATIM from the node's /api/availability for the SAME check-in,
 * check-out and guests: one window, the node's dates, the node's night
 * count, the node's total. No nextAvailable from the node ⇒ an empty list,
 * never a scanned window (findFreeWindowsInMonth no longer feeds this).
 *
 * Fail-closed on every edge: no domain, unreachable node, non-JSON, HTTP
 * error, timeout, or a node answer without nextAvailable ⇒ [].
 */
async function nodeNextAvailableAlternatives(
  supabase: SupabaseClient,
  propertyId: string,
  checkIn: string,
  checkOut: string,
  guests?: number,
): Promise<Array<Record<string, unknown>>> {
  const { data: prop, error } = await supabase
    .from("properties")
    .select("domain")
    .eq("id", propertyId)
    .maybeSingle();
  const rawDomain = typeof prop?.domain === "string" ? prop.domain : "";
  const domain = rawDomain.trim().toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  if (error || !NODE_DOMAIN_RE.test(domain)) return [];

  const params = new URLSearchParams({ checkIn, checkOut });
  if (typeof guests === "number") params.set("guests", String(guests));
  const url = `https://${domain}/api/availability?${params.toString()}`;

  let body: Record<string, unknown> | null = null;
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(NODE_NEXT_AVAILABLE_TIMEOUT_MS),
    });
    if (!res.ok) return [];
    const parsed: unknown = await res.json();
    body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return [];
  }
  if (!body || body.available !== false) return [];

  const next = body.nextAvailable;
  if (!next || typeof next !== "object") return [];
  const win = next as Record<string, unknown>;
  if (typeof win.checkIn !== "string" || typeof win.checkOut !== "string") return [];
  const nights =
    typeof win.nights === "number" && Number.isInteger(win.nights) && win.nights > 0
      ? win.nights
      : nightsBetween(win.checkIn, win.checkOut);
  if (!(nights > 0)) return [];

  const alternative: Record<string, unknown> = {
    checkIn: win.checkIn,
    checkOut: win.checkOut,
    nights,
    shorterThanRequested: false,
    available: true,
    source: "host_node_next_available",
    nodeDomain: domain,
  };
  const pricing = win.pricing;
  if (pricing && typeof pricing === "object") {
    const p = pricing as Record<string, unknown>;
    if (typeof p.totalPrice === "number" && Number.isFinite(p.totalPrice)) {
      const total = p.totalPrice;
      if (typeof p.currency === "string") alternative.currency = p.currency;
      alternative.publicTotal = total;
      alternative.federationTotal = total;
      Object.assign(alternative, directBookingPriceFields({ publicTotal: total, federationTotal: total }));
      alternative.packageApplied = null;
    }
  }
  return [alternative];
}

async function findAlternativeDates(
  supabase: SupabaseClient,
  propertyId: string,
  checkIn: string,
  checkOut: string,
  guests?: number,
  maxGuests?: number | null,
  _max = 3,
  _availabilityConfig?: { minNights?: number | null; buffers?: BufferNights | null }
): Promise<Array<Record<string, unknown>>> {
  if (
    typeof guests === "number" &&
    typeof maxGuests === "number" &&
    guests > maxGuests
  ) {
    return [];
  }
  // One truth: the node's own nextAvailable for the same stay tuple. Every
  // caller (search_properties, check_availability) follows this helper, so
  // no surface can offer a window the node itself would not.
  return nodeNextAvailableAlternatives(supabase, propertyId, checkIn, checkOut, guests);
}

// ── Direct host-source price fields ───────────────────────────────────────────

const PRICE_KEYS = ["currency", "publicTotal", "federationTotal", "directBookingTotal", "hostSourcePublicTotal", "packageApplied"] as const;

/** A search window without its price: search is price-free. */
function withoutPrice(window: Record<string, unknown>): Record<string, unknown> {
  const out = { ...window };
  for (const key of PRICE_KEYS) delete out[key];
  return out;
}

function directBookingPriceFields(quote: {
  publicTotal: number;
  federationTotal: number;
}): Record<string, number> {
  return {
    hostSourcePublicTotal: quote.publicTotal,
    directBookingTotal: quote.federationTotal,
  };
}

export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  clients: ToolClients
): Promise<ToolResult> {
  const { supabase, reader, discoveryOnly } = clients;
  const canonicalName = normalizeToolName(name);
  if (discoveryOnly) {
    // Use the same UTC day as minimum-stay calculations. parseDate is a pure calendar check.
    if (!Number.isFinite(parseDate(args.checkIn)) || !Number.isFinite(parseDate(args.checkOut))) {
      return toolError("Expected real calendar dates in YYYY-MM-DD format.");
    }
    if (String(args.checkIn) < new Date().toISOString().slice(0, 10)) {
      return toolError("Arrival date is in the past (UTC).");
    }
  }

  switch (canonicalName) {
    case "hemmabo_search_properties": {
      const reqErr = validateRequiredArgs(args, ["guests", "checkIn", "checkOut"]);
      if (reqErr) return toolError(reqErr);
      const { region, country, guests, checkIn, checkOut } = args as {
        region?: string; country?: string; guests: number; checkIn: string; checkOut: string;
      };
      const amenityParse = parseSearchTerms(args.amenities, "amenities");
      if (!amenityParse.ok) return toolError(amenityParse.error);
      const requiredAmenities = amenityParse.terms;
      const excludedParse = parseSearchTerms(args.excludedAmenities, "excludedAmenities");
      if (!excludedParse.ok) return toolError(excludedParse.error);
      const excludedAmenities = excludedParse.terms;
      const contradictory = requiredAmenities.filter((k) => excludedAmenities.includes(k));
      if (contradictory.length > 0) {
        return toolError(`An amenity cannot be both required and excluded: ${contradictory.join(", ")}.`);
      }
      const conditionKeys = [...requiredAmenities, ...excludedAmenities].sort();
      const dateErr = validateDates(checkIn, checkOut);
      if (dateErr) return { content: [{ type: "text", text: JSON.stringify({ error: dateErr }) }], isError: true };
      const orderErr = validateDateOrder(checkIn, checkOut);
      if (orderErr) return { content: [{ type: "text", text: JSON.stringify({ error: orderErr }) }], isError: true };

      // Every published node that fits the party, read to its end in one
      // fixed order. One unpaged query is cut by the server's row cap, and
      // the nodes outside it would never be considered.
      const propertiesRead = await readAllInOrder<SearchPropertyRow>((from, to) => {
        const table = reader.from("properties");
        const query = discoveryOnly
          ? table.select(MUSE_PROPERTY_FIELDS)
          : table.select("id, name, domain, region, city, country, latitude, longitude, max_guests, currency, property_type, direct_booking_discount, min_nights, buffer_nights_before, buffer_nights_after");
        return query
          .eq("published", true)
          .gte("max_guests", guests)
          .order("name", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to);
      });
      if (propertiesRead.failed) {
        // Database errors can echo request data. Muse logs only the failure category.
        console.error("[search] properties query error:", discoveryOnly ? "Details omitted" : propertiesRead.message);
        const error = "Property search is temporarily unavailable. Try again shortly.";
        if (discoveryOnly) return toolError(error);
        return {
          content: [{ type: "text", text: JSON.stringify({
            error,
            reasonCode: "search_failed",
            guestMessages: guestMessages("search_failed"),
            agentGuidance: `The search itself failed, so nothing is known about any home. Do not say that no home exists or that the dates are taken. ${GUEST_MESSAGES_RULE}`,
          }) }],
          isError: true,
        };
      }
      const properties = discoveryOnly
        ? propertiesRead.rows.filter((p) => hostDomain(p.domain) !== null)
        : propertiesRead.rows;

      // An explicit proximity request always checks coordinates. For a bare
      // place, preserve existing matches. Never widen because of failed
      // amenities, prices or dates (ADR 0017).
      const near = nearbyCityPhrase(region);
      let locationMatches = near === null
        ? properties.filter((prop) => propertyMatchesLocation(prop, region, country))
        : [];
      // A substring such as Lund in Lundby is not a direct city match.
      // Keep substring search when no single city resolves.
      const direct = region && locationMatches.some((prop) => propertyMatchesLocation(prop, region, country, undefined, true));
      const target = region && !direct ? resolveNearbyCity(near ?? region, country) : null;
      if (near !== null && !target) {
        return toolError("The nearby city is unknown or ambiguous. Supply one city in region and its country separately, or search a broader region.");
      }
      const distances = new Map<string, number>();
      if (target) {
        locationMatches = properties.filter((prop) => {
          const distance = nearbyDistanceKm(target, prop);
          if (distance === null) return false;
          distances.set(prop.id, distance);
          return true;
        });
      }
      const distanceOf = (id: string) => distances.has(id) ? { approximateDistanceKm: distances.get(id) } : {};
      // Required amenities are a match condition, decided BEFORE availability
      // and alternative dates: a node that does not meet them is not a match,
      // so it gets no availability check and no alternative window either.
      // Only the host's affirmed claim counts; a failed claims read stops the
      // search instead of guessing in either direction.
      let claimsById: Map<string, PropertyClaims> | undefined;
      let policyById: Map<string, PolicyFacts> | undefined;
      let matchedProperties = locationMatches;
      let conditionalCount = 0;
      const factsOf = (propertyId: string) => ({
        claims: claimsById?.get(propertyId),
        policy: policyById?.get(propertyId) ?? NO_POLICY_FACTS,
      });
      if (conditionKeys.length > 0) {
        const ids = locationMatches.map((p) => p.id);
        const read = await readPropertyClaims(supabase, ids, discoveryOnly);
        if (read.failed) {
          return toolError("The host-declared amenities cannot be read right now, so the required amenities cannot be checked. Try again shortly.");
        }
        claimsById = read.byId;
        // A policy, derived or topic name needs the host's policy answers too;
        // a failed read stops the search, as for the claims.
        if (termsNeedPolicy(conditionKeys)) {
          const policyRead = await readPolicyFacts(supabase, ids, discoveryOnly);
          if (policyRead.failed) {
            return toolError("The hosts' policy answers cannot be read right now, so the required conditions cannot be checked. Try again shortly.");
          }
          policyById = policyRead.byId;
        }
        matchedProperties = locationMatches.filter((p) =>
          meetsSearchTerms(factsOf(p.id), requiredAmenities, excludedAmenities),
        );
        conditionalCount = locationMatches.filter((p) =>
          missesOnlyOnConditional(factsOf(p.id), requiredAmenities, excludedAmenities),
        ).length;
      }
      const amenityFactsOf = (propertyId: string) =>
        conditionKeys.length > 0
          ? { amenityFacts: termFacts(factsOf(propertyId), conditionKeys) }
          : {};
      const unrecognizedTerms = conditionKeys.filter(
        (t) =>
          resolveTerm(t).basis === "unrecognized" &&
          // A name some node in the place has answered is a real claim key.
          !locationMatches.some((p) => claimsById?.get(p.id)?.known.has(t)),
      );
      const noHostSourceTerms = conditionKeys.filter((t) => resolveTerm(t).basis === "no_host_source");
      // Discovery signals: one prefetch for all matched properties (service-role — the flags
      // are public, shown on the property page, so they must reach anonymous agent calls too).
      const signalsById = discoveryOnly ? undefined : await fetchPropertySignals(supabase, matchedProperties.map((p) => p.id), claimsById, policyById);
      const results = [];
      const unavailableMatches = [];
      // Matches nobody could say yes or no about. They carry no `available`:
      // unknown is never a no and never a yes (Core §9).
      const unverifiedMatches: Array<{ name: string; domain: string | null; propertyId: string } & Record<string, unknown>> = [];
      let priceUnconfirmedCount = 0;
      let anyMinNightsViolation = false;
      const requestedNights = nightsBetween(checkIn, checkOut);
      for (const prop of matchedProperties) {
        if (discoveryOnly) {
          const calendar = await checkMuseCalendar(supabase, prop, checkIn, checkOut, guests);
          const hit = {
            propertyId: prop.id, name: prop.name, domain: prop.domain,
            region: prop.region, city: prop.city, country: prop.country,
            propertyType: prop.property_type, maxGuests: prop.max_guests,
            minimum_guest_age: prop.minimum_guest_age ?? null,
            ...distanceOf(prop.id), ...calendar,
          };
          if (calendar.available) results.push(hit);
          else unavailableMatches.push({ ...hit, alternativeDates: [] });
          // No rate calculation, host request or alternative-date lookup in Muse.
          continue;
        }
        // The property row is already in hand — pass its turnaround buffer and
        // min-nights through instead of one extra properties read per property.
        const propBuffers: BufferNights = {
          before: prop.buffer_nights_before ?? 0,
          after: prop.buffer_nights_after ?? 0,
        };
        // Node parity (CEO order 2026-08-19): enforce the effective min-nights
        // BEFORE the calendar check, exactly like hemmabo_check_availability, and
        // surface a too-short stay as an unavailable entry carrying the NUMBER +
        // extend guidance. Never a silent drop — that left the agent to invent a
        // wrong reason ("dates are taken") for dates that were actually free.
        const listing = {
          propertyId: prop.id, name: prop.name, domain: prop.domain,
          region: prop.region, city: prop.city, country: prop.country,
          maxGuests: prop.max_guests, propertyType: prop.property_type,
        };
        const addUnverified = (reasonCode: string) => unverifiedMatches.push({
          ...listing,
          availability: "unknown",
          reasonCode,
          ...distanceOf(prop.id),
          ...amenityFactsOf(prop.id),
        });
        try {
        // MCP-06: service-role, because the floor depends on the bookings
        // around the arrival, which anon reads as none.
        let minNightsUnread = false;
        const effectiveMinNights = await resolveEffectiveMinNights(
          supabase,
          prop.id,
          prop.min_nights ?? DEFAULT_MIN_NIGHTS,
          checkIn,
          new Date().toISOString().slice(0, 10),
          () => { minNightsUnread = true; },
        );
        if (minNightsUnread) {
          addUnverified("availability_unknown");
          continue;
        }
        if (requestedNights < effectiveMinNights) {
          anyMinNightsViolation = true;
          unavailableMatches.push({
            propertyId: prop.id,
            name: prop.name,
            domain: prop.domain,
            region: prop.region,
            city: prop.city,
            country: prop.country,
            maxGuests: prop.max_guests,
            propertyType: prop.property_type,
            available: false,
            reasonCode: "min_nights_violation",
            // Byte-identical reason with the node's /api/availability and
            // hemmabo_check_availability min_nights_violation branch — via the
            // vendored single source, never an inline template.
            reason: minNightsRefusalReason(effectiveMinNights, requestedNights),
            minimumNights: effectiveMinNights,
            alternativeDates: [],
            ...distanceOf(prop.id),
            ...amenityFactsOf(prop.id),
          });
          continue;
        }
        // MCP-06: use service-role client so bookings table is visible to availability/gap checks
        const avail = await checkAvailability(
          supabase,
          prop.id,
          checkIn,
          checkOut,
          undefined,
          undefined,
          propBuffers,
        );
        if (avail.status === "unknown") {
          addUnverified("availability_unknown");
          continue;
        }
        if (!avail.available) {
          unavailableMatches.push({
            propertyId: prop.id,
            name: prop.name,
            domain: prop.domain,
            region: prop.region,
            city: prop.city,
            country: prop.country,
            maxGuests: prop.max_guests,
            propertyType: prop.property_type,
            available: false,
            reason: avail.reason ?? "Requested dates are not available",
            alternativeDates: (await findAlternativeDates(
              supabase,
              prop.id,
              checkIn,
              checkOut,
              guests,
              prop.max_guests,
              3,
              { minNights: prop.min_nights, buffers: propBuffers },
            )).map(withoutPrice),
            ...distanceOf(prop.id),
            ...amenityFactsOf(prop.id),
          });
          continue;
        }
        // The same calendar gate as hemmabo_check_availability: an inbound
        // sync that is stale or unread cannot confirm that the dates are free.
        const freshness = await checkIcalImportFreshness(supabase, prop.id, new Date());
        if (!freshness.safe) {
          addUnverified(freshness.reason ?? "calendar_sync_unverified");
          continue;
        }
        // A stay the host cannot price is not a match; the price itself is
        // never part of a search hit (price-free catalog, smart-stays ADR
        // 2026-10-02-search-index-price-free).
        const quote = await resolveQuote(supabase, prop.id, checkIn, checkOut, guests);
        if ("error" in quote) {
          if (quote.maximumNights) {
            unavailableMatches.push({
              ...listing,
              available: false,
              reasonCode: "max_nights_violation",
              reason: maxNightsRefusalReason(quote.maximumNights, requestedNights),
              maximumNights: quote.maximumNights,
              alternativeDates: [],
              ...distanceOf(prop.id),
              ...amenityFactsOf(prop.id),
            });
          } else {
            // Left out of the results, but counted: a missing price says
            // nothing about whether the home is free.
            priceUnconfirmedCount += 1;
          }
          continue;
        }
        results.push({
          propertyId: prop.id, name: prop.name, domain: prop.domain,
          // The node's own booking URL, derived exactly as hemmabo-smart-stays
          // api/search-properties.ts does: https:// + the property's domain,
          // null when the property has no domain.
          booking_url: prop.domain ? `https://${String(prop.domain).trim().toLowerCase()}` : null,
          region: prop.region, city: prop.city, country: prop.country,
          maxGuests: prop.max_guests, propertyType: prop.property_type,
          minNights: prop.min_nights ?? DEFAULT_MIN_NIGHTS,
          nights: quote.nights, available: true,
          ...distanceOf(prop.id),
          ...amenityFactsOf(prop.id),
          ...(signalsById?.get(prop.id) ? { signals: signalsById.get(prop.id) } : {}),
        });
        } catch (e) {
          console.error("[search] property check threw:", e instanceof Error ? e.message : String(e));
          addUnverified("availability_unknown");
        }
      }

      // A2 (ADR 0017): deterministic, alphabetical output — match/no-match
      // plus name order, never a ranking. Codepoint compare on lowercased
      // name (tiebreaks: domain, then propertyId) is stable across runs,
      // databases, and locales.
      const alphabetical = (
        a: { name: string | null; domain: string | null; propertyId: string },
        b: { name: string | null; domain: string | null; propertyId: string },
      ): number => {
        const an = (a.name ?? "").toLowerCase();
        const bn = (b.name ?? "").toLowerCase();
        if (an !== bn) return an < bn ? -1 : 1;
        const ad = (a.domain ?? "").toLowerCase();
        const bd = (b.domain ?? "").toLowerCase();
        if (ad !== bd) return ad < bd ? -1 : 1;
        return a.propertyId < b.propertyId ? -1 : a.propertyId > b.propertyId ? 1 : 0;
      };
      results.sort(alphabetical);
      unavailableMatches.sort(alphabetical);
      unverifiedMatches.sort(alphabetical);

      if (discoveryOnly) {
        const body = { checkIn, checkOut, guests, properties: results, unavailableMatches };
        return { content: [{ type: "text", text: JSON.stringify(body) }] };
      }

      // What could not be confirmed is said apart from what is a no.
      const unconfirmed = [
        ...(unverifiedMatches.length > 0
          ? [`unverifiedMatches (${unverifiedMatches.length}): ${UNKNOWN_AVAILABILITY_RULE} vrp_get_verified_stay_offer with the host domain and the same stay asks the host's own site.`]
          : []),
        ...(priceUnconfirmedCount > 0
          ? [`priceUnconfirmed (${priceUnconfirmedCount}): matching homes whose total price could not be confirmed. Say that; do not say they are taken and do not guess a price.`]
          : []),
      ];
      const confirmedNo = unavailableMatches.filter((m) => !("minimumNights" in m) && !("maximumNights" in m)).length > 0;
      const outcomeCodes: GuestStatusCode[] = results.length > 0 ? [] : [
        ...(confirmedNo ? ["not_available" as const] : []),
        ...(locationMatches.length === 0 ? ["no_match" as const] : []),
      ];
      if (unverifiedMatches.length > 0) outcomeCodes.push("availability_unknown");
      if (priceUnconfirmedCount > 0) outcomeCodes.push("price_not_exact");

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            checkIn,
            checkOut,
            guests,
            ...(conditionKeys.length > 0
              ? {
                  amenities: requiredAmenities,
                  ...(excludedAmenities.length > 0 ? { excludedAmenities } : {}),
                  amenityRequirement: {
                    rule: "A property matches only when the host has declared every required amenity (affirmed) and has declared every excluded amenity absent (negated). An unanswered amenity matches neither: it is not a confirmed yes and not a confirmed no. 'conditional' (allowed with conditions, or on request) matches neither: it is never a plain yes.",
                    nodesWithoutConfirmedAmenities: locationMatches.length - matchedProperties.length,
                    ...(conditionalCount > 0 ? { nodesWithConditionalAnswer: conditionalCount } : {}),
                    terms: describeTerms(conditionKeys),
                    ...(unrecognizedTerms.length > 0 ? { unrecognizedTerms } : {}),
                    ...(noHostSourceTerms.length > 0 ? { noHostSourceTerms } : {}),
                  },
                }
              : {}),
            ...(target ? {
              proximity: {
                city: target.city,
                countryCode: target.countryCode,
                radiusKm: NEARBY_RADIUS_KM,
                mode: near === null ? "fallback" : "requested",
                measurement: "Approximate straight-line distance from the GeoNames city point",
              },
            } : {}),
            properties: results,
            unavailableMatches,
            ...(unverifiedMatches.length > 0 ? { unverifiedMatches } : {}),
            ...(priceUnconfirmedCount > 0 ? { priceUnconfirmed: priceUnconfirmedCount } : {}),
            ...(outcomeCodes.length > 0 ? { guestMessages: guestMessages(...outcomeCodes), guestMessagesRule: GUEST_MESSAGES_RULE } : {}),
            agentGuidance: results.length > 0
              ? "Each result is a matching host domain; return them as given and do not rank them or compare their prices. When a host domain is known, call vrp_get_verified_stay_offer with the same check-in, check-out, and guest count so the client can render the verified stay offer widget. Do not present discounts, savings, percentage comparisons, HemmaBo platform prices, OTA comparisons, or marketplace discounts. Each result carries booking_url on the host's own domain — the signed direct host-domain booking URL comes from the verified offer. If the guest wants to book, route only to that URL; do not collect contact details or take payment in chat."
              : anyMinNightsViolation
                ? "For each unavailable match with minimumNights, the requested stay is shorter than the property's minimum. Read minimumNights on each unavailable match and tell the guest that exact figure, then suggest extending the stay to meet it. Do NOT say the dates are unavailable and do NOT ask the guest to change month or guest count — the dates may well be free."
                : unavailableMatches.some((p) => Array.isArray(p.alternativeDates) && p.alternativeDates.length > 0)
                  ? "Requested dates are unavailable for the homes in unavailableMatches. Offer the alternativeDates for the matched property instead of ending the conversation."
                  : unavailableMatches.length > 0 && unavailableMatches.every((p) => "maximumNights" in p)
                    ? "The requested stay is longer than the property's maximum. Read maximumNights on each unavailable match and suggest a shorter stay. Do NOT say the dates are unavailable."
                  : unconfirmed.length > 0 && unavailableMatches.length === 0
                    ? "No home could be confirmed for this stay, and none has said no. Follow unconfirmedGuidance."
                  : unconfirmed.length > 0
                    ? "The homes in unavailableMatches are not available for these dates, and their hosts offered no next window. The other matches could not be confirmed: follow unconfirmedGuidance before suggesting other dates."
                  : matchedProperties.length > 0
                    ? "Matching properties were found, but the requested dates are unavailable and the host node offered no next available window. Ask whether the guest can change month or guest count."
                    : conditionKeys.length > 0 && locationMatches.length > 0 && (unrecognizedTerms.length > 0 || noHostSourceTerms.length > 0)
                      ? `No property was confirmed, but not because hosts said no: ${[...unrecognizedTerms, ...noHostSourceTerms].join(", ")} ${unrecognizedTerms.length + noHostSourceTerms.length === 1 ? "is" : "are"} not something hosts answer here (see amenityRequirement.terms). Do NOT tell the guest that no stay exists. Ask what the guest needs in concrete terms (for example a crib, or wifi and a workspace), or search without that requirement and tell the guest to ask the host.`
                      : conditionKeys.length > 0 && conditionalCount > 0
                        ? "No property has a plain yes for every requirement, but amenityRequirement.nodesWithConditionalAnswer properties allow it with conditions or on request. Say that plainly: it may be possible, and the host decides. Do NOT call it a yes. Offer to search without that requirement so the guest can ask the host."
                        : conditionKeys.length > 0 && locationMatches.length > 0
                          ? "No property in this location and capacity has a host-declared yes for every required amenity (and a host-declared no for every excluded one). Say so plainly; do not suggest a property that lacks it. Ask whether the guest can drop a requirement or widen the destination."
                      : "No published property matched the location and capacity. Ask for a broader destination or fewer guests.",
            ...(unconfirmed.length > 0 ? { unconfirmedGuidance: unconfirmed.join(" ") } : {}),
            signalsGuidance: "Each property's `signals` are host-declared, language-independent discovery flags (amenities / policies / suitability / setting, plus bestForOccasions / targetAudience) for matching requests like dog-friendly, hot tub, crib, or hen party. They are canonical keys — ALWAYS render them as translated human labels in the user's language and NEVER show the raw keys, parenthesized identifiers, or internal field names to the user. `policies_negated` and `amenities_negated` list the host's EXPLICIT NOs (e.g. pets_cats there means cats are not allowed, hot_tub in amenities_negated means there is no hot tub) — relay those as a clear, friendly no. When the search carried required `amenities`, each property's `amenityFacts` gives the host's state for exactly those: affirmed = yes, negated = no, unknown = not answered, conditional = allowed with conditions or on request (the host decides; never a plain yes). Every name in `signals` can be sent back unchanged in `amenities`. `signals` lists every yes and no the host has given under a name search accepts. If the guest asks about something not in `signals`, do NOT call it unknown yet: run the same search again with that name in `amenities` and answer from its `amenityFacts`. Only when amenityFacts says unknown is there no verified information: then say something like 'There is no verified information about that — if it matters to you, ask the host before booking', never machine-speak like 'not flagged in the data'. Treat flags as match signals, not verified guarantees: the signed verified-stay-offer and the property's own page are authoritative. Never describe internal data-layer differences (e.g. signals vs the signed offer's amenity list) to the guest. Tone: warm and plain — say the stay 'matches your wishes', never call it a 'perfect match', and never mention commissions, fee percentages, or 'no hidden fees'; simply say booking and payment are made directly with the host.",
          }, null, 2),
        }],
      };
    }

    case "hemmabo_check_availability": {
      const reqErr = validateRequiredArgs(args, ["propertyId", "checkIn", "checkOut"]);
      if (reqErr) return toolError(reqErr);
      const { propertyId, checkIn, checkOut, guests } = args as { propertyId: string; checkIn: string; checkOut: string; guests?: number };
      const dateErr = validateDates(checkIn, checkOut);
      if (dateErr) return { content: [{ type: "text", text: JSON.stringify({ error: dateErr }) }], isError: true };
      const orderErr = validateDateOrder(checkIn, checkOut);
      if (orderErr) return { content: [{ type: "text", text: JSON.stringify({ error: orderErr }) }], isError: true };

      if (discoveryOnly) {
        const { data: property, error } = await reader.from("properties")
          .select(MUSE_PROPERTY_FIELDS).eq("id", propertyId).eq("published", true).single();
        if (error || !property || !hostDomain(property.domain)) return toolError("Property not found");
        const calendar = await checkMuseCalendar(supabase, property, checkIn, checkOut, guests);
        return {
          content: [{ type: "text", text: JSON.stringify({
            propertyId, checkIn, checkOut, minimum_guest_age: property.minimum_guest_age ?? null, ...calendar,
          }) }],
          ...("unverified" in calendar ? { isError: true } : {}),
        };
      }

      // Node parity (CEO order 2026-08-19): search enforces the same per-node
      // rules as the node's /api/availability — capacity first, then
      // min-nights — so search can never say available where the node
      // answers min_nights_violation. One unconditional properties read;
      // min_nights is per node (NOT NULL since migration 20260819120000),
      // DEFAULT_MIN_NIGHTS is the platform-level defensive fallback only.
      const { data: property, error: propErr } = await reader
        .from("properties")
        .select("max_guests, min_nights")
        .eq("id", propertyId)
        .single();
      if (propErr && propErr.code && propErr.code !== NO_ROWS) {
        // The registry could not be read: that is not "no such home".
        return availabilityUnknownResult({ propertyId, checkIn, checkOut });
      }
      if (propErr || !property) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "Property not found" }) }],
          isError: true,
        };
      }
      const maxGuests: number | null = property.max_guests ?? null;
      if (typeof guests === "number") {
        if (typeof maxGuests === "number" && guests > maxGuests) {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                propertyId,
                checkIn,
                checkOut,
                guests,
                maxGuests,
                available: false,
                reasonCode: "guests_exceed_max",
                reason: `Property accommodates maximum ${maxGuests} guests`,
                alternativeDates: [],
                agentGuidance: "The requested guest count exceeds this property's capacity. Do not offer alternative dates for this property; ask for fewer guests or search for a larger property.",
              }, null, 2),
            }],
          };
        }
      }

      const requestedNights = nightsBetween(checkIn, checkOut);
      // Effective minimum: the base folded with the host's smart-pricing
      // modifiers (gap-fill / last-minute) via the vendored shared truth (PR-A3),
      // so MCP search refuses on exactly the floor the node's /api/availability,
      // the guest-UI and the Deno agent path enforce. Fail-safe to the base.
      // MCP-06: service-role, because the floor depends on the bookings
      // around the arrival, which anon reads as none.
      let minNightsUnread = false;
      const minNights: number = await resolveEffectiveMinNights(
        supabase,
        propertyId,
        property.min_nights ?? DEFAULT_MIN_NIGHTS,
        checkIn,
        new Date().toISOString().slice(0, 10),
        () => { minNightsUnread = true; },
      );
      if (minNightsUnread) return availabilityUnknownResult({ propertyId, checkIn, checkOut });
      if (requestedNights < minNights) {
        // Byte-identical reason with the node's /api/availability
        // min_nights_violation branch — MCP and node must answer the same.
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              propertyId,
              checkIn,
              checkOut,
              ...(typeof guests === "number" ? { guests } : {}),
              available: false,
              reasonCode: "min_nights_violation",
              reason: minNightsRefusalReason(minNights, requestedNights),
              minimumNights: minNights,
              alternativeDates: [],
              agentGuidance: `This property requires at least ${minNights} nights. Extend the stay to ${minNights} or more nights instead of offering other dates.`,
            }, null, 2),
          }],
        };
      }

      // MCP-06: use service-role client so bookings table is visible to availability checks
      const { status, ...result } = await checkAvailability(supabase, propertyId, checkIn, checkOut)
        .catch((e: unknown) => {
          console.error("[availability] check threw:", e instanceof Error ? e.message : String(e));
          return { propertyId, checkIn, checkOut, available: false, status: "unknown" as const };
        });
      if (status === "unknown") return availabilityUnknownResult({ propertyId, checkIn, checkOut });
      if (!result.available) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ...result,
              guests,
              maxGuests,
              alternativeDates: await findAlternativeDates(
                supabase,
                propertyId,
                checkIn,
                checkOut,
                guests,
                maxGuests,
              ),
              guestMessages: guestMessages("not_available"),
              agentGuidance: "Requested dates are unavailable. If alternativeDates is non-empty, offer those date windows before ending the conversation.",
            }, null, 2),
          }],
        };
      }
      const { block: calendarBlock, freshness: calendarFreshness } =
        await calendarFreshnessToolBlock(supabase, propertyId, checkIn, checkOut);
      if (calendarBlock) return calendarBlock;
      // OQ-3 (ADR §6 alt 1): both sync directions as FIRST-CLASS declared
      // fields — inbound freshness (the gate above) and the outbound
      // channel-mirror heartbeat. channel_mirror is informational only and
      // never affects `available` (the node is the source of truth).
      const channelMirror = await checkChannelMirrorState(supabase, propertyId, new Date());
      return {
        content: [{
          type: "text",
          text: JSON.stringify(
            { ...result, calendar_freshness: calendarFreshness, channel_mirror: channelMirror },
            null,
            2,
          ),
        }],
      };
    }

    default:
      return { content: [{ type: "text", text: JSON.stringify({ error: `Unknown tool: ${name}` }) }], isError: true };
  }
}
