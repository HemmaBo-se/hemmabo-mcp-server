#!/usr/bin/env node
// Muse pilot, Stripe TEST mode, from price to refund (CEO 2026-12-07: «provkör den nya
// Muse-bokningen i Stripes testläge, från pris till återbetalning. Använd villans egen Stripe-profil»).
//
// Runs the real lib/muse-booking.ts code (dist/) against Stripe's API in test mode, on the host's own
// connected account (Stripe-Account), with the host domain's real signed offer read from
// https://www.hemmabo.com/mcp. The database is an in-memory stand-in: no booking row, e-mail, push or
// channel-manager call is made in production. No real charge can happen: the key must be sk_test_/rk_test_.
//
// Env: STRIPE_TEST_SECRET_KEY (required), MUSE_TEST_PROFILE (the host's Stripe profile id, if any).
// Prints one JSON report built only from Stripe's and the booking code's answers; nothing read from
// the environment is printed.
import { bookStay, getPaymentOptions, settleLatePayment, MUSE_BOOKING_SOURCE } from "../dist/lib/muse-booking.js";
import { sptApiVersion } from "../dist/src/stripe.js";

const KEY = process.env.STRIPE_TEST_SECRET_KEY ?? "";
// The pilot: Villa Åkerlyckan's own Stripe account and domain. Fixed here, never read from the
// environment, so the report below carries nothing that came from it.
const ACCOUNT = "acct_1UjkmIB1iPyQHmbF";
const DOMAIN = "villaakerlyckan.se";
const PROFILE = process.env.MUSE_TEST_PROFILE || null;
const report = { started_at: new Date().toISOString(), mode: "test", account: "acct_1UjkmIB1iPyQHmbF", domain: "villaakerlyckan.se", steps: [] };
const step = (name, ok, facts = {}) => { report.steps.push({ name, ok, ...facts }); if (!ok) finish(1); };
function finish(code) {
  report.finished_at = new Date().toISOString();
  report.ok = report.steps.every((s) => s.ok);
  console.log(JSON.stringify(report, null, 2));
  process.exit(code);
}
if (!/^(sk|rk)_test_/.test(KEY)) { report.steps.push({ name: "test key", ok: false, error: "STRIPE_TEST_SECRET_KEY is not a test key" }); finish(1); }

// Dates far ahead, so the real offer is for nights nobody books: 2027-11-10–12, 2 guests.
const STAY = { domain: DOMAIN, checkIn: "2027-11-10", checkOut: "2027-11-12", guests: 2 };

