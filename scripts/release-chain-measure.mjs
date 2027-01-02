#!/usr/bin/env node
/**
 * release-chain-measure.mjs — measure every catalog surface at one version.
 *
 * A version change is done when it is released, and a release is done when
 * every surface that agents and directories read carries it (AGENTS.md,
 * «A version change is done when it is released»). npm and the MCP Registry
 * follow the GitHub release by workflow; Glama, Smithery, mcp.so, Docker Hub,
 * the GitHub MCP Registry and the OpenAI app each have their own path, and
 * the chain has stopped at one of them more than once. This script reads
 * every surface live and says which rows are at the version, which are not,
 * and what to do about each one. .github/workflows/release-chain.yml runs it
 * on every release and keeps the result in one issue per version.
 *
 * Run (after `npm ci`, the catalog readers use the acorn parser, and after
 * `npm run build`, the connections are compared with what the built server
 * answers):
 *   node scripts/release-chain-measure.mjs [--version X.Y.Z] [--wait MIN] [--out DIR]
 *   --version  the version to measure; default: package.json
 *   --wait     poll the automatic rows (production, npm, MCP Registry) for up
 *              to MIN minutes before the final reading; default 0
 *   --out      write report.md, report.json and title.txt into DIR
 * Exit 1 when an automatic row is not ✅ after the wait. Catalog
 * rows never fail the run: they are measured and reported, and their fix is a
 * hand step with a direct link.
 *
 * A catalog page is read three ways, each reported on its own: reachable,
 * tools, version (scripts/release-chain-catalog.mjs). The row is ✅ only when
 * all three hold; a page that states an older version is ❌, and a page that
 * states no version is ❓, never ✅.
 *
 * The automatic rows also compare the content with this checkout
 * (scripts/release-chain-content.mjs). For /mcp and /mcp/chatgpt separately:
 * initialize and tools/list, the exact tools, readOnlyHint per tool, every
 * title, description and schema, and the server instructions. Then both platform
 * manifests and the server card, the npm registry text, package.json, README and
 * tool texts inside the published package, the commit it was built from, and the
 * MCP Registry entry against server.json. The right version with other content
 * is ❌. A comparison that could not be made is ❓ with "not verified" and the
 * reason, and it keeps the run red: it is never counted as right.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { checkGlamaConnector, checkGlamaServer, checkMcpso, has } from "./release-chain-catalog.mjs";
import {
  connectionText, connectionTools, constant, manifestSummaries, provenanceCommit, registryFields,
  sameSummaries, sameText, servedSummaries, shortField, tarballFiles, verdict,
} from "./release-chain-content.mjs";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 || !args[i + 1] ? fallback : args[i + 1];
};

const VERSION = opt("--version", JSON.parse(readFileSync("package.json", "utf8")).version);
const WAIT_MINUTES = Number(opt("--wait", "0"));
const OUT_DIR = opt("--out", "");

const PLATFORM = "https://www.hemmabo.com";

// The content this checkout publishes, when it is the version being measured.
const PACKAGE = JSON.parse(readFileSync("package.json", "utf8"));
const OTHER_VERSION = `this checkout is ${PACKAGE.version}, so the text was not compared`;
const REPO = PACKAGE.version === VERSION
  ? {
      short: PACKAGE.description,
      full: constant(readFileSync("lib/server-metadata.ts", "utf8"), "SERVER_DESCRIPTION"),
      summaries: manifestSummaries(readFileSync("api/mcp-manifest.ts", "utf8")),
      serverJson: JSON.parse(readFileSync("server.json", "utf8")),
      readme: readFileSync("README.md", "utf8"),
    }
  : null;

/** What the built server in this checkout answers on a connection: the expected answer, never typed by hand. */
async function expectedConnection(surface) {
  if (!REPO) return { missing: OTHER_VERSION };
  const built = new URL("../dist/api/mcp.js", import.meta.url);
  if (!existsSync(built)) return { missing: "the server is not built here (npm run build), so the text was not compared" };
  const { handleJsonRpc } = await import(built.href);
  const ask = async (method, params = {}) =>
    (await handleJsonRpc({ jsonrpc: "2.0", id: 1, method, params }, { agent: "release-chain", mcpEndpointUrl: `${PLATFORM}/mcp`, surface })).result;
  const init = await ask("initialize", INIT_PARAMS);
  const { tools } = await ask("tools/list");
  if (surface === "full" && init.serverInfo.description !== REPO.full) return { missing: "dist/ is older than the source (npm run build), so the text was not compared" };
  return { init, tools };
}

