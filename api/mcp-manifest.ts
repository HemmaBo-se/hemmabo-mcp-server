import type { VercelRequest, VercelResponse } from "./_types.js";
import { ANON_TOOLS } from "./mcp.js";
import { baseUrl } from "../lib/base-url.js";
import { readPackageJson } from "../lib/read-package-json.js";
import { MCP_LATEST_PROTOCOL_VERSION } from "../lib/mcp-transport.js";
import { SERVER_DESCRIPTION, SERVER_ICON_URL, SERVER_TITLE } from "../lib/server-metadata.js";
import { TOOL_NAMES } from "../lib/tool-definitions.js";

const pkg = readPackageJson();

/**
 * Resolve a tool's authentication requirement from the runtime allowlist.
 * Single source of truth: ANON_TOOLS in api/mcp.ts. If a tool is added or
 * removed there, this value flips automatically — clients (Glama, Smithery,
 * ChatGPT directory) can render an accurate "no key required" badge.
 */
function authForTool(name: string): "none" | "bearer" {
  return ANON_TOOLS.has(name) ? "none" : "bearer";
}

/**
 * Short registry-style summaries of each tool, used only in the discovery
 * manifest. Long-form descriptions live with the canonical TOOL_SPECS in
 * lib/tool-definitions.ts — the singleton drift-guard test ensures both
 * stay aligned with the canonical tool surface.
 */
const MANIFEST_SUMMARIES: Record<string, string> = {
  "hemmabo_search_properties":
    "Search available vacation rental properties by region, country, guest count and dates. Search finds available homes. Request a verified stay offer for the host's total price and direct booking link.",
  "hemmabo_check_availability":
    "Check whether a specific property is available for given dates. If blocked, returns the host node's own next available window so agents can keep the guest moving.",
  "hemmabo_check_host_readiness":
    "Read-only fit check for vacation-rental hosts asking how to create their own booking website or booking engine with HemmaBo.",
  "hemmabo_get_host_onboarding_link":
    "Return a safe HemmaBo onboarding handoff URL for a host. Does not create an account, buy a domain, configure Stripe, or store host data.",
  "vrp_verify_node":
    "Verify that a host domain exposes VRP v0.1 discovery and an Ed25519 JWKS for signed stay offers.",
  "vrp_get_verified_stay_offer":
    "Fetch, verify, and render a fresh host-domain signed VRP stay offer widget with live availability, exact price, citation permission and direct booking URL. The host's system may store the quoted price until the offer expires; no dates are reserved and no booking is made.",
};

/**
 * /.well-known/mcp.json — MCP discovery manifest
 *
 * AI agents and crawlers (Anthropic, OpenAI, Glama, Smithery) read this
 * to discover the server's endpoint, capabilities, and tools.
 * Spec: https://spec.modelcontextprotocol.io/specification/
 *
 * Single source of truth — the static .well-known/mcp.json file was removed
 * (see fix/mcp-manifest-single-sot). All discovery fields live here.
 * `version` is read dynamically from package.json so it cannot drift.
 */
