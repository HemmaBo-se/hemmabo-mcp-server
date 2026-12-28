import { approveRebooking } from "./muse-rebook-fixture.js";
/** Offline regression tests. No real account, identity or network. */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { bookStay, sweepLatePayments, refundFollowUp } from "../lib/muse-booking.js";
import { ENV, SECRET, event, network, paidAtThree, post, quiet } from "./muse-payment-http.js";
import { ARGS, DAY, MINOR, body, paidButEnded, world } from "./muse-payment-world.js";

const again = { ...ARGS, payment_token: "spt_again", request_id: "fresh-request" };
async function refunded() {
  const w = world();
  w.validUntil = "2027-02-01T00:00:00Z";
  await paidButEnded(w);
  await quiet(() => sweepLatePayments(w.deps));
  assert.equal(w.row.refund_outcome.action, "refunded");
  return w;
}
describe("payment retry after a reversal", () => {
  for (const status of ["canceled", "failed", "pending", "requires_action"]) {
    it(status + ": do not take a second payment or refund again", async () => {
      const w = await refunded();
      w.clock += 2 * DAY;
      const retry = body(await bookStay(again, w.deps));
      assert.equal(retry.error, "approval_required");
      assert.equal(w.creates.length, 1);
      w.refunds[0].status = status;
      w.clock += 60 * 60 * 60000;
      await quiet(() => sweepLatePayments(w.deps));
      assert.equal(w.row.refund_outcome.needs_attention, true);
      assert.equal(body(await quiet(() => bookStay(again, w.deps))).error, "earlier_payment_unsettled");
      assert.deepEqual([w.creates.length, w.refunds.length, w.mails.length], [1, 1, 0]);
    });
  }
  it("a fresh guest confirmation allows an immediate repeat purchase exactly once", async () => {
    const w = await refunded();
    const forged = { ...again, approved: true };
    assert.equal(body(await bookStay(forged, w.deps)).error, "approval_required");
    assert.equal(w.creates.length, 1);
    await approveRebooking(w.deps, again);
    const first = body(await bookStay(again, w.deps));
    assert.equal(first.status, "confirmed");
    assert.equal(body(await bookStay(again, w.deps)).booking_id, first.booking_id);
    assert.equal(w.creates.length, 2);
    w.refunds[0].status = "failed";
    w.clock += DAY;
    await quiet(() => sweepLatePayments(w.deps));
    assert.equal(w.row.refund_outcome.follow_up.step, "host_review");
    assert.equal(w.row.refund_outcome.follow_up.outstanding_minor, MINOR);
    assert.equal(w.rows[1].status, "confirmed");
    assert.equal(w.refunds.length, 1);
  });
  it("a reversal before approval is consumed prevents the new charge", async () => {
    const w = await refunded();
    await approveRebooking(w.deps, again);
    w.refunds[0].status = "canceled";
    assert.equal(body(await bookStay(again, w.deps)).error, "earlier_payment_unsettled");
    assert.equal(w.creates.length, 1);
  });
  it("a replacement refund cannot inherit the observation date", async () => {
    const w = await refunded();
    w.clock += 36 * DAY;
    w.refunds[0].status = "failed";
    w.refunds.push({ id: "re_other", amount: MINOR, status: "succeeded", payment_intent: "pi_1" });
    assert.equal(body(await bookStay(again, w.deps)).error, "approval_required");
    assert.equal(w.row.refund_outcome.refunded_at, new Date(w.clock).toISOString());
    assert.equal(w.creates.length, 1);
  });
  for (const status of ["succeeded", "pending", "canceled", "failed", "requires_action", "partial"]) {
    it("host cancelled a confirmed booking, refund " + status + ": recheck before accepting new consent", async () => {
      const w = world();
      assert.equal(body(await bookStay(ARGS, w.deps)).status, "confirmed");
      assert.equal(w.row.payment_route, "direct_charge");
      w.row.status = "cancelled";
      w.row.refund_outcome = { running: true };
      w.refunds.push({
        id: "re_host", object: "refund", payment_intent: w.intents[0].id,
        amount: status === "partial" ? MINOR / 2 : MINOR,
        status: status === "partial" ? "succeeded" : status,
      });
      const full = status === "succeeded";
      const before = w.clock;
      assert.equal(body(await bookStay(again, w.deps)).error, full ? "approval_required" : "earlier_payment_unsettled");
      assert.equal(w.creates.length, 1);
      await approveRebooking(w.deps, again);
      const next = body(await bookStay(again, w.deps));
      if (full) {
        assert.equal(next.status, "confirmed");
        assert.equal(body(await bookStay(again, w.deps)).booking_id, next.booking_id);
      } else {
        assert.equal(next.error, "earlier_payment_unsettled");
      }
      assert.equal(w.clock, before);
      assert.deepEqual([w.creates.length, w.refunds.length, w.row.status], [full ? 2 : 1, 1, "cancelled"]);
      assert.equal(w.sent.filter((s) => s.url.endsWith("/v1/refunds")).length, 0);
    });
  }
  it("another guest can book these nights", async () => {
    const w = await refunded();
    assert.equal(body(await bookStay({ ...again, guest_email: "another@example.test" }, w.deps)).status, "confirmed");
  });
  it("a delayed decision under the lock uses Muse calendar semantics", async () => {
    const w = await paidAtThree(true);
    let checked = 0;
    w.deps.availability = async (...args) => {
      if (args[4] === w.row.id && args[5] && args[7] === "muse") checked++;
      return { propertyId: args[1], checkIn: args[2], checkOut: args[3], available: true };
    };
    await quiet(() => sweepLatePayments(w.deps));
    assert.ok(checked > 0);
    assert.equal(w.row.status, "confirmed");
  });
});
describe("separate Stripe delivery contexts", () => {
  const saved = { ...process.env }, original = globalThis.fetch;
  afterEach(() => { process.env = { ...saved }; globalThis.fetch = original; });
  const start = async () => {
    Object.assign(process.env, ENV);
    const w = await paidAtThree(false);
    globalThis.fetch = network(w);
    return w;
  };
  it("a connected event is accepted with only its own destination configured", async () => {
    const w = await start();
    delete process.env.STRIPE_WEBHOOK_SECRET;
    const r = await post(event(w, { type: "account.updated" }), SECRET);
    assert.deepEqual([r.status, r.body.status], [200, "ignored"]);
  });
  it("each endpoint can process only events for its own scope", async () => {
    const w = await start();
    const host = event(w, { type: "account.updated" });
    const platform = { ...host }; delete platform.account;
    assert.equal((await post(platform, ENV.STRIPE_WEBHOOK_SECRET)).status, 200);
    assert.equal((await post(host, ENV.STRIPE_WEBHOOK_SECRET)).status, 400);
    assert.equal((await post(platform, SECRET)).status, 400);
    assert.equal((await post({ ...host, account: "" }, SECRET)).status, 400);
    assert.equal(w.row.status, "pending");
  });
  it("a setup without distinct destinations stops before processing", async () => {
    const w = await start();
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    assert.equal((await post(event(w))).status, 500);
    delete process.env.STRIPE_WEBHOOK_SECRET;
    delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
    assert.equal((await post(event(w))).status, 500);
    assert.equal(w.row.status, "pending");
  });
});

