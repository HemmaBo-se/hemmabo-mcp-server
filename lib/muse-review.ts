/**
 * Meta's test account for the Muse booking tools (platform.muse.ai/docs §5.5).
 *
 * Meta asks for a dedicated test account whose access does not depend on SMS or e-mail codes,
 * magic links or interactive multifactor authentication, and for a way to test checkout without
 * real charges. The test account is one API key, sent as `Authorization: Bearer <key>` on
 * /mcp/muse. With it, and only with it:
 *   - the four booking tools are listed and run, even while Muse's lock (MUSE_BOOKING_ENABLED) is shut;
 *   - Stripe runs with the TEST key (STRIPE_TEST_SECRET_KEY, sk_test_/rk_test_ only): no real charge
 *     can happen, and a host whose Stripe account is live is refused (account mode check);
 *   - only the review domains (MUSE_REVIEW_DOMAINS, comma-separated) can be booked.
 * Every other caller of /mcp/muse is unchanged.
 *
 * Lock, code not environment: MUSE_REVIEW_ENABLED is false. Shut, no key opens anything. Opening it
 * is a CEO pull request, like the other locks. /acp/* (S22) is not touched by any of this.
 */
import { timingSafeEqual } from "node:crypto";
import type { MuseBookingDeps } from "./muse-booking.js";
import type { ToolResult } from "./tools-base.js";

export const MUSE_REVIEW_ENABLED = false;

/** A key shorter than this is treated as not set. */
export const MUSE_REVIEW_KEY_MIN_LENGTH = 32;

type Env = Record<string, string | undefined>;

/** True only for Meta's test key, and only while MUSE_REVIEW_ENABLED is open. */
export function museReviewCaller(authorization: unknown, env: Env, enabled: boolean = MUSE_REVIEW_ENABLED): boolean {
  if (!enabled) return false;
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
 * The review caller's dependencies: the production ones with the Stripe TEST key and a booking
 * limited to the review domains. A missing or live test key leaves the key empty, which the
 * booking tools refuse as payment_not_configured before any write.
 */
export function museReviewDeps(base: MuseBookingDeps, env: Env): MuseBookingDeps {
  const testKey = env.STRIPE_TEST_SECRET_KEY ?? "";
  const domains = reviewDomains(env);
  return {
    ...base,
    stripeKey: /^(sk|rk)_test_/.test(testKey) ? testKey : "",
    getOffer: async (stay) => {
      if (!domains.has(stay.domain)) return refused("The test account books only the review test property.");
      return base.getOffer(stay);
    },
  };
}
