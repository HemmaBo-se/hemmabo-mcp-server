// Offline only. Never invoke a real endpoint or use a CI credential.
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";

const { buildReceiver } = await import(new URL("../scripts/build-standard-webhook.mjs", import.meta.url).href);
const built: { js: string; account: string } = await buildReceiver();
const hash = (x: string) => createHash("sha256").update(x).digest("hex");
const acct = "acct_SyntheticStandard";
const js = built.js.replace(built.account, hash(acct));
assert.notEqual(js, built.js);
const load = async (source: string) => import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
const module = await load(js);
const key = "whsec_" + randomBytes(32).toString("hex");
const id = "pi_Checked", charge = "ch_Checked";
const base = { status: "succeeded", amount: 1000, currency: "sek", livemode: false, application_fee_amount: null, transfer_data: null };
const pi = { ...base, object: "payment_intent", id, latest_charge: charge, amount_received: 1000 };
const ch = { ...base, object: "charge", id: charge, payment_intent: id, refunded: true, paid: true,
  captured: true, amount_captured: 1000, amount_refunded: 1000 };
const event = (refund = false) => ({ object: "event", id: refund ? "evt_Refund" : "evt_Payment",
  account: acct, type: refund ? "charge.refunded" : "payment_intent.succeeded", livemode: false,
  data: { object: refund ? ch : pi }, text: "åäö private@example.test" });
const project = "abcdefghijklmnopqrst";
const token = randomBytes(32).toString("hex");
const url = "https://" + project + ".supabase.co/functions/v1/connect-test-operator";
const anon = (ref = project, role = "anon", exp = Math.floor(Date.now()/1000) + 3600) =>
  ["offline", Buffer.from(JSON.stringify({ role, ref, exp })).toString("base64url"), "fixture"].join(".");
const jwt = anon();
const ops = { TEST_OPS_TOKEN: token, TEST_OPS_URL: url, TEST_OPS_ANON_JWT: jwt };
const saved = { env: process.env, fetch: globalThis.fetch, log: console.log };
const logs: string[] = [];
const requests: { input: unknown; init?: RequestInit }[] = [];
beforeEach(() => {
  logs.length = 0;
  requests.length = 0;
  process.env = { STRIPE_CONNECT_WEBHOOK_SECRET: key };
  console.log = line => { logs.push(String(line)); };
  syncBuiltinESMExports();
  globalThis.fetch = async (input, init) => {
    requests.push({ input, init });
    throw Error("offline");
  };
});
afterEach(() => {
  process.env = saved.env;
  globalThis.fetch = saved.fetch;
  console.log = saved.log;
  syncBuiltinESMExports();
  for (const log of logs) {
    const data = JSON.parse(log);
    assert.deepEqual(Object.keys(data).sort(), ["charge", "event", "intent", "ops", "outcome", "reads", "type"]);
    assert.ok(["verified", "failed"].includes(data.outcome));
    if (data.outcome === "verified") assert.equal(data.ops, "not-required");
    else assert.ok(["missing", "failed", "uncertain", "held", "delivered"].includes(data.ops));
    assert.ok(["payment_intent.succeeded", "charge.refunded"].includes(data.type));
    for (const field of ["charge", "intent", "event"]) assert.match(data[field], /^[0-9a-f]{32}$/);
    assert.ok(Number.isInteger(data.reads));
  }
});
type Options = { stream?: boolean; bytes?: Buffer; method?: string; duplicate?: boolean; signWith?: string; age?: number;
  old?: boolean; parsed?: boolean; receiver?: typeof module.default };
async function deliver(value: unknown, options: Options = {}) {
  const raw = Buffer.from(JSON.stringify(value, null, 2));
  const bytes = options.bytes ?? raw;
  const time = Math.floor(Date.now()/1000) - (options.old ? 301 : options.age ?? 0);
  const mac = createHmac("sha256", options.signWith ?? key).update(time + ".").update(raw).digest("hex");
  const sig = "t=" + time + ",v1=" + mac;
  const split = bytes.indexOf(Buffer.from("å")) + 1;
  const req = Object.assign(options.stream ? Readable.from([bytes.subarray(0, split), bytes.subarray(split)]) :
    { body: options.parsed ? value : bytes }, {
    method: options.method ?? "POST", headers: { "stripe-signature": sig },
    headersDistinct: { "stripe-signature": options.duplicate ? [sig, sig] : [sig] },
  });
  if (options.stream) Object.defineProperty(req, "body", { get() { throw Error("lazy parser"); } });
  let code = 0, body;
  const res = { setHeader() {}, status(n: number) { code = n; return res; }, json(data: unknown) { body = data; } };
  await (options.receiver ?? module.default)(req, res);
  assert.doesNotMatch(JSON.stringify(body ?? {}), /evt_|acct_|whsec_|[pc][ih]_|@|https?:/);
  return [code, body];
}

