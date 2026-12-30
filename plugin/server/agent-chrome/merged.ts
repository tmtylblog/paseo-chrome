import type { JsonRpcMessage } from "../chrome-bridge";
import type { AgentIdentity } from "../http-endpoint";
import { toolError } from "../tab-ownership";
import { AGENT_CHROME_TOOLS } from "./tools";

type Handle = (message: JsonRpcMessage, project: string | null, account?: string | null, who?: AgentIdentity) => Promise<JsonRpcMessage | null>;

/** Agent Chrome's tools as listed on the chrome server: `agent_chrome_list_accounts` and so on. */
export const MERGED_PREFIX = "agent_chrome_";

/**
 * The chrome server's handler with Agent Chrome's tools added, for sessions created before Agent
 * Chrome existed. Paseo keeps the MCP config an agent was created with, and its resume hook can't
 * add a server, so those sessions only ever reach /mcp. Here they find Agent Chrome's tools under
 * MERGED_PREFIX, whenever `available(project)` says this PC and project may use it. Anything else
 * goes to the chrome handler unchanged.
 */
export function withMergedAgentChrome(chrome: Handle, agentChrome: Handle, available: (project: string) => boolean): Handle {
  return async (message, project, account, who) => {
    const enabled = project !== null && available(project);
    if (message.method === "tools/call") {
      const name = (message.params as { name?: unknown } | undefined)?.name;
      if (typeof name === "string" && name.startsWith(MERGED_PREFIX)) {
        if (!enabled) return toolError(message, "Agent Chrome isn't available to this project on this PC.");
        return agentChrome({ ...message, params: { ...message.params, name: name.slice(MERGED_PREFIX.length) } }, project, account, who);
      }
      return chrome(message, project, account, who);
    }
    const reply = await chrome(message, project, account, who);
    if (!enabled || message.method !== "tools/list" || !reply) return reply;
    const result = reply.result as { tools?: unknown[]; nextCursor?: string } | undefined;
    // Only the last page of the list gets them, so paging clients see each tool once.
    if (!Array.isArray(result?.tools) || result.nextCursor) return reply;
    const extra = AGENT_CHROME_TOOLS.map((tool) => ({
      ...tool,
      name: MERGED_PREFIX + tool.name,
      description: `Agent Chrome (use it for all web work, rather than the chrome tools: a separate agent-only Chrome, one window per account; start with ${MERGED_PREFIX}list_accounts): ${tool.description}`,
    }));
    return { ...reply, result: { ...result, tools: [...result.tools, ...extra] } };
  };
}
