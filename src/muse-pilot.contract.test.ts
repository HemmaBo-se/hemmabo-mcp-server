import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pilotAttempt, runMuseBookingTool } from "../lib/muse-booking.js";
import { MusePilot } from "../lib/muse-pilot.js";
import { ARGS, DOMAIN, PROPERTY, TOTAL, T0, body, world, type Row } from "./muse-payment-world.js";

function fixture() {
  const w = world();
  const pilot = new MusePilot({ domain: DOMAIN, label: "Host 1" });
  w.deps.pilot = pilot;
  const call = async (name: string, args: Row = ARGS) =>
    body(await runMuseBookingTool("hemmabo_" + name, args, () => w.deps, true));
  const review = async () => {
    const quote = await call("get_payment_options");
    assert.equal(quote.preview_only, true, JSON.stringify(quote));
    assert.equal(quote.total, TOTAL);
    assert.doesNotMatch(JSON.stringify(quote), /Test Stay|example\.com|acct_|profile_test_|guest@|spt_/);
    assert.equal(pilot.confirm("book", quote.preview_id, pilotAttempt(ARGS), w.clock), true);
    return quote;
  };
  const change = (patch: Row, when = 1) => {
    const get = w.deps.getOffer;
    let n = 0;
    w.deps.getOffer = async (args) => {
      const offer = body(await get(args));
      if (++n >= when) Object.assign(offer.official_offer_summary, patch);
      return { structuredContent: offer, content: [{ type: "text", text: JSON.stringify(offer) }] };
    };
  };
  return { w, pilot, call, review, change };
}

