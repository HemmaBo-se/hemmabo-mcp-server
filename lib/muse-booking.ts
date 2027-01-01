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
 * The locks stop new bookings only. A payment already started is settled whatever
 * the locks say: confirmed when Stripe shows exactly this booking's payment, or
 * paid back on the host's account when the booking ended without it
 * (settleLatePayment, sweepLatePayments). States and rules: docs/adr/0023-muse-payment-lifecycle.md,
 * lib/muse-payment-truth.ts.
 *
 * Every dependency is injected so the whole flow is tested without a database
 * or Stripe (src/muse-booking.contract.test.ts).
 */
import { createHash, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { readNodeNetworkProfile, classifySptRedemptionError } from "./stripe-network-profile.js";
import { acquireBookingLock, releaseBookingLock } from "./booking-locks.js";
import { parseDate, parseDateTime } from "./vrp-offer-rules.js";
import { checkMuseCalendar } from "./muse-calendar.js";
import { previewMusePaymentOptions } from "./muse-payment-preview.js";
import type { MusePilot } from "./muse-pilot.js";
import { checkAvailability } from "./availability.js";
import { fingerprint } from "./idempotency.js";
import { CANCEL_UNKNOWN, cancellationAnswer, validRefundAmount } from "./muse-cancellation.js";
import {
  classifyPaymentIntentOutcome,
  readStripeBody,
  sptApiVersion,
  stripeErrorMessage,
  toStripeMinorUnits,
} from "../src/stripe.js";
import { OTHERS_MONEY, UNDECIDED_PAYMENT, UNPAID_INTENT, isBookingsIntent, listedIntent, paymentProblem, refundFacts, refundsOn, saysTaken, showsMoney, shownUnpaid, type ExpectedPayment, type RefundFacts } from "./muse-payment-truth.js";
import type { ToolResult } from "./tools-base.js";

/** Second lock: new charges with a live Stripe key are refused even when MUSE_BOOKING_ENABLED is open. */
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

/** receipt false: the guest's receipt is held back, and only the calendar is told. */
export type AfterConfirmed = { receipt: boolean };

export interface MuseBookingDeps {
  /** Offline only, scoped to one simulated checkout. Never set on /mcp/muse. */
  pilot?: MusePilot;
  /** One private test request. Only the guest page can supply this capability. */
  paymentReview?: Pick<MusePilot, "seller" | "present" | "consume">;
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
  afterConfirmed?: (propertyId: string, bookingId: string, tell?: AfterConfirmed) => Promise<void> | void;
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

/** Read again after every step that can have changed the row. */
const isConfirmed = (row: JsonRecord): boolean => row.status === "confirmed";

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
  if (typeof check_in !== "string" || typeof check_out !== "string" || !(parseDate(check_in) < parseDate(check_out))) {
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
  validUntil: string;
  terms: unknown;
  minimumGuestAge: unknown;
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
  if (!validRefundAmount(total) || !/^[a-z]{3}$/i.test(currency) ||
      typeof summary.valid_until !== "string" || !Number.isFinite(parseDateTime(summary.valid_until))) {
    return refuse("offer_not_verified", "The signed amount, currency or expiry is invalid.");
  }
  if (NOT_TWO_DECIMALS.has(currency.toUpperCase())) {
    return refuse("currency_not_supported", "Payment through this connector takes currencies with two decimals only. This call charged nothing.");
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
    validUntil: summary.valid_until,
    terms: summary.terms ?? null,
    minimumGuestAge: summary.minimum_guest_age ?? null,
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
  if (error) return refuse("host_payment_account_unreadable", "The host's payment account could not be read. This call charged nothing.");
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

/** The node's receipt for an agent booking (hemmabo-smart-stays _shared/agent-booking-confirmation.ts): one row per booking. */
const RECEIPT = "agent_booking_confirmation";

/**
 * Holds the guest's receipt back until the refunds have been read after the confirmation. The node sends
 * for a row that is missing or pending, never for this one, whether it is asked or finds it hourly.
 */
async function holdReceipt(deps: MuseBookingDeps, bookingId: string, propertyId: string): Promise<boolean> {
  const { error } = await deps.db.from("booking_messages").insert({
    booking_id: bookingId, property_id: propertyId, message_kind: RECEIPT, status: "cancelled", channel: "email",
    scheduled_at: (deps.now ?? (() => new Date()))().toISOString(),
    subject: "Booking confirmation (held)",
    content: "Held until the payment has been checked for refunds.",
  });
  // 23505: the row is there already, held, waiting or sent.
  if (!error || asRecord(error)?.code === "23505") return true;
  console.error(JSON.stringify({ event: "muse_receipt_not_held", bookingId }));
  return false;
}

/** A receipt that waits is held: a refund was found, or the payment is another. One that is being sent looks for itself, and one that has gone is not touched. */
async function holdWaitingReceipt(deps: MuseBookingDeps, bookingId: string): Promise<boolean> {
  const { error } = await deps.db.from("booking_messages")
    .update({ status: "cancelled", subject: "Booking confirmation (held)", content: "Held: the payment has a refund, or is not the one the booking says." })
    .eq("booking_id", bookingId).eq("message_kind", RECEIPT).eq("status", "pending");
  if (error) console.error(JSON.stringify({ event: "muse_receipt_not_held", bookingId }));
  return !error;
}

/** The payment stands: a held receipt may go. "released" when it was held, so that it is asked for once. "failed": it may still be held. */
async function releaseReceipt(deps: MuseBookingDeps, bookingId: string): Promise<"released" | "not_held" | "failed"> {
  const { data, error } = await deps.db.from("booking_messages")
    // scheduled_at: from when it is due. The node's hourly run takes the ones that have waited longest first.
    .update({ status: "pending", scheduled_at: (deps.now ?? (() => new Date()))().toISOString(),
      subject: "Booking confirmation (checked)", content: "The payment has been checked. The receipt can be sent." })
    .eq("booking_id", bookingId).eq("message_kind", RECEIPT).eq("status", "cancelled").select("id").maybeSingle();
  if (error) console.error(JSON.stringify({ event: "muse_receipt_not_released", bookingId }));
  return error ? "failed" : data ? "released" : "not_held";
}

/**
 * "taken": the database's calendar check refused. "changed": the booking is no longer the one that was read (its
 * record has a newer version, or its status or hold has ended), so nothing was written. "no": the database gave no yes.
 */
type Confirmed = "yes" | "no" | "taken" | "changed";

/** The statement matches only the version of refund_outcome that was read: null is no record at all, or one without a version. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a PostgREST filter chain
function sameVersion<Q>(query: Q, seen: JsonRecord | null): Q {
  const q = query as any;
  if (typeof seen?.rev === "string") return q.eq("refund_outcome->>rev", seen.rev);
  return seen ? q.is("refund_outcome->>rev", null) : q.is("refund_outcome", null);
}

/**
 * Confirms a booking whose PaymentIntent on the host's account succeeded. The original payment
 * (migration 20261207090000, source agent_checkout) is written in the same update, so a confirmed
 * booking always carries it: cancel-booking refunds on that account and the node sends the receipt.
 *
 * `seen` is bookings.refund_outcome as it was read before Stripe was asked for the payment and its refunds. The
 * statement that confirms requires that version, so a refund, a problem or a cancellation that somebody else has
 * written since is never written over: then nothing is confirmed, and the caller reads everything again. What the
 * version read holds is carried on (`back`: the refunds this look found, all of them failed or canceled).
 *
 * A pending booking is confirmed inside its hold. `late`: an expired one, shown to be paid inside its
 * hold (confirmLate). The database checks the calendar in the same transaction either way
 * (guard_paid_booking_availability).
 */
async function confirmPaid(
  deps: MuseBookingDeps, booking: { id: string; propertyId: string }, piId: string, accountId: string,
  seen: JsonRecord | null, opts: { lockId?: string; late?: boolean; back?: RefundFacts } = {},
): Promise<Confirmed> {
  const { lockId, late, back } = opts;
  if (!(await holdReceipt(deps, booking.id, booking.propertyId))) return "no";
  const at = (deps.now ?? (() => new Date()))();
  const write = deps.db
    .from("bookings")
    .update({
      status: "confirmed",
      stripe_payment_intent_id: piId,
      expires_at: null,
      payment_route: "direct_charge",
      payment_account_id: accountId,
      payment_origin_intent_id: piId,
      payment_origin_source: "agent_checkout",
      payment_origin_recorded_at: at.toISOString(),
      ...(lockId ? { confirmation_lock_id: lockId } : {}),
      // Read again after the confirmation (checkConfirmed): a refund can be made at Stripe in the same moment.
      refund_outcome: outcomeRecord("confirmed", at.getTime(), CONFIRMED_CHECK_MS, {
        ...knownOf(seen), ...(back?.refunds.length ? { refunds: back.refunds, refunded_minor: 0, pending_minor: 0 } : {}), payment_intent_id: piId, payment_account_id: accountId, confirmed_at: at.toISOString(),
      }),
    })
    .eq("id", booking.id)
    .is("payment_route", null);
  const guarded = late
    ? write.eq("status", "expired")
    // The hold, on the database's own clock ("now" is read by Postgres), also when the job that ends holds is late.
    : write.eq("status", "pending").gt("expires_at", "now");
  const { data, error } = await sameVersion(guarded, seen).select("id").maybeSingle();
  if (error) return String(asRecord(error)?.message).includes("paid_booking_availability_conflict") ? "taken" : "no";
  return data ? "yes" : "changed";
}

/** Two calls that settle the same payment meet at the lock: the second waits this long, this often, for the first. */
const LOCK_WAIT_MS = 250;
const LOCK_TRIES = 6;

/**
 * Runs `confirm` with a live lock on the booking's dates, as every booking path does. The lock the booking was
 * made under has been released: the database cannot confirm on it, since it removes a released lock in the
 * same statement and the booking still points to it. "already": another call confirmed it. "busy": the dates
 * are held by someone else, for example another guest's checkout. `lockId`: the caller already holds them.
 */
async function underLock<T>(
  row: JsonRecord, piId: string, deps: MuseBookingDeps, lockId: string | undefined, confirm: (lockId: string) => Promise<T>,
): Promise<T | "already" | "busy"> {
  if (lockId) return confirm(lockId);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  for (let n = 0; n < LOCK_TRIES; n++) {
    if (n > 0) await sleep(LOCK_WAIT_MS);
    const lock = await (deps.acquireLock ?? acquireBookingLock)(deps.db, String(row.property_id), String(row.check_in_date), String(row.check_out_date));
    if ("lockId" in lock) {
      try {
        return await confirm(lock.lockId);
      } finally {
        await (deps.releaseLock ?? releaseBookingLock)(deps.db, lock.lockId);
      }
    }
    if ((await paidState(deps, String(row.id), piId)) === "confirmed") return "already";
    if (lock.lockError !== "conflict") return "busy";
  }
  return "busy";
}

type Hold = "live" | "ended" | "confirmed" | "failed";

/**
 * Where a booking that was read as pending stands now, by the database and its clock. A hold that has run
 * out is ended here, when the node's own job has not done it. `row` is replaced by what the database holds,
 * so an old copy never decides what the guest is told. "failed": not known, and not live.
 */
async function holdNow(row: JsonRecord, deps: MuseBookingDeps): Promise<Hold> {
  const { data, error } = await deps.db.from("bookings").update({ status: "expired" })
    .eq("id", row.id as string).eq("source", MUSE_BOOKING_SOURCE).eq("status", "pending").lte("expires_at", "now").select("id").maybeSingle();
  if (data) {
    row.status = "expired";
    return "ended";
  }
  if (error || !(await readAgain(row, deps))) {
    console.error(JSON.stringify({ event: "muse_hold_unknown", bookingId: row.id }));
    return "failed";
  }
  // Still pending, and the update above did not match it: its hold had not run out.
  return row.status === "pending" ? "live" : row.status === "confirmed" ? "confirmed" : "ended";
}

/** The booking as the database holds it now. */
async function readAgain(row: JsonRecord, deps: MuseBookingDeps): Promise<boolean> {
  const { data, error } = await deps.db.from("bookings").select(BOOKING_COLUMNS).eq("id", row.id as string).eq("source", MUSE_BOOKING_SOURCE).maybeSingle();
  const now = asRecord(data);
  if (error || !now) return false;
  Object.assign(row, now);
  return true;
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
 * booking is never refunded. With `seen` only the version that was read is ended: when somebody else has written
 * since, that is no reason to end anything ("unknown").
 */
async function endUnconfirmed(deps: MuseBookingDeps, bookingId: string, piId: string, seen?: JsonRecord | null): Promise<PaidState> {
  const end = deps.db.from("bookings").update({ status: "cancelled" }).eq("id", bookingId).eq("status", "pending");
  const { data, error } = await (seen === undefined ? end : sameVersion(end, seen)).select("id").maybeSingle();
  if (!error && data) return "ended";
  return paidState(deps, bookingId, piId);
}

// ── hemmabo_get_payment_options ──────────────────────────────────────────────

// Only the scoped simulator sees these bindings. The payment account and
// profile never leave it. A refreshed expiry cannot extend an approval.
function quoteFacts(stay: StayArgs, offer: SignedStay, accountId: string, profile: string): string {
  return JSON.stringify([stay.domain, stay.check_in, stay.check_out, stay.guests,
    offer.propertyId, offer.domain, offer.propertyName, accountId, profile, offer.currency,
    toStripeMinorUnits(offer.total), offer.refundSchedule, offer.terms, offer.minimumGuestAge]);
}

/** A trusted caller binds the simulated approval to the exact guest and attempt. */
export function pilotAttempt(args: JsonRecord): string {
  return fingerprint([args.request_id, args.payment_token, args.guest_name, args.guest_email,
    args.guest_language ?? "en", args.guest_phone ?? null]);
}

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
  const now = (deps.now?.() ?? new Date()).getTime();
  if (!(parseDateTime(offer.validUntil) > now)) return refuse("offer_not_verified", "This offer has expired.");
  const quote = result({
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
  const reviewer = deps.paymentReview ?? deps.pilot;
  if (!reviewer) return quote;
  const preview = previewMusePaymentOptions(quote, reviewer.seller, now);
  // A test view cannot silently hide additional host terms from the guest.
  const hiddenTerms = deps.paymentReview && Array.isArray(offer.refundSchedule) &&
    offer.refundSchedule.some(row => Object.keys(asRecord(row) ?? {}).some(k => k !== "hours_before_checkin" && k !== "refund_percent"));
  if (preview.isError || hiddenTerms || offer.terms != null || offer.minimumGuestAge != null) {
    return refuse("payment_preview_unavailable", "The full terms cannot be displayed in this preview.");
  }
  const facts = quoteFacts(stay, offer, account.accountId, profile);
  const until = parseDateTime(offer.validUntil);
  const id = reviewer.present("book", facts, until);
  return result({ ...preview.structuredContent, preview_id: id });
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
  "id, guest_token, property_id, status, source, created_at, expires_at, check_in_date, check_out_date, guests_count, total_price, currency, property_name_at_booking, refund_schedule_at_booking, stripe_payment_intent_id, payment_route, payment_account_id, refund_outcome, properties(domain)";

/** What settling a payment reads of the booking. */
const SETTLE_COLUMNS =
  "id, property_id, status, source, created_at, expires_at, check_in_date, check_out_date, guest_email, total_price, currency, payment_route, payment_account_id, refund_outcome, stripe_payment_intent_id";

/** One Stripe call when a payment is settled. */
const SETTLE_TIMEOUT_MS = 5_000;

/** The window after the booking row in which its PaymentIntent is created, tries included. */
const INTENT_WINDOW_S = 600;
/** Before this, a missing PaymentIntent says nothing: the call that makes it may still be running. */
const NO_INTENT_AFTER_MS = 30 * 60 * 1000;
/** Two complete lists this far apart must both lack the PaymentIntent before a booking counts as never charged. */
const NO_INTENT_AGAIN_MS = 5 * 60 * 1000;
/** One list at Stripe, all its pages. */
const LIST_BUDGET_MS = 10_000;

/**
 * Reads a list at Stripe until `found` says yes. "found", or "all" when the whole list was read: every
 * page a real list, every item with its id, has_more false on the last and true on the others, each page
 * further on than the one before. Null for everything else: an absence is only shown by a whole list.
 */
async function stripeList(deps: MuseBookingDeps, accountId: string, path: string, found: (item: JsonRecord) => boolean): Promise<"found" | "all" | null> {
  const until = Date.now() + LIST_BUDGET_MS;
  const seen = new Set<string>();
  let after = "";
  while (Date.now() < until) {
    const page = await stripeGet(deps, accountId, `${path}&limit=100${after}`);
    if (!page) return null;
    const items = Array.isArray(page.data) ? page.data.map(asRecord) : [null];
    for (const item of items) if (item && found(item)) return "found";
    const ids = items.map((item) => item?.id);
    const whole = ids.every((id) => typeof id === "string" && id !== "" && !seen.has(id)) && new Set(ids).size === ids.length;
    if (whole && page.has_more === false) return "all";
    if (!whole || page.has_more !== true || !ids.length) {
      console.error(JSON.stringify({ event: "muse_stripe_list_incomplete", list: path.split("?")[0] }));
      return null;
    }
    for (const id of ids) seen.add(id as string);
    after = `&starting_after=${encodeURIComponent(ids.at(-1) as string)}`;
  }
  return null;
}

/**
 * The booking's PaymentIntent. When Stripe's answer was lost the row has no intent id: the host's
 * account is then read for the intent that carries the booking id, and the id is saved.
 * known: false when Stripe gave no whole answer, or lists a payment that could be this one and does not
 * say whose it is, so nothing is concluded.
 */
async function intentOf(row: JsonRecord, deps: MuseBookingDeps, accountId: string): Promise<{ known: boolean; id: string | null }> {
  // Two places can hold the id: the booking's column, and the record of its payment when the column could not be written.
  const saved = [...new Set([row.stripe_payment_intent_id, asRecord(row.refund_outcome)?.payment_intent_id].filter((id) => typeof id === "string" && id.startsWith("pi_")))] as string[];
  if (saved.length > 1) {
    console.error(JSON.stringify({ event: "muse_payment_unidentified", bookingId: row.id, count: saved.length }));
    return { known: false, id: null };
  }
  if (saved.length) return { known: true, id: saved[0] };
  const created = typeof row.created_at === "string" ? Math.floor(Date.parse(row.created_at) / 1000) : NaN;
  if (!Number.isFinite(created)) return { known: false, id: null };
  const expected = expectedPayment(row, "", keyMode(deps.stripeKey) ?? "test");
  let id: string | null = null;
  let unclear = 0;
  const read = await stripeList(deps, accountId, `payment_intents?created[gte]=${created - 60}&created[lte]=${created + INTENT_WINDOW_S}`, (pi) => {
    const whose = listedIntent(pi, expected);
    const ours = whose === "ours" && typeof pi.id === "string" && pi.id.startsWith("pi_");
    if (!ours && whose !== "other") unclear++;
    if (!ours) return false;
    id = pi.id as string;
    if (showsMoney(pi)) row[MONEY] = true;
    return true;
  });
  if (!id) {
    if (unclear) console.error(JSON.stringify({ event: "muse_payment_unidentified", bookingId: row.id, count: unclear }));
    return { known: read === "all" && !unclear, id: null };
  }
  // A list can be the only answer that shows the money. Never leave just the id behind.
  if (row[MONEY] === true) {
    const saved = await rememberMoney(row, id, accountId, deps);
    return saved === "saved" ? { known: true, id } : { known: false, id: null };
  }
  const savedId: string = id;
  const found = outcomeRecord("waiting", (deps.now ?? (() => new Date()))().getTime(), 0, {
    payment_intent_id: savedId, payment_account_id: accountId,
  });
  const savedState = await insist(deps, () => saveOutcome(row, found, [String(row.status)], deps, { stripe_payment_intent_id: savedId }));
  return savedState === "saved" ? { known: true, id } : { known: false, id: null };
}

/** One GET at Stripe on the host's account; null when it was not answered. */
async function stripeGet(deps: MuseBookingDeps, accountId: string, path: string): Promise<JsonRecord | null> {
  try {
    const resp = await deps.fetch(`https://api.stripe.com/v1/${path}`, {
      headers: { Authorization: `Bearer ${deps.stripeKey}`, "Stripe-Account": accountId },
      signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS),
    });
    return resp.ok ? asRecord(await resp.json()) : null;
  } catch {
    return null;
  }
}

/** The intent with its charge, or null when Stripe did not answer. */
const readIntent = (deps: MuseBookingDeps, accountId: string, piId: string) =>
  stripeGet(deps, accountId, `payment_intents/${encodeURIComponent(piId)}?expand[]=latest_charge`);

/** Every refund Stripe holds on the intent, or null when they are not all known. */
async function readRefunds(deps: MuseBookingDeps, accountId: string, piId: string): Promise<unknown[] | null> {
  const refunds: unknown[] = [];
  const read = await stripeList(deps, accountId, `refunds?payment_intent=${encodeURIComponent(piId)}`, (r) => { refunds.push(r); return false; });
  return read === "all" ? refunds : null;
}

type SuccessHint = { id: string; created: number };

/**
 * When the payment succeeded, in Unix seconds, from Stripe's own payment_intent.succeeded event on the
 * host's account; null when it is not shown. PaymentIntent.created is when the attempt began, and a charge
 * can be made before a slow payment succeeds, so neither is used. Stripe keeps events for 30 days
 * (docs.stripe.com/events/how-events-work).
 */
async function succeededAt(
  row: JsonRecord, deps: MuseBookingDeps, accountId: string, expected: ExpectedPayment, hint?: SuccessHint,
): Promise<number | null> {
  const created = Math.floor(Date.parse(String(row.created_at)) / 1000);
  // A busy account can have thousands of newer events. Use the signed
  // timestamp only to narrow the first read to one second on this account.
  // Never decide from the delivery alone. If this page does not corroborate
  // the exact event, keep the full independent lookup and its retry rules.
  if (hint && hint.created >= created - 60 && hint.created <= Math.floor(Date.now() / 1000)) {
    const page = await stripeGet(deps, accountId,
      `events?type=payment_intent.succeeded&created[gte]=${hint.created}&created[lte]=${hint.created}&limit=100`);
    if (page?.object === "list" && Array.isArray(page.data)) {
      for (const raw of page.data) {
        const e = asRecord(raw);
        const pi = asRecord(asRecord(e?.data)?.object);
        if (e?.object === "event" && e.id === hint.id && e.created === hint.created &&
            (e.account === undefined || e.account === accountId) && e.livemode === expected.livemode &&
            e.type === "payment_intent.succeeded" && pi?.id === expected.intentId &&
            pi.object === "payment_intent" && pi.livemode === expected.livemode && pi.status === "succeeded") return e.created;
      }
    }
  }
  let at: number | null = null;
  await stripeList(deps, accountId, `events?type=payment_intent.succeeded&created[gte]=${created - 60}`, (e) => {
    const pi = asRecord(asRecord(e.data)?.object);
    if (e.type !== "payment_intent.succeeded" || e.livemode !== expected.livemode || pi?.id !== expected.intentId || !Number.isInteger(e.created)) return false;
    at = e.created as number;
    return true;
  });
  return at;
}

/**
 * A zero on one lookup must not release the next charge. Require the host's list to show
 * that same canceled intent, and check independently for a success event. For an absent
 * intent the caller has already checked two full lists. Neither their absence nor a
 * missing success event proves cancellation. Require a matching cancellation event
 * or an identified, successful cancellation response. Neither authorizes a refund.
 */
async function verifyUnpaid(
  row: JsonRecord, deps: MuseBookingDeps, accountId: string, mode: "test" | "live", id: string | null, cancelledHere: boolean,
): Promise<"clear" | "unclear" | "observed" | "changed" | "failed"> {
  const created = Math.floor(Date.parse(String(row.created_at)) / 1000);
  if (!Number.isFinite(created)) return "unclear";
  const expected = expectedPayment(row, id ?? "", mode);
  const observe = async (piId: string) => {
    const saved = await rememberMoney(row, piId, accountId, deps);
    return saved === "saved" ? "observed" as const : saved;
  };
  let failedCharge: unknown;
  if (id) {
    let agrees = false, paid = false;
    const listed = await stripeList(deps, accountId,
      `payment_intents?created[gte]=${created - 60}&created[lte]=${created + INTENT_WINDOW_S}&expand[]=data.latest_charge`, (pi) => {
        if (pi.id !== id) return false;
        paid = showsMoney(pi);
        agrees = pi.status === "canceled" && shownUnpaid(pi, expected);
        if (agrees) failedCharge = asRecord(pi.latest_charge)?.id;
        return true;
      });
    if (paid) return observe(id);
    if (listed !== "found" || !agrees) return "unclear";
  }
  if (!id && (deps.now ?? (() => new Date()))().getTime() - created * 1000 >= 30 * DAY) return "unclear";
  let eventId: string | null = null;
  const events = await stripeList(deps, accountId, `events?type=payment_intent.succeeded&created[gte]=${created - 60}`, (e) => {
    const pi = asRecord(asRecord(e.data)?.object);
    // Only an identifiable event about another payment can be skipped.
    if (e.type !== "payment_intent.succeeded" || e.livemode !== expected.livemode || !pi ||
        typeof pi.id !== "string" || !pi.id.startsWith("pi_")) return true;
    if (pi.id !== id && listedIntent(pi, expected) === "other") return false;
    if (typeof pi.id === "string" && pi.id.startsWith("pi_") && (!id || id === pi.id) &&
        isBookingsIntent(pi, { ...expected, intentId: pi.id })) eventId = pi.id;
    return true;
  });
  if (eventId) return observe(eventId);
  if (events !== "all" || !id) return "unclear";
  const prior = asRecord(row.refund_outcome);
  if (cancelledHere || (prior?.cancel_verified_id === id && prior.payment_account_id === accountId)) return "clear";
  let verified = false, money = false;
  const cancelled = await stripeList(deps, accountId, `events?type=payment_intent.canceled&created[gte]=${created - 60}`, (e) => {
    const pi = asRecord(asRecord(e.data)?.object);
    if (!pi || pi.id !== id) return false;
    money = showsMoney(pi);
    // Event snapshots may name a failed charge by id. It must be the same failed
    // charge verified on the expanded PaymentIntent above.
    verified = e.type === "payment_intent.canceled" && e.livemode === expected.livemode &&
      (e.account == null || e.account === accountId) && isBookingsIntent(pi, expected) && pi.status === "canceled" &&
      pi.amount_received === 0 && (shownUnpaid(pi, expected) || (typeof failedCharge === "string" && pi.latest_charge === failedCharge));
    return true;
  });
  if (money) return observe(id);
  return cancelled === "found" && verified ? "clear" : "unclear";
}

/** The ids of the refunds that a look at this booking has found before. */
const seenRefunds = (outcome: JsonRecord | null): unknown[] =>
  [...(Array.isArray(outcome?.refunds) ? outcome.refunds : []).map((r) => asRecord(r)?.id), outcome?.refund_id].filter((id) => typeof id === "string");
/** What earlier versions wrote without ids says all the same that there was a refund. */
const REFUND_FOUND = new Set(["refunded", "refund_pending", "refund_requires_action", "refund_incomplete", "confirmed_refunded"]);
/** Every refund on the payment, against what is known from before: one that is not there now makes the answer unknown. */
function refundsNow(pi: JsonRecord, list: unknown[], before: JsonRecord | null): RefundFacts {
  const facts = refundsOn(pi, list, seenRefunds(before));
  // A refund never grows: one that is now larger than it was is not proof that the whole was paid back.
  const known = new Map((Array.isArray(before?.refunds) ? before.refunds : []).map((r) => [asRecord(r)?.id, asRecord(r)?.amount]));
  if (facts.refunds.some((r) => r.amount > Number(known.get(r.id) ?? r.amount))) return { state: "unknown", refunded_minor: 0, pending_minor: 0, refunds: [] };
  const found = REFUND_FOUND.has(String(before?.action)) || Number(before?.refunded_minor) > 0 || Number(before?.pending_minor) > 0;
  return facts.state === "none" && found ? { ...facts, state: "unknown" } : facts;
}

/** The payment this booking row expects. */
function expectedPayment(row: JsonRecord, intentId: string, mode: "test" | "live"): ExpectedPayment {
  const total = Number(row.total_price);
  return {
    intentId,
    bookingId: String(row.id),
    propertyId: String(row.property_id),
    livemode: mode === "live",
    // An unreadable total matches no payment.
    amountMinor: row.total_price != null && Number.isFinite(total) && total > 0 ? toStripeMinorUnits(total) : -1,
    currency: String(row.currency ?? ""),
  };
}

/**
 * What an earlier call with the same request_id and token did, or null when there was none. `mine`: asked by the call
 * that has sent the charge itself. Then null is also the answer when the booking cannot be read: only the caller knows
 * that the guest can have been charged. `money`: Stripe has shown that call the money.
 */
async function earlierAttempt(
  bookingId: string,
  stay: StayArgs,
  quoted: number,
  currency: string,
  deps: MuseBookingDeps,
  mine?: { lockId: string; money: boolean },
): Promise<ToolResult | null> {
  const { data, error } = await deps.db.from("bookings").select(BOOKING_COLUMNS).eq("id", bookingId).eq("source", MUSE_BOOKING_SOURCE).maybeSingle();
  if (error) {
    return mine ? null : refuse("booking_unreadable",
      "It could not be read whether an earlier call with this request_id made a booking. This call made no charge, but an earlier call with the same request_id and payment token can have been charged. Send the same call again: it returns that booking and does not charge twice.");
  }
  const row = asRecord(data);
  if (!row) return null;
  // A repeated private approval is not a status query or a guest credential.
  if (deps.paymentReview && !mine) return refuse("attempt_ended", "This attempt already exists.");
  if (mine?.money) row[MONEY] = true;
  const same =
    row.check_in_date === stay.check_in && row.check_out_date === stay.check_out && Number(row.guests_count) === stay.guests &&
    normDomain(asRecord(row.properties)?.domain) === stay.domain && String(row.currency).toUpperCase() === currency &&
    toStripeMinorUnits(Number(row.total_price)) === toStripeMinorUnits(quoted);
  if (!same && mine) return null;
  if (!same) return refuse("request_id_reused", "This request_id and payment token were already used for another stay. This call made no new charge.");
  const read = await bookingView(row, deps, mine?.lockId);
  if ("refused" in read) return read.refused;
  const { view } = read;
  if (view.status === "cancelled" || view.status === "expired") {
    return refuse("attempt_ended", `${mine ? "The booking" : "The booking of the earlier call with this request_id"} has ended and holds no dates now.${mine ? "" : " This call made no new charge."}${view.payment ? " payment says what is known of its payment." : ""}`, {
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
  if (!validRefundAmount(quoted) || quoted === 0 || !/^[A-Z]{3}$/.test(currencyIn)) {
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
  const made = await bookNewStay({ approval: deps.pilot || deps.paymentReview ? pilotAttempt(args) : undefined, stay, quoted, currencyIn, guestName, guestEmail, guestLanguage, guestPhone, token, requestId, mode, attemptId }, deps);
  // The first call may have made its booking while this one was reading the offer or the dates.
  if (made.isError && RACED.has(String(JSON.parse(made.content[0].text).error))) {
    return (await earlierAttempt(attemptId, stay, quoted, currencyIn, deps)) ?? made;
  }
  return made;
}

/** Refusals that another call for the same attempt can cause by booking first. */
const RACED = new Set(["not_available", "offer_not_verified", "price_changed", "dates_locked", "lock_failed", "booking_not_created",
  "property_unreadable", "host_payment_account_unreadable", "network_profile_missing", "booking_unreadable", "earlier_payment_unsettled"]);

type NewStay = {
  approval?: string;
  stay: StayArgs; quoted: number; currencyIn: string; guestName: string; guestEmail: string; guestLanguage: string;
  guestPhone: string | null; token: string; requestId: string; mode: "test" | "live"; attemptId: string;
};

async function bookNewStay(input: NewStay, deps: MuseBookingDeps): Promise<ToolResult> {
  const { stay, quoted, currencyIn, guestName, guestEmail, guestLanguage, guestPhone, token, requestId, mode, attemptId } = input;
  // The signed offer decides the price: the guest pays exactly what the host's domain signed.
  const offer = await signedStay(stay, deps);
  if ("content" in offer) return offer;
  if (offer.currency !== currencyIn || toStripeMinorUnits(offer.total) !== toStripeMinorUnits(quoted)) {
    return refuse("price_changed", "The quoted total is not the host's signed total. This call booked and charged nothing.", {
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
  if (propErr || !property) return refuse("property_unreadable", "The host's property could not be read. This call charged nothing.");
  if (normDomain(property.domain) !== stay.domain) return refuse("offer_not_verified", "The property does not belong to this domain.");

  const account = await hostAccount(deps, offer.propertyId, mode);
  if ("content" in account) return account;
  const profile = await (deps.networkProfile ?? readNodeNetworkProfile)(deps.db, offer.propertyId);
  if (!profile) return refuse("network_profile_missing", "The host has no Stripe network profile id. This call charged nothing.");

  const acquire = deps.acquireLock ?? acquireBookingLock;
  const release = deps.releaseLock ?? releaseBookingLock;
  const now = deps.now ?? (() => new Date());

  const lock = await acquire(deps.db, offer.propertyId, stay.check_in, stay.check_out);
  if ("lockError" in lock) {
    return lock.lockError === "conflict"
      ? refuse("dates_locked", "Another booking for these dates is in progress. This call charged nothing.")
      : refuse("lock_failed", "The dates could not be held. This call charged nothing.");
  }

  let bookingId: string | null = null;
  /** Set when the charge is sent: from then on an unforeseen fault is an unknown outcome too. */
  let onFault: (() => Promise<ToolResult>) | null = null;
  try {
    let avail: { available: boolean };
    if (deps.availability) {
      avail = await deps.availability(deps.db, offer.propertyId, stay.check_in, stay.check_out, undefined, lock.lockId, undefined, "muse");
    } else {
      // A general free/busy check alone misses host limits, buffers and stale feeds.
      const current = await deps.db.from("properties")
        .select("id, domain, host_id, max_guests, min_nights, max_nights, booking_window_months, timezone, buffer_nights_before, buffer_nights_after")
        .eq("id", offer.propertyId).eq("published", true).single();
      const p = current.data;
      if (current.error || !p || p.id !== offer.propertyId || !p.host_id || p.host_id !== property.host_id ||
          normDomain(p.domain) !== stay.domain) return refuse("property_unreadable", "Cannot verify the published property.");
      avail = await checkMuseCalendar(deps.db, p, stay.check_in, stay.check_out, stay.guests, { lockId: lock.lockId, now: now() });
    }
    if (!avail.available) return refuse("not_available", "The stay is no longer available. This call charged nothing.");

    // The guest POST has already claimed the preview across instances. Verify
    // and consume its request-local proof under the lock before reconciliation.
    const reviewer = deps.paymentReview ?? deps.pilot;
    let approved: number | undefined;
    if (deps.paymentReview) {
      approved = deps.paymentReview.consume("book", input.approval ?? "", quoteFacts(stay, offer, account.accountId, profile), now().getTime());
      if (approved === undefined || !Number.isSafeInteger(approved) || !(approved > now().getTime())) {
        return refuse("approval_required", "A current guest approval is required.");
      }
    }

    // Another token is another attempt: the same guest is not charged again for these nights while an
    // earlier payment of theirs could still go through or is not yet paid back.
    const open = await earlierPaymentOpen(deps, offer.propertyId, stay, guestEmail, attemptId, lock.lockId);
    if (open) return open;
    let deadline = parseDateTime(offer.validUntil);
    if (reviewer) {
      // Re-read the host and payment recipient under the lock. A retry of an
      // existing attempt already returned above and never consumes a second approval.
      const current = await signedStay(stay, deps);
      if ("content" in current) return current;
      const payee = await hostAccount(deps, offer.propertyId, mode);
      if ("content" in payee) return payee;
      const recipient = await (deps.networkProfile ?? readNodeNetworkProfile)(deps.db, offer.propertyId);
      const facts = quoteFacts(stay, offer, account.accountId, profile);
      if (!deps.paymentReview) approved = reviewer.consume("book", input.approval ?? "", facts, now().getTime());
      if (approved === undefined || !recipient || quoteFacts(stay, current, payee.accountId, recipient) !== facts) {
        return refuse("approval_required", "The stay, seller and terms require a current guest approval.");
      }
      deadline = Math.min(deadline, approved, parseDateTime(current.validUntil));
    }
    if (!(deadline > now().getTime())) {
      return refuse("offer_not_verified", "The signed offer expired before the payment. This call charged nothing.", { blocked_reason: "expired" });
    }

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
        await deps.db.from("bookings").update({ status: "cancelled", refund_outcome: neverCharged(now(), "stripe_not_called") })
          .eq("id", attemptId).eq("status", "pending").is("stripe_payment_intent_id", null);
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
    // The charge comes back with the answer, so its refunds are known before the booking is confirmed.
    piBody.append("expand[]", "latest_charge");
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
    // What this call has seen of the booking and its payment.
    const seenNow: JsonRecord = { id: bookingId, refund_outcome: null };
    /** The payment that Stripe has shown money on, and whether that is written down. */
    let paidId: string | null = null, kept = false, crossed = false;
    /**
     * Money that Stripe has shown is written on the booking before anything else is asked or answered: a later answer
     * can say that there is none, or not come. crossed: somebody else has written to the
     * booking since it was made, and it is still pending or could not be read.
     */
    const keepMoney = async (id: string): Promise<void> => {
      paidId = id;
      seenNow[MONEY] = true;
      for (let n = 0; n < LOOKS && !kept; n++) {
        const saved = await noteMoney(seenNow, id, account.accountId, deps);
        kept = saved === "saved";
        if (saved !== "changed") return;
        crossed = !(await readAgain(seenNow, deps)) || seenNow.status === "pending";
        if (seenNow.status !== "pending") {
          if (seenNow.status === "expired" || seenNow.status === "cancelled") {
            kept = (await rememberMoney(seenNow, id, account.accountId, deps)) === "saved";
          }
          return;
        }
      }
    };
    const unknownOutcome = async (...shown: Array<JsonRecord | null | undefined>) => {
      const paid = shown.find((s) => typeof s?.id === "string" && s.id.startsWith("pi_") && showsMoney(s));
      if (paid || paidId) await keepMoney(paidId ?? String(paid?.id));
      console.error(JSON.stringify({ event: "muse_payment_outcome_unknown", bookingId }));
      return refuse("payment_outcome_unknown",
        paidId
          ? "The payment went through, but it is not known yet whether the booking was confirmed. hemmabo_get_booking returns the outcome: confirmed, or ended with what is known of the refund."
          : "Stripe gave no clear answer, so it is not known yet whether the guest was charged. The booking is pending. hemmabo_get_booking returns the outcome.",
        { booking_id: bookingId, guest_token: guestToken, status: "pending", ...(paidId ? { payment_intent_id: paidId } : {}) });
    };
    // A payment embedded in an error may belong to a different attempt. It can only
    // be named in our reply or linked to this booking after its identity is checked.
    const belongs = (pi: JsonRecord, id: string) => isBookingsIntent(pi, {
      intentId: id, bookingId: attemptId, propertyId: offer.propertyId, livemode: mode === "live",
    });
    onFault = () => unknownOutcome();
    let answer: { resp: Response; read: Awaited<ReturnType<typeof readStripeBody>> } | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await sleep(700);
      if (!(deadline > now().getTime())) {
        // After a lost response the payment may already exist. Never retry
        // after expiry and never mark an ambiguous payment as uncharged.
        if (attempt > 0) return unknownOutcome();
        const ended = await sameVersion(deps.db.from("bookings")
          .update({ status: "cancelled", refund_outcome: neverCharged(now(), "stripe_not_called") })
          .eq("id", attemptId).eq("status", "pending").is("stripe_payment_intent_id", null), null)
          .select("id").maybeSingle();
        if (ended.error || !ended.data) return unknownOutcome();
        return refuse("offer_expired", "The offer expired before payment. Nothing was charged.", { blocked_reason: "expired" });
      }
      answer = null;
      try {
        const resp = await deps.fetch("https://api.stripe.com/v1/payment_intents", { ...request, signal: AbortSignal.timeout(8_000) });
        const read = await readStripeBody(resp);
        // Even a retryable error can carry a payment. Preserve that evidence before a retry
        // or a lookup can contradict it. An error is never enough to confirm the booking.
        const embedded = asRecord(asRecord(read.body.error)?.payment_intent);
        const evidence = [embedded, !resp.ok ? read.body : null].find((o) =>
          o && typeof o.id === "string" && o.id.startsWith("pi_") && showsMoney(o));
        if (evidence) return unknownOutcome(belongs(evidence, String(evidence.id)) ? evidence : null);
        // A string reference is not proof of absence. Neither is a bare 429
        // (which may be a lock timeout, see docs.stripe.com/rate-limits).
        const reference = asRecord(read.body.error)?.payment_intent;
        if (reference != null && !embedded) return unknownOutcome();
        if (resp.status === 429 && (reference != null || !resp.headers.get("Stripe-Rate-Limited-Reason"))) mayHaveCharged = true;
        // idempotency_error: the key was used before, so an earlier request may have charged.
        const unclear = resp.status >= 500 || resp.status === 409 || !read.parsed ||
          asRecord(read.body.error)?.type === "idempotency_error";
        if (unclear) mayHaveCharged = true;
        else answer = { resp, read };
        if (answer && resp.status !== 429) break;
      } catch {
        mayHaveCharged = true;
      }
    }
    // Stripe may have charged. The booking stays pending with its nights held: hemmabo_get_booking, a
    // repeated call and the ten-minute sweep find the intent by the booking id, then confirm or refund.
    /** Somebody else has written to the booking while Stripe was asked: it is read again, and Stripe too. This call's lock counts. */
    const asItStands = async () => {
      if (paidId) await keepMoney(paidId);
      return (await earlierAttempt(attemptId, stay, quoted, currencyIn, deps, { lockId: lock.lockId, money: !!paidId })) ?? unknownOutcome();
    };
    /** Ends the booking on Stripe's answer that nothing was taken. True when a newer record than this call's stands in the way. */
    const writtenSince = async (facts: JsonRecord = {}): Promise<boolean> => {
      const { data, error } = await sameVersion(deps.db.from("bookings").update({ status: "cancelled", ...facts }).eq("id", attemptId)
        .eq("status", "pending").is("stripe_payment_intent_id", null), null)
        .select("id").maybeSingle();
      if (error || data) return false;
      const standing: JsonRecord = { id: attemptId };
      return (await readAgain(standing, deps)) && (standing.status === "pending" || isConfirmed(standing));
    };
    // Keep an in-flight intent identifiable if the separate id column is subsequently lost.
    // "waiting" is not evidence that any money moved.
    const waiting = (id: string) => ({
      stripe_payment_intent_id: id,
      refund_outcome: outcomeRecord("waiting", now().getTime(), 0, { payment_intent_id: id, payment_account_id: account.accountId }),
    });
    if (!answer) return unknownOutcome();
    const piResp = answer.resp;
    const { body: piJson, raw: piRaw, parsed: piParsed } = answer.read;

    if (!piResp.ok) {
      // A declined card leaves an intent, named in the error: it is saved, so settling closes it.
      const named = asRecord(asRecord(piJson.error)?.payment_intent);
      const declined = typeof named?.id === "string" && named.id.startsWith("pi_") ? named.id : null;
      // After a try without an answer, an error proves nothing about that try: Stripe replays a stored
      // result, but errors before execution (400, 401, 403, 429) are not stored and are the second try's own
      // (docs.stripe.com/error-low-level). Only the intent itself, read now, shows that nothing was taken.
      const intent = declined && mayHaveCharged ? await readIntent(deps, account.accountId, declined) : named;
      if (declined && ((named?.metadata != null && !belongs(named, declined)) ||
          (intent && (mayHaveCharged || showsMoney(intent)) && !belongs(intent, declined)))) return unknownOutcome();
      if (intent && intent.id === declined && showsMoney(intent)) return unknownOutcome(intent);
      const unpaid = intent
        ? (mayHaveCharged ? shownUnpaid(intent, { intentId: String(declined), bookingId, propertyId: offer.propertyId, livemode: mode === "live" })
          // Stripe's error is itself the answer to the only request that was made.
          : UNPAID_INTENT.has(String(intent.status)) && !saysTaken(intent))
        : !mayHaveCharged;
      if (!unpaid) {
        if (declined) await sameVersion(deps.db.from("bookings").update(waiting(declined)).eq("id", bookingId)
          .eq("status", "pending").is("stripe_payment_intent_id", null), null);
        return unknownOutcome();
      }
      const refused = piResp.status === 400 && asRecord(piJson.error)?.type === "invalid_request_error" &&
        asRecord(piJson.error)?.payment_intent == null ? "stripe_invalid_request"
        : piResp.status === 429 && !mayHaveCharged && piResp.headers.get("Stripe-Rate-Limited-Reason")
        ? "stripe_rate_limited" : "stripe_refused";
      if (await writtenSince(declined ? waiting(declined) : { refund_outcome: neverCharged(now(), refused) })) return asItStands();
      const binding = classifySptRedemptionError(piJson) === "binding_mismatch";
      return refuse(binding ? "payment_token_wrong_seller" : "payment_failed",
        binding
          ? "The payment token was minted for another Stripe profile than the host's. Nothing was charged and the booking was not made."
          : "Stripe did not take the payment. The booking was not made.",
        { stripe_error: stripeErrorMessage(piJson, piRaw, piResp, piParsed), ...(binding ? { network_business_profile: profile } : {}) });
    }

    const pi = asRecord(piJson) ?? {};
    const piId = typeof pi.id === "string" && pi.id.startsWith("pi_") ? pi.id : null;
    const outcome = classifyPaymentIntentOutcome(pi.status);
    // No intent id, or a status this code does not know: unknown, never "not paid".
    if (!piId) return unknownOutcome();
    // A private page may report processing only for this exact test payment.
    // Never attach an unrelated intent to a pending booking, even on HTTP 200.
    if (deps.paymentReview) {
      if (!belongs(pi, piId) || !/^pi_[a-zA-Z0-9]+$/.test(piId) || pi.object !== "payment_intent") return unknownOutcome();
      if (pi.status === "processing" && (pi.amount !== amountMinor || pi.currency !== currency ||
          pi.amount_received !== 0 || pi.latest_charge !== null || pi.application_fee_amount !== null ||
          pi.transfer_data !== null || pi.on_behalf_of !== null)) return unknownOutcome(pi);
    }
    if (showsMoney(pi)) {
      await keepMoney(piId);
      if (!kept || crossed) return asItStands();
    } else if (outcome === "in_flight" || pi.status === "requires_action" ||
        !shownUnpaid(pi, { intentId: piId, bookingId, propertyId: offer.propertyId, livemode: mode === "live" })) {
      const saved = await insist(deps, () => saveOutcome(seenNow, waiting(piId).refund_outcome, ["pending"], deps, { stripe_payment_intent_id: piId }));
      if (saved === "failed") return unknownOutcome();
      if (saved === "changed") return asItStands();
    }

    if (outcome === "in_flight" || pi.status === "requires_action") {
      if (showsMoney(pi)) return unknownOutcome(pi);
      // The booking can have ended while Stripe was asked: the guest is given a step only for a live one.
      if ((await holdNow({ id: bookingId }, deps)) !== "live") return asItStands();
      return result({
        booking_id: bookingId,
        guest_token: guestToken,
        status: "pending",
        payment_status: pi.status,
        next_action: pi.status === "requires_action" ? (pi.next_action ?? null) : null,
        seller: { name: property.name ?? offer.propertyName, domain: offer.domain },
      });
    }
    if (outcome !== "succeeded" && !shownUnpaid(pi, { intentId: piId, bookingId, propertyId: offer.propertyId, livemode: mode === "live" })) return unknownOutcome(pi);
    if (outcome !== "succeeded") {
      if (await writtenSince(waiting(piId))) return asItStands();
      return refuse("payment_failed", "Stripe did not take the payment. The booking was not made.", { payment_status: pi.status ?? null });
    }

    // Stripe says paid: the right amount and currency, for this booking, all of it the host's.
    const settleRow: JsonRecord = {
      id: bookingId, property_id: offer.propertyId, status: "cancelled", source: MUSE_BOOKING_SOURCE, created_at: now().toISOString(),
      total_price: offer.total, currency: offer.currency, payment_route: null, refund_outcome: seenNow.refund_outcome, stripe_payment_intent_id: piId,
    };
    const expected = expectedPayment(settleRow, piId, mode);
    let problem = paymentProblem(pi, expected);
    if (problem) {
      const read = await readIntent(deps, account.accountId, piId);
      problem = read ? paymentProblem(read, expected) : "incomplete";
    }
    if (UNDECIDED_PAYMENT.has(problem)) return unknownOutcome(pi);
    if (problem) console.error(JSON.stringify({ event: "muse_payment_mismatch", bookingId, piId, problem }));

    // Paid: confirm (the database re-checks availability under the lock in the same write). Without a
    // yes the booking is ended first; a repeated call or the sweep may have confirmed it meanwhile.
    let back: RefundFacts | undefined;
    if (!problem) {
      // A refund can have been made since Stripe gave its answer, which can also be the stored answer to an earlier try.
      const refunds = await readRefunds(deps, account.accountId, piId);
      if (refunds) back = refundsNow(pi, refunds, asRecord(seenNow.refund_outcome));
      if (crossed || !back || !WHOLE.has(back.state)) return asItStands();
    }
    const mine = asRecord(seenNow.refund_outcome);
    const wrote = problem ? null : await confirmPaid(deps, { id: bookingId, propertyId: offer.propertyId }, piId, account.accountId, mine, { back });
    if (wrote === "changed" || wrote === "no") {
      // Stripe's answer can be older than what somebody else has written since, for example a refund. That two looked
      // at once is no reason to end the booking or to pay back: the booking and Stripe are read again.
      const { data, error } = await deps.db.from("bookings").select("status, refund_outcome").eq("id", bookingId).maybeSingle();
      if (error) return unknownOutcome();
      const standing = asRecord(data);
      if (standing?.status === "pending" && asRecord(standing.refund_outcome)?.rev !== mine?.rev) return asItStands();
    }
    // The payment is wrong, or the dates are taken: ended whatever has been written. Otherwise only if nothing has.
    const state: PaidState = wrote === "yes" ? "confirmed" : await endUnconfirmed(deps, bookingId, piId, problem || wrote === "taken" ? undefined : mine);
    if (state === "unknown") {
      await keepMoney(piId);
      console.error(JSON.stringify({ event: "muse_paid_state_unknown", bookingId, piId }));
      return refuse("payment_outcome_unknown",
        "The payment went through, but it is not known yet whether the booking was confirmed. hemmabo_get_booking returns the outcome: confirmed, or ended with the payment refunded in full.",
        { booking_id: bookingId, guest_token: guestToken, status: "pending", payment_intent_id: piId });
    }
    if (state === "ended") {
      console.error(JSON.stringify({ event: "muse_paid_not_confirmed", bookingId, piId }));
      // Paid without a booking: paid back now, in full, on the host's account. What Stripe has not
      // completed is followed by the sweep.
      settleRow[MONEY] = true;
      // What others have written of the payment meanwhile is known here too.
      const standing: JsonRecord = { id: bookingId };
      if (await readAgain(standing, deps)) settleRow.refund_outcome = standing.refund_outcome;
      await settleLatePayment(settleRow, deps, "guest");
      const refund = lastLookView(settleRow) ?? { refunded_in_full: false, refund_status: "refund_pending" };
      return refuse("paid_not_confirmed",
        refund.refund_status === "refunded"
          ? "The payment went through but the booking could not be confirmed. The full amount has been refunded to the guest on the host's Stripe account."
          : refund.refund_status === "refund_pending"
          ? "The payment went through but the booking could not be confirmed. The refund of the full amount on the host's Stripe account is not complete yet. hemmabo_get_booking returns its status."
          : refund.refund_status === "refund_needs_follow_up"
          ? "The payment went through but the booking could not be confirmed, and the refund has not gone through. It is marked for follow-up by a person. hemmabo_get_booking returns its status."
          : "The payment went through but the booking could not be confirmed, and what becomes of the payment is not known yet. It is read again until it is. hemmabo_get_booking returns the outcome.",
        { booking_id: bookingId, guest_token: guestToken, payment_intent_id: piId, refund_status: refund.refund_status });
    }

    const { view: refunded } = await confirmedNow(deps, bookingId, offer.propertyId);
    // It can have been cancelled since: the answer is what the database holds now.
    const standing: JsonRecord = { id: bookingId };
    const readable = await readAgain(standing, deps);
    if (!readable) {
      return refuse("booking_state_unknown",
        "The payment went through and the booking was made, but its status could not be read just now. hemmabo_get_booking returns it.",
        { booking_id: bookingId, guest_token: guestToken, payment_intent_id: piId });
    }
    if (!isConfirmed(standing)) {
      const read = await bookingView(standing, deps);
      if ("refused" in read) return read.refused;
      return refuse("booking_ended",
        "The payment went through and the booking was confirmed, and then it was cancelled. It holds no dates now. hemmabo_get_booking returns its status and what is known of the refund.",
        { status: read.view.status, booking_id: bookingId, guest_token: guestToken, payment_intent_id: piId, ...(read.view.payment ? { payment: read.view.payment } : {}) });
    }

    return result({
      booking_id: bookingId,
      guest_token: guestToken,
      status: "confirmed",
      ...(refunded ? { message: refundMessage(refunded) } : {}),
      stay: { check_in: stay.check_in, check_out: stay.check_out, guests: stay.guests },
      total: offer.total,
      currency: offer.currency,
      seller: reviewer ? { name: reviewer.seller.label, role: "seller_and_merchant_of_record" }
        : { name: property.name ?? offer.propertyName, domain: offer.domain, role: "seller_and_merchant_of_record" },
      payment: { paid_to: "host_stripe_account", payment_intent_id: piId, platform_fee: 0, ...refunded },
      cancellation: { refund_schedule: offer.refundSchedule },
    });
  } catch (fault) {
    if (!onFault) throw fault;
    console.error(JSON.stringify({ event: "muse_booking_fault_after_charge", bookingId }));
    return await onFault();
  } finally {
    await release(deps.db, lock.lockId);
  }
}

// ── A payment without a confirmed booking ────────────────────────────────────

/** Those that can still turn into a charge; cancelled so a late payment cannot happen. */
const CANCELLABLE_INTENT = new Set([...UNPAID_INTENT].filter((s) => s !== "canceled"));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A run that started a refund and stopped is taken over after this. */
const REFUND_CLAIM_MS = 2 * MINUTE;
/** A payment that cannot be settled for this long is shown to a person. */
const STUCK_AFTER_MS = DAY;
/** A refund can fail after it succeeded, up to 30 days later (docs.stripe.com/refunds). After this it counts as settled. */
const REFUND_WATCH_MS = 35 * DAY;

/** A refund still on its way after this is shown to a person, and still read. Our limit, not one of Stripe's. */
const REFUND_PENDING_LIMIT_MS = 10 * DAY;
/** A confirmed payment is read again after this, for a refund made in the same moment. */
const CONFIRMED_CHECK_MS = 10 * MINUTE;
/** From this long after departure a confirmed payment is read monthly instead of daily. */
const CONFIRMED_DAILY_MS = 35 * DAY;
/** How long the time of a payment is looked for before a booking that could not be shown to be paid in time is paid back. */
const CONFIRMING_LIMIT_MS = HOUR;
/** Stripe's events reach 30 days back. After this, a payment can no longer be shown to be in time. */
const EVENTS_REACH_MS = 29 * DAY;
/** A cancellation the node has under way is left alone this long. */
const NODE_CLAIM_MS = 15 * MINUTE;

/**
 * When a confirmed payment without refunds is read next. The host can refund a card payment at Stripe
 * however long ago it was made (docs.stripe.com/refunds), so there is no last time: the wait grows with the
 * booking's age, to a day, and to a month when the stay is long over.
 */
function confirmedWait(confirmedAtMs: number, checkOut: unknown, nowMs: number): number {
  const over = nowMs - Date.parse(String(checkOut));
  if (over > CONFIRMED_DAILY_MS) return 30 * DAY;
  return Math.min(DAY, Math.max(CONFIRMED_CHECK_MS, nowMs - confirmedAtMs || 0));
}

/** One version of bookings.refund_outcome. wait null: settled, and never read again. */
function outcomeRecord(action: string, atMs: number, wait: number | null, facts: JsonRecord = {}, attention = false, settled = wait === null): JsonRecord {
  return {
    kind: "muse_late_payment", action, ...facts, settled, needs_attention: attention,
    next_check_at: wait === null ? null : new Date(atMs + wait).toISOString(), rev: randomUUID(), at: new Date(atMs).toISOString(),
  };
}

/** The outcome of an attempt that Stripe never charged. */
const neverCharged = (at: Date, reason: string) => outcomeRecord("none", at.getTime(), null, { reason });

/**
 * What is known of a payment and its refunds, whatever a later look finds or does not find. Every version replaces
 * the one before, so each carries these on: a look that names a newer value says so, and one that does not, because
 * the answer was missing or was about something else, forgets nothing.
 */
const KEPT = ["payment_intent_id", "payment_account_id", "received_minor", "currency", "attempt", "refused_attempt", "asked_at", "refunded_minor", "pending_minor", "refunds", "refund_id", "refunded_at", "confirmed_at", "money_seen_at", "cancel_verified_id", "reconciled_from"];
const knownOf = (o: JsonRecord | null): JsonRecord =>
  o?.kind === "muse_late_payment" ? Object.fromEntries(KEPT.filter((k) => o[k] !== undefined).map((k) => [k, o[k]])) : {};

/** Set beside the row in memory when a look, or Stripe's event, has shown money. The next record carries it. */
const MONEY = "money_seen";
/** Records that are only written about a payment that was made. */
const MONEY_ACTIONS = new Set([...REFUND_FOUND, "refunding", "refund_refused", "confirming", "confirmed", "confirmed_checked", "payment_differs"]);

/**
 * Has money ever been seen on this booking's payment? One question in one place, asked before a payment is closed
 * as never made (saveOutcome) and before the guest is charged again (mayChargeAgain). It only ever goes from no to yes.
 */
function moneySeen(row: JsonRecord): boolean {
  if (row[MONEY] === true) return true;
  const o = asRecord(row.refund_outcome);
  if (!o || o.kind !== "muse_late_payment") return false;
  return typeof o.money_seen_at === "string" || MONEY_ACTIONS.has(String(o.action)) || typeof o.asked_at === "string" || seenRefunds(o).length > 0 ||
    [o.received_minor, o.refunded_minor, o.pending_minor, o.attempt].some((v) => Number(v) > 0);
}

/** The records that say that nothing was charged and nothing can be. */
const NEVER_PAID = new Set(["none", "intent_cancelled"]);

type Saved = "saved" | "changed" | "failed";
/**
 * Writes the next version, if the booking is still in one of these states and nobody has written since.
 * "changed": somebody has, and theirs stands. "failed": the database gave no yes, so the caller says so.
 */
async function saveOutcome(row: JsonRecord, found: JsonRecord, states: string[], deps: MuseBookingDeps, also: JsonRecord = {}): Promise<Saved> {
  const known = knownOf(asRecord(row.refund_outcome));
  const seen = moneySeen(row);
  const next: JsonRecord = { ...known, ...found, ...(seen ? { money_seen_at: known.money_seen_at ?? found.at } : {}) };
  // Whatever led here: a payment on which money was seen is never closed as one that was not made.
  if (seen && NEVER_PAID.has(String(next.action))) {
    Object.assign(next, { action: "unknown", reason: "money_seen_before", settled: false, needs_attention: true, next_check_at: new Date(Date.parse(String(found.at)) + HOUR).toISOString() });
  }
  if ((row.status === "expired" || row.status === "cancelled") && row.payment_route == null) {
    // Recompute on every version. A stale plan cannot survive an unreadable interval.
    const followUp = refundFollowUp(next);
    if (followUp) next.follow_up = followUp;
    else delete next.follow_up;
  }
  const saved = await writeOutcome(row, next, states, deps, also);
  if (saved === "saved") Object.assign(row, also, { refund_outcome: next });
  row[LOOK] = { record: next, saved } satisfies Look;
  return saved;
}

/**
 * A host's work item, on the booking itself. It is not a payment instruction.
 * Only verified successes reduce what is owed. Partial pending refunds and
 * requests for customer details take priority over any replacement.
 */
export function refundFollowUp(o: JsonRecord) {
  const verify = { step: "verify_payment", outstanding_minor: null };
  if (o.kind !== "muse_late_payment" || o.unread_since != null || o.action === "unknown") return verify;
  if (!["refund_incomplete", "refund_pending", "refund_requires_action", "refunded"].includes(String(o.action))) return null;
  if (typeof o.received_minor !== "number" || !Number.isSafeInteger(o.received_minor) || o.received_minor <= 0 ||
      typeof o.currency !== "string" || !/^[a-z]{3}$/i.test(o.currency) || !Array.isArray(o.refunds) || !o.refunds.length) return verify;
  let returned = 0, pending = 0, action = 0;
  const seen = new Set<string>();
  for (const raw of o.refunds) {
    const r = asRecord(raw);
    if (!r || typeof r.id !== "string" || !r.id || seen.has(r.id) || typeof r.amount !== "number" ||
        !Number.isSafeInteger(r.amount) || r.amount <= 0 || r.amount > o.received_minor) return verify;
    seen.add(r.id);
    if (r.status === "succeeded") returned += r.amount;
    else if (r.status === "pending") pending += r.amount;
    else if (r.status === "requires_action") action += r.amount;
    else if (r.status !== "failed" && r.status !== "canceled") return verify;
  }
  if (returned !== o.refunded_minor || action + pending !== o.pending_minor || returned + pending + action > o.received_minor) return verify;
  const outstanding = o.received_minor - returned;
  if (!outstanding) return o.action === "refunded" && !o.needs_attention ? null : verify;
  if (o.action === "refunded") return verify;
  return { step: action ? "customer_action" : pending ? "track_existing" : "host_review",
    outstanding_minor: outstanding, pending_minor: pending, requires_action_minor: action, currency: o.currency };
}

/** What the last look found, kept beside the row in memory: a look that could not be stored is still the last one. */
const LOOK = "last_look";
type Look = { record: JsonRecord; saved: Saved };
const lookOf = (row: JsonRecord): Look | null => (row[LOOK] as Look | undefined) ?? null;

/** What must not be lost is tried three times: the first word of money is known nowhere else until it is written down. */
async function insist(deps: MuseBookingDeps, write: () => Promise<Saved>): Promise<Saved> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  for (let n = 1; ; n++) {
    const saved = await write();
    if (saved !== "failed" || n === 3) return saved;
    await sleep(200 * n);
  }
}

/** `also`: columns of the booking written in the same statement. */
async function writeOutcome(row: JsonRecord, next: JsonRecord, states: string[], deps: MuseBookingDeps, also: JsonRecord = {}): Promise<Saved> {
  // Said before the write: a mark that cannot be stored is still in the log.
  if (next.needs_attention) console.error(JSON.stringify({ event: "muse_payment_needs_attention", bookingId: row.id, action: next.action, reason: next.reason ?? null }));
  const rev = asRecord(row.refund_outcome)?.rev;
  let write = deps.db.from("bookings").update({ ...also, refund_outcome: next }).eq("id", String(row.id)).eq("source", MUSE_BOOKING_SOURCE).in("status", states);
  if (!states.includes("confirmed")) write = write.is("payment_route", null);
  if (also.stripe_payment_intent_id) write = write.is("stripe_payment_intent_id", null);
  else if (NEVER_PAID.has(String(next.action)) || typeof next.money_seen_at === "string") {
    write = typeof row.stripe_payment_intent_id === "string"
      ? write.eq("stripe_payment_intent_id", row.stripe_payment_intent_id) : write.is("stripe_payment_intent_id", null);
  }
  const { data, error } = await (typeof rev === "string" ? write.eq("refund_outcome->>rev", rev) : write.is("refund_outcome->>rev", null))
    .select("id").maybeSingle();
  if (error) {
    // The write can have been made and only its answer lost: every version has its own rev.
    const { data: now, error: unread } = await deps.db.from("bookings").select("refund_outcome").eq("id", String(row.id)).maybeSingle();
    if (!unread && asRecord(asRecord(now)?.refund_outcome)?.rev === next.rev) return "saved";
    console.error(JSON.stringify({ event: "muse_outcome_not_recorded", bookingId: row.id, action: next.action }));
    return "failed";
  }
  return data ? "saved" : "changed";
}

/** The guest's view of a refund, from refund_outcome; null when there is none to speak of. */
function refundView(outcome: unknown): JsonRecord | null {
  const o = asRecord(outcome);
  switch (o?.action) {
    // The last look did not verify it: it can have failed since it was recorded.
    case "refunded": return o.needs_attention === true || o.unread_since !== undefined ? { refunded_in_full: false, refund_status: "unknown" } : { refunded_in_full: true, refund_status: "refunded" };
    case "refunding":
    case "refund_pending": return { refunded_in_full: false, refund_status: o.needs_attention === true && o.reason !== "refund_reopened" ? "refund_needs_follow_up" : "refund_pending" };
    // Paid, and not decided yet: the booking or the money.
    case "confirming": return { refunded_in_full: false, refund_status: "being_settled" };
    case "confirmed_refunded": return o.unread_since !== undefined ? { refunded_in_full: false, refund_status: "unknown", refund_state: "unknown" } : {
      refunded_in_full: o.refund_state === "refunded", paid_in_full: false, refund_status: "refund_needs_follow_up", refund_state: o.refund_state,
      refunded_minor: o.refunded_minor ?? null, pending_minor: o.pending_minor ?? null,
    };
    case "confirmed":
    case "confirmed_checked": return o.unread_since === undefined ? null : { refunded_in_full: false, refund_status: "unknown", refund_state: "unknown" };
    case "refund_refused":
    case "refund_requires_action":
    case "refund_incomplete": return { refunded_in_full: false, refund_status: "refund_needs_follow_up" };
    case "unknown": return { refunded_in_full: false, refund_status: "unknown" };
    case "payment_differs": return { refunded_in_full: false, refund_status: "payment_needs_follow_up" };
    default: return null;
  }
}

/** The guest's view of the last look. What was meant to be done and could not be stored has not been done. */
function lastLookView(row: JsonRecord): JsonRecord | null {
  const look = lookOf(row);
  if (!look) return refundView(row.refund_outcome);
  return refundView(look.saved === "failed" && look.record.action === "refunding" ? { action: "confirming" } : look.record);
}

/** The same in words, for a booking that stands, or whose payment is not decided or could not be read. */
function refundMessage(view: JsonRecord): string {
  switch (view.refund_state) {
    case "refunded": return "The payment for this booking has been refunded in full on the host's Stripe account. The dates are still booked in the host's calendar, but the stay is not paid. The host decides what happens to the booking.";
    case "partly_refunded": return "Part of the payment for this booking has been refunded on the host's Stripe account. The booking stands.";
    case "refund_pending": return "A refund of this booking's payment is on its way on the host's Stripe account and is not complete. The host decides what happens to the booking.";
    case "refund_requires_action": return "A refund of this booking's payment on the host's Stripe account waits for a step by the guest. The host decides what happens to the booking.";
    case "unknown": return "The booking is confirmed. Whether its payment has been refunded could not be read at Stripe just now. It is read again.";
  }
  switch (view.refund_status) {
    case "payment_needs_follow_up": return "The booking is confirmed, but its payment at Stripe is not the one the booking says. A person looks at it.";
    case "unknown": return "What has become of the payment for this booking could not be read at Stripe just now: whether it went through, and whether it has been paid back in full. It is read again. hemmabo_get_booking returns the outcome.";
    default: return "The payment went through. It is being checked whether the booking can still be made. Otherwise the full amount is refunded. hemmabo_get_booking returns the outcome.";
  }
}

type RefundAnswer = { refund: JsonRecord } | { refused: string } | { unknown: string };

/**
 * Asks Stripe to pay the whole intent back on the host's own account (Stripe-Account). A created refund
 * is returned as Stripe describes it: HTTP 200 says it exists, its status says whether the money moved.
 * The same attempt is the same idempotency key; a new attempt is made only after Stripe refused one,
 * and Stripe never pays back more than was charged. Never throws.
 */
async function requestRefund(deps: MuseBookingDeps, accountId: string, piId: string, bookingId: string, attempt: number): Promise<RefundAnswer> {
  const body = new URLSearchParams();
  body.append("payment_intent", piId);
  body.append("metadata[reason]", "muse_payment_without_confirmed_booking");
  body.append("metadata[booking_id]", bookingId);
  try {
    const resp = await deps.fetch("https://api.stripe.com/v1/refunds", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${deps.stripeKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Stripe-Account": accountId,
        "Idempotency-Key": `muse_unconfirmed_refund_${piId}${attempt > 1 ? `_${attempt}` : ""}`,
      },
      body: body.toString(),
      signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS),
    });
    const json = asRecord(await resp.json().catch(() => null));
    if (resp.ok) return json ? { refund: json } : { unknown: "unreadable_answer" };
    const err = asRecord(json?.error);
    const code = typeof err?.code === "string" ? err.code : `HTTP ${resp.status}`;
    // Not a decision about this refund: the same attempt is asked again.
    if (resp.status >= 500 || [401, 403, 409, 429].includes(resp.status) || err?.type === "idempotency_error") return { unknown: code };
    return { refused: code };
  } catch (e) {
    return { unknown: e instanceof Error ? e.name : "network" };
  }
}

export type LatePaymentAction = "confirmed" | "refunded" | "refund_pending" | "needs_attention" | "intent_cancelled" | "none" | "left"
  /** The database did not store the result. The check answers with an error, and the next one does it again. */
  | "failed";

/** The payment behind an event from Stripe could not be read or decided now: the event must come again. */
class UnreadError extends Error {
  constructor(reason: string) { super(`the payment of a Stripe event is not settled: ${reason}`); }
}

/** What a new charge must read at Stripe again, also before its time. The others wait for a run already under way. */
const READ_AGAIN = new Set(["refund_pending", "refunded", "refund_requires_action", "refund_incomplete", "unknown", "confirming"]);

/** hemmabo-smart-stays cancel-booking keeps its own record in the same column. */
const nodeRecord = (o: JsonRecord | null): boolean => !!o && o.kind === undefined && "running" in o;
/** Nothing is known of the payment yet: no record, the sweep's note that it has looked, or the node's. */
const undecided = (o: JsonRecord | null): boolean => !o || o.action === "waiting" || nodeRecord(o);

/** The node is cancelling this booking now. */
const nodeRunning = (o: JsonRecord | null, nowMs: number): boolean =>
  nodeRecord(o) && o!.running === true && nowMs - Date.parse(String(o!.started_at)) < NODE_CLAIM_MS;

/**
 * An expired booking whose payment was made inside its hold and read too late: is it booked after all?
 * The payment must be this booking's, whole and unrefunded, and Stripe must show when it succeeded. The
 * dates have been free since the hold ended, so they are locked, the calendar is read again and the database
 * checks it once more in the write that confirms. "no": pay it back. "later": not shown yet. Nothing is held meanwhile,
 * and after an hour the answer is no.
 */
async function confirmLate(
  row: JsonRecord, pi: JsonRecord, expected: ExpectedPayment, accountId: string, deps: MuseBookingDeps, nowMs: number, since: string, lockId?: string, hint?: SuccessHint,
): Promise<"confirmed" | "already" | "later" | "no"> {
  const held = Date.parse(String(row.expires_at));
  if (paymentProblem(pi, expected) || !Number.isFinite(held) || nowMs - held > EVENTS_REACH_MS) return "no";
  const [from, to] = [String(row.check_in_date), String(row.check_out_date)];
  if (!ISO_DATE.test(from) || from < new Date(nowMs).toISOString().slice(0, 10)) return "no";
  const later = nowMs - Date.parse(since) >= CONFIRMING_LIMIT_MS ? "no" : "later";
  const at = await succeededAt(row, deps, accountId, expected, hint);
  if (at === null) return later;
  // The event has whole seconds: the payment is in time when the whole of its second is.
  if ((at + 1) * 1000 > held) return "no";
  const id = String(row.id), propertyId = String(row.property_id);
  const calendar = async (lockId: string): Promise<"free" | "taken" | "unknown"> => {
    try {
      const r = await (deps.availability ?? checkAvailability)(deps.db, propertyId, from, to, id, lockId, undefined, "muse");
      // A checkout in progress or a failed read decides nothing (lib/availability.ts).
      return r.available ? "free" : /temporarily locked|check failed/i.test(r.reason ?? "") ? "unknown" : "taken";
    } catch {
      return "unknown";
    }
  };
  const done = await underLock(row, expected.intentId, deps, lockId, async (held): Promise<"confirmed" | "already" | "later" | "no"> => {
    const dates = await calendar(held);
    if (dates !== "free") return dates === "taken" ? "no" : later;
    const wrote = await confirmPaid(deps, { id, propertyId }, expected.intentId, accountId, asRecord(row.refund_outcome), { lockId: held, late: true });
    if (wrote === "yes") return "confirmed";
    if ((await paidState(deps, id, expected.intentId)) === "confirmed") return "already";
    return wrote === "taken" && (await calendar(held)) === "taken" ? "no" : later;
  });
  return done === "busy" ? later : done;
}

/**
 * A Muse booking that is no longer pending and was never confirmed (expired after the hold, or
 * cancelled after a failed payment): read its payment on the host's account and bring it to an end.
 * Succeeded inside the hold of an expired booking, and the dates are still free: booked (confirmLate).
 * Succeeded otherwise: refunded in full. Still able to charge: cancelled at Stripe. Failed or cancelled:
 * nothing is owed.
 *
 * bookings.refund_outcome holds where it stands. Every write names the version it read (rev) and a
 * booking that is still ended and unpaid, so of two runs one acts and a booking confirmed meanwhile is
 * never refunded. It is written before a refund is asked for, and Stripe's refunds are read before
 * each request, so a run that stops halfway is continued and never repeated. It is settled only when
 * nothing more can happen; until then next_check_at says when it is read again, and needs_attention
 * marks what a person has to look at. A payment someone else refunded in part, a refund that failed,
 * and a payment that is not this booking's are never touched: they are marked.
 *
 * `why`: "guest" asks now, so a refund on its way or made is read before its time: what the guest is told is
 * what Stripe says now. "charge": the same guest is about to be charged again, so everything recorded is read
 * again, a settled refund too: it can have failed since. "event": Stripe has said that something happened, so
 * nothing recorded is taken as the last word. It then throws UnreadError, after it has recorded what it can,
 * when the payment could not be read or decided: Stripe sends the event again.
 */
export async function settleLatePayment(row: JsonRecord, deps: MuseBookingDeps, why: "due" | "guest" | "charge" | "event" = "due", lockId?: string, hint?: SuccessHint): Promise<LatePaymentAction> {
  if (row.source !== MUSE_BOOKING_SOURCE) return "left";
  if (row.status !== "expired" && row.status !== "cancelled") return "left";
  if (row.payment_route != null) return "left";
  const nowMs = (deps.now ?? (() => new Date()))().getTime();
  const noted = asRecord(row.refund_outcome);
  if (nodeRunning(noted, nowMs)) return "left";
  const before = undecided(noted) ? null : noted;
  // A new charge rechecks previous negative answers as well as previous refunds.
  const lastWord = NEVER_PAID.has(String(before?.action)) && !moneySeen(row) && why !== "charge";
  if (before?.settled === true && why !== "event" && (lastWord || !(before.action === "refunded" || NEVER_PAID.has(String(before.action))))) return "left";
  const early = typeof before?.next_check_at === "string" && Date.parse(before.next_check_at) > nowMs;
  if (early && !(why === "guest" && (before?.action === "refund_pending" || before?.action === "refunded")) && !((why === "charge" || why === "event") && READ_AGAIN.has(String(before?.action)))) return "left";
  const mode = keyMode(deps.stripeKey);
  if (!mode) return "left";
  const bookingId = String(row.id);
  // When the refund was first asked for or seen: one that is not complete by its limit is shown to a person.
  const askedAt = typeof before?.asked_at === "string" ? before.asked_at : new Date(nowMs).toISOString();
  const refundAge = nowMs - Date.parse(askedAt);

  let failed = false;
  /** Writes where the payment stands, if nobody else has since. wait null: settled. */
  const save = async (action: string, wait: number | null, facts: JsonRecord = {}, attention = false, settled = wait === null): Promise<boolean> => {
    const saved = await saveOutcome(row, outcomeRecord(action, nowMs, wait, facts, attention, settled), ["expired", "cancelled"], deps);
    failed ||= saved === "failed";
    return saved === "saved";
  };
  /** The answer after a write: what was stored, or that it was not. */
  const answer = (saved: boolean, action: LatePaymentAction): LatePaymentAction => (saved ? action : failed ? "failed" : "left");
  /** Not known now. Read again by the next run; after a day a person is shown it, and it is still read. */
  const unknown = async (reason: string, facts: JsonRecord = {}): Promise<LatePaymentAction> => {
    const done = await noteUnknown(reason, facts);
    // A payment under way is an answer, not a fault: its next event says how it ended.
    if (why === "event" && reason !== "intent_in_progress") throw new UnreadError(reason);
    return done;
  };
  const noteUnknown = async (reason: string, facts: JsonRecord): Promise<LatePaymentAction> => {
    if (before && before.action !== "unknown") {
      // What is known stays. It is marked when it has been unreadable for a day, or its refund is over its limit.
      const { rev: _rev, at: _at, settled: _s, needs_attention, next_check_at: _c, kind: _k, action, ...known } = before;
      const since = typeof before.unread_since === "string" ? before.unread_since : new Date(nowMs).toISOString();
      const limit = action === "refund_pending" ? REFUND_PENDING_LIMIT_MS : action === "refunding" ? STUCK_AFTER_MS : Infinity;
      const stuck = needs_attention === true || nowMs - Date.parse(since) >= STUCK_AFTER_MS || refundAge >= limit;
      const saved = await save(String(action), stuck ? HOUR : 0, { ...known, unread_since: since, ...(stuck ? { reason } : {}) }, stuck);
      return saved && !stuck ? "left" : answer(saved, "needs_attention");
    }
    if (!before && nowMs - Date.parse(String(row.created_at)) < STUCK_AFTER_MS) {
      // Too early for a person. That money was seen is written down at once; the sweep writes it itself.
      if (moneySeen(row) && noted?.money_seen_at === undefined && !nodeRecord(noted)) await save("waiting", 0, { reason, ...facts });
      return failed ? "failed" : "left";
    }
    // Old and unread once can be one lost answer after an outage; twice in a row is a person's to see.
    const again = before?.action === "unknown";
    const saved = await save("unknown", again ? HOUR : 0, { reason, ...facts }, again);
    return saved && !again ? "left" : answer(saved, "needs_attention");
  };

  const account = await hostAccount(deps, String(row.property_id), mode, false);
  if ("content" in account) return unknown("host_account_unreadable");
  if (noted?.payment_account_id != null && noted.payment_account_id !== account.accountId) return unknown("host_account_changed");
  /** Only a fully corroborated negative can release the guest's next payment. */
  const close = async (action: "none" | "intent_cancelled", facts: JsonRecord, cancelledHere = false): Promise<LatePaymentAction> => {
    if (moneySeen(row)) return unknown("money_seen_before", facts);
    const id = typeof facts.payment_intent_id === "string" ? facts.payment_intent_id : null;
    const check = await verifyUnpaid(row, deps, account.accountId, mode, id, cancelledHere);
    if (check === "clear" && id) return answer(await save(action, null, { ...facts, cancel_verified_id: id }), action);
    if (check === "unclear" && !id) {
      // A lost request and a lost reply look identical. Never turn silence into
      // permission to charge again. Continue recovery and surface the unresolved case.
      return answer(await save("unknown", HOUR, facts, true), "needs_attention");
    }
    if (check === "unclear") return unknown("unpaid_unverified", facts);
    if (why === "event") throw new UnreadError("unpaid_unverified");
    return check === "failed" ? "failed" : "left";
  };
  const intent = await intentOf(row, deps, account.accountId);
  if (!intent.known) return unknown("intent_unreadable");
  const piId = intent.id;
  if (!piId) {
    if (nowMs - Date.parse(String(row.created_at)) < NO_INTENT_AFTER_MS) return "left";
    // Look twice before escalating a missing payment. Neither list authorizes a retry.
    const first = typeof noted?.no_intent_at === "string" ? noted.no_intent_at : new Date(nowMs).toISOString();
    if (nowMs - Date.parse(first) < NO_INTENT_AGAIN_MS) {
      return answer(await save("waiting", 0, { reason: "no_payment_intent_yet", no_intent_at: first }), "left");
    }
    return close("none", { reason: "no_payment_intent", no_intent_at: first });
  }
  const named = { payment_intent_id: piId, payment_account_id: account.accountId };
  const pi = await readIntent(deps, account.accountId, piId);
  if (!pi) return unknown("intent_unreadable", named);
  /**
   * Any answer about this payment that shows money is written down before the next look: that one can fail, or say that
   * there is none. False when somebody else has written since: theirs is read by the next look.
   */
  const heed = async (o: JsonRecord | null): Promise<boolean> => {
    if (o?.id !== piId || !showsMoney(o)) return true;
    const saved = await rememberMoney(row, piId, account.accountId, deps);
    if (saved === "failed" && why === "event") throw new UnreadError("not_stored");
    return saved === "saved";
  };
  if (!(await heed(pi))) return "left";
  const expected = expectedPayment(row, piId, mode);
  if (!isBookingsIntent(pi, expected)) {
    return answer(await save("unknown", DAY, { reason: "not_this_booking", ...named }, true), "needs_attention");
  }

  // Canceled closes nothing by itself: it must be shown that no money was taken.
  if (pi.status === "canceled" && !shownUnpaid(pi, expected)) return unknown("intent_contradicts_itself", named);
  if (pi.status === "canceled") return close("none", { reason: "intent_canceled", ...named });
  if (CANCELLABLE_INTENT.has(String(pi.status))) {
    // Stripe's answer, also the payment that its refusal names: one that is paid can no longer be cancelled.
    let cancelled: JsonRecord | null = null, told: JsonRecord | null = null;
    try {
      const resp = await deps.fetch(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(piId)}/cancel`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${deps.stripeKey}`, "Stripe-Account": account.accountId,
          "Content-Type": "application/x-www-form-urlencoded", "Idempotency-Key": `muse_late_cancel_${piId}`,
        },
        body: "cancellation_reason=abandoned&expand[]=latest_charge",
        signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS),
      });
      const said = asRecord(await resp.json());
      if (resp.ok) cancelled = said;
      told = cancelled ?? asRecord(asRecord(said?.error)?.payment_intent);
    } catch {
      cancelled = null;
    }
    // It may have been paid in this moment. An answer that does not show the opposite is not trusted: the payment is read.
    const closed = (o: JsonRecord | null) => o?.status === "canceled" && shownUnpaid(o, expected);
    if (!(await heed(told))) return "left";
    if (!closed(cancelled)) {
      const now = await readIntent(deps, account.accountId, piId);
      if (!(await heed(now))) return "left";
      if (!closed(now)) return unknown("intent_not_cancelled", named);
    }
    return close("intent_cancelled", named, closed(cancelled));
  }
  if (pi.status !== "succeeded") return unknown("intent_in_progress", named);

  const received = Number(pi.amount_received);
  // What was received never changes: another figure, or another currency, is not an answer about this payment.
  const was = knownOf(noted);
  const changed = (Number(was.received_minor) > 0 && was.received_minor !== received) ||
    (typeof was.currency === "string" && typeof pi.currency === "string" && was.currency !== pi.currency);
  // A contradictory first observation must never authorize a payment or a refund.
  // It can be reconciled read-only once an independently completed refund agrees
  // with the original booking, the connected account, charge and full refund list.
  if (changed && (paymentProblem(pi, expected) !== "refunded" || received !== expected.amountMinor ||
      pi.amount !== received || typeof pi.currency !== "string" || pi.currency.toLowerCase() !== expected.currency.toLowerCase())) {
    return unknown("payment_changed", named);
  }
  const paid = { ...named, received_minor: received, currency: typeof pi.currency === "string" ? pi.currency : null };
  const listed = await readRefunds(deps, account.accountId, piId);
  if (!listed) return unknown("refunds_unreadable", named);
  let facts: RefundFacts = refundsNow(pi, listed, noted);
  if (changed && facts.state !== "refunded") return unknown("payment_changed", named);
  // A new attempt only after Stripe refused the last one, however many looks there have been since.
  const attempts = Number(before?.attempt ?? 0);
  const attempt = attempts > 0 && (before?.action === "refund_refused" || before?.refused_attempt === attempts) ? attempts + 1 : Math.max(1, attempts);
  if (facts.state === "none") {
    const problem = paymentProblem(pi, expected);
    if (UNDECIDED_PAYMENT.has(problem) || problem === "refunded") return unknown("payment_incomplete", named);
    if (OTHERS_MONEY.has(problem)) return answer(await save("unknown", DAY, { reason: problem, ...paid }, true), "needs_attention");
    // Never booked after all once a refund has been asked for: that one may still be made.
    if (row.status === "expired" && attempts === 0 && (!before || before.action === "confirming" || before.action === "unknown")) {
      const since = before?.action === "confirming" && typeof before.since === "string" ? before.since : new Date(nowMs).toISOString();
      const late = await confirmLate(row, pi, expected, account.accountId, deps, nowMs, since, lockId, hint);
      if (late === "later") {
        const saved = await save("confirming", 0, { ...paid, since });
        if (why === "event") throw new UnreadError("not_decided");
        return answer(saved, "left");
      }
      if (late === "already") {
        row.status = "confirmed";
        return "left";
      }
      if (late === "confirmed") {
        console.warn(JSON.stringify({ event: "muse_paid_in_time_confirmed_late", bookingId, piId }));
        row.status = "confirmed";
        const { fault } = await confirmedNow(deps, bookingId, String(row.property_id));
        if (why === "event" || why === "due") heard(fault, why);
        return "confirmed";
      }
    }
    if (!(await save("refunding", REFUND_CLAIM_MS, { ...paid, attempt, asked_at: askedAt }, refundAge >= STUCK_AFTER_MS))) return failed ? "failed" : "left";
    const asked = await requestRefund(deps, account.accountId, piId, bookingId, attempt);
    if ("unknown" in asked) {
      if (why === "event") throw new UnreadError("refund_not_answered");
      return "refund_pending";
    }
    if ("refused" in asked) {
      // For example no balance on the host's account. Asked again, further and further apart.
      return answer(await save("refund_refused", Math.min(DAY, 10 * MINUTE * 4 ** (attempt - 1)), { ...paid, attempt, refused_attempt: attempt, asked_at: askedAt, reason: asked.refused }, true), "needs_attention");
    }
    facts = refundFacts(received, piId, [asked.refund], { charge: pi.latest_charge, currency: pi.currency });
    if (facts.state === "unknown") {
      // Not understood, but it names a refund: that one is looked for from now on, and none is asked for again.
      const { id, amount, status } = asked.refund;
      if (typeof id === "string" && id) await save("refunding", REFUND_CLAIM_MS, { ...paid, attempt, asked_at: askedAt, refunds: [{ id, amount: amount ?? null, status: status ?? null }] }, refundAge >= STUCK_AFTER_MS);
      return failed ? "failed" : "refund_pending";
    }
  }
  const seen = { ...paid, ...(changed ? { reconciled_from: { received_minor: was.received_minor, currency: was.currency } } : {}),
    attempt, asked_at: askedAt, refunded_minor: facts.refunded_minor, pending_minor: facts.pending_minor, refunds: facts.refunds, refunded_at: undefined };
  switch (facts.state) {
    case "refunded": {
      // Reuse the observation date only for the same set of successful refunds.
      // An unreadable interval, changed settlement or replacement starts a fresh watch.
      const prior = Array.isArray(before?.refunds) ? before.refunds.map(asRecord).filter(r => r?.status === "succeeded") : [];
      const current = facts.refunds.filter(r => r.status === "succeeded");
      const at = typeof before?.refunded_at === "string" ? Date.parse(before.refunded_at) : NaN;
      const stable = before?.action === "refunded" && before.unread_since === undefined && before.needs_attention === false &&
        before.payment_intent_id === piId && before.payment_account_id === account.accountId &&
        before.refunded_minor === received && current.length > 0 && current.length === prior.length &&
        current.every(r => prior.some(old => old?.id === r.id && old?.amount === r.amount)) &&
        Number.isFinite(at) && at >= Date.parse(String(row.created_at)) && at <= nowMs;
      const since = new Date(stable ? at : nowMs).toISOString();
      // Settled after the time in which Stripe says a refund can fail, and read daily all the same.
      const settled = nowMs - Date.parse(since) >= REFUND_WATCH_MS;
      const saved = await save("refunded", settled ? confirmedWait(0, row.check_out_date, nowMs) : DAY, { ...seen, refund_id: facts.refunds.find((r) => r.status === "succeeded")?.id ?? null, refunded_at: since }, false, settled);
      if (!saved || stable) return failed ? "failed" : "left";
      console.warn(JSON.stringify({ event: "muse_late_payment_refunded", bookingId, piId }));
      return "refunded";
    }
    case "refund_pending": {
      const late = refundAge >= REFUND_PENDING_LIMIT_MS;
      // A new attempt may already have been made on the strength of the earlier
      // full refund. Flag this change immediately. The guest still sees "pending".
      const reopened = before?.action === "refunded" || before?.reason === "refund_reopened" ||
        (Array.isArray(before?.refunds) && before.refunds.some((r) => asRecord(r)?.status === "succeeded") &&
          Number(before.refunded_minor) > facts.refunded_minor);
      const flag = late || reopened;
      const reason = late ? "pending_too_long" : "refund_reopened";
      return answer(await save("refund_pending", late ? DAY : HOUR, flag ? { ...seen, reason } : seen, flag), flag ? "needs_attention" : "refund_pending");
    }
    case "refund_requires_action":
      return answer(await save("refund_requires_action", 6 * HOUR, seen, true), "needs_attention");
    case "partly_refunded":
    case "refund_failed":
      // Someone else's decision, or money that is back with the host: never refunded again on its own.
      return answer(await save("refund_incomplete", DAY, { ...seen, reason: facts.state }, true), "needs_attention");
    default:
      return unknown("refunds_disagree", named);
  }
}

/** Earlier attempts read in one page, and how many of one guest's are read at Stripe before a charge. */
const EARLIER_PAGE = 500;
const EARLIER_MAX = 20;
/** The call has 30 seconds (vercel.json), and the charge itself can use 17 of them. */
const EARLIER_BUDGET_MS = 8_000;

/**
 * The one rule for a new charge, asked of an earlier attempt by the same guest that this call has just read at
 * Stripe. Yes in two cases, and no in every other, also those nobody has thought of:
 *   - a fresh read verifies a full refund. Rebooking then requires separate guest consent.
 *   - it is shown that nothing was charged and nothing can be, and no look has ever shown money.
 */
function mayChargeAgain(row: JsonRecord): boolean {
  const o = asRecord(row.refund_outcome);
  if (!o || o.kind !== "muse_late_payment" || o.needs_attention !== false || o.unread_since !== undefined) return false;
  if (o.action === "refunded") return true;
  return NEVER_PAID.has(String(o.action)) && o.settled === true && !moneySeen(row);
}
/** Skip only a request never sent or explicitly rejected before execution. */
const closedForGood = (row: JsonRecord): boolean => {
  const o = asRecord(row.refund_outcome);
  return row.status !== "pending" && !row.stripe_payment_intent_id && !o?.payment_intent_id &&
    (o?.reason === "stripe_not_called" || o?.reason === "stripe_invalid_request" || o?.reason === "stripe_rate_limited") && mayChargeAgain(row);
};

/**
 * Null when the guest has no other open Muse payment for these nights; else the refusal. Runs under the
 * booking lock, with the calendar free. Every earlier attempt is read, however many there are, and what is
 * recorded about its money is read at Stripe again before the guest is charged. An attempt whose hold has
 * run out is ended here first.
 */
async function earlierPaymentOpen(deps: MuseBookingDeps, propertyId: string, stay: StayArgs, guestEmail: string, attemptId: string, lockId: string): Promise<ToolResult | null> {
  const started = Date.now();
  const rows: JsonRecord[] = [];
  let after = "";
  for (;;) {
    let page = deps.db
      .from("bookings")
      .select(SETTLE_COLUMNS)
      .eq("source", MUSE_BOOKING_SOURCE)
      .eq("property_id", propertyId)
      .in("status", ["pending", "expired", "cancelled"])
      .neq("id", attemptId)
      .lt("check_in_date", stay.check_out)
      .gt("check_out_date", stay.check_in);
    if (after) page = page.gt("id", after);
    const { data, error } = await page.order("id", { ascending: true }).limit(EARLIER_PAGE);
    if (error || !Array.isArray(data)) return refuse("booking_unreadable", "It could not be read whether an earlier payment is still open. This call charged nothing.");
    const read = data as unknown as JsonRecord[];
    rows.push(...read.filter((r) => String(r.guest_email).trim().toLowerCase() === guestEmail.toLowerCase() && !closedForGood(r)));
    if (read.length < EARLIER_PAGE) break;
    after = String(read[read.length - 1].id);
  }
  const refusal = () => refuse("earlier_payment_unsettled",
    "An earlier payment by this guest for these nights is not settled yet: it could still go through, or is not yet refunded. This call charged nothing.");
  if (rows.length > EARLIER_MAX) return refusal();
  /** Closed by what Stripe says now, not by what was recorded before. */
  let previouslyRefunded = false;
  const closed = async (row: JsonRecord): Promise<boolean | "confirmed"> => {
    // A confirmed stay cancelled by the host belongs to the host's own refund flow.
    // Read only. Do not start another charge while the prior payment is still held.
    if (row.payment_route != null) {
      const mode = keyMode(deps.stripeKey);
      const account = row.payment_account_id, id = row.stripe_payment_intent_id;
      if (row.status !== "cancelled" || row.payment_route !== "direct_charge" || !mode ||
          typeof account !== "string" || !account.startsWith("acct_") || typeof id !== "string" || !id.startsWith("pi_")) return false;
      const pi = await readIntent(deps, account, id);
      const expected = expectedPayment(row, id, mode);
      if (!pi || paymentProblem(pi, expected) !== "refunded" || pi.amount_received !== expected.amountMinor ||
          typeof pi.currency !== "string" || pi.currency.toLowerCase() !== expected.currency.toLowerCase()) return false;
      const list = await readRefunds(deps, account, id);
      if (!list || refundsNow(pi, list, asRecord(row.refund_outcome)).state !== "refunded") return false;
      previouslyRefunded = true;
      return true;
    }
    // The lock of this call is on these dates: a booking for exactly them may be confirmed under it.
    const held = row.check_in_date === stay.check_in && row.check_out_date === stay.check_out ? lockId : undefined;
    if (row.status === "pending") {
      await reconcilePending(row, deps, held);
      const hold = isConfirmed(row) ? "confirmed" : await holdNow(row, deps);
      if (hold !== "ended") return hold === "confirmed" ? "confirmed" : false;
    }
    const rev = asRecord(row.refund_outcome)?.rev;
    if ((await settleLatePayment(row, deps, "charge", held)) === "confirmed") return "confirmed";
    // Not written now: this call has not seen it.
    if (asRecord(row.refund_outcome)?.rev === rev || !mayChargeAgain(row)) return false;
    if (asRecord(row.refund_outcome)?.action === "refunded") previouslyRefunded = true;
    return true;
  };
  for (let n = 0; n < rows.length; n += SWEEP_PARALLEL) {
    const read = await Promise.all(rows.slice(n, n + SWEEP_PARALLEL).map(closed));
    if (read.includes("confirmed")) return refuse("not_available", "An earlier booking by this guest for these nights has just been confirmed. This call charged nothing.");
    if (read.includes(false) || Date.now() - started > EARLIER_BUDGET_MS) return refusal();
  }
  // Another token is not consent to buy again. The caller consumes a fresh
  // one-use guest approval under this same lock, before inserting anything.
  // Only the isolated pilot and private test page supply it. No waiting period for the guest.
  if (previouslyRefunded && !deps.pilot && !deps.paymentReview) {
    return refuse("approval_required", "Please review and confirm the new stay before paying again. This call charged nothing.");
  }
  return null;
}

/** Why a look at a confirmed booking is not done. "unread": Stripe gave no whole answer. "database": something could not be read or stored. */
type Fault = "unread" | "database" | null;
type Checked = { view: JsonRecord | null; receipt: boolean; fault: Fault };
/** How often a booking that somebody else writes to at the same time is looked at again. */
const LOOKS = 3;

/** The check and Stripe's events say what they could not do. What the check could not read, it has noted and reads again. */
function heard(fault: Fault | undefined, why: "due" | "event"): void {
  if (fault === "database") throw new Error("the outcome of a confirmed Muse booking could not be stored");
  if (fault === "unread" && why === "event") throw new UnreadError("refunds_unreadable");
}

/** What a check of a confirmed booking has recorded. Any other record is the node's. */
const CONFIRMED_ACTIONS = new Set(["confirmed", "confirmed_checked", "confirmed_refunded", "payment_differs"]);

/**
 * The confirmed booking's payment: is it still whole, and are there refunds on it? Stripe has no lock across a
 * refund and our confirmation, and the host can refund at Stripe at any time, so the payment is read right after
 * the confirmation ("first"), by the sweep for as long as the booking exists ("due"), when the guest asks
 * ("read") and when Stripe says that something happened ("event"). A refund found, and a payment that is no
 * longer the booking's, is a person's to decide on: the booking stays confirmed, is marked, and is read daily.
 * A held receipt is let go only when the payment has been read, is whole and has no refund. view: what the
 * guest should be told, or null. fault: what the caller must not pass over in silence (heard).
 */
async function checkConfirmed(deps: MuseBookingDeps, bookingId: string, why: "first" | "due" | "read" | "event"): Promise<Checked> {
  for (let n = 1; ; n++) {
    const { data, error } = await deps.db.from("bookings").select(SETTLE_COLUMNS).eq("id", bookingId).eq("source", MUSE_BOOKING_SOURCE).maybeSingle();
    if (error) return { view: refundView({ action: "confirmed", unread_since: "now" }), receipt: false, fault: "database" };
    const row = asRecord(data);
    const checked = row ? await checkConfirmedRow(deps, row, why, n > 1) : { view: null, receipt: false, fault: null };
    if (checked !== "changed") return checked;
    if (n === LOOKS) return { view: refundView({ action: "confirmed", unread_since: "now" }), receipt: false, fault: "database" };
  }
}

async function checkConfirmedRow(deps: MuseBookingDeps, row: JsonRecord, why: "first" | "due" | "read" | "event", again: boolean): Promise<Checked | "changed"> {
  const nowMs = (deps.now ?? (() => new Date()))().getTime();
  const bookingId = String(row.id);
  // Confirmed before the check kept a record: it starts now.
  const before = asRecord(row.refund_outcome) ?? { action: "confirmed" };
  if (row.status !== "confirmed" || !CONFIRMED_ACTIONS.has(String(before.action))) return { view: null, receipt: false, fault: null };
  const confirmedAt = String(before.confirmed_at ?? before.at ?? row.created_at);
  const piId = String(row.stripe_payment_intent_id), accountId = String(row.payment_account_id);
  const named = { payment_intent_id: row.stripe_payment_intent_id, payment_account_id: row.payment_account_id, confirmed_at: confirmedAt };
  /** Told also when it could not be stored. */
  const note = async (action: string, wait: number, facts: JsonRecord, attention: boolean, fault: Fault): Promise<Checked | "changed"> => {
    const next = outcomeRecord(action, nowMs, wait, { ...named, ...facts }, attention);
    // Somebody else has just written the same: theirs stands.
    if (again && before.action === action && before.refund_state === facts.refund_state && before.unread_since === facts.unread_since) return { view: refundView(next), receipt: false, fault };
    const saved = await saveOutcome(row, next, ["confirmed"], deps);
    return saved === "changed" ? saved : { view: refundView(next), receipt: false, fault: saved === "failed" ? "database" : fault };
  };
  const unread = () => {
    const { rev: _r, at: _a, settled: _s, needs_attention, next_check_at: _n, kind: _k, action, ...known } = before;
    const since = typeof known.unread_since === "string" ? known.unread_since : new Date(nowMs).toISOString();
    const stuck = needs_attention === true || nowMs - Date.parse(since) >= STUCK_AFTER_MS;
    return note(String(action), stuck ? HOUR : 0, { ...known, unread_since: since, ...(stuck ? { reason: "refunds_unreadable" } : {}) }, stuck, "unread");
  };

  const mode = keyMode(deps.stripeKey);
  const list = await readRefunds(deps, accountId, piId);
  const pi = list && mode ? await readIntent(deps, accountId, piId) : null;
  if (!list || !pi || !mode) return unread();
  const problem = paymentProblem(pi, expectedPayment(row, piId, mode));
  if (problem === "unidentified" || problem === "not_succeeded") return unread();
  const facts = refundsNow(pi, list, before);
  if (facts.state === "unknown") return unread();
  // The node reads the same record, and holds back by itself what it sees. Held here too, so that neither waits for the other.
  const hold = async (action: string, facts: JsonRecord) => {
    const held = await holdWaitingReceipt(deps, bookingId);
    return note(action, held ? DAY : 0, facts, true, held ? null : "database");
  };
  if (problem !== "not_this_booking" && facts.state !== "none" && facts.state !== "refund_failed") {
    return hold("confirmed_refunded", {
      refund_state: facts.state, refunded_minor: facts.refunded_minor, pending_minor: facts.pending_minor, refunds: facts.refunds, reason: "refunded_while_confirmed",
    });
  }
  // Incomplete, or the charge says that something was paid back and no refund says so.
  if (UNDECIDED_PAYMENT.has(problem) || problem === "refunded") return unread();
  if (problem) return hold("payment_differs", { reason: problem });

  // The money is the host's. The receipt first: a record that says all is well is written when it is.
  const receipt = await releaseReceipt(deps, bookingId);
  let fault: Fault = receipt === "failed" ? "database" : null;
  // A look between the sweep's own changes nothing, unless something else was recorded.
  if (why === "due" || fault || (before.action !== "confirmed" && before.action !== "confirmed_checked") || before.unread_since !== undefined) {
    const next = outcomeRecord("confirmed_checked", nowMs, fault ? 0 : confirmedWait(Date.parse(confirmedAt), row.check_out_date, nowMs), { ...named, refunds: facts.refunds });
    const saved = await saveOutcome(row, next, ["confirmed"], deps);
    // The one who wrote meanwhile has looked too. A receipt that was just let go is still asked for.
    if (saved === "changed" && receipt !== "released") return "changed";
    if (saved !== "saved") fault = "database";
  }
  return { view: null, receipt: receipt === "released", fault };
}

/** Right after a confirmation: the refunds are read, then the calendar is told and the receipt asked for, or held. */
async function confirmedNow(deps: MuseBookingDeps, bookingId: string, propertyId: string): Promise<Checked> {
  const checked = await checkConfirmed(deps, bookingId, "first");
  // The node claims the receipt once, so asking twice never sends two.
  await deps.afterConfirmed?.(propertyId, bookingId, { receipt: checked.receipt });
  return checked;
}

/** A later look at a confirmed booking. A receipt that was held until now is asked for. */
async function confirmedAgain(deps: MuseBookingDeps, row: JsonRecord, why: "due" | "read" | "event"): Promise<JsonRecord | null> {
  const { view, receipt, fault } = await checkConfirmed(deps, String(row.id), why);
  if (receipt) await deps.afterConfirmed?.(String(row.property_id), String(row.id), { receipt });
  if (why !== "read") heard(fault, why);
  return view;
}

/** Rows in one read, and settled side by side. */
const SWEEP_PAGE = 200;
const SWEEP_PARALLEL = 5;
/** A confirmed booking takes two reads at Stripe: fewer in a turn, so its queue takes no more of the time than the others. */
const SWEEP_PARALLEL_CONFIRMED = 3;
/** Give known processing intents both a moving position and the oldest due row every turn. */
const SWEEP_PARALLEL_PROCESSING = 2;
const SWEEP_EVERY_MS = 10 * MINUTE;

export type SweepCounts = Record<LatePaymentAction, number> & {
  /** Payments due for a look when the run started. */
  due: number;
  /** Of those, the ones this run did not reach. More than none: the run does not count as done. */
  unfinished: number;
  /** How long the oldest of the unreached has waited for its look. */
  longest_wait_min: number;
  /** Bookings marked for a person when the run ended, confirmed ones too. */
  attention_open: number;
};

/** One queue of the sweep, in its own order. */
interface Lane {
  /** The rows of this queue. */
  of: <T>(q: T) => T;
  /** The first in line, and since when it waits. */
  order: string;
  waitsSince: (row: JsonRecord) => number;
  /** How many it settles in a turn. */
  each: number;
  total: number;
  handled: number;
  offset: number;
  more: boolean;
  head: JsonRecord[];
  turn: JsonRecord[];
}

/**
 * The floor (api/muse-late-payments.ts, every 10 minutes, also while Muse's locks are closed): every
 * Muse booking whose payment is not settled, however old.
 *
 * Seven queues: still pending two minutes after the call (confirmed when paid, ended when the hold has run
 * out); ended and never looked at; ended and due again (separately for a known processing intent);
 * confirmed and due again; confirmed without a time for
 * the next look, and paid back without one, as earlier versions left them. They take turns, at most five
 * bookings at a time, and the first turn moves between them, so none uses the time of another. In each queue
 * the one that has waited longest goes first, and a booking that could not be brought further goes to the
 * back. One in each turn is taken from a place that moves with every run, so bookings the database refuses to
 * write cannot stand in front of the others for ever. Nothing is kept between runs but what the database
 * holds. Throws when the bookings cannot be read.
 */
export async function sweepLatePayments(
  deps: MuseBookingDeps, budgetMs = 10_000, scope?: "test" | "live" | "review" | "unknown",
): Promise<SweepCounts> {
  const now = deps.now ?? (() => new Date());
  const counts: SweepCounts = {
    confirmed: 0, refunded: 0, refund_pending: 0, needs_attention: 0, intent_cancelled: 0, none: 0, left: 0, failed: 0,
    due: 0, unfinished: 0, longest_wait_min: 0, attention_open: 0,
  };
  const nowMs = now().getTime();
  const at = new Date(nowMs).toISOString();
  const until = Date.now() + budgetMs;
  const slot = Math.floor(nowMs / SWEEP_EVERY_MS);
  const created = (row: JsonRecord) => Date.parse(String(row.created_at));
  const dueAt = (row: JsonRecord) => Date.parse(String(asRecord(row.refund_outcome)?.next_check_at));
  const lane = (of: (q: any) => any, order: string, waitsSince: Lane["waitsSince"], each = SWEEP_PARALLEL): Lane =>
    ({ each, of: (q) => of((q as any).eq("source", MUSE_BOOKING_SOURCE)), order, waitsSince, total: 0, handled: 0, offset: 0, more: true, head: [], turn: [] });
  const ended = (q: any) => q.in("status", ["expired", "cancelled"]).is("payment_route", null);
  const lanes = [
    lane((q) => q.eq("status", "pending").is("payment_route", null).lte("created_at", new Date(nowMs - 2 * MINUTE).toISOString()), "created_at", created),
    // No record of ours: never looked at, written before records had a version, or the node's own.
    lane((q) => ended(q).or("refund_outcome->>kind.is.null,refund_outcome->>rev.is.null"), "created_at", created),
    // A provider outage must not put unanswered reads behind thousands of
    // known processing intents. Include legacy NULL reasons in the first
    // group explicitly. SQL inequality alone would miss them.
    lane((q) => ended(q).or("refund_outcome->>reason.is.null,refund_outcome->>reason.neq.intent_in_progress")
      .lte("refund_outcome->>next_check_at", at), "refund_outcome->>next_check_at", dueAt),
    lane((q) => ended(q).eq("refund_outcome->>reason", "intent_in_progress")
      .lte("refund_outcome->>next_check_at", at), "refund_outcome->>next_check_at", dueAt, SWEEP_PARALLEL_PROCESSING),
    lane((q) => q.eq("status", "confirmed").lte("refund_outcome->>next_check_at", at), "refund_outcome->>next_check_at", dueAt, SWEEP_PARALLEL_CONFIRMED),
    // The node's own record of a cancellation is the node's.
    lane((q) => q.eq("status", "confirmed").is("refund_outcome->>next_check_at", null).or("refund_outcome.is.null,refund_outcome->>kind.eq.muse_late_payment"), "created_at", created, SWEEP_PARALLEL_CONFIRMED),
    lane((q) => ended(q).is("refund_outcome->>next_check_at", null).eq("refund_outcome->>action", "refunded"), "created_at", created),
  ];

  const settle = async (row: JsonRecord): Promise<LatePaymentAction> => {
    if (row.status === "confirmed") {
      await confirmedAgain(deps, row, "due");
      return "left";
    }
    if (row.status === "pending") {
      const { fault } = await reconcilePending(row, deps);
      heard(fault, "due");
      const hold = isConfirmed(row) ? "confirmed" : await holdNow(row, deps);
      if (hold !== "ended") return hold === "live" ? "left" : hold;
    }
    const rev = asRecord(row.refund_outcome)?.rev;
    const done = await settleLatePayment(row, deps);
    const o = asRecord(row.refund_outcome);
    if (done !== "left" || o?.rev !== rev || !undecided(o) || nodeRunning(o, now().getTime())) return done;
    // Looked at, and nothing to record yet: to the back of the queue.
    const noted = await saveOutcome(row, outcomeRecord("waiting", now().getTime(), 0, typeof o?.no_intent_at === "string" ? { no_intent_at: o.no_intent_at } : {}), ["expired", "cancelled"], deps);
    return noted === "failed" ? "failed" : "left";
  };

  const read = async (l: Lane, from: number): Promise<JsonRecord[]> => {
    const { data, error } = await l.of(deps.db.from("bookings").select(SETTLE_COLUMNS))
      .order(l.order, { ascending: true }).order("id", { ascending: true }).range(from, from + SWEEP_PAGE - 1);
    if (error || !Array.isArray(data)) throw new Error("the open Muse payments could not be read");
    return data as unknown as JsonRecord[];
  };
  await Promise.all(lanes.map(async (l) => {
    const { count, error } = await l.of(deps.db.from("bookings").select("id", { count: "exact", head: true }));
    // A successful HTTP response may still lack an exact count. Treat it
    // as unreadable so the cron cannot report an empty queue by mistake.
    if (error || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) throw new Error("the open Muse payments could not be counted");
    l.total = count;
  }));
  const open = lanes.filter((l) => l.total > 0);
  counts.due = open.reduce((n, l) => n + l.total, 0);
  if (counts.due > 0 && !keyMode(deps.stripeKey)) throw new Error("no Stripe key, and Muse payments are open");

  const seen = new Set<unknown>();
  // With one stable queue, a coprime stride visits each position exactly
  // once per cycle. When several queues take turns, the number of open
  // queues can change on each run. Spread the cursor across the full list
  // by absolute time so a blocked prefix cannot keep resetting its place.
  const fraction = (Math.imul(slot, 0x9e3779b1) >>> 0) / 0x100000000;
  for (const l of open) {
    const step = [7, 11, 13, 17].find((n) => l.total % n !== 0) ?? 1;
    const start = open.length === 1 ? (slot * step) % l.total : Math.floor(fraction * l.total);
    l.turn = await read(l, start);
  }
  // The scheduler identifies the ordinary queues explicitly. A review account
  // can also use a test key, so the key alone cannot determine this scope.
  const [pending, firstEnded, , , dueConfirmed] = lanes;
  const prioritize = (scope === "test" || scope === "live") && !deps.pilot && !deps.paymentReview && !pending.total;
  // Reserve one of the three confirmed positions for a booking awaiting
  // its first complete check. Keep both the moving and oldest-due positions.
  // confirmedAgain re-reads the row and its version before doing any work.
  let firstChecks: JsonRecord[] = [];
  const remaining = until - Date.now();
  if (prioritize && dueConfirmed.total > SWEEP_PAGE && remaining > 0) {
    try {
      const query = dueConfirmed.of(deps.db.from("bookings").select("id,status,property_id"))
        .eq("refund_outcome->>action", "confirmed")
        .order(dueConfirmed.order, { ascending: true }).order("id", { ascending: true }).range(0, SWEEP_PAGE - 1);
      // Give this optional read at most a tenth of the remaining budget.
      query.abortSignal?.(AbortSignal.timeout(Math.ceil(remaining / 10)));
      const { data, error } = await query;
      if (error || !Array.isArray(data) || data.some((row) =>
        row?.status !== "confirmed" || typeof row.id !== "string" || typeof row.property_id !== "string")) {
        throw new Error("the first confirmed payment checks could not be read");
      }
      firstChecks = data;
    } catch {
      // Report a failed read to the scheduler. The regular queues remain usable.
      counts.failed++;
    }
  }
  /** The next few of a queue: one from the place that moves, the others from the front. */
  const next = async (l: Lane): Promise<JsonRecord[]> => {
    const some: JsonRecord[] = [];
    const take = (from: JsonRecord[], n: number) => {
      while (from.length && some.length < n) {
        const row = from.shift()!;
        if (!seen.has(row.id)) { seen.add(row.id); some.push(row); }
      }
    };
    take(l.turn, 1);
    if (l === dueConfirmed) take(firstChecks, some.length + 1);
    take(l.head, l.each);
    while (some.length < l.each && l.more) {
      // Read from the front again: what has been handled is no longer there, so nothing is stepped over.
      const page = await read(l, l.offset);
      l.head = page.filter((row) => !seen.has(row.id));
      if (!l.head.length) {
        l.offset += SWEEP_PAGE;
        l.more = page.length === SWEEP_PAGE;
      }
      take(l.head, l.each);
    }
    return some;
  };
  // Additional sequential turns share the existing deadline, read cursor and
  // seen set. Charge no extra turns against a pending booking's short hold.
  // Keep the original open list for all counts and missed-work reporting.
  const cycle = prioritize && open.length > 1 && firstEnded.total > SWEEP_PAGE
    ? [...open, firstEnded, firstEnded, firstEnded] : open;
  for (let n = slot, empty = 0; empty < cycle.length && Date.now() < until; n++) {
    const l = cycle[n % cycle.length];
    const some = await next(l);
    empty = some.length ? 0 : empty + 1;
    const done = await Promise.all(some.map((row) => settle(row).catch((e) => {
      console.error(JSON.stringify({ event: "muse_settle_failed", bookingId: row.id, error: e instanceof Error ? e.message : String(e) }));
      return "failed" as const;
    })));
    for (const d of done) counts[d]++;
    l.handled += some.length;
  }
  for (const l of open) {
    const missed = Math.max(0, l.total - l.handled);
    if (!missed) continue;
    const waiting = [...l.head, ...l.turn].filter((row) => !seen.has(row.id)).map(l.waitsSince);
    counts.unfinished += missed;
    counts.longest_wait_min = Math.max(counts.longest_wait_min, ...waiting.map((t) => Math.floor((nowMs - t) / MINUTE)));
  }
  if (counts.unfinished > 0) console.error(JSON.stringify({ event: "muse_sweep_behind", unfinished: counts.unfinished, longest_wait_min: counts.longest_wait_min }));

  const { count: attention, error: attentionError } = await deps.db.from("bookings").select("id", { count: "exact", head: true })
    .eq("source", MUSE_BOOKING_SOURCE).eq("refund_outcome->>needs_attention", "true");
  if (attentionError || typeof attention !== "number" || !Number.isSafeInteger(attention) || attention < 0) {
    throw new Error("the Muse payments marked for a person could not be counted");
  }
  counts.attention_open = attention;
  // Said every run for as long as it is so: a mark is never lost by being logged once.
  if (counts.attention_open > 0) console.error(JSON.stringify({ event: "muse_payments_need_attention", count: counts.attention_open }));
  return counts;
}

// ── An event from Stripe ─────────────────────────────────────────────────────

/** The events on a host's account that can change a Muse booking's payment. */
export const MUSE_EVENTS: ReadonlySet<string> = new Set([
  "payment_intent.succeeded", "charge.refunded", "charge.refund.updated", "refund.created", "refund.updated", "refund.failed",
]);

/**
 * An event from a host's connected account (api/stripe-webhook.ts). It only says which payment to look at:
 * the booking is settled by what Stripe answers when it is read, so an event that is late, repeated, out of
 * order or false changes nothing by itself. "ignored" when it is not about a Muse booking on that account.
 * Throws when the payment could not be read whole, decided or stored, so that Stripe sends it again
 * (docs.stripe.com/webhooks: for up to three days). The check every ten minutes goes on beside it.
 */
export async function settleFromEvent(
  event: { type: string; id?: string; created?: number; account?: string; livemode?: unknown; object: JsonRecord }, deps: MuseBookingDeps,
): Promise<"ok" | "ignored"> {
  const mode = keyMode(deps.stripeKey);
  if (!MUSE_EVENTS.has(event.type) || !event.account || !mode || event.livemode !== (mode === "live")) return "ignored";
  const piId = event.type === "payment_intent.succeeded" ? event.object.id : event.object.payment_intent;
  if (typeof piId !== "string" || !piId.startsWith("pi_")) return "ignored";
  const find = async (column: string, value: string) => {
    const { data, error } = await deps.db.from("bookings").select(SETTLE_COLUMNS).eq(column, value).eq("source", MUSE_BOOKING_SOURCE).maybeSingle();
    if (error) throw new Error("the Muse booking of a Stripe event could not be read");
    return asRecord(data);
  };
  let row = await find("stripe_payment_intent_id", piId);
  // The id can have been lost before it was saved. The payment itself is read before it counts.
  const named = asRecord(event.object.metadata)?.booking_id;
  if (!row && typeof named === "string" && UUID.test(named)) row = await find("id", named);
  // Refunds need not carry the booking metadata. A lost column must not
  // hide a replacement refund whose original intent is in the saved outcome.
  if (!row && event.type !== "payment_intent.succeeded") {
    row = await find("refund_outcome->>payment_intent_id", piId);
    const previous = asRecord(row?.refund_outcome);
    if (!row || row.stripe_payment_intent_id != null || row.payment_route != null ||
        previous?.kind !== "muse_late_payment" || previous.payment_account_id !== event.account ||
        previous.payment_intent_id !== piId) return "ignored";
  }
  if (!row) return "ignored";
  if ([row.stripe_payment_intent_id, asRecord(row.refund_outcome)?.payment_intent_id]
      .some((id) => id != null && id !== piId)) return "ignored";
  const account = row.payment_account_id ? { accountId: row.payment_account_id } : await hostAccount(deps, String(row.property_id), mode, false);
  if ("content" in account) throw new Error("the host account of a Muse booking could not be read");
  if (account.accountId !== event.account) return "ignored";
  // Stripe's own signed word that the money came. It confirms nothing, and keeps the payment from being closed as never made.
  if (event.type === "payment_intent.succeeded" && showsMoney(event.object) && isBookingsIntent(event.object, expectedPayment(row, piId, mode))) {
    // A signed event can arrive before the first response. Save it before any further lookup.
    if ([row.stripe_payment_intent_id, asRecord(row.refund_outcome)?.payment_intent_id].some((id) => id != null && id !== piId)) return "ignored";
    if (row.payment_route == null && !isConfirmed(row)) {
      const stored = await rememberMoney(row, piId, account.accountId, deps);
      if (stored !== "saved") throw new Error("the outcome of a Stripe event could not be stored");
    }
  }

  if (row.status === "pending") {
    const { intent, unread, fault } = await reconcilePending(row, deps);
    if (isConfirmed(row)) {
      heard(fault, "event");
      return "ok";
    }
    // The event is the only word of the money when the payment could not be read: Stripe sends it again until it is stored.
    if (row[MONEY] === true && (await noteMoney(row, piId, account.accountId, deps)) === "failed") throw new Error("the outcome of a Stripe event could not be stored");
    const hold = await holdNow(row, deps);
    if (hold === "failed") throw new Error("the Muse booking of a Stripe event could not be read");
    // Still held: what could not be read or stored now is asked again while the hold lasts.
    if (hold === "live") {
      if (unread || !intent) throw new UnreadError(unread ?? "intent_unreadable");
      return "ok";
    }
  }
  // Someone else can write in between: then the payment is looked at again, so that what is stored in the end
  // is not older than the event.
  for (let n = 0; n < LOOKS; n++) {
    if (row.status === "confirmed") {
      await confirmedAgain(deps, row, "event");
      return "ok";
    }
    delete row[LOOK];
    // The event is not answered before its word of the money is stored.
    const noted = row[MONEY] === true ? await noteMoney(row, piId, account.accountId, deps) : "saved";
    if (noted === "failed") throw new Error("the outcome of a Stripe event could not be stored");
    if (noted === "changed") {
      if (!(await readAgain(row, deps))) throw new Error("the Muse booking of a Stripe event could not be read");
      continue;
    }
    const hint = event.type === "payment_intent.succeeded" && typeof event.id === "string" &&
      /^evt_[a-zA-Z0-9_]+$/.test(event.id) && typeof event.created === "number" && Number.isSafeInteger(event.created)
      ? { id: event.id, created: event.created } : undefined;
    const done = await settleLatePayment(row, deps, "event", undefined, hint);
    if (done === "failed") throw new Error("the outcome of a Stripe event could not be stored");
    if (lookOf(row)?.saved !== "changed" && !(done === "left" && isConfirmed(row))) return "ok";
    if (!(await readAgain(row, deps))) throw new Error("the Muse booking of a Stripe event could not be read");
  }
  throw new UnreadError("changed_meanwhile");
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
 * the host's account and confirm the booking when Stripe says it succeeded. `row` then says confirmed, and
 * view is what the guest should be told of its refunds. Otherwise the booking's own intent, when it was read,
 * and unread: why it is not known yet whether the booking can be confirmed.
 */
async function reconcilePending(row: JsonRecord, deps: MuseBookingDeps, lockId?: string): Promise<Reconciled> {
  for (let n = 1; ; n++) {
    const seen = asRecord(row.refund_outcome)?.rev;
    const { changed, ...done } = await reconcileOnce(row, deps, lockId);
    if (!changed) return done;
    // Somebody else has written since the booking was read: what it holds now, and Stripe again, decide.
    if (!(await readAgain(row, deps))) return { ...done, unread: "changed_meanwhile" };
    if (isConfirmed(row)) return confirmedNow(deps, String(row.id), String(row.property_id));
    if (row.status !== "pending") return {};
    if (n === LOOKS || asRecord(row.refund_outcome)?.rev === seen) return { ...done, unread: "changed_meanwhile" };
  }
}

/** back: the refunds that Stripe shows on the payment of a booking that is still pending. */
type Reconciled = { intent?: JsonRecord; view?: JsonRecord | null; unread?: string; fault?: Fault; back?: RefundFacts };

async function reconcileOnce(row: JsonRecord, deps: MuseBookingDeps, lockId?: string): Promise<Reconciled & { changed?: boolean }> {
  if (row.status !== "pending" || row.source !== MUSE_BOOKING_SOURCE || (row.refund_outcome != null && asRecord(row.refund_outcome)?.action !== "waiting")) return {};
  const mode = keyMode(deps.stripeKey);
  if (!mode) return {};
  const account = await hostAccount(deps, String(row.property_id), mode, false);
  if ("content" in account) return {};
  const { id: piId } = await intentOf(row, deps, account.accountId);
  if (!piId) return {};
  const pi = await readIntent(deps, account.accountId, piId);
  // Money: written down before anything else is asked, whatever Stripe says next.
  if (pi?.id === piId && showsMoney(pi)) row[MONEY] = true;
  if (row[MONEY] === true) {
    const saved = await rememberMoney(row, piId, account.accountId, deps);
    if (saved === "changed") return { changed: true };
    if (saved === "failed") return { unread: "not_stored" };
  }
  if (!pi) return {};
  const done = await confirmPending(row, pi, piId, account.accountId, mode, deps, lockId);
  // The refunds that were found, when it is not a booking, and the money when it could not be written before.
  if (!isConfirmed(row) && !done.changed && pi.id === piId && showsMoney(pi)) {
    const noted = await noteMoney(row, piId, account.accountId, deps, done.back);
    if (noted === "changed") return { ...done, changed: true };
    if (noted === "failed") return { ...done, unread: "not_stored" };
  }
  return done;
}

/**
 * Writes on a booking that is not confirmed that money has been seen, and while it is pending which refunds of it. It
 * decides nothing else. An ended booking whose record says so already, or belongs to the node's own cancellation, is left.
 */
async function noteMoney(row: JsonRecord, piId: string, accountId: string, deps: MuseBookingDeps, back?: RefundFacts): Promise<Saved> {
  const noted = asRecord(row.refund_outcome);
  if ((row.stripe_payment_intent_id != null && row.stripe_payment_intent_id !== piId) ||
      (noted?.payment_intent_id != null && noted.payment_intent_id !== piId) ||
      (noted?.payment_account_id != null && noted.payment_account_id !== accountId)) return "changed";
  const also = row.stripe_payment_intent_id == null ? { stripe_payment_intent_id: piId } : {};
  if (row.status === "expired" || row.status === "cancelled") {
    const recorded = nodeRecord(noted) || (noted?.kind === "muse_late_payment" && moneySeen({ refund_outcome: noted }));
    row[MONEY] = true;
    if (recorded) return "saved";
    const found = outcomeRecord(undecided(noted) ? "waiting" : "unknown", (deps.now ?? (() => new Date()))().getTime(), 0, { reason: "money_seen", payment_intent_id: piId, payment_account_id: accountId });
    const saved = await insist(deps, () => saveOutcome(row, found, ["expired", "cancelled"], deps, also));
    if (saved !== "changed") delete row[LOOK];
    return saved;
  }
  row[MONEY] = true;
  const known = new Map((Array.isArray(noted?.refunds) ? noted.refunds : []).map((r) => [asRecord(r)?.id, asRecord(r)?.status]));
  const news = !!back && (back.refunds.some((r) => known.get(r.id) !== r.status) || back.refunded_minor > Number(noted?.refunded_minor ?? 0));
  if (typeof noted?.money_seen_at === "string" && !news) return "saved";
  const at = (deps.now ?? (() => new Date()))().getTime();
  const saved = await insist(deps, () => saveOutcome(row, outcomeRecord("waiting", at, 0, {
    payment_intent_id: piId, payment_account_id: accountId,
    ...(news ? { refunded_minor: back.refunded_minor, pending_minor: back.pending_minor, ...(back.refunds.length ? { refunds: back.refunds } : {}) } : {}),
  }), ["pending"], deps, also));
  delete row[LOOK];
  return saved;
}

/**
 * If another writer won, carry the evidence to the newer version. Never decide on the
 * stale copy or import its refund state. The original caller must start over on a conflict.
 */
async function rememberMoney(row: JsonRecord, piId: string, accountId: string, deps: MuseBookingDeps): Promise<Saved> {
  let current = row;
  for (let n = 0; n < LOOKS; n++) {
    if (isConfirmed(current) || current.payment_route != null) return "changed";
    const saved = await noteMoney(current, piId, accountId, deps);
    if (saved !== "changed") return saved === "saved" && current !== row ? "changed" : saved;
    current = { id: row.id };
    if (!(await readAgain(current, deps))) return "failed";
  }
  return "changed";
}

/** The money is the host's: no refund, or every one failed or was canceled. */
const WHOLE = new Set<RefundFacts["state"]>(["none", "refund_failed"]);

async function confirmPending(row: JsonRecord, pi: JsonRecord, piId: string, accountId: string, mode: "test" | "live", deps: MuseBookingDeps, lockId?: string): Promise<Reconciled & { changed?: boolean }> {
  const expected = expectedPayment(row, piId, mode);
  // The version everything below is decided on.
  const seen = asRecord(row.refund_outcome);
  const pending: Reconciled = isBookingsIntent(pi, expected) ? { intent: pi } : {};
  if (classifyPaymentIntentOutcome(pi.status) !== "succeeded") return pending;
  const problem = paymentProblem(pi, expected);
  if (problem) {
    // Never confirmed on it. When the hold ends, settleLatePayment pays back what is this booking's.
    console.error(JSON.stringify({ event: "muse_payment_mismatch", bookingId: row.id, piId, problem }));
    // Kept, so that a later answer without the refund does not confirm the booking.
    const back = pi.id === piId ? Number(asRecord(pi.latest_charge)?.amount_refunded) : 0;
    if (back > 0) {
      const list = await readRefunds(deps, accountId, piId);
      const facts = list ? refundsNow(pi, list, seen) : null;
      if (facts && facts.state !== "unknown" && isBookingsIntent(pi, expected)) pending.back = facts;
      const noted = await noteMoney(row, piId, accountId, deps, pending.back ?? { state: "unknown", refunds: [], refunded_minor: back, pending_minor: 0 });
      if (noted === "changed") return { ...pending, changed: true };
    }
    return UNDECIDED_PAYMENT.has(problem) ? { ...pending, unread: problem } : pending;
  }
  // A refund on its way, or one that could not be read, never confirms a booking either.
  const refunds = await readRefunds(deps, accountId, piId);
  const back = refunds ? refundsNow(pi, refunds, seen) : null;
  if (!back || back.state === "unknown") return { ...pending, unread: "refunds_unreadable" };
  // The caller writes it down, so that a later answer without them does not confirm the booking.
  if (!WHOLE.has(back.state)) return { ...pending, back };
  const id = String(row.id), propertyId = String(row.property_id);
  const confirm = (held?: string) => confirmPaid(deps, { id, propertyId }, piId, accountId, seen, { lockId: held, back });
  let done = await underLock(row, piId, deps, lockId, confirm);
  // The dates can be held by this booking's own call, cut off before it released them: that lock counts.
  if (done === "busy") done = await confirm();
  if (done !== "yes" && done !== "already" && (await paidState(deps, id, piId)) !== "confirmed") {
    if (done === "changed") return { ...pending, unread: "not_confirmed", changed: true };
    // "taken" is the calendar's answer: when the hold ends the payment is paid back.
    return done === "taken" ? pending : { ...pending, unread: "not_confirmed" };
  }
  row.status = "confirmed";
  const { view, fault } = await confirmedNow(deps, id, propertyId);
  return { view, fault };
}

export async function getBooking(args: JsonRecord, deps: MuseBookingDeps): Promise<ToolResult> {
  const row = await bookingFor(args, deps);
  if ("content" in row) return row as ToolResult;
  const read = await bookingView(row, deps);
  return "refused" in read ? read.refused : result(read.view);
}

/**
 * What the guest is told of the money of a booking that has ended: what this call has seen at Stripe, stored or
 * not. A full refund on record is never passed on unless this call has seen it. Null: nothing is owed. "unread":
 * the database gave no answer. "changed": the booking has another status now.
 */
async function endedRefund(row: JsonRecord, deps: MuseBookingDeps, lockId?: string): Promise<JsonRecord | null | "unread" | "changed"> {
  if (row.payment_route != null) {
    // It was confirmed, and the node ended it. The node pays back and keeps its own record. Ours is from before.
    if (asRecord(row.refund_outcome)?.action !== "confirmed_refunded") return null;
    const piId = String(row.stripe_payment_intent_id), accountId = String(row.payment_account_id);
    const list = await readRefunds(deps, accountId, piId);
    const pi = list && await readIntent(deps, accountId, piId);
    const mode = keyMode(deps.stripeKey);
    const { state } = list && pi && mode && isBookingsIntent(pi, expectedPayment(row, piId, mode)) ? refundsNow(pi, list, asRecord(row.refund_outcome)) : { state: "unknown" };
    return refundView({ action: state === "none" ? "none" : state === "refund_failed" || state === "partly_refunded" ? "refund_incomplete" : state });
  }
  for (let n = 0; n < LOOKS; n++) {
    delete row[LOOK];
    await settleLatePayment(row, deps, "guest", lockId);
    if (isConfirmed(row)) return "changed";
    const saved = lookOf(row)?.saved;
    if (saved === "saved" || saved === "failed") break;
    // Nothing written by this call: another may have, and what it wrote is looked at too.
    const { status } = row;
    if (!(await readAgain(row, deps))) return "unread";
    if (row.status !== status) return "changed";
    if (!saved && asRecord(row.refund_outcome)?.action !== "refunded") break;
  }
  const known = lookOf(row)?.record ?? asRecord(row.refund_outcome);
  // Nothing is known of the payment yet, and it can have been taken: said, never passed over.
  return lastLookView(row) ?? (!known || known.action === "waiting" ? refundView({ action: "unknown" }) : null);
}

/**
 * The booking as facts, after a payment that finished late has been settled. Its status is read last, so a
 * booking that ends while the guest is being answered is looked at again. Refused when the database gives no
 * answer, or it goes on changing.
 */
async function bookingView(row: JsonRecord, deps: MuseBookingDeps, lockId?: string): Promise<{ view: JsonRecord } | { refused: ToolResult }> {
  for (let n = 0; n < LOOKS; n++) {
    let refund: JsonRecord | null | undefined;
    let intent: JsonRecord | undefined;
    if (row.status === "pending") {
      let back: RefundFacts | undefined;
      ({ intent, view: refund, back } = await reconcilePending(row, deps, lockId));
      const hold = isConfirmed(row) ? "confirmed" : await holdNow(row, deps);
      if (hold === "failed") break;
      // Read from the database just now.
      if (hold === "live") return { view: viewOf(deps, row, back ? pendingRefundView(back) : null, intent) };
    }
    if (row.status === "expired" || row.status === "cancelled") {
      const told = await endedRefund(row, deps, lockId);
      if (told === "unread") break;
      if (told === "changed") continue;
      refund = told;
    } else if (refund === undefined) refund = await confirmedAgain(deps, row, "read");
    const { status } = row;
    if (!(await readAgain(row, deps))) break;
    if (row.status === status) return { view: viewOf(deps, row, refund ?? null) };
  }
  return { refused: refuse("booking_state_unknown",
    "The booking's status could not be read or stored just now, so it is not known whether it still holds the dates. Do not continue the payment. Call hemmabo_get_booking again.",
    { booking_id: row.id, guest_token: row.guest_token }) };
}

/** What the guest is told of refunds on the payment of a booking that is not confirmed yet, as Stripe shows them now. */
const pendingRefundView = ({ state, refunded_minor, pending_minor }: RefundFacts): JsonRecord => ({
  refunded_in_full: state === "refunded", paid_in_full: false,
  refund_status: state === "refunded" || state === "refund_pending" ? state : "refund_needs_follow_up",
  refund_state: state, refunded_minor, pending_minor,
});
function pendingRefundMessage(view: JsonRecord): string {
  const booking = "The booking is not confirmed.";
  switch (view.refund_state) {
    case "refunded": return `${booking} Its payment has been refunded in full on the host's Stripe account.`;
    case "partly_refunded": return `${booking} Part of its payment has been refunded on the host's Stripe account.`;
    case "refund_requires_action": return `${booking} A refund of its payment on the host's Stripe account waits for a step by the guest and is not complete.`;
    default: return `${booking} A refund of its payment on the host's Stripe account is on its way and is not complete.`;
  }
}

function viewOf(deps: MuseBookingDeps, row: JsonRecord, refund: JsonRecord | null, intent?: JsonRecord): JsonRecord {
  const { status } = row;
  return {
    booking_id: row.id,
    status,
    ...(refund && status === "pending" ? { message: pendingRefundMessage(refund) } : refund && (refund.refund_state || refund.refund_status === "being_settled" || refund.refund_status === "unknown" || refund.refund_status === "payment_needs_follow_up") ? { message: refundMessage(refund) } : {}),
    // The guest's step at Stripe, also when the answer that first carried it was lost.
    ...(status === "pending" && intent ? { payment_status: intent.status, next_action: intent.status === "requires_action" ? (intent.next_action ?? null) : null } : {}),
    ...(refund ? { payment: refund } : {}),
    stay: { check_in: row.check_in_date, check_out: row.check_out_date, guests: row.guests_count },
    total: row.total_price,
    currency: row.currency,
    seller: deps.pilot ? { name: deps.pilot.seller.label }
      : { name: row.property_name_at_booking, domain: asRecord(row.properties)?.domain ?? null },
    cancellation: { refund_schedule: row.refund_schedule_at_booking ?? null },
  };
}

// ── hemmabo_cancel_booking (the node's own cancel-booking) ───────────────────

export async function cancelBooking(args: JsonRecord, deps: MuseBookingDeps): Promise<ToolResult> {
  const row = await bookingFor(args, deps);
  if ("content" in row) return row as ToolResult;
  if (row.status !== "confirmed") {
    return refuse("INVALID_STATE_TRANSITION", "Only a confirmed booking can be cancelled. Check its status with hemmabo_get_booking.");
  }
  if (!deps.supabaseUrl || !deps.supabaseAnonKey) return refuse("cancel_not_configured", "Cancellation is not configured on this server.");
  const bookingId = row.id as string;
  const guestToken = args.guest_token as string;
  const approved = args.approved_refund_amount;
  if (approved !== undefined && !validRefundAmount(approved)) {
    return refuse("INVALID_APPROVED_REFUND", "The refund amount must be a non-negative number with at most two decimal places.");
  }
  const cancelFacts = (amount: number) => JSON.stringify([bookingId, row.currency, amount]);
  if (deps.pilot && approved !== undefined &&
      deps.pilot.consume("cancel", bookingId, cancelFacts(approved), (deps.now?.() ?? new Date()).getTime()) === undefined) {
    return refuse("approval_required", "A current cancellation quote and separate guest approval are required.");
  }
  const reason = typeof args.reason === "string" ? args.reason.slice(0, 500) : undefined;
  const body = typeof approved === "number"
    ? { bookingId, guestToken, approvedRefundAmount: approved, ...(reason ? { reason } : {}) }
    : { quote: { bookingId, guestToken } };
  let resp: Response;
  try {
    resp = await deps.fetch(`${deps.supabaseUrl.replace(/\/+$/, "")}/functions/v1/cancel-booking`, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${deps.supabaseAnonKey}`,
        apikey: deps.supabaseAnonKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return refuse(CANCEL_UNKNOWN.error, CANCEL_UNKNOWN.message);
  }
  let json: JsonRecord | null = null;
  try {
    json = asRecord(await resp.json());
  } catch {
    json = null;
  }
  const answer = cancellationAnswer(resp.status, json, bookingId, row.currency, approved);
  if ("error" in answer) return refuse(answer.error, answer.message);
  if (deps.pilot && approved === undefined && validRefundAmount(answer.facts.refundAmount)) {
    const until = (deps.now?.() ?? new Date()).getTime() + 5 * 60_000;
    const id = deps.pilot.present("cancel", cancelFacts(answer.facts.refundAmount), until);
    return result({ ...answer.facts, preview_id: id });
  }
  return result(answer.facts);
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
  // No fallback from this isolated simulation to an unapproved checkout.
  if (deps.paymentReview || !deps.pilot || keyMode(deps.stripeKey) !== "test") return result({ ...MUSE_BOOKING_CLOSED }, true);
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
