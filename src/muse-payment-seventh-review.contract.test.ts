import { approveRebooking } from "./muse-rebook-fixture.js";
/**
 * The seventh independent review (CEO order 2026-12-26 06:30 UTC; docs/adr/0023-muse-payment-lifecycle.md):
 *
 *  1. a payment with a wrong amount or currency was paid back automatically although something else about it was
 *     missing, contradictory or not the host's alone;
 *  2. a refund counted as whole on one figure alone, so the guest was told so, and could be charged again, while
 *     Stripe's answers contradicted each other.
 *
 * Written before the code was changed, and run on f45ac1c. SIMULATED: Stripe, the database and the clock
 * (src/muse-payment-world.ts). What is expected is counted at the simulated Stripe: calls that charge or pay back.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bookStay, settleFromEvent, sweepLatePayments } from "../lib/muse-booking.js";
import { ARGS, DAY, MIN, MINOR, SPT, T0, body, charged, read, take, world, type Row, type World } from "./muse-payment-world.js";

console.log = console.warn = console.error = () => {};
const HOUR = 60 * MIN;
const NEW = { ...ARGS, payment_token: "spt_two", request_id: "req-2" };
type Shape = (pi: Row) => void;
const refundsAsked = (w: World) => w.refunds.length;
const confirmed = (w: World) => w.rows.filter((r) => r.status === "confirmed").length;
const newWorld = () => { const w = world(); w.validUntil = "2027-02-01T00:00:00Z"; return w; };
/** What Stripe shows from the first answer on. */
const shows = (w: World, ...shapes: Shape[]) => { w.show = (pi) => { if (pi.latest_charge) for (const s of shapes) s(pi); return pi; }; };
async function hours(w: World, n: number) {
  for (let i = 0; i < n * 6; i++) { w.clock += 10 * MIN; w.expireHolds(); await sweepLatePayments(w.deps); }
}

const WRONG: Array<[string, Shape]> = [
  ["100 less", (pi) => { pi.amount -= 100; pi.amount_received -= 100; pi.latest_charge.amount -= 100; pi.latest_charge.amount_captured -= 100; }],
  ["usd", (pi) => { pi.currency = pi.latest_charge.currency = "usd"; }],
];
/** person: known to be somebody else's money, so it is marked at once. Else it is read again, and marked after a day. */
const ALSO: Array<[string, Shape, boolean]> = [
  ["a: a fee on the charge", (pi) => { pi.latest_charge.application_fee_amount = 5; }, true],
  ["b: the payment is sent on", (pi) => { pi.transfer_data = { destination: "acct_other" }; }, true],
  ["c: another recipient on the charge", (pi) => { pi.latest_charge.destination = "acct_other"; }, true],
  ["d: another payment's charge", (pi) => { pi.latest_charge.payment_intent = "pi_other"; }, false],
  ["e: the charge is not paid", (pi) => { pi.latest_charge.paid = false; }, false],
  ["f: the charge does not say whether it is refunded", (pi) => { delete pi.latest_charge.refunded; }, false],
];
const COURSES: Array<[string, (w: World) => Promise<void>]> = [
  ["paid at once", async (w) => { await bookStay(ARGS, w.deps); }],
  ["paid at minute 20, looked at in minute 21", async (w) => {
    w.pay[SPT] = "processing";
    await bookStay(ARGS, w.deps);
    w.later(20 * MIN); w.expireHolds();
    take(w.intents[0], w.clock);
    w.later(21 * MIN);
    await sweepLatePayments(w.deps);
  }],
];
async function neverPaidBack(w: World, course: (w: World) => Promise<void>, atOnce: boolean) {
  await course(w);
  await hours(w, 1);
  assert.equal(w.row.refund_outcome?.needs_attention === true, atOnce, "marked for a person at once only when it is somebody else's money");
  const a = body(await bookStay(NEW, w.deps));
  assert.equal(a.error, "earlier_payment_unsettled");
  assert.notEqual((await read(w)).payment?.refunded_in_full, true);
  await hours(w, 30);
  assert.equal((await sweepLatePayments(w.deps)).attention_open, 1, "a person is told");
  assert.equal(body(await bookStay(NEW, w.deps)).error, "earlier_payment_unsettled");
  assert.deepEqual({ refunds: refundsAsked(w), confirmed: confirmed(w), mails: w.mails.length, creates: w.creates.length }, { refunds: 0, confirmed: 0, mails: 0, creates: 1 });
}

