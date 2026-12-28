/** Run locally with Node 22 --test edge-test.mjs. Synthetic inputs only. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, afterEach, test } from "node:test";
import net from "node:net";

const native = { fetch, connect: net.Socket.prototype.connect };
const failures = [];
function block() { failures.push("unexpected network operation"); throw Error("offline test"); }
net.Socket.prototype.connect = globalThis.fetch = block;
const { handle } = await import("./handler.mjs");
afterEach(() => {
  globalThis.fetch = block;
  // A handler may catch an error from the fake provider. Make forbidden requests fail anyway.
  assert.deepEqual(failures.splice(0), []);
});
after(() => { net.Socket.prototype.connect = native.connect; globalThis.fetch = native.fetch; });

const token = "ab".repeat(32);
const hash = value => createHash("sha256").update(value).digest("hex");
const tokenHash = hash(token);
const from = "sender@example.test", to = "operator@example.test", apiKey = "brevo-test";
const provider = "https://api.brevo.com/v3/";
const id = "<fixture-mail@example.test>";
const proof = { messageId: id, email: to, event: "delivered" };
const search = "smtp/statistics/events?messageId=" + encodeURIComponent(id) + "&event=delivered&limit=1";
const json = (body, status = 200) => Response.json(body, { status });
const free = { type: "free", creditsType: "sendLimit", credits: 220 };
const guarded = fn => async (...args) => {
  try { return await fn(...args); }
  catch (e) { if (e instanceof assert.AssertionError) failures.push(e.message); throw e; }
};

function fixture() {
  const calls = [], writes = [], ops = [], claimed = new Set();
  const responses = {
    account: () => json({ enterprise: false, relay: { enabled: true }, plan: [free, { type: "sms" }],
      planVerticals: [{ planType: "free", status: "active" }] }),
    senders: () => json({ senders: [{ active: true, email: from }] }),
    "smtp/email": () => json({ messageId: id }, 201),
    [search]: () => json({ events: [proof] }),
  };
  globalThis.fetch = guarded(async (url, init) => {
    const path = String(url).slice(provider.length);
    assert.ok(String(url).startsWith(provider) && Object.hasOwn(responses, path), "unapproved API request");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("api-key"), apiKey);
    assert.equal(headers.has("authorization") || headers.has("x-ops-token"), false);
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.ok(init.signal);
    calls.push(path);
    if (path === "smtp/email") {
      assert.equal(init.method, "POST");
      assert.ok(ops.some(o => o.action === "claim"), "must claim before sending");
      writes.push(JSON.parse(init.body));
    } else {
      assert.equal(init.method, "GET");
      assert.equal(init.body, undefined);
    }
    return responses[path]();
  });
  const reply = {
    status: () => "ready",
    claim: name => { if (claimed.has(name)) return "held"; claimed.add(name); return "claimed"; },
    blocked: () => "ok",
    accepted: () => "ok",
    delivered: () => "ok",
  };
  const env = { tokenHash, from, to, apiKey, rpc: guarded(async (action, signal, receipt, lookup) => {
    ops.push({ action, signal, receipt, lookup });
    assert.ok(Object.hasOwn(reply, action), "unexpected RPC");
    return reply[action](signal, receipt, lookup);
  }) };
  async function run(value = { signal: "connect" }, changes = {}) {
    const headers = new Headers({ authorization: "Bearer test-jwt", "x-ops-token": token, "content-type": "application/json" });
    for (const [k,v] of Object.entries(changes.headers ?? {})) v == null ? headers.delete(k) : headers.set(k,v);
    const method = changes.method ?? "POST";
    const body = method === "GET" ? undefined : typeof value === "string" ? value : JSON.stringify(value);
    const res = await handle(new Request("https://example.test", { method, headers, body }), env);
    assert.equal(res.headers.get("cache-control"),"no-store");
    const raw = await res.text();
    assert.doesNotMatch(raw, /@|test-jwt|brevo-test|private-provider|example\.test|https?:|[a-f0-9]{32}/i);
    for (const o of ops) if (o.receipt && o.receipt.length >= 16) assert.ok(!raw.includes(o.receipt));
    const data = JSON.parse(raw);
    assert.deepEqual(Object.keys(data),["stage"]);
    assert.equal(typeof data.stage, "string");
    return { status:res.status, stage:data.stage };
  }
  return { calls, ops, writes, responses, reply, env, run };
}

test("rejects wrong method, credentials and malformed operators before any side effect", async () => {
  const f = fixture();
  for (const method of ["GET","PUT","DELETE"]) assert.equal((await f.run(undefined, {method})).status,405);
  for (const headers of [{ "x-ops-token":null },{ "x-ops-token":"ab" },{ "x-ops-token":"ba".repeat(32) },
    { authorization:null }, { authorization:"Basic test-jwt" }]) {
    assert.equal((await f.run(undefined, {headers})).status,403, Object.keys(headers)[0]);
  }
  assert.deepEqual([f.ops,f.calls],[[],[]]);
});

test("only one allowlisted signal can enter the operator workflow", async () => {
  const f = fixture();
  for (const value of ["", "{", "null", true, {}, [], ["connect"], {signal:null}, {signal:1}, {signal:""},
    {signal:"live:connect"}, {signal:"test:connect"}, {signal:"check",to:from}, {signal:"sweep",receipt:token},
    {signal:"connect",extra:"private-provider"}, {signal:"connect\n"}, {signal:"unknown"}]) {
    assert.equal((await f.run(value)).status,400, JSON.stringify(value));
  }
  assert.deepEqual([f.ops,f.calls],[[],[]]);
});

test("check reads provider readiness and RPC status without claiming or sending", async () => {
  const f=fixture();
  assert.deepEqual(await f.run({signal:"check"}), {status:200,stage:"ready"});
  assert.deepEqual(f.ops.map(o=>o.action),["status"]);
  assert.deepEqual(f.calls,["account","senders"]);
  assert.equal(f.writes.length,0);
});

test("short-lived preflight credentials cannot claim or send and stop working on expiry", async () => {
  const f=fixture(), checkToken="bc".repeat(32);
  f.env.checkHash=hash(checkToken);
  f.env.checkExpires=Date.now()+60_000;
  const options={headers:{"x-ops-token":checkToken}};
  assert.deepEqual(await f.run({signal:"check"},options),{status:200,stage:"ready"});
  for(const signal of ["sweep","connect","unfinished","attention"]){
    assert.equal((await f.run({signal},options)).status,403);
  }
  f.env.checkExpires=Date.now()-1;
  assert.equal((await f.run({signal:"check"},options)).status,403);
  assert.deepEqual(f.ops,[{action:"status",signal:"",receipt:"",lookup:""}]);
  assert.deepEqual(f.calls,["account","senders"]);
});

test("check fails closed if private storage or free sender cannot be confirmed", async () => {
  for (const bad of ["rpc","account","sender"]) {
    const f=fixture();
    if (bad==="rpc") f.reply.status=()=>"unknown";
    if (bad==="account") f.responses.account=()=>json({enterprise:false,relay:{enabled:true},plan:[{...free,credits:0}]});
    if (bad==="sender") f.responses.senders=()=>json({senders:[{email:from,active:false}]});
    const result=await f.run({signal:"check"});
    assert.notEqual(result.status,200);
    assert.ok(f.ops.every(o=>o.action==="status"));
    assert.equal(f.writes.length,0);
  }
});

test("fixed routing and one minimal message for each of the four test classes", async () => {
  const f = fixture();
  for (const signal of ["connect","sweep","unfinished","attention"]) {
    const start=f.ops.length;
    assert.deepEqual(await f.run({signal}),{status:200,stage:"delivered"});
    const ops=f.ops.slice(start);
    assert.deepEqual(ops.map(o=>o.action),["claim","accepted","delivered"]);
    assert.ok(ops.every(o=>o.signal===signal));
    assert.ok(ops[0].receipt && ops.every(o=>o.receipt===ops[0].receipt));
    const message=f.writes.at(-1);
    assert.deepEqual(Object.keys(message).sort(),["headers","sender","subject","textContent","to"]);
    assert.deepEqual(message.to,[{email:to}]);
    assert.deepEqual(message.sender,{email:from});
    assert.match(message.subject,/^TESTLARM [a-f0-9]{12}$/);
    assert.equal(message.textContent,"Reference "+message.subject.slice(9)+"\nSignal "+signal);
    assert.deepEqual(Object.keys(message.headers),["idempotencyKey"]);
    assert.match(message.headers.idempotencyKey,/^[a-f0-9-]{36}$/);
    const receipt=message.headers.idempotencyKey.replaceAll("-","");
    assert.equal(ops[0].receipt,receipt);
    assert.equal(message.subject,"TESTLARM "+hash(receipt).slice(0,12));
    const fingerprint=hash(JSON.stringify([receipt,from,to,id]));
    assert.deepEqual(ops.map(o=>o.lookup),["",fingerprint,fingerprint]);
  }
  assert.equal(f.writes.length,4);
  assert.equal(f.calls.filter(c=>c===search).length,4);
  assert.equal(new Set(f.writes.map(w=>w.headers.idempotencyKey)).size,4);
});

test("held claim returns 200 without a POST or delivery mark",async()=>{
  const f=fixture();
  f.reply.claim=()=>"held";
  assert.deepEqual(await f.run(),{status:200,stage:"held"});
  assert.equal(f.writes.length,0);
  assert.deepEqual(f.ops.map(o=>o.action),["claim"]);
});

test("32 competing calls produce one POST and one proof",async()=>{
  const f=fixture();
  const result=await Promise.all(Array.from({length:32},()=>f.run()));
  assert.equal(result.filter(x=>x.stage==="delivered"&&x.status===200).length,1);
  assert.equal(result.filter(x=>x.stage==="held"&&x.status===200).length,31);
  assert.equal(f.writes.length,1);
  assert.equal(f.ops.filter(o=>o.action==="delivered").length,1);
});

test("disabled or unverified funding and sender never send",async()=>{
  for (const patch of [{enterprise:true},{relay:{enabled:false}},{plan:[]},{plan:[free,free]},
    {plan:[free,{type:"payAsYouGo"}]},{plan:[{...free,credits:301}]},{plan:[{...free,credits:"100"}]},
    {plan:[{...free,credits:0}]},{plan:[{...free,creditsType:"credits"}]},
    {planVerticals:[{planType:"paid",status:"active"}]}]) {
    const f=fixture();
    f.responses.account=()=>json({enterprise:false,relay:{enabled:true},plan:[free],...patch});
    assert.deepEqual(await f.run(),{status:503,stage:"blocked"});
    assert.deepEqual(f.ops.map(o=>o.action),["claim","blocked"]);
    assert.equal(f.writes.length,0);
  }
  for(const senders of [[],[{email:from,active:false}],[{email:to,active:true}],Array(2).fill({email:from,active:true})]){
    const f=fixture();
    f.responses.senders=()=>json({senders});
    assert.deepEqual(await f.run(),{status:503,stage:"blocked"});
    assert.deepEqual(f.ops.map(o=>o.action),["claim","blocked"]);
    assert.equal(f.writes.length,0);
  }
});

test("delayed delivery checks are bounded and GET-only, with no second POST", async t=>{
  const delays=[];
  t.mock.method(globalThis,"setTimeout",(fn,ms)=>{delays.push(ms);return setImmediate(fn)});
  for(const receivedAt of [5,7,Infinity]){
    delays.length=0;
    const f=fixture(), tasks=[];
    let queries=0;
    f.env.waitUntil=job=>tasks.push(job);
    f.responses[search]=()=>json({events: ++queries===receivedAt?[proof]:[]});
    assert.deepEqual(await f.run(), {status:202,stage:"accepted-unconfirmed"});
    assert.deepEqual(f.ops.map(o=>o.action),["claim","accepted"]);
    assert.equal(tasks.length,1);
    assert.equal(queries,4);
    await Promise.all(tasks);
    assert.equal(f.writes.length,1);
    assert.equal(queries,Math.min(7,receivedAt));
    assert.deepEqual(delays,[1500,1500,1500,10000,20000,30000].slice(0,queries-1));
    assert.deepEqual(f.ops.map(o=>o.action),["claim","accepted",...(isFinite(receivedAt)?["delivered"]:[])]);
    if(isFinite(receivedAt))assert.deepEqual(f.ops[2],{...f.ops[1],action:"delivered"});
    assert.deepEqual(await f.run(),{status:200,stage:"held"});
    assert.equal(f.writes.length,1);
  }
});

test("wrong recipient, wrong message, lost status or no proof never mark delivered",async()=>{
  for (const report of [()=>json({events:[{...proof,email:from}]}),()=>json({events:[{...proof,messageId:"<other@example.test>"}]}),
    ()=>json({events:[{...proof,event:"deferred"}]}),()=>json({events:[proof,proof]}),
    ()=>json({events:null}),()=>json({error:"private-provider"},429),()=>{throw Error("private-provider")},()=>json({events:[]})]){
    const f=fixture();
    f.responses[search]=report;
    const result=await f.run();
    assert.ok([202,503].includes(result.status));
    assert.deepEqual(f.ops.map(o=>o.action),["claim","accepted"]);
    assert.equal((await f.run()).status,200);
    assert.equal(f.writes.length,1);
  }
});

test("ambiguous POST and rejected messages cannot lead to a delivery claim or a second POST",async()=>{
  for (const post of [()=>json({},201),()=>json({messageId:"bad"},201),()=>json({messageId:id,messageIds:[id]},201),
    ()=>json({messageId:id},202),()=>json({error:"private-provider"},429),()=>{throw Error("private-provider")}]) {
    const f=fixture();
    f.responses["smtp/email"]=post;
    assert.ok([202,503].includes((await f.run()).status));
    assert.deepEqual(f.ops.map(o=>o.action),["claim"]);
    assert.equal((await f.run()).status,200);
    assert.equal(f.writes.length,1);
    assert.equal(f.calls.includes(search),false);
  }
});

test("storage errors never produce false success or leak an exception",async()=>{
  for(const op of ["claim","accepted","delivered"]) for(const lost of [true,false]){
    const f=fixture();
    f.reply[op]=()=>{if(lost)throw Error("private-provider");return "unexpected"};
    const r=await f.run();
    assert.ok([202,503].includes(r.status));
    assert.notEqual(r.stage,"delivered");
    assert.equal(f.writes.length,op==="claim"?0:1);
    assert.equal(f.ops.at(-1).action,op);
  }
});
