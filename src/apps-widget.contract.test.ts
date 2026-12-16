import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { RESOURCES, TOOLS, readResource } from "../api/mcp.js";
import {
  HEMMABO_ALL_WIDGET_URIS,
  HEMMABO_CANONICAL_MCP_ENDPOINT,
  HEMMABO_CHATGPT_WIDGET_DOMAIN,
  HEMMABO_CLAUDE_WIDGET_DOMAIN,
  HEMMABO_LEGACY_WIDGET_URI,
  HEMMABO_WIDGET_MIME_TYPE,
  HEMMABO_WIDGET_URI,
  HEMMABO_NATIVE_WIDGET_URI,
  CHATGPT_WIDGET_MODEL_LINE,
  buildNativeWidgetResource,
  claudeMcpAppDomain,
} from "../lib/apps-widget.js";
import { executeTool } from "../lib/tools.js";

const VILLA_AKERLYCKAN_SUPABASE_ORIGIN = "https://vfalgymbhyfqsyxkvpqg.supabase.co";

describe("ChatGPT Apps verified stay widget", () => {
  function exactDomainCount(domains: readonly string[], origin: string): number {
    return domains.filter((domain) => domain === origin).length;
  }

  it("exposes a current MCP Apps HTML resource with UI metadata", () => {
    const resource = RESOURCES.find((r) => r.uri === HEMMABO_WIDGET_URI);
    assert.ok(resource, "verified stay offer widget must be listed");
    assert.equal(resource.mimeType, HEMMABO_WIDGET_MIME_TYPE);
    assert.equal(resource._meta.ui.prefersBorder, true);
    // /mcp (Claude, MCP Apps): no `ui.domain`. Claude checks that field against
    // the SHA-256 of the exact connector URL the user typed and shows
    // «ui.domain mismatch» instead of the card when it differs; the card needs
    // no stable origin, so the host's default sandbox renders it for any
    // spelling of the URL.
    assert.equal("domain" in resource._meta.ui, false, "/mcp resource must not pin a Claude sandbox domain");
    assert.equal(claudeMcpAppDomain(HEMMABO_CANONICAL_MCP_ENDPOINT), HEMMABO_CLAUDE_WIDGET_DOMAIN);
    assert.match(HEMMABO_CLAUDE_WIDGET_DOMAIN, /\.claudemcpcontent\.com$/);
    assert.notEqual(
      claudeMcpAppDomain("https://hemmabo-mcp-server.vercel.app/mcp"),
      HEMMABO_CLAUDE_WIDGET_DOMAIN,
      "Claude directory uses www.hemmabo.com/mcp, not the Vercel hostname"
    );
    assert.equal(exactDomainCount(resource._meta.ui.csp.resourceDomains, VILLA_AKERLYCKAN_SUPABASE_ORIGIN), 1);
    assert.equal(resource._meta["openai/widgetPrefersBorder"], true);
    assert.equal(resource._meta["openai/widgetDomain"], HEMMABO_CHATGPT_WIDGET_DOMAIN);
    assert.equal(resource._meta["openai/widgetDomain"], "https://www.hemmabo.com");
    assert.ok(resource._meta["openai/widgetCSP"]);
    assert.equal(exactDomainCount(resource._meta["openai/widgetCSP"].resource_domains, VILLA_AKERLYCKAN_SUPABASE_ORIGIN), 1);
    assert.ok(resource._meta["openai/widgetDescription"]);
  });

  it("the ChatGPT list and read agree on the HTTPS widget origin; /mcp omits ui.domain", () => {
    const native = buildNativeWidgetResource(HEMMABO_CANONICAL_MCP_ENDPOINT);
    assert.equal(native._meta.ui.domain, HEMMABO_CHATGPT_WIDGET_DOMAIN);
    assert.equal(native._meta.ui.domain, native._meta["openai/widgetDomain"]);
    const chatgptRead = readResource(HEMMABO_NATIVE_WIDGET_URI, HEMMABO_CANONICAL_MCP_ENDPOINT, CHATGPT_WIDGET_MODEL_LINE, true)!;
    assert.equal((chatgptRead.contents[0]._meta as any).ui.domain, HEMMABO_CHATGPT_WIDGET_DOMAIN);
    for (const uri of HEMMABO_ALL_WIDGET_URIS) {
      const full = readResource(uri)!;
      assert.equal("domain" in (full.contents[0]._meta as any).ui, false, `${uri}: /mcp read must not pin a Claude sandbox domain`);
      assert.equal((full.contents[0]._meta as any).ui.prefersBorder, true);
      assert.ok((full.contents[0]._meta as any).ui.csp.resourceDomains.length > 0, `${uri}: CSP stays`);
    }
  });

  it("widget CSP lists only exact HemmaBo hosts: no wildcard, no vercel.app, no node domain", () => {
    // OpenAI's review held vrp_get_verified_stay_offer on 2026-10-11: "a CSP is
    // either missing or too broad". Every entry must be one of these exact
    // origins; a node domain would favour one VRP node over the others.
    const allowed = new Set(["https://www.hemmabo.com", "https://hemmabo.com", VILLA_AKERLYCKAN_SUPABASE_ORIGIN]);
    const metas = [
      ...RESOURCES.map((r) => ({ uri: r.uri, meta: r._meta as unknown as Record<string, any> })),
      ...HEMMABO_ALL_WIDGET_URIS.map((uri) => ({ uri, meta: readResource(uri)!.contents[0]._meta as Record<string, any> })),
    ];
    for (const { uri, meta } of metas) {
      const openai = meta["openai/widgetCSP"];
      const ui = meta.ui.csp;
      assert.ok(openai.connect_domains.length > 0 && openai.resource_domains.length > 0, `${uri}: CSP must not be missing`);
      const lists: Record<string, string[]> = {
        connect_domains: openai.connect_domains,
        resource_domains: openai.resource_domains,
        redirect_domains: openai.redirect_domains,
        connectDomains: ui.connectDomains,
        resourceDomains: ui.resourceDomains,
      };
      for (const [name, list] of Object.entries(lists)) {
        for (const domain of list) {
          assert.ok(allowed.has(domain), `${uri} ${name}: ${domain} is not an exact HemmaBo host`);
        }
      }
      assert.deepEqual(openai.redirect_domains, []);
      assert.deepEqual(ui.connectDomains, openai.connect_domains);
      assert.deepEqual(ui.resourceDomains, openai.resource_domains);
    }
  });

  it("serves EVERY historical widget URI (frozen app snapshots depend on it)", () => {
    // v1..v14 without holes plus the legacy alias: a published ChatGPT app is
    // frozen on the URI it was approved with — a missing version = red
    // "Failed to fetch template" for real users (observed live 2026-07-25).
    for (let v = 1; v <= 14; v += 1) {
      assert.ok(
        HEMMABO_ALL_WIDGET_URIS.includes(`ui://hemmabo/verified-stay-offer-v${v}.html`),
        `v${v} must stay readable forever`
      );
    }
    for (let v = 1; v <= 5; v += 1) {
      assert.ok(HEMMABO_ALL_WIDGET_URIS.includes(`ui://hemmabo/verified-stay-offer-native-v${v}.html`));
    }
    assert.ok(HEMMABO_ALL_WIDGET_URIS.includes(HEMMABO_LEGACY_WIDGET_URI));
    assert.equal(readResource("ui://hemmabo/verified-stay-offer-v999.html"), null);

    for (const uri of HEMMABO_ALL_WIDGET_URIS) {
      const result = readResource(uri);
      assert.ok(result, `resource should resolve for ${uri}`);
      const content = result.contents[0];
      assert.equal(content.uri, uri, "read must echo the requested URI, not the current one");
      assert.equal(content.mimeType, HEMMABO_WIDGET_MIME_TYPE);
      assert.match(content.text, /Verified stay offer/);
      assert.doesNotMatch(content.text, /discount badge/i);
      assert.doesNotMatch(content.text, /public vs federation/i);
      assert.doesNotMatch(content.text, /Direct -/);
      assert.doesNotMatch(content.text, /ACP checkout/i);
      assert.doesNotMatch(content.text, /Ask agent to book/i);
      assert.doesNotMatch(content.text, /Confirm guest details before payment/i);
      assert.doesNotMatch(content.text, /booking lifecycle/i);
      assert.match(content.text, /addEventListener\("error"/);
      assert.match(content.text, /referrerpolicy="no-referrer"/);
    }
  });

  it("binds only the render tool to the widget template while keeping data tools data-first", () => {
    const dataTools = [
      "hemmabo_search_properties",
      "hemmabo_check_availability",
      "hemmabo_check_host_readiness",
      "hemmabo_get_host_onboarding_link",
      "vrp_verify_node",
    ];

    for (const name of dataTools) {
      const tool = TOOLS.find((t) => t.name === name);
      assert.ok(tool, `${name} must exist`);
      assert.equal(tool._meta?.["openai/outputTemplate"], undefined);
      assert.equal((tool._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri, undefined);
    }

    const renderTool = TOOLS.find((t) => t.name === "vrp_get_verified_stay_offer");
    assert.ok(renderTool, "vrp_get_verified_stay_offer must exist");
    assert.equal(renderTool._meta?.["openai/outputTemplate"], HEMMABO_WIDGET_URI);
    assert.equal(renderTool._meta?.["ui/resourceUri"], HEMMABO_WIDGET_URI);
    assert.deepEqual(renderTool._meta?.ui, { resourceUri: HEMMABO_WIDGET_URI });
  });

  it("guides ChatGPT to call the render tool after search results", () => {
    const searchTool = TOOLS.find((t) => t.name === "hemmabo_search_properties");
    assert.ok(searchTool, "hemmabo_search_properties must exist");
    assert.match(searchTool.description, /call vrp_get_verified_stay_offer/);
    assert.match(searchTool.description, /render the verified stay offer widget/);

    const toolsSource = readFileSync(new URL("../lib/tools-base.ts", import.meta.url), "utf8");
    // No ranking in the search agentGuidance (CEO 2026-09-28): return each matching
    // host domain, do not rank; call vrp_get_verified_stay_offer once a domain is known.
    assert.match(toolsSource, /return them as given and do not rank them or compare their prices/);
    assert.match(
      toolsSource,
      /When a host domain is known, call vrp_get_verified_stay_offer with the same check-in, check-out, and guest count/,
    );
    // The search agentGuidance must carry no ranking words.
    const guidance = /agentGuidance: results\.length > 0\s*\?\s*"([^"]+)"/.exec(toolsSource)?.[1] ?? "";
    assert.ok(guidance, "search agentGuidance (results.length > 0) must be present");
    assert.doesNotMatch(guidance, /\b(best|top|hook|favou?rite|winner|pick one)\b/i);
  });

  it("keeps widget requests away from quote-lock tools", () => {
    const renderTool = TOOLS.find((t) => t.name === "vrp_get_verified_stay_offer");
    assert.ok(renderTool, "vrp_get_verified_stay_offer must exist");
    // Since hemmabo-smart-stays #4039 the host may hold the signed price until
    // valid_until; the description says so, and says the dates are not held.
    assert.doesNotMatch(renderTool.description, /read-only|must not lock a quote/i);
    assert.match(renderTool.description, /may store the quoted price and keep it for a booking on the host's own site until the offer's valid_until/);
    assert.match(renderTool.description, /does not reserve the dates, create a booking or take payment/);
    assert.match(renderTool.description, /must not collect guest details/);
    assert.doesNotMatch(renderTool.description, /book a node\/stay offer/i);

    // The quote-lock tool is gone from the platform connector (ADR 0019).
    assert.equal(TOOLS.find((t) => t.name === "hemmabo_booking_negotiate"), undefined);
    assert.doesNotMatch(renderTool.description, /hemmabo_booking_/);

    const widgetHtml = readFileSync(new URL("../lib/apps-widget-html.ts", import.meta.url), "utf8");
    assert.doesNotMatch(widgetHtml, /search, quote, or verified stay offer tool/);
    assert.match(widgetHtml, /id="bookLink"[^>]+href="/);
    assert.doesNotMatch(widgetHtml, /Stripe ACP checkout/);
    assert.doesNotMatch(widgetHtml, /Agent-ready checkout/i);
    assert.doesNotMatch(widgetHtml, /booking lifecycle/i);
    // Claude directory review, 2026-12-16: the card holds no payment code. The
    // only payment word it carried was an unused "Stripe host" label.
    assert.doesNotMatch(widgetHtml, /stripe/i);
  });

  it("hydrates from both MCP Apps notifications and ChatGPT globals", () => {
    const widgetHtml = readFileSync(new URL("../lib/apps-widget-html.ts", import.meta.url), "utf8");
    assert.match(widgetHtml, /ui\/notifications\/tool-result/);
    assert.match(widgetHtml, /ui\/initialize/);
    assert.match(widgetHtml, /ui\/notifications\/initialized/);
    assert.doesNotMatch(widgetHtml, /Run a host-domain search or verified stay offer tool/);
    assert.match(widgetHtml, /openai:set_globals/);
    assert.match(widgetHtml, /globals\.toolOutput/);
    assert.match(widgetHtml, /globals\.toolResponseMetadata/);
    assert.match(widgetHtml, /enrichData/);
  });

  it("adds structuredContent from JSON text results for Apps SDK widgets", async () => {
    const result = await executeTool("unknown_tool_for_structured_content_test", {}, {
      supabase: null as never,
      reader: null as never,
    });
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, { error: "Unknown tool: unknown_tool_for_structured_content_test" });
  });
});
