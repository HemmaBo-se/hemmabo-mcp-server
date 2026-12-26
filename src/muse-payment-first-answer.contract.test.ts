/**
 * The eleventh independent review (CEO message 2026-12-26 14:18 UTC; docs/adr/0023-muse-payment-lifecycle.md, rule 15).
 *
 *  1. Stripe answered that the guest had paid. The next look failed, a later answer said that nothing had been taken,
 *     and the first answer had not been written down: the guest was charged a second time.
 *  2. After two failed reads the guest was told that nothing had been charged, without a booking number, although the
 *     payment had been made.
 *
 * The answer key is the simulated Stripe's own ledger, unfiltered: what every payment took, less what was paid back.
 * What the connector had been told is taken at the network, not from what it chose to write down. No function of lib/ is asked.
 *
 * SIMULATED: Stripe, the database and the clock (src/muse-payment-world.ts).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bookStay, settleFromEvent, sweepLatePayments } from "../lib/muse-booking.js";
import { ACCOUNT, ARGS, DAY, MIN, MINOR, SPT, T0, body, read, take, world, type Row, type World } from "./muse-payment-world.js";

console.log = console.warn = console.error = () => {};
const HOUR = 60 * MIN;
const NEW = { ...ARGS, payment_token: "spt_new", request_id: "req-new" };
const newWorld = () => { const w = world(); w.validUntil = "2027-06-01T00:00:00Z"; return w; };
const down = () => new Response("{}", { status: 500 });
const DENIES = /charged nothing|nothing was charged|not charged|did not take/i;

/** Stripe's ledger: what is held of all payments, whoever knows of it. */
const ledger = (w: World) => w.intents.reduce((n, p) => n + (p.status === "succeeded" ? p.amount : 0), 0) - w.refunds.filter((r) => r.status === "succeeded").reduce((n, r) => n + r.amount, 0);
const event = (w: World, object = structuredClone(w.intents[0])) => settleFromEvent({ type: "payment_intent.succeeded", account: ACCOUNT, livemode: false, object }, w.deps).catch(() => "again");

/** What Stripe answers later about the first payment, against the truth. */
const LIES: Record<string, (w: World) => void> = {
  "the truth": () => {},
  "canceled, nothing taken": (w) => { w.show = (pi) => (pi.id === "pi_1" ? { ...pi, status: "canceled", amount_received: 0, latest_charge: null } : pi); w.list = (k, page) => ({ ...page, data: k === "payment_intents" ? page.data.map((p: Row) => (p.id === "pi_1" ? { ...p, status: "canceled", amount_received: 0, latest_charge: null } : p)) : [] }); },
  "declined, nothing taken": (w) => { w.show = (pi) => (pi.id === "pi_1" ? { ...pi, status: "requires_payment_method", amount_received: 0, latest_charge: null } : pi); w.list = (_k, page) => ({ ...page, data: [] }); },
  "every list is empty, and the payment is not found": (w) => { w.list = (_k, page) => ({ ...page, data: [] }); const net = w.net; w.net = (url, m, run) => (m === "GET" && url.includes("/payment_intents/pi_1") ? new Response("{}", { status: 404 }) : net ? net(url, m, run) : run()); },
};
const truth = (w: World) => { w.show = (pi) => pi; w.list = (_k, page) => page; w.net = null; w.db = null; };

/** 26 hours in which Stripe goes on with it, a new attempt, 60 hours in which all works. */
async function later(w: World, lie: (w: World) => void, again?: () => Promise<unknown>): Promise<void> {
  truth(w); lie(w);
  for (const step of [10, 10, 10, 60, 25 * 60]) {
    w.clock += step * MIN; w.expireHolds(); await sweepLatePayments(w.deps);
    // An event that was answered with an error is sent again by Stripe, for days (docs.stripe.com/webhooks).
    if (again && (await again()) !== "again") again = undefined;
  }
  await bookStay(NEW, w.deps);
  truth(w);
  for (let n = 0; n < 60; n++) { w.clock += HOUR; w.expireHolds(); await sweepLatePayments(w.deps); }
}

