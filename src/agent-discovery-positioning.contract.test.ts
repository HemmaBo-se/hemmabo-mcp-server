import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CATEGORY_LAW,
  CATEGORY_USE_WHEN,
  SERVER_DESCRIPTION,
  SERVER_INSTRUCTIONS,
  SERVER_SHORT_DESCRIPTION,
} from "../lib/server-metadata.js";
import manifestHandler from "../api/mcp-manifest.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function read(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, relPath), "utf8");
}

function lower(value: string): string {
  return value.toLowerCase();
}

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n/g, "\n");
}

function extractProjectFafSection(content: string, sectionName: string): string {
  const normalized = normalizeNewlines(content);
  const start = normalized.indexOf(`${sectionName}:\n`);
  assert.notEqual(start, -1, `project.faf must include ${sectionName}`);

  const afterStart = start + sectionName.length + 2;
  const nextTopLevelSection = normalized.slice(afterStart).match(/\n[a-z_]+:\n/);
  const end = nextTopLevelSection
    ? afterStart + nextTopLevelSection.index!
    : normalized.length;

  return normalized.slice(afterStart, end);
}

function jsonKeywords(relPath: string): string[] {
  const parsed = JSON.parse(read(relPath)) as { keywords?: unknown };
  assert.ok(Array.isArray(parsed.keywords), `${relPath} must define keywords`);
  return parsed.keywords.map((keyword) => String(keyword).toLowerCase());
}

function smitheryKeywords(): string[] {
  const source = normalizeNewlines(read("smithery.yaml"));
  const match = source.match(/\nkeywords:\n(?<block>(?:\s+-\s+.+\n)+)/);
  assert.ok(match?.groups?.block, "smithery.yaml must define keywords");

  return match.groups.block
    .trim()
    .split("\n")
    .map((line) => line.replace(/^\s+-\s+/, "").trim().toLowerCase());
}

const TEXT_SURFACES: Record<string, string> = {
  "README.md": read("README.md"),
  "llms.txt": read("llms.txt"),
  "project.faf": read("project.faf"),
  "lib/server-metadata.ts": `${SERVER_DESCRIPTION}\n${SERVER_INSTRUCTIONS}`,
  "glama.json description": JSON.parse(read("glama.json")).description,
  "package.json description": JSON.parse(read("package.json")).description,
  "smithery.yaml": read("smithery.yaml"),
};

// The class sentence ("infrastructure ... for host-owned vacation rental
// websites"), the old use-when ("host-domain verified stay offer") and the
// website-builder negation are replaced by the category law (CEO lock
// 2026-09-28); src/category-law.contract.test.ts holds those surfaces.
const REQUIRED_POSITIONING: Array<string | string[]> = [
  "host nodes own booking lifecycles",
  "stripe owns payment facts",
  "not an ota",
  "not a marketplace",
  "6 runtime tools: 2 hemmabo tools, 2 host onboarding tools, and 2 vrp verification tools.",
  "host onboarding",
  "host-domain signed verified stay offers",
];

