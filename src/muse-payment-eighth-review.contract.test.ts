import { approveRebooking } from "./muse-rebook-fixture.js";
/**
 * The eighth independent review (CEO order 2026-12-26 09:37 UTC; docs/adr/0023-muse-payment-lifecycle.md):
 *
 *  1. «canceled» alone counted as proof that nothing was taken, also when the amount was missing or the charge said
 *     that it was: the guest could then be charged a second time, and the first payment was never read again;
 *  3. a look that could not decide wrote over what was known of an earlier refund, so it was asked for once more;
 *  2. (this repository's part) a waiting receipt was not held when a refund had been found.
 *
 * Written before the code was changed, and run on 3d16a37. SIMULATED: Stripe, the database and the clock
 * (src/muse-payment-world.ts). The answers in 1 and 3 are incomplete or contradictory on purpose: that Stripe
 * gives them is not claimed. What is expected is counted at the simulated Stripe: calls that charge or pay back.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bookStay, settleFromEvent, sweepLatePayments } from "../lib/muse-booking.js";
import { ACCOUNT, ARGS, DAY, MIN, MINOR, SPT, T0, body, charged, chargeOf, paidButEnded, read, take, world, type Row, type World } from "./muse-payment-world.js";

console.log = console.warn = console.error = () => {};
const HOUR = 60 * MIN;
const again = (n: number) => ({ ...ARGS, payment_token: `spt_new_${n}`, request_id: `req-new-${n}` });
const NEW = again(1);
type Shape = (pi: Row) => void;
const newWorld = () => { const w = world(); w.validUntil = "2027-02-01T00:00:00Z"; return w; };
/** What Stripe shows of the first payment. */
const shows = (w: World, shape: Shape | null) => { w.show = (pi) => { if (shape && pi.id === "pi_1") shape(pi); return pi; }; };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
/** Requests to pay back, each with its Idempotency-Key. */
function refundRequests(w: World): string[] {
  const keys: string[] = [], fetch = w.deps.fetch;
  w.deps.fetch = ((url: string, init?: RequestInit) => {
    if (String(url).endsWith("/v1/refunds")) keys.push(String((init?.headers as Record<string, string>)["Idempotency-Key"]));
    return fetch(url, init);
  }) as typeof w.deps.fetch;
  return keys;
}
const event = (w: World, type = "payment_intent.succeeded") => settleFromEvent(
  { type, account: ACCOUNT, livemode: false, object: type === "payment_intent.succeeded" ? structuredClone(w.intents[0]) : { id: "re_1", payment_intent: "pi_1" } }, w.deps);
const count = (w: World) => ({ charges: charged(w), refunds: w.refunds.length, confirmed: w.rows.filter((r) => r.status === "confirmed").length });
/** Every payment that was taken either stands behind a confirmed booking or is paid back. */
function nothingLost(w: World) {
  for (const p of w.intents.filter((x) => x.status === "succeeded")) {
    const booked = w.rows.some((r) => r.status === "confirmed" && r.stripe_payment_intent_id === p.id);
    assert.equal(w.refunds.filter((r) => r.payment_intent === p.id && r.status === "succeeded").length, booked ? 0 : 1, `${p.id} is ${booked ? "booked and kept" : "paid back once"}`);
  }
}
const SECOND = "FAULT 1: a second charge while the first payment is unclear";

// ── 1A ───────────────────────────────────────────────────────────────────────

