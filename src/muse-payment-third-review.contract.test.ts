/**
 * The six findings of the third independent review of Muse's payments (CEO's order 2026-12-25 18:25 UTC,
 * docs/adr/0023-muse-payment-lifecycle.md). The original tests ran on c677a1ec before the code was changed.
 *
 * SIMULATED: Stripe, the database and the node's receipt function are in-memory stand-ins
 * (muse-payment-world.ts), and the clock is the test's own. The faulty answers from Stripe are made up on
 * purpose; nothing here says that Stripe has given them.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { appendFileSync } from "node:fs";
import { Readable } from "node:stream";
import { bookStay, getBooking, sweepLatePayments } from "../lib/muse-booking.js";
import { handleEvent } from "../api/stripe-webhook.js";
import { ACCOUNT, ARGS, DAY, MIN, MINOR, PROPERTY, SPT, T0, TOTAL, body, charged, read, take, world, type Row, type World } from "./muse-payment-world.js";

const HOUR = 60 * MIN;
const AGAIN = { ...ARGS, payment_token: "spt_two", request_id: "req-2" };
const isCreate = (url: string, method: string) => method === "POST" && url.endsWith("/payment_intents");
/** One line for the measured results, with MUSE_LIFECYCLE_MEASURED=<file>. */
const measured = (line: string) => { if (process.env.MUSE_LIFECYCLE_MEASURED) appendFileSync(process.env.MUSE_LIFECYCLE_MEASURED, `${line}\n`); };

/** Runs without the code's own log lines. */
async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const { error, warn } = console;
  console.error = console.warn = () => {};
  try { return await fn(); } finally { console.error = error; console.warn = warn; }
}
const sweep = (w: World, ms?: number) => quiet(() => sweepLatePayments(w.deps, ms, "test"));
/** What must hold whatever happened. */
function sound(w: World) {
  const back = (pi: string) => w.refunds.filter((r) => r.payment_intent === pi && r.status === "succeeded" && r.id !== "re_hand").length;
  for (const pi of w.intents) assert.ok(back(pi.id) <= 1, "never paid back twice");
  const kept = w.intents.filter((p) => p.status === "succeeded" && !back(p.id)).length;
  assert.ok(kept <= 1, "the guest pays at most once");
  for (const r of w.rows.filter((x) => x.status === "confirmed")) {
    const pi = w.intents.find((p) => p.id === r.stripe_payment_intent_id);
    assert.equal(pi?.status, "succeeded", "a confirmed booking is paid");
    assert.equal(back(pi!.id), 0, "a confirmed booking is not refunded by us");
  }
  assert.ok(w.mails.length <= new Set(w.mails.map((m) => m.booking)).size, "one receipt");
  for (const s of w.sent) assert.equal(s.account, ACCOUNT);
}
/** A booking whose payment is taken at Stripe while every answer to us is lost. */
async function lostCharge(w: World) {
  w.net = (url, method, run) => { if (isCreate(url, method)) run(); throw new Error("lost"); };
  const r = body(await quiet(() => bookStay(ARGS, w.deps)));
  w.net = null;
  assert.equal(r.error, "payment_outcome_unknown");
  assert.equal(charged(w), 1);
}

describe("R1 no second charge while the first is uncertain", () => {
  const foreign = { id: "pi_other", object: "payment_intent", status: "succeeded", metadata: {} };
  const answers: Array<[string, (page: Row) => unknown]> = [
    ["{ data: [] }", () => ({ data: [] })],
    ["{ data: [], has_more: true }", () => ({ data: [], has_more: true })],
    ["has_more as text", () => ({ data: [], has_more: "false" })],
    ["has_more null", () => ({ data: [], has_more: null })],
    ["another payment, no has_more", () => ({ data: [foreign] })],
    ["the same page for ever", () => ({ data: [foreign], has_more: true })],
    ["an item without id", () => ({ data: [{}], has_more: false })],
    ["an item that is null, has_more true", () => ({ data: [null], has_more: true })],
    ["data missing", () => ({ has_more: false })],
    ["an error with HTTP 200", () => ({ error: { type: "api_error" } })],
  ];
  for (const [name, answer] of answers) {
    it(`Stripe's list of payments is not complete: ${name}`, async () => {
      const w = world();
      await lostCharge(w);
      w.later(20 * MIN);
      w.expireHolds();
      w.list = (kind, page) => (kind === "payment_intents" ? answer(page) : page);
      for (const m of [35, 45, 55, 120]) {
        w.later(m * MIN);
        await sweep(w);
        const r = body(await quiet(() => bookStay({ ...AGAIN, payment_token: `spt_${m}`, request_id: `req-${m}` }, w.deps)));
        assert.equal(r.error, "earlier_payment_unsettled", `minute ${m}`);
      }
      assert.equal(w.creates.length, 1, "one charge");
      assert.notEqual(w.row.refund_outcome?.settled, true, "still followed");
      w.later(DAY + HOUR);
      await sweep(w);
      w.later(DAY + 2 * HOUR);
      assert.equal((await sweep(w)).attention_open, 1, "a person is told");
      // The list is whole again: the payment is found and brought to an end.
      w.list = (_k, page) => page;
      for (let h = 3; h < 8; h++) { w.later(DAY + h * HOUR); await sweep(w); }
      assert.ok(w.row.status === "confirmed" || w.refunds.length === 1, "the payment is not lost");
      sound(w);
    });
  }

  it("one complete list that lacks the payment is not enough", async () => {
    const w = world();
    await lostCharge(w);
    w.later(35 * MIN);
    w.expireHolds();
    let once = true;
    w.list = (kind, page) => (kind === "payment_intents" && once ? { object: "list", data: [], has_more: false } : page);
    await sweep(w);
    once = false;
    const r = body(await quiet(() => bookStay(AGAIN, w.deps)));
    assert.equal(w.creates.length, 1);
    assert.equal(r.isError, undefined);
    assert.ok(["earlier_payment_unsettled", "not_available"].includes(r.error), r.error);
    w.later(50 * MIN);
    await sweep(w);
    assert.ok(w.row.status === "confirmed" || w.refunds.length === 1);
    sound(w);
  });

  it("the payment is on the last of ten pages", async () => {
    const w = world();
    await lostCharge(w);
    for (let i = 0; i < 950; i++) w.intents.push({ ...foreign, id: `pi_o${i}`, status: "canceled", created: w.intents[0].created + 1 });
    w.later(5 * MIN);
    assert.equal((await read(w)).status, "confirmed");
    assert.equal(w.row.stripe_payment_intent_id, "pi_1");
  });

  it("a page in the middle that fails, or cannot be stored, blocks the charge; ten new tokens at once charge nothing", async () => {
    const w = world();
    await lostCharge(w);
    for (let i = 0; i < 250; i++) w.intents.push({ ...foreign, id: `pi_o${i}`, status: "canceled", created: w.intents[0].created + 1 });
    w.later(40 * MIN);
    w.expireHolds();
    let calls = 0;
    w.net = (url, method, run) => (method === "GET" && url.includes("/payment_intents?") && ++calls % 2 === 0 ? new Response("{}", { status: 500 }) : run());
    await sweep(w);
    w.db = (op, run) => (op.table === "bookings" && op.kind === "update" ? { data: null, error: { message: "timeout" } } : run());
    const rs = await quiet(() => Promise.all(Array.from({ length: 10 }, (_, i) => bookStay({ ...AGAIN, payment_token: `spt_n${i}`, request_id: `n-${i}` }, w.deps))));
    assert.ok(rs.every((r) => r.isError));
    assert.equal(w.creates.length, 1);
  });

  it("without an answer, even two complete empty lists leave the earlier attempt open", async () => {
    const w = world();
    w.net = (_u, _m, _run) => { throw new Error("no connection"); };
    await quiet(() => bookStay(ARGS, w.deps));
    w.net = null;
    w.expireHolds();
    for (const m of [20, 35, 45, 55]) { w.later(m * MIN); w.expireHolds(); await sweep(w); }
    assert.equal(w.row.refund_outcome.settled, false);
    assert.equal(w.row.refund_outcome.needs_attention, true);
    assert.equal(w.row.refund_outcome.reason, "no_payment_intent");
    assert.equal(body(await quiet(() => bookStay(AGAIN, w.deps))).error, "earlier_payment_unsettled");
    assert.equal(w.creates.length, 0);
  });

  it("the guest cancels while the payment is under way, and it then succeeds: paid back", async () => {
    const w = world();
    w.pay[SPT] = "processing";
    await bookStay(ARGS, w.deps);
    // What the node's cancel-booking writes on a booking without a payment (hemmabo-smart-stays, index.ts 422-430).
    Object.assign(w.row, { status: "cancelled", refund_attempt: 1, refund_outcome: { running: false, rev: "node-1", refunded_minor: 0, started_at: new Date(T0).toISOString() } });
    take(w.intents[0], T0 + 5 * MIN);
    for (const m of [30, 40]) { w.later(m * MIN); await sweep(w); }
    assert.equal(w.refunds.length, 1);
    assert.equal(w.row.status, "cancelled");
  });
});

