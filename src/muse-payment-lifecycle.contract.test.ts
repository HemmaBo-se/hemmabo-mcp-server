/**
 * The life of a Muse payment, from the call to a confirmed booking or a completed refund
 * (docs/adr/0023-muse-payment-lifecycle.md): the 35 scenarios of the CEO's order 2026-12-25.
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
import type { ToolResult } from "../lib/tools-base.js";

type Row = Record<string, any>;
type Op = { table: string; kind: "select" | "insert" | "update"; payload?: Row; tests: Array<(r: Row) => boolean>; head: boolean; count: boolean; list: boolean; from: number; to: number; sort: string[] };
type Answer = { data?: unknown; error?: unknown; count?: number };

const DOMAIN = "stay-example.com";
const PROPERTY = "prop-test";
const ACCOUNT = "acct_1HostOwnTest";
const TOTAL = 4900;
const MINOR = 490_000;
const T0 = Date.parse("2026-12-07T10:00:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const SPT = "spt_one";

const ARGS = {
  domain: DOMAIN, checkIn: "2027-01-15", checkOut: "2027-01-17", guests: 2, quoted_total: TOTAL, currency: "SEK",
  guest_name: "Test Guest", guest_email: "guest@example.test", payment_token: SPT, request_id: "req-1",
};
const body = (r: ToolResult): Row => JSON.parse(r.content[0].text);

/** A column as PostgREST reads it: "a->>b" is the text of a JSON field, or null. */
function column(row: Row, name: string): unknown {
  const [col, key] = name.split("->>");
  if (key === undefined) return row[col] ?? null;
  const v = row[col]?.[key] ?? null;
  return v === null ? null : String(v);
}
const compare = (a: unknown, op: string, b: unknown): boolean => {
  if (op === "is") return a === b;
  if (a === null) return false; // SQL: a comparison with null is never true
  if (op === "eq") return a === b;
  if (op === "neq") return a !== b;
  if (op === "lt") return (a as string) < (b as string);
  if (op === "lte") return (a as string) <= (b as string);
  if (op === "gt") return (a as string) > (b as string);
  if (op === "gte") return (a as string) >= (b as string);
  throw new Error(`filter ${op}`);
};

