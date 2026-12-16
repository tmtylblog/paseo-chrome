import { rmSync } from "node:fs";
import type { BrowserContext, Dialog, Page } from "./browser-types";
import { profileDir, type Account } from "./accounts";
import { launchOptions, seedProfile, windowTitle } from "./launch";
import type { Foreground, Presented, WindowControl } from "./windows";

export interface TrackedPage {
  id: number;
  page: Page;
  account: string;
  /** The project that opened it, or null for tabs someone opened by hand. */
  owner: string | null;
  /** A dialog the page is waiting on, until handle_dialog answers it. */
  dialog: Dialog | null;
  /** The page's own window, when known (focus "never"); null otherwise. */
  hwnd: number | null;
  /** When a tool last used it (ms), so the per-site tab limit can reuse the stalest one. */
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
  first: { page: Page; hwnd: number | null } | null;
}

export type Launch = (dir: string, options: ReturnType<typeof launchOptions>) => Promise<BrowserContext>;

/** How long to look for the window a new tab opened in. */
const NEW_WINDOW_WAIT_MS = 3000;
/** Pages can open popups a moment after an action; look again this much later. */
const LATE_SETTLE_MS = 1500;

/** A tab with nothing in it: Chrome's start-up tab, or a new-tab page. */
export function isBlank(url: string): boolean {
  return /^(about:blank|chrome:\/\/new-?tab(-page)?\/?|chrome-search:\/\/local-ntp\/.*)?$/i.test(url.trim());
}

/**
 * The account browsers that are open: one Chrome process and window per account, each on its own
 * profile, so several can run side by side. A browser starts with the first page an agent opens in
 * it, and stays open until the daemon stops or the user closes its windows.
 *
 * Tabs are never closed here: the user closes them. Every tab opens straight at its page (never a
 * blank tab that's then navigated), and Chrome's own blank start-up tab is closed only once the
 * first real tab exists, so the browser always has at least one real tab and never ends up with
 * blank ones. Tabs Chrome restores at start-up are left alone.
 *
 * Pages get IDs that are unique across accounts. A page belongs to the project that opened it, and
 * popups belong to whoever owns the page that opened them.
 *
 * In quiet mode (`quiet()`, the PC's focus "never" setting) nothing that makes Chrome ask Windows
 * for the foreground is used: tabs open in the background (the first in the account's own window,
 * later ones in background windows of their own, so each stays showing and needs no tab switching),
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
    // Makes it the window's showing tab (in focus "never" each tab has a window of its own anyway).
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
          const tracked = this.track(first.page, account.name, owner);
          tracked.hwnd = first.hwnd;
          return tracked;
        }
      }
      const { context } = await opening;
      if (!this.quiet()) return this.track(await createTarget(context, { url, background: false }), account.name, owner);
      return await this.exclusive(account.name, async () => {
        const pid = this.pids.get(account.name);
        const known = pid && this.windows ? await this.windows.windowsOf(pid).catch(() => []) : [];
        const page = await createTarget(context, { url, newWindow: true, background: true });
        const tracked = this.track(page, account.name, owner);
        tracked.hwnd = pid ? await this.windowOpened(pid, known) : null;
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
    const guarded = () => (options.foreground ? fn() : this.keepInBackground(account, fn));
    const previous = this.locks.get(account) ?? Promise.resolve();
    const run = previous.then(guarded, guarded);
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

  /** The window a new tab opened in: the account's one window that wasn't there before. */
  private async windowOpened(pid: number, known: number[]): Promise<number | null> {
    const deadline = Date.now() + NEW_WINDOW_WAIT_MS;
    while (Date.now() < deadline) {
      const added = (await this.windows!.windowsOf(pid).catch(() => [])).filter((hwnd) => !known.includes(hwnd));
      if (added.length === 1) return added[0];
      if (added.length > 1) return null;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    this.log("Agent Chrome couldn't find the window a new tab opened in; its input goes over DevTools");
    return null;
  }

  /** Stops the browsers when the daemon stops. Tabs are otherwise never closed by Agent Chrome. */
  async closeAll(): Promise<void> {
    const all = [...this.open.values()];
    this.open.clear();
    await Promise.all(all.map((opening) => opening.then((o) => o.context.close()).catch(() => undefined)));
  }

  /** Starts the account's browser with `firstUrl` as its first tab. */
  private async start(account: Account, firstUrl: string): Promise<OpenAccount> {
    const dir = profileDir(account.name);
    if (account.scratch) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        this.log(`Couldn't clear the scratch profile: ${String(error)}`);
      }
    }
    seedProfile(dir, account);
    const quiet = this.quiet();
    const before = quiet && this.windows ? await this.windows.foreground().catch(() => null) : null;
    const startedAt = Date.now();
    let context: BrowserContext;
    try {
      context = await this.launch(dir, launchOptions(account, { headless: this.headless }));
    } catch (error) {
      const text = String(error);
      if (/existing browser session|ProcessSingleton|user data directory is already in use|Target page, context or browser has been closed/i.test(text)) {
        throw new Error(
          `The ${account.name} profile is already open in a Chrome window Agent Chrome didn't start (for example from its shortcut, to sign in). Close every "${windowTitle(account.name)}" window, then try again.`,
        );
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
    const title = windowTitle(account.name);
    const pid = this.windows ? await this.windows.pidOf(title).catch(() => null) : null;
    // The first tab is in the account's own window, the one with its name in the title.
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
      // the tab that opened it, or a tab someone opened by hand, which belongs to nobody.
      void page.opener().then((opener) => {
        if (this.byPage.has(page)) return;
        if (!opener && (this.opening.get(account.name) ?? 0) > 0) return;
        const parent = opener ? this.byPage.get(opener) : undefined;
        this.track(page, account.name, parent?.owner ?? null);
      });
    });
    // Tabs restored from the last session belong to nobody.
    for (const page of context.pages()) if (page !== first) this.track(page, account.name, null);
    return { account, context, first: { page: first, hwnd: main?.hwnd ?? null } };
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
async function createTarget(context: BrowserContext, params: { url: string; newWindow?: boolean; background: boolean }): Promise<Page> {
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
