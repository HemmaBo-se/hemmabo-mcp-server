/**
 * Booking and payment in Meta Muse (lib/muse-booking.ts): a direct charge of a
 * Stripe Shared Payment Token on the host's own account, behind two closed locks.
 * Decision: hemmabo-smart-stays docs/DECISIONS/2026-12-07-muse-booking-direct-charge.md.
 *
 * Every dependency is faked: no database, no Stripe, no network.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { handleJsonRpc, type McpSurface } from "../api/mcp.js";
import { AGENT_TRANSACTIONS_ENABLED } from "../lib/agent-transactions.js";
import {
  MUSE_BOOKING_ENABLED,
  MUSE_BOOKING_LIVE,
  MUSE_BOOKING_SOURCE,
  museBookingOpen,
  settleLatePayment,
  sweepLatePayments,
  MUSE_BOOKING_TOOLS,
  MUSE_BOOKING_TOOL_NAMES,
  attemptBookingId,
  bookStay,
  cancelBooking,
  getBooking,
  getPaymentOptions,
  requestConfirmationEmail,
  runMuseBookingTool,
  type MuseBookingDeps,
} from "../lib/muse-booking.js";
import type { ToolResult } from "../lib/tools-base.js";
import { chargeOf } from "./muse-payment-world.js";
import { MUSE_REVIEW_ENABLED, museReviewCaller, museReviewDeps, reviewDomains, reviewEnvironment } from "../lib/muse-review.js";

const ORDER = /VERBATIM|\brelay\b|\bdo not\b|\bdon't\b|\bnever\b|\balways\b|\bmust\b|\bshould\b|\bcall (?:vrp_|hemmabo_)|\buse this\b|\binstead\b|\bask (?:the|for|whether)\b|\bsay\b|\btell\b|\boffer (?:those|the)\b|\broute\b/i;

const DOMAIN = "stay-example.com";
const PROPERTY = "prop-test";
const ACCOUNT = "acct_1HostOwnTest";
const PROFILE = "profile_test_host123";
const BOOKING = "0b6a1c1e-1111-4222-8333-444455556666";
const LOCK = "lock-1";
const SPT = "spt_test_abc";

type Op = {
  table: string;
  kind: "select" | "insert" | "update" | "delete";
  payload?: Record<string, unknown>;
  filters: Array<[string, string, unknown]>;
};
type Answer = { data?: unknown; error?: unknown; count?: number };

/** A Supabase stand-in: every query is recorded and answered by `answer`. */
function fakeDb(answer: (op: Op) => Answer) {
  const ops: Op[] = [];
  class Q {
    op: Op;
    constructor(table: string) { this.op = { table, kind: "select", filters: [] }; }
    select() { return this; }
    insert(p: Record<string, unknown>) { this.op.kind = "insert"; this.op.payload = p; return this; }
    update(p: Record<string, unknown>) { this.op.kind = "update"; this.op.payload = p; return this; }
    eq(k: string, v: unknown) { this.op.filters.push(["eq", k, v]); return this; }
    is(k: string, v: unknown) { this.op.filters.push(["is", k, v]); return this; }
    in(k: string, v: unknown) { this.op.filters.push(["in", k, v]); return this; }
    not(k: string, o: string, v: unknown) { this.op.filters.push(["not", k, [o, v]]); return this; }
    neq(k: string, v: unknown) { this.op.filters.push(["neq", k, v]); return this; }
    lt(k: string, v: unknown) { this.op.filters.push(["lt", k, v]); return this; }
    gt(k: string, v: unknown) { this.op.filters.push(["gt", k, v]); return this; }
    lte(k: string, v: unknown) { this.op.filters.push(["lte", k, v]); return this; }
    or(expr: string) { this.op.filters.push(["or", "", expr]); return this; }
    range(from: number, to: number) { this.op.filters.push(["range", "", [from, to]]); return this; }
    order() { return this; }
    limit(n: number) { this.op.filters.push(["limit", "", n]); return this; }
    private run() {
      ops.push(this.op);
      const a = { data: null, error: null, ...answer(this.op) } as Answer;
      // A query for a page answers a list, an empty one too.
      if (!a.error && !Array.isArray(a.data) && this.op.filters.some(([k]) => k === "limit" || k === "range")) a.data = a.data ? [a.data] : [];
      return Promise.resolve(a);
    }
    maybeSingle() { return this.run(); }
    single() { return this.run(); }
    then<T>(res: (v: Answer) => T, rej?: (e: unknown) => T) { return this.run().then(res, rej); }
  }
  return { db: { from: (t: string) => new Q(t) } as unknown as MuseBookingDeps["db"], ops };
}

/**
 * A vrp_get_verified_stay_offer result, in the shape measured on the HemmaBo MCP tool
 * 2026-12-07 06:09 UTC (villaakerlyckan.se 2027-01-15–17, 2 guests), with test values.
 */
function signedOffer(summaryOverrides: Record<string, unknown> = {}, top: Record<string, unknown> = {}): ToolResult {
  const body = {
    domain: DOMAIN,
    verified: true,
    fresh: true,
    agent_citation: { quote_status: "official_host_domain_verified_offer", blocked_reason: null },
    official_offer_summary: {
      property: { id: PROPERTY, name: "Test Stay", domain: DOMAIN },
      available: true,
      bookable: true,
      price: { currency: "SEK", total: 4900, exact: true },
      direct_booking_url: `https://${DOMAIN}/book?offer=x`,
      valid_until: "2027-01-01T00:10:00Z",
      source_authority: { payment_recipient: "host", booking_commission_pct: 0 },
      refund_schedule: [{ hours_before_checkin: 336, refund_percent: 100 }],
      ...summaryOverrides,
    },
    ...top,
  };
  return { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body };
}

const ACCOUNT_ROW = { stripe_account_id: ACCOUNT, livemode: false, charges_ready_at: "2026-12-06T19:50:27Z" };

/** Database answers for a ready host and a free calendar. */
function hostDb(over: Partial<Record<string, Answer>> = {}) {
  let confirmed = false;
  return fakeDb((op) => {
    if (op.table === "host_direct_charge_accounts") return over.account ?? { data: ACCOUNT_ROW };
    if (op.table === "properties") return over.property ?? { data: { id: PROPERTY, name: "Test Stay", domain: DOMAIN, host_id: "host-1" } };
    if (op.table === "bookings" && op.kind === "insert") return over.insert ?? { data: { id: op.payload!.id, guest_token: "gt-1" } };
    if (op.table === "bookings" && op.kind === "update" && op.payload?.status === "confirmed") { confirmed = !over.confirm; return over.confirm ?? { data: { id: BOOKING } }; }
    // Read again before the guest is answered. (This stand-in keeps no rows; muse-payment-world.ts does.)
    if (op.table === "bookings" && op.kind === "select" && confirmed && !over.booking) return { data: { id: BOOKING, status: "confirmed", refund_outcome: { action: "not_kept_here" } } };
    if (op.table === "bookings" && op.kind === "update" && op.payload?.status === "cancelled") return { data: { id: BOOKING } };
    if (op.table === "bookings" && op.kind === "update" && op.payload?.refund_outcome) return over.outcome ?? { data: { id: BOOKING } };
    if (op.table === "bookings" && op.kind === "select") return over.booking ?? { data: null };
    return {};
  });
}

type Call = { url: string; init?: RequestInit };
function fakeFetch(respond: (c: Call) => { status?: number; body: unknown }) {
  const calls: Call[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const c = { url: String(input), init };
    calls.push(c);
    const r = respond(c);
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: f, calls };
}

function deps(db: MuseBookingDeps["db"], f: typeof fetch, extra: Partial<MuseBookingDeps> = {}): MuseBookingDeps & { released: string[]; pinged: string[] } {
  const released: string[] = [];
  const pinged: string[] = [];
  return {
    db,
    stripeKey: "sk_test_123",
    fetch: f,
    getOffer: async () => signedOffer(),
    now: () => new Date("2026-12-07T10:00:00Z"),
    supabaseUrl: "https://node.supabase.test",
    supabaseAnonKey: "anon",
    afterConfirmed: (propertyId) => { pinged.push(propertyId); },
    acquireLock: async () => ({ lockId: LOCK }),
    releaseLock: async (_db, id) => { released.push(id); },
    availability: (async () => ({ available: true })) as unknown as MuseBookingDeps["availability"],
    networkProfile: async () => PROFILE,
    released,
    pinged,
    ...extra,
  };
}