// Fault injection exists only in this test's in-memory copy, after bundling.
let instance = 0;
async function broken(firstOnly = false) {
  const needle = "async maybeSingle(){";
  assert.equal(js.split(needle).length, 2);
  const source = "let unavailable = true;\n" + js.replace(needle, needle +
    "if(unavailable){unavailable=" + !firstOnly + ";throw Error('offline');}");
  return (await load(source + "\n// instance " + ++instance)).default;
}

function simulatedReply(code: number, body: string, endpoint = url, redirected = false) {
  const response = new Response(body, { status: code, headers: { "content-type": "application/json" } });
  return Object.defineProperties(response, { url: { value: endpoint }, redirected: { value: redirected } });
}

describe("standalone Standard test receiver", () => {
  it("builds deterministically with the reviewed source and the actual handler", async () => {
    assert.equal((await buildReceiver()).js, built.js);
    assert.deepEqual(module.config, { api: { bodyParser: false } });
    assert.equal((await load(built.js)).default instanceof Function, true);
    assert.equal(built.js.includes(acct), false);
    assert.equal(built.js.includes("let unavailable = true"), false);
  });

  it("checks raw signatures and records only digests for a refund, payment and retry in parallel", async () => {
    Object.assign(process.env, ops, { STRIPE_SECRET_KEY: "invalid", STRIPE_WEBHOOK_SECRET: key,
      SUPABASE_URL: "https://invalid.example.test", SUPABASE_SERVICE_ROLE_KEY: "never" });
    const results = await Promise.all([deliver(event(true)), deliver(event(), { stream: true }), deliver(event())]);
    for (const result of results) assert.deepEqual(result, [200, { status: "verified" }]);
    assert.equal(requests.length, 0);
    assert.equal(logs.length, 3);
    for (const s of logs) {
      const row = JSON.parse(s);
      const refund = row.type === "charge.refunded";
      assert.equal(row.reads, refund ? 2 : 1);
      assert.equal(row.outcome, "verified");
      assert.equal(row.ops, "not-required");
      assert.equal(row.intent, hash(id).slice(0, 32));
      assert.equal(row.charge, hash(charge).slice(0, 32));
      assert.equal(row.event, hash(event(refund).id).slice(0, 32));
    }
  });

  it("rejects malformed, stale, live and platform deliveries without logging or alerting", async () => {
    Object.assign(process.env, ops);
    for (const options of [{ old: true }, { parsed: true }, { duplicate: true }, { signWith: "wrong" },
      { bytes: Buffer.from(JSON.stringify(event())) }, { bytes: Buffer.alloc(524289), stream: true }]) {
      assert.equal((await deliver(event(), options))[0], 400);
    }
    assert.equal((await deliver(event(), { method: "GET" }))[0], 405);
    assert.equal((await deliver({ ...event(), account: undefined }))[0], 400);
    assert.equal((await deliver({ ...event(), livemode: true }))[0], 403);
    assert.equal((await deliver({ ...event(), data: { object: { ...pi, livemode: true } } }))[0], 403);
    delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
    assert.equal((await deliver(event()))[0], 500);
    assert.deepEqual([requests.length, logs.length], [0, 0]);
  });

  it("ignores unrelated signed test activity without logging or sending", async () => {
    Object.assign(process.env, ops);
    const prod = (await load(built.js)).default;
    assert.deepEqual(await deliver(event(), { receiver: prod }), [200, { status: "ignored" }]);
    for (const probe of [{ ...event(), account: "acct_Other" }, { ...event(), type: "other.event" },
      { ...event(), data: { object: { ...pi, amount: 1010 } } }, { ...event(), data: { object: { ...pi, transfer_data: {} } } },
      { ...event(true), data: { object: { ...ch, amount_refunded: 999 } } }]) {
      assert.deepEqual(await deliver(probe), [200, { status: "ignored" }]);
    }
    assert.deepEqual([requests.length, logs.length], [0, 0]);
  });

  it("fails the first local lookup only, then accepts a fresh retry without a false operator dispatch", async () => {
    const receiver = await broken(true);
    assert.equal((await deliver(event(), { receiver, age: 30 }))[0], 500);
    assert.deepEqual(await deliver(event(), { receiver }), [200, { status: "verified" }]);
    assert.deepEqual(logs.map(line => JSON.parse(line).ops), ["missing", "not-required"]);
    assert.equal(requests.length, 0);
  });

  it("attempts one redacted POST only for authenticated failures, preserving HTTP 500 even on network loss", async () => {
    const receiver = await broken();
    Object.assign(process.env, ops);
    assert.equal((await deliver(event(), { receiver, signWith: "wrong" }))[0], 400);
    assert.equal((await deliver(event(), { receiver }))[0], 500);
    assert.equal(JSON.parse(logs[0]).ops, "uncertain");
    assert.equal(requests.length, 1);
    const { input, init } = requests[0];
    assert.equal(input, url);
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.body, '{"signal":"connect"}');
    assert.deepEqual(init?.headers, { "Content-Type": "application/json", Authorization: "Bearer " + jwt, "x-ops-token": token });
  });

  it("distinguishes confirmed, held, unconfirmed and invalid operator replies without acknowledging a failed Stripe lookup", async () => {
    const receiver = await broken();
    Object.assign(process.env, ops);
    for (const [status, body, expected, endpoint, redirected] of [
      [200, '{"stage":"delivered"}', "delivered"],
      [200, '{ "stage" : "held" }', "held"],
      [202, '{"stage":"accepted-unconfirmed"}', "uncertain"],
      [503, '{"stage":"uncertain"}', "uncertain"],
      [503, '{"stage":"blocked"}', "failed"],
      [200, '{"stage":"ready"}', "failed"],
      [200, '{"stage":"accepted-unconfirmed"}', "failed"],
      [202, '{"stage":"delivered"}', "failed"],
      [503, '{"stage":"delivered"}', "failed"],
      [200, '{"stage":"held","stage":"delivered"}', "failed"],
      [200, '{"stage":"delivered","extra":"private"}', "failed"],
      [200, '{"stage":"delivered"}', "failed", url + "/wrong"],
      [200, '{"stage":"delivered"}', "failed", url, true],
      [200, "malformed", "failed"],
    ] as const) {
      globalThis.fetch = async (input, init) => {
        requests.push({ input, init });
        return simulatedReply(status, body, endpoint, redirected);
      };
      assert.deepEqual(await deliver(event(), { receiver }), [500, { status: "failed" }]);
      assert.equal(requests.length, logs.length);
      assert.equal(JSON.parse(logs.at(-1)!).ops, expected);
    }
  });

  it("keeps a timeout uncertain, then accepts the freshly signed retry without repeating the operator POST", { timeout: 15_000 }, async () => {
    const receiver = await broken(true);
    Object.assign(process.env, ops);
    globalThis.fetch = (input, init) => {
      requests.push({ input, init });
      return new Promise((_, reject) => {
        const deadline = setTimeout(() => reject(Error("missing abort")), 10_000);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(deadline);
          reject(init.signal?.reason);
        }, { once: true });
      });
    };
    const start = Date.now();
    assert.deepEqual(await deliver(event(true), { receiver, age: 25, stream: true }), [500, { status: "failed" }]);
    assert.ok(Date.now() - start >= 6900);
    assert.equal(requests[0].init?.signal?.aborted, true);
    assert.deepEqual(await deliver(event(true), { receiver, age: 2, stream: true }), [200, { status: "verified" }]);
    assert.deepEqual(await deliver(event(true), { receiver, stream: true }), [200, { status: "verified" }]);
    assert.equal(requests.length, 1);
    assert.deepEqual(logs.map(line => JSON.parse(line).ops), ["uncertain", "not-required", "not-required"]);
    assert.equal(new Set(logs.map(line => JSON.parse(line).event)).size, 1);
  });

  it("distinguishes a first delivery from a held retry while the verified Stripe event still needs processing", async () => {
    const receiver = await broken();
    Object.assign(process.env, ops);
    globalThis.fetch = async (input, init) => {
      requests.push({ input, init });
      return simulatedReply(200, JSON.stringify({ stage: requests.length === 1 ? "delivered" : "held" }));
    };
    for (const age of [20, 1]) {
      assert.deepEqual(await deliver(event(), { receiver, stream: true, age }), [500, { status: "failed" }]);
    }
    assert.equal(requests.length, 2);
    assert.deepEqual(logs.map(line => JSON.parse(line).ops), ["delivered", "held"]);
    assert.equal(new Set(logs.map(line => JSON.parse(line).event)).size, 1);
  });

  it("blocks untrusted URL variants, expired or privileged credentials and incomplete operator setup", async () => {
    const receiver = await broken();
    for (const patch of [
      ...[url + "?a=1", url + "#fragment", url.replace("https:", "http:"), url.replace("://", "://x@"),
        url.replace(".co/", ".co:443/"), url.replace(project, "x".repeat(20)), url + "/extra"].map(TEST_OPS_URL => ({ TEST_OPS_URL })),
      { TEST_OPS_TOKEN: "invalid" }, { TEST_OPS_ANON_JWT: anon(project, "service_role") },
      { TEST_OPS_ANON_JWT: anon(project, "anon", 123) }, { TEST_OPS_ANON_JWT: "" },
    ]) {
      Object.assign(process.env, ops, patch);
      assert.equal((await deliver(event(true), { receiver }))[0], 500);
    }
    assert.equal(requests.length, 0);
  });
});
