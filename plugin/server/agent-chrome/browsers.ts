import type { BrowserContext, Dialog, Page } from "./browser-types";
import { profileDir, type Account } from "./accounts";
import { launchOptions, seedProfile, windowTitle } from "./launch";

export interface TrackedPage {
  id: number;
  page: Page;
  account: string;
  /** The project that opened it, or null for tabs someone opened by hand. */
  owner: string | null;
  /** A dialog the page is waiting on, until handle_dialog answers it. */
  dialog: Dialog | null;
}

interface OpenAccount {
  account: Account;
  context: BrowserContext;
}

export type Launch = (dir: string, options: ReturnType<typeof launchOptions>) => Promise<BrowserContext>;

/**
 * The account browsers that are open: one Chrome process and window per account, each on its own
 * profile, so several can run side by side. They open on first use and stay open until the daemon
 * stops or someone closes the window.
 *
 * Pages get IDs that are unique across accounts. A page belongs to the project that opened it, and
 * popups belong to whoever owns the page that opened them.
 */
export class AccountBrowsers {
  private readonly open = new Map<string, Promise<OpenAccount>>();
  private readonly pages = new Map<number, TrackedPage>();
  private readonly byPage = new WeakMap<Page, TrackedPage>();
  private nextId = 1;
  /** new_page calls in progress per account; the opener-less tab each one opens is tracked by it. */
  private readonly opening = new Map<string, number>();
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly launch: Launch,
    private readonly log: (message: string) => void,
    private readonly headless = false,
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

  /** Opens a tab in the account's window, owned by `owner`. */
  async newPage(account: Account, owner: string): Promise<TrackedPage> {
    const context = await this.context(account);
    this.opening.set(account.name, (this.opening.get(account.name) ?? 0) + 1);
    try {
      const page = await context.newPage();
      return this.track(page, account.name, owner);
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
    const previous = this.locks.get(account) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    this.locks.set(account, run.catch(() => undefined));
    return run;
  }

  async closeAll(): Promise<void> {
    const all = [...this.open.values()];
    this.open.clear();
    await Promise.all(all.map((opening) => opening.then((o) => o.context.close()).catch(() => undefined)));
  }

  private async start(account: Account): Promise<OpenAccount> {
    const dir = profileDir(account.name);
    seedProfile(dir, account);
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
      await context.newPage();
      for (const page of startup) await page.close();
    } catch (error) {
      await context.close().catch(() => undefined);
      throw new Error(`Agent Chrome couldn't prepare the ${account.name} window: ${String(error).split("\n")[0]}`);
    }
    this.log(`Agent Chrome opened ${account.name}`);
    context.on("close", () => {
      this.log(`Agent Chrome ${account.name} closed`);
      this.open.delete(account.name);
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
    const tracked: TrackedPage = { id: this.nextId++, page, account, owner, dialog: null };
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
