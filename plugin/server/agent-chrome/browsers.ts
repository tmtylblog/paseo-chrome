import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext, Dialog, Page } from "./browser-types";
import { agentChromeHome, profileDir, SCRATCH, type Account } from "./accounts";
import { loadSqlite } from "./health";
import { keepSignIns, launchOptions, markCleanExit, seedProfile, setDownloadFolder, windowTitle } from "./launch";
import { TabHelper, targetIdOf, writeTabHelper } from "./tab-helper";
import { type Caller, callerKey, nextKeep, type TabFacts } from "./tab-policy";
import type { Downloads } from "./downloads";
import { ensureOnePassword } from "./one-password";
import type { TabRecord, TabStore } from "./tab-store";
import type { Foreground, Presented, WindowControl } from "./windows";

export interface TrackedPage {
  id: number;
  /** While the tab sleeps this is its closed page; wake() puts the new one here. */
  page: Page;
  account: string;
  /** The project that opened it, or null for tabs someone opened by hand. */
  owner: string | null;
  /** A dialog the page is waiting on, until handle_dialog answers it. */
  dialog: Dialog | null;
  /** The account's window it's a tab of, when known; null when it can't be found. */
  hwnd: number | null;
  /** When a tool last used it (ms), so show_window can pick the project's latest tab. */
  lastUsed: number;
  /** The Paseo session it stays open for, or null when that isn't known. */
  session: string | null;
  /** callerKey of the agent that last used it, or null. */
  usedBy: string | null;
  /**
   * Set once something has been typed into the page, or the user has been in it, so a half-filled
   * form isn't lost: which document that was (docOf), since only a real page load clears it.
   */
  typed: number | null;
  /** The keep-open site it's on, or null. */
  keep: string | null;
  /** Its title when last looked at. */
  title: string;
  /** Its last web address, which stands in while the page can't be reached and shows Chrome's error. */
  webUrl: string;
  /** Its session has been on Paseo's list of open ones (see Sessions.reconcile). */
  listed: boolean;
  /**
   * Set while the tab sleeps: Chrome's id for it (null until Chrome has given one) and its address.
   * `stored`: its browser has closed since, so Chrome has no tab for it until it's next used.
   */
  asleep: { tabId: number | null; url: string; stored?: true } | null;
  /**
   * Handed to the user with show_window, by this agent (callerKey): input and navigation are
   * refused until that agent, or another of the tab's session, reads the page again with
   * take_snapshot (after the user says they're done).
   */
  handoff: string | null;
}

interface OpenAccount {
  account: Account;
  context: BrowserContext;
  /** The tab the browser was started for, until newPage hands it to its caller. */
  first: Page | null;
  /** The account's one window: Chrome's id for it (new tabs go there) and its Windows handle. */
  windowId: number | null;
  hwnd: number | null;
  /** Switches tabs without bringing the window forward (focus "never"); null if it didn't load. */
  helper: TabHelper | null;
}

/** What AccountBrowsers needs to bring tabs back after a restart and know which sites to keep. */
export interface Remembering {
  store: TabStore;
  keepOpen: () => string[];
}

export type Launch = (dir: string, options: ReturnType<typeof launchOptions>) => Promise<BrowserContext>;

/** Pages can open popups a moment after an action; look again this much later. */
const LATE_SETTLE_MS = 1500;
/**
 * How long closeAll waits for the browsers to close. Paseo gives a stopping plugin 2 seconds before
 * it kills the process; a browser closes in about 0.3 seconds (measured).
 */
const CLOSE_WAIT_MS = 1500;

/** A download with no tab of its own belongs to an agent that did something this recently. */
const DOWNLOAD_MS = 30_000;
/** How long the tab helper may take to answer. */
const HELPER_WAIT_MS = 5_000;
/** A new tab that hasn't appeared this long after every other tab went isn't going to. */
const WINDOW_GONE_MS = 2_000;
/** How long Chrome may take to let go of a profile after closing. */
const PROFILE_WAIT_MS = 10_000;
/** After a page closes by itself, how long the account's window may still be on its way out. */
const WINDOW_CLOSING_MS = 5_000;
/** How long to wait for a sleeping tab to load again, and for a new tab to appear. */
const TAB_WAIT_MS = 15_000;

/** Stands in for the page of a tab whose browser has closed. */
const UNLOADED = { url: () => "about:blank", isClosed: () => true, title: () => Promise.resolve("") } as unknown as Page;

/** The tab's address, asleep or not; the page it was meant to show, if that couldn't be reached. */
export function urlOf(tracked: TrackedPage): string {
  if (tracked.asleep) return tracked.asleep.url;
  const url = tracked.page.url();
  if (/^https?:/i.test(url)) tracked.webUrl = url;
  return /^chrome-error:/i.test(url) && tracked.webUrl ? tracked.webUrl : url;
}

/** Tells one page load from the next, in the same tab or at the same address; null if it can't be read. */
export async function docOf(page: Page): Promise<number | null> {
  const origin = await within(page.evaluate("performance.timeOrigin"), 2000).catch(() => null);
  return typeof origin === "number" ? origin : null;
}

/** The tab as the rules in tab-policy.ts see it. */
export function factsOf(tracked: TrackedPage): TabFacts & { tracked: TrackedPage } {
  const url = urlOf(tracked);
  return {
    tracked,
    id: tracked.id,
    account: tracked.account,
    url,
    owner: tracked.owner,
    session: tracked.session,
    usedBy: tracked.usedBy,
    lastUsed: tracked.lastUsed,
    handoff: tracked.handoff !== null,
    dialog: tracked.dialog !== null,
    typed: tracked.typed !== null,
    asleep: tracked.asleep !== null,
    keep: tracked.keep,
  };
}

/** A tab with nothing in it: Chrome's start-up tab, or a new-tab page. */
export function isBlank(url: string): boolean {
  return /^(about:blank|chrome:\/\/new-?tab(-page)?\/?|chrome-search:\/\/local-ntp\/.*)?$/i.test(url.trim());
}

