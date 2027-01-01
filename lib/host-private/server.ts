/**
 * The private host entry point: a separate MCP server with only the two
 * read-only host tools. It is NOT wired to any route in api/ or vercel.json,
 * so nothing in production serves it, and /mcp, /mcp/chatgpt, /mcp/muse and
 * every catalog listing are unchanged.
 *
 * Two locks, both closed by default:
 *   1. The pilot switch: HEMMABO_HOST_TOOLS_PILOT must be exactly "on".
 *      Off: tools/list is empty and every call answers pilot_off.
 *   2. The identity: every HTTP request is resolved again by a
 *      HostIdentityResolver from the verified request. The only resolver
 *      shipped is noVerifiedHostIdentity, which verifies nobody, because no
 *      verified host sign-in for MCP exists yet (see the PR). Without an
 *      identity the request is refused with 401 before any tool runs.
 * Identity never comes from tool arguments. Stateless, like api/mcp.ts: a
 * new server and transport per request, so a revoked credential or a
 * switched account takes effect on the next request.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { HostContext, HostStayService } from "./contract.js";
import { HOST_PRIVATE_TOOLS, pilotOffResult, runHostTool } from "./tools.js";

export const HOST_TOOLS_PILOT_ENV = "HEMMABO_HOST_TOOLS_PILOT";

export function hostToolsPilotOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[HOST_TOOLS_PILOT_ENV] === "on";
}

/** Resolves the verified host from a request, or null. Must never read tool arguments. */
export type HostIdentityResolver = (req: IncomingMessage) => Promise<HostContext | null>;

/** The production resolver today: no verified host sign-in for MCP exists, so nobody is let in. */
export const noVerifiedHostIdentity: HostIdentityResolver = async () => null;

export const HOST_PRIVATE_SERVER_INFO = { name: "hemmabo-host-private", version: "0.1.0-pilot" } as const;

export type HostPrivateOptions = {
  service: HostStayService;
  resolveHost?: HostIdentityResolver;
  pilotOn?: () => boolean;
  now?: () => Date;
};

/** One MCP server for one verified request. */
export function createHostPrivateServer(host: HostContext | null, opts: HostPrivateOptions & { pilot: boolean }): Server {
  const server = new Server(HOST_PRIVATE_SERVER_INFO, {
    capabilities: { tools: { listChanged: false } },
    instructions:
      "Private tools for a signed-in vacation rental host about the host's own property. History (what was asked and why it could not be booked then) and a current check (what the host's rules give now) are separate answers. Ask the host for a missing property, year, date or number of guests; never guess them and never add a night the host did not ask about. Nothing is booked.",
  });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: opts.pilot && host ? HOST_PRIVATE_TOOLS.map((t) => ({ ...t })) : [],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = request.params.arguments ?? {};
    if (!opts.pilot) return pilotOffResult((args as Record<string, unknown>).language);
    if (!host) return { content: [{ type: "text", text: "access_denied" }], structuredContent: { status: "error", error: "access_denied" }, isError: true };
    return runHostTool(request.params.name, args, host, opts.service, (opts.now ?? (() => new Date()))());
  });
  return server;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 64 * 1024) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : undefined;
}

function deny(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "Content-Type": "application/json" }).end(
    JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }),
  );
}

/** A node:http handler for the private entry point. Used by local runs and tests; not deployed. */
export function createHostPrivateHttpHandler(opts: HostPrivateOptions) {
  const resolveHost = opts.resolveHost ?? noVerifiedHostIdentity;
  const pilotOn = opts.pilotOn ?? (() => hostToolsPilotOn());
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    const pilot = pilotOn();
    let host: HostContext | null = null;
    if (pilot) {
      try {
        host = await resolveHost(req);
      } catch {
        host = null;
      }
      if (!host) {
        deny(res, 401, "access_denied");
        return;
      }
    }
    let body: unknown;
    try {
      body = await readJson(req);
    } catch {
      deny(res, 400, "invalid_input");
      return;
    }
    const server = createHostPrivateServer(host, { ...opts, pilot });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };
}
