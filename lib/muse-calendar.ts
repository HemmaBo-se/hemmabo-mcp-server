/** A single calendar decision for both Muse tools. No quotes, host requests or writes. */
import type { SupabaseClient } from "@supabase/supabase-js";
import { checkAvailability } from "./availability.js";
import {
  DEFAULT_MAX_GUESTS, DEFAULT_MAX_NIGHTS, bookingWindowCutoff, isStayBeyondWindow,
  maxNightsRefusalReason, minNightsRefusalReason, nightsBetween,
} from "./availability-core.js";
import { getEffectiveMinNights, type MinNightsModifiers } from "./effective-min-nights.js";
import { checkIcalImportFreshness } from "./ical-freshness.js";
import { parseDate } from "./vrp-offer-rules.js";

export const MUSE_PROPERTY_FIELDS =
  "id, name, domain, region, city, country, latitude, longitude, max_guests, minimum_guest_age, property_type, min_nights, max_nights, booking_window_months, timezone, buffer_nights_before, buffer_nights_after";

type Property = {
  id: string;
  domain: string | null;
  min_nights: number | null;
  max_nights?: number | null;
  max_guests: number | null;
  buffer_nights_before: number | null;
  buffer_nights_after: number | null;
  booking_window_months?: number | null;
  timezone?: string | null;
};

export function hostDomain(value: unknown): string | null {
  const domain = typeof value === "string" ? value.trim().toLowerCase() : "";
  // Only an HTTPS origin derived from a published property, never a caller URL.
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) return null;
  if (/(^|\.)(hemmabo\.com|hemmabo\.se|localhost|local|internal)$/.test(domain)) return null;
  return domain;
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// A list distinguishes a valid [] from a missing response body. Never treat a
// failed rule read as absence of a potentially stricter host override (#4094).
function rows<T>(read: { data: T[] | null; error: unknown; status?: number }): T[] {
  if (read.error || (read.status !== undefined && read.status !== 200) ||
      !Array.isArray(read.data) || read.data.length > 1 ||
      read.data.some(row => !row || typeof row !== "object")) throw new Error("Unverified rule");
  return read.data;
}

async function stayLimits(db: SupabaseClient, p: Property, checkIn: string, now: Date) {
  const base = p.min_nights;
  const max = p.max_nights ?? DEFAULT_MAX_NIGHTS;
  if (!positive(base) || !positive(max)) throw new Error("Invalid stay limits");
  const [settings, pricing] = await Promise.all([
    db.from("property_date_settings").select("custom_min_nights, custom_max_nights")
      .eq("property_id", p.id).eq("date", checkIn).limit(2),
    db.from("property_smart_pricing")
      .select("setup_completed, gap_fill_enabled, gap_fill_min_nights, last_minute_enabled, last_minute_days_before, last_minute_min_nights")
      .eq("property_id", p.id).limit(2),
  ]);
  const [dateRule] = rows(settings);
  const [modifiers] = rows(pricing);
  const customMin = dateRule?.custom_min_nights;
  const customMax = dateRule?.custom_max_nights;
  if ((customMin != null && !positive(customMin)) || (customMax != null && !positive(customMax)) ||
      (modifiers !== undefined && typeof modifiers.setup_completed !== "boolean")) {
    throw new Error("Invalid stay rules");
  }
  const limits = { maximumNights: Math.min(max, customMax ?? max), minimumNights: customMin ?? base };
  if (!modifiers?.setup_completed || customMin != null) return limits;
  if (typeof modifiers.gap_fill_enabled !== "boolean" || typeof modifiers.last_minute_enabled !== "boolean" ||
      !Number.isInteger(modifiers.last_minute_days_before) || !Number.isInteger(modifiers.gap_fill_min_nights) ||
      !Number.isInteger(modifiers.last_minute_min_nights)) throw new Error("Invalid stay modifiers");

  const neighbours = [];
  if (modifiers.gap_fill_enabled) {
    const stays = () => db.from("bookings").select("check_in_date, check_out_date")
      .eq("property_id", p.id).in("status", ["confirmed", "pending"])
      .or("status.eq.confirmed,expires_at.is.null,expires_at.gt." + now.toISOString());
    const [prev, next] = await Promise.all([
      stays().lte("check_out_date", checkIn).order("check_out_date", { ascending: false }).limit(1),
      stays().gt("check_in_date", checkIn).order("check_in_date", { ascending: true }).limit(1),
    ]);
    for (const stay of [...rows(prev), ...rows(next)]) {
      if (!(parseDate(stay.check_in_date) < parseDate(stay.check_out_date))) throw new Error("Invalid neighbour");
      neighbours.push({ checkIn: stay.check_in_date, checkOut: stay.check_out_date });
    }
  }
  const rules: MinNightsModifiers = {
    ...modifiers,
    gap_fill_min_nights: modifiers.gap_fill_min_nights || base,
    last_minute_min_nights: modifiers.last_minute_min_nights || base,
  };
  limits.minimumNights = getEffectiveMinNights(base, rules, checkIn, neighbours, now.toISOString().slice(0, 10));
  if (!positive(limits.minimumNights)) throw new Error("Invalid minimum");
  return limits;
}