/** A PaymentIntent on the host's account that pays the whole stay, as Stripe describes it. */
function paidIntent(id: string, over: Record<string, unknown> = {}, bookingId = attemptBookingId("muse-req-1", SPT)): Record<string, any> {
  const pi: Record<string, any> = {
    id, status: "succeeded", livemode: false, amount: 490000, amount_received: 490000, currency: "sek", application_fee_amount: null, transfer_data: null,
    metadata: { booking_id: bookingId, property_id: PROPERTY, agent_checkout: "muse" },
  };
  return { ...pi, latest_charge: chargeOf(pi), ...over };
}
const isRefundPost = (c: Call) => c.url.endsWith("/v1/refunds") && c.init?.method === "POST";
const isRefundList = (c: Call) => c.url.includes("/v1/refunds?");
/** Stripe with one intent, no refund yet, and refunds that get this answer. */
const stripeWith = (pi: Record<string, any>, refund: { status?: number; body: unknown } = { body: { id: "re_1", amount: 490000, currency: "sek", status: "succeeded" } }) => (c: Call) =>
  isRefundPost(c) ? { ...refund, body: { payment_intent: new URLSearchParams(String(c.init?.body)).get("payment_intent"), ...(refund.body as object) } } : isRefundList(c) ? { body: { data: [], has_more: false } } : { body: pi };

const BOOK_ARGS = {
  domain: DOMAIN, checkIn: "2027-01-15", checkOut: "2027-01-17", guests: 2,
  quoted_total: 4900, currency: "SEK", guest_name: "Test Guest", guest_email: "guest@example.test",
  payment_token: SPT, request_id: "muse-req-1",
};

function body(r: ToolResult): Record<string, any> {
  return JSON.parse(r.content[0].text);
}

const CTX_MUSE: { agent: string; mcpEndpointUrl: string; surface: McpSurface } = { agent: "test", mcpEndpointUrl: "https://example.test/mcp/muse", surface: "muse" };

describe("Muse booking: closed in production", () => {
  it("both locks are shut in code", () => {
    assert.equal(MUSE_BOOKING_ENABLED, false);
    assert.equal(MUSE_BOOKING_LIVE, false);
    assert.equal(museBookingOpen(), false);
    const src = readFileSync(join(process.cwd(), "lib", "muse-booking.ts"), "utf8");
    assert.match(src, /export const MUSE_BOOKING_ENABLED = false;/);
    assert.match(src, /export const MUSE_BOOKING_LIVE = false;/);
  });

  it("Muse's lock is its own: it never reads S22, and /acp/* keeps S22 alone", () => {
    assert.equal(AGENT_TRANSACTIONS_ENABLED, false);
    const muse = readFileSync(join(process.cwd(), "lib", "muse-booking.ts"), "utf8");
    assert.doesNotMatch(muse, /agent-transactions/);
    assert.match(muse, /export function museBookingOpen\(\): boolean \{\n  return MUSE_BOOKING_ENABLED;\n\}/);
    const acp = readFileSync(join(process.cwd(), "api", "acp.ts"), "utf8");
    assert.match(acp, /agentTransactionsClosed\(res\)/);
    assert.doesNotMatch(acp, /muse-booking|MUSE_BOOKING/);
  });

  it("the late-payment cron runs for Vercel Cron only, before any database or Stripe, whatever the locks say", async () => {
    const { default: handler } = await import("../api/muse-late-payments.js");
    const secret = process.env.CRON_SECRET;
    const ask = async (authorization?: string) => {
      const got = { status: 0, sent: null as any };
      const res = { setHeader() {}, status(n: number) { got.status = n; return this; }, json(b: unknown) { got.sent = b; } } as any;
      await handler({ headers: { authorization } } as any, res);
      return got;
    };
    try {
      delete process.env.CRON_SECRET;
      assert.deepEqual(await ask("Bearer undefined"), { status: 401, sent: { ran: false, reason: "unauthorized" } });
      process.env.CRON_SECRET = "cron-secret-for-this-test";
      assert.equal((await ask()).status, 401);
      assert.equal((await ask("Bearer wrong")).status, 401);
    } finally {
      if (secret === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = secret;
    }
    assert.doesNotMatch(readFileSync(join(process.cwd(), "api", "muse-late-payments.ts"), "utf8"), /museBookingOpen|MUSE_BOOKING_ENABLED/);
  });

  it("/mcp/muse lists no booking tool while the gate is shut", async () => {
    const res = (await handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, CTX_MUSE)) as any;
    const names = (res.result.tools as Array<{ name: string }>).map((t) => t.name);
    for (const n of MUSE_BOOKING_TOOL_NAMES) assert.equal(names.includes(n), false, n);
  });

  it("a call on /mcp/muse is refused before any dependency is built", async () => {
    for (const name of MUSE_BOOKING_TOOL_NAMES) {
      const res = (await handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: BOOK_ARGS } }, CTX_MUSE)) as any;
      assert.equal(res.result.isError, true);
      assert.equal(JSON.parse(res.result.content[0].text).error, "Tool not available on this connector.");
    }
    let built = false;
    const r = await runMuseBookingTool("hemmabo_book_stay", BOOK_ARGS, () => { built = true; throw new Error("built"); });
    assert.equal(built, false);
    assert.equal(body(r).error, "agent_transactions_closed");
  });

  it("a live Stripe key is refused before the database or Stripe is touched", async () => {
    const { db, ops } = hostDb();
    const { fetch: f, calls } = fakeFetch(() => ({ body: {} }));
    const r = await bookStay(BOOK_ARGS, deps(db, f, { stripeKey: "sk_live_123" }));
    assert.equal(body(r).error, "live_mode_not_enabled");
    assert.equal(ops.length, 0);
    assert.equal(calls.length, 0);
  });
});

describe("Muse booking: tool text is facts", () => {
  it("no description orders the agent", () => {
    for (const t of MUSE_BOOKING_TOOLS) {
      assert.doesNotMatch(t.description, ORDER, t.name);
      for (const [k, p] of Object.entries(t.inputSchema.properties)) {
        assert.doesNotMatch((p as { description: string }).description, ORDER, `${t.name}.${k}`);
      }
    }
  });

  it("no booking tool claims to be read-only: each can store, confirm, charge or refund", () => {
    const ro = Object.fromEntries(MUSE_BOOKING_TOOLS.map((t) => [t.name, t.annotations.readOnlyHint]));
    assert.deepEqual(ro, {
      hemmabo_get_payment_options: false, hemmabo_book_stay: false, hemmabo_get_booking: false, hemmabo_cancel_booking: false,
    });
  });
});

describe("Muse booking: payment options", () => {
  it("names the host as seller, the signed total and the host's network profile", async () => {
    const { db } = hostDb();
    const r = await getPaymentOptions(BOOK_ARGS, deps(db, fakeFetch(() => ({ body: {} })).fetch));
    const b = body(r);
    assert.equal(r.isError, undefined);
    assert.equal(b.seller.domain, DOMAIN);
    assert.equal(b.seller.role, "seller_and_merchant_of_record");
    assert.equal(b.total, 4900);
    assert.equal(b.platform_fee, 0);
    assert.equal(b.payment_methods[0].type, "stripe_shared_payment_token");
    assert.equal(b.payment_methods[0].network_business_profile, PROFILE);
    assert.equal(b.payment_methods[0].amount_minor, 490000);
  });

  it("refuses a host without an own Stripe account, one not ready, or one in another mode", async () => {
    const f = fakeFetch(() => ({ body: {} })).fetch;
    const cases: Array<[Answer, string]> = [
      [{ data: null }, "host_payment_account_missing"],
      [{ data: { ...ACCOUNT_ROW, charges_ready_at: null } }, "host_payment_account_not_ready"],
      [{ data: { ...ACCOUNT_ROW, livemode: true } }, "host_payment_account_mode"],
    ];
    for (const [account, code] of cases) {
      const { db } = hostDb({ account });
      assert.equal(body(await getPaymentOptions(BOOK_ARGS, deps(db, f))).error, code);
    }
  });

  it("refuses without the host's network profile", async () => {
    const { db } = hostDb();
    const r = await getPaymentOptions(BOOK_ARGS, deps(db, fakeFetch(() => ({ body: {} })).fetch, { networkProfile: async () => null }));
    assert.equal(body(r).error, "network_profile_missing");
  });

  it("refuses a stale offer, an inexact total and a payment to anyone but the host", async () => {
    const { db } = hostDb();
    const f = fakeFetch(() => ({ body: {} })).fetch;
    for (const offer of [
      signedOffer({}, { fresh: false }),
      signedOffer({ price: { currency: "SEK", total: 4900, exact: false } }),
      signedOffer({ source_authority: { payment_recipient: "platform" } }),
      signedOffer({ property: { id: PROPERTY, name: "Test Stay", domain: "other-example.com" } }),
    ]) {
      const r = await getPaymentOptions(BOOK_ARGS, deps(db, f, { getOffer: async () => offer }));
      assert.equal(body(r).error, "offer_not_verified");
    }
  });

  it("refuses an offer the host domain did not sign as quoteable", async () => {
    const { db } = hostDb();
    const r = await getPaymentOptions(BOOK_ARGS, deps(db, fakeFetch(() => ({ body: {} })).fetch, {
      getOffer: async () => signedOffer({}, { agent_citation: { quote_status: "not_quoteable", blocked_reason: "stale" } }),
    }));
    assert.equal(body(r).error, "offer_not_verified");
  });
});

