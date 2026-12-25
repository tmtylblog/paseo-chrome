import type { JsonRpcMessage } from "../chrome-bridge";
import type { AgentIdentity } from "../http-endpoint";
import { toolError } from "../tab-ownership";
import { AGENT_CHROME_TOOLS, type AgentChromeTools } from "./tools";

const PROTOCOL_VERSION = "2025-06-18";

/**
 * Agent Chrome's MCP server, answering one message at a time for an agent in `project`, kept to
 * `account` when the user picked one for its session; `who` says which session and agent. Unlike the
 * chrome tools there's no server process behind it: the tools run here, on Patchright.
 */
export function createAgentChromeHandler(tools: AgentChromeTools) {
  return async (message: JsonRpcMessage, project: string | null, account: string | null = null, who?: AgentIdentity): Promise<JsonRpcMessage | null> => {
    const isRequest = message.id !== undefined && message.id !== null;
    if (!isRequest || !message.method) return null;
    const id = message.id;
    switch (message.method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: (message.params?.protocolVersion as string | undefined) ?? PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: "agent-chrome", version: "1.0.0" },
          },
        };
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: AGENT_CHROME_TOOLS } };
      case "tools/call":
        if (!project) return toolError(message, "This Agent Chrome connection doesn't say which Paseo project it belongs to.");
        return tools.call(message, project, account, who);
      default:
        return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
    }
  };
}
