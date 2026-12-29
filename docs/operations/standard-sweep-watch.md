# Independent check of the deployed sweep

The regular Vercel Cron still runs every ten minutes. After a successful authorized GET from Vercel Cron on the MCP production project, the server records one database timestamp through `standard_sweep_tick_v1`. Every key mode uses the same timestamp. A failing sweep leaves it unchanged. A failed timestamp write logs `standard_sweep_tick_failed` and leaves the sweep response unchanged.

The public repository's **Test deployed sweep freshness** workflow checks the deployment at minutes 03, 08, 13 and so on. It uses a standard Ubuntu runner, no checkout, no artifacts and a short-lived [GitHub OIDC](https://docs.github.com/en/actions/reference/security/oidc) token for one audience. Only this public repository's scheduled or manually dispatched workflow on main can read the probe. No database or scheduler key goes to GitHub. The probe checks only `standard_sweep_fresh_v1` and returns no body. A result other than 204, including failed authentication, missing data, an observation at least 15 minutes old, or an unreachable dependency, fails the job.

## Verify and respond

1. Confirm the two service-role-only RPCs are installed. Confirm Vercel exposes `VERCEL_ENV=production` and `VERCEL_PROJECT_PRODUCTION_URL=hemmabo-mcp-server.vercel.app`. A changed production domain requires review of both the probe and the workflow.
2. After merge, check the Vercel deployment and the first scheduled GET. The workflow can go red before the first timestamp exists. It has no startup bypass. Verify a later scheduled run turns green. Manual dispatch on main checks freshness without starting the settlement job.
3. On failure check the deployed version, most recent scheduled response and tick log, then database and OIDC connectivity. Never replay a payment or call the settlement handler to clear an alarm. Confirm recovery with a new scheduled timestamp and successful probe.
4. Check GitHub Actions notifications for the operator who last edited the schedule. Verify that a person actually sees a failed run before relying on delivery. Watch the workflow itself for missed runs. [GitHub scheduling](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule) can delay or drop runs and disables schedules after 60 days of inactivity in public repositories.

The independent runner checks the freshness of the last successful sweep. A brief failure can recover between checks. The test cannot certify settlement, particular key modes, Brevo delivery or human acknowledgement. Keep the existing incident channels and [operator console](muse-sweep-watch.md) under separate supervision. Disabling the workflow stops external checks. Removing the timestamp write stops updates without changing the existing cron.

Offline checks: `node --import tsx --test src/standard-sweep-watch.contract.test.ts src/muse-sweep-watch.contract.test.ts`.
