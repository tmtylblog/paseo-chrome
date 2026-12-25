// Agent Chrome: no "Restore pages?" window after a browser was killed, a clean close when the plugin
// stops, and page popups moved into the account's one window as tabs. Throwaway headless Chrome
// profiles only. Run with `npm test`.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { AccountsStore, profileDir, type Account } from "../server/agent-chrome/accounts";
import { AccountBrowsers, isBlank } from "../server/agent-chrome/browsers";
import type { Page } from "../server/agent-chrome/browser-types";
import { createAgentChromeHandler } from "../server/agent-chrome/handler";
import { HumanInput } from "../server/agent-chrome/input";
import { markCleanExit } from "../server/agent-chrome/launch";
import { Pacing } from "../server/agent-chrome/pacing";
import { PcSettings } from "../server/agent-chrome/pc-settings";
import { AGENT_CHROME_TOOL_NAMES, AgentChromeTools } from "../server/agent-chrome/tools";
import type { JsonRpcMessage } from "../server/chrome-bridge";
import { SettingsStore } from "../server/settings";
import { guardTreeKills } from "../server/end-process";

guardTreeKills();

function seeded(seed = 11) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function readProfile(dir: string): Record<string, unknown> {
  return (JSON.parse(readFileSync(join(dir, "Default", "Preferences"), "utf8")) as { profile: Record<string, unknown> }).profile;
}

function writePreferences(dir: string, prefs: unknown): void {
  mkdirSync(join(dir, "Default"), { recursive: true });
  writeFileSync(join(dir, "Default", "Preferences"), typeof prefs === "string" ? prefs : JSON.stringify(prefs));
}

