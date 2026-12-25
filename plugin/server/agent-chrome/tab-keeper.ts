import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type AccountBrowsers, factsOf, type TrackedPage } from "./browsers";
import { pcName } from "./launch";
import type { Sessions } from "./sessions";
import { SLEEP_AFTER_MS, type TabFacts, tidy, TYPED_MS } from "./tab-policy";

/** How often tabs are looked over. */
const SWEEP_MS = 60_000;
/** The shared list is rewritten at least this often, so a reader can tell a PC that has stopped. */
const SHARE_AT_LEAST_MS = 5 * 60_000;

/** Paseo's open sessions: ID to title. */
export type OpenSessions = Map<string, string>;

/** One tab in the shared list (see shareable for its address). */
export interface SharedTab {
  id: number;
  account: string;
  title: string;
  address: string;
  project: string | null;
  session: string | null;
  sessionTitle: string | null;
  state: "in use" | "idle" | "asleep" | "yours";
  keepOpen: boolean;
  lastUsed: string;
}

export interface TabKeeperOptions {
  browsers: AccountBrowsers;
  sessions: Sessions;
  /** Paseo's complete list of open sessions, or null when it can't be read just now. */
  openSessions: () => Promise<OpenSessions | null>;
  /** The folder PCs share their tab lists in, or null to keep them to themselves. */
  sharedFolder: () => string | null;
  log: (message: string) => void;
  now?: () => number;
}

/**
 * Looks over every open account's tabs once a minute: puts idle ones to sleep, closes those whose
 * session has ended (the rules are in tab-policy.ts), saves the list for after a restart, and
 * writes this PC's list to the shared folder.
 */
export class TabKeeper {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private sharing = false;
  private shared = { text: "", at: 0 };
  private titles: OpenSessions = new Map();
  private readonly now: () => number;

  constructor(private readonly options: TabKeeperOptions) {
    this.now = options.now ?? Date.now;
  }

  start(): void {
    this.timer = setInterval(() => void this.sweep(), SWEEP_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look over the tabs; a second call while one is running shares it. */
  sweep(): Promise<void> {
    this.running ??= this.look()
      .catch((error: unknown) => this.options.log(`Agent Chrome couldn't look over its tabs: ${String(error)}`))
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private async look(): Promise<void> {
    const { browsers, sessions, log } = this.options;
    const open = await this.options.openSessions().catch(() => null);
    // An empty list is more likely Paseo still starting than every session being gone.
    if (open && open.size > 0) {
      this.titles = open;
      for (const tab of browsers.list()) if (tab.session !== null && open.has(tab.session)) tab.listed = true;
      sessions.reconcile(new Set(open.keys()), browsers.list().flatMap((tab) => (tab.session !== null && tab.listed ? [tab.session] : [])));
    }
    for (const account of browsers.openAccounts()) await browsers.refresh(account);

    let asleep = 0;
    let closed = 0;
    for (const tab of browsers.list()) {
      // Decided again when it's the tab's turn: an agent may have come back to it meanwhile.
      const still = (action: "sleep" | "close") => () => tidy(factsOf(tab), browsers.list().map(factsOf), sessions, this.now()) === action;
      const action = still("close")() ? "close" : still("sleep")() ? "sleep" : null;
      try {
        const unsavedToo = this.now() - tab.lastUsed >= TYPED_MS;
        if (action === "close" && (await browsers.close(tab, still("close"), unsavedToo))) closed++;
        if (action === "sleep" && (await browsers.sleep(tab, still("sleep"), unsavedToo))) asleep++;
      } catch (error) {
        log(`Agent Chrome couldn't ${action} tab ${tab.id}: ${String(error).split("\n")[0]}`);
      }
    }
    if (closed) log(`Agent Chrome closed ${closed} tab${closed === 1 ? "" : "s"} whose session has ended`);
    if (asleep) log(`Agent Chrome put ${asleep} idle tab${asleep === 1 ? "" : "s"} to sleep`);
    browsers.save();
    // Not waited for: a share that's out of reach can take a long time to say so.
    void this.share();
  }

  /** This PC's tabs as the shared list has them. */
  list(): SharedTab[] {
    return this.options.browsers.list().map((tab) => this.describe(tab));
  }

  private describe(tracked: TrackedPage): SharedTab {
    const tab = factsOf(tracked);
    return {
      id: tab.id,
      account: tab.account,
      // What the user opened for themselves is only listed by site.
      title: tab.owner === null ? "" : tracked.title.slice(0, 200),
      address: shareable(tab.url, tab.owner === null),
      project: tab.owner,
      session: tab.session,
      sessionTitle: tab.session ? (this.titles.get(tab.session) ?? null) : null,
      state: this.state(tab),
      keepOpen: tab.keep !== null,
      lastUsed: new Date(tab.lastUsed).toISOString(),
    };
  }

  private state(tab: TabFacts): SharedTab["state"] {
    if (tab.owner === null || tab.handoff) return "yours";
    if (tab.asleep) return "asleep";
    const recent = this.now() - tab.lastUsed < SLEEP_AFTER_MS;
    return recent && this.options.sessions.isWorking(tab.session) ? "in use" : "idle";
  }

  private async share(): Promise<void> {
    const folder = this.options.sharedFolder();
    if (!folder || this.sharing) return;
    const tabs = this.list();
    const text = JSON.stringify(tabs);
    if (text === this.shared.text && this.now() - this.shared.at < SHARE_AT_LEAST_MS) return;
    this.sharing = true;
    try {
      await mkdir(folder, { recursive: true });
      const file = join(folder, `${pcName()}.json`);
      const temporary = `${file}.tmp`;
      await writeFile(temporary, JSON.stringify({ version: 1, host: pcName(), updatedAt: new Date(this.now()).toISOString(), tabs }, null, 2));
      await rename(temporary, file);
      this.shared = { text, at: this.now() };
    } catch (error) {
      this.options.log(`Agent Chrome couldn't write its shared tab list: ${String(error).split("\n")[0]}`);
    } finally {
      this.sharing = false;
    }
  }
}

/**
 * An address fit for the shared list: no sign-in details, parameters or fragment, and no long
 * codes in the path (a reset or invitation link's). `siteOnly` leaves just the site.
 */
export function shareable(url: string, siteOnly = false): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return parsed.protocol;
  const site = `${parsed.protocol}//${parsed.host}`;
  if (siteOnly) return site;
  return site + parsed.pathname.split("/").map((part) => (part.length > 20 && /\d/.test(part) ? "..." : part)).join("/");
}