const unknownCalendar = {
  available: false, unverified: true, reasonCode: "availability_unverifiable",
  reason: "Availability could not be verified.",
};

export async function checkMuseCalendar(
  db: SupabaseClient, p: Property, checkIn: string, checkOut: string, guests?: number,
  locked?: { lockId: string; now: Date },
) {
  const domain = hostDomain(p.domain);
  if (!domain) return unknownCalendar;
  const website = { domain, host_url: "https://" + domain };
  const maxGuests = p.max_guests ?? DEFAULT_MAX_GUESTS;
  const nights = nightsBetween(checkIn, checkOut);
  const now = locked?.now ?? new Date();
  try {
    if (!positive(maxGuests)) return unknownCalendar;
    if (guests !== undefined && guests > maxGuests) {
      return { ...website, available: false, reasonCode: "guests_exceed_max", maxGuests,
        reason: "Guest count exceeds capacity." };
    }
    const today = now.toISOString().slice(0, 10);
    // Without a known local zone a same-day arrival can already be yesterday.
    const localDay = p.timezone
      ? new Intl.DateTimeFormat("sv-SE", { timeZone: p.timezone }).format(now)
      : new Date(now.getTime() + 14 * 3600000).toISOString().slice(0, 10);
    if (checkIn < localDay) return { ...website, available: false, reasonCode: "checkin_in_past",
      reason: "Arrival date has passed at the property." };
    if (isStayBeyondWindow(checkOut, bookingWindowCutoff(today, p.booking_window_months))) {
      return { ...website, available: false, reasonCode: "beyond_booking_window",
        reason: "The stay extends beyond the host's booking window." };
    }
    const { minimumNights, maximumNights } = await stayLimits(db, p, checkIn, now);
    if (nights < minimumNights) return { ...website, available: false, reasonCode: "min_nights_violation",
      minimumNights, reason: minNightsRefusalReason(minimumNights, nights) };
    if (nights > maximumNights) return { ...website, available: false, reasonCode: "max_nights_violation",
      maximumNights, reason: maxNightsRefusalReason(maximumNights, nights) };

    const buffers = { before: p.buffer_nights_before ?? 0, after: p.buffer_nights_after ?? 0 };
    if (!Object.values(buffers).every(n => Number.isSafeInteger(n) && n >= 0)) return unknownCalendar;
    const fresh = await checkIcalImportFreshness(db, p.id, now, "muse");
    if (!fresh.safe) return { ...unknownCalendar, reasonCode: fresh.reason };
    const result = await checkAvailability(db, p.id, checkIn, checkOut, undefined, locked?.lockId, buffers, "muse");
    if (result.reason?.startsWith("Availability check failed")) return unknownCalendar;
    if (!result.available) return { ...website, available: false, reasonCode: "unavailable",
      reason: "Requested dates are unavailable." };
    return { ...website, available: true, minNights: minimumNights, nights, maxGuests };
  } catch {
    // All read failures have the same public outcome. Never leak a DB error or
    // represent an unreadable calendar as a booked or available stay.
    return unknownCalendar;
  }
}
