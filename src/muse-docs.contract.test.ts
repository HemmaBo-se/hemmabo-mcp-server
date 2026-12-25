/**
 * docs/connect/muse.md is the documentation Meta reviews the connector against. It must say what the
 * server does: the same tools, inputs, required fields, classes and error codes.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TOOLS } from "../api/mcp.js";
import { MUSE_BOOKING_TOOLS } from "../lib/muse-booking.js";
import { MUSE_TOOL_NAMES } from "../lib/muse-surface.js";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const doc = read("docs/connect/muse.md");
type Tool = {
  name: string;
  inputSchema: { properties?: Record<string, unknown>; required?: readonly string[] };
  annotations?: { readOnlyHint?: boolean };
};
const tools = [
  ...(TOOLS as unknown as Tool[]).filter((t) => MUSE_TOOL_NAMES.has(t.name)),
  ...(MUSE_BOOKING_TOOLS as unknown as Tool[]),
];

describe("docs/connect/muse.md says what /mcp/muse does", () => {
  it("documents exactly the tools the server has", () => {
    assert.equal(tools.length, 8);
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

  it("lists every error code the booking tools return", () => {
    const source = read("lib/muse-booking.ts") + read("lib/muse-review.ts");
    const codes = new Set([
      ...[...source.matchAll(/refuse\("([a-z_]+)"/g)].map((m) => m[1]),
      ...[...source.matchAll(/error: "([a-z]+_[a-z_]+)"/g)].map((m) => m[1]),
      "payment_token_wrong_seller", "payment_failed", "cancel_refused",
    ]);
    codes.delete("unknown_tool");
    assert.ok(codes.size > 20);
    for (const code of codes) assert.ok(doc.includes(`\`${code}\``), `${code} is not documented`);
  });

  it("holds no key", () => {
    assert.doesNotMatch(doc, /\b(sk|rk|whsec)_(test|live)?_?[A-Za-z0-9]{8,}/);
  });
});
