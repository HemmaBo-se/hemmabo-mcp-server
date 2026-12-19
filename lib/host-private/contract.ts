/**
 * Private host tools, internal contract version 1 (shared agreement A/B/C,
 * CEO order 2026-12-19). This is NOT VRP and changes nothing in VRP.
 *
 * B (hemmabo-smart-stays, feat/host-stay-check) owns the two read operations
 * and their data; this repo (C) only translates between the host's AI
 * assistant and B. Nothing here computes a price: every total comes from B.
 *
 * The service is reached through HostStayService, a swappable interface: a
 * local typed adapter in tests today, B's real adapter when its branch exists.
 * Identity is never a tool argument: it is a HostContext the server resolves
 * from a verified request (lib/host-private/server.ts), and B checks it again
 * on every call.
 */

export const HOST_CONTRACT_VERSION = 1 as const;

export const OUTCOME_CODES = [
  "bookable",
  "min_nights",
  "max_nights",
  "capacity",
  "outside_window",
  "calendar_conflict",
  "stale_calendar",
  "price_unavailable",
  "unknown",
] as const;
export type OutcomeCode = (typeof OUTCOME_CODES)[number];

export const ALTERNATIVE_STATUSES = ["not_requested", "not_applicable", "checked", "unavailable_to_check"] as const;
export type AlternativeStatus = (typeof ALTERNATIVE_STATUSES)[number];

export const HOST_ERROR_CODES = ["invalid_input", "access_denied", "temporarily_unavailable"] as const;
export type HostErrorCode = (typeof HOST_ERROR_CODES)[number];

/** list_knocks: arrival dates from `from` (inclusive) to `to` (exclusive). */
export const LIST_KNOCKS_MAX_DAYS = 31;
export const LIST_KNOCKS_MAX_ROWS = 50;

export type ListKnocksArgs = { property_id: string; from: string; to: string };

export type KnockItem = {
  check_in: string;
  check_out: string;
  guests: number;
  observed_at: string;
  outcome_code: OutcomeCode;
  min_nights_required: number | null;
};

export type ListKnocksResponse = { version: 1; items: KnockItem[]; truncated: boolean };

export type CheckStayArgs = {
  property_id: string;
  check_in: string;
  check_out: string;
  guests: number;
  try_one_extra_night: boolean;
};

export type StayResult = {
  check_in: string;
  check_out: string;
  guests: number;
  nights: number;
  outcome_code: OutcomeCode;
  min_nights_required: number | null;
  total: string | null;
  currency: string | null;
  booking_url: string | null;
  valid_until: string | null;
};

/**
 * How a price without a price guarantee is named, in C's output and in B's
 * (hemmabo-smart-stays #4094 price_basis): this value when a total is shown,
 * null otherwise. Added to version 1 after the independent review of
 * 2026-12-19 (point 5); a reader of version 1 that does not know it loses nothing.
 */
export const PRICE_BASIS_NO_GUARANTEE = "current_rules_no_price_guarantee" as const;

export type CheckStayResponse = {
  version: 1;
  requested: StayResult;
  alternative: StayResult | null;
  alternative_status: AlternativeStatus;
};

/** One property the verified host may act on. Comes from the verified identity, never from the model. */
export type HostProperty = {
  property_id: string;
  /** The host's own name for the property, used only to ask which one is meant. */
  name: string;
  /** The property's own host domain (apex), used to accept a booking URL only on that domain. */
  domain: string;
};

/** The verified caller. Built server-side from a verified credential; never from tool arguments. */
export type HostContext = {
  /** Opaque account reference. Never shown to the model or written to a result. */
  account_ref: string;
  properties: readonly HostProperty[];
};

/** An error B signals with one of the three agreed codes. */
export class HostServiceError extends Error {
  readonly code: HostErrorCode;
  constructor(code: HostErrorCode) {
    super(code);
    this.name = "HostServiceError";
    this.code = code;
  }
}

/**
 * The two private operations, as B exposes them. Each call carries the
 * verified HostContext; B checks the account's access to the property on
 * every call and throws HostServiceError("access_denied") without saying
 * whether the property exists.
 */
export interface HostStayService {
  listKnocks(host: HostContext, args: ListKnocksArgs): Promise<ListKnocksResponse>;
  checkStay(host: HostContext, args: CheckStayArgs): Promise<CheckStayResponse>;
}

// ── Pure checks shared by the tools ──────────────────────────────

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar date written YYYY-MM-DD, nothing else (no time, no zone, no guessing). */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = ISO_DATE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** Whole calendar days from a to b (both YYYY-MM-DD). Date-only arithmetic, no time zone involved. */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

export function addDays(date: string, days: number): string {
  const t = Date.parse(`${date}T00:00:00Z`) + days * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

/** An exact decimal string in the currency's major unit: "8850", "123.45". No sign, no exponent. */
export function isDecimalString(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9]\d*)(\.\d+)?$/.test(value);
}

export function isCurrencyCode(value: unknown): value is string {
  return typeof value === "string" && /^[A-Z]{3}$/.test(value);
}

export function isOutcomeCode(value: unknown): value is OutcomeCode {
  return typeof value === "string" && (OUTCOME_CODES as readonly string[]).includes(value);
}
