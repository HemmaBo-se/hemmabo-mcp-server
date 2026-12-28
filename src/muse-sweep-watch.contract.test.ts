// Local simulated database and operator store. No external requests.
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import handler from "../api/muse-late-payments.js";
import { publishHealthySweep, sweepHeartbeat } from "../lib/muse-alerts.js";
import { ENV, quiet } from "./muse-payment-http.js";

const { monitor } = await import(new URL("../scripts/muse-sweep-watch.mjs", import.meta.url).href);
const saved = { ...process.env }, previousFetch = globalThis.fetch;
const base = "https://monitor-fixture.upstash.io";
const name = "{muse:ops:v1}:sweep:v1:";
const at = Date.parse("2030-01-15T12:00:00Z");
const minute = 60_000;
afterEach(() => {
  mock.timers.reset();
  process.env = { ...saved };
  globalThis.fetch = previousFetch;
});

function fixture() {
  mock.timers.enable({ apis: ["Date"], now: at });
  process.env = { ...ENV, CRON_SECRET: "fixture", MUSE_ALERT_REDIS_REST_TOKEN: "private-fixture",
    MUSE_ALERT_REDIS_REST_URL: base };
  const ops: unknown[][] = [];
  const memory = new Map<string, unknown>();
  const f = { ops, memory, problem: false, dbDown: false, reads: 0, unexpected: 0, storeDown: false };
  globalThis.fetch = async (target, init) => {
    const url = new URL(String(target));
    if (url.origin === ENV.SUPABASE_URL && url.pathname === "/rest/v1/bookings" && init?.method === "HEAD") {
      f.reads++;
      if (f.dbDown) return new Response(null, { status: 403 });
      const open = f.problem && url.searchParams.has("refund_outcome->>needs_attention");
      return new Response(null, { headers: { "Content-Range": open ? "*/1" : "*/0" } });
    }
    if (String(target) === base && init?.method === "POST" && init.redirect === "error" &&
        init.cache === "no-store" && init.signal && new Headers(init.headers).get("authorization") === "Bearer private-fixture") {
      const cmd = JSON.parse(String(init.body));
      ops.push(cmd);
      if (f.storeDown) throw new Error("sensitive provider detail");
      if (cmd[0] === "GET") return Response.json({ result: memory.get(cmd[1]) ?? null });
      if (cmd[0] === "SET") {
        memory.set(cmd[1], cmd[2]); // Persist beyond expiration to exercise the reader's own clock.
        return Response.json({ result: "OK" });
      }
      if (cmd[0] === "HSET") return Response.json({ result: 1 });
    }
    f.unexpected++;
    throw new Error("No other network");
  };
  return f;
}

async function sweep(authorized = true) {
  let code = 0;
  const out = { setHeader() {}, status(n: number) { code = n; return out; }, json() {} };
  const headers = authorized ? { authorization: "Bearer fixture" } : {};
  await quiet(() => handler({ headers } as never, out as never));
  return code;
}

