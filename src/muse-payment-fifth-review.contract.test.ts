/**
 * The findings of the fifth independent review of Muse's payments (CEO's order 2026-12-25 20:10 UTC,
 * docs/adr/0023-muse-payment-lifecycle.md). Each test was run on 3b3091f before the code was changed.
 *
 * SIMULATED: Stripe, the database, the clock and the node's receipt function are in-memory stand-ins
 * (muse-payment-world.ts). The HTTP tests run the real api/stripe-webhook.ts with its own real dependencies
 * and a made-up signing secret; only the network under them is the same stand-in. No key is real.
 */
import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import handler, { handleEvent } from "../api/stripe-webhook.js";
import { bookStay, sweepLatePayments } from "../lib/muse-booking.js";
import { ACCOUNT, ARGS, DAY, MIN, MINOR, PROPERTY, SPT, T0, body, charged, paidButEnded, read, take, world, type Row, type World } from "./muse-payment-world.js";

const HOUR = 60 * MIN;
const AGAIN = { ...ARGS, payment_token: "spt_two", request_id: "req-2" };

async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const { error, warn } = console;
  console.error = console.warn = () => {};
  try { return await fn(); } finally { console.error = error; console.warn = warn; }
}
const sweep = (w: World) => quiet(() => sweepLatePayments(w.deps));
const guest = (w: World) => quiet(() => read(w));
const refundsDown = (w: World) => {
  w.net = (url, _method, run) => (url.includes("refunds?") ? new Response("{}", { status: 500 }) : run());
};
const refundPosts = (w: World) => w.sent.filter((s) => s.url.endsWith("/v1/refunds")).length;

// ── Fault 3: "refunded in full" is said only while it can be read ───────────────

/** An ended booking whose full refund has been read as succeeded. */
async function refundedInFull(): Promise<World> {
  const w = world();
  await paidButEnded(w);
  await sweep(w);
  assert.equal(w.row.refund_outcome.action, "refunded");
  assert.equal((await guest(w)).payment.refunded_in_full, true, "a refund that has been read is said");
  assert.equal(w.refunds.length, 1);
  return w;
}
function nothingMoved(w: World) {
  assert.equal(w.intents.length, 1, "no second charge");
  assert.equal(w.refunds.length, 1, "no second refund");
  assert.equal(refundPosts(w), 1, "no second request for a refund");
}
function saidUnknown(w: World, view: Row) {
  assert.deepEqual([view.payment.refunded_in_full, view.payment.refund_status], [false, "unknown"]);
  assert.match(view.message, /could not be read/);
  // What was known stays, and the next look is due at once.
  const o = w.row.refund_outcome;
  assert.equal(o.refund_id, "re_1");
  assert.equal(o.refunded_minor, MINOR);
  assert.ok(o.refunded_at && o.unread_since);
  assert.equal(o.settled, false);
  assert.ok(Date.parse(o.next_check_at) <= w.clock);
}

