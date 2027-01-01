// Offline only. Real cron + probe handlers, synthetic OIDC issuer and HTTP fixtures.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, describe, it } from "node:test";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import probe from "../api/standard-sweep-health.js";
import cron from "../api/muse-late-payments.js";
import { ENV, quiet } from "./muse-payment-http.js";

const saved = { ...process.env }, savedFetch = globalThis.fetch;
const host = "hemmabo-mcp-server.vercel.app";
const issuer = "https://token.actions.githubusercontent.com";
const audience = "https://" + host + "/api/standard-sweep-health";
const repository = "HemmaBo-se/hemmabo-mcp-server";
const workflow = ".github/workflows/standard-sweep-watch.yml";
const database = "https://abcdefghijklmnopqrst.supabase.co";
const rpc = database + "/rest/v1/rpc/standard_sweep_";
const key = await generateKeyPair("RS256");
const jwk = { ...await exportJWK(key.publicKey), alg: "RS256", kid: "local" };

afterEach(() => {
  process.env = { ...saved };
  globalThis.fetch = savedFetch;
});

function fixture() {
  process.env = { ...ENV, SUPABASE_URL: database, CRON_SECRET: "fixture",
    VERCEL_ENV: "production", VERCEL_PROJECT_PRODUCTION_URL: host };
  const ops: { url: string; init?: RequestInit }[] = [];
  const f = { ops, bookings: 0, unexpected: 0, fail: false, answer: () => Response.json(true) };
  globalThis.fetch = async (target, init) => {
    const url = String(target);
    if (url === issuer + "/.well-known/jwks" && init?.method === "GET") return Response.json({ keys: [jwk] });
    if (url.startsWith(rpc)) {
      ops.push({ url, init });
      return f.answer();
    }
    if (url.startsWith(database + "/rest/v1/bookings?") && init?.method === "HEAD") {
      f.bookings++;
      return f.fail ? new Response(null, { status: 403 }) : new Response(null, { headers: { "Content-Range": "*/0" } });
    }
    f.unexpected++;
    throw new Error("Unplanned request");
  };
  return f;
}

async function sweep(headers = {}, method = "GET") {
  let code = 0;
  const res = { setHeader() {}, status(n: number) { code = n; return res; }, json() {} };
  const req = { method, headers: { authorization: "Bearer fixture", "user-agent": "vercel-cron/1.0",
    "x-vercel-cron-schedule": "*/10 * * * *", ...headers } };
  await quiet(() => cron(req as never, res as never));
  return code;
}

function token(claims = {}, privateKey = key.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: issuer, aud: audience, iat: now, nbf: now - 1, exp: now + 300,
    repository, repository_id: "1208386946", repository_owner_id: "257596802", repository_visibility: "public",
    ref: "refs/heads/main", workflow_ref: repository + "/" + workflow + "@refs/heads/main",
    runner_environment: "github-hosted", event_name: "schedule", ...claims,
  }).setProtectedHeader({ alg: "RS256", kid: "local" }).sign(privateKey);
}

async function check(jwt: string, method = "GET") {
  let status = 0, cache = "";
  const res = { setHeader(k: string, v: string) { if (k === "Cache-Control") cache = v; },
    status(code: number) { status = code; return res; }, end(...body: unknown[]) { assert.deepEqual(body, []); } };
  await probe({ method, headers: { authorization: "Bearer " + jwt } } as never, res as never);
  assert.equal(cache, "private, no-store");
  return status;
}

function requireRpc(call: {url: string; init?: RequestInit}, kind: "tick" | "fresh" | "observe") {
  const { url, init } = call;
  assert.equal(url, rpc + kind + (kind === "observe" ? "_v2" : "_v1"));
  assert.equal(init?.method, "POST");
  assert.equal(init?.body, "{}");
  assert.equal(init?.cache, "no-store");
  assert.equal(init?.redirect, "error");
  assert.ok(init?.signal);
  const h = new Headers(init.headers);
  assert.equal(h.get("apikey"), ENV.SUPABASE_SERVICE_ROLE_KEY);
  assert.equal(h.get("authorization"), "Bearer " + ENV.SUPABASE_SERVICE_ROLE_KEY);
}