/** Bookings on the same Stripe account. `kind`: what their payment is. */
function crowd(w: World, name: string, n: number, over: (i: number) => { status: string; pi: string; at: number; outcome?: Row }) {
  for (let i = 0; i < n; i++) {
    const o = over(i), id = `${name}-${String(i).padStart(5, "0")}`;
    const pi: Row = { id: `pi_${id}`, status: o.pi, livemode: false, created: Math.floor(o.at / 1000), amount: MINOR, amount_received: 0, currency: "sek", application_fee_amount: null, transfer_data: null,
      metadata: { booking_id: id, property_id: PROPERTY, agent_checkout: "muse" }, latest_charge: null };
    // Paid long after the hold: owed back.
    if (o.pi === "succeeded") take(pi, o.at + (o.status === "confirmed" ? 0 : HOUR));
    w.intents.push(pi);
    w.rows.push({ id, property_id: PROPERTY, source: "muse", status: o.status, created_at: new Date(o.at).toISOString(), expires_at: o.status === "confirmed" ? null : new Date(o.at + 15 * MIN).toISOString(), total_price: TOTAL, currency: "SEK",
      guest_email: `${id}@example.test`, check_in_date: "2027-02-01", check_out_date: "2027-02-02", payment_route: o.status === "confirmed" ? "direct_charge" : null, payment_origin_source: o.status === "confirmed" ? "agent_checkout" : null,
      payment_account_id: o.status === "confirmed" ? ACCOUNT : null, refund_outcome: o.outcome ?? null, stripe_payment_intent_id: pi.id });
  }
}
const confirmedDue = (at: number): Row => ({ kind: "muse_late_payment", action: "confirmed", settled: false, needs_attention: false, next_check_at: new Date(at + 10 * MIN).toISOString(), rev: "r1", at: new Date(at).toISOString() });
/** The sweep's own time is the world's clock: every Stripe call takes as long as `ms` says. */
async function timed<T>(w: World, ms: () => number, fn: () => Promise<T>): Promise<T> {
  const real = Date.now;
  Date.now = () => w.clock;
  const before = w.net;
  w.net = (url, method, run) => { w.clock += ms(); return before ? before(url, method, run) : run(); };
  try { return await fn(); } finally { Date.now = real; w.net = before; }
}
/** The bookings whose payment Stripe was asked about, and when first. */
function looks(w: World) {
  const at = new Map<string, number>();
  return { at, note: () => { for (const s of w.sent.splice(0)) { const id = /pi_([a-z]+-\d+)/.exec(decodeURIComponent(s.url))?.[1]; if (id && !at.has(id)) at.set(id, w.clock); } } };
}

describe("R2 every payment gets its turn", () => {
  // December regression: a lost answer needs a fresh read even when many
  // other intents have already reported that they are still processing.
  for (const indexed of [false, true]) it(`disjoint retry queues keep a turn for both kinds of payment, indexed: ${indexed}`, async () => {
    const w = world();
    crowd(w, "ended", 102, (i) => ({
      status: "expired", pi: i >= 100 ? "succeeded" : "processing", at: T0 - 2 * DAY + i,
      outcome: {
        kind: "muse_late_payment", rev: "old", settled: false, action: "unknown",
        next_check_at: new Date(T0 - HOUR + i).toISOString(),
        ...(i < 100 ? { reason: "intent_in_progress" } : i === 100 ? { reason: "intent_unreadable" } : {}),
      },
    }));
    if (indexed) w.indexBookings();
    const counts = await timed(w, () => 500, () => sweep(w));
    assert.equal(counts.due, 102, "include the legacy row without a reason exactly once");
    assert.equal(counts.failed, 0);
    assert.ok(counts.unfinished > 0, "the time cannot cover this whole backlog");
    assert.ok(w.sent.some(s => s.url.includes("/payment_intents/pi_ended-00000")), "oldest processing intent was read again");
    assert.deepEqual(w.refunds.map(r => r.payment_intent).sort(), ["pi_ended-00100", "pi_ended-00101"]);
    for (const row of w.rows.slice(100)) assert.equal(row.refund_outcome.action, "refunded");
  });

  it("the reviewer's load: 501 ended, 950 confirmed, a second for five calls, ten seconds a run", async () => {
    const w = world();
    crowd(w, "ended", 501, (i) => ({ status: "expired", pi: i === 500 ? "succeeded" : "processing", at: T0 - 2 * HOUR + i * 1000 }));
    crowd(w, "conf", 950, (i) => ({ status: "confirmed", pi: "succeeded", at: T0 - HOUR + i, outcome: confirmedDue(T0 - HOUR + i) }));
    let run = 0;
    for (; run < 36 && !w.refunds.length; run++) { w.clock = T0 + run * 10 * MIN; await timed(w, () => 200, () => sweep(w)); }
    assert.equal(w.refunds.length, 1, "the payment is read and paid back within six hours");
    measured(`R2 reviewer's load: the last of 501 was paid back in run ${run}, ${(run - 1) * 10} minutes after the first run`);
  });

  for (const n of [499, 500, 501, 999, 1000, 1001, 5000]) {
    it(`${n} ended beside ${Math.min(n, 1000)} confirmed, varying answers, every fourth run cut off: all are read, none twice paid back`, async () => {
      const w = world();
      const paid = new Set([0, Math.floor(n / 2), n - 1]);
      crowd(w, "ended", n, (i) => ({ status: "expired", pi: paid.has(i) ? "succeeded" : "processing", at: T0 - DAY + i * 1000 }));
      crowd(w, "conf", Math.min(n, 1000), (i) => ({ status: "confirmed", pi: "succeeded", at: T0 - HOUR + i, outcome: confirmedDue(T0 - HOUR + i) }));
      const seen = looks(w);
      let run = 0, seed = n;
      const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
      const total = w.rows.length;
      // At fifty calls a run, every booking has had its turn long before this.
      const limit = Math.ceil(total / 8) + 20;
      for (; run < limit && (seen.at.size < total || w.refunds.length < 3); run++) {
        w.clock = T0 + run * 10 * MIN;
        let left = run % 4 === 3 ? 12 : Infinity;
        w.net = (_u, _m, go) => { if (left-- <= 0) throw new Error("the function was stopped"); return go(); };
        await timed(w, () => 50 + random() * 300, () => sweep(w));
        seen.note();
      }
      assert.equal(seen.at.size, total, `${seen.at.size} of ${total} were read in ${run} runs`);
      assert.deepEqual(new Set(w.refunds.map((r) => r.payment_intent)), new Set([...paid].map((i) => `pi_ended-${String(i).padStart(5, "0")}`)));
      assert.equal(w.refunds.length, 3);
      if (n === 5000) assert.ok(run <= 288, `the 6,000-booking fixture took ${run} ten-minute runs, over two simulated days`);
      const longest = Math.max(...seen.at.values()) - T0;
      measured(`R2 ${n} ended + ${Math.min(n, 1000)} confirmed: ${run} runs, longest wait for a first look ${(longest / HOUR).toFixed(1)} h (simulated)`);
    });
  }

  it("new bookings that keep arriving do not hold back an old payment, nor the old ones the new", async () => {
    const w = world();
    crowd(w, "old", 300, (i) => ({ status: "expired", pi: i === 299 ? "succeeded" : "processing", at: T0 - 5 * HOUR + i, outcome: { kind: "muse_late_payment", action: "unknown", settled: false, needs_attention: true, rev: `o${i}`, next_check_at: new Date(T0 - HOUR + i).toISOString(), at: new Date(T0 - HOUR).toISOString() } }));
    let run = 0;
    for (; run < 60 && !w.refunds.length; run++) {
      w.clock = T0 + run * 10 * MIN;
      crowd(w, `new${String.fromCharCode(97 + Math.floor(run / 26))}${String.fromCharCode(97 + run % 26)}`, 40, (i) => ({ status: "expired", pi: "processing", at: w.clock - 20 * MIN + i }));
      await timed(w, () => 200, () => sweep(w));
    }
    assert.deepEqual(w.refunds.map((r) => r.payment_intent), ["pi_old-00299"]);
    measured(`R2 40 new bookings before every run: the last of 300 old ones was paid back after ${run} runs`);
  });

  it("bookings the database refuses to write do not hold the others back", async () => {
    const w = world();
    crowd(w, "ended", 700, (i) => ({ status: "expired", pi: i === 699 ? "succeeded" : "processing", at: T0 - 5 * HOUR + i }));
    w.db = (op, run) => {
      if (op.table === "bookings" && op.kind === "update" && w.rows.some((r, i) => i < 600 && op.tests.every((t) => t(r)))) return { data: null, error: { message: "refused" } };
      return run();
    };
    let run = 0;
    for (; run < 800 && !w.refunds.length; run++) { w.clock = T0 + run * 10 * MIN; await timed(w, () => 200, () => sweep(w)); }
    assert.equal(w.refunds.length, 1);
    measured(`R2 600 unwritable bookings first in the queue: the payment behind them was paid back after ${run} runs`);
  });

  it("a run that did not reach everything says so, and the cron does not answer 200", async () => {
    const w = world();
    crowd(w, "ended", 400, (i) => ({ status: "expired", pi: "processing", at: T0 - 5 * HOUR + i }));
    const counts = await timed(w, () => 200, () => sweep(w)) as unknown as Row;
    assert.ok(counts.unfinished >= 300, `unfinished ${counts.unfinished}`);
    assert.ok(counts.longest_wait_min >= 280, `longest wait ${counts.longest_wait_min}`);
    const { sweepFailed } = await import("../api/muse-late-payments.js") as unknown as { sweepFailed: (c: unknown) => boolean };
    assert.equal(sweepFailed(counts), true);
    const calm = world();
    assert.equal(sweepFailed(await sweep(calm)), false);
  });
});

