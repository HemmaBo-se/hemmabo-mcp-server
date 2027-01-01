# Private host tools (pilot, off)

Internal contract version 1, shared with hemmabo-smart-stays parts A and B
(CEO order 2026-12-19). Not VRP; changes nothing in VRP.

## What a host gets

In the host's own AI assistant, two read-only tools about the host's own
property:

- `hemmabo_list_host_knocks`: which stay questions were recorded for arrivals
  in a period (at most 31 days, 50 rows), and the recorded reason each could
  not be booked then. History, in the past tense. A recorded request may be
  automated; it shows neither a person trying to book nor lost income.
- `hemmabo_check_host_stay`: the same stay checked now with the host's current
  rules, and, only when the host asks, the same arrival with one extra night.
  The total is for the whole stay, in the property's own currency, marked
  `price_basis: "current_rules_no_price_guarantee"` (the same name and value
  B uses): a price from the current rules, without a price guarantee. The
  check never carries a booking link or a validity time, whatever an adapter
  sends; a binding link is a separate decision. Nothing is booked, held,
  signed or stored.
- History and today's check use different words: «orsaken är inte sparad»
  belongs only to history; a check that fails now says it could not be
  decided now. An incomplete list (truncated, or a row C could not show) is
  never said as «no requests».

## Where it lives

`lib/host-private/` (contract, wording in twelve languages, tools, server).
No route in `api/` or `vercel.json` serves it, no catalog lists it, and the
npm package leaves it out. `/mcp`, `/mcp/chatgpt` and `/mcp/muse` are
unchanged (`src/host-private-isolation.contract.test.ts`).

## Two locks, both closed

1. `HEMMABO_HOST_TOOLS_PILOT` must be exactly `on`. Off: empty tool list,
   every call answers `pilot_off`.
2. Identity: `noVerifiedHostIdentity` lets nobody in. No verified host
   sign-in for MCP exists yet; the OAuth on `/oauth/token` is
   client_credentials for platforms and carries no host (see `src/auth.ts`,
   OA-3). Before any pilot, a resolver must turn a verified host credential
   into the host's properties, and B must check the same access on every call.

## Run locally

```sh
npm ci
node node_modules/tsx/dist/cli.mjs --test src/host-private-*.test.ts
# the saved run, without keys or personal data:
HOST_PRIVATE_TRANSCRIPT=docs/operations/host-private-tools-transcript.json \
  node node_modules/tsx/dist/cli.mjs --test src/host-private-protocol.contract.test.ts
# against B's real adapter, in a separate working copy of smart-stays:
HOST_STAY_B_RIG=/abs/path/to/B/rig-module.ts \
  node node_modules/tsx/dist/cli.mjs --test src/host-private-b-bridge.contract.test.ts
```

The B rig module's shape is in `src/host-private-b-bridge.contract.test.ts`.

## Three kinds of evidence, kept apart

- Protocol: real MCP Streamable HTTP on 127.0.0.1 with the SDK client
  (initialize, tools/list, tools/call). Done.
- B's real code: the bridge test above. Waits for B's branch.
- A real model in Claude: not run. Needs a verified host identity first.
