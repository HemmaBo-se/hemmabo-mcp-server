/** Signed HTTP deliveries against the real handler, with the network held in memory. */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { Readable } from "node:stream";
import { afterEach, describe, it, mock } from "node:test";
import handler from "../api/stripe-webhook.js";
import { ENV, SECRET, event, network, paidAtThree, post, quiet } from "./muse-payment-http.js";
import { ACCOUNT, MINOR, paidButEnded, world, type Row, type World } from "./muse-payment-world.js";

const platform = ENV.STRIPE_WEBHOOK_SECRET;
const prior = { env: { ...process.env }, fetch: globalThis.fetch };
afterEach(() => {
  mock.timers.reset();
  process.env = { ...prior.env };
  globalThis.fetch = prior.fetch;
});

async function start() {
  const w = await paidAtThree(false);
  mock.timers.enable({ apis: ["Date"], now: w.clock });
  Object.assign(process.env, ENV);
  const local = network(w);
  const reads: string[] = [];
  globalThis.fetch = async (input, init) => {
    reads.push(String(input));
    return local(input, init);
  };
  return { w, reads };
}

function sign(bytes: Buffer, key = SECRET, t = Math.floor(Date.now() / 1000)) {
  const mac = createHmac("sha256", key).update(`${t}.`).update(bytes).digest("hex");
  return `t=${t},v1=${mac}`;
}

async function send(req: object, signature: string | string[] | undefined) {
  const out = { status: 0, body: {} as Row };
  const res = {
    setHeader() {},
    status(code: number) { out.status = code; return res; },
    json(value: Row) { out.body = value; return res; },
  };
  Object.assign(req, { method: "POST", headers: { "stripe-signature": signature } });
  await quiet(() => handler(req as never, res as never));
  return out;
}

function platformEvent(w: World, type: string, extra: Row = {}) {
  const pi = w.intents[0].id;
  const object = type.startsWith("payment_intent.")
    ? { id: pi, metadata: { booking_id: w.row.id, acp_checkout: "true" } }
    : { payment_intent: pi, id: "re_1", status: "failed" };
  return { id: "evt_platform", type, livemode: false, data: { object: { ...object, ...extra } } };
}

