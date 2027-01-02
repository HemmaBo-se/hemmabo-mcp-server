// scripts/release-chain-measure.mjs run for real against simulated deliveries
// (src/fixtures/release-chain/deliveries.mjs). Every delivery states the right
// version. An independent review found 2027-01-02 that five tools on /mcp, two on
// /mcp/chatgpt and other ChatGPT text all passed on the version alone.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DELIVERIES = pathToFileURL(resolve(ROOT, "src/fixtures/release-chain/deliveries.mjs")).href;

type Row = { id: string; kind: string; ok: boolean | "unknown" | null; detail: string };

function measure(fault: string, args: string[] = []): Promise<{ code: number; rows: Record<string, Row>; report: string }> {
  const out = mkdtempSync(join(tmpdir(), "release-chain-"));
  return new Promise((done, fail) => {
    execFile(process.execPath, ["--import", DELIVERIES, "scripts/release-chain-measure.mjs", "--out", out, ...args],
      { cwd: ROOT, env: { ...process.env, DELIVERY_FAULT: fault } }, (error, _stdout, stderr) => {
        try {
          const rows = (JSON.parse(readFileSync(join(out, "report.json"), "utf8")) as { rows: Row[] }).rows.filter((row) => row.kind === "auto");
          done({ code: error ? Number(error.code) : 0, rows: Object.fromEntries(rows.map((row) => [row.id, row])), report: readFileSync(join(out, "report.md"), "utf8") });
        } catch {
          fail(new Error(stderr));
        }
      });
  });
}

const AUTO = ["source", "production", "production-chatgpt", "manifest", "manifest-site", "server-card", "npm", "registry"];

/** fault → the row that must turn red, and what it must say. */
const WRONG: [fault: string, row: string, says: RegExp][] = [
  ["five tools on /mcp", "production", /\/mcp has 5 tools, not 6; \/mcp lacks vrp_get_verified_stay_offer/],
  ["a seventh tool on /mcp", "production", /\/mcp also lists hemmabo_create_booking/],
  ["a renamed tool on /mcp", "production", /lacks hemmabo_check_availability.*also lists hemmabo_availability/],
  ["two tools on /mcp/chatgpt", "production-chatgpt", /\/mcp\/chatgpt has 2 tools, not 3/],
  ["the six tools on /mcp/chatgpt", "production-chatgpt", /\/mcp\/chatgpt has 6 tools, not 3/],
  ["other tool text on /mcp", "production", /hemmabo_search_properties: description differs/],
  ["other tool text on /mcp/chatgpt", "production-chatgpt", /vrp_verify_node: description differs/],
  ["other description on /mcp/chatgpt", "production-chatgpt", /\/mcp\/chatgpt description differs/],
  ["the /mcp instructions on /mcp/chatgpt", "production-chatgpt", /\/mcp\/chatgpt instructions differs/],
  ["no instructions on /mcp", "production", /\/mcp instructions is missing/],
  ["readOnlyHint true on the offer tool, /mcp", "production", /vrp_get_verified_stay_offer says readOnlyHint true, not false/],
  ["readOnlyHint true on the offer tool, /mcp/chatgpt", "production-chatgpt", /vrp_get_verified_stay_offer says readOnlyHint true, not false/],
  ["other tool text in mcp.json", "manifest", /different text for hemmabo_search_properties/],
  ["other description in /.well-known/mcp", "manifest-site", /description differs/],
  ["other instructions in the server card", "server-card", /card instructions differs/],
  ["a cut npm description", "npm", /npm description/],
  ["other description in the npm package", "npm", /description in the package differs/],
  ["another version in the npm package", "npm", /package\.json in the package says 0\.0\.1/],
  ["an old README in the npm package", "npm", /README in the package differs/],
  ["no manifest in the npm package", "npm", /mcp-manifest\.js is missing/],
  ["npm built from another commit", "npm", /built from bbbbbbb, the tag is aaaaaaa/],
  ["another endpoint in the MCP Registry", "registry", /remotes differs from server\.json/],
  ["other description in the MCP Registry", "registry", /description differs from server\.json/],
  ["the tag on a commit with another version", "source", /package\.json at the tag says 0\.0\.1/],
  ["no tag", "source", /no tag/],
];

describe("release chain measured against simulated deliveries", { concurrency: 4 }, () => {
  it("a complete and correct release is green on every automatic row", async () => {
    const { code, rows } = await measure("none");
    assert.deepEqual(Object.keys(rows), AUTO);
    for (const row of Object.values(rows)) assert.equal(row.ok, true, `${row.id}: ${row.detail}`);
    assert.equal(code, 0);
  });

  for (const [fault, id, says] of WRONG) {
    it(`red: ${fault}`, async () => {
      const { code, rows } = await measure(fault);
      assert.equal(rows[id].ok, false, rows[id].detail);
      assert.match(rows[id].detail, says);
      assert.equal(code, 1);
    });
  }

  it("what could not be read is not verified, and never green", async () => {
    for (const [fault, id] of [["no provenance", "npm"], ["GitHub does not answer", "source"], ["GitHub does not answer", "npm"], ["/mcp/chatgpt does not answer", "production-chatgpt"]]) {
      const { code, rows, report } = await measure(fault);
      assert.equal(rows[id].ok, "unknown", `${fault}: ${rows[id].detail}`);
      assert.match(rows[id].detail, /not verified: /);
      assert.match(report, /❓/);
      assert.equal(code, 1);
    }
  });

  it("another version than this checkout's gives no green row without a comparison", async () => {
    const { code, rows } = await measure("none", ["--version", "0.0.1"]);
    for (const id of AUTO) assert.notEqual(rows[id].ok, true, `${id}: ${rows[id].detail}`);
    assert.match(rows.manifest.detail, /not verified: this checkout is/);
    assert.equal(code, 1);
  });
});