const canceled = (f: Shape): Shape => (pi) => { pi.status = "canceled"; f(pi); };
const SAYS_CANCELED: Array<[string, Shape]> = [
  ["a: the amount received is missing", canceled((pi) => { delete pi.amount_received; })],
  ["b: the amount received is 0", canceled((pi) => { pi.amount_received = 0; })],
  ["c: the amount received is null", canceled((pi) => { pi.amount_received = null; })],
  ["d: the amount received is the whole of it", canceled(() => {})],
];
/** Not in the order: other ways in which «canceled» is not proof. */
const NOT_PROVEN: Array<[string, Shape]> = [
  ["the amount is missing, and there is no charge", canceled((pi) => { delete pi.amount_received; pi.latest_charge = null; })],
  ["the charge is only an id", canceled((pi) => { pi.amount_received = 0; pi.latest_charge = "ch_pi_1"; })],
  ["the charge is missing", canceled((pi) => { pi.amount_received = 0; delete pi.latest_charge; })],
  ["the charge is under way", canceled((pi) => { pi.amount_received = 0; Object.assign(pi.latest_charge, { status: "pending", paid: false, amount_captured: 0 }); })],
  ["the charge failed and took the money", canceled((pi) => { pi.amount_received = 0; Object.assign(pi.latest_charge, { status: "failed", paid: false }); })],
  ["the failed charge is another payment's", canceled((pi) => { pi.amount_received = 0; Object.assign(pi.latest_charge, { status: "failed", paid: false, captured: false, amount_captured: 0, payment_intent: "pi_other" }); })],
  ["another booking's", canceled((pi) => { pi.amount_received = 0; pi.latest_charge = null; pi.metadata.booking_id = "00000000-0000-4000-8000-000000000001"; })],
  ["another home's", canceled((pi) => { pi.amount_received = 0; pi.latest_charge = null; pi.metadata.property_id = "p2"; })],
  ["the other mode", canceled((pi) => { pi.amount_received = 0; pi.latest_charge = null; pi.livemode = true; })],
];
async function unclear(shape: Shape): Promise<World> {
  const w = newWorld();
  await paidButEnded(w);
  w.later(21 * MIN);
  shows(w, shape);
  return w;
}
async function endsPaidBack(w: World) {
  shows(w, null); w.net = null;
  w.clock += 26 * HOUR;
  await sweepLatePayments(w.deps);
  assert.deepEqual(count(w), { charges: 1, refunds: 1, confirmed: 0 });
  nothingLost(w);
  assert.equal((await read(w)).payment.refunded_in_full, true);
}

describe("F1A the first payment reads as canceled, and its charge says that it was taken", () => {
  for (const [what, shape] of [...SAYS_CANCELED, ...NOT_PROVEN]) it(`1A ${what}`, async () => {
    const w = await unclear(shape);
    const a = body(await bookStay(NEW, w.deps));
    assert.equal(w.creates.length, 1, SECOND);
    assert.equal(a.error, "earlier_payment_unsettled");
    assert.equal((await read(w)).payment.refund_status, "unknown", "never told that nothing was taken");
    await endsPaidBack(w);
  });
  for (const n of [2, 10, 100]) it(`1A ${n} new tokens at once, with the check and Stripe's event, again and again`, async () => {
    for (const [, shape] of SAYS_CANCELED) {
      const w = await unclear(shape);
      for (let k = 0; k < 3; k++) {
        await Promise.all([...Array.from({ length: n }, (_, i) => bookStay(again(k * n + i), w.deps)), sweepLatePayments(w.deps), event(w).catch(() => null)]);
        w.clock += 10 * MIN;
      }
      assert.equal(w.creates.length, 1, SECOND);
      await endsPaidBack(w);
    }
  });
  it("1A it never gets clear: read for ten days, a person is told, and no new charge", async () => {
    const w = await unclear(SAYS_CANCELED[0][1]);
    for (let h = 0; h < 240; h++) { w.clock += HOUR; await sweepLatePayments(w.deps); }
    assert.equal(w.row.refund_outcome.needs_attention, true);
    assert.equal(body(await bookStay(NEW, w.deps)).error, "earlier_payment_unsettled");
    assert.equal(w.creates.length, 1, SECOND);
    await endsPaidBack(w);
  });
  it("1A Stripe's event asks to be sent again until the payment is clear, and ten of them pay back once", async () => {
    const w = await unclear(SAYS_CANCELED[1][1]);
    await assert.rejects(event(w));
    shows(w, null);
    await Promise.all(Array.from({ length: 10 }, () => event(w).catch(() => null)));
    assert.deepEqual(count(w), { charges: 1, refunds: 1, confirmed: 0 });
  });
});

// ── 1B ───────────────────────────────────────────────────────────────────────

