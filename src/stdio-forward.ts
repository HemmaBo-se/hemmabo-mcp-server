/**
 * Glama's sandbox without secrets (CEO «bygg» 2026-12-11).
 *
 * Glama's «Try in Browser» runs its own copy of this server through
 * src/stdio.ts. Four of the six tools (the two VRP tools and the two host
 * onboarding tools) read only open HTTPS and need no environment. The two
 * database tools, hemmabo_search_properties and hemmabo_check_availability,
 * read Supabase with the service-role key, and the service-role key must never
 * be handed to a third party: it bypasses every row-level lock.
 *
 * So when the copy has no database credentials, a tools/call for a database
 * tool is sent on, unchanged, to the public live endpoint
 * https://www.hemmabo.com/mcp, which answers anonymous callers. The sandbox
 * then answers exactly like production, and no secret is asked for. With the
 * credentials set, nothing is forwarded: the copy runs the call itself.
 */
import { isHostOnboardingToolName, normalizeToolName } from "../lib/tools.js";
import { isVrpToolName } from "../lib/vrp.js";

export const PUBLIC_MCP_ENDPOINT = "https://www.hemmabo.com/mcp";

type Env = Record<string, string | undefined>;
type FetchLike = (input: string, init: {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: { name?: unknown } & Record<string, unknown>;
}

/** True when this copy can run the database tools itself. */
export function hasDatabaseCredentials(env: Env): boolean {
  return Boolean(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY && env.SUPABASE_ANON_KEY);
}

/** True when the message is a tools/call for a tool that reads the database. */
export function isDatabaseToolCall(message: unknown): boolean {
  const m = message as JsonRpcMessage | null;
  if (!m || typeof m !== "object" || m.method !== "tools/call") return false;
  const raw = m.params?.name;
  if (typeof raw !== "string" || raw.length === 0) return false;
  const name = normalizeToolName(raw);
  return !isVrpToolName(name) && !isHostOnboardingToolName(name);
}

/** True when the call must go to the public endpoint instead of running here. */
export function shouldForward(message: unknown, env: Env): boolean {
  return !hasDatabaseCredentials(env) && isDatabaseToolCall(message);
}

/**
 * Send the JSON-RPC message, unchanged, to the public endpoint and return its
 * JSON-RPC answer. A network error or a non-JSON answer becomes a tool error
 * with the same id, so the client is never left without a reply.
 */
export async function forwardToPublicEndpoint(
  message: unknown,
  fetchImpl: FetchLike,
  endpoint: string = PUBLIC_MCP_ENDPOINT,
): Promise<unknown> {
  const id = (message as JsonRpcMessage | null)?.id ?? null;
  const failure = (detail: string) => ({
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: JSON.stringify({ error: `The public endpoint ${endpoint} could not answer: ${detail}` }) }],
      isError: true,
    },
  });
  try {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    const parsed = parseJsonRpcBody(text);
    if (parsed === undefined) return failure(`HTTP ${res.status}, no JSON-RPC answer`);
    return parsed;
  } catch (err: unknown) {
    return failure(err instanceof Error ? err.message : String(err));
  }
}

/** Read a JSON body, or the last `data:` line of an SSE body. */
export function parseJsonRpcBody(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    const data = trimmed
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean)
      .pop();
    if (!data) return undefined;
    try {
      return JSON.parse(data);
    } catch {
      return undefined;
    }
  }
}
