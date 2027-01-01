import { bridge } from "./bridge.mjs";
const digest = "__TEST_TOKEN_SHA256__";

Deno.serve((request: Request) => bridge(request, digest, async (name: string, data: unknown) => {
  const host = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!key || !host || !/^https:\/\/[a-z]{20}\.supabase\.co\/?$/.test(host)) throw Error();
  const response = await fetch(new URL("/rest/v1/rpc/" + name, host), {
    method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(2500),
    headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  if (response.status !== 200 || response.redirected) throw Error();
  return await response.json();
}));
