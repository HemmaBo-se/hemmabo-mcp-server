# Optional test email for the payment on-call console

The private operator process is off by default. It runs outside the MCP server and has no deployment hook, booking credentials, Stripe access or connection to Meta. Only unacknowledged `test:connect`, `test:attention`, `test:unfinished` and `test:sweep` signals are eligible. The existing operator inbox remains authoritative.

## Conditions before using email

Use a dedicated Brevo Free account with an active verified sender, one approved test mailbox, no paid features or prepaid credits, and no plan changes while this process is running. Independently confirm that the private Redis plan and the supervised worker permit this traffic without fees. Leave the process off when cost, consent or account ownership is uncertain. A local plan check cannot reserve quota, prevent someone changing plans during a request, verify a third-party bill or establish recipient consent. No external send is part of the automated tests.

Give this isolated process only these settings through a private secret manager. Do not copy production application settings, print credentials, commit an environment file or pass secrets as command-line arguments.

| Setting | Meaning |
| --- | --- |
| `MUSE_BREVO_ENABLE` | Exact opt-in value `send-test-alerts-free`. Omit to disable. |
| `MUSE_BREVO_API_KEY` | Dedicated operator key for the approved Brevo account. Needs account, sender and transactional event reads plus transactional sending. |
| `MUSE_BREVO_FROM` | Single plain mailbox matching one active Brevo sender. |
| `MUSE_BREVO_TO` | Single approved test operator mailbox. No display names or lists. |
| `MUSE_ALERT_REDIS_REST_URL` | Existing private inbox HTTPS REST endpoint at the approved Upstash host. |
| `MUSE_ALERT_REDIS_REST_TOKEN` | Dedicated restricted operator credential for this store. |

The process reads `muse:ops:v1` via HGETALL and HGET. It uses atomic EVAL with HGET, HSET, GET, EXISTS, SET (EX and NX) and DEL. Restrict writes to `{muse:ops:v1}:brevo:test:v1` and its per-class cooldown, lookup and poll keys. DEL removes only the private lookup after confirmed delivery. Restrict key access and commands where supported. The code never writes to the original inbox and never uses HDEL. Use a persistent store without eviction. Keep the console and worker on the same authoritative store. Storage loss, rollback or copying the inbox to another store defeats deduplication.

## Operator commands

Run these separately from the repository root with existing Node and tsx dependencies. Configured commands contact external services. Use only after approval.

| Command | Behavior |
| --- | --- |
| `node --import tsx scripts/muse-alert-brevo.mjs check` | Reads the inbox, plan and sender list. Sends no email and claims nothing. |
| `node --import tsx scripts/muse-alert-brevo.mjs once` | Runs one delivery pass over eligible alerts. May send test email. |
| `node --import tsx scripts/muse-alert-brevo.mjs watch` | Runs immediately, then waits 60 seconds after each pass. May send test email. |
| `node --import tsx scripts/muse-alerts.mjs list` | Lists outstanding alerts in the private terminal. |
| `node --import tsx scripts/muse-alerts.mjs ack <receipt>` | Human acknowledgement of the current receipt after investigation. |

Stop the supervised process and remove the opt-in setting to disable it. No configuration change recalls a request already submitted. Monitor process health and keep the operator terminal attended. The worker rings the terminal on delivery problems. A disabled or invalid command exits with code 2. A failed, uncertain or deferred single pass exits with code 1.

## Delivery and recovery

Each plain-text test message contains only the failure class and a short SHA-256 reference under a TESTLARM subject. It contains no guest details, location, booking or payment identifiers, links or acknowledgement capability. Match the class and reference against the private terminal. Only the full private receipt works for acknowledgement. The sender and recipient go only to the configured email service as routing addresses.

Before each send, the worker requires an enabled relay, one free email plan with an integer send limit from 1 through 300, no conflicting paid or inactive plans and one active matching sender. A separate SMS entry provides no email entitlement. The process never buys credits or changes plans. A cooldown of 30 minutes per class limits this worker to at most 192 attempts per 24 hours in one intact store. A replaced signal waits until that class is eligible. Keep the operator console active during this delay.

Redis rechecks the exact open receipt and records a durable attempt before the external POST. A successful account and sender check allows a single attempt on that route for 15 seconds. The worker distinguishes three states.

| State | Evidence and recovery |
| --- | --- |
| Attempted | Redis holds the claim. An ambiguous POST or a lost acceptance record requires operator investigation. The worker will never repeat that POST for this receipt. |
| Accepted | Brevo returned HTTP 201 and a single valid message ID. The worker checks for a matching delivery event up to four times at first. Later passes can retry the status read once per 50 seconds per class, including after a restart. Missing evidence remains uncertain. |
| Delivered | Brevo returned a delivered event for the exact ID and recipient, and Redis still holds the same open receipt and lookup. The accepted marker stays in place for older workers. The separate delivery record holds the receipt. |

The private lookup holds the provider message ID and a digest binding it to the receipt and email route. It expires after one hour, or is removed after confirmed delivery. Restrict access to Redis and its backups. The permanent markers contain no provider ID or mailbox. A change of route, missing lookup or legacy accepted record requires manual inspection of provider history. Never clear a marker to force a resend.

Delivery does not establish that a person has read the message. Investigate in the private console and acknowledge only the current receipt. New occurrences replace the current receipt and invalidate a stale acknowledgement. Keep the console attended even if the worker has no pending email.

## Provider references

- [Free account limits and transactional queue](https://help.brevo.com/hc/en-us/articles/208580669-FAQs-What-are-the-limits-of-the-Free-plan)
- [How prepaid credits affect Free accounts](https://help.brevo.com/hc/en-us/articles/4409354969746-Customize-your-plan-with-add-ons)
- [Account plan and relay fields](https://developers.brevo.com/reference/get-account)
- [Sender activation](https://developers.brevo.com/reference/get-senders)
- [Transactional email request and response](https://developers.brevo.com/reference/send-transac-email)
- [Short-lived provider idempotency](https://developers.brevo.com/changelog/2021/11/10)
- [Transactional delivery events](https://developers.brevo.com/reference/get-email-event-report)
