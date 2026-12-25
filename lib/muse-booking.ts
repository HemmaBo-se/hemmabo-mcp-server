/**
 * Booking and payment inside Meta Muse, on the host's own Stripe account.
 *
 * Decision: hemmabo-smart-stays docs/DECISIONS/2026-12-07-muse-booking-direct-charge.md.
 *
 * Muse's connector guidelines (platform.muse.ai/docs §1.1, §2) count a booking
 * as completed only when Muse itself makes the reservation and takes the
 * payment. Muse pays with a Stripe Shared Payment Token (SPT) from Link. This
 * module books a stay and charges that token as a DIRECT CHARGE on the host's
 * own connected Stripe account (Stripe-Account header): the host is the seller
 * and merchant of record, HemmaBo takes no application fee and never holds the
 * money. Refunds run through the node's own cancel-booking, on the same account.
 *
 * Two locks of its own, both code, neither an environment variable:
 *   1. MUSE_BOOKING_ENABLED is false: the four tools are not listed on
 *      /mcp/muse and every call is refused. It is Muse's own lock: the old
 *      agent checkout (/acp/*, AGENT_TRANSACTIONS_ENABLED, S22) is a separate
 *      switch and stays closed when this one opens.
 *   2. MUSE_BOOKING_LIVE is false: even with (1) open, a live Stripe key is
 *      refused before any database write or Stripe call. Only a test key
 *      (sk_test_ / rk_test_) runs.
 * Opening either is a CEO pull request under a new decision.
 *
 * A payment that lands without a confirmed booking is paid back on the host's
 * account (refundUnconfirmedPayment, settleLatePayment, sweepLatePayments):
 * paid but not confirmed, or paid after the 15-minute hold ran out.
 *
 * Every dependency is injected so the whole flow is tested without a database
 * or Stripe (src/muse-booking.contract.test.ts).
 */
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { readNodeNetworkProfile, classifySptRedemptionError } from "./stripe-network-profile.js";
import { acquireBookingLock, releaseBookingLock } from "./booking-locks.js";
import { checkAvailability } from "./availability.js";
import { fingerprint } from "./idempotency.js";
import {
  classifyPaymentIntentOutcome,
  readStripeBody,
  sptApiVersion,
  stripeErrorMessage,
  toStripeMinorUnits,
} from "../src/stripe.js";
import type { ToolResult } from "./tools-base.js";

/** Second lock: live Stripe keys are refused even when MUSE_BOOKING_ENABLED is open. */
export const MUSE_BOOKING_LIVE = false;

/**
 * First lock: Muse's own. False: the four tools are not listed and every call is refused.
 * Independent of AGENT_TRANSACTIONS_ENABLED (S22), which keeps /acp/* closed on its own.
 */
export const MUSE_BOOKING_ENABLED = false;

/** The tools exist on /mcp/muse only while Muse's own lock is open. */
export function museBookingOpen(): boolean {
  return MUSE_BOOKING_ENABLED;
}

/** Marks a booking made through /mcp/muse (bookings.source), so a late payment can be found. */
export const MUSE_BOOKING_SOURCE = "muse";

export const MUSE_BOOKING_TOOL_NAMES: ReadonlySet<string> = new Set([
  "hemmabo_get_payment_options",
  "hemmabo_book_stay",
  "hemmabo_get_booking",
  "hemmabo_cancel_booking",
]);

/** How long a pending booking holds its nights if the payment never settles. */
export const PENDING_HOLD_MS = 15 * 60 * 1000;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ACCOUNT_ID = /^acct_[A-Za-z0-9]{1,64}$/;
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,100}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** The twelve languages of the guest's confirmation e-mail (hemmabo-smart-stays _shared/guest-confirmation-email.ts). */
export const GUEST_LANGUAGES = ["sv", "en", "de", "fr", "es", "nl", "it", "da", "no", "fi", "pl", "ar"] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ── Tool definitions (factual descriptions, Muse §3.2) ───────────────────────

type JsonRecord = Record<string, unknown>;

const STAY_INPUT = {
  domain: { type: "string", description: "The host's own domain, as returned by hemmabo_search_properties or vrp_verify_node." },
  checkIn: { type: "string", format: "date", description: "Arrival date, YYYY-MM-DD." },
  checkOut: { type: "string", format: "date", description: "Departure date, YYYY-MM-DD." },
  guests: { type: "integer", minimum: 1, maximum: 50, description: "Number of guests." },
};

