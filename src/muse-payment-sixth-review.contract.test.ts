import { approveRebooking } from "./muse-rebook-fixture.js";
/**
 * The findings of the sixth independent review of Muse's payments (CEO's order 2026-12-25 21:08 UTC,
 * docs/adr/0023-muse-payment-lifecycle.md). Each finding's tests were run on d956bf0 before the code was changed.
 *
 * SIMULATED: Stripe, the database, the clock and the node's receipt function are in-memory stand-ins
 * (muse-payment-world.ts). The decisions are the real ones, also behind the HTTP requests (muse-payment-http.ts).
 */
import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { bookStay, sweepLatePayments } from "../lib/muse-booking.js";
import { paymentProblem, refundsOn } from "../lib/muse-payment-truth.js";
import { ARGS, DAY, MIN, MINOR, SPT, body, charged, paidButEnded, read, take, world, type Answer, type Op, type Row, type World } from "./muse-payment-world.js";
import { ENV, deliver, event, network, paidAtThree, post, quiet } from "./muse-payment-http.js";

const HOUR = 60 * MIN;
const AGAIN = { ...ARGS, payment_token: "spt_two", request_id: "req-2" };
const sweep = (w: World) => quiet(() => sweepLatePayments(w.deps));
const guest = (w: World) => quiet(() => read(w));
const book = async (w: World, args: Row = ARGS) => body(await quiet(() => bookStay(args, w.deps)));
const refundPosts = (w: World) => w.sent.filter((s) => s.url.endsWith("/v1/refunds")).length;
const refundsDown = (w: World) => { w.net = (url, _m, run) => (url.includes("refunds?") ? new Response("{}", { status: 500 }) : run()); };
/** Every read works; no booking can be written. */
const bookingsReadOnly = (w: World) => {
  w.db = (op, run) => (op.table === "bookings" && op.kind === "update" ? { data: null, error: { code: "unavailable" } } : run());
};
const byHost = (w: World, over: Row = {}) => w.refunds.push({ id: "re_X", object: "refund", status: "succeeded", amount: MINOR, payment_intent: w.intents[0].id, ...over });

// ── Fault 1: what the last look says, also when it could not be stored ──────────

/** Ended, paid back in full, and the refund read as succeeded. */
async function refundedInFull(): Promise<World> {
  const w = world();
  await paidButEnded(w);
  await sweep(w);
  assert.equal(w.row.refund_outcome.action, "refunded");
  return w;
}
const nothingMoved = (w: World) => assert.deepEqual([w.intents.length, w.refunds.length, refundPosts(w)], [1, 1, 1], "no second charge or refund");

