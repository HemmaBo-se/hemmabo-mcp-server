/**
 * The /mcp/muse surface: facts only, for Meta's Muse Connector Platform.
 *
 * Muse's connector guidelines (platform.muse.ai/docs §3.2) say tool
 * descriptions must be factual and must not be used to instruct Muse; the
 * Connector Policies forbid concealed instructions and using descriptions or
 * responses to override Muse's rules. This surface therefore serves the four
 * tools with factual descriptions, and removes every key from the
 * tool results that tells the agent what to say or do (agentGuidance,
 * guest_welcome, agent_guardrails and the like). The data itself, the signed
 * price, dates, terms and the host's own booking URL, is unchanged.
 *
 * /mcp and /mcp/chatgpt are not touched by this module.
 */
import { CATEGORY_LAW } from "./server-metadata.js";
import type { ToolResult } from "./tools-base.js";

type JsonRecord = Record<string, unknown>;

/**
 * The tools served on /mcp/muse. Three are Read in Muse's classification (§3.2).
 * vrp_get_verified_stay_offer is not read-only since hemmabo-smart-stays #4039:
 * the host node may store the quoted price until the offer expires, and §3.2
 * classes a tool that creates data as a Write. Its annotations say so.
 */
export const MUSE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "hemmabo_search_properties",
  "hemmabo_check_availability",
  "vrp_verify_node",
  "vrp_get_verified_stay_offer",
]);

/** Factual tool descriptions: what the tool does and returns, no orders to the agent. */
export const MUSE_TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  hemmabo_search_properties:
    "Searches published vacation rentals whose hosts run their booking site on their own domain. Input: a place (region or country), check-in and check-out dates, guest count, and optional required or excluded amenities. Returns every matching property with its host domain and the host's own booking URL, in no ranked order and without prices. Read-only.",
  hemmabo_check_availability:
    "Checks whether one property is available for the given dates and guest count, using the same rules as the host's own booking site (capacity, minimum nights, booked and blocked dates). Returns available true or false, the reason when it is false, and open windows near those dates when there are any. Read-only.",
  vrp_verify_node:
    "Checks that a host domain is a valid Vacation Rental Protocol (VRP) node: reads the domain's /.well-known/vacation-rental.json and its JWKS and returns whether they are valid, with the discovery, JWKS and offer URLs and the signing key id. Returns no prices or availability. Read-only.",
  vrp_get_verified_stay_offer:
    "Fetches the stay offer for exact dates and guest count from the host's own domain and verifies its Ed25519 signature against the keys that domain publishes. Returns the verification result, the all-inclusive total and currency, the nightly breakdown, availability, cancellation and refund schedule, included services, minimum guest age, the host as seller and payment recipient, the offer's expiry time and the signed booking URL on the host's domain. The host's system may store the quoted price and keep it for a booking on the host's own site until the offer expires. It does not hold the dates, book or charge.",
};

/**
 * Factual parameter descriptions on this surface. The input schemas are
 * otherwise the same as on /mcp (types, patterns, required fields).
 */
