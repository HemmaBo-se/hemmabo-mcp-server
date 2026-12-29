// No real network, project credentials, API requests or payment actions.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const issuer = "https://token.actions.githubusercontent.com";
const prefix = "urn:hemmabo:standard-ledger:v1:";
const digest = "ae".repeat(32);
const repo = "HemmaBo-se/hemmabo-mcp-server";
const ref = "refs/heads/main";
const workflow = repo + "/.github/workflows/muse-test-run.yml@" + ref;
const claims = {
  iss: issuer, aud: prefix + digest, sub: "repo:" + repo + ":ref:" + ref, ref, repository: repo,
  repository_id: "1208386946", repository_owner_id: "257596802", repository_visibility: "public",
  event_name: "workflow_dispatch", workflow_ref: workflow, runner_environment: "github-hosted",
};

const pair = await generateKeyPair("RS256");
const jwk = { ...await exportJWK(pair.publicKey), kid: "local", alg: "RS256" };
const sign = (changes = {}, key = pair.privateKey) => {
  const iat = Math.floor(Date.now() / 1000);
  return new SignJWT({ ...claims, iat, exp: iat + 300, ...changes })
    .setProtectedHeader({ alg: "RS256", kid: jwk.kid }).sign(key);
};

async function receiver() {
  const source = readFileSync(new URL("../scripts/standard-proof-entry.mjs", import.meta.url), "utf8");
  const code = source.replace('import { recordProof } from "./standard-store.mjs";',
    'export const fixture = {}; const recordProof = d => fixture.write(d);');
  assert.notEqual(source, code);
  const { build } = createRequire(import.meta.url)("esbuild");
  const output = await build({ stdin: { contents: code, resolveDir: process.cwd() },
    bundle: true, minify: true, format: "esm", platform: "node", target: "node22", write: false });
  const receiver = await import("data:text/javascript;base64," + Buffer.from(output.outputFiles[0].text).toString("base64"));
  const writes: string[] = [];
  let result = "recorded";
  receiver.fixture.write = (d: string) => {
    writes.push(d);
    if (result === "offline") throw Error("offline");
    return result;
  };
  async function post(token: string, method = "POST", duplicate = false) {
    const authorization = "Bearer " + token;
    const req = { method, headers: { authorization }, headersDistinct: {
      authorization: duplicate ? [authorization, authorization] : [authorization] } };
    let status, cache;
    const res = {
      setHeader(k: string, v: string) { if (k === "Cache-Control") cache = v; },
      status(code: number) { status = code; return res; }, end(...args: unknown[]) { assert.deepEqual(args, []); },
    };
    await receiver.default(req, res);
    assert.equal(cache, "no-store");
    return status;
  }
  return { post, writes, reply: (v: string) => { result = v; } };
}

