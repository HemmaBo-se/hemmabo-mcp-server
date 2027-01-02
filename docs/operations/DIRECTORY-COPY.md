# Directory copy — current facts and text

The one source for listing text. It replaces the 2026-07-13 kit. The quoted
descriptions are bound to the code by `src/publishing-content.contract.test.ts`:
change the constant, then this page. The version is never written here; read it
from [npm](https://www.npmjs.com/package/hemmabo-mcp-server).

Publishing or changing a listing outside this repo needs a separate order from
the CEO. Search the venue for an existing entry first.

## Facts

| Fact | Value |
|---|---|
| Product | HemmaBo, global vacation rental software for hosts: booking website, being readable to search engines and AI agents, prices, calendar, channel connections and guest communication |
| Price for hosts | A separate subscription, $39 per property per month |
| MCP access | Free. No HemmaBo account, no API key. Rate limits apply |
| `https://www.hemmabo.com/mcp` | 6 tools |
| `https://www.hemmabo.com/mcp/chatgpt` | 3 tools |
| Search | Needs travel dates and a guest count; a place is optional. Covers homes published through HemmaBo, not the whole web. A search result is not a verified total |
| What the tools change | Five only read. `vrp_get_verified_stay_offer` can make the host's system store the quoted price until the offer expires. No booking, no reserved dates, no payment |
| Booking and payment | The guest books on the host's own website and pays the host, who is the Merchant of Record. The money never passes through HemmaBo. 0% booking commission |
| Protocol | Vacation Rental Protocol (VRP), created by Rouiada Abbas. Open specification, CC0: https://vacationrentalprotocol.com. Verifying an offer needs no HemmaBo account |
| Server code | Apache-2.0: https://github.com/HemmaBo-se/hemmabo-mcp-server |
| Registry identity | `com.hemmabo/hemmabo-mcp-server` |

## Text by length

**Up to 100 characters** (MCP Registry, `server.json`):

> Find vacation rentals that book direct on the host's own site, check dates, get a VRP-signed total.

**Up to 255 characters** (npm, `package.json`, `SERVER_SHORT_DESCRIPTION`):

> Vacation rental software. A signed stay offer on the host's own domain. Free MCP tools find stays by place, dates and guests, without an account or API key. The guest books and pays on the host's own website. Host software is a separate subscription.

**No limit** (Glama, Smithery, the live manifest, `SERVER_DESCRIPTION`):

> Vacation rental software. A signed stay offer on the host's own domain. Free MCP tools find stays by place, dates and guests, without an account or API key. The guest books and pays on the host's own website. Host software is a separate subscription. Use this when a vacation rental host wants booking software on the host's own domain, or when a stay offer must be verified against that domain. Returns an Ed25519-signed offer (VRP) and the host's direct booking URL. The guest books and pays the host. Do not use to compare hosts or prices. Compatible agents can discover a host domain, verify a signed stay offer, and send the guest to that domain to book. Host nodes own booking lifecycles; Stripe owns payment facts. HemmaBo implements the Vacation Rental Protocol (VRP), an open standard. The spec lives at https://vacationrentalprotocol.com — not here. Search needs dates and a guest count and covers homes published through HemmaBo, not the whole web; a search result is not a verified total. HemmaBo + VRP, 6 runtime tools: 2 HemmaBo tools, 2 host onboarding tools, and 2 VRP verification tools. Host-domain signed verified stay offers. Not an OTA. Not a marketplace.

**ChatGPT app:** only the text in [chatgpt-app-submission.json](../../submission/chatgpt-app-submission.json).

## Do not write

- OTA names, fee comparisons, "cheaper", savings, or a promise of visibility or bookings.
- "Read-only" about all six tools.
- That a skill follows with the MCP connection or the npm package ([Agent guides](../connect/agent-guides.md)).
- That HemmaBo is a local service, a marketplace, a ranking, or only a verifier.
- That a platform has approved something, without its own written answer.
- "First" without "to our knowledge" and evidence.

Which surface reads which file: `hemmabo-smart-stays` `docs/OPERATIONS/CATALOG-SURFACES.md`.
