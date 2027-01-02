// Preloaded into scripts/release-chain-measure.mjs by src/release-chain-measure.contract.test.ts.
// Replaces fetch with a complete, correct release of this checkout, answered by the built server
// itself. DELIVERY_FAULT names one thing to break; the version number stays right unless the
// fault is the version. No network.
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { handleJsonRpc } from "../../../dist/api/mcp.js";
import manifestHandler from "../../../dist/api/mcp-manifest.js";
import cardHandler from "../../../dist/api/server-card.js";

const read = (path) => readFileSync(path, "utf8");
const pkg = JSON.parse(read("package.json"));
const COMMIT = "a".repeat(40);

async function ask(surface, method) {
  const answer = await handleJsonRpc({ jsonrpc: "2.0", id: 1, method, params: { protocolVersion: "2025-11-25" } }, { agent: "test", mcpEndpointUrl: "https://www.hemmabo.com/mcp", surface });
  return structuredClone(answer.result);
}
async function page(handler) {
  let body;
  await handler({ headers: { host: "www.hemmabo.com" } }, { setHeader() {}, json: (value) => { body = structuredClone(value); } });
  return body;
}
function tarball(files) {
  const blocks = [];
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text);
    const header = Buffer.alloc(512);
    header.write(`package/${name}`, 0);
    header.write(body.length.toString(8).padStart(11, "0"), 124);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

const live = {
  full: { init: await ask("full", "initialize"), tools: (await ask("full", "tools/list")).tools },
  chatgpt: { init: await ask("chatgpt", "initialize"), tools: (await ask("chatgpt", "tools/list")).tools },
  manifest: await page(manifestHandler),
  siteManifest: await page(manifestHandler),
  card: await page(cardHandler),
  npm: { description: pkg.description },
  files: { "package.json": JSON.stringify(pkg), "README.md": read("README.md"), "dist/api/mcp-manifest.js": read("dist/api/mcp-manifest.js") },
  provenance: COMMIT,
  registry: { ...JSON.parse(read("server.json")) },
  tag: { commit: COMMIT, package: pkg.version, server: pkg.version },
  down: [],
};

const tool = (surface, name) => live[surface].tools.find((candidate) => candidate.name === name);
const FAULTS = {
  none() {},
  "five tools on /mcp": () => live.full.tools.pop(),
  "a seventh tool on /mcp": () => live.full.tools.push({ ...live.full.tools[0], name: "hemmabo_create_booking" }),
  "a renamed tool on /mcp": () => { live.full.tools[1].name = "hemmabo_availability"; },
  "two tools on /mcp/chatgpt": () => live.chatgpt.tools.pop(),
  "the six tools on /mcp/chatgpt": () => { live.chatgpt.tools = live.full.tools; },
  "other tool text on /mcp": () => { tool("full", "hemmabo_search_properties").description += " Cheapest first."; },
  "other tool text on /mcp/chatgpt": () => { tool("chatgpt", "vrp_verify_node").description = "Checks a website."; },
  "other description on /mcp/chatgpt": () => { live.chatgpt.init.serverInfo.description = "Book stays in ChatGPT."; },
  "the /mcp instructions on /mcp/chatgpt": () => { live.chatgpt.init.instructions = live.full.init.instructions; },
  "no instructions on /mcp": () => { delete live.full.init.instructions; },
  "readOnlyHint true on the offer tool, /mcp": () => { tool("full", "vrp_get_verified_stay_offer").annotations.readOnlyHint = true; },
  "readOnlyHint true on the offer tool, /mcp/chatgpt": () => { tool("chatgpt", "vrp_get_verified_stay_offer").annotations.readOnlyHint = true; },
  "other tool text in mcp.json": () => { live.manifest.tools[0].description = "Returns live pricing."; },
  "other description in /.well-known/mcp": () => { live.siteManifest.description = "A signed stay offer."; },
  "other instructions in the server card": () => { live.card.instructions = "Old."; },
  "a cut npm description": () => { live.npm.description = live.manifest.description.slice(0, 255); },
  "other description in the npm package": () => { live.files["package.json"] = JSON.stringify({ ...pkg, description: "Old." }); },
  "another version in the npm package": () => { live.files["package.json"] = JSON.stringify({ ...pkg, version: "0.0.1" }); },
  "an old README in the npm package": () => { live.files["README.md"] = "# Old"; },
  "no manifest in the npm package": () => { delete live.files["dist/api/mcp-manifest.js"]; },
  "npm built from another commit": () => { live.provenance = "b".repeat(40); },
  "another endpoint in the MCP Registry": () => { live.registry.remotes = [{ type: "streamable-http", url: "https://example.com/mcp" }]; },
  "other description in the MCP Registry": () => { live.registry.description = "Old."; },
  "the tag on a commit with another version": () => { live.tag.package = "0.0.1"; },
  "no tag": () => { live.tag.commit = null; },
  // What cannot be read is not verified.
  "no provenance": () => { live.provenance = null; },
  "GitHub does not answer": () => live.down.push("api.github.com"),
  "/mcp/chatgpt does not answer": () => live.down.push("www.hemmabo.com/mcp/chatgpt"),
};
const fault = FAULTS[process.env.DELIVERY_FAULT ?? "none"];
if (!fault) throw new Error(`unknown fault ${process.env.DELIVERY_FAULT}`);
fault();

const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  const at = url.host + url.pathname;
  if (live.down.some((down) => at.startsWith(down))) return json({}, 503);
  if (at === "www.hemmabo.com/mcp" || at === "www.hemmabo.com/mcp/chatgpt") {
    const side = at.endsWith("chatgpt") ? live.chatgpt : live.full;
    return json({ jsonrpc: "2.0", id: 1, result: JSON.parse(init.body).method === "initialize" ? side.init : { tools: side.tools } });
  }
  if (at === "www.hemmabo.com/.well-known/mcp.json") return json(live.manifest);
  if (at === "www.hemmabo.com/.well-known/mcp") return json(live.siteManifest);
  if (at === "www.hemmabo.com/.well-known/mcp/server-card.json") return json(live.card);
  if (at === "registry.npmjs.org/hemmabo-mcp-server") {
    return json({
      "dist-tags": { latest: pkg.version },
      time: { [pkg.version]: "2027-01-02T00:00:00.000Z" },
      versions: { [pkg.version]: { ...live.npm, dist: { tarball: "https://registry.npmjs.org/package.tgz" } } },
    });
  }
  if (at === "registry.npmjs.org/package.tgz") return new Response(tarball(live.files));
  if (at.startsWith("registry.npmjs.org/-/npm/v1/attestations/")) {
    if (!live.provenance) return json({}, 404);
    const statement = { predicate: { buildDefinition: { resolvedDependencies: [{ digest: { gitCommit: live.provenance } }] } } };
    return json({ attestations: [{ predicateType: "https://slsa.dev/provenance/v1", bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString("base64") } } }] });
  }
  if (url.host === "registry.modelcontextprotocol.io") {
    return json({ servers: [{ server: live.registry, _meta: { "io.modelcontextprotocol.registry/official": { status: "active" } } }] });
  }
  if (url.host === "api.github.com") {
    if (url.pathname.includes("/commits/")) return live.tag.commit ? json({ sha: live.tag.commit }) : json({}, 404);
    return json({ version: url.pathname.endsWith("package.json") ? live.tag.package : live.tag.server });
  }
  return new Response("", { status: 404 }); // the catalog pages are not under test here
};
