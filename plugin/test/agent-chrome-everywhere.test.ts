// Agent Chrome as the default browser: the everyday-Chrome switch-off, agent guidance, this PC's
// focus setting, input that never takes the foreground, and account_health. Run with `npm test`.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { AGENT_CHROME_TOOL_NAMES, AgentChromeTools } from "../server/agent-chrome/tools";
import { withAgentChrome, withRealChrome } from "../server/agent-config";
import { AccountsStore, type Account } from "../server/agent-chrome/accounts";
import { AccountBrowsers, isBlank } from "../server/agent-chrome/browsers";
import type { Page } from "../server/agent-chrome/browser-types";
import { createAgentChromeHandler } from "../server/agent-chrome/handler";
import { checkProfile, describeHealth, healthReport, judgeSites, loadSqlite } from "../server/agent-chrome/health";
import { HumanInput } from "../server/agent-chrome/input";
import { Pacing } from "../server/agent-chrome/pacing";
import { parsePcSettings, PcSettings } from "../server/agent-chrome/pc-settings";
import type { MouseStep, WindowControl } from "../server/agent-chrome/windows";
import type { JsonRpcMessage } from "../server/chrome-bridge";
import { SettingsStore } from "../server/settings";

function seeded(seed = 7) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("the everyday Chrome switch", () => {
  const homes: string[] = [];
  const home = () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-settings-"));
    homes.push(dir);
    return dir;
  };
  after(() => homes.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  it("is switched off once for every existing project and for new ones, then stays as the user sets it", () => {
    const dir = home();
    mkdirSync(join(dir, "real-chrome"));
    const file = join(dir, "real-chrome", "settings.json");
    writeFileSync(file, JSON.stringify({ newProjectsEnabled: true, restrictToOwnTabs: false, projects: { Work: true, Home: false } }));
    const first = new SettingsStore(dir);
    assert.deepEqual(first.get().projects, { Work: false, Home: false });
    assert.equal(first.get().newProjectsEnabled, false);
    assert.equal(first.get().restrictToOwnTabs, false, "other settings are left alone");
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).migrations, ["everyday-chrome-off"]);
    first.update({ projects: { Work: true } });
    const second = new SettingsStore(dir);
    assert.equal(second.isProjectEnabled("Work"), true, "the per-project switch still works after the migration");
    assert.equal(second.isProjectEnabled("Home"), false);
  });

  it("starts off on a fresh install, without writing a file until there's something to keep", () => {
    const dir = home();
    const store = new SettingsStore(dir);
    assert.equal(store.isProjectEnabled("Anything"), false);
    assert.equal(existsSync(join(dir, "real-chrome", "settings.json")), false);
    store.remember("Anything");
    assert.equal(store.get().projects.Anything, false);
  });
});

describe("agent guidance", () => {
  const base = { provider: "claude", cwd: "C:\\x", systemPrompt: "Be helpful." } as unknown as Parameters<typeof withAgentChrome>[0];
  const options = { url: "u", token: "t", project: "P", toolNames: AGENT_CHROME_TOOL_NAMES, preapprove: false, askBeforeRiskyTools: true };

  it("sends all web work to Agent Chrome", () => {
    const prompt = String(withAgentChrome(base, { ...options, accounts: ["work"] }).systemPrompt);
    assert.match(prompt, /agent_chrome` MCP tools for all web browsing/);
    assert.match(prompt, /or the user's everyday Chrome, unless the user asks/);
    assert.match(prompt, /This project can use: work\./);
    assert.match(prompt, /account_health/);
  });

  it("tells a scratch project never to sign in", () => {
    const prompt = String(withAgentChrome(base, { ...options, accounts: ["scratch"], scratch: true }).systemPrompt);
    assert.match(prompt, /scratch profile: a Chrome with no logins/);
    assert.match(prompt, /Never sign in to anything there/);
  });

  it("mentions the focus-never rules only on a PC that has them", () => {
    assert.match(String(withAgentChrome(base, { ...options, accounts: ["a"], focusNever: true }).systemPrompt), /never comes to the front/);
    assert.doesNotMatch(String(withAgentChrome(base, { ...options, accounts: ["a"] }).systemPrompt), /never comes to the front/);
  });

  it("keeps the everyday Chrome for when the user asks, if the user switched it on next to Agent Chrome", () => {
    const real = { url: "u", token: "t", project: "P", toolNames: ["click"], preapprove: false, askBeforeRiskyTools: true };
    const both = String(withRealChrome(base, { ...real, agentChrome: true }).systemPrompt);
    assert.match(both, /Do web work in Agent Chrome/);
    assert.doesNotMatch(both, /for all web browsing/);
    const alone = String(withRealChrome(base, real).systemPrompt);
    assert.match(alone, /chrome` MCP tools for all web browsing/);
  });
});

