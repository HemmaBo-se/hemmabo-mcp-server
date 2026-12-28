/**
 * Stripe webhook handler — authoritative Stripe-event reconciliation path
 * for payment and refund state on bookings.
 *
 * ADR 0006 supersedes ADR 0002's old webhook-only claim for
 * bookings.status = confirmed. The current ACP complete path may also write
 * confirmed after Stripe confirms the payment intent. This webhook remains
 * authoritative for Stripe-sent event reconciliation and refund_status.
 *
 * Events handled:
 *   - payment_intent.succeeded     → bookings.status = 'confirmed'
 *   - payment_intent.payment_failed → bookings.status = 'cancelled'
 *   - charge.refunded              → bookings.refund_status = 'succeeded'
 *   - charge.refund.updated        → may set 'failed'
 *
 * On a host's connected account (event.account), the payment and refund events of a Muse booking make this
 * server read that payment at Stripe (settleFromEvent). Such events come from an endpoint of their own in
 * Stripe, for connected accounts, with its own signing secret: STRIPE_CONNECT_WEBHOOK_SECRET. Until it is
 * set, only the check every ten minutes (api/muse-late-payments.ts) finds them.
 *
 * Chargeback boundary:
 *   - charge.dispute.created is not handled by HemmaBo. Stripe chargebacks
 *     are operated by the host in the host's Stripe Dashboard. Do not model
 *     disputes as bookings.status or as a HemmaBo-owned dispute workflow.
 *
 * Endpoint: POST /api/stripe-webhook
 * Vercel rewrite: see vercel.json. Configure the URL in Stripe Dashboard
 * → Developers → Webhooks → "Add endpoint" and copy the signing secret
 * into STRIPE_WEBHOOK_SECRET on Vercel.
 *
 * Security:
 *   - Verifies Stripe-Signature using HMAC-SHA256 with timingSafeEqual.
 *   - Rejects timestamps older than 5 minutes (replay protection per
 *     Stripe's signature spec).
 *   - Returns 400 on any verification failure. Never 401 — Stripe retries
 *     on non-2xx, and we don't want it to retry on signature failures.
 */

import type { VercelRequest, VercelResponse } from "./_types.js";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createHmac, timingSafeEqual } from "crypto";
import { MUSE_EVENTS, settleFromEvent, type MuseBookingDeps } from "../lib/muse-booking.js";
import { museBookingDeps } from "./mcp.js";

const FIVE_MINUTES_S = 5 * 60;

// ── Supabase ─────────────────────────────────────────────────────

function getSupabase() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
  return createClient(url, key);
}

// ── Signature verification ───────────────────────────────────────

/**
 * Parse the Stripe-Signature header: "t=1234567890,v1=hex,v1=hex,v0=hex".
 */
function parseSignatureHeader(header: string): { timestamp: number; signatures: string[] } | null {
  const parts = header.split(",");
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of parts) {
    const [k, v] = part.split("=", 2);
    if (k === "t") {
      timestamp = Number(v);
    } else if (k === "v1" && v) {
      signatures.push(v);
    }
  }
  if (timestamp === null || Number.isNaN(timestamp) || signatures.length === 0) return null;
  return { timestamp, signatures };
}

/**
 * Constant-time compare two hex-encoded HMAC signatures.
 */
function safeCompareHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

/**
 * Verify a Stripe webhook signature against the raw request body.
 * Exported for the contract test (uses the same code, no shortcut).
 *
 * `nowSeconds` is injectable so tests can run with a fixed clock.
 */
