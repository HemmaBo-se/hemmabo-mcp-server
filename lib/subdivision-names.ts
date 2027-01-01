/**
 * A host's region in every guest language, for a host in any country —
 * VENDORED mirror of hemmabo-smart-stays `api/_lib/subdivision-names.js` +
 * `api/_lib/region-curated.js` (merged there in #3954, 611ecae). Same law as
 * lib/geo-directional-core.ts: a change here is mirrored there, and back.
 *
 * CEO 2026-12-06: «HemmaBo är global: en värd i USA, Frankrike, Spanien,
 * Tyskland ska synas på alla 12 språk». The host stores free text
 * («California», «Andalucía», «Bayern», «Skåne län»); the guest writes the
 * place in their own language («Kalifornien», «Andalousie», «Beieren»,
 * «Schonen»). Until now search matched only the host's spelling plus a
 * hand-written Swedish alias list (LOCATION_ALIASES in tools-base.ts).
 *
 * Source: Unicode CLDR release 49 (lib/subdivision-names-data.ts). The host's
 * text resolves to ONE ISO 3166-2 code inside the host's own country; a text
 * that names no subdivision, or more than one, resolves to nothing and the
 * host's own text is matched as before. Match / no-match only: nothing here
 * ranks, compares or reads another node.
 */

import DATA from "./subdivision-names-data.js";
import { normalizeCountryToIso } from "./geo-directional-core.js";

type NameTable = Readonly<Record<string, string>>;
const ALIASES = DATA._a as Readonly<Record<string, readonly string[]>>;
const EN = DATA.en as NameTable;

/** English plus the twelve page languages, read from the data (one source). */
const NAME_LANGUAGES: readonly string[] = Object.keys(DATA).filter((k) => k !== "_a");

/**
 * Region names read in a source that win over CLDR. Skåne: Wikipedia
 * "Scania", section "Name" (read 2026-12-06) — de/nl «Schonen», fr «Scanie»,
 * pl «Skania», it «Scania»; es keeps «Skåne».
 */
export const CURATED_REGION_NAMES: Readonly<Record<string, NameTable>> = Object.freeze({
  "SE-M": Object.freeze({ de: "Schonen", nl: "Schonen", fr: "Scanie", pl: "Skania", it: "Scania", es: "Skåne" }),
});

const ISO_ALPHA2 =
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW".split(
    " ",
  );

/** Case, apostrophe variants and spacing folded; diacritics kept. */
export function placeKey(value: unknown): string {
  return String(value ?? "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[’`´]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}
/** The same key without diacritics («andalucia» for «Andalucía»). */
export function bareKey(value: unknown): string {
  return placeKey(value).normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC");
}

let countryNames: Map<string, string> | null = null;
/** Every ISO country's name in the twelve languages and English → code. */
function countryNameMap(): Map<string, string> {
  if (countryNames) return countryNames;
  const map = new Map<string, string>();
  for (const locale of NAME_LANGUAGES) {
    const dn = new Intl.DisplayNames([locale], { type: "region", fallback: "none" });
    for (const code of ISO_ALPHA2) {
      let name: string | undefined;
      try {
        name = dn.of(code);
      } catch {
        name = undefined;
      }
      if (!name || name === code) continue;
      for (const k of [placeKey(name), bareKey(name)]) if (!map.has(k)) map.set(k, code);
    }
  }
  countryNames = map;
  return map;
}

/**
 * A country NAME in any of the twelve languages or English → ISO alpha-2, for
 * every country («Vereinigte Staaten», «États-Unis» → "US"). Names only.
 */
export function countryIsoFromName(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const map = countryNameMap();
  return map.get(placeKey(value)) ?? map.get(bareKey(value)) ?? null;
}

/** The host's free-text country → ISO alpha-2, for every country. */
export function countryIsoFromText(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const viaNormalizer = normalizeCountryToIso(value);
  if (viaNormalizer) return viaNormalizer;
  const up = value.trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(up) && ISO_ALPHA2.includes(up)) return up;
  return countryIsoFromName(value);
}

function namesOf(code: string): string[] {
  if (!Object.hasOwn(EN, code)) return [];
  const out: string[] = [];
  for (const lang of NAME_LANGUAGES) {
    const table = DATA[lang] as NameTable;
    if (Object.hasOwn(table, code)) out.push(table[code]);
  }
  if (Object.hasOwn(ALIASES, code)) out.push(...ALIASES[code]);
  if (Object.hasOwn(CURATED_REGION_NAMES, code)) out.push(...Object.values(CURATED_REGION_NAMES[code]));
  return out;
}

let byCountry: Map<string, Map<string, Set<string>>> | null = null;
/** country → (name key → codes). */
function index(): Map<string, Map<string, Set<string>>> {
  if (byCountry) return byCountry;
  const result = new Map<string, Map<string, Set<string>>>();
  for (const code of Object.keys(EN)) {
    const country = code.slice(0, 2);
    let names = result.get(country);
    if (!names) result.set(country, (names = new Map()));
    const keys = new Set([placeKey(code)]);
    for (const n of namesOf(code)) {
      keys.add(placeKey(n));
      keys.add(bareKey(n));
    }
    for (const k of keys) {
      let codes = names.get(k);
      if (!codes) names.set(k, (codes = new Set()));
      codes.add(code);
    }
  }
  byCountry = result;
  return result;
}

/**
 * The host's region text → its ISO 3166-2 code within the host's country
 * ("US-CA"), or null when it names no first-level subdivision or more than one.
 */
export function subdivisionCode(country: unknown, region: unknown): string | null {
  if (typeof region !== "string" || !region.trim()) return null;
  const iso = countryIsoFromText(country);
  if (!iso) return null;
  const names = index().get(iso);
  if (!names) return null;
  for (const k of [placeKey(region), bareKey(region)]) {
    const codes = names.get(k);
    if (codes && codes.size === 1) return [...codes][0];
    if (codes && codes.size > 1) return null;
  }
  return null;
}

/** Every name one subdivision is written with, in all twelve languages. */
export function subdivisionMatchNames(code: string | null): string[] {
  return code ? namesOf(code) : [];
}
