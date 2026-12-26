# HemmaBo connector for Muse

Documentation of the MCP server `https://www.hemmabo.com/mcp/muse`: setup, tools, permissions, errors,
limits and the review account.

HemmaBo is vacation rental software. Each host runs a booking website on the host's own domain. The
connector finds those homes, checks dates, and reads the stay offer that the host's domain has signed.
The host is the seller and is paid on the host's own Stripe account. HemmaBo takes no booking commission.

## Status

| Part | Who can use it today |
|---|---|
| Search, availability, host verification, signed offer (4 tools) | Everyone, without an account |
| Payment options, booking, booking status, cancellation (4 tools) | The review account only, in a separate test environment and Stripe test mode |

Without the review key, the four booking tools are not listed, and a call to one of them returns
`agent_transactions_closed`. No real booking or charge can be made through this connector today.

## Setup

| | |
|---|---|
| Server URL | `https://www.hemmabo.com/mcp/muse` (use `www`) |
| Transport | MCP Streamable HTTP, JSON-RPC 2.0 over `POST`. Stateless: no session id and no server-initiated stream |
| Headers | `Content-Type: application/json` and `Accept: application/json, text/event-stream` |
| Authentication | None for the four public tools. The review account sends `Authorization: Bearer <review key>` |
| User account | None. Guests never sign in to HemmaBo |

List the tools:

