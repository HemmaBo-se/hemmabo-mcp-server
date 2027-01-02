#!/usr/bin/env node
/**
 * check-description-sync.mjs — fail CI if the server description drifts between
 * the surfaces that are meant to stay in lock-step.
 *
 * The SAME description is hand-duplicated across registry/runtime surfaces, and
 * that duplication is the root cause of every cross-surface drift we have hit
 * (11-vs-12 languages, 13-vs-15 tools, "Stripe Agentic Commerce Protocol").
 * The facts-drift gate pins specific FACTS; this gate pins the whole STRING.
 *
 * Invariant (ADR 0025):
 *   - The long description is the SAME in three places:
 *       glama.json .description == smithery.yaml description == SERVER_DESCRIPTION
 *   - package.json .description == SERVER_SHORT_DESCRIPTION, at most 255
 *     characters, because the npm registry cuts anything longer.
 *   - The long description opens with the short one.
 *
 * Edit the constants in lib/server-metadata.ts, then copy them out.
 *
 * Run: node scripts/check-description-sync.mjs   (no build required)
 */

import { readFileSync } from "node:fs";

function fromJson(path) {
  const d = JSON.parse(readFileSync(path, "utf8")).description;
  if (typeof d !== "string") throw new Error(`${path}: missing string .description`);
  return d;
}
function fromRegex(path, re, label) {
  const m = readFileSync(path, "utf8").match(re);
  if (!m) throw new Error(`Could not extract description from ${label} (${path}) — pattern changed?`);
  return m[1];
}

const constant = (name) =>
  fromRegex("lib/server-metadata.ts", new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`), `${name} in lib/server-metadata.ts`);
const long = constant("SERVER_DESCRIPTION");
const short = constant("SERVER_SHORT_DESCRIPTION");
const NPM_MAX = 255;

// [surface, its text, the constant it must equal]
const copies = [
  ["glama.json", fromJson("glama.json"), long],
  ["smithery.yaml", fromRegex("smithery.yaml", /^description:\s*"([^"]*)"/m, "smithery.yaml"), long],
  ["package.json", fromJson("package.json"), short],
];

function firstDiff(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

let failed = false;
function fail(message, ...details) {
  failed = true;
  console.error(`::error::description-sync — ${message}`);
  for (const line of details) console.error(`  ${line}`);
}

// 1. Every copy is byte-identical with its constant.
for (const [name, value, expected] of copies) {
  if (value === expected) continue;
  const i = firstDiff(expected, value);
  fail(
    `${name} description differs from lib/server-metadata.ts (must be byte-identical).`,
    `expected ${expected.length} chars, got ${value.length}; first diff at index ${i}`,
    `expected[${i}..]: ${JSON.stringify(expected.slice(i, i + 70))}`,
    `${name}[${i}..]: ${JSON.stringify(value.slice(i, i + 70))}`,
  );
}

// 2. The short one reaches npm uncut, as a whole sentence.
if (short.length > NPM_MAX) fail(`the short description is ${short.length} chars; npm keeps ${NPM_MAX}.`);
if (!/[.!?]$/.test(short)) fail("the short description must end with a whole sentence.");

// 3. The long one opens with the short one.
if (!long.startsWith(`${short} `)) fail("SERVER_DESCRIPTION must open with SERVER_SHORT_DESCRIPTION.");

if (failed) {
  console.error("description-sync check: FAILED — make the descriptions agree (see above).");
  process.exit(1);
}

console.log(
  `description-sync: OK — long description (${long.length} chars) identical in glama.json, smithery.yaml and the runtime; ` +
  `short description (${short.length} of at most ${NPM_MAX} chars) identical in package.json.`,
);