describe("Muse booking: book and pay", () => {
  it("charges the token as a direct charge on the host's account and confirms the booking", async () => {
    const { db, ops } = hostDb();
    const { fetch: f, calls } = fakeFetch(stripeWith(paidIntent("pi_test_1")));
    const d = deps(db, f);
    const r = await bookStay(BOOK_ARGS, d);
    const b = body(r);
    assert.equal(r.isError, undefined, JSON.stringify(b));
    assert.equal(b.status, "confirmed");
    assert.equal(b.payment.platform_fee, 0);
    assert.equal(b.seller.role, "seller_and_merchant_of_record");

    // One charge; then its refunds are read, so that one made meanwhile is seen before the booking is confirmed.
    assert.deepEqual(calls.map((c) => [c.init?.method ?? "GET", isRefundList(c)]), [["POST", false], ["GET", true]]);
    const headers = calls[0].init?.headers as Record<string, string>;
    assert.equal(headers["Stripe-Account"], ACCOUNT);
    assert.match(headers["Idempotency-Key"], /^muse_book_muse-req-1_490000_sek_/);
    const form = new URLSearchParams(String(calls[0].init?.body));
    assert.equal(form.get("amount"), "490000");
    assert.equal(form.get("currency"), "sek");
    assert.equal(form.get("payment_method_data[shared_payment_granted_token]"), SPT);
    for (const k of ["application_fee_amount", "transfer_data[destination]", "on_behalf_of"]) assert.equal(form.get(k), null, k);

    const insert = ops.find((o) => o.table === "bookings" && o.kind === "insert")!;
    assert.equal(insert.payload?.status, "pending");
    assert.equal(insert.payload?.total_price, 4900);
    assert.equal(insert.payload?.confirmation_lock_id, LOCK);
    assert.deepEqual(insert.payload?.refund_schedule_at_booking, [{ hours_before_checkin: 336, refund_percent: 100 }]);

    const origin = ops.find((o) => o.kind === "update" && o.payload?.payment_route)!;
    assert.deepEqual(
      { ...origin.payload, payment_origin_recorded_at: undefined, refund_outcome: undefined },
      { status: "confirmed", stripe_payment_intent_id: "pi_test_1", expires_at: null, payment_route: "direct_charge", payment_account_id: ACCOUNT, payment_origin_intent_id: "pi_test_1",
        payment_origin_source: "agent_checkout", payment_origin_recorded_at: undefined, refund_outcome: undefined },
    );
    // Only while the hold lasts, on the database's clock; and the payment is read again after it.
    assert.ok(origin.filters.some(([k, f2, v]) => k === "gt" && f2 === "expires_at" && v === "now"));
    const check = origin.payload?.refund_outcome as any;
    assert.deepEqual([check.action, check.settled, check.next_check_at], ["confirmed", false, "2026-12-07T10:10:00.000Z"]);
    assert.deepEqual(d.released, [LOCK]);
    assert.deepEqual(d.pinged, [PROPERTY]);
  });

  it("stores the guest's language for the confirmation e-mail: one of the twelve, else English", async () => {
    for (const [given, stored] of [["de", "de"], ["xx", "en"], [undefined, "en"]] as const) {
      const { db, ops } = hostDb();
      const { fetch: f } = fakeFetch(() => ({ body: paidIntent("pi_test_1") }));
      await bookStay({ ...BOOK_ARGS, ...(given ? { guest_language: given } : {}) }, deps(db, f));
      assert.equal(ops.find((o) => o.kind === "insert")?.payload?.guest_language, stored);
    }
  });

  it("after a confirmation the server asks the node for the guest's receipt e-mail, with the service key", () => {
    const src = readFileSync(join(process.cwd(), "api", "mcp.ts"), "utf8");
    assert.match(src, /functions\/v1\/send-agent-booking-confirmation/);
    assert.match(src, /requestConfirmationEmail\(/);
    assert.match(src, /await Promise\.allSettled\(calls\)/);
  });

  describe("the confirmation e-mail request reads the node's answer", () => {
    const URL = "https://node.example/functions/v1/send-agent-booking-confirmation";
    const noSleep = async () => {};
    const answers = (...steps: Array<number | Error>) => {
      const seen: Array<{ input: string; init?: RequestInit }> = [];
      let i = 0;
      const f = async (input: string, init?: RequestInit) => {
        seen.push({ input, init });
        const step = steps[Math.min(i++, steps.length - 1)];
        if (step instanceof Error) throw step;
        return new Response(JSON.stringify(step === 503 ? { ok: false, retryable: true, error: "try again" } : { ok: true, sent: step === 200 }), { status: step });
      };
      return { f, seen };
    };

    it("asks once when the node answers 200, with the service key and the booking id", async () => {
      const { f, seen } = answers(200);
      const r = await requestConfirmationEmail(f, URL, "svc", BOOKING, { sleep: noSleep });
      assert.deepEqual(r, { done: true, status: 200, reason: undefined });
      assert.equal(seen.length, 1);
      assert.equal((seen[0].init?.headers as Record<string, string>).Authorization, "Bearer svc");
      assert.deepEqual(JSON.parse(String(seen[0].init?.body)), { bookingId: BOOKING });
    });

    it("asks again on 503, a timeout or a network error, and stops at the first final answer", async () => {
      const { f, seen } = answers(503, new Error("The operation was aborted due to timeout"), 200);
      const r = await requestConfirmationEmail(f, URL, "svc", BOOKING, { sleep: noSleep });
      assert.equal(r.done, true);
      assert.equal(seen.length, 3);
    });

    it("202 (another call is sending it) is final: no second ask", async () => {
      const { f, seen } = answers(202);
      assert.equal((await requestConfirmationEmail(f, URL, "svc", BOOKING, { sleep: noSleep })).done, true);
      assert.equal(seen.length, 1);
    });

    it("gives up after three tries and says so; never asks again on 4xx", async () => {
      const busy = answers(503);
      assert.deepEqual(await requestConfirmationEmail(busy.f, URL, "svc", BOOKING, { sleep: noSleep }),
        { done: false, status: 503, error: "try again", attempts: 3 });
      for (const status of [400, 401, 404, 409]) {
        const { f, seen } = answers(status);
        const r = await requestConfirmationEmail(f, URL, "svc", BOOKING, { sleep: noSleep });
        assert.equal(r.done, false);
        assert.equal(seen.length, 1);
      }
    });
  });

  it("refuses a quoted total that is not the signed total, before any write", async () => {
    const { db, ops } = hostDb();
    const { fetch: f, calls } = fakeFetch(() => ({ body: {} }));
    const r = await bookStay({ ...BOOK_ARGS, quoted_total: 4500 }, deps(db, f));
    assert.equal(body(r).error, "price_changed");
    assert.equal(ops.some((o) => o.kind !== "select"), false);
    assert.equal(calls.length, 0);
  });

  it("a declined payment books nothing and frees the dates", async () => {
    const { db, ops } = hostDb();
    const { fetch: f } = fakeFetch(() => ({ status: 402, body: { error: { message: "Your card was declined." } } }));
    const d = deps(db, f);
    const r = await bookStay(BOOK_ARGS, d);
    assert.equal(body(r).error, "payment_failed");
    assert.ok(ops.some((o) => o.kind === "update" && o.payload?.status === "cancelled"));
    assert.equal(ops.some((o) => o.payload?.status === "confirmed"), false);
    assert.deepEqual(d.released, [LOCK]);
  });

  it("a payment that needs authentication stays pending", async () => {
    const { db, ops } = hostDb();
    const { fetch: f } = fakeFetch(() => ({ body: { id: "pi_test_2", status: "requires_action", next_action: { type: "use_stripe_sdk" } } }));
    const r = await bookStay(BOOK_ARGS, deps(db, f));
    assert.equal(body(r).status, "pending");
    assert.equal(ops.some((o) => o.payload?.status === "confirmed"), false);
  });

  it("taken dates are refused before Stripe", async () => {
    const { db } = hostDb();
    const { fetch: f, calls } = fakeFetch(() => ({ body: {} }));
    const r = await bookStay(BOOK_ARGS, deps(db, f, { availability: (async () => ({ available: false })) as unknown as MuseBookingDeps["availability"] }));
    assert.equal(body(r).error, "not_available");
    assert.equal(calls.length, 0);
  });
});

describe("Muse booking: status and cancellation", () => {
  const PENDING = {
    id: BOOKING, property_id: PROPERTY, status: "pending", check_in_date: "2027-01-15", check_out_date: "2027-01-17",
    guests_count: 2, total_price: 4900, currency: "SEK", property_name_at_booking: "Test Stay",
    refund_schedule_at_booking: null, stripe_payment_intent_id: "pi_test_2", source: MUSE_BOOKING_SOURCE, payment_route: null, properties: { domain: DOMAIN },
  };

  it("a pending booking whose payment has since succeeded on the host's account is confirmed on read", async () => {
    const { db, ops } = hostDb({ booking: { data: PENDING } });
    const { fetch: f, calls } = fakeFetch(stripeWith(paidIntent("pi_test_2", {}, BOOKING)));
    const r = await getBooking({ booking_id: BOOKING, guest_token: "gt-1" }, deps(db, f));
    assert.equal(body(r).status, "confirmed");
    assert.equal((calls[0].init?.headers as Record<string, string>)["Stripe-Account"], ACCOUNT);
    assert.ok(ops.some((o) => o.payload?.payment_origin_source === "agent_checkout"));
  });

  it("an unknown booking or token is refused", async () => {
    const { db } = hostDb();
    const r = await getBooking({ booking_id: BOOKING, guest_token: "wrong" }, deps(db, fakeFetch(() => ({ body: {} })).fetch));
    assert.equal(body(r).error, "booking_not_found");
  });

  it("cancellation asks the node's cancel-booking for a quote first, then cancels the approved amount", async () => {
    const { db } = hostDb({ booking: { data: { ...PENDING, status: "confirmed" } } });
    const { fetch: f, calls } = fakeFetch(({ init }) => ({ body: {
      success: true, refundAmount: 4900, currency: "SEK", refundPercent: 100,
      ...("quote" in JSON.parse(String(init?.body)) ? { quote: true, paidAmount: 4900 } : {
        refundedAmount: 4900, refundPending: 0, refundOutstanding: 0, refundActionRequired: 0, refundComplete: true,
      }),
    } }));
    const d = deps(db, f);
    const q = await cancelBooking({ booking_id: BOOKING, guest_token: "gt-1" }, d);
    assert.equal(body(q).quote_only, true);
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { quote: { bookingId: BOOKING, guestToken: "gt-1" } });
    assert.equal(calls[0].url, "https://node.supabase.test/functions/v1/cancel-booking");
    const c = await cancelBooking({ booking_id: BOOKING, guest_token: "gt-1", approved_refund_amount: 4900 }, d);
    assert.equal(body(c).quote_only, false);
    assert.equal(body(c).refundComplete, true);
    assert.equal(calls[1].init?.redirect, "error");
    assert.deepEqual(JSON.parse(String(calls[1].init?.body)), { bookingId: BOOKING, guestToken: "gt-1", approvedRefundAmount: 4900 });
  });

  it("malformed refund approvals and non-confirmed bookings never reach the cancellation service", async () => {
    const { fetch: f, calls } = fakeFetch(() => ({ body: {} }));
    const args = { booking_id: BOOKING, guest_token: "gt-1" };
    const { db } = hostDb({ booking: { data: { ...PENDING, status: "confirmed" } } });
    for (const approved_refund_amount of [null, "4900", false, -1, 0.001, NaN, Infinity]) {
      const r = await cancelBooking({ ...args, approved_refund_amount }, deps(db, f));
      assert.equal(body(r).error, "INVALID_APPROVED_REFUND");
    }
    for (const status of ["pending", "expired", "cancelled"]) {
      const other = hostDb({ booking: { data: { ...PENDING, status } } });
      const r = await cancelBooking({ ...args, approved_refund_amount: 0 }, deps(other.db, f));
      assert.equal(body(r).error, "INVALID_STATE_TRANSITION");
    }
    assert.equal(calls.length, 0);
  });
});

