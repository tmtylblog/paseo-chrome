import { createHash } from "node:crypto";
import type { ChromeBridge, JsonRpcMessage } from "./chrome-bridge";
import type { SettingsStore } from "./settings";
import type { TabGroupHints } from "./tab-groups";
import { toolError, type TabOwnership } from "./tab-ownership";

interface HandlerDeps {
  bridge: Pick<ChromeBridge, "handle">;
  settings: SettingsStore;
  ownership: TabOwnership;
  tabGroups: TabGroupHints;
}

/**
 * Web pages only. Chrome's own pages (chrome://inspect lists every tab, chrome://newtab your top
 * sites), extension pages, view-source: and local files are all off limits. data: pages run in a
 * blank origin with none of your logins.
 */
const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "data:"]);

const MAX_TIMEOUT_MS = 60_000;

/**
 * Handles one MCP message from an agent in `project`, applying the user's settings: projects
 * switched off get no browser, with the tab restriction on agents only reach their own tabs, and
 * while scripts need approval, navigation can't be used to run them.
 */
export function createHandler({ bridge, settings, ownership, tabGroups }: HandlerDeps) {
  return async (message: JsonRpcMessage, project: string | null): Promise<JsonRpcMessage | null> => {
    if (message.method !== "tools/call") return bridge.handle(message);
    if (!project) {
      // Every agent the plugin sets up says which project it's in.
      return toolError(message, "This Chrome connection doesn't say which Paseo project it belongs to.");
    }
    if (!settings.isProjectEnabled(project)) {
      return toolError(
        message,
        `Chrome is switched off for the "${project}" project. The user can switch it on in the Paseo Real Chrome extension.`,
      );
    }
    const { restrictToOwnTabs, askBeforeRiskyTools } = settings.get();
    message = withLimits(message, project);
    const refused =
      navigationRefusal(message, askBeforeRiskyTools) ?? (restrictToOwnTabs ? ownership.check(message, project) : null);
    if (refused) return refused;

    if (!isNewPage(message)) {
      const reply = await bridge.handle(message);
      return reply && ownership.filter(message, reply, project, restrictToOwnTabs);
    }
    // new_page calls are queued one at a time, so the pages listed just before are all that existed.
    return tabGroups.track(project, async () => {
      const before = await pageIds(bridge);
      const reply = await bridge.handle(message);
      if (reply && before) ownership.claimNewPage(reply, before, project);
      return reply && ownership.filter(message, reply, project, restrictToOwnTabs);
    });
  };
}

/**
 * Adjusts arguments every project shares the effects of. Timeouts are capped because several tools
 * hold one queue in the server for everyone, so a huge timeout would stall every project. Isolated
 * contexts share cookies by name, so each project's names get a tag of their own.
 */
function withLimits(message: JsonRpcMessage, project: string): JsonRpcMessage {
  const params = message.params as { name?: unknown; arguments?: Record<string, unknown> } | undefined;
  const args = params?.arguments;
  if (!args) return message;
  const next = { ...args };
  if (typeof next.timeout === "number" && !(next.timeout > 0 && next.timeout <= MAX_TIMEOUT_MS)) {
    next.timeout = MAX_TIMEOUT_MS;
  }
  if (typeof next.isolatedContext === "string") {
    const tag = createHash("sha256").update(project).digest("hex").slice(0, 8);
    if (!next.isolatedContext.endsWith(`-${tag}`)) next.isolatedContext = `${next.isolatedContext}-${tag}`;
  }
  return { ...message, params: { ...params, arguments: next } };
}

/** Every page ID the server knows of, or null if it couldn't say. */
async function pageIds(bridge: Pick<ChromeBridge, "handle">): Promise<Set<number> | null> {
  const reply = await bridge.handle({
    jsonrpc: "2.0",
    id: 0,
    method: "tools/call",
    params: { name: "list_pages", arguments: {} },
  });
  const pages = (reply?.result as { structuredContent?: { pages?: unknown } } | undefined)?.structuredContent?.pages;
  if (!Array.isArray(pages)) return null;
  return new Set(pages.map((page) => page?.id).filter((id): id is number => typeof id === "number"));
}

/**
 * Refuses navigation to anything but web pages. While scripts need approval, it also refuses the
 * ways navigation can run them, since evaluate_script asks the user first: a javascript: URL runs
 * in the page it's opened on, and navigate_page's initScript runs in every page it loads.
 */
function navigationRefusal(message: JsonRpcMessage, askBeforeScripts: boolean): JsonRpcMessage | null {
  const params = message.params as { name?: unknown; arguments?: Record<string, unknown> } | undefined;
  if (params?.name !== "new_page" && params?.name !== "navigate_page") return null;
  const args = params.arguments ?? {};
  const askFirst = "The user has asked to approve scripts, so run JavaScript with evaluate_script instead.";
  if (askBeforeScripts && args.initScript !== undefined) {
    return toolError(message, `initScript isn't available. ${askFirst}`);
  }
  if (args.url === undefined) return null;

  const protocol = typeof args.url === "string" ? protocolOf(args.url) : null;
  if (protocol === "javascript:") {
    return askBeforeScripts ? toolError(message, `javascript: URLs aren't available. ${askFirst}`) : null;
  }
  if (protocol && ALLOWED_PROTOCOLS.has(protocol)) return null;
  if (protocol === "about:" && /^about:blank$/i.test(String(args.url).trim())) return null;
  return toolError(message, "Agents can only open web pages (http and https URLs), not browser, extension or local file pages.");
}

/** Parses the way Chrome does, which drops tabs and line breaks and ignores case in the scheme. */
function protocolOf(url: string): string | null {
  try {
    return new URL(url).protocol;
  } catch {
    // Not an absolute URL; check what's left once characters URLs ignore are removed.
    return /^javascript:/i.test(url.replace(/[\u0000- ]/g, "")) ? "javascript:" : null;
  }
}

function isNewPage(message: JsonRpcMessage): boolean {
  return message.method === "tools/call" && message.params?.name === "new_page";
}
