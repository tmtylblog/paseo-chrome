import { SCRATCH, type Account } from "./agent-chrome/accounts";

/**
 * Workspace metadata key another plugin (the folder tree) writes to pick the browser for one Paseo
 * session (workspace). Values:
 * - absent or unknown: the project's default.
 * - "everyday": only the user's everyday Chrome, even where the project has it switched off.
 * - "account:<name>": Agent Chrome kept to that one account.
 * - "scratch": Agent Chrome with only the login-less scratch profile.
 */
export const BROWSER_KEY = "paseo-chrome.browser";

/**
 * Workspace metadata key this plugin writes after it decides, for the folder tree to show: the
 * same values as BROWSER_KEY, or "project:<names>" / "everyday+project:<names>" when the project's
 * default applied (account names joined by commas), or "none" when no browser tools were added.
 */
export const APPLIED_KEY = "paseo-chrome.applied";

export type BrowserChoice = { kind: "project" } | { kind: "everyday" } | { kind: "account"; account: string } | { kind: "scratch" };

/** Reads BROWSER_KEY's value. Anything it doesn't recognise means the project's default. */
export function parseBrowserChoice(value: unknown): BrowserChoice {
  if (value === "everyday") return { kind: "everyday" };
  if (value === "scratch") return { kind: "scratch" };
  if (typeof value === "string" && value.startsWith("account:")) {
    const account = value.slice("account:".length).trim();
    if (account) return { kind: "account", account };
  }
  return { kind: "project" };
}

/** Which browser tools a new agent gets. */
export interface BrowserPlan {
  /** The choice that applies: the session's, or "project" when it fell back to the default. */
  choice: BrowserChoice;
  /** Add the everyday Chrome (the chrome server). */
  everyday: boolean;
  /** Agent Chrome profiles to add; none means no agent_chrome server. */
  agentChrome: Account[];
  /** The one account (or "scratch") the session is kept to, sent as the account header. */
  only: string | null;
}

export interface PlanInputs {
  /** What forProject gives the project: its accounts, scratch, or none where Agent Chrome is off. */
  projectAccounts: Account[];
  /** Every account in the accounts file (none where Agent Chrome is off). */
  knownAccounts: Account[];
  /** Agent Chrome runs on this PC. */
  agentChromeAvailable: boolean;
  /** The project's switch for the everyday Chrome. */
  everydayEnabled: boolean;
  log: (message: string) => void;
}

/** Turns the session's choice into the browser tools to add, falling back to the project default. */
export function planBrowsers(choice: BrowserChoice, inputs: PlanInputs): BrowserPlan {
  const fallback: BrowserPlan = {
    choice: { kind: "project" },
    everyday: inputs.everydayEnabled,
    agentChrome: inputs.projectAccounts,
    only: null,
  };
  switch (choice.kind) {
    case "everyday":
      return { choice, everyday: true, agentChrome: [], only: null };
    case "scratch":
      if (!inputs.agentChromeAvailable) {
        inputs.log("This session is set to the scratch profile, but Agent Chrome is off on this PC; using the project's default");
        return fallback;
      }
      return { choice, everyday: false, agentChrome: [SCRATCH], only: SCRATCH.name };
    case "account": {
      const found = inputs.agentChromeAvailable ? inputs.knownAccounts.find((account) => account.name === choice.account) : undefined;
      if (!found) {
        inputs.log(
          inputs.agentChromeAvailable
            ? `This session is set to the "${choice.account}" Agent Chrome account, which the accounts file doesn't have; using the project's default`
            : `This session is set to the "${choice.account}" Agent Chrome account, but Agent Chrome is off on this PC; using the project's default`,
        );
        return fallback;
      }
      return { choice, everyday: false, agentChrome: [found], only: found.name };
    }
    case "project":
      return fallback;
  }
}

/** APPLIED_KEY's value for what was actually added. */
export function appliedValue(choice: BrowserChoice, added: { everyday: boolean; agentChrome: string[] }): string {
  if (!added.everyday && added.agentChrome.length === 0) return "none";
  switch (choice.kind) {
    case "everyday":
      return "everyday";
    case "scratch":
      return "scratch";
    case "account":
      return `account:${choice.account}`;
    case "project": {
      const names = added.agentChrome.join(",");
      return added.everyday ? `everyday+project:${names}` : `project:${names}`;
    }
  }
}

/** The part of Paseo's workspace handle used here. Hosts before 0.21.6 lack setMetadata. */
interface WorkspaceMetadataHandle {
  refresh(): Promise<{ metadata?: Record<string, unknown> | null } | null>;
  setMetadata?(patch: Record<string, string | null>): Promise<void>;
}

interface WorkspacesApi {
  ref(workspaceId: string): unknown;
}

/** Waits at most this long for the workspace's metadata, so agent creation never stalls on it. */
const READ_TIMEOUT_MS = 5_000;

/** The session's BROWSER_KEY value, or undefined when there's none or it can't be read. */
export async function readBrowserSetting(workspaces: WorkspacesApi, workspaceId: string | null | undefined, log: (message: string) => void): Promise<unknown> {
  if (!workspaceId) return undefined;
  try {
    const handle = workspaces.ref(workspaceId) as WorkspaceMetadataHandle;
    const workspace = await Promise.race([
      handle.refresh(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), READ_TIMEOUT_MS).unref?.()),
    ]);
    return workspace?.metadata?.[BROWSER_KEY];
  } catch (error) {
    log(`Couldn't read the browser chosen for workspace ${workspaceId}; using the project's default: ${String(error)}`);
    return undefined;
  }
}

/** Records APPLIED_KEY on the workspace. Best effort: it never throws and isn't waited for. */
export function recordApplied(workspaces: WorkspacesApi, workspaceId: string | null | undefined, value: string, log: (message: string) => void): void {
  if (!workspaceId) return;
  try {
    const handle = workspaces.ref(workspaceId) as WorkspaceMetadataHandle;
    if (typeof handle.setMetadata !== "function") return;
    handle.setMetadata({ [APPLIED_KEY]: value }).catch((error: unknown) => log(`Couldn't record the browser used in workspace ${workspaceId}: ${String(error)}`));
  } catch (error) {
    log(`Couldn't record the browser used in workspace ${workspaceId}: ${String(error)}`);
  }
}
