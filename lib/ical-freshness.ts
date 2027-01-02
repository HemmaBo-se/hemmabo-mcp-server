import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * The `max_age_minutes` every result reports. It was the iCal import's
 * window; the iCal import is retired (ADR 2026-10-26-ical-retired) and the
 * channel manager is the only external calendar source. The value stays 10
 * so the node (smart-stays api/_lib/ical-freshness.ts) and this MCP server
 * answer the same until both change together.
 */
export const CALENDAR_FRESHNESS_MAX_MINUTES = 10;

/**
 * Channex has its own freshness window: the pull reconcile runs every 15
 * minutes (Channex best-practice floor; webhooks only accelerate). 20 =
 * cadence + margin.
 */
export const CHANNEX_FRESHNESS_MAX_MINUTES = 20;

/**
 * Outward label for the Channex source in checked_sources/stale_sources/
 * error_sources. The freshness result ships inside signed offers and
 * availability responses (agent-facing, machine-readable), and R5 forbids
 * any vendor mention there — the label is therefore neutral. Internal
 * tables/columns keep the vendor name; they never leave the server.
 *
 * Mirror of smart-stays api/_lib/ical-freshness.ts (PR-2 / PR-2b lockstep,
 * 2026-07-29; iCal retired 2026-10-27, step 2c) — keep the two files in
 * parity apart from the MCP-only exports below (the unavailable payload and
 * the outbound channel-mirror reader).
 */
export const CHANNEL_MANAGER_SOURCE_LABEL = "channel_manager";

export type CalendarFreshnessResult = {
  safe: boolean;
  reason: string | null;
  checked_at: string;
  max_age_minutes: number;
  active_import_count: number;
  checked_sources: string[];
  stale_sources: string[];
  error_sources: string[];
  latest_synced_at: string | null;
};

export async function checkIcalImportFreshness(
  supabase: SupabaseClient,
  propertyId: string,
  checkedAt: Date,
  mode: "standard" | "muse" = "standard",
): Promise<CalendarFreshnessResult> {
  const checkedAtIso = checkedAt.toISOString();
  const base = {
    checked_at: checkedAtIso,
    max_age_minutes: CALENDAR_FRESHNESS_MAX_MINUTES,
    active_import_count: 0,
    checked_sources: [] as string[],
    stale_sources: [] as string[],
    error_sources: [] as string[],
    latest_synced_at: null as string | null,
  };

  const staleSources: string[] = [];
  const errorSources: string[] = [];
  const checkedSources: string[] = [];
  let activeImportCount = 0;
  let latestSyncedAt: string | null = null;

  // ── Channex heartbeat (PR-2, 2026-07-29) ─────────────────────────────────
  // A node mapped to a Channex property (properties.channex_property_id set)
  // gates on property_channex_sync_state. Unmapped nodes have no external
  // calendar source and are safe (per-node isolation, R6). Fail-closed
  // throughout: an unanswerable question about calendar truth blocks agent
  // booking (R1).
  const { data: propertyRow, error: propertyError } = await supabase
    .from("properties")
    .select("channex_property_id")
    .eq("id", propertyId)
    .maybeSingle();

  if (propertyError || (mode === "muse" && (!propertyRow || !("channex_property_id" in propertyRow)))) {
    errorSources.push(`${CHANNEL_MANAGER_SOURCE_LABEL}:mapping_query_failed`);
  } else if (propertyRow?.channex_property_id) {
    const { data: stateRow, error: stateError } = await supabase
      .from("property_channex_sync_state")
      .select("sync_status,last_synced_at")
      .eq("property_id", propertyId)
      .maybeSingle();

    if (stateError) {
      errorSources.push(`${CHANNEL_MANAGER_SOURCE_LABEL}:state_query_failed`);
    } else if (stateRow?.sync_status === "disabled") {
      // Host paused the Channex path for this node — not an active source.
    } else {
      activeImportCount += 1;
      checkedSources.push(CHANNEL_MANAGER_SOURCE_LABEL);

      const status = stateRow?.sync_status ?? null;
      const syncedAt = stateRow?.last_synced_at ?? null;
      if (syncedAt && (!latestSyncedAt || syncedAt > latestSyncedAt)) {
        latestSyncedAt = syncedAt;
      }

      if (!stateRow) {
        // Mapped but never synced (no state row yet) — connected ≠ verified.
        staleSources.push(`${CHANNEL_MANAGER_SOURCE_LABEL}:never_synced`);
      } else if ((status || mode === "muse") && status !== "success") {
        errorSources.push(`${CHANNEL_MANAGER_SOURCE_LABEL}:${status}`);
      } else if (!syncedAt) {
        staleSources.push(`${CHANNEL_MANAGER_SOURCE_LABEL}:never_synced`);
      } else {
        const ageMinutes = (checkedAt.getTime() - new Date(syncedAt).getTime()) / 60000;
        if (!Number.isFinite(ageMinutes) || ageMinutes > CHANNEX_FRESHNESS_MAX_MINUTES || (mode === "muse" && ageMinutes < -1)) {
          staleSources.push(`${CHANNEL_MANAGER_SOURCE_LABEL}:${Math.round(ageMinutes)}m_old`);
        }
      }
    }
  }

  if (activeImportCount === 0 && errorSources.length === 0) {
    return {
      ...base,
      safe: true,
      reason: null,
    };
  }

  const reason = errorSources.length > 0
    ? "calendar_sync_unverified"
    : staleSources.length > 0
      ? "calendar_sync_stale"
      : null;

  return {
    ...base,
    safe: reason === null,
    reason,
    active_import_count: activeImportCount,
    checked_sources: checkedSources,
    stale_sources: staleSources,
    error_sources: errorSources,
    latest_synced_at: latestSyncedAt,
  };
}

