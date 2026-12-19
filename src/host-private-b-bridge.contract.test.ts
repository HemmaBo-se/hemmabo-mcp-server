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
 *   hosts      { a: HostContext, b: HostContext } for two fictional hosts,
 *              host a owning property "p-1" of the shared example
 *   calendarDown()   makes p-1's calendar source unreadable
 *   counts()   { knockRows, savedOffers } read from the simulated storage
 * The shared example (2 guests, 2027-02-05 to 2027-02-07, minimum 3 nights,
 * 2 950 SEK a night, historic row 2027-01-15T12:00:00Z) must be loaded.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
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

describe("joint test: C with B's real adapter", { skip: RIG ? false : "HOST_STAY_B_RIG not set (B's branch is not combined here)" }, () => {
  async function rig(): Promise<Rig> {
    const mod = (await import(pathToFileURL(RIG!).href)) as { createHostStayTestRig(): Promise<Rig> | Rig };
    return mod.createHostStayTestRig();
  }
  const sc = (r: { structuredContent: Record<string, unknown> }) => r.structuredContent as Record<string, any>;
  const EX = { propertyId: "p-1", checkIn: "2027-02-05", checkOut: "2027-02-07", guests: 2 };

  it("the host's question end to end, with no new request rows and no saved offers", async () => {
    const r = await rig();
    const now = r.now?.() ?? new Date();
    const before = await r.counts();
    const hist = await runHostTool("hemmabo_list_host_knocks", { propertyId: "p-1", from: "2027-02-01", to: "2027-03-01" }, r.hosts.a, r.service, now);
    assert.equal(sc(hist).status, "ok", JSON.stringify(hist));
    assert.ok(sc(hist).items.some((k: any) => k.check_in === "2027-02-05" && k.outcome_code === "min_nights" && k.min_nights_required === 3));
    const chk = await runHostTool("hemmabo_check_host_stay", { ...EX, tryOneExtraNight: true }, r.hosts.a, r.service, now);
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
    const res = await runHostTool("hemmabo_check_host_stay", EX, r.hosts.b, r.service);
    assert.equal(sc(res).error, "access_denied");
  });

  it("an unreadable calendar is never a bookable stay or zero requests", async () => {
    const r = await rig();
    await r.calendarDown();
    const chk = await runHostTool("hemmabo_check_host_stay", { ...EX, tryOneExtraNight: true }, r.hosts.a, r.service);
    const s = sc(chk);
    assert.ok(s.error === "temporarily_unavailable" || s.requested.outcome_code !== "bookable", JSON.stringify(chk));
    if (s.requested) assert.equal(s.requested.total, null);
  });
});
