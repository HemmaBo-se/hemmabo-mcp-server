#!/usr/bin/env node
// Isolated Stripe test. In Actions only the existing manual test workflow
// may run it. Do not select SPT without prior platform and seller approval.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startConnectListener } from "./muse-connect-listener.mjs";

const api = "https://api.stripe.com/v1/";
const hash = value => createHash("sha256").update(value).digest("hex");
const standardTransportHash = "a36d699985faab9ba27bfcdc5024636870edda0c813c84f0ce98e9f94227121b";
const testHostHash = "c294c73346bc0d31bb7f231ce6eacf32b5f9eeec95fdeda53b49eb62f03b49cf";
const platformHash = "4f6cffcfae63b231188c9d35751e760bcc9363b2c77afe0c76ad78d450dcc0ea";
const sandboxHash = "80e194a68e1de21db65d916ed57cb0c124a48c4c777026c5802473957ef28146";
const sandboxHostHash = "cb5a69f77dbd5c9679912d1000b5249e0396a5af6dbb92f746e4c9704768a3d9";
const testKey = key => typeof key === "string" && /^(?:sk|rk)_test_[a-zA-Z0-9]{12,}$/.test(key);
const accountId = id => typeof id === "string" && /^acct_[A-Za-z0-9]+$/.test(id);
function check(ok) { if (!ok) throw new Error("Unverified test result"); }

// Fetch only the pinned Linux release on the disposable hosted runner.
// No inherited credentials, profile, config, or unverified executable.
function installCLI(dir) {
  check(process.platform === "linux" && process.arch === "x64");
  const opts = { cwd: dir, env: { HOME: dir, PATH: "/usr/bin:/bin" }, timeout: 45_000,
    stdio: ["pipe", "pipe", "pipe"], maxBuffer: 128 * 1024 * 1024 };
  const tgz = execFileSync("/usr/bin/curl", ["-q", "-fsSL", "--proto", "=https", "--proto-redir", "=https",
    "--max-time", "40", "--max-filesize", "12000000",
    "https://github.com/stripe/stripe-cli/releases/download/v1.57.0/stripe_1.57.0_linux_x86_64.tar.gz"], opts);
  check(tgz.length === 11918303 && hash(tgz) === "6928521fa1cdffa49948c4aafc56283642b0d8b822ce75db1023686dc6a22458");
  const exe = execFileSync("/usr/bin/tar", ["-xzOf", "-", "stripe"], { ...opts, input: tgz });
  check(exe.length > 0);
  writeFileSync(join(dir, "stripe"), exe, { mode: 0o700, flag: "wx" });
}

async function resolveAccount(call, fixture, standardTransport) {
  const platform = await call("account");
  check(platform.object === "account" && accountId(platform.id));
  // Test-mode access to a Standard account can exist without a test
  // Connect relationship. Such events may be routed to live destinations.
  // Never query or change those. Only a pinned, listed TEST fixture qualifies.
  const primary = hash(platform.id) === platformHash;
  if (fixture) check(platform.id === fixture.platform);
  else check(primary || (!standardTransport && hash(platform.id) === sandboxHash));
  const expected = fixture ? hash(fixture.host)
    : standardTransport ? standardTransportHash : primary ? testHostHash : sandboxHostHash;
  const list = await call("accounts?limit=100");
  check(list.object === "list" && Array.isArray(list.data));
  const hits = list.data.filter(x => accountId(x.id) && hash(x.id) === expected);
  check(hits.length === 1);
  const host = hits[0].id;
  check(host !== platform.id);
  const account = await call("accounts/" + host);
  for (const a of [hits[0], account]) {
    check(a.object === "account" && a.id === host);
    if (standardTransport) {
      // This inactive, synthetic fixture can test event transport only.
      // Its sandbox response says nothing about a seller's eligibility.
      const owner = a.controller;
      check(a.type === "standard" && a.charges_enabled === false && a.capabilities?.card_payments === "inactive" &&
        typeof a.email === "string" && /^[^@\s]+@example\.test$/.test(a.email) &&
        a.metadata?.hemmabo_payment_route === "direct_charge" && owner?.is_controller === true &&
        owner.stripe_dashboard?.type === "full" && owner.fees?.payer === "account" && owner.losses?.payments === "stripe");
      continue;
    }
    check(a.charges_enabled === true && a.capabilities?.card_payments === "active");
    if (fixture || primary) {
      check(a.type === "express" && a.controller?.is_controller === true &&
        a.controller.stripe_dashboard?.type === "express" && /\(TEST\)$/.test(a.business_profile?.name ?? ""));
    } else check(a.type === "standard");
  }
  return host;
}

