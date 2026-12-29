// Single-purpose gateway. The JWT is also checked by the Supabase gateway.
import { Buffer } from "node:buffer";
import { createHash, timingSafeEqual } from "node:crypto";
const hex = (x, n) => typeof x === "string" && x.length === n && /^[0-9a-f]+$/.test(x);
const result = (status, value = null) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

function operation(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const keys = Object.keys(data).sort().join(",");
  if (keys === "p_booking,p_charge,p_event,p_intent,p_kind,p_property" &&
      ["payment", "refund"].includes(data.p_kind) &&
      Object.entries(data).every(([k,v]) => k === "p_kind" || hex(v,32))) return "standard_delivery_v1";
  if (keys === "p_digest" && hex(data.p_digest,64)) return "standard_proof_v1";
  if (keys === "p_action,p_preview,p_session,p_ttl_ms" && hex(data.p_session,64) && hex(data.p_preview,64) &&
      ((data.p_action === "save" && Number.isSafeInteger(data.p_ttl_ms) && data.p_ttl_ms >= 1 && data.p_ttl_ms <= 600000) ||
       (data.p_action === "claim" && data.p_ttl_ms === 0))) return "standard_approval_v1";
}

export async function bridge(req, digest, execute) {
  const credential = req.headers.get("x-standard-test");
  if (req.method !== "POST" || !hex(digest,64) || !hex(credential,64) ||
    !timingSafeEqual(createHash("sha256").update(credential).digest(), Buffer.from(digest, "hex"))) return result(401);
  try {
    if (req.headers.get("content-type") !== "application/json" || Number(req.headers.get("content-length")) > 512) return result(400);
    const raw = await req.text();
    if (raw.length > 512) return result(400);
    const data = JSON.parse(raw);
    const name = operation(data);
    if (!name || JSON.stringify(data) !== raw) return result(400);
    const answer = await execute(name, data);
    if (name === "standard_approval_v1" ? typeof answer === "boolean" :
        name === "standard_proof_v1" ? ["pending","recorded"].includes(answer) : answer === "stored") return result(200,answer);
  } catch { /* No gateway or database text, tokens or references in responses. */ }
  return result(503);
}
