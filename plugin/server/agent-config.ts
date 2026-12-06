import type { PluginBeforeRequests } from "@getpaseo/plugin/server";
import { PROJECT_HEADER, SEPARATE_AGENT_CHROME_HEADER } from "./http-endpoint";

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

/** Key Agent Chrome appears under, so its tools show as `agent_chrome__*`. */
export const AGENT_CHROME_SERVER_NAME = "agent_chrome";

function agentChromeGuidance(accounts: string[]): string {
  return `## Agent Chrome

The \`${AGENT_CHROME_SERVER_NAME}\` MCP tools drive Agent Chrome: a separate Chrome that only agents use, with one window per account, each signed in to that account's logins. This project can use: ${accounts.join(", ")}. Use it when a task needs one of these logins, or for sites that block automated browsers; otherwise follow the other browsing guidance.

- Call list_accounts, then use_account (or pass account to new_page). Several accounts can be open at once, each in its own window, so you can work as two logins side by side.
- Open your own tabs with new_page. Read pages with take_snapshot and act on its refs (uid). click, fill, type_text, scroll and press_key move the mouse, pause and type like a person, so they take a moment; they also wait while a page settles and while you'd be reading it. Use fill and type_text's exact option for codes, URLs, emails and numbers.
- Sign in only with autofill_login, which has 1Password fill the login. Never type a password. If 1Password doesn't fill it, stop and ask the user.
- If a page shows a CAPTCHA or another bot check, stop and ask the user to solve it in that account's window, then carry on. Never try to solve it and never use a CAPTCHA-solving service.
- Screenshots show only what's on screen; scroll to see more. evaluate_script runs in an isolated world: it sees the page's DOM but not its JavaScript variables. Console messages aren't available.
- Don't hammer sites: one thing at a time, no rapid repeats, and only a few tabs per site. Agent Chrome looks like an ordinary Chrome, but behaviour can still give it away.
- These are the user's real accounts. Don't post, send messages, buy, delete, accept invitations or change account settings unless the user explicitly asked for that action.`;
}

export function withAgentChrome(
  config: AgentSessionConfig,
  options: {
    url: string;
    token: string;
    project: string;
    accounts: string[];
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
          .map((tool) => ({ kind: "mcp" as const, server: AGENT_CHROME_SERVER_NAME, tool })),
      ]
    : null;

  // Tell /mcp this agent has its own agent_chrome server, so the chrome server doesn't list Agent
  // Chrome's tools a second time (it does for agents made before Agent Chrome existed).
  const chrome = config.mcpServers?.[CHROME_MCP_SERVER_NAME];
  const chromeServer: Record<string, NonNullable<typeof chrome>> =
    chrome && chrome.type === "http"
      ? { [CHROME_MCP_SERVER_NAME]: { ...chrome, headers: { ...chrome.headers, [SEPARATE_AGENT_CHROME_HEADER]: "separate" } } }
      : {};

  return {
    ...config,
    mcpServers: {
      ...config.mcpServers,
      ...chromeServer,
      [AGENT_CHROME_SERVER_NAME]: {
        type: "http",
        url: options.url,
        headers: {
          Authorization: `Bearer ${options.token}`,
          [PROJECT_HEADER]: encodeURIComponent(options.project),
        },
      },
    },
    systemPrompt: [config.systemPrompt, agentChromeGuidance(options.accounts)].filter(Boolean).join("\n\n"),
    ...(preapproved?.length ? { toolPolicy: { preapproved } } : {}),
  };
}
