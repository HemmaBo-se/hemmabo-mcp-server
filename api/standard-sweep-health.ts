/** Read-only freshness probe for the scheduled test of this repository's deployment. */
import { createRemoteJWKSet, jwtVerify } from "jose";
import { recentScheduledSweep, sweepHost, sweepProduction } from "../lib/standard-sweep.js";
import type { VercelRequest, VercelResponse } from "./_types.js";

const issuer = "https://token.actions.githubusercontent.com";
const keys = createRemoteJWKSet(new URL("/.well-known/jwks", issuer), { timeoutDuration: 2500 });
const audience = "https://" + sweepHost + "/api/standard-sweep-health";
const repository = "HemmaBo-se/hemmabo-mcp-server";
const workflow = repository + "/.github/workflows/standard-sweep-watch.yml@refs/heads/main";

async function watcher(req: VercelRequest): Promise<boolean> {
  const header = req.headers.authorization;
  if (!sweepProduction() || req.method !== "GET" || typeof header !== "string" ||
      header.length > 8192 || !/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(header)) return false;
  try {
    const { payload: p } = await jwtVerify(header.slice(7), keys, {
      issuer, audience, algorithms: ["RS256"], maxTokenAge: "5m", requiredClaims: ["exp", "iat", "nbf"],
    });
    return p.aud === audience && p.repository_id === "1208386946" && p.repository_owner_id === "257596802" &&
      p.repository === repository && p.repository_visibility === "public" && p.ref === "refs/heads/main" &&
      p.workflow_ref === workflow && p.runner_environment === "github-hosted" &&
      (p.event_name === "schedule" || p.event_name === "workflow_dispatch");
  } catch { return false; }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Cache-Control", "private, no-store");
  if (!(await watcher(req))) return res.status(401).end();
  res.status(await recentScheduledSweep() ? 204 : 503).end();
}
