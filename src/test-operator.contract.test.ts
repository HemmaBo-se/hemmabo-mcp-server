import { afterEach, describe, it } from "node:test";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { alertTestOperator } from "../lib/test-operator.js";
import { notifyPaymentOps } from "../lib/muse-alerts.js";
const old = { ...process.env }, fetchBefore = globalThis.fetch;
const project = "abcdefghijklmnopqrst";
const url = "https://" + project + ".supabase.co/functions/v1/connect-test-operator";
const token = randomBytes(32).toString("hex");
const jwt = (ref = project, role = "anon", exp = Math.floor(Date.now()/1000) + 3600) =>
  ["offline",Buffer.from(JSON.stringify({ ref,role,exp })).toString("base64url"),"fixture"].join(".");
function setup() {
  process.env = { TEST_OPS_URL: url, TEST_OPS_TOKEN: token, TEST_OPS_ANON_JWT: jwt() };
  const calls: { url:string, init:RequestInit }[] = [];
  globalThis.fetch = async (target,init) => {
    calls.push({url:String(target),init:init!});
    return Response.json({stage:"delivered"});
  };
  return calls;
}
afterEach(() => {
  process.env = { ...old };
  globalThis.fetch = fetchBefore;
});
describe("Continuous operator delivery for test events only", () => {
  it("allows only test failures and preserves the Redis delivery result",async()=>{
    const calls = setup();
    process.env.MUSE_ALERT_REDIS_REST_TOKEN = "private-fixture";
    process.env.MUSE_ALERT_REDIS_REST_URL = "https://only-ops.upstash.io";
    const operator = globalThis.fetch;
    let writes = 0;
    globalThis.fetch = async (target,init) => {
      if (String(target)===process.env.MUSE_ALERT_REDIS_REST_URL) { writes++; return Response.json({result:1}); }
      return operator(target,init);
    };
    for(const scope of ["live","review","unknown"] as const)assert.ok(await notifyPaymentOps("connect",scope));
    assert.equal(calls.length,0);
    for(const name of ["connect","sweep","attention","unfinished"] as const) {
      assert.ok(await notifyPaymentOps(name,"test"));
      const last = calls.at(-1)!;
      assert.equal(last.url,url);
      assert.equal(last.init.redirect,"error");
      assert.equal(last.init.method,"POST");
      assert.equal(last.init.body,JSON.stringify({signal:name}));
      assert.equal(new Headers(last.init.headers).get("x-ops-token"),token);
      assert.equal(new Headers(last.init.headers).has("apikey"),false);
    }
    assert.equal(calls.length,4);
    assert.equal(writes,7);
    delete process.env.MUSE_ALERT_REDIS_REST_URL;
    assert.equal(await notifyPaymentOps("connect","test"),false);
    assert.equal(calls.length,5);
  });
  it("does not send if the operator destination or public JWT is not bound correctly",async()=>{
    for(const patch of [
      { TEST_OPS_URL:url+"?q" }, { TEST_OPS_URL:url.replace("https:","http:") },
      { TEST_OPS_ANON_JWT:jwt("other") }, { TEST_OPS_ANON_JWT:jwt(project,"service_role") },
      { TEST_OPS_ANON_JWT:jwt(project,"anon",1) }, {TEST_OPS_TOKEN:""},
    ]) {
      const calls = setup();
      Object.assign(process.env,patch);
      assert.equal(await alertTestOperator("sweep"),"failed");
      assert.equal(calls.length,0);
    }
    const calls = setup();
    assert.equal(await alertTestOperator("live:connect"),"failed");
    assert.equal(calls.length,0);
  });
  it("reports only a recognized handoff and never retries a failed POST",async()=>{
    setup();
    for(const [status,stage,ok] of [[200,"delivered","delivered"],[200,"held","held"],[202,"accepted-unconfirmed","uncertain"],
      [200,"accepted-unconfirmed","failed"],[200,"ready","failed"],[503,"delivered","failed"],[503,"uncertain","uncertain"]] as const) {
      let count=0;
      globalThis.fetch=async()=>{ count++; return Response.json({stage},{status}); };
      assert.equal(await alertTestOperator("connect"),ok);
      assert.equal(count,1);
    }
  });
});
