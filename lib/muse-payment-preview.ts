/**
 * Local preview of a successful getPaymentOptions result. The caller supplies
 * its trusted fixture identity independently of the result. This projection
 * cannot verify the offer, authorise checkout or identify a real seller.
 */
type Fields = Record<string, unknown>;
type SellerFixture = Readonly<{ domain: string; label: string }>;

function record(value: unknown): Fields | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Fields : null;
}

function result(structuredContent: Fields, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }],
    structuredContent,
    ...(isError ? { isError: true } : {}),
  };
}

// A refusal must not echo the previous tool's text, exception, metadata or URLs.
function unavailable() {
  return result({ error: "payment_preview_unavailable" }, true);
}

function day(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

function schedule(value: unknown) {
  if (!Array.isArray(value)) return null;
  let previous = Infinity;
  const rows = [];
  for (const item of value) {
    const row = record(item);
    const hours = row?.hours_before_checkin;
    const percent = row?.refund_percent;
    if (typeof hours !== "number" || !Number.isSafeInteger(hours) || hours < 0 || hours >= previous ||
        typeof percent !== "number" || !Number.isInteger(percent) || percent < 0 || percent > 100) return null;
    rows.push({ hours_before_checkin: hours, refund_percent: percent });
    previous = hours;
  }
  return rows;
}

const currencies = new Set(Intl.supportedValuesOf("currency"));

/** Use the same clock as the test booking server. No database or network calls. */
export function previewMusePaymentOptions(raw: unknown, seller: SellerFixture, nowMs = Date.now()) {
  const envelope = record(raw);
  const data = record(envelope?.structuredContent);
  if (!envelope || (envelope.isError !== undefined && envelope.isError !== false) ||
      !data || "error" in data || data.stripe_mode !== "test" ||
      data.total_is_all_inclusive !== true || data.platform_fee !== 0) return unavailable();

  const merchant = record(data.seller);
  // Never use the property's own name as a seller label. It can contain an address.
  const label = seller?.label;
  if (!merchant || typeof label !== "string" || !/^Host [1-9]\d{0,2}$/.test(label) ||
      typeof seller.domain !== "string" || !seller.domain || merchant.domain !== seller.domain ||
      merchant.role !== "seller_and_merchant_of_record") return unavailable();

  const stay = record(data.stay);
  const check_in = stay?.check_in;
  const check_out = stay?.check_out;
  const guests = stay?.guests;
  const until = data.signed_offer_valid_until;
  if (!day(check_in) || !day(check_out) || check_in >= check_out ||
      typeof guests !== "number" || !Number.isInteger(guests) || guests < 1 || guests > 50 ||
      typeof until !== "string" || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?Z$/.test(until) ||
      !day(until.slice(0, 10)) || !Number.isFinite(nowMs) || !(Date.parse(until) > nowMs)) return unavailable();

  const terms = schedule(record(data.cancellation)?.refund_schedule);
  const methods = data.payment_methods;
  const method = Array.isArray(methods) && methods.length === 1 ? record(methods[0]) : null;
  const minor = method?.amount_minor;
  const currency = data.currency;
  if (!terms || method?.type !== "stripe_shared_payment_token" ||
      typeof currency !== "string" || !currencies.has(currency) || method.currency !== currency.toLowerCase() ||
      new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits !== 2 ||
      typeof minor !== "number" || !Number.isSafeInteger(minor) || minor <= 0 ||
      data.total !== minor / 100) return unavailable();

  // getPaymentOptions supplies an inclusive total and platform fee only.
  // Never turn the absence of an itemised tax or host fee into a zero.
  return result({
    preview_only: true, stripe_mode: "test",
    seller: { name: label, role: "seller_and_merchant_of_record" },
    stay: { check_in, check_out, guests },
    total: minor / 100, currency, total_is_all_inclusive: true, platform_fee: 0,
    tax_and_fee_breakdown: null,
    signed_offer_valid_until: until,
    cancellation: { refund_schedule: terms },
    payment_methods: [{ type: "stripe_shared_payment_token", amount_minor: minor, currency: currency.toLowerCase() }],
  });
}
