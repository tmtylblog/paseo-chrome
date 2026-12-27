// Agent Chrome's downloads: kept under their own names in one folder. The first part needs no
// browser; the second uses a throwaway headless Chrome profile.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { withAgentChrome } from "../server/agent-config";
import { AccountsStore, parseConfig } from "../server/agent-chrome/accounts";
import type { BrowserContext } from "../server/agent-chrome/browser-types";
import { AccountBrowsers } from "../server/agent-chrome/browsers";
import { Downloads, place, safeName } from "../server/agent-chrome/downloads";
import { createAgentChromeHandler } from "../server/agent-chrome/handler";
import { setDownloadFolder } from "../server/agent-chrome/launch";
import { HumanInput } from "../server/agent-chrome/input";
import { Pacing } from "../server/agent-chrome/pacing";
import { AgentChromeTools } from "../server/agent-chrome/tools";
import type { JsonRpcMessage } from "../server/chrome-bridge";
import { guardTreeKills } from "../server/end-process";
import { SettingsStore } from "../server/settings";

guardTreeKills();

const files = (folder: string) => (existsSync(folder) ? readdirSync(folder).sort() : []);

describe("downloads: files", () => {
  let home: string;
  let n = 0;
  before(() => {
    home = mkdtempSync(join(tmpdir(), "agent-chrome-dl-"));
  });
  after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));

  const file = (content: string) => {
    const path = join(home, `artifact-${n++}`);
    writeFileSync(path, content);
    return path;
  };
  /** A browser that saves the way Chrome does, in the mode it was last told. */
  async function browser(downloads: Downloads, folder: () => string, agent: () => string | null = () => "a1") {
    const heard: Record<string, ((event: object) => void)[]> = {};
    const on = (event: string, listener: (event: never) => void) => void (heard[event] ??= []).push(listener as (event: object) => void);
    const emit = (event: string, value: object = {}) => (heard[event] ?? []).forEach((listener) => listener(value));
    let mode: { behavior: string; downloadPath?: string } = { behavior: "" };
    const session = { on, send: async (_method: string, params: typeof mode) => void (mode = params) };
    await downloads.attach({ on, browser: () => ({ newBrowserCDPSession: async () => session }) } as unknown as BrowserContext, "alpha", agent);
    return {
      mode: () => mode.behavior,
      close: () => emit("close"),
      begin(name: string, { patchrightFirst = false } = {}) {
        const guid = `guid-${n++}`;
        const url = "https://example.com/file";
        const both = [() => emit("Browser.downloadWillBegin", { guid, url, suggestedFilename: name }), () => emit("download", { url: () => url, suggestedFilename: () => name, page: () => null })];
        for (const announce of patchrightFirst ? both.reverse() : both) announce();
        const progress = (state: string, more: object = {}) => emit("Browser.downloadProgress", { guid, state, receivedBytes: 1, totalBytes: 2, ...more });
        return {
          progress,
          async finish(content: string) {
            if (mode.behavior === "default") return progress("completed", { filePath: await place(file(content), folder(), name) });
            const path = join(mode.downloadPath!, guid);
            writeFileSync(path, content);
            progress("completed", { filePath: path });
          },
        };
      },
    };
  }

  it("turn a site's name for a file into a safe one", () => {
    assert.equal(safeName("Invoice 12.pdf"), "Invoice 12.pdf");
    assert.equal(safeName("../../Start Menu/evil.exe"), "evil.exe");
    assert.equal(safeName("C:\\Windows\\x.dll"), "x.dll");
    assert.equal(safeName('a<b>:"c|?*.txt'), "a_b___c___.txt");
    assert.equal(safeName("photo\u202egnp.exe"), "photo_gnp.exe", "no hiding the real ending");
    assert.equal(safeName("con.txt"), "_con.txt");
    assert.equal(safeName("report. . "), "report");
    for (const empty of ["", "...", "/", "  "]) assert.equal(safeName(empty), "download");
    assert.ok(safeName("x".repeat(400) + ".pdf").length < 200 && safeName("x".repeat(400) + ".pdf").endsWith(".pdf"));
  });

  it("never overwrite: files of one name at the same moment all survive", async () => {
    const folder = join(home, "same");
    mkdirSync(folder);
    const placed = await Promise.all(["a", "b", "c", "d", "e"].map((content) => place(file(content), folder, "report.pdf")));
    assert.deepEqual(files(folder), ["report (1).pdf", "report (2).pdf", "report (3).pdf", "report (4).pdf", "report.pdf"]);
    assert.deepEqual(placed.map((path) => readFileSync(path, "utf8")).sort(), ["a", "b", "c", "d", "e"]);
  });

  it("go to the shared folder, and the agent hears where once", async () => {
    const shared = join(home, "shared");
    const inbox = join(home, "inbox-1");
    const downloads = new Downloads(() => shared, () => {}, { inbox });
    const chrome = await browser(downloads, () => shared);
    assert.equal(chrome.mode(), "default", "Chrome saves there itself");
    await chrome.begin("data.csv").finish("1,2");
    assert.equal(await downloads.note("a2"), "", "not another agent's business");
    assert.equal(await downloads.note("a1"), `\n\nDownloaded: ${join(shared, "data.csv")}`);
    assert.equal(await downloads.note("a1"), "");
    assert.equal(readFileSync(join(shared, "data.csv"), "utf8"), "1,2");
    assert.deepEqual(files(inbox), []);
  });

  it("belong to the agent whose tab they came from, whichever announcement comes first", async () => {
    const shared = join(home, "whose");
    const downloads = new Downloads(() => shared, () => {}, { inbox: join(home, "inbox-w") });
    let agent = "a1";
    const chrome = await browser(downloads, () => shared, () => agent);
    const one = chrome.begin("same.csv");
    agent = "a2";
    const two = chrome.begin("same.csv", { patchrightFirst: true });
    await two.finish("two");
    await one.finish("one");
    assert.equal(readFileSync(/Downloaded: (.+)/.exec(await downloads.note("a1"))![1], "utf8"), "one");
    assert.equal(readFileSync(/Downloaded: (.+)/.exec(await downloads.note("a2"))![1], "utf8"), "two");
  });

  it("that Chrome holds back are for the user to answer, and don't hold up every reply", async () => {
    const shared = join(home, "held");
    const downloads = new Downloads(() => shared, () => {}, { inbox: join(home, "inbox-h") });
    const held = (await browser(downloads, () => shared)).begin("setup.exe");
    held.progress("inProgress", { receivedBytes: 2 });
    assert.match(await downloads.note("a1", 100), /setup\.exe has arrived, but Chrome is asking whether to keep it\. Only the user/);
    const asked = Date.now();
    assert.equal(await downloads.note("a1"), "", "said once");
    assert.ok(Date.now() - asked < 1000);
    await downloads.settle(5000);
    assert.ok(Date.now() - asked < 1000, "closing doesn't wait for it");
    await held.finish("kept");
    assert.equal(await downloads.note("a1"), `\n\nDownloaded: ${join(shared, "setup.exe")}`);
  });

  it("are only reported once they're where they'll stay, however slow the shared folder is", async () => {
    const blocker = join(home, "slow-blocker");
    writeFileSync(blocker, "");
    let shared = join(blocker, "x");
    const downloads = new Downloads(() => shared, () => {}, { inbox: join(home, "inbox-slow") });
    const chrome = await browser(downloads, () => shared);
    shared = join(home, "slow-share");
    const move = downloads.moveWaiting.bind(downloads);
    downloads.moveWaiting = async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      await move();
    };
    await chrome.begin("big.zip").finish("z");
    assert.match(await downloads.note("a1", 150), /Still downloading: big\.zip/);
    await downloads.settle(5000);
    assert.equal(await downloads.note("a1"), `\n\nDownloaded: ${join(shared, "big.zip")}`);
  });

  it("wait on this PC while the shared folder can't be reached, and move there later", async () => {
    const blocker = join(home, "blocker");
    writeFileSync(blocker, "a file where the folder's parent should be");
    let shared = join(blocker, "x");
    const inbox = join(home, "inbox-2");
    const downloads = new Downloads(() => shared, () => {}, { inbox });
    const chrome = await browser(downloads, () => shared);
    assert.equal(chrome.mode(), "allowAndName", "Chrome saves on this PC");
    await chrome.begin("later.txt").finish("kept");
    const note = await downloads.note("a1");
    assert.ok(note.includes(`Downloaded: ${join(inbox, "later.txt")} (it moves to`), note);
    assert.deepEqual(files(inbox), [".partial", "later.txt"]);
    assert.deepEqual(files(join(inbox, ".partial")), []);
    shared = join(home, "back");
    await downloads.moveWaiting();
    assert.deepEqual([files(inbox), files(shared)], [[".partial"], ["later.txt"]]);
    assert.equal(readFileSync(join(shared, "later.txt"), "utf8"), "kept");
  });

  it("say so when a download fails, and don't leave anything behind", async () => {
    const shared = join(home, "failed");
    const downloads = new Downloads(() => shared, () => {}, { inbox: join(home, "inbox-3") });
    (await browser(downloads, () => shared)).begin("big.zip").progress("canceled");
    assert.match(await downloads.note("a1"), /The download of big\.zip failed: it was cancelled or cut off/);
    assert.deepEqual(files(shared), []);
  });

  it("wait on this PC from then on when the shared folder goes away while Chrome runs", async () => {
    let shared = join(home, "there");
    const downloads = new Downloads(() => shared, () => {}, { inbox: join(home, "inbox-4") });
    const chrome = await browser(downloads, () => shared);
    assert.equal(chrome.mode(), "default");
    const blocker = join(home, "blocker-2");
    writeFileSync(blocker, "");
    shared = join(blocker, "x");
    chrome.begin("report.pdf").progress("canceled");
    assert.match(await downloads.note("a1"), /report\.pdf failed: the downloads folder can't be reached\. Download it again/);
    assert.equal(chrome.mode(), "allowAndName");
    await chrome.begin("report.pdf").finish("second try");
    assert.match(await downloads.note("a1"), /Downloaded: .*report\.pdf \(it moves to/);
  });

  it("folder is set in the profile, and the rest of its settings stay", () => {
    const dir = join(home, "profile");
    assert.equal(setDownloadFolder(dir, "C:\\one"), true, "a profile Chrome hasn't opened yet");
    const prefs = join(dir, "Default", "Preferences");
    writeFileSync(prefs, JSON.stringify({ profile: { name: "alpha" }, download: { default_directory: "C:\\one", prompt_for_download: true, extra: 1 } }));
    assert.equal(setDownloadFolder(dir, "C:\\two"), true);
    assert.deepEqual(JSON.parse(readFileSync(prefs, "utf8")), {
      profile: { name: "alpha" },
      download: { default_directory: "C:\\two", prompt_for_download: false, directory_upgrade: true, extra: 1 },
      savefile: { default_directory: "C:\\two" },
    });
    assert.equal(setDownloadFolder(dir, "C:\\two"), false, "nothing to change");
    writeFileSync(prefs, "{ broken");
    assert.throws(() => setDownloadFolder(dir, "C:\\two"));
    assert.equal(readFileSync(prefs, "utf8"), "{ broken");
  });

  it("folder comes from the accounts file, and agents are told it", () => {
    assert.equal(parseConfig({ accounts: [] }).downloadsFolder, null);
    assert.equal(parseConfig({ accounts: [], downloadsFolder: " //pc/share/Downloads " }).downloadsFolder, "//pc/share/Downloads");
    assert.throws(() => parseConfig({ accounts: [], downloadsFolder: 3 }), /downloadsFolder/);
    const config = withAgentChrome({ provider: "claude", cwd: "C:/x" } as unknown as Parameters<typeof withAgentChrome>[0], {
      url: "u",
      token: "t",
      project: "P",
      accounts: ["a"],
      toolNames: [],
      preapprove: false,
      askBeforeRiskyTools: true,
      downloadsFolder: "//pc/share/Downloads",
    });
    assert.match(String(config.systemPrompt), /Downloads are saved in \/\/pc\/share\/Downloads/);
  });
});

