/**
 * The two private, read-only host tools. Served only by the private entry
 * point (lib/host-private/server.ts), never by /mcp, /mcp/chatgpt or
 * /mcp/muse, and never listed in a public catalog.
 *
 *   hemmabo_list_host_knocks  what was asked for the host's property, and why
 *                             it could not be booked then (history, B's list_knocks)
 *   hemmabo_check_host_stay   what the host's current rules give for a stay now,
 *                             and one extra night only when the host asks (B's check_stay)
 *
 * Neither tool books, holds, signs, stores an offer or writes a request row.
 * Every price is B's; this module only checks and words it.
 */
import {
  daysBetween,
  HOST_ERROR_CODES,
  HostServiceError,
  isIsoDate,
  LIST_KNOCKS_MAX_DAYS,
  type HostContext,
  type HostErrorCode,
  type HostProperty,
  type HostStayService,
} from "./contract.js";
import {
  fill,
  formatAmount,
  formatInstant,
  formatStayDate,
  HOST_STRINGS,
  plural,
  resolveHostLanguage,
  type HostStrings,
} from "./i18n.js";
import { shapeCheckStay, shapeListKnocks, type ShapedStay } from "./shape.js";

export const HOST_PRIVATE_TOOL_NAMES = ["hemmabo_list_host_knocks", "hemmabo_check_host_stay"] as const;
export type HostPrivateToolName = (typeof HOST_PRIVATE_TOOL_NAMES)[number];

const DATE_PATTERN = "^\\d{4}-\\d{2}-\\d{2}$";
const MAX_GUESTS = 100;

const propertyIdParam = {
  type: "string",
  minLength: 1,
  maxLength: 100,
  description:
    "Optional. The property's id as offered by this tool when it asked which property is meant. Leave out when the host has one property; when the host has several and has not said which, leave it out and the tool asks.",
};
const languageParam = {
  type: "string",
  maxLength: 35,
  description:
    "Optional. The host's language as a BCP-47 tag (e.g. 'sv', 'en', 'fr', 'es', 'pl', 'ar'). Changes only the words and the date and number format of the summary; never the property's dates, time zone or currency.",
};

