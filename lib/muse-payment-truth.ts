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
  | "not_succeeded" | "not_this_booking" | "wrong_currency" | "wrong_amount" | "platform_fee" | "refund_unknown" | "refunded";

/** Null when the intent pays this booking exactly, in full, to the host alone, with nothing refunded. */
export function paymentProblem(pi: JsonRecord, expected: ExpectedPayment): PaymentProblem | null {
  if (pi.status !== "succeeded") return "not_succeeded";
  if (!isBookingsIntent(pi, expected)) return "not_this_booking";
  if (typeof pi.currency !== "string" || pi.currency.toLowerCase() !== expected.currency.toLowerCase()) return "wrong_currency";
  if (pi.amount !== expected.amountMinor || pi.amount_received !== expected.amountMinor) return "wrong_amount";
  // 0 % commission: the whole amount is the host's.
  if (Number(pi.application_fee_amount ?? 0) !== 0 || pi.transfer_data != null) return "platform_fee";
  // Unexpanded, latest_charge is an id and says nothing about refunds.
  const refunded = asRecord(pi.latest_charge)?.amount_refunded;
  if (typeof refunded !== "number") return "refund_unknown";
  return refunded === 0 ? null : "refunded";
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

/** Does the charge itself say that the whole payment has been paid back? The list alone is not enough to charge again. */
export const chargeRefundedInFull = (pi: JsonRecord, receivedMinor: number): boolean =>
  asRecord(pi.latest_charge)?.amount_refunded === receivedMinor;

const NOT_PAID_BACK = new Set(["failed", "canceled"]);

/**
 * The refunds on one payment, by each refund's own status (docs.stripe.com/refunds), against the amount
 * received. A refund that is listed twice, that is not on this payment, or refunds of more than was
 * received contradict themselves: unknown.
 */
export function refundFacts(receivedMinor: number, intentId: string, list: unknown[]): RefundFacts {
  const unknown: RefundFacts = { state: "unknown", refunded_minor: 0, pending_minor: 0, refunds: [] };
  if (!Number.isInteger(receivedMinor) || receivedMinor <= 0) return unknown;
  const refunds: RefundFacts["refunds"] = [];
  const seen = new Set<string>();
  let refunded = 0, pending = 0, action = 0;
  for (const item of list) {
    const r = asRecord(item);
    if (!r || typeof r.id !== "string" || !r.id || seen.has(r.id) || (asRecord(r.payment_intent)?.id ?? r.payment_intent) !== intentId || !Number.isInteger(r.amount) || (r.amount as number) < 0 || typeof r.status !== "string") return unknown;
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
