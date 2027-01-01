/** A local fake CLI sends signed bytes to the actual ephemeral receiver.
 * No Stripe credentials or Stripe connection. Never spawn the real binary. */
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import http from "node:http";
import childProcess from "node:child_process";
import { createHmac } from "node:crypto";
import { Readable, PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";

const { startConnectListener } = await import(new URL("../scripts/muse-connect-listener.mjs", import.meta.url).href);
const key = "sk_test_simulatedOnly123", account = "acct_Test123", secret = "whsec_localOnly1234567";
const pi = "pi_Sandbox", ch = "ch_Sandbox";
const base = { status: "succeeded", amount: 1000, currency: "sek", livemode: false, application_fee_amount: null, transfer_data: null };
const payment = { ...base, object: "payment_intent", id: pi, latest_charge: ch, amount_received: 1000 };
const refund = { ...base, object: "charge", id: ch, payment_intent: pi, amount_refunded: 1000, amount_captured: 1000, captured: true, paid: true, refunded: true };
const event = (obj: Record<string, unknown>, id = obj.object === "charge" ? "evt_Refund" : "evt_Payment") => ({
  id, object: "event", created: Math.floor(Date.now()/1000), livemode: false, account,
  type: obj.object === "charge" ? "charge.refunded" : "payment_intent.succeeded", data: { object: obj },
});

let server: http.Server, target: URL, home: string, cli: EventEmitter, launches = 0, kills = 0;
let running: { close(): Promise<void> } | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
  mock.restoreAll();
});

function fakeCLI(fail = false) {
  launches = kills = 0;
  const create = http.createServer;
  mock.method(http, "createServer", (...args: Parameters<typeof create>) => {
    server = create(...args);
    return server;
  });
  mock.method(childProcess, "spawn", (program: string, args: string[], options: { env: Record<string, string>; cwd: string; shell: boolean }) => {
    launches++;
    assert.equal(program, "stripe");
    assert.equal(args.includes("--live"), false);
    assert.ok(!JSON.stringify(args).includes(key));
    target = new URL(args[4]);
    assert.deepEqual(args, ["listen", "--events", "payment_intent.succeeded,charge.refunded", "--forward-connect-to",
      target.href, "--events-from", "@accounts", "--color", "off", "--skip-update", "--latest"]);
    assert.equal(target.hostname, "127.0.0.1");
    assert.match(target.pathname, /^\/[a-f0-9]{48}$/);
    assert.equal(options.shell, false);
    assert.equal(options.env.STRIPE_API_KEY, key);
    assert.equal(options.env.STRIPE_CLI_TELEMETRY_OPTOUT, "1");
    assert.equal(options.env.STRIPE_NO_AUTO_UPDATE, "1");
    assert.equal(options.env.STRIPE_SECRET_KEY, undefined);
    assert.equal(options.env.SUPABASE_URL, undefined);
    assert.equal(options.env.STRIPE_WEBHOOK_SECRET, undefined);
    home = options.cwd;
    assert.equal(options.env.HOME, home);
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), pid: 123,
      kill() { kills++; Object.assign(child, { signalCode: "SIGTERM" }); queueMicrotask(() => child.emit("close")); },
    });
    cli = child;
    queueMicrotask(() => {
      if (fail) { child.emit("error", new Error("unsafe " + key)); return; }
      child.stderr.write("Ready! Your webhook signing sec");
      child.stderr.write("ret is " + secret.slice(0, -2));
      child.stderr.write(secret.slice(-2) + " (^C to quit)\n");
    });
    return child;
  });
}

async function start() {
  fakeCLI();
  const result = await startConnectListener({ key, account });
  running = result;
  assert.equal(launches, 1);
  assert.equal(server.listening, true);
  return result;
}