describe("F1 the refund has failed and the database cannot store it", () => {
  it("1A the guest is told what Stripe says, not what is stored", async () => {
    const w = await refundedInFull();
    w.later(2 * DAY);
    w.refunds[0].status = "failed";
    bookingsReadOnly(w);
    const a = await guest(w);
    assert.deepEqual(a.payment, { refunded_in_full: false, refund_status: "refund_needs_follow_up" });
    // The next check says that it could not store it, and the first one that can finds it.
    assert.ok((await sweep(w)).failed > 0);
    w.db = null;
    w.later(2 * DAY + 10 * MIN);
    assert.equal((await sweep(w)).attention_open, 1);
    assert.equal(w.row.refund_outcome.reason, "refund_failed");
    nothingMoved(w);
  });

  it("1B and Stripe's list of refunds answers HTTP 500: unknown", async () => {
    const w = await refundedInFull();
    w.later(2 * DAY);
    w.refunds[0].status = "failed";
    bookingsReadOnly(w);
    refundsDown(w);
    const a = await guest(w);
    assert.deepEqual([a.payment.refunded_in_full, a.payment.refund_status], [false, "unknown"]);
    assert.match(a.message, /could not be read/);
    nothingMoved(w);
  });

  it("1C after 37 days, and then the database is back: the check finds it", async () => {
    const w = await refundedInFull();
    w.later(36 * DAY);
    await sweep(w);
    w.later(37 * DAY);
    w.refunds[0].status = "failed";
    bookingsReadOnly(w);
    const a = await guest(w);
    assert.notEqual(a.payment.refunded_in_full, true);
    w.db = null;
    w.later(37 * DAY + 10 * MIN);
    const c = await sweep(w);
    assert.equal(c.attention_open, 1);
    assert.equal(w.row.refund_outcome.action, "refund_incomplete");
    assert.equal((await guest(w)).payment.refund_status, "refund_needs_follow_up");
    nothingMoved(w);
  });

  it("a record that an earlier version closed for good is read again", async () => {
    const w = await refundedInFull();
    Object.assign(w.row.refund_outcome, { settled: true, next_check_at: null });
    w.later(60 * DAY);
    w.refunds[0].status = "failed";
    assert.equal((await sweep(w)).attention_open, 1);
    nothingMoved(w);
  });

  const now: Array<[string, (w: World) => void, Row]> = [
    ["still succeeded", () => {}, { refunded_in_full: true, refund_status: "refunded" }],
    ["now in part", (w) => { w.refunds[0].amount = 1000; }, { refunded_in_full: false, refund_status: "refund_needs_follow_up" }],
    ["now pending", (w) => { w.refunds[0].status = "pending"; }, { refunded_in_full: false, refund_status: "refund_pending" }],
    ["now waiting for the guest", (w) => { w.refunds[0].status = "requires_action"; }, { refunded_in_full: false, refund_status: "refund_needs_follow_up" }],
    ["canceled", (w) => { w.refunds[0].status = "canceled"; }, { refunded_in_full: false, refund_status: "refund_needs_follow_up" }],
  ];
  for (const [what, change, said] of now) for (const stored of [true, false]) {
    it(`the refund is ${what}, and it can${stored ? "" : "not"} be stored: said as Stripe shows it`, async () => {
      const w = await refundedInFull();
      w.later(2 * DAY);
      change(w);
      if (!stored) bookingsReadOnly(w);
      assert.deepEqual((await guest(w)).payment, said);
      await approveRebooking(w.deps, AGAIN);
      assert.equal((await book(w, AGAIN)).error, stored && said.refunded_in_full ? undefined : "earlier_payment_unsettled");
      assert.equal(refundPosts(w), 1);
    });
  }

  it("the write is made and its answer lost: it counts as stored", async () => {
    const w = await refundedInFull();
    w.later(2 * DAY);
    w.refunds[0].status = "failed";
    let lost = 0;
    w.db = (op, run) => { const a = run(); return op.table === "bookings" && op.kind === "update" && lost++ === 0 ? { data: null, error: { code: "08006" } } : a; };
    assert.equal((await guest(w)).payment.refund_status, "refund_needs_follow_up");
    assert.equal((await sweep(w)).attention_open, 1);
    nothingMoved(w);
  });

  it("neither written nor read: the answer says that nothing is known", async () => {
    const w = await refundedInFull();
    w.later(2 * DAY);
    w.refunds[0].status = "failed";
    let reads = 0;
    w.db = (op, run) => (op.table === "bookings" && (op.kind === "update" || ++reads > 1) ? { data: null, error: { code: "08006" } } : run());
    const a = await guest(w);
    assert.notEqual(a.payment?.refunded_in_full, true);
    nothingMoved(w);
  });

  it("another run stores the old answer in between: what Stripe says now is told", async () => {
    const w = await refundedInFull();
    w.later(2 * DAY);
    w.refunds[0].status = "failed";
    let once = false;
    w.db = (op, run) => {
      if (op.table === "bookings" && op.kind === "update" && !once) { once = true; w.row.refund_outcome = { ...w.row.refund_outcome, rev: "another" }; }
      return run();
    };
    assert.equal((await guest(w)).payment.refund_status, "refund_needs_follow_up");
    assert.equal(w.row.refund_outcome.action, "refund_incomplete");
    nothingMoved(w);
  });
});

// ── Fault 2: a booking that has ended is never said to be confirmed ─────────────

const CANCELS: Array<[string, Row]> = [["its refund running", { status: "cancelled", refund_outcome: { running: true } }], ["nothing else", { status: "cancelled" }]];
/** The node cancels right before the n-th read of the confirmed booking. */
function cancelAtRead(w: World, n: number, change: Row) {
  let reads = 0, done = false;
  w.db = (op, run) => {
    if (op.table === "bookings" && op.kind === "select" && !op.head && w.row?.status === "confirmed" && !done && ++reads === n) { Object.assign(w.row, change); done = true; }
    return run();
  };
  return () => done;
}

