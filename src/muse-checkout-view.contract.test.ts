import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { checkoutView, type CheckoutContext } from "../lib/muse-checkout-view.js";
import { ARGS, DOMAIN, MIN, SPT, T0, body, paidButEnded, world } from "./muse-payment-world.js";

import { sweepLatePayments } from "../lib/muse-booking.js";
import { quiet } from "./muse-payment-http.js";

const origin = "https://guest.example.test";
const url = origin + "/checkout";
const random = () => randomBytes(32).toString("base64url");

function setup() {
  const w = world();
  const saved = new Map<string, string>();
  const ctx: CheckoutContext = {
    origin, args: { ...ARGS }, deps: w.deps,
    session: {
      secret: random(), sessionId: random(), expiresAt: T0 + 15 * MIN, seller: { domain: DOMAIN, label: "Host 1" },
      store: {
        async save(key, value) { saved.set(key, value); return true; },
        // Deliberately never expire here. The approval itself must have a deadline too.
        async claim(key, value) { return saved.get(key) === value && saved.delete(key); },
      },
    },
  };
  const get = () => checkoutView(new Request(url), ctx);
  const post = (fields: URLSearchParams, headers: HeadersInit = { origin }, context = ctx) =>
    checkoutView(new Request(url, { method: "POST", headers, body: fields }), context);
  const privatePage = async (result: Response) => {
    const html = await result.text();
    assert.match(html, /Endast test/);
    assert.match(result.headers.get("cache-control")!, /no-store/);
    const policy = result.headers.get("content-security-policy")!;
    assert.match(policy, /frame-ancestors 'none'/);
    assert.match(policy, /default-src 'none'/);
    assert.match(policy, /form-action 'self'/);
    assert.doesNotMatch(html, /<script|https?:|@import|<img|<iframe|Test Stay|Test Guest|prop-test|sk_test_|acct_|profile_test_|guest@|spt_|gt-1|pi_1|req-1/);
    for (const secret of [DOMAIN, ctx.session.sessionId, ctx.session.secret]) assert.equal(html.includes(secret), false);
    return html;
  };
  const review = async () => {
    const res = await get();
    assert.equal(res.status, 200);
    const html = await privatePage(res);
    const forms = [...html.matchAll(/<form method="post" action="\/checkout"[^>]*>(.*?)<\/form>/gs)];
    assert.equal(forms.length, 2);
    function submit(index: number) {
      const fields = new URLSearchParams();
      for (const [, name, value] of forms[index][1].matchAll(/name="(\w+)" value="([^"]+)"/g)) fields.append(name, value);
      return fields;
    }
    const approve = submit(0), decline = submit(1);
    assert.equal(approve.get("decision"), "approve");
    assert.equal(decline.get("decision"), "decline");
    assert.notEqual(approve.get("csrf"), decline.get("csrf"));
    return { html, approve, decline };
  };
  const untouched = () => assert.deepEqual([w.creates.length, w.rows.length, w.mails.length], [0, 0, 0]);
  return { w, ctx, get, review, post, privatePage, untouched };
}