describe("F1 no automatic refund while anything else about the payment is wrong or missing", () => {
  for (const [when, course] of COURSES) for (const [also, shape, person] of ALSO) {
    for (const [what, wrong] of WRONG) it(`${when}, ${what}, ${also}`, async () => {
      const w = newWorld();
      shows(w, wrong, shape);
      await neverPaidBack(w, course, person);
    });
    it(`${when}, the right amount and currency, ${also}`, async () => {
      const w = newWorld();
      shows(w, shape);
      await neverPaidBack(w, course, person);
    });
  }
  for (const [when, course] of COURSES) {
    for (const [what, wrong] of WRONG) it(`${when}, ${what} and nothing else: paid back, once, and never booked`, async () => {
      const w = newWorld();
      shows(w, wrong);
      await course(w);
      await hours(w, 3);
      assert.deepEqual([refundsAsked(w), confirmed(w), w.mails.length], [1, 0, 0]);
    });
    it(`${when}, all of it right: ${when === "paid at once" ? "booked" : "too late, paid back once"}`, async () => {
      const w = newWorld();
      await course(w);
      await hours(w, 3);
      assert.deepEqual([refundsAsked(w), confirmed(w), w.mails.length], when === "paid at once" ? [0, 1, 1] : [1, 0, 0]);
    });
    for (const [also, shape] of ALSO.filter(([, , person]) => !person)) it(`${when}, 100 less, ${also}, and an hour later Stripe says it whole: then paid back, once`, async () => {
      const w = newWorld();
      shows(w, WRONG[0][1], shape);
      await course(w);
      await hours(w, 1);
      assert.equal(refundsAsked(w), 0);
      shows(w, WRONG[0][1]);
      await hours(w, 2);
      assert.deepEqual([refundsAsked(w), confirmed(w)], [1, 0]);
    });
  }
  it("three or more faults at once, every choice of them, both courses: nothing is paid back", async () => {
    let runs = 0;
    for (const [when, course] of COURSES) for (let set = 1; set < 256; set++) {
      const all = [...WRONG, ...ALSO].filter((_, i) => set & (1 << i));
      if (all.length < 3) continue;
      const w = newWorld();
      shows(w, ...all.map((x) => x[1]));
      await course(w);
      await hours(w, 1);
      const why = `${when}: ${all.map((x) => x[0]).join(" + ")}`;
      assert.deepEqual([refundsAsked(w), confirmed(w)], [0, 0], why);
      assert.equal(body(await bookStay(NEW, w.deps)).error, "earlier_payment_unsettled", why);
      runs++;
    }
    assert.ok(runs > 400);
  });
  it("an event from Stripe about such a payment: nothing is paid back; what is missing is asked for again", async () => {
    for (const [also, shape, person] of ALSO) {
      const w = newWorld();
      w.pay[SPT] = "processing";
      await bookStay(ARGS, w.deps);
      w.later(20 * MIN); w.expireHolds();
      take(w.intents[0], w.clock);
      shows(w, WRONG[0][1], shape);
      const event = () => settleFromEvent({ type: "payment_intent.succeeded", account: "acct_1HostOwnTest", livemode: false, object: structuredClone(w.intents[0]) }, w.deps);
      if (person) assert.equal(await event(), "ok", also); else await assert.rejects(event(), () => true, also);
      assert.equal(refundsAsked(w), 0, also);
    }
  });
});

/** A payment that came too late and was paid back in full, and recorded so. */
async function paidBack(w: World) {
  await COURSES[1][1](w);
  assert.equal(w.row.refund_outcome.action, "refunded");
  assert.deepEqual([charged(w), refundsAsked(w)], [1, 1]);
}
const list = (w: World, change: (data: Row[]) => Row[] | void) => {
  w.list = (kind, page) => { if (kind === "refunds") page.data = change(page.data) ?? page.data; return page; };
};
const FAULTS: Array<[string, (w: World) => void, string?]> = [
  ["A: the charge is another payment's", (w) => shows(w, (pi) => { pi.latest_charge.payment_intent = "pi_other"; })],
  ["B: the charge says it is not refunded", (w) => shows(w, (pi) => { pi.latest_charge.refunded = false; })],
  ["C: the charge does not say whether it is refunded", (w) => shows(w, (pi) => { delete pi.latest_charge.refunded; })],
  ["D: another currency on the charge", (w) => shows(w, (pi) => { pi.latest_charge.currency = "usd"; })],
  ["E: one more on the charge", (w) => shows(w, (pi) => { pi.latest_charge.amount += 1; })],
  ["F: another currency on the refund", (w) => { w.refunds[0].currency = "usd"; }],
  ["G: the refund is another charge's", (w) => { w.refunds[0].charge = "ch_other"; }],
  ["H: one less refunded, says the charge", (w) => shows(w, (pi) => { pi.latest_charge.amount_refunded -= 1; })],
  ["I: the refund has failed", (w) => { w.refunds[0].status = "failed"; }, "refund_needs_follow_up"],
  ["J: the refund has a status nobody knows", (w) => { w.refunds[0].status = "something_new"; }],
  ["the refund has no currency", (w) => list(w, (d) => { delete d[0].currency; })],
  ["the refund is another payment's", (w) => list(w, (d) => { d[0].payment_intent = "pi_other"; })],
  ["the refund is listed twice", (w) => list(w, (d) => [d[0], d[0]])],
  ["the refund is no longer listed", (w) => list(w, () => [])],
  ["the refund is gone everywhere", (w) => { w.refunds.length = 0; }],
  ["another refund is listed in its place", (w) => list(w, (d) => [{ ...d[0], id: "re_other" }])],
  ["the charge is not expanded", (w) => { w.show = (pi) => ({ ...pi, latest_charge: "ch_pi_1" }); }],
  ["the payment is another booking's", (w) => shows(w, (pi) => { pi.metadata.booking_id = "0b6a1c1e-1111-4222-8333-444455557777"; })],
  ["the refund is on its way after all", (w) => { w.refunds[0].status = "pending"; }, "refund_pending"],
  ["the refund waits for the guest", (w) => { w.refunds[0].status = "requires_action"; }, "refund_needs_follow_up"],
  ["the refund was canceled", (w) => { w.refunds[0].status = "canceled"; }, "refund_needs_follow_up"],
  ["the refund was of a part", (w) => { w.refunds[0].amount = 1000; }, "refund_needs_follow_up"],
];

