/**
 * The private host entry point spoken to over real local MCP Streamable HTTP:
 * a node:http server on 127.0.0.1 and the SDK's own Client, initialize,
 * tools/list and tools/call. B is the simulated adapter
 * (src/host-private-fixture.ts), so this is protocol evidence plus contract
 * evidence for C, not evidence of B's real rules and not a run in Claude.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHostPrivateHttpHandler, HOST_PRIVATE_SERVER_INFO, hostToolsPilotOn } from "../lib/host-private/server.js";
import { HOST_PRIVATE_TOOL_NAMES } from "../lib/host-private/tools.js";
import { createFixture, standardProperties } from "./host-private-fixture.js";

const NOW = new Date("2027-01-20T10:00:00Z");

/**
 * With HOST_PRIVATE_TRANSCRIPT=<file>, the calls below and their answers are
 * written there: tool name, arguments and result only. No credential, header
 * or account reference is recorded; the hosts and properties are fictional.
 */
const transcript: { step: string; tool: string; arguments: unknown; result: unknown }[] = [];
async function recorded(client: Client, step: string, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  transcript.push({ step, tool: name, arguments: args, result });
  return result;
}

type Rig = { url: URL; fx: ReturnType<typeof createFixture>; http: HttpServer; pilot: { on: boolean } };

async function startRig(): Promise<Rig> {
  const fx = createFixture({ now: () => NOW, properties: standardProperties() });
  const pilot = { on: true };
  const handler = createHostPrivateHttpHandler({
    service: fx.service,
    resolveHost: fx.resolveHost,
    pilotOn: () => pilot.on,
    now: () => NOW,
  });
  const http = createServer((req, res) => void handler(req, res));
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  const { port } = http.address() as AddressInfo;
  return { url: new URL(`http://127.0.0.1:${port}/`), fx, http, pilot };
}

async function connect(rig: Rig, token?: string): Promise<Client> {
  const client = new Client({ name: "host-private-test-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(rig.url, {
    requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : {},
  });
  await client.connect(transport);
  return client;
}

const sc = (r: unknown) => (r as { structuredContent: Record<string, any> }).structuredContent;
const text = (r: unknown) => ((r as { content: { text: string }[] }).content ?? []).map((c) => c.text).join("\n");