export const HOST_PRIVATE_TOOLS = [
  {
    name: "hemmabo_list_host_knocks",
    title: "Requests for my property",
    description:
      "Private host tool. Lists the stay questions recorded for the signed-in host's own property with arrival in a date range, and the recorded reason each one could not be booked at that time. This is history: what the system knew then, not what can be booked now. A recorded request may be automated and shows neither that a person tried to book nor lost income. Read-only. Dates are YYYY-MM-DD with the year the host gave; when the host has not given a year or an exact date, ask the host and do not guess. The range is at most 31 days.",
    inputSchema: {
      type: "object",
      properties: {
        propertyId: propertyIdParam,
        from: { type: "string", pattern: DATE_PATTERN, description: "First arrival date, YYYY-MM-DD, included." },
        to: { type: "string", pattern: DATE_PATTERN, description: "End of the arrival range, YYYY-MM-DD, not included. At most 31 days after from." },
        language: languageParam,
      },
      required: ["from", "to"],
      additionalProperties: false,
    },
    annotations: { title: "Requests for my property", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "hemmabo_check_host_stay",
    title: "Check a stay with my current rules",
    description:
      "Private host tool. Checks one stay for the signed-in host's own property with the host's current rules and prices, now: whether it can be booked, why not, and the all-inclusive total for the whole stay when it can. Set tryOneExtraNight to true only when the host has explicitly asked about one extra night; it then also checks the same arrival with departure one day later. Never add a night on your own. Read-only: nothing is booked, held, signed or stored. Dates are YYYY-MM-DD with the year the host gave; when the year, the dates or the number of guests are missing or unclear, ask the host and do not guess. Show a booking link only when the result carries one.",
    inputSchema: {
      type: "object",
      properties: {
        propertyId: propertyIdParam,
        checkIn: { type: "string", pattern: DATE_PATTERN, description: "Arrival date, YYYY-MM-DD." },
        checkOut: { type: "string", pattern: DATE_PATTERN, description: "Departure date, YYYY-MM-DD, after checkIn." },
        guests: { type: "integer", minimum: 1, maximum: MAX_GUESTS, description: "Number of guests the question was for." },
        tryOneExtraNight: {
          type: "boolean",
          description: "true only when the host explicitly asked about one extra night. Default false.",
        },
        language: languageParam,
      },
      required: ["checkIn", "checkOut", "guests"],
      additionalProperties: false,
    },
    annotations: { title: "Check a stay with my current rules", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
] as const;

export type HostToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
};

const ALLOWED_ARGS: Record<HostPrivateToolName, ReadonlySet<string>> = {
  hemmabo_list_host_knocks: new Set(["propertyId", "from", "to", "language"]),
  hemmabo_check_host_stay: new Set(["propertyId", "checkIn", "checkOut", "guests", "tryOneExtraNight", "language"]),
};

export function isHostPrivateToolName(name: unknown): name is HostPrivateToolName {
  return typeof name === "string" && (HOST_PRIVATE_TOOL_NAMES as readonly string[]).includes(name);
}

function errorResult(t: HostStrings, code: HostErrorCode | "pilot_off"): HostToolResult {
  const text =
    code === "access_denied" ? t.accessDenied
    : code === "invalid_input" ? t.invalidInput
    : code === "pilot_off" ? t.pilotOff
    : t.unavailable;
  return { content: [{ type: "text", text }], structuredContent: { status: "error", error: code }, isError: true };
}

export function pilotOffResult(language?: unknown): HostToolResult {
  return errorResult(HOST_STRINGS[resolveHostLanguage(language).lang], "pilot_off");
}

function clarify(text: string, missing: string[], options?: { propertyId: string; name: string }[]): HostToolResult {
  return {
    content: [{ type: "text", text }],
    structuredContent: { status: "needs_clarification", missing, ...(options ? { options } : {}) },
  };
}

type PropertyPick = { ok: true; property: HostProperty } | { ok: false; result: HostToolResult };

function pickProperty(host: HostContext, raw: unknown, t: HostStrings): PropertyPick {
  if (raw !== undefined) {
    const p = typeof raw === "string" ? host.properties.find((x) => x.property_id === raw) : undefined;
    // Same answer for "not yours" and "does not exist".
    return p ? { ok: true, property: p } : { ok: false, result: errorResult(t, "access_denied") };
  }
  if (host.properties.length === 1) return { ok: true, property: host.properties[0]! };
  if (host.properties.length === 0) return { ok: false, result: errorResult(t, "access_denied") };
  const options = host.properties.map((p) => ({ propertyId: p.property_id, name: p.name }));
  const list = options.map((o) => `«${o.name}»`).join(", ");
  return { ok: false, result: clarify(fill(t.askProperty, { list }), ["propertyId"], options) };
}

function stayLine(locale: string, t: HostStrings, s: { check_in: string; check_out: string; nights: number; guests: number }): string {
  return `${formatStayDate(locale, s.check_in)} – ${formatStayDate(locale, s.check_out)}, ${plural(locale, t.nights, s.nights)}, ${plural(locale, t.guests, s.guests)}`;
}

/** when: "then" reads the recorded history (past tense); "now" reads today's check (present tense). */
function reasonText(locale: string, t: HostStrings, code: ShapedStay["outcome_code"], minRequired: number | null, when: "then" | "now"): string {
  const words = when === "then" ? t.reason : t.reasonNow;
  if (code === "min_nights") {
    return minRequired !== null ? fill(words.min_nights_n, { n: plural(locale, t.nights, minRequired) }) : words.min_nights;
  }
  return words[code];
}

function stayNowText(locale: string, t: HostStrings, s: ShapedStay): string {
  const parts = [`${stayLine(locale, t, s)}: ${reasonText(locale, t, s.outcome_code, s.min_nights_required, "now")}`];
  if (s.total !== null && s.currency !== null) {
    parts.push(fill(t.total, { amount: formatAmount(locale, s.total, s.currency) }));
    parts.push(t.noGuarantee);
  }
  // The host's check never carries a booking link (lib/host-private/shape.ts).
  parts.push(t.noLink);
  return parts.join("; ") + ".";
}

/** The structured stay a model sees: contract fields, plus the two facts C adds. */
function publicStay(s: ShapedStay): Record<string, unknown> {
  return { ...s };
}

async function listKnocks(host: HostContext, args: Record<string, unknown>, service: HostStayService, t: HostStrings, locale: string): Promise<HostToolResult> {
  const pick = pickProperty(host, args.propertyId, t);
  if (!pick.ok) return pick.result;
  const { from, to } = args;
  if (!isIsoDate(from) || !isIsoDate(to)) return clarify(t.askDates, ["from", "to"].filter((k) => !isIsoDate(args[k])));
  const days = daysBetween(from, to);
  if (days < 1) return clarify(t.askDates, ["from", "to"]);
  if (days > LIST_KNOCKS_MAX_DAYS) {
    return { ...clarify(t.rangeTooLong, ["from", "to"]), structuredContent: { status: "needs_clarification", missing: ["from", "to"], reason: "range_too_long", max_days: LIST_KNOCKS_MAX_DAYS } };
  }
  const raw = await service.listKnocks(host, { property_id: pick.property.property_id, from, to });
  const history = shapeListKnocks(raw, from, to);

  const fromText = formatStayDate(locale, from);
  const lastText = formatStayDate(locale, new Date(Date.parse(`${to}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10));
  const lines: string[] = [];
  if (history.items.length === 0 && history.complete) {
    lines.push(fill(t.knocksNone, { from: fromText, to: lastText }));
  } else if (history.items.length === 0) {
    lines.push(t.knocksIncomplete);
  } else {
    lines.push(
      fill(t.knocksHeader, {
        count: plural(locale, t.requests, history.items.length),
        from: fromText,
        to: lastText,
      }),
    );
    for (const k of history.items) {
      const nights = daysBetween(k.check_in, k.check_out);
      lines.push(
        `• ${stayLine(locale, t, { ...k, nights })}: ${reasonText(locale, t, k.outcome_code, k.min_nights_required, "then")}. ${fill(t.then, { when: formatInstant(locale, k.observed_at) })}`,
      );
    }
    if (!history.complete) lines.push(t.truncated);
    lines.push(t.automated);
  }
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: {
      status: "ok",
      kind: "history",
      property: { propertyId: pick.property.property_id, name: pick.property.name },
      range: { from, to_exclusive: to },
      ...history,
    },
  };
}

async function checkStay(host: HostContext, args: Record<string, unknown>, service: HostStayService, t: HostStrings, locale: string, now: Date): Promise<HostToolResult> {
  const pick = pickProperty(host, args.propertyId, t);
  if (!pick.ok) return pick.result;
  const { checkIn, checkOut, guests } = args;
  const missingDates = ["checkIn", "checkOut"].filter((k) => !isIsoDate(args[k]));
  if (missingDates.length > 0) return clarify(t.askDates, missingDates);
  if (daysBetween(checkIn as string, checkOut as string) < 1) return clarify(t.askDates, ["checkIn", "checkOut"]);
  if (guests === undefined) return clarify(t.askGuests, ["guests"]);
  if (!Number.isInteger(guests) || (guests as number) < 1 || (guests as number) > MAX_GUESTS) return errorResult(t, "invalid_input");
  if (args.tryOneExtraNight !== undefined && typeof args.tryOneExtraNight !== "boolean") return errorResult(t, "invalid_input");
  const tryExtra = args.tryOneExtraNight === true;

  const asked = { check_in: checkIn as string, check_out: checkOut as string, guests: guests as number, try_one_extra_night: tryExtra };
  const raw = await service.checkStay(host, { property_id: pick.property.property_id, ...asked });
  const shaped = shapeCheckStay(raw, asked, pick.property, now);

  const lines = [`${t.now}: ${stayNowText(locale, t, shaped.requested)}`];
  if (shaped.alternative_status === "checked" && shaped.alternative) {
    lines.push(`${fill(t.extra, { out: formatStayDate(locale, shaped.alternative.check_out) })}: ${stayNowText(locale, t, shaped.alternative)}`);
  } else if (shaped.alternative_status === "unavailable_to_check") {
    lines.push(t.extraNotChecked);
  } else if (shaped.alternative_status === "not_applicable") {
    lines.push(t.extraNotApplicable);
  }
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: {
      status: "ok",
      kind: "current_check",
      checked_at: now.toISOString(),
      property: { propertyId: pick.property.property_id, name: pick.property.name },
      version: shaped.version,
      requested: publicStay(shaped.requested),
      alternative: shaped.alternative ? publicStay(shaped.alternative) : null,
      alternative_status: shaped.alternative_status,
    },
  };
}

/**
 * The agreed code from B's error. B's adapter may throw its own class with the
 * same name and code, so the check reads those two, not the class. Anything
 * else is temporarily_unavailable, and no message is kept.
 */
export function serviceErrorCode(err: unknown): HostErrorCode {
  if (err instanceof HostServiceError) return err.code;
  const e = err as { name?: unknown; code?: unknown } | null;
  if (e && e.name === "HostServiceError" && (HOST_ERROR_CODES as readonly unknown[]).includes(e.code)) return e.code as HostErrorCode;
  return "temporarily_unavailable";
}

/**
 * Runs one private host tool for a verified host. Never throws: B's errors
 * become one of the three agreed codes, anything else becomes
 * temporarily_unavailable, and no message from B or a stack reaches the result.
 */
export async function runHostTool(
  name: unknown,
  rawArgs: unknown,
  host: HostContext,
  service: HostStayService,
  now: Date = new Date(),
): Promise<HostToolResult> {
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
  const { lang, locale } = resolveHostLanguage(args.language);
  const t = HOST_STRINGS[lang];
  if (!isHostPrivateToolName(name)) return errorResult(t, "invalid_input");
  // No identity, key, URL or anything else may ride along in the arguments.
  for (const key of Object.keys(args)) if (!ALLOWED_ARGS[name].has(key)) return errorResult(t, "invalid_input");
  try {
    return name === "hemmabo_list_host_knocks"
      ? await listKnocks(host, args, service, t, locale)
      : await checkStay(host, args, service, t, locale, now);
  } catch (err) {
    return errorResult(t, serviceErrorCode(err));
  }
}