async function stripe(method, path, form, account = ACCOUNT, version) {
  const headers = { Authorization: `Bearer ${KEY}`, "Stripe-Account": account };
  if (form) headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (version) headers["Stripe-Version"] = version;
  const res = await fetch(`https://api.stripe.com${path}`, { method, headers, body: form ? new URLSearchParams(form).toString() : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// The real signed offer, from the public MCP endpoint.
async function getOffer(s) {
  const res = await fetch("https://www.hemmabo.com/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "vrp_get_verified_stay_offer", arguments: { domain: s.domain, checkIn: s.check_in, checkOut: s.check_out, guests: s.guests } } }),
  });
  const j = await res.json();
  return j.result;
}

// In-memory database: the host's test-mode account, the property, and the bookings this run writes.
const bookings = new Map();
let propertyId = null;
function db() {
  const from = (table) => {
    const op = { table, kind: "select", payload: null, filters: [] };
    const q = {
      select() { return q; },
      insert(p) { op.kind = "insert"; op.payload = p; return q; },
      update(p) { op.kind = "update"; op.payload = p; return q; },
      eq(k, v) { op.filters.push(["eq", k, v]); return q; },
      is(k, v) { op.filters.push(["is", k, v]); return q; },
      in() { return q; }, neq() { return q; }, lt() { return q; }, gt() { return q; }, lte(k, v) { op.filters.push(["lte", k, v]); return q; }, or() { return q; }, order() { return q; }, limit() { return q; },
      maybeSingle() { return run(); }, single() { return run(); },
      then(a, b) { return run(true).then(a, b); },
    };
    const match = (row) => op.filters.every(([k, key, v]) => k === "eq" ? row[key] === v : k === "lte" ? Date.parse(row[key]) <= (v === "now" ? Date.now() : Date.parse(v)) : (row[key] ?? null) === v);
    async function run(list = false) {
      if (table === "host_direct_charge_accounts") return { data: { stripe_account_id: ACCOUNT, livemode: false, charges_ready_at: "2026-12-06T19:50:27Z" }, error: null };
      if (table === "properties") return { data: { id: propertyId, name: "Villa Åkerlyckan", domain: DOMAIN, host_id: "test-host" }, error: null };
      if (table === "bookings" && op.kind === "insert") {
        const id = crypto.randomUUID();
        const row = { id, guest_token: crypto.randomUUID(), ...op.payload };
        bookings.set(id, row);
        return { data: row, error: null };
      }
      if (table === "bookings" && op.kind === "update") {
        const hit = [...bookings.values()].find(match);
        if (!hit) return { data: null, error: null };
        Object.assign(hit, op.payload);
        return { data: { id: hit.id }, error: null };
      }
      return { data: list ? [] : null, error: null };
    }
    return q;
  };
  return { from };
}

const deps = {
  db: db(),
  stripeKey: KEY,
  fetch: (i, init) => fetch(i, init),
  getOffer,
  acquireLock: async () => ({ lockId: "test-lock" }),
  releaseLock: async () => {},
  availability: async () => ({ available: true }),
  networkProfile: async () => PROFILE ?? "profile_test_placeholder",
  afterConfirmed: async () => {},
};

// 0. The host's account in test mode.
const acct = await stripe("GET", `/v1/accounts/${ACCOUNT}`, null, undefined);
step("host account readable in test mode", acct.status === 200, { charges_enabled: acct.body?.charges_enabled ?? null, type: acct.body?.type ?? null });

// 1. Price: the real signed total and the payment option.
const opts = await getPaymentOptions(STAY, deps);
const o = opts.structuredContent ?? {};
propertyId = null;
step("price from the signed offer", !opts.isError, { total: o.total ?? null, currency: o.currency ?? null, platform_fee: o.platform_fee ?? null, error: opts.isError ? o.error : undefined });

// 2. A test SPT granted to the host's account (what Muse mints from Link), for exactly that total.
const amountMinor = Math.round(o.total * 100);
const sptForm = {
  payment_method: "pm_card_visa",
  "usage_limits[currency]": String(o.currency).toLowerCase(),
  "usage_limits[max_amount]": String(amountMinor),
  "usage_limits[expires_at]": String(Math.floor(Date.now() / 1000) + 3600),
};
if (PROFILE) sptForm["seller_details[network_business_profile]"] = PROFILE;
const spt = await stripe("POST", "/v1/test_helpers/shared_payment/granted_tokens", sptForm, ACCOUNT, sptApiVersion());
step("test SPT granted to the host's account", spt.status === 200 && typeof spt.body?.id === "string", { spt_status: spt.status, spt_error: spt.body?.error?.code ?? spt.body?.error?.message ?? undefined });

// The property id comes from the signed offer.
propertyId = (await getOffer({ domain: STAY.domain, check_in: STAY.checkIn, check_out: STAY.checkOut, guests: 2 }))?.structuredContent?.official_offer_summary?.property?.id ?? null;

// 3. Book and pay (direct charge on the host's account).
const booked = await bookStay({ ...STAY, quoted_total: o.total, currency: o.currency, guest_name: "Muse Test Guest", guest_email: "muse-test@example.invalid", payment_token: spt.body.id, request_id: `muse-test-${Date.now()}` }, deps);
const b = booked.structuredContent ?? {};
step("booked and paid", !booked.isError && b.status === "confirmed", { status: b.status ?? null, error: booked.isError ? b.error : undefined, stripe_error: b.stripe_error ?? undefined });
const row = bookings.get(b.booking_id);
step("booking marked as Muse, paid by direct charge", row?.source === MUSE_BOOKING_SOURCE && row?.payment_route === "direct_charge" && row?.payment_account_id === ACCOUNT, {});

// 4. The money sits on the host's own account: the intent is read there, no fee, no transfer.
const piId = b.payment?.payment_intent_id;
const pi = await stripe("GET", `/v1/payment_intents/${piId}?expand[]=latest_charge`);
step("payment on the host's own account", pi.status === 200 && pi.body?.status === "succeeded" && pi.body?.livemode === false && !pi.body?.application_fee_amount && !pi.body?.transfer_data, {
  payment_intent: piId, amount: pi.body?.amount ?? null, currency: pi.body?.currency ?? null, application_fee_amount: pi.body?.application_fee_amount ?? null, transfer_data: pi.body?.transfer_data ?? null,
});

// 5. Cancel and refund on the host's account (the same Stripe call cancel-booking makes for a direct charge).
const refund = await stripe("POST", "/v1/refunds", { payment_intent: piId });
const charge = await stripe("GET", `/v1/payment_intents/${piId}?expand[]=latest_charge`);
step("refunded in full on the host's account", refund.body?.status === "succeeded" && charge.body?.latest_charge?.amount_refunded === pi.body?.amount, { refund_id: refund.body?.id ?? null, refund_status: refund.body?.status ?? null, amount_refunded: charge.body?.latest_charge?.amount_refunded ?? null });

// 6. Late payment: a card that needs authentication leaves the booking pending; after the hold it is
//    expired and the late-payment guard cancels the intent so it can never charge.
const spt3ds = await stripe("POST", "/v1/test_helpers/shared_payment/granted_tokens", { ...sptForm, payment_method: "pm_card_authenticationRequired" }, ACCOUNT, sptApiVersion());
const pending = await bookStay({ ...STAY, quoted_total: o.total, currency: o.currency, guest_name: "Muse Test Guest", guest_email: "muse-test@example.invalid", payment_token: spt3ds.body?.id, request_id: `muse-test-3ds-${Date.now()}` }, deps);
const p = pending.structuredContent ?? {};
const prow = bookings.get(p.booking_id);
if (prow) prow.status = "expired"; // what expire-stale-pending-bookings does after 15 minutes
const late = prow ? await settleLatePayment(prow, deps) : "left";
step("late payment cannot charge after the hold", p.status === "pending" && late === "intent_cancelled", { pending_status: p.status ?? null, late_action: late, error: pending.isError ? p.error : undefined });

finish(0);