describe("Scheduled payment priorities under load", () => {
  // Only the last confirmation is still waiting for its first complete check.
  function backlog(n: number, ended = 0, pending = false) {
    const w = world();
    crowd(w, "conf", n, (i) => ({
      status: "confirmed", pi: "succeeded", at: T0 - HOUR + i,
      outcome: { ...confirmedDue(T0 - HOUR + i), action: i === n - 1 ? "confirmed" : "confirmed_checked" },
    }));
    crowd(w, "ended", ended, (i) => ({ status: "expired", pi: "processing", at: T0 - DAY + i }));
    if (pending) crowd(w, "hold", 1, () => ({ status: "pending", pi: "processing", at: T0 - 4 * MIN }));
    w.indexBookings();
    return w;
  }

  type Scope = Parameters<typeof sweepLatePayments>[2];
  async function run(w: World, scope: Scope, budgetMs: number, fault?: "throw" | "error" | "absent" | "malformed") {
    let extra = 0;
    w.db = (op, read) => {
      if (!op.filters?.some(([test, k, v]) => test === "eq" && k === "refund_outcome->>action" && v === "confirmed")) return read();
      extra++;
      if (fault === "throw") throw new Error("read interrupted");
      if (fault === "error") return { error: { message: "unavailable" } };
      if (fault === "absent") return { data: null };
      if (fault === "malformed") return { data: [{ id: "incomplete" }] };
      // Match the narrow projection. Settlement must read the current row before acting.
      return { data: (read().data as Row[]).map(({ id, status, property_id }) => ({ id, status, property_id })) };
    };
    const counts = await timed(w, () => 200, () => quiet(() => sweepLatePayments(w.deps, budgetMs, scope)));
    const ids = w.sent.flatMap(s => /payment_intents\/pi_([a-z]+-\d+)/.exec(s.url)?.[1] ?? []);
    assert.equal(new Set(ids).size, ids.length, "each payment is inspected once per run");
    assert.equal(counts.due, w.rows.length);
    assert.equal(counts.unfinished, counts.due - ids.length);
    assert.equal(w.refunds.length, 0);
    return { extra, counts, ids };
  }

  for (const n of [200, 201, 800]) it(`keeps the oldest and moving positions among ${n} due confirmations`, async () => {
    const w = backlog(n);
    const { extra, counts, ids } = await run(w, "test", 100);
    assert.equal(extra, n > 200 ? 1 : 0);
    assert.equal(counts.failed, 0);
    assert.equal(ids.length, 3);
    assert.equal(w.sent.length, 6);
    assert.ok(ids.includes(w.rows[0].id));
    const step = [7, 11, 13, 17].find(s => n % s) ?? 1;
    assert.ok(ids.includes(w.rows[(Math.floor(T0 / (10 * MIN)) * step) % n].id));
    if (n > 200) assert.ok(ids.includes(w.rows[n - 1].id));
  });

  for (const fault of ["throw", "error", "absent", "malformed"] as const) {
    it(`reports a failed priority read (${fault}) and checks the regular batch`, async () => {
      const expected = await run(backlog(800), "review", 100);
      const { extra, counts, ids } = await run(backlog(800), "test", 100, fault);
      assert.equal(extra, 1);
      assert.equal(counts.failed, 1);
      assert.deepEqual(ids, expected.ids);
      assert.equal(ids.length, 3);
    });
  }

  it("can abort a slow optional read without interrupting the regular queue", async () => {
    const w = backlog(800);
    const from = w.deps.db.from.bind(w.deps.db);
    let signal: AbortSignal | undefined;
    w.deps.db.from = ((name: string) => Object.assign(from(name), {
      abortSignal(value: AbortSignal) {
        signal = value;
        throw new Error("read timed out");
      },
    })) as typeof w.deps.db.from;
    const { counts, ids } = await run(w, "test", 100);
    assert.ok(signal instanceof AbortSignal);
    assert.equal(counts.failed, 1);
    assert.equal(ids.length, 3);
  });

  it("only weights first attempts on the ordinary sweep and shares the same deadline", async () => {
    const original = await run(backlog(400, 400), undefined, 10_000);
    const ordinary = await run(backlog(400, 400), "test", 10_000);
    const ended = (ids: string[]) => ids.filter(id => id.startsWith("ended-")).length;
    assert.equal(original.extra, 0);
    assert.equal(ordinary.extra, 1);
    assert.ok(ended(ordinary.ids) > ended(original.ids));
    assert.ok(ordinary.ids.includes("conf-00000"));
    assert.ok(ordinary.ids.includes("conf-00399"));
    const calls = ordinary.ids.length * 2 - ended(ordinary.ids);
    assert.ok(calls >= 50 && calls <= 55, "at most the last batch crosses the deadline");
    for (const scope of ["unknown", "review"] as const) {
      assert.deepEqual(await run(backlog(400, 400), scope, 10_000), original);
    }
    const { MusePilot } = await import("../lib/muse-pilot.js");
    for (const kind of ["pilot", "paymentReview"] as const) {
      const w = backlog(400, 400);
      w.deps[kind] = new MusePilot({ domain: "example.test", label: "Test" });
      assert.deepEqual(await run(w, "test", 10_000), original);
    }
  });

  it("preserves pending holds and skips the optional read after the deadline", async () => {
    const original = await run(backlog(400, 400, true), undefined, 10_000);
    assert.ok(original.ids.includes("hold-00000"));
    assert.deepEqual(await run(backlog(400, 400, true), "test", 10_000), original);
    const expired = await run(backlog(400, 400), "test", 0);
    assert.equal(expired.extra, 0);
    assert.equal(expired.ids.length, 0);
  });
});