const CANCEL_ANSWERS: Array<[string, (pi: Row) => Response]> = [
  ["a: only that it is canceled", () => json({ status: "canceled" })],
  ["b: canceled, another payment's id, 0 received and no charge", (pi) => json({ ...pi, id: "pi_other", status: "canceled", amount_received: 0, latest_charge: null })],
  ["c: canceled, and the money received", (pi) => json({ ...pi, status: "canceled" })],
  ["d: the network breaks", () => { throw new TypeError("network"); }],
];
/** The first payment waits for the guest at the bank; its hold has run out. */
async function waiting(): Promise<World> {
  const w = newWorld();
  w.pay[SPT] = "requires_action";
  await bookStay(ARGS, w.deps);
  w.later(20 * MIN); w.expireHolds();
  return w;
}
describe("F1B the first payment goes through while it is being canceled", () => {
  for (const [what, answer] of CANCEL_ANSWERS) for (const n of [1, 2, 10, 100]) it(`1B ${what}${n > 1 ? `, ${n} at once` : ""}`, async () => {
    const w = await waiting();
    w.net = (url, method, run) => {
      if (method !== "POST" || !url.endsWith("/pi_1/cancel")) return run();
      if (w.intents[0].status !== "succeeded") take(w.intents[0], w.clock);
      return answer(structuredClone(w.intents[0]));
    };
    await Promise.all(Array.from({ length: n }, (_, i) => bookStay(again(i), w.deps)));
    assert.equal(w.creates.length, 1, SECOND);
    await endsPaidBack(w);
  });
  for (const n of [1, 2, 10, 100]) it(`1B e: canceled and never charged: the guest can book again${n > 1 ? `, ${n} at once: once` : ""}`, async () => {
    const w = await waiting();
    const a = await Promise.all(Array.from({ length: n }, (_, i) => bookStay(again(i), w.deps)));
    assert.equal(a.filter((r) => body(r).status === "confirmed").length, 1);
    w.clock += 26 * HOUR;
    await sweepLatePayments(w.deps);
    assert.deepEqual([w.creates.length, count(w)], [2, { charges: 1, refunds: 0, confirmed: 1 }]);
  });
  const failed = (pi: Row): Row => ({ ...chargeOf(pi), status: "failed", paid: false, captured: false, amount_captured: 0 });
  it("1B a card that was declined first: the canceled payment has a failed charge, and the guest can book again", async () => {
    const w = await waiting();
    w.intents[0].latest_charge = failed(w.intents[0]);
    // Unexpanded, as Stripe answers a call that does not ask for the charge.
    w.net = async (url, _m, run) => { const r = run(); return url.endsWith("/cancel") ? json({ ...(await r.json() as Row), latest_charge: "ch_pi_1" }) : r; };
    assert.equal(body(await bookStay(NEW, w.deps)).status, "confirmed");
    assert.deepEqual(count(w), { charges: 1, refunds: 0, confirmed: 1 });
  });
  it("1B the answer to a cancellation that was made is lost: read once more, and the guest can book again", async () => {
    const w = await waiting();
    w.net = (url, _m, run) => { const r = run(); if (url.endsWith("/cancel")) throw new TypeError("network"); return r; };
    assert.equal(body(await bookStay(NEW, w.deps)).status, "confirmed");
    assert.deepEqual(count(w), { charges: 1, refunds: 0, confirmed: 1 });
  });
});

describe("F1C the answer to the charge itself", () => {
  for (const [what, shape] of SAYS_CANCELED) it(`1C ${what}: not called unpaid, and booked when it is clear`, async () => {
    const w = newWorld();
    shows(w, shape);
    const a = body(await bookStay(ARGS, w.deps));
    assert.equal(a.error, "payment_outcome_unknown", "FAULT 1: called unpaid while the charge says that it was taken");
    assert.equal(w.row.status, "pending");
    await bookStay(NEW, w.deps);
    assert.equal(w.creates.length, 1, SECOND);
    shows(w, null);
    w.later(5 * MIN);
    await sweepLatePayments(w.deps);
    assert.deepEqual(count(w), { charges: 1, refunds: 0, confirmed: 1 });
  });
  it("1C declined, and the payment in the error says that money was received: not called unpaid", async () => {
    const w = newWorld();
    w.net = (url, method, run) => {
      const r = run();
      return method === "POST" && url.endsWith("/payment_intents")
        ? json({ error: { type: "card_error", code: "card_declined", message: "x", payment_intent: { id: "pi_1", status: "requires_payment_method", amount_received: MINOR } } }, 402) : r;
    };
    assert.equal(body(await bookStay(ARGS, w.deps)).error, "payment_outcome_unknown");
    w.net = null;
    w.later(5 * MIN);
    await sweepLatePayments(w.deps);
    assert.deepEqual(count(w), { charges: 1, refunds: 0, confirmed: 1 });
  });
  it("1C a card that is declined is still told at once, and another card can pay", async () => {
    const w = newWorld();
    w.pay[SPT] = "declined";
    assert.equal(body(await bookStay(ARGS, w.deps)).error, "payment_failed");
    assert.equal(body(await bookStay(NEW, w.deps)).status, "confirmed");
    assert.deepEqual(count(w), { charges: 1, refunds: 0, confirmed: 1 });
  });
});

