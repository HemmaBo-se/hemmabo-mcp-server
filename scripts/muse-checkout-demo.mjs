#!/usr/bin/env node
// Run with node --import tsx scripts/muse-checkout-demo.mjs. Only local, synthetic
// data. The demo has no configuration, credentials or integration with /mcp/muse.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { Socket } from "node:net";
import { Readable } from "node:stream";

const offline = () => { throw new Error("Offline demo"); };
globalThis.fetch = offline;
Socket.prototype.connect = offline; // Accept loopback browser requests, never initiate a connection.
const { ARGS, DOMAIN, T0, world } = await import("../src/muse-payment-world.ts");
const { checkoutView } = await import("../lib/muse-checkout-view.ts");

const random = () => randomBytes(32).toString("base64url");
const secret = random();
const sessions = new Map();
const ttl = 15 * 60_000;
const cookie = "checkout_" + random().slice(0, 12);

function openSession() {
  const started = Date.now();
  const w = world();
  w.deps.now = () => {
    w.later(Date.now() - started);
    return new Date(w.clock);
  };
  const sessionId = random();
  // Only for this single-process simulator. Check-and-delete has no await.
  const values = new Map();
  const store = {
    async save(key, value, ttlMs) {
      values.set(key, { value, expires: Date.now() + ttlMs });
      return true;
    },
    async claim(key, value) {
      const row = values.get(key);
      if (!row || row.value !== value || Date.now() >= row.expires) return false;
      return values.delete(key);
    },
  };
  const session = { sessionId, secret, store, expiresAt: T0 + ttl, seller: { domain: DOMAIN, label: "Host 1" } };
  const entry = { session, w, started };
  sessions.set(sessionId, entry);
  return entry;
}

function prune() {
  for (const [id, entry] of sessions) if (Date.now() >= entry.started + ttl) sessions.delete(id);
}
setInterval(prune, 60_000).unref();

const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (req, res) => {
  function stop(status) {
    res.writeHead(status, { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" });
    res.end("Endast test. Förfrågan avvisades.");
  }
  try {
    const host = "127.0.0.1:" + server.address().port;
    const origin = "http://" + host;
    if (req.headers.host !== host || req.url !== "/checkout") return stop(404);
    if (!["GET", "POST"].includes(req.method)) return stop(405);
    if (req.headers.origin && req.headers.origin !== origin) return stop(403);
    if (![undefined, "none", "same-origin"].includes(req.headers["sec-fetch-site"])) return stop(403);
    prune();
    const cookies = (req.headers.cookie ?? "").split(/;\s*/).filter(c => c.startsWith(cookie + "="));
    if (cookies.length > 1) return stop(403);
    let entry = sessions.get(cookies[0]?.slice(cookie.length + 1));
    if (!entry) {
      if (req.method !== "GET") return stop(403);
      if (sessions.size >= 32) return stop(429);
      entry = openSession();
      res.setHeader("Set-Cookie", cookie + "=" + entry.session.sessionId +
        "; HttpOnly; SameSite=Strict; Path=/checkout; Max-Age=" + ttl / 1000);
    }
    const request = new Request(origin + "/checkout", {
      method: req.method,
      headers: req.headers,
      ...(req.method === "POST" && { body: Readable.toWeb(req), duplex: "half" }),
    });
    const { w, session } = entry;
    const result = await checkoutView(request, { session, origin, args: ARGS, deps: w.deps });
    res.writeHead(result.status, Object.fromEntries(result.headers));
    res.end(await result.text());
  } catch {
    if (!res.headersSent) stop(500);
    else res.end();
  }
});

server.listen(0, "127.0.0.1", () => {
  console.log("Endast test · http://127.0.0.1:" + server.address().port + "/checkout");
});
