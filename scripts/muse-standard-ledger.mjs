// Private to the manual test. Two independent workers open the same disposable
// booking. They receive the original CLI signature and verified read snapshots,
// never the API key. Only the test parent can create or refund a payment.
import { createHash } from "node:crypto";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { mkdtempSync, writeFileSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

function check(ok) { if (!ok) throw Error("Test ledger check failed"); }
const hash = value => createHash("sha256").update(value).digest("hex");
const uuid = value => typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
export const bound = (meta, target) => uuid(target?.booking) && uuid(target.property) &&
  target.booking !== target.property && meta?.booking_id === target.booking &&
  meta.property_id === target.property && meta.agent_checkout === "muse" && meta.payment_route === "direct_charge";

function write(path, value) {
  writeFileSync(path + ".next", JSON.stringify(value), { flag: "wx", mode: 0o600, flush: true });
  renameSync(path + ".next", path);
}
const read = path => JSON.parse(readFileSync(path, "utf8"));

function verifyState(path, facts) {
  const { row, receipt } = read(path);
  const o = row.refund_outcome;
  check(row.id === facts.booking && row.property_id === facts.property && row.status === "confirmed" &&
    row.payment_route === "direct_charge" && row.payment_account_id === facts.account && row.stripe_payment_intent_id === facts.pi.id &&
    receipt.booking_id === row.id && receipt.status === "cancelled" &&
    o?.action === "confirmed_refunded" && o.needs_attention === true && o.reason === "refunded_while_confirmed" &&
    o.payment_intent_id === facts.pi.id && o.payment_account_id === facts.account && o.refund_state === "refunded" &&
    o.refunded_minor === 1000 && o.pending_minor === 0 && o.refunds?.length === 1 &&
    o.refunds[0].id === facts.refund.id && o.refunds[0].amount === 1000 && o.refunds[0].status === "succeeded");
}

async function instance(input) {
  const child = new Worker(new URL(import.meta.url), {
    execArgv: [], env: { TZ: "UTC", TSX_DISABLE_CACHE: "1" },
    workerData: { job: "standard-replay", ...input }, stdout: true, stderr: true,
  });
  child.stdout.resume();
  child.stderr.resume();
  try {
    const ok = await new Promise(resolve => {
      const finish = result => { clearTimeout(timer); resolve(result); };
      const timer = setTimeout(() => finish(false), 12_000);
      child.once("error", () => finish(false));
      child.once("exit", () => finish(false));
      child.once("message", result => finish(result === true));
    });
    check(ok);
  } finally { await child.terminate(); }
}

export async function reconcile(facts, pair, secret) {
  const { pi, refund, booking, property, account } = facts;
  const { payment, reversal } = pair;
  check(bound(pi.metadata, facts) && bound(pi.latest_charge.metadata, facts) &&
    payment?.event !== reversal?.event && payment?.payment === true && reversal?.payment === false &&
    pi.livemode === false && pi.latest_charge.livemode === false &&
    refund.payment_intent === pi.id && refund.charge === pi.latest_charge.id && refund.status === "succeeded" &&
    refund.amount === 1000 && refund.currency === "sek" && pi.latest_charge.amount_refunded === 1000);
  for (const msg of [payment, reversal]) check(msg.pi === pi.id && msg.ch === refund.charge);
  const dir = mkdtempSync(join(tmpdir(), "standard-ledger-"));
  const path = join(dir, "booking.json");
  try {
    write(path, {
      row: { id: booking, property_id: property, status: "confirmed", source: "muse",
        created_at: new Date().toISOString(), total_price: 10, currency: "SEK",
        payment_route: "direct_charge", payment_origin_source: "agent_checkout", payment_account_id: account,
        stripe_payment_intent_id: pi.id, refund_outcome: null },
      receipt: { booking_id: booking, message_kind: "agent_booking_confirmation", status: "pending" },
    });
    // The refund arrives first. Both events must use the final provider reads.
    await instance({ path, facts, secret, events: [reversal], restart: false });
    verifyState(path, facts);
    await instance({ path, facts, secret, events: [payment, reversal], restart: true });
    verifyState(path, facts);
    // Compare with the four truncated digests in the private Vercel logs.
    // No single event, account, intent, booking or charge identifier is published.
    return hash([payment.event, reversal.event, pi.id, refund.charge].map(id => hash(id).slice(0, 32)).join("/"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

async function replay({ path, facts, secret, events, restart }) {
  const { register } = await import("tsx/esm/api");
  register({ tsconfig: false });
  const { default: handler } = await import("../api/stripe-webhook.ts");
  const { ENV, NODE, network } = await import("../src/muse-payment-http.ts");
  const { world } = await import("../src/muse-payment-world.ts");
  Object.assign(process.env, ENV, { STRIPE_WEBHOOK_SECRET: "", STRIPE_CONNECT_WEBHOOK_SECRET: secret });
  const { account, pi, refund } = facts;
  if (restart) verifyState(path, facts);
  const { row, receipt } = read(path);
  const w = world();
  w.rows.push(row);
  w.messages.push(receipt);
  const local = network(w);
  let histories = 0, intents = 0, blocked = false;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    if (url.origin === NODE && ["/rest/v1/bookings", "/rest/v1/booking_messages"].includes(url.pathname) &&
        ["GET", "PATCH"].includes(method)) {
      const response = await local(input, init);
      if (method === "PATCH" && response.ok) write(path, { row: w.row, receipt: w.messages[0] });
      return response;
    }
    const headers = new Headers(init?.headers);
    if (method === "GET" && headers.get("stripe-account") === account && headers.get("authorization") === "Bearer " + ENV.STRIPE_SECRET_KEY) {
      if (url.href === "https://api.stripe.com/v1/refunds?payment_intent=" + pi.id + "&limit=100") {
        histories++;
        return Response.json({ object: "list", data: [refund], has_more: false, url: "/v1/refunds" });
      }
      if (url.href === "https://api.stripe.com/v1/payment_intents/" + pi.id + "?expand[]=latest_charge") {
        intents++;
        return Response.json(pi);
      }
    }
    blocked = true;
    throw Error("No outbound requests");
  };
  for (const msg of events) {
    const before = [histories, intents];
    let code, answer;
    const res = { setHeader() {}, status(n) { code = n; return res; }, json(v) { answer = v; } };
    await handler({ method: "POST", body: Buffer.from(msg.raw), headers: { "stripe-signature": msg.sig } }, res);
    check(code === 200 && answer?.status === "ok" && answer.received === true && answer.event_id === msg.event &&
      histories === before[0] + 1 && intents === before[1] + 1 && !blocked && !w.mails.length && w.rows.length === 1 && w.messages.length === 1);
    verifyState(path, facts);
  }
}
if (parentPort && workerData?.job === "standard-replay") {
  replay(workerData).then(() => parentPort.postMessage(true), () => parentPort.postMessage(false));
}
