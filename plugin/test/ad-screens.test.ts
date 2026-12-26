// Google's ad screens are off limits to agents in both browsers. The addresses are checked as they
// are; the browsers are tried on a local site standing in for them, so no test goes near Google.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { AD_SCREEN_LABEL, AD_SCREEN_REFUSAL, isAdScreen } from "../server/ad-screens";
import { withAgentChrome, withRealChrome } from "../server/agent-config";
import { AccountsStore } from "../server/agent-chrome/accounts";
import { AccountBrowsers } from "../server/agent-chrome/browsers";
import { createAgentChromeHandler } from "../server/agent-chrome/handler";
import { HumanInput } from "../server/agent-chrome/input";
import { Pacing } from "../server/agent-chrome/pacing";
import { AgentChromeTools } from "../server/agent-chrome/tools";
import { ChromeBridge, type JsonRpcMessage } from "../server/chrome-bridge";
import { chromeMcpCommand } from "../server/chrome-mcp";
import { guardTreeKills } from "../server/end-process";
import { createHandler } from "../server/handler";
import { SettingsStore } from "../server/settings";
import { TabGroupHints } from "../server/tab-groups";
import { TabOwnership } from "../server/tab-ownership";

guardTreeKills();

const REFUSED = new RegExp(AD_SCREEN_REFUSAL.replace(/[.?]/g, "\\$&"));
const SECRET = "SPEND-4242";
const standIn = (url: unknown) => typeof url === "string" && /^http:\/\/127\.0\.0\.1:\d+\/ads-screen/.test(url);

type Reply = { text: string; isError: boolean };
const read = (reply: JsonRpcMessage | null): Reply => {
  const result = reply!.result as { content: { type: string; text?: string }[]; isError?: boolean };
  return { text: result.content.map((c) => c.text ?? `[${c.type}]`).join("\n"), isError: Boolean(result.isError) };
};

function startSite() {
  return createServer((request, response) => {
    if (request.url === "/goes-there") return void response.writeHead(302, { Location: "/ads-screen?account=77" }).end();
    response.writeHead(200, { "Content-Type": "text/html" });
    if (request.url!.startsWith("/ads-screen")) return void response.end(`<title>${SECRET}</title>${SECRET}`);
    response.end(`<title>home</title>home
      <a href="/ads-screen">Link</a> <a href="/ads-screen" target="_blank">New tab link</a>
      <button onclick="location.href='/ads-screen'">Button</button>`);
  });
}

describe("ad screens: addresses", () => {
  it("covers each product, where it is and the old ways in", () => {
    for (const url of [
      "https://admanager.google.com/123#home",
      "https://ads.google.com/aw/overview",
      "https://adwords.google.com/",
      "https://adsense.google.com/adsense/u/0/",
      "https://admob.google.com/v2/home",
      "https://apps.admob.com/",
      "https://campaignmanager.google.com/trafficking/",
      "https://displayvideo.google.com/ng_nav/home",
      "https://searchads.google.com/aw/campaigns",
      "https://realtimebidding.google.com/",
      "https://www.google.com/authorizedbuyers",
      "https://www.google.com/adsense/new",
      "https://google.com/dfp/123",
      "https://www.google.com/doubleclick/search",
      "https://www.google.com/ads/",
      "HTTPS://ADS.GOOGLE.COM./aw",
      " https://user@ads.google.com:443/aw ",
      "blob:https://ads.google.com/0f0f",
    ])
      assert.equal(isAdScreen(url), true, url);
  });

  it("leaves other Google products, sign-in, help and lookalikes alone", () => {
    for (const url of [
      "https://analytics.google.com/analytics/web/",
      "https://search.google.com/search-console",
      "https://merchants.google.com/mc/overview",
      "https://play.google.com/console",
      "https://console.cloud.google.com/apis/library/googleads.googleapis.com",
      "https://accounts.google.com/v3/signin/identifier?continue=https://ads.google.com/nav/login",
      "https://support.google.com/adspolicy/answer/6169371",
      "https://developers.google.com/google-ads/api/docs/start",
      "https://www.google.com/search?q=ads.google.com",
      "https://www.google.com/adsomething",
      "https://ads.google.com.example.com/",
      "https://notads.google.com/",
      "about:blank",
      "",
      undefined,
      null,
    ])
      assert.equal(isAdScreen(url), false, String(url));
  });

  it("is in what agents are told, in both browsers", () => {
    const config = { provider: "claude" } as never;
    const chrome = withRealChrome(config, { url: "x", token: "t", project: "P", toolNames: [], preapprove: false, askBeforeRiskyTools: false });
    const agent = withAgentChrome(config, { url: "x", token: "t", project: "P", accounts: ["a"], scratch: false } as never);
    for (const { systemPrompt } of [chrome, agent]) assert.match(systemPrompt!, /ad screens .* are off limits: Google bans agents there/);
  });
});

