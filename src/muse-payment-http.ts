/**
 * The webhook of the Muse payment tests, over the simulated world: Stripe's events handed to the real
 * api/stripe-webhook.ts, directly or as signed HTTP requests. Only the network under it is a stand-in, and
 * the signing secrets are made up.
 */
import { createHmac } from "node:crypto";
import handler, { handleEvent } from "../api/stripe-webhook.js";
import { bookStay } from "../lib/muse-booking.js";
import { ACCOUNT, ARGS, MIN, SPT, T0, take, world, type Row, type World } from "./muse-payment-world.js";

export async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const { error, warn } = console;
  console.error = console.warn = () => {};
  try { return await fn(); } finally { console.error = error; console.warn = warn; }
}

export const event = (w: World, over: Row = {}): Row => ({
  id: "evt_1", type: "payment_intent.succeeded", account: ACCOUNT, livemode: false, data: { object: structuredClone(w.intents[0]) }, ...over,
});
export const deliver = (w: World, e: Row = event(w)) =>
  quiet(() => handleEvent(e as never, { muse: w.deps, supabase: w.deps.db } as never)).then((r) => r.status, () => "again");

/** Paid at minute 3; the event arrives while the booking is pending (4A) or has ended (4B). */
export async function paidAtThree(ended: boolean): Promise<World> {
  const w = world();
  w.pay[SPT] = "processing";
  await bookStay(ARGS, w.deps);
  take(w.intents[0], T0 + 3 * MIN);
  w.later((ended ? 20 : 5) * MIN);
  if (ended) w.expireHolds();
  return w;
}

export const SECRET = "whsec_simulated_not_a_secret";
export const NODE = "https://node.example.test";
export const ENV = {
  STRIPE_CONNECT_WEBHOOK_SECRET: SECRET, STRIPE_WEBHOOK_SECRET: "whsec_simulated_platform", STRIPE_SECRET_KEY: "sk_test_123",
  SUPABASE_URL: NODE, SUPABASE_SERVICE_ROLE_KEY: "simulated-service", SUPABASE_ANON_KEY: "simulated-anon", CHANNEX_PUSH_TOKEN: "",
};

/** The database's HTTP interface, the node's receipt function and Stripe, all from the same world. */
export function network(w: World): typeof fetch {
  const locks: Row[] = [];
  const json = (b: unknown, status = 200) => new Response(b === null ? null : JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.origin === "https://api.stripe.com") return w.deps.fetch(url.href, init);
    if (url.origin !== NODE) throw new Error(`no network in this test: ${url.origin}`);
    const payload = init?.body ? JSON.parse(String(init.body)) : null;
    if (url.pathname.startsWith("/functions/v1/")) { w.nodeSends(payload.bookingId); return json({ ok: true, sent: true }); }
    const table = url.pathname.split("/").pop()!, method = init?.method ?? "GET";
    const one = new Headers(init?.headers).get("accept")?.includes("vnd.pgrst.object");
    if (table === "booking_locks") {
      if (method === "POST") { locks.push({ id: `lock-${locks.length}`, ...payload }); return json(one ? locks.at(-1) : [locks.at(-1)], 201); }
      return method === "GET" ? json([]) : new Response(null, { status: 204 });
    }
    if (table === "property_blocked_dates") return json([]);
    let q = (w.deps.db as never as { from: (t: string) => any }).from(table);
    q = method === "PATCH" ? q.update(payload) : method === "POST" ? q.insert(payload) : q.select();
    for (const [k, v] of url.searchParams) {
      if (k === "select" || k === "order" || k === "columns") continue;
      if (k === "limit") { q = q.limit(Number(v)); continue; }
      if (k === "or") { q = q.or(v.slice(1, -1)); continue; }
      const [op, ...rest] = v.split("."), value = rest.join(".");
      q = op === "in" ? q.in(k, value.slice(1, -1).split(",").map((x) => x.replace(/"/g, ""))) : q[op](k, value === "null" ? null : value);
    }
    const { data, error } = await q;
    if (error) return json({ message: "", ...error }, error.code === "23505" ? 409 : 500);
    const rows = (Array.isArray(data) ? data : data ? [data] : []).map((r: Row) => (table === "properties" ? { buffer_nights_before: 0, buffer_nights_after: 0, ...r } : r));
    if (!one) return json(rows, method === "POST" ? 201 : 200);
    return rows.length === 1 ? json(rows[0]) : json({ code: "PGRST116", message: "", details: `The result contains ${rows.length} rows` }, 406);
  }) as typeof fetch;
}

export async function post(e: Row, secret = SECRET): Promise<{ status: number; body: Row }> {
  const raw = JSON.stringify(e), t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");
  const out = { status: 0, body: {} as Row };
  const res = { setHeader() {}, status(s: number) { out.status = s; return res; }, json(b: Row) { out.body = b; return res; } };
  await quiet(() => handler({ method: "POST", body: raw, headers: { "stripe-signature": `t=${t},v1=${v1}` } } as never, res as never) as Promise<unknown>);
  return out;
}
