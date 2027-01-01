#!/usr/bin/env node
// Run with node --import tsx scripts/muse-alerts.mjs on an attended ops machine.
import { setTimeout as delay } from "node:timers/promises";
import { acknowledgePaymentAlert, reportPaymentAlerts } from "../lib/muse-alerts.ts";

const [action = "list", id, ...extra] = process.argv.slice(2);
if (extra.length || !(action === "ack" ? !!id : (action === "list" || action === "watch") && id === undefined)) {
  console.error("Choose list, watch or ack <receipt>.");
  process.exitCode = 2;
} else {
  do {
    try {
      if (action === "ack") {
        if (await acknowledgePaymentAlert(id)) console.log("Acknowledged. Payment status is unchanged.");
        else { console.error("Receipt missing or replaced. Read the inbox again."); process.exitCode = 1; }
      } else {
        const open = await reportPaymentAlerts(line => console.error(line));
        if (!open && action === "list") console.log("No unread payment alerts.");
        if (open && action === "list") process.exitCode = 1;
      }
    } catch {
      console.error("\u0007INBOX UNAVAILABLE. Check payment monitoring and retry.");
      if (action !== "watch") process.exitCode = 2;
    }
    if (action === "watch") await delay(60_000);
  } while (action === "watch");
}