/** One host, one calendar, one Stripe account. */
function world() {
  const rows: Row[] = [];
  const intents: Row[] = [];
  const refunds: Row[] = [];
  const keys = new Map<string, { status: number; body: unknown }>();
  const creates: URLSearchParams[] = [];
  const sent: Array<{ url: string; account: string | undefined }> = [];
  const pinged: string[] = [];
  let locked = false;
  const w = {
    rows, intents, refunds, creates, sent, pinged,
    clock: T0,
    /** What Stripe does with a token: an intent status, or "declined". */
    pay: {} as Record<string, string>,
    /** What becomes of a refund that is asked for. */
    refundStatus: "succeeded",
    /** Changes the intent Stripe makes. */
    shape: (_pi: Row) => {},
    /** Changes what Stripe answers for an intent. */
    show: (pi: Row): unknown => pi,
    net: null as null | ((url: string, method: string, run: () => Response) => Promise<Response> | Response),
    db: null as null | ((op: Op, run: () => Answer) => Answer),
    /** The database's own check when a booking is confirmed. */
    datesTaken: false,
    validUntil: "2027-01-01T00:10:00Z",
    later(ms: number) { w.clock = T0 + ms; },
    /** expire-stale-pending-bookings, every ten minutes in the node's database. */
    expireHolds() { for (const r of rows) if (r.status === "pending" && Date.parse(r.expires_at) < w.clock) r.status = "expired"; },
    get row() { return rows[0]; },
    deps: null as unknown as MuseBookingDeps,
  };

  function run(op: Op): Answer {
    if (op.table === "host_direct_charge_accounts") return { data: { stripe_account_id: ACCOUNT, livemode: false, charges_ready_at: "2026-12-06T19:50:27Z" } };
    if (op.table === "properties") return { data: { id: PROPERTY, name: "Test Stay", domain: DOMAIN, host_id: "host-1" } };
    if (op.table !== "bookings") return { data: null };
    if (op.kind === "insert") {
      if (rows.some((r) => r.id === op.payload!.id)) return { data: null, error: { code: "23505" } };
      const row = { payment_route: null, refund_outcome: null, stripe_payment_intent_id: null, ...op.payload, guest_token: `gt-${rows.length + 1}`, created_at: new Date(w.clock).toISOString(), properties: { domain: DOMAIN } };
      rows.push(row);
      return { data: { id: (row as Row).id, guest_token: row.guest_token } };
    }
    let hit = rows.filter((r) => op.tests.every((t) => t(r)));
    if (op.kind === "update") {
      if (op.payload?.status === "confirmed" && hit.length && w.datesTaken) return { data: null, error: { message: "dates not available" } };
      for (const r of hit) Object.assign(r, structuredClone(op.payload));
      return { data: hit.length ? { id: hit[0].id } : null };
    }
    const count = hit.length;
    if (op.head) return { data: null, count };
    hit = [...hit].sort((a, b) => { for (const s of op.sort) { if (a[s] !== b[s]) return a[s] < b[s] ? -1 : 1; } return 0; }).slice(op.from, op.to + 1);
    return { data: op.list ? structuredClone(hit) : hit[0] ? structuredClone(hit[0]) : null, count };
  }
  class Q {
    op: Op;
    constructor(table: string) { this.op = { table, kind: "select", tests: [], head: false, count: false, list: true, from: 0, to: 999, sort: [] }; }
    select(_c?: string, o?: { head?: boolean }) { if (o?.head) this.op.head = true; return this; }
    insert(p: Row) { this.op.kind = "insert"; this.op.payload = p; return this; }
    update(p: Row) { this.op.kind = "update"; this.op.payload = p; return this; }
    private f(k: string, op: string, v: unknown) { this.op.tests.push((r) => compare(column(r, k), op, v)); return this; }
    eq(k: string, v: unknown) { return this.f(k, "eq", v); }
    neq(k: string, v: unknown) { return this.f(k, "neq", v); }
    is(k: string, v: unknown) { return this.f(k, "is", v); }
    lt(k: string, v: unknown) { return this.f(k, "lt", v); }
    gt(k: string, v: unknown) { return this.f(k, "gt", v); }
    gte(k: string, v: unknown) { return this.f(k, "gte", v); }
    in(k: string, v: unknown[]) { this.op.tests.push((r) => v.includes(column(r, k))); return this; }
    or(expr: string) {
      const parts = expr.split(",").map((p) => { const [c, op, ...v] = p.split("."); const val = v.join(".").replace(/^"|"$/g, ""); return (r: Row) => compare(column(r, c), op, val === "null" ? null : val); });
      this.op.tests.push((r) => parts.some((p) => p(r)));
      return this;
    }
    order(k: string) { this.op.sort.push(k); return this; }
    limit(n: number) { this.op.to = this.op.from + Math.min(n, 1000) - 1; return this; }
    range(a: number, b: number) { this.op.from = a; this.op.to = Math.min(b, a + 999); return this; }
    private go() { return Promise.resolve().then(() => ({ data: null, error: null, ...(w.db ? w.db(this.op, () => run(this.op)) : run(this.op)) })); }
    maybeSingle() { this.op.list = false; return this.go(); }
    single() { this.op.list = false; return this.go(); }
    then<T>(res: (v: Answer) => T, rej?: (e: unknown) => T) { return this.go().then(res, rej); }
  }

  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  /** The intent as Stripe shows it now. */
  const shown = (pi: Row) => json(w.show(structuredClone({ ...pi, latest_charge: pi.latest_charge && {
    ...pi.latest_charge, amount_refunded: refunds.filter((r) => r.payment_intent === pi.id && !["failed", "canceled"].includes(r.status)).reduce((n, r) => n + r.amount, 0),
  } })));
  function stripe(url: string, init?: RequestInit): Response {
    const u = new URL(url);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const form = new URLSearchParams(String(init?.body ?? ""));
    const post = init?.method === "POST";
    const key = headers["Idempotency-Key"];
    const id = u.pathname.split("/")[3];
    if (u.pathname === "/v1/payment_intents" && post) {
      const known = keys.get(key);
      if (known) return known.status === 200 ? shown(intents.find((p) => p.id === known.body)!) : json(known.body, known.status);
      creates.push(form);
      const does = w.pay[form.get("payment_method_data[shared_payment_granted_token]")!] ?? "succeeded";
      const status = does === "declined" ? "requires_payment_method" : does;
      const pi: Row = {
        id: `pi_${intents.length + 1}`, object: "payment_intent", status, livemode: false, created: Math.floor(w.clock / 1000),
        amount: Number(form.get("amount")), amount_received: 0, currency: form.get("currency"), application_fee_amount: null, transfer_data: null,
        metadata: { booking_id: form.get("metadata[booking_id]"), property_id: form.get("metadata[property_id]"), agent_checkout: form.get("metadata[agent_checkout]") }, latest_charge: null,
      };
      if (status === "requires_action") pi.next_action = { type: "use_stripe_sdk" };
      if (status === "succeeded") take(pi);
      w.shape(pi);
      intents.push(pi);
      if (does === "declined") {
        const b = { error: { type: "card_error", code: "card_declined", message: "Your card was declined.", payment_intent: { id: pi.id, status } } };
        keys.set(key, { status: 402, body: b });
        return json(b, 402);
      }
      keys.set(key, { status: 200, body: pi.id });
      return shown(pi);
    }
    if (u.pathname === "/v1/payment_intents") return json({ data: intents.map((p) => structuredClone(p)), has_more: false });
    if (u.pathname.endsWith("/cancel")) {
      const pi = intents.find((p) => p.id === id)!;
      if (["succeeded", "processing", "canceled"].includes(pi.status)) return json({ error: { code: "payment_intent_unexpected_state" } }, 400);
      pi.status = "canceled";
      return shown(pi);
    }
    if (u.pathname === "/v1/refunds" && post) {
      const known = keys.get(key);
      if (known) return json(known.status === 200 ? refunds.find((r) => r.id === known.body) : known.body, known.status);
      const pi = intents.find((p) => p.id === form.get("payment_intent"))!;
      const left = pi.amount_received - refunds.filter((r) => r.payment_intent === pi.id && !["failed", "canceled"].includes(r.status)).reduce((n, r) => n + r.amount, 0);
      if (left <= 0) return json({ error: { type: "invalid_request_error", code: "charge_already_refunded" } }, 400);
      const re = { id: `re_${refunds.length + 1}`, object: "refund", payment_intent: pi.id, amount: left, status: w.refundStatus };
      refunds.push(re);
      keys.set(key, { status: 200, body: re.id });
      return json(re);
    }
    if (u.pathname === "/v1/refunds") return json({ data: refunds.filter((r) => r.payment_intent === u.searchParams.get("payment_intent")), has_more: false });
    const pi = intents.find((p) => p.id === id);
    return pi ? shown(pi) : json({ error: { code: "resource_missing" } }, 404);
  }

  w.deps = {
    db: { from: (t: string) => new Q(t) } as unknown as MuseBookingDeps["db"],
    stripeKey: "sk_test_123",
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      sent.push({ url, account: ((init?.headers ?? {}) as Record<string, string>)["Stripe-Account"] });
      return w.net ? await w.net(url, init?.method ?? "GET", () => stripe(url, init)) : stripe(url, init);
    }) as typeof fetch,
    getOffer: async () => {
      const b = {
        domain: DOMAIN, verified: true, fresh: true, agent_citation: { quote_status: "official_host_domain_verified_offer", blocked_reason: null },
        official_offer_summary: {
          property: { id: PROPERTY, name: "Test Stay", domain: DOMAIN }, available: true, bookable: true, price: { currency: "SEK", total: TOTAL, exact: true },
          valid_until: w.validUntil, source_authority: { payment_recipient: "host", booking_commission_pct: 0 }, refund_schedule: [{ hours_before_checkin: 336, refund_percent: 100 }],
        },
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(b) }], structuredContent: b };
    },
    now: () => new Date(w.clock),
    sleep: async () => {},
    acquireLock: async () => { if (locked) return { lockError: "conflict" as const }; locked = true; return { lockId: "lock-1" }; },
    releaseLock: async () => { locked = false; },
    availability: (async (_db: unknown, _p: string, from: string, to: string) => ({
      available: !rows.some((r) => r.check_in_date < to && r.check_out_date > from && (r.status === "confirmed" || (r.status === "pending" && Date.parse(r.expires_at) > w.clock))),
    })) as unknown as MuseBookingDeps["availability"],
    networkProfile: async () => "profile_test_host123",
    afterConfirmed: (_p, id) => { pinged.push(id); },
  };
  return w;
}
type World = ReturnType<typeof world>;