/**
 * The account browsers that are open: one Chrome process and ONE window per account, each on its own
 * profile, so several can run side by side. A browser starts with the first page an agent opens in
 * it, and stays open until the daemon stops or the user closes its window. Every later page, from
 * any agent or project using the account, opens as a new tab in that same window; agents sharing an
 * account share its browser. There's no limit on tabs. A browser isn't started for a profile that
 * another Chrome already has open (its sign-in shortcut, say): Chrome would refuse it anyway, after
 * handing the launch to that Chrome.
 *
 * Nothing here decides to close a tab: tab-keeper.ts does, by the rules in tab-policy.ts, with
 * sleep(), wake() and close(). Every tab opens straight at its page (never a blank tab that's then
 * navigated), and Chrome's own blank start-up tab is closed only once the first real tab exists, so
 * the browser always has at least one real tab and never ends up with blank ones. The browsers are
 * closed, cleanly, only when the plugin stops (closeAll).
 *
 * A sleeping tab stays in the tab strip with its memory freed. Its page is gone as far as DevTools
 * knows, and waking it is a new page, so the TrackedPage outlives both and keeps its ID; the two are
 * matched by Chrome's tab id. A sleeping tab the user clicks wakes by itself and is matched the same
 * way (relink).
 *
 * With `remember`, tabs outlive the browser too: they're saved as they change, and after a Paseo
 * restart, or after someone closes the account's window, each is still listed with its ID, project
 * and session, and opens again at the same address when it's next used (stored). Keep-open sites
 * open with their account's browser. Sign-ins that would only last until the browser closes are
 * kept as well (keepSignIns).
 *
 * A page's popups don't get a window of their own either: a popup that opens in another window (a
 * window.open with a size, a sign-in popup) is moved into the account's window as a tab by the tab
 * helper (adoptPopup), keeping its opener. A normal window someone opened by hand is left alone.
 *
 * Chrome is told its last session ended cleanly before it starts (markCleanExit), so a browser that
 * was killed rather than closed doesn't come back with a "Restore pages?" window.
 *
 * Pages get IDs that are unique across accounts. A page belongs to the project that opened it, and
 * popups belong to whoever owns the page that opened them.
 *
 * In quiet mode (`quiet()`, the PC's focus "never" setting) nothing that makes Chrome ask Windows
 * for the foreground is used: tabs open in the background in the account's window and are made the
 * showing tab by the tab helper (tab-helper.ts), which switches tabs without activating the window,
 * and after every action the account's windows are kept from flashing in the taskbar and, if one did
 * take the foreground anyway (Chrome starting, or a page's own popup, while nobody was using the
 * PC), the foreground goes straight back.
 *
 * The scratch profile is deleted every time its browser starts, so it never keeps a login.
 */
export class AccountBrowsers {
  private readonly open = new Map<string, Promise<OpenAccount>>();
  private readonly pages = new Map<number, TrackedPage>();
  private readonly byPage = new WeakMap<Page, TrackedPage>();
  /** Dialogs that opened before their page was tracked. */
  private readonly early = new WeakMap<Page, Dialog>();
  private nextId = 1;
  /** new_page calls in progress per account; the opener-less tab each one opens is tracked by it. */
  private readonly opening = new Map<string, number>();
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Each open account's Chrome browser process, found from its titled window. */
  private readonly pids = new Map<string, number>();
  /** When show_window last handed each account's window to the user (ms). */
  private readonly shownAt = new Map<string, number>();
  /**
   * Tabs being woken, so calls that need the same one wait for one load. `unasked`: no agent wanted
   * it, so its failing doesn't matter to one that then does.
   */
  private readonly waking = new Map<number, { done: Promise<void>; unasked: boolean }>();
  /** Pages closed here, as opposed to by the user or Chrome, and the IDs of their tabs. */
  private readonly closedHere = new WeakSet<Page>();
  private readonly finished = new Set<number>();
  /** When a page last closed other than here (ms): the account's window may be closing. */
  private readonly lostAt = new Map<string, number>();
  /** When each account's browser last went away (ms): Chrome may still be finishing. */
  private readonly closedAt = new Map<string, number>();
  /** closeAll has saved the tabs; what closes after that must not change the list. */
  private stopping = false;

  constructor(
    private readonly launch: Launch,
    private readonly log: (message: string) => void,
    private readonly headless = false,
    private readonly windows: WindowControl | null = null,
    private readonly quiet: () => boolean = () => false,
    private readonly remember: Remembering | null = null,
    private readonly downloads: Downloads | null = null,
  ) {
    if (!remember) return;
    this.nextId = remember.store.highestId() + 1;
    for (const [account, records] of remember.store.all()) this.bringBack(account, records);
  }

  /**
   * The agent a download is for: the one using its tab. A tab opened just for a download may have
   * come and gone unnoticed, so then it's the agent that last did something in the account.
   */
  private downloader(account: string, page: Page): string | null {
    const tracked = this.byPage.get(page);
    if (tracked?.usedBy) return tracked.usedBy;
    if (tracked) return null;
    const latest = this.list()
      .filter((t) => t.account === account && t.usedBy !== null)
      .sort((a, b) => b.lastUsed - a.lastUsed)[0];
    return latest && Date.now() - latest.lastUsed < DOWNLOAD_MS ? latest.usedBy : null;
  }

  /** Lists saved tabs again; each opens when it's next used. One a user opened by hand isn't. */
  private bringBack(account: string, records: TabRecord[]): void {
    for (const { url, ...record } of records) {
      if (record.owner === null || this.pages.has(record.id)) continue;
      this.pages.set(record.id, { ...this.entry(UNLOADED, account, record.owner), ...record, webUrl: url, asleep: { tabId: null, url, stored: true } });
    }
  }

  isOpen(account: string): boolean {
    return this.open.has(account);
  }