describe("F2 the booking is cancelled while the guest is being answered", () => {
  for (const [what, change] of CANCELS) {
    it(`2A during a read, ${what}: cancelled`, async () => {
      const w = world();
      w.deps.afterConfirmed = () => {};
      await book(w);
      const cancelled = cancelAtRead(w, 2, change);
      const a = await guest(w);
      assert.ok(cancelled());
      assert.equal(a.status, "cancelled");
      assert.equal(a.next_action, undefined);
      assert.deepEqual([w.refunds.length, w.intents.length], [0, 1], "the node pays back, not this server");
    });

    it(`2B during the first answer, ${what}: not confirmed, and the guest gets the booking's id`, async () => {
      const w = world();
      w.deps.afterConfirmed = () => {};
      const cancelled = cancelAtRead(w, 1, change);
      const a = await book(w);
      assert.ok(cancelled());
      assert.equal(a.status, "cancelled");
      assert.equal(a.booking_id, w.row.id);
      assert.ok(a.guest_token);
      assert.doesNotMatch(a.message, /charged nothing|has been refunded/);
      assert.deepEqual([w.refunds.length, w.intents.length, w.row.status], [0, 1, "cancelled"]);
    });

    for (const at of ["the refunds are read", "the payment is read"]) for (const first of [true, false]) {
      it(`while ${at} at Stripe, ${what}, ${first ? "first answer" : "a later read"}: not confirmed`, async () => {
        const w = world();
        if (!first) await book(w);
        w.net = (url, _m, run) => {
          if (w.row?.status === "confirmed" && url.includes(at.includes("refunds") ? "refunds?" : "payment_intents/")) Object.assign(w.row, change);
          return run();
        };
        const a = first ? await book(w) : await guest(w);
        assert.equal(w.row.status, "cancelled");
        assert.equal(a.status, "cancelled");
        assert.equal(w.refunds.length, 0);
      });
    }

    it(`a delayed payment is confirmed by the guest's own question and cancelled at once, ${what}`, async () => {
      const w = await paidAtThree(false);
      cancelAtRead(w, 1, change);
      const a = await guest(w);
      assert.deepEqual([w.row.status, a.status, w.refunds.length], ["cancelled", "cancelled", 0]);
      assert.equal(w.mails.length, 0);
    });

    it(`the same call again, ${what}: ended, and no new charge`, async () => {
      const w = world();
      await book(w);
      cancelAtRead(w, 2, change);
      const a = await book(w);
      assert.equal(a.status, "cancelled");
      assert.equal(w.creates.length, 1);
    });

    it(`event, check and guest at once, ${what}: nobody confirms it again or pays it back twice`, async () => {
      const w = await paidAtThree(false);
      const cancelled = cancelAtRead(w, 3, change);
      const all = await Promise.all([deliver(w), sweep(w), guest(w), deliver(w), guest(w)]);
      if (!cancelled()) await guest(w);
      assert.equal(w.row.status, "cancelled");
      assert.equal((await guest(w)).status, "cancelled");
      assert.ok(all);
      assert.deepEqual([w.refunds.length, charged(w)], [0, 1]);
    });
  }

  it("its state cannot be read after the confirmation: the answer does not say confirmed", async () => {
    const w = world();
    w.db = (op, run) => (op.table === "bookings" && op.kind === "select" && w.row?.status === "confirmed" ? { data: null, error: { code: "08006" } } : run());
    const a = await book(w);
    assert.notEqual(a.status, "confirmed");
    assert.equal(a.booking_id, w.row.id);
    assert.ok(a.guest_token);
    w.db = null;
    assert.equal((await guest(w)).status, "confirmed");
  });

  it("cancelled by the node while a full refund was on record: said as Stripe shows it", async () => {
    const w = world();
    await book(w);
    byHost(w);
    w.later(HOUR);
    await sweep(w);
    assert.equal(w.row.refund_outcome.refund_state, "refunded");
    w.row.status = "cancelled";
    w.refunds[0].status = "failed";
    const a = await guest(w);
    assert.equal(a.status, "cancelled");
    assert.notEqual(a.payment?.refunded_in_full, true);
    w.refunds[0].status = "succeeded";
    assert.equal((await guest(w)).payment.refunded_in_full, true);
    assert.equal(refundPosts(w), 0);
  });
});

// ── Fault 3: one rule for a payment, in both repositories ───────────────────────