describe("private host MCP over local HTTP", () => {
  let rig: Rig;
  before(async () => {
    rig = await startRig();
  });
  after(async () => {
    await new Promise<void>((r) => rig.http.close(() => r()));
    const out = process.env.HOST_PRIVATE_TRANSCRIPT;
    if (out) {
      const body = JSON.stringify({ note: "Local MCP Streamable HTTP run, simulated B adapter, fictional hosts. Clock fixed at " + NOW.toISOString() + ".", calls: transcript }, null, 2);
      for (const leak of ["Bearer", "acct-host-"]) assert.ok(!body.includes(leak), `transcript would carry ${leak}`);
      writeFileSync(out, body + "\n");
    }
  });

  it("the pilot is off unless the switch says exactly on", () => {
    assert.equal(hostToolsPilotOn({}), false);
    for (const v of ["true", "1", "ON", "yes", " on"]) assert.equal(hostToolsPilotOn({ HEMMABO_HOST_TOOLS_PILOT: v }), false, v);
    assert.equal(hostToolsPilotOn({ HEMMABO_HOST_TOOLS_PILOT: "on" }), true);
  });

  it("pilot off: initialize works, tools/list is empty and a call answers pilot_off", async () => {
    rig.pilot.on = false;
    try {
      const client = await connect(rig);
      assert.deepEqual((await client.listTools()).tools, []);
      const r = await client.callTool({ name: "hemmabo_list_host_knocks", arguments: { from: "2027-02-01", to: "2027-03-01" } });
      assert.equal(r.isError, true);
      assert.equal(sc(r).error, "pilot_off");
      await client.close();
    } finally {
      rig.pilot.on = true;
    }
  });

  it("no credential: refused before initialize (HTTP 401)", async () => {
    await assert.rejects(connect(rig), /401|access_denied/);
  });

  it("an unknown credential is refused the same way", async () => {
    await assert.rejects(connect(rig, "not-a-real-token"), /401|access_denied/);
  });

  it("host A: initialize, exactly the two read-only tools, then the host's question end to end", async () => {
    const client = await connect(rig, rig.fx.issueToken("acct-host-a"));
    assert.equal(client.getServerVersion()?.name, HOST_PRIVATE_SERVER_INFO.name);
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.map((t) => t.name), [...HOST_PRIVATE_TOOL_NAMES]);
    for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true);

    const before = { ...rig.fx.counters };
    // "Which dates did someone ask about in February, and why could they not book?"
    const history = await recorded(client, "host A: requests in February, and why", "hemmabo_list_host_knocks", { propertyId: "p-1", from: "2027-02-01", to: "2027-03-01", language: "sv" });
    assert.equal(sc(history).items[0].outcome_code, "min_nights");
    assert.match(text(history), /minst 3 nätter krävdes/);
    // "Would one extra night have worked, with my rules now?"
    const check = await recorded(client, "host A: the same weekend with one extra night, current rules", "hemmabo_check_host_stay", {
      propertyId: "p-1", checkIn: "2027-02-05", checkOut: "2027-02-07", guests: 2, tryOneExtraNight: true, language: "sv",
    });
    assert.equal(sc(check).requested.outcome_code, "min_nights");
    assert.equal(sc(check).alternative.check_out, "2027-02-08");
    assert.equal(sc(check).alternative.total, "8850");
    assert.equal(sc(check).alternative.booking_url, null);
    assert.match(text(check), /ingen giltig bokningslänk/);
    // The host's check writes no request rows and stores no offers.
    assert.equal(rig.fx.counters.knockRowsWritten, before.knockRowsWritten);
    assert.equal(rig.fx.counters.offersSaved, before.offersSaved);
    await client.close();
  });

  it("host A with several properties and none named is asked which", async () => {
    const client = await connect(rig, rig.fx.issueToken("acct-host-a"));
    const r = await recorded(client, "host A: no property named", "hemmabo_check_host_stay", { checkIn: "2027-02-05", checkOut: "2027-02-07", guests: 2 });
    assert.equal(sc(r).status, "needs_clarification");
    assert.equal(sc(r).options.length, 2);
    await client.close();
  });

  it("host B sees only its own property and cannot read host A's", async () => {
    const client = await connect(rig, rig.fx.issueToken("acct-host-b"));
    const own = await client.callTool({ name: "hemmabo_list_host_knocks", arguments: { from: "2027-02-01", to: "2027-03-01" } });
    assert.equal(sc(own).property.propertyId, "p-9");
    const other = await recorded(client, "host B asks for host A's property", "hemmabo_list_host_knocks", { propertyId: "p-1", from: "2027-02-01", to: "2027-03-01" });
    assert.equal(sc(other).error, "access_denied");
    assert.ok(!JSON.stringify(other).includes("Provhuset"));
    await client.close();
  });

  it("switching account: the next request follows the new credential, and a revoked one stops at once", async () => {
    const tokenA = rig.fx.issueToken("acct-host-a");
    const tokenB = rig.fx.issueToken("acct-host-b");
    const a = await connect(rig, tokenA);
    const asA = await a.callTool({ name: "hemmabo_list_host_knocks", arguments: { propertyId: "p-1", from: "2027-02-01", to: "2027-03-01" } });
    assert.equal(sc(asA).status, "ok");
    const b = await connect(rig, tokenB);
    const asB = await b.callTool({ name: "hemmabo_list_host_knocks", arguments: { propertyId: "p-1", from: "2027-02-01", to: "2027-03-01" } });
    assert.equal(sc(asB).error, "access_denied");
    rig.fx.revoke(tokenA);
    await assert.rejects(a.callTool({ name: "hemmabo_list_host_knocks", arguments: { propertyId: "p-1", from: "2027-02-01", to: "2027-03-01" } }), /401|access_denied/);
    await b.close();
  });

  it("no hits, a too-long range and a tool the entry point does not have", async () => {
    const client = await connect(rig, rig.fx.issueToken("acct-host-a"));
    const none = await client.callTool({ name: "hemmabo_list_host_knocks", arguments: { propertyId: "p-2", from: "2027-02-01", to: "2027-03-01", language: "en" } });
    assert.deepEqual(sc(none).items, []);
    const long = await client.callTool({ name: "hemmabo_list_host_knocks", arguments: { propertyId: "p-2", from: "2027-01-01", to: "2027-03-01" } });
    assert.equal(sc(long).reason, "range_too_long");
    const unknown = await client.callTool({ name: "hemmabo_book_stay", arguments: {} });
    assert.equal(sc(unknown).error, "invalid_input");
    await client.close();
  });
});
