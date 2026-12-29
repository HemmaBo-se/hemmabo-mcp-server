// Bundled for the standalone test project only. The audience binds a single
// digest to a checked workflow. The store independently requires both signed
// deliveries. Replaying a receipt can only attest the same pair again.
import { createRemoteJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify } from "jose";
import { recordProof } from "./standard-store.mjs";

const issuer = "https://token.actions.githubusercontent.com";
const keys = createRemoteJWKSet(new URL(issuer + "/.well-known/jwks"), { timeoutDuration: 2500 });
const prefix = "urn:hemmabo:standard-ledger:v1:";
const repo = "HemmaBo-se/hemmabo-mcp-server";
const ref = "refs/heads/main";
const workflow = repo + "/.github/workflows/muse-test-run.yml@" + ref;
const subjects = new Set([
  "repo:" + repo + ":ref:" + ref,
  "repo:HemmaBo-se@257596802/hemmabo-mcp-server@1208386946:ref:" + ref,
]);

function allowed(p) {
  return p.iss === issuer && subjects.has(p.sub) && typeof p.aud === "string" &&
    p.aud.startsWith(prefix) && /^[a-f0-9]{64}$/.test(p.aud.slice(prefix.length)) &&
    p.repository === repo && p.repository_id === "1208386946" && p.repository_owner_id === "257596802" &&
    p.repository_visibility === "public" && p.runner_environment === "github-hosted" &&
    p.ref === ref && p.event_name === "workflow_dispatch" && p.workflow_ref === workflow &&
    (p.job_workflow_ref === undefined || p.job_workflow_ref === workflow) &&
    Number.isSafeInteger(p.iat) && Number.isSafeInteger(p.exp) && p.exp > Math.floor(Date.now() / 1000);
}

async function verifiedDigest(req) {
  const auth = req.headers?.authorization;
  if (typeof auth !== "string" || auth.length > 8192 || !/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(auth) ||
      (req.headersDistinct?.authorization?.length ?? 1) !== 1) return null;
  const token = auth.slice(7);
  // Reject irrelevant inputs before a key fetch. Only the verified claims
  // below can authorize a write. Neither the issuer nor its URL is dynamic.
  const header = decodeProtectedHeader(token);
  const claims = decodeJwt(token);
  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid || !allowed(claims)) return null;
  const { payload } = await jwtVerify(token, keys, {
    algorithms: ["RS256"], issuer, audience: claims.aud, subject: claims.sub,
    requiredClaims: ["exp", "iat"], maxTokenAge: 180, clockTolerance: 5,
  });
  return allowed(payload) ? payload.aud.slice(prefix.length) : null;
}

export default async function proof(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).end();
  const digest = await verifiedDigest(req).catch(() => null);
  if (!digest) return res.status(401).end();
  try {
    const status = await recordProof(digest);
    if (status === "recorded") return res.status(204).end();
    if (status === "pending") return res.status(409).end();
  } catch { /* No request details in the response or logs. */ }
  return res.status(503).end();
}
