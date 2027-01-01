import { handle } from "./handler.mjs";

// A fixed destination. Only the operator's token digest is provisioned here.
// The gateway verifies JWTs before calling this function.
const url = Deno.env.get("SUPABASE_URL")!;
const role = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const mailbox = "__MAILBOX__";
async function rpc(action:string,signal:string,receipt:string,lookup:string) {
  const response = await fetch(url + "/rest/v1/rpc/connect_test_operator_v1", {
    method:"POST",redirect:"error",cache:"no-store",signal:AbortSignal.timeout(3000),
    headers:{apikey:role,Authorization:"Bearer "+role,"Content-Type":"application/json"},
    body:JSON.stringify({p_action:action,p_signal:signal,p_receipt:receipt,p_lookup:lookup}),
  });
  if (response.status !== 200 || response.redirected) throw new Error("operator store unavailable");
  return await response.json();
}
Deno.serve((request:Request) => handle(request,{
  rpc, from:mailbox, to:mailbox, apiKey:Deno.env.get("BREVO_API_KEY"),
  tokenHash:"__TOKEN_HASH__",checkHash:"__CHECK_HASH__",checkExpires:__EXPIRES__,
  waitUntil:(job:Promise<void>)=>EdgeRuntime.waitUntil(job),
}));
