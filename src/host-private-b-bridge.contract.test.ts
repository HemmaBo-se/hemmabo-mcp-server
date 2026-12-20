/**
 * Joint test hook: C against B's REAL adapter (hemmabo-smart-stays,
 * feat/host-stay-check), in a separate local working copy. Skipped unless
 * HOST_STAY_B_RIG names a module; nothing here reaches production.
 *
 *   HOST_STAY_B_RIG=/abs/path/to/smart-stays-worktree/<B's rig module> npm test
 *
 * The module must export createHostStayTestRig(), returning:
 *   service    a HostStayService (lib/host-private/contract.ts) backed by B's
 *              real list_knocks/check_stay code over simulated storage
 *   hosts      { a: HostContext, b: HostContext } for two fictional hosts;
 *              host a's first property is p-1 of the shared example
 *   calendarDown()   makes p-1's calendar source unreadable
 *   counts()   { knockRows, savedOffers } read from the simulated storage
 * The shared example (2 guests, 2027-02-05 to 2027-02-07, minimum 3 nights,
 * 2 950 SEK a night, historic row 2027-01-15T12:00:00Z) must be loaded.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHostPrivateHttpHandler } from "../lib/host-private/server.js";
import type { HostContext, HostStayService } from "../lib/host-private/contract.js";
import { runHostTool } from "../lib/host-private/tools.js";

type Rig = {
  service: HostStayService;
  hosts: { a: HostContext; b: HostContext };
  calendarDown(): void | Promise<void>;
  counts(): Promise<{ knockRows: number; savedOffers: number }>;
  now?: () => Date;
};

const RIG = process.env.HOST_STAY_B_RIG;
// B's rig replaces globalThis.fetch with its simulated storage; the MCP client keeps the real one, for 127.0.0.1 only.
const realFetch = globalThis.fetch;

describe("joint test: C with B's real adapter", { skip: RIG ? false : "HOST_STAY_B_RIG not set (B's branch is not combined here)" }, () => {
  async function rig(): Promise<Rig> {
    const mod = (await import(pathToFileURL(RIG!).href)) as { createHostStayTestRig(): Promise<Rig> | Rig };
    return mod.createHostStayTestRig();
  }
  const sc = (r: { structuredContent: Record<string, unknown> }) => r.structuredContent as Record<string, any>;
  const ex = (r: Rig) => ({ propertyId: r.hosts.a.properties[0]!.property_id, checkIn: "2027-02-05", checkOut: "2027-02-07", guests: 2 });

  it("the host's question end to end, with no new request rows and no saved offers", async () => {
    const r = await rig();
    const now = r.now?.() ?? new Date();
    const before = await r.counts();
    const hist = await runHostTool("hemmabo_list_host_knocks", { propertyId: ex(r).propertyId, from: "2027-02-01", to: "2027-03-01" }, r.hosts.a, r.service, now);
    assert.equal(sc(hist).status, "ok", JSON.stringify(hist));
    assert.ok(sc(hist).items.some((k: any) => k.check_in === "2027-02-05" && k.outcome_code === "min_nights" && k.min_nights_required === 3));
    const chk = await runHostTool("hemmabo_check_host_stay", { ...ex(r), tryOneExtraNight: true }, r.hosts.a, r.service, now);
    assert.equal(sc(chk).requested.outcome_code, "min_nights");
    assert.equal(sc(chk).requested.total, null);
    assert.equal(sc(chk).requested.booking_url, null);
    assert.equal(sc(chk).alternative_status, "checked");
    assert.equal(sc(chk).alternative.check_out, "2027-02-08");
    assert.equal(sc(chk).alternative.total, "8850");
    assert.equal(sc(chk).alternative.currency, "SEK");
    assert.deepEqual(await r.counts(), before);
  });

  it("the other host's account is refused without saying whether p-1 exists", async () => {
    const r = await rig();
    const res = await runHostTool("hemmabo_check_host_stay", ex(r), r.hosts.b, r.service, r.now?.());
    assert.equal(sc(res).error, "access_denied");
  });

  it("an unreadable calendar is never a bookable stay or zero requests", async () => {
    const r = await rig();
    await r.calendarDown();
    const chk = await runHostTool("hemmabo_check_host_stay", { ...ex(r), tryOneExtraNight: true, language: "sv" }, r.hosts.a, r.service, r.now?.());
    const s = sc(chk);
    // Today's failed check is never worded as a reason missing from history (review 2026-12-19, point 5).
    assert.ok(!/orsaken är inte sparad/.test(chk.content[0]!.text), chk.content[0]!.text);
    const longer = await runHostTool("hemmabo_check_host_stay", { ...ex(r), checkOut: "2027-02-08", language: "sv" }, r.hosts.a, r.service, r.now?.());
    assert.ok(!/orsaken är inte sparad/.test(longer.content[0]!.text), longer.content[0]!.text);
    if (sc(longer).requested) assert.equal(sc(longer).requested.total, null);
    assert.ok(s.error === "temporarily_unavailable" || s.requested.outcome_code !== "bookable", JSON.stringify(chk));
    if (s.requested) assert.equal(s.requested.total, null);
  });

  it("over local MCP HTTP: host a's question end to end, host b refused, no writes", async () => {
    const r = await rig();
    const tokens = new Map([["joint-token-a", r.hosts.a], ["joint-token-b", r.hosts.b]]);
    const handler = createHostPrivateHttpHandler({
      service: r.service,
      pilotOn: () => true,
      now: r.now,
      resolveHost: async (req) => tokens.get(String(req.headers.authorization ?? "").replace(/^Bearer /, "")) ?? null,
    });
    const http = createServer((req, res) => void handler(req, res));
    await new Promise<void>((ok) => http.listen(0, "127.0.0.1", ok));
    const url = new URL(`http://127.0.0.1:${(http.address() as AddressInfo).port}/`);
    const open = async (token: string) => {
      const c = new Client({ name: "joint-test", version: "1.0.0" });
      await c.connect(new StreamableHTTPClientTransport(url, { fetch: realFetch, requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      return c;
    };
    try {
      const before = await r.counts();
      const a = await open("joint-token-a");
      const hist = (await a.callTool({ name: "hemmabo_list_host_knocks", arguments: { propertyId: ex(r).propertyId, from: "2027-02-01", to: "2027-03-01", language: "sv" } })) as any;
      assert.equal(hist.structuredContent.status, "ok", JSON.stringify(hist));
      const chk = (await a.callTool({ name: "hemmabo_check_host_stay", arguments: { ...ex(r), tryOneExtraNight: true, language: "sv" } })) as any;
      assert.equal(chk.structuredContent.alternative.total, "8850");
      if (process.env.HOST_STAY_JOINT_PRINT) console.log(hist.content[0].text + "\n" + chk.content[0].text);
      const b = await open("joint-token-b");
      const denied = (await b.callTool({ name: "hemmabo_check_host_stay", arguments: ex(r) })) as any;
      assert.equal(denied.structuredContent.error, "access_denied");
      assert.deepEqual(await r.counts(), before);
      await a.close();
      await b.close();
    } finally {
      await new Promise<void>((ok) => http.close(() => ok()));
    }
  });
});