const secret = () => randomBytes(32).toString("base64url");
async function checkout({ key, account, token, run, version, request, created }) {
  const { world, ARGS, DOMAIN, PROPERTY, DAY } = await import("../src/muse-payment-world.ts");
  const { checkoutView } = await import("../lib/muse-checkout-view.ts");
  const w = world();
  w.clock = Date.now();
  w.validUntil = new Date(w.clock + 600_000).toISOString();
  const day = n => new Date(w.clock + n * DAY).toISOString().slice(0, 10);
  const offer = w.deps.getOffer;
  w.deps.getOffer = async (...args) => {
    const v = await offer(...args);
    v.structuredContent.official_offer_summary.price.total = 10;
    v.content[0].text = JSON.stringify(v.structuredContent);
    return v;
  };
  w.db = (op, next) => op.table === "host_direct_charge_accounts"
    ? { data: { stripe_account_id: account, livemode: false, charges_ready_at: new Date().toISOString() } } : next();
  w.deps.stripeKey = key;
  w.deps.now = () => new Date();
  const requestId = "test-" + run;
  let approved = false, firstRequest, id;
  w.deps.fetch = async (url, init) => {
    const h = new Headers(init.headers);
    check(approved && h.get("stripe-account") === account && h.get("authorization") === "Bearer " + key);
    if ((init.method ?? "GET") === "GET") {
      check(id && [api + "payment_intents/" + id + "?expand[]=latest_charge",
        api + "refunds?payment_intent=" + id + "&limit=100"].includes(url));
      return request(url.slice(api.length), account);
    }
    check(url === api + "payment_intents" && init.method === "POST" && h.get("stripe-version") === version);
    const idem = h.get("idempotency-key");
    check(idem === "muse_book_" + requestId + "_1000_sek_" + hash(JSON.stringify(token)).slice(0, 24));
    const body = new URLSearchParams(init.body);
    const allowed = {
      amount: "1000", currency: "sek", confirm: "true",
      "payment_method_data[shared_payment_granted_token]": token, "metadata[booking_id]": w.row.id,
      "metadata[property_id]": PROPERTY, "metadata[payment_route]": "direct_charge",
      "metadata[agent_checkout]": "muse", "expand[]": "latest_charge",
    };
    check(body.size === Object.keys(allowed).length && Object.entries(allowed).every(([k,v]) => body.get(k) === v));
    firstRequest ??= body.toString();
    check(firstRequest === body.toString());
    const res = await request("payment_intents", account, body, idem, version);
    if (res.ok) {
      const pi = await res.clone().json();
      created(pi, w.row.id);
      id = pi.id;
    }
    return res;
  };
  // Only this in-memory form can submit. The fixture never contacts a node,
  // emails a guest, checks an actual profile or talks to an agent.
  const origin = "https://guest.example.test", url = origin + "/checkout", store = new Map();
  const session = { sessionId: secret(), secret: secret(), expiresAt: w.clock + 600_000,
    seller: { label: "Host 1", domain: DOMAIN }, store: {
      async save(k, v) { store.set(k, v); return true; },
      async claim(k, v) { return store.get(k) === v && store.delete(k); },
    } };
  const args = { ...ARGS, checkIn: day(40), checkOut: day(42), quoted_total: 10, payment_token: token, request_id: requestId };
  const ctx = { session, origin, args, deps: w.deps };
  const page = await checkoutView(new Request(url), ctx);
  const html = await page.text();
  check(page.status === 200 && html.includes("10,00 SEK") && !html.includes(token));
  const form = html.match(/<form method="post"[^>]*>(.*?)<\/form>/s)?.[1];
  const fields = new URLSearchParams();
  for (const [,name,value] of form.matchAll(/name="(\w+)" value="([^"]+)"/g)) fields.append(name,value);
  const submit = () => checkoutView(new Request(url, { method: "POST", headers: { origin }, body: fields }), ctx);
  fields.delete("consent");
  check((await submit()).status === 400 && !w.rows.length);
  fields.set("consent", "yes");
  approved = true;
  const result = await submit();
  check(result.status === 200 && id && w.rows.length === 1 && w.row.status === "confirmed" &&
    w.row.payment_route === "direct_charge" && w.row.payment_account_id === account && w.row.stripe_payment_intent_id === id);
}

