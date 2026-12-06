/**
 * Geo-directional core — VENDORED mirror (A2, ADR 0017).
 *
 * Faithful TypeScript port of the host-node canon in hemmabo-smart-stays:
 *   - `api/_lib/geo-directional-regions.js`  (the DATA: bands + country aliases)
 *   - `api/_lib/geo-directional.js`          (the algorithm: computeDirectional)
 *
 * Same law as lib/availability-core.ts / lib/pricing-core.ts (ADR 0015): any
 * change here MUST be mirrored in the smart-stays source in the same PR-pair,
 * and vice versa. Parity is anchored by the fixtures in
 * `src/geo-directional-a2.contract.test.ts`, which mirror smart-stays
 * `tests/contracts/geo-directional.contract.test.ts` (villa → se_south,
 * Öresund country guard, global anchors, determinism, banned-words scan).
 *
 * Doctrine / red line (identical to the source): a directional band is a
 * factual statement about a node's OWN coordinates — matchable context for
 * intents like "a stay in southern Sweden". It NEVER ranks, never compares
 * properties, never curates a "best of" a region. Coverage grows by ADDING
 * DATA ROWS, never by editing the algorithm. Missing/unknown country ⇒ null —
 * we never guess a country from coordinates (the country guard is what
 * disambiguates nodes near a border/strait, e.g. Öresund).
 */

export type DirectionalRegionRow = {
  country: string;
  id: string;
  latMin?: number;
  latMax?: number;
  lonMin?: number;
  lonMax?: number;
  label: Record<string, string>;
};

export type DirectionalResult = {
  own_location_only: true;
  method: string;
  regions: Array<{ id: string; label: Record<string, string> }>;
};

// Country alias → ISO-3166-1 alpha-2. `node.country` is free-text host input
// ("Sweden", "Sverige", "SE"), so we normalize before matching and the same
// band fires regardless of how the host spelled the country. Keys are
// lower-cased; keep the set aligned with the seeded countries below.
export const COUNTRY_EXONYMS: Record<string, string> = {
  // SE
  sweden: "SE", sverige: "SE", schweden: "SE", "suède": "SE", suede: "SE", ruotsi: "SE", zweden: "SE", svezia: "SE", suecia: "SE", szwecja: "SE", "السويد": "SE",
  // NO
  norway: "NO", norge: "NO", norwegen: "NO", "norvège": "NO", norvege: "NO", norja: "NO", noorwegen: "NO", norvegia: "NO", noruega: "NO", norwegia: "NO", "النرويج": "NO",
  // IT
  italy: "IT", italia: "IT", italien: "IT", italie: "IT", "italië": "IT", "włochy": "IT", wlochy: "IT", "إيطاليا": "IT",
  // FR
  france: "FR", frankrike: "FR", frankrig: "FR", frankreich: "FR", ranska: "FR", frankrijk: "FR", francia: "FR", francja: "FR", "فرنسا": "FR",
  // DE
  germany: "DE", deutschland: "DE", tyskland: "DE", allemagne: "DE", saksa: "DE", duitsland: "DE", germania: "DE", alemania: "DE", niemcy: "DE", "ألمانيا": "DE",
  // ES
  spain: "ES", "españa": "ES", espana: "ES", spanien: "ES", espagne: "ES", espanja: "ES", spanje: "ES", spagna: "ES", hiszpania: "ES", "إسبانيا": "ES",
};

export const COUNTRY_ALIASES: Record<string, string> = {
  ...COUNTRY_EXONYMS,
  se: "SE", swe: "SE", no: "NO", nor: "NO", it: "IT", ita: "IT", fr: "FR", fra: "FR", de: "DE", deu: "DE", es: "ES", esp: "ES",
};

