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
  MUSE_BOOKING_LIVE,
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
    assert.equal(AGENT_TRANSACTIONS_ENABLED, false);
    assert.equal(MUSE_BOOKING_LIVE, false);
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
