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
   currency, received in full, with no platform fee, no transfer and no refund. The charge must say the same as
   the PaymentIntent, field by field: taken, whole, in that currency, for that payment, on nobody else's behalf.
   A fact that is missing or contradicts another is asked for again. Money that is not the host's alone is for a
   person to look at and is never paid back automatically. Stripe's own processing fee is not meant here: it is
   the host's. `hemmabo-smart-stays` decides the same before it sends anything, and
   `contracts/muse-payment-vectors.json` is one file in both.
   - The order of the questions is part of the rule: is it this booking's payment; is all of the money the
     host's (no fee, no other recipient, on the PaymentIntent and on its charge); is every fact there, and do
     the two agree; is anything paid back; the currency; the amount. A wrong amount or currency is therefore an
     answer only when nothing else is wrong, and only then may the payment be paid back automatically.

   It is confirmed under a live
   lock on its dates (`booking_locks`), and the database's own guard has the last word on the calendar.
   - While the hold runs, on the database's clock: at once.
   - After the hold: only when Stripe's `payment_intent.succeeded` event shows that the payment was taken
     before the hold ended, the dates are locked and read again, and the guard accepts the write.
     `PaymentIntent.created` is not used. The dates are never held for this: whoever books them first has
     them, and the late payment is paid back. An answer that is missing is asked for again for an hour, then
     the payment is paid back. A hold that has ended is closed by whoever reads the booking first.
3. A payment is refunded only when its booking has ended without a confirmation, and only when the
   PaymentIntent belongs to that booking and rule 2 does not make it a booking. What cannot be read whole, or
   contradicts itself, is read again and pays nothing back. A confirmed booking is refunded by `cancel-booking` alone.
4. A refund is complete when its status is `succeeded` for the whole amount received, and when the refunds and
   the payment's charge say the same (`refundsOn`): each refund in the payment's currency, of its charge when it
   names one, with an id of its own; together what the charge says is paid back; and the charge's own yes or no
   to `refunded` in line with it. A refund that was seen before and is no longer on the list makes the list
   incomplete. Anything else is `unknown`: the guest is not told that the money is back, no new charge is made
   for the same nights, and no second refund is asked for. A refund can fail
   after it has succeeded, so it is read daily for 35 days, then at least monthly once the stay is over, and again
   before the same guest is charged for the same nights, whatever was recorded before. One that is still pending after 10 days is marked for a
   person and still read. The 10 days are our limit, not Stripe's.
   - A refund recorded as complete is called complete only while the last look verified it. A look that fails,
     or that contradicts itself, makes the answer `unknown` at once (`unread_since`): `refunded_in_full` is
     false, what was recorded stays, and the next look is planned. It is `refunded` again when Stripe shows it.
     A guest who asks makes a look of their own, however long ago the refund was made. A person is told when
     the refund has failed, or when it has been unreadable for a day.
   - What was found and could not be stored is still what was found: the guest gets that answer, never the older
     one in the database, and the next check stores it. An ended booking whose payment cannot be read says
     `unknown`: silence would read as "nothing was taken".
5. The locks stop new bookings. They never stop a payment that has already started from being settled.
6. After a request without an answer, an error on the next try proves nothing about the first. Stripe stores
   and replays the result of a request that began to execute, for at least 24 hours; an error before that
   (bad parameter, key, rate limit) is not stored (docs.stripe.com, Advanced error handling). "Not charged"
   is said only when no answer was lost, or when the PaymentIntent itself is read and has taken nothing.
   - A status is not that proof, `canceled` neither (`shownUnpaid`). The PaymentIntent must be this booking's, say
     that 0 was received, and have no charge or its own failed one. A missing amount is not 0. The same goes for the
     answer to our own cancellation: one that does not show it is followed by one new read, and if that does not
     show it either the payment stays open, no new charge is made, and it is read again.
7. A result that the database does not store is logged and counted as `failed`, and the check answers HTTP 500.
   So does a check that did not reach every payment that was due (`unfinished`, `longest_wait_min`, log
   `muse_sweep_behind`).
