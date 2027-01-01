/**
 * Agent-visible amenity vocabulary — regression suite for the Claude-web
 * incident 2026-07-08 (smart-stays BUG_LEDGER P1-8).
 *
 * What guests saw: the stay-offer widget listed only underscore-free
 * amenities ("wifi · fireplace · garden · workspace" — hot tub GONE), the
 * agent quoted raw machine keys in prose ("spabad (has_hot_tub)",
 * "(crib_available)") and narrated an internal "lossy" layer discrepancy.
 *
 * Three product defects, pinned here:
 *  1. amenitiesFromDiscovery / the widget dropped every token containing
 *     "_" — correct when the node file led with readable labels, silently
 *     wrong after smart-stays #2073 made the node file tokens-only.
 *  2. buildPropertySignals emitted internal DB column names
 *     (has_hot_tub, wifi_included) instead of the canonical claim tokens
 *     (hot_tub, wifi) its own guidance promises.
 *  3. policies emitted smoking_allowed AND outdoor_smoking_only together,
 *     which agents read (and relayed) as a contradiction.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildPropertySignals, formatAmenityLabel } from "../lib/tools-base.js";
import { amenitiesFromDiscovery } from "../lib/vrp.js";
import { NO_POLICY_FACTS, type PolicyFacts } from "../lib/search-requirements.js";

/** Claims and policy answers for one node (2026-12-17: policy signals come from these, never the old checkbox). */
const claimsOf = (affirmed: string[], negated: string[] = []) => ({
  affirmed: new Set(affirmed),
  negated: new Set(negated),
  known: new Set([...affirmed, ...negated]),
});
const policyOf = (p: Partial<PolicyFacts>): PolicyFacts => ({ ...NO_POLICY_FACTS, ...p });

describe("formatAmenityLabel — no raw snake_case token reaches a guest surface", () => {
  it("formats canonical tokens as human labels", () => {
    assert.equal(formatAmenityLabel("hot_tub"), "Hot tub");
    assert.equal(formatAmenityLabel("crib_available"), "Crib");
    assert.equal(formatAmenityLabel("fireplace"), "Fireplace");
  });

  it("keeps the initialism special-cases", () => {
    assert.equal(formatAmenityLabel("wifi"), "WiFi");
    assert.equal(formatAmenityLabel("ev_charging"), "EV charger");
    assert.equal(formatAmenityLabel("bbq"), "BBQ/Grill");
    assert.equal(formatAmenityLabel("tv"), "TV");
  });

  it("never emits an underscore", () => {
    for (const token of ["hot_tub", "self_checkin", "coffee_tea_included", "x_y_z"]) {
      assert.ok(!formatAmenityLabel(token).includes("_"), token);
    }
  });

  it("is safe on junk input", () => {
    assert.equal(formatAmenityLabel(""), "");
    assert.equal(formatAmenityLabel("   "), "");
  });
});

describe("formatAmenityLabel(token, language) — 2026-07-26 fix: widget amenity row was English-only", () => {
  it("REGRESSION: a guest recording showed 'Breakfast included · EV charging · … · WiFi' inside an otherwise-Swedish card — the formatter never saw the requested language", () => {
    assert.equal(formatAmenityLabel("wifi", "sv"), "WiFi");
    assert.equal(formatAmenityLabel("hot_tub", "sv"), "Spabad / Badtunna");
    assert.equal(formatAmenityLabel("breakfast_included", "sv"), "Frukost");
    assert.equal(formatAmenityLabel("ev_charging", "sv"), "Laddare för elbil");
    assert.equal(formatAmenityLabel("garden", "sv"), "Trädgård");
    assert.equal(formatAmenityLabel("terrace", "sv"), "Terrass");
    assert.equal(formatAmenityLabel("grill", "sv"), "Grillplats");
  });

  it("also translates to German/French/Danish/Dutch/Norwegian when a real translation exists", () => {
    assert.equal(formatAmenityLabel("hot_tub", "de"), "Whirlpool");
    assert.equal(formatAmenityLabel("hot_tub", "fr"), "Bain à remous");
    assert.equal(formatAmenityLabel("hot_tub", "da"), "Boblebad / Badekar");
    assert.equal(formatAmenityLabel("hot_tub", "nl"), "Jacuzzi / Bubbelbad");
    assert.equal(formatAmenityLabel("hot_tub", "no"), "Boblebad / Badekar");
  });

  it("omitting language, or passing 'en', keeps today's English behaviour byte-for-byte", () => {
    for (const token of ["wifi", "hot_tub", "fireplace", "garden", "terrace", "ev_charging", "breakfast_included"]) {
      const withoutLang = formatAmenityLabel(token);
      assert.equal(formatAmenityLabel(token, "en"), withoutLang);
      assert.equal(formatAmenityLabel(token, "en-US"), withoutLang);
    }
  });

  it("a token with no platform label falls back to the English humanizer — never a guess", () => {
    // sound_system now has its platform label (smart-stays amenity-labels.ts);
    // a token the platform table does not know still gets no invented translation.
    assert.equal(formatAmenityLabel("sound_system", "sv"), "Ljudanläggning");
    assert.equal(formatAmenityLabel("rooftop_cinema", "sv"), "Rooftop cinema");
    assert.equal(formatAmenityLabel("rooftop_cinema", "de"), "Rooftop cinema");
  });

  it("every guest language gets the platform label (twelve languages)", () => {
    for (const lang of ["sv", "en", "de", "fr", "da", "no", "fi", "nl", "es", "it", "pl", "ar"]) {
      for (const key of ["hot_tub", "breakfast_included", "ev_charging", "sound_system", "garden", "grill", "terrace", "wifi", "towels_included", "parking"]) {
        const label = formatAmenityLabel(key, lang);
        assert.ok(label && !label.includes("_"), `${key} ${lang}`);
      }
    }
    assert.equal(formatAmenityLabel("hot_tub", "ar"), "حوض استحمام ساخن");
    assert.equal(formatAmenityLabel("hot_tub", "nb-NO"), formatAmenityLabel("hot_tub", "no"));
  });

  it("an unsupported language code falls back to English, not a crash", () => {
    assert.equal(formatAmenityLabel("hot_tub", "xx"), "Hot tub");
    assert.equal(formatAmenityLabel("hot_tub", ""), "Hot tub");
  });
});