const REFUNDS: Array<[state: string, amount: number, status: string]> = [
  ["refunded", MINOR, "succeeded"], ["partly_refunded", 1000, "succeeded"], ["refund_pending", MINOR, "pending"], ["refund_requires_action", MINOR, "requires_action"],
];
const byHand = (w: World, amount = MINOR, status = "succeeded") => w.refunds.push({ id: "re_hand", object: "refund", payment_intent: "pi_1", amount, status });
/** The ways a booking becomes confirmed. Each answers what the guest is told. */
const WAYS: Record<string, (w: World) => Promise<Row>> = {
  "the booking call": async (w) => body(await quiet(() => bookStay(ARGS, w.deps))),
  "a later read": async (w) => {
    w.pay[SPT] = "processing";
    await bookStay(ARGS, w.deps);
    take(w.intents[0], w.clock);
    return quiet(() => read(w));
  },
  "the check, then a read": async (w) => {
    w.pay[SPT] = "processing";
    await bookStay(ARGS, w.deps);
    take(w.intents[0], w.clock);
    w.later(5 * MIN);
    await sweep(w);
    return quiet(() => read(w));
  },
};

describe("R3 a refund at the moment of the confirmation", () => {
  for (const [way, go] of Object.entries(WAYS)) {
    for (const [state, amount, status] of REFUNDS) {
      it(`${way}: ${state} is told at once, and no receipt goes out`, async () => {
        const w = world();
        w.db = (op, run) => { if (op.payload?.status === "confirmed" && !w.refunds.length) byHand(w, amount, status); return run(); };
        const first = await go(w);
        assert.equal(w.row.status, "confirmed", "nothing is cancelled on its own");
        assert.equal(first.payment?.refund_state, state);
        assert.equal(first.payment.refunded_in_full, state === "refunded");
        assert.equal(first.payment.paid_in_full, false);
        assert.ok(first.message, "said in words");
        const next = await quiet(() => read(w));
        assert.equal(next.payment.refund_state, state, "the next answer says the same");
        assert.equal(next.payment.refunded_in_full, first.payment.refunded_in_full);
        w.nodeBackup();
        assert.deepEqual(w.mails, [], "neither the direct receipt nor the node's hourly one");
        assert.ok(w.pushed.length > 0, "the calendar is still told");
        assert.equal((await sweep(w)).attention_open, 1);
        assert.equal(w.refunds.length, 1, "nothing is refunded on top");
      });
    }
    it(`${way}: refunds that cannot be read are unknown, and the receipt waits until they are`, async () => {
      const w = world();
      let confirmed = false;
      w.db = (op, run) => { const a = run(); if (op.payload?.status === "confirmed") confirmed = true; return a; };
      w.list = (kind, page) => (kind === "refunds" && confirmed ? { data: [] } : page);
      const first = await go(w);
      assert.equal(first.status, "confirmed");
      assert.equal(first.payment?.refund_state, "unknown");
      assert.equal(first.payment.refund_status, "unknown");
      w.nodeBackup();
      assert.deepEqual(w.mails, []);
      w.list = (_k, page) => page;
      w.later(20 * MIN);
      await sweep(w);
      w.nodeBackup();
      w.later(40 * MIN);
      await sweep(w);
      assert.deepEqual((w.mails as Array<{ refunded: number }>).map((m) => m.refunded), [0], "one receipt, when it is known to be true");
      assert.equal((await read(w)).payment?.refund_state, undefined);
    });
    for (const status of ["failed", "canceled"]) {
      it(`${way}: a refund that ${status} leaves a paid booking with its receipt`, async () => {
        const w = world();
        w.db = (op, run) => { if (op.payload?.status === "confirmed" && !w.refunds.length) byHand(w, MINOR, status); return run(); };
        const first = await go(w);
        assert.equal(first.status, "confirmed");
        assert.equal(first.payment?.refund_state, undefined);
        w.nodeBackup();
        assert.equal(w.mails.length, 1);
      });
    }
    it(`${way}: without a refund, one receipt and no warning`, async () => {
      const w = world();
      const first = await go(w);
      assert.equal(first.status, "confirmed");
      assert.equal(first.message, undefined);
      w.nodeBackup();
      w.later(30 * MIN);
      await sweep(w);
      w.nodeBackup();
      assert.deepEqual(w.mails.map((m) => m.refunded), [0]);
    });
  }

  it("the server stops right after the confirmation, a refund is made, and the node's hourly receipt comes first", async () => {
    const w = world();
    let dead = false;
    w.db = (op, run) => { if (dead) throw new Error("stopped"); const a = run(); if (op.payload?.status === "confirmed") dead = true; return a; };
    w.net = (_u, _m, run) => { if (dead) throw new Error("stopped"); return run(); };
    await quiet(() => bookStay(ARGS, w.deps).catch(() => null));
    w.db = null; w.net = null;
    assert.equal(w.row.status, "confirmed");
    byHand(w);
    w.nodeBackup();
    assert.deepEqual(w.mails, []);
    w.later(11 * MIN);
    await sweep(w);
    w.nodeBackup();
    assert.deepEqual(w.mails, []);
    assert.equal(w.row.refund_outcome.refund_state, "refunded");
  });

  it("the server stops right after the confirmation and nothing is refunded: the receipt goes out after the check", async () => {
    const w = world();
    let dead = false;
    w.db = (op, run) => { if (dead) throw new Error("stopped"); const a = run(); if (op.payload?.status === "confirmed") dead = true; return a; };
    w.net = (_u, _m, run) => { if (dead) throw new Error("stopped"); return run(); };
    await quiet(() => bookStay(ARGS, w.deps).catch(() => null));
    w.db = null; w.net = null;
    w.later(11 * MIN);
    await sweep(w);
    w.nodeBackup();
    assert.equal(w.mails.length, 1);
  });
});