const VECTORS = JSON.parse(readFileSync(new URL("../contracts/muse-payment-vectors.json", import.meta.url), "utf8")) as {
  base: Row; vectors: Array<{ name: string; verdict: string; paid_back_if_not_booked: boolean; set?: Row; remove?: string[] }>;
};
/** The facts of one line: the base with its changes. */
function facts(v: { set?: Row; remove?: string[] }): Row {
  const f = structuredClone(VECTORS.base);
  const at = (path: string) => { const keys = path.split("."), last = keys.pop()!; return [keys.reduce((o, k) => o[k], f), last] as const; };
  for (const [path, value] of Object.entries(v.set ?? {})) { const [o, k] = at(path); o[k] = structuredClone(value); }
  for (const path of v.remove ?? []) { const [o, k] = at(path); delete o[k]; }
  return f;
}
const VERDICT: Record<string, string> = {
  not_succeeded: "unknown", unidentified: "unknown", incomplete: "unknown", not_this_booking: "mismatch", wrong_currency: "mismatch", wrong_amount: "mismatch",
  platform_fee: "mismatch", other_recipient: "mismatch", refunded: "refunded",
};

describe("F3 what a payment is worth is decided as hemmabo-smart-stays decides it", () => {
  for (const v of VECTORS.vectors) {
    it(`${v.name}: ${v.verdict}`, () => {
      const f = facts(v);
      const problem = paymentProblem(f.intent, {
        intentId: f.booking.stripe_payment_intent_id, bookingId: f.booking.id, propertyId: f.booking.property_id, livemode: false,
        amountMinor: Math.round(f.booking.total_price * 100), currency: f.booking.currency,
      });
      const { state } = refundsOn(f.intent, f.refunds);
      const verdict = f.refunds.length && state === "unknown" ? "unknown"
        : !["none", "refund_failed", "unknown"].includes(state) ? "refunded"
        // The charge says that something is paid back, and no refund says so.
        : problem === "refunded" ? "unknown" : problem ? VERDICT[problem] ?? `not a verdict: ${problem}` : "stands";
      assert.equal(verdict, v.verdict);
    });
  }

  // The same lines through the whole booking. What the world decides itself (ids, refunds, the row) is left out.
  const through = VECTORS.vectors.filter((v) => Object.keys(v.set ?? {}).concat(v.remove ?? []).every((p) => p.startsWith("intent.") && !p.startsWith("intent.id") && !p.startsWith("intent.status") && !p.startsWith("intent.livemode") && !p.includes("amount_refunded"))
    && v.name !== "the payment has no metadata");
  const shape = (v: (typeof through)[number]) => (pi: Row) => {
    const f = facts(v).intent as Row, base = VECTORS.base.intent as Row;
    for (const path of Object.keys(v.set ?? {}).concat(v.remove ?? [])) {
      const keys = path.split(".").slice(1), last = keys.pop()!;
      const get = (o: Row) => keys.reduce((x, k) => x?.[k], o);
      const to = get(pi), from = get(f);
      if (!(last in from)) delete to[last];
      else to[last] = last === "payment_intent" && from[last] !== "pi_2" ? { id: pi.id } : from[last];
    }
    assert.ok(base);
  };
  it("the lines that are walked through the booking are most of them", () => assert.ok(through.length >= 35, String(through.length)));
  for (const v of through) for (const late of [false, true]) {
    it(`${late ? "paid later, " : ""}${v.name}: ${v.verdict === "stands" ? "booked once" : "never booked"}`, async () => {
      const w = world();
      if (late) {
        w.pay[SPT] = "processing";
        await book(w);
        take(w.intents[0], w.clock);
        shape(v)(w.intents[0]);
        w.later(MIN);
        await deliver(w);
        await guest(w);
      } else {
        w.shape = shape(v);
        await book(w);
      }
      if (v.verdict === "stands") {
        assert.deepEqual([w.row.status, w.mails.length, w.refunds.length], ["confirmed", 1, 0]);
        return;
      }
      for (const m of [5, 20, 40, 25 * 60, 50 * 60]) { w.later(m * MIN); w.expireHolds(); await sweep(w); await guest(w); }
      assert.notEqual(w.row.status, "confirmed");
      assert.equal(w.mails.length, 0);
      assert.equal(refundPosts(w), v.paid_back_if_not_booked ? 1 : 0, "paid back only when it is certain whose it is and what was taken");
      if (!v.paid_back_if_not_booked) assert.equal((await sweep(w)).attention_open, 1, "and otherwise a person sees it");
      w.shape = () => {};
      await approveRebooking(w.deps, AGAIN);
      assert.equal((await book(w, AGAIN)).error, v.paid_back_if_not_booked ? undefined : "earlier_payment_unsettled");
    });
  }

  it("3E a confirmed booking whose payment is no longer what it was: marked, and no receipt is let go", async () => {
    const w = world();
    w.deps.afterConfirmed = () => {};
    await book(w);
    w.messages[0].status = "cancelled";
    w.show = (pi) => ({ ...pi, latest_charge: { ...pi.latest_charge, application_fee_amount: 5 } });
    w.later(HOUR);
    assert.equal((await sweep(w)).attention_open, 1);
    const a = await guest(w);
    assert.equal(a.status, "confirmed");
    assert.equal(a.payment.refund_status, "payment_needs_follow_up");
    assert.equal(w.messages[0].status, "cancelled");
    assert.equal(refundPosts(w), 0, "a confirmed booking is not paid back by this server");
    w.show = (pi) => pi;
    w.later(26 * HOUR);
    assert.equal((await sweep(w)).attention_open, 0);
    assert.equal(w.messages[0].status, "pending");
  });
});

