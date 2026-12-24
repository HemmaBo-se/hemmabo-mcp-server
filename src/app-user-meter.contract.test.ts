/**
 * The meter behind «do strangers get our app from ChatGPT?» (ADR 0022).
 * Counts only: no id, hash, place or question may reach the log, and nothing
 * the meter does may change or fail an answer.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { METER_WINDOW_DAYS, countAppUsers, meterClient } from "../lib/app-user-meter.js";
import { serve } from "../api/mcp.js";

const ENV = {
  VERCEL_ENV: "production",
  UPSTASH_REDIS_REST_URL: "https://store.test",
  UPSTASH_REDIS_REST_TOKEN: "test-token",
} as unknown as NodeJS.ProcessEnv;
const NOW = Date.parse("2026-12-24T12:00:00Z");
const CHATGPT = "openai-mcp/1.0.0";
const SUBJECT = "v1/subject-of-a-person";

const call = (meta?: Record<string, unknown>) => ({
  jsonrpc: "2.0", id: 1, method: "tools/call",
  params: { name: "hemmabo_search_properties", arguments: { region: "Toscana" }, ...(meta ? { _meta: meta } : {}) },
});

/** A tiny store with real distinct counting, so a unique count is a unique count. */
function store() {
  const sets = new Map<string, Set<string>>();
  const requests: string[][][] = [];
  const fetchFn = (async (_url: unknown, init?: RequestInit) => {
    const commands = JSON.parse(String(init?.body)) as string[][];
    requests.push(commands);
    const body = commands.map(([name, key, ...rest]) => {
      if (name === "PFADD") {
        const set = sets.get(key!) ?? new Set<string>();
        rest.forEach((v) => set.add(v));
        sets.set(key!, set);
        return { result: 1 };
      }
      if (name === "PFCOUNT") {
        return { result: new Set([key!, ...rest].flatMap((k) => [...(sets.get(k) ?? [])])).size };
      }
      return { result: 1 };
    });
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  return { fetchFn, requests };
}

async function run(messages: unknown[], opts: { ua?: string; env?: NodeJS.ProcessEnv; fetch?: typeof fetch; now?: number } = {}) {
  const lines: string[] = [];
  await countAppUsers(messages, opts.ua ?? CHATGPT, {
    env: opts.env ?? ENV, now: () => opts.now ?? NOW, fetch: opts.fetch ?? store().fetchFn, log: (l) => lines.push(l),
  });
  return lines.map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("app user meter", () => {
  it("counts one person asking twice as one, and a second person as two", async () => {
    const { fetchFn } = store();
    await run([call({ "openai/subject": "a" })], { fetch: fetchFn });
    const [again] = await run([call({ "openai/subject": "a" })], { fetch: fetchFn });
    assert.equal(again!.users_28d, 1);
    const [other] = await run([call({ "openai/subject": "b" })], { fetch: fetchFn });
    assert.equal(other!.users_today, 2);
  });

  it("keeps a person from another day in the window and out of today", async () => {
    const { fetchFn } = store();
    await run([call({ "openai/subject": "a" })], { fetch: fetchFn, now: NOW - 5 * 86_400_000 });
    await run([call({ "openai/subject": "old" })], { fetch: fetchFn, now: NOW - METER_WINDOW_DAYS * 86_400_000 });
    const [line] = await run([call({ "openai/subject": "b" })], { fetch: fetchFn });
    assert.equal(line!.users_today, 1);
    assert.equal(line!.users_28d, 2);
  });

  it("keeps ChatGPT and Codex apart", async () => {
    assert.equal(meterClient("openai-mcp/1.0.0 (Codex)"), "codex");
    const { fetchFn } = store();
    await run([call({ "openai/subject": "a" })], { fetch: fetchFn, ua: "openai-mcp/1.0.0 (Codex)" });
    const [line] = await run([call({ "openai/subject": "b" })], { fetch: fetchFn });
    assert.deepEqual([line!.client, line!.users_28d], ["chatgpt", 1]);
  });

  it("never sends the raw id or place to the store, and logs counts only", async () => {
    const { fetchFn, requests } = store();
    const [line] = await run([call({
      "openai/subject": SUBJECT, "openai/session": "v1/session",
      "openai/userLocation": { city: "Lyon", country: "FR", latitude: "45.7" },
    })], { fetch: fetchFn });
    const sent = JSON.stringify(requests);
    for (const secret of [SUBJECT, "v1/session", "Lyon", "45.7", "Toscana"]) assert.ok(!sent.includes(secret), secret);
    assert.deepEqual(Object.keys(line!).sort(), [
      "calls", "calls_without_user_id", "client", "countries_28d", "event", "users_28d", "users_today",
    ]);
    assert.equal(line!.countries_28d, 1);
    const added = requests[0]!.filter((c) => c[0] === "PFADD").flatMap((c) => c.slice(2));
    assert.equal(added.length, 2);
    for (const hash of added) assert.ok(!JSON.stringify(line).includes(hash));
  });

  it("lets every sketch expire", async () => {
    const { fetchFn, requests } = store();
    await run([call({ "openai/subject": "a", "openai/userLocation": { country: "SE" } })], { fetch: fetchFn });
    const keys = (name: string) => requests[0]!.filter((c) => c[0] === name).map((c) => c[1]);
    assert.deepEqual(keys("EXPIRE"), keys("PFADD"));
  });

  it("says when calls came without an id instead of counting nobody", async () => {
    const [line] = await run([call()]);
    assert.deepEqual([line!.calls, line!.calls_without_user_id, line!.users_28d], [1, 1, 0]);
  });

  it("ignores scanners, other methods, previews and a missing store", async () => {
    const never = (async () => { throw new Error("must not be called"); }) as unknown as typeof fetch;
    assert.deepEqual(await run([call({ "openai/subject": "a" })], { ua: "tedix-mcp-scanner/1.0", fetch: never }), []);
    assert.deepEqual(await run([{ jsonrpc: "2.0", id: 1, method: "tools/list" }], { fetch: never }), []);
    assert.deepEqual(await run([call()], { env: { ...ENV, VERCEL_ENV: "preview" }, fetch: never }), []);
    assert.deepEqual(await run([call()], { env: { VERCEL_ENV: "production" } as unknown as NodeJS.ProcessEnv, fetch: never }), []);
  });

  it("counts a batch of invented ids as one person", async () => {
    const [line] = await run(Array.from({ length: 500 }, (_, i) => call({ "openai/subject": `made-up-${i}` })));
    assert.deepEqual([line!.calls, line!.users_28d], [500, 1]);
  });

  it("logs nothing when the store refuses one command", async () => {
    const { fetchFn } = store();
    const refusing = (async (url: string, init?: RequestInit) => {
      const body = (await (await fetchFn(url, init)).json()) as unknown[];
      body[0] = { error: "WRONGTYPE" };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    assert.deepEqual(await run([call({ "openai/subject": "a" })], { fetch: refusing }), []);
  });

  it("stays silent when the store fails", async () => {
    const down = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
    const refused = (async () => new Response("no", { status: 500 })) as typeof fetch;
    assert.deepEqual(await run([call({ "openai/subject": "a" })], { fetch: down }), []);
    assert.deepEqual(await run([call({ "openai/subject": "a" })], { fetch: refused }), []);
  });
});

describe("the endpoint with the meter", () => {
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  const realEnv = { ...process.env };
  afterEach(() => {
    globalThis.fetch = realFetch;
    console.log = realLog;
    for (const k of ["VERCEL_ENV", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"]) {
      if (realEnv[k] === undefined) delete process.env[k]; else process.env[k] = realEnv[k];
    }
  });

  async function post(surface: "chatgpt" | "full", fetchFn: typeof fetch) {
    Object.assign(process.env, ENV);
    globalThis.fetch = fetchFn;
    const lines: string[] = [];
    console.log = (l: string) => { lines.push(String(l)); };
    const out: { status: number; body?: unknown } = { status: 200 };
    const res = {
      setHeader() { return res; }, status(s: number) { out.status = s; return res; },
      json(b: unknown) { out.body = b; return res; }, end() { return res; },
    };
    // An invalid argument: the tool answers without a database or a host.
    const body = { ...call({ "openai/subject": SUBJECT }), params: { name: "vrp_get_verified_stay_offer", arguments: { nope: 1 }, _meta: { "openai/subject": SUBJECT } } };
    await serve({ method: "POST", headers: { "user-agent": CHATGPT, host: "www.hemmabo.com" }, body } as never, res as never, surface);
    return { out, lines };
  }

  it("answers the same with the store up and down, and counts only on /mcp/chatgpt", async () => {
    const up = await post("chatgpt", store().fetchFn);
    const down = await post("chatgpt", (async () => { throw new Error("down"); }) as unknown as typeof fetch);
    assert.equal(up.out.status, 200);
    assert.deepEqual(up.out, down.out);
    assert.equal(up.lines.filter((l) => l.includes("app_user_meter")).length, 1);
    assert.ok(!up.lines.join("\n").includes(SUBJECT));
    const full = await post("full", store().fetchFn);
    assert.equal(full.lines.filter((l) => l.includes("app_user_meter")).length, 0);
  });
});