describe("downloads in a browser (headless)", () => {
  let home: string;
  let shared: string;
  let site: ReturnType<typeof createServer>;
  let siteUrl: string;
  let browsers: AccountBrowsers;
  let downloads: Downloads;
  let handle: ReturnType<typeof createAgentChromeHandler>;
  let nextId = 1;
  const logs: string[] = [];

  before(async () => {
    home = mkdtempSync(join(tmpdir(), "agent-chrome-dlb-"));
    shared = join(home, "shared");
    process.env.AGENT_CHROME_HOME = home;
    writeFileSync(join(home, "accounts.json"), JSON.stringify({ hosts: [hostname()], downloadsFolder: shared, accounts: [{ name: "alpha", projects: ["P"] }] }));
    site = createServer((request, response) => {
      const path = request.url ?? "/";
      if (path.startsWith("/file")) {
        response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": 'attachment; filename="Statement Q4.csv"' });
        return void response.end(`content of ${path}`);
      }
      if (path === "/slow") {
        response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": 'attachment; filename="slow.bin"' });
        response.write("first half, ");
        return void setTimeout(() => response.end("second half"), 1500);
      }
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(
        `<title>files</title><a href="/file1">Get it</a> <a href="/slow">Slow one</a> <a href="/file2" target="_blank">In a new tab</a>
         <button onclick="const a=document.createElement('a');a.href=window.URL.createObjectURL(new Blob(['made here']));a.download='export.json';a.click()">Export</button>`,
      );
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    startPlugin();
  });

  /** As when Paseo starts: once its browsers were closed for a stop, the old one opens no more. */
  function startPlugin() {
    const accounts = new AccountsStore();
    const settings = new SettingsStore(home);
    settings.update({ restrictToOwnTabs: true });
    const log = (message: string) => void logs.push(message);
    downloads = new Downloads(() => accounts.downloadsFolder(), log);
    browsers = new AccountBrowsers(async (dir, options) => (await import("patchright")).chromium.launchPersistentContext(dir, options), log, true, null, () => false, null, downloads);
    handle = createAgentChromeHandler(new AgentChromeTools({ accounts, browsers, input: new HumanInput(null, Math.random), settings, pacing: new Pacing(Math.random, 0), downloads }));
  }

  after(async () => {
    await browsers?.closeAll(5000);
    site?.close();
    delete process.env.AGENT_CHROME_HOME;
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  async function call(name: string, args: Record<string, unknown> = {}) {
    const reply = (await handle({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }, "P", null, { session: "s1", agent: "a1" })) as JsonRpcMessage;
    const result = reply.result as { content: { type: string; text?: string }[]; isError?: boolean };
    return { text: result.content.map((c) => c.text ?? `[${c.type}]`).join("\n"), isError: Boolean(result.isError) };
  }
  /** Clicks what's labelled `label`; the reply that names the download is that one or the next. */
  async function download(pageId: number, label: string): Promise<string> {
    const snapshot = (await call("take_snapshot", { pageId })).text;
    const uid = snapshot.split("\n").find((line) => line.includes(`"${label}"`))?.match(/\[ref=(\w+)\]/)?.[1];
    assert.ok(uid, snapshot);
    const clicked = await call("click", { pageId, uid });
    assert.equal(clicked.isError, false, clicked.text);
    let seen = clicked.text;
    for (let i = 0; i < 40 && !/Downloaded: /.test(seen); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      seen += (await call("list_pages")).text;
    }
    const path = /Downloaded: (.+)/.exec(seen)?.[1];
    assert.ok(path, seen + "\n" + logs.join("\n"));
    return path;
  }
  let pageId: number;

  it("land in the shared folder under their own names, and the agent is told", async () => {
    pageId = Number(/Opened tab (\d+)/.exec((await call("new_page", { url: siteUrl + "/" })).text)![1]);
    const path = await download(pageId, "Get it");
    assert.equal(path, join(shared, "Statement Q4.csv"));
    assert.equal(readFileSync(path, "utf8"), "content of /file1");
  });

  it("get a number when the name is taken, also from a link that opens a tab, or made by the page", async () => {
    const second = await download(pageId, "In a new tab");
    assert.equal(basename(second), "Statement Q4 (1).csv");
    assert.equal(readFileSync(second, "utf8"), "content of /file2");
    const made = await download(pageId, "Export");
    assert.equal(basename(made), "export.json");
    assert.equal(readFileSync(made, "utf8"), "made here");
  });

  it("can be opened by their address, which isn't an error", async () => {
    const reply = await call("navigate_page", { pageId, url: siteUrl + "/file3" });
    assert.equal(reply.isError, false, reply.text);
    let seen = reply.text;
    for (let i = 0; i < 40 && !/Downloaded: /.test(seen); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      seen += (await call("list_pages")).text;
    }
    assert.match(seen, /Downloaded: .*Statement Q4 \(2\)\.csv/);
  });

  it("are still there after the browser closes", async () => {
    const slow = await download(pageId, "Slow one");
    await browsers.closeAll(5000);
    assert.equal(readFileSync(slow, "utf8"), "first half, second half");
    assert.deepEqual(readdirSync(shared).sort(), ["Statement Q4 (1).csv", "Statement Q4 (2).csv", "Statement Q4.csv", "export.json", "slow.bin"]);
    assert.deepEqual(files(downloads.inbox), []);
  });

  it("look right in Chrome's own list, and go to a new folder in a profile Chrome has used before", async () => {
    const moved = join(home, "moved");
    const config = join(home, "accounts.json");
    writeFileSync(config, readFileSync(config, "utf8").replace(JSON.stringify(shared), JSON.stringify(moved)));
    startPlugin();
    const opened = await call("new_page", { url: siteUrl + "/" });
    assert.equal(opened.isError, false, opened.text);
    const path = await download(Number(/tab (\d+)/.exec(opened.text)![1]), "Get it");
    assert.equal(path, join(moved, "Statement Q4.csv"));

    // One that really is gone, to see that the list would say so.
    rmSync(join(shared, "export.json"));
    // Agents can't open this page; the user can.
    const context = (await browsers.tabs("alpha"))[0].context();
    const page = await context.newPage();
    await (page as unknown as { goto(url: string): Promise<unknown> }).goto("chrome://downloads/");
    const list = `(() => { const out = []; const visit = (root) => { for (const el of root.querySelectorAll("*")) { if (el.localName === "downloads-item") out.push(el.shadowRoot.querySelector("#file-link, #name")?.textContent.trim() + (el.shadowRoot.querySelector("#tag")?.textContent.trim() ? " DELETED" : "")); else if (el.shadowRoot) visit(el.shadowRoot); } }; visit(document); return out; })()`;
    let names: string[] = [];
    for (let i = 0; i < 50 && !names.some((name) => name.endsWith("DELETED")); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      names = (await page.evaluate(list)) as string[];
    }
    assert.equal(names[0], "Statement Q4.csv", names.join(" | "));
    assert.deepEqual(names.filter((name) => /DELETED|^[0-9a-f-]{36}/.test(name)), ["export.json DELETED"], names.join(" | "));
    await page.close();
  });
});