describe("R4 an ended booking never lets the guest go on paying", () => {
  const waiting = async (w: World) => { w.pay[SPT] = "requires_action"; const r = body(await bookStay(ARGS, w.deps)); assert.ok(r.next_action); };
  /** Different orders of the same simultaneous calls. */
  const shuffle = (w: World, seed: number) => {
    const wait = async () => { seed = (seed * 1103515245 + 12345) % 2147483648; for (let i = seed % 7; i > 0; i--) await null; if (seed % 5 === 0) await new Promise((r) => setImmediate(r)); };
    w.pause = wait;
    w.net = async (_u, _m, run) => { await wait(); const r = run(); await wait(); return r; };
  };
  for (const n of [2, 10, 100]) {
    it(`${n} at once after 16 minutes: all say expired, none gives a step to pay`, async () => {
      for (let order = 1; order <= (n === 100 ? 5 : 25); order++) {
        const w = world();
        await waiting(w);
        w.later(16 * MIN);
        shuffle(w, order * 7919);
        const rs = await quiet(() => Promise.all(Array.from({ length: n }, (_, i) => (i % 5 === 4 ? sweepLatePayments(w.deps).then(() => null) : i % 5 === 3 ? bookStay(ARGS, w.deps).then(body) : read(w)))));
        for (const r of rs.filter((x) => x !== null)) {
          assert.equal(r!.next_action, undefined, `order ${order}`);
          assert.equal(r!.status, "expired", `order ${order}: ${JSON.stringify(r)}`);
        }
        assert.equal(w.row.status, "expired");
        assert.equal(w.intents[0].status, "canceled");
      }
    });
    it(`${n} at once after 14 minutes: all give the step`, async () => {
      const w = world();
      await waiting(w);
      w.later(14 * MIN);
      shuffle(w, n);
      const rs = await Promise.all(Array.from({ length: n }, () => read(w)));
      assert.ok(rs.every((r) => r.status === "pending" && r.next_action));
    });
  }

  it("the database cannot store that the booking has ended: an error, no step, and the check says it failed", async () => {
    const w = world();
    await waiting(w);
    w.later(16 * MIN);
    w.db = (op, run) => (op.table === "bookings" && op.kind === "update" ? { data: null, error: { message: "timeout" } } : run());
    const r = await quiet(() => getBooking({ booking_id: w.row.id, guest_token: w.row.guest_token }, w.deps));
    assert.equal(r.isError, true);
    assert.equal(body(r).next_action, undefined);
    assert.notEqual(body(r).status, "pending");
    const again = await quiet(() => bookStay(ARGS, w.deps));
    assert.equal(again.isError, true);
    assert.equal(body(again).next_action, undefined);
    assert.equal((await sweep(w)).failed, 1);
    w.db = null;
    w.later(26 * MIN);
    await sweep(w);
    assert.equal(w.row.status, "expired");
    assert.equal(w.intents[0].status, "canceled");
  });

  it("the booking cannot be read again: no step", async () => {
    const w = world();
    await waiting(w);
    w.later(5 * MIN);
    let n = 0;
    w.db = (op, run) => (op.table === "bookings" && op.kind === "select" && ++n > 1 ? { data: null, error: { message: "timeout" } } : run());
    const r = await quiet(() => getBooking({ booking_id: w.row.id, guest_token: w.row.guest_token }, w.deps));
    assert.equal(r.isError, true);
    assert.equal(body(r).next_action, undefined);
  });

  it("the booking is cancelled while Stripe is asked, on a read and in the booking call itself: no step", async () => {
    const w = world();
    await waiting(w);
    w.net = (url, method, run) => { const r = run(); if (method === "GET" && url.includes("/payment_intents/")) w.row.status = "cancelled"; return r; };
    const r = await quiet(() => read(w));
    assert.equal(r.next_action, undefined);
    assert.equal(r.status, "cancelled");
    const during = world();
    during.pay[SPT] = "requires_action";
    during.net = (url, method, run) => { const x = run(); if (isCreate(url, method)) during.row.status = "cancelled"; return x; };
    const b = body(await quiet(() => bookStay(ARGS, during.deps)));
    assert.equal(b.next_action, undefined);
    assert.notEqual(b.status, "pending");
  });
});

describe("R5 paid inside the hold is booked, however late it is read", () => {
  const SEC = 1000;
  const label = (ms: number) => `${Math.floor(ms / MIN)}:${String((ms % MIN) / SEC).padStart(2, "0")}`;
  for (const paidAt of [14 * MIN, 14 * MIN + 59 * SEC, 15 * MIN, 15 * MIN + SEC, 16 * MIN]) {
    for (const readAt of [14 * MIN, 14 * MIN + 59 * SEC, 15 * MIN, 15 * MIN + SEC, 16 * MIN, 20 * MIN, 3 * HOUR, 5 * DAY].filter((t) => t >= paidAt)) {
      const inTime = paidAt < 15 * MIN;
      it(`paid ${label(paidAt)}, first read ${label(readAt)}: ${inTime ? "booked" : "paid back"}`, async () => {
        for (const how of ["read", "check"] as const) for (const job of [true, false]) for (const first of ["processing", "requires_action"]) {
          const w = world();
          w.pay[SPT] = first;
          await bookStay(ARGS, w.deps);
          take(w.intents[0], T0 + paidAt);
          w.later(readAt);
          if (job) w.expireHolds();
          if (how === "check") await sweep(w);
          const r = await quiet(() => read(w));
          const where = `${how}, job ${job}, ${first}`;
          assert.equal(r.status, inTime ? "confirmed" : "expired", where);
          assert.equal(w.row.status, inTime ? "confirmed" : "expired", where);
          assert.equal(w.refunds.length, inTime ? 0 : 1, where);
          assert.equal(r.payment?.refunded_in_full, inTime ? undefined : true, where);
          assert.equal(w.mails.length, inTime ? 1 : 0, where);
          sound(w);
        }
      });
    }
  }

  const paidInTime = async (at = 14 * MIN, first = "processing") => { const w = world(); w.pay[SPT] = first; await bookStay(ARGS, w.deps); take(w.intents[0], T0 + at); return w; };

  it("another guest has booked the dates: the first is paid back, the other booking is not touched", async () => {
    const w = await paidInTime();
    w.later(16 * MIN);
    w.expireHolds();
    const other = body(await quiet(() => bookStay({ ...AGAIN, guest_email: "other@example.test" }, w.deps)));
    assert.equal(other.status, "confirmed", "the dates were free after the hold");
    const before = structuredClone(w.rows[1]);
    const r = await quiet(() => read(w));
    assert.equal(r.status, "expired");
    assert.deepEqual([r.payment.refund_status, r.payment.refunded_in_full], ["refunded", true]);
    assert.deepEqual(w.rows[1], before);
    assert.deepEqual(w.refunds.map((x) => x.payment_intent), ["pi_1"]);
  });

  it("the database's own calendar check refuses: paid back, also when the first look said free", async () => {
    const w = await paidInTime();
    w.later(16 * MIN);
    w.datesTaken = true;
    const free = w.deps.availability!;
    let n = 0;
    w.deps.availability = (async (...a: Parameters<typeof free>) => (n++ ? { available: false, reason: "Dates already booked" } : free(...a))) as typeof free;
    await quiet(() => read(w));
    assert.equal(w.row.status, "expired");
    assert.equal(w.refunds.length, 1);
  });

  it("the time of the payment cannot be read for a while: nothing is decided, then it is booked", async () => {
    const w = await paidInTime();
    w.list = (kind, page) => (kind === "events" ? { data: [] } : page);
    for (const m of [16, 26, 36]) {
      w.later(m * MIN);
      w.expireHolds();
      await sweep(w);
      assert.equal(w.refunds.length, 0, `minute ${m}`);
      const r = await quiet(() => read(w));
      assert.equal(r.status, "expired");
      assert.equal(r.payment.refund_status, "being_settled");
      assert.equal(r.payment.refunded_in_full, false);
    }
    w.list = (_k, page) => page;
    w.later(46 * MIN);
    await sweep(w);
    assert.equal(w.row.status, "confirmed");
    assert.equal(w.refunds.length, 0);
  });

  it("the time of the payment can never be read: paid back, and the dates were never held for it", async () => {
    const w = await paidInTime();
    w.net = (url, _m, run) => (url.includes("/events") ? new Response("{}", { status: 403 }) : run());
    for (let m = 16; m <= 96; m += 10) {
      w.later(m * MIN);
      w.expireHolds();
      await sweep(w);
      assert.equal((await w.deps.availability!(w.deps.db, PROPERTY, ARGS.checkIn, ARGS.checkOut)).available, true);
    }
    assert.equal(w.row.status, "expired");
    assert.equal(w.refunds.length, 1);
  });

  it("PaymentIntent.created is not taken for the time of the payment", async () => {
    const w = await paidInTime(15 * MIN + 30 * SEC, "requires_action");
    assert.ok(w.intents[0].created * 1000 < T0 + 15 * MIN);
    w.later(17 * MIN);
    await quiet(() => read(w));
    assert.equal(w.row.status, "expired");
    assert.equal(w.refunds.length, 1);
  });

  it("the write that books it fails, or its answer is lost: booked later, never paid back", async () => {
    for (const written of [false, true]) {
      const w = await paidInTime();
      w.later(16 * MIN);
      w.expireHolds();
      let n = 0;
      w.db = (op, run) => { if (op.payload?.status !== "confirmed" || n++) return run(); if (written) run(); return { data: null, error: { message: "timeout" } }; };
      await quiet(() => read(w));
      w.later(26 * MIN);
      await sweep(w);
      assert.equal(w.row.status, "confirmed");
      assert.equal(w.refunds.length, 0);
      w.later(60 * MIN);
      await sweep(w);
      w.nodeBackup();
      assert.equal(w.mails.length, 1);
    }
  });

  it("arrival has passed: paid back", async () => {
    const w = await paidInTime();
    w.expireHolds();
    w.later(Date.parse("2027-01-04T12:00:00Z") - T0);
    w.row.check_in_date = "2027-01-03";
    w.expireHolds();
    await sweep(w);
    assert.equal(w.row.status, "expired");
    assert.equal(w.refunds.length, 1);
  });

  it("a wrong amount, a fee, a refund or a cancelled booking is never booked late", async () => {
    for (const change of [(w: World) => { w.intents[0].amount_received = 100; }, (w: World) => { w.intents[0].application_fee_amount = 5; }, (w: World) => { byHand(w, 100); }, (w: World) => { w.row.status = "cancelled"; }]) {
      const w = await paidInTime();
      change(w);
      w.later(20 * MIN);
      w.expireHolds();
      await sweep(w);
      await quiet(() => read(w));
      assert.notEqual(w.row.status, "confirmed");
    }
  });

  it("the same guest pays again with a new token before anyone has read the first: the first is booked, no second charge", async () => {
    const w = await paidInTime();
    w.later(17 * MIN);
    w.expireHolds();
    const r = body(await quiet(() => bookStay(AGAIN, w.deps)));
    assert.equal(r.error, "not_available");
    assert.equal(w.creates.length, 1);
    assert.equal(w.rows[0].status, "confirmed");
  });

  for (const n of [2, 10, 100]) {
    it(`${n} readers and checks at once after the hold: one booking, one receipt, nothing paid back`, async () => {
      const w = await paidInTime();
      w.later(18 * MIN);
      const rs = await quiet(() => Promise.all(Array.from({ length: n }, (_, i) => (i % 3 === 2 ? sweepLatePayments(w.deps).then(() => null) : read(w)))));
      for (const r of rs) if (r) assert.equal(r.status, "confirmed", JSON.stringify(r));
      assert.equal(w.refunds.length, 0);
      assert.equal(w.mails.length, 1);
      sound(w);
    });
  }
});

