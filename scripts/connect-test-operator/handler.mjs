import { preflight, sendTestAlert, wasDelivered } from "../muse-brevo-channel.mjs";

const reply = (code,stage) => Response.json({stage},{status:code,headers:{"Cache-Control":"no-store"}});
const hash = async text => [...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(text)))]
  .map(byte => byte.toString(16).padStart(2,"0")).join("");
function matches(value, expected) {
  if (!/^[0-9a-f]{64}$/.test(expected ?? "")) return false;
  let diff=0;
  for (let i=0; i<64; i++) diff |= value.charCodeAt(i)^expected.charCodeAt(i);
  return diff === 0;
}

// A gateway JWT alone is never permission to send. The separate short-lived
// check token can inspect the configuration but can never submit an incident.
export async function handle(request, env) {
  if(request.method!=="POST")return reply(405,"post-only");
  const token=request.headers.get("x-ops-token");
  if(!/^Bearer [^\s]+$/.test(request.headers.get("authorization")??"")||!/^[a-f0-9]{64}$/.test(token??""))return reply(403,"denied");
  const digest=await hash(token);
  const operator=matches(digest,env.tokenHash);
  const check=Date.now()<env.checkExpires && matches(digest,env.checkHash);
  if(!operator&&!check)return reply(403,"denied");
  const body=await request.json().catch(()=>null);
  if(!body || Object.keys(body).length!==1 || typeof body.signal!=="string" ||
     !/^(connect|attention|unfinished|sweep|check)$/.test(body.signal))return reply(400,"invalid");
  const signal=body.signal;
  if(!operator && signal!=="check")return reply(403,"denied");
  const route=Object.freeze({apiKey:env.apiKey,from:env.from,to:env.to});
  try {
    if(signal==="check"){
      if(await env.rpc("status","","","")!=="ready")return reply(503,"unavailable");
      await preflight(route);
      return reply(200,"ready");
    }
    const uuid=crypto.randomUUID();
    const receipt=uuid.replaceAll("-","");
    const reference=(await hash(receipt)).slice(0,12);
    const claim=await env.rpc("claim",signal,receipt,"");
    if(claim==="held")return reply(200,"held");
    if(claim!=="claimed")return reply(503,"claim-failed");
    // Reserve BEFORE contacting the provider. Neither retries nor replacing
    // the worker may turn an ambiguous outcome into a second send.
    try { await preflight(route); }
    catch {
      await env.rpc("blocked",signal,receipt,"");
      return reply(503,"blocked");
    }
    const id=await sendTestAlert(route,{name:"test:"+signal,reference},uuid);
    const fingerprint=await hash(JSON.stringify([receipt,route.from,route.to,id]));
    if(await env.rpc("accepted",signal,receipt,fingerprint)!=="ok")return reply(503,"uncertain");
    const verify=async retry=>{
      try {
        return await wasDelivered(route,id,retry) &&
          await env.rpc("delivered",signal,receipt,fingerprint)==="ok";
      } catch { return false; }
    };
    if(await verify(false))return reply(200,"delivered");
    if(env.waitUntil)env.waitUntil((async()=>{
      for(const ms of [10000,20000,30000]){
        await new Promise(resolve=>setTimeout(resolve,ms));
        if(await verify(true))return;
      }
    })());
    return reply(202,"accepted-unconfirmed");
  } catch { return reply(503,"unavailable"); }
}
