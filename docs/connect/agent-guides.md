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

Use a check that already exists. None of them needs a new verifier.

- With the MCP server: call `vrp_get_verified_stay_offer` with the exact dates and guest count. It compares the signed request with what was asked and applies every rule below before it says the offer is safe to quote.
- In your own code: [`@vacationrentalprotocol/vrp-verify`](https://www.npmjs.com/package/@vacationrentalprotocol/vrp-verify). Give it the domain, the host-owned list and the stay that was asked for. [Working example](../../examples/known-host-offer).

An offer may be quoted only when all of this holds, as [Core §7](https://vacationrentalprotocol.com/spec/v0.1#7-safe-to-quote-rules) defines it. A valid signature alone is not enough. The offer must:

- be signed by the host's domain, and match the signed payload;
- be for the same check-in, check-out and guest count the guest asked for;
- be fresh and not expired;
- say the stay is available and the price exact;
- allow being quoted as the official offer, and carry the host's direct booking URL.

If one check fails or cannot be made, the answer is unknown. Do not quote a price.
