import { randomUUID } from "node:crypto";
import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import { AGENT_CHROME_SERVER_NAME, CHROME_MCP_SERVER_NAME, withAgentChrome, withRealChrome } from "./server/agent-config";
import { type Account, AccountsStore, agentChromeHome, profileDir } from "./server/agent-chrome/accounts";
import { AccountBrowsers } from "./server/agent-chrome/browsers";
import { Downloads } from "./server/agent-chrome/downloads";
import { createAgentChromeHandler } from "./server/agent-chrome/handler";
import { startDailyHealth } from "./server/agent-chrome/health";
import { HumanInput } from "./server/agent-chrome/input";
import { seedProfile } from "./server/agent-chrome/launch";
import { loadPatchright } from "./server/agent-chrome/load-patchright";
import { withMergedAgentChrome } from "./server/agent-chrome/merged";
import { Pacing } from "./server/agent-chrome/pacing";
import { PcSettings } from "./server/agent-chrome/pc-settings";
import { Sessions } from "./server/agent-chrome/sessions";
import { TabKeeper } from "./server/agent-chrome/tab-keeper";
import { TabStore } from "./server/agent-chrome/tab-store";
import { AGENT_CHROME_TOOL_NAMES, AgentChromeTools } from "./server/agent-chrome/tools";
import { PowerShellWindows } from "./server/agent-chrome/windows";
import { appliedValue, type BrowserChoice, parseBrowserChoice, planBrowsers, readBrowserSetting, recordApplied } from "./server/browser-choice";
import { ChromeBridge } from "./server/chrome-bridge";
import { chromeMcpCommand } from "./server/chrome-mcp";
import { createHandler } from "./server/handler";
import { AGENT_CHROME_PATH, startMcpEndpoint, type McpEndpoint } from "./server/http-endpoint";
import { paseoHome, readOrCreateToken, supportsToolPreapproval } from "./server/paseo-home";
import { listOpenSessions, projectNameFor } from "./server/project-name";
import { SettingsStore } from "./server/settings";
import { SessionPicks, withSessionBrowser } from "./server/session-browser";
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

  // Agent Chrome: a separate Chrome only agents use, one profile and window per account, and the
  // login-less scratch profile for projects no account lists. Off unless this PC has the local
  // accounts file and is on its hosts list.
  const accounts = new AccountsStore(log);
  const pc = new PcSettings(log);
  const quiet = () => pc.focusNever();
  const windows = process.platform === "win32" ? new PowerShellWindows(agentChromeHome(), log) : null;
  const downloads = new Downloads(() => accounts.downloadsFolder(), log);
  downloads.start();
  // Patchright is loaded from the plugin folder at runtime, never bundled (see browser-types.ts).
  const browsers = new AccountBrowsers((dir, options) => loadPatchright(home).launchPersistentContext(dir, options), log, false, windows, quiet, {
    store: new TabStore(log),
    keepOpen: () => accounts.keepOpen(),
  }, downloads);
  const sessions = new Sessions();
  const agentChromeTools = createAgentChromeHandler(
    new AgentChromeTools({ accounts, browsers, input: new HumanInput(windows, Math.random, quiet), settings, pacing: new Pacing(), pc, sessions, downloads }),
  );
  // Paseo hands its API to hooks rather than to the plugin, so the latest one is kept for the tab
  // keeper. Until the first hook runs it has no list of sessions, and closes nothing on a guess.
  let paseoApi: PluginHookContext["paseo"] | null = null;
  // The browser picked for a session holds for its running agents too, from their next call on.
  const picks = new SessionPicks(() => paseoApi?.workspaces ?? null);
  const plan = (choice: BrowserChoice, project: string) => {
    const projectAccounts = accounts.forProject(project);
    return planBrowsers(choice, {
      projectAccounts,
      knownAccounts: accounts.all(),
      agentChromeAvailable: projectAccounts.length > 0,
      everydayEnabled: settings.isProjectEnabled(project),
      log: () => {},
    });
  };
  const agentChrome = withSessionBrowser(agentChromeTools, {
    picks,
    plan,
    record: (session, value) => {
      log(`A running agent's browser changed with its session's: ${value}`);
      if (paseoApi) recordApplied(paseoApi.workspaces, session, value, log);
    },
  });
  const handle = createHandler({
    bridge,
    settings,
    ownership,
    tabGroups,
    picked: async (project, who) => {
      const pick = await picks.of(who?.session);
      return pick && plan(pick, project).everyday;
    },
  });
  const keeper = new TabKeeper({
    browsers,
    sessions,
    openSessions: async () => (paseoApi ? listOpenSessions(paseoApi) : null),
    sharedFolder: () => accounts.tabsFolder(),
    log,
  });
  keeper.start();
  const removeListeners = [
    server.on("agent.turn_started", ({ agent }, { paseo }) => {
      paseoApi = paseo;
      sessions.turnStarted(agent.id, agent.workspaceId);
    }),
    server.on("agent.turn_ended", ({ agent }) => sessions.turnEnded(agent.id)),
    server.on("agent.closed", ({ agent }) => sessions.turnEnded(agent.id)),
    server.on("agent.archived", ({ agent }) => sessions.turnEnded(agent.id)),
    server.on("workspace.archived", ({ workspace }) => sessions.archived(workspace.id)),
  ];
  if (process.platform === "win32") {
    // Give each account's profile its name and colour now, so it looks right even if the user opens
    // it from its shortcut to sign in before any agent has used it.
    for (const account of accounts.all()) {
      try {
        seedProfile(profileDir(account.name), account);
      } catch (error) {
        log(`Couldn't prepare the ${account.name} Agent Chrome profile: ${String(error)}`);
      }
    }
  }

  // Whether each profile still looks signed in, from cookie names while it's closed (account_health).
  const stopHealth = startDailyHealth({ accounts, isOpen: (name) => browsers.isOpen(name), log });

  let endpoint: McpEndpoint | null = null;
  const endpointReady = startMcpEndpoint({
    port: ENDPOINT_PORT,
    token,
    handle,
    agentChrome,
    // Agents made before Agent Chrome existed only reach /mcp; they find its tools there.
    mergedHandle: withMergedAgentChrome(handle, agentChrome, (project) => accounts.forProject(project).length > 0),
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
    paseoApi = paseo;
    const { config } = request;
    if (config.internal || config.mcpServers?.[CHROME_MCP_SERVER_NAME] || config.mcpServers?.[AGENT_CHROME_SERVER_NAME]) {
      return request;
    }

    let project: string;
    try {
      project = await projectNameFor(config.cwd, paseo);
    } catch (error) {
      log(`Skipping browser tools for ${config.provider} agent: ${String(error)}`);
      return request;
    }
    // By default every project gets Agent Chrome where it runs (its accounts, or scratch), and it's
    // where web work goes; the everyday Chrome is only added where the user switched it on. The user
    // can pick another browser for one session (workspace) in its metadata (see browser-choice.ts).
    const rawWorkspaceId = (request as { workspaceId?: unknown }).workspaceId;
    const workspaceId = typeof rawWorkspaceId === "string" && rawWorkspaceId ? rawWorkspaceId : null;
    const choice = parseBrowserChoice(await readBrowserSetting(paseo.workspaces, workspaceId, log));
    settings.remember(project);
    const projectAccounts = accounts.forProject(project);
    const browsersFor = planBrowsers(choice, {
      projectAccounts,
      knownAccounts: accounts.all(),
      agentChromeAvailable: projectAccounts.length > 0,
      everydayEnabled: settings.isProjectEnabled(project),
      log,
    });
    if (browsersFor.choice.kind !== "project") log(`This session's browser choice applies to the ${config.provider} agent in ${project}: ${appliedValue(browsersFor.choice, { everyday: browsersFor.everyday, agentChrome: browsersFor.agentChrome.map((a) => a.name) })}`);
    else if (!browsersFor.everyday) log(`Chrome is switched off for ${project}; not adding Chrome tools to ${config.provider} agent`);

    let next = request;
    let everydayAdded = false;
    let agentChromeAdded: string[] = [];
    if (browsersFor.everyday) {
      try {
        next = await addRealChrome(next, project, browsersFor.agentChrome.length > 0, workspaceId);
        everydayAdded = true;
      } catch (error) {
        // Never block agent creation on the browser.
        log(`Skipping Chrome tools for ${config.provider} agent: ${String(error)}`);
      }
    }
    if (browsersFor.agentChrome.length > 0) {
      try {
        next = await addAgentChrome(next, project, browsersFor.agentChrome, browsersFor.only, workspaceId);
        agentChromeAdded = browsersFor.agentChrome.map((account) => account.name);
      } catch (error) {
        log(`Skipping Agent Chrome tools for ${config.provider} agent: ${String(error)}`);
      }
    }
    // For the folder tree to show; never waited for.
    recordApplied(paseo.workspaces, workspaceId, appliedValue(browsersFor.choice, { everyday: everydayAdded, agentChrome: agentChromeAdded }), log);
    return next;
  });

  /** Adds the user's everyday Chrome (the chrome server). `agentChrome`: the agent gets Agent Chrome too. */
  async function addRealChrome<T extends { config: Parameters<typeof withRealChrome>[0] }>(request: T, project: string, agentChromeHere: boolean, paseoSession: string | null): Promise<T> {
    const { config } = request;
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
        agentChrome: agentChromeHere,
        session: paseoSession,
      }),
    };
  }

  /**
   * Adds Agent Chrome with `profiles`: the accounts that list the project, or the scratch profile,
   * or the one the user picked for the session (`only`, which the tools then enforce).
   */
  async function addAgentChrome<T extends { config: Parameters<typeof withAgentChrome>[0] }>(
    request: T,
    project: string,
    profiles: Account[],
    only: string | null,
    session: string | null,
  ): Promise<T> {
    const { config } = request;
    const allowed = profiles.map((account) => account.name);
    const scratch = profiles.every((account) => account.scratch);
    const { url } = await endpointReady;
    const preapprove = supportsToolPreapproval(config.provider, home);
    const { askBeforeRiskyTools } = settings.get();
    // Paseo's own browser tabs are hidden from the user, so its browser tools go wherever Agent
    // Chrome runs, unless the accounts file lists the project under paseoBrowserProjects.
    const allowPaseoBrowser = accounts.allowsPaseoBrowser(project);
    log(
      `Adding Agent Chrome tools (${allowed.join(", ")}) to ${config.provider} agent in ${project}` +
        (allowPaseoBrowser ? "; Paseo's browser tools allowed" : config.provider === "claude" ? "; Paseo's browser tools removed" : ""),
    );
    return {
      ...request,
      config: withAgentChrome(config, {
        url: url.replace(/\/mcp$/, AGENT_CHROME_PATH),
        token,
        project,
        accounts: allowed,
        toolNames: AGENT_CHROME_TOOL_NAMES,
        preapprove,
        askBeforeRiskyTools,
        scratch,
        focusNever: pc.focusNever(),
        allowPaseoBrowser,
        // Paseo saves these with the agent, so they last as long as it does.
        who: { session, agent: randomUUID() },
        downloadsFolder: downloads.folder(),
        ...(only ? { only } : {}),
      }),
    };
  }

  // Paseo waits for this (up to 2 seconds) before it kills the plugin, so the account browsers get
  // to close cleanly and Chrome records a clean exit.
  return async () => {
    removeHook();
    for (const remove of removeListeners) remove();
    keeper.stop();
    downloads.stop();
    stopHealth();
    endpoint?.close();
    bridge.stop();
    windows?.stop();
    await browsers.closeAll();
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([promise, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);
}
