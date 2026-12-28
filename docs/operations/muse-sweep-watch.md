# Optional watch for a missing payment sweep

The regular ten-minute check can stop before it reports a failure. A separate operator process can warn when it has seen no successful run for 15 minutes. This allows five minutes of scheduling and execution delay. Detection also depends on the one-minute poll interval and network latency.

## Configuration

- Leave `MUSE_SWEEP_HEARTBEAT` unset to keep the scheduler unchanged. No watcher starts automatically. Enabling this feature requires an existing isolated operator Redis store and an independently supervised machine. Check capacity and included usage before enabling either side. Each healthy run adds one SET. Each watcher adds one GET per poll.
- The scheduler accepts exactly `test` or `live` matching its payment key mode. Use only `test` in a drill. Use a separate store per deployment so another deployment cannot mask a stopped job. Keep both machine clocks synchronized.
- Use the existing `MUSE_ALERT_REDIS_REST_URL` and `MUSE_ALERT_REDIS_REST_TOKEN` settings. Restrict the scheduler's additional SET permission to `{muse:ops:v1}:sweep:v1:<mode>`. The watcher needs only GET for that key. Keep all booking, payment, mail and scheduler credentials off the watcher.
- Only a fully successful authorized sweep writes a timestamp in milliseconds with a 900-second expiry. A write failure logs `muse_sweep_heartbeat_failed` and preserves the original HTTP result. A failed sweep leaves the previous timestamp to expire.

## Operator checks

Run from the repository root with the locked dependencies installed.

| Command | Behavior |
|---|---|
| `node --import tsx scripts/muse-sweep-watch.mjs check test` | Returns 0 for fresh, 1 for missing or stale, 2 for invalid configuration, invalid data or an unavailable store |
| `node --import tsx scripts/muse-sweep-watch.mjs watch test` | Checks immediately, then every minute. Rings on each unhealthy poll. Prints initial success and recovery |
| `node --import tsx --test src/muse-sweep-watch.contract.test.ts` | Runs the offline fixtures only |

On alarm, verify the scheduled invocation time, response, mode, permissions and store connectivity. Avoid manually triggering settlement as a health check. Monitor the watcher process itself and keep the terminal attended. It sends no email and cannot acknowledge incidents. Continue to inspect the separate operator inbox even after a fresh sweep.

To disable, stop the watcher and remove the opt-in flag from the scheduler on its next deployment. The last timestamp expires on its own.
