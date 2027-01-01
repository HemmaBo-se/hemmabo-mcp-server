/**
 * The tenth independent review (CEO message 2026-12-26 12:53 UTC; docs/adr/0023-muse-payment-lifecycle.md, rule 14).
 *
 * The finding: a payment is being confirmed, a refund of it is written down by somebody else, and the older
 * confirmation writes over it: a confirmed booking whose payment has been paid back. No odd answer from Stripe is needed.
 *
 * The review's own 24 + 8 cases are in the joint test of hemmabo-smart-stays. Here a machine puts the refund, the
 * second look, the cancellation or the taken dates before every single statement and every call to Stripe of every
 * way a booking is confirmed. The answer key is what the simulated database held at the very moment it stored
 * "confirmed", and what the simulated Stripe holds: no function of lib/ is asked.
 *
 * SIMULATED: Stripe, the database and the clock (src/muse-payment-world.ts).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bookStay, settleFromEvent, sweepLatePayments } from "../lib/muse-booking.js";
import { ACCOUNT, ARGS, DAY, MIN, MINOR, SPT, T0, body, read, take, world, type Op, type Row, type World } from "./muse-payment-world.js";

console.log = console.warn = console.error = () => {};
const GONE = ["failed", "canceled"];
const live = (w: World) => w.refunds.filter((r) => !GONE.includes(r.status));
const sum = (rs: Row[]) => rs.reduce((n, r) => n + r.amount, 0);
const asked = (w: World) => w.sent.filter((s) => s.url.endsWith("/v1/refunds")).length;
/** An event that throws is one that Stripe sends again. */
const event = (w: World) => settleFromEvent({ type: "refund.updated", account: ACCOUNT, livemode: false, object: { id: "re", payment_intent: w.intents[0].id } }, w.deps).catch(() => "again");
const confirming = (op: Op) => op.kind === "update" && op.table === "bookings" && op.payload?.status === "confirmed";
const hostRefunds = (w: World, over: Row) => { w.refunds.push({ id: `re_h${w.refunds.length + 1}`, payment_intent: w.intents[0].id, amount: MINOR, status: "succeeded", ...over }); };

/** What was wrong with a "confirmed" at the moment the database stored it. Never forgiven, also when it is corrected later. */
function watch(w: World): { wrong: string[]; stored: number } {
  const seen = { wrong: [] as string[], stored: 0 };
  const before = w.db;
  w.db = (op, run) => {
    const was = structuredClone(w.row);
    const a = before ? before(op, run) : run();
    if (confirming(op) && String(w.row.status) === "confirmed" && was.payment_route == null) {
      seen.stored++;
      const known = (was.refund_outcome?.refunds ?? []).filter((r: Row) => live(w).some((x) => x.id === r.id));
      if (known.length) seen.wrong.push(`confirmed over ${known.map((r: Row) => `${r.id} ${r.status}`).join(", ")}`);
      if (was.refund_outcome?.running || was.status === "cancelled") seen.wrong.push("confirmed over a cancellation");
      const kept = JSON.stringify(w.row.refund_outcome);
      for (const r of was.refund_outcome?.refunds ?? []) if (!kept.includes(r.id)) seen.wrong.push(`${r.id} was forgotten`);
    }
    return a;
  };
  return seen;
}
/** Runs `act` once, before step n of what is going on: a statement, a call to Stripe, or Stripe's answer on its way back. */
function at(w: World, n: number, act: () => Promise<unknown>): { steps: () => number; done: () => boolean } {
  let step = 0, inside = false, done = false;
  const here = async () => {
    if (inside || step++ !== n) return;
    inside = done = true;
    await act();
    inside = false;
  };
  w.pause = here;
  w.net = async (_url, _method, run) => { await here(); const a = run(); await here(); return a; };
  return { steps: () => step, done: () => done };
}
/** The day after, as the jobs run when nobody asks. */
async function aDay(w: World) {
  w.pause = null; w.net = null;
  // Every ten minutes while the hold can last, and then every hour.
  for (let n = 0; n < 30; n++) { w.clock += (n < 6 ? 10 : 60) * MIN; w.expireHolds(); await sweepLatePayments(w.deps); }
}

// ── The dimensions ───────────────────────────────────────────────────────────

/** Every way in which a booking is confirmed. */
const processing = async (w: World, paid: number, now: number) => { w.pay[SPT] = "processing"; await bookStay(ARGS, w.deps); take(w.intents[0], T0 + paid * MIN); w.later(now * MIN); };
const WAYS: Record<string, { before: (w: World) => Promise<void>; call: (w: World) => Promise<unknown> }> = {
  "the first call": { before: async () => {}, call: async (w) => body(await bookStay(ARGS, w.deps)) },
  "the same call again": { before: (w) => processing(w, 1, 1), call: async (w) => body(await bookStay(ARGS, w.deps)) },
  "the guest asks": { before: (w) => processing(w, 1, 1), call: read },
  "Stripe's event": { before: (w) => processing(w, 1, 1), call: event },
  "the scheduled check": { before: (w) => processing(w, 1, 4), call: (w) => sweepLatePayments(w.deps) },
  "late: paid in time, read after the hold": { before: async (w) => { await processing(w, 14, 21); w.expireHolds(); }, call: event },
};
const LOOKS: Record<string, (w: World) => Promise<unknown>> = {
  "the guest looks": (w) => read(w),
  "Stripe tells": (w) => event(w),
  "the check runs": (w) => sweepLatePayments(w.deps),
  "two events at once": (w) => Promise.all([event(w), event(w)]),
};
const REFUNDS: Record<string, Row | null> = {
  "none": null, "failed": { status: "failed" }, "canceled": { status: "canceled" },
  "succeeded": {}, "10 of 4 900": { amount: 1000 }, "pending": { status: "pending" }, "requires_action": { status: "requires_action" },
};
const LAST = 40;

