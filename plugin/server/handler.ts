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
    const refused =
      (askBeforeRiskyTools ? scriptViaNavigation(message) : null) ??
      (restrictToOwnTabs ? ownership.check(message, project) : null);
    if (refused) return refused;
    const reply = isNewPage(message)
      ? await tabGroups.track(project, () => bridge.handle(message))
      : await bridge.handle(message);
    return reply && ownership.filter(message, reply, project, restrictToOwnTabs);
  };
}

/**
 * evaluate_script asks the user first, so navigation mustn't be a way round it: a javascript: URL
 * runs in the page it's opened on, and navigate_page's initScript runs in every page it loads.
 */
function scriptViaNavigation(message: JsonRpcMessage): JsonRpcMessage | null {
  const params = message.params as { name?: unknown; arguments?: Record<string, unknown> } | undefined;
  if (params?.name !== "new_page" && params?.name !== "navigate_page") return null;
  const args = params.arguments ?? {};
  const blocked = "The user has asked to approve scripts, so run JavaScript with evaluate_script instead.";
  if (args.initScript !== undefined) return toolError(message, `initScript isn't available. ${blocked}`);
  if (typeof args.url === "string" && isScriptUrl(args.url)) {
    return toolError(message, `javascript: URLs aren't available. ${blocked}`);
  }
  return null;
}

/** Parses the way Chrome does, which drops tabs and line breaks and ignores case in the scheme. */
function isScriptUrl(url: string): boolean {
  try {
    return new URL(url).protocol === "javascript:";
  } catch {
    // Not an absolute URL; check what's left once characters URLs ignore are removed.
    return /^javascript:/i.test(url.replace(/[\u0000- ]/g, ""));
  }
}

function isNewPage(message: JsonRpcMessage): boolean {
  return message.method === "tools/call" && message.params?.name === "new_page";
}
