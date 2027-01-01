/**
 * LOCAL TEST FIXTURE ONLY. Not imported by api/ or lib/, excluded from the
 * npm package (package.json "files"), never deployed.
 *
 * A simulated B (hemmabo-smart-stays list_knocks / check_stay) with fictional
 * hosts and properties, and an in-memory identity resolver whose bearer
 * tokens are random per fixture instance. It is partial evidence only: it
 * shows that C speaks the contract and words it correctly, not that B's
 * real rules or prices are right. The joint test runs C against B's real
 * adapter (docs/operations/host-private-tools.md).
 *
 * The rules below are a test double of the agreed example, not a price
 * engine: a fixed nightly table summed in minor units.
 */
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import {
  addDays,
  daysBetween,
  HostServiceError,
  type CheckStayArgs,
  type CheckStayResponse,
  type HostContext,
  type HostStayService,
  type KnockItem,
  type ListKnocksArgs,
  type ListKnocksResponse,
  type OutcomeCode,
  type StayResult,
} from "../lib/host-private/contract.js";

export type LinkMode = "none" | "verified" | "leaky" | "expired" | "foreign";

export type FixtureProperty = {
  property_id: string;
  name: string;
  domain: string;
  account: string;
  currency: string;
  minorDigits: number;
  minNights: number;
  maxGuests: number;
  /** Nightly price as a decimal string; per-date overrides. */
  nightly: string;
  nightlyByDate?: Record<string, string>;
  blocked?: string[];
  calendarReadable?: boolean;
  /** check_stay answers unknown for the requested stay. */
  unknownOutcome?: boolean;
  linkMode?: LinkMode;
  knocks?: (KnockItem & { guest_name?: string; ip?: string; knock_id?: string })[];
  /** Raw extra junk B might send, to prove C drops it. */
  extraFields?: Record<string, unknown>;
};

function toMinor(amount: string, digits: number): bigint {
  const [i, f = ""] = amount.split(".");
  return BigInt(i!) * 10n ** BigInt(digits) + BigInt((f + "0".repeat(digits)).slice(0, digits) || "0");
}

function fromMinor(v: bigint, digits: number): string {
  if (digits === 0) return v.toString();
  const s = v.toString().padStart(digits + 1, "0");
  const i = s.slice(0, -digits);
  const f = s.slice(-digits).replace(/0+$/, "");
  return f ? `${i}.${f}` : i;
}

