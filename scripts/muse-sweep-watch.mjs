#!/usr/bin/env node
// Run outside the scheduler. No booking, Stripe or mail credentials needed.
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { sweepHeartbeat } from "../lib/muse-alerts.ts";

export async function monitor(args, write = console.error, pause = delay) {
  const [action, mode] = args;
  if (args.length !== 2 || !["check", "watch"].includes(action) || !["test", "live"].includes(mode)) {
    write("Choose check or watch, then test or live.");
    return 2;
  }
  let previous;
  for (;;) {
    const status = await sweepHeartbeat(mode);
    if (status !== "fresh") {
      write("\u0007PAYMENT SWEEP " + mode + " " + status.toUpperCase() + ". Check the scheduler and monitoring store.");
    } else if (previous !== "fresh") {
      write("Recent successful payment sweep for " + mode + ". Inspect open alerts separately.");
    }
    if (action === "check") return status === "fresh" ? 0 : status === "unavailable" ? 2 : 1;
    previous = status;
    await pause(60_000);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await monitor(process.argv.slice(2));
}