describe("F3 a full refund that can no longer be verified", () => {
  it("3A it has failed while the list of refunds answers HTTP 500: unknown at once, then followed up", async () => {
    const w = await refundedInFull();
    w.later(2 * DAY);
    w.refunds[0].status = "failed";
    refundsDown(w);
    await sweep(w);
    saidUnknown(w, await guest(w));
    w.net = null;
    w.later(2 * DAY + 10 * MIN);
    const d = await sweep(w);
    assert.deepEqual((await guest(w)).payment, { refunded_in_full: false, refund_status: "refund_needs_follow_up" });
    assert.equal(d.attention_open, 1);
    assert.equal(w.row.refund_outcome.reason, "refund_failed");
    nothingMoved(w);
  });

  const unreadable: Array<[string, (w: World) => void]> = [
    ["3B HTTP 500, the refund unchanged", refundsDown],
    ["3C the same refund twice in one answer", (w) => { w.list = (kind, page) => (kind === "refunds" ? { ...page, data: [...page.data, ...page.data] } : page); }],
    ["3D the list says all, the charge says nothing", (w) => { w.show = (pi) => ({ ...pi, latest_charge: { ...pi.latest_charge, amount_refunded: 0 } }); }],
  ];
  for (const [what, breakIt] of unreadable) {
    it(`${what}: unknown to the guest; 3E verified again when Stripe is right`, async () => {
      const w = await refundedInFull();
      const { list, show } = w;
      w.later(2 * DAY);
      breakIt(w);
      await sweep(w);
      saidUnknown(w, await guest(w));
      Object.assign(w, { net: null, list, show });
      w.later(2 * DAY + 10 * MIN);
      const d = await sweep(w);
      const view = await guest(w);
      assert.deepEqual(view.payment, { refunded_in_full: true, refund_status: "refunded" });
      assert.equal(view.message, undefined);
      assert.equal(d.attention_open, 0);
      assert.equal(w.row.refund_outcome.unread_since, undefined);
      nothingMoved(w);
    });

    it(`3F ${what.slice(3)}: a new payment token is not charged`, async () => {
      const w = await refundedInFull();
      w.later(2 * DAY);
      breakIt(w);
      for (const token of ["spt_two", "spt_three"]) {
        const r = body(await quiet(() => bookStay({ ...AGAIN, payment_token: token, request_id: token }, w.deps)));
        assert.equal(r.error, "earlier_payment_unsettled");
      }
      saidUnknown(w, await guest(w));
      nothingMoved(w);
    });
  }

  it("the guest asks before the daily look: Stripe is read, not our record", async () => {
    const w = await refundedInFull();
    w.later(HOUR);
    w.refunds[0].status = "failed";
    assert.deepEqual((await guest(w)).payment, { refunded_in_full: false, refund_status: "refund_needs_follow_up" });
    nothingMoved(w);
  });

  it("the guest asks after the 35 days of watching, and Stripe does not answer: unknown", async () => {
    const w = await refundedInFull();
    for (const d of [20, 36]) { w.later(d * DAY); await sweep(w); }
    assert.equal(w.row.refund_outcome.settled, true);
    w.later(40 * DAY);
    refundsDown(w);
    saidUnknown(w, await guest(w));
    w.net = null;
    w.later(40 * DAY + 10 * MIN);
    await sweep(w);
    assert.equal((await guest(w)).payment.refunded_in_full, true);
    nothingMoved(w);
  });

  it("a confirmed booking the host has refunded: the same", async () => {
    const w = world();
    await quiet(() => bookStay(ARGS, w.deps));
    w.later(HOUR);
    w.refunds.push({ id: "re_h", object: "refund", payment_intent: "pi_1", amount: MINOR, status: "succeeded" });
    await sweep(w);
    assert.equal((await guest(w)).payment.refunded_in_full, true);
    w.later(2 * DAY);
    refundsDown(w);
    await sweep(w);
    const view = await guest(w);
    assert.deepEqual([view.status, view.payment.refunded_in_full, view.payment.refund_status], ["confirmed", false, "unknown"]);
    assert.match(view.message, /could not be read/);
    assert.equal(w.row.refund_outcome.refunded_minor, MINOR, "what was known stays");
    w.net = null;
    w.later(2 * DAY + 10 * MIN);
    await sweep(w);
    assert.equal((await guest(w)).payment.refunded_in_full, true);
  });

  it("50 questions at once while Stripe does not answer: none promises a refund, and nothing moves", async () => {
    const w = await refundedInFull();
    w.later(2 * DAY);
    refundsDown(w);
    const views = await quiet(() => Promise.all(Array.from({ length: 50 }, () => read(w))));
    assert.deepEqual([...new Set(views.map((v) => v.payment?.refunded_in_full))], [false]);
    nothingMoved(w);
  });
});

// ── Fault 4: Stripe is told to send the event again when the payment could not be read ──

const event = (w: World, over: Row = {}): Row => ({
  id: "evt_1", type: "payment_intent.succeeded", account: ACCOUNT, livemode: false, data: { object: structuredClone(w.intents[0]) }, ...over,
});
const deliver = (w: World, e: Row = event(w)) =>
  quiet(() => handleEvent(e as never, { muse: w.deps, supabase: w.deps.db } as never)).then((r) => r.status, () => "again");