describe("F2 a refund is whole only when everything Stripe says of it agrees", () => {
  for (const days of [1, 2, 35, 37]) for (const [what, fault, status = "unknown"] of FAULTS) it(`after ${days} days, ${what}: not called whole, no new charge, no second refund, and followed`, async () => {
    const w = newWorld();
    await paidBack(w);
    if (days > 30) { w.later((days - 1) * DAY); await sweepLatePayments(w.deps); assert.equal(w.row.refund_outcome.action, "refunded"); }
    w.later(days * DAY);
    fault(w);
    const kept = refundsAsked(w);
    const a = await read(w);
    assert.equal(a.payment.refunded_in_full, false);
    // A refund still on its way ten days after it was asked for is a person's to look at.
    if (what !== "the payment is another booking's") assert.equal(a.payment.refund_status, status === "refund_pending" && days > 10 ? "refund_needs_follow_up" : status);
    for (let n = 0; n < 2; n++) assert.equal(body(await bookStay({ ...NEW, request_id: `req-${n + 2}` }, w.deps)).error, "earlier_payment_unsettled");
    assert.ok(Date.parse(w.row.refund_outcome.next_check_at) <= w.clock + DAY, "it is read again within a day");
    await hours(w, 26);
    assert.equal(body(await bookStay(NEW, w.deps)).error, "earlier_payment_unsettled");
    assert.equal((await read(w)).payment.refunded_in_full, false);
    if (status !== "refund_pending") assert.equal((await sweepLatePayments(w.deps)).attention_open, 1, "a person is told");
    const posts = w.sent.filter((s) => s.url.endsWith("/v1/refunds")).length;
    assert.deepEqual([w.creates.length, charged(w), refundsAsked(w), posts], [1, 1, kept, 1]);
  });

  for (const days of [1, 2, 35, 37]) it(`K: after ${days} days, all of it agrees: whole, and one new charge at most, whoever asks at once`, async () => {
    for (const n of [1, 2, 10, 100]) {
      const w = newWorld();
      await paidBack(w);
      w.later(days * DAY);
      assert.deepEqual((await read(w)).payment, { refunded_in_full: true, refund_status: "refunded" });
      await approveRebooking(w.deps, { ...NEW, payment_token: "spt_n0", request_id: "req-n0" });
      await Promise.all(Array.from({ length: n }, (_, i) => bookStay({ ...NEW, payment_token: `spt_n${i}`, request_id: `req-n${i}` }, w.deps)));
      assert.deepEqual([w.creates.length, charged(w), confirmed(w), refundsAsked(w)], [2, 2, 1, 1], `${n} at once`);
    }
  });

  for (const n of [2, 10, 100]) it(`${n} calls at once, each with its own token, while the refund contradicts itself: no charge`, async () => {
    const w = newWorld();
    await paidBack(w);
    w.later(DAY);
    FAULTS[1][1](w);
    await Promise.all(Array.from({ length: n }, (_, i) => (i % 3 === 2 ? sweepLatePayments(w.deps) : bookStay({ ...NEW, payment_token: `spt_n${i}`, request_id: `req-n${i}` }, w.deps))));
    assert.deepEqual([w.creates.length, refundsAsked(w)], [1, 1]);
  });

  it("the contradiction, and the database cannot store it: no charge, the guest is told unknown, and it is stored later", async () => {
    for (const [what, fault, status = "unknown"] of FAULTS.slice(0, 10)) {
      const w = newWorld();
      await paidBack(w);
      w.later(2 * DAY);
      fault(w);
      w.db = (op, run) => (op.table === "bookings" && op.kind === "update" ? { data: null, error: { code: "08006" } } : run());
      assert.deepEqual((await read(w)).payment, { refunded_in_full: false, refund_status: status }, what);
      assert.equal(body(await bookStay(NEW, w.deps)).error, "earlier_payment_unsettled", what);
      w.db = null;
      await sweepLatePayments(w.deps);
      assert.equal((await read(w)).payment.refunded_in_full, false, what);
      assert.equal(w.creates.length, 1, what);
    }
  });

  it("the contradiction ends: whole again, and then one new charge", async () => {
    for (const [what, fault] of FAULTS.slice(0, 5)) {
      const w = newWorld();
      await paidBack(w);
      w.later(DAY);
      fault(w);
      await sweepLatePayments(w.deps);
      assert.equal(body(await bookStay(NEW, w.deps)).error, "earlier_payment_unsettled", what);
      w.show = (pi) => pi;
      w.clock += 10 * MIN;
      assert.equal((await read(w)).payment.refunded_in_full, true, what);
      await approveRebooking(w.deps, NEW);
      assert.equal(body(await bookStay(NEW, w.deps)).status, "confirmed", what);
      assert.deepEqual([w.creates.length, refundsAsked(w)], [2, 1], what);
    }
  });

  it("several refunds that make the whole: whole. One krona short: not", async () => {
    for (const short of [0, 100]) {
      const w = newWorld();
      w.pay[SPT] = "processing";
      await bookStay(ARGS, w.deps);
      w.later(20 * MIN); w.expireHolds();
      take(w.intents[0], w.clock);
      // The host pays back in three parts before the check.
      for (const [i, amount] of [200_000, 200_000, MINOR - 400_000 - short].entries()) w.refunds.push({ id: `re_p${i}`, status: "succeeded", amount, payment_intent: "pi_1" });
      await sweepLatePayments(w.deps);
      assert.equal((await read(w)).payment.refunded_in_full, short === 0);
      await approveRebooking(w.deps, NEW);
      const a = body(await bookStay(NEW, w.deps));
      assert.deepEqual([a.status ?? a.error, w.creates.length, refundsAsked(w)], short ? ["earlier_payment_unsettled", 1, 3] : ["confirmed", 2, 3]);
    }
  });

  it("a confirmed booking whose refund contradicts itself is not called refunded, and nothing more is paid back", async () => {
    for (const [what, shape] of [["A", (c: Row) => { c.payment_intent = "pi_other"; }], ["B", (c: Row) => { c.refunded = false; }], ["C", (c: Row) => { delete c.refunded; }], ["D", (c: Row) => { c.currency = "usd"; }], ["E", (c: Row) => { c.amount += 1; }], ["H", (c: Row) => { c.amount_refunded -= 1; }]] as const) {
      const w = newWorld();
      await bookStay(ARGS, w.deps);
      w.later(DAY);
      w.refunds.push({ id: "re_h", status: "succeeded", amount: MINOR, payment_intent: "pi_1" });
      shows(w, (pi) => shape(pi.latest_charge));
      const a = await read(w);
      assert.deepEqual([a.status, a.payment.refunded_in_full, a.payment.refund_status], ["confirmed", false, "unknown"], what);
      await hours(w, 26);
      assert.equal(w.row.refund_outcome.needs_attention, true, what);
      assert.equal(refundsAsked(w), 1, what);
    }
  });

  it("a confirmed booking's known refund is no longer listed: still marked, and the held receipt is not let go", async () => {
    const w = newWorld();
    const after = w.deps.afterConfirmed;
    w.deps.afterConfirmed = undefined;
    await bookStay(ARGS, w.deps);
    w.deps.afterConfirmed = after;
    w.messages[0].status = "cancelled";
    w.refunds.push({ id: "re_h", status: "succeeded", amount: MINOR, payment_intent: "pi_1" });
    w.later(HOUR); await sweepLatePayments(w.deps);
    assert.equal(w.row.refund_outcome.action, "confirmed_refunded");
    w.refunds.length = 0;
    w.later(26 * HOUR); await sweepLatePayments(w.deps);
    assert.deepEqual([w.row.refund_outcome.needs_attention, w.messages[0].status, w.mails.length], [true, "cancelled", 0]);
  });
});
void T0;
