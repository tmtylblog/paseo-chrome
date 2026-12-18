import { rmSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext, Dialog, Page } from "./browser-types";
import { agentChromeHome, profileDir, type Account } from "./accounts";
import { launchOptions, markCleanExit, seedProfile, windowTitle } from "./launch";
import { TabHelper, writeTabHelper } from "./tab-helper";
import type { Foreground, Presented, WindowControl } from "./windows";

export interface TrackedPage {
  id: number;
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
  /**
   * Handed to the user with show_window: input and navigation are refused until the agent reads
   * the page again with take_snapshot (after the user says they're done).
   */
  handoff: boolean;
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

export type Launch = (dir: string, options: ReturnType<typeof launchOptions>) => Promise<BrowserContext>;

/** Pages can open popups a moment after an action; look again this much later. */
const LATE_SETTLE_MS = 1500;
/**
 * How long closeAll waits for the browsers to close. Paseo gives a stopping plugin 2 seconds before
 * it kills the process; a browser closes in about 0.3 seconds (measured).
 */
const CLOSE_WAIT_MS = 1500;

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
 * Tabs are never closed here: the user closes them. Every tab opens straight at its page (never a
 * blank tab that's then navigated), and Chrome's own blank start-up tab is closed only once the
 * first real tab exists, so the browser always has at least one real tab and never ends up with
 * blank ones. Tabs Chrome restores at start-up are left alone. The browsers are closed, cleanly,
 * only when the plugin stops (closeAll).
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

  constructor(
    private readonly launch: Launch,
    private readonly log: (message: string) => void,
    private readonly headless = false,
    private readonly windows: WindowControl | null = null,
    private readonly quiet: () => boolean = () => false,
  ) {}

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

  /** Opens `url` in a new tab of the account's browser (starting it if needed), owned by `owner`. */
  async newPage(account: Account, owner: string, url: string): Promise<TrackedPage> {
    this.opening.set(account.name, (this.opening.get(account.name) ?? 0) + 1);
    try {
      let opening = this.open.get(account.name);
      if (!opening) {
        opening = this.start(account, url);
        this.open.set(account.name, opening);
        opening.catch(() => this.open.delete(account.name));
        const started = await opening;
        const first = started.first;
        started.first = null;
        if (first) {
          const tracked = this.track(first, account.name, owner);
          tracked.hwnd = started.hwnd;
          return tracked;
        }
      }
      const open = await opening;
      return await this.exclusive(account.name, async () => {
        // A new tab in the account's one window. In quiet mode it opens in the background (a
        // foreground tab makes Chrome ask Windows for the foreground) and the tab helper then makes
        // it the showing tab.
        const quiet = this.quiet();
        const page = await this.openTab(open, url, quiet);
        const tracked = this.track(page, account.name, owner);
        tracked.hwnd = open.hwnd;
        if (quiet && !(await this.showTab(tracked))) this.log(`Agent Chrome couldn't switch ${account.name} to its new tab without bringing the window forward`);
        return tracked;
      });
    } finally {
      this.opening.set(account.name, (this.opening.get(account.name) ?? 1) - 1);
    }
  }

  get(id: number): TrackedPage | undefined {
    const tracked = this.pages.get(id);
    if (tracked && tracked.page.isClosed()) {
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

  /** A new tab in the account's window, straight at `url`. */
  private async openTab(open: OpenAccount, url: string, background: boolean): Promise<Page> {
    if (open.windowId !== null) {
      try {
        return await createTarget(open.context, { url, background, windowId: open.windowId });
      } catch (error) {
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
    this.open.clear();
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
    const title = windowTitle(account.name);
    const pid = this.windows ? await this.windows.pidOf(title).catch(() => null) : null;
    // The account's one window, the one with its name in the title.
    const main = this.windows ? await this.windows.find(title).catch(() => null) : null;
    if (pid) {
      this.pids.set(account.name, pid);
      if (before) await this.settle(account.name, pid, before, startedAt);
    }
    context.on("close", () => {
      this.log(`Agent Chrome ${account.name} closed`);
      this.open.delete(account.name);
      this.pids.delete(account.name);
      for (const [id, tracked] of this.pages) if (tracked.account === account.name) this.pages.delete(id);
    });
    context.on("page", (page) => {
      // Tabs from new_page are tracked there. Anything else is a popup, which belongs to whoever owns
      // the tab that opened it, or a tab someone opened by hand, which belongs to nobody. A popup in
      // a window of its own is moved into the account's window.
      void page.opener().then((opener) => {
        if (this.byPage.has(page)) return;
        if (opener || (this.opening.get(account.name) ?? 0) === 0) {
          const parent = opener ? this.byPage.get(opener) : undefined;
          this.track(page, account.name, parent?.owner ?? null);
        }
        return this.adoptPopup(account.name, page, Boolean(opener));
      });
    });
    // Tabs restored from the last session belong to nobody.
    for (const page of context.pages()) if (page !== first) this.track(page, account.name, null);
    return { account, context, first, windowId, hwnd: main?.hwnd ?? null, helper };
  }

  private track(page: Page, account: string, owner: string | null): TrackedPage {
    const existing = this.byPage.get(page);
    if (existing) return existing;
    const tracked: TrackedPage = { id: this.nextId++, page, account, owner, dialog: this.early.get(page) ?? null, hwnd: null, lastUsed: Date.now(), handoff: false };
    this.early.delete(page);
    this.pages.set(tracked.id, tracked);
    this.byPage.set(page, tracked);
    page.on("close", () => this.pages.delete(tracked.id));
    return tracked;
  }
}

/**
 * Opens a tab straight at `url` through DevTools' Target.createTarget, which can open it in the
 * background, and returns its page. Playwright's newPage opens a blank foreground tab, which leaves
 * a blank tab behind if loading fails and makes Chrome ask Windows for the foreground.
 */
async function createTarget(context: BrowserContext, params: { url: string; background: boolean; windowId?: number }): Promise<Page> {
  const anchor = context.pages().find((page) => !page.isClosed());
  if (!anchor) throw new Error("Agent Chrome has no tab to open a new one from.");
  const session = await context.newCDPSession(anchor);
  try {
    const opened = context.waitForEvent("page", { timeout: 15_000 });
    await session.send("Target.createTarget", params);
    return await opened;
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

/** Whether the page is its window's showing tab (and the window isn't minimised). */
async function isShowing(page: Page): Promise<boolean> {
  return (await page.evaluate("document.visibilityState").catch(() => "hidden")) === "visible";
}

function alreadyOpen(account: string): string {
  return `The ${account} profile is already open in a Chrome window Agent Chrome didn't start (for example from its shortcut, to sign in). Close every "${windowTitle(account)}" window, then try again.`;
}
