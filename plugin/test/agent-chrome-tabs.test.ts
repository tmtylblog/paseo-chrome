// Agent Chrome's tabs: the rules for sharing, sleeping and closing them, then the real thing in
// throwaway headless Chrome profiles, a restart included. Run with `npm test`.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { withAgentChrome } from "../server/agent-config";
import { AccountsStore, parseConfig } from "../server/agent-chrome/accounts";
import { AccountBrowsers, factsOf, unsaved, urlOf } from "../server/agent-chrome/browsers";
import { createAgentChromeHandler } from "../server/agent-chrome/handler";
import { HumanInput } from "../server/agent-chrome/input";
import { pcName } from "../server/agent-chrome/launch";
import { Pacing } from "../server/agent-chrome/pacing";
import { Sessions } from "../server/agent-chrome/sessions";
import { type OpenSessions, shareable, TabKeeper } from "../server/agent-chrome/tab-keeper";
import {
  type Caller,
  CLOSE_AFTER_MS,
  DEFAULT_KEEP_OPEN,
  FORGOTTEN_MS,
  freeTabs,
  HOLD_MS,
  HOLD_UNKNOWN_MS,
  inUseByAnother,
  keepSite,
  keptForAnother,
  nextKeep,
  samePage,
  SLEEP_AFTER_MS,
  type TabFacts,
  tidy,
  TYPED_MS,
} from "../server/agent-chrome/tab-policy";
import { TabStore } from "../server/agent-chrome/tab-store";
import { AgentChromeTools } from "../server/agent-chrome/tools";
import type { JsonRpcMessage } from "../server/chrome-bridge";
import { AGENT_HEADER, type AgentIdentity, SESSION_HEADER, startMcpEndpoint } from "../server/http-endpoint";
import { listOpenSessions } from "../server/project-name";
import { SettingsStore } from "../server/settings";
import { guardTreeKills } from "../server/end-process";

guardTreeKills();

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const me: Caller = { project: "P", session: "s1", agent: "a1" };
const other: Caller = { project: "P", session: "s2", agent: "a2" };

function tab(facts: Partial<TabFacts> = {}): TabFacts {
  return {
    id: 1,
    account: "acc",
    url: "https://app.example.com/orders",
    owner: "P",
    session: "s1",
    usedBy: "a1",
    lastUsed: NOW,
    handoff: false,
    dialog: false,
    typed: false,
    asleep: false,
    keep: null,
    ...facts,
  };
}

function sessionsWith(fn: (sessions: Sessions) => void = () => {}, at = NOW): Sessions {
  const sessions = new Sessions(() => at);
  fn(sessions);
  return sessions;
}

describe("tab rules: which open tab new_page uses", () => {
  const url = "https://app.example.com/orders";
  const pick = (tabs: TabFacts[], caller = me, sessions = sessionsWith(), at = url) => freeTabs(tabs, "acc", at, caller, sessions, DEFAULT_KEEP_OPEN, NOW).map((t) => t.id);

  it("uses the agent's own tab on that page, even one it just used", () => {
    assert.deepEqual(pick([tab()]), [1]);
    assert.deepEqual(pick([tab({ url: url + "/" })]), [1], "a trailing slash is the same page");
    assert.deepEqual(pick([tab({ url: url + "?page=2" })]), [], "other parameters are another page");
  });

  it("leaves its other recent tabs alone, so two pages can be open side by side", () => {
    assert.deepEqual(pick([tab({ url: "https://app.example.com/invoices" })]), []);
    assert.deepEqual(pick([tab({ url: "https://app.example.com/invoices", lastUsed: NOW - HOLD_MS })]), [1], "until it's been idle for a while");
  });

  it("never takes a tab from a session that's still open, however long it's been idle", () => {
    assert.deepEqual(pick([tab({ session: "s2", usedBy: "a2", lastUsed: NOW - 10 * 60 * MINUTE })]), []);
  });

  it("takes one left on that site by a session that has ended", () => {
    const sessions = sessionsWith((s) => s.archived("s2"));
    assert.deepEqual(pick([tab({ session: "s2", usedBy: "a2", owner: "Other", lastUsed: NOW - HOLD_MS })], me, sessions), [1]);
    assert.deepEqual(pick([tab({ session: "s2", usedBy: "a2", url: "https://elsewhere.example.com/", lastUsed: NOW - HOLD_MS })], me, sessions), [], "not on another site");
  });

  it("shares a keep-open console between sessions and projects once it's free", () => {
    const cloud = "https://console.cloud.google.com/apis?project=b";
    const console_ = tab({ url: "https://console.cloud.google.com/home?project=a", keep: "console.cloud.google.com", session: "s2", usedBy: "a2", owner: "Other", lastUsed: NOW - HOLD_MS });
    assert.deepEqual(pick([console_], me, sessionsWith(), cloud), [1]);
    assert.deepEqual(pick([{ ...console_, lastUsed: NOW - MINUTE }], me, sessionsWith(), cloud), [], "not while it's been used in the last few minutes");
    const working = sessionsWith((s) => s.turnStarted("x", "s2"));
    assert.deepEqual(pick([console_], me, working, cloud), [], "nor while its session is mid-turn");
  });

  it("never takes a tab the user opened or was handed, one with a dialog or typing, another account's, or for a page with no address", () => {
    const free = { lastUsed: NOW - HOLD_MS };
    for (const facts of [{ owner: null }, { handoff: true }, { dialog: true }, { typed: true }, { account: "else" }]) assert.deepEqual(pick([tab({ ...free, ...facts })]), [], JSON.stringify(facts));
    assert.deepEqual(pick([tab({ ...free, url: "about:blank" })], me, sessionsWith(), "about:blank"), []);
  });

  it("puts the closest match first", () => {
    const sessions = sessionsWith((s) => s.archived("gone"));
    const old = NOW - HOLD_MS;
    assert.deepEqual(
      pick(
        [
          tab({ id: 5, session: "gone", usedBy: "x", lastUsed: old }),
          tab({ id: 4, url: "https://app.example.com/other", lastUsed: old }),
          tab({ id: 2, usedBy: "a9", lastUsed: old }),
          tab({ id: 1 }),
        ],
        me,
        sessions,
      ),
      [1, 2, 4, 5],
    );
  });

  it("is careful with agents made before they were identified: only tabs nobody in the project has used for a while", () => {
    const old: Caller = { project: "P", session: null, agent: null };
    const theirs = { session: null, usedBy: "project:P" };
    assert.deepEqual(pick([tab({ ...theirs, lastUsed: NOW - MINUTE })], old), [], "it may be another agent's");
    assert.deepEqual(pick([tab({ ...theirs, lastUsed: NOW - HOLD_UNKNOWN_MS })], old), [1]);
  });
});

