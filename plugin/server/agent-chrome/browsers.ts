import { rmSync } from "node:fs";
import type { BrowserContext, Dialog, Page } from "./browser-types";
import { profileDir, type Account } from "./accounts";
import { launchOptions, seedProfile, windowTitle } from "./launch";
import type { Foreground, WindowControl } from "./windows";

export interface TrackedPage {
  id: number;
  page: Page;
  account: string;
  /** The project that opened it, or null for tabs someone opened by hand. */
  owner: string | null;
  /** A dialog the page is waiting on, until handle_dialog answers it. */
  dialog: Dialog | null;
  /** The page's own window, when it was opened in one (focus "never"); null otherwise. */
  hwnd: number | null;
}

interface OpenAccount {
  account: Account;
  context: BrowserContext;
}

export type Launch = (dir: string, options: ReturnType<typeof launchOptions>) => Promise<BrowserContext>;

/** How long to look for the window a new tab opened in. */
const NEW_WINDOW_WAIT_MS = 3000;
/** Pages can open popups a moment after an action; look again this much later. */
const LATE_SETTLE_MS = 1500;

/**
 * The account browsers that are open: one Chrome process and window per account, each on its own
 * profile, so several can run side by side. They open on first use and stay open until the daemon
 * stops or someone closes the window.
 *
 * Pages get IDs that are unique across accounts. A page belongs to the project that opened it, and
 * popups belong to whoever owns the page that opened them.
 *
 * In quiet mode (`quiet()`, the PC's focus "never" setting) nothing that makes Chrome ask Windows
 * for the foreground is used: new tabs open as background windows of their own (so each stays
 * showing and needs no tab switching), and after every action the account's windows are kept from
 * flashing in the taskbar and, if one did take the foreground anyway (Chrome starting, or a page's
 * own popup, while nobody was using the PC), the foreground goes straight back.
 *
 * The scratch profile is deleted every time its browser starts, so it never keeps a login.
 */
export class AccountBrowsers {
  private readonly open = new Map<string, Promise<OpenAccount>>();
  private readonly pages = new Map<number, TrackedPage>();
  private readonly byPage = new WeakMap<Page, TrackedPage>();
  private nextId = 1;
  /** new_page calls in progress per account; the opener-less tab each one opens is tracked by it. */
  private readonly opening = new Map<string, number>();
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Each open account's Chrome browser process, found from its titled window. */
  private readonly pids = new Map<string, number>();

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

  /** The account's browser, launched if it isn't running. */
  async context(account: Account): Promise<BrowserContext> {
    let opening = this.open.get(account.name);
    if (!opening) {
      opening = this.start(account);
      this.open.set(account.name, opening);
      opening.catch(() => this.open.delete(account.name));
    }
    return (await opening).context;
  }

  /** Opens a tab in the account's window (in quiet mode, a background window of its own), owned by `owner`. */
  async newPage(account: Account, owner: string): Promise<TrackedPage> {
    const context = await this.context(account);
    this.opening.set(account.name, (this.opening.get(account.name) ?? 0) + 1);
    try {
      if (!this.quiet()) return this.track(await context.newPage(), account.name, owner);
      return await this.exclusive(account.name, async () => {
        const pid = this.pids.get(account.name);
        const known = pid && this.windows ? await this.windows.windowsOf(pid).catch(() => []) : [];
        const page = await createTarget(context, { url: "about:blank", newWindow: true, background: true });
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

  /**
   * Runs `fn` with the account's window to itself. Input moves the window's mouse and focus, so two
   * agents acting on tabs of the same account at once would get in each other's way.
   */
  exclusive<T>(account: string, fn: () => Promise<T>): Promise<T> {
    const guarded = () => this.keepInBackground(account, fn);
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
    try {
      return await fn();
    } finally {
      if (before) {
        await this.settle(pid, before);
        setTimeout(() => void this.settle(pid, before), LATE_SETTLE_MS).unref?.();
      }
    }
  }

  private async settle(pid: number, before: Foreground): Promise<void> {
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

  async closeAll(): Promise<void> {
    const all = [...this.open.values()];
    this.open.clear();
    await Promise.all(all.map((opening) => opening.then((o) => o.context.close()).catch(() => undefined)));
  }

  private async start(account: Account): Promise<OpenAccount> {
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
    // The tab Chrome opens at startup carries the "unsupported command-line flag" bar (see
    // launchOptions); tabs opened afterwards don't. Open a fresh tab first, so the window stays
    // open, then close the startup tab before anything loads in it.
    try {
      const startup = context.pages();
      // Quiet mode: a tab opened in the background, since newPage makes Chrome ask for the foreground.
      if (quiet) await createTarget(context, { url: "about:blank", background: true });
      else await context.newPage();
      for (const page of startup) await page.close();
    } catch (error) {
      await context.close().catch(() => undefined);
      throw new Error(`Agent Chrome couldn't prepare the ${account.name} window: ${String(error).split("\n")[0]}`);
    }
    this.log(`Agent Chrome opened ${account.name}`);
    const pid = this.windows ? await this.windows.pidOf(windowTitle(account.name)).catch(() => null) : null;
    if (pid) {
      this.pids.set(account.name, pid);
      if (before) await this.settle(pid, before);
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
    // The window opens with a blank tab; it's nobody's.
    for (const page of context.pages()) this.track(page, account.name, null);
    return { account, context };
  }

  private track(page: Page, account: string, owner: string | null): TrackedPage {
    const existing = this.byPage.get(page);
    if (existing) return existing;
    const tracked: TrackedPage = { id: this.nextId++, page, account, owner, dialog: null, hwnd: null };
    this.pages.set(tracked.id, tracked);
    this.byPage.set(page, tracked);
    // With a listener, dialogs wait for handle_dialog instead of being dismissed at once.
    page.on("dialog", (dialog) => {
      tracked.dialog = dialog;
    });
    page.on("close", () => this.pages.delete(tracked.id));
    return tracked;
  }
}

/**
 * Opens a tab through DevTools' Target.createTarget, which can open it in the background, and
 * returns its page. Playwright's newPage always opens a foreground tab, which makes Chrome ask
 * Windows for the foreground.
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