export function verifyStripeSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): { valid: true } | { valid: false; reason: string } {
  if (!signatureHeader) return { valid: false, reason: "Missing Stripe-Signature header" };

  const parsed = parseSignatureHeader(signatureHeader);
  if (!parsed) return { valid: false, reason: "Malformed Stripe-Signature header" };

  if (Math.abs(nowSeconds - parsed.timestamp) > FIVE_MINUTES_S) {
    return { valid: false, reason: "Signature timestamp outside tolerance window" };
  }

  const expected = createHmac("sha256", secret)
    .update(`${parsed.timestamp}.${rawBody}`)
    .digest("hex");

  for (const sig of parsed.signatures) {
    if (safeCompareHex(sig, expected)) return { valid: true };
  }
  return { valid: false, reason: "No matching signature" };
}

// ── Raw body reader ──────────────────────────────────────────────

/**
 * Vercel's default body parser converts JSON before we see it, which
 * breaks signature verification because Stripe signs the exact bytes
 * sent. We must read the raw stream ourselves.
 */
async function readRawBody(req: VercelRequest): Promise<string> {
  // If a previous middleware already parsed the body, fall back to JSON
  // stringify. This is a degraded path used only in tests; in prod the
  // route is configured with bodyParser disabled (see export config).
  if (typeof req.body === "string") return req.body;
  if (Buffer.isBuffer(req.body)) return req.body.toString("utf8");
  if (req.body && typeof req.body === "object") return JSON.stringify(req.body);

  return await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = req as any;
    r.on("data", (c: Buffer) => chunks.push(c));
    r.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    r.on("error", reject);
  });
}

// ── Event dispatch ───────────────────────────────────────────────

interface StripeEvent {
  id: string;
  type: string;
  /** The connected account the event happened on. Absent on the platform's own events. */
  account?: string;
  livemode?: boolean;
  data: { object: Record<string, unknown> };
}