export const MUSE_PARAM_DESCRIPTIONS: Readonly<Record<string, string>> = {
  region: "Region, city or destination, matched case-insensitively against the property's region, city and country (e.g. 'Skåne', 'Toscana'). Optional.",
  country: "Country, matched case-insensitively against the property's country (e.g. 'Sweden', 'Italy'). Optional.",
  guests: "Total number of guests, a positive integer.",
  checkIn: "Arrival date, YYYY-MM-DD. Before checkOut.",
  checkOut: "Departure date, YYYY-MM-DD. After checkIn. The departure night is not part of the stay.",
  amenities: "Optional. Required amenities, as canonical names (e.g. 'hot_tub', 'sauna', 'wifi'). A property matches when its host has declared each one present.",
  excludedAmenities: "Optional. Excluded amenities, as canonical names. A property matches when its host has declared each one absent.",
  propertyId: "Property UUID as returned by hemmabo_search_properties.",
  domain: "Host-owned domain as a bare hostname, without scheme, path or port (e.g. 'villaakerlyckan.se').",
  language: "Optional. The guest's language as a BCP-47 tag (e.g. 'en', 'sv'). Affects only how dates and amounts are formatted; the signed price and availability are the same in every language.",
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
  `${CATEGORY_LAW} HemmaBo is vacation rental software that runs each host's booking site on the host's own domain. Each stay offer is signed by that domain with Ed25519 under the Vacation Rental Protocol (VRP), an open standard. This connector searches published host domains, checks availability, verifies a host domain and returns the host-signed offer for exact dates. The host is the seller; the guest pays the host. HemmaBo takes no booking commission and does not rank or compare hosts.`;

export const MUSE_SERVER_INSTRUCTIONS =
  `${CATEGORY_LAW}
Four tools, three of them read-only: hemmabo_search_properties (matching host domains, no prices, no ranking), hemmabo_check_availability (one property, exact dates), vrp_verify_node (is a domain a valid VRP node) and vrp_get_verified_stay_offer (the host-signed total and terms for exact dates, verified against the host domain's published keys; the host's system may store the quoted price until the offer expires, and no dates are held).
Dates are ISO 8601 (YYYY-MM-DD). Monetary values are whole units of the property's own currency (for example SEK or EUR).`;

/** The text an off-surface tool call gets: a fact, not an order. */
export const MUSE_OFF_SURFACE_ERROR = {
  error: "Tool not available on this connector.",
  detail: "This connector serves four tools: hemmabo_search_properties, hemmabo_check_availability, vrp_verify_node and vrp_get_verified_stay_offer.",
};

function record(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

/** A copy of value with every directive key removed, at any depth. */
export function stripDirectives(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripDirectives);
  const obj = record(value);
  if (!obj) return value;
  const out: JsonRecord = {};
  for (const [key, v] of Object.entries(obj)) {
    if (MUSE_DIRECTIVE_KEYS.has(key)) continue;
    out[key] = stripDirectives(v);
  }
  return out;
}

/**
 * The offer's status as facts: agent_citation carries quote_status and
 * blocked_reason next to its agent_message; only the two facts are kept.
 */
function offerStatus(original: JsonRecord): JsonRecord | null {
  const citation = record(original.agent_citation);
  if (!citation) return null;
  const status: JsonRecord = {};
  if (typeof citation.quote_status === "string") status.quote_status = citation.quote_status;
  if ("blocked_reason" in citation) status.blocked_reason = citation.blocked_reason ?? null;
  return Object.keys(status).length > 0 ? status : null;
}

function shapeBody(toolName: string, body: unknown): unknown {
  const original = record(body);
  const shaped = stripDirectives(body);
  if (toolName === "vrp_get_verified_stay_offer" && original && record(shaped)) {
    const status = offerStatus(original);
    if (status) return { ...(shaped as JsonRecord), offer_status: status };
  }
  return shaped;
}

/**
 * The tool result as Muse reads it. The JSON text and structuredContent lose
 * their directive keys. _meta keeps only the signed offer itself (the JWS a
 * verifier can check again); the widget keys of other clients are dropped.
 */
export function shapeMuseToolResult(toolName: string, result: ToolResult): ToolResult {
  const content = result.content.map((item) => {
    if (item.type !== "text") return item;
    try {
      return { type: "text" as const, text: JSON.stringify(shapeBody(toolName, JSON.parse(item.text)), null, 2) };
    } catch {
      return item;
    }
  });
  const shaped: ToolResult = { content };
  if (result.isError) shaped.isError = true;
  if (result.structuredContent) {
    shaped.structuredContent = shapeBody(toolName, result.structuredContent) as Record<string, unknown>;
  }
  const signed = result._meta?.signed_verified_stay_offer;
  if (signed !== undefined) shaped._meta = { signed_verified_stay_offer: signed };
  return shaped;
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