export function calendarFreshnessUnavailablePayload(
  propertyId: string,
  checkIn: string,
  checkOut: string,
  calendarFreshness: CalendarFreshnessResult,
) {
  const reasonCode = calendarFreshness.reason === "calendar_sync_unverified"
    ? "calendar_sync_unverified"
    : "calendar_sync_stale";

  return {
    propertyId,
    checkIn,
    checkOut,
    // The calendar could not be confirmed: unknown, not a no (Core §9).
    available: null,
    availability: "unknown",
    reasonCode,
    reason: reasonCode === "calendar_sync_unverified"
      ? "Incoming OTA calendar sync could not be verified."
      : "Incoming OTA calendar sync is stale.",
    calendar_freshness: calendarFreshness,
    agentGuidance:
      "Availability could not be confirmed. Do not say the dates are free or taken, and do not ask the guest to change dates or guest count because of it. Do not quote bookability. Call vrp_get_verified_stay_offer on the host domain after calendar sync is fresh.",
  };
}

// ── Outbound channel-mirror heartbeat (OQ-3 / ADR §6 alt 1) ─────────────────
//
// Reads the node's OUTBOUND push heartbeat (property_channex_sync_state
// outbound_* — written by the ARI push, smart-stays PR-3b). INFORMATIONAL
// ONLY, by decision (R2): the node is the source of truth, so a stale
// outbound mirror can never make the node's own dates unavailable — it only
// means the mapped external channel may lag. This reader therefore has its
// OWN reason-code namespace (channel_mirror_*) and MUST never feed the
// `available` flag or reuse any calendar_sync_* code. Labels stay
// vendor-neutral on the agent surface (same doctrine as
// CHANNEL_MANAGER_SOURCE_LABEL above).

/**
 * The daily reconciliation sweep re-pushes every connected node at 03:15
 * UTC; event pushes land within seconds-to-minutes. A healthy mirror is
 * therefore never older than a day — 26 h adds slack for a slow sweep.
 */
export const CHANNEL_MIRROR_CURRENT_MAX_HOURS = 26;

export type ChannelMirrorResult = {
  status: "current" | "stale" | "partial" | "error" | "not_connected";
  /** channel_mirror_stale | channel_mirror_partial | channel_mirror_error | channel_mirror_unverified | null */
  reason: string | null;
  last_pushed_at: string | null;
  checked_at: string;
  max_age_hours: number;
};

export async function checkChannelMirrorState(
  supabase: SupabaseClient,
  propertyId: string,
  checkedAt: Date,
): Promise<ChannelMirrorResult> {
  const base = {
    checked_at: checkedAt.toISOString(),
    max_age_hours: CHANNEL_MIRROR_CURRENT_MAX_HOURS,
    last_pushed_at: null as string | null,
  };

  const { data, error } = await supabase
    .from("property_channex_sync_state")
    .select("outbound_status, outbound_last_pushed_at")
    .eq("property_id", propertyId)
    .maybeSingle();

  if (error) {
    return { ...base, status: "error", reason: "channel_mirror_unverified" };
  }
  // No row = the node has no channel-manager connection; 'disabled' = the
  // outbound path is intentionally paused. Both are a clean not-connected.
  if (!data || data.outbound_status === "disabled") {
    return { ...base, status: "not_connected", reason: null };
  }
  const lastPushedAt = (data.outbound_last_pushed_at as string | null) ?? null;
  if (!lastPushedAt) {
    // Mapped but never pushed (fresh connection): the auto-push lands within
    // ~a minute — report as not_connected rather than inventing staleness.
    return { ...base, status: "not_connected", reason: null };
  }
  if (data.outbound_status === "error") {
    return { ...base, status: "error", reason: "channel_mirror_error", last_pushed_at: lastPushedAt };
  }
  if (data.outbound_status === "partial") {
    return { ...base, status: "partial", reason: "channel_mirror_partial", last_pushed_at: lastPushedAt };
  }
  const ageMs = checkedAt.getTime() - new Date(lastPushedAt).getTime();
  if (ageMs > CHANNEL_MIRROR_CURRENT_MAX_HOURS * 60 * 60 * 1000) {
    return { ...base, status: "stale", reason: "channel_mirror_stale", last_pushed_at: lastPushedAt };
  }
  return { ...base, status: "current", reason: null, last_pushed_at: lastPushedAt };
}
