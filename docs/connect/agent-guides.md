# Agent guides: what exists and how each is used

HemmaBo has two kinds of guides for AI agents. They are separate from each other.

| Guide | Kind | Where it is | How it is used |
|---|---|---|---|
| `trip_plan` | MCP prompt | `/mcp` and `/mcp/chatgpt`, `prompts/list` | The client shows it and the user picks it, if the client supports MCP prompts. Needs destination, dates and guests. |
| `host_start` | MCP prompt | `/mcp` only | As above. For a host who considers HemmaBo. |
| `verify-vrp-stay-offer` | Web skill | [Skill index](https://www.hemmabo.com/.well-known/agent-skills/index.json) | An agent or a person fetches the index, then the `SKILL.md` it links to. |
| `hemmabo-host-setup` | Web skill | The same index | As above. |
| `verified-stay-offer` | Web skill | `/.well-known/agent-skills/index.json` on each host's own website | As above, for that host's offers. |

`/mcp/muse` lists no prompts.

## What is not true

- Connecting the MCP server does not install a skill.
- `npm install hemmabo-mcp-server` does not install a skill. The package contains no `SKILL.md`.
- We have not verified any client that installs the web skills by itself. Until one is tested, describe them as pages an agent can fetch.

## Verifying an offer

Use a check that already exists. There are two ways. Choose one of them for a stay: each fetches the offer itself, so using both asks the host for the same offer twice, and the host's system may store the price twice.

- **With the MCP server:** call `vrp_get_verified_stay_offer` with the host's domain, the exact dates and the guest count. It applies every rule below. Read its answer. Do not fetch the offer again to check it.
- **In your own code:** [`@vacationrentalprotocol/vrp-verify`](https://www.npmjs.com/package/@vacationrentalprotocol/vrp-verify), `verifyOffer` and then `quoteChecks` with the domain, the host-owned lists and the stay that was asked for. [Working example](../../examples/known-host-offer).

### When an offer may be quoted

Only when all of this holds, as [Core §7](https://vacationrentalprotocol.com/spec/v0.1#7-safe-to-quote-rules) defines it with §5 and §6. A valid signature alone is not enough. The offer must:

- come from a host's own domain with a valid discovery document, and name that same domain;
- be signed with a key that domain publishes, and match the signed payload;
- be for the same check-in, check-out and guest count the guest asked for;
- be fresh and not expired: made at most 60 seconds ahead of your clock, and valid for more than 0 and at most 900 seconds;
- say the stay is available and the price exact;
- allow being quoted as the official offer;
- carry a direct booking URL on the host's domain.

### Four answers

A failed check is not a no. [Core §9](https://vacationrentalprotocol.com/spec/v0.1) keeps yes, no and unknown apart.

| | What you have | `quote_blocked_reason` from the MCP tool | Tell the guest |
|---|---|---|---|
| A | A verified offer for exactly this stay that says it is not available | `not_available` | The home is not available for these dates and this number of guests. |
| B | Availability that could not be confirmed: the value is missing, the host's calendar could not be read, a fetch failed, or the offer is expired, for another stay or fails verification | `availability_unknown`, or an error | You could not confirm whether the home is free. Do not say it is taken, and do not ask the guest to change dates for this reason. Fetch a new offer. |
| C | No exact price, or no permission to quote it | `price_not_exact` or `agent_permission_denied` | You could not confirm the total, or may not repeat it. Give no amount. This says nothing about the dates. |
| D | Every rule above holds | none | The total and the offer's direct booking URL. |

With `quoteChecks`, `availability_not_true` covers both A and B. It is A only when the verified payload says `availability.available: false` and gives no reason that the calendar could not be confirmed. A missing value is B.

### The amount

The total is for the whole stay and the number of guests asked for, not per night. Quote it in the currency the host signed.

- The MCP tool's summary is already in whole units of that currency and says `minor_unit: false`.
- In the signed offer, read `price.minor_unit`. When it is `true` the amount is in the currency's smallest unit: `29100` with `EUR` is 291.00 EUR. Currencies have different numbers of decimals, so use the currency's own.

### The booking link

The guest's booking link is the signed `direct_booking_url` of a D offer for this stay. A link from search is only the host's website.