const event = (w: World, type: string, object: Row, over: Row = {}) =>
  quiet(() => handleEvent({ id: `evt_${type}`, type, account: ACCOUNT, livemode: false, data: { object }, ...over } as any, { supabase: w.deps.db, muse: w.deps } as any));

describe("R6 a refund the host makes later is found", () => {
  /** The check every ten minutes for the first day, then every six hours: fewer runs than in service, never more. */
  async function until(w: World, from: number, to: number, stop: () => boolean) {
    for (let t = from; t <= to; t += t < DAY ? 10 * MIN : 6 * HOUR) { w.later(t); await sweep(w); if (stop()) return t; }
    return null;
  }
  for (const [name, at] of [["11 minutes", 11 * MIN], ["1 hour", HOUR], ["1 day", DAY], ["7 days", 7 * DAY], ["30 days", 30 * DAY], ["400 days", 400 * DAY]] as const) {
    it(`refunded in full after ${name}, checks running all the time`, async () => {
      const w = world();
      await bookStay(ARGS, w.deps);
      await until(w, 10 * MIN, at - 1, () => false);
      assert.equal(w.row.refund_outcome.needs_attention, false);
      byHand(w);
      const found = await until(w, at, at + 40 * DAY, () => w.row.refund_outcome.needs_attention === true);
      assert.notEqual(found, null, "found");
      assert.equal(w.row.status, "confirmed", "nothing is cancelled on its own");
      assert.equal(w.row.refund_outcome.refund_state, "refunded");
      assert.equal(w.refunds.length, 1);
      assert.equal((await read(w)).payment.refund_state, "refunded");
      measured(`R6 refund after ${name}: found by the recurring check ${((found! - at) / HOUR).toFixed(1)} h later (simulated)`);
    });
  }

  it("after an outage of 90 days the first check finds it", async () => {
    const w = world();
    await bookStay(ARGS, w.deps);
    w.later(11 * MIN);
    await sweep(w);
    byHand(w, 1000);
    w.later(90 * DAY);
    assert.equal((await sweep(w)).attention_open, 1);
    assert.equal(w.row.refund_outcome.refund_state, "partly_refunded");
  });

  it("the guest's own read finds it at once", async () => {
    const w = world();
    await bookStay(ARGS, w.deps);
    w.later(11 * MIN);
    await sweep(w);
    byHand(w);
    w.later(12 * MIN);
    assert.equal((await quiet(() => read(w))).payment?.refund_state, "refunded");
  });

  it("the refund changes: pending, complete, then failed", async () => {
    const w = world();
    await bookStay(ARGS, w.deps);
    w.later(11 * MIN);
    await sweep(w);
    byHand(w, MINOR, "pending");
    for (const [d, status, state, marked] of [[2, "pending", "refund_pending", true], [4, "succeeded", "refunded", true], [6, "failed", undefined, false]] as const) {
      w.refunds[0].status = status;
      w.later(d * DAY);
      await sweep(w);
      assert.equal(w.row.refund_outcome.refund_state, state, status);
      assert.equal(w.row.refund_outcome.needs_attention, marked, status);
      assert.equal(w.row.refund_outcome.settled, false, "still watched");
    }
    assert.equal(w.refunds.length, 1);
    assert.equal(w.row.status, "confirmed");
  });

  it("Stripe's event finds it at once: repeated, late, out of order, false, and from another account", async () => {
    const w = world();
    await bookStay(ARGS, w.deps);
    w.later(11 * MIN);
    await sweep(w);
    const charge = { id: "ch_pi_1", payment_intent: "pi_1", amount_refunded: MINOR };
    const clean = structuredClone(w.row.refund_outcome.action);
    // The event says refunded, Stripe says no: Stripe decides.
    await event(w, "charge.refunded", charge);
    assert.equal(w.row.refund_outcome.action, clean);
    byHand(w);
    await event(w, "charge.refunded", charge, { account: "acct_someoneElse" });
    assert.equal(w.row.refund_outcome.needs_attention, false, "another account's event is not ours");
    await event(w, "charge.refunded", charge, { livemode: true });
    assert.equal(w.row.refund_outcome.needs_attention, false, "nor the other mode's");
    w.later(12 * MIN);
    for (let i = 0; i < 3; i++) assert.equal((await event(w, "charge.refunded", charge)).status, "ok");
    assert.equal(w.row.refund_outcome.refund_state, "refunded");
    // It fails later; the events arrive in the wrong order.
    w.refunds[0].status = "failed";
    await event(w, "refund.failed", { id: "re_hand", payment_intent: "pi_1", status: "failed" });
    await event(w, "refund.updated", { id: "re_hand", payment_intent: "pi_1", status: "succeeded" });
    assert.equal(w.row.refund_outcome.needs_attention, false);
    assert.equal(w.row.status, "confirmed");
    assert.equal(w.refunds.length, 1);
  });

  it("an event that cannot be checked is an error, so Stripe sends it again", async () => {
    const w = world();
    await bookStay(ARGS, w.deps);
    byHand(w);
    w.net = () => new Response("{}", { status: 500 });
    await assert.rejects(event(w, "charge.refunded", { payment_intent: "pi_1" }));
    w.net = null;
    await event(w, "charge.refunded", { payment_intent: "pi_1" });
    assert.equal(w.row.refund_outcome.refund_state, "refunded");
  });

  it("payment_intent.succeeded books a pending stay at once; a false one books nothing", async () => {
    const w = world();
    w.pay[SPT] = "requires_action";
    await bookStay(ARGS, w.deps);
    w.later(14 * MIN);
    await event(w, "payment_intent.succeeded", { ...w.intents[0], status: "succeeded" });
    assert.equal(w.row.status, "pending");
    take(w.intents[0], w.clock);
    await event(w, "payment_intent.succeeded", w.intents[0]);
    assert.equal(w.row.status, "confirmed");
    assert.equal(w.mails.length, 1);
  });

  it("our own refund that fails after it succeeded is found by its event", async () => {
    const w = world();
    w.pay[SPT] = "processing";
    await bookStay(ARGS, w.deps);
    take(w.intents[0], T0 + 20 * MIN);
    w.later(25 * MIN);
    w.expireHolds();
    await sweep(w);
    assert.equal(w.row.refund_outcome.action, "refunded");
    w.refunds[0].status = "failed";
    await event(w, "refund.failed", { id: "re_1", payment_intent: "pi_1", status: "failed" });
    assert.equal(w.row.refund_outcome.needs_attention, true);
    assert.equal(w.refunds.length, 1);
  });

  it("a booking cancelled through the node is the node's: neither the check nor an event touches it", async () => {
    const w = world();
    await bookStay(ARGS, w.deps);
    Object.assign(w.row, { status: "cancelled", refund_plan: { total: 1 }, refund_attempt: 1, refund_outcome: { running: false, rev: "node-1", refunded_minor: MINOR } });
    byHand(w);
    const before = structuredClone(w.row);
    await event(w, "charge.refunded", { payment_intent: "pi_1" });
    for (const d of [1, 10, 60]) { w.later(d * DAY); await sweep(w); }
    assert.deepEqual(w.row, before);
    assert.equal(w.refunds.length, 1);
  });

  it("events of other bookings and other connected accounts change nothing", async () => {
    const w = world();
    await bookStay(ARGS, w.deps);
    w.row.source = "website";
    const before = structuredClone(w.row);
    for (const type of ["charge.refunded", "payment_intent.succeeded", "refund.failed", "payment_intent.payment_failed"]) assert.equal((await event(w, type, { id: "pi_1", payment_intent: "pi_1", metadata: { booking_id: w.row.id } })).status, "ignored");
    assert.deepEqual(w.row, before);
  });
});

