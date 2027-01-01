/**
 * Small, private operator inbox. One outstanding signal per environment and
 * failure class. A repeat replaces the signal and invalidates an older receipt.
 * No TTL, payment authority, guest data, event body or exception text.
 * The on-call console runs outside the MCP server and has no booking access.
 */
import { createHash, randomBytes } from "node:crypto";
import { alertTestOperator } from "./test-operator.js";

const causes = ["connect", "attention", "unfinished", "sweep"] as const;
type Cause = typeof causes[number];
type Scope = "test" | "live" | "review" | "unknown";
const inbox = "muse:ops:v1";
const field = /^(test|live|review|unknown):(connect|attention|unfinished|sweep)$/;
const receipt = /^[0-9a-f]{32}$/;
const failed = () => new Error("Payment alert inbox unavailable");

// HGET and HDEL must be atomic. Keep the last acknowledgement for each class
// separately. An interrupted or late acknowledgement cannot drop a new signal.
const ACK = `if redis.call("HGET", KEYS[1], ARGV[1]) ~= ARGV[2] then return 0 end
redis.call("HSET", KEYS[1], "ack:" .. ARGV[1], ARGV[3])
return redis.call("HDEL", KEYS[1], ARGV[1])`;

async function command(...args: (string | number)[]): Promise<unknown> {
  const url = process.env.MUSE_ALERT_REDIS_REST_URL;
  const token = process.env.MUSE_ALERT_REDIS_REST_TOKEN;
  if (!url || !/^https:\/\/[a-z0-9-]+\.upstash\.io\/?$/.test(url) ||
      !token || !/^\S+$/.test(token)) throw failed();
  try {
    const response = await fetch(url, {
      method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(2000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    if (response.status !== 200 || response.redirected) throw failed();
    const data = await response.json();
    if (!data || !Object.hasOwn(data, "result") || Object.keys(data).length !== 1) throw failed();
    return data.result;
  } catch { throw failed(); }
}

// Keep freshness separate from every incident and ACK. The key expires even
// if the scheduler dies. A reader also checks the timestamp after a restore.
const sweepLifetimeSeconds = 15 * 60;
const sweepKey = (mode: "test" | "live") => "{muse:ops:v1}:sweep:v1:" + mode;

/** Opt-in. A monitoring failure must never change a settlement or its HTTP result. */
export async function publishHealthySweep(mode: Scope): Promise<void> {
  const expected = process.env.MUSE_SWEEP_HEARTBEAT;
  if (!expected) return;
  try {
    if ((mode !== "test" && mode !== "live") || expected !== mode) throw failed();
    const reply = await command("SET", sweepKey(mode), String(Date.now()), "EX", sweepLifetimeSeconds);
    if (reply !== "OK") throw failed();
  } catch {
    console.error(JSON.stringify({ event: "muse_sweep_heartbeat_failed" }));
  }
}

/** Only the separate operator process reads this key. An empty inbox is not proof of health. */
export async function sweepHeartbeat(mode: "test" | "live"): Promise<"fresh" | "missing" | "stale" | "unavailable"> {
  if (mode !== "test" && mode !== "live") return "unavailable";
  try {
    const value = await command("GET", sweepKey(mode));
    if (value === null) return "missing";
    if (typeof value !== "string" || !/^[0-9]{13}$/.test(value)) return "unavailable";
    const age = Date.now() - Number(value);
    if (age < 0 || !Number.isSafeInteger(age)) return "unavailable";
    return age < sweepLifetimeSeconds * 1000 ? "fresh" : "stale";
  } catch { return "unavailable"; }
}

/** Delivery to the inbox is independent of the failing Stripe or cron response. */
export async function notifyPaymentOps(cause: Cause, scope: Scope): Promise<boolean> {
  const name = scope + ":" + cause;
  // An email handoff must never count as a Redis write or human acknowledgement.
  const relay = scope === "test" && field.test(name) && process.env.TEST_OPS_URL
    ? alertTestOperator(cause) : undefined;
  try {
    if (!field.test(name)) throw failed();
    const id = randomBytes(16).toString("hex");
    const result = await command("HSET", inbox, name, id + ":" + Date.now());
    if (result !== 0 && result !== 1) throw failed();
    return true;
  } catch {
    console.error(JSON.stringify({ event: "muse_alert_delivery_failed" }));
    return false;
  } finally {
    if (relay) {
      const status = await relay;
      if (status !== "delivered") console.error(JSON.stringify({ event: "test_operator_delivery", status }));
    }
  }
}

export interface PaymentAlert { name: string; id: string; at: number; acknowledged: boolean }

/** Reject a corrupt response instead of reporting an empty inbox. */
export async function readPaymentAlerts(): Promise<PaymentAlert[]> {
  const list = await command("HGETALL", inbox);
  if (!Array.isArray(list) || list.length % 2 || list.length > 64) throw failed();
  const items: PaymentAlert[] = [];
  for (let i = 0; i < list.length; i += 2) {
    const key = list[i], value = list[i + 1];
    if (typeof key !== "string" || typeof value !== "string") throw failed();
    const name = key.replace(/^ack:/, "");
    if (!field.test(name) || !/^[0-9a-f]{32}:[0-9]{13}$/.test(value)) throw failed();
    const [id, at] = value.split(":");
    items.push({ name, id, at: Number(at), acknowledged: key !== name });
  }
  return items;
}

/** Never changes a payment. Only a seen, still-current receipt can be acknowledged. */
export async function acknowledgePaymentAlert(id: string): Promise<boolean> {
  if (!receipt.test(id)) return false;
  const signal = (await readPaymentAlerts()).find(a => a.id === id && !a.acknowledged);
  if (!signal) return false;
  return (await command("EVAL", ACK, 1, inbox, signal.name, id + ":" + signal.at, id + ":" + Date.now())) === 1;
}

/** Short correlation reference. Never use as an acknowledgement receipt. */
export function paymentAlertReference(id: string): string {
  if (!receipt.test(id)) throw failed();
  return createHash("sha256").update(id).digest("hex").slice(0, 12);
}

// Do not show anything from the store without validating it first.
export async function reportPaymentAlerts(write: (line: string) => void): Promise<number> {
  const alerts = await readPaymentAlerts();
  const pending = alerts.filter(a => !a.acknowledged);
  for (const a of pending) {
    write("\u0007OPEN " + a.name + " " + new Date(a.at).toISOString() +
      "  ref " + paymentAlertReference(a.id) + "  ack " + a.id);
  }
  return pending.length;
}