describe("Isolated Muse checkout, no external services", () => {
  it("does not accept an approval supplied as tool input or an unscoped pilot", async () => {
    const { call, w, pilot } = fixture();
    const q = await call("get_payment_options");
    assert.equal(pilot.confirm("cancel", q.preview_id, "x", w.clock), false);
    assert.equal((await call("book_stay", { ...ARGS, approved: true, preview_id: q.preview_id })).error, "approval_required");
    w.deps.stripeKey = "sk_live_test_fixture";
    assert.equal((await call("book_stay")).error, "agent_transactions_closed");
    w.deps.stripeKey = "sk_test_fixture";
    delete w.deps.pilot;
    assert.equal((await call("book_stay")).error, "agent_transactions_closed");
    assert.deepEqual([w.creates.length, w.rows.length], [0, 0]);
  });

  it("books once, checks status, then needs separate consent to cancel the quoted refund", async () => {
    const { w, pilot, call, review } = fixture();
    const shown = await review();
    assert.equal(pilot.confirm("book", shown.preview_id, pilotAttempt(ARGS), w.clock), false);
    const paid = await call("book_stay");
    assert.equal(paid.status, "confirmed", JSON.stringify(paid));
    const ref = { booking_id: paid.booking_id, guest_token: paid.guest_token };
    assert.equal((await call("book_stay")).booking_id, paid.booking_id);
    const checked = await call("get_booking", ref);
    assert.equal(checked.status, "confirmed");
    assert.doesNotMatch(JSON.stringify([paid, checked]), /Test Stay|example\.com|acct_|profile_test_|guest@|spt_/);
    assert.deepEqual([w.rows.length, w.creates.length, w.mails.length], [1, 1, 1]);
    w.deps.supabaseUrl = "https://node.example.test";
    w.deps.supabaseAnonKey = "anonymous-fixture";
    const calls: Row[] = [];
    w.deps.fetch = (async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      calls.push(request);
      const common = { success: true, refundAmount: TOTAL, refundPercent: 100, currency: "SEK" };
      return Response.json(request.quote ? { ...common, quote: true, paidAmount: TOTAL }
        : { ...common, refundedAmount: 3000, refundPending: 900, refundActionRequired: 800, refundOutstanding: 200,
          refundComplete: false, note: "sensitive fixture", stripe_id: "hidden" });
    }) as typeof fetch;
    const commit = { ...ref, approved_refund_amount: TOTAL };
    const quote = await call("cancel_booking", ref);
    assert.equal(quote.quote_only, true);
    assert.equal((await call("cancel_booking", commit)).error, "approval_required");
    assert.equal(calls.length, 1);
    assert.equal(pilot.confirm("cancel", quote.preview_id, paid.booking_id, w.clock), true);
    const c = await call("cancel_booking", commit);
    assert.equal(c.refundComplete, false);
    assert.equal(c.refundedAmount, 3000);
    assert.equal(c.refundPending, 900);
    assert.doesNotMatch(JSON.stringify(c), /sensitive|hidden/);
    assert.equal((await call("cancel_booking", commit)).error, "approval_required");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].approvedRefundAmount, TOTAL);
  });

  for (const [label, patch, when] of [
    ["changed cancellation", { refund_schedule: [] }, 1],
    ["changed cancellation during lock", { refund_schedule: [] }, 2],
    ["additional guest terms", { terms: { policy: "different" } }, 2],
    ["minimum guest age", { minimum_guest_age: 25 }, 2],
    ["different home", { property: { id: "another", domain: DOMAIN, name: "Test Stay" } }, 2],
    ["different currency", { price: { currency: "USD", total: TOTAL, exact: true } }, 2],
  ] as const) it("refuses " + label + " at the original numeric price", async () => {
    const { review, call, w, change } = fixture();
    await review();
    change(patch, when);
    assert.equal((await call("book_stay")).error, "approval_required");
    assert.deepEqual([w.creates.length, w.rows.length], [0, 0]);
  });

  for (const patch of [{ guests: 3 }, { checkIn: "2027-01-14" }, { guest_email: "other@example.test" },
    { request_id: "new" }, { payment_token: "spt_other" }]) it("binds " + Object.keys(patch)[0], async () => {
    const { review, call, w } = fixture();
    await review();
    assert.equal((await call("book_stay", { ...ARGS, ...patch })).error, "approval_required");
    assert.equal(w.creates.length, 0);
  });

  it("refuses a changed payment recipient", async () => {
    const { review, call, w } = fixture();
    await review();
    w.deps.networkProfile = async () => "profile_test_different";
    assert.equal((await call("book_stay")).error, "approval_required");
    assert.equal(w.creates.length, 0);
  });

  it("cannot extend the original consent by refreshing the offer", async () => {
    const { review, call, w } = fixture();
    w.validUntil = new Date(T0 + 500).toISOString();
    await review();
    w.later(500);
    w.validUntil = new Date(T0 + 2000).toISOString();
    assert.equal((await call("book_stay")).error, "approval_required");
    assert.deepEqual([w.creates.length, w.rows.length], [0, 0]);
  });

  it("detects expiration during insert before requesting any charge", async () => {
    const { review, call, w } = fixture();
    w.validUntil = new Date(T0 + 500).toISOString();
    await review();
    w.pause = op => { if (op.table === "bookings" && op.kind === "insert") w.later(500); };
    assert.equal((await call("book_stay")).error, "offer_expired");
    assert.equal(w.row.refund_outcome.reason, "stripe_not_called");
    assert.equal(w.creates.length, 0);
    assert.equal(w.row.status, "cancelled");
  });

  it("does not retry after expiry or discard a payment whose result was lost", async () => {
    const { review, call, w } = fixture();
    w.validUntil = new Date(T0 + 500).toISOString();
    await review();
    let posts = 0;
    w.net = (_url, method, run) => {
      if (method === "POST") { posts++; run(); throw new Error("lost reply"); }
      return run();
    };
    w.deps.sleep = async () => { w.later(500); };
    assert.equal((await call("book_stay")).error, "payment_outcome_unknown");
    assert.deepEqual([posts, w.creates.length, w.row.status], [1, 1, "pending"]);
  });

  it("uses the current published calendar under the lock", async () => {
    const { review, call, w } = fixture();
    await review();
    delete w.deps.availability;
    let properties = 0;
    w.db = (op, run) => {
      if (op.table === "properties" && ++properties === 2) return { data: { id: PROPERTY, host_id: "host-1",
        domain: DOMAIN, max_guests: 1, min_nights: 1, timezone: "UTC", published: true } };
      return run();
    };
    assert.equal((await call("book_stay")).error, "not_available");
    assert.equal(properties, 2);
    assert.deepEqual([w.creates.length, w.rows.length], [0, 0]);
  });

  it("cannot offer impossible dates, incomplete terms, invalid expiration or fractional cents", async () => {
    for (const patch of [{ valid_until: null }, { valid_until: "2027-02-31T12:00:00Z" },
      { price: { exact: true, total: 123.456, currency: "SEK" } }, { refund_schedule: null },
      { terms: { undisplayed: true } }]) {
      const { change, call } = fixture();
      change(patch);
      assert.ok((await call("get_payment_options")).error);
    }
    const { call } = fixture();
    assert.equal((await call("get_payment_options", { ...ARGS, checkIn: "2026-11-31" })).error, "invalid_arguments");
  });
});