describe("the review's own two cases", () => {
  for (const lie of Object.keys(LIES).slice(1)) it(`1. paid, the refunds cannot be read, and then: ${lie}. Never two charges`, async () => {
    const w = newWorld();
    w.net = (url, m, run) => { if (!url.includes("/v1/refunds?")) return run(); LIES[lie](w); return down(); };
    await bookStay(ARGS, w.deps);
    await later(w, LIES[lie]);
    assert.equal(ledger(w) <= MINOR, true, `Stripe holds ${ledger(w)} after 60 hours, for one stay of ${MINOR}`);
  });
  it("2. paid, and then two reads fail: the guest is not told that nothing was charged, and gets the booking's number", async () => {
    const w = newWorld();
    let paid = false;
    w.net = (url, m, run) => { if (url.includes("/v1/refunds?")) return down(); const a = run(); if (m === "POST") paid = true; return a; };
    w.db = (op, run) => (paid && op.table === "bookings" && op.kind === "select" ? { data: null, error: { code: "unavailable" } } : run());
    const a = body(await bookStay(ARGS, w.deps));
    assert.equal(ledger(w), MINOR);
    assert.doesNotMatch(JSON.stringify(a), DENIES);
    assert.deepEqual([a.error, a.booking_id, a.guest_token], ["payment_outcome_unknown", w.row.id, w.row.guest_token]);
  });
  it("2. the same call again, and nothing can be read: it says that an earlier call can have been charged", async () => {
    const w = newWorld();
    await bookStay(ARGS, w.deps);
    w.db = (op, run) => (op.table === "bookings" && op.kind === "select" ? { data: null, error: { code: "unavailable" } } : run());
    const a = body(await bookStay(ARGS, w.deps));
    assert.equal(a.error, "booking_unreadable");
    assert.match(a.message, /earlier call .*can have been charged/i);
  });
});

// ── Everything that can go wrong, at every step after the money was taken ─────

const processing = async (w: World, paid: number, now: number) => { w.pay[SPT] = "processing"; await bookStay(ARGS, w.deps); take(w.intents[0], T0 + paid * MIN); w.later(now * MIN); };
type Net = World & { deaf?: () => void };
type Way = { before?: (w: World) => Promise<void>; shape?: (w: Net) => void; call: (w: World) => Promise<unknown>; books?: boolean };
const WAYS: Record<string, Way> = {
  "the first call": { call: async (w) => body(await bookStay(ARGS, w.deps)), books: true },
  "the first call, whose first answer was lost": { shape: (w) => { let lost = false; const net = w.net!; w.net = async (url, m, run) => { const a = await net(url, m, run); if (m === "POST" && !lost) { lost = true; w.deaf?.(); throw new Error("timeout"); } return a; }; }, call: async (w) => body(await bookStay(ARGS, w.deps)), books: true },
  "the first call, answered without the charge": { shape: (w) => { const net = w.net!; w.net = async (url, m, run) => { const a = await net(url, m, run); return m === "POST" && url.endsWith("/payment_intents") ? Response.json({ ...(await a.json() as Row), latest_charge: "ch_pi_1" }) : a; }; }, call: async (w) => body(await bookStay(ARGS, w.deps)), books: true },
  "the first call, and the dates are taken": { shape: (w) => { w.datesTaken = true; }, call: async (w) => body(await bookStay(ARGS, w.deps)), books: true },
  "the same call again": { before: (w) => processing(w, 1, 1), call: async (w) => body(await bookStay(ARGS, w.deps)) },
  "the guest asks": { before: (w) => processing(w, 1, 1), call: read },
  "Stripe's event": { before: (w) => processing(w, 1, 1), call: event },
  "the scheduled check": { before: (w) => processing(w, 1, 4), call: (w) => sweepLatePayments(w.deps) },
  "paid after the hold, and the guest asks": { before: async (w) => { await processing(w, 20, 21); w.expireHolds(); }, call: read },
  "paid after the hold, and the check": { before: async (w) => { await processing(w, 20, 21); w.expireHolds(); }, call: (w) => sweepLatePayments(w.deps) },
};
const FAULTS = ["the database cannot read", "it cannot write", "it writes and the answer is lost", "Stripe is down", "nothing answers", "Stripe's story changes", "the process stops"] as const;
const LONG = [1, 2, Infinity];