export async function handleEvent(
  event: StripeEvent,
  deps: { supabase?: SupabaseClient; muse?: MuseBookingDeps } = {},
): Promise<{ status: "ok" | "ignored"; detail?: string }> {
  const supabase = deps.supabase ?? getSupabase();
  const obj = event.data.object;

  // PaymentIntent metadata.booking_id is the canonical link from Stripe to
  // our bookings table. createCheckout() in api/acp.ts sets it. If it's
  // missing, we cannot route the event safely — log and ignore.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const metadata = (obj as any).metadata as Record<string, string> | undefined;
  const bookingId = metadata?.booking_id;

  // The bookings this handler settles are charged on the platform account. A direct charge on a host's
  // account (Muse) is settled by reading Stripe itself (lib/muse-booking.ts, ADR 0023): amount, currency,
  // account and refunds are checked there. The event only says which payment to look at.
  if (event.account || metadata?.agent_checkout === "muse") {
    const muse = deps.muse ?? (event.account && MUSE_EVENTS.has(event.type) && !deps.supabase ? museBookingDeps() : null);
    const status = muse ? await settleFromEvent({ type: event.type, account: event.account, livemode: event.livemode, object: obj }, muse) : "ignored";
    return { status, detail: status === "ok" ? "Muse booking settled from Stripe" : "direct charge on a host account: no Muse booking to settle" };
  }

  switch (event.type) {
    case "payment_intent.succeeded": {
      if (!bookingId) return { status: "ignored", detail: "no booking_id in metadata" };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const paymentIntentId = (obj as any).id as string;

      // Transition guard (ADR 0006): this event is authoritative, but Stripe can
      // deliver it LATE or REDELIVER it. Without a guard a succeeded event could
      // flip an already-CANCELLED booking back to confirmed — resurrecting a stay
      // the guest/host already ended (the exact race api/acp.ts cancel warns
      // about). Read the current status first; only a booking still awaiting
      // payment may be confirmed by this event.
      const { data: existing, error: readErr } = await supabase
        .from("bookings")
        .select("status")
        .eq("id", bookingId)
        .maybeSingle();
      if (readErr) throw new Error(`Supabase read failed: ${readErr.message}`);
      if (!existing) return { status: "ignored", detail: `no booking row for ${bookingId}` };
      const currentStatus = (existing as { status?: string }).status ?? "unknown";

      // Already confirmed → idempotent redelivery, nothing to do.
      if (currentStatus === "confirmed") {
        return { status: "ok", detail: "already confirmed (idempotent redelivery)" };
      }

      // Only "pending" is confirmable. A cancelled (or any other non-pending /
      // terminal) booking is NOT resurrected. Fail-closed & LOUD: record the
      // anomaly with the PaymentIntent id so ops can reconcile — a charge that
      // actually settled against a cancelled stay may need a manual refund — but
      // do NOT write status=confirmed and do NOT touch the terminal row.
      if (currentStatus !== "pending") {
        console.warn(
          JSON.stringify({
            event: "webhook_succeeded_on_non_confirmable_booking",
            stripeEventId: event.id,
            bookingId,
            currentStatus,
            paymentIntentId,
            ts: new Date().toISOString(),
          })
        );
        return { status: "ignored", detail: `booking status '${currentStatus}' is not confirmable from a succeeded event` };
      }

      // pending → confirmed, persisting the PaymentIntent id as the refund/cancel
      // link (relevant + safe here). The `.eq("status","pending")` compare-and-set
      // closes the tiny window where a cancel lands between the read above and
      // this write: it can only ever move a still-pending row.
      const { error } = await supabase
        .from("bookings")
        .update({ status: "confirmed", stripe_payment_intent_id: paymentIntentId })
        .eq("id", bookingId)
        .eq("status", "pending");
      if (error) throw new Error(`Supabase update failed: ${error.message}`);
      return { status: "ok" };
    }

    case "payment_intent.payment_failed": {
      if (!bookingId) return { status: "ignored", detail: "no booking_id in metadata" };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const paymentIntentId = (obj as any).id as string;

      // Transition guard (mirrors the payment_intent.succeeded guard, ADR 0006):
      // Stripe delivers events at-least-once and can deliver them late. A failed
      // payment must only cancel a booking that is still AWAITING payment — it
      // must never overwrite a booking that already reached confirmed (money
      // settled) or another terminal state. Read the current status first.
      const { data: existing, error: readErr } = await supabase
        .from("bookings")
        .select("status")
        .eq("id", bookingId)
        .maybeSingle();
      if (readErr) throw new Error(`Supabase read failed: ${readErr.message}`);
      if (!existing) return { status: "ignored", detail: `no booking row for ${bookingId}` };
      const currentStatus = (existing as { status?: string }).status ?? "unknown";

      // Already cancelled → idempotent redelivery, nothing to do.
      if (currentStatus === "cancelled") {
        return { status: "ok", detail: "already cancelled (idempotent redelivery)" };
      }

      // Only a still-pending booking may be cancelled by a failed payment. A
      // confirmed / completed / other terminal booking is NOT overwritten.
      // Fail-closed & LOUD: record the anomaly with the PaymentIntent id so ops
      // can reconcile, but do NOT write and do NOT touch the terminal row.
      if (currentStatus !== "pending") {
        console.warn(
          JSON.stringify({
            event: "webhook_payment_failed_on_non_cancellable_booking",
            stripeEventId: event.id,
            bookingId,
            currentStatus,
            paymentIntentId,
            ts: new Date().toISOString(),
          })
        );
        return { status: "ignored", detail: `booking status '${currentStatus}' is not cancellable from a payment_failed event` };
      }

      // pending → cancelled. The `.eq("status","pending")` compare-and-set closes
      // the window where a confirm lands between the read above and this write:
      // it can only ever move a still-pending row, never a freshly-confirmed one.
      const { error } = await supabase
        .from("bookings")
        .update({ status: "cancelled" })
        .eq("id", bookingId)
        .eq("status", "pending");
      if (error) throw new Error(`Supabase update failed: ${error.message}`);
      return { status: "ok" };
    }

    case "charge.refunded": {
      // For refunds, Stripe sends a Charge object with refunds list. The
      // PaymentIntent is on .payment_intent. We map back to booking via
      // stripe_payment_intent_id (set on the booking when the charge was
      // created).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const paymentIntentId = (obj as any).payment_intent as string | undefined;
      if (!paymentIntentId) return { status: "ignored", detail: "no payment_intent on charge" };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const refunds = ((obj as any).refunds?.data ?? []) as Array<{ id: string; status: string }>;
      const latestRefund = refunds[refunds.length - 1];
      const { error } = await supabase
        .from("bookings")
        .update({
          status: "cancelled",
          refund_status: "succeeded",
          refund_id: latestRefund?.id ?? null,
          refund_error: null,
        })
        .eq("stripe_payment_intent_id", paymentIntentId);
      if (error) throw new Error(`Supabase update failed: ${error.message}`);
      return { status: "ok" };
    }

    case "charge.refund.updated": {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const refund = obj as any;
      if (refund.status !== "failed") return { status: "ignored", detail: `refund status: ${refund.status}` };
      const paymentIntentId = refund.payment_intent as string | undefined;
      if (!paymentIntentId) return { status: "ignored", detail: "no payment_intent on refund" };
      const { error } = await supabase
        .from("bookings")
        .update({
          refund_status: "failed",
          refund_id: refund.id ?? null,
          refund_error: refund.failure_reason ?? refund.failure_message ?? "unknown",
        })
        .eq("stripe_payment_intent_id", paymentIntentId);
      if (error) throw new Error(`Supabase update failed: ${error.message}`);
      return { status: "ok" };
    }

    default:
      return { status: "ignored", detail: `unhandled event type: ${event.type}` };
  }
}

