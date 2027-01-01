# Isolated Standard test storage

## What proves a refund

The [Standard test run](muse-test-stripe.md) and [deployed receiver](connect-test-operator.md) must agree. The receiver accepts only the existing pinned test seller and fixture amount. It calls the original webhook handler in the network-disabled transport harness, then records only hashes of the booking, property, payment, charge and event identifiers for a matching ledger fixture. There is no Stripe API key on the receiver. Ordinary transport tests keep their old behavior.

A delivery creates or extends one simulated confirmed booking with the receipt held. A second delivery may arrive first. Duplicate delivery is safe. A conflicting identity or a failed write returns HTTP 500. Neither event can mark a booking reconciled. A journal failure is visible on the receiver and in the manual proof job. The existing Brevo incident channel remains separate.

After a successful manual run on main, a second job without checkout, API keys or artifact downloads uses [GitHub OIDC](https://docs.github.com/en/actions/reference/security/oidc) to attest only the aggregate digest from all eight steps. The test project verifies signature, repository, owner, branch, workflow, audience, dispatch, expiry and runner. The matching proof records the full synthetic refund, holds the booking for human follow-up and cancels the receipt. No mail or money moves. An unmatched proof returns 409. The job retries only that proof for up to 60 seconds. If it fails, inspect the test endpoint and rerun **only the failed proof job** after recovering delivery. Never rerun a payment to obtain a receipt.

## Installation and access

1. On a clean target with the Supabase API roles, apply `scripts/standard-db/store.sql` as one migration. The private schema has three RLS tables with no direct API grants. The service-only functions have an empty search path and fixed operations. Run `scripts/standard-db/verify.sql` on an empty schema. It rolls back. Next apply `scripts/standard-db/gaps.sql` once in a single transaction before deploying the [independent monitor](standard-sweep-watch.md). For an existing installation apply only this second migration. It keeps the timestamp and adds one gap indicator. Run `scripts/standard-db/verify-gaps.sql` only on a disposable empty schema with both migrations installed. It rolls back.
2. Generate an independent random 32-byte credential encoded in lowercase hex. Substitute only its SHA-256 digest (lowercase hex over the ASCII credential) for the placeholder in `scripts/standard-db/index.ts`. Deploy that file and `bridge.mjs` as `standard-test-store` with JWT verification enabled. The gateway accepts only exact journal, proof and one-time session requests. Keep the Supabase service key on Supabase. Never check in rendered code or credentials.
3. On the separate test project, configure the sensitive `STANDARD_TEST_TOKEN`. Use the existing anonymous gateway JWT and operator URL to locate the matching project. The operator credential cannot be used as the test token. Build and deploy the generated project as described in the receiver guide. Its build checks an unmatched random proof and races two claims for a synthetic session. It requires exactly one success and a rejected replay.
4. Verify the deployed alias, the two webhook responses and the independent report before treating the test as reconciled. Read only the aggregate test state below as an administrator. A database operator can also submit a previously verified historical digest directly to the proof function. Record this as a manual comparison and verify the OIDC path separately.

```sql
select status, receipt, needs_attention, refunded_minor, reconciled_at is not null as matched, count(*)
from standard_test.bookings group by 1,2,3,4,5;
```

The journal caps bookings at 64 and prunes rows older than 30 days on new insertions. The test adapter stores only digests of the session-bound HMACs used by the private approval harness. It caps sessions at 128, enforces a ten-minute maximum, prunes expired entries on save and spends a matching preview by atomic deletion. The deployment check cannot establish a real person's consent. The timestamp table has one row. No real booking, review environment, guest details or payment token belong here.

To stop, disable only this separate test destination, retire its test credential and gateway, and disable the independent workflow before removing its timestamp dependency. Preserve evidence until the operator explicitly approves deletion. No production table, public checkout, live key or application setting is needed for this fixture.