// Emit through the HTTP request boundary without opening a client connection.
// The server binds to loopback, and the isolated worker executes the real handler.
async function send(payload: object, options: { wrong?: boolean; duplicate?: boolean; path?: string; age?: number; ip?: string } = {}) {
  const raw = Buffer.from(JSON.stringify(payload, null, 2));
  const t = Math.floor(Date.now()/1000) - (options.age ?? 0);
  const mac = createHmac("sha256", options.wrong ? "other" : secret).update(t + ".").update(raw).digest("hex");
  const sig = "t=" + t + ",v1=" + mac;
  const req = Object.assign(Readable.from([raw.subarray(0, 7), raw.subarray(7)]), {
    method: "POST", url: options.path ?? target.pathname, socket: { remoteAddress: options.ip ?? "127.0.0.1" },
    headers: { "stripe-signature": sig }, headersDistinct: { "stripe-signature": options.duplicate ? [sig, sig] : [sig] },
  });
  return new Promise<number>(resolve => {
    let code = 0;
    server.emit("request", req, { writeHead(n: number) { code = n; }, end() { resolve(code); } });
  });
}

describe("isolated Connect delivery verifier", () => {
  it("refuses live keys, malformed settings and non-test credentials before opening anything", async () => {
    fakeCLI();
    for (const bad of [{ key: "sk_live_simulatedOnly" }, { key: "unknown" }, { key: key + "\n" }, { account: "" }, { account: "acct_no/path" }]) {
      await assert.rejects(startConnectListener({ key, account, ...bad }), /No verified/);
    }
    assert.equal(launches, 0);
  });

  it("accepts a signed refund before payment, tolerates duplicates and leaves the parent untouched", async () => {
    const before = globalThis.fetch;
    const listener = await start();
    assert.equal(await send(event(refund)), 200);
    assert.equal(await send(event(refund)), 200);
    assert.equal(await send(event(payment)), 200);
    assert.deepEqual(await listener.waitForPaymentAndRefund(pi, 2000, ch), { payment: true, refund: true });
    await assert.rejects(listener.waitForPaymentAndRefund(pi, 2000), /No verified/);
    await Promise.all([listener.close(), listener.close()]);
    assert.equal(globalThis.fetch, before);
    assert.equal(kills, 1);
    assert.equal(server.listening, false);
    assert.equal(existsSync(home), false);
  });

  it("rejects foreign, live, unsigned, ambiguous, stale and incomplete deliveries", async () => {
    const listener = await start();
    const e = event(payment);
    for (const options of [{ wrong: true }, { duplicate: true }, { age: 301 }]) assert.equal(await send(e, options), 400);
    for (const options of [{ path: "/" }, { ip: "192.0.2.1" }]) assert.equal(await send(e, options), 404);
    for (const override of [{ account: "acct_other" }, { account: undefined }, { livemode: true }, { type: "refund.created" }]) {
      assert.equal(await send({ ...e, ...override }), 403);
    }
    assert.equal(await send(event({ ...payment, livemode: true })), 403);
    for (const override of [{ currency: "usd" }, { amount: 2000 }, { amount_received: 999 }, { application_fee_amount: 1 },
      { transfer_data: {} }, { status: "processing" }, { latest_charge: null }]) {
      assert.equal(await send(event({ ...payment, ...override })), 422);
    }
    for (const override of [{ amount_refunded: 999 }, { refunded: false }, { paid: false }, { captured: false }]) {
      assert.equal(await send(event({ ...refund, ...override })), 422);
    }
    assert.equal(await send(e), 200);
    assert.equal(await send(event({ ...refund, payment_intent: "pi_Other" })), 200);
    await assert.rejects(listener.waitForPaymentAndRefund(pi, 25), /No verified/);
    await listener.close();
    assert.equal(server.listening, false);
  });

  it("requires the actual API charge and reveals only flags on timeout", async () => {
    const listener = await start();
    assert.equal(await send(event(payment), { wrong: true }), 400);
    assert.equal(await send(event(payment)), 200);
    assert.equal(await send(event(refund)), 200);
    await assert.rejects(listener.waitForPaymentAndRefund(pi, 25, "ch_Another"), /No verified/);
    assert.deepEqual(listener.diagnostics(), {
      snapshot: false, http: true, signature: true, scope: true, paymentShape: true, refundShape: true,
      handler: true, payment: false, refund: false, transportError: false, invalidSignature: true,
    });
  });
  it("closes on a conflicting event identity or charge", async () => {
    const listener = await start();
    assert.equal(await send(event(payment)), 200);
    assert.equal(await send(event({ ...refund, id: "ch_Other" })), 409);
    await assert.rejects(listener.waitForPaymentAndRefund(pi, 1000), /No verified/);
  });

  it("one delivery id cannot represent both a successful payment and a refund", async () => {
    const listener = await start();
    assert.equal(await send(event(payment)), 200);
    assert.equal(await send(event(refund, "evt_Payment")), 409);
    await assert.rejects(listener.waitForPaymentAndRefund(pi, 1000), /No verified/);
  });

  it("scrubs startup errors and cleans up the process, private home and listener", async () => {
    fakeCLI(true);
    await assert.rejects(startConnectListener({ key, account }), { message: "No verified Stripe Connect sandbox delivery pair" });
    assert.equal(kills, 1);
    assert.equal(server.listening, false);
    assert.equal(existsSync(home), false);
  });

  it("fails closed if the CLI exits during the drill", async () => {
    const listener = await start();
    const waiting = listener.waitForPaymentAndRefund(pi, 2000);
    cli.emit("exit", 1);
    await assert.rejects(waiting, /No verified/);
    await listener.close();
    assert.equal(server.listening, false);
    assert.equal(existsSync(home), false);
  });
});