describe("Connect webhook bytes and destination", () => {
  it("verifies the original stream across a split UTF-8 character, even with a lazy body parser and a rotating secret", async () => {
    const { w } = await start();
    const raw = Buffer.from(JSON.stringify(event(w, { test: "å" }), null, 2) + "\n");
    const split = raw.indexOf("å") + 1;
    const req = Readable.from([raw.subarray(0, split), raw.subarray(split)]);
    Object.defineProperty(req, "body", { get() { throw new Error("do not parse before verification"); } });
    const rotated = sign(raw, "whsec_previous") + "," + sign(raw).split(",")[1];
    const r = await send(req, rotated);
    assert.deepEqual([r.status, r.body.status, w.row.status, w.mails.length], [200, "ok", "confirmed", 1]);
  });

  it("refuses reconstructed JSON, changed bytes, invalid UTF-8, an aborted stream and an oversized body before any read", async () => {
    const { w, reads } = await start();
    const e = event(w);
    const raw = Buffer.from(JSON.stringify(e));
    const broken = Buffer.from(JSON.stringify({ ...e, note: "X" }));
    broken[broken.lastIndexOf("X")] = 0xff;
    const aborted = Readable.from((async function* () { yield raw; throw new Error("connection lost"); })());
    const large = Buffer.concat([raw, Buffer.alloc(4_500_001, 32)]);
    for (const [req, sig] of [
      [{ body: e }, sign(raw)],
      [{ body: Buffer.from(JSON.stringify(e, null, 2)) }, sign(raw)],
      [{ body: broken }, sign(broken)],
      [{ body: broken }, sign(Buffer.from(broken.toString()))],
      [aborted, sign(raw)],
      [Readable.from([large]), sign(large)],
    ] as const) assert.equal((await send(req, sig)).status, 400);
    assert.deepEqual(reads, []);
  });

  it("requires exactly one timestamp and one signing context, including duplicate HTTP headers", async () => {
    const { w, reads } = await start();
    const body = Buffer.from(JSON.stringify(event(w)));
    const signed = sign(body);
    const t = Math.floor(Date.now() / 1000);
    for (const sig of [
      undefined, [signed, signed], "t=" + t + "," + signed, signed + ",t=" + t, signed.replace("t=", "t=0"),
      signed + "=suffix", sign(body, SECRET, t - 301), sign(body, SECRET, t + 301),
      signed + "," + sign(body, platform).split(",")[1],
    ]) assert.equal((await send({ body }, sig)).status, 400);
    assert.equal((await send({ body, headersDistinct: { "stripe-signature": [signed, signed] } }, signed)).status, 400);
    process.env.STRIPE_WEBHOOK_SECRET = SECRET + "\n";
    assert.equal((await send({ body }, signed)).status, 500);
    assert.deepEqual(reads, []);
  });

  it("rejects malformed or mixed-mode payment envelopes in either scope before any read", async () => {
    const { w, reads } = await start();
    for (const [e, key] of [[event(w), SECRET], [platformEvent(w, "payment_intent.succeeded"), platform]] as const) {
      for (const bad of [
        { id: "" }, { type: " " }, { data: { object: [] } }, { data: { object: "pi_1" } },
        { livemode: undefined }, { livemode: "false" }, { livemode: null },
        { data: { object: { ...e.data.object, object: "refund" } } },
        { data: { object: { ...e.data.object, id: "pi_no/path" } } },
        { data: { object: { ...e.data.object, livemode: true } } },
      ]) assert.equal((await post({ ...e, ...bad }, key)).status, 400);
      for (const account of [null, 1, [], "acct_bad/path"]) assert.equal((await post({ ...e, account }, key)).status, 400);
    }
    for (const pi of [false, "bad_id", [], { ...w.intents[0], livemode: true }, { ...w.intents[0], object: "refund" }]) {
      const e = event(w, { type: "refund.updated", data: { object: { object: "refund", payment_intent: pi } } });
      assert.equal((await post(e)).status, 400);
    }
    assert.deepEqual(reads, []);
  });

  it("never routes an event to the other mode, including when a Connect destination receives test events", async () => {
    const { w, reads } = await start();
    for (const [e, secret] of [[event(w), SECRET], [platformEvent(w, "payment_intent.succeeded"), platform]] as const) {
      for (const live of [true, false]) {
        process.env.STRIPE_SECRET_KEY = live ? "sk_test_simulated" : "rk_live_simulated";
        const r = await post({ ...e, livemode: live, data: { object: { ...e.data.object, livemode: live } } }, secret);
        assert.deepEqual([r.status, r.body.status], [200, "ignored"]);
      }
      delete process.env.STRIPE_SECRET_KEY;
      assert.equal((await post(e, secret)).status, 500);
      process.env.STRIPE_SECRET_KEY = "unknown";
      assert.equal((await post(e, secret)).status, 500);
    }
    assert.deepEqual(reads, []);
  });

  it("retries a transient read failure using a new delivery timestamp and settles once", async () => {
    const { w } = await start();
    const body = Buffer.from(JSON.stringify(event(w)));
    const old = sign(body);
    w.db = () => ({ error: { code: "08006" } });
    assert.equal((await send({ body }, old)).status, 500);
    assert.equal(w.row.status, "pending");
    w.db = null;
    w.clock += 301_000;
    mock.timers.setTime(w.clock);
    assert.equal((await send({ body }, old)).status, 400);
    for (let i = 0; i < 3; i++) assert.equal((await send({ body }, sign(body))).status, 200);
    assert.deepEqual([w.row.status, w.rows.length, w.intents.length, w.mails.length, w.refunds.length], ["confirmed", 1, 1, 1, 0]);
  });

  it("reports an unknown mode only for authenticated Connect payments when the API key is missing or invalid", async () => {
    const { w, reads } = await start();
    const inbox = "https://simulated-alerts.upstash.io";
    process.env.MUSE_ALERT_REDIS_REST_URL = inbox;
    process.env.MUSE_ALERT_REDIS_REST_TOKEN = "simulated-token";
    const local = globalThis.fetch;
    const alerts: string[] = [];
    globalThis.fetch = async (input, init) => {
      if (String(input) !== inbox) return local(input, init);
      alerts.push(JSON.parse(String(init?.body))[2]);
      return Response.json({ result: 1 });
    };
    delete process.env.STRIPE_SECRET_KEY;
    assert.equal((await post(event(w), "wrong")).status, 400);
    assert.equal((await post(event(w, { livemode: null }))).status, 400);
    assert.equal((await post(platformEvent(w, "payment_intent.succeeded"), platform)).status, 500);
    assert.deepEqual(alerts, []);
    assert.equal((await post(event(w))).status, 500);
    process.env.STRIPE_SECRET_KEY = "unknown";
    assert.equal((await post(event(w))).status, 500);
    assert.deepEqual(alerts, ["unknown:connect", "unknown:connect"]);
    assert.deepEqual(reads, []);
  });

  it("only alerts on authenticated Connect processing failures and keeps returning 500 even if the inbox fails", async () => {
    const { w } = await start();
    const inbox = "https://simulated-alerts.upstash.io";
    process.env.MUSE_ALERT_REDIS_REST_URL = inbox;
    process.env.MUSE_ALERT_REDIS_REST_TOKEN = "simulated-token";
    const local = globalThis.fetch;
    const writes: unknown[][] = [];
    globalThis.fetch = async (input, init) => {
      if (String(input) !== inbox) return local(input, init);
      writes.push(JSON.parse(String(init?.body)));
      return writes.length === 1 ? Response.json({ result: 1 }) : new Response(null, { status: 500 });
    };
    w.db = () => ({ error: { code: "08006" } });
    assert.equal((await post(event(w), "wrong")).status, 400);
    assert.equal((await post(event(w), platform)).status, 400);
    assert.equal((await post(event(w, { type: "payout.paid" }))).status, 200);
    assert.equal((await post(platformEvent(w, "payment_intent.succeeded"), platform)).status, 500);
    assert.equal(writes.length, 0);
    for (let i = 0; i < 2; i++) assert.equal((await post(event(w))).status, 500);
    assert.equal(writes.length, 2);
    for (const command of writes) {
      assert.deepEqual(command.slice(0, 3), ["HSET", "muse:ops:v1", "test:connect"]);
      assert.equal(command.length, 4);
      assert.match(String(command[3]), /^[0-9a-f]{32}:[0-9]{13}$/);
    }
    w.db = null;
    assert.equal((await post(event(w))).status, 200);
    assert.equal(writes.length, 2);
  });

  for (const type of ["charge.refunded", "charge.refund.updated", "refund.created", "refund.updated", "refund.failed"]) {
    it(`re-reads the host's records on ${type} even when the event is stale or delivered twice`, async () => {
      const { w } = await start();
      assert.equal((await post(event(w))).status, 200);
      assert.equal(w.row.status, "confirmed");
      const pi = w.intents[0].id;
      w.refunds.push({ id: "re_X", object: "refund", status: "succeeded", amount: MINOR, payment_intent: pi });
      const object = type === "charge.refunded" ? { ...w.intents[0].latest_charge, refunded: true }
        : { ...w.refunds[0], status: "failed", livemode: false };
      if (type === "refund.updated") object.payment_intent = { ...w.intents[0], status: "canceled" };
      const refundEvent = event(w, { id: "evt_refund", type, data: { object } });
      const previous = w.sent.length;
      for (let i = 0; i < 2; i++) {
        const r = await post(refundEvent);
        assert.deepEqual([r.status, r.body.status], [200, "ok"]);
        assert.equal(w.row.refund_outcome.action, "confirmed_refunded");
        assert.equal(w.row.refund_outcome.needs_attention, true);
      }
      const calls = w.sent.slice(previous);
      assert.ok(calls.some(s => s.url.includes("refunds?")));
      assert.ok(calls.every(s => s.account === ACCOUNT));
      assert.deepEqual([w.intents.length, w.mails.length, w.refunds.length], [1, 1, 1]);
    });
  }
});

