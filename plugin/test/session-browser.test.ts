// The browser picked for a session holds for its running agents, and an everyday Chrome that hasn't
// let agents in says so. The last part drives a throwaway headless Chrome; the rest needs none.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { AccountsStore } from "../server/agent-chrome/accounts";
import { AccountBrowsers } from "../server/agent-chrome/browsers";
import { createAgentChromeHandler } from "../server/agent-chrome/handler";
import { HumanInput } from "../server/agent-chrome/input";
import { Pacing } from "../server/agent-chrome/pacing";
import { AgentChromeTools } from "../server/agent-chrome/tools";
import { BROWSER_KEY, type BrowserChoice, planBrowsers } from "../server/browser-choice";
import { ChromeBridge, type JsonRpcMessage } from "../server/chrome-bridge";
import { guardTreeKills } from "../server/end-process";
import { createHandler } from "../server/handler";
import type { AgentIdentity } from "../server/http-endpoint";
import { SessionPicks, withSessionBrowser } from "../server/session-browser";
import { SettingsStore } from "../server/settings";
import { TabGroupHints } from "../server/tab-groups";
import { TabOwnership } from "../server/tab-ownership";

guardTreeKills();

const who = { session: "s1", agent: "a1" };
const read = (reply: JsonRpcMessage | null) => {
  const result = reply!.result as { content: { text?: string }[]; isError?: boolean };
  return { text: result.content.map((c) => c.text ?? "").join("\n"), isError: Boolean(result.isError) };
};

describe("a session's pick", () => {
  it("is read again after a moment, and what was last known stands while Paseo can't say", async () => {
    let now = 0;
    let answer: () => Promise<{ metadata: Record<string, unknown> }> = async () => ({ metadata: { [BROWSER_KEY]: "scratch" } });
    let reads = 0;
    const picks = new SessionPicks(() => ({ ref: () => ({ refresh: () => (reads++, answer()) }) }), () => now, 50);
    assert.deepEqual(await picks.of("s1"), { kind: "scratch" });
    answer = async () => ({ metadata: { [BROWSER_KEY]: "account:work" } });
    assert.deepEqual(await picks.of("s1"), { kind: "scratch" }, "not on every call");
    assert.equal(reads, 1);
    now += 5_000;
    assert.deepEqual(await picks.of("s1"), { kind: "account", account: "work" });
    for (const broken of [() => Promise.reject(new Error("no")), () => new Promise<never>(() => {})]) {
      answer = broken;
      now += 5_000;
      assert.deepEqual(await picks.of("s1"), { kind: "account", account: "work" });
    }
    answer = async () => ({ metadata: {} });
    now += 5_000;
    assert.deepEqual(await picks.of("s1"), { kind: "project" }, "a pick taken back");
  });

  it("isn't guessed: null for agents without a session, before Paseo's API is there, or if it never answered", async () => {
    assert.equal(await new SessionPicks(() => null).of("s1"), null);
    assert.equal(await new SessionPicks(() => ({ ref: () => ({ refresh: () => Promise.reject(new Error("no")) }) })).of("s1"), null);
    assert.equal(await new SessionPicks(() => assert.fail()).of(null), null);
  });
});

describe("a running agent and its session's pick", () => {
  const account = (name: string) => ({ name, color: "#112233", projects: [] });
  function setup(pick: { value: BrowserChoice | null }) {
    const given: (string | null | undefined)[] = [];
    const recorded: string[] = [];
    const handle = withSessionBrowser(
      async (message, _project, only) => (given.push(only), { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: `on ${only}` }] } }),
      {
        picks: { of: async (session) => (session ? pick.value : null) },
        plan: (choice) => planBrowsers(choice, { projectAccounts: [account("mine")], knownAccounts: [account("mine"), account("work")], agentChromeAvailable: true, everydayEnabled: false, log: () => {} }),
        record: (session, value) => void recorded.push(`${session} ${value}`),
      },
    );
    const call = async (created: string | null, as: AgentIdentity = who) => read(await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_accounts" } }, "P", created, as));
    return { call, given, recorded };
  }

  it("started on scratch, moves to the account picked later, is told once, and the folder tree sees it", async () => {
    const pick: { value: BrowserChoice | null } = { value: { kind: "scratch" } };
    const { call, given, recorded } = setup(pick);
    assert.equal((await call("scratch")).text, "on scratch", "nothing to tell");
    pick.value = { kind: "account", account: "work" };
    assert.match((await call("scratch")).text, /^on work\nThe user has changed this session's browser\. It now uses only the work account/);
    assert.equal((await call("scratch")).text, "on work", "told once");
    pick.value = { kind: "project" };
    assert.match((await call("scratch")).text, /project's own Agent Chrome accounts again: mine/);
    assert.deepEqual(given, ["scratch", "work", "work", null]);
    assert.deepEqual(recorded, ["s1 account:work", "s1 project:mine"]);
  });

  it("started on the project's default, is kept to an account or scratch picked later", async () => {
    const pick: { value: BrowserChoice | null } = { value: { kind: "scratch" } };
    const { call } = setup(pick);
    assert.match((await call(null)).text, /^on scratch\n.*only the scratch profile, which has no logins/);
  });

  it("is refused Agent Chrome once the session is set to the everyday Chrome", async () => {
    const { call, given } = setup({ value: { kind: "everyday" } });
    const { text, isError } = await call(null);
    assert.equal(isError, true);
    assert.match(text, /set this session to their everyday Chrome/);
    assert.deepEqual(given, []);
  });

  it("stays on what it was created with if there's no telling", async () => {
    const { call, given } = setup({ value: null });
    await call("work");
    const other = setup({ value: { kind: "scratch" } });
    await other.call("work", { session: null, agent: null });
    assert.deepEqual([...given, ...other.given], ["work", "work"]);
  });
});

