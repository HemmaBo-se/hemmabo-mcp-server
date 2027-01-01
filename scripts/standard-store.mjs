// Only for the separate synthetic project. No Supabase admin key or Stripe API key.
import { env } from "node:process";
import { createHash } from "node:crypto";

const hash = x => createHash("sha256").update(x).digest("hex");
const id = x => typeof x === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(x);
const ref = x => hash(x).slice(0,32);
export function delivery(obj, paid, event, pi, charge) {
  const m = obj.metadata;
  if (!m || m.agent_checkout !== "muse" || m.payment_route !== "direct_charge" ||
      !id(m.booking_id) || !id(m.property_id) || m.booking_id === m.property_id) return;
  return { p_kind: paid ? "payment" : "refund", p_booking: ref(m.booking_id), p_property: ref(m.property_id),
    p_intent: ref(pi), p_charge: ref(charge), p_event: ref(event) };
}
async function request(payload) {
  const { TEST_OPS_URL: base, TEST_OPS_ANON_JWT: jwt, STANDARD_TEST_TOKEN: token } = env;
  const project = /^https:\/\/([a-z]{20})\.supabase\.co\/functions\/v1\/connect-test-operator$/.exec(base ?? "")?.[1];
  if (!project || !/^[a-f0-9]{64}$/.test(token ?? "") || token === env.TEST_OPS_TOKEN ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(jwt ?? "")) throw Error();
  const claims = JSON.parse(Buffer.from(jwt.split(".")[1],"base64url").toString("utf8"));
  if (claims.role !== "anon" || claims.ref !== project || !Number.isSafeInteger(claims.exp) || claims.exp*1000 <= Date.now()) throw Error();
  const url = "https://" + project + ".supabase.co/functions/v1/standard-test-store";
  const response = await globalThis.fetch(url, {
    method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(4500),
    headers: { Authorization: "Bearer " + jwt, "Content-Type": "application/json", "x-standard-test": token },
    body: JSON.stringify(payload),
  });
  if (response.redirected || response.url !== url || response.status !== 200 ||
      !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) throw Error();
  return await response.json();
}
export const recordDelivery = async fields => (await request(fields)) === "stored";
export const recordProof = digest => request({ p_digest: digest });

// ApprovalStore for a private test harness. Only hashed, session-bound HMACs
// cross this boundary. Expiration and single consumption are enforced by SQL.
async function approval(action, key, value, ttl) {
  if (typeof key !== "string" || !/^muse:test:approval:[A-Za-z0-9_-]{43}$/.test(key) ||
      typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value) ||
      !Number.isSafeInteger(ttl) || ttl < (action === "save" ? 1 : 0) || ttl > 600000) return false;
  try {
    return await request({ p_action: action, p_session: hash(key), p_preview: hash(value), p_ttl_ms: ttl }) === true;
  } catch { return false; }
}
export const standardApprovalStore = {
  save: (key, value, ttl) => approval("save", key, value, ttl),
  claim: (key, value) => approval("claim", key, value, 0),
};