describe("amenitiesFromDiscovery — the widget/offer amenity list", () => {
  it("REGRESSION: hot_tub survives a tokens-only node file (the incident)", () => {
    // Post smart-stays #2073 the node discovery file emits canonical tokens
    // only. The old `includes("_") → skip` filter dropped hot_tub here.
    const labels = amenitiesFromDiscovery({
      amenities: ["wifi", "hot_tub", "fireplace", "garden", "workspace"],
    });
    assert.deepEqual(labels, ["WiFi", "Hot tub", "Fireplace", "Garden"]);
  });

  it("dedupes token/label collisions and caps at 4", () => {
    const labels = amenitiesFromDiscovery({
      amenities: ["hot_tub", "Hot tub", "sauna", "garden", "parking", "gym_access"],
    });
    assert.equal(labels.length, 4);
    assert.deepEqual(labels, ["Hot tub", "Sauna", "Garden", "Parking"]);
  });

  it("emits no raw machine keys", () => {
    const labels = amenitiesFromDiscovery({
      amenities: ["has_hot_tub", "crib_available", "ev_charging"],
    });
    for (const label of labels) assert.ok(!label.includes("_"), label);
  });

  it("2026-07-26 fix: threads the requested language through to each label", () => {
    const labels = amenitiesFromDiscovery(
      { amenities: ["wifi", "hot_tub", "garden", "ev_charging"] },
      "sv",
    );
    assert.deepEqual(labels, ["WiFi", "Spabad / Badtunna", "Trädgård", "Laddare för elbil"]);
  });
});

describe("buildPropertySignals — canonical tokens, not DB column names", () => {
  const noClaims = { affirmed: new Set<string>(), negated: new Set<string>(), known: new Set<string>() };

  it("REGRESSION: amenity signals emit claim tokens (hot_tub), never column names (has_hot_tub)", () => {
    const signals = buildPropertySignals(
      { wifi_included: true, has_hot_tub: true, crib_available: true, has_fireplace: true },
      noClaims,
    );
    assert.ok(signals);
    assert.deepEqual(signals.amenities.sort(), ["crib_available", "fireplace", "hot_tub", "wifi"]);
    assert.ok(!signals.amenities.includes("has_hot_tub"));
    assert.ok(!signals.amenities.includes("wifi_included"));
  });

  it("claims-ledger still wins over the stale boolean column (unchanged behaviour)", () => {
    const signals = buildPropertySignals(
      { has_hot_tub: false },
      { affirmed: new Set(["hot_tub"]), negated: new Set<string>(), known: new Set(["hot_tub"]) },
    );
    assert.ok(signals);
    assert.deepEqual(signals.amenities, ["hot_tub"]);
  });

  it("outdoor_smoking_only suppresses the contradictory smoking_allowed", () => {
    // 2026-12-17: from the host's two smoking claims, not the old checkboxes.
    const signals = buildPropertySignals(
      { smoking_allowed: true, outdoor_smoking_only: true },
      claimsOf(["smoking_outdoor"], ["smoking_indoor"]),
      policyOf({ smokingPolicy: "outdoor_only" }),
    );
    assert.ok(signals);
    assert.deepEqual(signals.policies, ["outdoor_smoking_only"]);
  });

  it("smoking_allowed alone still emits (nothing to contradict)", () => {
    const signals = buildPropertySignals(
      {},
      claimsOf(["smoking_outdoor", "smoking_indoor"]),
      policyOf({ smokingPolicy: "allowed" }),
    );
    assert.ok(signals);
    assert.deepEqual(signals.policies, ["smoking_allowed"]);
  });

  it("2026-12-17: the old smoking checkboxes alone are not a host answer and are not returned", () => {
    const signals = buildPropertySignals({ smoking_allowed: true, outdoor_smoking_only: true }, noClaims, policyOf({}));
    assert.equal(signals?.policies, undefined);
  });
});

