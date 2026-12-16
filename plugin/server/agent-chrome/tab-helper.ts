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
 * It has no content scripts and no web-accessible resources, so pages can't see it. The "debugger"
 * permission is only for chrome.debugger.getTargets(), which maps a DevTools target to its tab
 * without attaching to anything (no "being debugged" bar).
 */
const MANIFEST = {
  manifest_version: 3,
  name: "Agent Chrome tabs",
  description: "Lets Agent Chrome switch tabs without bringing the window forward.",
  version: "1.0",
  permissions: ["debugger"],
  background: { service_worker: "sw.js" },
};

const WORKER = String.raw`// Agent Chrome's tab helper (see tab-helper.ts in the plugin).
globalThis.agentChromeShowTab = async (targetId) => {
  const target = (await chrome.debugger.getTargets()).find((t) => t.id === targetId);
  if (!target || target.tabId === undefined) return false;
  await chrome.tabs.update(target.tabId, { active: true });
  return true;
};
// An extension API call every 20 s keeps Chrome from stopping the worker after 30 s idle.
setInterval(() => void chrome.runtime.getPlatformInfo(), 20000);
`;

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
    const session = await this.context.newCDPSession(page);
    let targetId: string;
    try {
      targetId = ((await session.send("Target.getTargetInfo")) as { targetInfo: { targetId: string } }).targetInfo.targetId;
    } finally {
      await session.detach().catch(() => undefined);
    }
    const run = (worker: Worker) =>
      worker.evaluate((id) => (globalThis as unknown as { agentChromeShowTab(id: string): Promise<boolean> }).agentChromeShowTab(id), targetId);
    const worker = this.workers().pop();
    if (worker) {
      try {
        return Boolean(await run(worker));
      } catch {
        // Chrome stopped the worker after all: load the helper again, which starts a new one.
      }
    }
    const stale = this.workers();
    this.id = await this.install();
    return Boolean(await run(await this.started(stale)));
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