/** Paid at minute 3; the event arrives while the booking is pending (4A) or has ended (4B). */
async function paidAtThree(ended: boolean): Promise<World> {
  const w = world();
  w.pay[SPT] = "processing";
  await bookStay(ARGS, w.deps);
  take(w.intents[0], T0 + 3 * MIN);
  w.later((ended ? 20 : 5) * MIN);
  if (ended) w.expireHolds();
  return w;
}
function bookedOnce(w: World) {
  assert.equal(w.row.status, "confirmed");
  assert.deepEqual([w.rows.length, charged(w), w.refunds.length, w.mails.length], [1, 1, 0, 1], "one booking, one charge, no refund, one receipt");
}

for (const [no, ended] of [["4A pending", false], ["4B expired", true]] as const) {
  describe(`F4 an event, and the booking is ${no}`, () => {
    const faults: Array<[string, (w: World) => void]> = [
      ["the refunds answer HTTP 500", refundsDown],
      ["the refunds' answer is lost", (w) => { w.net = (url, _m, run) => { if (url.includes("refunds?")) throw new TypeError("fetch failed"); return run(); }; }],
      ["the refunds' list is not whole", (w) => { w.list = (kind, page) => (kind === "refunds" ? { data: [], has_more: true } : page); }],
      ["the payment answers HTTP 500", (w) => { w.net = (url, _m, run) => (url.includes("payment_intents/") ? new Response("{}", { status: 500 }) : run()); }],
      ["the payment comes without its charge", (w) => { w.show = (pi) => ({ ...pi, latest_charge: "ch_1" }); }],
      ["the database refuses the confirmation", (w) => { w.db = (op, run) => (op.kind === "update" && op.payload?.status === "confirmed" ? { data: null, error: { code: "08006" } } : run()); }],
      ["the host's account cannot be read", (w) => { w.db = (op, run) => (op.table === "host_direct_charge_accounts" ? { data: null, error: { code: "08006" } } : run()); }],
    ];
    for (const [what, breakIt] of faults) {
      it(`${what}: sent again, nothing confirmed or refunded; Stripe's next delivery books it once`, async () => {
        const w = await paidAtThree(ended);
        const { list, show } = w;
        breakIt(w);
        assert.equal(await deliver(w), "again");
        assert.equal(await deliver(w), "again", "for as long as it cannot be read");
        assert.notEqual(w.row.status, "confirmed");
        assert.equal(w.refunds.length, 0);
        Object.assign(w, { net: null, db: null, list, show });
        w.later((ended ? 25 : 8) * MIN);
        assert.equal(await deliver(w), "ok");
        assert.equal(await deliver(w), "ok", "delivered twice");
        bookedOnce(w);
      });
    }

    it("Stripe never sends it again: the check every ten minutes books it", async () => {
      const w = await paidAtThree(ended);
      refundsDown(w);
      assert.equal(await deliver(w), "again");
      w.net = null;
      w.later(30 * MIN);
      await sweep(w);
      bookedOnce(w);
    });

    it("the dates were taken meanwhile: paid back once, not booked", async () => {
      const w = await paidAtThree(ended);
      refundsDown(w);
      assert.equal(await deliver(w), "again");
      w.net = null;
      w.later(30 * MIN);
      w.expireHolds();
      w.rows.push({ id: "other", property_id: PROPERTY, status: "confirmed", source: "direct", check_in_date: ARGS.checkIn, check_out_date: ARGS.checkOut });
      assert.equal(await deliver(w), "ok");
      assert.equal(await deliver(w), "ok");
      assert.deepEqual([w.row.status, w.refunds.length, w.refunds[0].amount, w.mails.length], ["expired", 1, MINOR, 0]);
    });

    it("ten deliveries at once after the fault: booked once", async () => {
      const w = await paidAtThree(ended);
      refundsDown(w);
      await deliver(w);
      w.net = null;
      await Promise.all(Array.from({ length: 10 }, () => deliver(w)));
      await deliver(w);
      bookedOnce(w);
    });

    it("what is not this booking's, or not a Muse payment, is answered once and changes nothing", async () => {
      const w = await paidAtThree(ended);
      const before = structuredClone(w.row);
      refundsDown(w);
      for (const over of [{ account: "acct_other" }, { livemode: true }, { type: "payout.paid" }, { data: { object: { id: "pi_unknown", metadata: {} } } }]) {
        assert.equal(await deliver(w, event(w, over)), "ignored", JSON.stringify(over));
      }
      assert.deepEqual(w.row, before);
      assert.equal(w.sent.filter((s) => s.url.includes("refunds")).length, 0);
    });
  });
}