describe("buildPropertySignals — explicit host NOs (LS-1)", () => {
  it("REGRESSION: cat owner asks, host said no — pets_cats negated must reach the agent", () => {
    // The villa incident 2026-07-08: allows_pets=true + allows_dogs=true made
    // the agent tell a cat owner 'probably fine' while the ledger said no.
    const signals = buildPropertySignals(
      { allows_pets: true, allows_dogs: true },
      {
        affirmed: new Set(["pets_dogs"]),
        negated: new Set(["pets_cats"]),
        known: new Set(["pets_dogs", "pets_cats"]),
      },
      policyOf({ petPolicy: "allowed" }),
    );
    assert.ok(signals);
    assert.deepEqual(signals.policies_negated, ["pets_cats"]);
    // pet_friendly is the older name of allows_pets: the same answer.
    assert.deepEqual(signals.policies.sort(), ["allows_dogs", "allows_pets", "pet_friendly"]);
  });

  it("non-policy negations (piano) do NOT leak into policies_negated", () => {
    const signals = buildPropertySignals(
      { allows_pets: true },
      {
        affirmed: new Set<string>(),
        negated: new Set(["piano", "arcade", "smoking_indoor"]),
        known: new Set(["piano", "arcade", "smoking_indoor"]),
      },
    );
    assert.ok(signals);
    assert.deepEqual(signals.policies_negated, ["smoking_indoor"]);
  });

  it("no negated policy claims → no policies_negated key (compact signals)", () => {
    const signals = buildPropertySignals(
      { allows_pets: true },
      { affirmed: new Set<string>(), negated: new Set<string>(), known: new Set<string>() },
      policyOf({ petPolicy: "allowed" }),
    );
    assert.ok(signals);
    assert.equal("policies_negated" in signals, false);
  });

  it("no claims and no policy answer (un-migrated node) → the old pets checkbox is not shown as a yes, no crash", () => {
    // 2026-12-17: before, allows_pets came from the checkbox and could not be
    // sent back as a requirement; now only the host's pet policy decides.
    const signals = buildPropertySignals({ allows_pets: true }, undefined);
    assert.equal(signals?.policies, undefined);
    assert.equal(signals !== null && "policies_negated" in signals, false);
  });
});

describe("buildPropertySignals — claims-only amenities (LS-3)", () => {
  it("REGRESSION: blackout_curtains has no boolean column — affirmed claim must reach the agent", () => {
    // The villa: blackout_curtains live in the node file since PR A (#2073)
    // but invisible in agent search, so guests were told 'not registered'.
    const signals = buildPropertySignals(
      { wifi_included: true },
      {
        affirmed: new Set(["blackout_curtains", "wifi"]),
        negated: new Set<string>(),
        known: new Set(["blackout_curtains", "wifi"]),
      },
    );
    assert.ok(signals);
    assert.ok(signals.amenities.includes("blackout_curtains"));
  });

  it("negated or unknown claims-only amenities do NOT appear (affirmed-only matching)", () => {
    const signals = buildPropertySignals(
      { wifi_included: true },
      {
        affirmed: new Set<string>(),
        negated: new Set(["air_conditioning"]),
        known: new Set(["air_conditioning"]),
      },
    );
    assert.ok(signals);
    assert.ok(!signals.amenities.includes("air_conditioning"));
    assert.ok(!signals.amenities.includes("blackout_curtains"));
  });
});

describe("guidance — agents are told to hide the machine layer", () => {
  const source = readFileSync(new URL("../lib/tools-base.ts", import.meta.url), "utf-8");

  it("forbids showing raw keys / internal identifiers to the user", () => {
    assert.match(source, /NEVER show the raw keys/);
  });

  it("forbids narrating internal data-layer differences to the guest", () => {
    assert.match(source, /Never describe internal data-layer differences/);
  });
});