// ── 3 ────────────────────────────────────────────────────────────────────────

const REMEMBERED = "FAULT 3: the earlier refund is forgotten";
const ONCE = "FAULT 3: the refund is asked for a second time";
/** Stripe no longer shows the refund that was made. */
const hide = (w: World) => {
  w.show = (pi) => { if (pi.latest_charge) Object.assign(pi.latest_charge, { refunded: false, amount_refunded: 0 }); return pi; };
  w.list = (kind, page) => { if (kind === "refunds") page.data = []; return page; };
};
async function paidBack(): Promise<{ w: World; asked: string[] }> {
  const w = newWorld(), asked = refundRequests(w);
  await paidButEnded(w);
  w.later(21 * MIN);
  await sweepLatePayments(w.deps);
  assert.deepEqual([w.row.refund_outcome.action, w.row.refund_outcome.refund_id, asked.length, w.refunds.length], ["refunded", "re_1", 1, 1]);
  return { w, asked };
}
const remembers = (w: World) => assert.ok(w.row.refund_outcome.refunds?.some((r: Row) => r.id === "re_1"), REMEMBERED);
async function staysOnce(w: World, asked: string[]) {
  remembers(w);
  assert.equal(asked.length, 1, ONCE);
  assert.equal(w.refunds.length, 1);
  const creates = w.creates.length;
  assert.equal(body(await bookStay(NEW, w.deps)).error, "earlier_payment_unsettled");
  assert.equal(w.creates.length, creates, "no new charge");
  assert.notEqual((await read(w)).payment.refunded_in_full, true);
}
const DISTURB: Array<[string, Shape]> = [
  ["A: another home", (pi) => { pi.metadata.property_id = "p2"; }],
  ["B: another booking", (pi) => { pi.metadata.booking_id = "00000000-0000-4000-8000-000000000001"; }],
  ["the charge does not say whether it is refunded", (pi) => { delete pi.latest_charge.refunded; }],
  ["a fee on the charge", (pi) => { pi.latest_charge.application_fee_amount = 5; }],
  ["canceled, it says", (pi) => { pi.status = "canceled"; delete pi.amount_received; }],
  ["the other mode", (pi) => { pi.livemode = true; }],
  ["nothing wrong", () => {}],
];
describe("F3 what is known of a refund is kept, whatever the next look finds", () => {
  for (const [what, shape] of DISTURB) it(`3A ${what}`, async () => {
    const { w, asked } = await paidBack();
    shows(w, shape);
    w.clock += 25 * HOUR;
    await sweepLatePayments(w.deps);
    const kept = w.row.refund_outcome.refunds?.some((r: Row) => r.id === "re_1");
    hide(w);
    w.clock += 25 * HOUR;
    await sweepLatePayments(w.deps);
    assert.equal(asked.length, 1, ONCE);
    assert.ok(kept, REMEMBERED);
    await staysOnce(w, asked);
    // And for as long as it is so.
    for (let h = 0; h < 60; h++) { w.clock += HOUR; await sweepLatePayments(w.deps); }
    assert.equal(w.row.refund_outcome.needs_attention, true, "kept for a person");
    await staysOnce(w, asked);
    // Clear again: paid back, as it was all the time.
    w.show = (pi) => pi; w.list = (_k, page) => page;
    w.clock += 25 * HOUR;
    await sweepLatePayments(w.deps);
    assert.deepEqual([(await read(w)).payment.refunded_in_full, asked.length, w.refunds.length], [true, 1, 1]);
    await approveRebooking(w.deps, NEW);
    assert.equal(body(await bookStay(NEW, w.deps)).status, "confirmed");
  });

  it("3B one disturbance after another, for twenty days", async () => {
    const { w, asked } = await paidBack();
    for (let d = 0; d < 20; d++) {
      w.list = (_k, page) => page;
      if (d % 2) hide(w); else shows(w, DISTURB[(d / 2) % DISTURB.length][1]);
      w.clock += 25 * HOUR;
      await Promise.all([sweepLatePayments(w.deps), read(w), event(w, "refund.updated").catch(() => null)]);
      remembers(w);
    }
    hide(w);
    await staysOnce(w, asked);
  });

  it("3B another host account is connected: nothing is asked for there, and the refund is remembered", async () => {
    const { w, asked } = await paidBack();
    const accounts: string[] = [];
    w.db = (op, run) => (op.table === "host_direct_charge_accounts" ? { data: { stripe_account_id: "acct_1Another", livemode: false, charges_ready_at: "2026-12-06T19:50:27Z" } } : run());
    w.net = () => { accounts.push(String(w.sent.at(-1)?.account)); return json({ error: { code: "resource_missing" } }, 404); };
    w.clock += 25 * HOUR;
    await sweepLatePayments(w.deps);
    assert.ok(accounts.every((a) => a === "acct_1Another"));
    w.db = w.net = null; hide(w);
    w.clock += 25 * HOUR;
    await sweepLatePayments(w.deps);
    await staysOnce(w, asked);
  });

  for (const fault of ["before it is made", "after it is made"]) it(`3B the database fails ${fault}, and the function starts again`, async () => {
    const { w, asked } = await paidBack();
    shows(w, DISTURB[0][1]);
    w.db = (op, run) => { if (op.table !== "bookings" || op.kind !== "update") return run(); if (fault.startsWith("after")) run(); return { data: null, error: { code: "08006" } }; };
    w.clock += 25 * HOUR;
    await sweepLatePayments(w.deps).catch(() => null);
    w.db = null;
    w.deps = { ...w.deps };
    await sweepLatePayments(w.deps);
    hide(w);
    w.clock += 25 * HOUR;
    await sweepLatePayments(w.deps);
    await staysOnce(w, asked);
  });

  for (const n of [10, 100]) it(`3B ${n} events and ${n} checks at once, in every state`, async () => {
    const { w, asked } = await paidBack();
    for (const f of [() => shows(w, DISTURB[1][1]), () => hide(w)]) {
      f();
      w.clock += 25 * HOUR;
      await Promise.all(Array.from({ length: n * 2 }, (_, i) => (i % 2 ? event(w).catch(() => null) : sweepLatePayments(w.deps))));
    }
    await staysOnce(w, asked);
  });

  it("3B Stripe refused the refund: the next attempt is a new one, also when a look in between could not decide", async () => {
    const w = newWorld(), asked = refundRequests(w);
    await paidButEnded(w);
    w.net = (url, _m, run) => (url.endsWith("/v1/refunds") ? json({ error: { type: "invalid_request_error", code: "balance_insufficient" } }, 400) : run());
    w.later(21 * MIN);
    await sweepLatePayments(w.deps);
    assert.equal(w.row.refund_outcome.action, "refund_refused");
    w.net = null; shows(w, DISTURB[0][1]);
    w.clock += HOUR;
    await sweepLatePayments(w.deps);
    shows(w, null);
    w.clock += 25 * HOUR;
    await sweepLatePayments(w.deps);
    assert.deepEqual([asked.length, new Set(asked).size, w.refunds.length, w.row.refund_outcome.action], [2, 2, 1, "refunded"]);
  });

  it("3B the answer to the request is odd: the refund it names is remembered, and never asked for again", async () => {
    const w = newWorld(), asked = refundRequests(w);
    await paidButEnded(w);
    w.net = async (url, method, run) => (method === "POST" && url.endsWith("/v1/refunds") ? json({ ...(await run().json() as Row), currency: "usd" }) : run());
    w.later(21 * MIN);
    await sweepLatePayments(w.deps);
    remembers(w);
    w.net = null; hide(w);
    for (let d = 0; d < 3; d++) { w.clock += 25 * HOUR; await sweepLatePayments(w.deps); }
    await staysOnce(w, asked);
  });
});

