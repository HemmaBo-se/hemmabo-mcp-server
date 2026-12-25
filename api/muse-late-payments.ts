/**
 * Muse late payments — the floor that pays back a payment without a confirmed booking.
 *
 * Vercel Cron calls it every 10 minutes (vercel.json). While Muse's own lock and the test account's
 * lock are both closed (MUSE_BOOKING_ENABLED, MUSE_REVIEW_ENABLED) it answers before auth, a database
 * client or Stripe: nothing runs. The test environment is swept with its own database only. Open, only Vercel Cron (Authorization: Bearer CRON_SECRET) runs
 * sweepLatePayments; without CRON_SECRET every call is refused.
 */
import { timingSafeEqual } from "node:crypto";
import type { VercelRequest, VercelResponse } from "./_types.js";
import { museBookingOpen, sweepLatePayments } from "../lib/muse-booking.js";
import { MUSE_REVIEW_ENABLED, reviewEnvironment } from "../lib/muse-review.js";
import { museBookingDeps, museReviewBookingDeps } from "./mcp.js";

function authorized(req: VercelRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const header = req.headers?.authorization;
  const got = Buffer.from(typeof header === "string" ? header : "");
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Cache-Control", "no-store");
  const production = museBookingOpen();
  const review = MUSE_REVIEW_ENABLED && reviewEnvironment(process.env).ok;
  if (!production && !review) {
    res.status(200).json({ ran: false, reason: "muse_booking_closed" });
    return;
  }
  if (!authorized(req)) {
    res.status(401).json({ ran: false, reason: "unauthorized" });
    return;
  }
  // Each environment is swept with its own database and Stripe key; neither reads the other.
  const out: Record<string, unknown> = { ran: true };
  // Side by side, and one that fails never stops the other.
  const sweep = (deps: () => Parameters<typeof sweepLatePayments>[0]) =>
    (async () => sweepLatePayments(deps()))().catch((e) => {
      console.error(JSON.stringify({ event: "muse_sweep_failed", error: e instanceof Error ? e.message : String(e) }));
      return { failed: true };
    });
  await Promise.all([
    production && sweep(museBookingDeps).then((r) => { out.production = r; }),
    review && sweep(museReviewBookingDeps).then((r) => { out.review = r; }),
  ]);
  res.status(200).json(out);
}
