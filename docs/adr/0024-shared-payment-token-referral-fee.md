# ADR 0024: The referral fee on a Shared Payment Token

- Status: Proposed for live payments. The CEO decides. [Test grant checks](../operations/muse-test-stripe.md) do not activate this proposal.
- Date: 2026-12-25
- Decides for: what has to be read before `hemmabo_book_stay` creates a payment.
- Needed before: the first real payment. Both locks (`MUSE_BOOKING_ENABLED`, `MUSE_BOOKING_LIVE`) stay `false`.

## Two different fees

| | HemmaBo's booking commission | Stripe's referral fee |
|---|---|---|
| What | `application_fee_amount` or a transfer on the payment | Terms that the token's issuer puts on the token |
| Who gets it | HemmaBo | The issuer, for example the agent's operator |
| How much | 0 %. Fixed by the business model | Set by the issuer, 0 to 50 % |
| Where it shows | On the PaymentIntent. This server sends none, and a payment that has one is not confirmed (ADR 0023, rule 2) | On the token, in `referral_fee_details`. Not on the amount the guest pays |

A payment with 0 % commission can still carry a referral fee. The commission check does not find it.

## What Stripe documents

Read 2026-12-25 through Stripe's documentation search: Shared payment tokens, Referral fees
(`docs.stripe.com/agentic-commerce/concepts/shared-payment-tokens/referral-fees`). Private preview: it can change.

- The seller, or its Connect platform, should retrieve the granted token before using it, read
  `referral_fee_details.rate.percentage`, and compare it with what was agreed with the issuer. If it does not
  match: do not use the token, ask for another.
- A zero rate is still explicit terms. An absent field on a helper fixture does not establish access to the private preview or a commercial agreement.
- The issuer names the customer to be invoiced. The seller cannot see on the token who that is, and Stripe
  does not check it.
- The fee is calculated on the captured amount and invoiced afterwards, each month. The guest's amount and
  the payout are unchanged, so the payment itself does not show it.
- For a direct charge made with the platform's key, the fee entry is recorded on the **platform's** account.
  That is HemmaBo's.
- A refund or a dispute does not reverse the fee.

Not known, and to be asked: whether Meta puts terms on its tokens, at what rate, and whom it invoices
(Meta); whether this account can read the terms on a token in the preview (Stripe).

## Proposed check

In `bookNewStay`, after the signed offer is verified and before the booking row and the PaymentIntent exist:

1. Retrieve the granted token with the platform's key (`docs.stripe.com/api/shared-payment/granted-token/retrieve`,
   preview version).
2. Before considering a missing field, establish preview access and who would be invoiced. Until then keep both locks closed.
3. Present, whatever the rate, 0 % too: refuse with its own error code. Nothing is booked or charged.
4. Not readable, or a shape this code does not know: refuse. Unknown is never "no fee".
5. Log the rate and the booking attempt. Never the token.

There is no setting that accepts a rate. Accepting one is a new cost, and needs a decision by the CEO and an
agreement with the issuer that says who pays: the host, HemmaBo or nobody. A later ADR would then name the
issuer and the exact rate, and only an exact match would pass.

## Tests that go with it

No terms; 0 %; 2.5 %; terms without a rate; token not readable; no answer; retrieval succeeds and the
token is then used once. In every refusal: no PaymentIntent, no booking row, and a text that says nothing was charged.

## Why it is not in the first pull request

It is a cost decision, not a payment fault, and the field is in a preview that has not been read from this
account. It belongs to package 5 in ADR 0023.
