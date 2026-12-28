/**
 * Private test store. No environment fallback, shared cache or best-effort
 * local mode. Configure a dedicated trusted Upstash REST backend explicitly.
 */
import type { ApprovalStore } from "./muse-approval.js";
import type { UpstashBackend } from "./upstash-config.js";

// GET followed by DEL in separate HTTP requests could spend a newer preview.
const CLAIM = `if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0`;

export function redisApprovalStore({ url, token }: UpstashBackend, send: typeof fetch = fetch): ApprovalStore {
  if (typeof url !== "string" || !/^https:\/\/[a-z0-9-]+\.upstash\.io\/?$/.test(url) ||
      typeof token !== "string" || !/^\S+$/.test(token)) throw new Error("Invalid approval store configuration");

  async function command(args: (number | string)[], expected: "OK" | 1) {
    try {
      const response = await send(url, {
        method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(2500),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify(args),
      });
      if (response.status !== 200 || response.redirected) return false;
      const body = await response.json();
      return !!body && Object.keys(body).length === 1 && body.result === expected;
    } catch {
      return false;
    }
  }

  return {
    async save(key, value, ttlMs) {
      if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) return false;
      return command(["SET", key, value, "PX", ttlMs], "OK");
    },
    claim: (key, value) => command(["EVAL", CLAIM, 1, key, value], 1),
  };
}