  /**
   * show_window: brings the tab's window to the front on purpose so the person at the PC can act in
   * it, in either focus mode. The tab is made the showing one, and the window is restored if
   * minimised, maximised if small, and flashed in the taskbar.
   */
  async show(tracked: TrackedPage): Promise<Presented> {
    if (!this.windows) throw new Error("Showing a window is only possible on Windows.");
    this.shownAt.set(tracked.account, Date.now());
    // Makes it the window's showing tab.
    await tracked.page.bringToFront();
    let hwnd = tracked.hwnd && (await this.windows.info(tracked.hwnd)) ? tracked.hwnd : null;
    if (!hwnd) hwnd = (await this.windows.find(windowTitle(tracked.account)))?.hwnd ?? null;
    if (!hwnd) {
      throw new Error(`The "${windowTitle(tracked.account)}" window can't be found. It may have been closed by hand; open the page again with new_page.`);
    }
    return this.windows.present(hwnd);
  }

  /**
   * Opens `url` in a new tab of the account's browser (starting it if needed), owned by `owner` and,
   * when known, kept open for the caller's session.
   */
  async newPage(account: Account, owner: string, url: string, caller: Caller = { project: owner, session: null, agent: null }): Promise<TrackedPage> {
    const tracked = await this.openNew(account, owner, url);
    tracked.session = caller.session;
    tracked.usedBy = callerKey(caller);
    tracked.webUrl ||= url;
    // From the address asked for, before the site sends it off to sign in.
    tracked.keep = nextKeep(url, null, this.keepOpen());
    this.save();
    return tracked;
  }

  private keepOpen(): string[] {
    return this.remember?.keepOpen() ?? [];
  }

  private openNew(account: Account, owner: string, url: string): Promise<TrackedPage> {
    return this.openPage(account, url, (page) => this.track(page, account.name, owner));
  }

  /**
   * Opens `url` in a new tab, starting the browser if needed; `track` says whose tab it is. With
   * `only`, just in that browser: if it's closing, it stays closed.
   */
  private async openPage(account: Account, url: string, track: (page: Page) => TrackedPage, only?: Promise<OpenAccount>): Promise<TrackedPage> {
    this.opening.set(account.name, (this.opening.get(account.name) ?? 0) + 1);
    try {
      if (this.stopping) throw new Error("Paseo is stopping, so Agent Chrome isn't opening anything.");
      if (only) {
        const open = await only;
        return await this.exclusive(account.name, async () => {
          if (this.open.get(account.name) !== only || !hasPage(open.context)) throw new Error("The window has been closed");
          const tracked = track(await this.openTab(open, url, true));
          tracked.hwnd = open.hwnd;
          return tracked;
        });
      }
      for (let attempt = 0; ; attempt++) {
        const tracked = await this.tryOpenPage(account, url, track, attempt < 2);
        if (tracked) return tracked;
      }
    } finally {
      this.opening.set(account.name, (this.opening.get(account.name) ?? 1) - 1);
    }
  }

  /** One go at openPage; null (if `again`) when the browser closed before its turn came. */
  private async tryOpenPage(account: Account, url: string, track: (page: Page) => TrackedPage, again: boolean): Promise<TrackedPage | null> {
      let opening = this.open.get(account.name);
      if (!opening) {
        opening = this.start(account, url);
        this.open.set(account.name, opening);
        opening.catch(() => this.open.delete(account.name));
        const started = await opening;
        const first = started.first;
        started.first = null;
        if (first) {
          const tracked = track(first);
          tracked.hwnd = started.hwnd;
          return tracked;
        }
      }
      const open = await opening;
      const gone = () => again && this.open.get(account.name) !== opening;
      return await this.exclusive(account.name, async () => {
        if (gone()) return null;
        // A new tab in the account's one window. In quiet mode it opens in the background (a
        // foreground tab makes Chrome ask Windows for the foreground) and the tab helper then makes
        // it the showing tab.
        const quiet = this.quiet();
        const page = await this.openTab(open, url, quiet).catch(async (error: unknown) => {
          // Its window was closed by hand just now. A page opened at that moment can stop Chrome
          // from finishing, which leaves it running with no window: see it off, and start again.
          if (!again || hasPage(open.context)) throw error;
          await this.closeBrowser(account.name, opening);
          return null;
        });
        if (!page) return null;
        const tracked = track(page);
        tracked.hwnd = open.hwnd;
        if (quiet && !(await this.showTab(tracked))) this.log(`Agent Chrome couldn't switch ${account.name} to its new tab without bringing the window forward`);
        return tracked;
      });
  }

  get(id: number): TrackedPage | undefined {
    const tracked = this.pages.get(id);
    if (tracked && !tracked.asleep && tracked.page.isClosed()) {
      this.pages.delete(id);
      return undefined;
    }
    return tracked;
  }

  list(): TrackedPage[] {
    return [...this.pages.keys()].map((id) => this.get(id)).filter((p): p is TrackedPage => Boolean(p));
  }

