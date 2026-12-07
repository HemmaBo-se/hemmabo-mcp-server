#!/usr/bin/env node
// Meta's test account, the whole journey through /mcp/muse (CEO 2026-12-07: «När jag har mergat den,
// kör hela flödet via testkontot och visa resultatet före ansökan»).
//
// Calls the deployed https://www.hemmabo.com/mcp/muse exactly as Muse would, with Meta's test key:
// tools/list → payment options → (a test Shared Payment Token, minted with Stripe's test helper as
// Muse would from Link) → book → booking status → cancel (quote, then the approved amount) → the
// refund read back on the host's account. The server writes only to the separate test database and
// uses Stripe test mode; this script reads Stripe in test mode only.
//
// Env: MUSE_REVIEW_API_KEY, STRIPE_TEST_SECRET_KEY (both required), MUSE_TEST_PROFILE (the host's
// Stripe profile id, optional: when set the token is minted for that profile, as Muse would).
// The report carries only answers from the server and Stripe; nothing read from the environment.
const KEY = process.env.STRIPE_TEST_SECRET_KEY ?? "";
const REVIEW = process.env.MUSE_REVIEW_API_KEY ?? "";
const PROFILE = process.env.MUSE_TEST_PROFILE || null;
const ENDPOINT = "https://www.hemmabo.com/mcp/muse";
const ACCOUNT = "acct_1UjkmIB1iPyQHmbF";
const STAY = { domain: "villaakerlyckan.se", checkIn: "2027-11-17", checkOut: "2027-11-19", guests: 2 };
const report = { started_at: new Date().toISOString(), endpoint: ENDPOINT, profile_used: Boolean(PROFILE), steps: [] };
function finish(code) {
  report.finished_at = new Date().toISOString();
  report.ok = report.steps.length > 0 && report.steps.every((s) => s.ok);
  console.log(JSON.stringify(report, null, 2));
  process.exit(code);
}
const step = (name, ok, facts = {}) => { report.steps.push({ name, ok, ...facts }); if (!ok) finish(1); };
if (!/^(sk|rk)_test_/.test(KEY)) step("test key", false, { error: "STRIPE_TEST_SECRET_KEY is not a test key" });
if (REVIEW.length < 32) step("review key", false, { error: "MUSE_REVIEW_API_KEY is not set" });

let id = 0;
async function call(method, params, auth = true) {
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (auth) headers.Authorization = `Bearer ${REVIEW}`;
  const res = await fetch(ENDPOINT, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
  const text = await res.text();
  const json = text.startsWith("{") ? JSON.parse(text) : JSON.parse(text.split("\n").find((l) => l.startsWith("data:"))?.slice(5) ?? "null");
  return { status: res.status, json };
}
const tool = async (name, args) => {
  const r = await call("tools/call", { name, arguments: args });
  const result = r.json?.result ?? {};
  let body = result.structuredContent;
  if (!body) { try { body = JSON.parse(result.content?.[0]?.text ?? "null"); } catch { body = null; } }
  return { isError: result.isError === true, body: body ?? {} };
};
async function stripe(method, path, form, version) {
  const headers = { Authorization: `Bearer ${KEY}`, "Stripe-Account": ACCOUNT };
  if (form) headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (version) headers["Stripe-Version"] = version;
  const res = await fetch(`https://api.stripe.com${path}`, { method, headers, body: form ? new URLSearchParams(form).toString() : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// 1. Only the test key sees the booking tools.
const names = (r) => (r.json?.result?.tools ?? []).map((t) => t.name);
const anon = await call("tools/list", {}, false);
const keyed = await call("tools/list", {});
step("booking tools only for the test key", !names(anon).includes("hemmabo_book_stay") && names(keyed).includes("hemmabo_book_stay"), { anonymous_tools: names(anon).length, test_key_tools: names(keyed).length });

// 2. Price and payment option from the signed offer.
const opts = await tool("hemmabo_get_payment_options", STAY);
const o = opts.body;
step("price from the signed offer", !opts.isError && Number.isFinite(o.total), { total: o.total ?? null, currency: o.currency ?? null, platform_fee: o.platform_fee ?? null, error: opts.isError ? o.error : undefined });

// 3. A test token for exactly that total, granted to the host's account (for the profile, if given).
const form = {
  payment_method: "pm_card_visa",
  "usage_limits[currency]": String(o.currency).toLowerCase(),
  "usage_limits[max_amount]": String(Math.round(o.total * 100)),
  "usage_limits[expires_at]": String(Math.floor(Date.now() / 1000) + 3600),
};
if (PROFILE) form["seller_details[network_business_profile]"] = PROFILE;
const spt = await stripe("POST", "/v1/test_helpers/shared_payment/granted_tokens", form, "2026-07-08.preview");
step("test token granted", spt.status === 200 && typeof spt.body?.id === "string", { spt_status: spt.status, for_profile: Boolean(PROFILE), spt_error: spt.body?.error?.code ?? spt.body?.error?.message ?? undefined });

// 4. Book and pay through Muse's tool.
const booked = await tool("hemmabo_book_stay", { ...STAY, quoted_total: o.total, currency: o.currency, guest_name: "Muse Review Guest", guest_email: "muse-review@example.invalid", guest_language: "en", payment_token: spt.body.id, request_id: `muse-review-${Date.now()}` });
const b = booked.body;
step("booked and paid", !booked.isError && b.status === "confirmed", { status: b.status ?? null, error: booked.isError ? b.error : undefined });

// 5. The payment on the host's own account, test mode, no fee, no transfer.
const piId = b.payment?.payment_intent_id;
const pi = await stripe("GET", `/v1/payment_intents/${piId}`);
step("payment on the host's own account", pi.status === 200 && pi.body?.status === "succeeded" && pi.body?.livemode === false && !pi.body?.application_fee_amount && !pi.body?.transfer_data, { payment_intent: piId ?? null, amount: pi.body?.amount ?? null, currency: pi.body?.currency ?? null });

// 6. Status.
const status = await tool("hemmabo_get_booking", { booking_id: b.booking_id, guest_token: b.guest_token });
step("booking status", !status.isError && status.body.status === "confirmed", { status: status.body.status ?? null });

// 7. Cancel: first the refund the terms give now, then the cancellation for that amount.
const quote = await tool("hemmabo_cancel_booking", { booking_id: b.booking_id, guest_token: b.guest_token });
const amount = quote.body.refundAmount ?? quote.body.refund_amount;
step("refund quoted from the terms", !quote.isError && Number.isFinite(amount), { refund_amount: amount ?? null, error: quote.isError ? quote.body.error : undefined });
const cancelled = await tool("hemmabo_cancel_booking", { booking_id: b.booking_id, guest_token: b.guest_token, approved_refund_amount: amount, reason: "Meta review test" });
step("cancelled", !cancelled.isError, { status: cancelled.body.status ?? null, error: cancelled.isError ? cancelled.body.error : undefined });

// 8. The refund read back on the host's account.
const after = await stripe("GET", `/v1/payment_intents/${piId}?expand[]=latest_charge`);
const refunded = after.body?.latest_charge?.amount_refunded ?? 0;
step("refund on the host's account", refunded === Math.round(amount * 100), { amount_refunded: refunded });

finish(0);
