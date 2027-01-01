/** The actual cron, signed Connect POST, guest approval and operator console over simulated transports. */
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { randomBytes } from "node:crypto";
import handler from "../api/muse-late-payments.js";
import { acknowledgePaymentAlert, notifyPaymentOps, readPaymentAlerts, reportPaymentAlerts } from "../lib/muse-alerts.js";
import { approvePayment, presentPayment } from "../lib/muse-approval.js";
import { ARGS, DOMAIN, MIN, SPT, T0, take, world, type Row } from "./muse-payment-world.js";
import { ENV, event, network, post, quiet } from "./muse-payment-http.js";

const local = "https://alert-fixture.upstash.io";
const env = { ...process.env }, previousFetch = globalThis.fetch;
afterEach(() => {
  mock.timers.reset();
  process.env = { ...env };
  globalThis.fetch = previousFetch;
});

function fixture() {
  Object.assign(process.env, ENV, { MUSE_ALERT_REDIS_REST_URL: local, MUSE_ALERT_REDIS_REST_TOKEN: "fake-private", CRON_SECRET: "fixture" });
  const commands: string[][] = [], stored = new Map<string, string>();
  let beforeAck: (() => void) | undefined;
  const send: typeof fetch = async (input, init) => {
    assert.equal(String(input), local);
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.cache, "no-store");
    assert.ok(init?.signal);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fake-private");
    const cmd = JSON.parse(String(init?.body));
    commands.push(cmd);
    if (cmd[0] === "HGETALL") return Response.json({ result: [...stored].flat() });
    if (cmd[0] === "HSET") {
      const was = stored.has(cmd[2]);
      stored.set(cmd[2], cmd[3]);
      return Response.json({ result: was ? 0 : 1 });
    }
    assert.equal(cmd[0], "EVAL");
    assert.deepEqual(cmd.slice(2, 4), [1, "muse:ops:v1"]);
    beforeAck?.();
    const [, , , , name, expected, ack] = cmd;
    if (stored.get(name) !== expected) return Response.json({ result: 0 });
    stored.delete(name);
    stored.set("ack:" + name, ack);
    return Response.json({ result: 1 });
  };
  globalThis.fetch = send;
  return { send, commands, stored, race: (f: () => void) => { beforeAck = f; } };
}

async function sweep(auth = true) {
  const out = { status: 0, body: {} as Row };
  const res = {
    setHeader() {},
    status(code: number) { out.status = code; return res; },
    json(value: Row) { out.body = value; return res; },
  };
  await quiet(() => handler({ headers: { authorization: auth ? "Bearer fixture" : "" } } as never, res as never));
  return out;
}

