import type { PluginBeforeRequests } from "@getpaseo/plugin/server";
import { PROJECT_HEADER } from "./http-endpoint";

type AgentSessionConfig = PluginBeforeRequests["agent.create"]["config"];

/** Key the server appears under in each agent's MCP config, so tools show as `chrome__*`. */
export const CHROME_MCP_SERVER_NAME = "chrome";

/**
 * Tools left off the preapproved list when the user wants to be asked first: running JavaScript
 * in a signed-in page, and uploading local files to a website.
 */
export const RISKY_TOOLS = new Set(["evaluate_script", "upload_file"]);

const BROWSER_GUIDANCE = `## Web browsing

Use the \`${CHROME_MCP_SERVER_NAME}\` MCP tools for all web browsing, page inspection and browser automation. They drive the user's own Chrome, which is signed in to their accounts. Don't use other browser tools (Paseo's browser_* tools, Playwright, Claude in Chrome, or launching a separate browser) unless the user asks for one.

- Open your own tabs with new_page and pass their pageId to page tools. Your tabs are put in a tab group named after this project. Don't navigate, type into or close tabs you didn't open unless the user asks. If the user has limited agents to their own tabs, other tabs are hidden from you and calls on them are refused.
- Close the tabs you opened when you're done, unless the user wants to see them.
- These are the user's real accounts. Don't post, send messages, buy, delete, accept invitations or change account settings unless the user explicitly asked for that action.`;

export function withRealChrome(
  config: AgentSessionConfig,
  options: {
    url: string;
    token: string;
    project: string;
    toolNames: string[];
    preapprove: boolean;
    askBeforeRiskyTools: boolean;
  },
): AgentSessionConfig {
  const preapproved = options.preapprove
    ? [
        ...(config.toolPolicy?.preapproved ?? []),
        ...options.toolNames
          .filter((tool) => !(options.askBeforeRiskyTools && RISKY_TOOLS.has(tool)))
          .map((tool) => ({ kind: "mcp" as const, server: CHROME_MCP_SERVER_NAME, tool })),
      ]
    : null;

  return {
    ...config,
    mcpServers: {
      ...config.mcpServers,
      [CHROME_MCP_SERVER_NAME]: {
        type: "http",
        url: options.url,
        headers: {
          Authorization: `Bearer ${options.token}`,
          [PROJECT_HEADER]: encodeURIComponent(options.project),
        },
      },
    },
    systemPrompt: [config.systemPrompt, BROWSER_GUIDANCE].filter(Boolean).join("\n\n"),
    ...(preapproved?.length ? { toolPolicy: { preapproved } } : {}),
  };
}
