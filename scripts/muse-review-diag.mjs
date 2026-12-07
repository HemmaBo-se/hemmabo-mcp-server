#!/usr/bin/env node
// Diagnostic only (never merged): why /mcp/muse did not recognise the test key. Prints facts
// about the GitHub secret (length, character classes) and which endpoint sees the booking tools.
// Never prints the key or any part of it.
const RAW = process.env.MUSE_REVIEW_API_KEY ?? "";
const facts = {
  length: RAW.length,
  ascii_visible_only: /^[\x21-\x7e]*$/.test(RAW),
  alnum_only: /^[A-Za-z0-9]*$/.test(RAW),
  leading_or_trailing_space: RAW !== RAW.trim(),
  has_newline: /[\r\n]/.test(RAW),
  stripe_test_prefix: /^(sk|rk)_test_/.test(process.env.STRIPE_TEST_SECRET_KEY ?? ""),
};
async function list(url, key) {
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (key) headers.Authorization = `Bearer ${key}`;
  try {
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    const text = await res.text();
    const line = text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:"))?.slice(5) ?? "null");
    const tools = (JSON.parse(line)?.result?.tools ?? []).map((t) => t.name);
    return { status: res.status, tools: tools.length, booking: tools.includes("hemmabo_book_stay") };
  } catch (e) { return { error: String(e && e.message || e).slice(0, 120) }; }
}
const out = { facts, checks: {} };
for (const url of ["https://www.hemmabo.com/mcp/muse", "https://hemmabo-mcp-server.vercel.app/mcp/muse"]) {
  out.checks[url] = { raw: await list(url, RAW), trimmed: await list(url, RAW.trim()) };
}
console.log(JSON.stringify(out, null, 2));
console.log(`::notice title=diag::${JSON.stringify(out)}`);
