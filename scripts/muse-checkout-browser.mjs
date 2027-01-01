#!/usr/bin/env node
// From the repo root, after npm ci, run node scripts/muse-checkout-browser.mjs on
// Linux with Node 20+ and a preinstalled Chrome/Chromium. No browser download,
// shared profile, debugging port, external endpoint or payment credentials.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";

const chrome = ["/opt/google/chrome/chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(existsSync);
assert(chrome, "A preinstalled Linux Chrome or Chromium is required");
assert(existsSync("scripts/muse-checkout-demo.mjs"), "Run from the repository root");

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, error) => { resolve = ok; reject = error; });
  return { promise, resolve, reject };
}

const home = await mkdtemp(join(tmpdir(), "guest-checkout-"));
const children = [];
const failure = deferred();
const fail = failure.reject;
const sink = createServer(socket => socket.destroy());
const timeout = setTimeout(() => fail(new Error("Guest browser test exceeded 75 s")), 75_000);

function launch(file, args, stdio) {
  const child = spawn(file, args, { stdio, env: { HOME: home, PATH: process.env.PATH, LANG: "C.UTF-8", TZ: "UTC" } });
  children.push(child);
  child.once("error", fail);
  child.once("exit", code => fail(new Error(`Test process ${file} exited with code ${code}`)));
  return child;
}

// Chrome's private pipe carries NUL-delimited JSON. Only commands to the
// child just launched are possible. Do not log request bodies or DOM dumps.
function protocol(child, event) {
  let seq = 0, text = "";
  const pending = new Map();
  const [, , , input, output] = child.stdio;
  input.on("error", fail);
  output.on("error", fail).setEncoding("utf8").on("data", chunk => {
    const messages = (text + chunk).split("\0");
    text = messages.pop();
    try {
      for (const message of messages) {
        const { id, error, result, method, params, sessionId } = JSON.parse(message);
        if (!id) { event(method, params, sessionId); continue; }
        const task = pending.get(id);
        pending.delete(id);
        if (error) task.reject(new Error(`${task.method} failed (${error.code})`));
        else task.resolve(result);
      }
    } catch (error) { fail(error); }
  });
  return (method, params = {}, sessionId) => {
    const id = ++seq;
    const task = deferred();
    pending.set(id, { ...task, method });
    input.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    return task.promise;
  };
}