/** initialize and tools/list of one connection, held to the tools it must have and to this repo. */
async function checkConnection(path, surface) {
  const init = (await rpc(`${PLATFORM}${path}`, "initialize", INIT_PARAMS)).result;
  const tools = (await rpc(`${PLATFORM}${path}`, "tools/list")).result?.tools ?? [];
  const expected = await expectedConnection(surface);
  return {
    tools,
    row: verdict({
      atVersion: init?.serverInfo?.version === VERSION,
      detail: `${init?.serverInfo?.version ?? "no version"}, ${tools.length} tools`,
      problems: [...connectionTools(path, tools), ...(expected.missing ? [] : connectionText(path, { init, tools }, expected))],
      unverified: expected.missing ? [expected.missing] : [],
    }),
  };
}

/** One of the two platform manifests: two addresses, one text. */
async function checkManifest(path) {
  const { status, text } = await http(`${PLATFORM}${path}`);
  if (status !== 200) throw new Error(`HTTP ${status}`);
  const manifest = JSON.parse(text);
  return verdict({
    atVersion: manifest.version === VERSION,
    detail: `version ${manifest.version}`,
    problems: REPO
      ? [...sameText("description", manifest.description, REPO.full), ...sameSummaries("tool summaries", servedSummaries(manifest), REPO.summaries)]
      : [],
    unverified: REPO ? [] : [OTHER_VERSION],
  });
}

/** The commit of the release tag, and the versions package.json and server.json state there. */
async function releaseSource() {
  const api = "https://api.github.com/repos/HemmaBo-se/hemmabo-mcp-server";
  const auth = process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {};
  const commit = await http(`${api}/commits/v${VERSION}`, { headers: { ...auth, accept: "application/vnd.github+json" } });
  if (commit.status === 404 || commit.status === 422) return { commit: null };
  if (commit.status !== 200) throw new Error(`GitHub HTTP ${commit.status}`);
  const versionIn = async (file) => {
    const { status, text } = await http(`${api}/contents/${file}?ref=v${VERSION}`, { headers: { ...auth, accept: "application/vnd.github.raw+json" } });
    if (status !== 200) throw new Error(`GitHub HTTP ${status} for ${file}`);
    return JSON.parse(text).version;
  };
  return { commit: JSON.parse(commit.text).sha, package: await versionIn("package.json"), server: await versionIn("server.json") };
}

const USER_AGENT = "Mozilla/5.0 (compatible; hemmabo-release-chain/1; +https://www.hemmabo.com)";

const LINKS = {
  glamaDockerfile: "https://glama.ai/mcp/servers/HemmaBo-se/hemmabo-mcp-server/admin/dockerfile",
  glamaRepository: "https://glama.ai/mcp/servers/HemmaBo-se/hemmabo-mcp-server/admin/repository",
  glamaServer: "https://glama.ai/mcp/servers/HemmaBo-se/hemmabo-mcp-server",
  glamaConnector: "https://glama.ai/mcp/connectors/com.hemmabo/hemmabo-mcp-server",
  smithery: "https://smithery.ai/servers/info-00wt/hemmabo-mcp-server",
  smitheryApi: "https://registry.smithery.ai/servers/info-00wt/hemmabo-mcp-server",
  mcpso: "https://mcp.so/servers/hemmabo-mcp-server",
  mcpsoTickets: "https://mcp.so/settings/tickets",
  dockerHub: "https://hub.docker.com/v2/repositories/mcp/hemmabo/",
  dockerPr: "https://github.com/docker/mcp-registry/pull/4413",
  githubMcp: "https://github.com/mcp",
  openaiSubmission: "https://developers.openai.com/plugins/deploy/submission",
  npm: "https://www.npmjs.com/package/hemmabo-mcp-server",
  registry: "https://registry.modelcontextprotocol.io/v0.1/servers?search=hemmabo&version=latest",
  release: `https://github.com/HemmaBo-se/hemmabo-mcp-server/releases/tag/v${VERSION}`,
};