8. After a lost reply, check the host's whole payment list at least twice, at least five minutes apart,
   starting 30 minutes after the attempt. A list is whole only when every page is complete, no page repeats
   and the last page explicitly ends the list. An unidentified sale blocks a retry. Two empty lists still
   cannot distinguish a request that never arrived from a payment whose reply was lost. Keep the attempt
   open for recovery, mark it for review and block a new charge. This can delay a genuinely unpaid guest.
   A known pre-execution refusal or a request that was never sent can be retried. Two explicit
   rate limits need a Stripe-Rate-Limited-Reason header on both responses and no payment reference.
   A timeout or a missing header leaves the attempt unresolved (https://docs.stripe.com/rate-limits).
   For a canceled payment require the identified intent, its expanded entry on the account and positive
   proof of cancellation from the cancellation request or a matching `payment_intent.canceled` event.
   Check the account's success events too. An unreadable or conflicting result blocks a new charge.
   Save the verified cancellation against the intent and account, and compare the prior intent id and
   payment record version in the same database write.
9. The guest is told what the database holds now, never what an old copy said. A step to complete a payment
   is given only for a booking whose hold is running. When that cannot be read: `booking_state_unknown`.
   The status is read last, after Stripe, so a booking cancelled while the answer is made is not called confirmed.
10. A confirmed booking is read at Stripe at once, before its receipt is asked for. The receipt row is
   written as `cancelled` (held) before the confirmation and set to `pending` when Stripe shows no refund.
   `confirmed_checked` is written after that, so a receipt that could not be let go is tried again.
   A partial refund cancels nothing, and money already paid back is never paid back again. Refunds are added
   up only when each has its own id and belongs to the payment, and the sum must agree with the charge.
   A receipt that still waits is held again when a refund is found.
11. Refunds a host makes later are looked for as long as the booking exists: after ten minutes, then at a
   pause that grows to a day, and from 35 days after check-out every 30 days. There is no last day, because
   Stripe sets no time limit for a card refund. A confirmed booking from before this check has no record of
   it; it has a queue of its own and gets one at its first look.

12. What is known of a payment and its refunds is never dropped (`KEPT`): the ids, the amounts, the attempt and the
   refunds go with every later version of `refund_outcome`, also when the look that writes it could not read the
   payment or found another's. A refund that was recorded and is not shown now makes the answer `unknown`, and none
   is asked for again. A new attempt is made only after Stripe refused the last one. A booking for which a refund
   has been asked for is never confirmed late.
13. One rule decides a new charge (`mayChargeAgain`), and it says no unless one of two things is shown: the whole
   earlier payment is paid back, read at Stripe in this call, or nothing was charged and nothing can be, and no look
   has ever shown money (`moneySeen`). The first answer or event that shows money is written down at once
   (`money_seen_at`), also while the booking is still pending, and is never taken away. After that no answer, and no
   number of them, closes the payment as never made: `saveOutcome`, the only writer, stores `unknown` for a person
   instead. A payment's id counts wherever it is held, on the booking or in the record; two different ids are
   unknown. The same guest and overlapping dates also trigger a read-only check after the host cancels
   a confirmed stay. Only a verified full refund then permits another automatic payment. The host retains
   control of that cancellation and refund, including a partial or non-refundable cancellation.
14. A booking is confirmed only on the version of `refund_outcome` that was read before Stripe was asked for the
   payment and its refunds. The database checks that in the statement that sets `confirmed` (`confirmPaid`,
   `sameVersion`): the same `rev`, or no `rev`, or no record at all, as it was read. Whatever somebody else has written
   since, a refund, a problem or a cancellation, therefore stands, and nothing is confirmed. Such a conflict is not an answer
   about the payment: it ends nothing and pays nothing back. The booking and Stripe are read again, up to three times, and
   decided anew; after that the next look does it. This holds for the first call, the same call again, the guest's
   question, Stripe's event, the scheduled check and a late confirmation.
   The first call reads the payment's refunds before it confirms, because Stripe's answer to the charge can be old.
   A refund that succeeded, waits or needs a step, whole or in part, never confirms a booking. One that failed or was
   canceled does not stop it: the money is the host's. Its record goes with the booking. The guest is told of a refund
   on a booking that is still pending as Stripe shows it.
15. Money that Stripe has shown is written on the booking, with the payment's id, before anything else is asked or
   answered (`keepMoney`, `noteMoney`). This holds for the answer to the charge, an event, a list, a look, and the
   answer or the refusal to a cancellation. A write that fails is tried three times. Once the charge has been sent, no
   answer says that nothing was charged unless Stripe showed that, and every answer about an unknown outcome has the
   booking's id and guest token, also when the booking cannot be read or our own code fails.
   An error naming a paid intent must identify this attempt, property, mode and checkout before
   the guest is told it succeeded. A payment awaiting authentication is recorded with its account
   and id in the versioned record as well as in the booking's payment column. "This call charged
   nothing" is said only by a call that sent no charge, and it says nothing about an earlier call.

## Where a payment stands

`bookings.status` says whether there is a booking. `bookings.refund_outcome`
says where the money is.

| `status` | `refund_outcome.action` | Meaning | Next |
|---|---|---|---|
| no booking | empty | A signed offer | `pending` |
| `pending` | empty | Held 15 minutes; payment under way or unknown | `confirmed`, `cancelled`, `expired` |
| `pending` | `waiting` with `money_seen_at` | As above, and Stripe has shown money. With the refunds that were seen. It decides nothing but that this is not forgotten | `confirmed`, `cancelled`, `expired` |
| `confirmed` | `confirmed` | Paid and booked. Stripe's refunds are read at once, and again after ten minutes | the two rows below |
| `confirmed` | `confirmed_checked` | No refund found at the last look | `confirmed_refunded`, or `cancel-booking` |
| `confirmed` | `confirmed_refunded` | A refund was made outside this server. A person decides; read daily | `confirmed_checked` if the refund fails |
| `confirmed` | `payment_differs` | The payment at Stripe is no longer the one the booking says. A person decides; read daily, and nothing is paid back | `confirmed_checked`, `confirmed_refunded` |
| `cancelled`, `expired` | empty | Ended; payment not looked at yet | any row below |
| same | `waiting` | Looked at; nothing known yet | any row below |
| `expired` | `confirming` | Paid. Whether it was in time, or the dates are free, is being read; at most an hour | `confirmed`, `refunding` |
| same | `none` | Nothing was charged and nothing can be | Final, unless a Stripe event says otherwise: then read again |
| same | `intent_cancelled` | The payment was closed at Stripe before it charged | Final |
| same | `refunding` | Written before a refund is asked for | the rows below |
| same | `refund_pending` | Stripe has the refund; read hourly | `refunded`, `refund_requires_action`, `refund_incomplete` |
| same | `refunded` | Succeeded in full; read daily for 35 days, then at least monthly once the stay is over | `refund_incomplete` if it fails |
| same | `refund_refused` | Stripe refused to create it, for example no balance. A person is told; asked again with growing pauses | `refunding` |
| same | `refund_requires_action` | Stripe waits for the guest's details. A person is told | `refunded`, `refund_incomplete` |
| same | `refund_incomplete` | Failed, cancelled or partial. A person is told; never refunded again on its own | `refunded` if Stripe shows it |
| same | `unknown` | Not readable for a day, or not this booking's payment. A person is told | any row |

Impossible, and held by the database write itself:

- `pending` or `expired` to `confirmed` over a record that is newer than the one the decision was made on (rule 14).
- `cancelled` to `confirmed`. `expired` to `confirmed` with a refund asked for: that confirmation requires
  `status = expired` and the version (`rev`) that was read, before `refunding` is written.
- Two bookings on the same nights: the lock, and `guard_paid_booking_availability` in the write.
- A refund of a `confirmed` booking: every refund first writes `refunding`, which requires an ended
  booking without a recorded payment.
- Two refunds: each write names the version (`rev`) it read, so one of several runs acts. Stripe's list
  of refunds is read before each request, and the same attempt uses the same Idempotency-Key.
- A second charge for the same guest and nights while the first is open: `earlier_payment_unsettled`. Every
  earlier attempt is read, however many there are. More than 20 open or refunded ones by one guest, or more
  than eight seconds to read them, is a refusal and not a guess.

## Rebooking and reconciliation (2026-12-28)

The submitted discovery surface is unchanged. The booking, live and review switches stay closed.
Rule 13 determines eligibility. A guest with a verified full refund can rebook immediately with
a fresh approval of the replacement stay. There is no 35-day waiting period. The 35-day clock
only affects future checks. An unattended new token gets `approval_required`. The isolated pilot and private test form can consume approval. It binds the seller, account, profile, dates, party, price,
currency, terms, guest and request. The server rechecks the offer and the earlier payments under
the date lock. The private form rejects a duplicate decision. A booking retry in the existing
pilot still returns the original result.

### Guest approval in the isolated checkout

Run `node --import tsx scripts/muse-checkout-demo.mjs` locally. The printed loopback address
serves only synthetic data. It cannot initiate a connection. Opening the form only prepares a
review. Check the total, host label, dates, party size and cancellation terms, then approve
explicitly or decline. Both decisions spend the same single-use review. An indeterminate
result must be reconciled before another attempt. A matched processing payment returns 202.

`checkoutView` takes trusted server state. Keep the booking input, token, test account and
database outside the browser. The guest session must be authenticated, have a fixed expiry
and a random ID, and use an independent high-entropy server secret. Use same-origin HTTPS
and a Secure, HttpOnly, SameSite=Strict cookie outside loopback. Use `redisApprovalStore`
with an isolated primary and restricted credentials for multiple instances. It stores keyed
digests with a deadline and compares and deletes atomically. The deadline is the earliest of
the original offer expiry, the session expiry and ten minutes. The form only supports test
keys, a synthetic seller and terms it can show in full. No registration on a public route or
connector is part of this test. Never present the synthetic seller as a real merchant.

A later reversal remains possible, including after a newly authorized stay. Follow the old
payment separately. Never cancel the new stay to clear an old balance. Monitor the original
intent and its connected account, including when the intent ID survives only in the saved
outcome. Check all refunds on that intent again. A contradictory historical amount or currency
keeps the case open for review. Only a full independently completed refund that agrees with the
original booking, current charge and entire known refund list may reconcile it. The old facts
are retained in `reconciled_from`.

## What a person has to look at

`needs_attention: true` in `refund_outcome` marks it. Every run of the check logs
`muse_payments_need_attention` with the count for as long as one is open, and answers it as
`attention_open`. The cron also answers HTTP 500 on an open alert. An unresolved count, unfinished work,
a sweep failure and authenticated Connect failures each raise a separate operator signal.
A flag never proves repayment.

### Operator delivery

Use a dedicated, private, persistent Redis REST inbox, separate from the booking database,
guest approval store and request caches. Supply `MUSE_ALERT_REDIS_REST_URL` and
`MUSE_ALERT_REDIS_REST_TOKEN` to the server and the trusted operator console only. Use
an isolated inbox per deployment and permit only the required operations on `muse:ops:v1`.
No fallback to a shared store. No new cron. A healthy sweep makes no alert request.

- On an attended operator machine, run `node --import tsx scripts/muse-alerts.mjs watch`.
  It checks every minute, rings and displays an opaque receipt while an alert is outstanding.
  Use `list` for one read. Exit 0 means no unread signals, 1 means unread, 2 means unavailable.
- Check the indicated environment. For `connect` review Stripe retries, destination and key
  mode. For `sweep` check database health and the cron response. For `unfinished` inspect the
  queue. For `attention` follow the ledger procedure below. A signal names the category only.
- After taking responsibility, run `node --import tsx scripts/muse-alerts.mjs ack RECEIPT`.
  This records the latest acknowledgement per category. A later signal replaces the receipt,
  including one arriving mid-acknowledgement. Re-read if it changed. An unresolved payment
  will raise the alarm again. No acknowledgement changes booking or payment data.

An inbox write is only a queued signal. An unavailable inbox leaves the original failure
visible with HTTP 500 and logs `muse_alert_delivery_failed`. The console rings if it loses
access. Before relying on it, test a real isolated end-to-end handoff to an attended operator
and verify the acknowledgement, a failed delivery and recovery. The offline contracts use
simulated REST responses. No operator service or external messages are enabled by this PR.

For expired or cancelled unconfirmed attempts, `refund_outcome.follow_up` is rebuilt on each
version. Outstanding amounts are minor units, net of successful refunds only. A pending
amount still belongs in the balance. Read these records only as a trusted operator.

| Step | Next action |
| --- | --- |
| track_existing | Follow the same refund ID. Never submit another one while it is pending. |
| customer_action | The guest completes the provider's requested step. Never collect bank details in chat. |
| verify_payment | No actionable amount. Reconcile ownership, intent, charge, currency and history with the host. |
| host_review | Host checks the latest ledger for any pending or external return, then handles only the remaining balance. |

On every change re-read the host account and full ledger. Keep a partial refund open.
No automatic replacement for a failed or cancelled refund. An external repayment outside
Stripe cannot be inferred. It requires separate evidence and must stay open in this tracker.

```sql
select id, status, refund_outcome->'follow_up' as follow_up,
       refund_outcome->>'action' as action, refund_outcome->>'next_check_at' as next_check
from bookings
where source = 'muse'
  and (refund_outcome->>'needs_attention' = 'true' or refund_outcome->'follow_up' is not null)
order by next_check, id;
```

## Webhooks

An authenticated success event is saved as evidence immediately. For `payment_intent.succeeded`, `charge.refunded`,
`charge.refund.updated` and `refund.*` on a connected account, `api/stripe-webhook.ts` finds the Muse
booking, checks that the account is its host's, and reads the payment at Stripe (`settleFromEvent`). Late,
repeated or disordered events alone cannot confirm a stay or start a refund. Unauthenticated events are refused.

| What happens | Answer to Stripe |
|---|---|
| The payment was read whole and the booking is settled, or the payment is still under way | 200 |
| The payment, its refunds, its account or the calendar could not be read or decided, or a result could not be stored (a refund found, or a receipt let go) | 500. Stripe sends the event again, for up to three days (docs.stripe.com/webhooks). Nothing is confirmed on what is missing |
| Another account's event, another sale, or a type we do not use | 200, nothing read or changed |
| A signature that is not valid | 400, nothing read or changed |

The check every ten minutes goes on beside this and settles the same payments if the event never comes again.

**Not switched on.** Events on hosts' accounts need an endpoint of their own in Stripe ("Connected accounts"),
and its separate signing secret in `STRIPE_CONNECT_WEBHOOK_SECRET`. Use the existing
`/api/stripe-webhook` in an isolated test deployment with a test key and a dedicated test
database. Select only `payment_intent.succeeded`, `charge.refunded`, `charge.refund.updated`,
`refund.created`, `refund.updated` and `refund.failed`. Never reuse the platform secret.
Check a Stripe-signed delivery, retry and refund on that same test account before launch.
The handler verifies the original bytes, destination, account scope, timestamp and mode.
An opposite-mode event is ignored. The ten-minute check remains independent of delivery.

## Known limits

- Until the Connect endpoint exists, a refund the host makes is found by the check: within about a day, or a
  month for a stay that ended more than 35 days ago. Stripe offers no lock across a refund and a confirmation:
  a refund made after our last look, and written down by nobody before the booking is confirmed, is found by the look that follows
  at once, before the receipt. The booking is then `confirmed_refunded`, and a person decides.
- Between our look at Stripe and the node sending the receipt a refund can still be made. The node looks
  again right before it sends as of `hemmabo-smart-stays` #4176; a refund made after that last look,
  while the e-mail is handed over, cannot be stopped.
- A confirmed booking that carries the node's own cancellation record is left to the node. After the node has
  cancelled one, `hemmabo_cancel_booking` says how the refund stands; `hemmabo_get_booking` says `cancelled` and
  nothing of that refund.
- A booking can be cancelled after its status was read and before the answer arrives.
- A refund shown as completed can subsequently be reversed. Rechecking before a new attempt cannot
  prevent a reversal after that check. Track the outstanding balance, mark the reversal for follow-up
  and keep it visible in the simulated ledger. The host manages refunds on previously confirmed stays.
- When the original request never reached Stripe and no rejection can be verified, the guest may need
  help before trying the same dates again. The database and logs mark unresolved cases. Delivery of
  alerts to a person is a separate launch requirement.
- When the first look cannot be stored, the receipt is held until the next check.
- Stripe's events have whole seconds: a payment in the hold's last second counts as late. Stripe lists events
  for 30 days. A payment first read after that is paid back.
- If the key may not read events, no payment is booked late: it is paid back after an hour.
- A guest whose late payment is under review reads `expired` with `refund_status: being_settled`.
- The same guest is recognised by e-mail address. Another address is another guest.
- An Idempotency-Key is not relied on for longer than one run: refunds are read first.
- A Shared Payment Token can carry a referral fee, which is not HemmaBo's commission. This code does not
  read it: ADR 0024, to be decided before real payments.

## Outside this repository

The node changes in `hemmabo-smart-stays` #4176 have merged. They recheck refunds before
sending the receipt and host notice, exclude held rows and suppress a late host notice.
The joint test exercises the paired implementations with simulated services.

| Remaining check | Where | Why |
|---|---|---|
| An attended inbox and acknowledgement drill | Isolated operations environment | Verify actual delivery and response |
| Private test session and one-time store | Isolated test checkout | Verify cross-instance consent with the deployed store |
| An endpoint for connected accounts, and `STRIPE_CONNECT_WEBHOOK_SECRET` | Stripe and Vercel, by the CEO | Refunds found at once instead of by the check |
| Check that the key may list events on a host's account | Stripe | Rule 2 after the hold |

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

## How long the check takes

The offline sweep runs every ten simulated minutes with a ten-second budget. Each
simulated provider request takes 50 to 350 ms. Every fourth run loses all answers
after the first twelve calls. Three of the ended bookings have a successful payment
that must be returned. The other ended payments remain in processing throughout.

The sweep gives known processing intents a separate turn, with both a rotating
position and the oldest due row. Missing or different reasons stay in the other
retry queue. With multiple queues the rotating position follows the ten-minute
clock independently of how many queues are open. With a single queue the stride
visits every position in one cycle for a stable population.

Run `node --import tsx scripts/muse-load.ts --ended 5000 --confirmed 5000` for the
largest case. Leave out `--signed-deliveries` to measure the scheduled fallback.
All times below are simulated hours from the first scheduled run, rounded to one
decimal. The measurements exclude database latency and bank processing time.

### Before prioritizing first checks

The original 6,000-booking run took 120.2 hours to return the last of the three
payments and used 41,575 provider calls. Separating known processing intents from
unanswered reads reduced this to 44.2 hours and 14,044 calls. The smaller runs
changed from 2.8 to 4.2 hours for 998 bookings and from 8.7 to 9.0 for 2,000.
The previous scheduler in the table below already had separate retry queues.

### Prioritizing first checks

Only ordinary scheduled runs with an explicit test or live scope use the new
order. Review, pilot and guest approval paths keep their previous behavior.
A pending hold due for a check also keeps the previous order for that run.

- When more than 200 ended bookings await an initial check alongside other
  work, they get four sequential turns per cycle. Each other open queue
  retains its turn. All turns share the deadline, cursor and set of seen IDs.
- With more than 200 due confirmations, one additional database read selects
  at most 200 IDs, statuses and property IDs awaiting a first complete check.
  One of the three places in each confirmed batch can use this list. The
  moving and oldest-due places remain. Settlement reads the current booking
  again. The additional read gets a timeout of one tenth of the remaining
  budget. A failed extra read increments `failed` and regular work continues.

| Ended + confirmed | Scheduler | Last first attempt | Last first answer | Last of three refunds |
|---|---|---:|---:|---:|
| 499 + 499 | Previous | 6.5 | 10.2 | 4.2 |
| 499 + 499 | Prioritized | 6.5 | 10.0 | 3.3 |
| 1,000 + 1,000 | Previous | 13.3 | 20.7 | 9.0 |
| 1,000 + 1,000 | Prioritized | 13.3 | 20.8 | 6.0 |
| 5,000 + 1,000 | Previous | 44.2 | 44.2 | 44.2 |
| 5,000 + 1,000 | Prioritized | 29.7 | 36.3 | 26.8 |
| 5,000 + 5,000 | Previous | 68.2 | 241.5 | 45.3 |
| 5,000 + 5,000 | Prioritized | 67.2 | 99.7 | 26.8 |

The last first answer for 2,000 bookings moved one ten-minute run later.
For 6,000 bookings the prioritized run used 11,524 simulated provider calls.
For 10,000 the count fell from 76,551 to 31,612. All bookings received an
answer. Exactly three refunds completed, 4,997 processing intents stayed
open and 4,687 records were flagged for a person, previously 5,261. Flags
alone do not prove delivery. These figures describe a fixed synthetic load.
Production throughput and delivery still require separate verification.

To check whether the result depended on the interruption pattern, the same
10,000 rows and seed were exercised with each of the four possible start
positions. The second column measures the time until all three refunds.
The third measures when every payment first had an answer.

| First interrupted run, counting from 1 | Refunds (hours) | All first answers (hours) |
|---|---:|---:|
| 1 | 27.8 | 101.8 |
| 2 | 27.7 | 101.5 |
| 3 | 28.5 | 100.8 |
| 4 (default) | 26.8 | 99.7 |

For the first three variants, replace the comparison against 3 in the
simulator's `run % 4` condition with 0, 1 or 2 in a temporary local copy.
The sweep can still take more than a day when deliveries fail. Keep the
signed delivery and alert channels under independent observation.

The R2 contract covers all three refunds and first attempts in at most 288
runs of the 6,000-booking fixture. A separate case with 600 failed database
writes in front of a later payment reached that payment in 73 runs. The
scheduled priority contracts exercise page boundaries, failure of the optional
read, scope isolation and the deadline in the same third-review test file.

Proof: `src/muse-payment-lifecycle.contract.test.ts`, and `src/muse-payment-third-review`, `-fourth-review`,
`-fifth-review`, `-sixth-review`, `-seventh-review` and `-eighth-review.contract.test.ts`, and `src/muse-payment-one-gate.contract.test.ts` (rule 13:
every combination of truth, record and two answers, 4 704 of them, counted at the simulated Stripe) and
`src/muse-payment-versioned-confirm.contract.test.ts` (rule 14: a refund, a second look, a cancellation or taken dates
before every statement and every call to Stripe of every way to confirm) and
`src/muse-payment-first-answer.contract.test.ts` (rule 15: a fault at every step after the money was taken, in ten ways,
with four later stories, counted in the simulated Stripe's own ledger), on
`src/muse-payment-world.ts` (simulated Stripe and database). Together with the real code of `hemmabo-smart-stays`:
`scripts/muse-joint-test.mjs` there, and `scripts/muse-before-after.mjs` there compares the twelfth review's tests
against both pairs of versions. The retry check counts every balance above one stay at retry time
and after recovery, including interrupted requests and failed writes. A refund that failed after a
new payment began is reported separately. An alert recorded in the database does not repay the guest.

## Signed deliveries with a backlog

Run `node --import tsx scripts/muse-load.ts --ended 5000 --confirmed 5000 --signed-deliveries`.
This creates 10,000 synthetic bookings. Three have late successful payments and 5,000 newer
success events are on the same simulated account. Deliver just the three signed events,
then repeat them twice. These are nine deliveries, not 10,000 simultaneous requests.

The unbounded history lookup reached the time limit on the third delivery after
160 provider requests in total. Two refunds had completed at that point. With a signed
success timestamp the first query now asks Stripe for that second, on the host account,
and checks the event ID, mode, intent and time. A mismatch falls back to the full lookup.
The webhook body alone can never establish when a payment succeeded.

All three late charges were refunded in 12 provider requests, 2.60 simulated seconds
from delivery. With both redeliveries the total was 24 requests, three refunds and no
receipts. The simulation includes provider latency only. It excludes Stripe delivery delay,
real database latency and bank processing time.

With the same booking counts and no signed delivery, the prioritized scheduled
sweep took 26.8 simulated hours for all three refunds under repeated interruptions.
The comparison above separates that fallback from the event-driven result.
A real isolated load test and an attended alarm drill remain necessary before launch.

## Reproducing the CPU-bound simulation

Run the S4 contract on Linux via `bash scripts/muse-queue-stress.sh 8 4`, replacing 8 with
one permitted logical CPU. Each worker exercises the real sweep against two simulated queues
of 1,000 bookings. The check covers every row, with the original 400 rounds and 40 ms per
round. The simulator indexes ordered reads and invalidates snapshots on updates.
A separate contract compares the index to a full scan across writes, page boundaries and
clock changes. This measures the test harness and sweep together. Production database and
provider latency need separate measurement.
