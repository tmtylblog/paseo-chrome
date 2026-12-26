import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { DEFAULT_KEEP_OPEN } from "./tab-policy";

/** One login (or one person's set of logins) with its own Chrome profile and window. */
export interface Account {
  name: string;
  /** Window theme colour, `#rrggbb`. */
  color: string;
  /**
   * Paseo projects whose agents may use this account, by the name Paseo shows in its sidebar.
   * `*` matches any run of characters, case doesn't matter, and a lone `*` means every project.
   */
  projects: string[];
  /**
   * Sites the account is expected to be signed in to, by host name (`app.example.com`), for the
   * health check. Google, Microsoft, Slack, GitHub and LinkedIn are recognised without listing them.
   */
  sites?: string[];
  /** The login-less profile for projects no account lists (see SCRATCH). */
  scratch?: boolean;
}

export interface AgentChromeConfig {
  /** The PCs Agent Chrome runs on (computer names), or null for every PC that has the file. */
  hosts: string[] | null;
  accounts: Account[];
  /**
   * Projects whose new agents keep Paseo's built-in browser_* tools (patterns as in
   * Account.projects). Everywhere else Agent Chrome runs they're taken away from Claude agents,
   * since that browser's tabs are hidden from the user.
   */
  paseoBrowserProjects: string[];
  /** Sites that always keep a tab open in each account that uses them (see tab-policy.ts). */
  keepOpen: string[];
  /** Folder every PC writes its list of open tabs to, or null. */
  tabsFolder: string | null;
  /** Folder every PC saves Agent Chrome's downloads in, or null for the user's own downloads. */
  downloadsFolder: string | null;
}

/**
 * The profile projects get when no account lists them, so they never fall back to the user's own
 * Chrome. It never holds logins: autofill_login refuses it, agents are told not to sign in, and
 * the profile is wiped every time its browser starts.
 */