async function until(check, label) {
  const deadline = Date.now() + 8_000;
  do {
    if (await check()) return;
    await pause(40);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for " + label);
}

async function run() {
  const demo = launch(process.execPath, ["--import", "tsx", "scripts/muse-checkout-demo.mjs"], ["ignore", "pipe", "ignore"]);
  const [line] = await once(createInterface({ input: demo.stdout }), "line");
  const url = /^Endast test · (http:\/\/127\.0\.0\.1:\d{1,5}\/checkout)$/.exec(line)?.[1];
  assert(url, "Expected the private test demo on loopback");

  // Reject browser background traffic locally as well as preventing external
  // name resolution. The tab itself can only GET and POST the exact demo URL.
  sink.listen(0, "127.0.0.1");
  await once(sink, "listening");
  const browser = launch(chrome, [
    "--headless=new", "--remote-debugging-pipe", "--user-data-dir=" + join(home, "profile"),
    "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-sync",
    "--disable-default-apps", "--disable-extensions", "--disable-component-update", "--disable-breakpad",
    "--disable-quic", "--dns-prefetch-disable", "--disable-dev-shm-usage", "--disable-background-timer-throttling",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--proxy-server=http://127.0.0.1:" + sink.address().port,
    "--proxy-bypass-list=" + new URL(url).host, "about:blank",
  ], ["ignore", "ignore", "ignore", "pipe", "pipe"]);

  let tab;
  const send = protocol(browser, (method, params, sessionId) => {
    if (!tab || sessionId !== tab.id) return;
    if (method === "Fetch.requestPaused") {
      const { request, resourceType, requestId } = params;
      const allow = request.url === url && resourceType === "Document" &&
        request.method === ["GET", "POST"][tab.requests];
      if (allow) {
        tab.requests++;
        send("Fetch.continueRequest", { requestId }, sessionId).catch(fail);
      } else {
        send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, sessionId).catch(fail);
        // Some builds probe a same-origin favicon even with default-src 'none'.
        if (request.url !== new URL("/favicon.ico", url).href) fail(new Error("Unexpected browser request blocked"));
      }
    }
    if (method === "Network.responseReceived" && params.type === "Document" && params.response.url !== "about:blank") {
      assert(params.response.url === url && params.response.status === 200, "Unexpected checkout response");
      tab.documents.push(params.loaderId);
    }
    if (method === "Page.lifecycleEvent" && params.name === "load") tab.loaded.add(params.loaderId);
  });

  async function check(width, height, mobile, choice) {
    const { browserContextId } = await send("Target.createBrowserContext");
    const { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    tab = { id: sessionId, requests: 0, documents: [], loaded: new Set() };
    const cmd = (name, args) => send(name, args, sessionId);
    const loaded = index => until(() => tab.loaded.has(tab.documents[index]), "checkout document " + index);
    async function read(fn, arg) {
      const expression = "(" + fn.toString() + ")(" + JSON.stringify(arg) + ")";
      const result = await cmd("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      assert(!result.exceptionDetails, "Could not inspect local checkout page");
      return result.result.value;
    }
    async function click(selector) {
      const point = await read(async selector => {
        const element = document.querySelector(selector);
        element.scrollIntoView({ block: "center", behavior: "instant" });
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const box = element.getBoundingClientRect();
        const x = box.left + box.width / 2, y = box.top + box.height / 2;
        if (box.width && box.height && element.contains(document.elementFromPoint(x, y))) return { x, y };
      }, selector);
      assert(point, "Checkout control is not visible or is obscured");
      if (mobile) {
        await cmd("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
        await cmd("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else {
        for (const type of ["mousePressed", "mouseReleased"]) {
          await cmd("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
        }
      }
    }
    await cmd("Page.enable");
    await cmd("Page.setLifecycleEventsEnabled", { enabled: true });
    await cmd("Network.enable");
    await cmd("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    await cmd("Emulation.setDeviceMetricsOverride", { width, height, mobile, deviceScaleFactor: mobile ? 2 : 1 });
    if (mobile) await cmd("Emulation.setTouchEmulationEnabled", { enabled: true });
    await cmd("Page.bringToFront");
    await cmd("Page.navigate", { url });
    await loaded(0);
    assert(await read(width => {
      const box = document.querySelector("[name=consent]");
      const text = document.body.innerText.replace(/\s+/g, " ");
      return window.innerWidth === width && document.documentElement.scrollWidth <= document.documentElement.clientWidth &&
        text.includes("Endast test") && text.includes("Ingen riktig bokning eller betalning") &&
        text.includes("Host 1") && text.includes("4 900,00 SEK") && text.includes("Avbokning") &&
        !/guest@|spt_|sk_test_|acct_|pi_/.test(text) && box.required && !box.checked && box.validity.valueMissing;
    }, width), "Review, amount, consent or viewport check failed");
    if (choice === "unchecked") {
      await click("[value=approve]");
      await until(() => read(() => document.activeElement?.name === "consent" &&
        document.activeElement.validity.valueMissing), "native required consent");
      assert.equal(tab.requests, 1, "Unchecked consent submitted a form");
    } else {
      if (choice === "approve") {
        await click("[name=consent]");
        await until(() => read(() => document.querySelector("[name=consent]").checked), "consent");
      }
      await click("[value=" + choice + "]");
      await loaded(1);
      const heading = choice === "approve" ? "Testbokningen är bekräftad" : "Du avstod från testbetalningen";
      assert(await read(expected => document.querySelector("h1")?.innerText === expected &&
        document.body.innerText.includes("Endast test") && !document.querySelector("form") &&
        document.documentElement.scrollWidth <= document.documentElement.clientWidth, heading), "Incorrect checkout outcome");
      assert.equal(tab.requests, 2, "Expected one GET and one POST");
    }
    await send("Target.disposeBrowserContext", { browserContextId });
    console.log(`PASS private test checkout ${width}x${height} ${mobile ? "touch" : "mouse"} ${choice}`);
  }
  for (const choice of ["unchecked", "approve", "decline"]) {
    await check(320, 680, true, choice);
    await check(1366, 800, false, choice);
  }
}

try {
  await Promise.race([run(), failure.promise]);
} finally {
  clearTimeout(timeout);
  sink.close();
  await Promise.all(children.map(async child => {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    const exit = once(child, "exit");
    child.kill();
    const force = setTimeout(() => child.kill("SIGKILL"), 2000);
    await exit;
    clearTimeout(force);
  }));
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