describe("platform and host booking isolation", () => {
  for (const type of ["payment_intent.succeeded", "payment_intent.payment_failed", "charge.refunded", "charge.refund.updated"]) {
    it(`a signed platform ${type} lacking Muse metadata cannot modify a Muse booking`, async () => {
      const { w } = await start();
      const before = structuredClone(w.row);
      const r = await post(platformEvent(w, type), platform);
      assert.equal(r.status, 200);
      assert.deepEqual(w.row, before);
      assert.deepEqual([w.mails.length, w.refunds.length], [0, 0]);
    });
  }

  for (const source of ["ai-agent", null]) {
    it(`compares the platform source at write time (${source})`, async () => {
      const { w } = await start();
      w.row.source = source;
      let writes = 0;
      w.db = (op, run) => {
        if (op.table === "bookings" && op.kind === "update") { writes++; w.row.source = "muse"; }
        return run();
      };
      assert.equal((await post(platformEvent(w, "payment_intent.succeeded"), platform)).status, 200);
      assert.deepEqual([writes, w.row.source, w.row.status], [1, "muse", "pending"]);
    });

    it(`still processes genuine platform payments and refund notifications (${source})`, async () => {
      const { w } = await start();
      w.row.source = source;
      delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
      for (const type of ["payment_intent.succeeded", "payment_intent.succeeded", "charge.refund.updated", "charge.refunded"]) {
        const r = await post(platformEvent(w, type), platform);
        assert.deepEqual([r.status, r.body.status], [200, "ok"]);
        if (type === "charge.refund.updated") assert.equal(w.row.refund_status, "failed");
        if (type === "payment_intent.succeeded") assert.equal(w.row.status, "confirmed");
      }
      assert.deepEqual([w.row.status, w.row.refund_status], ["cancelled", "succeeded"]);
    });
  }
});

