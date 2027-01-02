/**
 * release-chain-content.mjs: is the text a surface shows the text in this repo?
 *
 * A version number says nothing about the text (found 2027-01-02 at 7.1.9: the
 * npm registry showed 255 of 834 characters, cut in the middle of a sentence,
 * and the npm package and the live manifest described search differently under
 * the same version; every version row was green). These functions have no
 * network or side effects; src/release-chain-content.test.ts runs them.
 *
 * Every check returns a list of problems. An empty list means the text holds.
 */
import { gunzipSync } from "node:zlib";

/** The npm registry stores at most this many characters of `description`. */
export const NPM_DESCRIPTION_MAX = 255;

/** The repo's one-line string constant, as written in the source. */
export function constant(source, name) {
  const match = source.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`));
  if (!match) throw new Error(`no string constant ${name}`);
  return match[1];
}

/** The tool summaries of api/mcp-manifest.ts, or of the compiled file in the npm package. */
export function manifestSummaries(source) {
  const start = source.indexOf("const MANIFEST_SUMMARIES");
  const end = source.indexOf("};", start);
  if (start === -1 || end === -1) throw new Error("no MANIFEST_SUMMARIES");
  return Object.fromEntries(
    [...source.slice(start, end).matchAll(/"([a-z_]+)":\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => [m[1], JSON.parse(`"${m[2]}"`)]),
  );
}

/** The tool summaries of a served mcp.json. */
export const servedSummaries = (manifest) =>
  Object.fromEntries((manifest?.tools ?? []).map((tool) => [tool.name, tool.description]));

/** One text that must be the same in two places. */
export function sameText(label, shown, expected) {
  if (typeof shown !== "string" || shown === "") return [`${label} is missing`];
  if (shown === expected) return [];
  if (expected.startsWith(shown.trimEnd())) return [`${label} is cut at ${shown.length} of ${expected.length} characters`];
  return [`${label} differs from the repo`];
}

/** A description that npm would cut is wrong before it is published. */
export function shortField(label, text) {
  const problems = [];
  if (text.length > NPM_DESCRIPTION_MAX) problems.push(`${label} is ${text.length} characters, npm keeps ${NPM_DESCRIPTION_MAX}`);
  if (!/[.!?]$/.test(text)) problems.push(`${label} does not end with a whole sentence`);
  return problems;
}

/** Tool summaries in two places: the same tools, the same words. */
export function sameSummaries(label, a, b) {
  const names = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  if (names.length === 0) return [`${label}: no tool summaries`];
  const different = names.filter((name) => a[name] !== b[name]);
  return different.length ? [`${label}: different text for ${different.join(", ")}`] : [];
}

/** Named files of an npm tarball (gzip, then 512-byte tar records). */
export function tarballFiles(buffer, names) {
  const tar = gunzipSync(buffer);
  const text = (from, length) => tar.toString("utf8", from, from + length).replace(/\0.*$/s, "");
  const files = {};
  for (let at = 0; at + 512 <= tar.length; ) {
    const name = text(at, 100);
    if (!name) break;
    const size = parseInt(text(at + 124, 12).trim(), 8) || 0;
    const path = name.replace(/^package\//, "");
    if (names.includes(path)) files[path] = tar.toString("utf8", at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** The tools each connection serves, and whether each only reads (ADR 0019, CEO order 2027-01-02). */
export const CONNECTIONS = {
  "/mcp": {
    hemmabo_search_properties: true,
    hemmabo_check_availability: true,
    hemmabo_check_host_readiness: true,
    hemmabo_get_host_onboarding_link: true,
    vrp_verify_node: true,
    vrp_get_verified_stay_offer: false,
  },
  "/mcp/chatgpt": {
    hemmabo_search_properties: true,
    vrp_verify_node: true,
    vrp_get_verified_stay_offer: false,
  },
};

/** Key order does not matter to a reader of JSON, so it does not matter here. */
const canonical = (value) =>
  Array.isArray(value) ? value.map(canonical)
    : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
    : value;
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

/** The exact tools of one connection and readOnlyHint per tool. Needs no copy of the text. */
export function connectionTools(path, tools) {
  const wanted = CONNECTIONS[path];
  const names = (Array.isArray(tools) ? tools : []).map((tool) => tool.name);
  const problems = [];
  if (names.length !== Object.keys(wanted).length) problems.push(`${path} has ${names.length} tools, not ${Object.keys(wanted).length}`);
  const missing = Object.keys(wanted).filter((name) => !names.includes(name));
  const extra = names.filter((name) => !(name in wanted));
  if (missing.length) problems.push(`${path} lacks ${missing.join(", ")}`);
  if (extra.length) problems.push(`${path} also lists ${extra.join(", ")}`);
  for (const tool of tools ?? []) {
    if (tool.name in wanted && tool.annotations?.readOnlyHint !== wanted[tool.name]) {
      problems.push(`${path} ${tool.name} says readOnlyHint ${tool.annotations?.readOnlyHint}, not ${wanted[tool.name]}`);
    }
  }
  return problems;
}

/** What a connection says of itself and its tools, against what this repo's server answers. */
export function connectionText(path, served, expected) {
  const problems = [
    ...sameText(`${path} description`, served.init?.serverInfo?.description, expected.init.serverInfo.description),
    ...sameText(`${path} instructions`, served.init?.instructions, expected.init.instructions),
  ];
  for (const tool of expected.tools) {
    const live = (served.tools ?? []).find((candidate) => candidate.name === tool.name);
    if (!live) continue; // named by connectionTools
    for (const field of ["title", "description", "annotations", "inputSchema", "outputSchema"]) {
      if (!same(live[field], tool[field])) problems.push(`${path} ${tool.name}: ${field} differs from the repo`);
    }
  }
  return problems;
}

/** The fields of server.json the MCP Registry must show. */
export function registryFields(entry, serverJson) {
  return ["title", "description", "repository", "websiteUrl", "icons", "remotes"]
    .filter((field) => !same(entry?.[field], serverJson[field]))
    .map((field) => `${field} differs from server.json`);
}

/** The commit npm's provenance statement says the package was built from, or null. */
export function provenanceCommit(attestations) {
  for (const { predicateType, bundle } of attestations?.attestations ?? []) {
    if (!String(predicateType).startsWith("https://slsa.dev/provenance/")) continue;
    const statement = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, "base64").toString("utf8"));
    const commit = statement.predicate?.buildDefinition?.resolvedDependencies?.[0]?.digest?.gitCommit;
    if (commit) return commit;
  }
  return null;
}

/**
 * One row. Wrong version or wrong text: false (❌). Right as far as it was read,
 * but something could not be compared: "unknown" (❓, not verified). Only a
 * version and every text that was compared and holds: true (✅).
 */
export function verdict({ atVersion, detail, problems = [], unverified = [] }) {
  const notes = [...problems, ...unverified.map((what) => `not verified: ${what}`)];
  return {
    ok: !atVersion || problems.length ? false : unverified.length ? "unknown" : true,
    detail: `${detail}; ${notes.length ? notes.join("; ") : "text as in the repo"}`,
  };
}
