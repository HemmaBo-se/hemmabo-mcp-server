/** Event-driven test alerts. Independent of Redis delivery and human ACKs.
 * A dedicated operator credential can signal only the fixed test mailbox.
 * No webhook payload or project administrator credential leaves the server.
 */
export async function alertTestOperator(signal: string): Promise<"failed"|"delivered"|"uncertain"|"held"> {
  const { TEST_OPS_TOKEN: token, TEST_OPS_ANON_JWT: jwt, TEST_OPS_URL: url } = process.env;
  if (!url || !jwt || !token || !/^[0-9a-f]{64}$/.test(token) ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(jwt) ||
      !/^(connect|attention|unfinished|sweep)$/.test(signal)) return "failed";
  const match = /^https:\/\/([a-z]{20})\.supabase\.co\/functions\/v1\/connect-test-operator$/.exec(url);
  if (!match) return "failed";
  try {
    const claims = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
    if (claims?.role !== "anon" || claims.ref !== match[1] ||
        !Number.isSafeInteger(claims.exp) || claims.exp * 1000 <= Date.now()) return "failed";
    const r = await fetch(url, {
      method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(6000),
      headers: { Authorization: "Bearer " + jwt, "Content-Type": "application/json", "x-ops-token": token },
      body: JSON.stringify({ signal }),
    });
    if (r.redirected || !/^application\/json(?:\s*;|$)/i.test(r.headers.get("content-type") ?? "")) return "failed";
    const stage = /^\s*\{\s*"stage"\s*:\s*"([a-z-]+)"\s*\}\s*$/.exec(await r.text())?.[1];
    if (r.status === 200 && (stage === "delivered" || stage === "held")) return stage;
    if ((r.status === 202 && stage === "accepted-unconfirmed") ||
        (r.status === 503 && stage === "uncertain")) return "uncertain";
    return "failed";
  } catch { return "uncertain"; }
}
