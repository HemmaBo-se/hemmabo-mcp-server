/** A deliberate new checkout in the isolated simulator. No approval is supplied by the tool. */
import assert from "node:assert/strict";
import { getPaymentOptions, pilotAttempt, type MuseBookingDeps } from "../lib/muse-booking.js";
import { MusePilot } from "../lib/muse-pilot.js";

export async function approveRebooking(deps: MuseBookingDeps, args: Record<string, unknown>) {
  const pilot = new MusePilot({ domain: String(args.domain), label: "Host 1" });
  deps.pilot = pilot;
  const preview = await getPaymentOptions(args, deps);
  const id = preview.structuredContent?.preview_id;
  assert.equal(typeof id, "string", JSON.stringify(preview.content));
  assert.ok(pilot.confirm("book", String(id), pilotAttempt(args), deps.now!().getTime()));
}
