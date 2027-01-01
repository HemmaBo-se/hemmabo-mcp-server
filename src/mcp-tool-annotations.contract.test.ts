import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { TOOLS } from "../api/mcp.js";

type Expected = { readOnlyHint: boolean; openWorldHint: boolean; destructiveHint: boolean; idempotentHint?: boolean };

const EXPECTED: Record<string, Expected> = {
  "hemmabo_search_properties":   { readOnlyHint: true,  openWorldHint: false, destructiveHint: false },
  "hemmabo_check_availability": { readOnlyHint: true,  openWorldHint: false, destructiveHint: false },
  "hemmabo_check_host_readiness": { readOnlyHint: true,  openWorldHint: false, destructiveHint: false },
  "hemmabo_get_host_onboarding_link": { readOnlyHint: true,  openWorldHint: false, destructiveHint: false },
  "vrp_verify_node": { readOnlyHint: true,  openWorldHint: true,  destructiveHint: false },
  // Not read-only since hemmabo-smart-stays #4039: the host node may store the
  // signed price until valid_until, and its checkout charges it. Additive, and
  // each call is a new offer with a new offer_id, so not idempotent.
  "vrp_get_verified_stay_offer":     { readOnlyHint: false, openWorldHint: true,  destructiveHint: false, idempotentHint: false },
};

describe("mcp tool annotations contract", () => {
  it("exposes exactly the 6 expected tools", () => {
    const actualNames = TOOLS.map((t) => t.name).sort();
    const expectedNames = Object.keys(EXPECTED).sort();
    assert.deepEqual(
      actualNames,
      expectedNames,
      "TOOLS array must contain exactly the 2 HemmaBo tools plus 2 host onboarding tools plus 2 VRP tools."
    );
  });

  for (const [toolName, expected] of Object.entries(EXPECTED)) {
    it(`${toolName} has the locked annotation triplet`, () => {
      const tool = TOOLS.find((t) => t.name === toolName);
      assert.ok(tool, `tool '${toolName}' must exist in TOOLS`);
      const a = tool.annotations as { readOnlyHint?: boolean; openWorldHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean } | undefined;
      assert.ok(a, `tool '${toolName}' must have an annotations block`);
      assert.equal(a.readOnlyHint, expected.readOnlyHint, `${toolName}.readOnlyHint drifted`);
      assert.equal(a.openWorldHint, expected.openWorldHint, `${toolName}.openWorldHint drifted`);
      assert.equal(a.destructiveHint, expected.destructiveHint, `${toolName}.destructiveHint drifted`);
      // 2025-11-25 schema: idempotentHint "is meaningful only when readOnlyHint == false".
      // On a read-only tool it stays out (7.0.4). On a tool that is not
      // read-only it is stated explicitly, never left to the default.
      if (expected.readOnlyHint) {
        assert.equal("idempotentHint" in a, false, `${toolName}: idempotentHint is meaningless on a read-only tool`);
      } else {
        assert.equal(typeof a.idempotentHint, "boolean", `${toolName}: idempotentHint must be stated on a tool that is not read-only`);
        assert.equal(a.idempotentHint, expected.idempotentHint, `${toolName}.idempotentHint drifted`);
      }
    });
  }

  // MCP 2025-06-18 moved the display name to a top-level Tool.title; the
  // Anthropic directory portal flags tools without it ("missing titles").
  // Both locations carry the same string, sourced from annotations.title.
  for (const toolName of Object.keys(EXPECTED)) {
    it(`${toolName} carries a top-level title equal to annotations.title`, () => {
      const tool = TOOLS.find((t) => t.name === toolName) as { title?: unknown; annotations?: { title?: unknown } } | undefined;
      assert.ok(tool, `tool '${toolName}' must exist in TOOLS`);
      assert.equal(typeof tool.title, "string", `${toolName}: top-level title must be a string`);
      assert.ok((tool.title as string).trim().length > 0, `${toolName}: top-level title must not be empty`);
      assert.equal(tool.title, tool.annotations?.title, `${toolName}: title must equal annotations.title (same string, no new name)`);
    });
  }
});