describe("R7 the server stops anywhere, and the next one goes on without its memory", () => {
  /** Runs a step and stops the server at its nth statement or Stripe call, before or after it took effect. */
  async function stopAt(w: World, n: number, when: "before" | "after", step: () => Promise<unknown>): Promise<boolean> {
    let left = n, dead = false;
    const cut = <T>(run: () => T): T => {
      if (dead) throw new Error("stopped");
      if (--left > 0) return run();
      dead = true;
      if (when === "after") run();
      throw new Error("stopped");
    };
    w.db = (_op, run) => cut(run);
    w.net = (_u, _m, run) => cut(run);
    await quiet(() => step().catch(() => null));
    w.db = null; w.net = null;
    return dead;
  }
  const FLOWS: Record<string, { before: (w: World) => Promise<void>; step: (w: World) => Promise<unknown>; ends: string }> = {
    "a paid booking call": { before: async () => {}, step: (w) => bookStay(ARGS, w.deps), ends: "confirmed" },
    "a read that confirms": { before: async (w) => { w.pay[SPT] = "processing"; await bookStay(ARGS, w.deps); take(w.intents[0], T0 + MIN); w.later(3 * MIN); }, step: (w) => read(w), ends: "confirmed" },
    "a late read of a payment made in time": { before: async (w) => { w.pay[SPT] = "processing"; await bookStay(ARGS, w.deps); take(w.intents[0], T0 + 14 * MIN); w.later(16 * MIN); }, step: (w) => read(w), ends: "confirmed" },
    "a refund of a late payment": { before: async (w) => { w.pay[SPT] = "processing"; await bookStay(ARGS, w.deps); take(w.intents[0], T0 + 16 * MIN); w.later(18 * MIN); }, step: (w) => sweepLatePayments(w.deps), ends: "refunded" },
  };
  for (const [name, flow] of Object.entries(FLOWS)) {
    it(`${name}: stopped before and after every statement and every Stripe call`, async () => {
      let stops = 0;
      for (const when of ["before", "after"] as const) {
        for (let n = 1; n < 60; n++) {
          const w = world();
          await flow.before(w);
          const stopped = await stopAt(w, n, when, () => flow.step(w));
          if (stopped) stops++;
          for (let m = 20; m <= 120; m += 10) { w.later(m * MIN); w.expireHolds(); await sweep(w); }
          w.nodeBackup();
          sound(w);
          const paid = charged(w) === 1;
          const where = `${name}, ${when} ${n}: ${w.rows.map((r) => `${r.status}/${r.refund_outcome?.action}`)}, ${w.refunds.length} refunds`;
          if (!paid) assert.ok(!w.rows.some((r) => r.status === "confirmed"), where);
          else if (flow.ends === "refunded") assert.equal(w.refunds.length, 1, where);
          else assert.ok((w.row.status === "confirmed" && w.mails.length === 1 && !w.refunds.length) || (w.row.status !== "confirmed" && w.refunds.length === 1 && !w.mails.length), where);
          if (!stopped) break;
        }
      }
      measured(`R7 ${name}: ${stops} stops, each brought to an end by later checks`);
    });
  }
});