// ── Fault 4: HTTP 200 only when what is needed has been stored ──────────────────

describe("F4 over HTTP, with a signature", () => {
  const before = { env: { ...process.env }, fetch: globalThis.fetch };
  afterEach(() => { mock.timers.reset(); globalThis.fetch = before.fetch; process.env = { ...before.env }; });
  const start = async (ended = false) => {
    const w = await paidAtThree(ended);
    mock.timers.enable({ apis: ["Date"], now: w.clock });
    Object.assign(process.env, ENV);
    globalThis.fetch = network(w);
    return w;
  };
  const at = (w: World, ms: number) => { w.later(ms); mock.timers.setTime(w.clock); };
  const send = async (w: World) => (await post(event(w))).status;
  const refundAtConfirm = (w: World, fail: (op: Op) => boolean) => {
    let refunded = false;
    w.db = (op, run): Answer => {
      if (fail(op)) return { data: null, error: { code: "08006" } };
      const a = run();
      if (op.table === "bookings" && op.kind === "update" && op.payload?.status === "confirmed" && a.data && !refunded) { refunded = true; byHost(w); }
      return a;
    };
  };
  const markFails = (op: Op) => op.table === "bookings" && op.kind === "update" && op.payload?.refund_outcome?.action === "confirmed_refunded";
  const receiptFails = (op: Op) => op.table === "booking_messages" && op.kind === "update";

  for (const ended of [false, true]) {
    const when = ended ? "the hold has run out" : "still held";
    it(`4A refunded in the moment it is confirmed, and the mark is not stored (${when}): 500, then 200 and marked`, async () => {
      const w = await start(ended);
      refundAtConfirm(w, markFails);
      assert.equal(await send(w), 500);
      assert.deepEqual([w.row.status, w.messages[0].status, w.mails.length], ["confirmed", "cancelled", 0]);
      assert.equal(await send(w), 500, "for as long as it cannot be stored");
      w.db = null;
      assert.deepEqual([...new Set(await Promise.all(Array.from({ length: 10 }, () => send(w))))].filter((s) => s !== 200 && s !== 500), []);
      assert.equal(await send(w), 200);
      assert.equal(w.row.refund_outcome.action, "confirmed_refunded");
      assert.equal(w.row.refund_outcome.needs_attention, true);
      assert.deepEqual([w.mails.length, w.refunds.length, charged(w), w.rows.length], [0, 1, 1, 1]);
    });

    it(`4B the receipt cannot be let go (${when}): 500, then 200 and one receipt`, async () => {
      const w = await start(ended);
      w.db = (op, run) => (receiptFails(op) ? { data: null, error: { code: "08006" } } : run());
      assert.equal(await send(w), 500);
      assert.deepEqual([w.row.status, w.messages[0].status], ["confirmed", "cancelled"]);
      assert.equal(await send(w), 500);
      w.db = null;
      await Promise.all(Array.from({ length: 10 }, () => send(w)));
      assert.equal(await send(w), 200);
      assert.deepEqual([w.row.status, w.mails.length, w.refunds.length, charged(w)], ["confirmed", 1, 0, 1]);
    });

    it(`4C nothing fails (${when}): 200, one booking, one receipt, no refund`, async () => {
      const w = await start(ended);
      assert.deepEqual([await send(w), await send(w)], [200, 200]);
      assert.deepEqual([w.row.status, w.rows.length, w.mails.length, w.refunds.length, charged(w)], ["confirmed", 1, 1, 0, 1]);
    });

    it(`4A and Stripe never sends it again (${when}): the check marks it`, async () => {
      const w = await start(ended);
      refundAtConfirm(w, markFails);
      assert.equal(await send(w), 500);
      w.db = null;
      at(w, (ended ? 35 : 20) * MIN);
      assert.equal((await sweep(w)).attention_open, 1);
      assert.equal(w.row.refund_outcome.action, "confirmed_refunded");
      assert.deepEqual([w.mails.length, w.refunds.length], [0, 1]);
      await sweep(w);
      assert.equal(await send(w), 200);
      assert.equal(w.row.refund_outcome.needs_attention, true, "the mark stays");
    });

    it(`4B and Stripe never sends it again (${when}): the check sends the receipt, once`, async () => {
      const w = await start(ended);
      w.db = (op, run) => (receiptFails(op) ? { data: null, error: { code: "08006" } } : run());
      assert.equal(await send(w), 500);
      at(w, (ended ? 35 : 20) * MIN);
      assert.ok((await sweep(w)).failed > 0, "and the check says so while it fails");
      w.db = null;
      at(w, (ended ? 45 : 30) * MIN);
      await sweep(w);
      await sweep(w);
      w.nodeBackup();
      assert.deepEqual([w.row.status, w.mails.length], ["confirmed", 1]);
    });
  }

  it("the receipt is let go and the answer is lost: 500, and one receipt in the end", async () => {
    const w = await start();
    let lost = false;
    w.db = (op, run) => { const a = run(); if (receiptFails(op) && !lost) { lost = true; return { data: null, error: { code: "08006" } }; } return a; };
    assert.equal(await send(w), 500);
    assert.equal(await send(w), 200);
    w.nodeBackup();
    assert.equal(w.mails.length, 1);
  });

  it("the guest's own question finds what could not be stored: it is told, and followed up", async () => {
    const w = await start();
    refundAtConfirm(w, markFails);
    const a = await guest(w);
    assert.equal(a.payment.refunded_in_full, true);
    w.db = null;
    at(w, 20 * MIN);
    assert.equal((await sweep(w)).attention_open, 1);
  });
});


