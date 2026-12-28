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
 *   - Returns 400 on verification failures and 500 on configuration or
 *     processing errors. A retry must pass the same checks as a first delivery.
 */

import type { VercelRequest, VercelResponse } from "./_types.js";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createHmac, timingSafeEqual } from "crypto";
import { notifyPaymentOps } from "../lib/muse-alerts.js";
import { MUSE_BOOKING_SOURCE, MUSE_EVENTS, settleFromEvent, type MuseBookingDeps } from "../lib/muse-booking.js";
import { museBookingDeps } from "./mcp.js";

const FIVE_MINUTES_S = 5 * 60;
const MAX_BODY_BYTES = 4_500_000;
const PLATFORM_EVENTS = new Set(["payment_intent.succeeded", "payment_intent.payment_failed", "charge.refunded", "charge.refund.updated"]);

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
    const token = part.trim();
    const separator = token.indexOf("=");
    if (separator <= 0) return null;
    const k = token.slice(0, separator), v = token.slice(separator + 1);
    if (k === "t") {
      if (timestamp !== null || !/^[1-9]\d*$/.test(v) || !Number.isSafeInteger(Number(v))) return null;
      timestamp = Number(v);
    } else if (k === "v1" && v) {
      signatures.push(v);
    }
  }
  if (timestamp === null || signatures.length === 0) return null;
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
  rawBody: string | Buffer,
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
    .update(`${parsed.timestamp}.`)
    .update(rawBody)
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
async function readRawBody(req: VercelRequest): Promise<Buffer> {
  // Read the stream before touching a framework's lazy JSON getter. Never
  // reconstruct signed bytes from a parsed object, even for an empty stream.
  if (req.aborted) throw new Error("Aborted webhook");
  if (typeof req[Symbol.asyncIterator] === "function" && !req.readableEnded) {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req) {
      if (!Buffer.isBuffer(chunk)) throw new Error("Expected raw webhook bytes");
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) throw new Error("Webhook body too large");
      chunks.push(chunk);
    }
    if (req.aborted) throw new Error("Aborted webhook");
    return Buffer.concat(chunks, bytes);
  }
  const body: unknown = req.body;
  const raw = typeof body === "string" ? Buffer.from(body) : body;
  if (!Buffer.isBuffer(raw) || raw.length > MAX_BODY_BYTES) throw new Error("Expected raw webhook bytes");
  return raw;
}

// ── Event dispatch ───────────────────────────────────────────────

interface StripeEvent {
  id: string;
  created?: number;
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
  const obj = event.data.object;

  const metadata = obj.metadata as Record<string, unknown> | undefined;
  const bookingId = metadata?.booking_id;

  // Direct charges can only be settled after reading the payment on the
  // host's account. A Connect event never falls through to the platform.
  if (event.account) {
    if (!MUSE_EVENTS.has(event.type)) return { status: "ignored" };
    const muse = deps.muse ?? (!deps.supabase ? museBookingDeps() : null);
    const status = muse ? await settleFromEvent({
      id: event.id, created: event.created, type: event.type, account: event.account,
      livemode: event.livemode, object: obj,
    }, muse) : "ignored";
    return { status, detail: status === "ok" ? "Muse booking settled from Stripe" : "direct charge on a host account: no Muse booking to settle" };
  }
  if (!PLATFORM_EVENTS.has(event.type) || metadata?.agent_checkout === "muse" || metadata?.payment_route === "direct_charge") {
    return { status: "ignored" };
  }