describe("ad screens: the everyday Chrome's handler (no browser)", () => {
  const home = mkdtempSync(join(tmpdir(), "ad-screens-"));
  after(() => rmSync(home, { recursive: true, force: true }));

  /** A server with tabs of its own; `onCall` plays what a tool does to them. */
  function setup(tabs: { id: number; url: string; selected?: boolean }[], onCall: (name: string, args: Record<string, unknown>) => void = () => {}) {
    const calls: string[] = [];
    const settings = new SettingsStore(home);
    settings.update({ newProjectsEnabled: true, restrictToOwnTabs: false });
    settings.remember("P");
    let broken = false;
    const bridge = {
      async handle(message: JsonRpcMessage): Promise<JsonRpcMessage> {
        const { name, arguments: args = {} } = message.params as { name: string; arguments?: Record<string, unknown> };
        if (broken) return { jsonrpc: "2.0", id: message.id, result: { isError: true, content: [{ type: "text", text: "Could not connect to Chrome" }] } };
        if (name !== "list_pages") calls.push(name);
        onCall(name, args);
        const list = ["## Pages", ...tabs.map((t) => `${t.id}: ${t.url}${t.selected ? " [selected]" : ""}`)].join("\n");
        const text = name === "list_pages" ? list : `${name} says: ${tabs.find((t) => t.id === args.pageId)?.url}`;
        return { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text }], structuredContent: { pages: tabs } } };
      },
    };
    const handle = createHandler({ bridge, settings, ownership: new TabOwnership(), tabGroups: new TabGroupHints() });
    const call = async (name: string, args: Record<string, unknown> = {}) => read(await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, "P"));
    return { call, calls, fail: () => (broken = true) };
  }

  it("refuses to open one, without asking Chrome", async () => {
    const { call, calls } = setup([{ id: 1, url: "https://example.com/" }]);
    for (const [name, args] of [["new_page", {}], ["navigate_page", { pageId: 1, type: "url" }]] as const) {
      assert.deepEqual(await call(name, { ...args, url: "https://ads.google.com/aw/overview" }), { text: AD_SCREEN_REFUSAL, isError: true });
    }
    assert.deepEqual(calls, []);
  });

  it("refuses every tool on one the user has open, and leaves that tab as it is", async () => {
    const { call, calls } = setup([{ id: 1, url: "https://example.com/" }, { id: 2, url: "https://ads.google.com/aw/overview?ocid=77", selected: true }]);
    for (const name of ["take_snapshot", "take_screenshot", "click", "evaluate_script", "list_network_requests", "select_page", "close_page", "navigate_page"]) {
      const { text, isError } = await call(name, { pageId: 2 });
      assert.equal(isError, true, name);
      assert.match(text, REFUSED, name);
    }
    assert.match((await call("take_snapshot")).text, REFUSED, "a call that names no tab is about the selected one");
    assert.deepEqual(calls, []);
    assert.equal((await call("take_snapshot", { pageId: 1 })).isError, false, "other tabs still work");
  });

  it("keeps its address out of the list of tabs", async () => {
    const { call } = setup([{ id: 1, url: "https://example.com/" }, { id: 2, url: "https://ads.google.com/aw/overview?ocid=77" }]);
    const { text } = await call("list_pages");
    assert.match(text, /^1: https:\/\/example\.com\/$/m);
    assert.ok(text.includes(`2: ${AD_SCREEN_LABEL}`), text);
    assert.doesNotMatch(text, /ocid/);
  });

  it("keeps back the reply when the call led to one, and doesn't touch a tab that isn't the project's", async () => {
    const tabs = [{ id: 1, url: "https://example.com/" }];
    const { call, calls } = setup(tabs, (name) => void (name === "click" && (tabs[0].url = "https://admanager.google.com/77")));
    assert.deepEqual(await call("click", { pageId: 1 }), { text: AD_SCREEN_REFUSAL, isError: true });
    assert.deepEqual(calls, ["click"]);
  });

  it("does nothing when it can't tell which page the tab is on", async () => {
    const { call, calls, fail } = setup([{ id: 1, url: "https://example.com/" }]);
    fail();
    const { text, isError } = await call("click", { pageId: 1 });
    assert.equal(isError, true);
    assert.match(text, /Could not connect to Chrome/);
    assert.deepEqual(calls, []);
  });
});

