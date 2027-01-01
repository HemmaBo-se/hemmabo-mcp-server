/**
 * The simulated world of the Muse payment tests: one host, one calendar, one Stripe account and the
 * node's receipt function, all in memory, all keeping their state between calls. No network, no keys,
 * and a clock the test sets.
 */
import assert from "node:assert/strict";
import { bookStay, getBooking, type MuseBookingDeps } from "../lib/muse-booking.js";
import type { ToolResult } from "../lib/tools-base.js";

export type Row = Record<string, any>;
export type Op = { byId?: string; filters?: unknown[][]; table: string; kind: "select" | "insert" | "update"; payload?: Row; tests: Array<(r: Row) => boolean>; head: boolean; count: boolean; list: boolean; from: number; to: number; sort: Array<[string, boolean]> };
export type Answer = { data?: unknown; error?: unknown; count?: number };

export const DOMAIN = "stay-example.com";
export const PROPERTY = "prop-test";
export const ACCOUNT = "acct_1HostOwnTest";
export const TOTAL = 4900;
export const MINOR = 490_000;
export const T0 = Date.parse("2026-12-07T10:00:00Z");
export const MIN = 60_000;
export const DAY = 24 * 60 * MIN;
export const SPT = "spt_one";

export const ARGS = {
  domain: DOMAIN, checkIn: "2027-01-15", checkOut: "2027-01-17", guests: 2, quoted_total: TOTAL, currency: "SEK",
  guest_name: "Test Guest", guest_email: "guest@example.test", payment_token: SPT, request_id: "req-1",
};
export const body = (r: ToolResult): Row => JSON.parse(r.content[0].text);

/** A column as PostgREST reads it: "a->>b" is the text of a JSON field, or null. */
function column(row: Row, name: string): unknown {
  if (!name.includes("->>")) return row[name] ?? null;
  const [col, key] = name.split("->>");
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

/** Optional indexes for bulk simulations. Seed the fixture first. Once indexed, all writes
 * go through the database so index entries and versions move together. The original scan
 * remains available for races that edit rows directly, and as the reference for tests. */
function bookingIndex(rows: Row[]) {
  const ids = new Map(rows.map(row => [row.id, row]));
  assert.equal(ids.size, rows.length, "duplicate booking id");
  type Order = (a: Row, b: Row) => number;
  type Plan = { hits: Row[]; matches: (r: Row) => boolean; order: Order };
  const plans = new Map<string, Plan>();
  const snapshots = new WeakMap<Row, Row>();
  function snapshot(row: Row): Row {
    let saved = snapshots.get(row);
    if (!saved) {
      // Each page gets a separate row object so the caller can replace its
      // local outcome after a successful write. Nested snapshots stay read-only.
      const freeze = (x: any) => {
        if (x === null || typeof x !== "object") return;
        for (const child of Object.values(x)) freeze(child);
        Object.freeze(x);
      };
      saved = structuredClone(row);
      freeze(saved);
      snapshots.set(row, saved);
    }
    return { ...saved };
  }
  function page(op: Op, order: Order) {
    const fixed: Op["tests"] = [], bounds: Op["tests"] = [];
    // Only the upper bound changes with the simulated clock. Apply it on every read.
    const signature = op.filters!.map(([test, ...args], i) => {
      if (test === "lte") { bounds.push(op.tests[i]); return [test, args[0]]; }
      fixed.push(op.tests[i]);
      return [test, ...args];
    });
    const key = JSON.stringify([op.sort, signature]);
    let plan = plans.get(key);
    if (!plan) {
      const matches = (r: Row) => fixed.every(test => test(r));
      plan = { hits: rows.filter(matches).sort(order), matches, order };
      plans.set(key, plan);
    }
    let hit = plan.hits;
    let count = hit.length;
    const range = op.filters!.find(([test]) => test === "lte");
    if (bounds.length === 1 && op.sort[0]?.[0] === range?.[1] && op.sort[0]?.[1]) {
      // Ascending order puts nulls last. The non-null values <= the bound are a prefix.
      let lo = 0, hi = count;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (bounds[0](hit[mid])) lo = mid + 1;
        else hi = mid;
      }
      count = lo;
    } else if (bounds.length) {
      hit = hit.filter(r => bounds.every(test => test(r)));
      count = hit.length;
    }
    return { data: op.head ? null : hit.slice(op.from, Math.min(op.to + 1, count)).map(snapshot), count };
  }
  function changed(row: Row) {
    snapshots.delete(row);
    for (const {hits, matches, order} of plans.values()) {
      const old = hits.indexOf(row);
      if (old >= 0) hits.splice(old, 1);
      if (!matches(row)) continue;
      let lo = 0, hi = hits.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (order(hits[mid], row) <= 0) lo = mid + 1;
        else hi = mid;
      }
      hits.splice(lo, 0, row);
    }
  }
  return { ids, page, changed };
}

