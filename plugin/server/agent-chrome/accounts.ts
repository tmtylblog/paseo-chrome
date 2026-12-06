import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";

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
}

export interface AgentChromeConfig {
  /** The one PC Agent Chrome runs on (its computer name). Every other PC leaves it off. */
  host: string;
  accounts: Account[];
  /** Most tabs one account may have open on one site at once. */
  maxTabsPerSite: number;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const COLOR = /^#[0-9a-f]{6}$/i;
const DEFAULT_MAX_TABS_PER_SITE = 3;

/**
 * Agent Chrome's own folder: `%LOCALAPPDATA%\AgentChrome`, which holds the accounts file and the
 * profiles. Overridable for tests.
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
 * The accounts file, `%LOCALAPPDATA%\AgentChrome\accounts.json`. It's local to the one PC Agent
 * Chrome runs on and never in git (the repo only has a blank example), since it names the user's
 * accounts and projects. Without it, or on any PC other than its `host`, Agent Chrome is off. It's
 * re-read whenever it changes, so an edit applies to the next tool call. A file that can't be read
 * leaves every project without accounts rather than with all of them.
 */
export class AccountsStore {
  readonly file: string;
  private cached: { mtimeMs: number; config: AgentChromeConfig } | null = null;
  private problem: string | null = null;

  constructor(
    private readonly log: (message: string) => void = () => {},
    private readonly computerName: string = hostname(),
  ) {
    this.file = join(agentChromeHome(), "accounts.json");
  }

  /** Why Agent Chrome is off on this PC, or null if it's on. */
  unavailable(): string | null {
    this.config();
    return this.problem;
  }

  all(): Account[] {
    return this.config()?.accounts ?? [];
  }

  /** Accounts `project`'s agents may use. */
  forProject(project: string): Account[] {
    return this.all().filter((account) => projectMatches(project, account.projects));
  }

  maxTabsPerSite(): number {
    return this.config()?.maxTabsPerSite ?? DEFAULT_MAX_TABS_PER_SITE;
  }

  private config(): AgentChromeConfig | null {
    if (!existsSync(this.file)) return this.fail(`there's no accounts file (${this.file}), so Agent Chrome is off on this PC`);
    let mtimeMs: number;
    try {
      mtimeMs = statSync(this.file).mtimeMs;
    } catch (error) {
      return this.fail(`the accounts file can't be read: ${String(error)}`);
    }
    if (this.cached?.mtimeMs === mtimeMs) return this.checkHost(this.cached.config);
    try {
      const config = parseConfig(JSON.parse(readFileSync(this.file, "utf8")));
      this.cached = { mtimeMs, config };
      return this.checkHost(config);
    } catch (error) {
      this.cached = null;
      return this.fail(`the accounts file ${this.file} can't be used: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private checkHost(config: AgentChromeConfig): AgentChromeConfig | null {
    if (config.host.toLowerCase() !== this.computerName.toLowerCase()) {
      return this.fail(`Agent Chrome runs on ${config.host}, not on this PC (${this.computerName})`);
    }
    this.problem = null;
    return config;
  }

  private fail(reason: string): null {
    if (this.problem !== reason) this.log(`Agent Chrome: ${reason}`);
    this.problem = reason;
    return null;
  }
}

export function parseConfig(raw: unknown): AgentChromeConfig {
  const { host, accounts, maxTabsPerSite } = (raw ?? {}) as Record<string, unknown>;
  if (typeof host !== "string" || !host.trim()) throw new Error('"host" must be the computer name Agent Chrome runs on');
  if (maxTabsPerSite !== undefined && !(Number.isInteger(maxTabsPerSite) && (maxTabsPerSite as number) >= 1)) {
    throw new Error('"maxTabsPerSite" must be a whole number of at least 1');
  }
  return { host: host.trim(), accounts: parseAccounts(accounts), maxTabsPerSite: (maxTabsPerSite as number | undefined) ?? DEFAULT_MAX_TABS_PER_SITE };
}

export function parseAccounts(list: unknown): Account[] {
  if (!Array.isArray(list)) throw new Error('"accounts" must be a list');
  const seen = new Set<string>();
  return list.map((entry, index) => {
    const { name, color, projects } = (entry ?? {}) as Record<string, unknown>;
    if (typeof name !== "string" || !NAME.test(name)) {
      throw new Error(`account ${index + 1}: name must be lowercase letters, digits and dashes`);
    }
    if (seen.has(name)) throw new Error(`account "${name}" is listed twice`);
    seen.add(name);
    if (color !== undefined && !(typeof color === "string" && COLOR.test(color))) {
      throw new Error(`account "${name}": color must look like #1a73e8`);
    }
    if (projects !== undefined && !(Array.isArray(projects) && projects.every((p) => typeof p === "string"))) {
      throw new Error(`account "${name}": projects must be a list of project names`);
    }
    return { name, color: (color as string | undefined) ?? "#5f6368", projects: (projects as string[] | undefined) ?? [] };
  });
}
