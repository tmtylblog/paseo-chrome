import type { PluginServerContext } from "@getpaseo/plugin/server";
import { CHROME_MCP_SERVER_NAME, withRealChrome } from "./server/agent-config";
import { ChromeBridge } from "./server/chrome-bridge";
import { chromeMcpCommand } from "./server/chrome-mcp";
import { createHandler } from "./server/handler";
import { startMcpEndpoint, type McpEndpoint } from "./server/http-endpoint";
import { paseoHome, readOrCreateToken, supportsToolPreapproval } from "./server/paseo-home";
import { projectNameFor } from "./server/project-name";
import { SettingsStore } from "./server/settings";
import { TabGroupHints } from "./server/tab-groups";
import { TabOwnership } from "./server/tab-ownership";

/** Fixed so agents resumed after a daemon restart find the endpoint where they left it. */
const ENDPOINT_PORT = 47222;
/** Before-hooks time out at 30 seconds; the first start may still be downloading the package. */
const STARTUP_WAIT_MS = 20_000;

export default function contribute(server: PluginServerContext) {
  const log = (message: string) => console.log(message);
  const home = paseoHome();
  const token = readOrCreateToken(home);
  const ownership = new TabOwnership();
  const bridge = new ChromeBridge({
    ...chromeMcpCommand(process.platform),
    log,
    // Page IDs start again from 1 in a new server, so old owners would point at the wrong tabs.
    onNewServer: () => ownership.reset(),
  });
  const tabGroups = new TabGroupHints();
  const settings = new SettingsStore(home);
  const handle = createHandler({ bridge, settings, ownership, tabGroups });

  let endpoint: McpEndpoint | null = null;
  const endpointReady = startMcpEndpoint({
    port: ENDPOINT_PORT,
    token,
    handle,
    claimTabGroup: () => tabGroups.claim(),
    getSettings: () => settings.get(),
    updateSettings: (patch) => {
      const updated = settings.update(patch);
      log(`Paseo Chrome settings changed: ${JSON.stringify(updated)}`);
      return updated;
    },
    log,
  }).then((started) => {
    endpoint = started;
    log(`Chrome MCP endpoint listening at ${started.url}`);
    return started;
  });
  endpointReady.catch((error: unknown) => log(`Chrome MCP endpoint didn't start: ${String(error)}`));
  // Start the server now so the first agent doesn't wait for npx. This doesn't contact Chrome.
  bridge.ensureStarted().catch((error: unknown) => log(`Chrome MCP server didn't start: ${String(error)}`));

  const removeHook = server.before("agent.create", async ({ request }, { paseo }) => {
    const { config } = request;
    if (config.internal || config.mcpServers?.[CHROME_MCP_SERVER_NAME]) {
      return request;
    }

    try {
      const project = await projectNameFor(config.cwd, paseo);
      settings.remember(project);
      if (!settings.isProjectEnabled(project)) {
        log(`Chrome is switched off for ${project}; not adding Chrome tools to ${config.provider} agent`);
        return request;
      }
      const { url } = await endpointReady;
      const session = await withTimeout(bridge.ensureStarted(), STARTUP_WAIT_MS);
      bridge.connectToChrome();
      const preapprove = session !== null && supportsToolPreapproval(config.provider, home);
      const { askBeforeRiskyTools } = settings.get();
      log(
        `Adding Chrome tools to ${config.provider} agent in ${project}` +
          (preapprove ? ` (preapproved${askBeforeRiskyTools ? ", asks before scripts and uploads" : ""})` : ""),
      );
      return {
        ...request,
        config: withRealChrome(config, {
          url,
          token,
          project,
          toolNames: session?.toolNames ?? [],
          preapprove,
          askBeforeRiskyTools,
        }),
      };
    } catch (error) {
      // Never block agent creation on the browser.
      log(`Skipping Chrome tools for ${config.provider} agent: ${String(error)}`);
      return request;
    }
  });

  return () => {
    removeHook();
    endpoint?.close();
    bridge.stop();
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([promise, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);
}
