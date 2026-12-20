/**
 * The private host tools stay private: no public surface lists or runs them,
 * no route serves them, and the local test identity never ships.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CHATGPT_TOOL_NAMES, handleJsonRpc } from "../api/mcp.js";
import { MUSE_TOOL_NAMES } from "../lib/muse-surface.js";
import { noVerifiedHostIdentity } from "../lib/host-private/server.js";
import { HOST_PRIVATE_TOOL_NAMES } from "../lib/host-private/tools.js";

const ROOT = join(import.meta.dirname, "..");
const CTX = { agent: "test", mcpEndpointUrl: "https://example.test/mcp" };

// The public tool lists on origin/main 7d143da (measured in production 2026-12-19
// only for main's deployment, not the lists themselves: the session's network
// refuses www.hemmabo.com). Pinned here so this change cannot move them.
const PUBLIC_LISTS = {
  full: ["hemmabo_check_availability", "hemmabo_check_host_readiness", "hemmabo_get_host_onboarding_link", "hemmabo_search_properties", "vrp_get_verified_stay_offer", "vrp_verify_node"],
  chatgpt: [...CHATGPT_TOOL_NAMES].sort(),
  muse: [...MUSE_TOOL_NAMES].sort(),
} as const;

function files(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const rel = join(dir, e.name);
    if (e.isDirectory()) files(rel, out);
    else if (/\.(ts|mjs|js|json)$/.test(e.name)) out.push(rel);
  }
  return out;
}

describe("private host tools: isolation", () => {
  for (const surface of ["full", "chatgpt", "muse"] as const) {
    it(`/mcp ${surface}: tools/list unchanged and without the host tools`, async () => {
      const res = (await handleJsonRpc({ jsonrpc: "2.0", method: "tools/list", id: 1 }, { ...CTX, surface })) as { result: { tools: { name: string }[] } };
      const names = res.result.tools.map((t) => t.name).sort();
      if (surface !== "muse") assert.deepEqual(names, PUBLIC_LISTS[surface]);
      for (const n of HOST_PRIVATE_TOOL_NAMES) assert.ok(!names.includes(n), `${surface} lists ${n}`);
    });

    it(`/mcp ${surface}: calling a host tool does not run it`, async () => {
      for (const name of HOST_PRIVATE_TOOL_NAMES) {
        const res = (await handleJsonRpc(
          { jsonrpc: "2.0", method: "tools/call", id: 2, params: { name, arguments: { from: "2027-02-01", to: "2027-03-01" } } },
          { ...CTX, surface },
        )) as Record<string, any>;
        const body = JSON.stringify(res);
        assert.ok(res.error || res.result?.isError, `${surface} ran ${name}: ${body}`);
        assert.ok(!body.includes("needs_clarification") && !body.includes("\"kind\""), body);
      }
    });
  }

  it("no deployed function, rewrite or public module imports the private entry point", () => {
    const shipped = [...files("api"), ...files("lib").filter((f) => !f.startsWith(join("lib", "host-private")))];
    for (const f of shipped) {
      const src = readFileSync(join(ROOT, f), "utf8");
      assert.ok(!/host-private/.test(src), `${f} mentions host-private`);
    }
    const vercel = readFileSync(join(ROOT, "vercel.json"), "utf8");
    assert.ok(!/host-private|host_knocks|host_stay/.test(vercel));
  });

  it("the local test identity is used only by tests and does not ship in the npm package", () => {
    for (const f of [...files("api"), ...files("lib"), ...files("scripts")]) {
      assert.ok(!readFileSync(join(ROOT, f), "utf8").includes("host-private-fixture"), `${f} imports the fixture`);
    }
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { files: string[] };
    assert.ok(pkg.files.includes("!dist/src/host-private-fixture.js"));
    // The private entry point itself is not in the npm package either: the package's contents stay as on main.
    assert.ok(pkg.files.includes("!dist/lib/host-private/**"));
  });

  it("the shipped identity resolver lets nobody in", async () => {
    assert.equal(await noVerifiedHostIdentity({ headers: { authorization: "Bearer anything" } } as never), null);
  });

  it("no catalog or manifest names the host tools", () => {
    for (const f of ["server.json", "glama.json", "glama-connector.json", "smithery.yaml", "llms.txt", "README.md", "package.json"]) {
      const src = readFileSync(join(ROOT, f), "utf8");
      for (const n of HOST_PRIVATE_TOOL_NAMES) assert.ok(!src.includes(n), `${f} names ${n}`);
    }
  });
});