describe("F4 events in another order", () => {
  it("the refund's event before the payment's: neither books it, and nothing is refunded twice", async () => {
    const w = await paidAtThree(false);
    w.refunds.push({ id: "re_h", object: "refund", payment_intent: "pi_1", amount: MINOR, status: "succeeded" });
    const refund = event(w, { type: "charge.refunded", data: { object: { id: "ch_pi_1", payment_intent: "pi_1", metadata: {} } } });
    // The charge itself says the money went back: decided, although the list cannot be read.
    refundsDown(w);
    assert.equal(await deliver(w, refund), "ok");
    // The payment itself cannot be read: not decided.
    w.net = (url, _m, run) => (url.includes("payment_intents/") ? new Response("{}", { status: 500 }) : run());
    assert.equal(await deliver(w, refund), "again");
    w.net = null;
    assert.equal(await deliver(w, refund), "ok");
    assert.equal(await deliver(w), "ok");
    w.later(30 * MIN);
    await sweep(w);
    assert.deepEqual([w.row.status, w.refunds.length, w.mails.length, refundPosts(w)], ["expired", 1, 0, 0]);
  });

  it("a booking already confirmed: the event is ok once the refunds are read, and changes nothing", async () => {
    const w = world();
    await quiet(() => bookStay(ARGS, w.deps));
    refundsDown(w);
    assert.equal(await deliver(w), "again");
    w.net = null;
    assert.equal(await deliver(w), "ok");
    bookedOnce(w);
  });

  it("confirmed by the event, but not read after it: sent again, and the receipt goes out once", async () => {
    const w = await paidAtThree(false);
    let lists = 0;
    w.net = (url, _m, run) => (url.includes("refunds?") && ++lists > 1 ? new Response("{}", { status: 500 }) : run());
    assert.equal(await deliver(w), "again");
    assert.deepEqual([w.row.status, w.mails.length], ["confirmed", 0]);
    w.net = null;
    assert.equal(await deliver(w), "ok");
    bookedOnce(w);
  });
});

// ── The whole HTTP path, on this machine ────────────────────────────────────────

const SECRET = "whsec_simulated_not_a_secret";
const NODE = "https://node.example.test";
const ENV = {
  STRIPE_CONNECT_WEBHOOK_SECRET: SECRET, STRIPE_WEBHOOK_SECRET: "whsec_simulated_platform", STRIPE_SECRET_KEY: "sk_test_123",
  SUPABASE_URL: NODE, SUPABASE_SERVICE_ROLE_KEY: "simulated-service", SUPABASE_ANON_KEY: "simulated-anon", CHANNEX_PUSH_TOKEN: "",
};

