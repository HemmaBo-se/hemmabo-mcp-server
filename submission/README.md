# ChatGPT Apps submission — HemmaBo

This folder contains everything the CEO needs to fill the OpenAI Apps submission form. All values are derived from production endpoints in this repo (`hemmabo-mcp-server`). `https://www.hemmabo.com/mcp/chatgpt` is served in production. Facts shared with other directories: [DIRECTORY-COPY.md](../docs/operations/DIRECTORY-COPY.md).

**This submission exposes exactly 3 tools** (`hemmabo_search_properties`, `vrp_verify_node`, `vrp_get_verified_stay_offer`) on the dedicated `/mcp/chatgpt` surface. The first two only read. With `vrp_get_verified_stay_offer` the host's system may store the quoted price and keep it for a booking on the host's own site until the offer expires, so its `readOnlyHint` is `false`; it reserves no dates. No in-chat booking, checkout, payment, or host onboarding — anything transactional happens on the host's own website, outside ChatGPT. Do NOT point the form at `/mcp` (the full surface, six tools today): the form is for the three-tool surface. History: v2.0.0 was rejected in 2026 while it pointed at `/mcp`, which then had 13 tools.

## What is what

These are six separate things. Changing one does not change the others.

| | What it is | Where | State |
|---|---|---|---|
| Internal JSON | [chatgpt-app-submission.json](./chatgpt-app-submission.json): our own record of the texts, justifications and test cases, held to the live tools by a test. | This folder | Not a file OpenAI asks for. It is never uploaded. |
| Plugin ZIP | The package OpenAI's portal takes: metadata, and skills if there are any. | Not in this repo | The new package is not filled in yet. Nothing here says what an archive outside this repo contains. |
| Metadata and skills | The listing text and any `SKILL.md` inside the ZIP. | Inside the ZIP | No skill is part of `/mcp/chatgpt`. HemmaBo's [web skills](../docs/connect/agent-guides.md) are separate pages. |
| Hosted MCP server | `https://www.hemmabo.com/mcp/chatgpt`, three tools. | This repo, deployed by Vercel | In production. It changes when main is deployed, without OpenAI. |
| Tool scan | OpenAI reads the tools' names, schemas and annotations from the server into the draft. | OpenAI's portal | A scan is a copy from that moment. New tool text needs a new scan. |
| Published app card | What users see in ChatGPT's directory. | OpenAI | The earlier approved app. It is not the new package, and stays as it is until a new version is approved and published. |

OpenAI's own pages decide how this is done: [submission](https://developers.openai.com/plugins/deploy/submission) and [skills](https://developers.openai.com/plugins/concepts/skills). Checked 2027-01-02 through search results only, because the pages could not be opened from where this was written: a remote MCP server is added with its URL and scanned, metadata and skills change with a new ZIP and a new review, and a plugin can hold MCP connections, skills or both. Open the pages and read them before submitting.

Nothing is uploaded, scanned, submitted or published without the CEO's own order.

## Submission order (do these in sequence)

1. **Precondition:** `POST https://www.hemmabo.com/mcp/chatgpt` `tools/list` returns exactly 3 tools.
2. **Portal save test:** in the draft's MCP details, enter the MCP Server URL below and save. If the form rejects it, STOP — screenshot the exact error verbatim, do not fall back to `/mcp`.
3. **Scan Tools:** expect exactly 3 tools and the `ui://hemmabo/verified-stay-offer-native-v6.html` UI output template (the template is what makes screenshots allowed).
4. Fill in the listing and review fields from the table below. Take the texts from the internal JSON; do not upload that file. If the portal takes metadata from the plugin ZIP, the ZIP must say the same.
5. Screenshots + demo recording per the rules below.
6. Submit.

## Form-field mapping

| Form field | Value | Source |
|---|---|---|
| **Logo (Light)** | Upload `./icon.png` (PNG, 27 891 bytes, square) | repo root |
| **Logo (Dark)** | Optional. Same file works on dark backgrounds. | — |
| **App Name** | `HemmaBo` | submission JSON `app_info.display_name` |
| **Subtitle (<=30 chars)** | `Verified stay offers` (20 chars) | submission JSON `app_info.subtitle` |
| **Description** | See `app_info.description` in submission JSON | the three tools; locked by `submission-parity` |
| **Starter prompt** | `Find a holiday home for six guests. Ask me where and when, then show me options directly from hosts.` (100 chars; OpenAI allows at most 128). No fixed date and no place, so it cannot expire. | Belongs in the plugin ZIP, not in this repo; the submission JSON has no field for it |
| **Categories** | Travel | submission JSON `app_info.category` |
| **Privacy policy URL** | https://www.hemmabo.com/privacy | verified 200, server-rendered for bots |
| **Terms of Service URL** | https://www.hemmabo.com/terms | verified 200, server-rendered for bots |
| **Developer name** | HemmaBo | manifest — enskild näringsverksamhet, NOT an AB (see /terms §12) |
| **Developer email** | info@hemmabo.se | manifest, matches /terms §12 |
| **MCP Server URL** | `https://www.hemmabo.com/mcp/chatgpt` | dedicated ChatGPT surface — 3 tools, commerce tools denied. Same host as the published v1 app (host must not change between versions); only the path is new. |
| **Auth** | **No Auth** | the surface is open and moves no money; no sign-in means no demo-credentials obligation. Do NOT select OAuth for this surface. |
| **Test cases** | Exactly **5 positive + 3 negative** in submission JSON | OpenAI requires exactly 5/3; all 5 positive cases run through the 3 exposed tools only |

## Demo recording + screenshots (zero-tolerance rules)

- Record ONLY the 3 exposed tools: search → verify → verified stay offer → widget → handoff to the host's own website (villaakerlyckan.se).
- Never show booking/checkout/quote/onboarding tools, Stripe, or any payment step — they are not on this surface and demonstrating them re-files the v2 rejection.
- The booking link lands on the host's own property/offer page — never a checkout deeplink.
- Screenshots must come from the live widget rendering in ChatGPT Developer Mode — never from a static mock (the old `screenshot-property-cards.png` is retired for this reason).
- Do not deep-scroll the host site's photo gallery in the recording.

## Reviewer transparency note (include if the form has a notes field)

The same host also serves HemmaBo's full MCP server at `https://www.hemmabo.com/mcp` (the registry surface for other clients: six tools, no sign-in needed). The ChatGPT app points only at `/mcp/chatgpt`, which exposes 3 discovery/verification tools, denies every other tool at `tools/call`, and describes exactly this 3-tool surface in its `initialize` response. Booking and payment always happen on the host's own website.

## Public endpoints (verified live)

| Endpoint | Status | Purpose |
|---|---|---|
| https://www.hemmabo.com/mcp/chatgpt | streamable-http, 3 tools | ChatGPT app MCP surface (the URL to submit) |
| https://www.hemmabo.com/privacy · /terms | 200 | Legal pages, server-rendered |
| https://hemmabo-mcp-server.vercel.app/health | 200 | Server liveness |
| https://hemmabo-mcp-server.vercel.app/icon.png | 200, image/png, 27.9 KB | App logo |

## Repo discipline

- All submission artifacts live in this folder (`submission/`).
- `src/submission-parity.contract.test.ts` machine-gates JSON ↔ live-surface parity (tool set, annotations, justifications, test-case coverage, no commerce language). Keep it green.
- Screenshots for OpenAI review must come from the live ChatGPT App response after the widget renders, not from a static mock.
