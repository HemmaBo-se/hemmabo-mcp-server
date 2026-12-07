/**
 * Muse late payments — the floor that pays back a payment without a confirmed booking.
 *
 * Vercel Cron calls it every 10 minutes (vercel.json). While Muse's own lock is closed
 * (MUSE_BOOKING_ENABLED = false, lib/muse-booking.ts) it answers before auth, a database client
 * or Stripe: nothing runs. Open, only Vercel Cron (Authorization: Bearer CRON_SECRET) runs
 * sweepLatePayments; without CRON_SECRET every call is refused.
 */
import { timingSafeEqual } from "node:crypto";
import type { VercelRequest, VercelResponse } from "./_types.js";
import { museBookingOpen, sweepLatePayments } from "../lib/muse-booking.js";
import { museBookingDeps } from "./mcp.js";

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
  if (!museBookingOpen()) {
    res.status(200).json({ ran: false, reason: "muse_booking_closed" });
    return;
  }
  if (!authorized(req)) {
    res.status(401).json({ ran: false, reason: "unauthorized" });
    return;
  }
  const counts = await sweepLatePayments(museBookingDeps());
  res.status(200).json({ ran: true, ...counts });
}