function owned(pi, booking) {
  check(pi?.object === "payment_intent" && /^pi_[a-zA-Z0-9]+$/.test(pi.id) && pi.livemode === false &&
    pi.amount === 1000 && pi.currency === "sek" && pi.metadata?.booking_id === booking &&
    pi.customer === null && pi.application_fee_amount === null && pi.transfer_data === null && pi.on_behalf_of == null);
}
function paid(pi, booking) {
  owned(pi, booking);
  const ch = pi.latest_charge;
  check(pi.status === "succeeded" && pi.amount_received === 1000 && ch?.object === "charge" &&
    /^ch_[a-zA-Z0-9]+$/.test(ch.id) && ch.payment_intent === pi.id && ch.livemode === false &&
    ch.amount === 1000 && ch.amount_captured === 1000 && ch.currency === "sek" && ch.paid === true &&
    ch.captured === true && ch.application_fee === null && ch.application_fee_amount === null && ch.on_behalf_of === null && ch.transfer_data === null);
}

const grantRoot = "shared_payment/granted_tokens";
const grantId = id => typeof id === "string" && /^spt_[a-zA-Z0-9_]{1,200}$/.test(id);

function verifyTestGrant(g, token, expiry, revoked = false) {
  const used = g?.usage_details?.amount_captured;
  const limits = g?.usage_limits;
  check(g?.object === "shared_payment.granted_token" && g.id === token && g.livemode === false &&
    used?.currency === "sek" && used.value === 0 && limits?.currency === "sek" &&
    limits.max_amount === 1000 && Number.isSafeInteger(expiry) && limits.expires_at === expiry &&
    limits.recurring_interval == null);
  if (revoked) check(g.deactivated_reason === "revoked" && Number.isSafeInteger(g.deactivated_at) && g.deactivated_at > 0);
  else check(g.deactivated_reason === null && g.deactivated_at === null && expiry > Date.now() / 1000);
}

// A control comes from the issuer, never from a workflow input. The rate and
// issuer profile must be independently known before reading this exact grant.
function controlInputs(control) {
  check(grantId(control?.token) && typeof control.profile === "string" &&
    /^profile_test_[a-zA-Z0-9_]{1,200}$/.test(control.profile) &&
    typeof control.percent === "string" && /^(?:0|[1-9][0-9]?)(?:\.[0-9]{1,2})?$/.test(control.percent) &&
    Number(control.percent) <= 50);
}

async function inspectControl(call, account, control) {
  const { SPT_API_VERSION_DEFAULT: version, sptApiVersion } = await import("../src/stripe.ts");
  check(version === sptApiVersion());
  const g = await call(grantRoot + "/" + control.token, account, undefined, undefined, version);
  verifyTestGrant(g, control.token, g?.usage_limits?.expires_at);
  const rate = g.referral_fee_details?.rate;
  check(g.agent_details?.network_business_profile === control.profile &&
    rate?.type === "percentage" && rate.percentage === Number(control.percent));
}

