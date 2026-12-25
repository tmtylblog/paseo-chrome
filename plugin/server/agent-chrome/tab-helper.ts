import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext, Page, Worker } from "./browser-types";

/**
 * Agent Chrome's tab helper: a tiny extension loaded into every account's browser so focus "never"
 * can switch which tab a window shows without bringing the window forward.
 *
 * Every DevTools way of switching tabs (Target.activateTarget, Page.bringToFront, opening a
 * foreground tab) also activates the window, which makes Chrome ask Windows for the foreground:
 * measured, each one flashed the window in the taskbar, and Windows grants it when nobody has used
 * the PC for a while. chrome.tabs.update(active) only switches the tab strip: measured, no flash
 * and the foreground never moved.
 *
 * It also moves a page's popup windows into the account's one window as tabs (adopt), which DevTools
 * can't do: chrome.tabs.move with the window's id. Measured on Chrome 159: it moves tabs out of
 * popup windows too (window.open with a size, or "popup"), Chrome closes the emptied popup window,
 * and the page keeps its opener, so sign-in popups still report back to the page that opened them.
 * Moving a tab never closes it.
 *
 * It also puts idle tabs to sleep (chrome.tabs.discard), which DevTools can't: the tab stays in the
 * strip and its memory is freed. To DevTools the page is gone, and waking the tab is a new page, so
 * browsers.ts matches the two by Chrome's tab id (tabId). Discarding gives the tab a new id.
 *
 * It has no content scripts and no web-accessible resources, so pages can't see it. The "debugger"
 * permission is only for chrome.debugger.getTargets(), which maps a DevTools target to its tab
 * without attaching to anything (no "being debugged" bar).
 */
const MANIFEST = {
  manifest_version: 3,
  name: "Agent Chrome tabs",
  description: "Lets Agent Chrome switch tabs without bringing the window forward.",
  version: "1.2",
  permissions: ["debugger"],
  background: { service_worker: "sw.js" },
};

const WORKER = String.raw`// Agent Chrome's tab helper (see tab-helper.ts in the plugin).
const tabOf = async (targetId) => (await chrome.debugger.getTargets()).find((t) => t.id === targetId)?.tabId;
globalThis.agentChromeShowTab = async (targetId) => {
  const tabId = await tabOf(targetId);
  if (tabId === undefined) return false;
  await chrome.tabs.update(tabId, { active: true });
  return true;
};
// Moves a page's popup into the account's window as its showing tab. Only a tab with an opener, or
// one in a popup window, is moved: a normal window someone opened by hand is theirs.
globalThis.agentChromeAdoptTab = async (targetId, windowId, hasOpener) => {
  const tabId = await tabOf(targetId);
  if (tabId === undefined) return "no tab";
  const tab = await chrome.tabs.get(tabId);
  if (tab.windowId === windowId) return "in the window";
  const from = await chrome.windows.get(tab.windowId);
  if (!hasOpener && from.type !== "popup") return "someone's own window";
  await chrome.windows.get(windowId);
  await chrome.tabs.move(tabId, { windowId, index: -1 });
  await chrome.tabs.update(tabId, { active: true });
  return "moved";
};
globalThis.agentChromeTabId = async (targetId) => (await tabOf(targetId)) ?? null;
// Every tab with its address, which only DevTools' target list gives without the "tabs" permission.
globalThis.agentChromeTabs = async () => {
  const targets = await chrome.debugger.getTargets();
  return (await chrome.tabs.query({})).map((tab) => ({
    tabId: tab.id,
    url: targets.find((t) => t.tabId === tab.id)?.url ?? "",
    asleep: tab.discarded || tab.status === "unloaded",
  }));
};
// Never the showing tab, or one playing sound (a call, say).
globalThis.agentChromeSleepTab = async (targetId) => {
  const tabId = await tabOf(targetId);
  if (tabId === undefined) return { refused: "no tab" };
  const tab = await chrome.tabs.get(tabId);
  if (tab.active) return { refused: "showing" };
  if (tab.audible) return { refused: "playing sound" };
  const asleep = await chrome.tabs.discard(tabId);
  return asleep ? { tabId: asleep.id } : { refused: "Chrome kept it awake" };
};
// Loads it again where it is, without making it the showing tab.
globalThis.agentChromeWakeTab = async (tabId) => {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return false;
  await chrome.tabs.reload(tabId);
  return true;
};
// Unless it's the showing tab: then the user has clicked on it.
globalThis.agentChromeCloseTab = async (tabId) => {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab?.active) return false;
  if (tab) await chrome.tabs.remove(tabId);
  return true;
};
// An extension API call every 20 s keeps Chrome from stopping the worker after 30 s idle.
setInterval(() => void chrome.runtime.getPlatformInfo(), 20000);
`;

/** What adopt() did with a page. */
export type AdoptResult = "moved" | "in the window" | "someone's own window" | "no tab";

/** A tab as Chrome has it, asleep or not. */
export interface ChromeTab {
  tabId: number;
  url: string;
  asleep: boolean;
}

interface HelperApi {
  agentChromeTabId(targetId: string): Promise<number | null>;
  agentChromeTabs(): Promise<ChromeTab[]>;
  agentChromeSleepTab(targetId: string): Promise<{ tabId?: number; refused?: string }>;
  agentChromeWakeTab(tabId: number): Promise<boolean>;
  agentChromeCloseTab(tabId: number): Promise<boolean>;
  agentChromeShowTab(targetId: string): Promise<boolean>;
  agentChromeAdoptTab(targetId: string, windowId: number, hasOpener: boolean): Promise<AdoptResult>;
}

