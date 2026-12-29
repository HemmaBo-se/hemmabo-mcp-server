/** Offline exercise of the test runner. Synthetic accounts, provider ledger and signed-delivery observer. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

type Row = Record<string, any>;
type RequestLog = { path: string; method: string; headers: Headers; form: URLSearchParams; url: URL; init?: RequestInit };
type Result = { mode: string; ok: boolean; steps: { name: string; ok: boolean }[] };
const script = new URL("../scripts/muse-test-run.mjs", import.meta.url);
const connected = "/v1/accounts";
const standard = "standard-transport";
const accounts = { platform: "acct_SyntheticPlatform", host: "acct_1HostOwnTest" };
const key = "sk_test_SyntheticOnly00000000000000000000";
const token = "spt_FixtureOnly8";
const intent = "pi_Isolated8";
const charge = "ch_Isolated8";
const refund = "re_Isolated8";
const shared = "/v1/test_helpers/shared_payment/granted_tokens";
const grantPath = "/v1/shared_payment/granted_tokens/" + token;
const revokePath = shared + "/" + token + "/revoke";
const create = "/v1/payment_intents";
const refunds = "/v1/refunds";
const piPath = create + "/" + intent;
const host = "/v1/accounts/" + accounts.host;
const original = globalThis.fetch;
let escaped = 0;
beforeEach(() => {
  escaped = 0;
  globalThis.fetch = async () => { escaped++; throw Error("non-fixture network refused"); };
});
afterEach(() => {
  globalThis.fetch = original;
  assert.equal(escaped, 0);
});

function fixture(standardTransport = false) {
  const calls: RequestLog[] = [], observers: Row[] = [], waits: unknown[][] = [];
  let closes = 0;
  let grant: Row | undefined;
  const now = Math.floor(Date.now() / 1000);
  const c: Row = {
    id: charge, object: "charge", created: now, status: "succeeded", paid: true, captured: true, livemode: false,
    amount: 1000, amount_captured: 1000, amount_refunded: 0, refunded: false, payment_intent: intent, currency: "sek",
    application_fee: null, application_fee_amount: null, transfer_data: null, on_behalf_of: null, customer: null,
    payment_method_details: { type: "card", card: { brand: "visa" } },
  };
  const pi: Row = {
    id: intent, object: "payment_intent", created: now, status: "succeeded", livemode: false,
    amount: 1000, amount_received: 1000, currency: "sek", customer: null, metadata: {}, latest_charge: c,
    application_fee_amount: null, transfer_data: null, on_behalf_of: null,
  };
  const re: Row = {
    id: refund, object: "refund", status: "succeeded", charge, payment_intent: intent, currency: "sek",
    amount: 1000, created: now, metadata: {},
  };
  const f = {
    calls, observers, waits, pi, charge: c, refund: re, controlGrant: undefined as Row | undefined,
    get closes() { return closes; },
    received: { payment: true, refund: true },
    edit: (_request: RequestLog, _body: Row): Response | void => {},
    onWait: () => {},
    onListen: () => {},
    onReconcile: (_facts: Row) => "a".repeat(64),
    onClose: () => {},
    by(path: string, method = "POST") { return calls.filter(r => r.method === method && r.path === path); },
  };
  const listen = async (options: Row) => {
    observers.push(options);
    f.onListen();
    return {
      async close() { closes++; f.onClose(); },
      async reconcile(facts: Row) { return f.onReconcile(facts); },
      async waitForPaymentAndRefund(...args: unknown[]) { waits.push(args); f.onWait(); return f.received; },
    };
  };
  const transport: typeof fetch = async (target, init) => {
    const url = new URL(String(target));
    const req = { path: url.pathname, method: init?.method ?? "GET", headers: new Headers(init?.headers),
      form: new URLSearchParams(String(init?.body ?? "")), url, init };
    calls.push(req);
    let response: Row;
    const seller = standardTransport ? {
      object: "account", type: "standard", charges_enabled: false, id: accounts.host,
      email: "fixture@example.test", metadata: { hemmabo_payment_route: "direct_charge" },
      controller: { is_controller: true, stripe_dashboard: { type: "full" },
        fees: { payer: "account" }, losses: { payments: "stripe" } },
      capabilities: { card_payments: "inactive" },
    } : { object: "account", type: "express", charges_enabled: true, id: accounts.host,
      controller: { is_controller: true, stripe_dashboard: { type: "express" } },
      capabilities: { card_payments: "active" }, business_profile: { name: "Synthetic (TEST)" } };
    if (req.path === connected) {
      response = { object: "list", data: [seller], has_more: false };
    } else if (req.path === "/v1/account" || req.path === host) {
      response = req.path === host ? seller : { object: "account", id: accounts.platform };
    } else if (req.path === shared) {
      response = { id: token, object: "shared_payment.granted_token", livemode: false, deactivated_at: null,
        usage_limits: { currency: req.form.get("usage_limits[currency]"), max_amount: Number(req.form.get("usage_limits[max_amount]")),
          expires_at: Number(req.form.get("usage_limits[expires_at]")) } };
      grant = structuredClone({ ...response, deactivated_reason: null, usage_details: { amount_captured: { currency: "sek", value: 0 } } });
    } else if (f.controlGrant && req.path === grantPath) {
      response = structuredClone(f.controlGrant);
    } else if (grant && (req.path === grantPath || req.path === revokePath)) {
      if (req.path === revokePath) Object.assign(grant, { deactivated_at: now, deactivated_reason: "revoked" });
      response = structuredClone(grant);
    } else if (req.path === create) {
      for (const [k, v] of req.form) {
        const match = /^metadata\[(\w+)\]$/.exec(k);
        if (match) pi.metadata[match[1]] = v;
      }
      if (req.form.has("metadata[property_id]")) c.metadata = structuredClone(pi.metadata);
      response = structuredClone(pi);
    } else if (req.path === piPath) {
      response = structuredClone(pi);
    } else if (req.path === refunds && req.method === "POST") {
      Object.assign(c, { amount_refunded: 1000, refunded: true });
      response = structuredClone(re);
    } else if (req.path === refunds) {
      response = { object: "list", url: refunds, has_more: false, data: c.refunded ? [structuredClone(re)] : [] };
    } else {
      throw Error("Unexpected route in isolated provider");
    }
    return f.edit(req, response) ?? Response.json(response);
  };
  const run = async (scenario = "card", patch: Row = {}) => {
    const { runDrill } = await import(script.href);
    const result: Result = await runDrill({ scenario, accounts, key, transport, listen, ...patch });
    assert.equal(result.mode, "test");
    assert.equal(typeof result.ok, "boolean");
    const keys = ["mode", "ok", "steps"];
    if (scenario === "standard-ledger" && result.ok) {
      assert.equal((result as Row).deliveryDigest, "a".repeat(64));
      keys.unshift("deliveryDigest");
    }
    assert.deepEqual(Object.keys(result).sort(), keys);
    for (const step of result.steps) {
      assert.deepEqual(Object.keys(step).sort(), ["name", "ok"]);
      assert.equal(typeof step.name, "string");
      assert.equal(typeof step.ok, "boolean");
    }
    const report = JSON.stringify(result);
    assert.doesNotMatch(report, /acct_|sk_(?:test|live)_|rk_(?:test|live)_|spt_|pi_|ch_Isolated|re_Isolated|@|provider-private|whsec_|https?:/);
    for (const req of calls) {
      assert.equal(req.url.origin, "https://api.stripe.com");
      assert.ok(["/v1/account", connected, host, shared, create, piPath, refunds, grantPath, revokePath].includes(req.path));
      assert.equal(req.headers.get("authorization"), "Bearer " + key);
      assert.equal(req.headers.get("stripe-account"), ["/v1/account", connected, host].includes(req.path) ? null : accounts.host);
      assert.equal(req.init?.redirect, "error");
      assert.ok(req.init?.signal);
    }
    return result;
  };
  return Object.assign(f, { run });
}

describe("Isolated Stripe sandbox runner", () => {
  it("CLI refuses unsafe local and hosted invocations before networking or installing anything", () => {
    const guard = "data:text/javascript," + encodeURIComponent(`
      import { Socket } from 'node:net';
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      const forbidden = () => { process.stderr.write('unexpected-connection'); process.exit(83); };
      globalThis.fetch = forbidden;
      Socket.prototype.connect = forbidden;
      childProcess.execFileSync = childProcess.spawn = forbidden;
      syncBuiltinESMExports();
    `);
    const hosted = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REPOSITORY: "HemmaBo-se/hemmabo-mcp-server" };
    const denied: [string[], NodeJS.ProcessEnv][] = [
      [["--card"], { STRIPE_TEST_SECRET_KEY: "" }], [["--spt"], { STRIPE_TEST_SECRET_KEY: "sk_live_FakeProviderKey" }],
      [["--live"], {}], [[], {}], [["--spt"], { MUSE_TEST_PROFILE: "provider-private" }],
      [[], { ...hosted, GITHUB_EVENT_NAME: "pull_request" }], [[], { ...hosted, GITHUB_REPOSITORY: "other/fork" }],
      [["--card"], hosted], [[], hosted], [["--spt-inspect"], hosted],
      [["--standard-transport"], { MUSE_TEST_SCENARIO: standard }],
      [["--spt"], { MUSE_TEST_SCENARIO: standard }],
      [["--spt-control"], {}], [["--spt"], { SPT_CONTROL_TOKEN: token }],
      [[], { ...hosted, MUSE_TEST_SCENARIO: "spt-control", SPT_CONTROL_TOKEN: token,
        SPT_CONTROL_AGENT_PROFILE: "profile_test_SyntheticAgent", SPT_CONTROL_PERCENT: "0" }],
      [[], { ...hosted, MUSE_TEST_SCENARIO: standard, MUSE_TEST_PROFILE: "provider-private" }],
      [[], { ...hosted, MUSE_TEST_SCENARIO: standard, STRIPE_TEST_SECRET_KEY: "sk_live_FakeProviderKey" }],
      [[], { ...hosted, MUSE_TEST_SCENARIO: standard, GITHUB_EVENT_NAME: "push" }],
      [[], { ...hosted, MUSE_TEST_SCENARIO: "card" }], [[], { ...hosted, MUSE_TEST_SCENARIO: "standard-transport " }],
      [[], { ...hosted, MUSE_TEST_SCENARIO: "" }],
    ];
    for (const [args, patch] of denied) {
      const child = spawnSync(process.execPath, ["--import", guard, fileURLToPath(script), ...args], {
        cwd: fileURLToPath(new URL("../", script)), env: { PATH: process.env.PATH, STRIPE_TEST_SECRET_KEY: key, ...patch },
        encoding: "utf8", timeout: 15_000,
      });
      assert.ifError(child.error);
      assert.equal(child.signal, null);
      assert.equal(child.status, 1);
      assert.equal(JSON.parse(child.stdout).ok, false);
      assert.doesNotMatch(child.stdout + child.stderr, /unexpected-connection|sk_(?:test|live)_|acct_|spt_|provider-private/);
    }
  });

  for (const scenario of ["card", "spt", standard]) it("checks account, direct charge, full refund and both signed deliveries for " + scenario, async () => {
    const f = fixture(scenario === standard);
    const result = await f.run(scenario);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(result.steps.length > 0 && result.steps.every(step => step.ok));
    assert.deepEqual(f.calls.slice(0, 3).map(r => r.path), ["/v1/account", connected, host]);
    assert.deepEqual([f.by(create).length, f.by(refunds).length, f.by(shared).length], [1, 1, scenario === "spt" ? 1 : 0]);
    const payment = f.by(create)[0].form;
    assert.equal(payment.get("amount"), "1000");
    assert.equal(payment.get("currency"), "sek");
    assert.equal(payment.get("confirm"), "true");
    for (const field of ["customer", "application_fee_amount", "transfer_data[destination]", "on_behalf_of", "receipt_email"]) {
      assert.equal(payment.has(field), false);
    }
    assert.equal(f.by(refunds)[0].form.get("payment_intent"), intent);
    assert.equal(f.by(refunds)[0].form.get("amount"), "1000");
    const writes = f.calls.filter(r => r.method === "POST");
    assert.equal(new Set(writes.map(r => r.headers.get("idempotency-key"))).size, writes.length);
    for (const req of f.calls.filter(r => r.method === "POST")) {
      assert.ok(req.headers.get("idempotency-key"));
      assert.match(req.headers.get("content-type")!, /application\/x-www-form-urlencoded/);
    }
    if (scenario !== "spt") {
      assert.equal(payment.get("payment_method"), "pm_card_visa");
      assert.deepEqual([...payment.keys()].sort(), ["amount", "confirm", "currency", "expand[]",
        "metadata[booking_id]", "payment_method", "payment_method_types[]"]);
      if (scenario === standard) {
        assert.match(result.steps[1].name, /Standard test fixture for transport only/);
        assert.match(result.steps.at(-1)!.name, /signed Standard test payment and refund/);
        assert.equal(result.steps.some(s => /SPT|guest form/.test(s.name)), false);
      }
    } else {
      const grant = f.by(shared)[0];
      const preflight = f.by(grantPath, "GET")[0];
      assert.ok(f.calls.indexOf(grant) < f.calls.indexOf(preflight) && f.calls.indexOf(preflight) < f.calls.indexOf(f.by(create)[0]));
      assert.equal(preflight.headers.get("stripe-version"), grant.headers.get("stripe-version"));
      assert.ok(result.steps.some(x => x.name.includes("visibility unverified")));
      assert.equal(grant.form.get("payment_method"), "pm_card_visa");
      assert.equal(grant.form.get("usage_limits[currency]"), "sek");
      assert.equal(grant.form.get("usage_limits[max_amount]"), "1000");
      assert.ok(Number(grant.form.get("usage_limits[expires_at]")) > Math.floor(Date.now() / 1000));
      assert.equal(payment.get("payment_method_data[shared_payment_granted_token]"), token);
      assert.equal(payment.has("payment_method"), false);
      assert.ok(grant.headers.get("stripe-version"));
      assert.equal(f.by(create)[0].headers.get("stripe-version"), grant.headers.get("stripe-version"));
    }
    const reads = f.by(piPath, "GET");
    assert.ok(reads.length >= 1);
    for (const read of reads) assert.equal(read.url.searchParams.get("expand[]"), "latest_charge");
    const lists = f.by(refunds, "GET");
    assert.ok(lists.length >= 2);
    assert.ok(f.calls.indexOf(lists[0]) < f.calls.indexOf(f.by(refunds)[0]));
    assert.ok(f.calls.indexOf(lists.at(-1)!) > f.calls.indexOf(f.by(refunds)[0]));
    for (const list of lists) {
      assert.equal(list.url.searchParams.get("payment_intent"), intent);
      assert.equal(list.url.searchParams.get("limit"), "100");
    }
    assert.deepEqual(f.observers, [{ key, account: accounts.host }]);
    assert.deepEqual(f.waits, [[intent, 90000, charge]]);
    assert.equal(f.closes, 1);
  });

  it("keeps the pinned Standard transport isolated from card eligibility, SPT and booking", async () => {
    for (const scenario of ["spt", "card", standard]) {
      const f = fixture(scenario !== standard);
      assert.equal((await f.run(scenario)).ok, false);
      assert.equal(f.calls.some(r => r.method === "POST"), false);
      assert.equal(f.observers.length, 0);
    }
    for (const patch of [{ accounts: undefined }, { accounts: { ...accounts, platform: "acct_Other" } },
      { accounts: { ...accounts, host: "acct_Other" } }, { key: "sk_live_FakeProviderKey" }]) {
      const f = fixture(true);
      assert.equal((await f.run(standard, patch)).ok, false);
      assert.equal(f.calls.some(r => r.method === "POST"), false);
      assert.equal(f.observers.length, 0);
    }
  });

  it("checks the exact Standard fixture in the test connection list and the independent account read", async () => {
    for (const path of [connected, host]) {
      for (const patch of [
        { object: "other" }, { id: "acct_Other" }, { type: "express" }, { charges_enabled: true },
        { capabilities: { card_payments: "active" } }, { capabilities: null },
        { email: "fixture@example.test.invalid" }, { email: "other@example.test@exAmple.test" }, { email: null },
        { metadata: { hemmabo_payment_route: "other" } }, { metadata: null },
        { controller: { is_controller: false } }, { controller: { stripe_dashboard: { type: "express" } } },
        { controller: { fees: { payer: "application" } } }, { controller: { losses: { payments: "application" } } },
      ]) {
        const f = fixture(true);
        f.edit = (request, data) => {
          if (request.path !== path) return;
          const account = path === connected ? data.data[0] : data;
          if (patch.controller) Object.assign(account.controller, patch.controller);
          else Object.assign(account, patch);
        };
        assert.equal((await f.run(standard)).ok, false);
        assert.equal(f.calls.some(r => r.method === "POST"), false);
        assert.equal(f.observers.length, 0);
      }
    }
  });

  it("fails Standard transport on provider refusal, incomplete refund or missing signed delivery without fallback", async () => {
    for (const failed of ["payment", "refund", "delivery"]) {
      const f = fixture(true);
      f.edit = (r, data) => {
        if (failed === "payment" && r.path === create) return Response.json({ error: "provider-private" }, { status: 403 });
        if (failed === "refund" && r.path === refunds && r.method === "POST") data.status = "pending";
      };
      if (failed === "delivery") f.received.refund = false;
      assert.equal((await f.run(standard)).ok, false);
      assert.deepEqual([f.by(shared).length, f.by(create).length, f.by(refunds).length], [0, 1, failed === "payment" ? 0 : 1]);
      assert.equal(f.waits.length, failed === "delivery" ? 1 : 0);
      assert.equal(f.closes, 1);
    }
  });

  it("blocks live or malformed keys and unsupported modes before any request", async () => {
    for (const bad of ["", "sk_live_Fake", "rk_live_Fake", "sk_test_x", "not-a-key", key + "\r\nOther: value"]) {
      const f = fixture();
      assert.equal((await f.run("card", { key: bad })).ok, false);
      assert.deepEqual([f.calls.length, f.observers.length], [0, 0]);
    }
    for (const scenario of ["live", "transfer", ""]) {
      const f = fixture();
      assert.equal((await f.run(scenario)).ok, false);
      assert.deepEqual([f.calls.length, f.observers.length], [0, 0]);
    }
  });

  it("never creates a token or payment with a different platform, wrong host or disabled seller", async () => {
    for (const [path, patch] of [
      ["/v1/account", { id: "acct_WrongPlatform" }], [host, { id: "acct_WrongHost" }],
      [host, { type: "standard" }], [host, { charges_enabled: false }], [host, { controller: null }],
      [host, { business_profile: { name: "Other" } }], [host, { business_profile: { name: "Synthetic TEST" } }], [host, { capabilities: { card_payments: "inactive" } }],
      [connected, { data: [] }], [connected, { data: [{ id: accounts.host }, { id: accounts.host }] }],
    ] as const) {
      const f = fixture();
      f.edit = (r, data) => { if (r.path === path) Object.assign(data, patch); };
      assert.equal((await f.run("spt")).ok, false);
      assert.equal(f.calls.some(r => r.method === "POST"), false);
    }
  });

  it("keeps injected accounts offline and refuses identical or malformed account IDs", async () => {
    for (const patch of [
      { accounts: { ...accounts, host: accounts.platform } }, { accounts: { ...accounts, host: "acct_bad/path" } },
      { transport: undefined }, { listen: undefined },
    ]) {
      const f = fixture();
      assert.equal((await f.run("card", patch)).ok, false);
      assert.equal(f.calls.some(r => r.method === "POST"), false);
      assert.equal(f.observers.length, 0);
    }
  });

  it("rejects malformed, disabled, live and incorrectly bounded SPTs without falling back to card", async () => {
    for (const patch of [
      { id: "pi_Wrong" }, { livemode: true }, { deactivated_at: 1 }, { object: "wrong" },
      { usage_limits: { currency: "usd", max_amount: 1000, expires_at: 1 } }, { usage_limits: null },
    ]) {
      const f = fixture();
      f.edit = (r, data) => { if (r.path === shared) Object.assign(data, patch); };
      assert.equal((await f.run("spt")).ok, false);
      assert.equal(f.by(create).length, 0);
      assert.equal(f.closes, f.observers.length);
    }
  });

  it("never reports success for incomplete payment or refund evidence", async () => {
    for (const [path, method, patch] of [
      [piPath, "GET", { livemode: true }], [piPath, "GET", { id: "pi_Foreign" }],
      [piPath, "GET", { amount_received: 999 }], [piPath, "GET", { currency: "usd" }],
      [piPath, "GET", { customer: "cus_Foreign" }], [piPath, "GET", { metadata: { booking_id: "different" } }],
      [piPath, "GET", { transfer_data: { destination: "acct_Other" } }],
      [piPath, "GET", { application_fee_amount: 1 }], [piPath, "GET", { latest_charge: null }],
      [refunds, "GET", { has_more: true }], [refunds, "GET", { data: [] }],
      [refunds, "POST", { status: "pending" }], [refunds, "POST", { amount: 999 }],
      [refunds, "POST", { id: "invalid" }], [refunds, "POST", { payment_intent: "pi_Foreign" }],
      [refunds, "POST", { charge: "ch_Foreign" }], [refunds, "POST", { currency: "usd" }],
    ] as const) {
      const f = fixture();
      f.edit = (r, data) => { if (r.path === path && r.method === method) Object.assign(data, patch); };
      assert.equal((await f.run()).ok, false, JSON.stringify([path, method, patch]));
      assert.ok(f.by(refunds).length <= 1);
      assert.equal(f.closes, f.observers.length);
    }
  });

  it("never attempts a second refund or refunds an unrelated or non-direct charge", async () => {
    for (const patch of [
      { payment_intent: "pi_Foreign" }, { livemode: true }, { application_fee: "fee_Other" },
      { on_behalf_of: "acct_Other" }, { amount_captured: 999 }, { captured: false }, { paid: false },
      { refunded: true }, { amount_refunded: 1 },
    ]) {
      const f = fixture();
      Object.assign(f.charge, patch);
      assert.equal((await f.run()).ok, false);
      assert.equal(f.by(refunds).length, 0);
    }
    const existing = fixture();
    existing.edit = (r, data) => {
      if (r.path === refunds && r.method === "GET") data.data = [existing.refund];
    };
    assert.equal((await existing.run()).ok, false);
    assert.equal(existing.by(refunds).length, 0);
  });

  it("requires one exact matching refund in a complete final ledger", async () => {
    for (const fault of ["duplicate", "other", "partial", "truncated"]) {
      const f = fixture();
      f.edit = (r, data) => {
        if (r.path !== refunds || r.method !== "GET" || !f.charge.refunded) return;
        if (fault === "duplicate") data.data.push(data.data[0]);
        if (fault === "other") data.data[0].id = "re_Foreign";
        if (fault === "partial") data.data[0].amount = 999;
        if (fault === "truncated") data.has_more = true;
      };
      assert.equal((await f.run()).ok, false);
      assert.equal(f.by(refunds).length, 1);
    }
  });

  it("refuses success after a transient inspection failure, but cleans up a freshly verified test payment", async () => {
    const f = fixture();
    f.edit = r => {
      if (r.path === piPath && f.by(piPath, "GET").length === 1) return new Response(null, { status: 503 });
    };
    assert.equal((await f.run()).ok, false);
    assert.equal(f.by(refunds).length, 1);
    assert.equal(f.charge.refunded, true);
    assert.equal(f.closes, 1);
  });

  it("requires both deliveries and closes the observer after a timeout", async () => {
    for (const missing of ["payment", "refund", "timeout"]) {
      const f = fixture();
      if (missing === "timeout") f.onWait = () => { throw Error("provider-private " + token); };
      else f.received = { payment: missing !== "payment", refund: missing !== "refund" };
      assert.equal((await f.run()).ok, false);
      assert.equal(f.closes, 1);
      assert.equal(f.by(refunds).length, 1);
    }
    const f = fixture();
    f.onClose = () => { throw Error("provider-private " + key); };
    assert.equal((await f.run()).ok, false);
    assert.equal(f.closes, 1);
  });

  it("redacts provider errors, lost responses and exceptions and never starts without a listener", async () => {
    for (const fault of ["listen", "http", "network", "parse"]) {
      const f = fixture();
      const secret = "provider-private " + [key, token, accounts.host, "guest@example.test"].join(" ");
      if (fault === "listen") f.onListen = () => { throw Error(secret); };
      else f.edit = req => {
        if (req.path !== create) return;
        if (fault === "network") throw Error(secret);
        if (fault === "parse") return new Response(secret);
        return Response.json({ error: { message: secret } }, { status: 402 });
      };
      assert.equal((await f.run()).ok, false);
      if (fault === "listen") assert.equal(f.by(create).length, 0);
      else assert.equal(f.closes, 1);
    }
  });
});

describe("Unredeemed test grant inspection", () => {
  const valid = "spt-inspect";
  it("only creates, reads, revokes and verifies one token on the same seller, without a listener or a payment", async () => {
    const f = fixture();
    const result = await f.run(valid);
    assert.ok(result.ok);
    assert.ok(result.steps.some(x => x.name.includes("visibility unverified")));
    assert.equal(f.observers.length, 0);
    const calls = f.calls.slice(3);
    assert.deepEqual(calls.map(x => [x.method,x.path]), [
      ["POST", shared], ["GET", grantPath], ["POST", revokePath], ["GET", grantPath],
    ]);
    const { SPT_API_VERSION_DEFAULT } = await import("./stripe.js");
    for (const r of calls) {
      assert.equal(r.headers.get("stripe-version"), SPT_API_VERSION_DEFAULT);
      assert.equal(r.headers.get("stripe-account"), accounts.host);
      assert.equal(r.url.search, "");
    }
    assert.equal(calls[0].form.get("payment_method"), "pm_card_visa");
    assert.equal(calls[0].form.get("usage_limits[max_amount]"), "1000");
    assert.equal(calls[2].form.toString(), "");
    assert.ok(calls[2].headers.get("idempotency-key"));
    assert.notEqual(calls[2].headers.get("idempotency-key"), calls[0].headers.get("idempotency-key"));
  });

  for (const [label, patch] of Object.entries({
    explicitZero: { referral_fee_details: { rate: { type: "percentage", percentage: 0 } } },
    fee: { referral_fee_details: { rate: { type: "percentage", percentage: 2.5 } } },
    malformed: { referral_fee_details: {} }, nullTerms: { referral_fee_details: null },
    mismatched: { id: "spt_Other" }, live: { livemode: true }, expired: { deactivated_reason: "expired" },
    used: { usage_details: { amount_captured: {value: 1, currency: "sek"} } }, unreadable: {}, lostResponse: {},
  })) it("stops and retires only its own grant on " + label, async () => {
    const f = fixture();
    f.edit = (req,reply) => {
      if(req.path !== grantPath || reply.deactivated_at !== null) return;
      if(label === "unreadable") return Response.json({ error: "provider-private" }, {status: 403});
      if(label === "lostResponse") throw Error("provider-private");
      Object.assign(reply,patch);
    };
    assert.equal((await f.run(valid)).ok,false);
    assert.deepEqual([f.by(revokePath).length,f.by(grantPath,"GET").length,f.by(create).length,f.by(refunds).length,f.observers.length],[1,2,0,0,0]);
  });
  for (const kind of ["unsafeId","liveGrant","wrongAccount","lostRevoke","stillUsable"]) it("cannot pass on "+kind, async () => {
    const f = fixture();
    f.edit = (req,reply) => {
      if(kind==="unsafeId" && req.path===shared) reply.id="spt_Bad/extra";
      if(kind==="liveGrant" && req.path===shared) reply.livemode=true;
      if(kind==="wrongAccount" && req.path===host) reply.id="acct_Other";
      if(kind==="lostRevoke" && req.path===revokePath) throw Error("provider-private");
      if(kind==="stillUsable" && req.path===grantPath && reply.deactivated_at) reply.deactivated_reason=null;
    };
    const result=await f.run(valid);
    assert.equal(result.ok,false);
    const issued=["lostRevoke","stillUsable"].includes(kind);
    assert.deepEqual([f.by(revokePath).length,f.by(grantPath,"GET").length,f.by(create).length,f.by(refunds).length,f.observers.length],
      [Number(issued),issued?2:0,0,0,0]);
    if(kind==="lostRevoke") assert.equal(result.steps.at(-1)?.ok,true);
  });
});

describe("issuer-supplied test control, read only", () => {
  const scenario = "spt-control";
  const profile = "profile_test_SyntheticAgent";
  const control = { profile, token, percent: "2.50" };
  const make = (percent: number = 2.5) => {
    const f = fixture();
    f.controlGrant = {
      object: "shared_payment.granted_token", id: token, livemode: false,
      deactivated_at: null, deactivated_reason: null,
      usage_details: { amount_captured: { currency: "sek", value: 0 } },
      usage_limits: { currency: "sek", expires_at: Math.floor(Date.now()/1000) + 600, max_amount: 1000 },
      agent_details: { network_business_profile: profile },
      referral_fee_details: { rate: { type: "percentage", percentage: percent } },
    };
    return f;
  };
  for (const percent of ["0", "0.01", "2.50", "50"]) it("matches the explicit control rate " + percent + " without a write", async () => {
    const f = make(Number(percent));
    const result = await f.run(scenario, { control: { ...control, percent } });
    assert.ok(result.ok);
    assert.match(result.steps.at(-1)!.name, /invoice recipient unverified/);
    assert.doesNotMatch(JSON.stringify(result), /profile_test_|SyntheticAgent|2\.5/);
    assert.equal(f.observers.length, 0);
    assert.deepEqual(f.calls.map(r => [r.method,r.path]), [
      ["GET", "/v1/account"], ["GET", connected], ["GET", host], ["GET", grantPath],
    ]);
    const r = f.calls.at(-1)!;
    assert.equal(r.headers.get("stripe-version"), (await import("./stripe.js")).SPT_API_VERSION_DEFAULT);
    assert.equal(r.headers.get("stripe-account"), accounts.host);
    assert.equal(r.url.search, "");
    assert.equal(r.init?.body, undefined);
    assert.equal(r.init?.cache, "no-store");
  });
  it("rejects unsafe inputs and a control passed to another scenario before networking", async () => {
    for (const patch of [
      { profile: "profile_live_One" }, { profile: "" }, { token: "spt_other?x" }, { token: "spt_Bad/extra" },
      ...["", "0x0", "-1", "0.001", "0.100", "50.01", "51", "1e1", 0, "0 ", "05"].map(percent => ({ percent })),
    ]) {
      const f = make();
      assert.equal((await f.run(scenario, { control: { ...control, ...patch } })).ok, false);
      assert.equal(f.calls.length, 0);
    }
    for (const other of ["spt", "card", "spt-inspect", standard, "standard-ledger"]) {
      const f = make();
      assert.equal((await f.run(other, { control })).ok, false);
      assert.deepEqual([f.calls.length,f.observers.length], [0,0]);
    }
  });
  for (const [label, patch] of Object.entries({
    absent: { referral_fee_details: undefined }, unknown: { referral_fee_details: null },
    mismatched: { referral_fee_details: { rate: { type: "percentage", percentage: 0 } } },
    malformed: { referral_fee_details: { rate: { type: "percentage", percentage: "2.5" } } },
    wrongType: { referral_fee_details: { rate: { type: "fixed", percentage: 2.5 } } },
    wrongAgent: { agent_details: { network_business_profile: "profile_test_Other" } }, missingAgent: { agent_details: null },
    wrongToken: { id: "spt_Another" }, live: { livemode: true }, revoked: { deactivated_at: 4 },
    used: { usage_details: { amount_captured: { currency: "sek", value: 1 } } },
    expired: { usage_limits: { currency: "sek", expires_at: 1, max_amount: 1000 } },
    denied: {}, interrupted: {},
  })) it("stops without a write or fallback on " + label, async () => {
    const f = make();
    f.edit = (r, reply) => {
      if (r.path !== grantPath) return;
      if (label === "denied") return Response.json({ error: "provider-private" }, {status: 403});
      if (label === "interrupted") throw Error("provider-private");
      Object.assign(reply, patch);
    };
    assert.equal((await f.run(scenario, { control })).ok, false);
    assert.ok(f.calls.every(r => r.method === "GET"));
    assert.deepEqual([f.by(grantPath, "GET").length, f.observers.length], [1,0]);
  });
});

describe("test helper preflight before redemption", () => {
  for (const path of [shared, grantPath]) for (const terms of [null, {}, ...[0,2.5].map(percentage => ({rate:{type:"percentage",percentage}}))]) {
    it("stops on any explicit terms at " + (path === shared ? "creation" : "read") + " " + JSON.stringify(terms), async () => {
      const f = fixture();
      f.edit = (r, reply) => { if (r.path === path && !reply.deactivated_at) reply.referral_fee_details = terms; };
      const result = await f.run("spt");
      assert.equal(result.ok, false);
      assert.deepEqual([f.by(revokePath).length, f.by(create).length, f.by(refunds).length, f.closes], [1,0,0,1]);
      assert.equal(result.steps.at(-1)?.ok, true);
    });
  }
  it("revokes its own grant without a payment when the preflight cannot be read", async () => {
    const f = fixture();
    f.edit = (r,reply) => { if (r.path === grantPath && !reply.deactivated_at) throw Error("provider-private"); };
    assert.equal((await f.run("spt")).ok, false);
    assert.deepEqual([f.by(revokePath).length, f.by(create).length, f.by(refunds).length], [1,0,0]);
  });
});

describe("explicit Standard ledger test", () => {
  it("binds the signed pair to a synthetic booking and projects only the verified post-refund reads", async () => {
    const f = fixture(true);
    let facts: Row | undefined;
    f.charge.billing_details = { name: "private" };
    f.pi.client_secret = "private";
    f.onReconcile = value => { facts = value; return "a".repeat(64); };
    const result = await f.run("standard-ledger");
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(facts);
    const meta = facts.pi.metadata;
    assert.equal(meta.booking_id, f.observers[0].ledger.booking);
    assert.equal(meta.property_id, f.observers[0].ledger.property);
    assert.notEqual(meta.booking_id, meta.property_id);
    assert.equal(meta.agent_checkout, "muse");
    assert.equal(meta.payment_route, "direct_charge");
    assert.deepEqual(meta, facts.pi.latest_charge.metadata);
    assert.equal(facts.pi.latest_charge.amount_refunded, 1000);
    assert.equal(facts.refund.id, refund);
    assert.doesNotMatch(JSON.stringify(facts), /private|billing_details|client_secret|sk_test|@/);
    assert.deepEqual(f.calls.filter(r => r.method === "POST").map(r => r.path), [create, refunds]);
  });
  it("does not start on an Express fixture, or continue after a ledger error", async () => {
    const other = fixture();
    assert.equal((await other.run("standard-ledger")).ok, false);
    assert.equal(other.by(create).length, 0);
    const f = fixture(true);
    f.onReconcile = () => { throw Error("provider-private"); };
    assert.equal((await f.run("standard-ledger")).ok, false);
    assert.deepEqual(f.calls.filter(r => r.method === "POST").map(r => r.path), [create, refunds]);
    assert.equal(f.closes, 1);
  });
});
