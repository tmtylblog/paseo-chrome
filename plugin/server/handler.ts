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
 * switched off get no browser, and with the tab restriction on, agents only reach their own tabs.
 */
export function createHandler({ bridge, settings, ownership, tabGroups }: HandlerDeps) {
  return async (message: JsonRpcMessage, project: string | null): Promise<JsonRpcMessage | null> => {
    if (message.method !== "tools/call") return bridge.handle(message);
    if (project && !settings.isProjectEnabled(project)) {
      return toolError(
        message,
        `Chrome is switched off for the "${project}" project. The user can switch it on in the Paseo Real Chrome extension.`,
      );
    }
    // Agents created by older versions of the plugin may not say which project they're in.
    const owner = project ?? "";
    const { restrictToOwnTabs } = settings.get();
    const refused = restrictToOwnTabs ? ownership.check(message, owner) : null;
    if (refused) return refused;
    const reply =
      project && isNewPage(message)
        ? await tabGroups.track(project, () => bridge.handle(message))
        : await bridge.handle(message);
    return reply && ownership.filter(message, reply, owner, restrictToOwnTabs);
  };
}

function isNewPage(message: JsonRpcMessage): boolean {
  return message.method === "tools/call" && message.params?.name === "new_page";
}
