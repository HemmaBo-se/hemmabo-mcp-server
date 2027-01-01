import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { previewMusePaymentOptions } from "../lib/muse-payment-preview.js";

const seller = { domain: "synthetic.example", label: "Host 1" };
const now = Date.parse("2030-01-01T10:00:00Z");
const expiry = "2030-01-01T10:10:00.000Z";
const stay = { check_in: "2030-02-01", check_out: "2030-02-03", guests: 2 };
const rows = [
  { hours_before_checkin: 72, refund_percent: 100 },
  { hours_before_checkin: 24, refund_percent: 50 },
];
const method = { type: "stripe_shared_payment_token", amount_minor: 494029, currency: "sek" };
const fixture = {
  seller: { domain: seller.domain, name: "Synthetic property", role: "seller_and_merchant_of_record" },
  stay, total: 4940.29, currency: "SEK", total_is_all_inclusive: true, platform_fee: 0,
  signed_offer_valid_until: expiry, cancellation: { refund_schedule: rows },
  payment_methods: [{ ...method, network_business_profile: "profile_test_private" }],
  stripe_mode: "test",
};

function rejected(raw: unknown, identity = seller, clock = now) {
  const view = previewMusePaymentOptions(raw, identity, clock);
  assert.equal(view.isError, true);
  assert.deepEqual(view.structuredContent, { error: "payment_preview_unavailable" });
  assert.deepEqual(view.content, [{ type: "text", text: JSON.stringify(view.structuredContent) }]);
  assert.equal("_meta" in view, false);
}

describe("Private payment preview for offline Muse fixtures", () => {
  it("rebuilds text and structured facts without copying identifiers or free text at any level", () => {
    const sensitive = { address: "Fake street 123", lat: 1.234, lng: 2.345, link: "https://synthetic.example/?address=hidden" };
    const raw = {
      content: [{ type: "text", text: JSON.stringify(sensitive) }], _meta: sensitive,
      structuredContent: {
        ...fixture, ...sensitive, guest_token: "do-not-export", next_action: sensitive,
        seller: { ...fixture.seller, name: sensitive.address, ...sensitive },
        stay: { ...stay, coordinates: sensitive },
        cancellation: { refund_schedule: rows.map(row => ({ ...row, ...sensitive })) },
        payment_methods: [{ ...fixture.payment_methods[0], ...sensitive }],
      },
    };
    const copy = structuredClone(raw);
    const view = previewMusePaymentOptions(raw, seller, now);
    const expected = {
      preview_only: true, stripe_mode: "test",
      seller: { name: "Host 1", role: "seller_and_merchant_of_record" },
      stay, total: 4940.29, currency: "SEK", total_is_all_inclusive: true, platform_fee: 0,
      tax_and_fee_breakdown: null, signed_offer_valid_until: expiry,
      cancellation: { refund_schedule: rows }, payment_methods: [method],
    };
    assert.deepEqual(view, { content: [{ type: "text", text: JSON.stringify(expected) }], structuredContent: expected });
    assert.deepEqual(raw, copy);
    raw.structuredContent.stay.guests = 3;
    raw.structuredContent.cancellation.refund_schedule[0].refund_percent = 0;
    assert.deepEqual(view.structuredContent, expected);
  });

  it("does not recover a quote from fallback text or echo error payloads", () => {
    rejected(null);
    rejected({ content: [{ type: "text", text: JSON.stringify(fixture) }] });
    rejected({ isError: true, structuredContent: fixture });
    rejected({ structuredContent: { ...fixture, error: "private details" } });
  });

  it("requires a test response from the chosen seller and an anonymous fixture label", () => {
    rejected({ structuredContent: { ...fixture, stripe_mode: "live" } });
    rejected({ structuredContent: fixture }, { ...seller, domain: "other.example" });
    rejected({ structuredContent: fixture }, { ...seller, label: "Fake street 123" });
    rejected({ structuredContent: { ...fixture, seller: { ...fixture.seller, role: "platform" } } });
  });

  it("refuses expired or malformed dates and invalid occupancy", () => {
    rejected({ structuredContent: fixture }, seller, Date.parse(expiry));
    rejected({ structuredContent: fixture }, seller, NaN);
    for (const until of [null, "2030-02-30T00:00:00Z", "2030-02-01T24:00:00Z", expiry + " private"]) {
      rejected({ structuredContent: { ...fixture, signed_offer_valid_until: until } });
    }
    for (const edit of [{ check_in: "2030-01-32" }, { check_out: stay.check_in }, { guests: 2.5 }]) {
      rejected({ structuredContent: { ...fixture, stay: { ...stay, ...edit } } });
    }
  });

  it("rejects inconsistent money or untrusted payment methods", () => {
    for (const edit of [
      { currency: "KWD", payment_methods: [{ ...method, currency: "kwd" }] },
      { currency: "USD" }, { total: 4940.294 }, { total: Infinity }, { total_is_all_inclusive: false },
      { platform_fee: 1 }, { payment_methods: [] }, { payment_methods: [method, method] },
      { payment_methods: [{ ...method, type: "https://synthetic.example" }] },
      { payment_methods: [{ ...method, amount_minor: 494030 }] },
    ]) rejected({ structuredContent: { ...fixture, ...edit } });
  });

  it("preserves an explicit no-refund policy", () => {
    const raw = { structuredContent: { ...fixture, cancellation: { refund_schedule: [] } } };
    assert.deepEqual(previewMusePaymentOptions(raw, seller, now).structuredContent.cancellation, { refund_schedule: [] });
  });

  it("never guesses cancellation terms or reorders inconsistent rows", () => {
    for (const refund_schedule of [
      undefined, null, [{ ...rows[0], refund_percent: 50.5 }], [rows[1], rows[0]], [rows[0], rows[0]], [null],
      [{ ...rows[0], hours_before_checkin: "address" }], [{ ...rows[1], refund_percent: 101 }],
    ]) rejected({ structuredContent: { ...fixture, cancellation: { refund_schedule } } });
  });
});
