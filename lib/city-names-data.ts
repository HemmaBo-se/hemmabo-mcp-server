// NOT YET GENERATED. This file is replaced by scripts/generate-city-names.mjs,
// which reads GeoNames cities15000 (CC BY 4.0) from its archived copy. The
// cloud session that wrote lib/city-names.ts could not reach the archive
// (network policy, 2026-12-19), so the table is empty: every city resolves to
// nothing and search matches the host's own city text, exactly as before.
//
// Country (ISO 3166-1) → places: [latitude, longitude, GeoNames name, ...other names].

export type CityNamesData = Readonly<Record<string, ReadonlyArray<readonly [number, number, ...string[]]>>>;

const DATA: CityNamesData = {};

export default DATA;
