/** The opt-in operations CLI against simulated Redis REST and Brevo. No network. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, describe, it } from "node:test";
import { acknowledgePaymentAlert, notifyPaymentOps, readPaymentAlerts, reportPaymentAlerts } from "../lib/muse-alerts.js";

const script = new URL("../scripts/muse-alert-brevo.mjs", import.meta.url);
const { runPass } = await import(script.href);
const channel = await import(new URL("../scripts/muse-brevo-channel.mjs", import.meta.url).href);
const env = { ...process.env };
const prior = globalThis.fetch;
afterEach(() => {
  process.env = { ...env };
  globalThis.fetch = prior;
});

const api = "https://api.brevo.com/v3/";
const redis = "https://isolated-ops.upstash.io";
const from = "sender@example.test", to = "operator@example.test";
const alert = "test:connect";
const messageId = "<fixture-mail@example.test>";
const proof = { messageId, event: "delivered", email: to };
const delivery = api + "smtp/statistics/events?messageId=" + encodeURIComponent(messageId) + "&event=delivered&limit=1";
const free = { type: "free", creditsType: "sendLimit", credits: 250 };
type Fields = Record<string, any>;

function fixture() {
  Object.assign(process.env, {
    MUSE_BREVO_ENABLE: "send-test-alerts-free", MUSE_BREVO_API_KEY: "fixture-mail-only",
    MUSE_BREVO_FROM: from, MUSE_BREVO_TO: to,
    MUSE_ALERT_REDIS_REST_TOKEN: "fixture-inbox-only", MUSE_ALERT_REDIS_REST_URL: redis,
  });
  const calls: string[] = [], posts: Fields[] = [];
  const inbox = new Map<string, string>();
  const marks = new Map<string, string>();
  const lookups = new Map<string, string>(), polling = new Set<string>();
  const cooldown = new Set<string>();
  const f = {
    calls, posts, inbox, marks, cooldown, lookups, polling,
    account: { enterprise: false, relay: { enabled: true }, plan: [free, { type: "sms", credits: 15 }],
      planVerticals: [{ planType: "free", status: "active" }] } as Fields,
    senders: [{ active: true, email: from }] as Fields[],
    response: () => Response.json({ messageId }, { status: 201 }),
    poll: async () => Response.json({ events: [proof] }),
    outage: "",
    hook: async () => {},
  };
  globalThis.fetch = async (target, init) => {
    const url = String(target);
    calls.push(url);
    const headers = new Headers(init?.headers);
    assert.equal(init?.cache, "no-store");
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    if (url === redis) {
      assert.equal(headers.get("authorization"), "Bearer fixture-inbox-only");
      assert.equal(headers.has("api-key"), false);
      const cmd = JSON.parse(String(init?.body));
      const ok = (result: unknown) => Response.json({ result });
      if (cmd[0] === "HGETALL") return ok([...inbox].flat());
      if (cmd[0] === "HSET") {
        const exists = inbox.has(cmd[2]);
        inbox.set(cmd[2], cmd[3]);
        return ok(exists ? 0 : 1);
      }
      assert.equal(cmd[0], "EVAL");
      if (cmd[2] === 1) {
        const [, , , , name, expected, ack] = cmd;
        if (inbox.get(name) !== expected) return ok(0);
        inbox.set("ack:" + name, ack);
        inbox.delete(name);
        return ok(1);
      }
      const [, lua, , key, journal, timer, lookupKey, pollKey, op, name, receipt, lookup] = cmd;
      assert.deepEqual([cmd[2], key, journal, timer, lookupKey, pollKey],
        [5, "muse:ops:v1", "{muse:ops:v1}:brevo:test:v1", journal + ":" + name,
          journal + ":lookup:" + name, journal + ":poll:" + name]);
      assert.doesNotMatch(lua, /HDEL/);
      if (f.outage === "invalid") return ok("bad");
      const mark = marks.get(name);
      if (op === "finish") {
        if (mark !== "attempted:" + receipt) return ok("changed");
        if (f.outage === "finish") throw Error("terminal marker lost");
        lookups.set(name, lookup);
        polling.add(name);
        marks.set(name, "accepted:" + receipt);
        return ok("accepted");
      }
      if (inbox.get(name) !== receipt) return ok("changed");
      if (op === "delivered") {
        if (mark !== "accepted:" + receipt || lookups.get(name) !== lookup) return ok("changed");
        if (f.outage === "delivered") throw Error("verified delivery lost");
        marks.set("delivered:" + name, receipt);
        lookups.delete(name);
        return ok("delivered");
      }
      if (mark === "accepted:" + receipt && marks.get("delivered:" + name) === receipt) return ok("delivered");
      if (op === "inspect" && mark === "accepted:" + receipt && lookups.has(name) && !polling.has(name)) {
        polling.add(name);
        return ok(["lookup", lookups.get(name)]);
      }
      if (mark === "attempted:" + receipt || mark === "accepted:" + receipt) return ok("uncertain");
      if (cooldown.has(name)) return ok("deferred");
      if (op === "inspect") return ok("ready");
      assert.equal(op, "claim");
      cooldown.add(name);
      marks.set(name, "attempted:" + receipt);
      if (f.outage === "claim") throw Error("reply lost");
      return ok("claimed");
    }
    assert.equal(headers.has("authorization"), false);
    assert.equal(headers.get("api-key"), "fixture-mail-only");
    if (url === api + "account") return Response.json(f.account);
    if (url === api + "senders") {
      await f.hook();
      return Response.json({ senders: f.senders });
    }
    if (url === delivery) {
      assert.equal(init?.method, "GET");
      assert.equal(init?.body, undefined);
      return f.poll();
    }
    assert.equal(url, api + "smtp/email");
    assert.equal(init?.method, "POST");
    posts.push(JSON.parse(String(init.body)));
    return f.response();
  };
  return f;
}

describe("Separate test-only Brevo operator transport", () => {
  it("binds a short-lived single-use permit to the checked account and route", async () => {
    const f = fixture();
    const c = { from, to, apiKey: "fixture-mail-only" };
    const signal = { name: alert, reference: "deffacedabcd" };
    const uuid = "00000000-0000-4000-8000-000000000001";
    const send = (payload = signal) => channel.sendTestAlert(c, payload, uuid);
    await assert.rejects(send(), /permit/);
    f.hook = async () => { c.to = "new@example.test"; };
    await channel.preflight(c);
    await assert.rejects(send(), /permit/);
    c.to = to;
    f.hook = async () => {};
    await channel.preflight(c);
    c.apiKey = "other-fixture";
    await assert.rejects(send(), /permit/);
    c.apiKey = "fixture-mail-only";
    await channel.preflight(c);
    const clock = Date.now;
    try {
      Date.now = () => clock() + 16_000;
      await assert.rejects(send(), /permit/);
    } finally { Date.now = clock; }
    for (const payload of [{ ...signal, name: "live:connect" }, { ...signal, reference: "text\\nURL" }]) {
      await channel.preflight(c);
      await assert.rejects(send(payload), /signal/);
      await assert.rejects(send(), /permit/);
    }
    assert.equal(f.posts.length, 0);
    await channel.preflight(c);
    assert.equal(await send(), messageId);
    await assert.rejects(send(), /permit/);
    assert.equal(f.posts.length, 1);
  });

  it("fails closed before any request without explicit enablement and a single operator and sender", async () => {
    for (const patch of [
      { MUSE_BREVO_ENABLE: "true" }, { MUSE_BREVO_ENABLE: "" },
      { MUSE_BREVO_API_KEY: "" }, { MUSE_BREVO_FROM: "group" },
      { MUSE_BREVO_TO: to + ",x@example.test" }, { MUSE_BREVO_FROM: from + "\r\nBcc: other@example.test" },
      { MUSE_BREVO_TO: "Name <operator@example.test>" }, { MUSE_ALERT_REDIS_REST_URL: "https://other.invalid" },
      { MUSE_BREVO_API_KEY: "fixture-inbox-only" },
    ]) {
      const f = fixture();
      Object.assign(process.env, patch);
      assert.ok(["failed", "disabled"].includes(await runPass("watch")));
      assert.equal(await runPass("ack"), "invalid");
      assert.deepEqual(f.calls, []);
    }
  });

  it("ignores live, review, unknown and acknowledged alerts, and check is read-only", async () => {
    const f = fixture();
    for (const scope of ["live", "review", "unknown"] as const) await notifyPaymentOps("connect", scope);
    assert.equal(await runPass("once"), "idle");
    assert.ok(f.calls.every(url => url === redis));
    await notifyPaymentOps("connect", "test");
    assert.equal(await runPass("check"), "checked");
    assert.deepEqual([f.posts.length, f.marks.size], [0, 0]);
    const id = f.inbox.get(alert)!.split(":")[0];
    assert.ok(await acknowledgePaymentAlert(id));
    assert.equal(await runPass("watch"), "idle");
    assert.equal(f.posts.length, 0);
  });

  it("requires a free send limit, available credit, enabled relay and one active sender", async () => {
    for (const patch of [
      { enterprise: true }, { relay: { enabled: false } }, { plan: [] }, { plan: [free, free] },
      { plan: [free, { type: "payAsYouGo" }] }, { plan: [{ ...free, type: "subscription" }] },
      { plan: [{ ...free, creditsType: "credits" }] }, { plan: [{ ...free, credits: 0 }] },
      { plan: [{ ...free, credits: 301 }] }, { plan: [{ ...free, credits: "1" }] },
      { planVerticals: [{ planType: "paid", status: "active" }] },
      { planVerticals: [{ planType: "free", status: "inactive" }] },
    ]) {
      const f = fixture();
      Object.assign(f.account, patch);
      await notifyPaymentOps("connect", "test");
      assert.equal(await runPass("once"), "failed");
      assert.deepEqual([f.posts.length, f.marks.size], [0, 0]);
    }
    for (const senders of [[], [{ email: from, active: false }], [{ email: to, active: true }],
      [{ email: from, active: true }, { email: from, active: true }]]) {
      const f = fixture();
      f.senders = senders;
      await notifyPaymentOps("connect", "test");
      assert.equal(await runPass("once"), "failed");
      assert.deepEqual([f.posts.length, f.marks.size], [0, 0]);
    }
  });

  it("sends one plain notification across 32 pollers and a fresh module, without acknowledging", async () => {
    const f = fixture();
    await notifyPaymentOps("connect", "test");
    const id = f.inbox.get(alert)!.split(":")[0];
    const passes = await Promise.all(Array.from({ length: 32 }, () => runPass("watch")));
    assert.equal(passes.filter(x => x === "delivered").length, 1);
    assert.equal(f.calls.filter(url => url === delivery).length, 1);
    assert.equal(f.marks.get(alert), "accepted:" + f.inbox.get(alert));
    assert.equal(f.marks.get("delivered:" + alert), f.inbox.get(alert));
    const restart = await import(script.href + "?restart");
    f.cooldown.clear();
    assert.equal(await restart.runPass("once"), "idle");
    assert.equal(f.posts.length, 1);
    const [post] = f.posts;
    assert.deepEqual(Object.keys(post).sort(), ["headers", "sender", "subject", "textContent", "to"]);
    assert.deepEqual(post.to, [{ email: to }]);
    assert.deepEqual(post.sender, { email: from });
    const reference = createHash("sha256").update(id).digest("hex").slice(0, 12);
    assert.equal(post.subject, "TESTLARM " + reference);
    assert.equal(post.textContent, "Reference " + reference + "\nSignal connect");
    const lines: string[] = [];
    assert.equal(await reportPaymentAlerts(line => lines.push(line)), 1);
    assert.ok(lines[0].includes(" ref " + reference + "  ack " + id));
    assert.equal(await acknowledgePaymentAlert(reference), false);
    assert.deepEqual(Object.keys(post.headers), ["idempotencyKey"]);
    assert.match(post.headers.idempotencyKey, /^[0-9a-f-]{36}$/);
    assert.doesNotMatch(post.textContent, /https?:|@|acct_|pi_|spt_|booking_id|fixture-|guest|<|>/i);
    assert.equal(JSON.stringify(post).includes(id), false);
    assert.deepEqual((await readPaymentAlerts()).map(x => [x.id, x.acknowledged]), [[id, false]]);
  });

  it("records acceptance before asking for delivery, never treating a provider ID as proof", async () => {
    const restart = await import(script.href + "?unverified");
    for (const poll of [
      async () => { throw Error("delivery status timeout"); },
      async () => Response.json({ events: [proof] }, { status: 403 }),
      async () => Response.json({ events: [{ ...proof, email: from }] }),
      async () => Response.json({ events: [{ ...proof, messageId: "<other@example.test>" }] }),
      async () => Response.json({ events: [{ ...proof, event: "deferred" }] }),
      async () => Response.json({ events: [proof, proof] }),
      async () => Response.json({ events: null }),
    ]) {
      const f = fixture();
      await notifyPaymentOps("connect", "test");
      const marker = "accepted:" + f.inbox.get(alert);
      let beforePoll: string | undefined;
      f.poll = async () => { beforePoll = f.marks.get(alert); return poll(); };
      assert.equal(await runPass("once"), "uncertain");
      assert.equal(beforePoll, marker);
      assert.equal(f.marks.get(alert), marker);
      f.cooldown.clear();
      assert.equal(await restart.runPass("watch"), "uncertain");
      assert.equal(f.posts.length, 1);
      assert.equal(f.calls.filter(url => url === delivery).length, 1);
      assert.equal((await readPaymentAlerts())[0].acknowledged, false);
    }
  });

  it("bounds empty event polls and keeps the accepted marker visible across restarts", async () => {
    const f = fixture();
    f.poll = async () => Response.json({ events: [] });
    await notifyPaymentOps("connect", "test");
    assert.equal(await runPass("once"), "uncertain");
    f.cooldown.clear();
    const restart = await import(script.href + "?delayed");
    assert.equal(await restart.runPass("once"), "uncertain");
    assert.equal(f.calls.filter(url => url === delivery).length, 4);
    assert.equal(f.marks.get(alert), "accepted:" + f.inbox.get(alert));
    assert.equal(f.posts.length, 1);
    assert.equal((await readPaymentAlerts())[0].acknowledged, false);
  });

  it("recovers late evidence with one GET across 32 restarted watchers without another POST or ACK", async () => {
    const f = fixture();
    await notifyPaymentOps("connect", "test");
    f.poll = async () => { throw Error("timeout"); };
    assert.equal(await runPass("once"), "uncertain");
    assert.equal(f.lookups.get(alert)?.includes(to), false);
    f.polling.clear();
    f.cooldown.clear();
    f.poll = async () => Response.json({ events: [proof] });
    const restart = await import(script.href + "?late");
    const results = await Promise.all(Array.from({ length: 32 }, () => restart.runPass("watch")));
    assert.equal(results.filter(x => x === "delivered").length, 1);
    assert.equal(f.marks.get(alert), "accepted:" + f.inbox.get(alert));
    assert.equal(f.marks.get("delivered:" + alert), f.inbox.get(alert));
    assert.equal(f.lookups.size, 0);
    assert.equal(f.calls.filter(url => url === delivery).length, 2);
    assert.equal(f.calls.filter(url => url === api + "account").length, 1);
    assert.equal(f.posts.length, 1);
    assert.equal((await readPaymentAlerts())[0].acknowledged, false);
  });

  it("never resends or reassigns an accepted alert after lookup expiry or a route change", async () => {
    for (const change of ["expired", "sender", "recipient", "corrupt", "replaced", "ack"]) {
      const f = fixture();
      await notifyPaymentOps("connect", "test");
      f.poll = async () => { throw Error("timeout"); };
      assert.equal(await runPass("once"), "uncertain");
      const mark = f.marks.get(alert);
      f.polling.clear();
      if (change !== "replaced") f.cooldown.clear();
      if (change === "expired") f.lookups.clear();
      if (change === "sender") process.env.MUSE_BREVO_FROM = "new@example.test";
      if (change === "recipient") process.env.MUSE_BREVO_TO = "new@example.test";
      if (change === "corrupt") f.lookups.set(alert, f.lookups.get(alert)! + "invalid");
      if (change === "replaced") await notifyPaymentOps("connect", "test");
      if (change === "ack") assert.ok(await acknowledgePaymentAlert((await readPaymentAlerts())[0].id));
      f.poll = async () => Response.json({ events: [proof] });
      assert.equal(await runPass("watch"), change === "replaced" ? "deferred" : change === "ack" ? "idle" : "uncertain");
      assert.equal(f.marks.get(alert), mark);
      assert.equal(f.calls.filter(url => url === delivery).length, 1);
      assert.equal(f.posts.length, 1);
    }
  });

  it("does not mark a replacement alert delivered during the status lookup", async () => {
    const f = fixture();
    await notifyPaymentOps("connect", "test");
    const old = f.inbox.get(alert);
    f.poll = async () => {
      await notifyPaymentOps("connect", "test");
      return Response.json({ events: [proof] });
    };
    assert.equal(await runPass("once"), "failed");
    assert.equal(f.marks.get(alert), "accepted:" + old);
    assert.notEqual(f.inbox.get(alert), old);
    assert.equal(await runPass("watch"), "deferred");
    assert.equal(f.posts.length, 1);
    assert.equal((await readPaymentAlerts())[0].acknowledged, false);
  });

  it("rechecks the original receipt atomically after provider preflight", async () => {
    for (const action of ["human", "newer"]) {
      const f = fixture();
      await notifyPaymentOps("connect", "test");
      const id = f.inbox.get(alert)!.split(":")[0];
      f.hook = async () => {
        if (action === "human") await acknowledgePaymentAlert(id);
        else await notifyPaymentOps("connect", "test");
      };
      assert.equal(await runPass("once"), "idle");
      assert.equal(f.posts.length, 0);
    }
  });

  it("defers repeated alerts, allows another class and never reuses a replaced receipt", async () => {
    const f = fixture();
    await notifyPaymentOps("connect", "test");
    assert.equal(await runPass("once"), "delivered");
    await notifyPaymentOps("connect", "test");
    await notifyPaymentOps("sweep", "test");
    assert.equal(await runPass("once"), "deferred");
    assert.equal(f.posts.length, 2);
    f.cooldown.clear();
    assert.equal(await runPass("watch"), "delivered");
    assert.equal(f.posts.length, 3);
    assert.equal(new Set(f.posts.map(p => p.headers.idempotencyKey)).size, 3);
    assert.equal((await readPaymentAlerts()).filter(a => !a.acknowledged).length, 2);
  });

  it("never repeats ambiguous or rejected POSTs, even after restart and cooldown expiry", async () => {
    for (const response of [
      () => { throw Error("lost network response"); }, () => Response.json({ error: "quota" }, { status: 429 }),
      () => Response.json({ messageId: "bad" }, { status: 500 }), () => Response.json({}, { status: 201 }),
      () => new Response("broken", { status: 201 }), () => new Response(null, { status: 302 }),
    ]) {
      const f = fixture();
      f.response = response;
      await notifyPaymentOps("connect", "test");
      assert.equal(await runPass("once"), "failed");
      f.cooldown.clear();
      assert.equal(await runPass("watch"), "uncertain");
      assert.equal(f.posts.length, 1);
      assert.equal((await readPaymentAlerts())[0].acknowledged, false);
    }
  });

  it("fails closed on lost claim, lost acceptance or delivery markers and unexpected Redis responses", async () => {
    for (const fault of ["claim", "finish", "delivered", "invalid"]) {
      const f = fixture();
      f.outage = fault;
      await notifyPaymentOps("connect", "test");
      assert.equal(await runPass("once"), "failed");
      assert.equal(f.posts.length, ["finish", "delivered"].includes(fault) ? 1 : 0);
      if (fault !== "invalid") assert.equal(await runPass("once"), "uncertain");
      assert.equal((await readPaymentAlerts())[0].acknowledged, false);
    }
  });
});
