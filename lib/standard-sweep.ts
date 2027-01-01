/** One database-clock timestamp and an indicator for an unreported gap. No Stripe, booking, mode or review data. */
import type { VercelRequest } from "../api/_types.js";

export const sweepHost = "hemmabo-mcp-server.vercel.app";
export const sweepProduction = () => process.env.VERCEL_ENV === "production" &&
  process.env.VERCEL_PROJECT_PRODUCTION_URL === sweepHost;

async function rpc(name: "standard_sweep_tick_v1" | "standard_sweep_fresh_v1" | "standard_sweep_observe_v2"): Promise<boolean> {
  const { SUPABASE_URL: url, SUPABASE_SERVICE_ROLE_KEY: key } = process.env;
  if (!sweepProduction() || !url || !/^https:\/\/[a-z]{20}\.supabase\.co\/?$/.test(url) ||
      !key || /\s/.test(key)) return false;
  try {
    const response = await fetch(new URL("/rest/v1/rpc/" + name, url), {
      method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(1500),
      headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: "{}",
    });
    return response.status === 200 && !response.redirected &&
      /^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "") &&
      await response.json() === true;
  } catch { return false; }
}

/** Called only after CRON_SECRET authentication and successful completion of the full sweep.
 * These Vercel request markers restrict what counts as a tick. They cannot authenticate a run. */
export async function recordScheduledSweep(req: VercelRequest): Promise<void> {
  if (!sweepProduction() || req.method !== "GET" || req.headers["user-agent"] !== "vercel-cron/1.0" ||
      (req.headers["x-vercel-cron-schedule"] !== undefined &&
       req.headers["x-vercel-cron-schedule"] !== "*/10 * * * *")) return;
  if (!await rpc("standard_sweep_tick_v1")) console.error(JSON.stringify({ event: "standard_sweep_tick_failed" }));
}

export const recentScheduledSweep = () => rpc("standard_sweep_fresh_v1");
// Only a scheduled check can observe a gap that ended between two polls.
export const observeScheduledSweep = () => rpc("standard_sweep_observe_v2");
