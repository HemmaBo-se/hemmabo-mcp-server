/**
 * Boundary to the node's cancel-booking function. A successful cancellation
 * and a completed refund are separate facts. Only a quote leaves the booking
 * alone. Do not copy upstream messages, Stripe IDs or arbitrary fields into MCP.
 */
type Facts = Record<string, unknown>;
type Answer = { facts: Facts } | { error: string; message: string };

export const CANCEL_UNKNOWN = {
  error: "cancel_unreachable",
  message: "The cancellation outcome is unknown. Check the booking status with hemmabo_get_booking before trying again. A cancelled booking alone does not establish a completed refund.",
} as const;

// Only two-decimal currencies are admitted when a Muse booking is created.
// Check the round trip, so 0.29 is valid but a fraction of a cent is not.
export function validRefundAmount(amount: unknown): amount is number {
  if (typeof amount !== "number" || amount < 0) return false;
  const minor = Math.round(amount * 100);
  return Number.isSafeInteger(minor) && minor / 100 === amount;
}

// Match the node's pre-cancellation refusals by both HTTP status and code.
// An unrecognised error may have occurred after the cancellation took effect.
const refusals = new Map<string, [number, string]>([
  ["INVALID_APPROVED_REFUND", [400, "The approved refund amount is invalid."]],
  ["INVALID_STATE_TRANSITION", [409, "The booking cannot be cancelled in its current state. Check its status."]],
  ["BOOKING_CHANGED", [409, "The booking changed. Check its status and request a new quote."]],
  ["REFUND_CHANGED", [409, "The refund changed. The booking was not cancelled by this request. A new quote and approval are required."]],
  ["PAYMENT_ORIGIN_UNKNOWN", [409, "The payment account could not be verified."]],
  ["TEST_MODE_ONLY", [409, "The host's refund service is unavailable."]],
  ["DIRECT_CHARGE_SURCHARGE_UNSUPPORTED", [409, "The host's refund service cannot cancel this booking."]],
  ["PAYMENT_UNKNOWN", [502, "The payment could not be verified."]],
  ["REFUND_POLICY_UNKNOWN", [502, "The cancellation terms could not be verified."]],
  ["CHECK_IN_TIME_UNKNOWN", [502, "The arrival time could not be verified."]],
]);

export function cancellationAnswer(
  status: number, reply: Facts | null, bookingId: string, currency: unknown, approved: number | undefined,
): Answer {
  if (!reply) return CANCEL_UNKNOWN;
  if (reply.success === false) {
    if (status === 404 && reply.code === undefined) {
      return { error: "cancel_refused", message: "The cancellation service could not find this booking." };
    }
    if (typeof reply.code !== "string") return CANCEL_UNKNOWN;
    const refusal = refusals.get(reply.code);
    if (!refusal || refusal[0] !== status) return CANCEL_UNKNOWN;
    return { error: reply.code, message: refusal[1] };
  }
  const { refundAmount, refundPercent, paidAmount } = reply;
  if (status !== 200 || reply.success !== true || reply.error != null || reply.code != null ||
      typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency) || reply.currency !== currency ||
      !validRefundAmount(refundAmount) || typeof refundPercent !== "number" ||
      !Number.isInteger(refundPercent) || refundPercent < 0 || refundPercent > 100) return CANCEL_UNKNOWN;

  const base = { booking_id: bookingId, success: true, refundAmount, refundPercent, currency };
  if (approved === undefined) {
    if (reply.quote !== true || reply.refundComplete !== undefined || !validRefundAmount(paidAmount) ||
        Math.round(Math.round(paidAmount * 100) * refundPercent / 100) !== Math.round(refundAmount * 100)) {
      return CANCEL_UNKNOWN;
    }
    const { hoursUntilCheckIn, clock } = reply;
    return { facts: {
      ...base, quote_only: true, quote: true, paidAmount,
      hoursUntilCheckIn: Number.isSafeInteger(hoursUntilCheckIn) ? hoursUntilCheckIn : null,
      clock: clock === "house" || clock === "utc" ? clock : null,
    } };
  }

  // The node allocates each minor unit to exactly one of these four buckets.
  const { refundedAmount, refundPending, refundActionRequired, refundOutstanding, refundComplete } = reply;
  const parts = [refundedAmount, refundPending, refundActionRequired, refundOutstanding];
  if (reply.quote !== undefined || approved !== refundAmount || !parts.every(validRefundAmount) ||
      parts.reduce((sum, part) => sum + Math.round(part * 100), 0) !== Math.round(approved * 100) ||
      refundComplete !== (refundedAmount === approved)) return CANCEL_UNKNOWN;
  return { facts: {
    ...base, quote_only: false, refundedAmount, refundPending, refundActionRequired, refundOutstanding, refundComplete,
  } };
}
