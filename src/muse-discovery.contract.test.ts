/** Muse uses the same calendar as the other clients, with no follow-up calls to a host. */
import { describe, it, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { format } from "node:util";
import { executeTool, type ToolClients } from "../lib/tools.js";
import { shapeMuseToolResult } from "../lib/muse-surface.js";

const search = "hemmabo_search_properties";
const availability = "hemmabo_check_availability";
const propertyId = "82000000-0000-4000-8000-000000000001";
const day = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
const dates = { checkIn: day(60), checkOut: day(62), guests: 2 };

type Row = Record<string, unknown>;
type Fault = { table: string; kind: "empty body" | "query error"; message?: string };
function fixture(overrides: Row = {}, rows: Record<string, Row[]> = {}, fault?: Fault) {
  const projections: string[] = [];
  const reads: string[] = [];
  const property = {
    id: propertyId, domain: "cabin.example", published: true, name: "Cabin",
    max_guests: 4, min_nights: 2, max_nights: null, booking_window_months: null,
    country: "SE", timezone: "Europe/Stockholm", channex_property_id: null,
    currency: "EUR", direct_booking_discount: 0,
    buffer_nights_before: 0, buffer_nights_after: 0, ...overrides,
  };
  const tables: Record<string, Row[]> = {
    properties: [property],
    property_seasons: [{ property_id: propertyId, name: "Regular", type: "low", date_from: day(0), date_to: day(120) }],
    property_price_blocks: [{ property_id: propertyId, guests: 2, low_weekday: 123,
      low_weekend: 123, high_weekday: 123, high_weekend: 123 }],
    ...rows,
  };
  // Only read operations exist on this synthetic client.
  // Filter first, then project only requested columns. A missing response body
  // is different from the valid empty list returned by a clear calendar.
  const db = (service: boolean) => ({ from(table: string) {
    reads.push(table);
    let data = [...(tables[table] ?? [])];
    let columns: string[] = [];
    function response(single = false) {
      if (!service && table === "property_date_settings") data = []; // owner-only
      if (!service && table === "properties" && columns.includes("channex_property_id")) {
        return { data: null, error: { message: "private property field" }, status: 403 };
      }
      if (fault?.table === table) {
        const failed = fault.kind === "query error";
        return { data: null, error: failed ? { message: fault.message ?? "synthetic read failure" } : null, status: failed ? 503 : 200 };
      }
      const result = data.map(row => Object.fromEntries(columns.map(k => [k, row[k] ?? null])));
      return { data: single ? result[0] ?? null : result, error: null, status: 200 };
    }
    const query = {
      select(fields: string) { projections.push(fields); columns = fields.split(",").map(k => k.trim()); return this; },
      eq(key: string, value: unknown) { data = data.filter(row => row[key] === value); return this; },
      range(from: number, to: number) { data = data.slice(from, to + 1); return Promise.resolve(response()); },
      order(key: string, { ascending = true } = {}) {
        data.sort((a, b) => String(a[key]).localeCompare(String(b[key])) * (ascending ? 1 : -1));
        return this;
      },
      in(key: string, values: unknown[]) { data = data.filter(row => values.includes(row[key])); return this; },
      or(filters: string) {
        data = data.filter(row => filters.split(",").some(filter => {
          const [key, op, ...parts] = filter.split(".");
          const value = parts.join(".");
          if (op === "eq") return row[key] === value;
          if (op === "is" && value === "null") return row[key] == null;
          if (op === "not" && value === "is.null") return row[key] != null;
          if (op === "gt") return row[key] != null && String(row[key]) > value;
          throw new Error("Unmodelled filter " + filter);
        }));
        return this;
      },
      lt(k: string, v: string) { data = data.filter(row => String(row[k]) < v); return this; },
      gt(k: string, v: string) { data = data.filter(row => String(row[k]) > v); return this; },
      gte(k: string, v: string | number) {
        data = data.filter(row => typeof v === "number" ? Number(row[k]) >= v : String(row[k]) >= v);
        return this;
      },
      lte(k: string, v: string) { data = data.filter(row => String(row[k]) <= v); return this; },
      limit(count: number) { data = data.slice(0, count); return this; },
      single() { return Promise.resolve(response(true)); },
      maybeSingle() { return this.single(); },
      then(resolve: (result: unknown) => unknown) { return Promise.resolve(response()).then(resolve); },
    };
    return query;
  } });
  const clients = { reader: db(false), supabase: db(true), discoveryOnly: true } as unknown as ToolClients;
  async function run(name: string, args: Row = {}) {
    const input = { ...dates, ...(name === availability ? { propertyId } : {}), ...args };
    const result = shapeMuseToolResult(name, await executeTool(name, input, clients));
    assert.doesNotMatch(reads.join(" "), /price|season|discount|quote|rate_block|snapshot/i);
    assert.doesNotMatch(projections.join(" "), /currency|price|quote|discount|nightly_rate|\*/i);
    const body = JSON.parse(result.content[0].text);
    assert.deepEqual(result.structuredContent, body);
    assert.doesNotMatch(JSON.stringify(result), /agentGuidance|signalsGuidance|signed_verified|direct_booking|booking_url|offer_id|publicTotal|currency|price|quote_id|stripe_payment_intent_id|synthetic-intent|synthetic read failure/i);
    assert.equal(result._meta, undefined);
    return { body, error: !!result.isError };
  }
  return { run, reads, clients };
}

let outboundCalls = 0;
beforeEach(() => {
  outboundCalls = 0;
  mock.method(globalThis, "fetch", async () => {
    outboundCalls++;
    throw new Error("No outbound requests in synthetic discovery tests");
  });
});
afterEach(() => {
  mock.restoreAll();
  assert.equal(outboundCalls, 0);
});

describe("Muse discovery with a synthetic calendar", () => {
  it("finds a home without its name and returns just its website, with no query or checkout path", async () => {
    const { run } = fixture({ domain: "CABIN.example", region: "Skåne", country: "SE" });
    const { body } = await run(search, { region: "Skåne" });
    assert.equal(body.properties.length, 1);
    assert.equal("booking_url" in body.properties[0], false);
    assert.equal(body.properties[0].host_url, "https://cabin.example");
    assert.equal(body.properties[0].propertyId, propertyId);
    assert.equal(body.properties[0].available, true);
    const single = (await run(availability)).body;
    assert.equal(single.available, true);
    assert.equal(single.host_url, "https://cabin.example");
    assert.equal("booking_url" in single, false);
  });
  it("keeps the minimum age tied to each home and the person booking on both reads", async () => {
    const homes = [16, 18, 21, 25, 99].map((age, index) => ({
      id: propertyId.slice(0, -1) + index, domain: `home${index}.example`, published: true,
      name: `Home ${index}`, region: "Skåne", max_guests: 4, min_nights: 2, minimum_guest_age: age,
    }));
    const { run } = fixture({}, { properties: homes });
    const { body } = await run(search, { region: "Skåne" });
    assert.equal(body.properties.length, homes.length);
    assert.equal("minimum_guest_age" in body, false);
    for (const home of homes) {
      const hit = body.properties.find((row: Row) => row.propertyId === home.id);
      const single = (await run(availability, { propertyId: home.id })).body;
      for (const row of [hit, single]) {
        assert.equal(row.minimum_guest_age, home.minimum_guest_age);
        assert.equal(row.minimum_guest_age_applies_to, "person_booking");
        assert.equal(row.host_url, "https://" + home.domain);
        assert.equal(row.available, true);
      }
    }
  });
  it("leaves a missing or invalid age unknown without changing availability", async () => {
    for (const minimum_guest_age of [null, 0, 15, 100, 21.5, "21", { age: 21 }]) {
      const { run } = fixture({ minimum_guest_age });
      for (const row of [(await run(search)).body.properties[0], (await run(availability)).body]) {
        assert.equal(row.minimum_guest_age, null);
        assert.equal(row.available, true);
      }
    }
  });
  it("keeps the age policy independent of a blocked stay or an unreadable calendar", async () => {
    for (const read of [
      fixture({ minimum_guest_age: 25, min_nights: 3 }),
      fixture({ minimum_guest_age: 25 }, {}, { table: "bookings", kind: "query error" }),
    ]) {
      const hits = (await read.run(search)).body;
      assert.deepEqual(hits.properties, []);
      for (const row of [hits.unavailableMatches[0], (await read.run(availability)).body]) {
        assert.equal(row.available, false);
        assert.equal(row.minimum_guest_age, 25);
        assert.equal(row.minimum_guest_age_applies_to, "person_booking");
      }
    }
  });
  for (const change of [{ published: false }, { domain: null }, { domain: "cabin.example/book" }, { domain: "cabin.example?offer=x" }]) {
    it("excludes unpublished homes and invalid domains from both reads: " + JSON.stringify(change), async () => {
      const { run } = fixture({ ...change, minimum_guest_age: 25 });
      assert.deepEqual((await run(search)).body.properties, []);
      const single = await run(availability);
      assert.equal(single.error, true);
      assert.equal("minimum_guest_age" in single.body, false);
    });
  }
  for (const status of ["stale", "missing", "error", "current"]) {
    it("checks incoming calendar state on both paths: " + status, async () => {
      const { run } = fixture({ channex_property_id: "mapped" }, {
        property_channex_sync_state: status === "missing" ? [] : [{
          property_id: propertyId, sync_status: status === "error" ? "error" : "success",
          last_synced_at: new Date(Date.now() - (status === "stale" ? 3600000 : 0)).toISOString(),
        }],
      });
      const current = status === "current";
      assert.equal((await run(search)).body.properties.length, current ? 1 : 0);
      const single = await run(availability);
      assert.equal(single.error, !current);
      assert.equal("channel_mirror" in single.body, false);
      assert.equal("calendar_freshness" in single.body, false);
      assert.equal(single.body.available, current);
      if (!current) assert.match(single.body.reasonCode, /^calendar_sync_/);
    });
  }
  it("respects channel blocks, skips host calls even on a miss, and never produces alternative prices", async () => {
    const { run } = fixture({}, { property_blocked_dates: [{
      property_id: propertyId, start_date: dates.checkIn, end_date: dates.checkOut, source: "channex",
    }] });
    const hits = (await run(search)).body;
    assert.deepEqual(hits.properties, []);
    assert.equal(hits.unavailableMatches.length, 1);
    const check = (await run(availability)).body;
    assert.equal(check.available, false);
  });
  for (const [table, row] of [
    ["bookings", { status: "confirmed", check_in_date: dates.checkIn, check_out_date: dates.checkOut }],
    ["booking_locks", { check_in: dates.checkIn, check_out: dates.checkOut, locked_until: day(1) }],
    ["property_blocked_dates", { source: "manual", start_date: dates.checkIn, end_date: dates.checkOut }],
  ] as const) {
    it("both reads respect " + table, async () => {
      const { run } = fixture({}, { [table]: [{ property_id: propertyId, ...row }] });
      assert.deepEqual((await run(search)).body.properties, []);
      assert.equal((await run(availability)).body.available, false);
    });
  }
  async function checkBoth({ run }: ReturnType<typeof fixture>, available: boolean, args: Row = {}) {
    const hits = await run(search, args);
    assert.equal(hits.error, false);
    assert.equal(hits.body.properties.length, available ? 1 : 0);
    const single = await run(availability, args);
    assert.equal(single.error, false);
    assert.equal(single.body.available, available);
    if (available) assert.equal(single.body.host_url, "https://cabin.example");
  }
  for (const [side, first, last] of [["before", 62, 64], ["after", 58, 60]] as const) {
    it("applies the " + side + " buffer to adjacent native and OTA stays but not manual blocks or locks", async () => {
      const rule = { [`buffer_nights_${side}`]: 1 };
      const start = day(first), end = day(last);
      for (const source of ["manual", "channex"]) {
        const rows = { property_blocked_dates: [{ property_id: propertyId, source, start_date: start, end_date: end }] };
        await checkBoth(fixture(rule, rows), source === "manual");
        await checkBoth(fixture({}, rows), true);
      }
      const stays = { bookings: [{
        property_id: propertyId, status: "confirmed", check_in_date: start, check_out_date: end,
      }] };
      await checkBoth(fixture(rule, stays), false);
      await checkBoth(fixture({}, stays), true);
      await checkBoth(fixture(rule, { booking_locks: [{
        property_id: propertyId, check_in: start, check_out: end, locked_until: day(1),
      }] }), true);
    });
  }
  it("keeps a legacy same-day manual block closed and releases an expired lock", async () => {
    await checkBoth(fixture({}, { property_blocked_dates: [{
      property_id: propertyId, source: "manual", start_date: dates.checkIn, end_date: dates.checkIn,
    }] }), false);
    await checkBoth(fixture({}, { booking_locks: [{
      property_id: propertyId, check_in: dates.checkIn, check_out: dates.checkOut, locked_until: day(-1),
    }] }), true);
  });
  for (const [label, expires_at, stripe_payment_intent_id, free] of [
    ["still pending", day(1), null, false],
    ["expired", day(-1), null, true],
    ["no expiry", null, null, false],
    ["payment in progress beyond the expiry", day(-1), "synthetic-intent", false],
  ] as const) {
    it("checks a pending stay older than 24 hours on both reads: " + label, async () => {
      await checkBoth(fixture({}, { bookings: [{
        property_id: propertyId, check_in_date: dates.checkIn, check_out_date: dates.checkOut,
        status: "pending", created_at: day(-3), expires_at, stripe_payment_intent_id,
      }] }), free);
    });
  }
  it("applies the arrival override, last-minute minimum and per-date maximum", async () => {
    const modifiers = { property_id: propertyId, setup_completed: true, gap_fill_enabled: false,
      gap_fill_min_nights: 1, last_minute_enabled: true, last_minute_days_before: 3, last_minute_min_nights: 1 };
    const near = { checkIn: day(2), checkOut: day(3) };
    const rules = { property_smart_pricing: [modifiers] };
    await checkBoth(fixture({}, rules), true, near);
    const setting = { property_id: propertyId, date: near.checkIn, custom_min_nights: 2, custom_max_nights: null };
    await checkBoth(fixture({}, { ...rules, property_date_settings: [setting] }), false, near);
    await checkBoth(fixture({ min_nights: 3 }, { property_date_settings: [
      { ...setting, date: dates.checkIn, custom_min_nights: 2 },
    ] }), true);
    await checkBoth(fixture({}, { property_date_settings: [
      { ...setting, date: dates.checkIn, custom_min_nights: null, custom_max_nights: 2 },
    ] }), false, { checkOut: day(63) });
  });
  it("uses the nearest stays for a host-enabled gap minimum", async () => {
    const rows = {
      property_smart_pricing: [{ property_id: propertyId, setup_completed: true, gap_fill_enabled: true,
        gap_fill_min_nights: 2, last_minute_enabled: false, last_minute_days_before: 3, last_minute_min_nights: 1 }],
      bookings: [[56, 60], [62, 65]].map(([first, last]) => ({
        property_id: propertyId, status: "confirmed", check_in_date: day(first), check_out_date: day(last),
      })),
    };
    await checkBoth(fixture({ min_nights: 4 }, rows), true);
    await checkBoth(fixture({ min_nights: 4 }, { ...rows, bookings: rows.bookings.slice(0, 1) }), false);
  });
  it("checks the last occupied night against the booking window, including a disabled window", async () => {
    const cutoff = new Date(day(0) + "T12:00:00Z");
    cutoff.setUTCMonth(cutoff.getUTCMonth() + 1);
    const last = Math.round((cutoff.getTime() - Date.parse(day(0) + "T12:00:00Z")) / 86400000);
    const calendar = fixture({ booking_window_months: 1 });
    await checkBoth(calendar, true, { checkIn: day(last - 1), checkOut: day(last + 1) });
    await checkBoth(calendar, false, { checkIn: day(last), checkOut: day(last + 2) });
    await checkBoth(fixture({ booking_window_months: 0 }), true, { checkIn: day(400), checkOut: day(402) });
  });
  for (const table of ["properties", "property_attested_claims", "host_policies"]) {
    it("keeps database error details out of Muse logs and replies for " + table, async () => {
      const logs: string[] = [];
      for (const method of ["error", "warn", "info", "log", "debug"] as const) {
        mock.method(console, method, (...args: unknown[]) => { logs.push(format(...args)); });
      }
      const secret = "synthetic-private-database-detail";
      const { run, reads } = fixture({}, {}, { table, kind: "query error", message: secret });
      const result = await run(search, { amenities: ["pet_friendly"] });
      assert.ok(reads.includes(table));
      assert.equal(result.error, true);
      assert.deepEqual(result.body, { error: table === "properties"
        ? "Property search is temporarily unavailable. Try again shortly."
        : "Unable to verify this request. Check the search criteria and dates." });
      assert.equal(logs.some(line => line.includes(secret)), false);
    });
  }
  for (const table of ["property_date_settings", "property_smart_pricing", "bookings", "property_blocked_dates",
    "booking_locks", "property_channex_sync_state"]) {
    for (const kind of ["query error", "empty body"] as const) {
      it("never claims availability on " + kind + " from " + table, async () => {
        const { run, reads } = fixture({ channex_property_id: "mapped" }, { property_channex_sync_state: [{
          property_id: propertyId, sync_status: "success", last_synced_at: new Date().toISOString(),
        }] }, { table, kind });
        const hits = await run(search);
        assert.ok(reads.includes(table));
        assert.ok(hits.error || hits.body.properties.length === 0);
        reads.length = 0;
        const single = await run(availability);
        assert.ok(reads.includes(table));
        assert.equal(single.error, true);
        assert.equal(single.body.available, false);
        if (table !== "property_channex_sync_state") {
          assert.equal(single.body.reasonCode, "availability_unverifiable");
        }
      });
    }
  }
  it("applies the shared 30-night fallback on both reads when the host limit is null", async () => {
    const { run } = fixture({ max_nights: null });
    const tooLong = { checkOut: day(91) };
    assert.deepEqual((await run(search, tooLong)).body.properties, []);
    assert.equal((await run(availability, tooLong)).body.reasonCode, "max_nights_violation");
    const longer = fixture({ max_nights: 35 });
    assert.equal((await longer.run(availability, tooLong)).body.available, true);
    assert.equal((await longer.run(search, tooLong)).body.properties.length, 1);
  });
  it("leaves other clients' search results unchanged on the same calendar", async () => {
    const { clients } = fixture({ minimum_guest_age: 25 });
    const standard = await executeTool(search, dates, { reader: clients.reader, supabase: clients.supabase });
    const result = JSON.parse(standard.content[0].text);
    assert.equal(result.properties[0].booking_url, "https://cabin.example");
    assert.equal("host_url" in result.properties[0], false);
    assert.equal("minimum_guest_age" in result.properties[0], false);
    assert.ok(result.agentGuidance);
  });
  it("honours capacity, minimum nights and maximum nights", async () => {
    const { run } = fixture({ max_nights: 3 });
    assert.equal((await run(availability, { guests: 5 })).body.reasonCode, "guests_exceed_max");
    assert.equal((await run(availability, { checkOut: day(61) })).body.reasonCode, "min_nights_violation");
    assert.equal((await run(availability, { checkOut: day(64) })).body.reasonCode, "max_nights_violation");
    assert.deepEqual((await run(search, { checkOut: day(64) })).body.properties, []);
  });
  for (const name of [search, availability]) {
    it("rejects past and impossible dates before any read: " + name, async () => {
      const { run, reads } = fixture();
      for (const checkIn of [day(-1), "2099-02-29", "2099-13-01"]) {
        assert.equal((await run(name, { checkIn, checkOut: checkIn === day(-1) ? day(1) : "2100-01-01" })).error, true);
      }
      assert.equal((await run(name, { checkOut: dates.checkIn })).error, true);
      assert.equal((await run(name, { checkOut: day(59) })).error, true);
      assert.equal(reads.length, 0);
    });
  }
});