export const MUSE_BOOKING_TOOLS = [
  {
    name: "hemmabo_get_payment_options",
    title: "Payment options for a stay",
    description:
      "Returns the seller (the host), the signed total and currency for the stay, the payment method the host accepts (Stripe Shared Payment Token) and the host's Stripe network profile id for minting that token. The host's system may store the quoted price until the offer expires. Nothing is booked or charged.",
    inputSchema: { type: "object", properties: STAY_INPUT, required: ["domain", "checkIn", "checkOut", "guests"], additionalProperties: false },
    // Not read-only for the reason vrp_get_verified_stay_offer is not (lib/muse-surface.ts): it reads the same signed offer.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "hemmabo_book_stay",
    title: "Book and pay for a stay",
    description:
      "Books the stay with the host and charges the Shared Payment Token on the host's own Stripe account for the signed total. The host is the seller and merchant of record; HemmaBo takes no fee. Returns the booking id, a guest token for later reads, and the status: confirmed, pending (payment in progress or needs authentication) or failed.",
    inputSchema: {
      type: "object",
      properties: {
        ...STAY_INPUT,
        quoted_total: { type: "number", description: "The total shown to the guest, from hemmabo_get_payment_options. The booking is refused when it differs from the signed total." },
        currency: { type: "string", pattern: "^[A-Za-z]{3}$", description: "ISO currency code of quoted_total." },
        guest_name: { type: "string", minLength: 1, maxLength: 200, description: "The guest's full name." },
        guest_email: { type: "string", maxLength: 320, description: "The guest's email address." },
        guest_phone: { type: "string", maxLength: 40, description: "The guest's phone number (optional)." },
        guest_language: { type: "string", enum: [...GUEST_LANGUAGES], description: "Language of the guest's confirmation e-mail (optional, default en)." },
        payment_token: { type: "string", description: "Stripe Shared Payment Token (spt_…) minted for the host's network profile id." },
        request_id: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,100}$", description: "Unique id of this booking attempt. A repeated call with the same id and token does not charge twice." },
      },
      required: ["domain", "checkIn", "checkOut", "guests", "quoted_total", "currency", "guest_name", "guest_email", "payment_token", "request_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "hemmabo_get_booking",
    title: "Booking status",
    description:
      "Returns the status, dates, total and cancellation terms of a booking made with hemmabo_book_stay. Settles a payment that finished after hemmabo_book_stay answered: a pending booking whose payment succeeded is confirmed, and a payment on a booking that already ended is refunded in full or stopped. Starts no new charge.",
    inputSchema: {
      type: "object",
      properties: {
        booking_id: { type: "string", description: "Booking id from hemmabo_book_stay." },
        guest_token: { type: "string", description: "Guest token from hemmabo_book_stay." },
      },
      required: ["booking_id", "guest_token"],
      additionalProperties: false,
    },
    // Not read-only: it can confirm or refund (reconcilePending, settleLatePayment). Muse §3.2: reads and writes combined = Write.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "hemmabo_cancel_booking",
    title: "Cancel a booking",
    description:
      "Without approved_refund_amount: returns the refund a cancellation gives now under the booking's terms, and changes nothing. With approved_refund_amount equal to that refund: cancels the booking and refunds that amount on the host's Stripe account.",
    inputSchema: {
      type: "object",
      properties: {
        booking_id: { type: "string", description: "Booking id from hemmabo_book_stay." },
        guest_token: { type: "string", description: "Guest token from hemmabo_book_stay." },
        approved_refund_amount: { type: "number", description: "The refund amount the guest approved, as returned without this field." },
        reason: { type: "string", maxLength: 500, description: "The guest's reason (optional)." },
      },
      required: ["booking_id", "guest_token"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
] as const;

// ── Dependencies ─────────────────────────────────────────────────────────────

export interface MuseBookingDeps {
  /** Service-role client: bookings and host_direct_charge_accounts are server-only. */
  db: SupabaseClient;
  stripeKey: string;
  /** Stripe and the node's edge functions. */
  fetch: typeof fetch;
  /** The raw vrp_get_verified_stay_offer result for the stay. */
  getOffer: (args: { domain: string; check_in: string; check_out: string; guests: number }) => Promise<ToolResult>;
  now?: () => Date;
  /** Base URL of the node's Supabase project, for cancel-booking. */
  supabaseUrl?: string;
  supabaseAnonKey?: string;
  /** After a confirmation: the guest's confirmation e-mail and the channel manager (Channex). Never throws. */
  afterConfirmed?: (propertyId: string, bookingId: string) => Promise<void> | void;
  acquireLock?: typeof acquireBookingLock;
  releaseLock?: typeof releaseBookingLock;
  availability?: typeof checkAvailability;
  networkProfile?: typeof readNodeNetworkProfile;
  /** Between two tries of the same Stripe request. */
  sleep?: (ms: number) => Promise<void>;
}

// ── Results ──────────────────────────────────────────────────────────────────

function result(body: JsonRecord, isError = false): ToolResult {
  const r: ToolResult = { content: [{ type: "text", text: JSON.stringify(body, null, 2) }], structuredContent: body };
  if (isError) r.isError = true;
  return r;
}

function refuse(code: string, message: string, extra: JsonRecord = {}): ToolResult {
  return result({ error: code, message, ...extra }, true);
}

export const MUSE_BOOKING_CLOSED = Object.freeze({
  error: "agent_transactions_closed",
  message: "Booking and payment through this connector are not enabled. The stay is booked on the host's own website.",
});

// ── Helpers ──────────────────────────────────────────────────────────────────

function keyMode(key: string): "test" | "live" | null {
  if (/^(sk|rk)_test_/.test(key)) return "test";
  if (/^(sk|rk)_live_/.test(key)) return "live";
  return null;
}

/** Currencies Stripe charges without two decimals (docs.stripe.com/currencies): toStripeMinorUnits multiplies by 100, which is wrong for them. */
const NOT_TWO_DECIMALS = new Set([
  "BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "VND", "VUV", "XAF", "XOF", "XPF",
  "BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND",
]);

function normDomain(d: unknown): string {
  return typeof d === "string" ? d.trim().toLowerCase().replace(/^www\./, "").replace(/\.$/, "") : "";
}

function asRecord(v: unknown): JsonRecord | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as JsonRecord) : null;
}

function offerBody(r: ToolResult): JsonRecord | null {
  if (r.structuredContent) return r.structuredContent;
  const text = r.content.find((c) => c.type === "text")?.text;
  if (!text) return null;
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

interface StayArgs { domain: string; check_in: string; check_out: string; guests: number }

function readStayArgs(args: JsonRecord): StayArgs | ToolResult {
  const domain = normDomain(args.domain);
  const check_in = args.checkIn;
  const check_out = args.checkOut;
  const guests = args.guests;
  if (!domain) return refuse("invalid_arguments", "domain is required.");
  if (typeof check_in !== "string" || typeof check_out !== "string" || !ISO_DATE.test(check_in) || !ISO_DATE.test(check_out) || check_in >= check_out) {
    return refuse("invalid_arguments", "checkIn and checkOut are YYYY-MM-DD, checkIn before checkOut.");
  }
  if (typeof guests !== "number" || !Number.isInteger(guests) || guests < 1 || guests > 50) {
    return refuse("invalid_arguments", "guests is a whole number from 1 to 50.");
  }
  return { domain, check_in, check_out, guests };
}

/** The signed offer as facts this module needs, or a refusal. */
interface SignedStay {
  propertyId: string;
  propertyName: string;
  domain: string;
  total: number;
  currency: string;
  refundSchedule: unknown;
  validUntil: string | null;
  directBookingUrl: string | null;
}

async function signedStay(stay: StayArgs, deps: MuseBookingDeps): Promise<SignedStay | ToolResult> {
  let raw: ToolResult;
  try {
    raw = await deps.getOffer(stay);
  } catch {
    return refuse("offer_unavailable", "The host's signed offer could not be read.");
  }
  const body = offerBody(raw);
  if (raw.isError && body?.error === "review_domain_only") return raw;
  if (raw.isError || !body) return refuse("offer_unavailable", "The host's signed offer could not be read.");
  // The vrp_get_verified_stay_offer result: verified, fresh, agent_citation, official_offer_summary.
  const citation = asRecord(body.agent_citation);
  const summary = asRecord(body.official_offer_summary);
  const price = asRecord(summary?.price);
  const property = asRecord(summary?.property);
  const authority = asRecord(summary?.source_authority);
  // An unavailable stay is never quoteable, so it is named before the quote status is read.
  if (body.verified === true && body.fresh === true && summary?.available === false) {
    return refuse("not_available", "The stay is not available on these dates.");
  }
  if (body.verified !== true || body.fresh !== true || citation?.quote_status !== "official_host_domain_verified_offer" || !summary) {
    return refuse("offer_not_verified", "The host domain did not return a verified, signed offer for this stay.", {
      blocked_reason: citation?.blocked_reason ?? null,
    });
  }
  if (summary.available !== true || summary.bookable === false) return refuse("not_available", "The stay is not available on these dates.");
  if (authority?.payment_recipient !== "host") return refuse("offer_not_verified", "The signed offer does not name the host as payment recipient.");
  const total = price?.total;
  const currency = price?.currency;
  const propertyId = property?.id;
  if (price?.exact !== true || typeof total !== "number" || !(total > 0) || typeof currency !== "string" || typeof propertyId !== "string" || !propertyId) {
    return refuse("offer_not_verified", "The signed offer has no exact total, currency or property.");
  }
  if (NOT_TWO_DECIMALS.has(currency.toUpperCase())) {
    return refuse("currency_not_supported", "Payment through this connector takes currencies with two decimals only. Nothing was charged.");
  }
  const offerDomain = normDomain(property?.domain ?? body.domain);
  if (offerDomain !== stay.domain) return refuse("offer_not_verified", "The signed offer is for another domain.");
  return {
    propertyId,
    propertyName: typeof property?.name === "string" ? property.name : "",
    domain: offerDomain,
    total,
    currency: currency.toUpperCase(),
    refundSchedule: summary.refund_schedule ?? null,
    validUntil: typeof summary.valid_until === "string" ? summary.valid_until : null,
    directBookingUrl: typeof summary.direct_booking_url === "string" ? summary.direct_booking_url : null,
  };
}

/** The host's own Stripe account, ready to take payments in this key's mode. */
async function hostAccount(
  deps: MuseBookingDeps,
  propertyId: string,
  mode: "test" | "live",
  // A payment already made is settled also when the account cannot take new ones.
  forNewCharge = true,
): Promise<{ accountId: string } | ToolResult> {
  const { data, error } = await deps.db
    .from("host_direct_charge_accounts")
    .select("stripe_account_id, livemode, charges_ready_at")
    .eq("property_id", propertyId)
    .maybeSingle();
  if (error) return refuse("host_payment_account_unreadable", "The host's payment account could not be read. Nothing was charged.");
  const row = asRecord(data);
  const accountId = row?.stripe_account_id;
  if (!row || typeof accountId !== "string" || !ACCOUNT_ID.test(accountId)) {
    return refuse("host_payment_account_missing", "The host has not connected an own Stripe account. The stay is booked on the host's website.");
  }
  if (row.livemode !== (mode === "live")) {
    return refuse("host_payment_account_mode", "The host's Stripe account is in another mode than this server.");
  }
  if (forNewCharge && !row.charges_ready_at) {
    return refuse("host_payment_account_not_ready", "The host's Stripe account cannot take payments yet.");
  }
  return { accountId };
}

function modeOrRefuse(stripeKey: string): "test" | "live" | ToolResult {
  const mode = keyMode(stripeKey);
  if (!mode) return refuse("payment_not_configured", "No Stripe key is configured.");
  if (mode === "live" && !MUSE_BOOKING_LIVE) {
    return refuse("live_mode_not_enabled", "Booking and payment through this connector run in Stripe test mode only.");
  }
  return mode;
}

// ── Confirmation of a paid booking ───────────────────────────────────────────

/**
 * Confirms a pending booking whose PaymentIntent on the host's account succeeded. The original payment
 * (migration 20261207090000, source agent_checkout) is written in the same update, so a confirmed
 * booking always carries it: cancel-booking refunds on that account and the node sends the receipt.
 */
async function confirmPaid(deps: MuseBookingDeps, bookingId: string, piId: string, accountId: string): Promise<boolean> {
  const now = deps.now ?? (() => new Date());
  const { data, error } = await deps.db
    .from("bookings")
    .update({
      status: "confirmed",
      stripe_payment_intent_id: piId,
      expires_at: null,
      payment_route: "direct_charge",
      payment_account_id: accountId,
      payment_origin_intent_id: piId,
      payment_origin_source: "agent_checkout",
      payment_origin_recorded_at: now().toISOString(),
    })
    .eq("id", bookingId)
    .eq("status", "pending")
    .select("id")
    .maybeSingle();
  return !error && !!data;
}

type PaidState = "confirmed" | "ended" | "unknown";

/** The booking after a confirmation that gave no yes. "unknown" when it could not be read. */
async function paidState(deps: MuseBookingDeps, bookingId: string, piId: string): Promise<PaidState> {
  const { data, error } = await deps.db.from("bookings").select("status, stripe_payment_intent_id").eq("id", bookingId).maybeSingle();
  const row = asRecord(data);
  if (error || !row) return "unknown";
  if (row.status === "confirmed" && row.stripe_payment_intent_id === piId) return "confirmed";
  return row.status === "cancelled" || row.status === "expired" ? "ended" : "unknown";
}

/**
 * Ends a paid booking that could not be confirmed, before its payment is paid back: only a booking
 * that is shown to have ended is refunded, so a refunded payment is never confirmed and a confirmed
 * booking is never refunded.
 */
async function endUnconfirmed(deps: MuseBookingDeps, bookingId: string, piId: string): Promise<PaidState> {
  const { data, error } = await deps.db
    .from("bookings").update({ status: "cancelled" }).eq("id", bookingId).eq("status", "pending").select("id").maybeSingle();
  if (!error && data) return "ended";
  return paidState(deps, bookingId, piId);
}

// ── hemmabo_get_payment_options ──────────────────────────────────────────────

export async function getPaymentOptions(args: JsonRecord, deps: MuseBookingDeps): Promise<ToolResult> {
  const stay = readStayArgs(args);
  if ("content" in stay) return stay;
  const mode = modeOrRefuse(deps.stripeKey);
  if (typeof mode !== "string") return mode;
  const offer = await signedStay(stay, deps);
  if ("content" in offer) return offer;
  const account = await hostAccount(deps, offer.propertyId, mode);
  if ("content" in account) return account;
  const profile = await (deps.networkProfile ?? readNodeNetworkProfile)(deps.db, offer.propertyId);
  if (!profile) {
    return refuse("network_profile_missing", "The host has no Stripe network profile id, so a Shared Payment Token cannot be minted for this host.");
  }
  return result({
    seller: { name: offer.propertyName, domain: offer.domain, role: "seller_and_merchant_of_record" },
    stay: { check_in: stay.check_in, check_out: stay.check_out, guests: stay.guests },
    total: offer.total,
    currency: offer.currency,
    total_is_all_inclusive: true,
    platform_fee: 0,
    signed_offer_valid_until: offer.validUntil,
    cancellation: { refund_schedule: offer.refundSchedule },
    payment_methods: [
      {
        type: "stripe_shared_payment_token",
        network_business_profile: profile,
        amount_minor: toStripeMinorUnits(offer.total),
        currency: offer.currency.toLowerCase(),
      },
    ],
    stripe_mode: mode,
  });
}

// ── One attempt, one booking, one payment ────────────────────────────────────

/**
 * The booking id of one attempt, derived from its request_id and payment token. A repeated call finds
 * the booking the first call made, also when the first answer was lost.
 */
export function attemptBookingId(requestId: string, token: string): string {
  const h = createHash("sha256").update(JSON.stringify(["muse_book", requestId, token])).digest("hex");
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const BOOKING_COLUMNS =
  "id, guest_token, property_id, status, source, created_at, check_in_date, check_out_date, guests_count, total_price, currency, property_name_at_booking, refund_schedule_at_booking, stripe_payment_intent_id, payment_route, refund_outcome, properties(domain)";

/** One Stripe call when a payment is settled. */
const SETTLE_TIMEOUT_MS = 5_000;

/** The window after the booking row in which its PaymentIntent is created, tries included. */
const INTENT_WINDOW_S = 600;
/** After this, a booking without a PaymentIntent on the host's account was never charged. */
const NO_INTENT_AFTER_MS = 30 * 60 * 1000;

/**
 * The booking's PaymentIntent. When Stripe's answer was lost the row has no intent id: the host's
 * account is then read for the intent that carries the booking id, and the id is saved.
 * known: false when Stripe did not answer, so nothing is concluded.
 */
async function intentOf(row: JsonRecord, deps: MuseBookingDeps, accountId: string): Promise<{ known: boolean; id: string | null }> {
  const saved = row.stripe_payment_intent_id;
  if (typeof saved === "string" && saved.startsWith("pi_")) return { known: true, id: saved };
  const created = typeof row.created_at === "string" ? Math.floor(Date.parse(row.created_at) / 1000) : NaN;
  if (!Number.isFinite(created)) return { known: false, id: null };
  let after = "";
  for (let page = 0; page < 5; page++) {
    let list: JsonRecord | null = null;
    try {
      const resp = await deps.fetch(
        `https://api.stripe.com/v1/payment_intents?limit=100&created[gte]=${created - 60}&created[lte]=${created + INTENT_WINDOW_S}${after}`,
        { headers: { Authorization: `Bearer ${deps.stripeKey}`, "Stripe-Account": accountId }, signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) },
      );
      if (resp.ok) list = asRecord(await resp.json());
    } catch {
      list = null;
    }
    if (!list || !Array.isArray(list.data)) return { known: false, id: null };
    const intents = list.data.map(asRecord);
    const id = intents.find((pi) => asRecord(pi?.metadata)?.booking_id === row.id)?.id;
    if (typeof id === "string" && id.startsWith("pi_")) {
      const { error } = await deps.db.from("bookings").update({ stripe_payment_intent_id: id }).eq("id", row.id as string).is("stripe_payment_intent_id", null);
      if (error) console.error(JSON.stringify({ event: "muse_pi_id_not_saved", bookingId: row.id }));
      return { known: true, id };
    }
    const last = intents.at(-1)?.id;
    if (list.has_more !== true || typeof last !== "string") return { known: true, id: null };
    after = `&starting_after=${encodeURIComponent(last)}`;
  }
  return { known: false, id: null };
}

/** What an earlier call with the same request_id and token did, or null when there was none. */
async function earlierAttempt(
  bookingId: string,
  stay: StayArgs,
  quoted: number,
  currency: string,
  deps: MuseBookingDeps,
): Promise<ToolResult | null> {
  const { data, error } = await deps.db.from("bookings").select(BOOKING_COLUMNS).eq("id", bookingId).eq("source", MUSE_BOOKING_SOURCE).maybeSingle();
  if (error) return refuse("booking_unreadable", "It could not be read whether this attempt already made a booking. This call charged nothing.");
  const row = asRecord(data);
  if (!row) return null;
  const same =
    row.check_in_date === stay.check_in && row.check_out_date === stay.check_out && Number(row.guests_count) === stay.guests &&
    normDomain(asRecord(row.properties)?.domain) === stay.domain && String(row.currency).toUpperCase() === currency &&
    toStripeMinorUnits(Number(row.total_price)) === toStripeMinorUnits(quoted);
  if (!same) return refuse("request_id_reused", "This request_id and payment token were already used for another stay. This call charged nothing.");
  const view = await bookingView(row, deps);
  if (view.status === "cancelled" || view.status === "expired") {
    return refuse("attempt_ended", "The earlier call with this request_id has ended and holds no booking now. This call charged nothing.", {
      ...view, guest_token: row.guest_token,
    });
  }
  return result({ ...view, guest_token: row.guest_token, repeated_call: true });
}

// ── hemmabo_book_stay ────────────────────────────────────────────────────────

export async function bookStay(args: JsonRecord, deps: MuseBookingDeps): Promise<ToolResult> {
  const stay = readStayArgs(args);
  if ("content" in stay) return stay;
  const quoted = args.quoted_total;
  const currencyIn = typeof args.currency === "string" ? args.currency.toUpperCase() : "";
  const guestName = typeof args.guest_name === "string" ? args.guest_name.trim() : "";
  const guestEmail = typeof args.guest_email === "string" ? args.guest_email.trim() : "";
  const guestLanguage = typeof args.guest_language === "string" && (GUEST_LANGUAGES as readonly string[]).includes(args.guest_language)
    ? args.guest_language
    : "en";
  const guestPhone = typeof args.guest_phone === "string" && args.guest_phone.trim() ? args.guest_phone.trim() : null;
  const token = typeof args.payment_token === "string" ? args.payment_token.trim() : "";
  const requestId = typeof args.request_id === "string" ? args.request_id : "";
  if (typeof quoted !== "number" || !/^[A-Z]{3}$/.test(currencyIn)) {
    return refuse("invalid_arguments", "quoted_total is a number and currency an ISO code.");
  }
  if (!guestName || guestName.length > 200 || !EMAIL.test(guestEmail) || guestEmail.length > 320) {
    return refuse("invalid_arguments", "guest_name and a valid guest_email are required.");
  }
  if (!token.startsWith("spt_")) return refuse("invalid_arguments", "payment_token is a Stripe Shared Payment Token (spt_…).");
  if (!REQUEST_ID.test(requestId)) return refuse("invalid_arguments", "request_id is 1–100 characters of A–Z, a–z, 0–9, . _ : -.");

  const mode = modeOrRefuse(deps.stripeKey);
  if (typeof mode !== "string") return mode;

  const attemptId = attemptBookingId(requestId, token);
  const earlier = await earlierAttempt(attemptId, stay, quoted, currencyIn, deps);
  if (earlier) return earlier;
  const made = await bookNewStay({ stay, quoted, currencyIn, guestName, guestEmail, guestLanguage, guestPhone, token, requestId, mode, attemptId }, deps);
  // The first call may have made its booking while this one was reading the offer or the dates.
  if (made.isError && RACED.has(String(JSON.parse(made.content[0].text).error))) {
    return (await earlierAttempt(attemptId, stay, quoted, currencyIn, deps)) ?? made;
  }
  return made;
}

/** Refusals that another call for the same attempt can cause by booking first. */
const RACED = new Set(["not_available", "offer_not_verified", "price_changed", "dates_locked", "lock_failed", "booking_not_created"]);

type NewStay = {
  stay: StayArgs; quoted: number; currencyIn: string; guestName: string; guestEmail: string; guestLanguage: string;
  guestPhone: string | null; token: string; requestId: string; mode: "test" | "live"; attemptId: string;
};

async function bookNewStay(input: NewStay, deps: MuseBookingDeps): Promise<ToolResult> {
  const { stay, quoted, currencyIn, guestName, guestEmail, guestLanguage, guestPhone, token, requestId, mode, attemptId } = input;
  // The signed offer decides the price: the guest pays exactly what the host's domain signed.
  const offer = await signedStay(stay, deps);
  if ("content" in offer) return offer;
  if (offer.currency !== currencyIn || toStripeMinorUnits(offer.total) !== toStripeMinorUnits(quoted)) {
    return refuse("price_changed", "The quoted total is not the host's signed total. Nothing was booked or charged.", {
      signed_total: offer.total,
      currency: offer.currency,
    });
  }

  const { data: prop, error: propErr } = await deps.db
    .from("properties")
    .select("id, name, domain, host_id")
    .eq("id", offer.propertyId)
    .maybeSingle();
  const property = asRecord(prop);
  if (propErr || !property) return refuse("property_unreadable", "The host's property could not be read. Nothing was charged.");
  if (normDomain(property.domain) !== stay.domain) return refuse("offer_not_verified", "The property does not belong to this domain.");

  const account = await hostAccount(deps, offer.propertyId, mode);
  if ("content" in account) return account;
  const profile = await (deps.networkProfile ?? readNodeNetworkProfile)(deps.db, offer.propertyId);
  if (!profile) return refuse("network_profile_missing", "The host has no Stripe network profile id. Nothing was charged.");

  const acquire = deps.acquireLock ?? acquireBookingLock;
  const release = deps.releaseLock ?? releaseBookingLock;
  const available = deps.availability ?? checkAvailability;
  const now = deps.now ?? (() => new Date());

  const lock = await acquire(deps.db, offer.propertyId, stay.check_in, stay.check_out);
  if ("lockError" in lock) {
    return lock.lockError === "conflict"
      ? refuse("dates_locked", "Another booking for these dates is in progress. This call charged nothing.")
      : refuse("lock_failed", "The dates could not be held. This call charged nothing.");
  }

  let bookingId: string | null = null;
  try {
    const avail = await available(deps.db, offer.propertyId, stay.check_in, stay.check_out, undefined, lock.lockId);
    if (!avail.available) return refuse("not_available", "The stay is no longer available. This call charged nothing.");

    // Pending first, holding the nights for PENDING_HOLD_MS; confirmation_lock_id lets the
    // database's paid-confirmation guard accept this lock at confirmation.
    const { data: inserted, error: insErr } = await deps.db
      .from("bookings")
      .insert({
        id: attemptId,
        property_id: offer.propertyId,
        host_id: property.host_id,
        check_in_date: stay.check_in,
        check_out_date: stay.check_out,
        guests_count: stay.guests,
        guest_name: guestName,
        guest_email: guestEmail,
        guest_phone: guestPhone,
        guest_language: guestLanguage,
        total_price: offer.total,
        currency: offer.currency,
        status: "pending",
        expires_at: new Date(now().getTime() + PENDING_HOLD_MS).toISOString(),
        property_name_at_booking: property.name ?? offer.propertyName,
        refund_schedule_at_booking: offer.refundSchedule,
        confirmation_lock_id: lock.lockId,
        source: MUSE_BOOKING_SOURCE,
      })
      .select("id, guest_token")
      .single();
    const booking = asRecord(inserted);
    if (insErr || !booking || typeof booking.id !== "string") {
      // The row may exist although its answer was lost. Stripe has not been called, so it is ended here.
      // 23505: the row belongs to another call for the same attempt, and is left alone.
      if (asRecord(insErr)?.code !== "23505") {
        await deps.db.from("bookings").update({ status: "cancelled" }).eq("id", attemptId).eq("status", "pending").is("stripe_payment_intent_id", null);
      }
      return refuse("booking_not_created", "The booking could not be created. This call charged nothing.");
    }
    bookingId = booking.id;
    const guestToken = booking.guest_token;

    // Direct charge on the host's account: Stripe-Account header, no application fee, no transfer.
    const amountMinor = toStripeMinorUnits(offer.total);
    const currency = offer.currency.toLowerCase();
    const piBody = new URLSearchParams();
    piBody.append("amount", String(amountMinor));
    piBody.append("currency", currency);
    piBody.append("confirm", "true");
    piBody.append("payment_method_data[shared_payment_granted_token]", token);
    piBody.append("metadata[booking_id]", bookingId);
    piBody.append("metadata[property_id]", offer.propertyId);
    piBody.append("metadata[payment_route]", "direct_charge");
    piBody.append("metadata[agent_checkout]", "muse");
    const request: RequestInit = {
      method: "POST",
      headers: {
        Authorization: `Bearer ${deps.stripeKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Stripe-Account": account.accountId,
        "Stripe-Version": sptApiVersion(),
        "Idempotency-Key": `muse_book_${requestId}_${amountMinor}_${currency}_${fingerprint(token).slice(0, 24)}`,
      },
      body: piBody.toString(),
    };
    // The same request with the same Idempotency-Key, at most twice: Stripe charges once. The function
    // has 30 seconds (vercel.json), so a try is given eight.
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
    let mayHaveCharged = false;
    let answer: { resp: Response; read: Awaited<ReturnType<typeof readStripeBody>> } | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await sleep(700);
      answer = null;
      try {
        const resp = await deps.fetch("https://api.stripe.com/v1/payment_intents", { ...request, signal: AbortSignal.timeout(8_000) });
        const read = await readStripeBody(resp);
        const unclear = resp.status >= 500 || resp.status === 409 || (resp.ok && !read.parsed);
        if (unclear) mayHaveCharged = true;
        else answer = { resp, read };
        if (answer && resp.status !== 429) break;
      } catch {
        mayHaveCharged = true;
      }
    }
    // A refusal to look at the request says nothing about an earlier try that got no answer.
    if (answer && mayHaveCharged && [401, 403, 429].includes(answer.resp.status)) answer = null;
    if (!answer) {
      // Stripe may have charged. The booking stays pending with its nights held: hemmabo_get_booking, a
      // repeated call and the ten-minute sweep find the intent by the booking id, then confirm or refund.
      console.error(JSON.stringify({ event: "muse_payment_outcome_unknown", bookingId }));
      return refuse("payment_outcome_unknown",
        "Stripe did not answer, so it is not known yet whether the guest was charged. The booking is pending. hemmabo_get_booking returns the outcome.",
        { booking_id: bookingId, guest_token: guestToken, status: "pending" });
    }
    const piResp = answer.resp;
    const { body: piJson, raw: piRaw, parsed: piParsed } = answer.read;

    if (!piResp.ok) {
      await deps.db.from("bookings").update({ status: "cancelled" }).eq("id", bookingId).eq("status", "pending");
      const binding = classifySptRedemptionError(piJson) === "binding_mismatch";
      return refuse(binding ? "payment_token_wrong_seller" : "payment_failed",
        binding
          ? "The payment token was minted for another Stripe profile than the host's. Nothing was charged and the booking was not made."
          : "Stripe did not take the payment. The booking was not made.",
        { stripe_error: stripeErrorMessage(piJson, piRaw, piResp, piParsed), ...(binding ? { network_business_profile: profile } : {}) });
    }

    const pi = asRecord(piJson) ?? {};
    const piId = typeof pi.id === "string" ? pi.id : null;
    const outcome = classifyPaymentIntentOutcome(pi.status);
    if (piId) {
      const { error: piErr } = await deps.db.from("bookings").update({ stripe_payment_intent_id: piId }).eq("id", bookingId);
      if (piErr) console.error(JSON.stringify({ event: "muse_pi_id_not_saved", bookingId }));
    }

    if (outcome === "in_flight" || pi.status === "requires_action") {
      return result({
        booking_id: bookingId,
        guest_token: guestToken,
        status: "pending",
        payment_status: pi.status,
        next_action: pi.status === "requires_action" ? (pi.next_action ?? null) : null,
        seller: { name: property.name ?? offer.propertyName, domain: offer.domain },
      });
    }
    if (outcome !== "succeeded" || !piId) {
      await deps.db.from("bookings").update({ status: "cancelled" }).eq("id", bookingId).eq("status", "pending");
      return refuse("payment_failed", "Stripe did not take the payment. The booking was not made.", { payment_status: pi.status ?? null });
    }

    // Paid: confirm (the database re-checks availability under the lock in the same write). Without a
    // yes the booking is ended first; a repeated call or the sweep may have confirmed it meanwhile.
    const state: PaidState = (await confirmPaid(deps, bookingId, piId, account.accountId))
      ? "confirmed"
      : await endUnconfirmed(deps, bookingId, piId);
    if (state === "unknown") {
      console.error(JSON.stringify({ event: "muse_paid_state_unknown", bookingId, piId }));
      return refuse("payment_outcome_unknown",
        "The payment went through, but it is not known yet whether the booking was confirmed. hemmabo_get_booking returns the outcome: confirmed, or ended with the payment refunded in full.",
        { booking_id: bookingId, guest_token: guestToken, status: "pending", payment_intent_id: piId });
    }
    if (state === "ended") {
      console.error(JSON.stringify({ event: "muse_paid_not_confirmed", bookingId, piId }));
      // Paid without a booking: paid back now, in full, on the host's account. If Stripe does not
      // answer, the late-payment sweep pays it back.
      const refund = await refundUnconfirmedPayment(deps, account.accountId, piId);
      if (refund.refunded) {
        await recordLateOutcome(deps, bookingId, { action: "refunded", refund_id: refund.refundId, payment_intent_id: piId });
      }
      return refuse("paid_not_confirmed",
        refund.refunded
          ? "The payment went through but the booking could not be confirmed. The full amount has been refunded to the guest on the host's Stripe account."
          : "The payment went through but the booking could not be confirmed. The full amount will be refunded to the guest on the host's Stripe account.",
        { booking_id: bookingId, guest_token: guestToken, payment_intent_id: piId, refund_status: refund.refunded ? "refunded" : "refund_pending" });
    }

    // The node claims the receipt once, so asking twice never sends two.
    await deps.afterConfirmed?.(offer.propertyId, bookingId);

    return result({
      booking_id: bookingId,
      guest_token: guestToken,
      status: "confirmed",
      stay: { check_in: stay.check_in, check_out: stay.check_out, guests: stay.guests },
      total: offer.total,
      currency: offer.currency,
      seller: { name: property.name ?? offer.propertyName, domain: offer.domain, role: "seller_and_merchant_of_record" },
      payment: { paid_to: "host_stripe_account", payment_intent_id: piId, platform_fee: 0 },
      cancellation: { refund_schedule: offer.refundSchedule },
    });
  } finally {
    await release(deps.db, lock.lockId);
  }
}

// ── A payment without a confirmed booking ────────────────────────────────────

/** Intent states that can still turn into a charge; cancelled so a late payment cannot happen. */
const CANCELLABLE_INTENT = new Set(["requires_payment_method", "requires_confirmation", "requires_action", "requires_capture"]);

/**
 * Refunds a PaymentIntent in full on the host's own account (Stripe-Account), with an idempotency key
 * per intent: asking twice never pays back twice. Never throws.
 */
export async function refundUnconfirmedPayment(
  deps: MuseBookingDeps,
  accountId: string,
  piId: string,
): Promise<{ refunded: true; refundId: string | null } | { refunded: false; error: string }> {
  const body = new URLSearchParams();
  body.append("payment_intent", piId);
  body.append("metadata[reason]", "muse_payment_without_confirmed_booking");
  try {
    const resp = await deps.fetch("https://api.stripe.com/v1/refunds", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${deps.stripeKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Stripe-Account": accountId,
        "Idempotency-Key": `muse_unconfirmed_refund_${piId}`,
      },
      body: body.toString(),
      signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS),
    });
    const json = asRecord(await resp.json().catch(() => null));
    if (resp.ok) return { refunded: true, refundId: typeof json?.id === "string" ? json.id : null };
    const err = asRecord(json?.error);
    // Already paid back in full (by the host or an earlier call): nothing is owed.
    if (err?.code === "charge_already_refunded") return { refunded: true, refundId: null };
    return { refunded: false, error: typeof err?.code === "string" ? err.code : `HTTP ${resp.status}` };
  } catch (e) {
    return { refunded: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Writes what was done with a late payment, once (refund_outcome is null until then). */
async function recordLateOutcome(deps: MuseBookingDeps, bookingId: string, outcome: JsonRecord): Promise<boolean> {
  const now = deps.now ?? (() => new Date());
  const { data, error } = await deps.db
    .from("bookings")
    .update({ refund_outcome: { kind: "muse_late_payment", ...outcome, at: now().toISOString() } })
    .eq("id", bookingId)
    .is("refund_outcome", null)
    .select("id")
    .maybeSingle();
  if (error || !data) {
    console.error(JSON.stringify({ event: "muse_late_outcome_not_recorded", bookingId, action: outcome.action }));
    return false;
  }
  return true;
}

export type LatePaymentAction = "refunded" | "intent_cancelled" | "none" | "left";

/**
 * A Muse booking that is no longer pending and was never confirmed (expired after the hold, or
 * cancelled after a failed payment), but carries a PaymentIntent: read the intent on the host's
 * account. Succeeded: refund it in full. Still able to charge: cancel it, so it cannot charge late.
 * Failed or cancelled: nothing is owed. Each outcome is written once to refund_outcome; an intent in
 * processing, or a Stripe call that did not answer, is left for the next run.
 * A charge someone already refunded in part is never touched: that is the host's decision.
 */
export async function settleLatePayment(row: JsonRecord, deps: MuseBookingDeps): Promise<LatePaymentAction> {
  if (row.source !== MUSE_BOOKING_SOURCE) return "left";
  if (row.status !== "expired" && row.status !== "cancelled") return "left";
  if (row.payment_route != null || row.refund_outcome != null) return "left";
  const mode = keyMode(deps.stripeKey);
  if (!mode || (mode === "live" && !MUSE_BOOKING_LIVE)) return "left";
  const account = await hostAccount(deps, String(row.property_id), mode, false);
  if ("content" in account) return "left";
  const bookingId = String(row.id);
  const intent = await intentOf(row, deps, account.accountId);
  if (!intent.known) return "left";
  const piId = intent.id;
  if (!piId) {
    const now = (deps.now ?? (() => new Date()))().getTime();
    if (now - Date.parse(String(row.created_at)) < NO_INTENT_AFTER_MS) return "left";
    await recordLateOutcome(deps, bookingId, { action: "none", reason: "no_payment_intent" });
    return "none";
  }
  const headers = { Authorization: `Bearer ${deps.stripeKey}`, "Stripe-Account": account.accountId };
  let pi: JsonRecord | null = null;
  try {
    const resp = await deps.fetch(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(piId)}?expand[]=latest_charge`, { headers, signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) });
    if (resp.ok) pi = asRecord(await resp.json());
  } catch {
    pi = null;
  }
  if (!pi) return "left";
  const status = typeof pi.status === "string" ? pi.status : "";
  if (status === "succeeded") {
    const charge = asRecord(pi.latest_charge);
    const alreadyRefunded = typeof charge?.amount_refunded === "number" ? charge.amount_refunded : 0;
    if (alreadyRefunded > 0) {
      await recordLateOutcome(deps, bookingId, { action: "none", reason: "already_refunded_in_part_or_full", payment_intent_id: piId });
      return "none";
    }
    const refund = await refundUnconfirmedPayment(deps, account.accountId, piId);
    if (!refund.refunded) return "left";
    await recordLateOutcome(deps, bookingId, { action: "refunded", refund_id: refund.refundId, payment_intent_id: piId });
    console.warn(JSON.stringify({ event: "muse_late_payment_refunded", bookingId, piId }));
    return "refunded";
  }
  if (CANCELLABLE_INTENT.has(status)) {
    try {
      const resp = await deps.fetch(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(piId)}/cancel`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded", "Idempotency-Key": `muse_late_cancel_${piId}` },
        body: "cancellation_reason=abandoned",
        signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS),
      });
      if (!resp.ok) return "left";
    } catch {
      return "left";
    }
    await recordLateOutcome(deps, bookingId, { action: "intent_cancelled", payment_intent_id: piId });
    return "intent_cancelled";
  }
  if (status === "canceled") {
    await recordLateOutcome(deps, bookingId, { action: "none", reason: "intent_canceled", payment_intent_id: piId });
    return "none";
  }
  return "left";
}

/** The database's row limit for one read. */
const SWEEP_ROWS = 1000;
const SWEEP_EVERY_MS = 10 * 60 * 1000;

/**
 * The floor (api/muse-late-payments.ts, every 10 minutes while Muse's lock is open): Muse bookings of
 * the last seven days without a recorded payment or outcome. Ended without confirmation: the payment
 * is paid back. Still pending two minutes after the call: confirmed when the payment has succeeded.
 * A run goes on until its time is used, and each run starts further into the list, so rows that cannot
 * be settled do not hold the others back.
 */
export async function sweepLatePayments(deps: MuseBookingDeps, budgetMs = 10_000): Promise<Record<LatePaymentAction | "confirmed", number>> {
  const now = deps.now ?? (() => new Date());
  const counts: Record<LatePaymentAction | "confirmed", number> = { confirmed: 0, refunded: 0, intent_cancelled: 0, none: 0, left: 0 };
  const { data, error } = await deps.db
    .from("bookings")
    .select("id, property_id, status, source, created_at, payment_route, refund_outcome, stripe_payment_intent_id")
    .eq("source", MUSE_BOOKING_SOURCE)
    .in("status", ["pending", "expired", "cancelled"])
    .is("payment_route", null)
    .is("refund_outcome", null)
    .gte("created_at", new Date(now().getTime() - 7 * 24 * 60 * 60 * 1000).toISOString())
    .order("created_at", { ascending: true })
    .limit(SWEEP_ROWS);
  if (error || !Array.isArray(data)) return counts;
  const rows = data as JsonRecord[];
  if (rows.length === SWEEP_ROWS) console.error(JSON.stringify({ event: "muse_sweep_full", rows: rows.length }));
  // A step that shares no factor with the count reaches every start in turn.
  const step = [7, 11, 13, 17].find((n) => rows.length % n !== 0) ?? 1;
  const start = rows.length ? (Math.floor(now().getTime() / SWEEP_EVERY_MS) * step) % rows.length : 0;
  const until = Date.now() + budgetMs;
  for (let n = 0; n < rows.length && Date.now() < until; n++) {
    const row = rows[(start + n) % rows.length];
    if (row.status !== "pending") {
      counts[await settleLatePayment(row, deps)]++;
      continue;
    }
    const age = now().getTime() - Date.parse(String(row.created_at));
    const confirmed = age >= 2 * 60 * 1000 && (await reconcilePending(row, deps)) === "confirmed";
    counts[confirmed ? "confirmed" : "left"]++;
  }
  return counts;
}

// ── hemmabo_get_booking ──────────────────────────────────────────────────────

async function bookingFor(args: JsonRecord, deps: MuseBookingDeps): Promise<JsonRecord | ToolResult> {
  const bookingId = typeof args.booking_id === "string" ? args.booking_id : "";
  const guestToken = typeof args.guest_token === "string" ? args.guest_token : "";
  if (!UUID.test(bookingId) || !guestToken) return refuse("invalid_arguments", "booking_id and guest_token are required.");
  const { data, error } = await deps.db
    .from("bookings")
    .select(BOOKING_COLUMNS)
    .eq("id", bookingId)
    .eq("guest_token", guestToken)
    .eq("source", MUSE_BOOKING_SOURCE)
    .maybeSingle();
  if (error) return refuse("booking_unreadable", "The booking could not be read.");
  const row = asRecord(data);
  if (!row) return refuse("booking_not_found", "No booking matches this id and guest token.");
  return row;
}

/**
 * A pending booking with a PaymentIntent (in progress or authenticated later): read the intent on
 * the host's account and confirm the booking when Stripe says it succeeded. Answers the status.
 */
async function reconcilePending(row: JsonRecord, deps: MuseBookingDeps): Promise<unknown> {
  if (row.status !== "pending" || row.source !== MUSE_BOOKING_SOURCE || row.refund_outcome != null) return row.status;
  const mode = keyMode(deps.stripeKey);
  if (!mode || (mode === "live" && !MUSE_BOOKING_LIVE)) return row.status;
  const account = await hostAccount(deps, String(row.property_id), mode, false);
  if ("content" in account) return row.status;
  const { id: piId } = await intentOf(row, deps, account.accountId);
  if (!piId) return row.status;
  let pi: JsonRecord | null = null;
  try {
    const resp = await deps.fetch(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(piId)}?expand[]=latest_charge`, {
      headers: { Authorization: `Bearer ${deps.stripeKey}`, "Stripe-Account": account.accountId },
      signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS),
    });
    if (resp.ok) pi = asRecord(await resp.json());
  } catch {
    pi = null;
  }
  if (!pi || classifyPaymentIntentOutcome(pi.status) !== "succeeded") return row.status;
  // Money already paid back, in part or in full, never confirms a booking.
  if (Number(asRecord(pi.latest_charge)?.amount_refunded ?? 0) > 0) return row.status;
  const done = await confirmPaid(deps, String(row.id), piId, account.accountId);
  if (!done && (await paidState(deps, String(row.id), piId)) !== "confirmed") return row.status;
  await deps.afterConfirmed?.(String(row.property_id), String(row.id));
  return "confirmed";
}

export async function getBooking(args: JsonRecord, deps: MuseBookingDeps): Promise<ToolResult> {
  const row = await bookingFor(args, deps);
  if ("content" in row) return row as ToolResult;
  return result(await bookingView(row, deps));
}

/** The booking as facts, after a payment that finished late has been settled. */
async function bookingView(row: JsonRecord, deps: MuseBookingDeps): Promise<JsonRecord> {
  const status = await reconcilePending(row, deps);
  // Ended without confirmation but carries an intent: a late payment is paid back here too.
  const late = status === "expired" || status === "cancelled" ? await settleLatePayment(row, deps) : "left";
  const lateOutcome = late !== "left" ? late : (asRecord(row.refund_outcome)?.action ?? null);
  return {
    booking_id: row.id,
    status,
    ...(lateOutcome === "refunded" ? { payment: { refunded_in_full: true } } : {}),
    stay: { check_in: row.check_in_date, check_out: row.check_out_date, guests: row.guests_count },
    total: row.total_price,
    currency: row.currency,
    seller: { name: row.property_name_at_booking, domain: asRecord(row.properties)?.domain ?? null },
    cancellation: { refund_schedule: row.refund_schedule_at_booking ?? null },
  };
}

// ── hemmabo_cancel_booking (the node's own cancel-booking) ───────────────────

export async function cancelBooking(args: JsonRecord, deps: MuseBookingDeps): Promise<ToolResult> {
  const row = await bookingFor(args, deps);
  if ("content" in row) return row as ToolResult;
  if (!deps.supabaseUrl || !deps.supabaseAnonKey) return refuse("cancel_not_configured", "Cancellation is not configured on this server.");
  const bookingId = row.id as string;
  const guestToken = args.guest_token as string;
  const approved = args.approved_refund_amount;
  const reason = typeof args.reason === "string" ? args.reason.slice(0, 500) : undefined;
  const body = typeof approved === "number"
    ? { bookingId, guestToken, approvedRefundAmount: approved, ...(reason ? { reason } : {}) }
    : { quote: { bookingId, guestToken } };
  let resp: Response;
  try {
    resp = await deps.fetch(`${deps.supabaseUrl.replace(/\/+$/, "")}/functions/v1/cancel-booking`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${deps.supabaseAnonKey}`,
        apikey: deps.supabaseAnonKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return refuse("cancel_unreachable", "No answer came from the host's cancellation service, so the outcome is unknown. hemmabo_get_booking returns the booking's status.");
  }
  let json: JsonRecord | null = null;
  try {
    json = asRecord(await resp.json());
  } catch {
    json = null;
  }
  if ((resp.status >= 500 || !json) && typeof json?.code !== "string") {
    return refuse("cancel_unreachable", "The host's cancellation service gave no clear answer, so the outcome is unknown. hemmabo_get_booking returns the booking's status.");
  }
  if (!resp.ok || !json || json.success === false) {
    return refuse(typeof json?.code === "string" ? json.code : "cancel_refused",
      typeof json?.error === "string" ? json.error : "The cancellation was refused.");
  }
  // cancel-booking's answer passes through as facts; its wording is the node's own.
  return result({ booking_id: bookingId, quote_only: typeof approved !== "number", ...json });
}

// ── Entry for api/mcp.ts ─────────────────────────────────────────────────────

/** Runs one booking tool. Closed gate: refused before any dependency is built. */
export async function runMuseBookingTool(
  name: string,
  args: JsonRecord,
  makeDeps: () => MuseBookingDeps,
  open: boolean = museBookingOpen(),
): Promise<ToolResult> {
  if (!open) return result({ ...MUSE_BOOKING_CLOSED }, true);
  const deps = makeDeps();
  switch (name) {
    case "hemmabo_get_payment_options": return getPaymentOptions(args, deps);
    case "hemmabo_book_stay": return bookStay(args, deps);
    case "hemmabo_get_booking": return getBooking(args, deps);
    case "hemmabo_cancel_booking": return cancelBooking(args, deps);
    default: return refuse("unknown_tool", "Unknown tool.");
  }
}

/** What became of the guest's confirmation e-mail request (logged; the booking is never touched). */
export type ConfirmationEmailResult =
  | { done: true; status: number; reason?: string }
  | { done: false; status: number | null; error: string; attempts: number };

/**
 * Ask the node's send-agent-booking-confirmation for the guest's e-mail, and read the answer.
 * The node claims the send in its database before the e-mail goes out, so asking again never sends
 * twice: 200 is final (sent, already sent, or refused and noted for the host), 202 means another
 * call is sending it now. 503, a timeout or a network error means it may be asked again; this tries
 * `attempts` times, then leaves it to the node's hourly sweep (process-scheduled-messages).
 * 400/401/404/409 are not retried: asking again cannot change them.
 */
export async function requestConfirmationEmail(
  fetchFn: (input: string, init?: RequestInit) => Promise<Response>,
  url: string,
  serviceKey: string,
  bookingId: string,
  opts: { attempts?: number; waitsMs?: number[]; timeoutMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<ConfirmationEmailResult> {
  const attempts = opts.attempts ?? 3;
  const waits = opts.waitsMs ?? [400, 1200];
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let last: { status: number | null; error: string } = { status: null, error: "not asked" };
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(waits[Math.min(i - 1, waits.length - 1)] ?? 0);
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${serviceKey}`, apikey: serviceKey },
        body: JSON.stringify({ bookingId }),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
      });
      let body: JsonRecord = {};
      try { body = (await res.json()) as JsonRecord; } catch { /* an empty or non-JSON answer */ }
      if (res.status === 200 || res.status === 202) {
        return { done: true, status: res.status, reason: typeof body.reason === "string" ? body.reason : undefined };
      }
      last = { status: res.status, error: typeof body.error === "string" ? body.error : `HTTP ${res.status}` };
      if (res.status !== 503 && res.status < 500 && res.status !== 429) {
        return { done: false, status: res.status, error: last.error, attempts: i + 1 };
      }
    } catch (e) {
      last = { status: null, error: e instanceof Error ? e.message : String(e) };
    }
  }
  return { done: false, status: last.status, error: last.error, attempts };
}
