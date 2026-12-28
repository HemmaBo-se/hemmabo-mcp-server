import { approveRebooking } from "./muse-rebook-fixture.js";
/**
 * The life of a Muse payment, from the call to a confirmed booking or a completed refund
 * (docs/adr/0023-muse-payment-lifecycle.md): the 35 scenarios of the CEO's order 2026-12-25, and the
 * findings F1–F7 of the independent review the same day.
 *
 * Everything here is SIMULATED: Stripe and the database are in-memory stand-ins that keep their state
 * between calls. It proves what this code does with the answers Stripe documents. It does not prove
 * that Meta, Stripe and this server work together.
 *
 * With MUSE_LIFECYCLE_REPORT=<file> the run writes one table row per scenario to that file.
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bookStay, getBooking, settleLatePayment, sweepLatePayments, type MuseBookingDeps } from "../lib/muse-booking.js";
import { handleEvent } from "../api/stripe-webhook.js";
import { ACCOUNT, ARGS, DAY, MIN, MINOR, PROPERTY, SPT, T0, TOTAL, body, charged, chargeOf, done, paidButEnded, read, report, take, world, type Row, type World } from "./muse-payment-world.js";

describe("Muse payment lifecycle (simulated Stripe and database)", () => {
  after(() => {
    const file = process.env.MUSE_LIFECYCLE_REPORT;
    if (!file) return;
    writeFileSync(file, "| # | Simulated | Expected | Actual | Booking | Payment | Refund | Charges / refunds |\n|---|---|---|---|---|---|---|---|\n");
    appendFileSync(file, report.join("\n") + "\n");
  });

  it("01 a normal payment confirms the booking", async () => {
    const w = world();
    const r = body(await bookStay(ARGS, w.deps));
    assert.equal(r.status, "confirmed");
    assert.equal(w.row.payment_account_id, ACCOUNT);
    assert.equal(w.pinged.length, 1);
    done(w, "01", "Stripe takes the payment", "confirmed, one charge", r.status);
  });

  it("02 a declined payment ends the booking and leaves nothing that can charge", async () => {
    const w = world();
    w.pay[SPT] = "declined";
    assert.equal(body(await bookStay(ARGS, w.deps)).error, "payment_failed");
    assert.equal(w.row.status, "cancelled");
    w.later(10 * MIN);
    await sweepLatePayments(w.deps);
    assert.equal(w.intents[0].status, "canceled");
    done(w, "02", "Stripe declines the card (402)", "cancelled, no charge, the intent closed", w.row.refund_outcome.action);
  });

  it("03 a payment cancelled at Stripe never confirms", async () => {
    const w = world();
    w.pay[SPT] = "requires_action";
    await bookStay(ARGS, w.deps);
    w.intents[0].status = "canceled";
    assert.equal((await read(w)).status, "pending");
    w.later(20 * MIN);
    w.expireHolds();
    await sweepLatePayments(w.deps);
    assert.equal(w.row.status, "expired");
    assert.equal(w.row.refund_outcome.action, "none");
    done(w, "03", "The intent is cancelled at Stripe during the hold", "expired, nothing charged", w.row.refund_outcome.action);
  });

  it("04 a payment that needs authentication waits, then confirms", async () => {
    const w = world();
    w.pay[SPT] = "requires_action";
    const r = body(await bookStay(ARGS, w.deps));
    assert.equal(r.status, "pending");
    assert.deepEqual(r.next_action, { type: "use_stripe_sdk" });
    assert.equal((await read(w)).status, "pending");
    take(w.intents[0], w.clock);
    assert.equal((await read(w)).status, "confirmed");
    done(w, "04", "requires_action, then authenticated", "pending, then confirmed", w.row.status);
  });

  it("05 a payment that succeeds late, inside the hold, confirms once", async () => {
    const w = world();
    w.pay[SPT] = "processing";
    assert.equal(body(await bookStay(ARGS, w.deps)).status, "pending");
    take(w.intents[0], w.clock);
    w.later(5 * MIN);
    assert.equal((await sweepLatePayments(w.deps)).confirmed, 1);
    assert.equal((await sweepLatePayments(w.deps)).confirmed, 0);
    done(w, "05", "processing, succeeded after 5 minutes", "confirmed by the check", w.row.status);
  });

  it("06 a payment that fails late ends without a charge", async () => {
    const w = world();
    w.pay[SPT] = "processing";
    await bookStay(ARGS, w.deps);
    w.intents[0].status = "requires_payment_method";
    w.later(20 * MIN);
    w.expireHolds();
    assert.equal((await sweepLatePayments(w.deps)).intent_cancelled, 1);
    assert.equal(w.intents[0].status, "canceled");
    done(w, "06", "processing, then failed", "expired, the intent closed", w.row.refund_outcome.action);
  });

  it("07 the same call again returns the first booking and charges nothing", async () => {
    const w = world();
    await bookStay(ARGS, w.deps);
    const again = body(await bookStay(ARGS, w.deps));
    assert.equal(again.repeated_call, true);
    assert.equal(w.creates.length, 1);
    done(w, "07", "The same request_id and token twice", "one booking, one charge", `${again.status}, repeated_call`);
  });

  it("08 a new token while the first payment is open: refused, no second charge", async () => {
    const w = world();
    w.pay[SPT] = "processing";
    await bookStay(ARGS, w.deps);
    w.later(20 * MIN);
    w.expireHolds();
    const again = { ...ARGS, payment_token: "spt_two", request_id: "req-2" };
    const second = body(await bookStay(again, w.deps));
    take(w.intents[0], w.clock);
    assert.equal(charged(w), 1, "the guest is charged once");
    assert.equal(second.error, "earlier_payment_unsettled");
    // Paid back, the guest can book again.
    await approveRebooking(w.deps, again);
    const third = body(await bookStay(again, w.deps));
    assert.equal(third.status, "confirmed");
    assert.equal(w.refunds[0].status, "succeeded");
    done(w, "08", "New token for the same nights while the first payment is processing", "refused; allowed when the first is refunded", `${second.error}, then ${third.status}`);
  });

  it("09 two payments at once: one booking, one charge", async () => {
    const w = world();
    const rs = (await Promise.all([bookStay(ARGS, w.deps), bookStay({ ...ARGS, payment_token: "spt_two", request_id: "req-2" }, w.deps)])).map(body);
    assert.equal(rs.filter((r) => r.status === "confirmed").length, 1);
    assert.equal(charged(w), 1);
    done(w, "09", "Two calls with different tokens at the same time", "one confirmed, one refused before Stripe", rs.map((r) => r.status ?? r.error).join(" + "));
  });

  it("10 Stripe succeeds and the database fails: found later, never lost", async () => {
    const w = world();
    let down = false;
    w.net = (url, method, run) => { const r = run(); if (method === "POST" && url.endsWith("/payment_intents")) down = true; return r; };
    w.db = (op, run) => (down && op.table === "bookings" ? { data: null, error: { message: "database down" } } : run());
    const r = body(await bookStay(ARGS, w.deps));
    assert.equal(r.error, "payment_outcome_unknown");
    assert.equal(w.row.stripe_payment_intent_id, null);
    w.db = null; w.net = null;
    w.later(5 * MIN);
    assert.equal((await sweepLatePayments(w.deps)).confirmed, 1);
    done(w, "10", "Every database write fails after the charge", "unknown, then confirmed by the check", `${r.error}, then ${w.row.status}`);
  });

  it("11 Stripe succeeds and the connection breaks: found later, one charge", async () => {
    const w = world();
    w.net = (url, method, run) => { run(); throw new Error(`connection lost ${method} ${url}`); };
    const r = body(await bookStay(ARGS, w.deps));
    assert.equal(r.error, "payment_outcome_unknown");
    w.net = null;
    assert.equal((await read(w)).status, "confirmed");
    assert.equal(w.creates.length, 1);
    done(w, "11", "Every answer from Stripe is lost after the charge", "unknown, then confirmed on read", `${r.error}, then ${w.row.status}`);
  });

  it("11b an answer without id or status, or with an unknown status, is unknown and never 'not paid'", async () => {
    for (const show of [() => ({}), (pi: Row) => ({ ...pi, status: undefined }), (pi: Row) => ({ ...pi, status: "something_new" })]) {
      const w = world();
      w.show = show;
      assert.equal(body(await bookStay(ARGS, w.deps)).error, "payment_outcome_unknown");
      assert.equal(w.row.status, "pending");
      w.show = (pi) => pi;
      assert.equal((await read(w)).status, "confirmed");
    }
  });

  it("12 the server stops in the middle of the payment: the check finishes it", async () => {
    const w = world();
    let stop!: () => void;
    const stopped = new Promise<void>((s) => { stop = s; });
    // The charge is made and this process never hears of it again.
    w.net = (url, method, run) => { if (method !== "POST") return run(); run(); stop(); return new Promise<Response>(() => {}); };
    void bookStay(ARGS, w.deps);
    await stopped;
    w.net = null;
    w.later(10 * MIN);
    assert.equal((await sweepLatePayments(w.deps)).confirmed, 1);
    done(w, "12", "The process ends right after the charge", "confirmed by the check", w.row.status);
  });

  const event = (type: string, object: Row, account: string | undefined = ACCOUNT) => ({ id: "evt_1", type, account, data: { object } });
  it("13 the same event many times changes nothing", async () => {
    const w = world();
    await bookStay(ARGS, w.deps);
    const before = structuredClone(w.row);
    for (let i = 0; i < 3; i++) {
      const r = await handleEvent(event("payment_intent.succeeded", w.intents[0]), { supabase: w.deps.db });
      assert.equal(r.status, "ignored");
    }
    assert.deepEqual(w.row, before);
    done(w, "13", "payment_intent.succeeded three times", "the event changes nothing; Stripe is read instead", "ignored");
  });

  it("14 events in the wrong order neither confirm, cancel nor mark a refund", async () => {
    const w = world();
    w.pay[SPT] = "processing";
    await bookStay(ARGS, w.deps);
    const failed = await handleEvent(event("payment_intent.payment_failed", w.intents[0]), { supabase: w.deps.db });
    assert.equal(w.row.status, "pending", "an old failure does not end a booking whose payment is in progress");
    // An event alone never confirms, also when it says another amount.
    await handleEvent(event("payment_intent.succeeded", { ...w.intents[0], amount: 100 }, undefined), { supabase: w.deps.db });
    assert.equal(w.row.status, "pending");
    take(w.intents[0], w.clock);
    assert.equal((await read(w)).status, "confirmed");
    await handleEvent(event("charge.refunded", { payment_intent: "pi_1", amount_refunded: 100, refunds: { data: [{ id: "re_x", status: "pending" }] } }), { supabase: w.deps.db });
    assert.equal(w.row.status, "confirmed");
    done(w, "14", "failed, succeeded and refunded events out of order", "only Stripe's own state counts", `${failed.status}, then ${w.row.status}`);
  });

  // The payment and its charge say the same: a payment that contradicts its charge is nobody's to pay back by itself (seventh review).
  for (const [no, what, shape] of [
    ["15", "wrong amount", (pi: Row) => { pi.amount = pi.amount_received = pi.latest_charge.amount = pi.latest_charge.amount_captured = 100; }],
    ["15b", "received less than the amount", (pi: Row) => { pi.amount_received = pi.latest_charge.amount_captured = 100; }],
    ["16", "wrong currency", (pi: Row) => { pi.currency = pi.latest_charge.currency = "nok"; }],
  ] as const) {
    it(`${no} ${what}: never confirmed, what was taken is paid back`, async () => {
      const w = world();
      w.shape = shape;
      const r = body(await bookStay(ARGS, w.deps));
      assert.equal(r.error, "paid_not_confirmed");
      assert.equal(w.row.status, "cancelled");
      assert.equal(w.refunds[0].amount, w.intents[0].amount_received);
      const late = world();
      late.pay[SPT] = "processing";
      await bookStay(ARGS, late.deps);
      take(late.intents[0], late.clock);
      shape(late.intents[0]);
      assert.equal((await read(late)).status, "pending", "not confirmed on read either");
      done(w, no, `Stripe reports ${what}`, "cancelled, refunded", `${r.error}, ${r.refund_status}`);
    });
  }

  it("17 a payment that is not this booking's is neither confirmed nor refunded", async () => {
    for (const foreign of [
      { metadata: { booking_id: "another-booking", property_id: PROPERTY, agent_checkout: "muse" } },
      { metadata: { property_id: "another-home", agent_checkout: "muse" } },
      { livemode: true },
    ]) {
      const w = world();
      w.pay[SPT] = "processing";
      await bookStay(ARGS, w.deps);
      take(w.intents[0], w.clock);
      Object.assign(w.intents[0], foreign);
      assert.equal((await read(w)).status, "pending");
      w.later(20 * MIN);
      w.expireHolds();
      assert.equal((await sweepLatePayments(w.deps)).refunded, 0);
      assert.deepEqual(w.refunds, []);
      assert.equal(w.row.refund_outcome.needs_attention, true);
      if (foreign.livemode) done(w, "17", "The payment belongs to another booking, home or mode", "not confirmed, not refunded, marked for a person", w.row.refund_outcome.reason);
    }
  });

  it("17b the host's account is read from the booking's own home and used for every call", async () => {
    const w = world();
    const from = w.deps.db.from.bind(w.deps.db);
    w.deps.db.from = ((t: string) => t === "host_direct_charge_accounts"
      ? { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) } : from(t)) as any;
    assert.equal(body(await bookStay(ARGS, w.deps)).error, "host_payment_account_missing");
    assert.equal(w.sent.length, 0);
  });

  it("18 an offer that expires before the charge is not charged", async () => {
    const w = world();
    w.validUntil = new Date(T0 + 1000).toISOString();
    const free = w.deps.availability!;
    w.deps.availability = (async (...a: Parameters<typeof free>) => { w.later(2000); return free(...a); }) as typeof free;
    const r = body(await bookStay(ARGS, w.deps));
    assert.equal(r.error, "offer_not_verified");
    assert.equal(w.creates.length, 0);
    done(w, "18", "The signed offer expires while the dates are checked", "refused, no charge", r.error);
  });

  it("19 the booking is cancelled while the guest pays: paid back, never confirmed", async () => {
    const w = world();
    w.net = (url, method, run) => { const r = run(); if (method === "POST" && url.endsWith("/payment_intents")) w.row.status = "cancelled"; return r; };
    const r = body(await bookStay(ARGS, w.deps));
    assert.equal(r.error, "paid_not_confirmed");
    assert.equal(w.row.status, "cancelled");
    assert.equal(w.refunds.length, 1);
    done(w, "19", "The booking is cancelled during the charge", "cancelled, refunded", `${r.error}, ${r.refund_status}`);
  });

  it("20 the dates are taken before the confirmation: paid back", async () => {
    const w = world();
    w.datesTaken = true;
    const r = body(await bookStay(ARGS, w.deps));
    assert.equal(r.error, "paid_not_confirmed");
    assert.equal(w.row.status, "cancelled");
    done(w, "20", "The database refuses the confirmation: dates taken", "cancelled, refunded", `${r.error}, ${r.refund_status}`);
  });

  it("21 a full refund is recorded, watched, and then settled", async () => {
    const w = world();
    await paidButEnded(w);
    assert.equal((await sweepLatePayments(w.deps)).refunded, 1);
    assert.deepEqual((await read(w)).payment, { refunded_in_full: true, refund_status: "refunded" });
    assert.equal(w.row.refund_outcome.settled, false);
    w.later(40 * DAY);
    await sweepLatePayments(w.deps);
    assert.equal(w.row.refund_outcome.settled, true);
    assert.equal(w.refunds.length, 1);
    done(w, "21", "Paid after the hold; the refund succeeds", "refunded in full, settled after 35 days", w.row.refund_outcome.action);
  });

  it("22 a payment someone refunded in part is shown to a person, never closed as settled", async () => {
    const w = world();
    await paidButEnded(w);
    w.refunds.push({ id: "re_host", payment_intent: "pi_1", amount: 1000, status: "succeeded" });
    assert.equal(await settleLatePayment(structuredClone(w.row), w.deps), "needs_attention");
    assert.equal(w.row.refund_outcome.needs_attention, true);
    assert.equal(w.row.refund_outcome.settled, false);
    assert.equal(w.row.refund_outcome.refunded_minor, 1000);
    assert.equal(w.refunds.length, 1, "no refund on top of the host's");
    assert.equal((await read(w)).payment.refund_status, "refund_needs_follow_up");
    done(w, "22", "The host had refunded 10 of 4 900", "marked for a person, not refunded again", w.row.refund_outcome.reason);
  });

  it("23 a refund that is pending is not called refunded until Stripe says so", async () => {
    const w = world();
    w.refundStatus = "pending";
    await paidButEnded(w);
    const counts = await sweepLatePayments(w.deps);
    assert.equal(counts.refunded, 0);
    const first = await read(w);
    assert.deepEqual(first.payment, { refunded_in_full: false, refund_status: "refund_pending" });
    w.refunds[0].status = "succeeded";
    const then = await read(w);
    assert.equal(then.payment.refunded_in_full, true);
    assert.equal(w.refunds.length, 1);
    done(w, "23", "Stripe answers 200 with status pending, later succeeded", "refund_pending, then refunded", `${first.payment.refund_status}, then ${then.payment.refund_status}`);
  });

  for (const [no, status, says] of [["24", "failed", "refund_failed"], ["25", "canceled", "refund_failed"], ["26", "requires_action", undefined]] as const) {
    it(`${no} a refund with status ${status} is not called refunded and is shown to a person`, async () => {
      const w = world();
      w.refundStatus = status;
      await paidButEnded(w);
      const counts = await sweepLatePayments(w.deps);
      assert.equal(counts.refunded, 0);
      assert.equal(counts.attention_open, 1);
      assert.equal(w.row.refund_outcome.reason, says);
      assert.equal((await read(w)).payment.refunded_in_full, false);
      w.later(3 * DAY);
      await sweepLatePayments(w.deps);
      assert.equal(w.refunds.length, 1, "no second refund on its own");
      done(w, no, `Stripe answers 200 with status ${status}`, "not refunded, marked for a person", w.row.refund_outcome.action);
    });
  }

  it("24b a refund that succeeds and fails days later is found", async () => {
    const w = world();
    await paidButEnded(w);
    await sweepLatePayments(w.deps);
    w.refunds[0].status = "failed";
    w.later(5 * DAY);
    assert.equal((await sweepLatePayments(w.deps)).attention_open, 1);
    assert.equal(w.row.refund_outcome.action, "refund_incomplete");
    done(w, "24b", "The refund succeeds and fails five days later", "found and marked for a person", w.row.refund_outcome.reason);
  });

  it("27 missing refund facts confirm nothing and refund nothing", async () => {
    const w = world();
    w.pay[SPT] = "processing";
    await bookStay(ARGS, w.deps);
    // Paid after the hold, so it is owed back once it can be read (in time: muse-payment-third-review, R5).
    take(w.intents[0], T0 + 16 * MIN);
    for (const charge of [null, undefined, "ch_not_expanded", {}, { amount_refunded: "0" }]) {
      w.show = (pi) => ({ ...pi, latest_charge: charge });
      assert.equal((await read(w)).status, "pending", String(JSON.stringify(charge)));
    }
    w.later(20 * MIN);
    w.expireHolds();
    assert.equal((await sweepLatePayments(w.deps)).left, 1);
    assert.deepEqual(w.refunds, []);
    // Unknown for a day: a person is told, and it is still read.
    w.later(2 * DAY);
    await sweepLatePayments(w.deps);
    w.later(2 * DAY + 10 * MIN);
    assert.equal((await sweepLatePayments(w.deps)).needs_attention, 1);
    assert.equal(w.row.refund_outcome.action, "unknown");
    w.show = (pi) => pi;
    w.later(2 * DAY + 2 * 60 * MIN);
    assert.equal((await sweepLatePayments(w.deps)).refunded, 1);
    done(w, "27", "Stripe's answer lacks the refunded amount for two days", "unknown, marked, then refunded once readable", w.row.refund_outcome.action);
  });

  it("28 many refund requests: one refund", async () => {
    const w = world();
    await paidButEnded(w);
    const row = structuredClone(w.row);
    await Promise.all([settleLatePayment(structuredClone(row), w.deps), settleLatePayment(structuredClone(row), w.deps), read(w), sweepLatePayments(w.deps)]);
    for (const d of [1, 2, 3]) { w.later(d * DAY); await sweepLatePayments(w.deps); await read(w); }
    assert.equal(w.refunds.length, 1);
    done(w, "28", "Four at once, then daily", "one refund", w.row.refund_outcome.action);
  });

  it("28b a refund whose answer is lost is read before it is asked for again", async () => {
    const w = world();
    await paidButEnded(w);
    w.net = (url, method, run) => { const r = run(); if (method === "POST" && url.endsWith("/refunds")) throw new Error("lost"); return r; };
    await sweepLatePayments(w.deps);
    assert.equal((await read(w)).payment?.refunded_in_full, false);
    w.net = null;
    w.later(3 * DAY); // longer than Stripe is known to keep an Idempotency-Key
    await sweepLatePayments(w.deps);
    assert.equal(w.refunds.length, 1);
    assert.equal((await read(w)).payment.refunded_in_full, true);
  });

  it("28c a refund Stripe refuses is marked and asked for again as a new attempt", async () => {
    const w = world();
    await paidButEnded(w);
    let empty = true;
    const used: string[] = [];
    const real = w.deps.fetch;
    w.deps.fetch = (async (u: any, i: any) => {
      if (i?.method !== "POST" || !String(u).endsWith("/refunds")) return real(u, i);
      used.push(i.headers["Idempotency-Key"]);
      return empty ? new Response(JSON.stringify({ error: { type: "invalid_request_error", code: "balance_insufficient" } }), { status: 400 }) : real(u, i);
    }) as typeof fetch;
    assert.equal((await sweepLatePayments(w.deps)).needs_attention, 1);
    assert.equal((await read(w)).payment.refund_status, "refund_needs_follow_up");
    empty = false;
    w.later(60 * MIN);
    assert.equal((await sweepLatePayments(w.deps)).refunded, 1);
    assert.deepEqual(used, ["muse_unconfirmed_refund_pi_1", "muse_unconfirmed_refund_pi_1_2"]);
    done(w, "28c", "The host's balance is empty, then filled", "marked, then refunded", w.row.refund_outcome.action);
  });

  it("29 confirmation and refund at the same time: one wins, never both", async () => {
    for (const hold of [true, false]) {
      const w = world();
      w.pay[SPT] = "processing";
      await bookStay(ARGS, w.deps);
      take(w.intents[0], hold ? w.clock : T0 + 16 * MIN);
      if (!hold) w.later(17 * MIN);
      const stale = structuredClone(w.row);
      if (!hold) w.row.status = "expired";
      const [, settled] = await Promise.all([read(w), settleLatePayment({ ...stale, status: "expired" }, w.deps), sweepLatePayments(w.deps)]);
      const confirmed = w.row.status === "confirmed";
      assert.equal(confirmed, hold);
      assert.equal(w.refunds.length, confirmed ? 0 : 1);
      if (hold) assert.equal(settled, "left", "a stale copy of a confirmed booking is not refunded");
      done(w, hold ? "29" : "29b", hold ? "Confirmation, and a refund from an old copy of the booking, at once" : "The same after the hold ended", hold ? "confirmed, no refund" : "expired, one refund", hold ? w.row.status : w.row.refund_outcome.action);
    }
  });

  it("30 with every booking lock closed, a started payment is still settled by the cron", async () => {
    const src = readFileSync(join(process.cwd(), "lib", "muse-booking.ts"), "utf8");
    assert.match(src, /export const MUSE_BOOKING_ENABLED = false;/);
    assert.match(src, /export const MUSE_BOOKING_LIVE = false;/);
    const w = world();
    w.pay[SPT] = "processing";
    await bookStay(ARGS, w.deps);
    take(w.intents[0], w.clock);
    w.intents[0].livemode = w.intents[0].latest_charge.livemode = true;
    w.later(5 * MIN);
    const from = w.deps.db.from.bind(w.deps.db);
    const live = { ...w.deps, stripeKey: "sk_live_123", db: { from: (t: string) => t === "host_direct_charge_accounts"
      ? { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { stripe_account_id: ACCOUNT, livemode: true }, error: null }) }) }) } : from(t) } } as unknown as MuseBookingDeps;
    assert.equal(body(await bookStay({ ...ARGS, request_id: "req-2" }, live)).error, "live_mode_not_enabled", "new bookings stay closed");
    assert.equal((await sweepLatePayments(live)).confirmed, 1);
    const cron = readFileSync(join(process.cwd(), "api", "muse-late-payments.ts"), "utf8");
    assert.doesNotMatch(cron, /museBookingOpen|MUSE_BOOKING_ENABLED|MUSE_BOOKING_LIVE/);
    done(w, "30", "The locks close while a live payment is in progress", "new booking refused, the started one confirmed", w.row.status);
  });

  it("31 after a long outage nothing is too old to settle", async () => {
    const w = world();
    await paidButEnded(w);
    w.later(60 * DAY);
    assert.equal((await sweepLatePayments(w.deps)).refunded, 1);
    done(w, "31", "The check has not run for 60 days", "refunded", w.row.refund_outcome.action);
  });

  /** n paid bookings that ended; the newest is last. */
  const many = (w: World, n: number) => {
    for (let i = 0; i < n; i++) {
      const id = `b-${String(i).padStart(5, "0")}`;
      const pi: Row = { id: `pi_m${i}`, status: "succeeded", livemode: false, amount: MINOR, amount_received: MINOR, currency: "sek", application_fee_amount: null, transfer_data: null,
        metadata: { booking_id: id, property_id: PROPERTY, agent_checkout: "muse" } };
      w.intents.push({ ...pi, latest_charge: chargeOf(pi) });
      w.rows.push({ id, property_id: PROPERTY, source: "muse", status: "expired", created_at: new Date(T0 - DAY + i * 1000).toISOString(), total_price: TOTAL, currency: "SEK",
        guest_email: `g${i}@example.test`, check_in_date: "2027-02-01", check_out_date: "2027-02-02", payment_route: null, refund_outcome: null, stripe_payment_intent_id: `pi_m${i}` });
    }
  };
  /** The report counts, for the scenarios with many rows. */
  const summarize = (w: World, no: string, simulated: string, expected: string, actual: string) =>
    report.push(`| ${no} | ${simulated} | ${expected} | ${actual} | ${w.rows.length} expired | ${charged(w)} succeeded | ${w.refunds.filter((r) => r.status === "succeeded").length} succeeded | ${charged(w)} / ${w.refunds.length} |`);

  it("32 more payments than one page: all are settled, once each", async () => {
    const w = world();
    many(w, 1203);
    for (let n = 1; n <= 4; n++) { await sweepLatePayments(w.deps, 60_000); w.later(n * 10 * MIN); }
    assert.equal(w.refunds.length, 1203);
    assert.equal(new Set(w.refunds.map((r) => r.payment_intent)).size, 1203);
    summarize(w, "32", "1 203 payments to settle, 500 in a page", "all refunded, once each", "all refunded");
  });

  it("32b a thousand rows that cannot be settled do not hold back the newest", async () => {
    const w = world();
    many(w, 1101);
    for (const pi of w.intents.slice(0, 1100)) pi.status = "processing";
    let runs = 0;
    while (w.refunds.length === 0 && runs < 5) { w.later(runs++ * 10 * MIN); await sweepLatePayments(w.deps, 60_000); }
    assert.equal(w.refunds.length, 1);
    assert.equal(w.refunds[0].payment_intent, "pi_m1100");
  });

  it("33 a check that stops halfway is continued by the next, nothing twice", async () => {
    const w = world();
    many(w, 40);
    let calls = 0;
    w.net = (_u, _m, run) => { const r = run(); if (++calls > 50) throw new Error("the function was stopped"); return r; };
    await sweepLatePayments(w.deps);
    const half = w.refunds.length;
    assert.ok(half > 0 && half < 40, `stopped after ${half}`);
    w.net = null;
    for (let n = 1; n <= 3; n++) { w.later(n * 10 * MIN); await sweepLatePayments(w.deps); }
    assert.equal(w.refunds.length, 40);
    assert.ok(w.rows.every((r) => r.refund_outcome.action === "refunded"));
    summarize(w, "33", `The check stops after ${half} of 40 refunds`, "the next continues, one refund each", "all refunded");
  });

  it("34 no commission: a payment with a platform fee or a transfer never confirms", async () => {
    const ok = world();
    await bookStay(ARGS, ok.deps);
    assert.equal(ok.creates[0].get("application_fee_amount"), null);
    for (const fee of [{ application_fee_amount: 100 }, { transfer_data: { destination: "acct_other" } }]) {
      const w = world();
      w.shape = (pi) => { Object.assign(pi, fee); };
      assert.equal(body(await bookStay(ARGS, w.deps)).error, "paid_not_confirmed");
    }
    done(ok, "34", "Every charge is read for a fee or a transfer", "none is sent; one that has it is refused", "0 fee");
  });

  it("35 bookings from other channels are never read, charged or refunded here", async () => {
    const w = world();
    await paidButEnded(w);
    w.row.source = "ai-agent";
    const before = structuredClone(w.row);
    const calls = w.sent.length;
    assert.equal((await sweepLatePayments(w.deps)).due, 0);
    assert.equal(await settleLatePayment(structuredClone(w.row), w.deps), "left");
    assert.deepEqual(w.row, before);
    assert.equal(w.sent.length, calls);
    // The platform's own payments keep their webhook.
    const other: Row = { ...w.row, id: "acp-1", status: "pending" };
    w.rows.push(other);
    assert.equal((await handleEvent({ id: "evt_2", type: "payment_intent.succeeded", data: { object: { id: "pi_acp", metadata: { booking_id: "acp-1" } } } }, { supabase: w.deps.db })).status, "ok");
    assert.equal(other.status, "confirmed");
    report.push("| 35 | A booking from another channel, and its own webhook | untouched by Muse; the webhook confirms as before | as expected | expired + confirmed | succeeded | none | 1 / 0 |");
  });

  const AGAIN = { ...ARGS, payment_token: "spt_two", request_id: "req-2" };
  const isCreate = (url: string, method: string) => method === "POST" && url.endsWith("/payment_intents");
  const isRefundRead = (url: string) => url.includes("/refunds?");

  for (const newer of [199, 200, 201, 1000]) {
    it(`F1 an open payment behind ${newer} newer bookings still stops a second charge`, async () => {
      const w = world();
      w.pay[SPT] = "processing";
      await bookStay(ARGS, w.deps);
      w.later(20 * MIN);
      w.expireHolds();
      for (let i = 0; i < newer; i++) {
        w.rows.push({ ...structuredClone(w.row), id: `${i % 2 ? "0" : "f"}${String(i).padStart(7, "0")}-0000-8000-8000-000000000000`, guest_email: `other${i}@example.test`,
          created_at: new Date(T0 + MIN + i * 1000).toISOString(), stripe_payment_intent_id: null });
      }
      const r = body(await bookStay(AGAIN, w.deps));
      assert.equal(r.error, "earlier_payment_unsettled");
      assert.equal(w.creates.length, 1, "the guest is not charged again");
      report.push(`| F1-${newer} | An open payment, then ${newer} newer bookings for the same nights | refused, no second charge | ${r.error} | expired | processing | none | 0 / 0 |`);
    });
  }

  it("F1b a page that cannot be read refuses the charge", async () => {
    const w = world();
    w.db = (op, run) => (op.table === "bookings" && op.kind === "select" && op.sort.length && !op.head ? { data: null, error: { message: "timeout" } } : run());
    assert.equal(body(await bookStay(ARGS, w.deps)).error, "booking_unreadable");
    assert.equal(w.creates.length, 0);
  });

  it("F2 a refund recorded as complete is read at Stripe again before a new charge", async () => {
    for (const [name, days] of [["F2", 1], ["F2b", 36]] as const) {
      const w = world();
      w.validUntil = "2027-12-01T00:00:00Z";
      await paidButEnded(w);
      await sweepLatePayments(w.deps);
      if (days > 35) { w.later(35 * DAY + 60 * MIN); await sweepLatePayments(w.deps); assert.equal(w.row.refund_outcome.settled, true); }
      assert.equal(w.row.refund_outcome.action, "refunded");
      w.refunds[0].status = "failed";
      w.later(days * DAY);
      const r = body(await bookStay(AGAIN, w.deps));
      assert.equal(r.error, "earlier_payment_unsettled");
      assert.equal(w.creates.length, 1);
      assert.equal(w.row.refund_outcome.needs_attention, true);
      assert.equal(w.row.refund_outcome.settled, false);
      done(w, name, `The refund is recorded as complete, fails, and the guest pays again after ${days} days`, "refused, marked for a person", `${r.error}, ${w.row.refund_outcome.reason}`);
    }
  });

  it("F2c a recorded refund that cannot be read refuses; one that stands lets the guest book", async () => {
    const w = world();
    await paidButEnded(w);
    await sweepLatePayments(w.deps);
    w.net = (url, _m, run) => (isRefundRead(url) ? new Response("{}", { status: 500 }) : run());
    const first = body(await bookStay(AGAIN, w.deps));
    assert.equal(first.error, "earlier_payment_unsettled");
    w.net = null;
    // Read, but the result could not be stored.
    w.db = (op, run) => (op.kind === "update" && op.payload?.refund_outcome && !op.payload.status ? { data: null, error: { message: "timeout" } } : run());
    assert.equal(body(await bookStay(AGAIN, w.deps)).error, "earlier_payment_unsettled");
    w.db = null;
    assert.equal(w.creates.length, 1);
    await approveRebooking(w.deps, AGAIN);
    const then = body(await bookStay(AGAIN, w.deps));
    assert.equal(then.status, "confirmed");
    done(w, "F2c", "Stripe's refunds cannot be read, then can and the refund stands", "refused, then booked", `${first.error}, then ${then.status}`);
  });

  for (const minute of [14, 15, 16, 61]) {
    it(`F3 paid and read at minute ${minute}, the job that ends holds is late`, async () => {
      for (const how of ["read", "sweep"] as const) {
        const w = world();
        w.pay[SPT] = "processing";
        await bookStay(ARGS, w.deps);
        assert.equal(Date.parse(w.row.expires_at) - T0, 15 * MIN);
        take(w.intents[0], T0 + minute * MIN);
        w.later(minute * MIN);
        if (how === "read") await read(w); else await sweepLatePayments(w.deps);
        assert.equal(w.row.status, minute < 15 ? "confirmed" : "expired", how);
        assert.equal(w.refunds.length, minute < 15 ? 0 : 1);
        if (how === "read") done(w, `F3-${minute}`, `Paid, read at minute ${minute} of a 15-minute hold; the expiry job has not run`, minute < 15 ? "confirmed" : "expired, refunded in full", w.row.status);
      }
    });
  }

  it("F4 a refund made by hand while the booking is confirmed is found and marked", async () => {
    const byHand = (w: World, amount = MINOR) => w.refunds.push({ id: "re_hand", payment_intent: "pi_1", amount, status: "succeeded" });
    for (const [name, amount] of [["F4", MINOR], ["F4b", 1000]] as const) {
      const w = world();
      // After Stripe was read, before the database confirms.
      w.db = (op, run) => { if (op.payload?.status === "confirmed" && !w.refunds.length) byHand(w, amount); return run(); };
      const r = body(await bookStay(ARGS, w.deps));
      assert.equal(r.status, "confirmed");
      assert.equal(r.payment.refund_status, "refund_needs_follow_up");
      assert.equal(r.payment.refunded_in_full, amount === MINOR);
      assert.equal(w.row.refund_outcome.needs_attention, true);
      w.later(20 * MIN);
      assert.equal((await sweepLatePayments(w.deps)).attention_open, 1);
      assert.equal((await read(w)).payment.refund_status, "refund_needs_follow_up");
      assert.equal(w.refunds.length, 1, "nothing is refunded on top");
      done(w, name, `The host refunds ${amount === MINOR ? "everything" : "a part"} in the same moment as the confirmation`, "confirmed, marked for a person", `${w.row.status}, ${w.row.refund_outcome.reason}`, true);
    }
    // Just after the first look: the later one finds it.
    const w = world();
    await bookStay(ARGS, w.deps);
    byHand(w);
    w.later(9 * MIN);
    assert.equal((await sweepLatePayments(w.deps)).attention_open, 0);
    w.later(11 * MIN);
    assert.equal((await sweepLatePayments(w.deps)).attention_open, 1);
    done(w, "F4c", "The host refunds right after the first check", "found by the check ten minutes later", w.row.refund_outcome.action, true);
  });

  it("F4d the check after a confirmation is repeated until it is read, and goes on: the host can refund at any time", async () => {
    const w = world();
    let down = false;
    w.net = (url, _m, run) => (down && isRefundRead(url) ? new Response("{}", { status: 500 }) : run());
    await bookStay(ARGS, w.deps);
    down = true;
    w.later(11 * MIN);
    await sweepLatePayments(w.deps);
    assert.equal(w.row.refund_outcome.settled, false);
    assert.equal(w.row.refund_outcome.needs_attention, false);
    w.later(11 * MIN + DAY);
    assert.equal((await sweepLatePayments(w.deps)).attention_open, 1, "unreadable for a day: a person is told");
    down = false;
    w.later(2 * DAY);
    const counts = await sweepLatePayments(w.deps);
    assert.equal(counts.attention_open, 0);
    assert.equal(w.row.refund_outcome.settled, false);
    assert.equal(Date.parse(w.row.refund_outcome.next_check_at), T0 + 3 * DAY);
    w.later(3 * DAY - MIN);
    assert.equal((await sweepLatePayments(w.deps)).due, 0);
    w.later(3 * DAY);
    assert.equal((await sweepLatePayments(w.deps)).due, 1);
    done(w, "F4d", "The refunds cannot be read for a day after the confirmation", "confirmed, marked, then cleared", w.row.refund_outcome.action);
  });

  it("F4e a mark that cannot be stored on a confirmed booking fails the check, and the next stores it", async () => {
    const w = world();
    await bookStay(ARGS, w.deps);
    w.refunds.push({ id: "re_hand", payment_intent: "pi_1", amount: MINOR, status: "succeeded" });
    w.later(11 * MIN);
    w.db = (op, run) => (op.kind === "update" ? { data: null, error: { message: "timeout" } } : run());
    assert.equal((await sweepLatePayments(w.deps)).failed, 1);
    w.db = null;
    assert.equal((await sweepLatePayments(w.deps)).attention_open, 1);
  });

  it("F5 a refund that is pending for 45 days is shown to a person, and still read", async () => {
    const w = world();
    w.refundStatus = "pending";
    await paidButEnded(w);
    let marked = 0;
    for (let d = 0; d <= 45; d++) {
      w.later(20 * MIN + d * DAY);
      if ((await sweepLatePayments(w.deps)).attention_open && !marked) marked = d;
    }
    assert.equal(marked, 10);
    assert.equal(w.row.refund_outcome.reason, "pending_too_long");
    assert.equal(w.row.refund_outcome.settled, false);
    const at45 = (await read(w)).payment;
    assert.deepEqual(at45, { refunded_in_full: false, refund_status: "refund_needs_follow_up" });
    assert.equal(w.refunds.length, 1);
    done(w, "F5", "The refund is pending for 45 days, read daily", "marked from day 10, never called refunded", `marked day ${marked}, ${at45.refund_status}`);
    w.refunds[0].status = "succeeded";
    w.later(47 * DAY);
    const counts = await sweepLatePayments(w.deps);
    assert.deepEqual([counts.refunded, counts.attention_open], [1, 0], "the mark goes when the refund is complete");
  });

  it("F5b pending too long while Stripe cannot be read: marked all the same", async () => {
    const w = world();
    w.refundStatus = "pending";
    await paidButEnded(w);
    await sweepLatePayments(w.deps);
    w.net = () => new Response("{}", { status: 500 });
    w.later(45 * DAY);
    const counts = await sweepLatePayments(w.deps);
    assert.deepEqual([counts.needs_attention, counts.attention_open], [1, 1]);
    assert.equal(w.row.refund_outcome.action, "refund_pending", "what is known stays");
    done(w, "F5b", "Pending for 45 days and Stripe does not answer", "marked for a person", w.row.refund_outcome.reason);
  });

  it("F5c a mark that cannot be stored or counted never passes as a quiet run", async () => {
    const w = world();
    w.refundStatus = "pending";
    await paidButEnded(w);
    await sweepLatePayments(w.deps);
    w.later(45 * DAY);
    w.db = (op, run) => (op.kind === "update" ? { data: null, error: { message: "timeout" } } : run());
    const said: string[] = [];
    const real = console.error;
    console.error = (m: string) => { said.push(m); };
    let counts;
    try { counts = await sweepLatePayments(w.deps); } finally { console.error = real; }
    assert.equal(counts.failed, 1);
    assert.equal(counts.needs_attention, 0);
    assert.ok(said.some((m) => m.includes("muse_payment_needs_attention")), "the log has it although the database does not");
    assert.ok(said.some((m) => m.includes("muse_outcome_not_recorded")));
    w.db = (op, run) => (op.head && op.tests.length === 2 ? { data: null, error: { message: "timeout" } } : run());
    await assert.rejects(sweepLatePayments(w.deps), /marked for a person/);
    w.db = null;
    w.later(47 * DAY);
    assert.equal((await sweepLatePayments(w.deps)).attention_open, 1);
    assert.match(readFileSync(join(process.cwd(), "api", "muse-late-payments.ts"), "utf8"), /if \(counts\.failed > 0\) failed = true;/);
    done(w, "F5c", "The mark cannot be written, then cannot be counted", "the check answers 500, the next one stores it", w.row.refund_outcome.reason);
  });

  it("F6 the first answer is lost: the same call again gives the guest the step at Stripe", async () => {
    const w = world();
    w.pay[SPT] = "requires_action";
    w.net = (url, method, run) => { const r = run(); if (isCreate(url, method)) throw new Error("lost"); return r; };
    const first = body(await bookStay(ARGS, w.deps));
    assert.equal(first.error, "payment_outcome_unknown");
    w.net = null;
    for (const r of [body(await bookStay(ARGS, w.deps)), await read(w)]) {
      assert.equal(r.status, "pending");
      assert.equal(r.payment_status, "requires_action");
      assert.deepEqual(r.next_action, { type: "use_stripe_sdk" });
    }
    take(w.intents[0], w.clock);
    assert.equal((await read(w)).status, "confirmed");
    assert.equal(w.creates.length, 1);
    done(w, "F6", "requires_action, and the first answer is lost", "the repeated call returns next_action; confirmed after it", `pending with next_action, then ${w.row.status}`);
    // After the hold the step is not offered any more.
    const late = world();
    late.pay[SPT] = "requires_action";
    await bookStay(ARGS, late.deps);
    late.later(16 * MIN);
    const ended = await read(late);
    assert.equal(ended.status, "expired");
    assert.equal(ended.next_action, undefined);
    assert.equal(late.intents[0].status, "canceled");
  });

  for (const [status, code] of [[400, "parameter_unknown"], [401, "api_key_expired"], [402, "card_declined"], [403, "more_permissions_required"], [404, "resource_missing"], [429, "rate_limit"]] as const) {
    it(`F7 Stripe takes the money, the answer is lost, and the second try gets ${status}: not known, then found`, async () => {
      const w = world();
      let n = 0;
      w.net = (url, method, run) => {
        if (!isCreate(url, method)) return run();
        if (n++ === 0) { run(); throw new Error("lost"); }
        return new Response(JSON.stringify({ error: { type: "invalid_request_error", code } }), { status });
      };
      const r = body(await bookStay(ARGS, w.deps));
      assert.equal(r.error, "payment_outcome_unknown");
      assert.doesNotMatch(r.message ?? "", /not take|nothing was charged/i);
      assert.equal(w.row.status, "pending");
      w.net = null;
      assert.equal((await read(w)).status, "confirmed");
      done(w, `F7-${status}`, `The charge succeeds, its answer is lost, the second try gets ${status}`, "unknown, then confirmed on read", `${r.error}, then ${w.row.status}`);
    });
  }

  it("F7b the answer is lost and Stripe replays a declined card: the intent is read, then it is a failed payment", async () => {
    const w = world();
    w.pay[SPT] = "declined";
    let n = 0;
    w.net = (url, method, run) => { const r = run(); if (isCreate(url, method) && n++ === 0) throw new Error("lost"); return r; };
    const r = body(await bookStay(ARGS, w.deps));
    assert.equal(r.error, "payment_failed");
    assert.equal(w.row.status, "cancelled");
    // The same, and the intent cannot be read: not known.
    const blind = world();
    blind.pay[SPT] = "declined";
    let m = 0;
    blind.net = (url, method, run) => { const x = run(); if (method === "GET" || m++ === 0) throw new Error("lost"); return x; };
    assert.equal(body(await bookStay(ARGS, blind.deps)).error, "payment_outcome_unknown");
    assert.equal(blind.row.status, "pending");
    done(w, "F7b", "The card is declined, the first answer is lost, Stripe replays it", "failed, proved by the intent itself", r.error);
  });
});
