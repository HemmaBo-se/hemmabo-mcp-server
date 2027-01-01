# Independent check of the deployed sweep

The regular Vercel Cron still runs every ten minutes. After a successful authorized GET from Vercel Cron on the MCP production project, the server records one database timestamp through `standard_sweep_tick_v1`. Every key mode uses the same timestamp. A failing sweep leaves it unchanged. A failed timestamp write logs `standard_sweep_tick_failed` and leaves the sweep response unchanged.

The public repository's **Test deployed sweep freshness** workflow requests checks at minutes 03, 08, 13 and so on. It uses a standard Ubuntu runner, no checkout, no artifacts and a short-lived [GitHub OIDC](https://docs.github.com/en/actions/reference/security/oidc) token for one audience. Only this public repository's scheduled or manually dispatched workflow on main can read the probe. No database or scheduler key goes to GitHub. The probe returns no body. Every response other than 204 fails the job. Authentication, data and transport errors fail closed.

A manual GET checks only current freshness through `standard_sweep_fresh_v1`. A scheduled POST requires the signed schedule event and invokes `standard_sweep_observe_v2` under a row lock. Neither request refreshes the timestamp or starts a sweep.

- A missing or future timestamp fails the check. A timestamp at least 900 seconds old fails every scheduled check until recovery. The first such observation records `seen` so recovery can clear the incident.
- If the gap between successes reaches 900 seconds before a scheduled check sees the outage, the next success records `pending`. Further successes preserve it. The next scheduled check returns 503 once even if the latest success is recent. Multiple unseen gaps are grouped. A subsequent healthy check returns 204.
- An observation means the database handled the scheduled request. A lost response or a cancelled runner can still interrupt notification. An operator must check delivery separately.

## Verify and respond

1. Confirm the [two migrations](standard-test-store.md#installation-and-access) and all three service-role-only sweep functions are installed. Confirm Vercel exposes `VERCEL_ENV=production` and `VERCEL_PROJECT_PRODUCTION_URL=hemmabo-mcp-server.vercel.app`. A changed production domain requires review of both the probe and the workflow.
2. After merge, check the Vercel deployment and the first scheduled POST. Older deployments reject POST. The workflow can go red before the first timestamp exists. It has no startup bypass. Verify a later scheduled run turns green. A green manual dispatch on main cannot clear or rule out a recovered gap.
3. On failure check the deployed version, most recent scheduled response and tick log, then database and OIDC connectivity. Never replay a payment or call the settlement handler to clear an alarm. Confirm recovery with a new scheduled timestamp and successful probe.
4. Check GitHub Actions notifications for the operator who last edited the schedule. Verify that a person actually sees a failed run before relying on delivery. Watch the workflow itself for missed runs. [GitHub scheduling](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule) can delay or drop runs and disables schedules after 60 days of inactivity in public repositories.

The independent runner checks the freshness of the last successful sweep. Failures shorter than the threshold can still pass unnoticed. Detection of a recovered gap depends on a later scheduled run. The test cannot certify settlement, particular key modes, Brevo delivery or human acknowledgement. Keep the existing incident channels and [operator console](muse-sweep-watch.md) under separate supervision. Disabling the workflow stops external checks. Removing the timestamp write stops updates without changing the existing cron.

Offline checks: `node --import tsx --test src/standard-sweep-watch.contract.test.ts src/muse-sweep-watch.contract.test.ts`.
