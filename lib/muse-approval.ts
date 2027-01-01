/**
 * Private test checkout only. The guest page authenticates the session, verifies
 * a deliberate same-origin POST and supplies the booking entirely from its own
 * trusted state. Nothing here is an MCP action or a public route.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { bookStay, getPaymentOptions, GUEST_LANGUAGES, MUSE_BOOKING_TOOLS, pilotAttempt, type MuseBookingDeps } from "./muse-booking.js";
import { fingerprint } from "./idempotency.js";
import type { ToolResult } from "./tools-base.js";

/** One active preview per session. Claim must atomically compare AND delete. */
export interface ApprovalStore {
  save(key: string, value: string, ttlMs: number): Promise<boolean>;
  claim(key: string, value: string): Promise<boolean>;
}

export interface ApprovalSession {
  sessionId: string; // high-entropy server-issued guest session identifier
  secret: string; // independent, high-entropy server secret
  expiresAt: number; // fixed session deadline on the server clock, in milliseconds
  seller: Readonly<{ domain: string; label: string }>;
  store: ApprovalStore;
}

type Fields = Record<string, unknown>;
const MAX_AGE = 10 * 60_000;
const bookingFields = new Set(Object.keys(MUSE_BOOKING_TOOLS[1].inputSchema.properties));

function result(structuredContent: Fields, isError = false): ToolResult {
  return { structuredContent, content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    ...(isError ? { isError: true } : {}) };
}

function refused() {
  // Even an exception after submission must not imply that another attempt is safe.
  return result({ error: "payment_not_confirmed" }, true);
}

function scope(input: Fields, dependencies: MuseBookingDeps, session: ApprovalSession) {
  // Snapshot before the first await. Everything bound below is a scalar.
  const args = { ...input };
  const deps = { ...dependencies };
  const { secret, sessionId, expiresAt, store } = session;
  const { domain, label } = session.seller;
  const now = () => (deps.now?.() ?? new Date()).getTime();
  if (deps.pilot || deps.paymentReview || typeof deps.stripeKey !== "string" ||
      !/^(sk|rk)_test_[A-Za-z0-9_]+$/.test(deps.stripeKey) ||
      typeof secret !== "string" || secret.trim().length < 32 || secret === sessionId ||
      typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(sessionId) ||
      !Number.isSafeInteger(expiresAt) || !(now() < expiresAt) ||
      typeof domain !== "string" || !domain || args.domain !== domain ||
      typeof label !== "string" || !/^Host [1-9]\d{0,2}$/.test(label) ||
      Object.keys(args).some(k => !bookingFields.has(k)) ||
      typeof args.checkIn !== "string" || typeof args.checkOut !== "string" ||
      typeof args.guests !== "number" || !Number.isInteger(args.guests) ||
      typeof args.quoted_total !== "number" || !Number.isFinite(args.quoted_total) || args.quoted_total <= 0 ||
      typeof args.currency !== "string" || !/^[A-Z]{3}$/.test(args.currency) ||
      typeof args.guest_name !== "string" || !args.guest_name.trim() || args.guest_name.length > 200 ||
      typeof args.guest_email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(args.guest_email) || args.guest_email.length > 320 ||
      (args.guest_phone !== undefined && (typeof args.guest_phone !== "string" || args.guest_phone.length > 40)) ||
      (args.guest_language !== undefined && !GUEST_LANGUAGES.some(language => language === args.guest_language)) ||
      typeof args.payment_token !== "string" || !/^spt_\S+$/.test(args.payment_token) ||
      typeof args.request_id !== "string" || !/^[A-Za-z0-9._:-]{1,100}$/.test(args.request_id)) return;

  const attempt = pilotAttempt(args);
  const mac = (...parts: string[]) => createHmac("sha256", secret)
    .update(JSON.stringify(["muse:private:test:book:v1", sessionId, ...parts])).digest();
  const key = "muse:test:approval:" + mac("session").toString("base64url");
  const booking = mac("booking", domain, label, String(expiresAt), fingerprint(args)).toString("base64url");
  const value = (id: string) => mac("pending", booking, id).toString("base64url");
  const proof = (nonce: Buffer, facts: string) => mac("quote", booking, nonce.toString("base64url"), facts);
  return { args, deps, seller: { domain, label }, store, key, value, proof, now, attempt, expiresAt };
}

