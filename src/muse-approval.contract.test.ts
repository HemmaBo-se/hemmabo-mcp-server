import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { approvePayment, declinePayment, presentPayment, type ApprovalSession, type ApprovalStore } from "../lib/muse-approval.js";
import { redisApprovalStore } from "../lib/muse-approval-redis.js";
import { runMuseBookingTool } from "../lib/muse-booking.js";
import { MusePilot } from "../lib/muse-pilot.js";
import { ARGS, DOMAIN, MIN, T0, TOTAL, body, world, type Row } from "./muse-payment-world.js";

const seller = { domain: DOMAIN, label: "Host 1" };
const config = { url: "https://offline-fixture.upstash.io", token: "offline-only" };
const session = (store: ApprovalStore): ApprovalSession =>
  ({ sessionId: "a".repeat(43), secret: "s".repeat(43), expiresAt: T0 + 30 * MIN, seller, store });

// Independent REST clients against one simulated Redis primary. No timers,
// credentials, wall clock, real Stripe request or server are needed.
function storage() {
  const values = new Map<string, string>();
  const commands: unknown[][] = [];
  let claims = 0;
  let bad = false;
  const connect = () => redisApprovalStore(config, async (url, init) => {
    assert.equal(url, config.url);
    assert.equal(init?.method, "POST");
    assert.equal(init?.cache, "no-store");
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer offline-only");
    const command = JSON.parse(String(init?.body));
    commands.push(command);
    if (command[0] === "SET") {
      const [, key, value, px, ttl] = command;
      assert.equal(px, "PX");
      assert.ok(ttl > 0 && ttl <= 10 * MIN);
      values.set(key, value);
      return Response.json({ result: "OK" });
    }
    const [op, script, n, key, value] = command;
    assert.equal(op, "EVAL");
    assert.equal(n, 1);
    assert.match(script, /redis.call\("GET", KEYS\[1\]\) == ARGV\[1\]/);
    assert.match(script, /return redis.call\("DEL", KEYS\[1\]\)/);
    if (values.get(key) !== value) return Response.json({ result: 0 });
    values.delete(key);
    claims++;
    return Response.json(bad ? { result: 1, error: "fixture" } : { result: 1 });
  });
  return { connect, commands, values, get claims() { return claims; }, breakReply() { bad = true; } };
}

async function setup() {
  const w = world();
  const db = storage();
  const s = session(db.connect());
  const preview = await presentPayment(ARGS, w.deps, s);
  const quote = body(preview);
  assert.equal(quote.preview_only, true, JSON.stringify(quote));
  assert.equal(quote.stripe_mode, "test");
  assert.equal(quote.total, TOTAL);
  const id = quote.preview_id as string;
  assert.match(id, /^[A-Za-z0-9_-]{75}$/);
  return { w, db, s, quote, id };
}

