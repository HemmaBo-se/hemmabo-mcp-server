# ADR 0022: The app meter counts people and keeps no id

- Status: Accepted (CEO order «Bygg mätaren», 2026-12-24)
- Date: 2026-12-24
- Decides for: `lib/app-user-meter.ts` and its one call in `serve()`
  (`api/mcp.ts`), on `/mcp/chatgpt` only.
- Not touched: the tools, their text and answers, `/mcp`, `/mcp/muse`, the
  rate limit, the version.

## Question

Do people we do not know get the HemmaBo app from ChatGPT? The request log
has the tool, its arguments and the client's user agent. It cannot tell ten
people from one person asking ten times.

## Decision

ChatGPT sends `_meta["openai/subject"]` with a tool call: an "Anonymized user
id sent to MCP servers for the purposes of rate limiting and identification"
(OpenAI, Apps SDK reference, «`_meta` fields the client provides», read
2026-12-24). The meter turns it into a count.

1. The id is hashed in the function and added to a Redis HyperLogLog, one per
   day, in the store the rate limiter already uses. A HyperLogLog estimates
   how many different values it has seen and cannot list them. The raw id is
   never stored or logged.
2. The country in `_meta["openai/userLocation"]` is counted the same way. The
   city and the coordinates are not read.
3. One log line per request with tool calls, `event: "app_user_meter"`:
   calls, calls without an id, people today, people and countries over 28
   days. Counts only.
4. ChatGPT and Codex are counted apart: Codex shares the endpoint, and our own
   agents use it for tests.
5. Each daily sketch expires after 35 days.
6. Fail-open with a 700 ms limit: no store, an error or one refused command
   means no line, never a changed or failed answer. Production only.
7. One request counts as one person at most, also when it is a batch.

## What the count does not say

- Whether a person had installed the app or was offered it by ChatGPT.
- Who a person is. The owner's own tests are counted too.
- That an id is one person for good. OpenAI promises an anonymized user id, not
  that it stays the same over time or between workspaces. If it changes, the
  28-day count is too high.
- That a caller is ChatGPT. The endpoint is open and the caller writes its own
  user agent, so a forged one is counted, one per request and within the rate
  limit. A sudden jump is a reason to read the request log, not a success.
- Anything before the deploy.
- People when ChatGPT sends no id: `calls_without_user_id` shows how many
  calls that is. Whether ChatGPT sends it to this app is not verified until
  the first line in production.

## How to read it

Vercel, project `hemmabo-mcp-server`, Runtime Logs, production, search
`app_user_meter`. The latest line holds the current totals.