async function http(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { "user-agent": USER_AGENT, ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(40_000),
    redirect: "follow",
  });
  return { status: res.status, text: await res.text() };
}

/** One JSON-RPC call over streamable HTTP; the answer may be JSON or one SSE event. */
async function rpc(url, method, params = {}) {
  const { status, text } = await http(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (status !== 200) throw new Error(`HTTP ${status}`);
  const event = text.match(/^data: (.*)$/m);
  return JSON.parse(event ? event[1] : text);
}

const INIT_PARAMS = {
  protocolVersion: "2025-11-25",
  capabilities: {},
  clientInfo: { name: "hemmabo-release-chain", version: "1" },
};

/** The names the server retired at the 6.0.0 rename: the alias keys without a dot. */
function retiredToolNames() {
  const src = readFileSync("lib/tools-base.ts", "utf8");
  const start = src.indexOf("const TOOL_NAME_ALIASES");
  const block = src.slice(start, src.indexOf("};", start));
  return [...block.matchAll(/"([a-z_]+)":/g)].map((m) => m[1]);
}

/**
 * Every surface. kind: "auto" rows follow the release by machine and fail the
 * run when they are not at the version; "catalog" rows are measured and
 * reported, their fix is a hand step; "manual" rows cannot be measured and are
 * a checkbox in the issue. A check returns ok: true (✅), false (❌) or
 * "unknown" (❓: not verified, so it is not counted as at the version).
 */
const ROWS = [
  {
    id: "source",
    label: `[Tag \`v${VERSION}\`](${LINKS.release})`,
    kind: "auto",
    who: "CEO: the GitHub release",
    async check(ctx) {
      const source = await releaseSource();
      ctx.releaseCommit = source.commit;
      if (!source.commit) return { ok: false, detail: `no tag v${VERSION}` };
      const wrong = ["package", "server"].filter((file) => source[file] !== VERSION).map((file) => `${file}.json at the tag says ${source[file]}`);
      return { ok: wrong.length === 0, detail: [`commit ${source.commit.slice(0, 7)}`, ...wrong].join("; ") };
    },
  },
  {
    id: "production",
    label: `Production \`${PLATFORM}/mcp\``,
    kind: "auto",
    who: "Vercel deploys main",
    async check(ctx) {
      const { tools, row } = await checkConnection("/mcp", "full");
      ctx.toolNames = tools.map((t) => t.name).sort();
      return row;
    },
  },
  {
    id: "production-chatgpt",
    label: `Production \`${PLATFORM}/mcp/chatgpt\``,
    kind: "auto",
    who: "Vercel deploys main",
    async check() {
      return (await checkConnection("/mcp/chatgpt", "chatgpt")).row;
    },
  },
  {
    id: "manifest",
    label: `\`${PLATFORM}/.well-known/mcp.json\``,
    kind: "auto",
    who: "Vercel deploys main",
    async check() {
      return checkManifest("/.well-known/mcp.json");
    },
  },
  {
    id: "manifest-site",
    label: `\`${PLATFORM}/.well-known/mcp\``,
    kind: "auto",
    who: "hemmabo-smart-stays `api/mcp-json.js`, which reads mcp.json; Vercel deploys it",
    async check() {
      return checkManifest("/.well-known/mcp");
    },
  },
  {
    id: "server-card",
    label: `\`${PLATFORM}/.well-known/mcp/server-card.json\``,
    kind: "auto",
    who: "Vercel deploys main",
    async check() {
      const { status, text } = await http(`${PLATFORM}/.well-known/mcp/server-card.json`);
      if (status !== 200) throw new Error(`HTTP ${status}`);
      const card = JSON.parse(text);
      const expected = await expectedConnection("full");
      return verdict({
        atVersion: card.serverInfo?.version === VERSION,
        detail: `version ${card.serverInfo?.version}`,
        problems: [
          ...connectionTools("/mcp", card.tools),
          ...(expected.missing ? [] : connectionText("card", { init: card, tools: card.tools ?? [] }, expected)),
        ],
        unverified: expected.missing ? [expected.missing] : [],
      });
    },
  },
  {
    id: "npm",
    label: `[npm](${LINKS.npm})`,
    kind: "auto",
    who: "`npm-publish.yml` on the GitHub release",
    async check(ctx) {
      const { text } = await http("https://registry.npmjs.org/hemmabo-mcp-server");
      const doc = JSON.parse(text);
      const latest = doc["dist-tags"]?.latest;
      const detail = `latest ${latest}, ${VERSION} published ${doc.time?.[VERSION] ?? "no"}`;
      const published = doc.versions?.[VERSION];
      if (!published) return { ok: false, detail };
      const problems = [];
      const unverified = [];

      // The list on npmjs.com and the package itself are separate texts.
      const res = await fetch(published.dist.tarball, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(40_000) });
      if (!res.ok) throw new Error(`tarball HTTP ${res.status}`);
      const files = tarballFiles(Buffer.from(await res.arrayBuffer()), ["package.json", "README.md", "dist/api/mcp-manifest.js"]);
      const packed = JSON.parse(files["package.json"] ?? "{}");
      if (packed.version !== VERSION) problems.push(`package.json in the package says ${packed.version}`);
      if (REPO) {
        problems.push(
          ...shortField("package.json description", REPO.short),
          ...sameText("npm description", published.description, REPO.short),
          ...sameText("description in the package", packed.description, REPO.short),
          ...sameText("README in the package", files["README.md"], REPO.readme),
          ...(files["dist/api/mcp-manifest.js"]
            ? sameSummaries("tool summaries in the package", manifestSummaries(files["dist/api/mcp-manifest.js"]), REPO.summaries)
            : ["dist/api/mcp-manifest.js is missing in the package"]),
        );
      } else {
        unverified.push(OTHER_VERSION);
      }

      // The commit the package was built from, by npm's own provenance statement.
      let built = null;
      try {
        const attestations = await http(`https://registry.npmjs.org/-/npm/v1/attestations/hemmabo-mcp-server@${VERSION}`);
        if (attestations.status === 200) built = provenanceCommit(JSON.parse(attestations.text));
      } catch {
        built = null;
      }
      if (!built) unverified.push("the package's source commit, no provenance was read");
      else if (!ctx.releaseCommit) unverified.push(`the package's source commit ${built.slice(0, 7)}, the tag was not read`);
      else if (built !== ctx.releaseCommit) problems.push(`built from ${built.slice(0, 7)}, the tag is ${ctx.releaseCommit.slice(0, 7)}`);

      return verdict({ atVersion: latest === VERSION, detail, problems, unverified });
    },
  },
  {
    id: "registry",
    label: "[MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=hemmabo)",
    kind: "auto",
    who: "`mcp-registry-publish.yml` on the GitHub release",
    async check() {
      const { text } = await http(LINKS.registry);
      const entry = (JSON.parse(text).servers ?? []).map((s) => ({ server: s.server ?? s, meta: s._meta?.["io.modelcontextprotocol.registry/official"] ?? {} }))
        .find((e) => e.server.name === "com.hemmabo/hemmabo-mcp-server");
      const v = entry?.server.version;
      return verdict({
        atVersion: v === VERSION && entry?.meta.status === "active",
        detail: `${v ?? "absent"} ${entry?.meta.status ?? ""} ${entry?.meta.publishedAt ?? ""}`.trim(),
        problems: REPO ? registryFields(entry?.server, REPO.serverJson) : [],
        unverified: REPO ? [] : [OTHER_VERSION],
      });
    },
  },
  {
    id: "glama-connector",
    label: `[Glama connector](${LINKS.glamaConnector})`,
    kind: "catalog",
    who: "Glama reads the MCP Registry; nothing to do by hand",
    hand: false,
    async check(ctx) {
      return checkGlamaConnector(await http(LINKS.glamaConnector), ctx);
    },
  },
  {
    id: "glama-server",
    label: `[Glama server page](${LINKS.glamaServer})`,
    kind: "catalog",
    who: `Glama builds the repo. Green build + GitHub release = Auto-Release. Red or stale: [Repository → Sync Server](${LINKS.glamaRepository}), then [Dockerfile → Build & Release](${LINKS.glamaDockerfile}) with an empty pinned SHA`,
    async check(ctx) {
      return checkGlamaServer(await http(LINKS.glamaServer), ctx);
    },
  },
  {
    id: "smithery",
    label: `[Smithery](${LINKS.smithery})`,
    kind: "catalog",
    who: `\`smithery.yaml\` + Smithery's scan; stale: [the listing](${LINKS.smithery}) → Publish. Smithery closes its run.tools proxy, API and CLI on 2026-10-31; the listing must show ${PLATFORM}/mcp: [Settings → Verification](${LINKS.smithery}/settings/verification)`,
    async check(ctx) {
      // The registry API while it answers; after 2026-10-31 the listing page's own data.
      const api = await http(LINKS.smitheryApi);
      let names = null;
      let proxied = false;
      try {
        const record = JSON.parse(api.text);
        names = (record.tools ?? []).map((t) => t.name).sort();
        proxied = JSON.stringify([record.deploymentUrl, record.connections]).includes(".run.tools");
      } catch {
        names = null;
      }
      let source = "registry API";
      let status = api.status;
      if (status !== 200 || !names) {
        const page = await http(LINKS.smithery);
        status = page.status;
        names = ctx.toolNames.filter((n) => has(page.text, n));
        proxied = has(page.text, ".run.tools");
        source = "listing page";
      }
      const same = names.length === ctx.toolNames.length && names.every((n, i) => n === ctx.toolNames[i]);
      const tools = same ? `${names.length} tools, same names as production` : `tools ${names.join(", ") || "none"}`;
      const url = proxied ? "connects through the run.tools proxy, which closes 2026-10-31" : `no run.tools proxy`;
      return { ok: status === 200 && same && !proxied, detail: `${source}: ${tools}; ${url}` };
    },
  },
  {
    id: "mcpso",
    label: `[mcp.so](${LINKS.mcpso})`,
    kind: "catalog",
    who: `the owner account: signed in, **Fetch tools** on [the page](${LINKS.mcpso}) rescans the tool list (done 2026-10-15); whether it also updates the version is not measured. Otherwise mcp.so: [support ticket](${LINKS.mcpsoTickets}) and support@mcp.so`,
    async check(ctx) {
      return checkMcpso(await http(LINKS.mcpso), ctx);
    },
  },
  {
    id: "docker",
    label: "[Docker Hub MCP catalog](https://hub.docker.com/mcp)",
    kind: "catalog",
    who: `listing waits on [docker/mcp-registry#4413](${LINKS.dockerPr})`,
    async check() {
      const { status } = await http(LINKS.dockerHub);
      return { ok: status === 200, detail: status === 200 ? "mcp/hemmabo listed" : `mcp/hemmabo HTTP ${status}, not listed` };
    },
  },
  {
    id: "github-mcp",
    label: `[GitHub MCP Registry](${LINKS.githubMcp})`,
    kind: "manual",
    who: "GitHub curates it by hand (partnerships@github.com); once listed, versions sync from the MCP Registry",
  },
  {
    id: "openai",
    label: `[OpenAI app](${LINKS.openaiSubmission})`,
    kind: "manual",
    who: "CEO: Rescan on the app's MCPs tab, only when a tool or tool text on `/mcp/chatgpt` changed",
  },
];