// ── 2, this repository's part ────────────────────────────────────────────────

const receipt = (w: World) => w.messages.find((m) => m.message_kind === "agent_booking_confirmation")!;
/** Confirmed, and the node was never reached: the receipt waits. */
async function receiptWaits(): Promise<World> {
  const w = newWorld();
  w.deps.afterConfirmed = undefined;
  await bookStay(ARGS, w.deps);
  assert.deepEqual([w.row.status, receipt(w).status], ["confirmed", "pending"]);
  return w;
}
const refund = (w: World, over: Row = {}) => { const r = { id: "re_host", object: "refund", status: "succeeded", amount: MINOR, payment_intent: "pi_1", ...over }; w.refunds.push(r); return r; };
describe("F2 a receipt that waits is held as soon as a refund is found", () => {
  for (const [what, over] of [["whole", {}], ["on its way", { status: "pending" }], ["a part", { amount: 1000 }], ["waits for the guest", { status: "requires_action" }]] as Array<[string, Row]>) it(`2 ${what}`, async () => {
    const w = await receiptWaits();
    const r = refund(w, over);
    w.clock += HOUR;
    await sweepLatePayments(w.deps);
    assert.deepEqual([w.row.refund_outcome.action, receipt(w).status], ["confirmed_refunded", "cancelled"]);
    // It is no longer shown: known all the same, and still held.
    hide(w);
    for (let d = 0; d < 3; d++) { w.clock += 26 * HOUR; await sweepLatePayments(w.deps); }
    assert.deepEqual([(await read(w)).payment.refund_state, receipt(w).status, w.row.refund_outcome.refunds[0].id], ["unknown", "cancelled", "re_host"]);
    // Shown again, and it failed: the money is the host's, and the receipt may go.
    w.show = (pi) => pi; w.list = (_k, page) => page; r.status = "failed";
    w.clock += 26 * HOUR;
    await sweepLatePayments(w.deps);
    assert.deepEqual([w.row.refund_outcome.action, receipt(w).status], ["confirmed_checked", "pending"]);
  });
  it("2 the hold cannot be written: said, and done by the next check", async () => {
    const w = await receiptWaits();
    refund(w);
    w.db = (op, run) => (op.table === "booking_messages" && op.kind === "update" ? { data: null, error: { code: "08006" } } : run());
    w.clock += HOUR;
    await assert.rejects(event(w, "refund.created"));
    w.db = null;
    w.clock += 10 * MIN;
    await sweepLatePayments(w.deps);
    assert.deepEqual([w.row.refund_outcome.action, receipt(w).status], ["confirmed_refunded", "cancelled"]);
  });
  it("2 a receipt that has gone out is not touched", async () => {
    const w = await receiptWaits();
    receipt(w).status = "sent";
    refund(w);
    w.clock += HOUR;
    await sweepLatePayments(w.deps);
    assert.equal(receipt(w).status, "sent");
  });
  it("2 the payment reads as another home's after the refund was found: the refund is still known", async () => {
    const w = await receiptWaits();
    refund(w);
    w.clock += HOUR;
    await sweepLatePayments(w.deps);
    shows(w, DISTURB[0][1]);
    w.clock += 26 * HOUR;
    await sweepLatePayments(w.deps);
    hide(w);
    w.clock += 26 * HOUR;
    await sweepLatePayments(w.deps);
    assert.deepEqual([w.row.refund_outcome.refunds?.[0]?.id, receipt(w).status, w.row.refund_outcome.needs_attention], ["re_host", "cancelled", true]);
  });
});

