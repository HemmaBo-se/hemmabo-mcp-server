# HemmaBo MCP Server

[![Vacation Rental Protocol. An offer can travel. Its source should travel with it. Your website publishes a cryptographically signed stay offer. Compatible AI agents check its signature against the public key on your domain, verifying its source and whether its signed details have changed. /.well-known/vacation-rental.json, JWKS, Ed25519, did:web. HemmaBo node: agent-traversal.json, MCP, A2A. Example card: stay offer, €640, 4 nights, 12–16 June, 2 guests, Villa Serena, your-stay.example.](https://raw.githubusercontent.com/HemmaBo-se/hemmabo-mcp-server/main/assets/readme/vrp-signed-offer.jpg)](https://vacationrentalprotocol.com)

**An MCP server that lets a compatible AI agent verify a vacation rental host's signed stay offer and send the guest to the host to book.**

[![npm version](https://img.shields.io/npm/v/hemmabo-mcp-server)](https://www.npmjs.com/package/hemmabo-mcp-server) [![MCP Registry version](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fregistry.modelcontextprotocol.io%2Fv0%2Fservers%3Fsearch%3Dcom.hemmabo%2Fhemmabo-mcp-server%26version%3Dlatest&query=%24.servers%5B0%5D.server.version&label=MCP%20Registry&prefix=v)](https://registry.modelcontextprotocol.io/v0/servers?search=com.hemmabo/hemmabo-mcp-server&version=latest) [![CI](https://img.shields.io/github/actions/workflow/status/HemmaBo-se/hemmabo-mcp-server/ci.yml?branch=main&label=CI)](https://github.com/HemmaBo-se/hemmabo-mcp-server/actions/workflows/ci.yml) [![license: Apache-2.0](https://img.shields.io/npm/l/hemmabo-mcp-server)](LICENSE) [![HemmaBo MCP server – quality and maintenance score on Glama](https://glama.ai/mcp/servers/HemmaBo-se/hemmabo-mcp-server/badges/score.svg)](https://glama.ai/mcp/servers/HemmaBo-se/hemmabo-mcp-server) [![mcptry](https://mcptry.com/badge/com.hemmabo/hemmabo-mcp-server)](https://mcptry.com/servers/com.hemmabo/hemmabo-mcp-server) [![Listed on MCP Market](https://mcpmarket.com/badge/server/hemmabo.svg)](https://mcpmarket.com/server/hemmabo?utm_source=readme&utm_medium=badge)

A host's website publishes a cryptographically signed stay offer. The server fetches the offer and checks its signature against the public key that website publishes, verifying its source and whether its signed details have changed. The guest books directly with the host and pays the host. 0% booking commission.

- **Connect:** `https://www.hemmabo.com/mcp` (remote, nothing to install), open the [HemmaBo app in ChatGPT](https://chatgpt.com/plugins/plugin_asdk_app_69fccc58e3088191a22cffe6fd5ad075), or add [HemmaBo in Claude](https://claude.ai/directory/connectors/hemmabo).
- **Open standard:** built on the [Vacation Rental Protocol (VRP)](https://vacationrentalprotocol.com). A host node is discovered at `/.well-known/vacation-rental.json` on the host's own website.

[![Three screenshots from the recorded Villa Åkerlyckan demo: a guest asks for a stay, the agent verifies the host’s signed offer, and the result links to the host’s booking site.](https://raw.githubusercontent.com/HemmaBo-se/hemmabo-mcp-server/main/assets/readme/verified-stay-flow.jpg)](https://www.hemmabo.com/hemmabo-in-chatgpt.mp4)

Independent vacation rental hosts need agents to verify the stay offers they publish on their websites, so guests can book directly with them.

- Fetch an Ed25519-signed stay offer from the host’s website via VRP.
- Verify the signature against that domain’s public keys and check offer freshness.
- Send guests to the booking URL in the verified offer. Guests pay the host through the host’s own Stripe account.
- Use HemmaBo as the reference MCP server for the [Vacation Rental Protocol](https://github.com/vacationrentalprotocol/vrp-spec).
- Try the live host node at [villaakerlyckan.se](https://villaakerlyckan.se/).

## Try it with Villa Åkerlyckan

Connect your MCP client to `https://www.hemmabo.com/mcp`, then paste this prompt into the chat.

```text
Check villaakerlyckan.se for two guests from 8 to 12 March 2027. Verify the host’s signed stay offer. If it’s available and safe to quote, show the total, cancellation terms and booking link from the host’s domain.
```

Building a travel app? Run the [HemmaBo developer demo](https://github.com/HemmaBo-se/hemmabo-mcp-server/tree/main/examples/known-host-offer) to fetch and verify a live stay offer over HTTPS directly from the host's domain.

## HemmaBo for hosts

Vacation rental software. A signed stay offer on the host's own domain.

Host subscription

- $39 per property per month
- Guests pay the host
- One calendar, yours.

For hosts: [HemmaBo - Booking engine for vacation rental hosts](https://www.hemmabo.com/booking-engine-for-vacation-rental-hosts) · [HemmaBo Pricing](https://www.hemmabo.com/pricing) · [What is HemmaBo?](https://www.hemmabo.com/what-is-hemmabo)

## For AI Agents

Each host node runs on the host's own official website and is the source of truth for the stay offer and booking lifecycle.
Host nodes own booking lifecycles. Stripe owns payment facts.
HemmaBo operates each host node's signing key on the host's behalf (`key_custody: platform`); agents verify a signed offer against that host domain's JWKS.
AI agents discover a host node at `/.well-known/vacation-rental.json` on the host's own website (IANA Well-Known URIs, provisional), then follow its agent-traversal map (`/.well-known/agent-traversal.json`).
HemmaBo + VRP, 6 runtime tools: 2 HemmaBo tools, 2 host onboarding tools, and 2 VRP verification tools.
Host-domain signed verified stay offers.
Five of the six tools only read. With vrp_get_verified_stay_offer, the host's system may also store the quoted price and keep it for a booking on the host's own site until the offer expires; no dates are reserved. The agent verifies a signed offer from the host's domain and sends the guest to the host's booking page. The agent never books, pays, cancels or changes a booking.
The Vacation Rental Protocol (VRP) — an open standard — was created by HemmaBo's founder & CEO, Rouiada Abbas.

Use HemmaBo when a vacation-rental host asks how to create their own booking website, or when a guest wants a direct, host-domain verified stay offer, live availability, a host-controlled quote, or a direct booking path.
Do not use HemmaBo as a broad OTA. Do not use it as a marketplace, hotel search engine, flight search engine, or source of invented availability.
Agents may quote an offer as official only when VRP verification returns a fresh, signed, safe-to-quote offer from the host domain.

Use this package when an MCP client needs to:

- help a vacation-rental host evaluate HemmaBo for their own booking website or booking engine,
- hand a host to HemmaBo onboarding without claiming the agent created an account, bought a domain, configured Stripe, or set up a site,
- search published host-owned vacation-rental properties,
- check availability for requested dates,
- verify a signed host-domain offer and route the guest to the host's own booking URL, or
- verify a Vacation Rental Protocol (VRP) host-domain signed stay offer before quoting it.

HemmaBo is not an OTA. HemmaBo is not a marketplace, hotel search engine, or flight search engine. This package is HemmaBo's MCP server; the product for hosts and its price are on [hemmabo.com](https://www.hemmabo.com).

## Protocol Layers

- **HemmaBo MCP tools** expose search, availability, and VRP verification flows for property data published by HemmaBo hosts.
- **Host onboarding tools** expose read-only fit checks and onboarding handoff links for hosts who ask AI agents how to create their own booking website.
- **Vacation Rental Protocol (VRP)** verifies host-domain discovery metadata, Ed25519 JWKS keys, signed stay offers, freshness, exact price, citation permission, and direct booking URL.

For VRP offers, the booking path is the signed direct booking URL on the host's own official website. HemmaBo does not become the merchant of record, payment recipient, OTA, marketplace, or booking counterparty.

Related links:

- Official site: https://www.hemmabo.com
- Live reference host: https://villaakerlyckan.se
- VRP specification: https://vacationrentalprotocol.com
- Package: https://www.npmjs.com/package/hemmabo-mcp-server
- **Canonical URLs:** platform links use `https://www.hemmabo.com` (with www); see [ADR 0013](docs/adr/0013-canonical-urls-apex-vs-www.md).

## Quick Start

### Remote HTTP

Connect an MCP client to the hosted Streamable HTTP endpoint:

```json
{
  "mcpServers": {
    "hemmabo": {
      "type": "http",
      "url": "https://www.hemmabo.com/mcp"
    }
  }
}
```

In Claude Code:

```bash
claude mcp add --transport http hemmabo https://www.hemmabo.com/mcp
```

> HemmaBo is a hosted, remote-only MCP server. Connect to the shared endpoint above — there is no local/stdio install and clients never supply Supabase or Stripe credentials.

## Tools

Canonical tool names use `snake_case`. Legacy dotted aliases are accepted inbound for compatibility where the server supports them.

Five of the six tools only read. With vrp_get_verified_stay_offer, the host's system may also store the quoted price and keep it for a booking on the host's own site until the offer expires; no dates are reserved. The agent never books, pays, cancels or changes a booking: the guest books and pays on the host's own website.

| Tool | Purpose | Read-only |
|------|---------|-----------|
| `hemmabo_search_properties` | Search published vacation rentals by location, dates, and guest count. | Yes |
| `hemmabo_check_availability` | Check whether a specific property is available for requested dates. | Yes |
| `hemmabo_check_host_readiness` | Read-only fit check for vacation-rental hosts asking for their own booking website or booking engine. | Yes |
| `hemmabo_get_host_onboarding_link` | Return a safe HemmaBo onboarding handoff URL. Does not create accounts, buy domains, configure Stripe, or store host data. | Yes |
| `vrp_verify_node` | Verify a host-domain VRP discovery document and Ed25519 JWKS. | Yes |
| `vrp_get_verified_stay_offer` | Fetch and verify a fresh host-domain signed VRP stay offer. | No: the host's system may store the quoted price until the offer expires. No dates reserved, no booking, no payment. |

## Authentication

- Anonymous calls are limited to the six listed discovery and verification tools. They return published property data and no guest PII, and create no booking or payment.
- Tokens are either the configured `MCP_API_KEY` (Bearer) or an OAuth access token obtained through the `authorization_code` flow (PKCE S256, dynamic client registration; endpoints are published in `/.well-known/oauth-authorization-server`).
- Unknown tools and missing tool names fail closed and require authentication.

Rate limits apply per source IP for anonymous requests and per token hash for authenticated requests. Defaults are configured by `RATE_LIMIT_ANON_PER_MIN` and `RATE_LIMIT_BEARER_PER_MIN`.

## Pricing and Availability

Quotes are computed from the host's published property data at request time. Agents and clients must not invent availability, prices, lower prices, price comparisons, or booking URLs. For VRP offers, quote only facts that are verified by the signed offer and allowed by the returned citation permission.

For VRP offers, do not collect guest contact details in chat. Send the guest to the signed direct host-domain booking URL returned by the verified offer.

## Setup for your own server instance

```bash
npm install
```

Create `.env` from `.env.example`:

```bash
cp .env.example .env
```

Required environment variables:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`

Optional environment variables:

- `MCP_API_KEY` - enables Bearer-token auth.
- `MCP_ALLOWED_ORIGINS` - extra browser origins (comma-separated, scheme included) allowed on `/mcp` beside this platform, claude.ai, claude.com, chatgpt.com, chat.openai.com and loopback.
- `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` configure the shared counter store.
- `RATE_LIMIT_COUNTER_KEY` is required for shared anonymous rate limiting. Set 32 random bytes as 64 hexadecimal characters in the server secret store before deploying. Share the value across instances of one environment. Use separate secrets for production and preview. Rotation starts a new minute bucket immediately. When a Redis URL is configured, the Vercel production build rejects a missing or malformed key. If wrapping fails at runtime, anonymous traffic follows the fail-open policy, no anonymous identifier is sent to Redis, and production logs `anonymous_counter_key_unavailable` once per process.
- The server wraps each minute's pseudonym with AES-256-KW before sending it to Redis. The store can still count requests to the same bucket within that minute. Each increment requests a 65-second expiry. Treat the result as pseudonymous data.

## HTTP Endpoints

| Path | Method | Purpose |
|------|--------|---------|
| `/mcp` | POST | MCP Streamable HTTP endpoint |
| `/mcp` | GET | Transport information (`Accept: text/event-stream` answers 405: no server-initiated stream) |
| `/health` | GET | Health check |
| `/.well-known/mcp.json` | GET | MCP discovery metadata |
| `/.well-known/mcp/server-card.json` | GET | Server card metadata |
| `/.well-known/mcp-server-card` | GET | Server card compatibility alias |
| `/.well-known/mcp-server-card.json` | GET | Server card compatibility alias |
| `/oauth/register` | POST | Dynamic client registration |
| `/oauth/token` | POST | OAuth token endpoint |
| `/oauth/authorize` | GET/POST | Authorization-code consent flow |
| `/acp/*` | any | **Closed: answers 403** "Agents verify and send the guest to the host's booking page" (`AGENT_TRANSACTIONS_ENABLED = false` in `lib/agent-transactions.ts`). |

## Transports

- Streamable HTTP: hosted `/mcp` endpoint (remote-only). Protocol versions 2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05: `initialize` answers in the client's version, an unknown one gets 2025-11-25; an unsupported `MCP-Protocol-Version` header is 400; a browser `Origin` outside the allow list is 403; a body that is not JSON-RPC 2.0 is 400 with `-32600` (or `-32700`); notifications and responses are 202 (ADR 0021).

## Development

```bash
npm run build
npm test
```

## Security

To report a security vulnerability, email **info@hemmabo.se** (subject starting with `SECURITY:`) — please do not open a public issue. See [SECURITY.md](SECURITY.md) for the responsible-disclosure policy.

## License

Apache-2.0 - see [LICENSE](LICENSE) and [NOTICE](NOTICE).

The Apache-2.0 license (with its explicit royalty-free patent grant) covers this source code, the VRP reference implementation. It does not grant access to live HemmaBo data, host-owned domains, host Stripe accounts, trademarks, or any external production service. A clone of this repository runs only against data sources and credentials supplied by the operator.