// Entry shape: { country (ISO a2), id, latMin?, latMax?, lonMin?, lonMax?, label }
// A row matches when country matches AND every provided bound holds:
//   latMin <= lat < latMax  (bounds omitted ⇒ unconstrained on that edge)
// label carries `en` (authoritative, low error surface) plus the country's own
// language where the directional term is standard and certain.
export const DIRECTIONAL_REGIONS: readonly DirectionalRegionRow[] = [
  { country: "SE", id: "se_south", latMax: 58.5, label: {
    en: "Southern Sweden", sv: "Södra Sverige", de: "Südschweden", da: "Sydsverige", fr: "sud de la Suède", it: "sud della Svezia", es: "sur de Suecia", nl: "Zuid-Zweden", pl: "południowa Szwecja", fi: "Etelä-Ruotsi", no: "Sør-Sverige", ar: "جنوب السويد",
  } },
  { country: "SE", id: "se_central", latMin: 58.5, latMax: 61, label: {
    en: "Central Sweden", sv: "Mellersta Sverige", de: "Mittelschweden", da: "Midtsverige", fr: "centre de la Suède", it: "centro della Svezia", es: "centro de Suecia", nl: "Midden-Zweden", pl: "środkowa Szwecja", fi: "Keski-Ruotsi", no: "Midt-Sverige", ar: "وسط السويد",
  } },
  { country: "SE", id: "se_north", latMin: 61, label: {
    en: "Northern Sweden", sv: "Norra Sverige", de: "Nordschweden", da: "Nordsverige", fr: "nord de la Suède", it: "nord della Svezia", es: "norte de Suecia", nl: "Noord-Zweden", pl: "północna Szwecja", fi: "Pohjois-Ruotsi", no: "Nord-Sverige", ar: "شمال السويد",
  } },
  { country: "NO", id: "no_south", latMax: 60, label: {
    en: "Southern Norway", nb: "Sør-Norge", no: "Sør-Norge", sv: "Södra Norge", de: "Südnorwegen", da: "Sydnorge", fr: "sud de la Norvège", it: "sud della Norvegia", es: "sur de Noruega", nl: "Zuid-Noorwegen", pl: "południowa Norwegia", fi: "Etelä-Norja", ar: "جنوب النرويج",
  } },
  { country: "NO", id: "no_central", latMin: 60, latMax: 65, label: {
    en: "Central Norway", nb: "Midt-Norge", no: "Midt-Norge", sv: "Mellersta Norge", de: "Mittelnorwegen", da: "Midtnorge", fr: "centre de la Norvège", it: "centro della Norvegia", es: "centro de Noruega", nl: "Midden-Noorwegen", pl: "środkowa Norwegia", fi: "Keski-Norja", ar: "وسط النرويج",
  } },
  { country: "NO", id: "no_north", latMin: 65, label: {
    en: "Northern Norway", nb: "Nord-Norge", no: "Nord-Norge", sv: "Norra Norge", de: "Nordnorwegen", da: "Nordnorge", fr: "nord de la Norvège", it: "nord della Norvegia", es: "norte de Noruega", nl: "Noord-Noorwegen", pl: "północna Norwegia", fi: "Pohjois-Norja", ar: "شمال النرويج",
  } },
  { country: "IT", id: "it_south", latMax: 41.5, label: {
    en: "Southern Italy", it: "Italia meridionale", sv: "Södra Italien", de: "Süditalien", da: "Syditalien", fr: "sud de l’Italie", es: "sur de Italia", nl: "Zuid-Italië", pl: "południowe Włochy", fi: "Etelä-Italia", no: "Sør-Italia", ar: "جنوب إيطاليا",
  } },
  { country: "IT", id: "it_central", latMin: 41.5, latMax: 44, label: {
    en: "Central Italy", it: "Italia centrale", sv: "Mellersta Italien", de: "Mittelitalien", da: "Midtitalien", fr: "centre de l’Italie", es: "centro de Italia", nl: "Midden-Italië", pl: "środkowe Włochy", fi: "Keski-Italia", no: "Midt-Italia", ar: "وسط إيطاليا",
  } },
  { country: "IT", id: "it_north", latMin: 44, label: {
    en: "Northern Italy", it: "Italia settentrionale", sv: "Norra Italien", de: "Norditalien", da: "Norditalien", fr: "nord de l’Italie", es: "norte de Italia", nl: "Noord-Italië", pl: "północne Włochy", fi: "Pohjois-Italia", no: "Nord-Italia", ar: "شمال إيطاليا",
  } },
  { country: "FR", id: "fr_south", latMax: 46, label: {
    en: "Southern France", fr: "Sud de la France", sv: "Södra Frankrike", de: "Südfrankreich", da: "Sydfrankrig", it: "sud della Francia", es: "sur de Francia", nl: "Zuid-Frankrijk", pl: "południowa Francja", fi: "Etelä-Ranska", no: "Sør-Frankrike", ar: "جنوب فرنسا",
  } },
  { country: "FR", id: "fr_north", latMin: 46, label: {
    en: "Northern France", fr: "Nord de la France", sv: "Norra Frankrike", de: "Nordfrankreich", da: "Nordfrankrig", it: "nord della Francia", es: "norte de Francia", nl: "Noord-Frankrijk", pl: "północna Francja", fi: "Pohjois-Ranska", no: "Nord-Frankrike", ar: "شمال فرنسا",
  } },
  { country: "DE", id: "de_south", latMax: 50.5, label: {
    en: "Southern Germany", de: "Süddeutschland", sv: "Södra Tyskland", da: "Sydtyskland", fr: "sud de l’Allemagne", it: "sud della Germania", es: "sur de Alemania", nl: "Zuid-Duitsland", pl: "południowe Niemcy", fi: "Etelä-Saksa", no: "Sør-Tyskland", ar: "جنوب ألمانيا",
  } },
  { country: "DE", id: "de_north", latMin: 50.5, label: {
    en: "Northern Germany", de: "Norddeutschland", sv: "Norra Tyskland", da: "Nordtyskland", fr: "nord de l’Allemagne", it: "nord della Germania", es: "norte de Alemania", nl: "Noord-Duitsland", pl: "północne Niemcy", fi: "Pohjois-Saksa", no: "Nord-Tyskland", ar: "شمال ألمانيا",
  } },
  { country: "ES", id: "es_south", latMax: 40.4, label: {
    en: "Southern Spain", es: "Sur de España", sv: "Södra Spanien", de: "Südspanien", da: "Sydspanien", fr: "sud de l’Espagne", it: "sud della Spagna", nl: "Zuid-Spanje", pl: "południowa Hiszpania", fi: "Etelä-Espanja", no: "Sør-Spania", ar: "جنوب إسبانيا",
  } },
  { country: "ES", id: "es_north", latMin: 40.4, label: {
    en: "Northern Spain", es: "Norte de España", sv: "Norra Spanien", de: "Nordspanien", da: "Nordspanien", fr: "nord de l’Espagne", it: "nord della Spagna", nl: "Noord-Spanje", pl: "północna Hiszpania", fi: "Pohjois-Espanja", no: "Nord-Spania", ar: "شمال إسبانيا",
  } },
];