describe("signed Standard event pair over a durable test booking", () => {
  const ledger = { booking: "00000000-0000-4000-8000-000000000001", property: "00000000-0000-4000-8000-000000000002" };
  const meta = { booking_id: ledger.booking, property_id: ledger.property, agent_checkout: "muse", payment_route: "direct_charge" };
  const facts = () => ({
    pi: { ...payment, metadata: { ...meta }, latest_charge: { ...refund, metadata: { ...meta }, application_fee: null } },
    refund: { object: "refund", id: "re_Synthetic", payment_intent: pi, charge: ch, currency: "sek", amount: 1000, status: "succeeded" },
  });
  async function collect(reversalMeta = meta) {
    fakeCLI();
    const listener = await startConnectListener({ key, account, ledger });
    running = listener;
    await assert.rejects(listener.reconcile(facts()), /No verified/);
    assert.equal(await send(event({ ...refund, metadata: reversalMeta })), 200);
    assert.equal(await send(event({ ...payment, metadata: meta })), 200);
    assert.deepEqual(await listener.waitForPaymentAndRefund(pi, 2000, ch), { payment: true, refund: true });
    return listener;
  }

  it("holds the receipt across a worker restart and reprocesses both original signed events without another payment", async () => {
    const listener = await collect();
    const proof = await listener.reconcile(facts());
    const { createHash } = await import("node:crypto");
    const hash = (s: string) => createHash("sha256").update(s).digest("hex");
    assert.equal(proof, hash(["evt_Payment", "evt_Refund", pi, ch].map(v => hash(v).slice(0, 32)).join("/")));
    await assert.rejects(listener.reconcile(facts()), /No verified/);
  });
  it("rejects a signed charge for a different property before any replay", async () => {
    const listener = await collect({ ...meta, property_id: ledger.booking });
    await assert.rejects(listener.reconcile(facts()), /No verified/);
  });
  it("rejects a different booking on the retrieved charge", async () => {
    const listener = await collect();
    const data = facts();
    data.pi.latest_charge.metadata.booking_id = ledger.property;
    await assert.rejects(listener.reconcile(data), /No verified/);
  });
  it("refuses a partial refund or a live intent", async () => {
    for (const change of [(d: ReturnType<typeof facts>) => d.refund.amount--, (d: ReturnType<typeof facts>) => d.pi.livemode = true]) {
      const listener = await collect();
      const data = facts();
      change(data);
      await assert.rejects(listener.reconcile(data), /No verified/);
      await listener.close();
      mock.restoreAll();
    }
  });
});