describe("this PC's focus setting", () => {
  let home: string;
  before(() => {
    home = mkdtempSync(join(tmpdir(), "agent-chrome-pc-"));
    process.env.AGENT_CHROME_HOME = home;
  });
  after(() => {
    delete process.env.AGENT_CHROME_HOME;
    rmSync(home, { recursive: true, force: true });
  });

  it("is front without a file, never when set, never when the file is broken, and re-read on change", () => {
    const pc = new PcSettings();
    assert.equal(pc.focusNever(), false);
    writeFileSync(pc.file, JSON.stringify({ focus: "never" }));
    assert.equal(pc.focusNever(), true);
    writeFileSync(pc.file, "{ not json");
    assert.equal(new PcSettings().focusNever(), true, "the cautious reading of a broken file");
    assert.throws(() => parsePcSettings({ focus: "sometimes" }), /"front" or "never"/);
    assert.deepEqual(parsePcSettings({}), { focus: "front" });
  });
});

describe("input that never takes the foreground", () => {
  /** A page and window helper that record what input did, for one click, one scroll and typing. */
  function fakes(visibility = "visible") {
    const log: string[] = [];
    const cdp: { type: string; x?: number; y?: number; deltaY?: number }[] = [];
    const page = {
      async evaluate(script: string) {
        if (script === "document.visibilityState") return visibility;
        if (script.includes("dpr")) return { dpr: 1, screenX: 0, screenY: 0, outerWidth: 800, outerHeight: 700, innerWidth: 800, innerHeight: 600 };
        return { width: 800, height: 600 };
      },
      async bringToFront() {
        log.push("bringToFront");
      },
      context: () => ({
        newCDPSession: async () => ({
          async send(_method: string, params: { type: string; x: number; y: number; deltaY?: number }) {
            cdp.push(params);
          },
          async detach() {},
        }),
      }),
      keyboard: {
        async down(key: string) {
          log.push(`key down ${key}`);
        },
        async up() {},
      },
      mouse: {
        async move() {
          log.push("cdp move");
        },
      },
      once() {},
      off() {},
    } as unknown as Page;
    const posted: MouseStep["op"][] = [];
    const windows = {
      async info() {
        return { hwnd: 9, minimized: false, dpi: 96, origin: [100, 200] };
      },
      async restore() {
        log.push("restore");
        return { minimized: false };
      },
      async activate() {
        log.push("activate");
      },
      async find() {
        log.push("find");
        return null;
      },
      async post(_hwnd: number, steps: MouseStep[]) {
        posted.push(...steps.map((s) => s.op));
      },
      async keys() {
        log.push("keys");
      },
    } as unknown as WindowControl;
    const locator = { boundingBox: async () => ({ x: 100, y: 100, width: 80, height: 30 }) };
    return { page, windows, locator, log, cdp, posted };
  }

  it("posts only mouse paths, and sends presses, the wheel and keys over DevTools, never bringing anything forward", async () => {
    const { page, windows, locator, log, cdp, posted } = fakes();
    const input = new HumanInput(windows, seeded(), () => true);
    const win = { title: "Agent Chrome - a", hwnd: 9 };
    await input.click(page, win, locator as never);
    await input.scroll(page, win, 300);
    await input.type(page, win, "hi");
    assert.ok(posted.length > 0 && posted.every((op) => op === "move"), `only moves are posted: ${[...new Set(posted)]}`);
    assert.deepEqual([...new Set(cdp.map((e) => e.type))], ["mousePressed", "mouseReleased", "mouseWheel"]);
    const press = cdp.find((e) => e.type === "mousePressed")!;
    assert.ok(press.x! >= 100 && press.x! <= 180 && press.y! >= 100 && press.y! <= 130, "the press lands on the element, in page pixels");
    assert.ok(cdp.filter((e) => e.type === "mouseWheel").every((e) => e.deltaY! > 0), "scrolls down");
    assert.ok(log.includes("key down h"));
    for (const forbidden of ["bringToFront", "activate", "find", "keys"]) assert.ok(!log.includes(forbidden), `never ${forbidden}`);
  });

  it("refuses to act on a tab that isn't showing, and refuses browser shortcuts", async () => {
    const { page, windows, locator } = fakes("hidden");
    const input = new HumanInput(windows, seeded(), () => true);
    const win = { title: "Agent Chrome - a", hwnd: 9 };
    await assert.rejects(input.click(page, win, locator as never), /isn't showing/);
    await assert.rejects(input.shortcut(page, win, [0x11, 0xdc]), /never takes keyboard focus/);
  });

  it("still brings the window forward and posts presses when the setting is front", async () => {
    const { page, locator, log, posted } = fakes();
    const windows = {
      ...fakes().windows,
      async find() {
        return { hwnd: 9, minimized: false, dpi: 96, origin: [100, 200] };
      },
      async activate() {
        log.push("activate");
      },
      async post(_hwnd: number, steps: MouseStep[]) {
        posted.push(...steps.map((s) => s.op));
      },
    } as unknown as WindowControl;
    await new HumanInput(windows, seeded(), () => false).click(page, { title: "Agent Chrome - a", hwnd: null }, locator as never);
    assert.ok(log.includes("activate") && log.includes("bringToFront"));
    assert.ok(posted.includes("down") && posted.includes("up"));
  });
});

describe("account_health", () => {
  const sqlite = loadSqlite();
  const chromeTime = (ms: number) => BigInt(Math.floor(ms / 1000) + 11_644_473_600) * 1_000_000n;
  let home: string;

  before(() => {
    home = mkdtempSync(join(tmpdir(), "agent-chrome-health-test-"));
    process.env.AGENT_CHROME_HOME = home;
  });
  after(() => {
    delete process.env.AGENT_CHROME_HOME;
    rmSync(home, { recursive: true, force: true });
  });

  function profileWithCookies(name: string, cookies: { host: string; name: string; expires: number | null }[]) {
    const dir = join(home, "Profiles", name, "Default", "Network");
    mkdirSync(dir, { recursive: true });
    const db = new sqlite!.DatabaseSync(join(dir, "Cookies")) as unknown as {
      exec(sql: string): void;
      prepare(sql: string): { run(...args: unknown[]): void };
      close(): void;
    };
    db.exec("CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, has_expires INTEGER, expires_utc INTEGER)");
    const insert = db.prepare("INSERT INTO cookies VALUES (?, ?, 'secret-value', x'00', ?, ?)");
    for (const c of cookies) insert.run(c.host, c.name, c.expires ? 1 : 0, c.expires ? chromeTime(c.expires) : 0n);
    db.close();
  }

  it("judges sign-ins by cookie name and expiry, knowing the big sites and guessing for listed ones", () => {
    const now = Date.UTC(2026, 11, 14);
    const future = Number(chromeTime(Date.UTC(2027, 5, 1)) / 1_000_000n);
    const past = Number(chromeTime(Date.UTC(2026, 0, 1)) / 1_000_000n);
    const sites = judgeSites(
      [
        { host_key: ".google.com", name: "SID", has_expires: 1, expires_s: future },
        { host_key: ".github.com", name: "_octo", has_expires: 1, expires_s: future },
        { host_key: "app.example.com", name: "__Secure-authjs.session-token", has_expires: 0, expires_s: 0 },
        { host_key: ".slack.com", name: "d", has_expires: 1, expires_s: past },
      ],
      ["app.example.com", "crm.example.org"],
      now,
    );
    const by = Object.fromEntries(sites.map((s) => [s.site, s]));
    assert.deepEqual(by["google.com"], { site: "google.com", expected: false, status: "signed in", until: "2027-06-01" });
    assert.equal(by["github.com"].status, "signed out", "cookies, but not the session one");
    assert.deepEqual(by["app.example.com"], { site: "app.example.com", expected: true, status: "signed in", until: "end of session" });
    assert.equal(by["slack.com"].status, "signed out", "an expired session cookie doesn't count");
    assert.deepEqual(by["crm.example.org"], { site: "crm.example.org", expected: true, status: "no cookies" });
    assert.equal(by["linkedin.com"], undefined, "unlisted sites without cookies aren't reported");
    assert.match(describeHealth("a", { state: "checked", sites }), /crm\.example\.org: no cookies \(EXPECTED SIGNED IN\)/);
  });

  it("reads a closed profile from a copy, never an open one, and never selects cookie values", { skip: !sqlite }, () => {
    const account: Account = { name: "work", color: "#000000", projects: ["*"], sites: ["app.example.com"] };
    profileWithCookies("work", [
      { host: ".google.com", name: "__Secure-1PSID", expires: Date.now() + 86_400_000 },
      { host: "app.example.com", name: "connect.sid", expires: null },
    ]);
    const checked = checkProfile(account, { sqlite: sqlite!, isOpen: false });
    assert.equal(checked.state, "checked");
    assert.deepEqual(
      checked.sites?.map((s) => `${s.site} ${s.status}`),
      ["google.com signed in", "app.example.com signed in"],
    );
    assert.ok(!JSON.stringify(checked).includes("secret-value"));
    assert.deepEqual(readdirSync(tmpdir()).filter((f) => f.startsWith("agent-chrome-health-") && !home.endsWith(f)), [], "the copy is deleted");
    assert.equal(checkProfile(account, { sqlite: sqlite!, isOpen: true }).state, "open");
    writeFileSync(join(home, "Profiles", "work", "lockfile"), "");
    assert.equal(checkProfile(account, { sqlite: sqlite!, isOpen: false }).state, "open", "Chrome's lockfile means another Chrome has it");
    rmSync(join(home, "Profiles", "work", "lockfile"));
    assert.equal(checkProfile({ ...account, name: "never-opened" }, { sqlite: sqlite!, isOpen: false }).state, "no profile");
  });

  it("carries an open profile's last result forward in the daily report, and skips scratch", { skip: !sqlite }, () => {
    const previous = {
      host: "PC",
      checkedAt: "2026-12-13T00:00:00.000Z",
      profiles: { work: { state: "checked" as const, checkedAt: "2026-12-13T00:00:00.000Z", sites: [{ site: "google.com", expected: false, status: "signed in" as const }] } },
    };
    const report = healthReport(
      [
        { name: "work", color: "#000000", projects: [] },
        { name: "scratch", color: "#000000", projects: [], scratch: true },
      ],
      { sqlite, isOpen: () => true, previous, computerName: "PC" },
    );
    assert.equal(report.host, "PC");
    assert.deepEqual(Object.keys(report.profiles), ["work"]);
    assert.equal(report.profiles.work.state, "open");
    assert.equal(report.profiles.work.checkedAt, "2026-12-13T00:00:00.000Z");
  });
});

describe("Agent Chrome tools with focus never (headless)", () => {
  let home: string;
  let browsers: AccountBrowsers;
  let handle: ReturnType<typeof createAgentChromeHandler>;
  let site: ReturnType<typeof createServer>;
  let siteUrl: string;
  let nextId = 1;

  before(async () => {
    home = mkdtempSync(join(tmpdir(), "agent-chrome-quiet-"));
    process.env.AGENT_CHROME_HOME = home;
    writeFileSync(join(home, "accounts.json"), JSON.stringify({ hosts: [hostname()], accounts: [{ name: "alpha", projects: ["Q"] }] }));
    writeFileSync(join(home, "settings.json"), JSON.stringify({ focus: "never" }));
    const pc = new PcSettings();
    const settings = new SettingsStore(home);
    settings.update({ restrictToOwnTabs: true });
    const { chromium } = await import("patchright");
    browsers = new AccountBrowsers((dir, options) => chromium.launchPersistentContext(dir, options), () => {}, true, null, () => pc.focusNever());
    const input = new HumanInput(null, seeded(), () => pc.focusNever());
    handle = createAgentChromeHandler(new AgentChromeTools({ accounts: new AccountsStore(), browsers, input, settings, pacing: new Pacing(seeded(), 0), pc }));
    site = createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(`<title>form</title><button onclick="this.textContent='clicked'">Press</button><input aria-label="Name"><div style="height:3000px"></div>`);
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
    const reply = (await handle({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }, "Q")) as JsonRpcMessage;
    const result = reply.result as { content: { type: string; text?: string }[]; isError?: boolean };
    return { text: result.content.map((c) => c.text ?? `[${c.type}]`).join("\n"), isError: Boolean(result.isError) };
  }

  it("open tabs as background windows and still click, type and scroll in them", async () => {
    const opened = await call("new_page", { url: siteUrl + "/" });
    assert.equal(opened.isError, false, opened.text);
    const pageId = Number(/Opened tab (\d+)/.exec(opened.text)![1]);
    const snapshot = (await call("take_snapshot", { pageId })).text;
    const ref = (pattern: RegExp) => snapshot.split("\n").find((line) => pattern.test(line))?.match(/\[ref=(e\d+)\]/)?.[1];
    assert.equal((await call("click", { pageId, uid: ref(/button "Press"/) })).isError, false);
    assert.equal((await call("fill", { pageId, uid: ref(/textbox "Name"/), value: "quiet", exact: true })).isError, false);
    assert.equal((await call("scroll", { pageId, deltaY: 600 })).isError, false);
    const read = await call("evaluate_script", { pageId, function: "() => [document.querySelector('button').textContent, document.querySelector('input').value, scrollY > 0]" });
    assert.match(read.text, /"clicked",\s*"quiet",\s*true/);
    const listed = await call("list_accounts");
    assert.match(listed.text, /never comes to the front/);
  });

  it("open every tab straight at its page, leave no blank tab, and never close one", async () => {
    for (const path of ["/", "/"]) assert.equal((await call("new_page", { url: siteUrl + path })).isError, false);
    const tabs = (await browsers.tabs("alpha")).map((p) => p.url());
    assert.equal(tabs.length, 3, "every tab opened is still there");
    assert.deepEqual(tabs.filter(isBlank), [], "no blank tabs");
    assert.equal((await call("close_page", { pageId: 1 })).isError, true);
    assert.equal((await browsers.tabs("alpha")).length, tabs.length);
  });

  it("refuse autofill_login, which needs keyboard focus", async () => {
    const reused = await call("new_page", { url: siteUrl + "/" });
    assert.match(reused.text, /the most allowed, so your least recently used tab there, tab \d+ .*No tab was closed/, "at the limit of 3 the stalest tab is reused");
    const pageId = Number(/tab (\d+) \(was/.exec(reused.text)![1]);
    const refused = await call("autofill_login", { pageId, uid: "e1" });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /never takes keyboard focus/);
  });
});