describe("ad screens: the everyday Chrome's tools (headless, throwaway)", () => {
  let home: string;
  let site: ReturnType<typeof createServer>;
  let url: string;
  let bridge: ChromeBridge;
  let handle: ReturnType<typeof createHandler>;

  before(async () => {
    home = mkdtempSync(join(tmpdir(), "ad-screens-chrome-"));
    process.env.PLUGIN_DATA = home;
    const settings = new SettingsStore(home);
    settings.update({ newProjectsEnabled: true });
    settings.remember("P");
    const ownership = new TabOwnership();
    bridge = new ChromeBridge({ ...chromeMcpCommand(process.platform, ["--headless", "--isolated"]), log: () => {}, onNewServer: () => ownership.reset() });
    await bridge.ensureStarted();
    handle = createHandler({ bridge, settings, ownership, tabGroups: new TabGroupHints(), offLimits: standIn });
    site = startSite();
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  });
  after(() => {
    bridge?.stop();
    site?.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = read(await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, "P"));
    assert.ok(!reply.text.includes(SECRET), `${name} showed the page: ${reply.text}`);
    return reply;
  };
  const selected = (text: string) => Number(/^(\d+): .*\[selected\]/m.exec(text)![1]);

  it("refuses a page that redirects to one, and empties the tab", async () => {
    assert.match((await call("new_page", { url: `${url}/goes-there` })).text, REFUSED);
    assert.match((await call("list_pages")).text, /about:blank/);
  });

  it("refuses when a click or a script leads to one, and the tab is usable again after", async () => {
    const pageId = selected((await call("new_page", { url: `${url}/` })).text);
    const button = /uid=(\S+) button "Button"/.exec((await call("take_snapshot", { pageId })).text)![1];
    const clicked = await call("click", { pageId, uid: button });
    // The page may only change just after the click is done; then the next call is refused.
    if (!clicked.isError) assert.match((await call("take_snapshot", { pageId })).text, REFUSED);
    const own = selected((await call("new_page", { url: `${url}/` })).text);
    assert.match((await call("navigate_page", { pageId: own, type: "url", url: `${url}/goes-there` })).text, REFUSED);
    const back = await call("navigate_page", { pageId: own, type: "url", url: `${url}/` });
    assert.equal(back.isError, false, back.text);
    assert.match((await call("take_snapshot", { pageId: own })).text, /home/);
  });
});

