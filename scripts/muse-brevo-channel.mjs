// Test-only transactional channel. No database or process environment access.
// Drop raw provider errors, addresses and message IDs at the caller boundary.
function requireValid(value, stage) {
  if (!value) throw new Error(stage);
}
export function address(value) {
  return typeof value === "string" && value.length <= 254 && value.split("@")[0].length <= 64 &&
    /^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(value);
}

async function api(c, path, body) {
  requireValid(typeof c.apiKey === "string" && /^\S+$/.test(c.apiKey) && address(c.from) && address(c.to), "config");
  const response = await fetch("https://api.brevo.com/v3/" + path, {
    method: body ? "POST" : "GET", headers: { "api-key": c.apiKey, "Content-Type": "application/json" },
    body: body && JSON.stringify(body), redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5000),
  });
  requireValid(response.status === (body ? 201 : 200) && !response.redirected, "provider");
  const data = await response.json();
  requireValid(data && typeof data === "object" && !Array.isArray(data) && !("error" in data), "response");
  return data;
}

// Keep one short-lived permit per configuration object, consumed before
// the POST. The separate durable inbox claim still serializes all workers.
const permits = new WeakMap();
export async function preflight(c) {
  permits.delete(c);
  const route = { apiKey: c.apiKey, from: c.from, to: c.to };
  const a = await api(route, "account");
  requireValid(a.enterprise === false && a.relay?.enabled === true, "relay");
  requireValid(Array.isArray(a.plan) && a.plan.every(p => p?.type === "free" || p?.type === "sms"), "plan");
  const free = a.plan.filter(p => p.type === "free");
  requireValid(free.length === 1 && free[0].creditsType === "sendLimit" &&
    Number.isInteger(free[0].credits) && free[0].credits > 0 && free[0].credits <= 300, "quota");
  if (a.planVerticals !== undefined) requireValid(Array.isArray(a.planVerticals) && a.planVerticals.length &&
    a.planVerticals.every(p => p?.planType === "free" && p.status === "active"), "verticals");
  const { senders } = await api(route, "senders");
  requireValid(Array.isArray(senders), "senders");
  const own = senders.filter(s => typeof s?.email === "string" && s.email.toLowerCase() === route.from.toLowerCase());
  requireValid(own.length === 1 && own[0].active === true, "sender");
  permits.set(c, { ...route, at: Date.now() });
}

const validId = id => typeof id === "string" && id.length <= 320 &&
  /^<[^<>\s@]+@[a-zA-Z0-9.-]+>$/.test(id);
export async function sendTestAlert(c, alert, idempotencyKey) {
  const permit = permits.get(c);
  permits.delete(c);
  requireValid(permit && c.from === permit.from && c.to === permit.to && c.apiKey === permit.apiKey &&
    Date.now() >= permit.at && Date.now() - permit.at < 15_000, "permit");
  requireValid(typeof alert?.name === "string" && /^test:(connect|attention|unfinished|sweep)$/.test(alert.name) &&
    typeof alert.reference === "string" && /^[0-9a-f]{12}$/.test(alert.reference) &&
    typeof idempotencyKey === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(idempotencyKey), "signal");
  const response = await api(c, "smtp/email", {
    sender: { email: c.from }, to: [{ email: c.to }],
    subject: "TESTLARM " + alert.reference,
    textContent: "Reference " + alert.reference + "\nSignal " + alert.name.slice(5),
    headers: { idempotencyKey },
  });
  requireValid(validId(response.messageId) && !("messageIds" in response), "identifier");
  return response.messageId;
}

// Only the precise message and recipient may establish delivery. If Brevo
// cannot confirm it within the window, leave the attempt open to inspection.
export async function wasDelivered(c, messageId, retry = false) {
  requireValid(validId(messageId), "identifier");
  const params = new URLSearchParams({ messageId, event: "delivered", limit: "1" });
  for (let n = 0; n < (retry ? 1 : 4); n++) {
    if (n) await new Promise(resolve => setTimeout(resolve, 1500));
    const { events } = await api(c, "smtp/statistics/events?" + params);
    requireValid(Array.isArray(events) && events.length <= 1, "events");
    if (!events.length) continue;
    const [e] = events;
    return e?.event === "delivered" && e.messageId === messageId && e.email === c.to;
  }
  return false;
}
