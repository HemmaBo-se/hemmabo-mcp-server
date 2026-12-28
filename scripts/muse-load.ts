/**
 * How long the check of Muse's payments takes when many bookings wait (docs/adr/0023-muse-payment-lifecycle.md,
 * "How long the check takes"). SIMULATED: Stripe, the database and the clock are those of
 * src/muse-payment-world.ts; the check is the real one. No network, no keys.
 *
 *   npx tsx scripts/muse-load.ts [--root <another working copy>] [--ended 499] [--confirmed 499] [--signed-deliveries]
 *
 * The same load as the third review's test: a call to Stripe takes 50 to 350 ms, a run every ten minutes, every
 * fourth run is cut off after twelve calls. Three of the ended bookings are paid and owed back.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

type Row = Record<string, any>;
const arg = (name: string, or: string) => { const i = process.argv.indexOf(name); return i < 0 ? or : process.argv[i + 1]; };
const root = path.resolve(arg("--root", "."));
const ENDED = Number(arg("--ended", "499")), CONFIRMED = Number(arg("--confirmed", "499"));
const load = (file: string) => import(pathToFileURL(path.join(root, file)).href);
const [W, B] = await Promise.all([load("src/muse-payment-world.ts"), load("lib/muse-booking.ts")]);
const { ACCOUNT, DAY, MIN, MINOR, PROPERTY, T0, TOTAL, take } = W;
const HOUR = 60 * MIN;
const say = console.log;
console.log = console.warn = console.error = () => {};

const w = W.world();
function crowd(name: string, n: number, over: (i: number) => { status: string; pi: string; at: number; outcome?: Row }) {
  for (let i = 0; i < n; i++) {
    const o = over(i), id = `${name}-${String(i).padStart(5, "0")}`, booked = o.status === "confirmed";
    const pi: Row = { id: `pi_${id}`, status: o.pi, livemode: false, created: Math.floor(o.at / 1000), amount: MINOR, amount_received: 0, currency: "sek", application_fee_amount: null, transfer_data: null,
      metadata: { booking_id: id, property_id: PROPERTY, agent_checkout: "muse" }, latest_charge: null };
    if (o.pi === "succeeded") take(pi, o.at + (booked ? 0 : HOUR));
    w.intents.push(pi);
    w.rows.push({ id, property_id: PROPERTY, source: "muse", status: o.status, created_at: new Date(o.at).toISOString(), expires_at: booked ? null : new Date(o.at + 15 * MIN).toISOString(), total_price: TOTAL, currency: "SEK",
      guest_email: `${id}@example.test`, check_in_date: "2027-02-01", check_out_date: "2027-02-02", payment_route: booked ? "direct_charge" : null, payment_origin_source: booked ? "agent_checkout" : null,
      payment_account_id: booked ? ACCOUNT : null, refund_outcome: o.outcome ?? null, stripe_payment_intent_id: pi.id });
  }
}
const owed = new Set([0, Math.floor(ENDED / 2), ENDED - 1]);
crowd("ended", ENDED, (i) => ({ status: "expired", pi: owed.has(i) ? "succeeded" : "processing", at: T0 - DAY + i * 1000 }));
crowd("conf", CONFIRMED, (i) => {
  const at = T0 - HOUR + i;
  return { status: "confirmed", pi: "succeeded", at, outcome: { kind: "muse_late_payment", action: "confirmed", settled: false, needs_attention: false, next_check_at: new Date(at + 10 * MIN).toISOString(), rev: "r1", at: new Date(at).toISOString() } };
});


// Independent delivery experiment. The same three late payments are reported
// immediately. No scheduled sweep runs here. All provider reads are simulated.
if (process.argv.includes("--signed-deliveries")) {
  const { default: assert } = await import("node:assert/strict");
  const { mock } = await import("node:test");
  const { ENV, network, post } = await load("src/muse-payment-http.ts");
  Object.assign(process.env, ENV);
  mock.timers.enable({ apis: ["Date"], now: w.clock });
  globalThis.fetch = network(w);
  // The HTTP receiver expects Stripe-shaped intent IDs and object types.
  for (const [i, pi] of w.intents.entries()) {
    pi.object = "payment_intent";
    pi.id = pi.id.replace("-", "");
    w.rows[i].stripe_payment_intent_id = pi.id;
    if (pi.latest_charge) {
      pi.latest_charge.payment_intent = pi.id;
      pi.latest_charge.id = "ch_" + pi.id;
    }
  }
  let seed = ENDED;
  w.net = (_url: string, _method: string, go: () => Response) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    w.clock += 50 + 300 * seed / 2147483648;
    mock.timers.setTime(w.clock);
    return go();
  };
  const events = [...owed].map(i => {
    const pi = w.intents[i];
    return { id: "evt_" + pi.id, object: "event", created: Math.floor(pi.paid_at / 1000),
      type: "payment_intent.succeeded", account: ACCOUNT, livemode: false, data: { object: structuredClone(pi) } };
  });
  assert.equal(owed.size, 3);
  for (let round = 1; round <= 3; round++) {
    for (const e of events) {
      const result = await post(e);
      assert.deepEqual([result.status, result.body.status], [200, "ok"]);
    }
    assert.equal(w.refunds.length, owed.size);
    assert.equal(new Set(w.refunds.map((r: Row) => r.payment_intent)).size, owed.size);
    assert.ok([...owed].every(i => w.rows[i].refund_outcome?.action === "refunded"));
    assert.equal(w.mails.length, 0);
    say(JSON.stringify({ bookings: w.rows.length, deliveries: round * events.length, refunds: w.refunds.length,
      simulated_seconds: (w.clock - T0) / 1000, provider_calls: w.sent.length }));
  }
  mock.timers.reset();
} else {
  await runSweep();
}

async function runSweep() {
  /**
   * When each booking's payment was first asked for, when Stripe first showed it, and when the booking was finished:
   * paid back, or its confirmation checked. A payment that Stripe still processes has nothing to finish: it stays.
   */
  const asked = new Map<string, number>(), shown = new Map<string, number>(), finished = new Map<string, number>();
  const toFinish = CONFIRMED + owed.size;
  const bookingOf = (url: string) => /payment_intents\/pi_([a-z]+-\d+)/.exec(decodeURIComponent(url))?.[1];
  let run = 0, calls = 0, seed = ENDED, paidBackAt = 0;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const realNow = Date.now;
  Date.now = () => w.clock;
  for (; run < 2000 && (shown.size < w.rows.length || finished.size < toFinish); run++) {
    w.clock = T0 + run * 10 * MIN;
    let left = run % 4 === 3 ? 12 : Infinity;
    w.net = (url: string, _m: string, go: () => Response) => { w.clock += 50 + random() * 300; if (left-- <= 0) throw new Error("the function was stopped"); const id = bookingOf(url); if (id && !shown.has(id)) shown.set(id, w.clock); return go(); };
    await B.sweepLatePayments(w.deps, undefined, "test");
    for (const s of w.sent.splice(0)) { calls++; const id = /pi_([a-z]+-\d+)/.exec(decodeURIComponent(s.url))?.[1]; if (id && !asked.has(id)) asked.set(id, w.clock); }
    for (const r of w.rows) if (!finished.has(r.id) && Date.parse(r.refund_outcome?.at) >= T0 && ["refunded", "confirmed_checked"].includes(r.refund_outcome.action)) finished.set(r.id, w.clock);
    if (!paidBackAt && w.refunds.length === owed.size) paidBackAt = w.clock;
  }
  Date.now = realNow;
  const hours = (m: Map<string, number>) => ((Math.max(...m.values()) - T0) / HOUR).toFixed(1);
  say(JSON.stringify({
    root, ended: ENDED, confirmed: CONFIRMED, runs: run,
    last_first_look_h: hours(asked), last_first_answer_h: hours(shown), last_finished_h: hours(finished), all_owed_paid_back_h: ((paidBackAt - T0) / HOUR).toFixed(1),
    stripe_calls: calls, never_looked_at: w.rows.length - asked.size, not_finished: toFinish - finished.size, still_processing_at_stripe: ENDED - owed.size,
    refunds: w.refunds.length, for_a_person: w.rows.filter((r: Row) => r.refund_outcome?.needs_attention === true).length,
  }));
}
