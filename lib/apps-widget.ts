import { createHash } from "node:crypto";

/**
 * Public MCP endpoint in MCP registry (server.json, smithery.yaml, llms.txt).
 * Claude connector directory validates ui.domain against THIS URL's hash —
 * not the raw Vercel deployment hostname.
 */
export const HEMMABO_CANONICAL_MCP_ENDPOINT = "https://www.hemmabo.com/mcp";

/** @deprecated Use HEMMABO_CANONICAL_MCP_ENDPOINT */
export const HEMMABO_MCP_SERVER_URL = HEMMABO_CANONICAL_MCP_ENDPOINT;

export function mcpEndpointFromBaseUrl(base: string): string {
  return `${base.replace(/\/+$/, "")}/mcp`;
}

export function chatgptWidgetOriginFromMcpEndpoint(mcpEndpointUrl: string): string {
  return mcpEndpointUrl.replace(/\/mcp\/?$/, "");
}

/**
 * Claude MCP Apps require a sha256-derived subdomain, not a plain https origin.
 * @see https://claude.com/docs/connectors/building/mcp-apps/cross-compatibility
 */
export function claudeMcpAppDomain(mcpServerUrl: string): string {
  return `${createHash("sha256").update(mcpServerUrl).digest("hex").slice(0, 32)}.claudemcpcontent.com`;
}

export const HEMMABO_CLAUDE_WIDGET_DOMAIN = claudeMcpAppDomain(HEMMABO_CANONICAL_MCP_ENDPOINT);

/** ChatGPT Apps SDK widget origin (https URL). */
export const HEMMABO_CHATGPT_WIDGET_DOMAIN = chatgptWidgetOriginFromMcpEndpoint(
  HEMMABO_CANONICAL_MCP_ENDPOINT
);

// v11 (2026-10-28): a verified offer's button uses only the server-checked
// booking URL (host's domain or www.), never the raw offer's. v10
// (2026-10-26): the booking button opens the host's page in an MCP Apps
// host (ui/open-link); a connected host caches the HTML per URI, so the bump
// makes Claude refetch it. v9 (W5c villkorssymmetrin): starred "Det lilla
// extra" + cancellation line on the compact card; What's included / Good to
// know / Terms groups in the unfolded view. URI bump = cache bust, same
// pattern as every prior widget revision.
// v12 and native v3 retire the price and booking action on refusal or expiry.
// v13 and native v4 display the normalized ISO 4217 amount.
// v14 and native v5 localize the entire German offer card.
// v15 and native v6 localize the whole offer card in all twelve languages,
// Arabic right to left.
// v16 and native v7 keep cached card data scoped to the signed property.
export const HEMMABO_WIDGET_URI = "ui://hemmabo/verified-stay-offer-v16.html";
// ChatGPT caches the HTML by resource URI. Advertise a new key for the fixed
// startup handshake, and keep the published v1 URI readable for older scans.
export const HEMMABO_NATIVE_WIDGET_URI = "ui://hemmabo/verified-stay-offer-native-v7.html";
export const HEMMABO_NATIVE_WIDGET_URIS: readonly string[] = [
  HEMMABO_NATIVE_WIDGET_URI,
  "ui://hemmabo/verified-stay-offer-native-v6.html",
  "ui://hemmabo/verified-stay-offer-native-v5.html",
  "ui://hemmabo/verified-stay-offer-native-v4.html",
  "ui://hemmabo/verified-stay-offer-native-v3.html",
  "ui://hemmabo/verified-stay-offer-native-v2.html",
  "ui://hemmabo/verified-stay-offer-native-v1.html",
];
export const HEMMABO_PREVIOUS_WIDGET_URI = "ui://hemmabo/verified-stay-offer-v15.html";
export const HEMMABO_V9_WIDGET_URI = "ui://hemmabo/verified-stay-offer-v9.html";
export const HEMMABO_V8_WIDGET_URI = "ui://hemmabo/verified-stay-offer-v8.html";
export const HEMMABO_V7_WIDGET_URI = "ui://hemmabo/verified-stay-offer-v7.html";
export const HEMMABO_V6_WIDGET_URI = "ui://hemmabo/verified-stay-offer-v6.html";
export const HEMMABO_V5_WIDGET_URI = "ui://hemmabo/verified-stay-offer-v5.html";
export const HEMMABO_V4_WIDGET_URI = "ui://hemmabo/verified-stay-offer-v4.html";
export const HEMMABO_V3_WIDGET_URI = "ui://hemmabo/verified-stay-offer-v3.html";
export const HEMMABO_V2_WIDGET_URI = "ui://hemmabo/verified-stay-offer-v2.html";
export const HEMMABO_V1_WIDGET_URI = "ui://hemmabo/verified-stay-offer-v1.html";
export const HEMMABO_LEGACY_WIDGET_URI = "ui://hemmabo/property-card";
export const HEMMABO_WIDGET_MIME_TYPE = "text/html;profile=mcp-app";

// Every URI this server has EVER published as a widget template. A ChatGPT
// app approval freezes the tool metadata — including the template URI — at
// submission time, so every historical URI must stay readable forever:
// dropping one turns the published app's card into "Failed to fetch
// template" for real users (observed live 2026-07-25 when v4–v7 were
// missing). resources/list advertises only the current URI; resources/read
// honors them all with the current HTML.
export const HEMMABO_ALL_WIDGET_URIS: readonly string[] = [
  HEMMABO_WIDGET_URI,
  ...HEMMABO_NATIVE_WIDGET_URIS,
  HEMMABO_PREVIOUS_WIDGET_URI,
  "ui://hemmabo/verified-stay-offer-v14.html",
  "ui://hemmabo/verified-stay-offer-v13.html",
  "ui://hemmabo/verified-stay-offer-v12.html",
  "ui://hemmabo/verified-stay-offer-v11.html",
  "ui://hemmabo/verified-stay-offer-v10.html",
  HEMMABO_V9_WIDGET_URI,
  HEMMABO_V8_WIDGET_URI,
  HEMMABO_V7_WIDGET_URI,
  HEMMABO_V6_WIDGET_URI,
  HEMMABO_V5_WIDGET_URI,
  HEMMABO_V4_WIDGET_URI,
  HEMMABO_V3_WIDGET_URI,
  HEMMABO_V2_WIDGET_URI,
  HEMMABO_V1_WIDGET_URI,
  HEMMABO_LEGACY_WIDGET_URI,
];