  const supabase = deps.supabase ?? getSupabase();
  switch (event.type) {
    case "payment_intent.succeeded":
    case "payment_intent.payment_failed": {
      if (typeof bookingId !== "string" || !bookingId) return { status: "ignored", detail: "no booking_id in metadata" };
      const paymentIntentId = obj.id;
      if (typeof paymentIntentId !== "string" || !paymentIntentId.startsWith("pi_")) return { status: "ignored", detail: "no payment_intent" };

      // Booking metadata can be absent, copied or stale. Check the source
      // stored on the row even if the event carries no Muse marker.
      const { data: existing, error: readErr } = await supabase
        .from("bookings")
        .select("status, source")
        .eq("id", bookingId)
        .maybeSingle();
      if (readErr) throw new Error(`Supabase read failed: ${readErr.message}`);
      if (!existing) return { status: "ignored", detail: "no booking row" };
      if (existing.source === MUSE_BOOKING_SOURCE) return { status: "ignored", detail: "connected booking" };

      // ADR 0006: retries are harmless and a late success or failure never
      // overwrites a terminal state. Keep the two distinct alarms for ops.
      const succeeded = event.type === "payment_intent.succeeded";
      const target = succeeded ? "confirmed" : "cancelled";
      const currentStatus = existing.status ?? "unknown";
      if (currentStatus === target) {
        return { status: "ok", detail: `already ${target} (idempotent redelivery)` };
      }
      if (currentStatus !== "pending") {
        console.warn(JSON.stringify({
          event: succeeded ? "webhook_succeeded_on_non_confirmable_booking" : "webhook_payment_failed_on_non_cancellable_booking",
          stripeEventId: event.id,
          bookingId,
          currentStatus,
          paymentIntentId,
          ts: new Date().toISOString(),
        }));
        return { status: "ignored", detail: `booking status '${currentStatus}' is not ${succeeded ? "confirmable" : "cancellable"}` };
      }

      // Compare both status and source at write time. Older platform rows
      // can have a NULL source, which requires IS NULL in PostgREST.
      const transition = succeeded
        ? supabase.from("bookings").update({ status: "confirmed", stripe_payment_intent_id: paymentIntentId })
        : supabase.from("bookings").update({ status: "cancelled" });
      const update = transition.eq("id", bookingId).eq("status", "pending");
      const { error } = await (existing.source === null ? update.is("source", null) : update.eq("source", existing.source));
      if (error) throw new Error(`Supabase update failed: ${error.message}`);
      return { status: "ok" };
    }

    case "charge.refunded": {
      // For refunds, Stripe sends a Charge object with refunds list. The
      // PaymentIntent is on .payment_intent. We map back to booking via
      // stripe_payment_intent_id (set on the booking when the charge was
      // created).
      const paymentIntentId = obj.payment_intent;
      if (typeof paymentIntentId !== "string" || !paymentIntentId.startsWith("pi_")) return { status: "ignored", detail: "no payment_intent on charge" };
      const refunds = (obj.refunds as { data?: { id: string }[] } | undefined)?.data ?? [];
      const latestRefund = refunds[refunds.length - 1];
      const { error } = await supabase
        .from("bookings")
        .update({
          status: "cancelled",
          refund_status: "succeeded",
          refund_id: latestRefund?.id ?? null,
          refund_error: null,
        })
        .eq("stripe_payment_intent_id", paymentIntentId)
        .or(`source.is.null,source.neq.${MUSE_BOOKING_SOURCE}`);
      if (error) throw new Error(`Supabase update failed: ${error.message}`);
      return { status: "ok" };
    }

    case "charge.refund.updated": {
      if (obj.status !== "failed") return { status: "ignored" };
      const paymentIntentId = obj.payment_intent;
      if (typeof paymentIntentId !== "string" || !paymentIntentId.startsWith("pi_")) return { status: "ignored", detail: "no payment_intent on refund" };
      const { error } = await supabase
        .from("bookings")
        .update({
          refund_status: "failed",
          refund_id: obj.id ?? null,
          refund_error: obj.failure_reason ?? obj.failure_message ?? "unknown",
        })
        .eq("stripe_payment_intent_id", paymentIntentId)
        .or(`source.is.null,source.neq.${MUSE_BOOKING_SOURCE}`);
      if (error) throw new Error(`Supabase update failed: ${error.message}`);
      return { status: "ok" };
    }

    default:
      return { status: "ignored", detail: `unhandled event type: ${event.type}` };
  }
}