/** Writes the helper extension into `dir` (unchanged files are left alone) and returns the folder. */
export function writeTabHelper(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const files: Record<string, string> = { "manifest.json": JSON.stringify(MANIFEST, null, 2), "sw.js": WORKER };
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    if (!existsSync(path) || readFileSync(path, "utf8") !== content) writeFileSync(path, content);
  }
  return dir;
}

/** The loaded helper in one account's browser. */
export class TabHelper {
  private constructor(
    private readonly context: BrowserContext,
    private readonly dir: string,
    private id: string,
  ) {}

  /** Loads the helper over DevTools (needs --enable-unsafe-extension-debugging and the pipe). */
  static async load(context: BrowserContext, dir: string): Promise<TabHelper> {
    const helper = new TabHelper(context, dir, "");
    helper.id = await helper.install();
    await helper.started([]);
    return helper;
  }

  /** Makes `page` its window's showing tab without activating the window. */
  async show(page: Page): Promise<boolean> {
    const targetId = await targetIdOf(this.context, page);
    return Boolean(await this.run((worker) => worker.evaluate((id) => (globalThis as unknown as HelperApi).agentChromeShowTab(id), targetId)));
  }

  /**
   * Moves `page` into window `windowId` (Chrome's id, as Browser.getWindowForTarget gives it) as its
   * showing tab, if it's a popup in another window: it has an opener, or its window is a popup
   * window. Never closes a tab.
   */
  async adopt(page: Page, windowId: number, hasOpener: boolean): Promise<AdoptResult> {
    const targetId = await targetIdOf(this.context, page);
    const arg = { targetId, windowId, hasOpener };
    return this.run((worker) => worker.evaluate((a) => (globalThis as unknown as HelperApi).agentChromeAdoptTab(a.targetId, a.windowId, a.hasOpener), arg));
  }

  /** Chrome's id for the page's tab, which outlives the page when the tab sleeps; null if it has none yet. */
  async tabId(page: Page): Promise<number | null> {
    const targetId = await targetIdOf(this.context, page);
    return this.run((worker) => worker.evaluate((id) => (globalThis as unknown as HelperApi).agentChromeTabId(id), targetId));
  }

  /** Every tab in the browser, sleeping ones too. */
  tabs(): Promise<ChromeTab[]> {
    return this.run((worker) => worker.evaluate(() => (globalThis as unknown as HelperApi).agentChromeTabs(), undefined));
  }

  /** Puts the page's tab to sleep: its new tab id, or why Chrome wouldn't. */
  async sleep(page: Page): Promise<{ tabId?: number; refused?: string }> {
    const targetId = await targetIdOf(this.context, page);
    return this.run((worker) => worker.evaluate((id) => (globalThis as unknown as HelperApi).agentChromeSleepTab(id), targetId));
  }

  /** Loads a sleeping tab again; false if the tab is gone. */
  wake(tabId: number): Promise<boolean> {
    return this.run((worker) => worker.evaluate((id) => (globalThis as unknown as HelperApi).agentChromeWakeTab(id), tabId));
  }

  /** Closes a sleeping tab, which has no page to close; false if it's the showing one. */
  close(tabId: number): Promise<boolean> {
    return this.run((worker) => worker.evaluate((id) => (globalThis as unknown as HelperApi).agentChromeCloseTab(id), tabId));
  }

  /** Runs `call` in the helper's worker, loading the helper again if Chrome stopped the worker. */
  private async run<R>(call: (worker: Worker) => Promise<R>): Promise<R> {
    const worker = this.workers().pop();
    if (worker) {
      try {
        return await call(worker);
      } catch {
        // Chrome stopped the worker after all: load the helper again, which starts a new one.
      }
    }
    const stale = this.workers();
    this.id = await this.install();
    return call(await this.started(stale));
  }

  private async install(): Promise<string> {
    const browser = this.context.browser();
    if (!browser) throw new Error("no browser-level DevTools session");
    const session = await browser.newBrowserCDPSession();
    try {
      return ((await session.send("Extensions.loadUnpacked", { path: this.dir })) as { id: string }).id;
    } finally {
      await session.detach().catch(() => undefined);
    }
  }

  /** The helper's service workers Chrome has reported, oldest first. */
  private workers(): Worker[] {
    return this.context.serviceWorkers().filter((w) => w.url().startsWith(`chrome-extension://${this.id}/`));
  }

  /** Waits for a helper worker that isn't one of `stale` (a worker starts a moment after loading). */
  private async started(stale: Worker[]): Promise<Worker> {
    for (let waited = 0; waited < 5000; waited += 100) {
      const fresh = this.workers().filter((w) => !stale.includes(w)).pop();
      if (fresh) return fresh;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("its tab helper didn't start");
  }
}

/** DevTools' id for the page's target. */
export async function targetIdOf(context: BrowserContext, page: Page): Promise<string> {
  const session = await context.newCDPSession(page);
  try {
    return ((await session.send("Target.getTargetInfo")) as { targetInfo: { targetId: string } }).targetInfo.targetId;
  } finally {
    await session.detach().catch(() => undefined);
  }
}
