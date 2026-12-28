import { approveRebooking } from "./muse-rebook-fixture.js";
/**
 * The ninth independent review (CEO message 2026-12-26 10:53 UTC; docs/adr/0023-muse-payment-lifecycle.md, rule 13).
 *
 * The finding: a payment of 4 900 of which 10 had been paid back, its id only in the record of its refund. After two
 * empty lists from Stripe it was closed as never made, and a new attempt charged the guest again.
 *
 * Eight reviews had each found one more way to the same second charge, because the tests were chosen examples. Here
 * the ways are made by a machine: every truth × where the payment's id is kept × what is written down × each answer
 * Stripe can give, twice. What is expected is never asked of the code under test. It is counted at the simulated
 * Stripe: is the guest's money still there when a new charge is made?
 *
 * Run on d6b4e8d before the code was changed. SIMULATED: Stripe, the database and the clock
 * (src/muse-payment-world.ts). Most answers are wrong on purpose: that Stripe gives them is not claimed.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bookStay, settleFromEvent, sweepLatePayments } from "../lib/muse-booking.js";
import { ACCOUNT, ARGS, DAY, MIN, MINOR, SPT, T0, body, paidButEnded, read, take, world, type Row, type World } from "./muse-payment-world.js";

console.log = console.warn = console.error = () => {};
const NEW = { ...ARGS, payment_token: "spt_new", request_id: "req-new" };
const newWorld = () => { const w = world(); w.validUntil = "2027-06-01T00:00:00Z"; return w; };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

/** What Stripe holds of a payment that the guest has not got back. The answer key: no function of lib/ is used. */
const held = (w: World, pi: Row): number =>
  pi.status !== "succeeded" ? 0 : pi.amount - w.refunds.filter((r) => r.payment_intent === pi.id && r.status === "succeeded").reduce((n, r) => n + r.amount, 0);
/** Charges that were made while an earlier payment by the guest was not paid back in full. */
function watch(w: World): { second: number } {
  const seen = { second: 0 };
  const fetch = w.deps.fetch;
  w.deps.fetch = (async (url: string, init?: RequestInit) => {
    const open = w.intents.some((p) => held(w, p) > 0);
    const before = w.creates.length;
    const answer = await fetch(url, init);
    if (w.creates.length > before && open) seen.second++;
    return answer;
  }) as typeof w.deps.fetch;
  return seen;
}

// ── The dimensions ───────────────────────────────────────────────────────────

/** What is true at Stripe of the first payment, made after its hold had run out. */
const TRUTHS: Record<string, (w: World) => Promise<void>> = {
  "paid, nothing paid back": async (w) => { await paidButEnded(w); },
  "paid, 10 paid back": async (w) => { await paidButEnded(w); w.refunds.push({ id: "re_part", payment_intent: "pi_1", amount: 1_000, status: "succeeded" }); },
  "paid, the refund is on its way": async (w) => { await paidButEnded(w); w.refunds.push({ id: "re_wait", payment_intent: "pi_1", amount: MINOR, status: "pending" }); },
  "paid, the refund failed": async (w) => { await paidButEnded(w); w.refunds.push({ id: "re_fail", payment_intent: "pi_1", amount: MINOR, status: "failed" }); },
};
/** Where the payment's id is when the wrong answers begin. */
const ID_KEPT: Record<string, (row: Row) => void> = {
  "on the booking": () => {},
  "only in the record": (row) => { row.stripe_payment_intent_id = null; },
};
/** What the database holds when the wrong answers begin. */
const RECORD: Record<string, (w: World) => Promise<void> | void> = {
  "as this version writes it": () => {},
  "closed as never made by an earlier version": (w) => {
    const o = w.row.refund_outcome;
    if (o) w.row.refund_outcome = { ...o, action: "none", reason: "no_payment_intent", settled: true, needs_attention: false, next_check_at: null };
  },
  "as an earlier version wrote it, without the new mark": (w) => { if (w.row.refund_outcome) delete w.row.refund_outcome.money_seen_at; },
};
type Lie = (w: World) => void;
const shape = (f: (pi: Row) => void): Lie => (w) => { w.show = (pi) => { if (pi.id === "pi_1") f(pi); return pi; }; };
const noRefunds = (w: World) => { w.list = (kind, page) => (kind === "refunds" ? { ...page, data: [] } : page); };
const unpaid = (status: string) => shape((pi) => { pi.status = status; pi.amount_received = 0; pi.latest_charge = null; });
/** What Stripe answers about the first payment. */
const ANSWERS: Record<string, Lie> = {
  "the truth": () => {},
  "every list is empty": (w) => { w.list = (_k, page) => ({ ...page, data: [] }); },
  "the list of payments is empty": (w) => { w.list = (kind, page) => (kind === "payment_intents" ? { ...page, data: [] } : page); },
  "canceled, nothing received": unpaid("canceled"),
  "canceled, no amount": shape((pi) => { pi.status = "canceled"; delete pi.amount_received; }),
  "no payment method, nothing received": unpaid("requires_payment_method"),
  "waits for the guest": unpaid("requires_action"),
  "in progress": unpaid("processing"),
  "no refund, on the list or the charge": (w) => { shape((pi) => { if (pi.latest_charge) Object.assign(pi.latest_charge, { amount_refunded: 0, refunded: false }); })(w); noRefunds(w); },
  "the charge says that all is paid back": (w) => { shape((pi) => { if (pi.latest_charge) Object.assign(pi.latest_charge, { amount_refunded: MINOR, refunded: true }); })(w); },
  "less was received": shape((pi) => { pi.amount_received = 1_000; pi.amount = 1_000; if (pi.latest_charge) Object.assign(pi.latest_charge, { amount: 1_000, amount_captured: 1_000, refunded: true }); }),
  "another booking's payment": shape((pi) => { pi.metadata.booking_id = "00000000-0000-4000-8000-000000000000"; }),
  "no such payment": (w) => { w.net = (url, _m, run) => (/payment_intents\/pi_1/.test(url) ? json({ error: { code: "resource_missing" } }, 404) : run()); },
  "server error": (w) => { w.net = (url, m, run) => (m === "GET" ? json({}, 500) : run()); },
};
const honest = (w: World) => { w.show = (pi) => pi; w.list = (_k, page) => page; w.net = null; };