it("the clock of these tests starts where the others do", () => assert.equal(new Date(T0).toISOString(), "2026-12-07T10:00:00.000Z"));
void DAY;

describe("Independent retry checks", () => {
  for (const missing of ["object", "mode"]) it(`malformed success event lacking ${missing} blocks a retry`, async () => {
    const w = await waiting();
    w.list = (kind, page, url) => {
      if (kind !== "events" || url.searchParams.get("type") !== "payment_intent.succeeded") return page;
      const e: Row = { id: "evt_incomplete", type: "payment_intent.succeeded", livemode: false, data: {} };
      if (missing === "mode") {
        delete e.livemode;
        e.data.object = { id: "pi_other", metadata: { booking_id: "00000000-0000-4000-8000-000000000001" } };
      }
      return { ...page, data: [e] };
    };
    assert.equal(body(await bookStay(NEW, w.deps)).error, "earlier_payment_unsettled");
    assert.equal(w.creates.length, 1);
  });

  it("a concurrent change of payment id prevents a stale zero-payment decision", async () => {
    const w = await waiting();
    let crossed = false;
    w.db = (op, run) => {
      if (op.table === "bookings" && op.kind === "update" && ["none", "intent_cancelled"].includes(op.payload?.refund_outcome?.action)) {
        w.row.stripe_payment_intent_id = "pi_in_flight";
        crossed = true;
      }
      return run();
    };
    const result = body(await bookStay(NEW, w.deps));
    assert.ok(crossed);
    assert.equal(result.error, "earlier_payment_unsettled");
    assert.equal(w.creates.length, 1);
    assert.notEqual(w.row.refund_outcome?.settled, true);
  });

  for (const status of [402, 500]) it(`a paid intent for another booking in HTTP ${status} never identifies this payment`, async () => {
    const w = newWorld();
    w.net = (url, method, run) => {
      if (method !== "POST" || !url.endsWith("/payment_intents")) return run();
      const p = { id: "pi_foreign", status: "succeeded", amount_received: MINOR, livemode: false,
        metadata: { booking_id: "00000000-0000-4000-8000-000000000001", property_id: w.row.property_id, agent_checkout: "muse" } };
      return json({ error: { payment_intent: p } }, status);
    };
    const a = body(await bookStay(ARGS, w.deps));
    assert.equal(a.error, "payment_outcome_unknown");
    assert.equal(a.booking_id, w.row.id);
    assert.doesNotMatch(JSON.stringify(a), /pi_foreign|payment went through/i);
    assert.equal(w.row.stripe_payment_intent_id, null);
    assert.notEqual(w.row.refund_outcome?.payment_intent_id, "pi_foreign");
  });

  for (const status of ["pending", "requires_action", "failed", "canceled", "partial", "unknown", "succeeded"]) {
    it(`a host-canceled stay permits a new payment only after a verified full refund (${status})`, async () => {
      const w = newWorld();
      assert.equal(body(await bookStay(ARGS, w.deps)).status, "confirmed");
      w.row.status = "cancelled";
      refund(w, status === "partial" ? { amount: MINOR - 1 } : { status });
      const old = structuredClone(w.row);
      const asks = refundRequests(w);
      await approveRebooking(w.deps, NEW);
      const a = body(await bookStay(NEW, w.deps));
      assert.deepEqual(w.row, old);
      assert.equal(asks.length, 0);
      assert.equal(w.creates.length, status === "succeeded" ? 2 : 1);
      if (status === "succeeded") assert.equal(a.status, "confirmed");
      else assert.equal(a.error, "earlier_payment_unsettled");
    });
  }
});

