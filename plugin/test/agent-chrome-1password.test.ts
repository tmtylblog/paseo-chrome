// 1Password in every Agent Chrome browser. A stand-in extension is used, never the real one, in
// throwaway headless Chrome profiles.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { AccountsStore, profileDir } from "../server/agent-chrome/accounts";
import { AccountBrowsers } from "../server/agent-chrome/browsers";
import { createAgentChromeHandler } from "../server/agent-chrome/handler";
import { HumanInput } from "../server/agent-chrome/input";
import { ONE_PASSWORD_ID } from "../server/agent-chrome/one-password";
import { Pacing } from "../server/agent-chrome/pacing";
import { AgentChromeTools } from "../server/agent-chrome/tools";
import type { JsonRpcMessage } from "../server/chrome-bridge";
import { guardTreeKills } from "../server/end-process";
import { SettingsStore } from "../server/settings";

guardTreeKills();

describe("1Password in every browser (headless, stand-in extension)", () => {
  let home: string;
  let site: ReturnType<typeof createServer>;
  let siteUrl: string;
  let browsers: AccountBrowsers;
  let handle: ReturnType<typeof createAgentChromeHandler>;
  let nextId = 1;
  const logs: string[] = [];

  /** Puts a stand-in 1Password into a profile the way the Web Store does. */
  function install(account: string, version: string) {
    const dir = join(profileDir(account), "Default", "Extensions", ONE_PASSWORD_ID, `${version}_0`);
    mkdirSync(join(dir, "_metadata"), { recursive: true });
    writeFileSync(join(dir, "_metadata", "verified_contents.json"), "[]");
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "stand-in", version, background: { service_worker: "sw.js" } }));
    writeFileSync(join(dir, "sw.js"), `chrome.runtime.onInstalled.addListener(() => chrome.tabs.create({ url: "app.html#/welcome" }));`);
    writeFileSync(join(dir, "app.html"), `<title>stand-in ${version}</title>`);
  }

  before(async () => {
    home = mkdtempSync(join(tmpdir(), "agent-chrome-1p-"));
    process.env.AGENT_CHROME_HOME = home;
    writeFileSync(join(home, "accounts.json"), JSON.stringify({ hosts: [hostname()], accounts: [{ name: "alpha", projects: ["P"] }, { name: "beta", projects: ["Q"] }] }));
    install("other", "8.9.1");
    install("another", "8.12.0");
    site = createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(`<title>login</title><input aria-label="Email"><com-1password-menu><button onclick="document.title='filled'">Use saved login</button></com-1password-menu>`);
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
    const settings = new SettingsStore(home);
    settings.update({ restrictToOwnTabs: true });
    browsers = new AccountBrowsers(async (dir, options) => (await import("patchright")).chromium.launchPersistentContext(dir, options), (message) => logs.push(message), true);
    handle = createAgentChromeHandler(new AgentChromeTools({ accounts: new AccountsStore(), browsers, input: new HumanInput(null, Math.random), settings, pacing: new Pacing(Math.random, 0) }));
  });

  after(async () => {
    await browsers?.closeAll(5000);
    site?.close();
    delete process.env.AGENT_CHROME_HOME;
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  async function call(project: string, name: string, args: Record<string, unknown> = {}) {
    const reply = (await handle({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }, project, null, { session: `s-${project}`, agent: `a-${project}` })) as JsonRpcMessage;
    const result = reply.result as { content: { type: string; text?: string }[]; isError?: boolean };
    return { text: result.content.map((c) => c.text ?? `[${c.type}]`).join("\n"), isError: Boolean(result.isError) };
  }
  const until = async (done: () => Promise<boolean>) => {
    for (let waited = 0; waited < 15_000; waited += 100) {
      if (await done()) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  };
  const urls = async (account: string) => (await browsers.tabs(account)).filter((p) => !p.isClosed()).map((p) => p.url());

  it("is added to scratch with the newest version around, without leaving its welcome tab", async () => {
    // No account lists this project, so it gets scratch.
    const opened = await call("Anything", "new_page", { url: siteUrl });
    assert.equal(opened.isError, false, opened.text);
    assert.ok(await until(async () => logs.some((line) => /added 1Password to scratch/.test(line))), logs.join("\n"));
    assert.deepEqual(readdirSync(join(home, "1Password")), ["8.12.0_0"]);
    assert.equal(existsSync(join(home, "1Password", "8.12.0_0", "_metadata")), false);
    const context = (await browsers.tabs("scratch"))[0].context();
    assert.ok(await until(async () => context.serviceWorkers().some((w) => w.url().endsWith("/sw.js") && !logs.includes(w.url()))));
    await new Promise((resolve) => setTimeout(resolve, 3000));
    assert.deepEqual(await urls("scratch"), [siteUrl]);
  });

  it("can't be used by agents in scratch: its menu is gone before they look, click or press a key", async () => {
    const pageId = Number(/^(\d+) \[scratch\]/m.exec((await call("Anything", "list_pages")).text)![1]);
    const page = browsers.get(pageId)!.page;
    assert.doesNotMatch((await call("Anything", "take_snapshot", { pageId })).text, /Use saved login/);
    await page.evaluate("document.body.append(Object.assign(document.createElement('com-1password-menu'), { innerHTML: '<button>Again</button>' })); null", undefined, undefined, false);
    assert.equal((await call("Anything", "press_key", { pageId, key: "ArrowDown" })).isError, false);
    assert.equal(await page.evaluate("document.querySelectorAll('com-1password-menu').length"), 0);
    assert.equal(await page.evaluate("document.title"), "login");
  });

  it("is added to an account that lost it, whose welcome tab stays for the user to sign in", async () => {
    assert.equal((await call("P", "new_page", { url: siteUrl })).isError, false);
    assert.ok(await until(async () => logs.some((line) => /added 1Password to alpha/.test(line))), logs.join("\n"));
    assert.ok(await until(async () => (await urls("alpha")).some((url) => url.endsWith("app.html#/welcome"))), (await urls("alpha")).join(", "));
    const pageId = Number(/^(\d+) \[alpha\]/m.exec((await call("P", "list_pages")).text)![1]);
    assert.match((await call("P", "take_snapshot", { pageId })).text, /Use saved login/, "agents use it in accounts, as before");
  });

  it("is left alone where it's installed", async () => {
    install("beta", "8.11.0");
    assert.equal((await call("Q", "new_page", { url: siteUrl })).isError, false);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.ok(!logs.some((line) => /1Password to beta/.test(line)));
  });
});
