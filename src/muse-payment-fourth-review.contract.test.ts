import { approveRebooking } from "./muse-rebook-fixture.js";
/**
 * The findings of the fourth independent review of Muse's payments (CEO's order 2026-12-25 19:08 UTC,
 * docs/adr/0023-muse-payment-lifecycle.md). Each test was run on b660a0f before the code was changed.
 *
 * SIMULATED: Stripe, the database and the node's receipt function are in-memory stand-ins
 * (muse-payment-world.ts), and the clock is the test's own. The faulty answers from Stripe are made up on
 * purpose; nothing here says that Stripe has given them.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { bookStay, sweepLatePayments } from "../lib/muse-booking.js";
import { ACCOUNT, ARGS, DAY, MIN, MINOR, PROPERTY, T0, body, charged, paidButEnded, read, take, world, type Row, type World } from "./muse-payment-world.js";

const HOUR = 60 * MIN;
const AGAIN = { ...ARGS, payment_token: "spt_two", request_id: "req-2" };
const OTHER = "0b6a1c1e-1111-4222-8333-444455556666";

async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const { error, warn } = console;
  console.error = console.warn = () => {};
  try { return await fn(); } finally { console.error = error; console.warn = warn; }
}
const sweep = (w: World, ms?: number) => quiet(() => sweepLatePayments(w.deps, ms));
const again = async (w: World, args: typeof ARGS = AGAIN) => body(await quiet(() => bookStay(args, w.deps)));
/** The payment is taken at Stripe while every answer to us is lost. */
async function lostCharge(w: World) {
  w.net = (url, method, run) => { if (method === "POST" && url.endsWith("/payment_intents")) run(); throw new Error("lost"); };
  assert.equal((await again(w, ARGS)).error, "payment_outcome_unknown");
  w.net = null;
  assert.equal(charged(w), 1);
}
/** Changes each payment in Stripe's list. The payment itself, read by its id, stays right. */
const inList = (w: World, change: (pi: Row) => void) => {
  w.list = (kind, page) => { if (kind === "payment_intents") page.data.forEach(change); return page; };
};
async function twoLooks(w: World) {
  for (const m of [35, 45, 60]) { w.later(m * MIN); w.expireHolds(); await sweep(w); }
}

describe("S1 a payment in Stripe's list that cannot be identified", () => {
  const blurred: Array<[string, (pi: Row) => void]> = [
    ["no metadata", (pi) => { delete pi.metadata; }],
    ["metadata null", (pi) => { pi.metadata = null; }],
    ["metadata empty", (pi) => { pi.metadata = {}; }],
    ["no booking_id", (pi) => { delete pi.metadata.booking_id; }],
    ["booking_id empty", (pi) => { pi.metadata.booking_id = ""; }],
    ["booking_id not a string", (pi) => { pi.metadata.booking_id = 7; }],
    ["booking_id cut short", (pi) => { pi.metadata.booking_id = pi.metadata.booking_id.slice(0, 8); }],
    ["ours, with an id that is not a payment's", (pi) => { pi.id = "x_1"; }],
    ["no metadata and no amount", (pi) => { delete pi.metadata; delete pi.amount; }],
    ["no metadata and no currency", (pi) => { delete pi.metadata; delete pi.currency; }],
    ["ours by its other marks, no booking_id, another amount", (pi) => { delete pi.metadata.booking_id; pi.amount = 5; }],
  ];
  for (const [what, change] of blurred) {
    it(`${what}: no second charge, and it is settled when the list is right`, async () => {
      const w = world();
      await lostCharge(w);
      inList(w, change);
      await twoLooks(w);
      assert.notEqual(w.row.refund_outcome?.action, "none");
      assert.equal((await again(w)).error, "earlier_payment_unsettled");
      assert.equal(charged(w), 1);
      // A day later a person is shown it, and the guest is still not charged again.
      w.later(25 * HOUR);
      await sweep(w);
      w.later(26 * HOUR);
      await sweep(w);
      assert.equal(w.row.refund_outcome.needs_attention, true);
      assert.equal((await again(w, { ...ARGS, payment_token: "spt_three", request_id: "req-3" })).error, "earlier_payment_unsettled");
      assert.equal(charged(w), 1);
      w.list = (_k, page) => page;
      w.later(28 * HOUR);
      await sweep(w);
      const paidFor = w.row.status === "confirmed" ? w.refunds.length === 0 : w.refunds.length === 1;
      assert.ok(paidFor, "booked, or paid back once");
    });
  }

  it("other sales are not mistaken for this attempt and cannot release an unknown payment", async () => {
    const w = world();
    w.net = () => { throw new Error("no connection"); };
    await again(w, ARGS);
    w.net = null;
    const sale = { object: "payment_intent", status: "succeeded", livemode: false, created: Math.floor(T0 / 1000) + 5, currency: "sek" };
    w.intents.push(
      { ...sale, id: "pi_shop", amount: 1200, metadata: {} },
      { ...sale, id: "pi_euro", amount: MINOR, currency: "eur", metadata: {} },
      { ...sale, id: "pi_guest", amount: MINOR, metadata: { booking_id: OTHER, property_id: PROPERTY, agent_checkout: "muse" } },
    );
    await twoLooks(w);
    assert.equal(w.row.refund_outcome.action, "unknown");
    assert.equal(w.row.refund_outcome.reason, "no_payment_intent");
    assert.equal(w.row.refund_outcome.payment_intent_id, undefined);
    assert.equal((await again(w)).error, "earlier_payment_unsettled");
  });

  it("a cancelled payment that says it took money is not called uncharged", async () => {
    const w = world();
    await paidButEnded(w);
    w.show = (pi) => ({ ...pi, status: "canceled" });
    await sweep(w);
    assert.notEqual(w.row.refund_outcome?.action, "none");
    assert.equal((await again(w)).error, "earlier_payment_unsettled");
    assert.equal(charged(w), 1);
  });
});