async function measure(rows, ctx) {
  const out = [];
  for (const row of rows) {
    if (row.kind === "manual") {
      out.push({ ...row, ok: null, detail: "" });
      continue;
    }
    try {
      out.push({ ...row, ...(await row.check(ctx)) });
    } catch (err) {
      // Not read is not wrong and not right.
      out.push({ ...row, ok: "unknown", detail: `not verified: ${err instanceof Error ? err.message : String(err)}` });
    }
  }
  return out;
}

const ctx = { toolNames: [], releaseCommit: null, retiredNames: retiredToolNames(), version: VERSION };
const autoRows = ROWS.filter((r) => r.kind === "auto");
const started = Date.now();
let autoResult = await measure(autoRows, ctx);
while (autoResult.some((r) => r.ok !== true) && Date.now() - started < WAIT_MINUTES * 60_000) {
  console.log(`waiting: ${autoResult.filter((r) => r.ok !== true).map((r) => `${r.id} (${r.detail})`).join("; ")}`);
  await sleep(60_000);
  autoResult = await measure(autoRows, ctx);
}
const rest = await measure(ROWS.filter((r) => r.kind !== "auto"), ctx);
const results = [...autoResult, ...rest];

const measuredAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const mark = (r) => (r.ok === null ? "🖐" : r.ok === true ? "✅" : r.ok === "unknown" ? "❓" : "❌");
const run = process.env.GITHUB_SERVER_URL && process.env.GITHUB_RUN_ID
  ? ` · [run](${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID})`
  : "";
