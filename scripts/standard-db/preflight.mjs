// Run only on an isolated receiver deployment. Send random session digests
// and an unmatched proof. No Stripe event, message or booking is generated.
import { mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { recordProof, standardApprovalStore as first } from "../standard-store.mjs";
const fresh = () => randomBytes(32).toString("base64url");
const key = "muse:test:approval:" + fresh();
const preview = fresh();
try {
  if (await recordProof(randomBytes(32).toString("hex")) !== "pending") throw Error();
  if (!await first.save(key,preview,60000)) throw Error();
  const claims = await Promise.all([first.claim(key,preview),first.claim(key,preview)]);
  if (claims.filter(Boolean).length !== 1 || await first.claim(key,preview)) throw Error();
  mkdirSync("public", { recursive: true });
  writeFileSync("public/robots.txt", "User-agent: *\nDisallow: /\n");
  console.log("Standard store ready. One claim, replay refused.");
} catch {
  console.error("Standard store preflight failed.");
  process.exitCode = 1;
}