describe("the money has been taken: whatever fails at whatever step, for one, two or all of the steps that are left", () => {
  let ran = 0;
  const unkept: Record<string, number> = {};
  for (const [way, { before, shape, call, books }] of Object.entries(WAYS)) for (const [lie, lies] of Object.entries(LIES)) it(`${way}; later: ${lie}`, async (t) => {
    const failures: string[] = [];
    let mine = 0;
    for (const fault of FAULTS) for (const long of fault === "the process stops" || fault === "Stripe's story changes" ? [Infinity] : LONG) for (let n = 0; ; n++) {
      const w = newWorld();
      await before?.(w);
      // What the connector has been told at the network, and whether anything could be written after it.
      let step = -1, told = false, dead = false, lying = false;
      const on = () => step >= n && step < n + long;
      /** One step: the statement or the call that comes next. It counts from the moment the money is at Stripe. */
      const next = () => { if (dead) throw new Error("stopped"); if (ledger(w) > 0) step++; if (on() && fault === "the process stops") { dead = true; throw new Error("stopped"); } if (on() && fault === "Stripe's story changes" && !lying) { lying = true; lies(w); } };
      const failing = (...of: Array<(typeof FAULTS)[number]>) => on() && (of.includes(fault) || fault === "nothing answers");
      w.db = (op, run) => {
        next();
        if (op.table !== "bookings") return run();
        if (op.kind === "select" ? failing("the database cannot read") : failing("it cannot write")) return { data: null, error: { code: "unavailable" } };
        if (op.kind !== "select" && failing("it writes and the answer is lost")) { run(); return { data: null, error: { code: "08006" } }; }
        return run();
      };
      const net = async (_url: string, _m: string, run: () => Response) => {
        next();
        if (failing("Stripe is down")) return down();
        const a = run();
        const b = JSON.stringify(await a.clone().json());
        if (/"status":"succeeded","livemode"/.test(b) || /"amount_received":[1-9]/.test(b)) told = true;
        return a;
      };
      w.net = net;
      // An answer that was lost on its way told nobody.
      (w as Net).deaf = () => { told = false; };
      shape?.(w);
      let a: Row | null = null;
      const sent = structuredClone(w.intents[0]);
      if (way === "Stripe's event") told = true;
      try { a = (await call(w)) as Row; } catch { /* the process stopped */ }
      if (step < n) break;
      ran++; mine++;
      const why = `${fault}, step ${n}, for ${long}`;
      const bad = (what: string) => failures.push(`${what}: ${why}`);
      const answer = JSON.stringify(a);
      if (a && books) {
        if (ledger(w) > 0 && DENIES.test(answer) && told) bad(`told «${a.message}»`);
        if (told && (!a.booking_id || !a.guest_token)) bad("no booking number");
      } else if (a && ledger(w) > 0 && /nothing was charged|did not take/i.test(answer)) bad(`told «${a.message}»`);
      const stored = w.row.payment_route != null || typeof w.row.refund_outcome?.money_seen_at === "string";
      w.datesTaken = false;
      const kept = told && (stored || !(dead || (long === Infinity && ["it cannot write", "nothing answers"].includes(fault))));
      await later(w, lies, way === "Stripe's event" && (dead || String(a) === "again") ? () => event(w, sent) : undefined);
      const holds = ledger(w);
      // Left out, and counted: nobody was told, or the process or the database was gone before it could be written down.
      if (holds > MINOR && !kept && lie !== "the truth") { const k = !told ? "no answer with the money ever came" : dead ? "the process stopped before the next statement" : "the database took no write"; unkept[k] = (unkept[k] ?? 0) + 1; continue; }
      if (holds > MINOR) bad(`Stripe holds ${holds}`);
      const live = w.rows.filter((r) => r.status === "confirmed").length;
      if (live > 1) bad(`${live} bookings`);
      const open = w.rows.filter((r) => r.status !== "confirmed" && w.intents.some((p) => p.metadata.booking_id === r.id && p.status === "succeeded" && !w.refunds.some((x) => x.payment_intent === p.id && x.status === "succeeded")));
      if (kept && open.some((r) => r.refund_outcome?.needs_attention !== true)) bad(`paid, not booked, not paid back, and nobody is told (${open[0].refund_outcome?.action})`);
    }
    t.diagnostic(`${mine} cases`);
    assert.equal(failures.length, 0, `${failures.length} of ${mine}: ${failures.slice(0, 4).join(" | ")}`);
  });
  it("says how many were run and left out", (t) => {
    t.diagnostic(`${ran} cases. Stripe holds two payments, after it had denied the first one, in ${Object.values(unkept).reduce((x, y) => x + y, 0)}: ${JSON.stringify(unkept)}`);
    // The process can only stop unheard in the one step between Stripe's answer and the statement that writes it down.
    assert.ok(ran > 1000);
  });
});