/** Stripe takes the money for an intent. */
function take(pi: Row) {
  pi.status = "succeeded";
  pi.amount_received = pi.amount;
  pi.latest_charge = { id: `ch_${pi.id}`, amount: pi.amount, amount_refunded: 0 };
}
/** A payment that was already taken when its booking ended. */
async function paidButEnded(w: World): Promise<Row> {
  w.pay[SPT] = "processing";
  await bookStay(ARGS, w.deps);
  w.later(20 * MIN);
  w.expireHolds();
  take(w.intents[0]);
  return w.row;
}
const read = async (w: World, row = w.row) => body(await getBooking({ booking_id: row.id, guest_token: row.guest_token }, w.deps));
const bookingsOf = (w: World) => w.rows.map((r) => r.status).join(" + ") || "none";
const paymentsOf = (w: World) => w.intents.map((p) => p.status).join(" + ") || "none";
const charged = (w: World) => w.intents.filter((p) => p.status === "succeeded").length;

const report: string[] = [];
/** One row of the report, and what must hold after every scenario. */
function done(w: World, no: string, simulated: string, expected: string, actual: string) {
  for (const c of w.creates) for (const k of ["application_fee_amount", "transfer_data[destination]", "transfer_data[amount]", "on_behalf_of"]) assert.equal(c.get(k), null, k);
  for (const s of w.sent) assert.equal(s.account, ACCOUNT, `${s.url}: on the host's own account`);
  for (const r of w.rows.filter((x) => x.status === "confirmed")) {
    const pi = w.intents.find((p) => p.id === r.stripe_payment_intent_id)!;
    assert.equal(pi.status, "succeeded", "a confirmed booking is paid");
    assert.equal(pi.amount_received, MINOR);
    assert.equal(w.refunds.some((x) => x.payment_intent === pi.id), false, "a confirmed booking is not refunded");
    assert.equal(pi.metadata.booking_id, r.id);
  }
  report.push(`| ${no} | ${simulated} | ${expected} | ${actual} | ${bookingsOf(w)} | ${paymentsOf(w)} | ${w.refunds.map((r) => r.status).join(" + ") || "none"} | ${charged(w)} / ${w.refunds.length} |`);
}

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
    take(w.intents[0]);
    assert.equal((await read(w)).status, "confirmed");
    done(w, "04", "requires_action, then authenticated", "pending, then confirmed", w.row.status);
  });

  it("05 a payment that succeeds late, inside the hold, confirms once", async () => {
    const w = world();
    w.pay[SPT] = "processing";
    assert.equal(body(await bookStay(ARGS, w.deps)).status, "pending");
    take(w.intents[0]);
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
    take(w.intents[0]);
    assert.equal(charged(w), 1, "the guest is charged once");
    assert.equal(second.error, "earlier_payment_unsettled");
    // Paid back, the guest can book again.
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
    take(w.intents[0]);
    assert.equal((await read(w)).status, "confirmed");
    await handleEvent(event("charge.refunded", { payment_intent: "pi_1", amount_refunded: 100, refunds: { data: [{ id: "re_x", status: "pending" }] } }), { supabase: w.deps.db });
    assert.equal(w.row.status, "confirmed");
    done(w, "14", "failed, succeeded and refunded events out of order", "only Stripe's own state counts", `${failed.status}, then ${w.row.status}`);
  });

  for (const [no, what, shape] of [
    ["15", "wrong amount", (pi: Row) => { pi.amount = pi.amount_received = 100; }],
    ["15b", "received less than the amount", (pi: Row) => { pi.amount_received = 100; }],
    ["16", "wrong currency", (pi: Row) => { pi.currency = "nok"; }],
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
      take(late.intents[0]);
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
      take(w.intents[0]);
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
    take(w.intents[0]);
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
      take(w.intents[0]);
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
    take(w.intents[0]);
    w.intents[0].livemode = true;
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
      w.intents.push({ id: `pi_m${i}`, status: "succeeded", livemode: false, amount: MINOR, amount_received: MINOR, currency: "sek", application_fee_amount: null, transfer_data: null,
        metadata: { booking_id: id, property_id: PROPERTY, agent_checkout: "muse" }, latest_charge: { amount_refunded: 0 } });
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
});