export default function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "public, max-age=3600");
  const base = baseUrl(req);
  res.json({
    schema_version: "1.1",
    protocol: "mcp",
    // The newest MCP protocol version the endpoint speaks (ADR 0021); older
    // clients are answered in their own version at initialize.
    protocol_version: MCP_LATEST_PROTOCOL_VERSION,
    // Canonical display name — must stay character-identical with server.json
    // `title` (official MCP registry) and oauth-protected-resource
    // `resource_name`. CEO decision 2026-08-18: one outward name everywhere.
    name: SERVER_TITLE,
    version: pkg.version,
    // The runtime description, byte for byte (category law, CEO lock 2026-09-28).
    description: SERVER_DESCRIPTION,
    mcp_endpoint: `${base}/mcp`,
    transport: ["streamable-http"],
    authentication: {
      type: "oauth2",
      // No `flows` block. The client_credentials flow used to be advertised
      // here (tokenUrl + scopes); Anthropic's connector client never uses that
      // grant and its documentation lists it as unsupported on a connector
      // authorization server. Discovery of the token and authorization
      // endpoints is the RFC 8414 document's job
      // (/.well-known/oauth-authorization-server). /oauth/token itself is
      // unchanged and still serves operator-provisioned clients.
      registration: {
        endpoint: `${base}/oauth/register`,
        description:
          "Register an OAuth client to obtain client_id and client_secret.",
      },
    },
    homepage: "https://www.hemmabo.com",
    icon: SERVER_ICON_URL,
    // ── ChatGPT Apps directory fields ─────────────────────────────
    // HemmaBo is an enskild näringsverksamhet (sole proprietorship), NOT an AB.
    // "HemmaBo AB" named a legal entity that does not exist, and it was the only
    // surface claiming it: /terms §12, the site JSON-LD and agent-card.json all
    // say "HemmaBo". support@hemmabo.com is not a mailbox we use either — the
    // contact address is info@hemmabo.se, as stated in /terms §12.
    developer: {
      name: "HemmaBo",
      url: "https://www.hemmabo.com",
      email: "info@hemmabo.se",
    },
    privacy_policy_url: "https://www.hemmabo.com/privacy",
    // www, matching privacy_policy_url above. The apex form resolves (308 -> www,
    // by design on the platform domain) but handing a reviewer a redirecting URL
    // when the sibling field is already canonical is needless inconsistency.
    terms_of_service_url: "https://www.hemmabo.com/terms",
    categories: ["travel", "lodging"],
    // CEO order 2026-10-01: the connector has no booking or payment tool. It
    // finds a host domain, verifies a signed offer against that domain and
    // hands back the host's booking URL; the guest books and pays the host
    // there. So handles_payments is false, payment_provider is gone, and the
    // checkout-time guest-contact item is gone from data_collected.
    safety_disclosures: {
      handles_payments: false,
      data_collected: [
        "Search parameters such as region, dates, guest count, and host-domain VRP verification inputs",
      ],
      // Bookings live in HemmaBo's Supabase project, not in a project per host.
      // The wording is the privacy policy's own: hemmabo.com/privacy (section
      // 2 heading and Art. 28 line, section 11 card-data line) and
      // hemmabo.com/data-and-privacy ("Booking data is stored in Supabase").
      // The host is controller of guest data, HemmaBo is processor, Supabase
      // is a sub-processor (privacy policy section 6).
      data_sharing:
        "HemmaBo never stores card data, ID documents, or biometric data. The host is data controller for guest data — HemmaBo is processor. HemmaBo processes guest data on behalf of the host under Art. 28 GDPR. Bookings, guest details and calendar data are stored in Supabase.",
      external_redirects:
        "Booking and payment happen on the host's own official website, at the host-domain VRP direct booking URL. The agent never books, pays, cancels or changes a booking.",
      content_safety: "No user-generated content. Property listings are curated by verified hosts.",
    },
    // No hemmabo_role: its value is on the category-law REMOVED list
    // (CEO lock 2026-09-28).
    // No trust.payment: the connector moves no money (CEO decision
    // 2026-10-01), and the www mirror /.well-known/mcp (smart-stays
    // api/mcp-json.js) carries no payment field either, so both platform
    // manifests say the same thing.
    trust: {
      commission: "0%",
      data_ownership: "host",
      booking_lifecycle_owner: "host node",
      payment_facts_owner: "Stripe",
      vrp: "host-domain signed verified stay offers",
    },
    sample_prompts: [
      "I host a vacation rental and want my own booking website with direct payments. Is HemmaBo a fit?",
      "Create a safe HemmaBo onboarding link for my villa in Sweden",
      "Find a pet-friendly villa in Sweden for 6 guests in July",
      "Verify villaakerlyckan.se as a Vacation Rental Protocol node",
      "Get the official signed stay offer from villaakerlyckan.se for my dates",
      "Check availability for a host-owned villa in Sweden on my dates and its direct host-domain booking link",
    ],
    registry: {
      glama: "https://glama.ai/mcp/servers/HemmaBo-se/hemmabo-mcp-server",
      smithery: "https://smithery.ai/servers/info-00wt/hemmabo-mcp-server",
      npm: "https://www.npmjs.com/package/hemmabo-mcp-server",
    },
    tools: TOOL_NAMES.map((toolName) => ({
      name: toolName,
      auth: authForTool(toolName),
      description: MANIFEST_SUMMARIES[toolName],
    })),
  });
}