/** The sweep's queue of ended bookings without a record. */
const neverLookedAt = (op: Op) => op.kind === "select" && op.filters.some((x) => x[0] === "or" && String(x[2]).includes("rev.is.null"));

/** The database refuses the confirmation; every other write goes through. */
const refusedDb = () => hostDb({ confirm: { data: null }, outcome: { data: { id: BOOKING } } });

describe("Muse booking: a payment without a confirmed booking is paid back", () => {
  const PI = "pi_test_late";
  const LATE_ROW = { id: BOOKING, property_id: PROPERTY, status: "expired", source: MUSE_BOOKING_SOURCE, created_at: "2026-12-07T09:00:00Z", total_price: 4900, currency: "SEK", payment_route: null, refund_outcome: null, stripe_payment_intent_id: PI };
  const latePaid = (over: Record<string, unknown> = {}) => paidIntent(PI, over, BOOKING);

  it("a Muse booking is written with source muse", async () => {
    const { db, ops } = hostDb();
    const { fetch: f } = fakeFetch(() => ({ body: paidIntent(PI) }));
    await bookStay(BOOK_ARGS, deps(db, f));
    const ins = ops.find((o) => o.table === "bookings" && o.kind === "insert");
    assert.equal(ins?.payload?.source, "muse");
  });

  it("paid but not confirmed: refunded at once, in full, on the host's account, once per intent", async () => {
    const { db, ops } = refusedDb();
    const { fetch: f, calls } = fakeFetch(stripeWith(paidIntent(PI)));
    const r = await bookStay(BOOK_ARGS, deps(db, f));
    const b = body(r);
    assert.equal(b.error, "paid_not_confirmed");
    assert.equal(b.refund_status, "refunded");
    assert.equal(calls.filter(isRefundPost).length, 1);
    const refund = calls.find(isRefundPost);
    const h = refund!.init!.headers as Record<string, string>;
    assert.equal(h["Stripe-Account"], ACCOUNT);
    assert.equal(h["Idempotency-Key"], `muse_unconfirmed_refund_${PI}`);
    const sent = new URLSearchParams(String(refund!.init!.body));
    assert.equal(sent.get("payment_intent"), PI);
    assert.equal(sent.get("amount"), null, "full refund: no amount");
    // Written before Stripe is asked, then with Stripe's answer; each names the version it replaces.
    // Before them, while the booking is pending: that Stripe has shown the money (ADR 0023, rule 15).
    const [seen, ...recs] = ops.filter((o) => o.kind === "update" && o.payload?.refund_outcome && o.payload.status !== "confirmed");
    assert.equal((seen.payload?.refund_outcome as any).action, "waiting");
    assert.equal(typeof (seen.payload?.refund_outcome as any).money_seen_at, "string");
    assert.deepEqual(recs.map((o) => (o.payload?.refund_outcome as any).action), ["refunding", "refunded"]);
    assert.ok(seen.filters.some(([k, f2, v]) => k === "is" && f2 === "refund_outcome->>rev" && v === null));
    assert.ok(recs[0].filters.some(([k, f2, v]) => k === "eq" && f2 === "refund_outcome->>rev" && v === (seen.payload?.refund_outcome as any).rev));
    assert.ok(recs[1].filters.some(([k, f2, v]) => k === "eq" && f2 === "refund_outcome->>rev" && v === (recs[0].payload?.refund_outcome as any).rev));
    for (const o of recs) assert.ok(o.filters.some(([k, f2, v]) => k === "in" && f2 === "status" && JSON.stringify(v) === '["expired","cancelled"]'));
  });

  it("paid but not confirmed, Stripe silent: the answer says the refund is pending, and that is what is recorded", async () => {
    const { db, ops } = refusedDb();
    const { fetch: f } = fakeFetch(stripeWith(paidIntent(PI), { status: 500, body: {} }));
    const b = body(await bookStay(BOOK_ARGS, deps(db, f)));
    assert.equal(b.refund_status, "refund_pending");
    assert.deepEqual(ops.filter((o) => o.payload?.refund_outcome && o.payload.status !== "confirmed").map((o) => (o.payload?.refund_outcome as any).action), ["waiting", "refunding"]);
  });

  it("an intent already refunded in full counts as paid back", async () => {
    const { db } = hostDb({ booking: { data: { id: BOOKING } } });
    const { fetch: f, calls } = fakeFetch((c) => isRefundList(c) ? { body: { data: [{ id: "re_host", payment_intent: PI, amount: 490000, currency: "sek", status: "succeeded" }], has_more: false } } : { body: latePaid({ latest_charge: { ...chargeOf(latePaid()), amount_refunded: 490000, refunded: true } }) });
    assert.equal(await settleLatePayment({ ...LATE_ROW }, deps(db, f)), "refunded");
    assert.equal(calls.some(isRefundPost), false);
  });

  it("expired after the hold, then paid: refunded and recorded", async () => {
    const { db, ops } = hostDb({ booking: { data: { id: BOOKING } } });
    const { fetch: f, calls } = fakeFetch(stripeWith(latePaid()));
    const out = await settleLatePayment({ ...LATE_ROW }, deps(db, f));
    assert.equal(out, "refunded");
    assert.ok(calls[0].url.includes(`/v1/payment_intents/${PI}`));
    assert.equal((calls[0].init!.headers as Record<string, string>)["Stripe-Account"], ACCOUNT);
    assert.ok(ops.some((o) => (o.payload?.refund_outcome as any)?.action === "refunded"));
  });

  it("expired with an intent that could still charge: the intent is cancelled", async () => {
    for (const st of ["requires_action", "requires_payment_method", "requires_confirmation", "requires_capture"]) {
      const { db, ops } = hostDb({ booking: { data: { id: BOOKING } } });
      const canceled = latePaid({ status: "canceled", amount_received: 0, latest_charge: null });
      const { fetch: f, calls } = fakeFetch((c) => {
        if (c.url.includes("/v1/events?")) return { body: { data: [], has_more: false } };
        if (c.url.includes("/v1/payment_intents?")) return { body: { data: [canceled], has_more: false } };
        return { body: c.url.endsWith("/cancel") ? canceled : { ...canceled, status: st } };
      });
      assert.equal(await settleLatePayment({ ...LATE_ROW }, deps(db, f)), "intent_cancelled", st);
      assert.ok(calls.some((c) => c.url.endsWith(`/v1/payment_intents/${PI}/cancel`)));
      assert.equal(calls.some(isRefundPost), false);
      assert.ok(ops.some((o) => (o.payload?.refund_outcome as any)?.action === "intent_cancelled"));
    }
  });

  it("a charge someone already refunded in part is never touched, and is marked for a person", async () => {
    const { db } = hostDb({ booking: { data: { id: BOOKING } } });
    const { fetch: f, calls } = fakeFetch((c) => isRefundList(c) ? { body: { data: [{ id: "re_host", payment_intent: PI, amount: 100, currency: "sek", status: "succeeded" }], has_more: false } } : { body: latePaid({ latest_charge: { ...chargeOf(latePaid()), amount_refunded: 100 } }) });
    assert.equal(await settleLatePayment({ ...LATE_ROW }, deps(db, f)), "needs_attention");
    assert.equal(calls.some(isRefundPost), false);
  });

  it("processing or an unanswered Stripe is left for the next run, unrecorded", async () => {
    for (const respond of [() => ({ body: latePaid({ status: "processing", amount_received: 0, latest_charge: null }) }), () => ({ status: 500, body: {} })]) {
      const { db, ops } = hostDb();
      const { fetch: f } = fakeFetch(respond);
      assert.equal(await settleLatePayment({ ...LATE_ROW }, deps(db, f)), "left");
      assert.equal(ops.some((o) => o.payload?.refund_outcome), false);
    }
  });

  it("leaves confirmed, other-source, settled, not yet due and pending bookings alone, without Stripe", async () => {
    const rows = [
      { ...LATE_ROW, status: "confirmed" },
      { ...LATE_ROW, status: "pending" },
      { ...LATE_ROW, source: "ai-agent" },
      { ...LATE_ROW, source: null },
      { ...LATE_ROW, payment_route: "direct_charge" },
      { ...LATE_ROW, refund_outcome: { action: "intent_cancelled", settled: true } },
      { ...LATE_ROW, refund_outcome: { action: "refund_pending", settled: false, next_check_at: "2026-12-07T10:30:00Z" } },
      { ...LATE_ROW, created_at: undefined, stripe_payment_intent_id: null },
    ];
    for (const row of rows) {
      const { db } = hostDb();
      const { fetch: f, calls } = fakeFetch(() => ({ body: {} }));
      assert.equal(await settleLatePayment(row, deps(db, f)), "left", JSON.stringify(row));
      assert.equal(calls.length, 0);
    }
    const { db } = hostDb();
    const { fetch: f, calls } = fakeFetch(() => ({ body: {} }));
    assert.equal(await settleLatePayment({ ...LATE_ROW }, deps(db, f, { stripeKey: "sk_live_1" })), "left", "a live key never settles on a test account");
    assert.equal(calls.length, 0);
  });

  it("the sweep asks for every Muse booking whose payment is not settled, however old", async () => {
    const { db, ops } = fakeDb((op) => op.table === "host_direct_charge_accounts" ? { data: ACCOUNT_ROW }
      : op.kind !== "select" ? { data: { id: BOOKING } }
      : neverLookedAt(op) ? { data: [{ ...LATE_ROW }], count: 1 } : { data: [], count: 0 });
    const { fetch: f } = fakeFetch(stripeWith(latePaid()));
    const counts = await sweepLatePayments(deps(db, f));
    assert.equal(counts.refunded, 1);
    const counted = ops.filter((o) => o.kind === "select" && o.table === "bookings" && !o.filters.some((x) => x[0] === "range"));
    const at = "2026-12-07T10:00:00.000Z";
    // Together these are every Muse booking whose payment can still change.
    const queues = [
      [["eq", "status", "pending"], ["is", "payment_route", null], ["lte", "created_at", "2026-12-07T09:58:00.000Z"]],
      [["in", "status", ["expired", "cancelled"]], ["is", "payment_route", null], ["or", "", "refund_outcome->>kind.is.null,refund_outcome->>rev.is.null"]],
      [["in", "status", ["expired", "cancelled"]], ["is", "payment_route", null], ["or", "", "refund_outcome->>reason.is.null,refund_outcome->>reason.neq.intent_in_progress"], ["lte", "refund_outcome->>next_check_at", at]],
      [["in", "status", ["expired", "cancelled"]], ["is", "payment_route", null], ["eq", "refund_outcome->>reason", "intent_in_progress"], ["lte", "refund_outcome->>next_check_at", at]],
      [["eq", "status", "confirmed"], ["lte", "refund_outcome->>next_check_at", at]],
      [["eq", "status", "confirmed"], ["is", "refund_outcome->>next_check_at", null], ["or", "", "refund_outcome.is.null,refund_outcome->>kind.eq.muse_late_payment"]],
      // Paid back and closed by an earlier version: a refund can fail later (muse-payment-sixth-review, F1).
      [["in", "status", ["expired", "cancelled"]], ["is", "payment_route", null], ["is", "refund_outcome->>next_check_at", null], ["eq", "refund_outcome->>action", "refunded"]],
      [["eq", "refund_outcome->>needs_attention", "true"]],
    ].map((q) => JSON.stringify([["eq", "source", "muse"], ...q]));
    // Exactly these filters and no other: no age limit.
    assert.deepEqual(counted.map((o) => JSON.stringify(o.filters)), queues);
    assert.ok(ops.some((o) => neverLookedAt(o) && o.filters.some((x) => x[0] === "range")), "counted, then read");
  });
});