describe("S2 a refund counts once, and only on its own payment", () => {
  const half = MINOR / 2;
  const re = (id: string, over: Row = {}) => ({ id, object: "refund", payment_intent: "pi_1", amount: half, status: "succeeded", ...over });
  const lists: Array<[string, (page: Row, url: URL) => unknown]> = [
    ["the same half twice on one page", (p) => ({ ...p, data: [re("re_a"), re("re_a")] })],
    ["the same half on two pages", (p, url) => ({ ...p, data: [re("re_a")], has_more: !url.searchParams.get("starting_after") })],
    ["the same half with two states", (p) => ({ ...p, data: [re("re_a"), re("re_a", { status: "pending" })] })],
    ["the other half is another payment's", (p) => ({ ...p, data: [re("re_a"), re("re_b", { payment_intent: "pi_other" })] })],
    ["the other half names no payment", (p) => ({ ...p, data: [re("re_a"), re("re_b", { payment_intent: null })] })],
    ["more than was paid", (p) => ({ ...p, data: [re("re_a"), re("re_b"), re("re_c")] })],
    ["two halves, and the charge says one", (p) => ({ ...p, data: [re("re_a"), re("re_b")] })],
    ["an empty id", (p) => ({ ...p, data: [re("re_a"), re("")] })],
  ];
  for (const [what, page] of lists) {
    it(`${what}: not paid back in full, and no new charge`, async () => {
      const w = world();
      await paidButEnded(w);
      w.refunds.push(re("re_a"));
      w.list = (kind, p, url) => (kind === "refunds" ? page(p, url) : p);
      await sweep(w);
      await quiet(() => read(w));
      assert.notEqual(w.row.refund_outcome?.action, "refunded");
      assert.equal((await again(w)).error, "earlier_payment_unsettled");
      assert.equal(charged(w), 1);
      assert.equal(w.refunds.length, 1, "nothing more is paid back on a guess");
    });

    it(`${what}: a confirmed booking is not called refunded in full`, async () => {
      const w = world();
      await bookStay(ARGS, w.deps);
      w.refunds.push(re("re_a"));
      w.list = (kind, p, url) => (kind === "refunds" ? page(p, url) : p);
      w.later(11 * MIN);
      await sweep(w);
      const said = await quiet(() => read(w));
      assert.notEqual(said.payment.refunded_in_full, true);
      assert.notEqual(w.row.refund_outcome.refund_state, "refunded");
    });
  }

  it("two real halves are the whole, and the guest can book again", async () => {
    const w = world();
    await paidButEnded(w);
    w.refunds.push(re("re_a"), re("re_b"));
    await sweep(w);
    assert.equal(w.row.refund_outcome.action, "refunded");
    await approveRebooking(w.deps, AGAIN);
    assert.equal((await again(w)).status, "confirmed");
  });

  it("the answer to our own refund that names another payment is not taken for it", async () => {
    const w = world();
    await paidButEnded(w);
    w.net = async (url, method, run) => {
      const r = run();
      if (method !== "POST" || !url.endsWith("/refunds")) return r;
      return new Response(JSON.stringify({ ...(await r.json() as Row), payment_intent: "pi_other" }), { status: 200 });
    };
    await sweep(w);
    assert.notEqual(w.row.refund_outcome.action, "refunded");
    w.net = null;
    w.later(40 * MIN);
    await sweep(w);
    assert.equal(w.row.refund_outcome.action, "refunded");
    assert.equal(w.refunds.length, 1);
  });
});