describe("tab rules: in use, sleep and close", () => {
  it("a tab is in use by another session for a while after use, and as long as that session is mid-turn", () => {
    assert.equal(inUseByAnother(tab(), me, sessionsWith(), NOW), false, "its own agent");
    assert.equal(inUseByAnother(tab(), other, sessionsWith(), NOW), true);
    assert.equal(inUseByAnother(tab({ lastUsed: NOW - HOLD_MS }), other, sessionsWith(), NOW), false);
    assert.equal(inUseByAnother(tab({ lastUsed: NOW - HOLD_MS }), other, sessionsWith((s) => s.turnStarted("a1", "s1")), NOW), true);
  });

  it("sleeps idle tabs, but not keep-open sites, ones with something typed, or the user's", () => {
    const idle = { lastUsed: NOW - SLEEP_AFTER_MS };
    const act = (facts: Partial<TabFacts>) => tidy(tab({ ...idle, ...facts }), [], sessionsWith(), NOW);
    assert.equal(act({}), "sleep");
    assert.equal(act({ lastUsed: NOW - SLEEP_AFTER_MS + 1 }), null);
    for (const facts of [{ keep: "admin.google.com" }, { typed: true }, { owner: null }, { handoff: true }, { dialog: true }, { asleep: true }]) assert.equal(act(facts), null, JSON.stringify(facts));
    assert.equal(act({ typed: true, lastUsed: NOW - TYPED_MS }), "sleep", "typing long ago doesn't keep it awake for good");
  });

  it("closes a tab only once its session has ended, a while after", () => {
    const old = { lastUsed: NOW - 99 * 60 * MINUTE, asleep: true };
    assert.equal(tidy(tab(old), [], sessionsWith(), NOW), null, "an open session's tab stays, asleep");
    assert.equal(tidy(tab(old), [], sessionsWith((s) => s.archived("s1")), NOW), null, "not at once, in case it's unarchived");
    const ended = sessionsWith((s) => s.archived("s1"), NOW - CLOSE_AFTER_MS);
    assert.equal(tidy(tab(old), [], ended, NOW), "close");
    assert.equal(tidy(tab({ ...old, handoff: true }), [], ended, NOW), null, "one handed to the user stays");
    assert.equal(tidy(tab({ ...old, owner: null }), [], ended, NOW), null, "and one they opened");
    assert.equal(tidy(tab({ lastUsed: NOW }), [], ended, NOW), null, "and one that's still being used");
  });

  it("doesn't close a tab with something unsaved in it until it's a day old", () => {
    const ended = sessionsWith((s) => s.archived("s1"), NOW - 2 * TYPED_MS);
    assert.equal(tidy(tab({ typed: true, lastUsed: NOW - TYPED_MS + 1 }), [], ended, NOW), null);
    assert.equal(tidy(tab({ typed: true, lastUsed: NOW - TYPED_MS }), [], ended, NOW), "close");
  });

  it("only closes tabs of agents that can't be followed after a week unused, whatever their project is called now", () => {
    const old = { session: null, usedBy: "project:P", asleep: true };
    assert.equal(tidy(tab({ ...old, lastUsed: NOW - FORGOTTEN_MS + 1 }), [], sessionsWith(), NOW), null);
    assert.equal(tidy(tab({ ...old, lastUsed: NOW - FORGOTTEN_MS }), [], sessionsWith(), NOW), "close");
  });

  it("keeps an open session's tab as its agent left it, except on a keep-open site", () => {
    assert.equal(keptForAnother(tab(), other, sessionsWith()), true);
    assert.equal(keptForAnother(tab(), me, sessionsWith()), false);
    assert.equal(keptForAnother(tab(), { ...me, agent: "a9" }, sessionsWith()), false, "agents in one session share");
    assert.equal(keptForAnother(tab({ keep: "admin.google.com" }), other, sessionsWith()), false);
    assert.equal(keptForAnother(tab(), other, sessionsWith((x) => x.archived("s1"))), false);
  });

  it("shares addresses without sign-in details, parameters or codes", () => {
    assert.equal(shareable("https://user:pass@example.com/a/b?token=x#y"), "https://example.com/a/b");
    assert.equal(shareable("https://example.com/reset/a1b2c3d4e5f6a7b8c9d0e1f2/done"), "https://example.com/reset/.../done");
    assert.equal(shareable("https://example.com/private/thing", true), "https://example.com");
    assert.equal(shareable("data:text/html,secret"), "data:");
  });

  it("always leaves one tab per keep-open site, and closes only spares whose session has ended", () => {
    const ended = sessionsWith((s) => s.archived("s1"), NOW - CLOSE_AFTER_MS);
    const one = tab({ id: 1, keep: "admin.google.com", lastUsed: NOW - 60 * MINUTE });
    const two = { ...one, id: 2 };
    assert.equal(tidy(one, [one], ended, NOW), null);
    assert.deepEqual([one, two].map((t) => tidy(t, [one, two], ended, NOW)), ["close", null], "exactly one goes");
    assert.equal(tidy(one, [one, { ...two, account: "else" }], ended, NOW), null, "another account's doesn't count");
  });

  it("knows the keep-open sites, and keeps a tab's through a sign-in page", () => {
    const keep = (url: string) => keepSite(url, DEFAULT_KEEP_OPEN);
    assert.equal(keep("https://console.cloud.google.com/run?project=x"), "console.cloud.google.com");
    assert.equal(keep("https://play.google.com/console/u/0/developers"), "play.google.com/console");
    assert.equal(keep("https://play.google.com/store/apps"), null, "the Play Store isn't the console");
    assert.equal(keep("https://play.google.com/consoles"), null);
    assert.equal(keep("https://developer.apple.com/account"), "developer.apple.com");
    assert.equal(keep("https://evil-console.cloud.google.com.example.com/"), null);
    const signIn = "https://accounts.google.com/v3/signin";
    assert.equal(nextKeep(signIn, "admin.google.com", DEFAULT_KEEP_OPEN), "admin.google.com");
    assert.equal(nextKeep(signIn, null, DEFAULT_KEEP_OPEN), null);
    assert.equal(nextKeep("https://example.com/", "admin.google.com", DEFAULT_KEEP_OPEN), null);
    assert.equal(samePage("data:text/html,x", "data:text/html,x"), false);
  });
});