// Original expiry + random nonce + MAC. No guest, payment or property data in
// the form. Redis stores only keyed digests, including for low-entropy inputs.
function ticket(id: string, now: number) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{75}$/.test(id)) return;
  const decoded = Buffer.from(id, "base64url");
  if (decoded.toString("base64url") !== id) return;
  const until = Number(decoded.readBigUInt64BE());
  if (!Number.isSafeInteger(until) || !(now < until && until <= now + MAX_AGE)) return;
  return { until, nonce: decoded.subarray(0, 24), proof: decoded.subarray(24) };
}

export async function presentPayment(args: Fields, deps: MuseBookingDeps, session: ApprovalSession): Promise<ToolResult> {
  try {
    const s = scope(args, deps, session);
    if (!s) return refused();
    let until = 0;
    const preview = await getPaymentOptions(s.args, { ...s.deps, paymentReview: {
      seller: s.seller,
      present(_action, facts, expiry) {
        until = Math.min(expiry, s.expiresAt, s.now() + MAX_AGE);
        const nonce = randomBytes(24);
        nonce.writeBigUInt64BE(BigInt(until));
        return Buffer.concat([nonce, s.proof(nonce, facts)]).toString("base64url");
      },
      consume: () => undefined,
    } });
    const data = preview.structuredContent;
    const ttl = until - s.now();
    if (preview.isError || !data || data.preview_only !== true || data.stripe_mode !== "test" ||
        data.total !== s.args.quoted_total || data.currency !== s.args.currency ||
        typeof data.preview_id !== "string" || !(ttl > 0 && ttl <= MAX_AGE) ||
        await s.store.save(s.key, s.value(data.preview_id), ttl) !== true || !(s.now() < until)) return refused();
    return result({ ...data, approval_valid_until: new Date(until).toISOString() });
  } catch {
    return refused();
  }
}

export async function declinePayment(args: Fields, deps: MuseBookingDeps, session: ApprovalSession, previewId: string): Promise<boolean> {
  try {
    const s = scope(args, deps, session);
    if (!s || !ticket(previewId, s.now())) return false;
    return await s.store.claim(s.key, s.value(previewId)) === true;
  } catch {
    return false;
  }
}

export async function approvePayment(args: Fields, deps: MuseBookingDeps, session: ApprovalSession, previewId: string): Promise<ToolResult> {
  try {
    const s = scope(args, deps, session);
    if (!s) return refused();
    const seen = ticket(previewId, s.now());
    // A single atomic guest decision, even if a changed price, unavailable
    // dates or an interrupted booking stop the request before the date lock.
    if (!seen || await s.store.claim(s.key, s.value(previewId)) !== true || !(s.now() < seen.until)) return refused();
    let consumed = false;
    const booked = await bookStay(s.args, { ...s.deps, paymentReview: {
      seller: s.seller,
      present() { throw new Error("Cannot present during approval"); },
      consume(action, attempt, facts, now) {
        if (consumed || action !== "book" || attempt !== s.attempt || !(now < seen.until) ||
            !timingSafeEqual(seen.proof, s.proof(seen.nonce, facts))) return;
        consumed = true;
        return seen.until;
      },
    } });
    const data = booked.structuredContent;
    if (!consumed || booked.isError || !data || data.repeated_call) return refused();
    if (data.status === "pending" && data.payment_status === "processing") {
      return result({ status: "pending", stripe_mode: "test" });
    }
    return data.status === "confirmed" ? result({ status: "confirmed", stripe_mode: "test" }) : refused();
  } catch {
    return refused();
  }
}
