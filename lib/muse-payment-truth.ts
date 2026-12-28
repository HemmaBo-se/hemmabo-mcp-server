/**
 * What Stripe's own objects prove about a Muse payment (docs/adr/0023-muse-payment-lifecycle.md).
 *
 * Pure functions, no I/O. The rule in both: a fact that is missing or not recognised is unknown,
 * never a yes. An unknown payment confirms nothing, and an unknown refund starts no other refund.
 */
type JsonRecord = Record<string, unknown>;

function asRecord(v: unknown): JsonRecord | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as JsonRecord) : null;
}

/** The payment a booking expects, all of it from the booking row and the server's own key. */
export interface ExpectedPayment {
  intentId: string;
  bookingId: string;
  propertyId: string;
  livemode: boolean;
  amountMinor: number;
  /** ISO code, any case. */
  currency: string;
}

/**
 * The intent was made by this server for this booking. The host can create payments with any
 * metadata on their own account and can edit the booking's payment id, so an id alone proves nothing:
 * a payment that is not this booking's is neither confirmed nor refunded.
 */
export function isBookingsIntent(pi: JsonRecord, expected: Pick<ExpectedPayment, "intentId" | "bookingId" | "propertyId" | "livemode">): boolean {
  const meta = asRecord(pi.metadata);
  return pi.id === expected.intentId && pi.livemode === expected.livemode &&
    meta?.booking_id === expected.bookingId && meta?.property_id === expected.propertyId && meta?.agent_checkout === "muse";
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Whose is a payment in the list of the host's payments? "other" needs proof: it names another booking, or
 * it is without our marks and for another amount or currency (the host's own sale). A payment that cannot be
 * told apart from this booking's is "unclear", and then this booking cannot be called uncharged.
 */
export function listedIntent(pi: JsonRecord, expected: Pick<ExpectedPayment, "bookingId" | "amountMinor" | "currency">): "ours" | "other" | "unclear" {
  const meta = asRecord(pi.metadata);
  if (meta?.booking_id === expected.bookingId) return "ours";
  if (typeof meta?.booking_id === "string" && UUID.test(meta.booking_id)) return "other";
  if (meta?.agent_checkout === "muse") return "unclear";
  const otherAmount = Number.isInteger(pi.amount) && expected.amountMinor > 0 && pi.amount !== expected.amountMinor;
  const otherCurrency = typeof pi.currency === "string" && pi.currency !== "" && pi.currency.toLowerCase() !== expected.currency.toLowerCase();
  return otherAmount || otherCurrency ? "other" : "unclear";
}

export type PaymentProblem =
  | "not_succeeded" | "unidentified" | "not_this_booking" | "wrong_currency" | "wrong_amount" | "platform_fee" | "other_recipient"
  | "incomplete" | "refunded";

/** Missing or contradictory: asked again. Neither confirmed nor paid back on it. */
export const UNDECIDED_PAYMENT: ReadonlySet<PaymentProblem | null> = new Set<PaymentProblem | null>(["not_succeeded", "unidentified", "incomplete"]);
/** Money that is not the host's alone: a person decides, nothing is paid back without one. */
export const OTHERS_MONEY: ReadonlySet<PaymentProblem | null> = new Set<PaymentProblem | null>(["not_this_booking", "platform_fee", "other_recipient"]);

/** A fee, or a recipient that is not the account the payment was made on. 0 % commission: the whole amount is the host's. */
function sharedWith(o: JsonRecord): "platform_fee" | "other_recipient" | null {
  if ((o.application_fee_amount != null && o.application_fee_amount !== 0) || o.application_fee != null) return "platform_fee";
  return o.transfer_data != null || o.on_behalf_of != null || o.destination != null || o.transfer != null ? "other_recipient" : null;
}

const idOf = (v: unknown): unknown => asRecord(v)?.id ?? v;
const same = (currency: unknown, expected: string): boolean => typeof currency === "string" && currency.toLowerCase() === expected.toLowerCase();

/**
 * The payment's charge, when it says the same as the payment, field by field: taken, whole, in that currency, for
 * that payment, and how much of it is paid back. Null when anything is missing or contradicts. Every field asked
 * for is one that Stripe's API says is always there (github.com/stripe/openapi, schema charge); payment_intent can
 * be null there, and then the charge is not shown to be this payment's.
 */
function agreeingCharge(pi: JsonRecord): JsonRecord | null {
  // Unexpanded, latest_charge is an id and says nothing.
  const charge = asRecord(pi.latest_charge);
  if (!charge || typeof pi.currency !== "string" || !Number.isInteger(pi.amount) || !Number.isInteger(pi.amount_received)) return null;
  return charge.amount === pi.amount && charge.amount_captured === pi.amount_received && charge.paid === true && charge.captured === true &&
    charge.status === "succeeded" && charge.livemode === pi.livemode && same(charge.currency, pi.currency) &&
    idOf(charge.payment_intent) === pi.id && Number.isInteger(charge.amount_refunded) && typeof charge.refunded === "boolean" ? charge : null;
}

/** Intent states in which Stripe has taken no money. Any other state than these, succeeded and processing is unknown. */
export const UNPAID_INTENT: ReadonlySet<string> = new Set(["requires_payment_method", "requires_confirmation", "requires_action", "requires_capture", "canceled"]);

/** A charge that took nothing: it failed. The four say the same thing, and one that does not contradicts the others. */
const tookNothing = (charge: JsonRecord): boolean =>
  charge.status === "failed" && charge.paid === false && charge.amount_captured === 0 && charge.captured !== true;

/**
 * Is it shown that this payment took no money? Its status alone never shows it. It must be this booking's payment,
 * say itself that 0 was received (a missing amount is not 0), and have no charge, or one that failed and is its own.
 * A charge that is only named by its id, or not mentioned, says nothing: it is read with the charge (expand). The
 * same for a payment that Stripe calls canceled, for its answer when we cancel one, and for a card that was declined.
 */
export function shownUnpaid(pi: JsonRecord, expected: Pick<ExpectedPayment, "intentId" | "bookingId" | "propertyId" | "livemode">): boolean {
  if (!UNPAID_INTENT.has(String(pi.status)) || !isBookingsIntent(pi, expected) || pi.amount_received !== 0) return false;
  const charge = asRecord(pi.latest_charge);
  return pi.latest_charge === null || (!!charge && tookNothing(charge) && idOf(charge.payment_intent) === pi.id && charge.livemode === pi.livemode);
}

/** Something in the answer says that money was taken, whatever its status says. */
export function saysTaken(pi: JsonRecord): boolean {
  const charge = asRecord(pi.latest_charge);
  return (pi.amount_received != null && pi.amount_received !== 0) || (!!charge && !tookNothing(charge));
}

/**
 * This answer shows money: received, captured or paid back. Kept from then on (moneySeen in muse-booking.ts),
 * because a later answer that shows none does not undo it. An authorization alone is not money.
 */
export function showsMoney(pi: JsonRecord): boolean {
  const charge = asRecord(pi.latest_charge) ?? {};
  const some = (v: unknown) => typeof v === "number" && v > 0;
  return pi.status === "succeeded" || some(pi.amount_received) || some(charge.amount_captured) || some(charge.amount_refunded) ||
    charge.refunded === true || (charge.paid === true && charge.captured === true);
}

/**
 * Null when the intent pays this booking exactly, in full, to the host alone, with nothing refunded. The
 * payment and its charge must both say so.
 *
 * The order decides what may be paid back without a person (settleLatePayment): whose the payment is, whether
 * all of the money is the host's, and whether everything about it is there and agrees come first. A wrong amount
 * or currency is said last, and so only of a payment about which nothing else is wrong: that one is paid back.
 *
 * hemmabo-smart-stays decides the same in _shared/agent-booking-payment.ts before the receipt goes out;
 * contracts/muse-payment-vectors.json is the same file in both and keeps them together.
 */
export function paymentProblem(pi: JsonRecord, expected: ExpectedPayment): PaymentProblem | null {
  if (pi.status !== "succeeded") return "not_succeeded";
  const meta = asRecord(pi.metadata) ?? {};
  if (pi.id !== expected.intentId || pi.livemode !== expected.livemode) return "unidentified";
  if ([meta.booking_id, meta.property_id, meta.agent_checkout].some((v) => typeof v !== "string")) return "unidentified";
  if (meta.booking_id !== expected.bookingId) return "unidentified";
  if (!isBookingsIntent(pi, expected)) return "not_this_booking";
  // A fee or another recipient is a person's to look at, whatever else is missing.
  const shared = sharedWith(pi) ?? sharedWith(asRecord(pi.latest_charge) ?? {});
  if (shared) return shared;
  const charge = agreeingCharge(pi);
  if (!charge) return "incomplete";
  if (charge.amount_refunded !== 0) return "refunded";
  if (charge.refunded) return "incomplete";
  if (!same(pi.currency, expected.currency)) return "wrong_currency";
  return pi.amount !== expected.amountMinor || pi.amount_received !== expected.amountMinor ? "wrong_amount" : null;
}

export type RefundState =
  /** Stripe holds no refund on the payment. */
  | "none"
  /** The whole payment has been paid back (succeeded). */
  | "refunded"
  /** The whole payment is paid back or on its way. */
  | "refund_pending"
  /** As refund_pending, but Stripe waits for the guest's details. */
  | "refund_requires_action"
  /** Something was paid back, not all, and nothing more is on its way. */
  | "partly_refunded"
  /** Every refund failed or was canceled: the money is back with the host. */
  | "refund_failed"
  /** Not readable. */
  | "unknown";

export interface RefundFacts {
  state: RefundState;
  refunded_minor: number;
  pending_minor: number;
  refunds: Array<{ id: string; amount: number; status: string }>;
}

const UNKNOWN_REFUNDS: RefundFacts = { state: "unknown", refunded_minor: 0, pending_minor: 0, refunds: [] };
const NOT_PAID_BACK = new Set(["failed", "canceled"]);

/**
 * The refunds on one payment, by each refund's own status (docs.stripe.com/refunds), against the amount
 * received. A refund that is listed twice, that is not on this payment, or refunds of more than was
 * received contradict themselves: unknown. With `of`, the payment's own charge and currency, each refund must
 * also be in that currency (Stripe always says it) and, when it names a charge (it can be null), of that one.
 * What the refunds say alone: refundsOn also asks the charge.
 */
export function refundFacts(receivedMinor: number, intentId: string, list: unknown[], of?: { charge: unknown; currency: unknown }): RefundFacts {
  const unknown = UNKNOWN_REFUNDS;
  if (!Number.isInteger(receivedMinor) || receivedMinor <= 0) return unknown;
  const refunds: RefundFacts["refunds"] = [];
  const seen = new Set<string>();
  let refunded = 0, pending = 0, action = 0;
  for (const item of list) {
    const r = asRecord(item);
    if (!r || typeof r.id !== "string" || !r.id || seen.has(r.id) || idOf(r.payment_intent) !== intentId || !Number.isInteger(r.amount) || (r.amount as number) < 0 || typeof r.status !== "string") return unknown;
    if (of && (typeof of.currency !== "string" || !same(r.currency, of.currency) || (r.charge != null && idOf(r.charge) !== idOf(of.charge)))) return unknown;
    seen.add(r.id);
    const amount = r.amount as number;
    if (r.status === "succeeded") refunded += amount;
    else if (r.status === "pending") pending += amount;
    else if (r.status === "requires_action") action += amount;
    else if (!NOT_PAID_BACK.has(r.status)) return unknown;
    refunds.push({ id: r.id, amount, status: r.status });
  }
  if (refunded + pending + action > receivedMinor) return unknown;
  const state: RefundState = refunds.length === 0 ? "none"
    : refunded >= receivedMinor ? "refunded"
    : refunded + pending + action >= receivedMinor ? (action > 0 ? "refund_requires_action" : "refund_pending")
    : refunded + pending + action > 0 ? "partly_refunded"
    : "refund_failed";
  return { state, refunded_minor: refunded, pending_minor: pending + action, refunds };
}

/**
 * The refunds on a payment, as the refunds and the payment's charge say together. This is what the guest is told,
 * what a new charge waits for, and what decides whether a refund may be asked for: no figure is enough alone.
 *
 * Unknown when the charge does not agree with the payment (agreeingCharge); when what it says is paid back is less
 * than the refunds that succeeded or more than those and the ones on their way; when its own yes or no to "refunded"
 * does not fit; and when a refund seen before (`known`, by id) is no longer there: Stripe keeps a failed refund in
 * the list, so one that is missing is an answer that is not whole. A refund that failed is said even so: it is no
 * promise to the guest, and a person looks at it.
 */
export function refundsOn(pi: JsonRecord, list: unknown[], known: unknown[] = []): RefundFacts {
  const charge = agreeingCharge(pi);
  if (!charge) return UNKNOWN_REFUNDS;
  const received = pi.amount_received as number, back = charge.amount_refunded as number;
  const facts = refundFacts(received, String(pi.id), list, { charge: charge.id, currency: pi.currency });
  const there = new Set(facts.refunds.map((r) => r.id));
  if (facts.state === "unknown" || known.some((id) => !there.has(String(id)))) return UNKNOWN_REFUNDS;
  if (facts.state === "refund_failed") return facts;
  if (back < facts.refunded_minor || back > facts.refunded_minor + facts.pending_minor) return UNKNOWN_REFUNDS;
  if (charge.refunded !== (back === received) && !(facts.pending_minor > 0 && charge.refunded === false)) return UNKNOWN_REFUNDS;
  return facts;
}