describe("agent discovery positioning contract", () => {
  // package.json holds the short description, byte for byte (ADR 0025). It
  // stays in TEXT_SURFACES for the banned wording below.
  it("package.json says what it is, what access costs and where the guest books", () => {
    const text = TEXT_SURFACES["package.json description"];
    assert.equal(text, SERVER_SHORT_DESCRIPTION);
    for (const phrase of [CATEGORY_LAW, "Free MCP tools", "without an account or API key", "books and pays on the host's own website", "separate subscription"]) {
      assert.ok(text.includes(phrase), `package.json description must say: ${phrase}`);
    }
  });

  for (const [name, content] of Object.entries(TEXT_SURFACES)) {
    if (name === "package.json description") continue;
    it(`${name} keeps HemmaBo's agent-facing role clear`, () => {
      const text = lower(content);
      for (const phrase of REQUIRED_POSITIONING) {
        const alternatives = Array.isArray(phrase) ? phrase : [phrase];
        assert.ok(
          alternatives.some((candidate) => text.includes(candidate)),
          `${name} must include positioning phrase: ${alternatives.join(" | ")}`,
        );
      }
    });
  }

  it("server.json description fits the MCP Registry 100-char cap and leads with the guest's search", () => {
    // The MCP Registry rejects server.json descriptions longer than 100 chars
    // (HTTP 422 expected length <= 100). The full positioning still lives on
    // every other surface above and in the runtime manifest below. Since 7.1.8
    // (CEO order 2026-12-11) the registry blurb says what a guest's agent is
    // looking for: vacation rentals that book direct on the host's own site,
    // dates, and a VRP-signed total. It never ranks, compares or names an OTA.
    const description = JSON.parse(read("server.json")).description as string;
    assert.ok(
      description.length <= 100,
      `server.json description must be <= 100 chars for the MCP Registry (got ${description.length})`,
    );
    const text = lower(description);
    for (const phrase of ["vacation rental", "host's own", "check dates", "vrp"]) {
      assert.ok(text.includes(phrase), `server.json description must carry: ${phrase}`);
    }
    for (const banned of ["cheap", "best", "top ", "compare", "rank", "airbnb", "booking.com", "vrbo", "expedia"]) {
      assert.ok(!text.includes(banned), `server.json description must not carry: ${banned}`);
    }
  });

  it("README and llms.txt tell agents when an offer may be quoted as official", () => {
    for (const file of ["README.md", "llms.txt"]) {
      const text = lower(read(file));
      assert.ok(text.includes("safe-to-quote"), `${file} must mention safe-to-quote verification`);
      assert.ok(text.includes("fresh"), `${file} must mention freshness`);
      assert.ok(text.includes("signed"), `${file} must mention signatures`);
    }
  });

  it("runtime manifest exposes host-node and Stripe ownership boundaries", async () => {
    const captured: Record<string, unknown> = {};
    const fakeRes = {
      setHeader: () => {},
      json: (body: Record<string, unknown>) => Object.assign(captured, body),
    };

    await manifestHandler({} as never, fakeRes as never);

    const description = lower(String(captured.description ?? ""));
    for (const phrase of REQUIRED_POSITIONING) {
      const alternatives = Array.isArray(phrase) ? phrase : [phrase];
      assert.ok(
        alternatives.some((candidate) => description.includes(candidate)),
        `runtime manifest description must include: ${alternatives.join(" | ")}`,
      );
    }

    const trust = captured.trust as Record<string, unknown>;
    assert.equal("payment" in trust, false, "the connector moves no money: no trust.payment (matches the www mirror)");
    assert.equal(trust.commission, "0%");
    assert.equal(trust.data_ownership, "host");
    assert.equal(trust.booking_lifecycle_owner, "host node");
    assert.equal(trust.payment_facts_owner, "Stripe");
    assert.equal("hemmabo_role" in trust, false, "trust.hemmabo_role is struck (category-law REMOVED list)");
    assert.equal(trust.vrp, "host-domain signed verified stay offers");
  });

  it("does not revive broad hotel/OTA positioning in project metadata", () => {
    const rawProject = normalizeNewlines(read("project.faf"));
    const project = lower(rawProject);
    const rawDoNotUseWhen = extractProjectFafSection(rawProject, "do_not_use_when");
    const doNotUseWhen = lower(rawDoNotUseWhen);
    const projectWithoutDoNotUseWhen = lower(rawProject.replace(rawDoNotUseWhen, ""));

    assert.equal(project.includes("mirai for hotels"), false);
    assert.equal(project.includes("hotel search engine"), false);
    assert.equal(doNotUseWhen.includes("marketplace with many providers"), true);
    assert.equal(projectWithoutDoNotUseWhen.includes("marketplace with many providers"), false);
  });

  it("2026-07-26 fix: agent-facing positioning copy no longer says 'own domain'", () => {
    // CEO-locked: "domain" is unexplained jargon in positioning/marketing
    // copy. lib/server-metadata.ts's SERVER_INSTRUCTIONS in particular is
    // read by EVERY agent conversation through this MCP server — a likely
    // contributor to "domain" leaking into ChatGPT's own guest-facing
    // replies across three separate recordings today. "host-domain X" (the
    // VRP protocol's own compound term, e.g. "host-domain verified stay
    // offer" — a REQUIRED_POSITIONING phrase above) is a different,
    // intentionally-unchanged usage; this only targets "own domain"/
    // "own-domain X" as a positioning phrase.
    const smitheryDescription = read("smithery.yaml").match(/^description:\s*"([^"]*)"/m);
    assert.ok(smitheryDescription, "smithery.yaml must have a description line");
    const marketingSurfaces: Record<string, string> = {
      ...TEXT_SURFACES,
      "smithery.yaml description": smitheryDescription![1],
    };
    // CEO lock 2026-09-28: the category law and its use-when say "the host's
    // own domain" verbatim. Only those two locked strings are exempt; any
    // other "own domain" positioning phrase still fails.
    const withoutLockedLaw = (text: string): string =>
      text.replaceAll(CATEGORY_LAW, "").replaceAll(CATEGORY_USE_WHEN, "");
    for (const [name, content] of Object.entries(marketingSurfaces)) {
      if (name === "smithery.yaml") continue; // superseded by the description-only check above (the file's keyword list still carries an "own-domain" tag, a separate discoverability concern)
      assert.doesNotMatch(withoutLockedLaw(content), /own[- ]domain/i, `${name} must not use "own domain"/"own-domain X" positioning language`);
    }
  });

  it("registry keywords do not use OTA or vendor-alternative positioning", () => {
    const keywordSurfaces: Record<string, string[]> = {
      "package.json": jsonKeywords("package.json"),
      "glama.json": jsonKeywords("glama.json"),
      "smithery.yaml": smitheryKeywords(),
    };

    const forbiddenFragments = [
      "airbnb",
      "booking.com",
      "bookingcom",
      "lodgify",
      "wix",
      "ota",
      "marketplace",
    ];

    for (const [surface, keywords] of Object.entries(keywordSurfaces)) {
      for (const keyword of keywords) {
        for (const fragment of forbiddenFragments) {
          assert.equal(
            keyword.includes(fragment),
            false,
            `${surface} keyword "${keyword}" must not position HemmaBo as ${fragment}`,
          );
        }
      }
    }
  });
});