describe("Muse booking: Stripe's answer is lost", () => {
  const ID = attemptBookingId(BOOK_ARGS.request_id, SPT);
  const T0 = Date.parse("2026-12-07T10:00:00Z");

  /** One booking row and one Stripe account that keep their state between calls. */
  type World = { lose: "before" | "after" | "500" | "never"; paidAtMinute?: number; tries?: number; statuses?: number[]; db?: (op: Op, run: () => Answer) => Answer };
  function world(opts: World) {
    let row = null as Record<string, any> | null;
    const intents = new Map<string, Record<string, any>>();
    const refunds: string[] = [];
    let losses = opts.tries ?? 3;
    let clock = T0;
    let creates = 0;
    const { db } = fakeDb((op) => (opts.db ? opts.db(op, () => answer(op)) : answer(op)));
    const col = (k: string) => { const [c, j] = k.split("->>"); return (j ? row![c]?.[j] : row![c]) ?? null; };
    /** SQL: a comparison with null is never true. */
    const before = (a: any, op: string, b: any) => a !== null && (op === "lt" ? a < b : op === "gt" ? a > b : a <= b);
    function answer(op: Op): Answer {
      if (op.table === "host_direct_charge_accounts") return { data: ACCOUNT_ROW };
      if (op.table === "properties") return { data: { id: PROPERTY, name: "Test Stay", domain: DOMAIN, host_id: "host-1" } };
      if (op.table !== "bookings") return {};
      if (op.kind === "insert") {
        row = { payment_route: null, refund_outcome: null, stripe_payment_intent_id: null, ...op.payload, guest_token: "gt-1", created_at: new Date(clock).toISOString(), properties: { domain: DOMAIN } };
        return { data: { id: row.id, guest_token: "gt-1" } };
      }
      const hit = row && op.filters.every(([kind, k, v]) =>
        kind === "eq" ? col(k) === v : kind === "neq" ? col(k) !== v : kind === "is" ? col(k) === v : kind === "in" ? (v as unknown[]).includes(row![k])
          : kind === "lt" || kind === "gt" || kind === "lte" ? before(col(k), kind, v === "now" ? new Date(clock).toISOString() : v)
          : kind === "or" && String(v).includes("reason.is.null") ? col("refund_outcome->>reason") !== "intent_in_progress"
          : kind === "or" ? row!.refund_outcome == null || col("refund_outcome->>rev") === null || col("refund_outcome->>next_check_at") <= new Date(clock).toISOString() && col("refund_outcome->>next_check_at") !== null : true);
      if (op.kind === "update") {
        if (hit) Object.assign(row!, op.payload);
        return { data: hit ? { id: row!.id } : null };
      }
      const found = hit ? { ...row! } : null;
      return { data: op.filters.some((x) => x[0] === "limit" || x[0] === "range") ? (found ? [found] : []) : found, count: found ? 1 : 0 };
    }
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
      const paidBack = (pi: string) => refunds.some((r) => r.includes(`payment_intent=${pi}&`));
      if (url.endsWith("/v1/refunds")) {
        refunds.push(String(init?.body));
        for (const pi of intents.values()) if (paidBack(pi.id)) Object.assign(pi.latest_charge, { amount_refunded: 490000, refunded: true });
        return json({ id: "re_1", payment_intent: new URLSearchParams(String(init?.body)).get("payment_intent"), amount: 490000, currency: "sek", status: "succeeded" });
      }
      if (url.includes("/v1/refunds?")) {
        const pi = new URL(url).searchParams.get("payment_intent")!;
        return json({ data: paidBack(pi) ? [{ id: "re_1", payment_intent: pi, amount: 490000, currency: "sek", status: "succeeded" }] : [], has_more: false });
      }
      if (url.endsWith("/v1/payment_intents") && init?.method === "POST") {
        creates++;
        const key = (init.headers as Record<string, string>)["Idempotency-Key"];
        const bookingId = new URLSearchParams(String(init.body)).get("metadata[booking_id]");
        const forced = opts.statuses?.shift();
        if (forced) return json({ error: { message: "forced" } }, forced);
        const lose = opts.lose !== "never" && losses-- > 0;
        if (lose && opts.lose === "before") throw new Error("network");
        if (!intents.has(key)) intents.set(key, paidIntent(`pi_${intents.size + 1}`, {}, bookingId!));
        if (lose && opts.lose === "after") throw new Error("network");
        if (lose) return json({ error: { message: "server" } }, 500);
        return json(intents.get(key));
      }
      if (url.includes("/v1/payment_intents?")) return json({ data: [{ id: "pi_other", amount: 1200, currency: "sek", metadata: {} }, ...intents.values()], has_more: false });
      if (url.includes("/v1/events?")) {
        return json({ data: [...intents.values()].map((pi) => ({ id: `evt_${pi.id}`, type: "payment_intent.succeeded", livemode: false, created: T0 / 1000 + (opts.paidAtMinute ?? 0) * 60, data: { object: pi } })), has_more: false });
      }
      return json([...intents.values()].find((pi) => url.includes(pi.id)) ?? {});
    }) as typeof fetch;
    const d = deps(db, f, { sleep: async () => {}, now: () => new Date(clock) });
    return { d, intents, refunds, get row(): Record<string, any> { return row!; }, get creates() { return creates; }, later(min: number) { clock = T0 + min * 60_000; } };
  }

  it("the booking id is a valid uuid, the same for the same attempt and another for a new one", () => {
    assert.match(ID, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(attemptBookingId(BOOK_ARGS.request_id, SPT), ID);
    assert.notEqual(attemptBookingId("muse-req-2", SPT), ID);
    assert.notEqual(attemptBookingId(BOOK_ARGS.request_id, "spt_other"), ID);
  });

  for (const lose of ["before", "after", "500"] as const) {
    it(`one lost answer (${lose}): the same request again gives one payment and a confirmed booking`, async () => {
      const w = world({ lose, tries: 1 });
      const r = body(await bookStay(BOOK_ARGS, w.d));
      assert.equal(r.status, "confirmed");
      assert.equal(w.intents.size, 1);
      assert.equal(w.creates, 2);
    });
  }

  it("every answer lost after the charge: pending with the booking id, then confirmed on read, once", async () => {
    const w = world({ lose: "after" });
    const first = await bookStay(BOOK_ARGS, w.d);
    assert.equal(first.isError, true);
    assert.equal(body(first).error, "payment_outcome_unknown");
    assert.equal(body(first).booking_id, ID);
    assert.equal(w.row.status, "pending");
    assert.equal(w.row.stripe_payment_intent_id, null);
    const read = body(await getBooking({ booking_id: ID, guest_token: body(first).guest_token }, w.d));
    assert.equal(read.status, "confirmed");
    assert.equal(w.row.stripe_payment_intent_id, "pi_1");
    assert.equal(w.intents.size, 1);
    assert.deepEqual(w.refunds, []);
    assert.equal(w.d.pinged.length, 1);
  });

  it("the call is repeated: the first booking is returned, nothing new is booked or charged", async () => {
    const w = world({ lose: "after" });
    await bookStay(BOOK_ARGS, w.d);
    const n = w.creates;
    const again = body(await bookStay(BOOK_ARGS, { ...w.d, availability: (async () => ({ available: false })) as any }));
    assert.equal(again.status, "confirmed");
    assert.equal(again.repeated_call, true);
    assert.equal(again.guest_token, "gt-1");
    assert.equal(w.creates, n);
    assert.equal(w.intents.size, 1);
  });

  it("the same request_id and token for another stay is refused", async () => {
    const w = world({ lose: "after", tries: 0 });
    await bookStay(BOOK_ARGS, w.d);
    const r = await bookStay({ ...BOOK_ARGS, checkOut: "2027-01-18" }, w.d);
    assert.equal(body(r).error, "request_id_reused");
    assert.equal(w.intents.size, 1);
  });

  it("nobody asks: the sweep confirms the pending booking, not in its first two minutes", async () => {
    const w = world({ lose: "after" });
    await bookStay(BOOK_ARGS, w.d);
    w.later(1);
    assert.equal((await sweepLatePayments(w.d)).confirmed, 0);
    w.later(10);
    assert.equal((await sweepLatePayments(w.d)).confirmed, 1);
    assert.equal(w.row.status, "confirmed");
  });

  it("the hold ran out first: the payment without a saved intent is found and refunded in full", async () => {
    const w = world({ lose: "after", paidAtMinute: 16 });
    await bookStay(BOOK_ARGS, w.d);
    w.row.status = "expired";
    w.later(20);
    assert.equal((await sweepLatePayments(w.d)).refunded, 1);
    assert.equal(w.refunds.length, 1);
    assert.match(w.refunds[0], /payment_intent=pi_1/);
    const again = await bookStay(BOOK_ARGS, w.d);
    assert.equal(body(again).error, "attempt_ended");
    assert.equal(body(again).payment.refunded_in_full, true);
    assert.equal(w.refunds.length, 1);
  });

  it("no response and two empty lists: no refund, no automatic release, logged for review", async () => {
    const w = world({ lose: "before" });
    await bookStay(BOOK_ARGS, w.d);
    w.row.status = "expired";
    w.later(20);
    assert.equal((await sweepLatePayments(w.d)).left, 1);
    assert.equal(w.row.refund_outcome.action, "waiting");
    w.later(31);
    assert.equal((await sweepLatePayments(w.d)).left, 1);
    assert.equal(w.row.refund_outcome.settled, false, "one list without it is not proof");
    w.later(41);
    await sweepLatePayments(w.d);
    assert.equal(w.row.refund_outcome.settled, false);
    assert.equal(w.row.refund_outcome.needs_attention, true);
    assert.equal((w.row as Record<string, any>).refund_outcome.reason, "no_payment_intent");
    assert.deepEqual(w.refunds, []);
  });

  it("another call confirmed the same payment first: confirmed, nothing is refunded", async () => {
    const w = world({ lose: "never", db: (op, run) => {
      const a = run();
      // The write reaches the database and its answer is lost.
      return op.kind === "update" && op.payload?.status === "confirmed" ? { data: null, error: { message: "timeout" } } : a;
    } });
    assert.equal(body(await bookStay(BOOK_ARGS, w.d)).status, "confirmed");
    assert.equal(w.row.payment_origin_source, "agent_checkout");
    assert.deepEqual(w.refunds, []);
    assert.equal(w.d.pinged.length, 1);
  });

  it("confirmed, but the answer and the read after it are lost: unknown, nothing is refunded", async () => {
    let lost = 0;
    const w = world({ lose: "never", db: (op, run) => {
      const a = run();
      if (op.kind === "update" && op.payload?.status === "confirmed") { lost = 1; return { data: null, error: { message: "timeout" } }; }
      if (lost === 1 && op.kind === "select" && op.table === "bookings") { lost = 2; return { data: null, error: { message: "timeout" } }; }
      return a;
    } });
    const r = body(await bookStay(BOOK_ARGS, w.d));
    assert.equal(r.error, "payment_outcome_unknown");
    assert.deepEqual(w.refunds, []);
    assert.equal(body(await getBooking({ booking_id: ID, guest_token: "gt-1" }, w.d)).status, "confirmed");
  });

  it("a confirmation that fails for a moment: ended, refunded once and never confirmed after", async () => {
    let failed = false;
    const w = world({ lose: "never", db: (op, run) => {
      if (!failed && op.kind === "update" && op.payload?.status === "confirmed") { failed = true; return { data: null, error: { message: "conflict" } }; }
      return run();
    } });
    const r = body(await bookStay(BOOK_ARGS, w.d));
    assert.equal(r.error, "paid_not_confirmed");
    assert.equal(r.refund_status, "refunded");
    assert.equal(w.row.status, "cancelled");
    const read = body(await getBooking({ booking_id: ID, guest_token: "gt-1" }, w.d));
    assert.equal(read.status, "cancelled");
    assert.equal(read.payment.refunded_in_full, true);
    assert.equal(body(await bookStay(BOOK_ARGS, w.d)).error, "attempt_ended");
    w.later(10);
    await sweepLatePayments(w.d);
    assert.equal(w.row.status, "cancelled");
    assert.equal(w.refunds.length, 1);
  });

  it("a payment paid back while the booking is pending never confirms it", async () => {
    const w = world({ lose: "after" });
    await bookStay(BOOK_ARGS, w.d);
    for (const pi of w.intents.values()) pi.latest_charge.amount_refunded = 490000;
    assert.equal(body(await getBooking({ booking_id: ID, guest_token: "gt-1" }, w.d)).status, "pending");
  });

  it("lost answers and unidentified 429 responses are unknown in either order", async () => {
    const lostFirst = world({ lose: "after", tries: 1 });
    const f = lostFirst.d.fetch;
    let n = 0;
    lostFirst.d.fetch = (async (u: any, i: any) => String(u).endsWith("/v1/payment_intents") && n++ === 1
      ? new Response("{}", { status: 429 }) : f(u, i)) as typeof fetch;
    assert.equal(body(await bookStay(BOOK_ARGS, lostFirst.d)).error, "payment_outcome_unknown");
    assert.equal(lostFirst.row.status, "pending");

    const limitedFirst = world({ lose: "after", statuses: [429] });
    assert.equal(body(await bookStay(BOOK_ARGS, limitedFirst.d)).error, "payment_outcome_unknown");
    assert.equal(limitedFirst.intents.size, 1);

    const limited = world({ lose: "never", statuses: [429, 429] });
    assert.equal(body(await bookStay(BOOK_ARGS, limited.d)).error, "payment_outcome_unknown");
    assert.equal(limited.row.status, "pending");
    assert.equal(limited.intents.size, 0);
  });

  it("the host's account cannot take new charges: a payment already made is still paid back", async () => {
    let ready = true;
    const w = world({ lose: "after", paidAtMinute: 16, db: (op, run) =>
      !ready && op.table === "host_direct_charge_accounts" ? { data: { ...ACCOUNT_ROW, charges_ready_at: null } } : run() });
    await bookStay(BOOK_ARGS, w.d);
    ready = false;
    w.row.status = "expired";
    w.later(20);
    assert.equal((await sweepLatePayments(w.d)).refunded, 1);
  });

  it("the call is repeated while the first is still running: the first booking, not a refusal", async () => {
    for (const race of ["offer", "lock", "calendar"] as const) {
      const w = world({ lose: "never" });
      const first = async () => { await bookStay(BOOK_ARGS, w.d); };
      const second = { ...w.d,
        ...(race === "offer" ? { getOffer: async () => { await first(); return signedOffer({ available: false, bookable: false }); } } : {}),
        ...(race === "lock" ? { acquireLock: async () => { await first(); return { lockError: "conflict" }; } } : {}),
        ...(race === "calendar" ? { availability: async () => { await first(); return { available: false }; } } : {}),
      } as typeof w.d;
      const r = body(await bookStay(BOOK_ARGS, second));
      assert.equal(r.status, "confirmed", race);
      assert.equal(r.repeated_call, true, race);
      assert.equal(w.intents.size, 1, race);
    }
  });

  it("rows that cannot be settled do not keep a later one waiting", async () => {
    const stuck = Array.from({ length: 40 }, (_, i) => ({ id: `stuck-${i}`, property_id: PROPERTY, status: "expired", source: MUSE_BOOKING_SOURCE, payment_route: null, refund_outcome: null, total_price: 4900, currency: "SEK", stripe_payment_intent_id: `pi_stuck-${i}`, created_at: "2026-12-07T09:00:00Z" }));
    const { db } = fakeDb((op) => op.table === "host_direct_charge_accounts" ? { data: ACCOUNT_ROW }
      : op.kind !== "select" ? { data: { id: BOOKING } }
      : neverLookedAt(op) ? { count: 41, data: [...stuck, { ...stuck[0], id: BOOKING, stripe_payment_intent_id: "pi_paid" }] } : { data: [], count: 0 });
    const { fetch: f } = fakeFetch((c) => stripeWith(c.url.includes("pi_paid") ? paidIntent("pi_paid", {}, BOOKING)
      : ((n) => paidIntent(`pi_${n}`, { status: "processing" }, n))(/stuck-\d+/.exec(c.url)?.[0] ?? ""))(c));
    const counts = await sweepLatePayments(deps(db, f));
    assert.equal(counts.refunded, 1);
    assert.equal(counts.left, 40);
    const { due, attention_open, unfinished, longest_wait_min, ...acted } = await sweepLatePayments(deps(db, f), 0);
    assert.equal(due, 41);
    assert.equal(unfinished, 41, "and says so");
    assert.equal(Object.values(acted).reduce((a, b) => a + b), 0, "stops when its time is used");
  });

  it("every row is the first one in some run, also when the count is a multiple of the step", async () => {
    for (const count of [1, 5, 7, 77]) {
      const firsts = new Set<string>();
      for (let run = 0; run < count; run++) {
        const rows = Array.from({ length: count }, (_, i) => ({ id: `r-${i}`, property_id: PROPERTY, status: "expired", source: MUSE_BOOKING_SOURCE, payment_route: null, refund_outcome: null, stripe_payment_intent_id: `pi_${i}`, created_at: "2026-12-07T09:59:00Z" }));
        const { db } = fakeDb((op) => {
          if (op.table === "host_direct_charge_accounts") return { data: ACCOUNT_ROW };
          if (!neverLookedAt(op)) return { data: op.kind === "select" ? [] : null, count: 0 };
          const [from, to] = (op.filters.find((x) => x[0] === "range")?.[2] ?? [0, count]) as [number, number];
          return { data: rows.slice(from, to + 1), count };
        });
        const { fetch: f, calls } = fakeFetch(() => ({ body: { status: "processing" } }));
        await sweepLatePayments(deps(db, f, { now: () => new Date(T0 + run * 600_000) }));
        firsts.add(calls[0].url);
      }
      assert.equal(firsts.size, count);
    }
  });

  it("the booking row was written but its answer was lost: ended, never charged, never called pending", async () => {
    const w = world({ lose: "never", db: (op, run) => {
      const a = run();
      return op.kind === "insert" ? { data: null, error: { code: "", message: "timeout" } } : a;
    } });
    assert.equal(body(await bookStay(BOOK_ARGS, w.d)).error, "attempt_ended");
    assert.equal(w.row.status, "cancelled");
    assert.equal(w.creates, 0);
  });

  it("a booking made on the host's website is never read or settled here", async () => {
    const { db, ops } = hostDb();
    const { fetch: f, calls } = fakeFetch(() => ({ body: {} }));
    assert.equal(body(await getBooking({ booking_id: BOOKING, guest_token: "gt-1" }, deps(db, f))).error, "booking_not_found");
    assert.ok(ops[0].filters.some(([k, c, v]) => k === "eq" && c === "source" && v === MUSE_BOOKING_SOURCE));
    assert.equal(calls.length, 0);
  });
});