describe("Late success on a busy connected account", () => {
  for (const fault of ["none", "time", "account", "event", "intent", "mode", "unavailable"] as const) {
    it("checks the exact second against Stripe and falls back on a mismatch: " + fault, async () => {
      Object.assign(process.env, ENV);
      const w = world();
      await paidButEnded(w);
      w.clock += 60_000;
      mock.timers.enable({ apis: ["Date"], now: w.clock });
      globalThis.fetch = network(w);
      const pi = w.intents[0];
      const id = "evt_" + pi.id;
      const created = Math.floor(pi.paid_at / 1000);
      let narrow = 0, broad = 0;
      w.list = (kind, page, url) => {
        if (kind !== "events") return page;
        if (!url.searchParams.has("created[lte]")) { broad++; return page; }
        narrow++;
        if (fault === "unavailable") return null;
        const e = page.data[0];
        if (fault === "account") e.account = "acct_Other";
        if (fault === "event") e.id += "Other";
        if (fault === "intent") e.data.object.id += "Other";
        if (fault === "mode") e.livemode = true;
        return page;
      };
      // A misleading early timestamp must never make this late charge confirm a stay.
      const delivery = event(w, { id, created: fault === "time" ? pi.created + 1 : created });
      assert.equal((await post(delivery)).status, 200);
      assert.equal((await post(delivery)).status, 200);
      assert.deepEqual([narrow, broad], [1, fault === "none" ? 0 : 1]);
      assert.deepEqual([w.row.status, w.row.refund_outcome.action, w.refunds.length, w.mails.length],
        ["expired", "refunded", 1, 0]);
    });
  }

  it("missing independent evidence keeps the case open for a retry", async () => {
    Object.assign(process.env, ENV);
    const w = world();
    await paidButEnded(w);
    mock.timers.enable({ apis: ["Date"], now: w.clock });
    globalThis.fetch = network(w);
    w.list = (kind, page) => kind === "events" ? { ...page, data: [] } : page;
    const pi = w.intents[0];
    const delivered = event(w, { id: "evt_" + pi.id, created: Math.floor(pi.paid_at / 1000) });
    assert.equal((await post(delivered)).status, 500);
    assert.deepEqual([w.refunds.length, w.mails.length, w.row.refund_outcome.action], [0, 0, "confirming"]);
    w.list = (_kind, page) => page;
    assert.equal((await post(delivered)).status, 200);
    assert.deepEqual([w.refunds.length, w.mails.length], [1, 0]);
  });
});
