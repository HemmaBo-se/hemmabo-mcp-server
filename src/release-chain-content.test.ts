// scripts/release-chain-content.mjs: a version row is green only when the text
// is right too. The cases are the ones found at 7.1.9 on 2027-01-02: npm showed
// 255 of 834 characters, and the package and the live manifest described
// search differently under one version number.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { SERVER_DESCRIPTION, SERVER_SHORT_DESCRIPTION } from "../lib/server-metadata.js";
import manifestHandler from "../api/mcp-manifest.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8");

type Summaries = Record<string, string>;
const content = (await import(resolve(ROOT, "scripts/release-chain-content.mjs"))) as {
  constant(source: string, name: string): string;
  manifestSummaries(source: string): Summaries;
  servedSummaries(manifest: unknown): Summaries;
  sameText(label: string, shown: unknown, expected: string): string[];
  shortField(label: string, text: string): string[];
  sameSummaries(label: string, a: Summaries, b: Summaries): string[];
  tarballFiles(buffer: Buffer, names: string[]): Record<string, string>;
};

function tar(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text);
    const header = Buffer.alloc(512);
    header.write(`package/${name}`, 0);
    header.write(body.length.toString(8).padStart(11, "0"), 124);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

describe("release chain content", () => {
  it("reads the same constants and summaries the server serves", async () => {
    const source = read("lib/server-metadata.ts");
    assert.equal(content.constant(source, "SERVER_DESCRIPTION"), SERVER_DESCRIPTION);
    assert.equal(content.constant(source, "SERVER_SHORT_DESCRIPTION"), SERVER_SHORT_DESCRIPTION);
    const served: Record<string, unknown> = {};
    await manifestHandler({} as never, { setHeader: () => {}, json: (body: object) => Object.assign(served, body) } as never);
    const summaries = content.manifestSummaries(read("api/mcp-manifest.ts"));
    assert.equal(Object.keys(summaries).length, 6);
    assert.deepEqual(summaries, content.servedSummaries(served));
  });

  it("names a cut description as cut, another text as different, none as missing", () => {
    assert.deepEqual(content.sameText("npm description", SERVER_DESCRIPTION, SERVER_DESCRIPTION), []);
    assert.deepEqual(content.sameText("npm description", SERVER_DESCRIPTION.slice(0, 255), SERVER_DESCRIPTION), [
      `npm description is cut at 255 of ${SERVER_DESCRIPTION.length} characters`,
    ]);
    assert.deepEqual(content.sameText("npm description", "Something else.", SERVER_DESCRIPTION), ["npm description differs from the repo"]);
    assert.deepEqual(content.sameText("npm description", undefined, SERVER_DESCRIPTION), ["npm description is missing"]);
  });

  it("refuses a short field npm would cut, or half a sentence", () => {
    assert.deepEqual(content.shortField("d", SERVER_SHORT_DESCRIPTION), []);
    assert.equal(content.shortField("d", SERVER_DESCRIPTION).length, 1);
    assert.equal(content.shortField("d", "Returns an Ed25519-signed offer (VRP)").length, 1);
  });

  it("finds a tool described differently in the package and live", () => {
    const a = { search: "Returns live availability and pricing.", verify: "Same." };
    const b = { search: "Search finds available homes.", verify: "Same." };
    assert.deepEqual(content.sameSummaries("tools", a, a), []);
    assert.deepEqual(content.sameSummaries("tools", a, b), ["tools: different text for search"]);
    assert.deepEqual(content.sameSummaries("tools", a, { search: a.search }), ["tools: different text for verify"]);
    assert.deepEqual(content.sameSummaries("tools", {}, {}), ["tools: no tool summaries"]);
  });

  it("reads named files out of an npm tarball", () => {
    const long = "å".repeat(600);
    const files = content.tarballFiles(tar({ "a.txt": "one", "README.md": long, "b.txt": "" }), ["README.md", "b.txt", "absent"]);
    assert.deepEqual(files, { "README.md": long, "b.txt": "" });
  });
});