// Both synthetic scenarios inspect the grant before any checkout. Only a
// grant created in this call can be redeemed or revoked by this helper.
async function helperGrant(call, step, account, run, inspectOnly) {
  const { SPT_API_VERSION_DEFAULT: version, sptApiVersion } = await import("../src/stripe.ts");
  const expiry = Math.floor(Date.now() / 1000) + 600;
  const created = await step("create one short-lived test grant", async () => {
    check(version === sptApiVersion());
    const g = await call("test_helpers/" + grantRoot, account, {
      payment_method: "pm_card_visa", "usage_limits[currency]": "sek", "usage_limits[max_amount]": "1000",
      "usage_limits[expires_at]": String(expiry),
    }, "grant-" + run, version);
    check(g?.object === "shared_payment.granted_token" && g.livemode === false && grantId(g.id));
    return g;
  });
  const token = created.id, path = grantRoot + "/" + token;
  const readGrant = () => call(path, account, undefined, undefined, version);
  let redeem = false;
  try {
    const g = await step("read exact unused test grant on connected account", async () => {
      const limits = created.usage_limits;
      check(created.deactivated_at === null && created.deactivated_reason == null &&
        limits?.currency === "sek" && limits.max_amount === 1000 && limits.expires_at === expiry &&
        limits.recurring_interval == null);
      const value = await readGrant();
      verifyTestGrant(value, token, expiry);
      return value;
    });
    // The test helper cannot request fee terms. Missing fields leave visibility
    // unverified. Any field on either response stops even this test drill.
    const present = [created, g].some(v => Object.hasOwn(v, "referral_fee_details"));
    await step(present ? "fee field returned - stop for review" : "no referral field returned - fee visibility unverified",
      () => check(!present));
    redeem = !inspectOnly;
    if (redeem) return { token, version };
  } finally {
    if (!redeem) {
      try {
        await step("revoke only this test grant", async () => {
          verifyTestGrant(await call("test_helpers/" + path + "/revoke", account, {}, "revoke-" + run, version), token, expiry, true);
        });
      } finally {
        await step("read revoked grant with zero captured", async () => verifyTestGrant(await readGrant(), token, expiry, true));
      }
    }
  }
}