describe("which sessions are open", () => {
  it("counts a session as ended once Paseo's list has missed it twice, and open again when it's back", () => {
    let now = NOW;
    const sessions = new Sessions(() => now);
    const list = (...ids: string[]) => sessions.reconcile(new Set(ids), ["s1"]);
    list("s1", "s2");
    list("s2");
    assert.equal(sessions.endedAt("s1"), null, "one miss may be a hiccup");
    now += MINUTE;
    list("s2");
    assert.equal(sessions.endedAt("s1"), now);
    list("s1", "s2");
    assert.equal(sessions.endedAt("s1"), null, "unarchived");
  });

  it("forgets the turns of an archived session, and turns that never ended", () => {
    let now = NOW;
    const sessions = new Sessions(() => now);
    sessions.turnStarted("a", "s1");
    sessions.turnStarted("b", "s2");
    assert.equal(sessions.isWorking("s1"), true);
    sessions.archived("s1");
    assert.equal(sessions.isWorking("s1"), false);
    now += 25 * 60 * MINUTE;
    assert.equal(sessions.isWorking("s2"), false);
  });

  it("only trusts Paseo's list when it's complete", async () => {
    const entry = (id: string) => ({ id, name: id, title: `Title ${id}`, projectId: "p", projectDisplayName: "P", projectRootPath: "C:/p" });
    const paseo = (pages: unknown[]) => ({ workspaces: { list: async () => pages.shift() ?? Promise.reject(new Error("offline")) } }) as unknown as Parameters<typeof listOpenSessions>[0];
    const first = { entries: [entry("a")], pageInfo: { hasMore: true, nextCursor: "c" } };
    const whole = await listOpenSessions(paseo([first, { entries: [entry("b")], pageInfo: { hasMore: false } }]));
    assert.deepEqual([...whole!], [["a", "Title a"], ["b", "Title b"]]);
    assert.equal(await listOpenSessions(paseo([{ entries: [entry("a")], pageInfo: { hasMore: true, nextCursor: "c" } }])), null, "the second page failed");
  });
});

describe("telling agents apart", () => {
  it("stamps each new agent's session and ID on its Agent Chrome connection", () => {
    const base = { url: "u", token: "t", project: "P", accounts: ["a"], toolNames: [], preapprove: false, askBeforeRiskyTools: true };
    const headers = (who?: AgentIdentity) =>
      (withAgentChrome({ provider: "claude", cwd: "C:/x" } as unknown as Parameters<typeof withAgentChrome>[0], { ...base, who }).mcpServers!.agent_chrome as { headers: Record<string, string> }).headers;
    assert.equal(headers({ session: "wks_1", agent: "id-1" })[SESSION_HEADER], "wks_1");
    assert.equal(headers({ session: "wks_1", agent: "id-1" })[AGENT_HEADER], "id-1");
    assert.ok(!(SESSION_HEADER in headers({ session: null, agent: "id-1" })));
  });

  it("passes them to the tools with every call, and null for agents without them", async () => {
    const seen: (AgentIdentity | undefined)[] = [];
    const endpoint = await startMcpEndpoint({
      port: 0,
      token: "tok",
      handle: async () => null,
      agentChrome: async (_message, _project, _account, who) => {
        seen.push(who);
        return null;
      },
      claimTabGroup: () => null,
      getSettings: () => ({}) as never,
      updateSettings: () => ({}) as never,
      log: () => {},
    });
    try {
      for (const headers of [{ [SESSION_HEADER]: "wks_1", [AGENT_HEADER]: "id-1" }, {}]) {
        await fetch(endpoint.url.replace("/mcp", "/agent-chrome/mcp"), { method: "POST", headers: { Authorization: "Bearer tok", ...headers }, body: "{}" });
      }
    } finally {
      endpoint.close();
    }
    assert.deepEqual(seen, [{ session: "wks_1", agent: "id-1" }, { session: null, agent: null }]);
  });

  it("takes the keep-open sites and shared folder from the accounts file", () => {
    assert.deepEqual(parseConfig({ accounts: [] }).keepOpen, DEFAULT_KEEP_OPEN);
    assert.equal(parseConfig({ accounts: [] }).tabsFolder, null);
    assert.deepEqual(parseConfig({ accounts: [], keepOpen: ["Console.Example.com/App"] }).keepOpen, ["console.example.com/App"]);
    for (const keepOpen of ["x", ["https://x.com"], ["x y"]]) assert.throws(() => parseConfig({ accounts: [], keepOpen }), /keepOpen/);
    assert.throws(() => parseConfig({ accounts: [], tabsFolder: "" }), /tabsFolder/);
  });
});

