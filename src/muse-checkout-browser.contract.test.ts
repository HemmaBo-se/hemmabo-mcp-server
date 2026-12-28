import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { it } from "node:test";

// Linux Actions runners have Chrome preinstalled. For a local run use
// node scripts/muse-checkout-browser.mjs on Linux after npm ci.
it("guest consent in Chrome with touch and mouse", {
  skip: process.env.GITHUB_ACTIONS !== "true" || process.platform !== "linux"
    ? "Browser integration runs on Linux GitHub Actions runners" : false,
  timeout: 110_000,
}, () => {
  const result = spawnSync(process.execPath, ["scripts/muse-checkout-browser.mjs"], {
    encoding: "utf8", timeout: 95_000, env: { PATH: process.env.PATH, TZ: "UTC" },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr.slice(0, 1000));
  const expected = ["unchecked", "approve", "decline"].flatMap(choice => [
    "PASS private test checkout 320x680 touch " + choice,
    "PASS private test checkout 1366x800 mouse " + choice,
  ]);
  assert.deepEqual(result.stdout.trim().split("\n"), expected);
  console.log(result.stdout.trim());
});