/** One host, one calendar, one Stripe account. */
export function world() {
  const rows: Row[] = [];
  let index: ReturnType<typeof bookingIndex> | undefined;
  const intents: Row[] = [];
  let byIntent: Map<string, Row> | undefined;
  const refunds: Row[] = [];
  const keys = new Map<string, { status: number; body: unknown }>();
  const creates: URLSearchParams[] = [];
  const sent: Array<{ url: string; account: string | undefined }> = [];
  const pinged: string[] = [];
  const messages: Row[] = [];
  const mails: Array<{ booking: string; refunded: number }> = [];
  /** booking_locks: the live ones, and the released ones that are still there. */
  let lockNo = 0;
  const locks = new Map<string, { released: boolean }>();
  const w = {
    rows, intents, refunds, creates, sent, pinged, messages, mails,
    indexBookings() {
      index = bookingIndex(rows);
      byIntent = new Map(intents.map(pi => [pi.id, pi]));
      assert.equal(byIntent.size, intents.length, "duplicate payment id");
    },
    /** The channel manager was told. */
    pushed: [] as string[],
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
    /** Waits before a database statement runs, to vary the order of simultaneous calls. */
    pause: null as null | ((op: Op) => Promise<void> | void),
    /** The database's own check when a booking is confirmed. */
    datesTaken: false,
    /**
     * A booking that points to a released lock, as Postgres sees it: guard_paid_booking_availability inserts a
     * new lock, the purge removes the released one, its foreign key writes to the booking being confirmed, and
     * the whole statement fails. Seen on the real functions in a local database.
     */
    lockKeys: false,
    validUntil: "2027-01-01T00:10:00Z",
    /** Changes the page Stripe answers for a list: "payment_intents", "refunds" or "events". */
    list: (_kind: string, page: Row, _url: URL): unknown => page,
    later(ms: number) { w.clock = T0 + ms; },
    /** expire-stale-pending-bookings, every ten minutes in the node's database. */
    expireHolds() { for (const r of rows) if (r.status === "pending" && Date.parse(r.expires_at) < w.clock) r.status = "expired"; },
    /** send-agent-booking-confirmation in the node (hemmabo-smart-stays 34b4146, _shared/agent-booking-confirmation.ts). */
    nodeSends(id: string) {
      const b = rows.find((r) => r.id === id);
      if (b?.status !== "confirmed" || b.payment_origin_source !== "agent_checkout") return;
      const m = messages.find((x) => x.booking_id === id && x.message_kind === "agent_booking_confirmation");
      if (m && m.status !== "pending") return;
      if (m) m.status = "sent"; else messages.push({ booking_id: id, message_kind: "agent_booking_confirmation", status: "sent" });
      mails.push({ booking: id, refunded: refunds.filter((r) => r.payment_intent === b.stripe_payment_intent_id && !["failed", "canceled"].includes(r.status)).reduce((n, r) => n + r.amount, 0) });
    },
    /** The node's hourly backup: every confirmed agent booking whose receipt is neither sent nor failed. */
    nodeBackup() { for (const r of rows) if (r.status === "confirmed" && !messages.some((m) => m.booking_id === r.id && ["sent", "failed"].includes(m.status))) w.nodeSends(r.id); },
    get row() { return rows[0]; },
    deps: null as unknown as MuseBookingDeps,
  };

  function run(op: Op): Answer {
    if (op.table === "host_direct_charge_accounts") return { data: { stripe_account_id: ACCOUNT, livemode: false, charges_ready_at: "2026-12-06T19:50:27Z" } };
    if (op.table === "properties") return { data: { id: PROPERTY, name: "Test Stay", domain: DOMAIN, host_id: "host-1" } };
    if (op.table === "booking_messages") {
      if (op.kind === "insert") {
        if (messages.some((m) => m.booking_id === op.payload!.booking_id && m.message_kind === op.payload!.message_kind)) return { data: null, error: { code: "23505" } };
        messages.push(structuredClone(op.payload!));
        return { data: null };
      }
      const hits = messages.filter((m) => op.tests.every((t) => t(m)));
      if (op.kind === "update") for (const m of hits) Object.assign(m, op.payload);
      return { data: op.list ? structuredClone(hits) : hits[0] ? structuredClone(hits[0]) : null };
    }
    if (op.table !== "bookings") return { data: null };
    if (op.kind === "insert") {
      if (rows.some((r) => r.id === op.payload!.id)) return { data: null, error: { code: "23505" } };
      const row = { payment_route: null, refund_outcome: null, stripe_payment_intent_id: null, ...op.payload, guest_token: `gt-${rows.length + 1}`, created_at: new Date(w.clock).toISOString(), properties: { domain: DOMAIN } };
      rows.push(row);
      if (index) index = bookingIndex(rows);
      return { data: { id: (row as Row).id, guest_token: row.guest_token } };
    }
    const order = (a: Row, b: Row) => {
      for (const [s, up] of op.sort) {
        const x = column(a, s) as any, y = column(b, s) as any;
        if (x !== y) return (x === null ? false : y === null ? true : x < y) === up ? -1 : 1;
      }
      return 0;
    };
    if (index && op.kind === "select" && (op.head || (op.list && op.sort.at(-1)?.[0] === "id"))
        && op.filters?.length === op.tests.length) {
      const field = op.filters!.find(([test]) => test === "lte")?.[1];
      if (op.head && !op.sort.length && typeof field === "string") op.sort.push([field, true], ["id", true]);
      return index.page(op, order);
    }
    let candidates = rows;
    if (index && op.byId !== undefined) {
      const row = index.ids.get(op.byId);
      candidates = row ? [row] : [];
    }
    let hit = candidates.filter((r) => op.tests.every((t) => t(r)));
    if (op.kind === "update") {
      // guard_paid_booking_availability: every transition to confirmed is checked against the calendar.
      if (op.payload?.status === "confirmed" && hit.length && (w.datesTaken || rows.some((r) => r !== hit[0] && r.check_in_date < hit[0].check_out_date && r.check_out_date > hit[0].check_in_date
        && (r.status === "confirmed" || (r.status === "pending" && Date.parse(r.expires_at) > w.clock))))) return { data: null, error: { code: "P0001", message: "paid_booking_availability_conflict" } };
      if (w.lockKeys && op.payload?.status === "confirmed" && hit.length) {
        const held = locks.get(op.payload.confirmation_lock_id ?? hit[0].confirmation_lock_id);
        if ((!held || held.released) && locks.get(hit[0].confirmation_lock_id)?.released) return { data: null, error: { code: "27000", message: "tuple to be updated was already modified by an operation triggered by the current command" } };
      }
      for (const r of hit) {
        Object.assign(r, structuredClone(op.payload));
        if (index && "id" in op.payload!) index = bookingIndex(rows);
        else index?.changed(r);
      }
      return { data: hit.length ? { id: hit[0].id } : null };
    }
    const count = hit.length;
    if (op.head) return { data: null, count };
    hit = hit.sort(order).slice(op.from, op.to + 1);
    return { data: op.list ? structuredClone(hit) : hit[0] ? structuredClone(hit[0]) : null, count };
  }
  class Q {
    op: Op;
    constructor(table: string) { this.op = { table, kind: "select", tests: [], head: false, count: false, list: true, from: 0, to: 999, sort: [] }; }
    select(_c?: string, o?: { head?: boolean }) { if (o?.head) this.op.head = true; return this; }
    insert(p: Row) { this.op.kind = "insert"; this.op.payload = p; return this; }
    update(p: Row) { this.op.kind = "update"; this.op.payload = p; return this; }
    private f(k: string, op: string, value: unknown) {
      // Postgres reads "now" on its own clock.
      const v = value === "now" ? new Date(w.clock).toISOString() : value;
      if (index) {
        (this.op.filters ??= []).push([op, k, v]);
        if (op === "eq" && k === "id" && typeof v === "string") this.op.byId = v;
      }
      this.op.tests.push((r) => compare(column(r, k), op, v));
      return this;
    }
    eq(k: string, v: unknown) { return this.f(k, "eq", v); }
    neq(k: string, v: unknown) { return this.f(k, "neq", v); }
    is(k: string, v: unknown) { return this.f(k, "is", v); }
    lt(k: string, v: unknown) { return this.f(k, "lt", v); }
    lte(k: string, v: unknown) { return this.f(k, "lte", v); }
    gt(k: string, v: unknown) { return this.f(k, "gt", v); }
    gte(k: string, v: unknown) { return this.f(k, "gte", v); }
    in(k: string, v: unknown[]) {
      if (index) (this.op.filters ??= []).push(["in", k, v]);
      this.op.tests.push((r) => v.includes(column(r, k)));
      return this;
    }
    or(expr: string) {
      if (index) (this.op.filters ??= []).push(["or", expr]);
      const parts = expr.split(",").map((p) => { const [c, op, ...v] = p.split("."); const val = v.join(".").replace(/^"|"$/g, ""); return (r: Row) => compare(column(r, c), op, val === "null" ? null : val); });
      this.op.tests.push((r) => parts.some((p) => p(r)));
      return this;
    }
    order(k: string, o?: { ascending?: boolean }) { this.op.sort.push([k, o?.ascending !== false]); return this; }
    limit(n: number) { this.op.to = this.op.from + Math.min(n, 1000) - 1; return this; }
    range(a: number, b: number) { this.op.from = a; this.op.to = Math.min(b, a + 999); return this; }
    private go() { return Promise.resolve(w.pause?.(this.op)).then(() => ({ data: null, error: null, ...(w.db ? w.db(this.op, () => run(this.op)) : run(this.op)) })); }
    maybeSingle() { this.op.list = false; return this.go(); }
    single() { this.op.list = false; return this.go(); }
    then<T>(res: (v: Answer) => T, rej?: (e: unknown) => T) { return this.go().then(res, rej); }
  }

  /**
   * What Stripe's API says a refund always has (currency), and the charge it was made from (github.com/stripe/openapi,
   * schema refund). Added to a refund that a test writes by hand; one made by a call has them, and a test can take them away.
   */
  const refundFields = (pi: string): Row => { const c = intents.find((p) => p.id === pi)?.latest_charge; return { object: "refund", currency: c?.currency ?? "sek", charge: c?.id ?? null }; };
  const made = new Set<Row>();
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  /** The intent as Stripe shows it now. */
  const shown = (pi: Row) => {
    const back = refunds.filter((r) => r.payment_intent === pi.id && !["failed", "canceled"].includes(r.status)).reduce((n, r) => n + r.amount, 0);
    return json(w.show(structuredClone({ ...pi, latest_charge: pi.latest_charge && { ...pi.latest_charge, amount_refunded: back, ...("refunded" in pi.latest_charge ? { refunded: pi.latest_charge.refunded || (back > 0 && back === pi.latest_charge.amount_captured) } : {}) } })));
  };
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
        amount: Number(form.get("amount")), amount_received: 0, currency: form.get("currency"), application_fee_amount: null, transfer_data: null, on_behalf_of: null,
        metadata: { booking_id: form.get("metadata[booking_id]"), property_id: form.get("metadata[property_id]"), agent_checkout: form.get("metadata[agent_checkout]") }, latest_charge: null,
      };
      if (status === "requires_action") pi.next_action = { type: "use_stripe_sdk" };
      if (status === "succeeded") take(pi, w.clock);
      w.shape(pi);
      intents.push(pi);
      byIntent?.set(pi.id, pi);
      if (does === "declined") {
        const b = { error: { type: "card_error", code: "card_declined", message: "Your card was declined.", payment_intent: { id: pi.id, status } } };
        keys.set(key, { status: 402, body: b });
        return json(b, 402);
      }
      keys.set(key, { status: 200, body: pi.id });
      return shown(pi);
    }
    /** A list as Stripe pages it: newest first, limit, starting_after, created. */
    const paged = (kind: string, all: Row[]) => {
      const q = (k: string) => u.searchParams.get(k);
      const of = all.filter((x) => (!q("created[gte]") || x.created >= Number(q("created[gte]"))) && (!q("created[lte]") || x.created <= Number(q("created[lte]"))));
      const from = q("starting_after") ? of.findIndex((x) => x.id === q("starting_after")) + 1 : 0;
      const limit = Number(q("limit") ?? 10);
      const data = of.slice(from, from + limit).map((x) => structuredClone(x));
      return json(w.list(kind, { object: "list", data, has_more: from + limit < of.length, url: u.pathname }, u));
    };
    if (u.pathname === "/v1/payment_intents") return paged("payment_intents", [...intents].reverse());
    if (u.pathname === "/v1/events") {
      // Cancellation is a separate positive observation, taken from the ledger, not the GET override.
      if (u.searchParams.get("type") === "payment_intent.canceled") {
        return paged("events", intents.filter((p) => p.status === "canceled" && p.created * 1000 > w.clock - 30 * DAY)
          .map((p) => ({ id: `evt_cancel_${p.id}`, object: "event", type: "payment_intent.canceled",
            livemode: p.livemode, created: p.created, data: { object: structuredClone(p) } })));
      }
      // Events can be listed for 30 days (docs.stripe.com/events/how-events-work).
      return paged("events", intents.filter((p) => p.paid_at !== undefined && p.paid_at > w.clock - 30 * DAY && (u.searchParams.get("type") ?? "payment_intent.succeeded") === "payment_intent.succeeded")
        .sort((a, b) => b.paid_at - a.paid_at).map((p) => ({ id: `evt_${p.id}`, object: "event", type: "payment_intent.succeeded", livemode: p.livemode, created: Math.floor(p.paid_at / 1000), data: { object: structuredClone(p) } })));
    }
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
      const re = { ...refundFields(pi.id), id: `re_${refunds.length + 1}`, payment_intent: pi.id, amount: left, status: w.refundStatus };
      made.add(re);
      refunds.push(re);
      keys.set(key, { status: 200, body: re.id });
      return json(re);
    }
    if (u.pathname === "/v1/refunds") {
      const of = u.searchParams.get("payment_intent");
      return paged("refunds", refunds.filter((r) => r.payment_intent === of).map((r) => (made.has(r) ? r : { ...refundFields(of!), ...r })));
    }
    const pi = byIntent?.get(id) ?? intents.find((p) => p.id === id);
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
    acquireLock: async () => {
      for (const [id, l] of locks) if (l.released) { locks.delete(id); if (w.lockKeys) for (const r of rows) if (r.confirmation_lock_id === id) r.confirmation_lock_id = null; }
      if (locks.size) return { lockError: "conflict" as const };
      const lockId = `lock-${++lockNo}`;
      locks.set(lockId, { released: false });
      return { lockId };
    },
    releaseLock: async (_db: unknown, id: string) => { const l = locks.get(id); if (l) l.released = true; },
    availability: (async (_db: unknown, _p: string, from: string, to: string) => ({
      available: !rows.some((r) => r.check_in_date < to && r.check_out_date > from && (r.status === "confirmed" || (r.status === "pending" && Date.parse(r.expires_at) > w.clock))),
    })) as unknown as MuseBookingDeps["availability"],
    networkProfile: async () => "profile_test_host123",
    // As api/mcp.ts: the receipt from the node, and the channel manager.
    afterConfirmed: (_p: string, id: string, tell?: { receipt: boolean }) => { pinged.push(id); w.pushed.push(id); if (tell?.receipt !== false) w.nodeSends(id); },
  };
  return w;
}
export type World = ReturnType<typeof world>;