describe("Guest approval through the private test form", () => {
  it("shows terms, actual approval deadline and inclusive total, then accepts exactly one explicit decision", async () => {
    const { w, review, post, privatePage, untouched } = setup();
    w.validUntil = new Date(T0 + 2 * MIN).toISOString();
    const { html, approve } = await review();
    assert.match(html, /Host 1/);
    assert.match(html, /2027-01-15.*2027-01-17.*Gäster<\/dt><dd>2/s);
    assert.match(html, /336 timmar.*100 %/);
    assert.match(html, /2026-12-07 10:02:00 UTC/);
    assert.match(html, /Godkänn testbetalning på 4\s900,00 SEK/);
    assert.match(html, /type="checkbox"[^>]+required/);
    assert.doesNotMatch(html, /\bchecked\b/);
    untouched();
    const results = await Promise.all([post(approve), post(approve)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    const success = await privatePage(results.find(r => r.ok)!);
    assert.match(success, /Testbokningen är bekräftad/);
    assert.doesNotMatch(success, /<form/);
    assert.equal((await post(approve)).status, 409);
    assert.deepEqual([w.creates.length, w.rows.length, w.mails.length], [1, 1, 1]);
    assert.equal(w.rows[0].status, "confirmed");
  });

  it("declining requires no approval checkbox and permanently burns both actions for that preview", async () => {
    const { review, post, privatePage, untouched } = setup();
    const { approve, decline } = await review();
    assert.equal(decline.has("consent"), false);
    const result = await post(decline);
    assert.equal(result.status, 200);
    assert.match(await privatePage(result), /Du avstod/);
    assert.equal((await post(approve)).status, 409);
    assert.equal((await post(decline)).status, 409);
    untouched();
  });

  it("uses the earlier session deadline and refuses a valid form when its guest session has ended", async () => {
    const { ctx, w, review, post, get, untouched } = setup();
    ctx.session.expiresAt = T0 + MIN;
    const { approve, html } = await review();
    assert.match(html, /2026-12-07 10:01:00 UTC/);
    w.later(MIN);
    assert.equal((await post(approve)).status, 403);
    assert.equal((await get()).status, 403);
    untouched();
  });

  it("expires even an accepted form if the guest session ends while waiting for the booking lock", async () => {
    const { ctx, w, review, post, untouched } = setup();
    ctx.session.expiresAt = T0 + MIN;
    const { approve } = await review();
    const lock = w.deps.acquireLock!;
    w.deps.acquireLock = async (...args) => {
      w.later(MIN);
      return lock(...args);
    };
    assert.equal((await post(approve)).status, 409);
    untouched();
  });

  it("refuses cross-site requests, changed origins and paths, insecure origins and missing POST origins", async () => {
    const { review, post, ctx, untouched } = setup();
    const { approve } = await review();
    for (const headers of [{}, { origin: "null" }, { origin: "https://other.example.test" }, { origin, "sec-fetch-site": "cross-site" }] as HeadersInit[]) {
      assert.equal((await post(approve, headers)).status, 403);
    }
    for (const bad of [url + "?decision=approve", origin + "/other", url.replace("guest.", "other.")]) {
      assert.equal((await checkoutView(new Request(bad), ctx)).status, 403);
    }
    const plain = "http://guest.example.test";
    assert.equal((await checkoutView(new Request(plain + "/checkout"), { ...ctx, origin: plain })).status, 403);
    assert.equal((await checkoutView(new Request(url, { method: "PUT" }), ctx)).status, 405);
    untouched();
  });

  it("refuses unchecked consent, tampering, duplicate fields, alternate content types, extra data and oversized bodies", async () => {
    const { review, post, ctx, untouched } = setup();
    const { approve, decline } = await review();
    for (const edit of [
      (f: URLSearchParams) => f.delete("consent"),
      (f: URLSearchParams) => f.set("consent", "no"),
      (f: URLSearchParams) => f.set("csrf", random()),
      (f: URLSearchParams) => f.set("csrf", decline.get("csrf")!),
      (f: URLSearchParams) => f.set("preview", "x".repeat(75)),
      (f: URLSearchParams) => f.append("decision", "approve"),
      (f: URLSearchParams) => f.append("quoted_total", "1"),
      (f: URLSearchParams) => f.append("extra", "x".repeat(1024)),
    ]) {
      const fields = new URLSearchParams(approve);
      edit(fields);
      assert.equal((await post(fields)).ok, false);
    }
    assert.equal((await post(approve, { origin, "content-type": "text/plain" })).status, 400);
    const other = { ...ctx, session: { ...ctx.session, sessionId: random() } };
    assert.equal((await post(approve, { origin }, other)).status, 403);
    untouched();
  });

  it("rejects replaced, expired or changed offers even when the form's origin and proof are valid", async () => {
    const { w, review, post, untouched } = setup();
    const first = await review(), second = await review();
    assert.equal((await post(first.approve)).status, 409);
    w.later(10 * MIN);
    assert.equal((await post(second.approve)).status, 409);
    const fresh = await review();
    const getOffer = w.deps.getOffer;
    w.deps.getOffer = async args => {
      const offer = body(await getOffer(args));
      offer.official_offer_summary.refund_schedule = [];
      return { structuredContent: offer, content: [{ type: "text", text: JSON.stringify(offer) }] };
    };
    assert.equal((await post(fresh.approve)).status, 409);
    assert.match((await review()).html, /Ingen återbetalning/);
    untouched();
  });

  it("never presents or approves with a live key and never echoes backend failures", async () => {
    const { w, get, review, post, privatePage, untouched } = setup();
    const { approve } = await review();
    w.deps.stripeKey = "sk_live_synthetic";
    assert.equal((await get()).status, 403);
    assert.equal((await post(approve)).status, 403);
    w.deps.stripeKey = "sk_test_fixture";
    w.deps.getOffer = async () => { throw new Error(ARGS.guest_email + SPT); };
    const error = await get();
    assert.equal(error.ok, false);
    assert.doesNotMatch(await privatePage(error), /<form/);
    untouched();
  });

  it("separates a verified processing payment from a confirmed booking and offers no new payment", async () => {
    const { w, review, post, privatePage } = setup();
    w.pay[SPT] = "processing";
    const { approve } = await review();
    const response = await post(approve);
    assert.equal(response.status, 202);
    const html = await privatePage(response);
    assert.match(html, /Testbetalningen behandlas/);
    assert.match(html, /Gör ingen ny betalning/);
    assert.doesNotMatch(html, /<form|Testbokningen är bekräftad/);
    assert.equal((await post(approve)).status, 409);
    assert.deepEqual([w.intents.length, w.rows[0].status, w.mails.length], [1, "pending", 0]);
  });

  it("never labels an unmatched or authentication-dependent intent as verified processing", async () => {
    for (const status of ["processing", "requires_action"]) {
      const { w, review, post, privatePage } = setup();
      w.pay[SPT] = status;
      if (status === "processing") w.shape = pi => { pi.livemode = true; };
      const { approve } = await review();
      const response = await post(approve);
      assert.equal(response.status, 409);
      assert.doesNotMatch(await privatePage(response), /<form|Testbetalningen behandlas|next_action|use_stripe_sdk/);
    }
  });

  it("never recommends paying again if the provider's reply is lost", async () => {
    const { w, review, post, privatePage } = setup();
    const { approve } = await review();
    w.net = (_url, method, run) => {
      if (method === "POST") { run(); throw new Error("spt_one lost reply"); }
      return run();
    };
    const error = await post(approve);
    assert.equal(error.status, 409);
    const html = await privatePage(error);
    assert.match(html, /Kontrollera bokningsstatus/);
    assert.doesNotMatch(html, /<form|Testbokningen är bekräftad/);
    assert.equal((await post(approve)).status, 409);
    assert.equal(w.intents.length, 1);
  });
});

describe("Rebooking through the actual private form", () => {
  for (const status of ["succeeded", "canceled", "failed", "pending", "requires_action", "partial"]) {
    it("ten concurrent submissions immediately after a refund, latest state " + status, async () => {
      const { w, ctx, review, post } = setup();
      await paidButEnded(w);
      await quiet(() => sweepLatePayments(w.deps));
      assert.equal(w.row.refund_outcome.action, "refunded");
      const now = w.clock;
      ctx.session.expiresAt = now + 10 * MIN;
      ctx.args = { ...ARGS, payment_token: "spt_again", request_id: "approved-replacement" };
      const { approve } = await review();
      if (status === "partial") w.refunds[0].amount -= 1;
      else w.refunds[0].status = status;
      const replies = await quiet(() => Promise.all(Array.from({ length: 10 }, () => post(approve))));
      const expected = status === "succeeded" ? 1 : 0;
      assert.equal(replies.filter(r => r.status === 200).length, expected);
      assert.deepEqual([w.creates.length, w.mails.length, w.refunds.length], [1 + expected, expected, 1]);
      assert.equal(w.clock, now);
      if (expected) assert.equal(w.rows[1].status, "confirmed");
    });
  }
});