describe("Muse booking: a refusal says what is true", () => {
  it("taken dates are not_available, also when the offer is not quoteable", async () => {
    const { db } = hostDb();
    const { fetch: f } = fakeFetch(() => ({ body: {} }));
    const taken = signedOffer({ available: false, bookable: false }, { agent_citation: { quote_status: "not_quoteable", blocked_reason: "not_available" } });
    assert.equal(body(await getPaymentOptions(BOOK_ARGS, deps(db, f, { getOffer: async () => taken }))).error, "not_available");
  });

  it("the review account's refusal of another home reaches the caller", async () => {
    const { db } = hostDb();
    const { fetch: f } = fakeFetch(() => ({ body: {} }));
    const other = { content: [{ type: "text" as const, text: JSON.stringify({ error: "review_domain_only", message: "x" }) }], isError: true };
    assert.equal(body(await getPaymentOptions(BOOK_ARGS, deps(db, f, { getOffer: async () => other }))).error, "review_domain_only");
  });

  it("a currency without two decimals is refused before Stripe", async () => {
    const { db } = hostDb();
    const { fetch: f, calls } = fakeFetch(() => ({ body: {} }));
    const yen = signedOffer({ price: { currency: "JPY", total: 49000, exact: true } });
    assert.equal(body(await bookStay({ ...BOOK_ARGS, quoted_total: 49000, currency: "JPY" }, deps(db, f, { getOffer: async () => yen }))).error, "currency_not_supported");
    assert.equal(calls.length, 0);
  });

  it("a cancellation without a clear answer never says that nothing was changed", async () => {
    const { db } = hostDb({ booking: { data: { id: BOOKING, status: "confirmed", property_id: PROPERTY } } });
    for (const respond of [() => { throw new Error("network"); }, () => ({ status: 500, body: { success: false, error: "boom" } })]) {
      const { fetch: f } = fakeFetch(respond as any);
      const r = body(await cancelBooking({ booking_id: BOOKING, guest_token: "gt-1", approved_refund_amount: 4900 }, deps(db, f)));
      assert.equal(r.error, "cancel_unreachable");
      assert.match(r.message, /outcome is unknown/);
    }
  });
});

