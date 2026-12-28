/**
 * Muse late payments — the floor that pays back a payment without a confirmed booking.
 *
 * Vercel Cron calls it every 10 minutes (vercel.json), and only Vercel Cron: without
 * Authorization: Bearer CRON_SECRET every call is refused before a database client or Stripe.
 * It runs whatever Muse's booking locks say (docs/adr/0023-muse-payment-lifecycle.md): a closed lock
 * stops new bookings, and a payment that has already started is still confirmed or paid back. With no
 * Muse booking to settle, it reads the database and never calls Stripe. The test environment is swept
 * with its own database and test key only. A sweep that could not run, could not store a result, missed
 * a payment that was due, or still needs a person, answers 500, so it shows as a failed cron run.
 */
import { timingSafeEqual } from "node:crypto";
import type { VercelRequest, VercelResponse } from "./_types.js";
import { sweepLatePayments, type SweepCounts } from "../lib/muse-booking.js";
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

/** Not a quiet run: a result was not stored, a payment was missed, or a case still needs a person. */
export const sweepFailed = (counts: SweepCounts): boolean => counts.failed > 0 || counts.unfinished > 0 || counts.attention_open > 0;

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Cache-Control", "no-store");
  if (!authorized(req)) {
    res.status(401).json({ ran: false, reason: "unauthorized" });
    return;
  }
  const review = MUSE_REVIEW_ENABLED && reviewEnvironment(process.env).ok;
  let failed = false;
  // Each environment is swept with its own database and Stripe key; neither reads the other.
  const out: Record<string, unknown> = { ran: true };
  // Side by side, and one that fails never stops the other.
  const sweep = (deps: () => Parameters<typeof sweepLatePayments>[0]) =>
    (async () => {
      const counts = await sweepLatePayments(deps());
      // A result that the database did not store is not a quiet run.
      if (counts.failed > 0) failed = true;
      if (sweepFailed(counts)) failed = true;
      return counts;
    })().catch((e) => {
      console.error(JSON.stringify({ event: "muse_sweep_failed", error: e instanceof Error ? e.message : String(e) }));
      failed = true;
      return { failed: true };
    });
  await Promise.all([
    sweep(museBookingDeps).then((r) => { out.production = r; }),
    review && sweep(museReviewBookingDeps).then((r) => { out.review = r; }),
  ]);
  res.status(failed ? 500 : 200).json(out);
}
