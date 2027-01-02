/**
 * Publishing content gate (CEO order 2027-01-02, ADR 0025).
 *
 * The texts a user, an AI client and a directory read must give the same
 * answers: what HemmaBo is, what MCP access costs, and where the guest books.
 * Found 2027-01-02: a submission kit calling 13 tools canonical, agent
 * instructions and ADR 0019 calling all six tools read-only, and no text
 * saying the tools are free. This gate holds the active texts to the facts and
 * the historical ones to their banner.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SERVER_DESCRIPTION, SERVER_INSTRUCTIONS, SERVER_SHORT_DESCRIPTION } from "../lib/server-metadata.js";
import { TOOL_SPECS } from "../lib/tool-definitions.js";
import { ANON_TOOLS, PROMPTS } from "../api/mcp.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8");
const flat = (text: string) => text.replace(/^>\s?/gm, "").replace(/\*\*/g, "").replace(/\s+/g, " ");

const COPY = "docs/operations/DIRECTORY-COPY.md";
const GUIDES = "docs/connect/agent-guides.md";

/** Texts that describe the connector as it is today. */
const ACTIVE = [
  "README.md",
  "llms.txt",
  "project.faf",
  "glama.json",
  "smithery.yaml",
  ".plugin/plugin.json",
  ".github/agents/hemmabo-federation.agent.md",
  ".github/workflows/npm-deprecate.yml",
  "docs/connect/gemini-enterprise.md",
  "submission/README.md",
  COPY,
  GUIDES,
];

/** Dated records: kept as they were, with a banner that links to the current text. */
const SUPERSEDED = ["docs/operations/2026-07-13-directory-submission-kit.md", "submission/anthropic/README.md"];

const ALL_READ_ONLY = [
  /\bsix (?:public )?(?:read-only|reading) tools/i,
  /\ball (?:six|of them)(?: tools)?(?: are)? (?:only read|read[- ]only)/i,
  /tools are (?:public(?: and|,) )?read-only/i,
  /HemmaBo's read-only tools/i,
];