describe("R8 found while the six were corrected", () => {
  it("a slow payment is confirmed although the lock the booking was made under is released", async () => {
    for (const how of ["read", "check"] as const) {
      const w = world();
      w.lockKeys = true;
      w.pay[SPT] = "processing";
      await bookStay(ARGS, w.deps);
      take(w.intents[0], T0 + 4 * MIN);
      w.later(5 * MIN);
      if (how === "read") await quiet(() => read(w)); else await sweep(w);
      assert.equal(w.row.status, "confirmed", how);
      assert.equal(w.mails.length, 1);
      sound(w);
    }
  });

  it("another guest's checkout holds the dates while a late payment is read: decided when it is over", async () => {
    const w = world();
    w.pay[SPT] = "processing";
    await bookStay(ARGS, w.deps);
    take(w.intents[0], T0 + 14 * MIN);
    w.later(16 * MIN);
    const lock = await w.deps.acquireLock!(w.deps.db, PROPERTY, ARGS.checkIn, ARGS.checkOut) as { lockId: string };
    assert.equal((await quiet(() => read(w))).payment.refund_status, "being_settled");
    await w.deps.releaseLock!(w.deps.db, lock.lockId);
    w.later(26 * MIN);
    await sweep(w);
    assert.equal(w.row.status, "confirmed");
    assert.equal(w.refunds.length, 0);
  });

  it("unresolved after two lists, then Stripe reports payment: read again and paid back or booked", async () => {
    const w = world();
    w.net = () => { throw new Error("no connection"); };
    await quiet(() => bookStay(ARGS, w.deps));
    w.net = null;
    for (const m of [35, 45]) { w.later(m * MIN); w.expireHolds(); await sweep(w); }
    assert.equal(w.row.refund_outcome.reason, "no_payment_intent");
    w.intents.push({ id: "pi_late", object: "payment_intent", livemode: false, created: Math.floor(T0 / 1000) + 5, amount: MINOR, currency: "sek", application_fee_amount: null, transfer_data: null, metadata: { booking_id: w.row.id, property_id: PROPERTY, agent_checkout: "muse" } });
    take(w.intents[0], T0 + 50 * MIN);
    w.later(51 * MIN);
    assert.equal((await event(w, "payment_intent.succeeded", w.intents[0])).status, "ok");
    assert.equal(w.refunds.length, 1);
    assert.equal(w.row.refund_outcome.action, "refunded");
  });

  it("the receipt cannot be held back: not confirmed on this read, and booked on a later one", async () => {
    const w = world();
    w.pay[SPT] = "processing";
    await bookStay(ARGS, w.deps);
    take(w.intents[0], T0 + 4 * MIN);
    w.later(5 * MIN);
    w.db = (op, run) => (op.table === "booking_messages" ? { data: null, error: { message: "timeout" } } : run());
    assert.equal((await quiet(() => read(w))).status, "pending");
    w.db = null;
    w.later(16 * MIN);
    assert.equal((await quiet(() => read(w))).status, "confirmed");
    assert.equal(w.mails.length, 1);
  });

  it("api/mcp.ts and the review account ask for no receipt while it is held, and the calendar is still told", async () => {
    const { museBookingDeps } = await import("../api/mcp.js");
    const { museReviewDeps } = await import("../lib/muse-review.js");
    const env = { ...process.env };
    const real = globalThis.fetch;
    const calls: string[] = [];
    const answer = (async (u: unknown) => { calls.push(new URL(String(u)).pathname); return new Response("{}", { status: 200 }); }) as typeof fetch;
    globalThis.fetch = answer;
    try {
      Object.assign(process.env, { SUPABASE_URL: "https://node.supabase.test", SUPABASE_SERVICE_ROLE_KEY: "service", CHANNEX_PUSH_TOKEN: "push" });
      const prod = museBookingDeps();
      await prod.afterConfirmed!(PROPERTY, "b1", { receipt: false });
      assert.deepEqual(calls.splice(0), ["/functions/v1/channex-ari-push"]);
      await prod.afterConfirmed!(PROPERTY, "b1", { receipt: true });
      assert.deepEqual(calls.splice(0).sort(), ["/functions/v1/channex-ari-push", "/functions/v1/send-agent-booking-confirmation"]);
      const review = museReviewDeps({
        SUPABASE_URL: "https://prod.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "prod-service", SUPABASE_ANON_KEY: "prod-anon",
        MUSE_REVIEW_API_KEY: "k".repeat(40), MUSE_REVIEW_SUPABASE_URL: "https://review.supabase.co", MUSE_REVIEW_SUPABASE_SERVICE_ROLE_KEY: "review-service",
        MUSE_REVIEW_SUPABASE_ANON_KEY: "review-anon", STRIPE_TEST_SECRET_KEY: "sk_test_review", MUSE_REVIEW_DOMAINS: "stay-example.com",
      }, { createClient: () => ({}) as never, fetch: answer, getOffer: async () => ({ content: [] }) })!;
      await review.afterConfirmed!(PROPERTY, "b1", { receipt: false });
      assert.deepEqual(calls.splice(0), []);
      await review.afterConfirmed!(PROPERTY, "b1", { receipt: true });
      assert.deepEqual(calls.splice(0), ["/functions/v1/send-agent-booking-confirmation"]);
    } finally {
      globalThis.fetch = real;
      for (const k of ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "CHANNEX_PUSH_TOKEN"]) if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
    }
  });

  it("a late payment in another currency, or that names another booking or home, is never booked", async () => {
    const wrong: Array<[string, (pi: Row) => void]> = [
      ["currency", (pi) => { pi.currency = "eur"; }],
      ["amount", (pi) => { pi.amount = pi.amount_received = MINOR - 1; }],
      ["booking", (pi) => { pi.metadata.booking_id = "another-booking"; }],
      ["home", (pi) => { pi.metadata.property_id = "another-home"; }],
      ["money sent on", (pi) => { pi.transfer_data = { destination: "acct_other" }; }],
    ];
    for (const [what, change] of wrong) {
      const w = world();
      w.pay[SPT] = "processing";
      await bookStay(ARGS, w.deps);
      take(w.intents[0], T0 + 14 * MIN);
      change(w.intents[0]);
      w.later(16 * MIN);
      w.expireHolds();
      await sweep(w);
      await quiet(() => read(w));
      assert.equal(w.row.status, "expired", what);
      assert.equal(w.mails.length, 0, what);
    }
  });

  it("the call that booked was cut off and still holds the dates: its paid booking is confirmed under that lock", async () => {
    const w = world();
    w.lockKeys = true;
    w.pay[SPT] = "processing";
    const release = w.deps.releaseLock;
    w.deps.releaseLock = async () => {};
    await bookStay(ARGS, w.deps);
    w.deps.releaseLock = release;
    take(w.intents[0], T0 + 2 * MIN);
    w.later(3 * MIN);
    assert.equal((await quiet(() => read(w))).status, "confirmed");
  });

  it("the webhook takes the connected accounts' own signing secret, and no other", async () => {
    const { default: handler } = await import("../api/stripe-webhook.js");
    const names = ["STRIPE_WEBHOOK_SECRET", "STRIPE_CONNECT_WEBHOOK_SECRET", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"];
    const before = names.map((n) => process.env[n]);
    const post = async (secret: string) => {
      const raw = JSON.stringify({ id: "evt_1", type: "account.updated", account: ACCOUNT, livemode: false, data: { object: { id: ACCOUNT } } });
      const at = Math.floor(Date.now() / 1000);
      const req = Object.assign(Readable.from([Buffer.from(raw)]), {
        method: "POST", headers: { "stripe-signature": `t=${at},v1=${createHmac("sha256", secret).update(`${at}.${raw}`).digest("hex")}` },
      });
      let code = 0;
      const res = { status: (c: number) => { code = c; return res; }, json: () => res, setHeader: () => res };
      await quiet(() => handler(req as never, res as never));
      return code;
    };
    try {
      Object.assign(process.env, { STRIPE_WEBHOOK_SECRET: "platform", SUPABASE_URL: "https://node.supabase.test", SUPABASE_SERVICE_ROLE_KEY: "service" });
      delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
      assert.equal(await post("connect"), 400, "not set: refused");
      process.env.STRIPE_CONNECT_WEBHOOK_SECRET = "connect";
      assert.equal(await post("connect"), 200);
      assert.equal(await post("platform"), 400, "another endpoint cannot authorize a connected account");
      assert.equal(await post("someone else"), 400);
    } finally {
      names.forEach((n, i) => { if (before[i] === undefined) delete process.env[n]; else process.env[n] = before[i]; });
    }
  });
});
