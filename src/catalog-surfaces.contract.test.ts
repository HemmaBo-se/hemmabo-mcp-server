/**
 * Catalog surfaces gate (CEO order 2026-10-01, package 5.0.0).
 *
 * npm, Glama, Smithery and the MCP Registry read these files, not the live
 * server. npm 4.0.9 shipped the 13-tool connector under the same version
 * number the live 6-tool server reported, and Glama mirrored a README that
 * still carried the struck class wording below. This gate holds every
 * catalog-read surface to the live contract: the exact count sentence, the
 * six tool names, the category law, and none of the struck phrases.
 *
 * server.json carries the count sentence and "Not an OTA." (exactly 100
 * characters): the MCP Registry caps description at 100, and the count
 * sentence (88) and the category law (71) do not fit together.
 *
 * The struck patterns cover keyword tags too: the hyphenated booking and
 * infrastructure tag is struck on package.json, glama.json, smithery.yaml and
 * .plugin/plugin.json (CEO order 2026-10-01, before the 5.0.0 release freezes
 * them); "federation" alone and the ACP/AP2 tags stay.
 *
 * package.json carries the short description instead of the count sentence
 * (ADR 0025): npm shows 255 characters, and the count sentence never fit there.
 *
 * Historical records (docs/adr/**, docs/operations/**) are out of scope: they
 * may say 13 and checkout in the past tense.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CATEGORY_LAW, SERVER_SHORT_DESCRIPTION } from "../lib/server-metadata.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function read(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, relPath), "utf8");
}

const COUNT_SENTENCE =
  "6 runtime tools: 2 HemmaBo tools, 2 host onboarding tools, and 2 VRP verification tools.";

const REGISTRY_DESCRIPTION =
  "Find vacation rentals that book direct on the host's own site, check dates, get a VRP-signed total.";

const SIX_TOOLS = [
  "hemmabo_search_properties",
  "hemmabo_check_availability",
  "vrp_verify_node",
  "vrp_get_verified_stay_offer",
  "hemmabo_check_host_readiness",
  "hemmabo_get_host_onboarding_link",
];

// The seven booking tools removed by ADR 0019 all carried this prefix.
const REMOVED_TOOL_PREFIX = /hemmabo_booking_/;

// Written as patterns so the struck wording itself never reappears in the repo.
const STRUCK: RegExp[] = [
  /infrastructure\s+and\s+federation/i,
  /federation\s+mcp\s+server/i,
  /booking[\s-]+infrastructure/i,
  /no\s+central\s+gatekeeper/i,
  /trust\s+layer/i,
  /\benforces\b/i,
  /no-gatekeeper\s+trust\s+path/i,
  /\b1[1345][ -](runtime\s+)?tools\b/i,
];

const SURFACES: Record<string, string> = {
  "README.md": read("README.md"),
  "llms.txt": read("llms.txt"),
  "package.json description": String(JSON.parse(read("package.json")).description),
  "glama.json": read("glama.json"),
  "smithery.yaml": read("smithery.yaml"),
  "project.faf": read("project.faf"),
  "server.json": read("server.json"),
  ".plugin/plugin.json": read(".plugin/plugin.json"),
};

// Surfaces that list the tools by name.
const TOOL_LISTS = ["README.md", "llms.txt", "glama.json", "project.faf"];

describe("catalog surfaces contract", () => {
  it("every catalog surface but server.json and package.json carries the exact count sentence", () => {
    for (const [name, text] of Object.entries(SURFACES)) {
      if (name === "package.json description") continue; // the exact short text, next test
      if (name === "server.json") continue; // guest-intent sentence, see below (CEO 2026-12-11)
      assert.ok(text.includes(COUNT_SENTENCE), `${name} must carry: ${COUNT_SENTENCE}`);
    }
  });

  it("package.json description is exactly the short description and reaches npm uncut", () => {
    const description = SURFACES["package.json description"];
    assert.equal(description, SERVER_SHORT_DESCRIPTION);
    assert.ok(description.length <= 255, `npm keeps 255 characters, got ${description.length}`);
  });

  it("every catalog surface but server.json carries the category law", () => {
    for (const [name, text] of Object.entries(SURFACES)) {
      if (name === "server.json") continue;
      assert.ok(text.includes(CATEGORY_LAW), `${name} must carry the category law`);
    }
  });

  // CEO order 2026-12-11 («bygg»): the registry blurb leads with what a guest's
  // agent is looking for, not with the tool count. The count sentence stays on
  // every other surface and in the runtime instructions.
  it("server.json description is the guest-intent sentence and fits the MCP Registry limit", () => {
    const description = String(JSON.parse(SURFACES["server.json"]).description);
    assert.equal(description, REGISTRY_DESCRIPTION);
    assert.ok(description.length <= 100, "MCP Registry caps description at 100 characters");
  });

  it("no struck phrase survives on a catalog surface", () => {
    for (const [name, text] of Object.entries(SURFACES)) {
      for (const pattern of STRUCK) {
        assert.doesNotMatch(text, pattern, `${name} must not carry ${pattern}`);
      }
    }
  });

  it("the tool lists name exactly the six tools and no removed booking tool", () => {
    for (const name of TOOL_LISTS) {
      const text = SURFACES[name];
      for (const tool of SIX_TOOLS) {
        assert.ok(text.includes(tool), `${name} must list ${tool}`);
      }
    }
    for (const [name, text] of Object.entries(SURFACES)) {
      assert.doesNotMatch(text, REMOVED_TOOL_PREFIX, `${name} must not name a hemmabo_booking_* tool`);
    }
    const glamaTools = (JSON.parse(SURFACES["glama.json"]).tools as Array<{ name: string }>).map((t) => t.name);
    assert.deepEqual([...glamaTools].sort(), [...SIX_TOOLS].sort());
    const fafTools = [...SURFACES["project.faf"].matchAll(/^\s+- name: "([^"]+)"$/gm)].map((m) => m[1]);
    assert.deepEqual([...fafTools].sort(), [...SIX_TOOLS].sort());
  });

  it("llms.txt says the agent never books, pays, cancels or changes a booking", () => {
    const llms = SURFACES["llms.txt"];
    assert.ok(
      llms.includes("The agent never books, pays, cancels or changes a booking."),
      "llms.txt must say the agent never books, pays, cancels or changes a booking",
    );
  });

  // ToolBench (scan 2026-09-23) classed the repo STDIO with 0 tools while the
  // package.json bin pointed at a stdio entry. The only start is
  // https://www.hemmabo.com/mcp; src/stdio.ts is Glama's Docker build entry.
  it("the package publishes no bin and no catalog surface lists stdio as a transport", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.bin, undefined, "package.json must not carry a bin");
    assert.ok(pkg.files.includes("!dist/src/stdio.js"), "the npm tarball must not ship dist/src/stdio.js");
    const lockRoot = JSON.parse(read("package-lock.json")).packages[""];
    assert.equal(lockRoot.bin, undefined, "package-lock.json root must not carry a bin");
    assert.deepEqual(
      (JSON.parse(SURFACES["server.json"]).remotes as Array<{ type: string; url: string }>).map((r) => [r.type, r.url]),
      [["streamable-http", "https://www.hemmabo.com/mcp"]],
    );
    assert.equal(JSON.parse(SURFACES["server.json"]).packages, undefined, "server.json must not list a package");
    assert.match(SURFACES["smithery.yaml"], /^httpTransport:\n  url: https:\/\/www\.hemmabo\.com\/mcp$/m);
    assert.doesNotMatch(SURFACES["smithery.yaml"], /^startCommand:/m, "smithery.yaml must not carry a startCommand");
    const fafTransport = SURFACES["project.faf"].match(/^\s+transport: "([^"]+)"$/m);
    assert.ok(fafTransport, "project.faf must carry stack.transport");
    assert.doesNotMatch(fafTransport[1], /stdio/i, "project.faf must not list stdio as a transport");
  });
});