describe("publishing content contract", () => {
  it("the tools are what the texts say: six anonymous, five that only read", () => {
    assert.equal(TOOL_SPECS.length, 6);
    for (const tool of TOOL_SPECS) assert.ok(ANON_TOOLS.has(tool.name), `${tool.name} must be anonymous`);
    const writes = TOOL_SPECS.filter((tool) => tool.annotations?.readOnlyHint !== true).map((tool) => tool.name);
    assert.deepEqual(writes, ["vrp_get_verified_stay_offer"]);
  });

  it("no active text calls all six tools read-only", () => {
    for (const path of ACTIVE) {
      for (const pattern of ALL_READ_ONLY) assert.doesNotMatch(flat(read(path)), pattern, `${path} must not say ${pattern}`);
    }
    for (const pattern of ALL_READ_ONLY) assert.doesNotMatch(SERVER_INSTRUCTIONS, pattern);
  });

  it("the README opening says what a guest can do, what access costs and where the guest books", () => {
    const readme = read("README.md");
    const opening = flat(readme.slice(0, readme.indexOf("## Try it with")));
    for (const fact of [
      /without knowing its name or website/i,
      /no HemmaBo account, no API key/i,
      /rate limits apply/i,
      /the guest books there and pays the host, who is the Merchant of Record/i,
      /never passes through HemmaBo/i,
      /0% booking commission/i,
      /separate subscription/i,
      /global vacation rental software for hosts/i,
      /travel dates and the number of guests/i,
      /does not search every vacation rental on the web/i,
      /a search result is not a verified total/i,
      /store the quoted price until the offer expires/i,
      /create no booking, reserve no dates and take no payment/i,
      /\/mcp\/chatgpt`, with three of the six tools/i,
      /run your own instance/i,
    ]) {
      assert.match(opening, fact);
    }
    assert.match(readme, /Vacation Rental Protocol/);
    assert.match(readme, /created by HemmaBo's founder & CEO, Rouiada Abbas/);
  });

  it("llms.txt and the instructions carry access, cost and the limits of search", () => {
    for (const text of [flat(read("llms.txt")), flat(SERVER_INSTRUCTIONS)]) {
      for (const fact of [/free to call, without a HemmaBo account or API key/i, /rate limits apply/i, /separate subscription/i, /a guest count/i, /not every (?:home|vacation rental) on the web/i, /not a verified total/i]) {
        assert.match(text, fact);
      }
    }
  });

  it("the directory copy quotes the constants word for word", () => {
    const copy = flat(read(COPY));
    for (const text of [SERVER_SHORT_DESCRIPTION, SERVER_DESCRIPTION, String(JSON.parse(read("server.json")).description)]) {
      assert.ok(copy.includes(text), `${COPY} must quote: ${text.slice(0, 60)}…`);
    }
  });

  it("a superseded record says so at the top and links to the current copy", () => {
    for (const path of SUPERSEDED) {
      const top = read(path).split("\n").slice(0, 10).join("\n");
      assert.match(top, /SUPERSEDED \d{4}-\d{2}-\d{2}/, `${path} must open with the banner`);
      assert.match(top, /DIRECTORY-COPY\.md\)/, `${path} must link to ${COPY}`);
    }
    assert.match(flat(read("docs/adr/0019-platform-connector-catalog-and-verifier.md")), /Amendment 2027-01-02: five read, one may store a price/);
  });

  it("the agent guides name the prompts that exist and promise no automatic skill", () => {
    const guides = read(GUIDES);
    for (const prompt of PROMPTS) assert.ok(guides.includes(`\`${prompt.name}\``), `${GUIDES} must name ${prompt.name}`);
    assert.match(guides, /Connecting the MCP server does not install a skill\./);
    for (const rule of [/same check-in, check-out and guest count/, /match the signed payload/, /fresh and not expired/, /price exact/, /direct booking URL/, /at most 60 seconds ahead/, /at most 900 seconds/, /Choose one of them/, /A failed check is not a no/, /`not_available`/, /`availability_unknown`/, /`price_not_exact`/, /for the whole stay/, /`price\.minor_unit`/, /A link from search is only the host's website/]) {
      assert.match(guides, rule);
    }
  });

  it("running your own server lists every key the code requires, and the hosted endpoint needs none", () => {
    const readme = read("README.md");
    const setup = readme.slice(readme.indexOf("## Setup for your own server instance"), readme.indexOf("Optional environment variables:"));
    const required = [...new Set([...read("api/mcp.ts").matchAll(/Missing (SUPABASE_\w+) or (SUPABASE_\w+)/g)].flatMap((m) => [m[1], m[2]]))];
    assert.deepEqual(required.sort(), ["SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_URL"]);
    for (const name of required) assert.ok(setup.includes(`- \`${name}\``), `README must require ${name}`);
    assert.match(flat(setup), /hosted endpoint instead: it needs no Supabase details and no keys/);
  });

  it("the OpenAI text keeps the JSON, the ZIP, the scan and the app card apart, and uploads nothing", () => {
    const text = flat(read("submission/README.md"));
    assert.doesNotMatch(text, /Upload \[chatgpt-app-submission\.json\]|drag into the upload area|in the uploaded ZIP/);
    for (const fact of [/It is never uploaded/, /The new package is not filled in yet/, /A scan is a copy from that moment/, /The earlier approved app/, /without the CEO's own order/]) assert.match(text, fact);
  });

  it("no instruction calls a search link the booking link", () => {
    for (const text of [SERVER_INSTRUCTIONS, read("llms.txt")]) assert.doesNotMatch(flat(text), /After search, return each matching host domain and that host's direct booking URL/);
    assert.match(SERVER_INSTRUCTIONS, /the guest's booking link is the signed direct_booking_url from vrp_get_verified_stay_offer for the same dates and guest count/);
  });

  it("every relative link in the active and superseded documents resolves", () => {
    for (const path of [...ACTIVE, ...SUPERSEDED, "docs/adr/0025-short-description-first.md"].filter((p) => p.endsWith(".md"))) {
      for (const [, target] of read(path).matchAll(/\]\((?!https?:|mailto:|#)([^)#\s]+)(?:#[^)]*)?\)/g)) {
        assert.ok(existsSync(resolve(ROOT, dirname(path), target)), `${path} links to ${target}, which does not exist`);
      }
    }
  });
});
