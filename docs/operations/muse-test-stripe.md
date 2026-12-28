# Isolated Connect payment and webhook drill

Use only with advance platform and seller approval for [Stripe's SPT terms](https://docs.stripe.com/agentic-commerce/concepts/shared-payment-tokens). A manual run requests a Stripe test token. No production key, Link login, Meta connection, guest inbox, real property, tax calculation, seller onboarding, profile registration or webhook endpoint is needed.

## Running

- In the existing **Muse test run (Stripe test mode)** workflow, use **Run workflow** on the exact reviewed branch. Leave the legacy profile input empty. Nonempty values and push triggers fail closed. Only a trusted reviewer should dispatch a version whose full diff and dependencies they have verified. Never share credentials with an untrusted branch.
- The existing repository secret must be a Stripe test key for the pinned pilot platform or pinned sandbox. The script checks the exact connected Standard account and requires charges enabled. No alternative host is selected. It stops before creating a token if any check fails. Never enable a real account to make this test pass.
- The disposable Ubuntu runner checks the size and SHA-256 of [Stripe CLI v1.57.0](https://github.com/stripe/stripe-cli/releases/tag/v1.57.0) before extraction. It forwards only the two Connect event types to a random loopback address. No new public URL is registered. Remove the ephemeral CLI directory and listener on exit.
- For a local test use a trusted installation of the same CLI on PATH, Node 22, locked dependencies and only STRIPE_TEST_SECRET_KEY in a private environment. Use `node scripts/muse-test-run.mjs --spt` for the full drill or `node scripts/muse-test-run.mjs --card` for a separate Visa control without a token. The control cannot substitute for a token proof.

## What must pass

The token test requests a ten-minute grant for at most 10.00 SEK on the designated account. It uses the same preview version as the service. A synthetic host and quote, temporary approval store and in-memory booking replace the public pilot property. The actual checkout handler must reject missing consent, then approve the explicit test submission. The real booking code constructs the direct charge. The transport permits only the expected fields, account, endpoint, amount and idempotency key. A failed grant never falls back to a card.

Verify the test PaymentIntent and charge on the same account. Read the refund history and only refund this run's previously unrefunded successful test payment. Verify the full 10.00 SEK from the exact refund, history and re-read charge. The refund check precedes the wait for signed deliveries. A delivery failure must never retry the booking. If a Stripe response is lost, inspect the test account's events before repeating the drill. No unattended retries after an uncertain result.

The isolated worker validates raw signatures and passes each event to the real webhook handler with an empty in-memory ledger. This must reach the Connect booking lookup and safely ignore the absent row. Both event types must match the test account, intent and the API charge. The listener uses the latest snapshot stream. On failure it emits only fixed diagnostic flags for CLI, HTTP, signature, scope, shape, handler and target matching. Duplicates, unrelated events and invalid signatures cannot satisfy the pair. The report contains fixed labels and booleans. A red result is incomplete even if an earlier stage passed.

This checks local CLI forwarding and signature handling. The test helper does not establish a seller-profile binding from an agent. The Express fixture does not establish Standard account webhook routing or change seller eligibility. The deployed webhook secret, external retry delivery, live seller readiness, real guest interaction and actual reconciliation against a persistent booking have separate evidence requirements. The [operator delivery test](muse-test-alerts.md) is independent. No automatic external mail runs in this drill.

## Offline checks

Run `node --import tsx --test src/muse-sandbox-run.contract.test.ts src/muse-connect-listener.contract.test.ts src/muse-alert-brevo.contract.test.ts` with no credentials. These use synthetic API replies, a fake CLI with signed local HTTP requests, and simulated mail transport. The existing suite retains the late-payment, expiry, refund and duplicate-processing scenarios.
