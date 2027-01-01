// Bundle only for the standalone test project. The real handler rechecks the
// original signed bytes. No platform secret or booking service is available.
import { createHash } from "node:crypto";
import { env } from "node:process";
import { log } from "node:console";
import handler, { verifyStripeSignature } from "#standard-handler";
import { delivery, recordDelivery } from "./standard-store.mjs";
import { scope } from "#empty-ledger";

const limit = 512 * 1024;
const hash = id => createHash("sha256").update(id).digest("hex");
const isId = (value, pattern) => typeof value === "string" && pattern.test(value);
const ref = value => hash(value).slice(0, 32);
async function read(req) {
  if (req.aborted) throw Error();
  if (typeof req[Symbol.asyncIterator] === "function" && !req.readableEnded) {
    const parts = [];
    let n = 0;
    for await (const part of req) {
      if (!Buffer.isBuffer(part) || (n += part.length) > limit) throw Error();
      parts.push(part);
    }
    if (req.aborted) throw Error();
    return Buffer.concat(parts, n);
  }
  // Do not touch a lazy JSON getter, reconstruct the body, or trust a parsed object.
  const raw = Object.getOwnPropertyDescriptor(req, "body")?.value;
  if (!Buffer.isBuffer(raw) || raw.length > limit) throw Error();
  return raw;
}

// This independent incident channel never receives any event fields.
async function alertOps() {
  const { TEST_OPS_URL: url, TEST_OPS_TOKEN: token, TEST_OPS_ANON_JWT: jwt } = env;
  if (!url || !token || !jwt) return "missing";
  if (!isId(token, /^[a-f0-9]{64}$/) || !isId(jwt, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)) return "failed";
  const match = /^https:\/\/([a-z]{20})\.supabase\.co\/functions\/v1\/connect-test-operator$/.exec(url);
  if (!match) return "failed";
  try {
    const claim = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
    if (claim?.role !== "anon" || claim.ref !== match[1] || !Number.isSafeInteger(claim.exp) || claim.exp * 1000 <= Date.now()) return "failed";
  } catch { return "failed"; }
  try {
    const result = await globalThis.fetch(url, {
      method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(7000),
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + jwt, "x-ops-token": token },
      body: JSON.stringify({ signal: "connect" }),
    });
    if (result.url !== url || result.redirected || !/^application\/json(?:\s*;|$)/i.test(result.headers.get("content-type") ?? "")) {
      await result.body?.cancel();
      return "failed";
    }
    // The operator returns a single JSON field. Reject mixed or duplicate
    // stages, regardless of which one a generic JSON parser would retain.
    const body = await result.text();
    const stage = /^\s*\{\s*"stage"\s*:\s*"([a-z-]+)"\s*\}\s*$/.exec(body)?.[1];
    if (result.status === 200 && stage === "delivered") return "delivered";
    if (result.status === 200 && stage === "held") return "held";
    if ((result.status === 202 && stage === "accepted-unconfirmed") ||
        (result.status === 503 && stage === "uncertain")) return "uncertain";
    return "failed";
  } catch { return "uncertain"; } // Lost responses cannot prove or disprove delivery.
}

export default async function receive(req, res) {
  const answer = (code, status) => res.status(code).json({ status });
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return answer(405, "rejected");
  const secret = env.STRIPE_CONNECT_WEBHOOK_SECRET;
  if (!isId(secret, /^whsec_[A-Za-z0-9_]{12,}$/)) return answer(500, "unavailable");
  const signature = req.headers?.["stripe-signature"];
  if (typeof signature !== "string" || (req.headersDistinct?.["stripe-signature"]?.length ?? 1) !== 1) return answer(400, "rejected");
  let raw, event;
  try {
    raw = await read(req);
    if (!verifyStripeSignature(raw, signature, secret).valid) return answer(400, "rejected");
    event = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch { return answer(400, "rejected"); }
  const obj = event?.data?.object;
  if (event?.object !== "event" || !isId(event.id, /^evt_[A-Za-z0-9]+$/) || !isId(event.account, /^acct_[A-Za-z0-9]+$/) ||
      !obj || typeof obj !== "object" || Array.isArray(obj) || typeof event.type !== "string") return answer(400, "rejected");
  if (event.livemode !== false || ("livemode" in obj && obj.livemode !== false)) return answer(403, "rejected");
  const paid = event.type === "payment_intent.succeeded";
  if (hash(event.account) !== STANDARD_PIN || (!paid && event.type !== "charge.refunded")) return answer(200, "ignored");
  const pi = paid ? obj.id : obj.payment_intent;
  const ch = paid ? obj.latest_charge : obj.id;
  if (obj.livemode !== false || !isId(pi, /^pi_[A-Za-z0-9]+$/) || !isId(ch, /^ch_[A-Za-z0-9]+$/) ||
      obj.currency !== "sek" || obj.amount !== 1000 || obj.status !== "succeeded" ||
      obj.application_fee_amount !== null || obj.transfer_data !== null ||
      (paid ? obj.object !== "payment_intent" || obj.amount_received !== 1000 :
        obj.object !== "charge" || obj.paid !== true || obj.captured !== true || obj.amount_captured !== 1000 ||
        obj.refunded !== true || obj.amount_refunded !== 1000)) return answer(200, "ignored");

  const state = { reads: 0 };
  let code, result;
  const output = { setHeader() {}, status(n) { code = n; return output; }, json(value) { result = value; } };
  let ok = false;
  try {
    await scope.run(state, () => handler({ method: "POST", body: raw, headers: { "stripe-signature": signature } }, output));
    ok = code === 200 && result?.received === true && result.event_id === event.id && result.status === "ignored" &&
      result.detail === "direct charge on a host account: no Muse booking to settle" && state.reads > 0;
  } catch { /* Remain retryable on authenticated processing failure. */ }
  // A transport-only event has no booking. The Standard ledger fixture
  // additionally requires the two metadata UUIDs. No receipt is ever sent.
  const row = delivery(obj, paid, event.id, pi, ch);
  const ops = ok ? "not-required" : await alertOps();
  if (ok && row) {
    // A lost write acknowledgement is retryable. Never retry a payment here.
    ok = await recordDelivery(row).catch(() => false);
  }
  const outcome = ok ? (row ? "stored" : "verified") : (row && ops === "not-required" ? "store-unavailable" : "failed");
  log(JSON.stringify({ type: event.type, event: ref(event.id), intent: ref(pi), charge: ref(ch), reads: state.reads, outcome, ops }));
  return answer(ok ? 200 : 500, outcome);
}