describe("whatever is learnt while a booking is being confirmed, at every step of every way", () => {
  for (const [way, { before, call }] of Object.entries(WAYS)) for (const [refund, over] of Object.entries(REFUNDS)) it(`${way}; refund: ${refund}`, async () => {
    const good = !over || GONE.includes(over.status);
    const failures: string[] = [];
    let ran = 0;
    for (const [look, looks] of Object.entries(LOOKS)) for (let n = 0; n < LAST; n++) {
      const w = world();
      await before(w);
      const seen = watch(w);
      const step = at(w, n, async () => {
        // Before Stripe has been asked there is no payment to refund.
        if (!w.intents.length) return;
        if (over) hostRefunds(w, over);
        await looks(w);
      });
      const a = (await call(w)) as Row;
      if (!step.done()) break;
      if (!w.refunds.length && over) continue;
      ran++;
      const why = `step ${n}, ${look}`;
      const bad = (what: string) => failures.push(`${why}: ${what}`);
      const back = sum(w.refunds.filter((r) => r.status === "succeeded"));
      if (a?.status === "confirmed" && w.row.status !== "confirmed") bad("told confirmed");
      if (a?.payment?.refunded_in_full === true && back !== MINOR) bad("told that all is paid back");
      const wasConfirmed = w.row.status === "confirmed";
      await aDay(w);
      for (const x of seen.wrong) bad(x);
      if (seen.stored > 1) bad("confirmed twice");
      if (w.creates.length !== 1) bad("charged twice");
      if (sum(live(w)) > MINOR) bad("paid back more than was paid");
      if (good) {
        // Once the hold has ended, a refund that somebody has tried to make leaves the booking to a person (ADR 0023, refund_incomplete).
        const persons = way.startsWith("late") && over && w.row.refund_outcome.action === "refund_incomplete" && w.row.refund_outcome.needs_attention === true;
        if (w.row.status !== "confirmed" && !persons) bad(`a good payment lost its booking: ${w.row.status}`);
        if (asked(w)) bad("a good payment was paid back");
      } else {
        if (asked(w)) bad("a refund was asked for on top of the host's");
        if (!wasConfirmed && w.row.status === "confirmed") bad("confirmed afterwards");
        if (!JSON.stringify(w.row.refund_outcome).includes("re_h1")) bad("the refund is not written down");
        if (w.row.status !== "confirmed" && w.mails.length) bad("a receipt for no booking");
      }
    }
    assert.ok(ran >= 20, `only ${ran} cases ran`);
    assert.deepEqual(failures.slice(0, 5), [], `${failures.length} of ${ran}`);
  });

  for (const [way, { before, call }] of Object.entries(WAYS)) it(`${way}; the booking is cancelled, or the dates are taken, at every step`, async () => {
    const failures: string[] = [];
    let ran = 0;
    for (const what of ["cancelled", "taken"]) for (let n = 0; n < LAST; n++) {
      const w = world();
      await before(w);
      const seen = watch(w);
      let was = "";
      const step = at(w, n, async () => {
        if (!w.row) return;
        was = w.row.status;
        if (what === "taken") w.datesTaken = true;
        else Object.assign(w.row, was === "confirmed" ? { status: "cancelled", refund_outcome: { running: true } } : { status: "cancelled" });
      });
      const a = (await call(w)) as Row;
      if (!step.done()) break;
      if (!was) continue;
      ran++;
      const bad = (x: string) => failures.push(`step ${n}, ${what} while ${was}: ${x}`);
      if (a?.status === "confirmed" && w.row.status !== "confirmed") bad("told confirmed");
      await aDay(w);
      for (const x of seen.wrong) bad(x);
      if (was !== "confirmed" && w.row.status === "confirmed") bad("confirmed all the same");
      if (w.creates.length > 1 || asked(w) > 1 || sum(live(w)) > MINOR) bad("money moved twice");
      if (w.intents[0]?.status === "succeeded" && was !== "confirmed" && sum(live(w)) !== MINOR) bad("the money is not on its way back");
      if (was === "confirmed" && asked(w)) bad("the node's own refund was made here too");
    }
    assert.ok(ran >= 5, `only ${ran} cases ran`);
    assert.deepEqual(failures.slice(0, 5), [], `${failures.length} of ${ran}`);
  });
});