// ── HTTP handler ─────────────────────────────────────────────────

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const connect = process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
  if ((!secret && !connect) || (secret && connect && secret === connect)) {
    console.error("Stripe webhook signing contexts are missing or not distinct");
    return res.status(500).json({ error: "Webhook not configured" });
  }

  let rawBody: string;
  try {
    rawBody = await readRawBody(req);
  } catch {
    return res.status(400).json({ error: "Could not read body" });
  }

  const sig = req.headers["stripe-signature"];
  const sigHeader = Array.isArray(sig) ? sig[0] : sig;
  // These are independent destinations. A valid signature for one never
  // authorizes dispatch to the other. Neither requires provisioning both.
  const platformOk = secret && verifyStripeSignature(rawBody, sigHeader, secret).valid;
  const connectOk = connect && verifyStripeSignature(rawBody, sigHeader, connect).valid;
  if (!platformOk && !connectOk) return res.status(400).json({ error: "Invalid signature" });

  let event: StripeEvent;
  try {
    event = JSON.parse(rawBody) as StripeEvent;
  } catch {
    return res.status(400).json({ error: "Invalid JSON" });
  }

  if (!event || !event.data?.object || typeof event.id !== "string" || typeof event.type !== "string") {
    return res.status(400).json({ error: "Invalid event" });
  }
  const hostEvent = "account" in event;
  if (hostEvent ? (!connectOk || typeof event.account !== "string" || !/^acct_[a-zA-Z0-9]+$/.test(event.account)) : !platformOk) {
    return res.status(400).json({ error: "Invalid event scope" });
  }

  try {
    const result = await handleEvent(event);
    return res.status(200).json({ received: true, event_id: event.id, ...result });
  } catch {
    // Re-throw to Stripe by returning 500 — Stripe will retry. We log so
    // the failure is observable.
    console.error(JSON.stringify({ event: "stripe_webhook_processing_failed", type: event.type }));
    return res.status(500).json({ error: "Webhook processing failed" });
  }
}

// Disable Vercel's default body parser so we can read the raw bytes
// Stripe signed. See https://vercel.com/docs/functions/edge-functions/edge-runtime#api-routes
export const config = {
  api: { bodyParser: false },
};
