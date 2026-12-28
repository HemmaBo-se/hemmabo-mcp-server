#!/usr/bin/env node
// Private operator process only. No MCP route, automatic deployment, or human ACK.
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { readPaymentAlerts } from "../lib/muse-alerts.ts";

const inbox = "muse:ops:v1";
const journal = "{muse:ops:v1}:brevo:test:v1"; // same Redis hash slot as inbox
const enabled = "send-test-alerts-free";
const unavailable = () => new Error("Test alert transport unavailable");

// Store at most one marker per test class. Only claim the exact current open
// receipt. The marker has NO TTL. A crash even before POST requires a human
// check, since a lost POST acknowledgement is indistinguishable on restart.
// Only the storm limiter expires (4 classes x 48 attempts per 24 hours).
const DECIDE = `local op, field, receipt = ARGV[1], ARGV[2], ARGV[3]
local mark = redis.call("HGET", KEYS[2], field)
if op == "finish" then
  if mark ~= "attempted:" .. receipt then return "changed" end
  redis.call("HSET", KEYS[2], field, "accepted:" .. receipt)
  return "accepted"
end
if redis.call("HGET", KEYS[1], field) ~= receipt then return "changed" end
if mark == "accepted:" .. receipt then return "accepted" end
if mark == "attempted:" .. receipt then return "uncertain" end
if redis.call("EXISTS", KEYS[3]) == 1 then return "deferred" end
if op == "inspect" then return "ready" end
if op ~= "claim" then return "invalid" end
redis.call("SET", KEYS[3], "1", "EX", 1800)
redis.call("HSET", KEYS[2], field, "attempted:" .. receipt)
return "claimed"`;

function address(value) {
  return typeof value === "string" && value.length <= 254 && value.split("@")[0].length <= 64 &&
    /^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(value);
}

function config() {
  const { MUSE_BREVO_ENABLE: gate, MUSE_BREVO_API_KEY: apiKey, MUSE_BREVO_FROM: from,
    MUSE_BREVO_TO: to, MUSE_ALERT_REDIS_REST_URL: url, MUSE_ALERT_REDIS_REST_TOKEN: token } = process.env;
  if (gate !== enabled || !apiKey || !/^\S+$/.test(apiKey) || apiKey === token ||
      !address(from) || !address(to) || !url || !/^https:\/\/[a-z0-9-]+\.upstash\.io\/?$/.test(url) ||
      !token || !/^\S+$/.test(token)) throw unavailable();
  return { apiKey, from, to, url, token };
}

async function request(url, headers, body, expected) {
  const result = await fetch(url, {
    method: body ? "POST" : "GET", headers: { ...headers, "Content-Type": "application/json" },
    body: body && JSON.stringify(body), redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5000),
  });
  if (result.status !== expected || result.redirected) throw unavailable();
  const data = await result.json();
  if (!data || typeof data !== "object" || Array.isArray(data) || "error" in data) throw unavailable();
  return data;
}

async function decide(c, alert, op) {
  const { name, id, at } = alert;
  const command = ["EVAL", DECIDE, 3, inbox, journal, journal + ":" + name, op, name, id + ":" + at];
  const reply = await request(c.url, { Authorization: "Bearer " + c.token }, command, 200);
  if (Object.keys(reply).length !== 1 || !Object.hasOwn(reply, "result")) throw unavailable();
  return reply.result;
}

const brevo = (c, path, body) => request("https://api.brevo.com/v3/" + path,
  { "api-key": c.apiKey }, body, body ? 201 : 200);

async function preflight(c) {
  // Free email plan only. The documented separate SMS entry is not email credit.
  // Never rely on the numeric balance alone. Prepaid replaces daily free sends.
  const account = await brevo(c, "account");
  const plans = account.plan;
  if (account.enterprise !== false || account.relay?.enabled !== true ||
      !Array.isArray(plans) || plans.some(p => p?.type !== "free" && p?.type !== "sms")) throw unavailable();
  const free = plans.filter(p => p.type === "free");
  if (free.length !== 1 || free[0].creditsType !== "sendLimit" || !Number.isInteger(free[0].credits) ||
      free[0].credits < 1 || free[0].credits > 300) throw unavailable();
  const verticals = account.planVerticals;
  if (verticals !== undefined && (!Array.isArray(verticals) || !verticals.length ||
      verticals.some(p => p?.planType !== "free" || p.status !== "active"))) throw unavailable();

  const { senders } = await brevo(c, "senders");
  if (!Array.isArray(senders)) throw unavailable();
  const matches = senders.filter(s => typeof s?.email === "string" && s.email.toLowerCase() === c.from.toLowerCase());
  if (matches.length !== 1 || matches[0].active !== true) throw unavailable();
}

async function send(c, alert) {
  const reference = createHash("sha256").update(alert.id).digest("hex").slice(0, 12);
  const reply = await brevo(c, "smtp/email", {
    sender: { email: c.from }, to: [{ email: c.to }],
    subject: "HemmaBo test payment alert",
    textContent: [
      "Test only. Check the private operator inbox.",
      "Signal " + alert.name.slice(5),
      "Time " + new Date(alert.at).toISOString(),
      "Reference " + reference,
      "Acknowledge the current alert in the console after investigation.",
    ].join("\n"),
    headers: { idempotencyKey: randomUUID() },
  });
  if (typeof reply.messageId !== "string" || !reply.messageId.trim() || "messageIds" in reply) throw unavailable();
  if (await decide(c, alert, "finish") !== "accepted") throw unavailable();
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
      if (state === "ready") {
        await preflight(c);
        state = await decide(c, alert, "claim");
        if (state === "claimed") {
          await send(c, alert);
          if (status === "idle") status = "accepted";
          continue;
        }
      }
      if (state === "uncertain") status = "uncertain";
      else if (state === "deferred") {
        if (status !== "uncertain") status = "deferred";
      } else if (state !== "accepted" && state !== "changed") throw unavailable();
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