describe("Scheduled sweep liveness", () => {
  it("only timestamps successful authenticated production cron runs", async () => {
    const f = fixture();
    assert.equal(await sweep({ authorization: "Bearer wrong" }), 401);
    assert.equal(f.bookings, 0);
    assert.equal(await sweep({}, "POST"), 200);
    assert.equal(await sweep({ "user-agent": "other" }), 200);
    assert.equal(await sweep({ "x-vercel-cron-schedule": "*/5 * * * *" }), 200);
    process.env.VERCEL_ENV = "preview";
    assert.equal(await sweep(), 200);
    process.env.VERCEL_ENV = "production";
    process.env.VERCEL_PROJECT_PRODUCTION_URL = "other.vercel.app";
    assert.equal(await sweep(), 200);
    process.env.VERCEL_PROJECT_PRODUCTION_URL = host;
    f.fail = true;
    assert.equal(await sweep(), 500);
    assert.equal(f.ops.length, 0);
    f.fail = false;
    assert.equal(await sweep(), 200);
    delete process.env.STRIPE_SECRET_KEY;
    assert.equal(await sweep({ "x-vercel-cron-schedule": undefined }), 200);
    assert.equal(f.ops.length, 2);
    f.ops.forEach(op => requireRpc(op, "tick"));
    assert.equal(f.unexpected, 0);
  });

  it("leaves cron success intact when timestamp storage fails", async () => {
    const f = fixture();
    f.answer = () => { throw new Error("Provider detail"); };
    assert.equal(await sweep(), 200);
    assert.equal(f.ops.length, 1);
    assert.equal(f.unexpected, 0);
  });

  it("rejects malformed, incorrectly scoped, expired or untrusted OIDC before any database read", async () => {
    const f = fixture();
    for (const claims of [
      { iss: "another" }, { aud: "another" }, { aud: [audience, "another"] }, { exp: 1 }, { nbf: 9999999999 },
      { iat: 1 }, { repository: "fork/repo" }, { repository_id: "0" }, { repository_owner_id: "1" },
      { repository_visibility: "private" }, { workflow_ref: "another" }, { event_name: "pull_request" },
      { ref: "refs/heads/topic" }, { runner_environment: "self-hosted" },
    ]) assert.equal(await check(await token(claims)), 401);
    assert.equal(await check(await token({}, (await generateKeyPair("RS256")).privateKey)), 401);
    assert.equal(await check("malformed"), 401);
    assert.equal(await check(await token({ event_name: "workflow_dispatch" }), "POST"), 401);
    assert.equal(await check(await token({ event_name: "schedule", ref: "refs/heads/topic" }), "POST"), 401);
    assert.equal(await check(await token(), "PUT"), 401);
    process.env.VERCEL_ENV = "preview";
    assert.equal(await check(await token()), 401);
    assert.equal(f.unexpected + f.bookings + f.ops.length, 0);
  });

  it("reads just the boolean for schedule or manual verification on main", async () => {
    const f = fixture();
    assert.equal(await check(await token()), 204);
    assert.equal(await check(await token({ event_name: "workflow_dispatch" })), 204);
    assert.equal(f.ops.length, 2);
    f.ops.forEach(op => requireRpc(op, "fresh"));
    assert.equal(f.unexpected + f.bookings, 0);
  });

  it("only lets the scheduled identity report a recovered gap, including after a manual check", async () => {
    const f = fixture();
    const scheduled = await token();
    const manual = await token({ event_name: "workflow_dispatch" });
    assert.equal(await check(manual), 204);
    assert.equal(await check(manual, "POST"), 401);
    f.answer = () => Response.json(false);
    assert.equal(await check(scheduled, "POST"), 503);
    f.answer = () => Response.json(true);
    assert.equal(await check(scheduled, "POST"), 204);
    f.answer = () => { throw Error("offline"); };
    assert.equal(await check(scheduled, "POST"), 503);
    assert.equal(f.ops.length, 4);
    requireRpc(f.ops[0], "fresh");
    for (const op of f.ops.slice(1)) requireRpc(op, "observe");
    assert.equal(f.unexpected + f.bookings, 0);
  });

  it("fails closed on silence, corrupt results, transport failure and missing configuration", async () => {
    const f = fixture(), jwt = await token();
    for (const response of [Response.json(false), Response.json("true"), Response.json([true]),
      Response.json(true, { status: 202 }), new Response("true"), Response.redirect(database)]) {
      f.answer = () => response;
      assert.equal(await check(jwt), 503);
    }
    f.answer = () => { throw new Error("Sensitive detail"); };
    assert.equal(await check(jwt), 503);
    process.env.SUPABASE_URL = database + ".example.invalid";
    assert.equal(await check(jwt), 503);
    assert.equal(f.ops.length, 7);
    assert.equal(f.unexpected + f.bookings, 0);
  });

  it("executes the workflow offline and only posts for scheduled runs", async () => {
    const source = readFileSync(new URL("../" + workflow, import.meta.url), "utf8");
    const script = source.split("<<'JS'\n")[1].split("\n          JS")[0];
    for (const [event, verb, status, code] of [
      ["schedule", "POST", 204, 0], ["schedule", "POST", 503, 1], ["schedule", "POST", 200, 1],
      ["workflow_dispatch", "GET", 204, 0], ["workflow_dispatch", "GET", 401, 1], ["push", "", 204, 1],
    ] as const) {
      const job = { exitCode: 0, env: { ACTIONS_ID_TOKEN_REQUEST_URL: "https://issuer.invalid/",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner", GITHUB_EVENT_NAME: event } };
      const requests: string[][] = [];
      const send = async (target: URL | string, init: RequestInit) => {
        requests.push([String(target), init.method!, new Headers(init.headers).get("authorization")!]);
        return requests.length === 1 ? Response.json({ value: "proof" }) : new Response(null, { status });
      };
      await runInNewContext("(async () => {" + script + "})()", {
        process: job, fetch: send, URL, AbortSignal, console: { log() {}, error() {} },
      });
      const expected = [["https://issuer.invalid/?audience=" + encodeURIComponent(audience), "GET", "Bearer runner"]];
      if (verb) expected.push([audience, verb, "Bearer proof"]);
      assert.deepEqual(requests, expected);
      assert.equal(job.exitCode, code);
    }
  });

  it("restricts the scheduled test to this public repository and a single protected endpoint", () => {
    const source = readFileSync(new URL("../" + workflow, import.meta.url), "utf8");
    assert.ok(source.includes(audience) && source.includes(repository));
    assert.match(source, /github\.repository_id == '1208386946'/);
    assert.match(source, /toJSON\(github\.event\.repository\.private\) == 'false'/);
    assert.match(source, /github\.ref == 'refs\/heads\/main'/);
    assert.match(source, /runs-on: ubuntu-latest/);
    assert.match(source, /id-token: write/);
    assert.match(source, /redirect: 'error'/);
    assert.match(source, /response.status !== 204/);
    assert.doesNotMatch(source, /uses:|secrets\.|muse-late-payments|CRON_SECRET|SUPABASE|STRIPE|BREVO/);
  });
});
