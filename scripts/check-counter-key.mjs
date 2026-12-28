// A failed preflight leaves the previous deployment serving requests. Do not
// log secrets or contact Redis during the build. Previews never need prod keys.
import { createCipheriv } from "node:crypto";

const configured = process.env.UPSTASH_REDIS_REST_URL || process.env.UPSTASH_REDIS_KV_REST_API_URL;
if (process.env.VERCEL_ENV === "production" && configured) {
  const secret = process.env.RATE_LIMIT_COUNTER_KEY?.trim();
  if (!secret || !/^[a-f0-9]{64}$/i.test(secret)) {
    throw new Error("Set RATE_LIMIT_COUNTER_KEY to 32 random bytes (64 hex characters) before deploying.");
  }
  // Exercise the runtime primitive with dummy bytes only.
  const cipher = createCipheriv("id-aes256-wrap", Buffer.alloc(32), Buffer.alloc(8, 0xa6));
  if (cipher.update(Buffer.alloc(32)).length + cipher.final().length !== 40) {
    throw new Error("AES-256-KW unavailable for the anonymous counter.");
  }
}