describe("Payment alert delivery and operator acknowledgement", () => {
  it("alarms on an unresolved payment, acks the exact receipt and rings again until the sweep is healthy", async () => {
    const { send, commands } = fixture();
    let open = 0;
    globalThis.fetch = async (input, init) => {
      if (String(input) === local) return send(input, init);
      const url = new URL(String(input));
      assert.equal(url.origin, ENV.SUPABASE_URL);
      assert.equal(url.pathname, "/rest/v1/bookings");
      assert.equal(init?.method, "HEAD");
      const n = url.searchParams.has("refund_outcome->>needs_attention") ? open : 0;
      return new Response(null, { headers: { "Content-Range": "*/" + n } });
    };
    assert.equal((await sweep(false)).status, 401);
    assert.equal((await sweep()).status, 200);
    assert.equal(commands.length, 0);
    open = 1;
    const run = await sweep();
    assert.deepEqual([run.status, run.body.production.alerts_queued], [500, true]);
    const terminal: string[] = [];
    assert.equal(await reportPaymentAlerts(s => terminal.push(s)), 1);
    assert.match(terminal[0], /^\u0007OPEN test:attention .* ack [a-f0-9]{32}$/);
    const id = terminal[0].split(" ").at(-1)!;
    assert.equal(await acknowledgePaymentAlert(id), true);
    assert.equal(await acknowledgePaymentAlert(id), false);
    assert.equal(await reportPaymentAlerts(() => assert.fail()), 0);
    assert.equal((await sweep()).status, 500);
    assert.equal(await acknowledgePaymentAlert(id), false);
    const signals = await readPaymentAlerts();
    assert.equal(signals.length, 2);
    assert.equal(signals.find(a => a.acknowledged)?.id, id);
    assert.notEqual(signals.find(a => !a.acknowledged)?.id, id);
    open = 0;
    assert.equal((await sweep()).status, 200);
    assert.equal(await reportPaymentAlerts(() => {}), 1); // human review stays queued
    assert.doesNotMatch(JSON.stringify(commands), /bookings|stripe|guest|fake-private|sk_test|Bearer|@|https:/i);
  });

  it("never deletes a newer signal racing the acknowledgement, keeps scopes separate and bounds a burst", async () => {
    const { stored, race } = fixture();
    const burst = await Promise.all(Array.from({ length: 100 }, () => notifyPaymentOps("connect", "test")));
    assert.ok(burst.every(Boolean));
    const [item] = await readPaymentAlerts();
    assert.equal(stored.size, 1);
    for (const scope of ["live", "review", "unknown"] as const) assert.ok(await notifyPaymentOps("connect", scope));
    assert.ok(await notifyPaymentOps("unfinished", "test"));
    const newer = "a".repeat(32) + ":" + Date.now();
    race(() => { stored.set(item.name, newer); });
    assert.equal(await acknowledgePaymentAlert(item.id), false);
    assert.equal(stored.get(item.name), newer);
    assert.equal(stored.size, 5);
    assert.equal(await acknowledgePaymentAlert("all"), false);
  });

  it("reports a failed check even if the primary database is unreachable, fails visibly if both channels fail", async () => {
    const { send } = fixture();
    globalThis.fetch = async (input, init) => String(input) === local ? send(input, init) : new Response(null, { status: 403 });
    const first = await sweep();
    assert.deepEqual([first.status, first.body.production.alerts_queued], [500, true]);
    assert.deepEqual((await readPaymentAlerts()).map(a => a.name), ["test:sweep"]);
    globalThis.fetch = async () => new Response(null, { status: 503 });
    const second = await sweep();
    assert.deepEqual([second.status, second.body.production.alerts_queued], [500, false]);
  });

  it("refuses ambiguous or missing receipts, bad console data and untrusted destinations", async () => {
    const { commands } = fixture();
    for (const url of ["https://alert-fixture.upstash.io@untrusted.invalid", "http://alert-fixture.upstash.io", ""]) {
      process.env.MUSE_ALERT_REDIS_REST_URL = url;
      assert.equal(await quiet(() => notifyPaymentOps("sweep", "test")), false);
      await assert.rejects(readPaymentAlerts());
    }
    assert.equal(commands.length, 0);
    process.env.MUSE_ALERT_REDIS_REST_URL = local;
    for (const send of [
      async () => { throw new Error("do not echo"); },
      async () => Response.json({ result: 1 }, { status: 429 }),
      async () => Response.json({ error: "refused", result: 1 }),
      async () => Response.json({ result: true }),
      async () => Response.json({ result: ["test:attention", "bad receipt"] }),
      async () => Response.json({ result: ["unexpected", "a".repeat(32) + ":" + Date.now()] }),
      async () => new Response("broken"),
    ]) {
      globalThis.fetch = send;
      assert.equal(await quiet(() => notifyPaymentOps("sweep", "test")), false);
      await assert.rejects(() => reportPaymentAlerts(() => assert.fail()), /^Error: Payment alert inbox unavailable$/);
    }
  });

  it("one delayed payment crosses guest consent, signed delivery, outage, console, manual receipt and retry", async () => {
    const { send, commands } = fixture();
    const w = world();
    w.pay[SPT] = "processing";
    const saved = new Map<string, string>();
    const session = {
      sessionId: randomBytes(32).toString("base64url"), expiresAt: T0 + 15 * MIN, secret: randomBytes(32).toString("base64url"),
      seller: { domain: DOMAIN, label: "Host 1" },
      store: {
        async save(k: string, v: string) { saved.set(k, v); return true; },
        async claim(k: string, v: string) { return saved.get(k) === v && saved.delete(k); },
      },
    };
    const quote = await presentPayment(ARGS, w.deps, session);
    const id = String(quote.structuredContent?.preview_id);
    await quiet(() => approvePayment(ARGS, w.deps, session, id));
    assert.deepEqual([w.creates.length, w.row.status, w.mails.length], [1, "pending", 0]);
    take(w.intents[0], T0 + 3 * MIN);
    w.later(5 * MIN);
    mock.timers.enable({ apis: ["Date"], now: w.clock });
    const localNet = network(w);
    let broken = true;
    globalThis.fetch = async (input, init) => String(input) === local ? send(input, init)
      : broken ? new Response(null, { status: 403 }) : localNet(input, init);
    const paid = event(w);
    assert.equal((await post(paid, "wrong")).status, 400);
    assert.equal(commands.length, 0);
    assert.equal((await post(paid)).status, 500);
    const [alert] = await readPaymentAlerts();
    assert.equal(alert.name, "test:connect");
    assert.ok(await acknowledgePaymentAlert(alert.id));
    assert.equal(w.row.status, "pending");
    broken = false;
    assert.equal((await post(paid)).status, 200);
    assert.equal((await post(paid)).status, 200);
    assert.ok((await approvePayment(ARGS, w.deps, session, id)).isError);
    assert.deepEqual([w.creates.length, w.row.status, w.mails.length, w.refunds.length], [1, "confirmed", 1, 0]);
    assert.doesNotMatch(JSON.stringify(commands), /acct_|pi_|spt_|example|email|host|guest|@|https:/i);
  });
});