describe("Agent Chrome tabs across sessions, sleep and a restart (headless)", () => {
  let home: string;
  let shared: string;
  let site: ReturnType<typeof createServer>;
  let siteUrl: string;
  let nextId = 1;
  let clock = 0;
  const now = () => Date.now() + clock;
  let loads: string[] = [];
  let paseo: OpenSessions | null = null;
  let run: ReturnType<typeof startPlugin>;
  const one: AgentIdentity = { session: "s1", agent: "a1" };
  const two: AgentIdentity = { session: "s2", agent: "a2" };

  /** The parts the plugin puts together at start, as after a Paseo restart. */
  function startPlugin() {
    const accounts = new AccountsStore();
    const settings = new SettingsStore(home);
    settings.update({ restrictToOwnTabs: true });
    const logs: string[] = [];
    const log = (message: string) => void logs.push(message);
    const store = new TabStore(log);
    const browsers = new AccountBrowsers(async (dir, options) => (await import("patchright")).chromium.launchPersistentContext(dir, options), log, true, null, () => false, {
      store,
      keepOpen: () => accounts.keepOpen(),
    });
    const sessions = new Sessions(now);
    const handle = createAgentChromeHandler(new AgentChromeTools({ accounts, browsers, input: new HumanInput(null, Math.random), settings, pacing: new Pacing(Math.random, 0), sessions }));
    const keeper = new TabKeeper({ browsers, sessions, openSessions: async () => paseo, sharedFolder: () => accounts.tabsFolder(), log, now });
    return { browsers, sessions, handle, keeper, logs, store };
  }

  before(async () => {
    home = mkdtempSync(join(tmpdir(), "agent-chrome-tabs-"));
    shared = join(home, "shared");
    process.env.AGENT_CHROME_HOME = home;
    site = createServer((request, response) => {
      const path = request.url ?? "/";
      if (path !== "/favicon.ico") loads.push(path);
      const signIn = path === "/login" ? { "Set-Cookie": "signedin=yes; Path=/; HttpOnly" } : {};
      response.writeHead(200, { "Content-Type": "text/html", ...signIn });
      response.end(`<title>page ${path.split("?")[0]}</title><h1>${path}</h1><p>cookie:${request.headers.cookie ?? "none"}</p><input aria-label="Name"><button onclick="this.textContent='pressed'">Press</button>`);
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    // localhost stands in for a console: a keep-open site on the same test server.
    await writeAccounts(["localhost"]);
    run = startPlugin();
  });

  after(async () => {
    await run?.browsers.closeAll(5000);
    site?.close();
    delete process.env.AGENT_CHROME_HOME;
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  async function writeAccounts(keepOpen: string[]) {
    // The file is read again when its time changes.
    await new Promise((resolve) => setTimeout(resolve, 20));
    writeFileSync(join(home, "accounts.json"), JSON.stringify({ hosts: [hostname()], keepOpen, tabsFolder: shared, accounts: [{ name: "alpha", projects: ["P", "Q"] }] }));
  }

  async function call(who: AgentIdentity | undefined, name: string, args: Record<string, unknown> = {}, project = "P") {
    const reply = (await run.handle({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }, project, null, who)) as JsonRpcMessage;
    const result = reply.result as { content: { type: string; text?: string }[]; isError?: boolean };
    return { text: result.content.map((c) => c.text ?? `[${c.type}]`).join("\n"), isError: Boolean(result.isError) };
  }
  async function open(who: AgentIdentity | undefined, url: string, args: Record<string, unknown> = {}, project = "P") {
    const { text, isError } = await call(who, "new_page", { url, ...args }, project);
    assert.equal(isError, false, text);
    const [, how, id] = /^(Opened|Using) tab (\d+)/.exec(text)!;
    return { id: Number(id), reused: how === "Using", text };
  }
  /** Makes the tabs look unused for `ms`, without waiting. */
  function idle(ms: number, ...ids: number[]) {
    for (const t of run.browsers.list()) if (!ids.length || ids.includes(t.id)) t.lastUsed -= ms;
  }
  /** Closes the account's window the way its X button does, and returns once that's under way. */
  async function closeWindow(id: number) {
    const page = run.browsers.get(id)!.page;
    const worker = page.context().serviceWorkers().find((w) => w.url().endsWith("/sw.js"))!;
    await worker.evaluate(async () => {
      const { chrome } = globalThis as unknown as { chrome: { windows: { getAll(): Promise<{ id: number }[]>; remove(id: number): Promise<void> } } };
      for (const window of await chrome.windows.getAll()) void chrome.windows.remove(window.id);
    }, undefined).catch(() => undefined);
  }
  async function closed() {
    for (let waited = 0; waited < 15_000 && run.browsers.isOpen("alpha"); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(run.browsers.isOpen("alpha"), false, "the browser goes with its window: " + run.logs.slice(-5).join("; "));
  }
  /** Types into a field of the page the way a person does, with real key presses. */
  async function typeByHand(id: number, field: string, text: string) {
    const page = run.browsers.get(id)!.page as unknown as { locator(s: string): { first(): { click(): Promise<void> } }; keyboard: { type(text: string): Promise<void> } };
    await page.locator(field).first().click();
    await page.keyboard.type(text);
  }
  const consoleUrl = (path: string) => siteUrl.replace("127.0.0.1", "localhost") + path;
  let first: number;
  let theirs: number;

  it("loads a page the agent already has open again in the same tab, unless it asks for another", async () => {
    first = (await open(one, siteUrl + "/orders")).id;
    loads = [];
    const again = await open(one, siteUrl + "/orders");
    assert.deepEqual([again.id, again.reused], [first, true], again.text);
    assert.deepEqual(loads, ["/orders"], "loaded fresh, not left as it was");
    const extra = await open(one, siteUrl + "/orders", { newTab: true });
    assert.equal(extra.reused, false);
    assert.equal((await open(one, siteUrl + "/invoices")).reused, false, "a different page gets its own tab");
  });

  it("gives two agents asking for the same page at once a tab each", async () => {
    const [a, b] = await Promise.all([open({ session: "s1", agent: "x" }, siteUrl + "/race"), open(two, siteUrl + "/race")]);
    assert.notEqual(a.id, b.id);
  });

  it("refuses a tab another session is using, and has an agent in the same session look before acting in it", async () => {
    theirs = (await open(two, siteUrl + "/theirs")).id;
    const refused = await call(one, "take_snapshot", { pageId: theirs });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /in use by another session/);
    assert.match((await call(one, "list_pages")).text, new RegExp(`^${theirs} .*in use by another session`, "m"));
    const colleague = { session: "s2", agent: "a2b" };
    const blind = await call(colleague, "press_key", { pageId: theirs, key: "a" });
    assert.match(blind.text, /Another agent has used tab/);
    assert.equal((await call(colleague, "take_snapshot", { pageId: theirs })).isError, false);
    assert.equal((await call(colleague, "press_key", { pageId: theirs, key: "a" })).isError, false);
    assert.equal(run.browsers.get(theirs)!.session, "s2");
  });

  it("shares a keep-open site's one tab between projects, once it's free", async () => {
    const console_ = await open(one, consoleUrl("/login"));
    assert.equal((await open(two, consoleUrl("/other"), {}, "Q")).reused, false, "busy: a spare opens");
    idle(HOLD_MS);
    const shared_ = await open({ session: "s3", agent: "a3" }, consoleUrl("/apis"), {}, "Q");
    assert.equal(shared_.reused, true, shared_.text);
    assert.match(shared_.text, /it was at http:\/\/localhost/);
    const old = run.browsers.get(shared_.id)!;
    assert.deepEqual([old.owner, old.session, old.keep], ["Q", "s3", "localhost"]);
    // Running a script in a free shared tab makes the agent its user, so it isn't locked out itself.
    idle(HOLD_MS, shared_.id);
    const reader: AgentIdentity = { session: "s9", agent: "a9" };
    const read = () => call(reader, "evaluate_script", { pageId: shared_.id, function: "() => document.title" }, "Q");
    assert.equal((await read()).isError, false);
    const again = await read();
    assert.equal(again.isError, false, again.text);
    assert.match((await call(two, "take_snapshot", { pageId: shared_.id }, "Q")).text, /in use by another session/, "and nobody else takes it meanwhile");
    idle(HOLD_MS, shared_.id);
    if (shared_.id === console_.id) assert.match((await call(one, "take_snapshot", { pageId: console_.id })).text, /another project has taken it over/);
  });

  it("doesn't reuse a tab with something unsaved in it", async () => {
    const form = await open(one, siteUrl + "/form");
    await typeByHand(form.id, "input", "draft");
    assert.notEqual((await open(one, siteUrl + "/form")).id, form.id);
    assert.equal(await run.browsers.get(form.id)!.page.evaluate("document.querySelector('input').value"), "draft", "still there");
    const typed = await open(one, siteUrl + "/typed");
    const snapshot = (await call(one, "take_snapshot", { pageId: typed.id })).text;
    const uid = /textbox "Name".*?\[ref=(\w+)\]/.exec(snapshot)?.[1];
    assert.ok(uid, snapshot);
    assert.equal((await call(one, "fill", { pageId: typed.id, uid, value: "x", exact: true })).isError, false);
    assert.equal(factsOf(run.browsers.get(typed.id)!).typed, true);
  });

  it("puts idle tabs to sleep, keeping their place and ID, and wakes one when it's used", async () => {
    const context = run.browsers.get(first)!.page.context();
    idle(SLEEP_AFTER_MS);
    await run.keeper.sweep();
    const asleep = run.browsers.list().filter((t) => t.asleep);
    assert.ok(asleep.some((t) => t.id === first), run.logs.join("\n"));
    assert.ok(!asleep.some((t) => t.keep), "keep-open sites stay awake");
    const form = run.browsers.list().filter((t) => /\/(form|typed)$/.test(t.asleep?.url ?? t.page.url()));
    assert.ok(form.some((t) => !t.asleep), "so does a half-filled form");
    assert.ok(context.pages().length < run.browsers.list().length, "their pages are gone from memory");
    assert.match((await call(one, "list_pages")).text, new RegExp(`^${first} .*/orders \\(.*asleep`, "m"));

    loads = [];
    const snapshot = await call(one, "take_snapshot", { pageId: first });
    assert.equal(snapshot.isError, false, snapshot.text);
    assert.match(snapshot.text, /heading "\/orders"/);
    assert.deepEqual(loads, ["/orders"], "only the tab that was used loaded");
    const uid = /button "Press".*?\[ref=(\w+)\]/.exec(snapshot.text)![1];
    assert.equal((await call(one, "click", { pageId: first, uid })).isError, false);
    assert.match((await call(one, "take_snapshot", { pageId: first })).text, /button "pressed"/);
  });

  it("reuses a sleeping tab, loading it once", async () => {
    const sleeping = run.browsers.get(theirs)!;
    assert.ok(sleeping.asleep);
    loads = [];
    const again = await open(two, siteUrl + "/theirs");
    assert.deepEqual([again.id, again.reused], [theirs, true], again.text);
    assert.deepEqual(loads, ["/theirs"]);
  });

  it("wakes one sleeping tab for two calls at once, while another tab opens", async () => {
    idle(SLEEP_AFTER_MS, theirs);
    assert.equal(await run.browsers.sleep(run.browsers.get(theirs)!) || (await open(two, siteUrl + "/front", { newTab: true }), await run.browsers.sleep(run.browsers.get(theirs)!)), true);
    const [a, b, c] = await Promise.all([call(two, "take_snapshot", { pageId: theirs }), call(two, "take_snapshot", { pageId: theirs }), open(two, siteUrl + "/meanwhile", { newTab: true })]);
    assert.match(a.text, /heading "\/theirs"/);
    assert.match(b.text, /heading "\/theirs"/);
    assert.match(run.browsers.get(c.id)!.page.url(), /\/meanwhile$/);
  });

  it("lets another session look at an open session's idle tab, but not move it or end its handoff", async () => {
    const mine = await open(one, siteUrl + "/draft", { newTab: true });
    idle(HOLD_MS, mine.id);
    const tracked = run.browsers.get(mine.id)!;
    tracked.handoff = "a1";
    assert.equal((await call(two, "take_snapshot", { pageId: mine.id })).isError, false);
    assert.equal(tracked.handoff, "a1", "still the user's turn");
    assert.deepEqual([tracked.session, tracked.usedBy], ["s1", "a1"], "still its own session's");
    const moved = await call(two, "navigate_page", { pageId: mine.id, url: siteUrl + "/elsewhere" });
    assert.match(moved.text, /belongs to another session that's still open/);
    assert.match(tracked.page.url(), /\/draft$/);
    assert.equal((await call(one, "take_snapshot", { pageId: mine.id })).isError, false);
    assert.equal(tracked.handoff, null, "its own agent carries on");
  });

  it("leaves a tab with an agent that has no session, however new the one asking", async () => {
    const old = await open(undefined, siteUrl + "/old-agent", { newTab: true });
    assert.match((await call(two, "take_snapshot", { pageId: old.id })).text, /in use by another session/);
    const uid = /button "Press".*?\[ref=(\w+)\]/.exec((await call(undefined, "take_snapshot", { pageId: old.id })).text)![1];
    assert.equal((await call(undefined, "click", { pageId: old.id, uid })).isError, false);
    idle(HOLD_UNKNOWN_MS, old.id);
    assert.equal((await call(two, "take_snapshot", { pageId: old.id })).isError, false);
    assert.equal(run.browsers.get(old.id)!.session, null, "looking doesn't make it that session's");
  });

  it("doesn't tell another project where a shared tab had been, or let it go back there", async () => {
    idle(HOLD_MS);
    const secret = await open({ session: "s4", agent: "a4" }, consoleUrl("/projP?token=SECRET"), {}, "P");
    idle(HOLD_MS);
    const taken = await open({ session: "s5", agent: "a5" }, consoleUrl("/projQ"), {}, "Q");
    assert.deepEqual([taken.id, taken.reused], [secret.id, true]);
    assert.doesNotMatch(taken.text, /SECRET|projP/);
    await call({ session: "s5", agent: "a5" }, "navigate_page", { pageId: taken.id, type: "back", timeout: 1500 }, "Q");
    assert.match(run.browsers.get(taken.id)!.page.url(), /\/projQ$/);
  });

  it("sees what a person entered in shadow DOM, in fields a framework keeps in step, and in lists and boxes", async () => {
    const { id } = await open(one, siteUrl + "/fields", { newTab: true });
    const page = run.browsers.get(id)!.page;
    const set = (script: string) => page.evaluate(script + "; null", undefined, undefined, false);
    const body = (html: string) => set(`document.body.innerHTML = ${JSON.stringify(html)}`);
    await set("const h = document.createElement('div'); document.body.append(h); h.attachShadow({mode:'open'}).innerHTML = '<input class=inner>'");
    assert.equal(await unsaved(page), false);
    await typeByHand(id, ".inner", "x");
    assert.equal(await unsaved(page), true, "shadow DOM, still in the field");
    await body("<input id=a><button id=b>b</button>");
    await typeByHand(id, "#a", "typed");
    // What React does: the field's default follows its value, so the two never differ.
    await set("document.querySelector('#a').defaultValue = document.querySelector('#a').value; document.querySelector('#b').focus()");
    assert.equal(await unsaved(page), true, "left the field, and a framework keeps it in step");
    await set("document.querySelector('#a').value = document.querySelector('#a').defaultValue = ''");
    assert.equal(await unsaved(page), false, "sent, and the page has cleared it");
    await body("<select id=s><option>a<option>b</select><input id=c type=checkbox>");
    await typeByHand(id, "#c", "");
    assert.equal(await unsaved(page), true, "a box they ticked");
  });

  it("isn't put off by fields a page fills in by itself, so a console still gets shared", async () => {
    const filled = await open(one, consoleUrl("/filled"));
    const page = run.browsers.get(filled.id)!.page;
    await page.evaluate(
      `document.body.insertAdjacentHTML('beforeend', '<input id=q><textarea id=t></textarea><input type=radio name=theme id=r1><input type=radio name=theme id=r2><input type=checkbox id=k><select id=z><option>a<option>b</select><div contenteditable hidden>x</div>');
       q.value = 'remembered filter'; t.value = 'x'; r2.checked = true; k.checked = true; k.value = 'other'; z.selectedIndex = 1; null`,
      undefined,
      undefined,
      false,
    );
    assert.equal(await unsaved(page), false);
    idle(HOLD_MS);
    const shared_ = await open({ session: "s8", agent: "a8" }, consoleUrl("/after-filled"), {}, "Q");
    assert.equal(shared_.reused, true, shared_.text);
  });

  it("remembers typing when a page only changes its address, and forgets it when another page loads", async () => {
    const form = await open(one, siteUrl + "/steps", { newTab: true });
    const uid = /textbox "Name".*?\[ref=(\w+)\]/.exec((await call(one, "take_snapshot", { pageId: form.id })).text)![1];
    await call(one, "fill", { pageId: form.id, uid, value: "kept", exact: true });
    const tracked = run.browsers.get(form.id)!;
    await tracked.page.evaluate("history.pushState(null, '', '?step=2'); const i = document.querySelector('input'); i.defaultValue = i.value; null", undefined, undefined, false);
    await run.browsers.refresh("alpha");
    assert.equal(factsOf(tracked).typed, true);
    await tracked.page.goto(siteUrl + "/steps-done");
    await run.browsers.refresh("alpha");
    assert.equal(factsOf(tracked).typed, false);
  });

  it("loads a page again even when its address has a # in it", async () => {
    const at = siteUrl + "/hash#part";
    const tab_ = await open(one, at, { newTab: true });
    loads = [];
    assert.deepEqual([(await open(one, at)).id, loads], [tab_.id, ["/hash"]]);
  });

  it("keeps an unreachable page's address, and a keep-open site's place", async () => {
    const dead = await open(one, siteUrl + "/soon", { newTab: true });
    const tracked = run.browsers.get(dead.id)!;
    const down = "http://127.0.0.1:9/console";
    Object.assign(tracked, { webUrl: down, keep: "localhost" });
    await tracked.page.goto(down).catch(() => undefined);
    for (let waited = 0; waited < 3000 && !tracked.page.url().startsWith("chrome-error:"); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.match(tracked.page.url(), /^chrome-error:/);
    tracked.webUrl = down;
    assert.equal(urlOf(tracked), down);
    run.browsers.save();
    assert.equal(run.store.get("alpha").find((t) => t.id === dead.id)?.url, down);
    Object.assign(tracked, { keep: null });
    await tracked.page.goto(siteUrl + "/soon");
  });

  it("keeps a tab Chrome put to sleep by itself", async () => {
    const slept = await open(one, siteUrl + "/memory-saver", { newTab: true });
    await open(one, siteUrl + "/in-front", { newTab: true });
    const worker = run.browsers.get(slept.id)!.page.context().serviceWorkers().find((w) => w.url().endsWith("/sw.js"))!;
    await worker.evaluate(async (url) => {
      const { chrome } = globalThis as unknown as { chrome: { debugger: { getTargets(): Promise<{ url: string; tabId?: number }[]> }; tabs: { discard(id: number): Promise<unknown> } } };
      await chrome.tabs.discard((await chrome.debugger.getTargets()).find((t) => t.url === url)!.tabId!);
    }, siteUrl + "/memory-saver");
    for (let waited = 0; waited < 3000 && !run.browsers.get(slept.id)?.asleep; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(run.browsers.get(slept.id)?.asleep, "still listed, asleep");
    assert.match((await call(one, "take_snapshot", { pageId: slept.id })).text, /heading "\/memory-saver"/);
  });

  it("writes this PC's tabs to the shared folder, without the part of an address that can hold secrets", async () => {
    await open(one, siteUrl + "/secret?token=abc123#frag");
    paseo = new Map([["s1", "Mobile app"], ["s2", "Two"], ["s3", "Three"]]);
    await run.keeper.sweep();
    const file = join(shared, `${pcName()}.json`);
    for (let waited = 0; waited < 3000 && !(existsSync(file) && readFileSync(file, "utf8").includes("/secret")); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /abc123|frag/);
    const list = JSON.parse(text) as { host: string; tabs: { address: string; sessionTitle: string }[] };
    assert.equal(list.host, pcName());
    assert.equal(list.tabs.find((t) => t.address.endsWith("/secret"))!.sessionTitle, "Mobile app");
  });

  it("still has every session's tabs after a restart, under the same IDs and signed in, and loads one when it's used", async () => {
    const tabs = () => run.browsers.list().map((t) => `${t.id} ${t.session} ${t.asleep?.url ?? t.page.url()}`).sort();
    const beforeRestart = tabs();
    await run.browsers.closeAll(5000);
    run = startPlugin();
    assert.deepEqual(tabs(), beforeRestart, "listed before any browser is open");
    assert.equal(run.browsers.isOpen("alpha"), false);
    loads = [];
    const back = await open(one, siteUrl + "/orders");
    assert.deepEqual([back.id, back.reused], [first, true], back.text + "\n" + run.logs.join("\n"));
    const consoles = run.browsers.list().filter((t) => t.keep);
    for (let waited = 0; waited < 5000 && consoles.some((t) => t.asleep); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(consoles.length && consoles.every((t) => !t.asleep), "keep-open sites open with the browser");
    assert.deepEqual(tabs(), beforeRestart, run.logs.join("\n"));
    assert.deepEqual(loads.filter((path) => !consoles.some((t) => t.page.url().endsWith(path))), ["/orders"], "nothing else loaded");
    const snapshot = await call(two, "take_snapshot", { pageId: theirs });
    assert.match(snapshot.text, /heading "\/theirs"/, "one from before the restart opens when it's used");
    const check = await open(one, consoleUrl("/check"), { newTab: true });
    assert.match((await call(one, "take_snapshot", { pageId: check.id })).text, /signedin=yes/, "a sign-in that would only last until the browser closes survived");
  });

  it("closes a session's tabs after it's archived, and leaves everyone else's", async () => {
    await call(one, "take_snapshot", { pageId: first });
    const byHand = run.browsers.get(first)!.page.context();
    const mine = await byHand.newPage();
    await mine.goto(siteUrl + "/by-hand");
    await run.keeper.sweep();
    const others = run.browsers.list().filter((t) => t.session !== "s1").map((t) => t.id);
    const keep = run.browsers.list().filter((t) => t.keep).length;
    assert.ok(keep >= 2);
    run.sessions.archived("s1");
    paseo!.delete("s1");
    await run.keeper.sweep();
    assert.ok(run.browsers.get(first), "not at once");
    clock += CLOSE_AFTER_MS;
    await run.keeper.sweep();
    const left = run.browsers.list();
    assert.equal(left.filter((t) => t.session === "s1" && !t.keep).length, 0, run.logs.join("\n"));
    for (const id of others) assert.ok(left.some((t) => t.id === id), `tab ${id} belongs to another session or the user`);
    assert.ok(left.some((t) => t.keep), "the keep-open site still has a tab");
    assert.equal(mine.isClosed(), false, "a tab opened by hand stays");
  });

  it("doesn't close an archived session's tab the user has typed in", async () => {
    const who = { session: "s6", agent: "a6" };
    const form = await open(who, siteUrl + "/user-form", { newTab: true });
    await typeByHand(form.id, "input", "typed by hand");
    run.sessions.archived("s6");
    clock += CLOSE_AFTER_MS;
    idle(0);
    await run.keeper.sweep();
    assert.ok(run.browsers.get(form.id), "it's still open");
    assert.equal(await run.browsers.get(form.id)!.page.evaluate("document.querySelector('input').value"), "typed by hand");
  });

  it("never ends a session Paseo's list hasn't had", async () => {
    const hidden = await open({ session: "unlisted", agent: "a7" }, siteUrl + "/no-project", { newTab: true });
    for (let i = 0; i < 4; i++) await run.keeper.sweep();
    assert.equal(run.sessions.endedAt("unlisted"), null);
    assert.ok(run.browsers.get(hidden.id));
  });

  it("keeps the saved list when a sweep is under way as its window closes or Paseo stops", async () => {
    const saved = () => run.store.get("alpha").map((t) => t.id).sort();
    const last = await open(two, siteUrl + "/closing", { newTab: true });
    run.browsers.save();
    for (const wait of [0, 5, 15, 40]) {
      if (!run.browsers.isOpen("alpha")) {
        const again = await call(two, "take_snapshot", { pageId: last.id });
        assert.equal(again.isError, false, again.text);
      }
      for (let waited = 0; waited < 6000 && saved().length === 0; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
      const ids = saved();
      await closeWindow(last.id);
      await new Promise((resolve) => setTimeout(resolve, wait));
      run.browsers.save();
      await closed();
      run.browsers.save();
      assert.deepEqual(saved(), ids, `saved ${wait} ms into closing`);
      assert.ok(run.browsers.get(last.id), "and listed");
    }
  });

  it("doesn't bring a window back that's closed while keep-open sites are still opening", async () => {
    for (const wait of [0, 30, 150, 400]) {
      const tab_ = await open(two, siteUrl + "/starts-it", { newTab: true });
      await closeWindow(tab_.id);
      await closed();
      assert.ok(run.browsers.list().some((t) => t.keep && t.asleep?.stored), "there are some to open");
      run.logs.length = 0;
      assert.equal((await call(two, "take_snapshot", { pageId: tab_.id })).isError, false);
      await new Promise((resolve) => setTimeout(resolve, wait));
      await closeWindow(tab_.id);
      await closed();
      await new Promise((resolve) => setTimeout(resolve, 2500));
      assert.equal(run.browsers.isOpen("alpha"), false, `${wait} ms: stays closed`);
      assert.equal(run.logs.filter((line) => /opened alpha/.test(line)).length, 1, run.logs.join("; "));
      assert.ok(run.browsers.list().some((t) => t.keep), "and the sites are still listed");
    }
  });

  it("opens a page asked for just as the browser is closing", async () => {
    for (const wait of [0, 2, 5, 10, 30]) {
      const tab_ = await open(two, siteUrl + "/first", { newTab: true });
      await closeWindow(tab_.id);
      await new Promise((resolve) => setTimeout(resolve, wait));
      const started = Date.now();
      const next = await call(two, "new_page", { url: siteUrl + "/second", newTab: true });
      assert.equal(next.isError, false, `${wait} ms: ${next.text}`);
      assert.ok(Date.now() - started < 20_000, `${wait} ms: took ${Date.now() - started} ms`);
      const id = Number(/Opened tab (\d+)/.exec(next.text)![1]);
      assert.match((await call(two, "take_snapshot", { pageId: id })).text, /heading "\/second"/, "and it can be used");
    }
  });

  // Not short-lived sign-ins: closing the last window makes Chrome itself drop the ones made since
  // it started. Ones kept by an earlier restart survive (measured, 5 of 5 each way).
  it("keeps open sessions' tabs when its window is closed by hand", async () => {
    const last = await open(two, siteUrl + "/last", { newTab: true });
    await run.keeper.sweep();
    const listed = () => run.browsers.list().filter((t) => t.owner !== null).map((t) => t.id).sort();
    const ids = listed();
    await closeWindow(last.id);
    await closed();
    assert.deepEqual(listed(), ids);
    assert.match((await call(two, "take_snapshot", { pageId: last.id })).text, /heading "\/last"/, "opens the window again");
  });

  it("closes the browser with its last tab, and doesn't bring that tab back", async () => {
    for (const t of run.browsers.list()) {
      if (t.session) run.sessions.archived(t.session);
      else t.lastUsed -= FORGOTTEN_MS;
    }
    paseo = null;
    for (const t of run.browsers.list()) if (t.keep) t.keep = null;
    await writeAccounts([]);
    // Long enough that even typed text has been given up on.
    clock += TYPED_MS;
    await run.keeper.sweep();
    assert.deepEqual(run.browsers.list(), [], run.logs.join("\n"));
    for (let waited = 0; waited < 3000 && run.browsers.isOpen("alpha"); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(run.browsers.isOpen("alpha"), false);
    assert.deepEqual(run.browsers.list(), []);
  });
});
