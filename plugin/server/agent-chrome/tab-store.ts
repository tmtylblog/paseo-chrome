import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agentChromeHome } from "./accounts";

/** One tab as remembered across a Paseo restart. */
export interface TabRecord {
  /** Its page ID, kept so an agent that resumes finds its tab under the same number. */
  id: number;
  url: string;
  title: string;
  owner: string | null;
  session: string | null;
  usedBy: string | null;
  lastUsed: number;
  keep: string | null;
  /** Who handed it to the user, or null. */
  handoff: string | null;
  /** Its session has been on Paseo's list of open ones, so its absence there means something. */
  listed: boolean;
}

/**
 * The tabs each account has open, in `%LOCALAPPDATA%\AgentChrome\tabs.json`, so that after a Paseo
 * restart each session still has its tabs (they open again when next used). It holds page
 * addresses, like Chrome's own history next to it, so it stays on this PC.
 */
export class TabStore {
  readonly file: string;
  private readonly accounts = new Map<string, TabRecord[]>();
  private written = "";

  constructor(private readonly log: (message: string) => void = () => {}) {
    this.file = join(agentChromeHome(), "tabs.json");
    if (!existsSync(this.file)) return;
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8")) as { accounts?: Record<string, unknown> };
      for (const [account, tabs] of Object.entries(saved.accounts ?? {})) {
        if (Array.isArray(tabs)) this.accounts.set(account, tabs.filter(isRecord));
      }
    } catch (error) {
      this.log(`Agent Chrome: ${this.file} can't be used, so the tabs from before the restart are forgotten: ${String(error)}`);
    }
  }

  get(account: string): TabRecord[] {
    return this.accounts.get(account) ?? [];
  }

  /** The highest page ID in use, so new ones start after it. */
  highestId(): number {
    return Math.max(0, ...[...this.accounts.values()].flat().map((tab) => tab.id));
  }

  /** Every account's tabs. */
  all(): [account: string, tabs: TabRecord[]][] {
    return [...this.accounts];
  }

  set(account: string, tabs: TabRecord[]): void {
    if (tabs.length) this.accounts.set(account, tabs);
    else this.accounts.delete(account);
  }

  /** Writes the file if anything changed. Never throws: losing it only costs the tabs' memory of a restart. */
  save(): void {
    const text = JSON.stringify({ version: 1, accounts: Object.fromEntries(this.accounts) }, null, 2);
    if (text === this.written) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const temporary = `${this.file}.${process.pid}.tmp`;
      writeFileSync(temporary, text);
      renameSync(temporary, this.file);
      this.written = text;
    } catch (error) {
      this.log(`Agent Chrome couldn't save its tab list: ${String(error)}`);
    }
  }
}

function isRecord(value: unknown): value is TabRecord {
  const tab = value as Partial<TabRecord> | null;
  const textOrNull = (v: unknown) => v === null || typeof v === "string";
  return (
    typeof tab === "object" &&
    tab !== null &&
    Number.isInteger(tab.id) &&
    typeof tab.url === "string" &&
    typeof tab.title === "string" &&
    textOrNull(tab.owner) &&
    textOrNull(tab.session) &&
    textOrNull(tab.usedBy) &&
    typeof tab.lastUsed === "number" &&
    textOrNull(tab.keep) &&
    textOrNull(tab.handoff) &&
    typeof tab.listed === "boolean"
  );
}