  /**
   * Makes the tab its window's showing tab without bringing the window forward (the tab helper), so
   * focus "never" can act in it. True once it's showing.
   */
  async showTab(tracked: TrackedPage): Promise<boolean> {
    if (await isShowing(tracked.page)) return true;
    const open = await this.open.get(tracked.account)?.catch(() => null);
    if (!open?.helper) return false;
    try {
      await open.helper.show(tracked.page);
    } catch (error) {
      this.log(`Agent Chrome's tab helper couldn't switch tabs: ${String(error).split("\n")[0]}`);
      return false;
    }
    for (let waited = 0; waited < 1000; waited += 50) {
      if (await isShowing(tracked.page)) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  }

  /**
   * Puts an idle tab to sleep, if `still` says it should once it's this tab's turn. False if it's
   * the showing tab, plays sound, or has something unsaved in it (unless `unsavedToo`).
   */
  sleep(tracked: TrackedPage, still: () => boolean = () => true, unsavedToo = false): Promise<boolean> {
    return this.exclusive(tracked.account, async () => {
      const helper = (await this.open.get(tracked.account)?.catch(() => null))?.helper;
      if (!helper || tracked.asleep || tracked.page.isClosed() || (!unsavedToo && (await unsaved(tracked.page))) || !still()) return false;
      tracked.title = (await within(tracked.page.title(), 2000).catch(() => "")) || tracked.title;
      if (!still()) return false;
      // Set first: Chrome closes the page while discarding the tab.
      const asleep: NonNullable<TrackedPage["asleep"]> = { tabId: null, url: urlOf(tracked) };
      tracked.asleep = asleep;
      const result = await helper.sleep(tracked.page).catch((error: unknown) => ({ refused: String(error).split("\n")[0], tabId: undefined }));
      if (result.tabId !== undefined) {
        asleep.tabId = result.tabId;
        return true;
      }
      tracked.asleep = null;
      if (tracked.page.isClosed()) this.pages.delete(tracked.id);
      return false;
    });
  }

  /**
   * Loads the tab again if it's asleep, so tools can use it. `account` is the tab's. With `only`,
   * no agent asked for it, and it's opened in that browser or not at all.
   */
  async wake(tracked: TrackedPage, account: Account, only?: Promise<OpenAccount>): Promise<void> {
    for (let under = this.waking.get(tracked.id); under; under = this.waking.get(tracked.id)) {
      const failed = await under.done.then(
        () => null,
        (error: unknown) => ({ error }),
      );
      if (failed && !under.unasked) throw failed.error;
    }
    if (!tracked.asleep) return;
    const load = tracked.asleep.stored ? this.reopen(tracked, account, tracked.asleep.url, only) : this.exclusive(tracked.account, () => this.load(tracked));
    const done = load.finally(() => this.waking.delete(tracked.id));
    this.waking.set(tracked.id, { done, unasked: only !== undefined });
    await done;
  }

  private async reopen(tracked: TrackedPage, account: Account, url: string, only?: Promise<OpenAccount>): Promise<void> {
    tracked.webUrl = url;
    const attach = (page: Page) => {
      this.attach(tracked, page);
      return tracked;
    };
    await this.openPage(account, url, attach, only);
    await tracked.page.waitForLoadState("domcontentloaded", { timeout: TAB_WAIT_MS }).catch(() => undefined);
  }

  private async load(tracked: TrackedPage): Promise<void> {
    const helper = (await this.open.get(tracked.account)?.catch(() => null))?.helper;
    const tabId = tracked.asleep?.tabId;
    // Woken meanwhile, by the user clicking it.
    if (!tracked.asleep) return;
    if (!helper || typeof tabId !== "number" || !(await helper.wake(tabId))) {
      this.pages.delete(tracked.id);
      throw new Error(`Tab ${tracked.id} was closed. Open the page again with new_page.`);
    }
    // relink() puts the new page in when Chrome reports it.
    for (let waited = 0; tracked.asleep && waited < TAB_WAIT_MS; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    if (tracked.asleep) throw new Error(`Tab ${tracked.id} was asleep and didn't load again. Try once more, or open the page with new_page.`);
    await tracked.page.waitForLoadState("domcontentloaded", { timeout: TAB_WAIT_MS }).catch(() => undefined);
  }

  /**
   * Closes a tab, if `still` says so once it's its turn. Not one with something unsaved in it
   * (unless `unsavedToo`), or that the person at the PC is looking at. Closing the last one closes
   * the browser, which starts again with the next page.
   */
  close(tracked: TrackedPage, still: () => boolean = () => true, unsavedToo = false): Promise<boolean> {
    return this.exclusive(tracked.account, async () => {
      if (this.waking.has(tracked.id) || !still()) return false;
      if (tracked.asleep?.stored) {
        this.finished.add(tracked.id);
        return this.pages.delete(tracked.id);
      }
      const open = await this.open.get(tracked.account)?.catch(() => null);
      if (!open || !still()) return false;
      if (!tracked.asleep) {
        if ((!unsavedToo && (await unsaved(tracked.page))) || (await this.inFront(tracked)) || !still()) return false;
      }
      const { asleep } = tracked;
      if (asleep && open.helper && asleep.tabId !== null && !(await open.helper.close(asleep.tabId))) return false;
      this.finished.add(tracked.id);
      // Forgotten first: closing the last tab closes the browser, whose saved tabs are listed again.
      this.pages.delete(tracked.id);
      this.save();
      if (!asleep) {
        this.closedHere.add(tracked.page);
        await tracked.page.close();
      }
      // Chrome can stay running with no window, and a new one wouldn't carry the account's name. It's
      // Chrome that knows what's left: it may have put a tab of the user's to sleep by itself.
      if (open.context.pages().some((page) => !page.isClosed())) return true;
      const left = open.helper ? await within(open.helper.tabs(), HELPER_WAIT_MS).catch(() => null) : null;
      if (left ? left.some((tab) => !isBlank(tab.url)) : this.list().some((t) => t.account === tracked.account && t.asleep && !t.asleep.stored)) return true;
      await this.closeBrowser(tracked.account, this.open.get(tracked.account));
      return true;
    });
  }

  /** Closes an account's browser that has no window left, and forgets it even if Chrome hangs. */
  private async closeBrowser(account: string, opening: Promise<OpenAccount> | undefined): Promise<void> {
    const open = await opening?.catch(() => null);
    if (!open) return;
    await within(open.context.close(), PROFILE_WAIT_MS).catch(() => this.log(`Agent Chrome's ${account} browser didn't close`));
    // Its "close" event normally does this.
    if (this.open.get(account) === opening) this.forget(account);
  }

  /**
   * An account's browser has gone. If its window was closed, or it crashed, its sessions still have
   * their tabs, to open when next used: as last saved, since its pages have closed one by one by now.
   */
  private forget(account: string): void {
    this.log(`Agent Chrome ${account} closed`);
    this.closedAt.set(account, Date.now());
    this.open.delete(account);
    this.pids.delete(account);
    for (const [id, tracked] of this.pages) if (tracked.account === account && !tracked.asleep?.stored) this.pages.delete(id);
    if (this.remember) this.bringBack(account, this.remember.store.get(account));
  }

  /** The user closed the account's last tab, or its window: Chrome may stay running without one. */
  private closeIfEmpty(account: string): Promise<void> {
    return this.serial(account, async () => {
      const opening = this.open.get(account);
      const open = await opening?.catch(() => null);
      if (!open || this.stopping || hasPage(open.context)) return;
      // A Chrome with no window may not answer at all.
      const left = open.helper ? await within(open.helper.tabs(), HELPER_WAIT_MS).catch(() => []) : [];
      if (!left.length && !hasPage(open.context)) await this.closeBrowser(account, opening);
    });
  }

  /** Whether the tab is showing in the window Windows has in front. */
  private async inFront(tracked: TrackedPage): Promise<boolean> {
    const pid = this.pids.get(tracked.account);
    const front = pid ? await this.windows?.foreground().catch(() => null) : null;
    return Boolean(front && front.pid === pid && (await isShowing(tracked.page)));
  }

  /**
   * Brings what's known about an account's tabs up to date: the keep-open site and title of each,
   * and sleeping tabs the user has closed.
   */
  async refresh(account: string): Promise<void> {
    const open = await this.open.get(account)?.catch(() => null);
    if (!open) return;
    const mine = this.list().filter((t) => t.account === account);
    if (open.helper && mine.some((t) => t.asleep)) {
      const there = await open.helper.tabs().catch(() => null);
      for (const t of mine) {
        // Read again: it may have woken while Chrome was answering.
        const tabId = t.asleep?.tabId;
        if (!there || typeof tabId !== "number") continue;
        if (!there.some((tab) => tab.tabId === tabId)) this.pages.delete(t.id);
      }
    }
    for (const t of mine) {
      const before = t.webUrl;
      const url = urlOf(t);
      // It has moved on by itself or, more likely, the user is in it.
      if (before && t.webUrl !== before) t.lastUsed = Math.max(t.lastUsed, Date.now());
      t.keep = nextKeep(url, t.keep, this.keepOpen());
      if (t.typed !== null && !t.asleep) {
        const doc = await docOf(t.page);
        if (doc !== null && doc !== t.typed) t.typed = null;
      }
      if (!t.asleep && !t.page.isClosed()) t.title = (await within(t.page.title(), 2000).catch(() => "")) || t.title;
    }
  }

  /** The accounts whose browsers are open. */
  openAccounts(): string[] {
    return [...this.open.keys()];
  }

  /** Saves the tabs for after a restart. Not scratch's, which is wiped, nor ones with no web address. */
  save(): void {
    if (!this.remember || this.stopping) return;
    const { store } = this.remember;
    const tabs = this.list().filter((t) => t.account !== SCRATCH.name && /^https?:/i.test(urlOf(t)));
    for (const account of new Set([...store.all().map(([name]) => name), ...tabs.map((t) => t.account)])) {
      // Its window may be closing, tab by tab, and then the ones that have just gone are wanted too.
      const closing = Date.now() - (this.lostAt.get(account) ?? 0) < WINDOW_CLOSING_MS;
      const gone = closing ? store.get(account).filter((record) => !this.pages.has(record.id) && !this.finished.has(record.id)) : [];
      store.set(
        account,
        gone.concat(
          tabs
          .filter((t) => t.account === account)
          .map(
            (t): TabRecord => ({ id: t.id, url: urlOf(t), title: t.title, owner: t.owner, session: t.session, usedBy: t.usedBy, lastUsed: t.lastUsed, keep: t.keep, handoff: t.handoff, listed: t.listed }),
          ),
        ),
      );
    }
    store.save();
  }

  /** If `page` is a sleeping tab that has just loaded again, puts it back in its TrackedPage. */
  private async relink(account: string, page: Page): Promise<boolean> {
    const sleeping = () => [...this.pages.values()].filter((t) => t.account === account && t.asleep);
    if (!sleeping().length) return false;
    const helper = (await this.open.get(account)?.catch(() => null))?.helper;
    if (!helper) return false;
    // A tab only gets its id a moment after DevTools reports it.
    for (let attempt = 0; attempt < 10 && !page.isClosed(); attempt++) {
      const tabId = await helper.tabId(page).catch(() => null);
      if (tabId !== null) {
        const tracked = sleeping().find((t) => t.asleep?.tabId === tabId);
        if (!tracked || this.byPage.has(page)) return this.byPage.has(page);
        this.attach(tracked, page);
        if (!this.waking.has(tracked.id)) {
          // The user clicked on it. What they type can't always be seen, so say they have.
          tracked.lastUsed = Date.now();
          tracked.typed = 0;
          void docOf(page).then((doc) => {
            if (tracked.page === page && tracked.typed === 0) tracked.typed = doc ?? 0;
          });
        }
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  }

  private attach(tracked: TrackedPage, page: Page): void {
    tracked.page = page;
    tracked.asleep = null;
    tracked.typed = null;
    tracked.dialog = this.early.get(page) ?? null;
    this.early.delete(page);
    this.byPage.set(page, tracked);
    // While the tab sleeps the page is closed but the tab isn't.
    page.on("close", () => {
      if (tracked.page !== page || tracked.asleep) return;
      this.pages.delete(tracked.id);
      if (this.closedHere.has(page) || this.stopping) return;
      this.lostAt.set(tracked.account, Date.now());
      void this.sleptByChrome(tracked)
        .catch(() => undefined)
        .then(() => this.closeIfEmpty(tracked.account))
        .catch(() => undefined);
    });
  }

  /** Chrome puts tabs to sleep by itself when memory is short. If that's what happened, keeps this one. */
  private async sleptByChrome(tracked: TrackedPage): Promise<void> {
    const url = urlOf(tracked);
    const helper = (await this.open.get(tracked.account)?.catch(() => null))?.helper;
    const tabs = helper ? await within(helper.tabs(), HELPER_WAIT_MS) : [];
    const known = new Set([...this.pages.values()].map((t) => t.asleep?.tabId));
    const tab = tabs.find((t) => t.asleep && t.url === url && !known.has(t.tabId));
    if (!tab || !this.open.has(tracked.account)) return;
    tracked.asleep = { tabId: tab.tabId, url };
    this.pages.set(tracked.id, tracked);
  }

  /** A new tab in the account's window, straight at `url`. */
  private async openTab(open: OpenAccount, url: string, background: boolean): Promise<Page> {
    if (open.windowId !== null) {
      try {
        return await createTarget(open.context, { url, background, windowId: open.windowId });
      } catch (error) {
        if (!hasPage(open.context)) throw error;
        // The window was closed by hand while another of the browser's windows stayed open: use
        // whichever window Chrome picks from now on.
        this.log(`Agent Chrome's ${open.account.name} window is gone (${String(error).split("\n")[0]}); opening in another of its windows`);
        open.windowId = null;
      }
    }
    return createTarget(open.context, { url, background });
  }

  /** The account's open tabs, as Chrome has them (including any not tracked). */
  tabs(account: string): Promise<Page[]> {
    const opening = this.open.get(account);
    return opening ? opening.then((o) => o.context.pages()) : Promise.resolve([]);
  }

  /**
   * Runs `fn` with the account's window to itself. Input moves the window's mouse and focus, so two
   * agents acting on tabs of the same account at once would get in each other's way.
   */
  exclusive<T>(account: string, fn: () => Promise<T>, options: { foreground?: boolean } = {}): Promise<T> {
    // show_window brings the window forward on purpose, so it skips the quiet-mode clean-up.
    return this.serial(account, () => (options.foreground ? fn() : this.keepInBackground(account, fn)));
  }

  /** Runs `fn` after whatever the account's window is busy with, and before anything queued later. */
  private serial<T>(account: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(account) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    this.locks.set(account, run.catch(() => undefined));
    return run;
  }

  /**
   * In quiet mode, runs `fn` and then makes sure the account's browser didn't take the foreground
   * or start flashing in the taskbar; looks again a moment later for popups. Otherwise just runs it.
   */
  private async keepInBackground<T>(account: string, fn: () => Promise<T>): Promise<T> {
    const pid = this.pids.get(account);
    const windows = this.windows;
    if (!this.quiet() || !windows || !pid) return fn();
    const before = await windows.foreground().catch(() => null);
    const started = Date.now();
    try {
      return await fn();
    } finally {
      if (before) {
        await this.settle(account, pid, before, started);
        setTimeout(() => void this.settle(account, pid, before, started), LATE_SETTLE_MS).unref?.();
      }
    }
  }

  private async settle(account: string, pid: number, before: Foreground, started: number): Promise<void> {
    // The user has been handed a window since this action began (show_window): leave it in front.
    if ((this.shownAt.get(account) ?? 0) >= started) return;
    try {
      const { tookForeground, gaveBack } = await this.windows!.settle(pid, before);
      if (tookForeground) this.log(`Agent Chrome took the foreground${gaveBack ? " and gave it back" : " while someone was using the PC; left it"}`);
    } catch (error) {
      this.log(`Agent Chrome couldn't check the foreground: ${String(error)}`);
    }
  }

  /**
   * Closes the browsers when the plugin stops (Paseo stopping or restarting), cleanly, so Chrome
   * records a clean exit. Resolves once they've closed, or after `waitMs`. Tabs are otherwise never
   * closed by Agent Chrome.
   *
   * Playwright's context.close() is what closes a persistent browser cleanly and waits for it: it
   * leaves exit_type "Normal" and resolves once Chrome has exited (about 0.3 seconds, measured).
   * DevTools' Browser.close returns at once and Chrome only writes "Normal" seconds later, which a
   * plugin about to be killed can't wait for.
   */
  async closeAll(waitMs = CLOSE_WAIT_MS): Promise<void> {
    const all = [...this.open.entries()];
    this.save();
    this.stopping = true;
    this.open.clear();
    await this.downloads?.settle(waitMs / 3);
    await Promise.all(
      all.map(async ([name, opening]) => {
        const closed = opening.then(
          (open) => open.context.close().then(() => true),
          () => true,
        );
        const done = await Promise.race([closed.catch(() => false), new Promise<false>((resolve) => setTimeout(() => resolve(false), waitMs).unref?.())]);
        if (!done) this.log(`Agent Chrome's ${name} browser didn't close within ${waitMs} ms`);
      }),
    );
  }

  /**
   * Moves a page's popup into the account's window as its showing tab, if it opened in another
   * window (see TabHelper.adopt). Waits its turn behind input in progress, so a popup never swaps
   * the showing tab in the middle of an action.
   */
  private async adoptPopup(account: string, page: Page, hasOpener: boolean): Promise<void> {
    const open = await this.open.get(account)?.catch(() => null);
    const helper = open?.helper;
    const windowId = open?.windowId;
    if (!helper || windowId === null || windowId === undefined) return;
    // A new tab only gets its tab id a moment after DevTools reports it.
    for (let attempt = 0; attempt < 10 && !page.isClosed(); attempt++) {
      let result: string;
      try {
        result = await this.serial(account, () => helper.adopt(page, windowId, hasOpener));
      } catch (error) {
        if (!page.isClosed()) this.log(`Agent Chrome couldn't move a ${account} popup into its window: ${String(error).split("\n")[0]}`);
        return;
      }
      if (result === "moved") {
        const tracked = this.byPage.get(page);
        if (tracked) tracked.hwnd = open.hwnd;
        this.log(`Agent Chrome moved a ${account} popup into its window as a tab`);
        return;
      }
      if (result !== "no tab") return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  /** Starts the account's browser with `firstUrl` as its first tab. */
  private async start(account: Account, firstUrl: string): Promise<OpenAccount> {
    const dir = profileDir(account.name);
    // DevTools goes quiet before Chrome has let go of the profile. A Chrome started in between hands
    // over to the one that's leaving, and Patchright then waits for it for minutes. Chrome holds
    // "lockfile" for as long as it has the profile, and Windows removes it even after a crash.
    if (Date.now() - (this.closedAt.get(account.name) ?? 0) < PROFILE_WAIT_MS) {
      for (let waited = 0; waited < PROFILE_WAIT_MS && existsSync(join(dir, "lockfile")); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // Chrome refuses a profile another Chrome has open, after handing the launch to that Chrome;
    // don't start it at all.
    if (this.windows?.inUse && (await this.windows.inUse(dir).catch(() => false))) throw new Error(alreadyOpen(account.name));
    if (account.scratch) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        this.log(`Couldn't clear the scratch profile: ${String(error)}`);
      }
    }
    seedProfile(dir, account);
    // A browser that was killed rather than closed would come back with a "Restore pages?" window.
    try {
      if (markCleanExit(dir)) this.log(`Agent Chrome's ${account.name} profile wasn't closed cleanly last time; told Chrome it was`);
    } catch (error) {
      this.log(`Agent Chrome couldn't mark the ${account.name} profile as closed cleanly: ${String(error).split("\n")[0]}`);
    }
    if (this.downloads) {
      try {
        setDownloadFolder(dir, this.downloads.folder());
      } catch (error) {
        this.log(`Agent Chrome couldn't set ${account.name}'s download folder: ${String(error).split("\n")[0]}`);
      }
    }
    if (this.remember && !account.scratch) {
      try {
        keepSignIns(dir, loadSqlite());
      } catch (error) {
        this.log(`Agent Chrome couldn't keep ${account.name}'s short-lived sign-ins: ${String(error).split("\n")[0]}`);
      }
    }
    const quiet = this.quiet();
    const before = quiet && this.windows ? await this.windows.foreground().catch(() => null) : null;
    const startedAt = Date.now();
    let context: BrowserContext;
    try {
      context = await this.launch(dir, launchOptions(account, { headless: this.headless }));
    } catch (error) {
      const text = String(error);
      if (/existing browser session|ProcessSingleton|user data directory is already in use|Target page, context or browser has been closed/i.test(text)) {
        throw new Error(alreadyOpen(account.name));
      }
      throw new Error(`Agent Chrome couldn't start the ${account.name} browser: ${text.split("\n")[0]}`);
    }
    await this.downloads?.attach(context, account.name, (page) => this.downloader(account.name, page)).catch((error: unknown) => {
      this.log(`Agent Chrome can't keep ${account.name}'s downloads: ${String(error).split("\n")[0]}`);
    });
    // Hold every dialog for handle_dialog. Playwright dismisses a dialog nothing listens for, and a
    // listener on the page itself comes too late for a page that opens one while it first loads,
    // so the listener is on the whole browser, from the start.
    context.on("dialog", (dialog) => {
      const page = dialog.page();
      if (!page) {
        // A page that opens a dialog while it first loads doesn't exist for Playwright until the
        // dialog closes, so there's no tab to hold it on: dismiss it, as Playwright always did.
        this.log(`Agent Chrome dismissed a ${dialog.type()} dialog a new ${account.name} tab opened while loading`);
        void dialog.dismiss().catch(() => undefined);
        return;
      }
      const tracked = this.byPage.get(page);
      if (tracked) tracked.dialog = dialog;
      else this.early.set(page, dialog);
    });
    // Chrome's start-up tab carries the "unsupported command-line flag" bar (see launchOptions);
    // tabs opened afterwards don't. Open the real first tab next to it, straight at its page (in the
    // background in quiet mode, since a foreground tab makes Chrome ask for the foreground), and
    // only then close the blank start-up tab, so the browser is never left without a tab and never
    // keeps a blank one. Tabs Chrome restored from the last session aren't blank, so they stay.
    let first: Page;
    try {
      const startup = context.pages();
      first = await createTarget(context, { url: firstUrl, background: quiet });
      for (const page of startup) if (page !== first && isBlank(page.url())) await page.close();
    } catch (error) {
      // Nothing real was opened yet, only Chrome's start-up tab.
      await context.close().catch(() => undefined);
      throw new Error(`Agent Chrome couldn't open the first ${account.name} tab: ${String(error).split("\n")[0]}`);
    }
    this.log(`Agent Chrome opened ${account.name}`);
    const windowId = await windowIdOf(context, first);
    let helper: TabHelper | null = null;
    try {
      helper = await TabHelper.load(context, writeTabHelper(join(agentChromeHome(), "TabHelper")));
    } catch (error) {
      this.log(`Agent Chrome couldn't load its tab helper for ${account.name}: ${String(error).split("\n")[0]}`);
    }
    // Not waited for: it takes a few seconds, and pages work without it.
    ensureOnePassword(context, dir, { tidy: Boolean(account.scratch), closing: (page) => this.closedHere.add(page) }).then(
      (result) => {
        if (result === "added") this.log(`Agent Chrome added 1Password to ${account.name}`);
        if (result === "none to copy") this.log(`Agent Chrome's ${account.name} has no 1Password, and no other account here has one to copy`);
      },
      (error: unknown) => this.log(`Agent Chrome couldn't add 1Password to ${account.name}: ${String(error).split("\n")[0]}`),
    );
    const title = windowTitle(account.name);
    const pid = this.windows ? await this.windows.pidOf(title).catch(() => null) : null;
    // The account's one window, the one with its name in the title.
    const main = this.windows ? await this.windows.find(title).catch(() => null) : null;
    if (pid) {
      this.pids.set(account.name, pid);
      if (before) await this.settle(account.name, pid, before, startedAt);
    }
    const self = this.open.get(account.name);
    context.on("close", () => {
      // Given up on already, and maybe started again since (closeBrowser).
      if (this.open.get(account.name) === self || !this.open.has(account.name)) this.forget(account.name);
    });
    context.on("page", (page) => {
      // Tabs from new_page are tracked there. Anything else is a popup, which belongs to whoever owns
      // the tab that opened it, or a tab someone opened by hand, which belongs to nobody. A popup in
      // a window of its own is moved into the account's window.
      void page.opener().then(async (opener) => {
        if (this.byPage.has(page) || (await this.relink(account.name, page)) || this.byPage.has(page)) return;
        if (opener || (this.opening.get(account.name) ?? 0) === 0) {
          const parent = opener ? this.byPage.get(opener) : undefined;
          const tracked = this.track(page, account.name, parent?.owner ?? null);
          tracked.session = parent?.session ?? null;
          tracked.usedBy = parent?.usedBy ?? null;
        }
        return this.adoptPopup(account.name, page, Boolean(opener));
      });
    });
    // Any other tab belongs to nobody.
    for (const page of context.pages()) if (page !== first && !this.byPage.has(page)) this.track(page, account.name, null);
    // Keep-open sites are there again as soon as their account is. Nobody asked for them just now, so
    // if the user closes the window meanwhile it mustn't come back for them.
    for (const tab of this.list()) {
      if (self && tab.account === account.name && tab.keep !== null && tab.asleep?.stored) {
        this.wake(tab, account, self).catch((error: unknown) => this.log(`Agent Chrome couldn't open ${tab.keep} again: ${String(error).split("\n")[0]}`));
      }
    }
    return { account, context, first, windowId, hwnd: main?.hwnd ?? null, helper };
  }

  private track(page: Page, account: string, owner: string | null): TrackedPage {
    const existing = this.byPage.get(page);
    if (existing) return existing;
    const tracked = this.entry(page, account, owner);
    tracked.id = this.nextId++;
    this.pages.set(tracked.id, tracked);
    this.attach(tracked, page);
    return tracked;
  }

  /** A TrackedPage without its ID yet. */
  private entry(page: Page, account: string, owner: string | null): TrackedPage {
    return {
      id: 0,
      page,
      account,
      owner,
      dialog: null,
      hwnd: null,
      lastUsed: Date.now(),
      session: null,
      usedBy: null,
      typed: null,
      keep: null,
      title: "",
      webUrl: "",
      listed: false,
      asleep: null,
      handoff: null,
    };
  }
}

/**
 * Opens a tab straight at `url` through DevTools' Target.createTarget, which can open it in the
 * background, and returns its page. Playwright's newPage opens a blank foreground tab, which leaves
 * a blank tab behind if loading fails and makes Chrome ask Windows for the foreground.
 */
async function createTarget(context: BrowserContext, params: { url: string; background: boolean; windowId?: number }): Promise<Page> {
  // From another tab, or from the browser itself when every other tab is asleep.
  const anchor = context.pages().find((page) => !page.isClosed());
  const session = anchor ? await context.newCDPSession(anchor) : await context.browser()?.newBrowserCDPSession();
  if (!session) throw new Error("Agent Chrome has no tab to open a new one from.");
  try {
    const before = new Set(context.pages());
    const { targetId } = (await session.send("Target.createTarget", params)) as { targetId: string };
    // By target, not just the next page to appear: a sleeping tab may be loading at the same time.
    for (let waited = 0; waited < TAB_WAIT_MS; waited += 25) {
      for (const page of context.pages()) {
        if (before.has(page)) continue;
        if ((await targetIdOf(context, page).catch(() => null)) === targetId) return page;
        // Not it, unless it closed or isn't ready to say.
        if (page.isClosed()) before.add(page);
      }
      if (context.browser()?.isConnected() === false) throw new Error("The browser has been closed");
      // Every other tab has gone too, so this one won't come: the window is closing.
      if (anchor && waited > WINDOW_GONE_MS && !hasPage(context)) throw new Error("The window has been closed");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("the new tab didn't appear");
  } finally {
    await session.detach().catch(() => undefined);
  }
}

/** Chrome's id for the window a page is in, or null. */
async function windowIdOf(context: BrowserContext, page: Page): Promise<number | null> {
  try {
    const session = await context.newCDPSession(page);
    try {
      return ((await session.send("Browser.getWindowForTarget")) as { windowId: number }).windowId;
    } finally {
      await session.detach().catch(() => undefined);
    }
  } catch {
    return null;
  }
}

function hasPage(context: BrowserContext): boolean {
  return context.pages().some((page) => !page.isClosed());
}

/** Whether the page is its window's showing tab (and the window isn't minimised). */
async function isShowing(page: Page): Promise<boolean> {
  return (await page.evaluate("document.visibilityState").catch(() => "hidden")) === "visible";
}

function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), ms).unref?.())]);
}

/**
 * Whether the page seems to hold something a person entered and hasn't sent: a field they changed or
 * are in the middle of, a chosen file, text in a rich-text editor, or a page too busy to say.
 *
 * Pages change their own fields all the time (Apple's theme switch, remembered filters), which must
 * not count, or their tabs would never be shared or sleep. Chrome keeps track of which fields a
 * person changed, for the :user-valid and :user-invalid styles, whatever scripts do to them; it's
 * set once they leave the field, so a field still in focus counts too. There's no such mark for
 * rich-text editors, so any text in a visible one counts.
 */
export async function unsaved(page: Page): Promise<boolean> {
  const probe = `(() => {
    const roots = [document];
    while (roots.length) {
      const root = roots.pop();
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) roots.push(el.shadowRoot);
        if (!el.matches("input, textarea, select, [contenteditable]")) continue;
        if (el.tagName === "INPUT" && ["hidden", "button", "submit", "reset", "image"].includes(el.type)) continue;
        if (el.tagName === "INPUT" && el.type === "file") {
          if (el.files.length > 0) return true;
          continue;
        }
        const theirs = el.matches(":user-valid, :user-invalid");
        if (el.tagName === "SELECT") {
          if (theirs) return true;
        } else if (el.tagName === "INPUT" && ["checkbox", "radio"].includes(el.type)) {
          if (theirs && el.checked !== el.defaultChecked) return true;
        } else if ("defaultValue" in el) {
          if (theirs && (el.value !== "" || el.value !== el.defaultValue)) return true;
          if (root.activeElement === el && el.value !== "" && !["range", "color"].includes(el.type)) return true;
        } else if (el.isContentEditable && el.getClientRects().length > 0 && el.textContent.trim() !== "") return true;
      }
    }
    return false;
  })()`;
  const found = await Promise.all(page.frames().map((frame) => within(frame.evaluate(probe), 3000).catch(() => frame.parentFrame() === null)));
  return found.some(Boolean);
}

function alreadyOpen(account: string): string {
  return `The ${account} profile is already open in a Chrome window Agent Chrome didn't start (for example from its shortcut, to sign in). Close every "${windowTitle(account)}" window, then try again.`;
}
