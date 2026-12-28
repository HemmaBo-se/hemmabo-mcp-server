/**
 * Legacy test infrastructure for the dormant payment pilot. The discovery
 * endpoint has no review credentials or booking dispatcher. Its scheduled
 * review sweep is disabled too. Do not pass account secrets to discovery.
 */
import { timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { MuseBookingDeps } from "./muse-booking.js";
import { requestConfirmationEmail } from "./muse-booking.js";
import type { ToolResult } from "./tools-base.js";

export const MUSE_REVIEW_ENABLED = false;

/** A key shorter than this is treated as not set. */
export const MUSE_REVIEW_KEY_MIN_LENGTH = 32;

type Env = Record<string, string | undefined>;

function normUrl(u: string | undefined): string {
  return (u ?? "").trim().toLowerCase().replace(/\/+$/, "");
}

/** The test environment's settings, or why it does not exist. Production's values are never accepted. */
export function reviewEnvironment(env: Env):
  | { ok: true; url: string; serviceKey: string; anonKey: string; stripeKey: string; domains: Set<string> }
  | { ok: false; reason: string } {
  const url = normUrl(env.MUSE_REVIEW_SUPABASE_URL);
  const serviceKey = env.MUSE_REVIEW_SUPABASE_SERVICE_ROLE_KEY ?? "";
  const anonKey = env.MUSE_REVIEW_SUPABASE_ANON_KEY ?? "";
  const stripeKey = env.STRIPE_TEST_SECRET_KEY ?? "";
  const domains = reviewDomains(env);
  if (!/^https:\/\/[a-z0-9.-]+$/.test(url)) return { ok: false, reason: "no test database" };
  if (url === normUrl(env.SUPABASE_URL)) return { ok: false, reason: "the test database is production's" };
  if (!serviceKey || serviceKey === env.SUPABASE_SERVICE_ROLE_KEY) return { ok: false, reason: "no own service key" };
  if (!anonKey || anonKey === env.SUPABASE_ANON_KEY) return { ok: false, reason: "no own anon key" };
  if (!/^(sk|rk)_test_/.test(stripeKey)) return { ok: false, reason: "no Stripe test key" };
  if (domains.size === 0) return { ok: false, reason: "no review domain" };
  return { ok: true, url, serviceKey, anonKey, stripeKey, domains };
}

/**
 * True only for Meta's test key, only while MUSE_REVIEW_ENABLED is open, and only when the separate
 * test environment is fully configured.
 */
export function museReviewCaller(authorization: unknown, env: Env, enabled: boolean = MUSE_REVIEW_ENABLED): boolean {
  if (!enabled) return false;
  if (!reviewEnvironment(env).ok) return false;
  const key = env.MUSE_REVIEW_API_KEY;
  if (typeof key !== "string" || key.length < MUSE_REVIEW_KEY_MIN_LENGTH) return false;
  if (typeof authorization !== "string") return false;
  const got = Buffer.from(authorization);
  const want = Buffer.from(`Bearer ${key}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

export function reviewDomains(env: Env): Set<string> {
  return new Set(
    (env.MUSE_REVIEW_DOMAINS ?? "")
      .split(",")
      .map((d) => d.trim().toLowerCase().replace(/^www\./, "").replace(/\.$/, ""))
      .filter(Boolean),
  );
}

function refused(message: string): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify({ error: "review_domain_only", message }) }], isError: true };
}

/**
 * The test account's dependencies, built from the test environment alone: nothing is taken from
 * production's dependencies except the public offer reader. Null when the environment is not complete.
 */
export function museReviewDeps(
  env: Env,
  parts: {
    createClient: (url: string, key: string) => SupabaseClient;
    fetch: typeof fetch;
    getOffer: MuseBookingDeps["getOffer"];
  },
): MuseBookingDeps | null {
  const cfg = reviewEnvironment(env);
  if (!cfg.ok) return null;
  return {
    db: parts.createClient(cfg.url, cfg.serviceKey),
    stripeKey: cfg.stripeKey,
    fetch: parts.fetch,
    getOffer: async (stay) => {
      if (!cfg.domains.has(stay.domain)) return refused("The test account books only the review test property.");
      return parts.getOffer(stay);
    },
    supabaseUrl: cfg.url,
    supabaseAnonKey: cfg.anonKey,
    // The test environment's own notifications; no channel manager.
    afterConfirmed: async (_propertyId, bookingId, tell) => {
      if (tell?.receipt === false) return;
      const result = await requestConfirmationEmail(
        (input, init) => parts.fetch(input, init),
        `${cfg.url}/functions/v1/send-agent-booking-confirmation`,
        cfg.serviceKey,
        bookingId,
      );
      if (!result.done) console.warn("[muse-review] test notification not settled", { bookingId, ...result });
    },
  };
}
