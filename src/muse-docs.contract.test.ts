/**
 * docs/connect/muse.md is the documentation Meta reviews the connector against. It must say what the
 * server does: the same tools, inputs, required fields, classes and error codes.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TOOLS } from "../api/mcp.js";
import { MUSE_TOOL_NAMES } from "../lib/muse-surface.js";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const doc = read("docs/connect/muse.md");
type Tool = {
  name: string;
  inputSchema: { properties?: Record<string, unknown>; required?: readonly string[] };
  annotations?: { readOnlyHint?: boolean };
};
const tools = (TOOLS as unknown as Tool[]).filter((t) => MUSE_TOOL_NAMES.has(t.name));

describe("docs/connect/muse.md says what /mcp/muse does", () => {
  it("documents exactly the tools the server has", () => {
    assert.equal(tools.length, 2);
    const headings = [...doc.matchAll(/^### `([a-z_]+)`$/gm)].map((m) => m[1]).sort();
    assert.deepEqual(headings, tools.map((t) => t.name).sort());
  });

  for (const tool of tools) {
    it(`${tool.name}: inputs, required fields and class match the code`, () => {
      const section = doc.split(`### \`${tool.name}\`\n`)[1]?.split(/^##/m)[0] ?? "";
      const input = section.match(/- \*\*Input:\*\*([\s\S]*?)\n- \*\*/)?.[1] ?? "";
      const fields = [...input.matchAll(/`([A-Za-z_]+)`(\*?)/g)];
      assert.deepEqual(fields.map((f) => f[1]).sort(), Object.keys(tool.inputSchema.properties ?? {}).sort());
      assert.deepEqual(fields.filter((f) => f[2]).map((f) => f[1]).sort(), [...(tool.inputSchema.required ?? [])].sort());
      const row = doc.match(new RegExp(`^\\| \`${tool.name}\` \\| ([^|]+) \\|`, "m"))?.[1] ?? "";
      assert.equal(row === "Read", tool.annotations?.readOnlyHint === true, `class «${row}» against readOnlyHint`);
    });
  }

  it("describes the public review flow and the limits of discovery", () => {
    assert.match(doc, /`host_url`/);
    assert.match(doc, /`minimum_guest_age`/);
    assert.match(doc, /`minimum_guest_age_applies_to` set to `person_booking`/);
    assert.match(doc, /`null`, which means the limit is unknown/);
    assert.match(doc, /calendar_sync_stale/);
    assert.match(doc, /calendar_sync_unverified/);
    assert.doesNotMatch(doc, /Bearer|review key|vrp_|hemmabo_book_stay|payment_token|offer_id/i);
  });

  it("holds no key", () => {
    assert.doesNotMatch(doc, /\b(sk|rk|whsec)_(test|live)?_?[A-Za-z0-9]{8,}/);
  });
});
