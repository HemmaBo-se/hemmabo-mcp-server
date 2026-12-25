# ADR 0023: The life of a Muse payment

- Status: Proposed. The CEO decides by merging.
- Date: 2026-12-25
- Decides for: `lib/muse-booking.ts`, `lib/muse-payment-truth.ts`, `api/muse-late-payments.ts`, and
  Muse's events in `api/stripe-webhook.ts`.
- Replaces: point 9 of `docs/DECISIONS/2026-12-07-muse-booking-direct-charge.md` in
  `hemmabo-smart-stays` on two counts: the check runs also when the locks are closed, and a payment
  refunded in part is marked for a person (it is still not refunded further).
- Not touched: the locks (`MUSE_BOOKING_ENABLED` and `MUSE_BOOKING_LIVE` stay `false`), the database
  schema, `/acp/*`, the node's `cancel-booking`, prices, terms.

## Rules

1. Stripe's own object is the truth about money. An HTTP status or an event is not. A fact that is
   missing or not recognised is unknown: it confirms nothing and starts no refund.
2. A booking is confirmed only when its PaymentIntent has succeeded, was made by this server for this
   booking and this home, in this key's mode, on the home's own Stripe account, for the exact total and
   currency, received in full, with no platform fee, no transfer and no refund. The write that confirms also
   requires that the hold has not ended, on the database's own clock. A hold that has ended is closed by
   whoever reads the booking first, also when the node's own job is late.
3. A payment is refunded only when its booking has ended without a confirmation, and only when the
   PaymentIntent belongs to that booking. A confirmed booking is refunded by `cancel-booking` alone.
4. A refund is complete when its status is `succeeded` for the whole amount received. A refund can fail
   after it has succeeded, so it is read daily for 35 days, and again before the same guest is charged for
   the same nights, whatever was recorded before. One that is still pending after 10 days is marked for a
   person and still read. The 10 days are our limit, not Stripe's.
5. The locks stop new bookings. They never stop a payment that has already started from being settled.
6. After a request without an answer, an error on the next try proves nothing about the first. Stripe stores
   and replays the result of a request that began to execute, for at least 24 hours; an error before that
   (bad parameter, key, rate limit) is not stored (docs.stripe.com, Advanced error handling). "Not charged"
   is said only when no answer was lost, or when the PaymentIntent itself is read and has taken nothing.
7. A result that the database does not store is logged and counted as `failed`, and the check answers HTTP 500.

## Where a payment stands

`bookings.status` says whether there is a booking. `bookings.refund_outcome`
says where the money is.

| `status` | `refund_outcome.action` | Meaning | Next |
|---|---|---|---|
| no booking | empty | A signed offer | `pending` |
| `pending` | empty | Held 15 minutes; payment under way or unknown | `confirmed`, `cancelled`, `expired` |
| `confirmed` | `confirmed` | Paid and booked. Stripe's refunds are read at once, and again after ten minutes | the two rows below |
| `confirmed` | `confirmed_checked` | No refund found | Only `cancel-booking` changes it |
| `confirmed` | `confirmed_refunded` | A refund was made outside this server. A person decides; read daily | `confirmed_checked` if the refund fails |
| `cancelled`, `expired` | empty | Ended; payment not looked at yet | any row below |
| same | `none` | Nothing was charged and nothing can be | Final |
| same | `intent_cancelled` | The payment was closed at Stripe before it charged | Final |
| same | `refunding` | Written before a refund is asked for | the rows below |
| same | `refund_pending` | Stripe has the refund; read hourly | `refunded`, `refund_requires_action`, `refund_incomplete` |
| same | `refunded` | Succeeded in full; read daily | Final after 35 days, or `refund_incomplete` |
| same | `refund_refused` | Stripe refused to create it, for example no balance. A person is told; asked again with growing pauses | `refunding` |
| same | `refund_requires_action` | Stripe waits for the guest's details. A person is told | `refunded`, `refund_incomplete` |
| same | `refund_incomplete` | Failed, cancelled or partial. A person is told; never refunded again on its own | `refunded` if Stripe shows it |
| same | `unknown` | Not readable for a day, or not this booking's payment. A person is told | any row |

Impossible, and held by the database write itself:

- `cancelled`, `expired` or a hold that has ended to `confirmed`: the confirmation requires
  `status = pending`, `expires_at` in the future and no `refund_outcome`.
- A refund of a `confirmed` booking: every refund first writes `refunding`, which requires an ended
  booking without a recorded payment.
- Two refunds: each write names the version (`rev`) it read, so one of several runs acts. Stripe's list
  of refunds is read before each request, and the same attempt uses the same Idempotency-Key.
- A second charge for the same guest and nights while the first is open: `earlier_payment_unsettled`. Every
  earlier attempt is read, however many there are. More than 20 open or refunded ones by one guest, or more
  than eight seconds to read them, is a refusal and not a guess.

## What a person has to look at

`needs_attention: true` in `refund_outcome` marks it. Every run of the check logs
`muse_payments_need_attention` with the count for as long as one is open, and answers it as
`attention_open`. A check that could not run answers HTTP 500. Nobody is notified by this: an alarm is
package 7.

```sql
select id, status, refund_outcome from bookings
where source = 'muse' and refund_outcome->>'needs_attention' = 'true';
```

## Webhooks

`api/stripe-webhook.ts` ignores events for Muse payments and events on a connected account. It confirmed
on an event without checking amount, currency or account, and marked a partial refund as a cancellation.
Muse reads Stripe instead, on `hemmabo_get_booking` and every ten minutes, so repeated and disordered
events cannot matter.

## Known limits

- A host who refunds in the Stripe Dashboard in the same second as a confirmation can end up with a
  confirmed, refunded booking. Stripe offers no lock across the two. It is found at once or by the check
  after ten minutes, and marked. A refund the host makes later than that is not looked for here.
- A guest who pays inside the hold, but whose payment nobody reads before the hold ends, is refunded and
  not booked. The check runs every ten minutes and `hemmabo_get_booking` reads at once.
- The same guest is recognised by e-mail address. Another address is another guest.
- An Idempotency-Key is not relied on for longer than one run: refunds are read first.
- A Shared Payment Token can carry a referral fee, which is not HemmaBo's commission. This code does not
  read it: ADR 0024, to be decided before real payments.

## Later packages

| Package | Needs | Before |
|---|---|---|
| 2. Dates, price, availability and the terms saved with a booking | This ADR | The first real guest |
| 3. Meta's review environment: full isolation, and a review Meta can do alone (§5.5) | This ADR | Meta's approval |
| 4. Personal data: deletion, purpose, no marketing to Muse guests | 2, and decisions on the terms | The first real guest |
| 5. The host's own yes to Muse, payment permission, referral fee (ADR 0024), and a way out | Decisions on the terms | The first real guest |
| 6. Tool descriptions, support address, documentation | 2 and 3 | The supplement to the application |
| 7. Alarms, reconciliation report, safe shutdown, including reading and cancelling a booking while the locks are closed | This ADR | The first real guest |
| Legal basis for the CEO: terms, privacy policy, processor agreement, Meta's Checkout Terms, the host's approval, 30 days' notice, liability | The CEO | 4 and 5 |

Proof: `src/muse-payment-lifecycle.contract.test.ts` (simulated Stripe and database).