/**
 * Normalize free-text `country` (host input: "Sweden" / "Sverige" / "SE") to an
 * ISO-3166-1 alpha-2 code we have bands for, or null when unknown.
 */
export function normalizeCountryToIso(country: unknown): string | null {
  if (typeof country !== "string") return null;
  const key = country.trim().toLowerCase();
  if (!key) return null;
  return COUNTRY_ALIASES[key] || null;
}

/**
 * A country NAME in any supported page language ("Svezia", "Schweden",
 * "Suède") → ISO-3166-1 alpha-2 for the banded countries, or null. Names
 * only: a code ("SE", "SWE") is not a name. Guest-side lookup; host free text
 * goes through normalizeCountryToIso (names + codes).
 */
export function normalizeCountryNameToIso(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const key = value.trim().normalize("NFC").toLowerCase();
  if (!key) return null;
  return COUNTRY_EXONYMS[key] || null;
}

/**
 * Compute the node's own directional macro-region(s). Returns an own-location
 * block mirroring the node's computeNearby(), or null when the country is
 * unknown or the coordinates are non-finite.
 */
export function computeDirectional(
  country: unknown,
  lat: unknown,
  lon: unknown,
  regions: readonly DirectionalRegionRow[] = DIRECTIONAL_REGIONS,
): DirectionalResult | null {
  const iso = normalizeCountryToIso(country);
  if (!iso) return null;

  const latN = Number(lat);
  const lonN = Number(lon);
  if (!Number.isFinite(latN) || !Number.isFinite(lonN)) return null;

  const matched = regions
    .filter((r) => r.country === iso)
    .filter(
      (r) =>
        (r.latMin == null || latN >= r.latMin) &&
        (r.latMax == null || latN < r.latMax) &&
        (r.lonMin == null || lonN >= r.lonMin) &&
        (r.lonMax == null || lonN < r.lonMax),
    )
    // Stable, id-sorted order — deterministic output, never a ranking.
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((r) => ({ id: r.id, label: r.label }));

  if (matched.length === 0) return null;

  return {
    own_location_only: true,
    method:
      "approximate directional band from the node's own coordinates, scoped by ISO country; deterministic match/no-match — never a ranking or comparison",
    regions: matched,
  };
}
