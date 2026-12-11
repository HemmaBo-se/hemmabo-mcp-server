import test from "node:test";
import assert from "node:assert/strict";
import {
  PUBLIC_MCP_ENDPOINT,
  forwardToPublicEndpoint,
  hasDatabaseCredentials,
  isDatabaseToolCall,
  parseJsonRpcBody,
  shouldForward,
} from "./stdio-forward.js";

const FULL_ENV = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "s", SUPABASE_ANON_KEY: "a" };
const call = (name: string) => ({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: {} } });

test("Glama sandbox: the two database tools are forwarded when no credentials are set", () => {
  assert.equal(shouldForward(call("hemmabo_search_properties"), {}), true);
  assert.equal(shouldForward(call("hemmabo_check_availability"), {}), true);
});

test("Glama sandbox: aliases of the database tools are forwarded too", () => {
  assert.equal(isDatabaseToolCall(call("search.properties")), true);
  assert.equal(isDatabaseToolCall(call("search.availability")), true);
});

test("Glama sandbox: VRP and host onboarding tools always run locally", () => {
  for (const name of ["vrp_verify_node", "vrp_get_verified_stay_offer", "hemmabo_check_host_readiness", "hemmabo_get_host_onboarding_link"]) {
    assert.equal(shouldForward(call(name), {}), false, name);
  }
});

test("Glama sandbox: initialize and tools/list are never forwarded", () => {
  assert.equal(shouldForward({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, {}), false);
  assert.equal(shouldForward({ jsonrpc: "2.0", id: 2, method: "tools/list" }, {}), false);
  assert.equal(shouldForward({ jsonrpc: "2.0", method: "notifications/initialized" }, {}), false);
});

test("Glama sandbox: with all credentials set nothing is forwarded", () => {
  assert.equal(hasDatabaseCredentials(FULL_ENV), true);
  assert.equal(shouldForward(call("hemmabo_search_properties"), FULL_ENV), false);
  assert.equal(hasDatabaseCredentials({ SUPABASE_URL: "https://x.supabase.co" }), false);
});

test("Glama sandbox: the message goes unchanged to the public endpoint and its answer comes back", async () => {
  const message = call("hemmabo_search_properties");
  let seen: { url: string; body: string; headers: Record<string, string> } | undefined;
  const answer = { jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: "{}" }] } };
  const out = await forwardToPublicEndpoint(message, async (url, init) => {
    seen = { url, body: init.body, headers: init.headers };
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  });
  assert.equal(seen?.url, PUBLIC_MCP_ENDPOINT);
  assert.equal(PUBLIC_MCP_ENDPOINT, "https://www.hemmabo.com/mcp");
  assert.deepEqual(JSON.parse(seen!.body), message);
  assert.match(seen!.headers.Accept, /application\/json/);
  assert.match(seen!.headers.Accept, /text\/event-stream/);
  assert.equal(seen!.headers.Authorization, undefined, "no credential is sent");
  assert.deepEqual(out, answer);
});

test("Glama sandbox: a network failure becomes a tool error with the same id", async () => {
  const out = await forwardToPublicEndpoint(call("hemmabo_check_availability"), async () => {
    throw new Error("offline");
  }) as { id: unknown; result: { isError: boolean; content: { text: string }[] } };
  assert.equal(out.id, 7);
  assert.equal(out.result.isError, true);
  assert.match(out.result.content[0].text, /offline/);
});

test("Glama sandbox: an SSE answer is read from its last data line", () => {
  assert.deepEqual(parseJsonRpcBody('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n'), { jsonrpc: "2.0", id: 1, result: {} });
  assert.equal(parseJsonRpcBody(""), undefined);
  assert.equal(parseJsonRpcBody("<html>"), undefined);
});