// ── Found in our own review of the finished change ─────────────────────────────

describe("own review: the guest is never left without a word about money that may have been taken", () => {
  const paidInTimeAndEnded = async () => {
    const w = world();
    w.pay[SPT] = "processing";
    await book(w);
    take(w.intents[0], 3 * MIN + Date.parse("2026-12-07T10:00:00Z"));
    w.later(20 * MIN);
    w.expireHolds();
    return w;
  };
  const down = { payment: "payment_intents/", refunds: "refunds?" };
  for (const [what, part] of Object.entries(down)) {
    it(`an ended booking whose ${what} cannot be read: unknown, and the outcome when Stripe answers`, async () => {
      const w = await paidInTimeAndEnded();
      w.net = (url, _m, run) => (url.includes(part) ? new Response("{}", { status: 500 }) : run());
      const a = await guest(w);
      assert.equal(a.status, "expired");
      assert.deepEqual(a.payment, { refunded_in_full: false, refund_status: "unknown" });
      assert.ok(a.message);
      w.net = null;
      assert.equal((await guest(w)).status, "confirmed");
      assert.deepEqual([charged(w), w.refunds.length], [1, 0]);
    });
  }

  it("a payment that was declined, read and closed: nothing is said of a refund", async () => {
    const w = world();
    w.pay[SPT] = "requires_payment_method";
    await book(w);
    const a = await guest(w);
    assert.deepEqual([a.status, a.payment], ["cancelled", undefined]);
  });

  it("paid, not booked, and the refund cannot be stored: not called marked for a person, and paid back later, once", async () => {
    const w = world();
    let paid = false;
    w.db = (op, run) => {
      if (op.table !== "bookings" || op.kind !== "update") return run();
      if (op.payload?.status === "confirmed") { paid = true; return { data: null, error: { code: "08006" } }; }
      return paid && op.payload?.refund_outcome ? { data: null, error: { code: "08006" } } : run();
    };
    const a = await book(w);
    assert.equal(a.error, "paid_not_confirmed");
    assert.doesNotMatch(a.message, /marked for follow-up|has been refunded/);
    assert.equal(w.refunds.length, 0);
    w.db = null;
    w.later(20 * MIN);
    await sweep(w);
    await sweep(w);
    assert.deepEqual([w.row.status, w.refunds.length, charged(w), w.row.refund_outcome.action], ["cancelled", 1, 1, "refunded"]);
  });
});