describe("Guest approval in the private Stripe test checkout", () => {
  it("claims before booking and inserts only with the proof checked under the lock", async () => {
    const { w, db, id, quote } = await setup();
    assert.equal(quote.approval_valid_until, new Date(T0 + 10 * MIN).toISOString());
    assert.equal(db.commands[0][4], 10 * MIN);
    assert.equal(db.values.size, 1);
    assert.deepEqual([w.rows.length, w.sent.length], [0, 0]);
    assert.doesNotMatch(JSON.stringify([quote, db.commands]), /Test Guest|Test Stay|example\.com|acct_|profile_test_|guest@|spt_|req-1/);
    const stored = JSON.stringify(db.commands);
    for (const secret of [id, "a".repeat(43), "s".repeat(43), ARGS.checkIn]) assert.ok(!stored.includes(secret));
    assert.match(String(db.commands[0][1]), /^muse:test:approval:[A-Za-z0-9_-]{43}$/);
    assert.match(String(db.commands[0][2]), /^[A-Za-z0-9_-]{43}$/);

    const acquire = w.deps.acquireLock!, release = w.deps.releaseLock!;
    let locked = false;
    w.deps.acquireLock = async (...args) => {
      assert.equal(db.claims, 1);
      const result = await acquire(...args);
      locked = true;
      return result;
    };
    w.deps.releaseLock = async (...args) => { locked = false; return release(...args); };
    w.pause = op => { if (op.kind === "insert") assert.equal(locked, true); };
    const client = db.connect();
    const another = session({ ...client, async claim(key, value) {
      assert.equal(locked, false);
      assert.equal(w.rows.length, 0);
      return client.claim(key, value);
    } });
    const paid = await approvePayment(ARGS, w.deps, another, id);
    assert.deepEqual(body(paid), { status: "confirmed", stripe_mode: "test" });
    assert.equal(locked, false);
    assert.equal(db.values.size, 0);
    const replay = await approvePayment(ARGS, w.deps, another, id);
    assert.equal(replay.isError, true);
    assert.doesNotMatch(JSON.stringify([paid, replay]), /guest_token|payment_intent|guest@|spt_|acct_|example\.com|booking_id/);
    assert.deepEqual([w.rows.length, w.creates.length, w.mails.length, db.claims], [1, 1, 1, 1]);
  });

  it("one use across independent server instances even with separate local locks", async () => {
    const { db, id } = await setup();
    const workers = Array.from({ length: 32 }, () => world());
    const results = await Promise.all(workers.map(w => approvePayment(ARGS, w.deps, session(db.connect()), id)));
    assert.equal(results.filter(r => body(r).status === "confirmed").length, 1);
    assert.equal(workers.flatMap(w => w.creates).length, 1);
    assert.equal(workers.flatMap(w => w.rows).length, 1);
    assert.equal(db.claims, 1);
  });

  it("replacing or declining a review invalidates it and never spends the replacement", async () => {
    const { w, db, s, id } = await setup();
    const next = body(await presentPayment(ARGS, w.deps, s)).preview_id;
    assert.notEqual(next, id);
    assert.equal(await declinePayment(ARGS, w.deps, s, id), false);
    assert.equal((await approvePayment(ARGS, w.deps, s, id)).isError, true);
    assert.equal(db.values.size, 1);
    assert.equal(await declinePayment(ARGS, w.deps, session(db.connect()), next), true);
    assert.equal(await declinePayment(ARGS, w.deps, s, next), false);
    assert.equal((await approvePayment(ARGS, w.deps, s, next)).isError, true);
    assert.deepEqual([w.rows.length, w.sent.length, db.claims], [0, 0, 1]);
  });

  it("the same preview cannot both be declined and used to pay", async () => {
    const { w, db, id, s } = await setup();
    const [paid, declined] = await Promise.all([
      approvePayment(ARGS, w.deps, s, id), declinePayment(ARGS, w.deps, session(db.connect()), id),
    ]);
    assert.equal(Number(!paid.isError) + Number(declined), 1);
    assert.equal(w.creates.length, declined ? 0 : 1);
    assert.equal(db.claims, 1);
  });

  it("rejects altered session, attempt, guest, party, price and action", async () => {
    const { w, db, id, s } = await setup();
    for (const patch of [
      { sessionId: "b".repeat(43) }, { secret: "t".repeat(43) }, { seller: { ...seller, label: "Host 2" } },
      { sessionId: "short" }, { secret: "short" }, { secret: s.sessionId }, { expiresAt: T0 + MIN },
    ]) {
      assert.equal(await declinePayment(ARGS, w.deps, { ...s, ...patch }, id), false);
      assert.equal((await approvePayment(ARGS, w.deps, { ...s, ...patch }, id)).isError, true);
    }
    for (const patch of [
      { checkIn: "2027-01-14" }, { checkOut: "2027-01-18" }, { guests: 1 }, { domain: "other.example" },
      { request_id: "req-2" }, { payment_token: "spt_two" }, { guest_name: "Another Guest" },
      { guest_email: "other@example.test" }, { guest_language: "sv" }, { guest_phone: "123" },
      { quoted_total: TOTAL + 1 }, { currency: "USD" }, { approved: true }, { preview_id: id },
    ]) {
      assert.equal(await declinePayment({ ...ARGS, ...patch }, w.deps, s, id), false);
      assert.equal((await approvePayment({ ...ARGS, ...patch }, w.deps, s, id)).isError, true);
    }
    for (const altered of ["", id.slice(1), "x".repeat(75), id.slice(0, 50) + (id[50] === "a" ? "b" : "a") + id.slice(51)]) {
      assert.equal((await approvePayment(ARGS, w.deps, s, altered)).isError, true);
    }
    assert.deepEqual([w.rows.length, w.sent.length, db.claims], [0, 0, 0]);
    assert.equal(body(await approvePayment(ARGS, w.deps, s, id)).status, "confirmed");
  });

  it("never authorizes through a booking tool, simulator or live key", async () => {
    const { w, db, id, s } = await setup();
    const args = { ...ARGS, preview_id: id, approved: true };
    const run = (deps: typeof w.deps) => runMuseBookingTool("hemmabo_book_stay", args, () => deps, true);
    assert.equal(body(await run(w.deps)).error, "agent_transactions_closed");
    const pilot = new MusePilot(seller);
    assert.equal(body(await run({ ...w.deps, pilot })).error, "approval_required");
    assert.equal(body(await run({ ...w.deps, pilot, paymentReview: {
      seller, present: () => id, consume: () => T0 + MIN,
    } })).error, "agent_transactions_closed");
    for (const patch of [{ pilot }, { stripeKey: "rk_live_fixture" }, { stripeKey: "sk_live_fixture" }, { stripeKey: "" }]) {
      assert.equal((await presentPayment(ARGS, { ...w.deps, ...patch }, s)).isError, true);
      assert.equal((await approvePayment(ARGS, { ...w.deps, ...patch }, s, id)).isError, true);
    }
    assert.deepEqual([w.rows.length, w.sent.length, db.claims], [0, 0, 0]);
  });

  it("checks original expiry even if storage retains old data or a refreshed offer extends it", async () => {
    const { w, s, db } = await setup();
    w.validUntil = new Date(T0 + 1000).toISOString();
    const q = body(await presentPayment(ARGS, w.deps, s));
    assert.equal(q.approval_valid_until, w.validUntil);
    assert.equal(db.commands.at(-1)?.[4], 1000);
    w.validUntil = new Date(T0 + MIN).toISOString();
    w.later(1000);
    assert.equal((await approvePayment(ARGS, w.deps, s, q.preview_id)).isError, true);
    assert.equal(db.claims, 0);
    assert.deepEqual([w.rows.length, w.sent.length], [0, 0]);
  });

  it("binds the session deadline and fails closed on a late lock", async () => {
    const { w, s, db } = await setup();
    s.expiresAt = T0 + 2000;
    const q = body(await presentPayment(ARGS, w.deps, s));
    assert.equal(q.approval_valid_until, new Date(s.expiresAt).toISOString());
    assert.equal(db.commands.at(-1)?.[4], 2000);
    const acquire = w.deps.acquireLock!;
    w.deps.acquireLock = async (...args) => { w.later(2000); return acquire(...args); };
    assert.equal((await approvePayment(ARGS, w.deps, s, q.preview_id)).isError, true);
    assert.equal((await presentPayment(ARGS, w.deps, s)).isError, true);
    assert.deepEqual([w.rows.length, w.sent.length], [0, 0]);
  });

  it("never presents mismatched prices or undisclosed terms", async () => {
    const w = world();
    const db = storage();
    const s = session(db.connect());
    for (const patch of [{ quoted_total: TOTAL - 1 }, { currency: "USD" }, { guest_name: "" }, { approved: true }]) {
      assert.equal((await presentPayment({ ...ARGS, ...patch }, w.deps, s)).isError, true);
    }
    const get = w.deps.getOffer;
    w.deps.getOffer = async args => {
      const b = body(await get(args));
      b.official_offer_summary.refund_schedule[0].conditions = "Extra conditions";
      return { structuredContent: b, content: [{ type: "text", text: JSON.stringify(b) }] };
    };
    assert.equal((await presentPayment(ARGS, w.deps, s)).isError, true);
    assert.equal(db.commands.length, 0);
  });

  it("does not charge after expiry during the store claim or pending insert", async () => {
    for (const phase of ["claim", "insert"]) {
      const { w, s, id } = await setup();
      const claim = s.store.claim;
      s.store.claim = async (k, v) => { if (phase === "claim") w.later(10 * MIN); return claim(k, v); };
      w.pause = op => { if (phase === "insert" && op.kind === "insert") w.later(10 * MIN); };
      assert.equal((await approvePayment(ARGS, w.deps, s, id)).isError, true);
      assert.equal(w.sent.length, 0);
      assert.equal(w.rows.some(row => row.status !== "cancelled"), false);
    }
  });

  it("rechecks the seller, account, network profile, price and actual terms under the lock", async () => {
    for (const changed of ["price", "name", "refund", "profile", "account", "age", "terms"]) {
      const { w, s, id } = await setup();
      const get = w.deps.getOffer;
      let offers = 0;
      w.deps.getOffer = async args => {
        const b = body(await get(args));
        const summary = b.official_offer_summary;
        if (++offers === 2) {
          if (changed === "price") summary.price.total++;
          if (changed === "name") summary.property.name = "Changed name";
          if (changed === "refund") summary.refund_schedule[0].refund_percent = 40;
          if (changed === "age") summary.minimum_guest_age = 21;
          if (changed === "terms") summary.terms = "New terms";
        }
        return { structuredContent: b, content: [{ type: "text", text: JSON.stringify(b) }] };
      };
      if (changed === "profile") w.deps.networkProfile = async () => offers === 2 ? "another" : "profile_test_host123";
      if (changed === "account") w.db = (op, run) => {
        const response = run();
        if (op.table === "host_direct_charge_accounts" && offers === 2) (response.data as Row).stripe_account_id = "acct_Another";
        return response;
      };
      assert.equal((await approvePayment(ARGS, w.deps, s, id)).isError, true, changed);
      assert.deepEqual([w.rows.length, w.sent.length], [0, 0]);
      assert.equal((await approvePayment(ARGS, w.deps, s, id)).isError, true);
    }
  });

  it("refuses a different signed quote before the lock even if both reads match each other", async () => {
    const { w, s, id } = await setup();
    w.deps.networkProfile = async () => "another";
    assert.equal((await approvePayment(ARGS, w.deps, s, id)).isError, true);
    w.deps.networkProfile = async () => "profile_test_host123";
    assert.equal((await approvePayment(ARGS, w.deps, s, id)).isError, true);
    assert.deepEqual([w.rows.length, w.sent.length], [0, 0]);
  });

  it("cannot revive a submitted preview after an early refusal and price reversal", async () => {
    const { w, s, id, db } = await setup();
    const original = w.deps.getOffer;
    w.deps.getOffer = async args => {
      const b = body(await original(args));
      b.official_offer_summary.price.total++;
      return { structuredContent: b, content: [{ type: "text", text: JSON.stringify(b) }] };
    };
    assert.equal((await approvePayment(ARGS, w.deps, s, id)).isError, true);
    w.deps.getOffer = original;
    assert.equal((await approvePayment(ARGS, w.deps, s, id)).isError, true);
    assert.deepEqual([w.rows.length, w.sent.length, db.claims], [0, 0, 1]);
  });

  it("reports processing only for this exact, verified test payment", async () => {
    for (const patch of [null, { livemode: true }, { metadata: {} }, { object: "charge" }, { amount: 1 },
      { currency: "usd" }, { application_fee_amount: 10 }, { transfer_data: {} }, { status: "requires_action" }]) {
      const { w, s, id } = await setup();
      w.pay[ARGS.payment_token] = "processing";
      if (patch) w.shape = pi => { Object.assign(pi, patch); };
      const result = await approvePayment(ARGS, w.deps, s, id);
      if (patch) assert.equal(result.isError, true, JSON.stringify(patch));
      else assert.deepEqual(body(result), { status: "pending", stripe_mode: "test" });
      assert.equal(w.mails.length, 0);
      assert.doesNotMatch(JSON.stringify(result), /guest_token|payment_intent|guest@|spt_|next_action|booking_id/);
    }
  });

  it("cannot confirm from a lost, malformed or uncertain Redis reply", async () => {
    const { w, s, db, id } = await setup();
    db.breakReply();
    assert.equal((await approvePayment(ARGS, w.deps, s, id)).isError, true);
    assert.equal((await approvePayment(ARGS, w.deps, s, id)).isError, true);
    for (const send of [
      async () => { throw new Error("offline-only private fixture"); },
      async () => new Response("broken"), async () => Response.json({ result: "1" }),
      async () => Response.json({ result: true }), async () => Response.json({ result: "OK" }, { status: 500 }),
    ]) {
      const unavailable = session(redisApprovalStore(config, send));
      const preview = await presentPayment(ARGS, w.deps, unavailable);
      assert.equal(preview.isError, true);
      assert.doesNotMatch(JSON.stringify(preview), /fixture|offline-only|preview_id/);
      assert.equal((await approvePayment(ARGS, w.deps, unavailable, id)).isError, true);
      assert.equal(await declinePayment(ARGS, w.deps, unavailable, id), false);
    }
    assert.deepEqual([w.rows.length, w.sent.length], [0, 0]);
  });

  it("never sends a Redis token to a caller-selected URL or through a redirect", () => {
    for (const url of ["https://unrelated.invalid", "http://example.upstash.io", "https://example.upstash.io@other.invalid",
      "https://example.upstash.io/fake", "https://example.upstash.io?q=x", "https://example.upstash.io.evil.invalid"]) {
      assert.throws(() => redisApprovalStore({ ...config, url }), /Invalid/);
    }
  });
});
