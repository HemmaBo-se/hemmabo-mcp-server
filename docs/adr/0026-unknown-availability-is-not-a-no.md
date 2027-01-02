# ADR 0026: Unknown availability is not a no

- **Status:** Accepted (CEO order 2027-01-02)
- **Scope:** HemmaBo's implementation. Vacation Rental Protocol is unchanged.

## Problem

Vacation Rental Protocol Core v0.1 §9 has three states: affirmed, negated and
unknown. This server had two. A missing signed availability value, a failed
calendar read and a missing price could all reach the guest as "these dates are
unavailable". A guest could then drop a home that was free.

Reproduced on `cbc3782` with synthetic data. The same run showed the opposite
error too: a read that returned neither rows nor an error counted as free, and
search did not apply the calendar-sync gate that `hemmabo_check_availability`
applies.

## Decision

| What is known | `availability` | The guest hears |
|---|---|---|
| A signed, valid `false` for the asked stay, or a block, booking, lock or stay rule that was read | `unavailable` | the home is not available |
| A missing or malformed value, a failed read, a stale calendar sync, an offer that fails verification | `unknown` | it could not be confirmed |
| The stay is available, but no exact total | `available` | the total price could not be confirmed |

1. `available` is `null`, or left out, when the state is unknown. It is never `false`.
2. A node that signs `available: false` with the reason `calendar_sync_stale` or
   `calendar_sync_unverified` says that it does not know. That is unknown.
3. Other dates are suggested only after a no.
4. A missing exact price is named before a withheld permission to quote,
   because a node without a price withholds the permission with it.
5. Search lists unconfirmed homes in `unverifiedMatches` and counts homes
   without a confirmed price in `priceUnconfirmed`. Homes without a price stay
   out of the results, and search stays free of prices.
6. The minimum stay is read with the service-role client, as the other reads
   that depend on bookings are. When it cannot be read, the stay is unknown, as
   on the host's own site.
7. Everything still fails closed: unknown is never bookable, never quoted and
   never gets a booking link.

The guest's sentences are in `lib/offer-status.ts`, in twelve languages. Tools
that are not told the guest's language return the sentence in all of them.

Tool names, tool descriptions, input schemas and output schemas are unchanged,
so the change needs no new scan of the published ChatGPT app.
`/mcp/muse` keeps its own calendar answer.

## Evidence

`src/availability-three-states.contract.test.ts`
