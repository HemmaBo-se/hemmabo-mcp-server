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
