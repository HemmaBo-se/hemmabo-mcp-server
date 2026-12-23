/**
 * A host's city in other languages, for a host in any country (review
 * point 1, 2026-12-19). A host in Italy writes «Firenze»; a guest's agent
 * writes «Florence», «Florencia» or «Florencja» and must find the same stay.
 * Until now search matched a city only by the host's own spelling.
 *
 * Source: GeoNames cities15000, CC BY 4.0 (lib/city-names-data.ts, generated
 * by scripts/generate-city-names.mjs). The host's city text resolves to ONE
 * GeoNames place inside the host's own country; the guest's phrase matches
 * when it is a complete, unambiguous name of that place. A text that
 * names no place, or several places that the host's coordinates cannot tell
 * apart, resolves to nothing and only the host's own text is matched, as
 * before. The country check is not touched: «Florence» with country «USA»
 * never reaches a stay in Italy. Match / no-match only: nothing here ranks,
 * compares or reads another node.
 */
import DEFAULT_DATA, { type CityNamesData } from "./city-names-data.js";
import { bareKey, countryIsoFromText } from "./subdivision-names.js";

type Place = readonly [number, number, ...string[]];

/** Two same-named places in one country are told apart within this distance of the host. */
export const CITY_PICK_RADIUS_KM = 25;

function km(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = Math.PI / 180;
  const a =
    Math.sin(((lat2 - lat1) * r) / 2) ** 2 +
    Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Fold the entire name, including hyphen/space variants, never just a part. */
export function cityNameKey(value: string): string {
  return bareKey(value).replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
}

type Index = Map<string, Place[]>;
// A search checks many properties. Index each country's immutable table once,
// keeping fixture tables separate from the production data.
const byTable = new WeakMap<ReadonlyArray<Place>, Index>();

function indexFor(places: ReadonlyArray<Place>): Index {
  const cached = byTable.get(places);
  if (cached) return cached;
  const index: Index = new Map();
  const primary = new Set<string>();
  for (const place of places) {
    for (let i = 2; i < place.length; i++) {
      const key = cityNameKey(place[i] as string);
      if (!key) continue;
      // A primary name takes precedence over all aliases, independent of
      // row order. Preserve duplicate primary names for coordinate checks.
      if (i === 2 && !primary.has(key)) {
        primary.add(key);
        index.set(key, [place]);
      } else if (i === 2 || !primary.has(key)) {
        const matches = index.get(key);
        if (!matches) index.set(key, [place]);
        else if (matches[matches.length - 1] !== place) matches.push(place);
      }
    }
  }
  byTable.set(places, index);
  return index;
}

/** Exactly one place, or one the host's coordinates single out; else null. */
function pick(cands: Place[], lat: number | null | undefined, lon: number | null | undefined): Place | null {
  if (cands.length === 1) return cands[0];
  if (cands.length === 0 || typeof lat !== "number" || typeof lon !== "number" || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return null;
  }
  const near = cands.filter((p) => km(lat, lon, p[0], p[1]) <= CITY_PICK_RADIUS_KM);
  return near.length === 1 ? near[0] : null;
}

/**
 * Every unambiguous name of the host's city, or [] when the host's text resolves to no
 * single place in the host's country. The place's own GeoNames name wins
 * over an alternate name («Roma» is Rome, not a village that also has
 * «Roma» among its other names).
 */
export function cityMatchNames(
  countryIso: string | null,
  city: unknown,
  lat?: number | null,
  lon?: number | null,
  data: CityNamesData = DEFAULT_DATA,
): string[] {
  if (!countryIso || typeof city !== "string" || !city.trim()) return [];
  const places = (data[countryIso] ?? []) as ReadonlyArray<Place>;
  if (places.length === 0) return [];
  const index = indexFor(places);
  const chosen = pick(index.get(cityNameKey(city)) ?? [], lat, lon);
  if (!chosen) return [];
  // The host's coordinates can resolve their own ambiguous spelling. They
  // cannot decide which of two towns a guest meant by a shared name.
  return (chosen.slice(2) as string[]).filter((name) => {
    const matches = index.get(cityNameKey(name));
    return matches?.length === 1 && matches[0] === chosen;
  });
}

/** Search radius, independent of the host spelling tie-breaker above. */
export const NEARBY_RADIUS_KM = 25;

/** Keep the complete city name. Never extract a substring from a longer query. */
export function nearbyCityPhrase(region?: string): string | null {
  if (!region) return null;
  const key = cityNameKey(region);
  const prefix = /^(?:near|close to|around|nara|i narheten av|nær|tæt pa|i nærheden af|nahe|in der nahe von|bei|pres de|cerca de|vicino a|nabij|in de buurt van|blisko|w poblizu|lahella|بالقرب من|قرب) (.+)$/u;
  return prefix.exec(key)?.[1] ?? /^(.+) lahella$/u.exec(key)?.[1] ?? null;
}

interface NearbyCity {
  city: string;
  countryCode: string;
  latitude: number;
  longitude: number;
}

/** Resolve once per search, independently of the hosts in the result set.
 * A host's coordinates can never disambiguate a guest's destination. */
export function resolveNearbyCity(
  name: string,
  country?: string,
  data: CityNamesData = DEFAULT_DATA,
): NearbyCity | null {
  const key = cityNameKey(name);
  const iso = countryIsoFromText(country);
  if (!key || countryIsoFromText(name) || (country?.trim() && !iso)) return null;
  let target: NearbyCity | null = null;
  for (const [countryCode, places] of Object.entries(data)) {
    if (iso && iso !== countryCode) continue;
    const matches = indexFor(places).get(key);
    if (!matches) continue;
    if (target || matches.length !== 1) return null;
    const [latitude, longitude, city] = matches[0];
    target = { city, countryCode, latitude, longitude };
  }
  return target;
}

/** Use the unrounded distance at the boundary. Never return host coordinates. */
export function nearbyDistanceKm(
  target: NearbyCity,
  property: { country: string | null; latitude: number | null; longitude: number | null },
): number | null {
  const { country, latitude, longitude } = property;
  if (countryIsoFromText(country) !== target.countryCode ||
      latitude == null || !Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
      longitude == null || !Number.isFinite(longitude) || Math.abs(longitude) > 180) return null;
  const distance = km(target.latitude, target.longitude, latitude, longitude);
  return distance <= NEARBY_RADIUS_KM ? Math.round(distance) : null;
}