/** A closed record of a payment whose money the guest has not got back. */
const closedWrongly = (w: World) => ["none", "intent_cancelled", "refunded"].includes(w.row.refund_outcome?.action) && held(w, w.intents[0]) > 0;

describe("no second charge while the guest's money is held: every combination", () => {
  for (const [truth, make] of Object.entries(TRUTHS)) for (const [where, keep] of Object.entries(ID_KEPT)) for (const [record, write] of Object.entries(RECORD)) {
    it(`${truth}; the id ${where}; the record ${record}`, async () => {
      const wrong: string[] = [];
      for (const [a, first] of Object.entries(ANSWERS)) for (const [b, then] of Object.entries(ANSWERS)) {
        const w = newWorld();
        // The host's own Stripe refuses to pay back, so the money stays: the refunds are those of the truth.
        w.net = (url, m, run) => (url.endsWith("/v1/refunds") && m === "POST" ? json({ error: { type: "invalid_request_error", code: "insufficient_funds" } }, 400) : run());
        await make(w);
        await sweepLatePayments(w.deps);
        await write(w);
        keep(w.row);
        const seen = watch(w);
        honest(w);
        first(w);
        w.later(DAY + 2 * 60 * MIN);
        await sweepLatePayments(w.deps);
        const closed = [closedWrongly(w) && record !== "closed as never made by an earlier version"];
        honest(w);
        then(w);
        w.later(2 * DAY + 4 * 60 * MIN);
        await sweepLatePayments(w.deps);
        w.later(2 * DAY + 4 * 60 * MIN + 11 * MIN);
        await bookStay(NEW, w.deps);
        w.later(2 * DAY + 4 * 60 * MIN + 22 * MIN);
        await bookStay({ ...NEW, payment_token: "spt_new_2", request_id: "req-new-2" }, w.deps);
        if (seen.second) wrong.push(`second charge: ${a}, then ${b}`);
        if (closed[0]) wrong.push(`closed with money held: ${a}`);
      }
      assert.deepEqual(wrong, [], `${wrong.length} of ${Object.keys(ANSWERS).length ** 2}`);
    });
  }
});

describe("the reviewer's case, step by step", () => {
  async function partlyBack() {
    const w = newWorld();
    await paidButEnded(w);
    w.refunds.push({ id: "re_part", payment_intent: "pi_1", amount: 1_000, status: "succeeded" });
    w.later(21 * MIN);
    await sweepLatePayments(w.deps);
    assert.equal(w.row.refund_outcome.payment_intent_id, "pi_1");
    w.row.stripe_payment_intent_id = null;
    return w;
  }
  it("two empty lists do not close a payment of which 10 of 4 900 is paid back", async () => {
    const w = await partlyBack(), seen = watch(w);
    ANSWERS["every list is empty"](w);
    for (const at of [DAY + 60 * MIN, 2 * DAY + 2 * 60 * MIN]) { w.later(at); await sweepLatePayments(w.deps); }
    await bookStay(NEW, w.deps);
    assert.deepEqual([seen.second, w.creates.length], [0, 1], "one charge");
    assert.notEqual(w.row.refund_outcome.settled, true, "still followed");
    assert.equal((await read(w)).payment?.refunded_in_full ?? false, false);
  });
  it("control: with whole answers the new charge is refused as well", async () => {
    const w = await partlyBack(), seen = watch(w);
    await bookStay(NEW, w.deps);
    assert.deepEqual([seen.second, w.creates.length], [0, 1]);
  });
  it("control: once the rest is paid back, the guest can book again, once", async () => {
    const w = await partlyBack(), seen = watch(w);
    w.refunds.push({ id: "re_rest", payment_intent: "pi_1", amount: MINOR - 1_000, status: "succeeded" });
    w.later(DAY + 60 * MIN);
    await sweepLatePayments(w.deps);
    await approveRebooking(w.deps, NEW);
    await bookStay(NEW, w.deps);
    assert.deepEqual([seen.second, w.creates.length, w.rows.filter((r) => r.status === "confirmed").length], [0, 2, 1]);
  });
});