export const SCRATCH: Account = Object.freeze({ name: "scratch", color: "#5f6368", projects: ["*"], scratch: true }) as Account;

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const COLOR = /^#[0-9a-f]{6}$/i;
const HOST_NAME = /^[a-z0-9.-]+$/i;
/** A host name with an optional path, such as play.google.com/console. */
const SITE = /^[a-z0-9.-]+(\/[^\s?#]*)?$/i;

/**
 * Agent Chrome's own folder: `%LOCALAPPDATA%\AgentChrome`, which holds the accounts file, this
 * PC's settings and the profiles. Overridable for tests.
 */
export function agentChromeHome(): string {
  if (process.env.AGENT_CHROME_HOME) return process.env.AGENT_CHROME_HOME;
  return join(process.env.LOCALAPPDATA ?? join(homedir(), ".local", "share"), "AgentChrome");
}

export function profileDir(account: string): string {
  return join(agentChromeHome(), "Profiles", account);
}

/** True if `project` matches one of `patterns` (see Account.projects). */
export function projectMatches(project: string, patterns: string[]): boolean {
  return patterns.some((pattern) => {
    if (pattern === "*") return true;
    const regex = new RegExp(`^${pattern.split("*").map(escapeRegex).join(".*")}$`, "i");
    return regex.test(project);
  });
}

function escapeRegex(text: string): string {
  return text.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The accounts file, `%LOCALAPPDATA%\AgentChrome\accounts.json`. It isn't in git (the repo only
 * has a blank example), since it names the user's accounts and projects; each PC keeps its own
 * copy, which can come from one shared list. Without it, or on a PC its `hosts` list leaves out,
 * Agent Chrome is off. It's re-read whenever it changes, so an edit applies to the next tool call.
 *
 * Projects no account lists get the scratch profile. A file that can't be read gives every project
 * the scratch profile only, never the accounts.
 */
export class AccountsStore {
  readonly file: string;
  private cached: { mtimeMs: number; config: AgentChromeConfig } | null = null;
  /** Why Agent Chrome is off on this PC, or null. */
  private off: string | null = null;
  /** Why the accounts can't be used (scratch still works), or null. */
  private broken: string | null = null;
  private lastLogged: string | null = null;

  constructor(
    private readonly log: (message: string) => void = () => {},
    private readonly computerName: string = hostname(),
  ) {
    this.file = join(agentChromeHome(), "accounts.json");
  }

  /** Why Agent Chrome is off on this PC, or null if it's on. */
  unavailable(): string | null {
    this.config();
    return this.off;
  }

  /** Why the accounts file can't be used, while Agent Chrome stays on with the scratch profile only. */
  problem(): string | null {
    this.config();
    return this.broken;
  }

  /** The accounts in the file, without the scratch profile. */
  all(): Account[] {
    return this.config()?.accounts ?? [];
  }

  /** Accounts `project`'s agents may use: the ones that list it, or the scratch profile. */
  forProject(project: string): Account[] {
    if (this.unavailable()) return [];
    const listed = this.all().filter((account) => projectMatches(project, account.projects));
    return listed.length ? listed : [SCRATCH];
  }

  /**
   * Accounts one agent may use. Without `only` that's the project's (forProject). With `only`, the
   * user picked one account (or scratch) for the agent's Paseo session, so it gets exactly that one,
   * whether or not the account lists the project; an account the file no longer has gives none.
   */
  forSession(project: string, only?: string | null): Account[] {
    if (!only) return this.forProject(project);
    if (this.unavailable()) return [];
    if (only === SCRATCH.name) return [SCRATCH];
    const found = this.all().find((account) => account.name === only);
    return found ? [found] : [];
  }

  /** Whether new agents in `project` keep Paseo's built-in browser tools (see paseoBrowserProjects). */
  allowsPaseoBrowser(project: string): boolean {
    return projectMatches(project, this.config()?.paseoBrowserProjects ?? []);
  }

  /** Sites that always keep a tab open: the file's "keepOpen" list, or the usual ones. */
  keepOpen(): string[] {
    return this.config()?.keepOpen ?? DEFAULT_KEEP_OPEN;
  }

  /** Folder every PC writes its list of open tabs to, or null to keep it to this PC. */
  tabsFolder(): string | null {
    return this.config()?.tabsFolder ?? null;
  }

  /** Folder every PC saves downloads in, or null for this PC's own. */
  downloadsFolder(): string | null {
    return this.config()?.downloadsFolder ?? null;
  }

  private config(): AgentChromeConfig | null {
    if (!existsSync(this.file)) return this.fail(`there's no accounts file (${this.file}), so Agent Chrome is off on this PC`, true);
    let mtimeMs: number;
    try {
      mtimeMs = statSync(this.file).mtimeMs;
    } catch (error) {
      return this.fail(`the accounts file can't be read: ${String(error)}`, false);
    }
    if (this.cached?.mtimeMs === mtimeMs) return this.checkHost(this.cached.config);
    try {
      const config = parseConfig(JSON.parse(readFileSync(this.file, "utf8")));
      this.cached = { mtimeMs, config };
      return this.checkHost(config);
    } catch (error) {
      this.cached = null;
      return this.fail(`the accounts file ${this.file} can't be used: ${error instanceof Error ? error.message : String(error)}`, false);
    }
  }

  private checkHost(config: AgentChromeConfig): AgentChromeConfig | null {
    if (config.hosts && !config.hosts.some((host) => host.toLowerCase() === this.computerName.toLowerCase())) {
      return this.fail(`Agent Chrome runs on ${config.hosts.join(", ")}, not on this PC (${this.computerName})`, true);
    }
    this.off = null;
    this.broken = null;
    return config;
  }

  /** `off`: Agent Chrome is off on this PC. Otherwise only the accounts are unusable. */
  private fail(reason: string, off: boolean): null {
    if (this.lastLogged !== reason) this.log(`Agent Chrome: ${reason}${off ? "" : "; projects get the scratch profile only"}`);
    this.lastLogged = reason;
    this.off = off ? reason : null;
    this.broken = off ? null : reason;
    return null;
  }
}

export function parseConfig(raw: unknown): AgentChromeConfig {
  // "maxTabsPerSite" from older files is ignored: there's no tab limit any more.
  const { host, hosts, accounts, paseoBrowserProjects, keepOpen, tabsFolder, downloadsFolder } = (raw ?? {}) as Record<string, unknown>;
  let list: string[] | null = null;
  if (hosts !== undefined) {
    if (!Array.isArray(hosts) || !hosts.length || !hosts.every((h) => typeof h === "string" && h.trim())) {
      throw new Error('"hosts" must be a list of the computer names Agent Chrome runs on');
    }
    list = hosts.map((h: string) => h.trim());
  } else if (host !== undefined) {
    // The older single-PC form.
    if (typeof host !== "string" || !host.trim()) throw new Error('"host" must be the computer name Agent Chrome runs on');
    list = [host.trim()];
  }
  if (paseoBrowserProjects !== undefined && !(Array.isArray(paseoBrowserProjects) && paseoBrowserProjects.every((p) => typeof p === "string"))) {
    throw new Error('"paseoBrowserProjects" must be a list of project names');
  }
  if (keepOpen !== undefined && !(Array.isArray(keepOpen) && keepOpen.every((s) => typeof s === "string" && SITE.test(s)))) {
    throw new Error('"keepOpen" must be a list of sites, such as console.example.com or example.com/console');
  }
  if (tabsFolder !== undefined && !(typeof tabsFolder === "string" && tabsFolder.trim())) {
    throw new Error('"tabsFolder" must be a folder path');
  }
  if (downloadsFolder !== undefined && !(typeof downloadsFolder === "string" && downloadsFolder.trim())) {
    throw new Error('"downloadsFolder" must be a folder path');
  }
  return {
    hosts: list,
    accounts: parseAccounts(accounts),
    paseoBrowserProjects: (paseoBrowserProjects as string[] | undefined) ?? [],
    // Host names compare in lower case; paths don't.
    keepOpen: (keepOpen as string[] | undefined)?.map((site) => site.replace(/^[^/]+/, (h) => h.toLowerCase())) ?? DEFAULT_KEEP_OPEN,
    tabsFolder: (tabsFolder as string | undefined)?.trim() ?? null,
    downloadsFolder: (downloadsFolder as string | undefined)?.trim() ?? null,
  };
}

export function parseAccounts(list: unknown): Account[] {
  if (!Array.isArray(list)) throw new Error('"accounts" must be a list');
  const seen = new Set<string>();
  return list.map((entry, index) => {
    const { name, color, projects, sites } = (entry ?? {}) as Record<string, unknown>;
    if (typeof name !== "string" || !NAME.test(name)) {
      throw new Error(`account ${index + 1}: name must be lowercase letters, digits and dashes`);
    }
    if (name === SCRATCH.name) throw new Error(`"${SCRATCH.name}" is the login-less profile's name; give the account another`);
    if (seen.has(name)) throw new Error(`account "${name}" is listed twice`);
    seen.add(name);
    if (color !== undefined && !(typeof color === "string" && COLOR.test(color))) {
      throw new Error(`account "${name}": color must look like #1a73e8`);
    }
    if (projects !== undefined && !(Array.isArray(projects) && projects.every((p) => typeof p === "string"))) {
      throw new Error(`account "${name}": projects must be a list of project names`);
    }
    if (sites !== undefined && !(Array.isArray(sites) && sites.every((s) => typeof s === "string" && HOST_NAME.test(s)))) {
      throw new Error(`account "${name}": sites must be a list of host names, such as app.example.com`);
    }
    return {
      name,
      color: (color as string | undefined) ?? "#5f6368",
      projects: (projects as string[] | undefined) ?? [],
      ...(sites ? { sites: (sites as string[]).map((s) => s.toLowerCase()) } : {}),
    };
  });
}