describe("a profile Chrome didn't close cleanly (Restore pages?)", () => {
  let home: string;
  before(() => {
    home = mkdtempSync(join(tmpdir(), "agent-chrome-exit-"));
  });
  after(() => rmSync(home, { recursive: true, force: true }));

  it("is marked as closed cleanly, keeping everything else in its Preferences", () => {
    const dir = join(home, "crashed");
    writePreferences(dir, { profile: { name: "alpha", exit_type: "Crashed", exited_cleanly: false }, browser: { theme: { color_variant: 3 } }, big: "9007199254740993" });
    assert.equal(markCleanExit(dir), true);
    const prefs = JSON.parse(readFileSync(join(dir, "Default", "Preferences"), "utf8"));
    assert.deepEqual(prefs, { profile: { name: "alpha", exit_type: "Normal", exited_cleanly: true }, browser: { theme: { color_variant: 3 } }, big: "9007199254740993" });
  });

  it("is left alone when it was closed cleanly, has no Preferences yet, or has one that can't be read", () => {
    const clean = join(home, "clean");
    writePreferences(clean, { profile: { exit_type: "Normal", exited_cleanly: true } });
    assert.equal(markCleanExit(clean), false);
    assert.equal(markCleanExit(join(home, "new")), false);
    assert.equal(existsSync(join(home, "new")), false, "doesn't create a profile");
    const broken = join(home, "broken");
    writePreferences(broken, "{ not json");
    assert.throws(() => markCleanExit(broken));
    assert.equal(readFileSync(join(broken, "Default", "Preferences"), "utf8"), "{ not json", "left as it was");
  });

  it("is marked before Chrome starts, and closeAll closes the browser cleanly so Chrome records a clean exit", async () => {
    const previous = process.env.AGENT_CHROME_HOME;
    process.env.AGENT_CHROME_HOME = home;
    try {
      const account: Account = { name: "exitcheck", color: "#000000", projects: [] };
      const dir = profileDir(account.name);
      writePreferences(dir, { profile: { name: account.name, exit_type: "Crashed", exited_cleanly: false } });
      const { chromium } = await import("patchright");
      let atLaunch: unknown;
      const logs: string[] = [];
      const browsers = new AccountBrowsers(
        (profile, options) => {
          atLaunch = readProfile(profile).exit_type;
          return chromium.launchPersistentContext(profile, options);
        },
        (message) => logs.push(message),
        true,
      );
      const tab = await browsers.newPage(account, "P", "data:text/html,<title>x</title>x");
      assert.equal(atLaunch, "Normal", "Chrome started on a profile marked as closed cleanly");
      assert.ok(logs.some((line) => /wasn't closed cleanly last time/.test(line)));
      const started = Date.now();
      await browsers.closeAll();
      assert.ok(Date.now() - started < 1500, "within Paseo's 2 seconds");
      assert.equal(tab.page.isClosed(), true);
      assert.equal(browsers.isOpen(account.name), false);
      assert.equal(readProfile(dir).exit_type, "Normal", "Chrome wrote a clean exit");
    } finally {
      if (previous === undefined) delete process.env.AGENT_CHROME_HOME;
      else process.env.AGENT_CHROME_HOME = previous;
    }
  });
});

for (const focus of ["front", "never"] as const) {
  describe(`page popups with focus ${focus} (headless)`, () => {
    let home: string;
    let browsers: AccountBrowsers;
    let handle: ReturnType<typeof createAgentChromeHandler>;
    let site: ReturnType<typeof createServer>;
    let siteUrl: string;
    let nextId = 1;
    const logs: string[] = [];

    before(async () => {
      home = mkdtempSync(join(tmpdir(), `agent-chrome-popups-${focus}-`));
      process.env.AGENT_CHROME_HOME = home;
      writeFileSync(join(home, "accounts.json"), JSON.stringify({ hosts: [hostname()], accounts: [{ name: "alpha", projects: ["Pop"] }] }));
      writeFileSync(join(home, "settings.json"), JSON.stringify({ focus }));
      const pc = new PcSettings();
      const settings = new SettingsStore(home);
      settings.update({ restrictToOwnTabs: true });
      const { chromium } = await import("patchright");
      browsers = new AccountBrowsers((dir, options) => chromium.launchPersistentContext(dir, options), (message) => logs.push(message), true, null, () => pc.focusNever());
      const input = new HumanInput(null, seeded(), () => pc.focusNever());
      handle = createAgentChromeHandler(new AgentChromeTools({ accounts: new AccountsStore(), browsers, input, settings, pacing: new Pacing(seeded(), 0), pc }));
      site = createServer((request, response) => {
        response.writeHead(200, { "Content-Type": "text/html" });
        const path = request.url ?? "/";
        if (path.startsWith("/child")) return response.end(`<title>child ${path}</title>child`);
        response.end(
          `<title>opener</title>` +
            `<button onclick="window.open('/child-sized', 'signin', 'width=500,height=600')">Sized popup</button>` +
            `<button onclick="window.open('/child-popup', '_blank', 'popup')">Popup</button>` +
            `<button onclick="window.open('/child-noopener', '_blank', 'popup,noopener')">No opener popup</button>` +
            `<a href="/child-link" target="_blank">New tab link</a>`,
        );
      });
      await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
      siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    });

    after(async () => {
      await browsers?.closeAll();
      site?.close();
      delete process.env.AGENT_CHROME_HOME;
      rmSync(home, { recursive: true, force: true });
    });

    async function call(name: string, args: Record<string, unknown> = {}) {
      const reply = (await handle({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }, "Pop")) as JsonRpcMessage;
      const result = reply.result as { content: { type: string; text?: string }[]; isError?: boolean };
      return { text: result.content.map((c) => c.text ?? `[${c.type}]`).join("\n"), isError: Boolean(result.isError) };
    }

    async function windowOf(page: Page): Promise<number> {
      const session = await page.context().newCDPSession(page);
      try {
        return ((await session.send("Browser.getWindowForTarget")) as { windowId: number }).windowId;
      } finally {
        await session.detach();
      }
    }

    async function windowsOf(pages: Page[]): Promise<Map<number, string[]>> {
      const windows = new Map<number, string[]>();
      for (const page of pages) {
        const id = await windowOf(page);
        windows.set(id, [...(windows.get(id) ?? []), page.url().replace(siteUrl, "")]);
      }
      return windows;
    }

    /** Waits until the account has a tab at `path` and every tab is in one window. */
    async function settledInOneWindow(path: string): Promise<{ pages: Page[]; windows: Map<number, string[]> }> {
      let pages: Page[] = [];
      let windows = new Map<number, string[]>();
      for (let waited = 0; waited < 8000; waited += 100) {
        pages = (await browsers.tabs("alpha")).filter((page) => !page.isClosed());
        windows = await windowsOf(pages);
        if (pages.some((page) => page.url().endsWith(path)) && windows.size === 1) break;
        await sleep(100);
      }
      return { pages, windows };
    }

    it("are moved into the account's window as tabs, keeping their opener, and no tab is closed", async () => {
      assert.ok(AGENT_CHROME_TOOL_NAMES.includes("click"));
      const opened = await call("new_page", { url: siteUrl + "/" });
      assert.equal(opened.isError, false, opened.text);
      const pageId = Number(/Opened tab (\d+)/.exec(opened.text)![1]);
      const opener = browsers.get(pageId)!.page;
      const main = await windowOf(opener);
      const expected = ["/"];
      for (const [label, path] of [
        ["Sized popup", "/child-sized"],
        ["Popup", "/child-popup"],
        ["No opener popup", "/child-noopener"],
        ["New tab link", "/child-link"],
      ] as const) {
        const snapshot = (await call("take_snapshot", { pageId })).text;
        const uid = snapshot.split("\n").find((line) => line.includes(`"${label}"`))?.match(/\[ref=(e\d+)\]/)?.[1];
        assert.ok(uid, `${label} in the snapshot`);
        const clicked = await call("click", { pageId, uid });
        assert.equal(clicked.isError, false, clicked.text);
        expected.push(path);
        const { pages, windows } = await settledInOneWindow(path);
        assert.deepEqual([...windows.keys()], [main], `after "${label}" every tab is in the account's window: ${JSON.stringify([...windows])}`);
        assert.deepEqual(pages.map((page) => page.url().replace(siteUrl, "")).sort(), [...expected].sort(), "every tab is still there");
        const popup = pages.find((page) => page.url().endsWith(path))!;
        // Links with target=_blank get no opener in Chrome (implicit noopener); window.open popups keep it.
        if (path === "/child-sized" || path === "/child-popup") assert.equal(await popup.evaluate("window.opener !== null"), true, `${label} kept its opener`);
        assert.equal(await popup.evaluate("document.visibilityState"), "visible", `${label} is the window's showing tab`);
      }
      const pages = await browsers.tabs("alpha");
      assert.deepEqual(pages.map((page) => page.url()).filter(isBlank), [], "no blank tabs");
      // The popups belong to the project whose tab opened them.
      const listed = (await call("list_pages")).text;
      for (const path of ["/child-sized", "/child-popup", "/child-link"]) assert.match(listed, new RegExp(`\\[alpha\\]: .*${path}`));
      assert.ok(logs.some((line) => /moved a alpha popup into its window as a tab/.test(line)));
    });

    it("leave a normal window someone opened by hand alone", async () => {
      const [anchor] = (await browsers.tabs("alpha")).filter((page) => !page.isClosed());
      const main = await windowOf(anchor);
      const session = await anchor.context().newCDPSession(anchor);
      const appeared = anchor.context().waitForEvent("page");
      try {
        await session.send("Target.createTarget", { url: siteUrl + "/child-own-window", newWindow: true, background: true });
      } finally {
        await session.detach();
      }
      const own = await appeared;
      await sleep(1500);
      assert.equal(own.isClosed(), false);
      assert.notEqual(await windowOf(own), main, "still in its own window");
    });
  });
}