describe("Standalone Standard pair attestation", () => {
  it("limits the issuer, repository, workflow, branch, dispatch, mode and digest before any write", async (t) => {
    const { post, writes, reply } = await receiver();
    const urls: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      urls.push(String(url));
      assert.equal(init.redirect, "manual");
      return Response.json({ keys: [jwk] });
    });
    const good = await sign();
    assert.equal(await post(good, "GET"), 405);
    assert.equal(await post(good, "POST", true), 401);
    for (const token of ["", "invalid", "x.y.z", "x".repeat(8200)]) assert.equal(await post(token), 401);
    for (const patch of [
      { iss: issuer + ".invalid" }, { sub: "repo:" + repo + ":pull_request" }, { aud: [claims.aud] },
      { aud: prefix + "F".repeat(64) }, { aud: prefix + digest + "1" }, { aud: "urn:other:" + digest },
      { ref: "refs/heads/another" }, { repository_id: "1" }, { repository_owner_id: "1" },
      { repository: "another/fork" }, { repository_visibility: "private" }, { runner_environment: "self-hosted" },
      { event_name: "push" }, { workflow_ref: workflow + "2" }, { job_workflow_ref: "elsewhere" },
      { exp: 1 }, { iat: undefined }, { exp: undefined },
    ]) assert.equal(await post(await sign(patch)), 401);
    assert.deepEqual(urls, []);
    const other = await generateKeyPair("RS256");
    assert.equal(await post(await sign({}, other.privateKey)), 401);
    assert.equal(await post(await sign({ iat: 1 })), 401);
    assert.equal(await post(await sign({ nbf: Math.floor(Date.now() / 1000) + 60 })), 401);
    assert.deepEqual(writes, []);
    assert.deepEqual(urls, [issuer + "/.well-known/jwks"]);
    reply("pending");
    assert.equal(await post(good), 409);
    reply("recorded");
    assert.equal(await post(good), 204);
    assert.equal(await post(await sign({
      sub: "repo:HemmaBo-se@257596802/hemmabo-mcp-server@1208386946:ref:" + ref, job_workflow_ref: workflow,
    })), 204);
    reply("unknown");
    assert.equal(await post(good), 503);
    reply("offline");
    assert.equal(await post(good), 503);
    assert.deepEqual(writes, Array(5).fill(digest));
  });

  it("forwards the one digest only after the manual test report confirms all eight steps", () => {
    const { evidence, proof } = jobScripts();
    assert.doesNotMatch(proof, /uses:|checkout@|STRIPE_TEST_SECRET_KEY|secrets\.|npm ci/);
    const steps = ["", "pinned Standard test fixture for isolated booking", "", "", "",
      "fully refunded on the same connected account", "signed Standard test payment and refund for the same charge",
      "durable booking, receipt held, restart and signed replay"].map(name => ({ name, ok: true }));
    const good = { steps, ok: true, mode: "test", deliveryDigest: digest };
    const exportDigest = (report: unknown) => {
      const writes: string[] = [];
      const fs = { readFileSync: () => JSON.stringify(report), appendFileSync: (_: string, out: string) => writes.push(out) };
      runInNewContext(evidence, { require: () => fs, process: { env: {}, exit: () => { throw Error("rejected"); } } });
      return writes;
    };
    assert.deepEqual(exportDigest(good), ["digest=" + digest + "\n"]);
    for (const diff of [{ ok: false }, { mode: "live" }, { steps: [] }, { deliveryDigest: [digest] },
      { deliveryDigest: digest + "\nextra" }, { steps: steps.map((s, i) => i === 5 ? { ...s, ok: false } : s) },
      { steps: steps.map((s, i) => i === 6 ? { ...s, name: "unrelated" } : s) }]) {
      assert.throws(() => exportDigest({ ...good, ...diff }), /rejected/);
    }
  });

  it("only retries proof on pending and rejects wrong destinations, missing digests and other replies", async () => {
    const { send } = jobScripts();
    async function run(statuses: number[], patch = {}) {
      const calls: string[] = [];
      const env = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://pipelines.actions.githubusercontent.com/token?api-version=2.0",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner", PAIR_DIGEST: digest, ...patch };
      const process = { env, exitCode: 0 };
      const fetch = async (target: URL | string, init: RequestInit) => {
        const url = new URL(target);
        calls.push(url.origin + url.pathname);
        assert.equal(init.redirect, "error");
        if (calls.length === 1) {
          assert.equal(url.searchParams.get("audience"), prefix + digest);
          assert.equal(new Headers(init.headers).get("authorization"), "Bearer runner");
          return Response.json({ value: "test.only.jwt" });
        }
        assert.equal(init.method, "POST");
        assert.equal(init.body, undefined);
        assert.equal(url.href, "https://hemmabo-connect-test.vercel.app/api/standard-proof");
        assert.equal(new Headers(init.headers).get("authorization"), "Bearer test.only.jwt");
        return new Response(null, { status: statuses.shift() ?? 500 });
      };
      await runInNewContext("(async () => {" + send + "})()", { process, URL, AbortSignal, fetch,
        setTimeout: (resolve: () => void) => resolve(), console: { error() {} } });
      return [calls.length, process.exitCode];
    }
    assert.deepEqual(await run([409, 409, 204]), [4, 0]);
    for (const status of [200, 302, 401, 503]) assert.deepEqual(await run([status, 204]), [2, 1]);
    assert.deepEqual(await run([], { PAIR_DIGEST: "bad" }), [0, 1]);
    assert.deepEqual(await run([], { ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.test/" }), [0, 1]);
  });
});

function jobScripts() {
  const yaml = readFileSync(new URL("../.github/workflows/muse-test-run.yml", import.meta.url), "utf8");
  const [runner, proof] = yaml.split("\n  proof:\n");
  assert.doesNotMatch(runner, /id-token/);
  assert.match(proof, /needs: run/);
  assert.match(proof, /id-token: write/);
  const evidence = runner.split("node <<'NODE'\n")[1].split("\n          NODE")[0];
  const send = proof.split("node --input-type=module <<'NODE'\n")[1].split("\n          NODE")[0];
  return { evidence, send, proof };
}
