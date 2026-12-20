/**
 * What C passes on from B, and nothing more.
 *
 * B's answer is read field by field into a fresh object: only the contract's
 * fields survive (no guest names, IPs, keys or identifiers, whatever B or a
 * test adapter sends). On top of B's own rules, C refuses on its own:
 *   - any booking link or validity time: the host's check is read-only and
 *     no verified offer stands behind it;
 *   - a price for a stay that is not bookable (price_unavailable and unknown
 *     included);
 *   - an answer for other dates, guests or property than asked.
 * A refused link is replaced by null, never guessed.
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
  PRICE_BASIS_NO_GUARANTEE,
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

/**
 * complete is false when B said truncated or C dropped a row it could not
 * show. An empty, incomplete list is never "no requests" (independent review
 * 2026-12-19, point 4: 50 incomplete rows before a valid one, truncated=true).
 */
export type ShapedKnocks = ListKnocksResponse & { complete: boolean };

export function shapeListKnocks(raw: unknown, from: string, to: string): ShapedKnocks {
  const r = rec(raw);
  if (!r || r.version !== 1 || !Array.isArray(r.items) || typeof r.truncated !== "boolean") broken();
  const items: KnockItem[] = [];
  let dropped = 0;
  for (const entry of r.items as unknown[]) {
    const e = rec(entry);
    if (!e) broken();
    const guests = positiveInt(e.guests);
    // Only complete stay questions inside the asked arrival range are shown.
    const showable =
      isIsoDate(e.check_in) && isIsoDate(e.check_out) && guests !== null &&
      daysBetween(e.check_in, e.check_out) >= 1 && e.check_in >= from && e.check_in < to &&
      typeof e.observed_at === "string" && !Number.isNaN(Date.parse(e.observed_at));
    if (!showable) {
      dropped++;
      continue;
    }
    const code = outcome(e.outcome_code);
    items.push({
      check_in: e.check_in as string,
      check_out: e.check_out as string,
      guests: guests as number,
      observed_at: new Date(Date.parse(e.observed_at as string)).toISOString(),
      outcome_code: code,
      min_nights_required: minNights(code, e.min_nights_required),
    });
  }
  const truncated = r.truncated === true || items.length > LIST_KNOCKS_MAX_ROWS;
  return { version: 1, items: items.slice(0, LIST_KNOCKS_MAX_ROWS), truncated, complete: !truncated && dropped === 0 };
}

/**
 * The one way to say "a price without a price guarantee", shared with B
 * (B's price_basis, hemmabo-smart-stays #4094): set when a total is shown,
 * null when there is none. C sets it itself from the total; it never takes
 * B's value on trust.
 */

export type ShapedStay = StayResult & {
  price_basis: typeof PRICE_BASIS_NO_GUARANTEE | null;
  /** true when the adapter sent a link or a validity time, which this read-only check never passes on. */
  link_withheld: boolean;
};

function shapeStay(raw: unknown, expect: { check_in: string; check_out: string; guests: number }, now: Date): ShapedStay {
  void now;
  const s = rec(raw);
  if (!s) broken();
  if (s.check_in !== expect.check_in || s.check_out !== expect.check_out || s.guests !== expect.guests) broken();
  const nights = daysBetween(expect.check_in, expect.check_out);
  if (s.nights !== nights) broken();
  const code = outcome(s.outcome_code);
  const total = code === "bookable" && isDecimalString(s.total) && isCurrencyCode(s.currency) ? s.total : null;
  const currency = total !== null ? (s.currency as string) : null;
  // The host's check is a read-only check: no verified offer stands behind it,
  // so it never carries a booking link or a validity time, whatever an adapter
  // sends (independent review 2026-12-19, point 5: a link on the right domain
  // with other dates and nine guests was passed as verified).
  const sentLink = (typeof s.booking_url === "string" && s.booking_url !== "") || (typeof s.valid_until === "string" && s.valid_until !== "");
  return {
    check_in: expect.check_in,
    check_out: expect.check_out,
    guests: expect.guests,
    nights,
    outcome_code: code,
    min_nights_required: minNights(code, s.min_nights_required),
    total,
    currency,
    booking_url: null,
    valid_until: null,
    price_basis: total !== null ? PRICE_BASIS_NO_GUARANTEE : null,
    link_withheld: sentLink,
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
  _property: HostProperty,
  now: Date,
): ShapedCheck {
  const r = rec(raw);
  if (!r || r.version !== 1) broken();
  const requested = shapeStay(r.requested, asked, now);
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