export function createFixture(opts: { now: () => Date; properties: FixtureProperty[] }) {
  const props = new Map(opts.properties.map((p) => [p.property_id, p]));
  const tokens = new Map<string, string>();
  const counters = { knockRowsWritten: 0, offersSaved: 0, calls: 0 };

  function hostContext(account: string): HostContext {
    return {
      account_ref: account,
      properties: opts.properties
        .filter((p) => p.account === account)
        .map((p) => ({ property_id: p.property_id, name: p.name, domain: p.domain })),
    };
  }

  function owned(host: HostContext, propertyId: string): FixtureProperty {
    const p = props.get(propertyId);
    // B re-checks access on every call; the answer never says whether the property exists.
    if (!p || p.account !== host.account_ref) throw new HostServiceError("access_denied");
    return p;
  }

  function evaluate(p: FixtureProperty, check_in: string, check_out: string, guests: number): StayResult {
    const nights = daysBetween(check_in, check_out);
    let code: OutcomeCode = "bookable";
    let minReq: number | null = null;
    if (p.calendarReadable === false) code = "stale_calendar";
    else if (p.unknownOutcome) code = "unknown";
    else if (guests > p.maxGuests) code = "capacity";
    else if (nights < p.minNights) {
      code = "min_nights";
      minReq = p.minNights;
    } else {
      for (let d = check_in; d < check_out; d = addDays(d, 1)) if (p.blocked?.includes(d)) code = "calendar_conflict";
    }
    let total: string | null = null;
    if (code === "bookable") {
      let sum = 0n;
      for (let d = check_in; d < check_out; d = addDays(d, 1)) sum += toMinor(p.nightlyByDate?.[d] ?? p.nightly, p.minorDigits);
      total = fromMinor(sum, p.minorDigits);
    }
    const now = opts.now().getTime();
    const mode = p.linkMode ?? "none";
    let booking_url: string | null = null;
    let valid_until: string | null = null;
    const url = `https://${mode === "foreign" ? "elsewhere.example" : p.domain}/book?in=${check_in}&out=${check_out}&guests=${guests}`;
    if (mode === "leaky") {
      booking_url = url;
      valid_until = new Date(now + 15 * 60_000).toISOString();
    } else if (code === "bookable" && mode !== "none") {
      booking_url = url;
      valid_until = new Date(now + (mode === "expired" ? -60_000 : 15 * 60_000)).toISOString();
    }
    return {
      check_in, check_out, guests, nights,
      outcome_code: code,
      min_nights_required: minReq,
      total: mode === "leaky" && code !== "bookable" ? "1" : total,
      currency: mode === "leaky" || total !== null ? p.currency : null,
      booking_url, valid_until,
      ...(p.extraFields ?? {}),
    } as StayResult;
  }

  const service: HostStayService = {
    async listKnocks(host: HostContext, args: ListKnocksArgs): Promise<ListKnocksResponse> {
      counters.calls++;
      const p = owned(host, args.property_id);
      if (daysBetween(args.from, args.to) > 31 || daysBetween(args.from, args.to) < 1) throw new HostServiceError("invalid_input");
      if (p.calendarReadable === false && !p.knocks) throw new HostServiceError("temporarily_unavailable");
      const rows = (p.knocks ?? [])
        .filter((k) => k.check_in >= args.from && k.check_in < args.to)
        .sort((a, b) => (a.check_in + a.observed_at).localeCompare(b.check_in + b.observed_at));
      return { version: 1, items: rows.slice(0, 50) as KnockItem[], truncated: rows.length > 50 };
    },
    async checkStay(host: HostContext, args: CheckStayArgs): Promise<CheckStayResponse> {
      counters.calls++;
      const p = owned(host, args.property_id);
      const requested = evaluate(p, args.check_in, args.check_out, args.guests);
      if (!args.try_one_extra_night) return { version: 1, requested, alternative: null, alternative_status: "not_requested" };
      if (requested.outcome_code === "unknown" || requested.outcome_code === "stale_calendar") {
        return { version: 1, requested, alternative: null, alternative_status: "unavailable_to_check" };
      }
      if (requested.outcome_code !== "min_nights" || requested.nights + 1 < p.minNights) {
        return { version: 1, requested, alternative: null, alternative_status: "not_applicable" };
      }
      const alternative = evaluate(p, args.check_in, addDays(args.check_out, 1), args.guests);
      return { version: 1, requested, alternative, alternative_status: "checked" };
    },
  };

  return {
    service,
    counters,
    hostContext,
    /** A random bearer token for an account. Local tests only. */
    issueToken(account: string): string {
      const token = randomBytes(24).toString("base64url");
      tokens.set(token, account);
      return token;
    },
    revoke(token: string): void {
      tokens.delete(token);
    },
    async resolveHost(req: IncomingMessage): Promise<HostContext | null> {
      const h = req.headers.authorization;
      if (typeof h !== "string" || !h.startsWith("Bearer ")) return null;
      const account = tokens.get(h.slice(7).trim());
      return account ? hostContext(account) : null;
    },
  };
}

/** The shared A/B/C example plus a second host and more properties. */
export function standardProperties(): FixtureProperty[] {
  return [
    {
      property_id: "p-1", name: "Provhuset", domain: "provhuset.example", account: "acct-host-a",
      currency: "SEK", minorDigits: 2, minNights: 3, maxGuests: 6, nightly: "2950",
      knocks: [
        {
          check_in: "2027-02-05", check_out: "2027-02-07", guests: 2, observed_at: "2027-01-15T12:00:00Z",
          outcome_code: "min_nights", min_nights_required: 3,
          guest_name: "should-never-pass", ip: "203.0.113.7", knock_id: "k-internal-1",
        },
      ],
    },
    {
      property_id: "p-2", name: "Sjöstugan", domain: "sjostugan.example", account: "acct-host-a",
      currency: "EUR", minorDigits: 2, minNights: 1, maxGuests: 4, nightly: "120.50",
    },
    {
      property_id: "p-9", name: "Casa Prova", domain: "casaprova.example", account: "acct-host-b",
      currency: "KWD", minorDigits: 3, minNights: 2, maxGuests: 4, nightly: "45.125",
      knocks: [
        { check_in: "2027-02-06", check_out: "2027-02-07", guests: 3, observed_at: "2027-01-20T08:30:00Z", outcome_code: "min_nights", min_nights_required: 2 },
      ],
    },
  ];
}
