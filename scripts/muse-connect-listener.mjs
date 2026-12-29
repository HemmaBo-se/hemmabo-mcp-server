/**
 * Stripe CLI Connect delivery drill. No account discovery, API actions or
 * public webhook. The parent supplies a pre-verified sandbox key and account.
 * Only the CLI gets that key. The isolated handler starts with an empty ledger.
 * Optional replay keeps only the two signed envelopes bound to this run.
 */
import http from "node:http";
import childProcess from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker, parentPort, workerData } from "node:worker_threads";

const paid = "payment_intent.succeeded", refunded = "charge.refunded";
const intent = id => typeof id === "string" && /^pi_[A-Za-z0-9]+$/.test(id);
const charge = id => typeof id === "string" && /^ch_[A-Za-z0-9]+$/.test(id);
const failed = () => new Error("No verified Stripe Connect sandbox delivery pair");
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

// No signing material, request bodies, account identifiers or CLI output go
// into results or diagnostics. The worker receives no parent environment.
if (parentPort && workerData?.job === "connect-receiver") {
  const { register } = await import("tsx/esm/api");
  register({ tsconfig: false });
  const { default: handler, verifyStripeSignature } = await import("../api/stripe-webhook.ts");
  const { ENV, NODE, network } = await import("../src/muse-payment-http.ts");
  const { world } = await import("../src/muse-payment-world.ts");
  const ledger = world(), local = network(ledger);
  Object.assign(process.env, ENV, { STRIPE_WEBHOOK_SECRET: "", STRIPE_CONNECT_WEBHOOK_SECRET: "" });
  // Only an empty booking lookup is permitted, even inside the simulator.
  let lookups = 0;
  const pair = {};
  const drill = workerData.target ? await import("./muse-standard-ledger.mjs") : null;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== NODE || url.pathname !== "/rest/v1/bookings" || (init?.method ?? "GET") !== "GET") {
      throw failed();
    }
    lookups++;
    return local(input, init);
  };

  async function verify({ raw, sig }) {
    const body = Buffer.from(raw);
    if (!verifyStripeSignature(body, sig, process.env.STRIPE_CONNECT_WEBHOOK_SECRET).valid) return { code: 400 };
    const e = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    const obj = e?.data?.object;
    if (e?.object !== "event" || typeof e.id !== "string" || !/^evt_[A-Za-z0-9]+$/.test(e.id) ||
        e.account !== workerData.account || e.livemode !== false || obj?.livemode !== false ||
        ![paid, refunded].includes(e.type)) return { code: 403 };
    const payment = e.type === paid;
    const pi = payment ? obj.id : obj.payment_intent;
    const ch = payment ? obj.latest_charge : obj.id;
    if (!intent(pi) || !charge(ch) || obj.currency !== "sek" || obj.amount !== 1000 ||
        obj.status !== "succeeded" || obj.application_fee_amount !== null || obj.transfer_data !== null ||
        (payment ? obj.object !== "payment_intent" || obj.amount_received !== 1000 :
          obj.object !== "charge" || obj.paid !== true || obj.captured !== true || obj.amount_captured !== 1000 ||
          obj.refunded !== true || obj.amount_refunded !== 1000)) return { code: 422, payment };

    // The full handler verifies the same bytes a second time and must reach
    // the Connect booking lookup. An unrelated ignored event is insufficient.
    const before = lookups;
    let code, answer;
    const res = { setHeader() {}, status(n) { code = n; return res; }, json(value) { answer = value; } };
    await handler({ method: "POST", body, headers: { "stripe-signature": sig } }, res);
    if (code !== 200 || answer?.received !== true || answer.event_id !== e.id || answer.status !== "ignored" ||
        lookups === before || ledger.rows.length || ledger.sent.length || ledger.mails.length) return { code: 500, payment };
    if (drill?.bound(obj.metadata, workerData.target)) {
      pair[payment ? "payment" : "reversal"] ??= { raw: body, sig, event: e.id, payment, pi, ch };
    }
    return { code: 200, event: e.id, payment, pi, ch };
  }
  parentPort.on("message", async message => {
    if (message.secret) {
      process.env.STRIPE_CONNECT_WEBHOOK_SECRET = message.secret;
      parentPort.postMessage({ ready: true });
      return;
    }
    if (message.replay) {
      let receipt = false;
      try {
        receipt = await drill.reconcile({ ...message.replay, ...workerData.target, account: workerData.account },
          pair, process.env.STRIPE_CONNECT_WEBHOOK_SECRET);
      } catch { /* No Stripe payloads or exception text in diagnostics. */ }
      parentPort.postMessage({ replayed: true, receipt });
      return;
    }
    let result;
    try { result = await verify(message); } catch { result = { code: 400 }; }
    parentPort.postMessage({ seq: message.seq, ...result });
  });
  parentPort.postMessage({ loaded: true });
}