describe("money that was seen before the booking ended is remembered", () => {
  /** Paid inside the hold, seen by one look that could not confirm, then every answer says that nothing was taken. */
  for (const seenBy of ["the guest's look", "the sweep", "Stripe's event"]) for (const [answer, lie] of Object.entries(ANSWERS).filter(([a]) => a !== "the truth")) {
    it(`seen by ${seenBy}; then: ${answer}`, async () => {
      const w = newWorld(), seen = watch(w);
      w.pay[SPT] = "processing";
      await bookStay(ARGS, w.deps);
      take(w.intents[0], T0 + 3 * MIN);
      w.later(4 * MIN);
      w.net = (url, m, run) => (url.includes("/v1/refunds?") || (seenBy === "Stripe's event" && m === "GET") ? json({}, 500) : run());
      if (seenBy === "the guest's look") await read(w);
      else if (seenBy === "the sweep") await sweepLatePayments(w.deps);
      else await settleFromEvent({ type: "payment_intent.succeeded", account: ACCOUNT, livemode: false, object: structuredClone(w.intents[0]) }, w.deps).catch(() => {});
      assert.equal(w.row.status, "pending");
      honest(w);
      lie(w);
      w.later(20 * MIN);
      w.expireHolds();
      for (const at of [21 * MIN, 40 * MIN, 60 * MIN]) { w.later(at); await sweepLatePayments(w.deps); }
      await bookStay(NEW, w.deps);
      assert.equal(seen.second, 0, "no second charge");
      honest(w);
      for (const at of [DAY + 3 * 60 * MIN, 2 * DAY + 5 * 60 * MIN]) { w.later(at); await sweepLatePayments(w.deps); }
      const own = w.rows.some((r) => r.status === "confirmed" && r.stripe_payment_intent_id === "pi_1");
      assert.ok(own || held(w, w.intents[0]) === 0 || w.row.refund_outcome.needs_attention === true, "booked, paid back or marked for a person");
    });
  }
  it("a refund seen while the booking was pending keeps it from being confirmed when Stripe no longer shows it", async () => {
    const w = newWorld();
    w.pay[SPT] = "processing";
    await bookStay(ARGS, w.deps);
    take(w.intents[0], T0 + 3 * MIN);
    w.refunds.push({ id: "re_host", payment_intent: "pi_1", amount: MINOR, status: "succeeded" });
    w.later(4 * MIN);
    await read(w);
    ANSWERS["no refund, on the list or the charge"](w);
    w.later(5 * MIN);
    await read(w);
    assert.equal(w.row.status, "pending");
  });
});

describe("a guest who was never charged is not shut out", () => {
  for (const status of ["requires_action", "declined"]) {
    it(`${status}: the next attempt is charged once`, async () => {
      const w = newWorld(), seen = watch(w);
      w.pay[SPT] = status;
      await bookStay(ARGS, w.deps);
      w.later(20 * MIN);
      w.expireHolds();
      await bookStay(NEW, w.deps);
      assert.deepEqual([seen.second, w.creates.length, w.rows.filter((r) => r.status === "confirmed").length], [0, 2, 1]);
    });
  }
  it("no response and two whole empty lists do not prove that the request was never received", async () => {
    const w = newWorld();
    w.net = (url, m, run) => { if (m === "POST" && url.endsWith("/v1/payment_intents")) throw new Error("no connection"); return run(); };
    await bookStay(ARGS, w.deps);
    w.net = null;
    w.later(20 * MIN);
    w.expireHolds();
    for (const at of [40 * MIN, 50 * MIN, 60 * MIN]) { w.later(at); await sweepLatePayments(w.deps); }
    assert.equal(body(await bookStay(NEW, w.deps)).error, "earlier_payment_unsettled");
    assert.deepEqual([w.creates.length, w.rows.filter((r) => r.status === "confirmed").length], [0, 0]);
  });
});