describe("S4 bookings confirmed before the check kept its record", () => {
  /** Rows as earlier versions of this server left them. */
  const old: Array<[string, (row: Row) => unknown]> = [
    ["ec6f054: no record", () => null],
    ["6d48c99 and c677a1e: a closed record", () => ({ kind: "muse_late_payment", action: "confirmed_checked", settled: true, needs_attention: false, next_check_at: null, rev: "old", at: new Date(T0).toISOString() })],
    ["a record without a next look", () => ({ kind: "muse_late_payment", action: "confirmed", settled: false })],
  ];
  async function earlier(record: (row: Row) => unknown): Promise<World> {
    const w = world();
    await bookStay(ARGS, w.deps);
    w.row.refund_outcome = record(w.row);
    return w;
  }
  const byHand = (w: World, amount: number, status = "succeeded") => { w.refunds.push({ id: `re_hand_${w.refunds.length}`, payment_intent: w.row.stripe_payment_intent_id, amount, status }); };

  for (const [what, record] of old) {
    it(`${what}: a full and a partial refund are found, the booking stays, and nothing more is paid back`, async () => {
      for (const [amount, state] of [[MINOR, "refunded"], [1000, "partly_refunded"]] as const) {
        const w = await earlier(record);
        byHand(w, amount);
        w.later(2 * DAY);
        await sweep(w);
        assert.equal(w.row.refund_outcome.action, "confirmed_refunded");
        assert.equal(w.row.refund_outcome.refund_state, state);
        assert.equal(w.row.refund_outcome.needs_attention, true);
        assert.equal(w.row.status, "confirmed");
        assert.equal(w.refunds.length, 1);
      }
    });

    it(`${what}: without a refund it joins the watch, and a later refund is found`, async () => {
      const w = await earlier(record);
      w.later(DAY);
      await sweep(w);
      assert.equal(w.row.refund_outcome.action, "confirmed_checked");
      assert.ok(Date.parse(w.row.refund_outcome.next_check_at) > w.clock);
      assert.equal(w.mails.length, 1, "no second receipt");
      w.later(3 * DAY);
      byHand(w, MINOR);
      w.later(5 * DAY);
      await sweep(w);
      assert.equal(w.row.refund_outcome.refund_state, "refunded");
    });

    it(`${what}: the guest's own read finds it at once, and an unreadable Stripe is said and followed`, async () => {
      const w = await earlier(record);
      byHand(w, MINOR);
      w.net = () => { throw new Error("down"); };
      w.later(DAY);
      assert.equal((await quiet(() => read(w))).payment.refund_status, "unknown");
      await sweep(w);
      w.later(2 * DAY + HOUR);
      await sweep(w);
      assert.equal(w.row.refund_outcome.needs_attention, true);
      w.net = null;
      assert.equal((await quiet(() => read(w))).payment.refund_state, "refunded");
    });
  }

  it("the indexed simulator matches a full scan across pages, edits and moving deadlines", async () => {
    const scan = world(), indexed = world();
    const at = (n: number) => new Date(T0 + n * MIN).toISOString();
    for (let i = 0; i < 513; i++) {
      const row = { id: String(1000 + i), source: i % 23 ? "muse" : "other", status: i % 17 ? "confirmed" : "expired",
        created_at: at(i), refund_outcome: i % 7 ? { kind: "muse_late_payment", rev: "old", next_check_at: at(i % 11) } : null };
      scan.rows.push(row);
      indexed.rows.push(structuredClone(row));
    }
    indexed.indexBookings();
    const due = "refund_outcome->>next_check_at";
    const both = async (query: (q: any) => PromiseLike<unknown>) => {
      const read = (w: World) => query(w.deps.db.from("bookings"));
      const actual = await read(indexed);
      assert.deepEqual(actual, await read(scan));
      return actual as { data: Row[] | null };
    };
    const check = async () => {
      for (const n of [-1, 0, 5, 11, 3]) {
        const filter = (q: any) => q.eq("source", "muse").eq("status", "confirmed").lte(due, at(n));
        await both(q => filter(q.select("id", { head: true, count: "exact" })));
        for (const offset of [0, 200, 400]) {
          await both(q => filter(q.select("*")).order(due).order("id").range(offset, offset + 199));
        }
      }
      await both(q => q.select("*").eq("source", "muse").is(due, null)
        .or("refund_outcome.is.null,refund_outcome->>kind.eq.muse_late_payment").order("created_at").order("id"));
      await both(q => q.select("*").in("status", ["expired", "cancelled"]).order("id"));
    };
    await check();
    const before = await both(q => q.select("*").eq("id", "1001").order("id"));
    const edit = (rev: string) => both(q => q.update({ refund_outcome: { rev: "new", next_check_at: at(9) } })
      .eq("id", "1001").eq("refund_outcome->>rev", rev));
    assert.equal((await edit("stale")).data, null);
    await edit("old");
    await both(q => q.update({ refund_outcome: null }).eq("id", "1002"));
    await both(q => q.update({ status: "cancelled" }).eq("id", "1003"));
    assert.equal(before.data?.[0].refund_outcome.rev, "old", "an earlier page remains detached");
    assert.equal(indexed.rows[1].refund_outcome.rev, "new");
    await check();
  });

  it("1 000 of them: every one gets its look, also beside a full queue of others", async (t) => {
    const w = world();
    await bookStay(ARGS, w.deps);
    const base = structuredClone(w.row);
    w.rows.length = 0;
    w.intents.length = 0;
    for (let i = 0; i < 2000; i++) {
      const id = `${String(i).padStart(8, "0")}-1111-4222-8333-444455556666`, pi = `pi_o${i}`;
      const due = i % 2 === 1;
      w.rows.push({ ...base, id, stripe_payment_intent_id: pi, created_at: new Date(T0 + i).toISOString(),
        refund_outcome: due ? { ...base.refund_outcome, rev: `r${i}`, next_check_at: new Date(T0 + 10 * MIN + i).toISOString() } : null });
      const intent: Row = { id: pi, object: "payment_intent", livemode: false, amount: MINOR, currency: "sek", metadata: { booking_id: id, property_id: PROPERTY, agent_checkout: "muse" } };
      take(intent, T0);
      w.intents.push(intent);
    }
    w.refunds.push({ id: "re_last", payment_intent: "pi_o1998", amount: MINOR, status: "succeeded" });
    w.indexBookings();
    const last = w.rows[1998];
    // The moving cursor can reach the refund while other bookings still wait.
    // Count only results written during this sweep series, including the second queue.
    const checked = (row: Row) => Date.parse(row.refund_outcome?.at) >= T0 + DAY
      && ["confirmed_checked", "confirmed_refunded"].includes(row.refund_outcome?.action);
    let runs = 0, idle = 0;
    for (; runs < 400 && !w.rows.every(checked); runs++) {
      w.later(DAY + runs * 10 * MIN);
      const counts = await sweep(w, 40);
      if (counts.due && counts.due === counts.unfinished) idle++;
      if (last.refund_outcome !== null) assert.equal(last.refund_outcome.refund_state, "refunded", `in run ${runs + 1}`);
    }
    const covered = w.rows.filter(checked).length;
    const diagnostic = `after ${runs} runs, ${idle} idle, ${covered}/2000 checked`;
    t.diagnostic(diagnostic);
    assert.equal(last.refund_outcome?.refund_state, "refunded", diagnostic);
    assert.equal(covered, 2000, diagnostic);
    assert.equal(w.rows.filter((row) => row.refund_outcome.action === "confirmed_checked").length, 1999, diagnostic);
    assert.equal(last.refund_outcome.action, "confirmed_refunded");
    assert.equal(w.refunds.length, 1, "the only refund is the one the host made");
  });

  it("a cancellation the node has under way on a confirmed booking is left alone", async () => {
    const node = { running: true, started_at: new Date(T0).toISOString() };
    const w = await earlier(() => node);
    w.later(DAY);
    await sweep(w);
    assert.deepEqual(w.row.refund_outcome, node);
  });

  it("every call goes to the host's own account", async () => {
    const w = await earlier(() => null);
    w.later(DAY);
    await sweep(w);
    for (const s of w.sent) assert.equal(s.account, ACCOUNT);
  });
});