describe("the everyday Chrome", () => {
  const home = mkdtempSync(join(tmpdir(), "session-browser-"));
  after(() => rmSync(home, { recursive: true, force: true }));
  function setup(on: boolean, picked: boolean | null, notConnected?: string) {
    const settings = new SettingsStore(mkdtempSync(join(home, "s-")));
    settings.update({ newProjectsEnabled: on, restrictToOwnTabs: false });
    settings.remember("P");
    let calls = 0;
    const bridge = {
      handle: async (message: JsonRpcMessage): Promise<JsonRpcMessage> => (calls++, { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "pages" }], structuredContent: { pages: [] } } }),
      notConnected: async () => notConnected ?? null,
    };
    const handle = createHandler({ bridge, settings, ownership: new TabOwnership(), tabGroups: new TabGroupHints(), picked: async () => picked });
    return { list: async () => read(await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_pages", arguments: {} } }, "P", null, who)), calls: () => calls };
  }

  it("follows the session's pick before the project's switch", async () => {
    assert.match((await setup(false, null).list()).text, /switched off for the "P" project/);
    assert.equal((await setup(false, true).list()).isError, false, "picked for the session, though off for the project");
    assert.match((await setup(true, false).list()).text, /set this session to Agent Chrome/);
    assert.equal((await setup(true, null).list()).isError, false);
  });

  it("isn't asked for anything while it hasn't let agents in, and the agent hears why", async () => {
    const { list, calls } = setup(true, null, "click Allow");
    assert.deepEqual(await list(), { text: "click Allow", isError: true });
    assert.equal(calls(), 0);
  });

  it("that's waiting for the user's Allow says so before the agent gives up, and works once it's clicked", async () => {
    // Stands in for Chrome DevTools MCP: its tools hang until the file appears, as they do until Allow.
    const allowed = join(home, "allowed");
    const server = join(home, "server.mjs");
    writeFileSync(
      server,
      `import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") return send(id, { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "x", version: "1" } });
  if (method === "tools/list") return send(id, { tools: [{ name: "list_pages" }] });
  const timer = setInterval(() => existsSync(process.argv[2]) && (clearInterval(timer), send(id, { content: [{ type: "text", text: "pages" }] })), 20);
});
`,
    );
    const bridge = new ChromeBridge({ command: process.execPath, args: [server, allowed], log: () => {} });
    try {
      const why = await bridge.notConnected(300);
      assert.match(why!, /Allow remote debugging\?/);
      assert.match(why!, /Don't restart anything/);
      writeFileSync(allowed, "");
      assert.equal(await bridge.notConnected(5_000), null, "a click on the same dialog is enough while the first try is still waiting");
    } finally {
      bridge.stop();
    }
  });
});

describe("a pick changed mid-session, in Agent Chrome (headless)", () => {
  let home: string;
  let browsers: AccountBrowsers;
  let handle: ReturnType<typeof withSessionBrowser>;
  let picked = "scratch";

  before(() => {
    home = mkdtempSync(join(tmpdir(), "session-browser-ac-"));
    process.env.AGENT_CHROME_HOME = home;
    writeFileSync(join(home, "accounts.json"), JSON.stringify({ hosts: [hostname()], accounts: [{ name: "work", projects: ["Other"] }] }));
    const accounts = new AccountsStore();
    const settings = new SettingsStore(home);
    browsers = new AccountBrowsers(async (dir, options) => (await import("patchright")).chromium.launchPersistentContext(dir, options), () => {}, true);
    const tools = createAgentChromeHandler(new AgentChromeTools({ accounts, browsers, input: new HumanInput(null, Math.random), settings, pacing: new Pacing(Math.random, 0) }));
    let now = 0;
    handle = withSessionBrowser(tools, {
      picks: new SessionPicks(() => ({ ref: () => ({ refresh: async () => ({ metadata: { [BROWSER_KEY]: picked } }) }) }), () => (now += 10_000)),
      plan: (choice, project) => planBrowsers(choice, { projectAccounts: accounts.forProject(project), knownAccounts: accounts.all(), agentChromeAvailable: true, everydayEnabled: false, log: () => {} }),
      record: () => {},
    });
  });
  after(async () => {
    await browsers?.closeAll(5000);
    delete process.env.AGENT_CHROME_HOME;
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  // The agent was created on scratch, and its own settings never change.
  const call = async (name: string, args: Record<string, unknown> = {}) => read(await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, "P", "scratch", who));
  const page = (title: string) => `data:text/html,<title>${title}</title>`;

  it("opens its next page in the new account, and the old account's tabs are out of reach", async () => {
    const first = await call("new_page", { url: page("one") });
    assert.match(first.text, /in scratch/);
    const old = Number(/tab (\d+)/.exec(first.text)![1]);
    const refused = await call("new_page", { url: page("two"), account: "work" });
    assert.match(refused.text, /can't use an account called "work"/, "before the pick is changed");
    picked = "account:work";
    const next = await call("new_page", { url: page("two") });
    assert.equal(next.isError, false, next.text);
    assert.match(next.text, /in work/);
    assert.match(next.text, /It now uses only the work account/);
    assert.equal((await call("take_snapshot", { pageId: old })).isError, true);
  });
});