const HEMMABO_IMAGE_STORAGE_ORIGIN = "https://vfalgymbhyfqsyxkvpqg.supabase.co";

// Widget CSP: exact hosts only. OpenAI's review held the render tool on
// 2026-10-11 with "a CSP is either missing or too broad" (wildcards). The card
// makes no fetch of its own, and its photos come from HemmaBo's image storage,
// which holds every HemmaBo node's photos. No node domain is listed, so every
// VRP node is treated the same; booking links open without a redirect allowlist.
const WIDGET_CONNECT_DOMAINS = ["https://www.hemmabo.com", "https://hemmabo.com"];
const WIDGET_RESOURCE_DOMAINS = [HEMMABO_IMAGE_STORAGE_ORIGIN, "https://www.hemmabo.com"];

const WIDGET_DESCRIPTION =
  "Renders a verified HemmaBo stay offer from MCP tool results with host-domain trust, live availability, final price, and the signed direct host-domain booking URL.";

// ADR 0020: on /mcp/chatgpt the stay-offer result gives the model this one
// line, and the widget resource describes itself with the same words, so the
// model hears one voice: the widget presents the offer, the model does not.
export const CHATGPT_WIDGET_MODEL_LINE =
  "HemmaBo’s widget shows the host’s photos, signed total and booking button only for a current bookable offer. Otherwise it shows why a current offer is unavailable. For a bookable offer, start your reply with guest_message: it states, in the guest’s language, that the stay is available and the same signed total as the widget. Add at most one sentence of your own. Do not repeat other details, do not mention when the offer expires, and do not add images or a card of your own. Never say that a booking has been made or that the home is held for the guest: the guest books on the host’s own page.";

// ChatGPT expects the same HTTPS origin in the standard field and its
// compatibility alias. Claude uses its default sandbox when ui.domain is absent.
export function buildWidgetResourceMeta(
  mcpEndpointUrl: string,
  widgetDescription: string = WIDGET_DESCRIPTION,
  options: { chatgptSurface?: boolean } = {}
) {
  const widgetOrigin = chatgptWidgetOriginFromMcpEndpoint(mcpEndpointUrl);

  return {
    "openai/widgetDescription": widgetDescription,
    "openai/widgetPrefersBorder": true,
    "openai/widgetDomain": widgetOrigin,
    "openai/widgetCSP": {
      connect_domains: [...WIDGET_CONNECT_DOMAINS],
      resource_domains: [...WIDGET_RESOURCE_DOMAINS],
      redirect_domains: [] as string[],
    },
    ui: {
      prefersBorder: true,
      ...(options.chatgptSurface ? { domain: widgetOrigin } : {}),
      csp: {
        connectDomains: [...WIDGET_CONNECT_DOMAINS],
        resourceDomains: [...WIDGET_RESOURCE_DOMAINS],
      },
    },
  };
}

export const HEMMABO_WIDGET_RESOURCE_META = buildWidgetResourceMeta(HEMMABO_CANONICAL_MCP_ENDPOINT);

export function buildWidgetResource(mcpEndpointUrl: string) {
  return {
    uri: HEMMABO_WIDGET_URI,
    name: "HemmaBo verified stay offer widget",
    description:
      "ChatGPT Apps SDK widget that renders a host-domain verified stay offer with live availability, final price, and the signed direct host-domain booking URL.",
    mimeType: HEMMABO_WIDGET_MIME_TYPE,
    _meta: buildWidgetResourceMeta(mcpEndpointUrl),
  };
}

export const HEMMABO_WIDGET_TOOL_META = {
  ui: {
    resourceUri: HEMMABO_WIDGET_URI,
  },
  "ui/resourceUri": HEMMABO_WIDGET_URI,
  "openai/outputTemplate": HEMMABO_WIDGET_URI,
  "openai/toolInvocation/invoking": "Verifying the host-domain stay offer...",
  "openai/toolInvocation/invoked": "Stay offer check complete.",
} as const;

export function buildNativeWidgetResource(mcpEndpointUrl: string) {
  return {
    uri: HEMMABO_NATIVE_WIDGET_URI,
    name: "HemmaBo verified stay offer widget (ChatGPT native)",
    description:
      "ChatGPT Apps SDK widget that renders a host-domain verified stay offer with live availability, final price, and the signed direct host-domain booking URL, styled to ChatGPT's system look per the Apps design guidelines.",
    mimeType: HEMMABO_WIDGET_MIME_TYPE,
    _meta: buildWidgetResourceMeta(mcpEndpointUrl, CHATGPT_WIDGET_MODEL_LINE, { chatgptSurface: true }),
  };
}

export const HEMMABO_NATIVE_WIDGET_TOOL_META = {
  ...HEMMABO_WIDGET_TOOL_META,
  ui: {
    resourceUri: HEMMABO_NATIVE_WIDGET_URI,
  },
  "ui/resourceUri": HEMMABO_NATIVE_WIDGET_URI,
  "openai/outputTemplate": HEMMABO_NATIVE_WIDGET_URI,
} as const;
