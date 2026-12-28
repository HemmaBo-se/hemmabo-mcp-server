#!/usr/bin/env node
// Private operator process only. No MCP route, automatic deployment, or human ACK.
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { paymentAlertReference, readPaymentAlerts } from "../lib/muse-alerts.ts";
import { address, preflight, sendTestAlert, wasDelivered } from "./muse-brevo-channel.mjs";

const inbox = "muse:ops:v1";
const journal = "{muse:ops:v1}:brevo:test:v1"; // same Redis hash slot as inbox
const enabled = "send-test-alerts-free";
const unavailable = () => new Error("Test alert transport unavailable");

// Store one attempt marker and one delivery receipt per test class.
// Retain the accepted marker so older workers cannot resend on rollback.
// Only claim the current open receipt. The markers have no TTL. Even a
// crash before POST needs review since a lost reply looks the same.
// The cooldown, private delivery lookup and poll lock are separate TTL keys.
const DECIDE = `local op, field, receipt = ARGV[1], ARGV[2], ARGV[3]
local mark = redis.call("HGET", KEYS[2], field)
if op == "finish" then
  if mark ~= "attempted:" .. receipt then return "changed" end
  redis.call("SET", KEYS[4], ARGV[4], "EX", 3600)
  redis.call("SET", KEYS[5], "1", "EX", 50)
  redis.call("HSET", KEYS[2], field, "accepted:" .. receipt)
  return "accepted"
end
if redis.call("HGET", KEYS[1], field) ~= receipt then return "changed" end
if op == "delivered" then
  if mark ~= "accepted:" .. receipt then return "changed" end
  if redis.call("GET", KEYS[4]) ~= ARGV[4] then return "changed" end
  redis.call("HSET", KEYS[2], "delivered:" .. field, receipt)
  redis.call("DEL", KEYS[4])
  return "delivered"
end
if mark == "accepted:" .. receipt and redis.call("HGET", KEYS[2], "delivered:" .. field) == receipt then
  return "delivered"
end
if op == "inspect" and mark == "accepted:" .. receipt then
  local lookup = redis.call("GET", KEYS[4])
  if lookup and redis.call("SET", KEYS[5], "1", "EX", 50, "NX") then
    return {"lookup", lookup}
  end
end
if mark == "attempted:" .. receipt or mark == "accepted:" .. receipt then return "uncertain" end
if redis.call("EXISTS", KEYS[3]) == 1 then return "deferred" end
if op == "inspect" then return "ready" end
if op ~= "claim" then return "invalid" end
redis.call("SET", KEYS[3], "1", "EX", 1800)
redis.call("HSET", KEYS[2], field, "attempted:" .. receipt)
return "claimed"`;

function config() {
  const { MUSE_BREVO_ENABLE: gate, MUSE_BREVO_API_KEY: apiKey, MUSE_BREVO_FROM: from,
    MUSE_BREVO_TO: to, MUSE_ALERT_REDIS_REST_URL: url, MUSE_ALERT_REDIS_REST_TOKEN: token } = process.env;
  if (gate !== enabled || !apiKey || !/^\S+$/.test(apiKey) || apiKey === token ||
      !address(from) || !address(to) || !url || !/^https:\/\/[a-z0-9-]+\.upstash\.io\/?$/.test(url) ||
      !token || !/^\S+$/.test(token)) throw unavailable();
  return { apiKey, from, to, url, token };
}

async function decide(c, alert, op, lookup = "") {
  const { name, id, at } = alert;
  const command = ["EVAL", DECIDE, 5, inbox, journal, journal + ":" + name,
    journal + ":lookup:" + name, journal + ":poll:" + name, op, name, id + ":" + at, lookup];
  const response = await fetch(c.url, {
    method: "POST", headers: { Authorization: "Bearer " + c.token, "Content-Type": "application/json" },
    body: JSON.stringify(command), redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5000),
  });
  if (response.status !== 200 || response.redirected) throw unavailable();
  const reply = await response.json();
  if (!reply || Object.keys(reply).length !== 1 || !Object.hasOwn(reply, "result")) throw unavailable();
  return reply.result;
}

// Keep the provider ID only in a private, expiring lookup. Bind the lookup
// to this receipt and route without storing either mailbox in Redis.
function bind(c, alert, messageId) {
  const digest = createHash("sha256").update(JSON.stringify([
    alert.name, alert.id, alert.at, c.from, c.to, messageId,
  ])).digest("hex");
  return digest + ":" + messageId;
}

async function confirm(c, alert, lookup, retry) {
  if (typeof lookup !== "string" || lookup.length > 385) return "uncertain";
  const messageId = lookup.slice(65);
  if (bind(c, alert, messageId) !== lookup) return "uncertain";
  try {
    if (await wasDelivered(c, messageId, retry) !== true) return "uncertain";
  } catch {
    return "uncertain";
  }
  if (await decide(c, alert, "delivered", lookup) !== "delivered") throw unavailable();
  return "delivered";
}

async function send(c, alert) {
  const reference = paymentAlertReference(alert.id);
  const messageId = await sendTestAlert(c, { name: alert.name, reference }, randomUUID());
  const lookup = bind(c, alert, messageId);
  if (await decide(c, alert, "finish", lookup) !== "accepted") throw unavailable();
  return confirm(c, alert, lookup, false);
}

// Explicit private command, also callable by offline contract tests. Provider
// acceptance is neither inbox delivery nor resolution of the original alarm.
export async function runPass(action) {
  if (!["check", "once", "watch"].includes(action)) return "invalid";
  if (process.env.MUSE_BREVO_ENABLE !== enabled) return "disabled";
  try {
    const c = config();
    const open = (await readPaymentAlerts()).filter(a => !a.acknowledged && a.name.startsWith("test:"));
    if (action === "check") {
      await preflight(c);
      return "checked";
    }
    let status = "idle";
    for (const alert of open) {
      let state = await decide(c, alert, "inspect");
      if (Array.isArray(state) && state.length === 2 && state[0] === "lookup") {
        state = await confirm(c, alert, state[1], true);
        if (state === "delivered" && status === "idle") status = "delivered";
      } else if (state === "ready") {
        await preflight(c);
        state = await decide(c, alert, "claim");
        if (state === "claimed") {
          state = await send(c, alert);
          if (state === "delivered" && status === "idle") status = "delivered";
        }
      }
      if (state === "uncertain") status = "uncertain";
      else if (state === "deferred") {
        if (status !== "uncertain") status = "deferred";
      } else if (state !== "delivered" && state !== "changed") throw unavailable();
    }
    return status;
  } catch {
    // Never print provider responses, operator addresses, receipt IDs or secrets.
    return "failed";
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [action, ...extra] = process.argv.slice(2);
  do {
    const status = await runPass(extra.length ? "" : action);
    if (status === "disabled" || status === "invalid") {
      console.error("Test alert transport disabled or invalid command. Choose check, once or watch.");
      process.exitCode = 2;
      break;
    }
    if (["failed", "uncertain", "deferred"].includes(status)) {
      console.error("\u0007Test email " + status + ". Inspect the private inbox. No automatic ACK.");
      if (action !== "watch") process.exitCode = 1;
    } else if (status !== "idle" || action !== "watch") {
      console.log("Test email " + status + ".");
    }
    if (action === "watch") await delay(60_000);
  } while (action === "watch");
}