/** The database's HTTP interface, the node's receipt function and Stripe, all from the same world. */
function network(w: World): typeof fetch {
  const locks: Row[] = [];
  const json = (b: unknown, status = 200) => new Response(b === null ? null : JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.origin === "https://api.stripe.com") return w.deps.fetch(url.href, init);
    if (url.origin !== NODE) throw new Error(`no network in this test: ${url.origin}`);
    const payload = init?.body ? JSON.parse(String(init.body)) : null;
    if (url.pathname.startsWith("/functions/v1/")) { w.nodeSends(payload.bookingId); return json({ ok: true, sent: true }); }
    const table = url.pathname.split("/").pop()!, method = init?.method ?? "GET";
    const one = new Headers(init?.headers).get("accept")?.includes("vnd.pgrst.object");
    if (table === "booking_locks") {
      if (method === "POST") { locks.push({ id: `lock-${locks.length}`, ...payload }); return json(one ? locks.at(-1) : [locks.at(-1)], 201); }
      return method === "GET" ? json([]) : new Response(null, { status: 204 });
    }
    if (table === "property_blocked_dates") return json([]);
    let q = (w.deps.db as never as { from: (t: string) => any }).from(table);
    q = method === "PATCH" ? q.update(payload) : method === "POST" ? q.insert(payload) : q.select();
    for (const [k, v] of url.searchParams) {
      if (k === "select" || k === "order" || k === "columns") continue;
      if (k === "limit") { q = q.limit(Number(v)); continue; }
      if (k === "or") { q = q.or(v.slice(1, -1)); continue; }
      const [op, ...rest] = v.split("."), value = rest.join(".");
      q = op === "in" ? q.in(k, value.slice(1, -1).split(",").map((x) => x.replace(/"/g, ""))) : q[op](k, value === "null" ? null : value);
    }
    const { data, error } = await q;
    if (error) return json({ message: "", ...error }, error.code === "23505" ? 409 : 500);
    const rows = (Array.isArray(data) ? data : data ? [data] : []).map((r: Row) => (table === "properties" ? { buffer_nights_before: 0, buffer_nights_after: 0, ...r } : r));
    if (!one) return json(rows, method === "POST" ? 201 : 200);
    return rows.length === 1 ? json(rows[0]) : json({ code: "PGRST116", message: "", details: `The result contains ${rows.length} rows` }, 406);
  }) as typeof fetch;
}

async function post(e: Row, secret = SECRET): Promise<{ status: number; body: Row }> {
  const raw = JSON.stringify(e), t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");
  const out = { status: 0, body: {} as Row };
  const res = { setHeader() {}, status(s: number) { out.status = s; return res; }, json(b: Row) { out.body = b; return res; } };
  await quiet(() => handler({ method: "POST", body: raw, headers: { "stripe-signature": `t=${t},v1=${v1}` } } as never, res as never) as Promise<unknown>);
  return out;
}

describe("F4 over HTTP, with a signature", () => {
  const before = { env: { ...process.env }, fetch: globalThis.fetch };
  afterEach(() => { mock.timers.reset(); globalThis.fetch = before.fetch; process.env = { ...before.env }; });
  const start = async (ended: boolean) => {
    const w = await paidAtThree(ended);
    mock.timers.enable({ apis: ["Date"], now: w.clock });
    Object.assign(process.env, ENV);
    globalThis.fetch = network(w);
    return w;
  };
  const at = (w: World, m: number) => { w.later(m * MIN); mock.timers.setTime(w.clock); };

  for (const [no, ended] of [["4A pending", false], ["4B expired", true]] as const) {
    it(`${no}: HTTP 500 while the refunds cannot be read, then 200 and one booking`, async () => {
      const w = await start(ended);
      refundsDown(w);
      assert.equal((await post(event(w))).status, 500);
      assert.notEqual(w.row.status, "confirmed");
      w.net = null;
      at(w, ended ? 25 : 8);
      assert.deepEqual([(await post(event(w))).status, (await post(event(w))).status], [200, 200]);
      bookedOnce(w);
    });
  }

  it("a false signature: HTTP 400, and nothing is read or changed", async () => {
    const w = await start(false);
    const calls = w.sent.length, row = structuredClone(w.row);
    assert.equal((await post(event(w), "whsec_other")).status, 400);
    assert.deepEqual([w.sent.length, w.row], [calls, row]);
  });

  it("another host's account, and an event nobody asked for: HTTP 200, once and for all", async () => {
    const w = await start(false);
    refundsDown(w);
    assert.deepEqual(await Promise.all([post(event(w, { account: "acct_other" })), post(event(w, { type: "payout.paid" }))]).then((r) => r.map((x) => [x.status, x.body.status])),
      [[200, "ignored"], [200, "ignored"]]);
    assert.equal(w.row.status, "pending");
  });
});