// ── HTTP handler ─────────────────────────────────────────────────

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const connect = process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
  if ((!secret && !connect) || secret === connect || [secret, connect].some(value => value && /\s/.test(value))) {
    console.error("Stripe webhook signing contexts are missing or not distinct");
    return res.status(500).json({ error: "Webhook not configured" });
  }

  const sig = req.headers["stripe-signature"];
  if (typeof sig !== "string" || (req.headersDistinct?.["stripe-signature"]?.length ?? 0) > 1) {
    return res.status(400).json({ error: "Invalid signature" });
  }

  let rawBody: Buffer;
  try {
    rawBody = await readRawBody(req);
  } catch {
    return res.status(400).json({ error: "Could not read body" });
  }

  // These are independent destinations. A valid signature for one never
  // authorizes dispatch to the other. Stripe can rotate a destination's
  // key (multiple v1 values), but the request must match just one scope.
  const now = Math.floor(Date.now() / 1000);
  const platformOk = !!secret && verifyStripeSignature(rawBody, sig, secret, now).valid;
  const connectOk = !!connect && verifyStripeSignature(rawBody, sig, connect, now).valid;
  if (platformOk === connectOk) return res.status(400).json({ error: "Invalid signature" });

  let event: StripeEvent;
  try {
    event = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody)) as StripeEvent;
  } catch {
    return res.status(400).json({ error: "Invalid JSON" });
  }

  if (!event?.data?.object || typeof event.data.object !== "object" || Array.isArray(event.data.object) ||
      typeof event.id !== "string" || !event.id.trim() || typeof event.type !== "string" || !event.type.trim()) {
    return res.status(400).json({ error: "Invalid event" });
  }
  const hostEvent = "account" in event;
  if (hostEvent ? (!connectOk || typeof event.account !== "string" || !/^acct_[a-zA-Z0-9]+$/.test(event.account)) : !platformOk) {
    return res.status(400).json({ error: "Invalid event scope" });
  }

  if ((hostEvent ? MUSE_EVENTS : PLATFORM_EVENTS).has(event.type)) {
    const obj = event.data.object;
    if (typeof event.livemode !== "boolean" || ("livemode" in obj && obj.livemode !== event.livemode)) {
      return res.status(400).json({ error: "Invalid event mode" });
    }
    // A Connect destination can receive test deliveries in production.
    // Never use the other mode's data or route these to the review tenant.
    const key = /^(?:sk|rk)_(live|test)_\S+$/.exec(process.env.STRIPE_SECRET_KEY ?? "");
    if (!key) {
      if (hostEvent) await notifyPaymentOps("connect", "unknown");
      return res.status(500).json({ error: "Webhook mode not configured" });
    }
    if (event.livemode !== (key[1] === "live")) {
      return res.status(200).json({ received: true, event_id: event.id, status: "ignored" });
    }

    const kind = event.type.startsWith("payment_intent.") ? "payment_intent" : event.type === "charge.refunded" ? "charge" : "refund";
    if ("object" in obj && obj.object !== kind) return res.status(400).json({ error: "Invalid payment object" });
    // Handle a Stripe expandable reference without trusting the embedded
    // payment state. The Connect path still reads it on the host account.
    if (kind !== "payment_intent" && obj.payment_intent && typeof obj.payment_intent === "object") {
      const expanded = obj.payment_intent as Record<string, unknown>;
      if (expanded.object !== "payment_intent" || expanded.livemode !== event.livemode || !expanded.id) {
        return res.status(400).json({ error: "Invalid payment reference" });
      }
      obj.payment_intent = expanded.id;
    }
    const pi = kind === "payment_intent" ? obj.id : obj.payment_intent;
    if ((kind === "payment_intent" || pi != null) && (typeof pi !== "string" || !/^pi_[a-zA-Z0-9_]+$/.test(pi))) {
      return res.status(400).json({ error: "Invalid payment reference" });
    }
  }

  try {
    const result = await handleEvent(event);
    return res.status(200).json({ received: true, event_id: event.id, ...result });
  } catch {
    // Re-throw to Stripe by returning 500 — Stripe will retry. We log so
    // the failure is observable.
    console.error(JSON.stringify({ event: "stripe_webhook_processing_failed", type: event.type }));
    if (hostEvent) await notifyPaymentOps("connect", event.livemode ? "live" : "test");
    return res.status(500).json({ error: "Webhook processing failed" });
  }
}

// Disable Vercel's default body parser so we can read the raw bytes
// Stripe signed. See https://vercel.com/docs/functions/edge-functions/edge-runtime#api-routes
export const config = {
  api: { bodyParser: false },
};