const title = `Release v${VERSION}: the chain`;
const lines = [
  `## ${title}`,
  "",
  `Every surface that agents and directories read, measured at ${measuredAt}${run}. Automatic rows compare the text too, not only the version. [Release](${LINKS.release}). A release is done when every row is ✅ and every hand step is ticked. ❓ means not verified: the page states no version, or a comparison could not be made. It is not counted as at ${VERSION}.`,
  "",
  "| Surface | At " + VERSION + " | Measured | Who changes it, and where |",
  "|---|---|---|---|",
  ...results.filter((r) => r.kind !== "manual").map((r) => `| ${r.label} | ${mark(r)} | ${r.detail} | ${r.who} |`),
  "",
  "### Hand steps (tick here)",
  ...results.filter((r) => r.kind === "manual").map((r) => `- [ ] ${r.label}: ${r.who}`),
  ...results.filter((r) => r.kind === "catalog" && r.ok !== true && r.hand !== false).map((r) => `- [ ] ${r.label}: ${r.who}`),
  "",
  "Re-measure after a hand step: Actions → **Release chain** → Run workflow (version " + VERSION + "), or locally `node scripts/release-chain-measure.mjs --version " + VERSION + "`.",
];
const report = lines.join("\n") + "\n";

console.log(report);
if (OUT_DIR) {
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, "report.md"), report);
  writeFileSync(join(OUT_DIR, "title.txt"), title + "\n");
  writeFileSync(join(OUT_DIR, "report.json"), JSON.stringify({ version: VERSION, measuredAt, rows: results.map(({ id, kind, ok, detail, reachable, tools, version }) => ({ id, kind, ok, detail, ...(version === undefined ? {} : { reachable, tools, version }) })) }, null, 2) + "\n");
}

const stuck = results.filter((r) => r.kind === "auto" && r.ok !== true);
if (stuck.length) {
  console.error(`Not at ${VERSION}: ${stuck.map((r) => `${r.id} (${r.detail})`).join("; ")}`);
  process.exit(1);
}