async function stopChild(child) {
  if (!child || child.exitCode != null || child.signalCode != null || !child.pid) return;
  await new Promise(resolve => {
    const force = setTimeout(() => child.kill("SIGKILL"), 1000);
    const finish = setTimeout(resolve, 2000);
    child.once("close", () => { clearTimeout(force); clearTimeout(finish); resolve(); });
    child.kill("SIGTERM");
  });
}

export async function startConnectListener({ key, account, ledger, startupTimeoutMs = 30_000 }) {
  if (typeof key !== "string" || !/^(?:sk|rk)_test_[A-Za-z0-9]{12,}$/.test(key) ||
      typeof account !== "string" || !/^acct_[A-Za-z0-9]+$/.test(account) ||
      !Number.isSafeInteger(startupTimeoutMs) || startupTimeoutMs < 1 || startupTimeoutMs > 30_000 ||
      process.env.NODE_DEBUG) throw failed();

  const path = "/" + randomBytes(24).toString("hex");
  const ready = deferred(), matched = deferred(), replayed = deferred();
  // Diagnostics contain bounded flags only. No raw CLI or provider strings
  // are copied out, even when the target never arrives or the worker exits.
  const flags = new Set();
  const diagnostics = () => ({
    snapshot: flags.has("snapshot"), http: flags.has("http"), signature: flags.has("signature"),
    scope: flags.has("scope"), paymentShape: flags.has("paymentShape"), refundShape: flags.has("refundShape"),
    handler: flags.has("handler"), payment: flags.has("payment"), refund: flags.has("refund"),
    transportError: flags.has("transportError"), invalidSignature: flags.has("invalidSignature"),
  });
  const pending = new Map(), seen = new Map(), pairs = new Map();
  let child, worker, home, closing, stopped = false, armed = false;
  let seq = 0, target, expectedCharge, deadline, lifetime, waitTimer;
  const respond = (res, code) => { res.writeHead(code, { "Cache-Control": "no-store" }); res.end(); };

  const server = http.createServer({ requestTimeout: 10_000, headersTimeout: 5000 }, async (req, res) => {
    try {
      if (stopped || !armed || req.url !== path || req.method !== "POST" ||
          req.socket.remoteAddress !== "127.0.0.1") return respond(res, 404);
      flags.add("http");
      const sig = req.headers["stripe-signature"];
      if (typeof sig !== "string" || req.headersDistinct["stripe-signature"]?.length !== 1) return respond(res, 400);
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 512 * 1024) return respond(res, 413);
        chunks.push(chunk);
      }
      if (stopped || req.aborted || pending.size >= 16) return respond(res, 503);
      const id = ++seq;
      pending.set(id, res);
      worker.postMessage({ seq: id, raw: Buffer.concat(chunks), sig });
    } catch {
      if (!res.headersSent) respond(res, 400);
      else res.destroy();
    }
  });
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 1;

  const onExit = () => {
    if (child?.pid && child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
    if (home) rmSync(home, { recursive: true, force: true });
  };
  function close() {
    if (stopped) return closing;
    stopped = true;
    clearTimeout(deadline);
    clearTimeout(lifetime);
    clearTimeout(waitTimer);
    ready.resolve(false);
    matched.resolve(false);
    replayed.resolve(false);
    pending.clear();
    seen.clear();
    pairs.clear();
    const closed = new Promise(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    closing = Promise.allSettled([closed, worker?.terminate(), stopChild(child)]).then(() => {
      process.off("exit", onExit);
      onExit();
    });
    return closing;
  }

  function record({ seq, code, event, payment, pi, ch }) {
    const res = pending.get(seq);
    if (!res || stopped) return;
    pending.delete(seq);
    if (code === 400) flags.add("invalidSignature");
    else flags.add("signature");
    if (code !== 400 && code !== 403) flags.add("scope");
    if (code === 200 || code === 500) flags.add(payment ? "paymentShape" : "refundShape");
    if (code !== 200) return respond(res, code);
    flags.add("handler");
    const identity = [payment, pi, ch].join("/");
    const pair = pairs.get(pi) ?? { ch, payment: false, refund: false };
    if ((seen.has(event) && seen.get(event) !== identity) || pair.ch !== ch || seen.size >= 128) {
      respond(res, 409);
      void close();
      return;
    }
    seen.set(event, identity);
    pair[payment ? "payment" : "refund"] = true;
    pairs.set(pi, pair);
    respond(res, 200);
    observe(pi, pair);
  }

  function observe(pi, pair) {
    if (!pair || pi !== target || (expectedCharge && expectedCharge !== pair.ch)) return;
    if (pair.payment) flags.add("payment");
    if (pair.refund) flags.add("refund");
    if (pair.payment && pair.refund) matched.resolve(true);
  }

  function launch() {
    // No parent profile, login cache, production variables or proxy credentials.
    home = mkdtempSync(join(tmpdir(), "connect-drill-"));
    const url = "http://127.0.0.1:" + server.address().port + path;
    // Stripe CLI v1.57.0 defaults to all accounts. Filter locally before
    // forwarding Connect events and suppress both update checks.
    child = childProcess.spawn("stripe", ["listen", "--events", paid + "," + refunded,
      "--forward-connect-to", url, "--events-from", "@accounts", "--color", "off", "--skip-update", "--latest"], {
      cwd: home, stdio: ["ignore", "pipe", "pipe"], shell: false,
      env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, LANG: "C", NO_COLOR: "1",
        STRIPE_NO_AUTO_UPDATE: "1", STRIPE_CLI_TELEMETRY_OPTOUT: "1",
        STRIPE_DEVICE_NAME: "sandbox-connect", STRIPE_API_KEY: key },
    });
    key = "";
    child.once("error", close);
    child.once("exit", close);
    let supplied = false;
    for (const stream of [child.stdout, child.stderr]) {
      let tail = "";
      stream.on("error", close);
      stream.setEncoding("utf8").on("data", chunk => {
        if (stopped) return;
        if (supplied) {
          if (/-->.*(?:payment_intent\.succeeded|charge\.refunded)/.test(chunk)) flags.add("snapshot");
          if (/failed to post|connection error/i.test(chunk)) flags.add("transportError");
          return;
        }
        tail = (tail + chunk).slice(-4096);
        const found = tail.match(/webhook signing secret is\s+(whsec_[A-Za-z0-9_]{12,})(?=[\s.)\x1b])/i);
        if (!found) return;
        supplied = true;
        tail = "";
        worker.postMessage({ secret: found[1] });
      });
    }
  }

  try {
    process.once("exit", onExit);
    deadline = setTimeout(close, startupTimeoutMs);
    lifetime = setTimeout(close, 300_000);
    server.on("error", close);
    server.listen(0, "127.0.0.1", () => {
      if (stopped) return;
      try {
        worker = new Worker(new URL(import.meta.url), {
          execArgv: [], env: { TZ: "UTC", TSX_DISABLE_CACHE: "1" },
          workerData: { job: "connect-receiver", account, target: ledger }, stdout: true, stderr: true,
        });
        worker.stdout.resume();
        worker.stderr.resume();
        worker.once("error", close);
        worker.once("exit", close);
        worker.on("message", msg => {
          if (stopped) return;
          try {
            if (msg.loaded) launch();
            else if (msg.ready) { armed = true; ready.resolve(true); }
            else if (msg.replayed) replayed.resolve(msg.receipt);
            else record(msg);
          } catch { void close(); }
        });
      } catch { void close(); }
    });
    if (!(await ready.promise) || stopped) throw failed();
    clearTimeout(deadline);
  } catch {
    await close();
    throw failed();
  }

  async function waitForPaymentAndRefund(piId, timeoutMs = 90_000, chId) {
    if (stopped || target || !intent(piId) || (chId !== undefined && !charge(chId)) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) throw failed();
    target = piId;
    expectedCharge = chId;
    observe(target, pairs.get(target));
    waitTimer = setTimeout(close, timeoutMs);
    const ok = await matched.promise;
    clearTimeout(waitTimer);
    if (!ok || stopped) throw failed();
    return { payment: true, refund: true };
  }
  let consumed = false;
  async function reconcile(facts) {
    if (stopped || consumed || !ledger || !target || !expectedCharge || facts?.pi?.id !== target ||
        facts?.pi?.latest_charge?.id !== expectedCharge || !flags.has("payment") || !flags.has("refund")) throw failed();
    consumed = true;
    const timeout = setTimeout(close, 30_000);
    try {
      worker.postMessage({ replay: facts });
      const receipt = await replayed.promise;
      if (stopped || typeof receipt !== "string" || !/^[a-f0-9]{64}$/.test(receipt)) throw failed();
      return receipt;
    } finally { clearTimeout(timeout); }
  }
  return { waitForPaymentAndRefund, close, diagnostics, ...(ledger ? { reconcile } : {}) };
}
