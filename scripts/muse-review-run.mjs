#!/usr/bin/env node
// Optional public check of the deployed connector. Only reads the tool list.
// No account, tool execution, host request or payment-provider interaction.
const endpoint = "https://www.hemmabo.com/mcp/muse";
const expected = ["hemmabo_check_availability", "hemmabo_search_properties"];
let ok = false;
try {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  });
  const reply = await response.json();
  const tools = reply?.result?.tools;
  ok = response.ok && reply?.jsonrpc === "2.0" && reply.id === 1 && !reply.error &&
    !reply.result?.nextCursor && Array.isArray(tools) && tools.length === expected.length &&
    expected.every(name => tools.some(t => t?.name === name &&
      t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false));
} catch {
  // A malformed response, redirect or transport failure fails this check.
}
console.log(JSON.stringify({ ok, steps: [{ name: "Only public search and calendar reads", ok }] }));
if (!ok) process.exitCode = 1;
