# HemmaBo developer demo

Fetch and verify a signed stay offer from a known host. This example connects to the host's website over HTTPS using the [Vacation Rental Protocol (VRP) v0.1](https://vacationrentalprotocol.com/).

Run from the root of this repository with Node.js 20 or later:

```sh
npm ci --prefix examples/known-host-offer
node examples/known-host-offer/offer.mjs villaakerlyckan.se 2027-03-08 2027-03-12 2
```

The four arguments are the host's canonical domain (lowercase, without `https://`), check-in and check-out (`YYYY-MM-DD`), and guest count. Villa Åkerlyckan is a live HemmaBo host. On 2026-12-04 at 09:24:39 UTC the example verified **11,092 SEK** for those dates and two guests. The price and availability are live. If the stay is unavailable, try other dates.

The example starts at `/.well-known/vacation-rental.json` on the host's domain. It reads the offer and signing-key URLs there, checks the domain against the Public Suffix List and ICANN's gTLD list, and keeps host requests on the canonical domain or its `www.` alias over HTTPS. The pinned [VRP verifier](https://github.com/vacationrentalprotocol/vrp-verify) checks the Ed25519 signature, lifetime, exact dates and guest count, and whether the offer can be quoted under the [VRP Safe-to-Quote rules](https://vacationrentalprotocol.com/spec/v0.1#7-safe-to-quote-rules).

On success, the example writes JSON with the signed direct total as a decimal string, its currency, the signed rules and terms, and the signed booking URL on the host's domain. `null` rules or terms mean they were not supplied. `valid_until` tells the app when it needs a fresh offer. A rejected or unavailable offer exits with an error and produces no quote. The example prints the booking URL for the guest to open.

The example sends only `GET` requests. It does not reserve dates, create a booking or take payment. Asking a live host for an offer can still store data on the host's system: when the stay is bookable, it may keep a copy of the quoted price under the offer's own `offer_id` and honour it at checkout until `valid_until`, and it may log the request. The tests below contact no host.

## Reproduce the changed-price test locally

```sh
npm test --prefix examples/known-host-offer
```

The tests use the published [VRP fresh-offer vector](https://github.com/vacationrentalprotocol/vrp-spec/blob/a85204031d19715a0dbcd36983192356a5dbb7f4/examples/conformance/offer/01-valid-fresh.json), copied verbatim under `fixtures/` with its fixed clock, and run offline. The original offer passes. Changing `price.agent_total` in the returned offer while keeping the original signature fails with `payload_offer_mismatch`.