describe("Independent sweep freshness", () => {
  it("requires explicit opt-in, an authorized run and the exact payment mode", async () => {
    const f = fixture();
    assert.equal(await sweep(), 200);
    process.env.MUSE_SWEEP_HEARTBEAT = "test";
    assert.equal(await sweep(false), 401);
    await quiet(() => publishHealthySweep("review"));
    await quiet(() => publishHealthySweep("unknown"));
    for (const flag of ["true", "live", " test", "test "]) {
      process.env.MUSE_SWEEP_HEARTBEAT = flag;
      assert.equal(await sweep(), 200);
    }
    assert.ok(f.reads > 0);
    assert.deepEqual(f.ops, []);
    assert.equal(f.unexpected, 0);
  });

  it("records only a timestamp in a separate expiring key, isolated by scope", async () => {
    const f = fixture();
    process.env.MUSE_SWEEP_HEARTBEAT = "test";
    assert.equal(await sweep(), 200);
    assert.equal(await sweepHeartbeat("test"), "fresh");
    assert.equal(await sweepHeartbeat("live"), "missing");
    assert.deepEqual(f.ops, [
      ["SET", name + "test", String(at), "EX", 900], ["GET", name + "test"], ["GET", name + "live"],
    ]);
    process.env.MUSE_SWEEP_HEARTBEAT = "live";
    process.env.STRIPE_SECRET_KEY = "rk_live_fixture";
    assert.equal(await sweep(), 200);
    assert.equal(await sweepHeartbeat("live"), "fresh");
    assert.equal(f.unexpected, 0);
  });

  it("never refreshes a failed sweep, never suppresses incident reporting and recovers after a good run", async () => {
    const f = fixture();
    process.env.MUSE_SWEEP_HEARTBEAT = "test";
    assert.equal(await sweep(), 200);
    mock.timers.setTime(at + 10 * minute);
    f.problem = true;
    assert.equal(await sweep(), 500);
    f.problem = false;
    f.dbDown = true;
    assert.equal(await sweep(), 500);
    assert.deepEqual(f.ops.slice(1).map(c => c.slice(0, 3)), [
      ["HSET", "muse:ops:v1", "test:attention"], ["HSET", "muse:ops:v1", "test:sweep"],
    ]);
    mock.timers.setTime(at + 15 * minute);
    assert.equal(await sweepHeartbeat("test"), "stale");
    f.dbDown = false;
    assert.equal(await sweep(), 200);
    assert.equal(await sweepHeartbeat("test"), "fresh");
    assert.equal(f.unexpected, 0);
  });

  it("detects silence with an empty store and rejects malformed, future and expired observations", async () => {
    const f = fixture();
    const lines: string[] = [];
    const check = () => monitor(["check", "test"], (s: string) => lines.push(s));
    assert.equal(await check(), 1);
    for (const v of ["private-fixture", String(at + 1), at, false, { raw: "secret" }]) {
      f.memory.set(name + "test", v);
      assert.equal(await check(), 2);
    }
    f.memory.set(name + "test", String(at));
    mock.timers.setTime(at + 15 * minute - 1);
    assert.equal(await check(), 0);
    mock.timers.setTime(at + 15 * minute);
    assert.equal(await check(), 1);
    mock.timers.setTime(at + 24 * 60 * minute);
    assert.equal(await check(), 1);
    assert.equal(lines.filter(l => l.startsWith("\u0007")).length, lines.length - 1);
    assert.doesNotMatch(lines.join(" "), /secret|private-fixture|upstash|[0-9]{13}/);
    assert.ok(f.ops.every(c => c[0] === "GET"));
    assert.equal(f.reads + f.unexpected, 0);
  });

  it("reports store loss without leaking errors, modifying the sweep response or retrying writes", async () => {
    const f = fixture();
    process.env.MUSE_SWEEP_HEARTBEAT = "test";
    f.storeDown = true;
    assert.equal(await sweep(), 200);
    const lines: string[] = [];
    assert.equal(await monitor(["check", "test"], (line: string) => lines.push(line)), 2);
    assert.match(lines[0], /^\u0007PAYMENT SWEEP test UNAVAILABLE/);
    assert.doesNotMatch(lines[0], /sensitive|detail|private-fixture/);
    assert.deepEqual(f.ops.map(c => c[0]), ["SET", "GET"]);
    delete process.env.MUSE_ALERT_REDIS_REST_TOKEN;
    assert.equal(await sweepHeartbeat("test"), "unavailable");
    assert.equal(f.ops.length, 2);
    assert.equal(f.unexpected, 0);
  });

  it("rejects ambiguous writes and reads while keeping provider text out of the terminal", async () => {
    fixture();
    process.env.MUSE_SWEEP_HEARTBEAT = "test";
    const calls: string[] = [], lines: string[] = [];
    const previousError = console.error;
    try {
      console.error = line => lines.push(String(line));
      globalThis.fetch = async (_, init) => {
        const [op] = JSON.parse(String(init?.body));
        calls.push(op);
        return Response.json({ result: op === "SET" ? "OK" : String(at), error: "private-fixture" });
      };
      await publishHealthySweep("test");
      assert.equal(await monitor(["check", "test"], (s: string) => lines.push(s)), 2);
    } finally { console.error = previousError; }
    assert.deepEqual(calls, ["SET", "GET"]);
    assert.deepEqual(JSON.parse(lines[0]), { event: "muse_sweep_heartbeat_failed" });
    assert.match(lines[1], /UNAVAILABLE/);
    assert.doesNotMatch(lines.join(" "), /private-fixture/);
  });

  it("requires an explicit monitor mode and rings every minute until recovery", async () => {
    const f = fixture();
    for (const args of [[], ["check"], ["watch", "review"], ["check", "test", "live"], ["ack", "live"]]) {
      assert.equal(await monitor(args, () => {}), 2);
    }
    assert.equal(f.ops.length, 0);
    const lines: string[] = [];
    let n = 0;
    await assert.rejects(monitor(["watch", "test"], (s: string) => lines.push(s), async (ms: number) => {
      assert.equal(ms, minute);
      if (++n === 2) f.memory.set(name + "test", String(at));
      if (n === 4) throw new Error("end of simulation");
    }), /end of simulation/);
    assert.equal(f.ops.length, 4);
    assert.equal(lines.length, 3);
    assert.match(lines[0], /MISSING/);
    assert.equal(lines[1], lines[0]);
    assert.match(lines[2], /Recent successful/);
    assert.equal(f.reads + f.unexpected, 0);
  });
});
