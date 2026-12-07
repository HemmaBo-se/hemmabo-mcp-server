/**
 * Meta Muse MCP surface — dedicated endpoint /mcp/muse.
 *
 * Serves the SAME server as /mcp, restricted to the four read-only tools in
 * MUSE_TOOL_NAMES (lib/muse-surface.ts), with factual tool descriptions and
 * results that carry facts only: no text that instructs the agent (Muse
 * Connector Guidelines §3.2, platform.muse.ai/docs). /mcp and /mcp/chatgpt
 * stay unchanged.
 */
import type { VercelRequest, VercelResponse } from "./_types.js";
import { serve } from "./mcp.js";

export default function handler(req: VercelRequest, res: VercelResponse) {
  return serve(req, res, "muse");
}
