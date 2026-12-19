/**
 * What C passes on from B, and nothing more.
 *
 * B's answer is read field by field into a fresh object: only the contract's
 * fields survive (no guest names, IPs, keys or identifiers, whatever B or a
 * test adapter sends). On top of B's own rules, C refuses on its own:
 *   - a booking link for anything but a bookable stay with a total, a
 *     currency and a validity time that has not passed;
 *   - a booking link that is not https on the property's own domain;
 *   - a price for a stay that is not bookable (price_unavailable and unknown
 *     included);
 *   - an answer for other dates, guests or property than asked.
 * A refused link is replaced by null and reported as a reason, never guessed.
 */
import {
  addDays,
  daysBetween,
  HostServiceError,
  isCurrencyCode,
  isDecimalString,
  isIsoDate,
  isOutcomeCode,
  LIST_KNOCKS_MAX_ROWS,
  type AlternativeStatus,
  type CheckStayResponse,
  type HostProperty,
  type KnockItem,
  type ListKnocksResponse,
  type OutcomeCode,
  type StayResult,
} from "./contract.js";

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null;
}

/** B broke the contract: the host is told the answer could not be read, never a guess. */
function broken(): never {
  throw new HostServiceError("temporarily_unavailable");
}

function outcome(v: unknown): OutcomeCode {
  return isOutcomeCode(v) ? v : "unknown";
}

function minNights(code: OutcomeCode, v: unknown): number | null {
  return code === "min_nights" && Number.isInteger(v) && (v as number) > 0 ? (v as number) : null;
}

function positiveInt(v: unknown): number | null {
  return Number.isInteger(v) && (v as number) > 0 ? (v as number) : null;
}

export function shapeListKnocks(raw: unknown, from: string, to: string): ListKnocksResponse {
  const r = rec(raw);
  if (!r || r.version !== 1 || !Array.isArray(r.items) || typeof r.truncated !== "boolean") broken();
  const items: KnockItem[] = [];
  for (const entry of r.items as unknown[]) {
    const e = rec(entry);
    if (!e) broken();
    const guests = positiveInt(e.guests);
    // Only complete stay questions inside the asked arrival range are shown.
    if (!isIsoDate(e.check_in) || !isIsoDate(e.check_out) || guests === null) continue;
    if (daysBetween(e.check_in, e.check_out) < 1) continue;
    if (e.check_in < from || e.check_in >= to) continue;
    if (typeof e.observed_at !== "string" || Number.isNaN(Date.parse(e.observed_at))) continue;
    const code = outcome(e.outcome_code);
    items.push({
      check_in: e.check_in,
      check_out: e.check_out,
      guests,
      observed_at: new Date(Date.parse(e.observed_at)).toISOString(),
      outcome_code: code,
      min_nights_required: minNights(code, e.min_nights_required),
    });
  }
  const truncated = r.truncated === true || items.length > LIST_KNOCKS_MAX_ROWS;
  return { version: 1, items: items.slice(0, LIST_KNOCKS_MAX_ROWS), truncated };
}

/** Why C withheld a link B sent. Facts for the summary; never the link itself. */
export type LinkWithheld = "not_bookable" | "no_valid_until" | "expired" | "foreign_domain" | "no_price";

export type ShapedStay = StayResult & {
  /** true: a current calculation without a verified offer, so no price guarantee. */
  price_without_guarantee: boolean;
  link_withheld: LinkWithheld | null;
};

function onPropertyDomain(url: string, domain: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  const apex = domain.toLowerCase().replace(/^www\./, "");
  return u.protocol === "https:" && !u.port && !u.username && !u.password && (host === apex || host === `www.${apex}`);
}

function shapeStay(raw: unknown, expect: { check_in: string; check_out: string; guests: number }, property: HostProperty, now: Date): ShapedStay {
  const s = rec(raw);
  if (!s) broken();
  if (s.check_in !== expect.check_in || s.check_out !== expect.check_out || s.guests !== expect.guests) broken();
  const nights = daysBetween(expect.check_in, expect.check_out);
  if (s.nights !== nights) broken();
  const code = outcome(s.outcome_code);
  const bookable = code === "bookable";
  const total = bookable && isDecimalString(s.total) && isCurrencyCode(s.currency) ? s.total : null;
  const currency = total !== null ? (s.currency as string) : null;

  let booking_url: string | null = null;
  let valid_until: string | null = null;
  let link_withheld: LinkWithheld | null = null;
  const sentLink = typeof s.booking_url === "string" && s.booking_url !== "";
  if (sentLink) {
    const until = typeof s.valid_until === "string" ? Date.parse(s.valid_until) : Number.NaN;
    if (!bookable) link_withheld = "not_bookable";
    else if (total === null) link_withheld = "no_price";
    else if (Number.isNaN(until)) link_withheld = "no_valid_until";
    else if (until <= now.getTime()) link_withheld = "expired";
    else if (!onPropertyDomain(s.booking_url as string, property.domain)) link_withheld = "foreign_domain";
    else {
      booking_url = s.booking_url as string;
      valid_until = new Date(until).toISOString();
    }
  }
  return {
    check_in: expect.check_in,
    check_out: expect.check_out,
    guests: expect.guests,
    nights,
    outcome_code: code,
    min_nights_required: minNights(code, s.min_nights_required),
    total,
    currency,
    booking_url,
    valid_until,
    price_without_guarantee: total !== null && booking_url === null,
    link_withheld,
  };
}

export type ShapedCheck = {
  version: 1;
  requested: ShapedStay;
  alternative: ShapedStay | null;
  alternative_status: AlternativeStatus;
};

export function shapeCheckStay(
  raw: unknown,
  asked: { check_in: string; check_out: string; guests: number; try_one_extra_night: boolean },
  property: HostProperty,
  now: Date,
): ShapedCheck {
  const r = rec(raw);
  if (!r || r.version !== 1) broken();
  const requested = shapeStay(r.requested, asked, property, now);
  let status: AlternativeStatus = (["not_requested", "not_applicable", "checked", "unavailable_to_check"] as const).includes(
    r.alternative_status as AlternativeStatus,
  )
    ? (r.alternative_status as AlternativeStatus)
    : "unavailable_to_check";
  let alternative: ShapedStay | null = null;
  if (!asked.try_one_extra_night) {
    // C never adds a night on its own, whatever B returns.
    status = "not_requested";
  } else if (status === "checked") {
    try {
      alternative = shapeStay(
        r.alternative,
        { check_in: asked.check_in, check_out: addDays(asked.check_out, 1), guests: asked.guests },
        property,
        now,
      );
    } catch {
      // An alternative for other dates than one extra night is not shown.
      alternative = null;
      status = "unavailable_to_check";
    }
  }
  return { version: 1, requested, alternative, alternative_status: status };
}