describe("the statement that confirms", () => {
  /** Stopped at the statement: `then` happens, and the statement goes on. */
  async function stoppedAt(w: World, then: () => Promise<unknown> | void, call: (w: World) => Promise<unknown> = read) {
    let first = true;
    w.pause = async (op) => { if (first && confirming(op)) { first = false; await then(); } };
    const a = (await call(w)) as Row;
    assert.equal(first, false, "the statement was reached");
    return a;
  }
  const RECORDS: Record<string, unknown> = {
    "no record": null,
    "a record with a version": { kind: "muse_late_payment", action: "waiting", rev: "r1" },
    "an older record without a version": { kind: "muse_late_payment", action: "waiting" },
  };
  for (const [name, record] of Object.entries(RECORDS)) {
    it(`${name}, and nobody writes: confirmed`, async () => {
      const w = world();
      await processing(w, 1, 1);
      w.row.refund_outcome = structuredClone(record);
      assert.equal((await read(w)).status, "confirmed");
    });
    it(`${name}, and a refund is written down: not confirmed`, async () => {
      const w = world();
      await processing(w, 1, 1);
      w.row.refund_outcome = structuredClone(record);
      const seen = watch(w);
      const a = await stoppedAt(w, async () => { hostRefunds(w, {}); await event(w); });
      assert.deepEqual([a.status, w.row.status, a.payment.refunded_in_full, seen.wrong], ["pending", "pending", true, []]);
    });
  }

  for (const lost of ["before it is written", "after it is written"]) for (const way of ["the first call", "the guest asks"]) it(`${way}: the database's answer is lost ${lost}, and a refund came first`, async () => {
    const w = world();
    await WAYS[way].before(w);
    let failed = false;
    w.db = (op, run) => {
      if (!confirming(op) || failed) return run();
      failed = true;
      if (lost.startsWith("after")) run();
      return { data: null, error: { code: "08006" } };
    };
    const seen = watch(w);
    await stoppedAt(w, async () => { hostRefunds(w, {}); await event(w); }, WAYS[way].call);
    await aDay(w);
    assert.deepEqual([seen.wrong, seen.stored, w.row.status === "confirmed", asked(w), w.mails.length], [[], 0, false, 0, 0]);
  });

  it("the process stops at the statement, and a refund is made before it starts again", async () => {
    for (const way of Object.values(WAYS)) {
      const w = world();
      await way.before(w);
      const seen = watch(w);
      let stopped = false;
      w.pause = (op) => { if (!stopped && confirming(op)) { stopped = true; throw new Error("stopped"); } };
      await way.call(w).catch(() => null);
      assert.ok(stopped);
      hostRefunds(w, {});
      await aDay(w);
      assert.deepEqual([seen.stored, w.row.status === "confirmed", asked(w), w.creates.length], [0, false, 0, 1]);
    }
  });

  for (const [then, status] of [["failed", "confirmed"], ["canceled", "confirmed"], ["succeeded", "ended"]]) it(`a refund that waits when the booking would be confirmed, and then is ${then}: ${status}`, async () => {
    const w = world();
    await processing(w, 1, 1);
    const seen = watch(w);
    await stoppedAt(w, async () => { hostRefunds(w, { status: "pending" }); await event(w); });
    assert.equal(String(w.row.status), "pending");
    w.refunds[0].status = then;
    w.later(5 * MIN);
    await event(w);
    await aDay(w);
    assert.deepEqual([seen.wrong, w.row.status === "confirmed", asked(w)], [[], status === "confirmed", 0]);
    // Its history goes with the booking.
    assert.deepEqual(w.row.refund_outcome.refunds.map((r: Row) => [r.id, r.status]), [["re_h1", then]]);
  });

  for (const callers of [2, 10, 100]) it(`${callers} confirm at once, in changing order, and a refund is made in the middle`, async () => {
    for (let seed = 1; seed <= 8; seed++) {
      const w = world();
      await processing(w, 1, 1);
      const seen = watch(w);
      let x = seed, steps = 0;
      w.pause = async () => {
        if (++steps === seed * callers) hostRefunds(w, { status: seed % 2 ? "succeeded" : "pending" });
        x = (x * 48271) % 2147483647;
        for (let n = x % 5; n > 0; n--) await Promise.resolve();
      };
      await Promise.all(Array.from({ length: callers }, (_, i) => (i % 3 ? read(w) : event(w))));
      await aDay(w);
      assert.deepEqual([seen.wrong, seen.stored <= 1, asked(w), w.creates.length], [[], true, 0, 1], `seed ${seed}`);
    }
  });

  it("the wrong amount is ended and paid back as before, also when somebody else has written that it was paid", async () => {
    const w = world();
    w.shape = (pi) => { pi.amount = pi.amount_received = pi.latest_charge.amount = pi.latest_charge.amount_captured = MINOR - 100; };
    let first = true;
    w.net = async (url, method, run) => { const a = run(); if (first && method === "POST" && url.endsWith("/v1/payment_intents")) { first = false; await event(w); } return a; };
    await bookStay(ARGS, w.deps);
    w.later(DAY);
    await aDay(w);
    assert.deepEqual([w.row.status, asked(w), sum(live(w))], ["cancelled", 1, MINOR - 100]);
  });
});