describe("Muse booking: Meta's test account (§5.5), in its own test environment", () => {
  const KEY = "k".repeat(40);
  const PROD = {
    SUPABASE_URL: "https://prod.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "prod-service",
    SUPABASE_ANON_KEY: "prod-anon",
  };
  const ENV = {
    ...PROD,
    MUSE_REVIEW_API_KEY: KEY,
    MUSE_REVIEW_SUPABASE_URL: "https://review.supabase.co/",
    MUSE_REVIEW_SUPABASE_SERVICE_ROLE_KEY: "review-service",
    MUSE_REVIEW_SUPABASE_ANON_KEY: "review-anon",
    STRIPE_TEST_SECRET_KEY: "sk_test_review",
    MUSE_REVIEW_DOMAINS: "review-stay.example, www.Other.example",
  };
  function parts(f: typeof fetch) {
    const clients: Array<{ url: string; key: string }> = [];
    const { db } = hostDb();
    return {
      clients,
      createClient: ((url: string, key: string) => { clients.push({ url, key }); return db; }) as unknown as (u: string, k: string) => MuseBookingDeps["db"],
      fetch: f,
      getOffer: async () => signedOffer(),
    };
  }

  it("the legacy reviewer and both production gates stay closed", () => {
    assert.equal(MUSE_REVIEW_ENABLED, false);
    assert.match(readFileSync(join(process.cwd(), "lib", "muse-review.ts"), "utf8"), /export const MUSE_REVIEW_ENABLED = false;/);
    assert.equal(museReviewCaller(`Bearer ${KEY}`, ENV), false);
    assert.equal(museReviewCaller(`Bearer ${KEY}`, { ...ENV, MUSE_REVIEW_SUPABASE_URL: undefined }), false);
    assert.equal(museBookingOpen(), false);
    assert.equal(AGENT_TRANSACTIONS_ENABLED, false);
  });

  it("open, only the exact key of at least 32 characters is the test account", () => {
    assert.equal(museReviewCaller(`Bearer ${KEY}`, ENV, true), true);
    assert.equal(museReviewCaller(`Bearer ${KEY}x`, ENV, true), false);
    assert.equal(museReviewCaller(undefined, ENV, true), false);
    assert.equal(museReviewCaller("Bearer short", { ...ENV, MUSE_REVIEW_API_KEY: "short" }, true), false);
    assert.equal(museReviewCaller("Bearer ", {}, true), false);
  });

  it("without a complete separate environment the test account does not exist", () => {
    const broken: Array<[string, Record<string, string | undefined>]> = [
      ["no test database", { ...ENV, MUSE_REVIEW_SUPABASE_URL: undefined }],
      ["test database is production's", { ...ENV, MUSE_REVIEW_SUPABASE_URL: "https://PROD.supabase.co/" }],
      ["plain http", { ...ENV, MUSE_REVIEW_SUPABASE_URL: "http://review.supabase.co" }],
      ["service key is production's", { ...ENV, MUSE_REVIEW_SUPABASE_SERVICE_ROLE_KEY: "prod-service" }],
      ["no service key", { ...ENV, MUSE_REVIEW_SUPABASE_SERVICE_ROLE_KEY: "" }],
      ["anon key is production's", { ...ENV, MUSE_REVIEW_SUPABASE_ANON_KEY: "prod-anon" }],
      ["live Stripe key", { ...ENV, STRIPE_TEST_SECRET_KEY: "sk_live_x" }],
      ["no review domain", { ...ENV, MUSE_REVIEW_DOMAINS: " , " }],
    ];
    for (const [why, env] of broken) {
      assert.equal(reviewEnvironment(env).ok, false, why);
      assert.equal(museReviewCaller(`Bearer ${KEY}`, env, true), false, why);
      const { fetch: f } = fakeFetch(() => ({ body: {} }));
      assert.equal(museReviewDeps(env, parts(f)), null, why);
    }
    assert.equal(reviewEnvironment(ENV).ok, true);
  });

  it("writes only to the test database, pays with the Stripe test key, books only the review domains", async () => {
    const { fetch: f } = fakeFetch(() => ({ body: {} }));
    const p = parts(f);
    const r = museReviewDeps(ENV, p)!;
    assert.deepEqual(p.clients, [{ url: "https://review.supabase.co", key: "review-service" }]);
    assert.equal(r.stripeKey, "sk_test_review");
    assert.equal(r.supabaseUrl, "https://review.supabase.co");
    assert.equal(r.supabaseAnonKey, "review-anon");
    assert.equal(reviewDomains(ENV).has("other.example"), true);
    const off = await r.getOffer({ domain: DOMAIN, check_in: "2027-01-15", check_out: "2027-01-17", guests: 2 });
    assert.equal(off.isError, true);
    assert.equal(JSON.parse(off.content[0].text).error, "review_domain_only");
    const on = museReviewDeps({ ...ENV, MUSE_REVIEW_DOMAINS: DOMAIN }, parts(f))!;
    const ok = await on.getOffer({ domain: DOMAIN, check_in: "2027-01-15", check_out: "2027-01-17", guests: 2 });
    assert.equal(ok.isError, undefined);
  });

  it("notifications go to the test environment's own function, never production's", async () => {
    const { fetch: f, calls } = fakeFetch(() => ({ body: { ok: true, status: "sent" } }));
    const r = museReviewDeps(ENV, parts(f))!;
    await r.afterConfirmed!(PROPERTY, BOOKING);
    assert.ok(calls.length >= 1);
    for (const c of calls) {
      assert.equal(c.url, "https://review.supabase.co/functions/v1/send-agent-booking-confirmation");
      assert.equal(c.url.includes("prod.supabase.co"), false);
      assert.match(JSON.stringify(c.init?.headers ?? {}), /review-service/);
    }
  });

  it("a legacy review context cannot see booking tools", async () => {
    const ctx = { ...CTX_MUSE, museReview: true };
    const res = await handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, ctx) as any;
    const names = res.result.tools.map((t: { name: string }) => t.name);
    for (const n of MUSE_BOOKING_TOOL_NAMES) assert.equal(names.includes(n), false, n);
  });
});