it("a refund that goes from complete to pending is flagged immediately, even before the ordinary deadline", async () => {
  const { w, asked } = await paidBack();
  w.refunds[0].status = "pending";
  for (const hour of [1, 2, 60]) {
    w.later(hour * HOUR);
    await read(w);
    assert.equal(w.row.refund_outcome.action, "refund_pending");
    assert.equal(w.row.refund_outcome.needs_attention, true);
    assert.equal(asked.length, 1);
  }
});

describe("A retry needs a definite pre-execution refusal", () => {
  for (const reason of ["both limited", "unidentified", "lost reply", "intent reference"]) {
    it(reason, async () => {
      const w = newWorld();
      let tries = 0;
      w.net = (url, method, run) => {
        if (method !== "POST" || !url.endsWith("/payment_intents")) return run();
        if (++tries === 1 && reason === "lost reply") throw new Error("no reply");
        if (reason === "intent reference") return json({ error: { type: "invalid_request_error", payment_intent: "pi_unclear" } }, 400);
        const headers = new Headers();
        if (reason !== "unidentified") headers.set("Stripe-Rate-Limited-Reason", "endpoint-rate");
        return Response.json({ error: { message: "limited" } }, { status: 429, headers });
      };
      const a = body(await bookStay(ARGS, w.deps));
      const safe = reason === "both limited";
      assert.equal(a.error, safe ? "payment_failed" : "payment_outcome_unknown");
      w.net = null;
      w.later(40 * MIN); w.expireHolds(); await sweepLatePayments(w.deps);
      w.later(50 * MIN); await sweepLatePayments(w.deps);
      const b = body(await bookStay(NEW, w.deps));
      assert.equal(safe ? b.status : b.error, safe ? "confirmed" : "earlier_payment_unsettled");
      assert.equal(w.creates.length, safe ? 1 : 0);
    });
  }
});
