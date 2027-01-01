/**
 * Muse discovery and calendar reads. No account-specific tools, prices,
 * holds or checkout. Other MCP clients retain their own tools and widgets.
 */
import { hostDomain } from "./muse-calendar.js";
import type { ToolResult } from "./tools-base.js";

type JsonRecord = Record<string, unknown>;

export const MUSE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "hemmabo_search_properties",
  "hemmabo_check_availability",
]);

export const MUSE_TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  hemmabo_search_properties:
    "Searches published vacation rentals by dates, guest count, optional location and host-declared amenities. Lists matches alphabetically with each home's website and the minimum age for the person booking, when known. No prices or ranking.",
  hemmabo_check_availability:
    "Checks a published home's calendar for specific dates and an optional guest count. Reports the minimum age for the person booking when known. Returns availability, reasons for a mismatch, or an error when the calendar cannot be verified. No dates are held.",
};

/**
 * Factual parameter descriptions on this surface. The input schemas are
 * otherwise the same as on /mcp (types, patterns, required fields).
 */
export const MUSE_PARAM_DESCRIPTIONS: Readonly<Record<string, string>> = {
  region: "Region, city or destination, matched case-insensitively against the property's region, city and country (e.g. 'Skåne', 'Toscana'). Optional.",
  country: "Country, matched case-insensitively against the property's country (e.g. 'Sweden', 'Italy'). Optional.",
  guests: "Total number of guests, a positive integer.",
  checkIn: "Arrival date, YYYY-MM-DD. Today (UTC) or later, before checkOut.",
  checkOut: "Departure date, YYYY-MM-DD. After checkIn. The departure night is not part of the stay.",
  amenities: "Optional. Required amenities, as canonical names (e.g. 'hot_tub', 'sauna', 'wifi'). A property matches when its host has declared each one present.",
  excludedAmenities: "Optional. Excluded amenities, as canonical names. A property matches when its host has declared each one absent.",
  propertyId: "Property UUID as returned by hemmabo_search_properties.",
};

/**
 * Keys that carry instructions to an agent rather than facts. They are removed
 * wherever they appear in a result on this surface.
 */
export const MUSE_DIRECTIVE_KEYS: ReadonlySet<string> = new Set([
  "agentGuidance",
  "signalsGuidance",
  "agent_guardrails",
  "guest_welcome",
  "agent_citation",
  "agent_next_step",
  "agent_instruction",
  "widget_media",
]);

export const MUSE_SERVER_DESCRIPTION =
  "HemmaBo is vacation rental software. This connector finds published homes, checks availability and returns links to hosts' websites. Each home may have a minimum age for the person booking.";

export const MUSE_SERVER_INSTRUCTIONS =
  "Two read-only tools. hemmabo_search_properties matches homes by dates, location, guest count and amenities. hemmabo_check_availability checks dates for one property. Dates use YYYY-MM-DD. Availability is a point-in-time check. The minimum_guest_age field gives the minimum age in years for the person booking. Null means unknown. Neither tool verifies age or identity.";

export const MUSE_OFF_SURFACE_ERROR = {
  error: "Tool not available on this connector.",
  detail: "Only property search and calendar checks are available.",
};

function record(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

// Allow only the facts used by discovery. A new field on the shared server
// (including a nested alternative or a widget) cannot appear here by default.
function facts(row: JsonRecord): JsonRecord {
  const out: JsonRecord = {};
  for (const key of ["propertyId", "name", "city", "region", "country", "propertyType",
    "checkIn", "checkOut", "reasonCode", "reason"]) {
    if (typeof row[key] === "string") out[key] = row[key];
  }
  for (const key of ["nights", "guests", "maxGuests", "minNights", "minimumNights",
    "maximumNights", "approximateDistanceKm"]) {
    if (Number.isFinite(row[key])) out[key] = row[key];
  }
  if (typeof row.available === "boolean") out.available = row.available;
  const domain = hostDomain(row.domain);
  if (domain) {
    out.domain = domain;
    out.host_url = "https://" + domain;
  }
  // Match the host onboarding range. A missing limit is unknown, even when
  // the calendar is open. The subject is fixed, never copied from guest data.
  if ("minimum_guest_age" in row && (domain || out.propertyId)) {
    const age = row.minimum_guest_age;
    out.minimum_guest_age = typeof age === "number" && Number.isInteger(age) && age >= 16 && age <= 99 ? age : null;
    if (out.minimum_guest_age !== null) out.minimum_guest_age_applies_to = "person_booking";
  }
  return out;
}

function publicResult(body: JsonRecord): JsonRecord {
  if ("error" in body) {
    // Errors can include raw invalid input. Only fixed messages cross the boundary.
    const safe = ["Property not found", "Expected real calendar dates in YYYY-MM-DD format.",
      "Arrival date is in the past (UTC).", "Property search is temporarily unavailable. Try again shortly."];
    return { error: safe.includes(String(body.error)) ? body.error : "Unable to verify this request. Check the search criteria and dates." };
  }
  const out = facts(body);
  for (const key of ["properties", "unavailableMatches"]) {
    if (Array.isArray(body[key])) {
      out[key] = body[key].map(record).filter((row): row is JsonRecord => !!row && !!hostDomain(row.domain)).map(facts);
    }
  }
  return out;
}

/** One source for text and structuredContent. No other content or metadata. */
export function shapeMuseToolResult(toolName: string, result: ToolResult): ToolResult {
  if (!MUSE_TOOL_NAMES.has(toolName)) return {
    content: [{ type: "text", text: JSON.stringify(MUSE_OFF_SURFACE_ERROR) }], isError: true,
  };
  let body: JsonRecord | null;
  try {
    body = record(JSON.parse(result.content[0]?.text ?? ""));
  } catch {
    body = null;
  }
  const payload = body ? publicResult(body) : { error: "Invalid discovery result." };
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    ...(result.isError || "error" in payload ? { isError: true } : {}),
  };
}

function museInputSchema(schema: unknown): unknown {
  const obj = record(schema);
  const props = record(obj?.properties);
  if (!obj || !props) return schema;
  const out: JsonRecord = {};
  for (const [name, field] of Object.entries(props)) {
    const f = record(field);
    const desc = MUSE_PARAM_DESCRIPTIONS[name];
    out[name] = f && desc ? { ...f, description: desc } : field;
  }
  return { ...obj, properties: out };
}

type WireTool = {
  name: string;
  title: string;
  description: string;
  inputSchema: unknown;
  annotations: unknown;
};

/**
 * The tool as listed on this surface: the factual description, the same input
 * schema and annotations (as on /mcp), no output schema (the
 * results are shaped here) and no widget _meta.
 */
export function museToolDefinition(tool: WireTool): WireTool {
  return {
    name: tool.name,
    title: tool.title,
    description: MUSE_TOOL_DESCRIPTIONS[tool.name] ?? tool.description,
    inputSchema: museInputSchema(tool.inputSchema),
    annotations: tool.annotations,
  };
}
