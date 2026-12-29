# Isolated Connect payment and webhook drill

Use only with advance platform and seller approval for [Stripe's SPT terms](https://docs.stripe.com/agentic-commerce/concepts/shared-payment-tokens). Both `spt-inspect` and `spt` request test tokens. No production key, Link login, Meta connection, guest inbox, real property, tax calculation, seller onboarding, profile registration or webhook endpoint is needed.

## Running

- In the existing **Muse test run (Stripe test mode)** workflow, use **Run workflow** on the exact reviewed branch. Choose the scenario explicitly. The default is the Standard transport control. No push trigger is configured. Only a trusted reviewer should dispatch a version whose full diff and dependencies they have verified. Never share credentials with an untrusted branch.
- The existing repository secret must be a Stripe test key for the pinned pilot platform or pinned sandbox. For SPT or the local card control, the primary platform requires its approved Express TEST fixture. The separate sandbox uses its own pinned Standard fixture. Both scenarios require active cards and charges enabled. No alternative host is selected. It stops before creating a token if any check fails. Never enable a real account to make this test pass.
- For scenarios that handle payments, the disposable Ubuntu runner checks the size and SHA-256 of [Stripe CLI v1.57.0](https://github.com/stripe/stripe-cli/releases/tag/v1.57.0) before extraction. It forwards only the two Connect event types to a random loopback address. No new public URL is registered. Remove the ephemeral CLI directory and listener on exit.
- For a local test use a trusted installation of the same CLI on PATH, Node 22, locked dependencies and only STRIPE_TEST_SECRET_KEY in a private environment. Use `node scripts/muse-test-run.mjs --spt` for the full drill or `node scripts/muse-test-run.mjs --card` for a separate Visa control without a token. The control cannot substitute for a token proof.

## Token inspection without a payment

Select `spt-inspect` explicitly or use `node scripts/muse-test-run.mjs --spt-inspect` with the same test key and account restrictions. Check the selected branch and exact commit first. This path skips the Stripe CLI, listener, checkout, charge and refund. It has no fallback.

1. [Create a test grant](https://docs.stripe.com/api/shared-payment/granted-token/create) on the pinned connected account, limited to 1,000 SEK minor units for ten minutes. The test card is synthetic.
2. [Read the grant](https://docs.stripe.com/api/shared-payment/granted-token/retrieve) on the same account. Verify its ID, test mode, limits, active state and zero amount captured. Any explicit referral field, even 0% or an unknown value, fails this check.
3. [Revoke the new grant](https://docs.stripe.com/api/shared-payment/granted-token/revoke) even if inspection fails after creation has been verified. Re-read it to confirm revocation and zero captured. A lost response leaves the step failed. Never recreate the grant to retry a read. After an ambiguous creation or revocation, inspect test activity and wait for expiration.

A missing field leaves [referral fee visibility](https://docs.stripe.com/agentic-commerce/concepts/shared-payment-tokens/referral-fees) unverified. A passing result establishes only the test lifecycle. It grants no payment permission and makes no decision under [ADR 0024](../adr/0024-shared-payment-token-referral-fee.md). Production payment switches remain closed.

The full `spt` drill also reads its own test grant before checkout. It stops on an explicit referral field on creation or retrieval, including zero, a failed read or changed limits, and attempts to revoke its verified helper grant on refusal. Only the synthetic helper path can redeem a token. The result says nothing about a live issuer's terms.

## Read an issuer's test control without a payment

[Stripe's referral fee guide](https://docs.stripe.com/agentic-commerce/concepts/shared-payment-tokens/referral-fees) calls for private preview access on both sides. The public test helper has no fee input. For a positive check use an existing synthetic grant with explicit terms, issued to the pinned connected test seller's Stripe profile for a [direct charge](https://docs.stripe.com/agentic-commerce/concepts/shared-payment-tokens?agent-seller=connect). Require an unused, active, single-use grant limited to SEK 10. Obtain the expected issuer profile and percentage independently of the read. Keep these inputs private.

Run `node scripts/muse-test-run.mjs --spt-control` locally in a trusted, disposable process with the test key and three private environment variables. Never put their values in arguments, workflow inputs, tickets, chat or source.

- `SPT_CONTROL_TOKEN` holds the granted test token.
- `SPT_CONTROL_AGENT_PROFILE` holds the issuer's test profile.
- `SPT_CONTROL_PERCENT` holds the known decimal percentage from 0 to 50 with at most two decimal places. Explicit zero is a valid observation.

The control runs GET requests only. It checks the platform, connected account and grant, including the issuer profile and exact numeric percentage. A missing field, ambiguous value or mismatch fails. It never issues, redeems or revokes the control. The issuer manages its expiry. A match verifies visibility for that test grant and API version only. The issuer must independently confirm the invoice recipient from its issued token. A refund or dispute does not reverse a referral fee. No result authorizes a fee or changes either booking switch.

## Standard webhook transport

Use `standard-transport` in the workflow or `node scripts/muse-test-run.mjs --standard-transport` locally. Only the pinned synthetic Standard account on the original test platform is eligible. Its list and account records must agree on the full dashboard, controller, charge route, synthetic email domain and inactive card capability. It cannot be substituted for an active seller.

This test uses a Visa test method, no guest checkout, no token, no booking and no change to the account. Stripe may allow [test payments on inactive capabilities](https://docs.stripe.com/connect/testing?accounts-namespace=v1). Require the exact test direct payment, verified refund and signed pair below. Stop on a refusal. A transport pass says nothing about an actual seller's eligibility or the [routing of events for a different connection](https://support.stripe.com/questions/connect-account-webhook-configurations). Do not use any live endpoint or key to run this test.

## Standard booking reconciliation

Select `standard-ledger` only on a trusted, reviewed revision. This manual test uses the same pinned Standard test account and a single Visa test payment of 10.00 SEK, with one full refund. It adds random booking and property IDs and the direct agent route to the test metadata. No real stay, address, guest or email is involved. Verify the [isolated receiver and database](standard-test-store.md) before this run.

1. Require both signed Connect events for the same payment and charge, and independently check the final intent, expanded charge and complete refund list from Stripe. A failed result after creation requires inspecting test activity before considering another run.
2. Keep the two matching CLI envelopes in memory. An isolated worker receives only the CLI signature material, those test bytes and selected fields from the two final API reads. The worker has no Stripe API key. It uses the original handler, with the local database adapter and read snapshots. No external operation or payment retry is possible in that worker.
3. Start from a synthetic confirmed test booking with a pending receipt. Apply the refund first. Require one full refund in the booking record, an operator follow-up flag and a held receipt. Terminate the worker. A fresh worker must reopen the same private file, process the delayed payment event and the duplicate refund, and verify those same conditions after each delivery. Remove the directory after the run. The file lasts across workers within a single job.
4. Independently compare the optional `deliveryDigest` in the job summary with the two verified records from [the deployed test receiver](connect-test-operator.md). Require nonzero reads, the same intent and charge, different events, and no operator incident. Join the four logged 32-character hexadecimal strings in the order payment event, refund event, intent, charge with a single slash between them. Compute the lowercase SHA-256 of those ASCII bytes without a newline. A match links both delivery paths to the same event pair. The digest grants no access.

On main, the proof job checks that the two signed events also reached the deployed [persistent test store](standard-test-store.md). The hosted receiver records a synthetic booking with its receipt held. Only the matching independent proof can mark that booking refunded and cancel its receipt. Never infer guest approval or live eligibility from this fixture.

## What must pass

The token test requests a ten-minute grant for at most 10.00 SEK on the designated account. It uses the same preview version as the service. A synthetic host and quote, temporary approval store and in-memory booking replace the public pilot property. The actual checkout handler must reject missing consent, then approve the explicit test submission. The real booking code constructs the direct charge. The transport permits only the expected fields, account, endpoint, amount and idempotency key. A failed grant never falls back to a card.

Verify the test PaymentIntent and charge on the same account. Read the refund history and only refund this run's previously unrefunded successful test payment. Verify the full 10.00 SEK from the exact refund, history and re-read charge. The refund check precedes the wait for signed deliveries. A delivery failure must never retry the booking. If a Stripe response is lost, inspect the test account's events before repeating the drill. No unattended retries after an uncertain result.

The isolated worker validates raw signatures and passes each event to the real webhook handler with an empty in-memory ledger. This must reach the Connect booking lookup and safely ignore the absent row. Both event types must match the test account, intent and the API charge. The listener uses the latest snapshot stream. On failure it emits only fixed diagnostic flags for CLI, HTTP, signature, scope, shape, handler and target matching. Duplicates, unrelated events and invalid signatures cannot satisfy the pair. The report contains fixed labels and booleans. A red result is incomplete even if an earlier stage passed.

This checks local CLI forwarding and signature handling. The test helper does not establish a seller-profile binding from an agent. The Express fixture does not establish Standard account webhook routing or change seller eligibility. The deployed webhook secret, external retry delivery, live seller readiness, real guest interaction and actual reconciliation against a persistent booking have separate evidence requirements. The [operator delivery test](muse-test-alerts.md) is independent. No automatic external mail runs in this drill.

## Offline checks

Run `node --import tsx --test src/muse-sandbox-run.contract.test.ts src/muse-connect-listener.contract.test.ts src/muse-alert-brevo.contract.test.ts` with no credentials. These use synthetic API replies, a fake CLI with signed local HTTP requests, and simulated mail transport. The existing suite retains the late-payment, expiry, refund and duplicate-processing scenarios.