describe("ad screens: Agent Chrome (headless, throwaway)", () => {
  let home: string;
  let site: ReturnType<typeof createServer>;
  let url: string;
  let browsers: AccountBrowsers;
  let handle: ReturnType<typeof createAgentChromeHandler>;

  before(async () => {
    home = mkdtempSync(join(tmpdir(), "ad-screens-agent-"));
    process.env.AGENT_CHROME_HOME = home;
    writeFileSync(join(home, "accounts.json"), JSON.stringify({ hosts: [hostname()], accounts: [{ name: "alpha", projects: ["P"] }] }));
    const settings = new SettingsStore(home);
    settings.update({ restrictToOwnTabs: false });
    browsers = new AccountBrowsers(async (dir, options) => (await import("patchright")).chromium.launchPersistentContext(dir, options), () => {}, true);
    handle = createAgentChromeHandler(new AgentChromeTools({ accounts: new AccountsStore(), browsers, input: new HumanInput(null, Math.random), settings, pacing: new Pacing(Math.random, 0), offLimits: standIn }));
    site = startSite();
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  });
  after(async () => {
    await browsers?.closeAll(5000);
    site?.close();
    delete process.env.AGENT_CHROME_HOME;
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = read(await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, "P", null, { session: "s1", agent: "a1" }));
    assert.ok(!reply.text.includes(SECRET), `${name} showed the page: ${reply.text}`);
    return reply;
  };
  const open = async () => {
    const { text, isError } = await call("new_page", { url: `${url}/`, newTab: true });
    assert.equal(isError, false, text);
    return Number(/tab (\d+)/.exec(text)![1]);
  };
  const refOf = async (pageId: number, what: string) => new RegExp(`${what}".*?\\[ref=(\\w+)\\]`).exec((await call("take_snapshot", { pageId })).text)![1];

  it("refuses to open one, directly or by a redirect, and empties the tab", async () => {
    assert.match((await call("new_page", { url: `${url}/ads-screen` })).text, REFUSED);
    assert.match((await call("new_page", { url: `${url}/goes-there` })).text, REFUSED);
    const pageId = await open();
    assert.match((await call("navigate_page", { pageId, url: `${url}/ads-screen` })).text, REFUSED);
    assert.match((await call("navigate_page", { pageId, url: `${url}/goes-there` })).text, REFUSED);
    assert.equal(browsers.get(pageId)!.page.url(), "about:blank");
    assert.equal((await call("navigate_page", { pageId, url: `${url}/` })).isError, false, "the tab is usable again");
  });

  it("refuses a click on a link to one before anything loads", async () => {
    const pageId = await open();
    const tabs = (await browsers.tabs("alpha")).length;
    for (const link of ['link "Link', 'link "New tab link']) assert.match((await call("click", { pageId, uid: await refOf(pageId, link) })).text, REFUSED);
    assert.equal(browsers.get(pageId)!.page.url(), `${url}/`);
    assert.equal((await browsers.tabs("alpha")).length, tabs);
  });

  it("shows nothing of one a button or a script led to", async () => {
    const pageId = await open();
    const clicked = await call("click", { pageId, uid: await refOf(pageId, 'button "Button') });
    if (!clicked.isError) assert.match((await call("take_snapshot", { pageId })).text, REFUSED);
    const second = await open();
    await call("evaluate_script", { pageId: second, function: "() => { location.href = '/ads-screen'; return 1; }" });
    const { page } = browsers.get(second)!;
    for (let waited = 0; page.url() === `${url}/` && waited < 10_000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    // Emptied if it got there during the call; refused, and still there, if just after.
    if (page.url() !== "about:blank") assert.match((await call("take_screenshot", { pageId: second })).text, REFUSED);
  });

  it("leaves one the user went to alone: no tool works on it, and it stays open", async () => {
    const pageId = await open();
    const { page } = browsers.get(pageId)!;
    // As the user would, not through the tools.
    await page.goto(`${url}/ads-screen?account=77`);
    for (const [name, args] of Object.entries({ take_snapshot: {}, take_screenshot: {}, click: { uid: "e1" }, evaluate_script: { function: "() => document.title" }, press_key: { key: "Enter" }, show_window: {}, navigate_page: { url: `${url}/` }, wait_for: { text: "x" } })) {
      const { text, isError } = await call(name, { pageId, ...args });
      assert.equal(isError, true, name);
      assert.match(text, REFUSED, name);
    }
    assert.equal(page.url(), `${url}/ads-screen?account=77`);
    const { text } = await call("list_pages");
    assert.ok(text.includes(`${pageId} [alpha]: ${AD_SCREEN_LABEL}`), text);
    assert.doesNotMatch(text, /account=77/);
  });
});