```bash
curl -s https://www.hemmabo.com/mcp/muse \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Tools and permissions

Classes follow the Muse Connector Guidelines, section 3.2.

| Tool | Class | Side effects |
|---|---|---|
| `hemmabo_search_properties` | Read | None |
| `hemmabo_check_availability` | Read | None |
| `vrp_verify_node` | Read | None. Reads public files on the host's domain |
| `vrp_get_verified_stay_offer` | Write | The host's system may log the enquiry (dates, guests, total) and store the quoted price until the offer expires. Holds no dates, books nothing, charges nothing |
| `hemmabo_get_payment_options` | Write | The same as `vrp_get_verified_stay_offer`. Creates no booking and no charge |
| `hemmabo_book_stay` | **Sensitive write** | Creates a booking, charges the guest's payment token on the host's Stripe account, sends the guest a confirmation e-mail and notifies the host |
| `hemmabo_get_booking` | Write | Settles a payment that finished late: confirms a pending booking whose payment succeeded, or refunds or stops a payment on a booking that already ended. Starts no new charge |
| `hemmabo_cancel_booking` | **Sensitive write** | With `approved_refund_amount`: cancels the booking, requests that refund on the host's Stripe account and notifies the guest and the host. Without it: returns the refund amount and changes nothing |

## Inputs and outputs

Dates are `YYYY-MM-DD`. Totals are in the main unit of the home's own currency, for example SEK or EUR, and
can have decimals. `amount_minor` is the total times 100; a currency without two decimals cannot be paid
through the connector. Fields marked * are required.

### `hemmabo_search_properties`

- **Input:** `guests`*, `checkIn`*, `checkOut`*, `region`, `country`, `amenities`, `excludedAmenities`.
- **Output:** `properties`, the matching homes that are free, with `propertyId`, `name`, `domain`,
  `booking_url`, place and `maxGuests`; and `unavailableMatches`, homes that match but are taken, with a
  reason and other open dates when there are any. The list is not ranked and holds no prices.

### `hemmabo_check_availability`

- **Input:** `propertyId`*, `checkIn`*, `checkOut`*, `guests`.
- **Output:** whether the home is available, a `reason` when it is not (with `reasonCode` for too few nights
  or too many guests), and open windows in `alternativeDates` when there are any.

### `vrp_verify_node`

- **Input:** `domain`*.
- **Output:** whether the domain is a valid Vacation Rental Protocol (VRP) host, with the addresses of its
  discovery file, public keys and offer endpoint. This proves control of the domain. It does not prove who
  owns the home.

### `vrp_get_verified_stay_offer`

- **Input:** `domain`*, `checkIn`*, `checkOut`*, `guests`*, `language`.
- **Output:** `verified`, `fresh`, the all-inclusive total and currency, price per night, availability,
  cancellation terms, expiry time and the booking address on the host's domain. The Ed25519 signature is
  checked against the keys that the host's domain publishes.

### `hemmabo_get_payment_options`

- **Input:** `domain`*, `checkIn`*, `checkOut`*, `guests`*.
- **Output:** the seller, the signed total, the currency, `platform_fee` (0), the cancellation terms, the
  expiry time, and the payment method: a Stripe Shared Payment Token, with the host's
  `network_business_profile` and `amount_minor`.

### `hemmabo_book_stay`

- **Input:** `domain`*, `checkIn`*, `checkOut`*, `guests`*, `quoted_total`*, `currency`*, `guest_name`*,
  `guest_email`*, `payment_token`*, `request_id`*, `guest_phone`, `guest_language`.
- **Output:** `booking_id`, `guest_token` and `status`. A confirmed booking also returns the stay, total,
  seller, payment and cancellation terms.
- **Price protection:** the host's signed offer is read again before the charge. If `quoted_total` differs
  from the signed total, nothing is booked or charged and `price_changed` returns the signed total. A new
  price needs a new approval from the guest.

### `hemmabo_get_booking`

- **Input:** `booking_id`*, `guest_token`*.
- **Output:** `status`, stay, total, currency, seller and cancellation terms. When a payment was taken for a
  booking that was never completed, also `payment`: `refund_status` (see Refund status) and
  `refunded_in_full`, which is true only when Stripe reports the whole refund as succeeded, read now.
  When it could not be read, `refund_status` is `unknown` and `refunded_in_full` is false.

### `hemmabo_cancel_booking`

- **Input:** `booking_id`*, `guest_token`*, `approved_refund_amount`, `reason`.
- **Output:** without `approved_refund_amount`, the refund that a cancellation gives now
  (`quote_only: true`). With it, the result of the cancellation (`quote_only: false`). `refundComplete`
  says whether the whole refund has gone through; `refundPending` and `refundOutstanding` show the rest.
- A `pending` booking cannot be cancelled until its payment is settled. It ends by itself when the hold ends.

A booking cannot be changed to other dates through the connector.

## Booking flow

1. `hemmabo_search_properties` finds homes for the place, dates and guests.
2. `hemmabo_get_payment_options` returns the seller, the signed total and the terms to show the guest.
3. The guest approves. Muse obtains a Stripe Shared Payment Token for that seller and amount.
4. `hemmabo_book_stay` books and charges in one call.
5. `hemmabo_get_booking` reads the status. `hemmabo_cancel_booking` is called once for the refund amount
   and once more with the amount that the guest approved.

### Booking status

| Status | Meaning |
|---|---|
| `confirmed` | Paid and booked |
| `pending` | The payment is in progress or needs authentication. `next_action` holds Stripe's step when there is one, on every read and on a repeated call. The dates are held for 15 minutes. The booking is confirmed when Stripe shows the payment as succeeded, for this booking, in the signed amount and currency and with nothing refunded, on the next `hemmabo_get_booking` call or in a check every ten minutes |
| `cancelled`, `expired` | The booking was cancelled, or the 15 minutes ran out. A payment that succeeded inside the 15 minutes and was read later is still booked when the dates are free: `expired` then becomes `confirmed`. Every other payment without a booking is refunded in full on the host's Stripe account, on a `hemmabo_get_booking` call or in the ten-minute check, however late the payment is |

### Refund status

For a payment that was taken without a confirmed booking, or that was refunded while the booking was confirmed.
On a confirmed booking, and on a pending one whose payment has been refunded, `refund_state` says how the refund stands at Stripe (`refunded`, `partly_refunded`,
`refund_pending`, `refund_requires_action` or `unknown`), `paid_in_full` is `false` when a refund is known, and
`message` says it in words. A refund never cancels the booking by itself: the host decides.

| `refund_status` | Meaning |
|---|---|
| `being_settled` | The payment went through and it is not decided yet whether the booking can still be made. It is decided within about an hour: booked, or refunded in full |
| `refunded` | Stripe reports the whole refund as succeeded |
| `refund_pending` | The refund is requested or on its way. It is not complete yet |
| `refund_needs_follow_up` | The refund was refused, failed, was cancelled, needs the guest's details, covers a part only, or has been on its way for more than ten days. On a `confirmed` booking: the payment was refunded outside this connector. It is marked for a person |
| `payment_needs_follow_up` | The booking is `confirmed`, but its payment at Stripe is not the one the booking says. It is marked for a person |
| `unknown` | Stripe's records could not be read, or contradict each other: whether a payment went through, or has been paid back. After a day it is marked for a person. It is read again until it is known |

### Retries

One `request_id` with one `payment_token` is one attempt: at most one booking and one payment. If an answer is
lost, repeat the call with the same values. The connector then returns the booking that the first call made,
with `repeated_call: true`, and charges nothing more. If the attempt has ended without a booking,
`attempt_ended` says so. Use a new `request_id` only for a new attempt that the guest has approved.

While an earlier payment by the same guest for the same nights could still go through, or is not yet refunded, a
new attempt returns `earlier_payment_unsettled` and charges nothing. Stripe is read on each attempt. The same
holds after the host has cancelled a confirmed stay for overlapping nights: a new attempt is possible when
Stripe shows the whole payment refunded. What the host refunds is the host's decision.

When an answer from Stripe was lost and its records show no payment, the attempt stays unresolved and is marked
for a person. A guest who was never charged can then need help before a new attempt for those nights is possible.

If Stripe does not answer clearly, the connector sends the same request once more. If the outcome is still unknown, it
returns `payment_outcome_unknown` with `booking_id` and `guest_token`. The guest may have been charged. Read
the outcome with `hemmabo_get_booking`.

## Errors

A tool error has `isError: true` and a JSON body. The booking tools return `error`, a code from the table
below, and `message`. The four public tools return `error` as a sentence, with `details` for invalid
arguments.

| Code | Meaning |
|---|---|
| `invalid_arguments` | A field is missing or has the wrong form |
| `agent_transactions_closed` | The booking tools are closed for this caller |
| `review_domain_only` | The review account books only the review home |
| `offer_unavailable` | The host's signed offer could not be read |
| `offer_not_verified` | The host's domain gave no verified offer that can be booked. `blocked_reason` says why when it is known |
| `not_available` | The dates are taken or the stay is not possible. This call charged nothing |
| `price_changed` | The quoted total is not the signed total. This call charged nothing |
| `host_payment_account_missing` | The host has no connected Stripe account |
| `host_payment_account_mode` | The host's Stripe account is in another mode than the server |
| `host_payment_account_not_ready` | The host's Stripe account cannot take payments yet |
| `host_payment_account_unreadable` | The host's payment account could not be read |
| `currency_not_supported` | The home's currency does not have two decimals. This call charged nothing |
| `network_profile_missing` | The host has no Stripe profile id for payment tokens |
| `payment_not_configured`, `live_mode_not_enabled` | Payment is not enabled on the server |
| `earlier_payment_unsettled` | An earlier payment by this guest for these nights could still go through, is not refunded in full, or has an outcome that is not known. This call charged nothing. See Retries |
| `property_unreadable` | The home could not be read. This call charged nothing |
| `dates_locked`, `lock_failed` | The dates could not be held, for example while another call books them. This call charged nothing |
| `booking_not_created` | The booking could not be created. This call charged nothing |
| `payment_token_wrong_seller` | The payment token belongs to another seller. This call charged nothing |
| `payment_failed` | Stripe did not take the payment. No booking was made |
| `payment_outcome_unknown` | It is not known yet whether the guest was charged or the booking confirmed. See Retries |
| `attempt_ended` | An earlier call with the same `request_id` and token has ended and holds no booking now |
| `request_id_reused` | The `request_id` and token were already used for another stay. This call charged nothing |
| `paid_not_confirmed` | The payment succeeded but the booking could not be confirmed. The full amount is to be paid back; `refund_status` says how far the refund has come. See Refund status |
| `booking_ended` | The payment went through and the booking was confirmed, and then it was cancelled, before this answer. It holds no dates. `payment` says what is known of the refund |
| `booking_state_unknown` | The booking's status could not be read or stored just now. Do not continue the payment. Read it again with `hemmabo_get_booking` |
| `booking_not_found`, `booking_unreadable` | No booking matches the id and guest token, or it could not be read. If an earlier call was made, it can have been charged: send the same call again |
| `cancel_not_configured`, `cancel_refused` | The cancellation was not made |
| `cancel_unreachable` | No clear answer, so the outcome is unknown. Read the status with `hemmabo_get_booking` before trying again |
| `PAYMENT_ORIGIN_UNKNOWN` | No payment is recorded on the booking, for example while it is pending. Nothing was changed |
| `INVALID_APPROVED_REFUND` | `approved_refund_amount` is not a valid amount. Nothing was changed |
| `TEST_MODE_ONLY`, `DIRECT_CHARGE_SURCHARGE_UNSUPPORTED` | This booking cannot be cancelled through the connector. Nothing was changed |
| `INVALID_STATE_TRANSITION`, `BOOKING_CHANGED` | The booking's status does not allow the cancellation, or it changed meanwhile |
| `REFUND_CHANGED` | The refund is no longer the approved amount. Ask for the amount again |
| `PAYMENT_UNKNOWN`, `REFUND_POLICY_UNKNOWN`, `CHECK_IN_TIME_UNKNOWN` | A fact needed for the refund could not be read. Nothing was changed |

HTTP errors:

| Status | Meaning |
|---|---|
| 400 | Invalid JSON-RPC request or unsupported `MCP-Protocol-Version` |
| 403 | The browser origin is not allowed |
| 405 | Wrong HTTP method, or a `GET` that asks for an event stream |
| 429 | Rate limit reached. Wait the number of seconds in `Retry-After` |
| 500, 504 | Internal error or time limit. For a booking, repeat the call with the same `request_id`; for a cancellation, read the status first |

An unexpected error inside a tool is a JSON-RPC error `-32603` with HTTP status 200. The same advice applies.

## Rate limits

Tool calls are limited per source IP address, by default 60 per minute. The review account has the same
limit. `initialize` and `tools/list` are not limited.

## Review account

The review key is given to Meta only through the submission portal. It is never published here.

- **Sign-in:** send the key as `Authorization: Bearer <review key>`. There is no SMS code, e-mail code,
  magic link or multifactor step.
- **Isolation:** the account has its own database and uses Stripe test mode. It cannot make a real booking
  or a real charge.
- **Home:** the account can book only the review home. Its price and availability come from the home's
  public signed offer, so choose dates that `vrp_get_verified_stay_offer` shows as available. Dates of an
  earlier test booking are taken until it is cancelled. The home's domain is given with the key.
- **Checkout without a real charge:** the account accepts only Stripe test mode payment tokens. A test token
  is created on the review home's Stripe test account, which the review key does not open. HemmaBo gives a
  test token for the chosen stay on request to [support@hemmabo.com](mailto:support@hemmabo.com).
- **Known limit:** the review home does not have a Stripe profile id of its own yet. The
  `network_business_profile` returned to the review account is a placeholder.

## Data

The four public tools receive no guest contact details. For a booking, the connector receives the guest's
name, e-mail address, optional phone number and language, the stay, and a single-use payment token. It uses
them to make the booking with the host, charge the payment on the host's Stripe account, send the
confirmation and give the host the booking. The connector never receives card numbers.

The host is the controller of guest data, and HemmaBo is the host's processor. See the
[privacy policy](https://www.hemmabo.com/privacy), sections 8 and 11, and the
[terms](https://www.hemmabo.com/terms).

## Regions

A home is searchable when its host has published it. Coverage depends on the hosts, not on the guest's
country. Prices are in the home's own currency.

## Support

Technical and security contact: [support@hemmabo.com](mailto:support@hemmabo.com).
