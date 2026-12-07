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
  refundUnconfirmedPayment,
  settleLatePayment,
  sweepLatePayments,
  MUSE_BOOKING_TOOLS,
  MUSE_BOOKING_TOOL_NAMES,
  bookStay,
  cancelBooking,
  getBooking,
  getPaymentOptions,
  requestConfirmationEmail,
  runMuseBookingTool,
  type MuseBookingDeps,
} from "../lib/muse-booking.js";
import type { ToolResult } from "../lib/tools-base.js";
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
type Answer = { data?: unknown; error?: unknown };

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
    gte(k: string, v: unknown) { this.op.filters.push(["gte", k, v]); return this; }
    order() { return this; }
    limit(n: number) { this.op.filters.push(["limit", "", n]); return this; }
    private run() { ops.push(this.op); return Promise.resolve({ data: null, error: null, ...answer(this.op) }); }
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
  return fakeDb((op) => {
    if (op.table === "host_direct_charge_accounts") return over.account ?? { data: ACCOUNT_ROW };
    if (op.table === "properties") return over.property ?? { data: { id: PROPERTY, name: "Test Stay", domain: DOMAIN, host_id: "host-1" } };
    if (op.table === "bookings" && op.kind === "insert") return over.insert ?? { data: { id: BOOKING, guest_token: "gt-1" } };
    if (op.table === "bookings" && op.kind === "update" && op.payload?.status === "confirmed") return over.confirm ?? { data: { id: BOOKING } };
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

  it("the late-payment cron does nothing while Muse's lock is shut", async () => {
    const { default: handler } = await import("../api/muse-late-payments.js");
    let status = 0; let sent: any = null;
    const res = { setHeader() {}, status(n: number) { status = n; return this; }, json(b: unknown) { sent = b; } } as any;
    await handler({ headers: {} } as any, res);
    assert.equal(status, 200);
    assert.deepEqual(sent, { ran: false, reason: "muse_booking_closed" });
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
      assert.equal(JSON.parse(res.result.content[0].text).error, "agent_transactions_closed");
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

  it("reads are read-only, the booking and cancellation are writes", () => {
    const ro = Object.fromEntries(MUSE_BOOKING_TOOLS.map((t) => [t.name, t.annotations.readOnlyHint]));
    assert.deepEqual(ro, {
      hemmabo_get_payment_options: true, hemmabo_book_stay: false, hemmabo_get_booking: true, hemmabo_cancel_booking: false,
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
    const { fetch: f, calls } = fakeFetch(() => ({ body: { id: "pi_test_1", status: "succeeded" } }));
    const d = deps(db, f);
    const r = await bookStay(BOOK_ARGS, d);
    const b = body(r);
    assert.equal(r.isError, undefined, JSON.stringify(b));
    assert.equal(b.status, "confirmed");
    assert.equal(b.payment.platform_fee, 0);
    assert.equal(b.seller.role, "seller_and_merchant_of_record");

    assert.equal(calls.length, 1);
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
      { ...origin.payload, payment_origin_recorded_at: undefined },
      { payment_route: "direct_charge", payment_account_id: ACCOUNT, payment_origin_intent_id: "pi_test_1",
        payment_origin_source: "agent_checkout", payment_origin_recorded_at: undefined },
    );
    assert.deepEqual(d.released, [LOCK]);
    assert.deepEqual(d.pinged, [PROPERTY]);
  });

  it("stores the guest's language for the confirmation e-mail: one of the twelve, else English", async () => {
    for (const [given, stored] of [["de", "de"], ["xx", "en"], [undefined, "en"]] as const) {
      const { db, ops } = hostDb();
      const { fetch: f } = fakeFetch(() => ({ body: { id: "pi_test_1", status: "succeeded" } }));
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
    refund_schedule_at_booking: null, stripe_payment_intent_id: "pi_test_2", payment_route: null, properties: { domain: DOMAIN },
  };

  it("a pending booking whose payment has since succeeded on the host's account is confirmed on read", async () => {
    const { db, ops } = hostDb({ booking: { data: PENDING } });
    const { fetch: f, calls } = fakeFetch(() => ({ body: { id: "pi_test_2", status: "succeeded" } }));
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
    const { fetch: f, calls } = fakeFetch(() => ({ body: { success: true, refundAmount: 4900 } }));
    const d = deps(db, f);
    const q = await cancelBooking({ booking_id: BOOKING, guest_token: "gt-1" }, d);
    assert.equal(body(q).quote_only, true);
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { quote: { bookingId: BOOKING, guestToken: "gt-1" } });
    assert.equal(calls[0].url, "https://node.supabase.test/functions/v1/cancel-booking");
    const c = await cancelBooking({ booking_id: BOOKING, guest_token: "gt-1", approved_refund_amount: 4900 }, d);
    assert.equal(body(c).quote_only, false);
    assert.deepEqual(JSON.parse(String(calls[1].init?.body)), { bookingId: BOOKING, guestToken: "gt-1", approvedRefundAmount: 4900 });
  });
});

describe("Muse booking: a payment without a confirmed booking is paid back", () => {
  const PI = "pi_test_late";
  const LATE_ROW = { id: BOOKING, property_id: PROPERTY, status: "expired", source: MUSE_BOOKING_SOURCE, payment_route: null, refund_outcome: null, stripe_payment_intent_id: PI };

  it("a Muse booking is written with source muse", async () => {
    const { db, ops } = hostDb();
    const { fetch: f } = fakeFetch(() => ({ body: { id: PI, status: "succeeded" } }));
    await bookStay(BOOK_ARGS, deps(db, f));
    const ins = ops.find((o) => o.table === "bookings" && o.kind === "insert");
    assert.equal(ins?.payload?.source, "muse");
  });

  it("paid but not confirmed: refunded at once, in full, on the host's account, once per intent", async () => {
    const { db, ops } = hostDb({ confirm: { data: null } });
    const { fetch: f, calls } = fakeFetch((c) => c.url.endsWith("/v1/refunds") ? { body: { id: "re_1" } } : { body: { id: PI, status: "succeeded" } });
    const r = await bookStay(BOOK_ARGS, deps(db, f));
    const b = body(r);
    assert.equal(b.error, "paid_not_confirmed");
    assert.equal(b.refund_status, "refunded");
    const refund = calls.find((c) => c.url.endsWith("/v1/refunds"));
    assert.ok(refund);
    const h = refund!.init!.headers as Record<string, string>;
    assert.equal(h["Stripe-Account"], ACCOUNT);
    assert.equal(h["Idempotency-Key"], `muse_unconfirmed_refund_${PI}`);
    const sent = new URLSearchParams(String(refund!.init!.body));
    assert.equal(sent.get("payment_intent"), PI);
    assert.equal(sent.get("amount"), null, "full refund: no amount");
    const rec = ops.find((o) => o.kind === "update" && o.payload?.refund_outcome);
    assert.equal((rec?.payload?.refund_outcome as any).action, "refunded");
    assert.ok(rec?.filters.some(([k, f2, v]) => k === "is" && f2 === "refund_outcome" && v === null));
  });

  it("paid but not confirmed, Stripe silent: the answer says the refund is pending and nothing is recorded", async () => {
    const { db, ops } = hostDb({ confirm: { data: null } });
    const { fetch: f } = fakeFetch((c) => c.url.endsWith("/v1/refunds") ? { status: 500, body: {} } : { body: { id: PI, status: "succeeded" } });
    const b = body(await bookStay(BOOK_ARGS, deps(db, f)));
    assert.equal(b.refund_status, "refund_pending");
    assert.equal(ops.some((o) => o.payload?.refund_outcome), false);
  });

  it("an intent already refunded in full counts as paid back", async () => {
    const { db } = hostDb();
    const { fetch: f } = fakeFetch(() => ({ status: 400, body: { error: { code: "charge_already_refunded" } } }));
    const r = await refundUnconfirmedPayment(deps(db, f), ACCOUNT, PI);
    assert.equal(r.refunded, true);
  });

  it("expired after the hold, then paid: refunded and recorded", async () => {
    const { db, ops } = hostDb({ booking: { data: { id: BOOKING } } });
    const { fetch: f, calls } = fakeFetch((c) => c.url.endsWith("/v1/refunds") ? { body: { id: "re_2" } } : { body: { id: PI, status: "succeeded", latest_charge: { amount_refunded: 0 } } });
    const out = await settleLatePayment({ ...LATE_ROW }, deps(db, f));
    assert.equal(out, "refunded");
    assert.ok(calls[0].url.includes(`/v1/payment_intents/${PI}`));
    assert.equal((calls[0].init!.headers as Record<string, string>)["Stripe-Account"], ACCOUNT);
    assert.ok(ops.some((o) => (o.payload?.refund_outcome as any)?.action === "refunded"));
  });

  it("expired with an intent that could still charge: the intent is cancelled", async () => {
    for (const st of ["requires_action", "requires_payment_method", "requires_confirmation", "requires_capture"]) {
      const { db, ops } = hostDb({ booking: { data: { id: BOOKING } } });
      const { fetch: f, calls } = fakeFetch(() => ({ body: { id: PI, status: st } }));
      assert.equal(await settleLatePayment({ ...LATE_ROW }, deps(db, f)), "intent_cancelled", st);
      assert.ok(calls.some((c) => c.url.endsWith(`/v1/payment_intents/${PI}/cancel`)));
      assert.equal(calls.some((c) => c.url.endsWith("/v1/refunds")), false);
      assert.ok(ops.some((o) => (o.payload?.refund_outcome as any)?.action === "intent_cancelled"));
    }
  });

  it("a charge someone already refunded in part is never touched", async () => {
    const { db } = hostDb({ booking: { data: { id: BOOKING } } });
    const { fetch: f, calls } = fakeFetch(() => ({ body: { id: PI, status: "succeeded", latest_charge: { amount_refunded: 100 } } }));
    assert.equal(await settleLatePayment({ ...LATE_ROW }, deps(db, f)), "none");
    assert.equal(calls.some((c) => c.url.endsWith("/v1/refunds")), false);
  });

  it("processing or an unanswered Stripe is left for the next run, unrecorded", async () => {
    for (const respond of [() => ({ body: { id: PI, status: "processing" } }), () => ({ status: 500, body: {} })]) {
      const { db, ops } = hostDb();
      const { fetch: f } = fakeFetch(respond);
      assert.equal(await settleLatePayment({ ...LATE_ROW }, deps(db, f)), "left");
      assert.equal(ops.some((o) => o.payload?.refund_outcome), false);
    }
  });

  it("leaves confirmed, other-source, recorded, live-key and pending bookings alone, without Stripe", async () => {
    const rows = [
      { ...LATE_ROW, status: "confirmed" },
      { ...LATE_ROW, status: "pending" },
      { ...LATE_ROW, source: "ai-agent" },
      { ...LATE_ROW, source: null },
      { ...LATE_ROW, payment_route: "direct_charge" },
      { ...LATE_ROW, refund_outcome: { action: "refunded" } },
      { ...LATE_ROW, stripe_payment_intent_id: null },
    ];
    for (const row of rows) {
      const { db } = hostDb();
      const { fetch: f, calls } = fakeFetch(() => ({ body: {} }));
      assert.equal(await settleLatePayment(row, deps(db, f)), "left", JSON.stringify(row));
      assert.equal(calls.length, 0);
    }
    const { db } = hostDb();
    const { fetch: f, calls } = fakeFetch(() => ({ body: {} }));
    assert.equal(await settleLatePayment({ ...LATE_ROW }, deps(db, f, { stripeKey: "sk_live_1" })), "left");
    assert.equal(calls.length, 0);
  });

  it("the sweep asks only for unsettled Muse bookings of the last seven days", async () => {
    const { db, ops } = hostDb({ booking: { data: [{ ...LATE_ROW }] } });
    const { fetch: f } = fakeFetch((c) => c.url.endsWith("/v1/refunds") ? { body: { id: "re_3" } } : { body: { id: PI, status: "succeeded", latest_charge: { amount_refunded: 0 } } });
    const counts = await sweepLatePayments(deps(db, f));
    assert.equal(counts.refunded, 1);
    const q = ops.find((o) => o.table === "bookings" && o.kind === "select")!;
    const has = (k: string, f2: string, v: unknown) => q.filters.some((x) => x[0] === k && x[1] === f2 && JSON.stringify(x[2]) === JSON.stringify(v));
    assert.ok(has("eq", "source", "muse"));
    assert.ok(has("in", "status", ["expired", "cancelled"]));
    assert.ok(has("is", "payment_route", null));
    assert.ok(has("is", "refund_outcome", null));
    assert.ok(has("not", "stripe_payment_intent_id", ["is", null]));
    assert.ok(has("gte", "created_at", "2026-11-30T10:00:00.000Z"));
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

  it("open for Meta's review only; real bookings stay shut", () => {
    assert.equal(MUSE_REVIEW_ENABLED, true);
    assert.match(readFileSync(join(process.cwd(), "lib", "muse-review.ts"), "utf8"), /export const MUSE_REVIEW_ENABLED = true;/);
    assert.equal(museReviewCaller(`Bearer ${KEY}`, ENV), true);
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

  it("the test account on /mcp/muse sees the booking tools; anyone else does not", async () => {
    const list = async (museReview: boolean) => ((await handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { ...CTX_MUSE, museReview })) as any)
      .result.tools.map((t: { name: string }) => t.name) as string[];
    assert.equal((await list(true)).includes("hemmabo_book_stay"), true);
    assert.equal((await list(false)).includes("hemmabo_book_stay"), false);
  });
});