describe("Host review and alarms", () => {
  it("the cron reports an unresolved balance even after every due item was read", async () => {
    const { sweepFailed } = await import("../api/muse-late-payments.js");
    const w = await refunded();
    w.refunds[0].status = "failed";
    w.clock += DAY;
    const counts = await quiet(() => sweepLatePayments(w.deps));
    assert.deepEqual([counts.unfinished, counts.failed, counts.attention_open], [0, 0, 1]);
    assert.ok(sweepFailed(counts));
    w.refunds.push({ id: "re_host", amount: MINOR, status: "succeeded", payment_intent: "pi_1" });
    w.clock += DAY;
    assert.equal(sweepFailed(await quiet(() => sweepLatePayments(w.deps))), false);
    assert.equal(w.row.refund_outcome.follow_up, undefined);
  });
  it("an unreadable or inconsistent refund never proposes an amount", () => {
    const row = { kind: "muse_late_payment", action: "refund_incomplete", received_minor: 500,
      currency: "sek", refunded_minor: 200, pending_minor: 0,
      refunds: [{ id: "re_1", amount: 200, status: "succeeded" }] };
    assert.equal(refundFollowUp(row)?.outstanding_minor, 300);
    for (const change of [{ pending_minor: 1 }, { unread_since: "unknown" }, { currency: null },
        { refunds: [...row.refunds, ...row.refunds] }, { action: "unknown" }]) {
      assert.deepEqual(refundFollowUp({ ...row, ...change }), { step: "verify_payment", outstanding_minor: null });
    }
  });
});

describe("Scheduled payment check over the database HTTP adapter", () => {
  const saved = { ...process.env }, previousFetch = globalThis.fetch;
  afterEach(() => { process.env = { ...saved }; globalThis.fetch = previousFetch; });
  for (const [mode, expected] of [
    ["no authentication", 401], ["empty queues", 200], ["open alert", 500],
    ["missing queue count", 500], ["missing alert count", 500],
    ["invalid count", 500], ["negative count", 500], ["unsafe count", 500],
  ] as const) {
    it(mode + " returns HTTP " + expected, async () => {
      const { default: handler } = await import("../api/muse-late-payments.js");
      Object.assign(process.env, ENV, { CRON_SECRET: "local-fixture" });
      let requests = 0, unexpected = 0, status = 0;
      globalThis.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin !== ENV.SUPABASE_URL || url.pathname !== "/rest/v1/bookings" || init?.method !== "HEAD") {
          unexpected++;
          throw new Error("Only simulated booking counts are available");
        }
        requests++;
        const alert = url.searchParams.has("refund_outcome->>needs_attention");
        const missing = mode === (alert ? "missing alert count" : "missing queue count");
        const count = mode === "invalid count" ? "unknown" : mode === "negative count" ? "-1" :
          mode === "unsafe count" ? "9007199254740992" : mode === "open alert" && alert ? "1" : "0";
        return new Response(null, { headers: missing ? {} : { "Content-Range": "*/" + count } });
      };
      const headers = mode === "no authentication" ? {} : { authorization: "Bearer local-fixture" };
      const res = { setHeader() {}, status(code: number) { status = code; return res; }, json() {} };
      await quiet(() => handler({ headers } as never, res as never));
      assert.equal(unexpected, 0);
      assert.equal(status, expected);
      if (expected === 401) assert.equal(requests, 0);
      else assert.ok(requests > 0);
    });
  }
});
