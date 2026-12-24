/**
 * How many different people ask the HemmaBo app in ChatGPT (ADR 0022).
 *
 * ChatGPT sends `_meta["openai/subject"]` with each tool call: an "Anonymized
 * user id sent to MCP servers for the purposes of rate limiting and
 * identification" (OpenAI Apps SDK reference). This module turns it into a
 * number and keeps no id:
 *
 *  - The id is hashed here and added to a Redis HyperLogLog (PFADD). A
 *    HyperLogLog answers "how many different values" and cannot list them.
 *    The count is an estimate (standard error 0.81 %).
 *  - The log line carries counts only: never the id, the hash, the place or
 *    the question.
 *
 * Fail-open, like lib/rate-limit.ts: no store, a slow store or an error means
 * no count, never a failed or changed answer.
 */
import { createHash } from "node:crypto";
import { upstashBackend } from "./upstash-config.js";

const DAY_MS = 86_400_000;
/** The rolling window that is counted. */
export const METER_WINDOW_DAYS = 28;
/** Days a daily sketch is kept: the window and some margin. */
const KEEP_DAYS = 35;
const TIMEOUT_MS = 700;
const PREFIX = "mcp:meter:chatgpt";

export type MeterClient = "chatgpt" | "codex";

export interface MeterDeps {
  fetch?: typeof fetch;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}

/** Codex shares the endpoint with ChatGPT; its user agent says so. */
export function meterClient(userAgent: string): MeterClient {
  return /codex/i.test(userAgent) ? "codex" : "chatgpt";
}

type Meta = Record<string, unknown>;

function toolCallMeta(msg: unknown): Meta | null | undefined {
  if (!msg || typeof msg !== "object") return undefined;
  const { method, params } = msg as { method?: unknown; params?: unknown };
  if (method !== "tools/call") return undefined;
  const meta = params && typeof params === "object" ? (params as { _meta?: unknown })._meta : undefined;
  return meta && typeof meta === "object" ? (meta as Meta) : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

const hash = (kind: string, value: string) =>
  createHash("sha256").update(`hemmabo-app-meter:${kind}:${value}`).digest("hex");

const dayKey = (kind: string, client: MeterClient, ms: number) =>
  `${PREFIX}:${client}:${kind}:${new Date(ms).toISOString().slice(0, 10)}`;

/**
 * Count the callers of one request and log the totals. Resolves always; the
 * caller awaits it so the serverless function does not end before the count.
 */
export async function countAppUsers(
  messages: readonly unknown[],
  userAgent: string,
  deps: MeterDeps = {},
): Promise<void> {
  try {
    const metas = messages.map(toolCallMeta).filter((m): m is Meta | null => m !== undefined);
    if (metas.length === 0) return;
    // Leaves out scanners and our release check. The caller writes its own user agent, so this
    // is a filter, not a proof: a forged one is counted (ADR 0022).
    if (!/^openai-mcp\//i.test(userAgent)) return;

    const env = deps.env ?? process.env;
    if (env.VERCEL_ENV !== "production") return;
    const backend = upstashBackend(env);
    if (!backend) return;

    const now = (deps.now ?? Date.now)();
    const client = meterClient(userAgent);
    // One request is one person: a batch of invented ids adds one at most, and the rate limit
    // counts requests.
    const withId = metas.filter((m) => text(m?.["openai/subject"]) !== null);
    const subject = text(withId[0]?.["openai/subject"]);
    const place = (withId[0] ?? metas[0])?.["openai/userLocation"];
    const country = place && typeof place === "object" ? text((place as Meta).country) : null;

    const window = (kind: string) =>
      Array.from({ length: METER_WINDOW_DAYS }, (_, i) => dayKey(kind, client, now - i * DAY_MS));
    const ttl = String(KEEP_DAYS * 86_400);
    const users = dayKey("users", client, now);
    const places = dayKey("countries", client, now);
    const reads: string[][] = [["PFCOUNT", users], ["PFCOUNT", ...window("users")], ["PFCOUNT", ...window("countries")]];
    const writes: string[][] = [];
    if (subject) writes.push(["PFADD", users, hash("user", subject)], ["EXPIRE", users, ttl]);
    if (country) writes.push(["PFADD", places, hash("country", country.toUpperCase())], ["EXPIRE", places, ttl]);

    const response = await (deps.fetch ?? globalThis.fetch)(`${backend.url}/pipeline`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${backend.token}` },
      body: JSON.stringify([...writes, ...reads]),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return;
    const body = (await response.json()) as Array<{ result?: unknown; error?: unknown }>;
    // A refused command would make the total quietly too low: no line is better than a wrong one.
    if (body.length !== writes.length + reads.length || body.some((r) => typeof r?.result !== "number")) return;
    const counts = body.slice(writes.length).map((r) => r.result);

    (deps.log ?? console.log)(JSON.stringify({
      event: "app_user_meter",
      client,
      calls: metas.length,
      // Calls without an id cannot be counted as people: say how many there were.
      calls_without_user_id: metas.length - withId.length,
      users_today: counts[0],
      users_28d: counts[1],
      countries_28d: counts[2],
    }));
  } catch {
    // Never let the meter touch an answer.
  }
}