export async function runDrill({ key, scenario, transport = fetch, listen = startConnectListener, accounts, control }) {
  const durable = scenario === "standard-ledger";
  const standardTransport = scenario === "standard-transport" || durable;
  const report = { mode: "test", ok: false, steps: [] };
  const run = randomUUID();
  const ledger = durable ? { booking: run, property: randomUUID() } : undefined;
  let facts;
  async function step(name, work) {
    const s = { name, ok: false };
    report.steps.push(s);
    const result = await work();
    s.ok = true;
    return result;
  }
  async function request(path, account, form, idem, version) {
    const headers = { Authorization: "Bearer " + key };
    if (account) headers["Stripe-Account"] = account;
    if (version) headers["Stripe-Version"] = version;
    if (form) {
      check(account && idem);
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      headers["Idempotency-Key"] = idem;
    }
    return transport(api + path, { method: form ? "POST" : "GET", headers, redirect: "error", cache: "no-store",
      body: form ? new URLSearchParams(form).toString() : undefined, signal: AbortSignal.timeout(8_000) });
  }
  async function call(...args) {
    const res = await request(...args);
    check(res.status === 200 && !res.redirected);
    return res.json();
  }
  let listener, intent, booking, charge;
  function created(pi, row) {
    owned(pi, row);
    check(!intent || intent === pi.id);
    intent = pi.id;
    booking = row;
  }
  try {
    await step("test key and explicit scenario", () => {
      check(testKey(key) && ["card", "spt", "standard-transport", "standard-ledger", "spt-inspect", "spt-control"].includes(scenario) && !process.env.NODE_DEBUG);
      if (scenario === "spt-control") {
        check(accounts || (!process.env.GITHUB_ACTIONS && !process.env.CI));
        controlInputs(control);
      } else check(control === undefined);
      if (accounts) check(transport !== fetch && listen !== startConnectListener);
    });
    const account = await step(durable ? "pinned Standard test fixture for isolated booking" : standardTransport ? "pinned Standard test fixture for transport only"
      : "approved test platform and listed connected test account", () => resolveAccount(call, accounts, standardTransport));
    if (scenario === "spt-control") {
      await step("issuer and explicit test rate matched - invoice recipient unverified", () => inspectControl(call, account, control));
      report.ok = true;
      return report;
    }
    if (scenario === "spt-inspect") {
      await helperGrant(call, step, account, run, true);
      report.ok = true;
      return report;
    }
    listener = await step("loopback Stripe Connect listener ready", () => listen({ key, account, ...(ledger ? { ledger } : {}) }));
    const read = () => call("payment_intents/" + intent + "?expand[]=latest_charge", account);
    try {
      if (scenario === "spt") {
        const { token, version } = await helperGrant(call, step, account, run, false);
        await step("guest form consent and SPT redemption", () =>
          checkout({ key, account, token, run, version, request, created }));
      } else {
        await step(standardTransport ? "Standard transport test card without checkout" : "test card control without SPT", async () => {
          const pi = await call("payment_intents", account, { amount: "1000", currency: "sek", confirm: "true",
            payment_method: "pm_card_visa", "payment_method_types[]": "card", "metadata[booking_id]": run,
            ...(ledger ? { "metadata[property_id]": ledger.property, "metadata[agent_checkout]": "muse",
              "metadata[payment_route]": "direct_charge" } : {}),
            "expand[]": "latest_charge" }, "payment-" + run);
          created(pi, run);
        });
      }
      await step("test direct charge without transfer or platform fee", async () => {
        const pi = await read();
        paid(pi, booking);
        check(pi.id === intent && pi.latest_charge.refunded === false && pi.latest_charge.amount_refunded === 0);
      });
    } finally {
      if (intent) await step("fully refunded on the same connected account", async () => {
        const pi = await read();
        paid(pi, booking);
        check(pi.id === intent && pi.latest_charge.refunded === false && pi.latest_charge.amount_refunded === 0);
        charge = pi.latest_charge.id;
        const history = () => call("refunds?payment_intent=" + intent + "&limit=100", account);
        const before = await history();
        check(before.object === "list" && before.has_more === false && Array.isArray(before.data) && !before.data.length);
        const refund = await call("refunds", account, { payment_intent: intent, amount: "1000" }, "refund-" + run);
        const refunded = r => r?.object === "refund" && /^re_[a-zA-Z0-9]+$/.test(r.id) &&
          r.payment_intent === intent && r.charge === pi.latest_charge.id &&
          r.status === "succeeded" && r.amount === 1000 && r.currency === "sek";
        check(refunded(refund));
        const list = await history();
        check(list.object === "list" && list.has_more === false && Array.isArray(list.data) && list.data.length === 1 &&
          refunded(list.data[0]) && list.data[0].id === refund.id);
        const after = await read();
        paid(after, booking);
        check(after.id === intent && after.latest_charge.id === pi.latest_charge.id && after.latest_charge.refunded === true &&
          after.latest_charge.amount_refunded === 1000);
        if (ledger) {
          // Forward only settlement fields from the two verified GETs.
          const pick = (v, keys) => Object.fromEntries(keys.split(" ").map(k => [k, v[k]]));
          const meta = v => pick(v.metadata, "booking_id property_id agent_checkout payment_route");
          const common = "id object amount currency status livemode application_fee_amount transfer_data on_behalf_of";
          const ch = after.latest_charge;
          facts = {
            pi: { ...pick(after, common + " amount_received"), metadata: meta(after),
              latest_charge: { ...pick(ch, common + " application_fee payment_intent amount_captured amount_refunded paid captured refunded"),
                metadata: meta(ch) } },
            refund: pick(list.data[0], "id object payment_intent charge currency amount status"),
          };
        }
      });
    }
    await step(standardTransport ? "signed Standard test payment and refund for the same charge"
      : "signed Connect payment and refund for this intent", async () => {
      try {
        const pair = await listener.waitForPaymentAndRefund(intent, 90_000, charge);
        check(pair?.payment === true && pair.refund === true);
      } catch {
        // Use fixed labels only. The workflow adds boolean fields to the
        // annotation, so the exact boundary is visible without raw logs.
        const flags = listener.diagnostics?.();
        if (flags) for (const name of ["snapshot", "http", "signature", "scope", "paymentShape",
          "refundShape", "handler", "payment", "refund", "transportError", "invalidSignature"]) {
          report.steps.at(-1)[name] = flags[name] === true;
        }
        check(false);
      }
    });
    if (ledger) await step("durable booking, receipt held, restart and signed replay", async () => {
      const digest = await listener.reconcile(facts);
      check(typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest));
      report.deliveryDigest = digest;
    });
    report.ok = true;
  } catch {
    // No provider text in Actions. The optional receipt is a single aggregate digest.
  } finally {
    try { await listener?.close(); } catch { report.ok = false; }
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const key = process.env.STRIPE_TEST_SECRET_KEY;
  delete process.env.STRIPE_TEST_SECRET_KEY;
  const inputs = { token: process.env.SPT_CONTROL_TOKEN, profile: process.env.SPT_CONTROL_AGENT_PROFILE,
    percent: process.env.SPT_CONTROL_PERCENT };
  delete process.env.SPT_CONTROL_TOKEN;
  delete process.env.SPT_CONTROL_AGENT_PROFILE;
  delete process.env.SPT_CONTROL_PERCENT;
  const control = Object.values(inputs).some(x => x !== undefined) ? inputs : undefined;
  let dir, failure = "manual sandbox invocation";
  let report;
  const output = process.stdout.write.bind(process.stdout);
  console.log = console.info = console.warn = console.error = console.debug = () => {};
  try {
    const hosted = process.env.GITHUB_ACTIONS === "true";
    const selected = process.env.MUSE_TEST_SCENARIO;
    const scenario = hosted ? selected : process.argv[2]?.replace(/^--/, "");
    check(testKey(key) && !process.env.NODE_DEBUG && !process.env.MUSE_TEST_PROFILE && !process.env.STRIPE_SPT_API_VERSION);
    if (scenario === "spt-control") {
      check(!hosted && !process.env.CI);
      controlInputs(control);
    } else check(control === undefined);
    if (hosted) {
      check((scenario === "spt" || scenario === "spt-inspect" || scenario === "standard-transport" || scenario === "standard-ledger") && process.env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
        process.env.GITHUB_REPOSITORY === "HemmaBo-se/hemmabo-mcp-server" && process.argv.length === 2);
      if (scenario !== "spt-inspect") {
        failure = "pinned CLI release";
        dir = mkdtempSync(join(tmpdir(), "stripe-cli-"));
        installCLI(dir);
        process.env.PATH = dir + ":/usr/bin:/bin";
      }
    } else check(selected === undefined && process.argv.length === 3 &&
      ["--spt", "--spt-inspect", "--spt-control", "--card", "--standard-transport", "--standard-ledger"].includes(process.argv[2]));
    failure = "test dependencies";
    const { register } = await import("tsx/esm/api");
    register({ tsconfig: false });
    report = await runDrill({ key, scenario, control });
  } catch {
    report = { mode: "test", ok: false, steps: [{ name: failure, ok: false }] };
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  output(JSON.stringify(report) + "\n");
  if (!report.ok) process.exitCode = 1;
}