/** The charge of a taken payment, with every field Stripe's API says a charge always has (github.com/stripe/openapi, schema charge). */
export const chargeOf = (pi: Row): Row => ({
  id: `ch_${pi.id}`, object: "charge", amount: pi.amount, amount_captured: pi.amount, amount_refunded: 0, captured: true, paid: true, refunded: false,
  status: "succeeded", currency: pi.currency, livemode: pi.livemode, payment_intent: pi.id,
  application_fee: null, application_fee_amount: null, on_behalf_of: null, transfer_data: null,
});

/** Stripe takes the money for an intent. */
export function take(pi: Row, at: number) {
  pi.status = "succeeded";
  pi.amount_received = pi.amount;
  pi.latest_charge = chargeOf(pi);
  pi.paid_at = at;
}
/** A payment that was already taken when its booking ended. */
export async function paidButEnded(w: World): Promise<Row> {
  w.pay[SPT] = "processing";
  await bookStay(ARGS, w.deps);
  w.later(20 * MIN);
  w.expireHolds();
  take(w.intents[0], w.clock);
  return w.row;
}
export const read = async (w: World, row = w.row) => body(await getBooking({ booking_id: row.id, guest_token: row.guest_token }, w.deps));
const bookingsOf = (w: World) => w.rows.map((r) => r.status).join(" + ") || "none";
const paymentsOf = (w: World) => w.intents.map((p) => p.status).join(" + ") || "none";
export const charged = (w: World) => w.intents.filter((p) => p.status === "succeeded").length;

export const report: string[] = [];
/** One row of the report, and what must hold after every scenario. */
export function done(w: World, no: string, simulated: string, expected: string, actual: string, refundedByHost = false) {
  for (const c of w.creates) for (const k of ["application_fee_amount", "transfer_data[destination]", "transfer_data[amount]", "on_behalf_of"]) assert.equal(c.get(k), null, k);
  for (const s of w.sent) assert.equal(s.account, ACCOUNT, `${s.url}: on the host's own account`);
  for (const r of w.rows.filter((x) => x.status === "confirmed")) {
    const pi = w.intents.find((p) => p.id === r.stripe_payment_intent_id)!;
    assert.equal(pi.status, "succeeded", "a confirmed booking is paid");
    assert.equal(pi.amount_received, MINOR);
    if (!refundedByHost) assert.equal(w.refunds.some((x) => x.payment_intent === pi.id), false, "a confirmed booking is not refunded");
    assert.equal(pi.metadata.booking_id, r.id);
  }
  report.push(`| ${no} | ${simulated} | ${expected} | ${actual} | ${bookingsOf(w)} | ${paymentsOf(w)} | ${w.refunds.map((r) => r.status).join(" + ") || "none"} | ${charged(w)} / ${w.refunds.length} |`);
}
