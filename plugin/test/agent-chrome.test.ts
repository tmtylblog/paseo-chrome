// Agent Chrome: account rules, input plans and window handling, then the tools against a throwaway
// headless Google Chrome driven by Patchright (never an account profile). Run with `npm test`.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { AGENT_CHROME_SERVER_NAME, RISKY_TOOLS, withAgentChrome } from "../server/agent-config";
import { AccountsStore, parseAccounts, parseConfig, projectMatches, SCRATCH } from "../server/agent-chrome/accounts";
import { AccountBrowsers, isBlank } from "../server/agent-chrome/browsers";
import { createAgentChromeHandler } from "../server/agent-chrome/handler";
import { movePlan, typePlan, wheelPlan } from "../server/agent-chrome/humanize";
import { HumanInput } from "../server/agent-chrome/input";
import { launchOptions, PLAYWRIGHT_DISABLED_FEATURES, windowTitle } from "../server/agent-chrome/launch";
import { loadPatchright, pluginDirectory } from "../server/agent-chrome/load-patchright";
import { MERGED_PREFIX, withMergedAgentChrome } from "../server/agent-chrome/merged";
import { Pacing } from "../server/agent-chrome/pacing";
import { AGENT_CHROME_TOOL_NAMES, AGENT_CHROME_TOOLS, AgentChromeTools } from "../server/agent-chrome/tools";
import { PowerShellWindows, quietWindow, readyWindow, type WindowControl, type WindowInfo } from "../server/agent-chrome/windows";
import type { JsonRpcMessage } from "../server/chrome-bridge";
import { ACCOUNT_HEADER, AGENT_CHROME_PATH, PROJECT_HEADER, SEPARATE_AGENT_CHROME_HEADER, startMcpEndpoint } from "../server/http-endpoint";
import { SettingsStore } from "../server/settings";
import { guardTreeKills } from "../server/end-process";

guardTreeKills();

/** A seeded random source, so plan tests don't flake. */
function seeded(seed = 42) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("Agent Chrome accounts", () => {
  function withHome(fn: (home: string) => void) {
    const home = mkdtempSync(join(tmpdir(), "agent-chrome-accounts-"));
    const previous = process.env.AGENT_CHROME_HOME;
    process.env.AGENT_CHROME_HOME = home;
    try {
      fn(home);
    } finally {
      if (previous === undefined) delete process.env.AGENT_CHROME_HOME;
      else process.env.AGENT_CHROME_HOME = previous;
      rmSync(home, { recursive: true, force: true });
    }
  }
  const write = (store: AccountsStore, config: unknown) => {
    writeFileSync(store.file, typeof config === "string" ? config : JSON.stringify(config));
    utimesSync(store.file, new Date(), new Date(Date.now() + Math.random() * 100000));
  };

  it("are off without the local accounts file, which the plugin never writes", () =>
    withHome((home) => {
      const store = new AccountsStore(() => {}, "PC-A");
      assert.deepEqual(store.forProject("Anything"), []);
      assert.match(store.unavailable() ?? "", /no accounts file/);
      assert.equal(store.file, join(home, "accounts.json"));
    }));

  it("are off, saying where Agent Chrome runs, on any PC its hosts list leaves out", () =>
    withHome(() => {
      const store = new AccountsStore(() => {}, "LAPTOP");
      write(store, { hosts: ["AGENT-PC", "OTHER-PC"], accounts: [{ name: "a", projects: ["*"] }] });
      assert.deepEqual(store.forProject("Anything"), [], "not even scratch");
      assert.match(store.unavailable() ?? "", /runs on AGENT-PC, OTHER-PC, not on this PC \(LAPTOP\)/);
      write(store, { host: "AGENT-PC", accounts: [] });
      assert.match(store.unavailable() ?? "", /runs on AGENT-PC, not on this PC/, "the older single host still works");
    }));

  it("run on every PC in the hosts list, or every PC with the file when there's no list", () =>
    withHome(() => {
      for (const pc of ["AGENT-PC", "other-pc"]) {
        const store = new AccountsStore(() => {}, pc);
        write(store, { hosts: ["AGENT-PC", "OTHER-PC"], accounts: [{ name: "a", projects: ["*"] }] });
        assert.equal(store.unavailable(), null, pc);
      }
      const anywhere = new AccountsStore(() => {}, "ANY-PC");
      write(anywhere, { accounts: [{ name: "a", projects: ["*"] }] });
      assert.equal(anywhere.unavailable(), null);
      // The plugin as installed before hosts lists existed needs "host"; a shared list carries both.
      assert.deepEqual(parseConfig({ host: "OLD", hosts: ["A", "B"], accounts: [] }).hosts, ["A", "B"], "hosts wins over host");
    }));

  it("give each project the accounts that list it, scratch to the rest, and pick up edits without a restart", () =>
    withHome(() => {
      const store = new AccountsStore(() => {}, "agent-pc");
      write(store, { hosts: ["AGENT-PC"], accounts: [{ name: "one", projects: ["Work App", "Work App *"] }, { name: "two", projects: ["Work App"] }] });
      assert.equal(store.unavailable(), null);
      assert.deepEqual(store.forProject("Work App").map((a) => a.name), ["one", "two"]);
      assert.deepEqual(store.forProject("work app 2").map((a) => a.name), ["one"]);
      assert.deepEqual(store.forProject("Other"), [SCRATCH], "projects no list names get the login-less scratch profile");
      assert.deepEqual(store.all().map((a) => a.name), ["one", "two"], "scratch isn't one of the accounts");
      // Older files still say maxTabsPerSite; there's no tab limit any more, so it's ignored.
      write(store, { hosts: ["AGENT-PC"], maxTabsPerSite: 5, accounts: [{ name: "only", projects: ["Other"] }] });
      assert.deepEqual(store.forProject("Other").map((a) => a.name), ["only"]);
      assert.equal(store.problem(), null);
    }));

  it("give a session the user set to one account just that account, scratch for scratch, and none once the account is gone", () =>
    withHome(() => {
      const store = new AccountsStore(() => {}, "agent-pc");
      write(store, { hosts: ["AGENT-PC"], accounts: [{ name: "one", projects: ["Work App"] }, { name: "two", projects: ["Other"] }] });
      assert.deepEqual(store.forSession("Work App").map((a) => a.name), ["one"], "no choice: the project's accounts");
      assert.deepEqual(store.forSession("Work App", "two").map((a) => a.name), ["two"], "even an account that doesn't list the project");
      assert.deepEqual(store.forSession("Work App", "scratch"), [SCRATCH]);
      assert.deepEqual(store.forSession("Work App", "gone"), []);
      write(store, { hosts: ["ANOTHER-PC"], accounts: [{ name: "two", projects: ["Other"] }] });
      assert.deepEqual(store.forSession("Work App", "two"), [], "nothing where Agent Chrome is off");
    }));

  it("give every project only the scratch profile, with a reason, when the file is broken", () =>
    withHome(() => {
      const store = new AccountsStore(() => {}, "AGENT-PC");
      write(store, "{ not json");
      assert.deepEqual(store.forProject("Work App"), [SCRATCH], "never the accounts");
      assert.equal(store.unavailable(), null);
      assert.match(store.problem() ?? "", /can't be used/);
    }));

  it("match project names with * wildcards, ignoring case", () => {
    assert.equal(projectMatches("Work App 6", ["WORK APP *"]), true);
    assert.equal(projectMatches("anything", ["*"]), true);
    assert.equal(projectMatches("a.b", ["a*b"]), true);
    assert.equal(projectMatches("axb", ["a.b"]), false, "dots are literal");
    assert.equal(projectMatches("WorkApp", ["Work App *"]), false, "a pattern doesn't match more than it says");
  });

  it("refuse bad hosts, unsafe names, duplicates, bad colours and sites, and an account called scratch", () => {
    assert.equal(parseConfig({ accounts: [] }).hosts, null);
    assert.throws(() => parseConfig({ hosts: [], accounts: [] }), /hosts/);
    assert.throws(() => parseConfig({ hosts: "X", accounts: [] }), /hosts/);
    assert.throws(() => parseConfig({ host: "", accounts: [] }), /host/);
    assert.doesNotThrow(() => parseConfig({ hosts: ["X"], maxTabsPerSite: 0, accounts: [] }), "the old tab limit is ignored");
    assert.throws(() => parseAccounts([{ name: "scratch" }]), /login-less/);
    assert.throws(() => parseAccounts([{ name: "a", sites: ["https://x.com/"] }]), /host names/);
    assert.deepEqual(parseAccounts([{ name: "a", sites: ["App.Example.com"] }])[0].sites, ["app.example.com"]);
    assert.throws(() => parseAccounts([{ name: "../evil" }]), /lowercase/);
    assert.throws(() => parseAccounts([{ name: "a" }, { name: "a" }]), /twice/);
    assert.throws(() => parseAccounts([{ name: "a", color: "red" }]), /color/);
    assert.deepEqual(parseAccounts([{ name: "a" }])[0].projects, [], "no list means no projects");
  });

  it("ship only a placeholder example in the repo", () => {
    const example = JSON.parse(readFileSync(join(__dirname, "..", "agent-chrome.accounts.example.json"), "utf8"));
    const config = parseConfig(example);
    assert.deepEqual(config.hosts, ["MY-AGENT-PC", "MY-OTHER-PC"]);
    assert.deepEqual(config.accounts.map((a) => a.name), ["work-alice", "work-bob", "personal"]);
  });
});

describe("the plugin bundle", () => {
  // Paseo's plugin compiler follows every import, type-only ones too, into a package's .d.ts files.
  // Patchright's declarations reference Electron, which a plugin can't resolve, so naming it in any
  // import from plugin source stops the whole plugin loading (both modes).
  it("never imports patchright by name from plugin source", () => {
    const pluginRoot = join(__dirname, "..");
    const sources = [join(pluginRoot, "index.server.ts"), ...readdirSync(join(pluginRoot, "server"), { recursive: true })
      .map(String)
      .filter((file) => /\.tsx?$/.test(file))
      .map((file) => join(pluginRoot, "server", file))];
    const offenders = sources.filter((file) =>
      /(from\s+|import\s*\(\s*|require\s*\(\s*)["']patchright(-core)?(\/[^"']*)?["']/.test(readFileSync(file, "utf8")),
    );
    assert.deepEqual(offenders, []);
  });

  it("finds the plugin folder from Paseo's config to load patchright at runtime", () => {
    const home = mkdtempSync(join(tmpdir(), "paseo-home-"));
    const previous = process.env.AGENT_CHROME_PLUGIN_DIR;
    delete process.env.AGENT_CHROME_PLUGIN_DIR;
    try {
      const pluginRoot = join(__dirname, "..");
      writeFileSync(join(home, "config.json"), JSON.stringify({ plugins: { "real-chrome": { source: "directory", path: pluginRoot } } }));
      assert.equal(pluginDirectory(home), pluginRoot);
      assert.equal(typeof loadPatchright(home).launchPersistentContext, "function");
      writeFileSync(join(home, "config.json"), JSON.stringify({ plugins: {} }));
      assert.throws(() => loadPatchright(home), /can't find this plugin's folder/);
    } finally {
      if (previous !== undefined) process.env.AGENT_CHROME_PLUGIN_DIR = previous;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("Agent Chrome launch settings", () => {
  it("are the ones the spike measured: real Chrome, sandbox on, no focus emulation, no faked colour scheme", () => {
    const options = launchOptions({ name: "x", color: "#000000", projects: [] });
    assert.equal(options.channel, "chrome");
    assert.equal(options.headless, false);
    assert.equal(options.viewport, null);
    assert.equal(options.chromiumSandbox, true);
    assert.equal(options.colorScheme, null);
    assert.equal(options.focusControl, true);
    assert.ok(!options.args.includes("--test-type"), "--test-type drops Chrome's Google voices, which gives it away");
    assert.ok(options.args.includes(`--window-name=${windowTitle("x")}`));
    assert.ok(!options.ignoreDefaultArgs.includes("--disable-sync"), "Chrome sync stays off");
    assert.ok(options.ignoreDefaultArgs.includes("--disable-field-trial-config"));
  });

  it("leave third-party storage partitioned, like everyday Chrome", () => {
    const options = launchOptions({ name: "x", color: "#000000", projects: [] });
    assert.ok(options.ignoreDefaultArgs.includes(`--disable-features=${PLAYWRIGHT_DISABLED_FEATURES.join(",")}`));
    const ours = options.args.find((arg) => arg.startsWith("--disable-features="))!;
    assert.ok(!ours.includes("ThirdPartyStoragePartitioning"));
    assert.equal(ours, `--disable-features=${PLAYWRIGHT_DISABLED_FEATURES.filter((f) => f !== "ThirdPartyStoragePartitioning").join(",")}`);
  });

  it("drop exactly the --disable-features list the installed Patchright passes", () => {
    // ignoreDefaultArgs only drops an exact match, so a Patchright update that changes its list
    // must fail here rather than silently turn partitioning off again.
    const bundle = readFileSync(join(__dirname, "..", "node_modules", "patchright-core", "lib", "coreBundle.js"), "utf8");
    const block = /disabledFeatures = \[([\s\S]*?)\]\.filter\(\(feature\) => feature && feature !== "MediaRouter"\)/.exec(bundle);
    assert.ok(block, "Patchright's disabledFeatures list wasn't found");
    const installed = [...block[1].replace(/\/\/.*$/gm, "").matchAll(/"([^"]+)"/g)].map((m) => m[1]).filter((f) => f !== "MediaRouter");
    assert.deepEqual(installed, PLAYWRIGHT_DISABLED_FEATURES);
  });
});

describe("human input plans", () => {
  it("move along a path that ends exactly on the target, in whole pixels, at a mouse's report rate", () => {
    for (let seed = 1; seed < 30; seed++) {
      const plan = movePlan({ x: 100, y: 500 }, { x: 900, y: 140 }, { random: seeded(seed) });
      const last = plan[plan.length - 1];
      assert.deepEqual({ x: last.x, y: last.y }, { x: 900, y: 140 });
      assert.ok(plan.every((p) => Number.isInteger(p.x) && Number.isInteger(p.y)));
      for (let i = 1; i < plan.length; i++) {
        assert.ok(plan[i].at > plan[i - 1].at, "time only moves forward");
        assert.ok(plan[i].x !== plan[i - 1].x || plan[i].y !== plan[i - 1].y, "no zero-length moves");
      }
      assert.ok(last.at > 120 && last.at < 3000, `took ${last.at} ms`);
    }
  });

  it("type with Shift for capitals and every key released", () => {
    const plan = typePlan("Hi there, OK?", { random: seeded() });
    const downs = plan.filter((s) => s.down).map((s) => s.key);
    const ups = plan.filter((s) => !s.down).map((s) => s.key);
    assert.deepEqual([...downs].sort(), [...ups].sort());
    assert.equal(downs.filter((k) => k === "Shift").length, 4, "H, O, K and ? need Shift");
    assert.deepEqual(downs.filter((k) => k !== "Shift").join(""), "Hi there, OK?");
    for (let i = 1; i < plan.length; i++) assert.ok(plan[i].at >= plan[i - 1].at);
    const holds = plan.filter((s) => s.down && s.key !== "Shift").map((s) => plan.find((u) => !u.down && u.key === s.key && u.at > s.at)!.at - s.at);
    assert.ok(holds.every((h) => h >= 35 && h <= 220), "keys are held like a person's");
  });

  it("make the odd typo and put it right, so the text that lands is exact", () => {
    const text = "the quick brown fox jumps over the lazy dog and runs into the forest near the river bank";
    let sawTypo = false;
    for (let seed = 1; seed < 40; seed++) {
      const plan = typePlan(text, { typos: true, random: seeded(seed) });
      // Replay the key presses as an editor would.
      let typed = "";
      for (const step of plan.filter((s) => s.down && s.key !== "Shift")) {
        if (step.key === "Backspace") {
          typed = typed.slice(0, -1);
          sawTypo = true;
        } else typed += step.key === "Enter" ? "\n" : step.key;
      }
      assert.equal(typed, text);
    }
    assert.ok(sawTypo, "typos happen now and then");
    assert.ok(!typePlan(text, { random: seeded() }).some((s) => s.key === "Backspace"), "no typos unless asked");
  });

  it("take human time to reach a target, slower for small and far ones", () => {
    const median = (d: number, w: number) => {
      const times = Array.from({ length: 101 }, (_, i) => movePlan({ x: 0, y: 0 }, { x: d, y: 0 }, { targetSize: w, random: seeded(i + 1) })).map((p) => p[p.length - 1].at);
      return times.sort((a, b) => a - b)[50];
    };
    const far = median(630, 20);
    assert.ok(far > 750 && far < 1300, `630 px to a 20 px target took ${far} ms`);
    assert.ok(median(120, 60) < far, "nearer, bigger targets are quicker");
  });

  it("scroll in wheel notches, down as negative deltas", () => {
    assert.equal(wheelPlan(1200, seeded()).length, 12);
    assert.ok(wheelPlan(1200, seeded()).every((s) => s.delta === -120));
    assert.ok(wheelPlan(-300, seeded()).every((s) => s.delta === 120));
  });
});

describe("Agent Chrome windows", () => {
  function fakeWindows(state: Partial<WindowInfo> | null, restores = true) {
    const calls: string[] = [];
    let info: WindowInfo | null = state ? { hwnd: 7, minimized: false, dpi: 96, origin: [10, 90], ...state } : null;
    const control: WindowControl = {
      async find() {
        calls.push("find");
        return info && { ...info };
      },
      async info() {
        calls.push("info");
        return info && { ...info };
      },
      async pidOf() {
        return 1;
      },
      async windowsOf() {
        return [];
      },
      async foreground() {
        return { hwnd: 1, pid: 1, tick: 0 };
      },
      async settle() {
        calls.push("settle");
        return { tookForeground: false, gaveBack: false };
      },
      async restore(_hwnd, quiet) {
        calls.push(quiet ? "restore quietly" : "restore");
        if (restores && info) info = { ...info, minimized: false };
        return { minimized: info?.minimized ?? true };
      },
      async activate() {
        calls.push("activate");
      },
      async present() {
        calls.push("present");
        return { title: "", foreground: true, restored: false, maximized: false };
      },
      async post() {
        calls.push("post");
      },
      async keys() {
        calls.push("keys");
      },
      stop() {},
    };
    return { control, calls };
  }

  it("are restored when minimised before anything is done in them", async () => {
    const { control, calls } = fakeWindows({ minimized: true });
    const info = await readyWindow(control, "Agent Chrome - x");
    assert.equal(info.minimized, false);
    assert.deepEqual(calls, ["find", "restore", "find", "activate"]);
  });

  it("refuse input when a minimised window won't restore", async () => {
    const { control, calls } = fakeWindows({ minimized: true }, false);
    await assert.rejects(readyWindow(control, "Agent Chrome - x"), /minimised and wouldn't restore/);
    assert.ok(!calls.includes("activate"));
  });

  it("say so when the window has been closed", async () => {
    const { control } = fakeWindows(null);
    await assert.rejects(readyWindow(control, "Agent Chrome - x"), /isn't open/);
  });

  it("with focus never, are restored without activating them, and never brought forward", async () => {
    const { control, calls } = fakeWindows({ minimized: true });
    const info = await quietWindow(control, 7);
    assert.equal(info?.minimized, false);
    assert.deepEqual(calls, ["info", "restore quietly", "info"]);
    assert.equal(await quietWindow(fakeWindows(null).control, 7), null, "a closed window is null, not an error");
    await assert.rejects(quietWindow(fakeWindows({ minimized: true }, false).control, 7), /wouldn't restore/);
  });

  it("are found by the real Windows helper", { skip: process.platform !== "win32" }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-chrome-helper-"));
    const windows = new PowerShellWindows(dir);
    try {
      assert.equal(await windows.find("Agent Chrome - no such window " + Date.now()), null);
    } finally {
      windows.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("agents made before Agent Chrome existed", () => {
  // They only have the chrome server at /mcp, so Agent Chrome's tools are added there.
  const chromeTools = [{ name: "list_pages" }, { name: "new_page" }];
  const calls: { name: string; project: string | null }[] = [];
  const chrome = async (message: JsonRpcMessage, project: string | null): Promise<JsonRpcMessage> => {
    if (message.method === "tools/list") return { jsonrpc: "2.0", id: message.id, result: { tools: chromeTools } };
    calls.push({ name: `chrome:${String(message.params?.name)}`, project });
    return { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "chrome" }] } };
  };
  const agentChrome = async (message: JsonRpcMessage, project: string | null): Promise<JsonRpcMessage> => {
    calls.push({ name: `agent:${String(message.params?.name)}`, project });
    return { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "agent" }] } };
  };
  const merged = withMergedAgentChrome(chrome, agentChrome, (project) => project === "Listed");
  const list = async (project: string | null) =>
    ((await merged({ jsonrpc: "2.0", id: 1, method: "tools/list" }, project))!.result as { tools: { name: string }[] }).tools.map((t) => t.name);
  const call = (name: string, project: string | null) => merged({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: {} } }, project);

  it("see Agent Chrome's tools on /mcp, prefixed, in a project an account lists", async () => {
    const names = await list("Listed");
    assert.deepEqual(names.slice(0, 2), ["list_pages", "new_page"]);
    assert.deepEqual(names.slice(2), AGENT_CHROME_TOOL_NAMES.map((name) => MERGED_PREFIX + name));
  });

  it("see only the chrome tools anywhere Agent Chrome isn't available (another project, or a PC without it)", async () => {
    assert.deepEqual(await list("Other"), ["list_pages", "new_page"]);
    assert.deepEqual(await list(null), ["list_pages", "new_page"]);
    const refused = await call(MERGED_PREFIX + "list_accounts", "Other");
    assert.equal((refused!.result as { isError?: boolean }).isError, true);
  });

  it("have prefixed calls go to Agent Chrome without the prefix, and everything else to chrome", async () => {
    calls.length = 0;
    await call(MERGED_PREFIX + "list_accounts", "Listed");
    await call("list_pages", "Listed");
    assert.deepEqual(calls, [
      { name: "agent:list_accounts", project: "Listed" },
      { name: "chrome:list_pages", project: "Listed" },
    ]);
  });

  it("aren't new agents: those tell /mcp they have their own agent_chrome server", () => {
    const base = {
      provider: "claude",
      cwd: "C:\\x",
      mcpServers: { chrome: { type: "http", url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer t" } } },
    } as unknown as Parameters<typeof withAgentChrome>[0];
    const config = withAgentChrome(base, { url: "u", token: "t", project: "P", accounts: ["a"], toolNames: [], preapprove: false, askBeforeRiskyTools: false });
    const headers = (config.mcpServers?.chrome as { headers: Record<string, string> }).headers;
    assert.equal(headers[SEPARATE_AGENT_CHROME_HEADER], "separate");
    assert.equal(headers.Authorization, "Bearer t");
  });
});

describe("agents in projects an account lists", () => {
  const base = { provider: "claude", cwd: "C:\\x", systemPrompt: "Be helpful." } as unknown as Parameters<typeof withAgentChrome>[0];
  const options = { url: "http://127.0.0.1:1/agent-chrome/mcp", token: "t", project: "Work App 3", accounts: ["work-alice", "work-bob"], toolNames: AGENT_CHROME_TOOL_NAMES };

  it("get the agent_chrome server, guidance naming their accounts, and preapproved tools", () => {
    const config = withAgentChrome(base, { ...options, preapprove: true, askBeforeRiskyTools: true });
    const server = config.mcpServers?.[AGENT_CHROME_SERVER_NAME] as { url: string; headers: Record<string, string> };
    assert.equal(server.url, options.url);
    assert.equal(server.headers[PROJECT_HEADER], encodeURIComponent("Work App 3"));
    assert.match(String(config.systemPrompt), /Be helpful\.[\s\S]*work-alice, work-bob/);
    assert.match(String(config.systemPrompt), /Never type a password/);
    assert.match(String(config.systemPrompt), /never use a CAPTCHA-solving service/);
    const preapproved = config.toolPolicy?.preapproved?.map((p) => (p as { tool: string }).tool) ?? [];
    assert.ok(preapproved.includes("click"));
    for (const risky of RISKY_TOOLS) assert.ok(!preapproved.includes(risky), `${risky} asks first`);
  });

  it("get scripts and uploads preapproved too when the user doesn't want to be asked", () => {
    const config = withAgentChrome(base, { ...options, preapprove: true, askBeforeRiskyTools: false });
    const preapproved = config.toolPolicy?.preapproved?.map((p) => (p as { tool: string }).tool) ?? [];
    for (const risky of RISKY_TOOLS) assert.ok(preapproved.includes(risky));
  });
});

describe("Agent Chrome tools (headless)", () => {
  let home: string;
  let browsers: AccountBrowsers;
  let settings: SettingsStore;
  let accounts: AccountsStore;
  let handle: ReturnType<typeof createAgentChromeHandler>;
  let site: ReturnType<typeof createServer>;
  let siteUrl: string;
  let nextId = 1;

  before(async () => {
    home = mkdtempSync(join(tmpdir(), "agent-chrome-tools-"));
    process.env.AGENT_CHROME_HOME = home;
    accounts = new AccountsStore();
    writeAccounts();
    settings = new SettingsStore(home);
    settings.update({ restrictToOwnTabs: true });
    const { chromium } = await import("patchright");
    browsers = new AccountBrowsers((dir, options) => chromium.launchPersistentContext(dir, options), () => {}, true);
    // Pacing at scale 0: the waits are worked out but not waited for.
    handle = createAgentChromeHandler(new AgentChromeTools({ accounts, browsers, input: new HumanInput(null, seeded()), settings, pacing: new Pacing(seeded(), 0) }));
    site = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://x");
      response.writeHead(200, { "Content-Type": "text/html", ...(url.pathname === "/set" ? { "Set-Cookie": `who=${url.searchParams.get("who")}; Path=/` } : {}) });
      const pages: Record<string, string> = {
        "/form": `<title>form</title><button onclick="this.textContent='clicked'">Press</button><input aria-label="Name"><select aria-label="Pick"><option>one</option><option>two</option></select>`,
        "/alert": `<title>alert</title><button onclick="alert('hello')">Alert</button>`,
        "/opener": `<title>opener</title><a href="/popup-target" target="_blank">Open popup</a>`,
        "/login": `<title>login</title><input aria-label="Email" autocomplete="username"><input aria-label="Password" type="password"><textarea aria-label="Notes"></textarea>`,
        "/turnstile": `<title>Just a moment...</title><p>Checking your browser</p><button>Continue</button>`,
        "/alert-on-load": `<title>alert on load</title><script>alert("loaded")</script>`,
        "/cookie": `<title>cookie</title><p id="c"></p><script>document.getElementById("c").textContent = "cookie:" + document.cookie</script>`,
      };
      response.end(pages[url.pathname] ?? `<title>home</title>home`);
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  });

  after(async () => {
    await browsers?.closeAll();
    site?.close();
    rmSync(home, { recursive: true, force: true });
  });

  function writeAccounts() {
    writeFileSync(
      join(home, "accounts.json"),
      JSON.stringify({
        host: hostname(),
        accounts: [
          { name: "alpha", projects: ["Project A", "Project B"] },
          { name: "beta", projects: ["Project A"] },
        ],
      }),
    );
    utimesSync(join(home, "accounts.json"), new Date(), new Date(Date.now() + Math.random() * 100000));
  }

  /** `only`: the one account the user picked for the agent's session, as the account header carries it. */
  async function call(project: string, name: string, args: Record<string, unknown> = {}, only: string | null = null) {
    const reply = (await handle({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }, project, only)) as JsonRpcMessage;
    const result = reply.result as { content: { type: string; text?: string }[]; isError?: boolean };
    return { text: result.content.map((c) => c.text ?? `[${c.type}]`).join("\n"), isError: Boolean(result.isError), content: result.content };
  }

  async function open(project: string, path: string, account: string): Promise<number> {
    const { text, isError } = await call(project, "new_page", { url: siteUrl + path, account });
    assert.equal(isError, false, text);
    return Number(/Opened tab (\d+)/.exec(text)![1]);
  }

  const refOf = (snapshot: string, pattern: RegExp) => snapshot.split("\n").find((line) => pattern.test(line))?.match(/\[ref=(e\d+)\]/)?.[1];

  it("only offer a project the accounts that list it, and scratch to a project none lists", async () => {
    const none = await call("Project C", "list_accounts");
    assert.equal(none.isError, false, none.text);
    assert.match(none.text, /scratch/);
    assert.doesNotMatch(none.text, /alpha|beta/);
    assert.equal((await call("Project C", "use_account", { account: "alpha" })).isError, true);
    const b = await call("Project B", "list_accounts");
    assert.match(b.text, /alpha/);
    assert.doesNotMatch(b.text, /beta/);
    const refused = await call("Project B", "use_account", { account: "beta" });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /can't use an account called "beta"/);
  });

  it("keep a session set to one account to exactly that account, on every call, even one the project's list leaves out", async () => {
    // Project B is only on alpha's list; the user set this session to beta.
    const listed = await call("Project B", "list_accounts", {}, "beta");
    assert.equal(listed.isError, false, listed.text);
    assert.match(listed.text, /beta/);
    assert.doesNotMatch(listed.text, /alpha|scratch/);
    const refused = await call("Project B", "use_account", { account: "alpha" }, "beta");
    assert.equal(refused.isError, true, "the project's own accounts are out of reach");
    assert.match(refused.text, /can't use an account called "alpha"/);
    assert.equal((await call("Project B", "use_account", { account: "beta" }, "beta")).isError, false);
    const betaTab = await open("Project A", "/", "beta");
    const alphaTab = await open("Project B", "/", "alpha");
    // A tab the same project opened in another account stays out of reach of the one-account session.
    assert.equal((await call("Project B", "take_snapshot", { pageId: alphaTab }, "beta")).isError, true);
    assert.equal((await call("Project B", "take_snapshot", { pageId: betaTab }, "beta")).isError, true, "own-tabs still applies");
    const opened = await call("Project B", "new_page", { url: siteUrl + "/" }, "beta");
    assert.match(opened.text, /Opened tab \d+ in beta/, "with one account, new_page needs no account");
    const scratch = await call("Project A", "list_accounts", {}, "scratch");
    assert.match(scratch.text, /scratch/);
    assert.doesNotMatch(scratch.text, /alpha|beta/);
    const gone = await call("Project A", "list_accounts", {}, "nobody");
    assert.equal(gone.isError, true);
    assert.match(gone.text, /set to the "nobody" Agent Chrome account, which isn't in the accounts file any more/);
  });

  it("give scratch a wiped profile each start, and never autofill a login there", async () => {
    mkdirSync(join(home, "Profiles", "scratch"), { recursive: true });
    writeFileSync(join(home, "Profiles", "scratch", "left-over"), "x");
    const opened = await call("Project C", "new_page", { url: siteUrl + "/login" });
    assert.equal(opened.isError, false, opened.text);
    assert.equal(existsSync(join(home, "Profiles", "scratch", "left-over")), false);
    const pageId = Number(/Opened tab (\d+)/.exec(opened.text)![1]);
    const snapshot = (await call("Project C", "take_snapshot", { pageId })).text;
    const refused = await call("Project C", "autofill_login", { pageId, uid: refOf(snapshot, /textbox "Email"/) });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /scratch profile never holds logins/);
    const health = await call("Project C", "account_health");
    assert.match(health.text, /only has the scratch profile/);
  });

  it("need an account when a project has several and none is current", async () => {
    const { text, isError } = await call("Project A", "new_page", { url: siteUrl + "/" });
    assert.equal(isError, true);
    assert.match(text, /Pick an account/);
  });

  it("read and act on pages through snapshot refs", async () => {
    const pageId = await open("Project A", "/form", "alpha");
    const snapshot = (await call("Project A", "take_snapshot", { pageId })).text;
    assert.match(snapshot, /button "Press" \[ref=e\d+\]/);
    const clicked = await call("Project A", "click", { pageId, uid: refOf(snapshot, /button "Press"/) });
    assert.equal(clicked.isError, false, clicked.text);
    const filled = await call("Project A", "fill", { pageId, uid: refOf(snapshot, /textbox "Name"/), value: "Ada Lovelace" });
    assert.equal(filled.isError, false, filled.text);
    await call("Project A", "fill", { pageId, uid: refOf(snapshot, /combobox "Pick"/), value: "two" });
    const read = await call("Project A", "evaluate_script", {
      pageId,
      function: "() => [document.querySelector('button').textContent, document.querySelector('input').value, document.querySelector('select').value]",
    });
    assert.match(read.text, /"clicked",\s*"Ada Lovelace",\s*"two"/);
    const withElement = await call("Project A", "evaluate_script", { pageId, function: "(el) => el.tagName", args: [refOf(snapshot, /textbox/)] });
    assert.match(withElement.text, /"INPUT"/);
    const notFunction = await call("Project A", "evaluate_script", { pageId, function: "42" });
    assert.equal(notFunction.isError, true);
    assert.match(notFunction.text, /^Pass a function/);
    const shot = await call("Project A", "take_screenshot", { pageId });
    assert.equal(shot.content[0].type, "image");
  });

  it("keep projects to their own tabs on a shared account", async () => {
    const mine = await open("Project B", "/", "alpha");
    const listed = await call("Project A", "list_pages");
    assert.doesNotMatch(listed.text, new RegExp(`^${mine} `, "m"));
    assert.match(listed.text, /hidden/);
    const refused = await call("Project A", "take_snapshot", { pageId: mine });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /isn't one this project can use/);
    settings.update({ restrictToOwnTabs: false });
    try {
      assert.equal((await call("Project A", "take_snapshot", { pageId: mine })).isError, false);
    } finally {
      settings.update({ restrictToOwnTabs: true });
    }
  });

  it("give a project the popups its tabs open", async () => {
    const pageId = await open("Project A", "/opener", "alpha");
    const snapshot = (await call("Project A", "take_snapshot", { pageId })).text;
    await call("Project A", "click", { pageId, uid: refOf(snapshot, /link "Open popup"/) });
    let listed = "";
    for (let i = 0; i < 40 && !/popup-target/.test(listed); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      listed = (await call("Project A", "list_pages")).text;
    }
    assert.match(listed, /^\d+ \[alpha\]: .*popup-target/m);
    assert.doesNotMatch((await call("Project B", "list_pages")).text, /popup-target/);
  });

  it("never reach a tab in an account the project isn't listed for, whatever the tab setting", async () => {
    const betaTab = await open("Project A", "/", "beta");
    settings.update({ restrictToOwnTabs: false });
    try {
      assert.equal((await call("Project B", "take_snapshot", { pageId: betaTab })).isError, true);
    } finally {
      settings.update({ restrictToOwnTabs: true });
    }
  });

  it("start a browser with the agent's page as its only tab: no start-up tab (it carries Chrome's flag warning), no blank tab", async () => {
    const gamma = { name: "gamma", color: "#000000", projects: [] };
    const first = await browsers.newPage(gamma, "Project A", siteUrl + "/form");
    await first.page.waitForLoadState("domcontentloaded");
    let tabs = (await browsers.tabs("gamma")).map((p) => p.url());
    assert.deepEqual(tabs, [siteUrl + "/form"]);
    const second = await browsers.newPage(gamma, "Project A", siteUrl + "/");
    await second.page.waitForLoadState("domcontentloaded");
    tabs = (await browsers.tabs("gamma")).map((p) => p.url());
    assert.deepEqual(tabs.sort(), [siteUrl + "/", siteUrl + "/form"].sort());
    assert.ok(!tabs.some(isBlank));
  });

  it("never close a tab: close_page is gone, and refused for sessions that still have it", async () => {
    assert.ok(!AGENT_CHROME_TOOL_NAMES.includes("close_page"));
    const pageId = await open("Project A", "/", "alpha");
    const refused = await call("Project A", "close_page", { pageId });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /never closed by agents: they stay open while your session does/);
    assert.match((await call("Project A", "list_pages")).text, new RegExp(`^${pageId} `, "m"));
  });

  it("open a tab whose page opens a dialog while loading, holding the dialog for handle_dialog (or dismissing it if it came first)", async () => {
    for (const account of ["alpha", "beta"]) {
      const started = Date.now();
      const opened = await call("Project A", "new_page", { url: siteUrl + "/alert-on-load", account });
      assert.equal(opened.isError, false, opened.text);
      assert.ok(Date.now() - started < 10_000, "doesn't wait out the timeout");
      const pageId = Number(/Opened tab (\d+)/.exec(opened.text)![1]);
      if (/opened an alert dialog: "loaded"\. Answer it with handle_dialog/.test(opened.text)) {
        assert.equal((await call("Project A", "handle_dialog", { pageId, action: "accept" })).isError, false);
      }
      const snapshot = await call("Project A", "take_snapshot", { pageId });
      assert.equal(snapshot.isError, false, snapshot.text);
    }
  });

  it("keep each account's logins apart: separate profiles, separate cookies", async () => {
    await open("Project A", "/set?who=alpha", "alpha");
    await open("Project A", "/set?who=beta", "beta");
    const alpha = await open("Project A", "/cookie", "alpha");
    const beta = await open("Project A", "/cookie", "beta");
    assert.match((await call("Project A", "take_snapshot", { pageId: alpha })).text, /cookie:who=alpha/);
    assert.match((await call("Project A", "take_snapshot", { pageId: beta })).text, /cookie:who=beta/);
  });

  it("hold a dialog until handle_dialog answers it", async () => {
    const pageId = await open("Project A", "/alert", "alpha");
    const snapshot = (await call("Project A", "take_snapshot", { pageId })).text;
    const clicked = await call("Project A", "click", { pageId, uid: refOf(snapshot, /button "Alert"/) });
    assert.match(clicked.text, /opened an alert dialog: "hello"\. Answer it with handle_dialog/);
    const blocked = await call("Project A", "take_snapshot", { pageId });
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /an alert dialog: "hello"/);
    assert.equal((await call("Project A", "handle_dialog", { pageId, action: "accept" })).isError, false);
    assert.equal((await call("Project A", "take_snapshot", { pageId })).isError, false);
  });

  it("never type passwords, and send sign-ins to 1Password", async () => {
    const pageId = await open("Project A", "/login", "alpha");
    const snapshot = (await call("Project A", "take_snapshot", { pageId })).text;
    const password = refOf(snapshot, /textbox "Password"/);
    const filled = await call("Project A", "fill", { pageId, uid: password, value: "hunter2" });
    assert.equal(filled.isError, true);
    assert.match(filled.text, /never type passwords\. Use autofill_login/i);
    await call("Project A", "click", { pageId, uid: password });
    const typed = await call("Project A", "type_text", { pageId, text: "hunter2" });
    assert.equal(typed.isError, true);
    assert.match(typed.text, /never type passwords/i);
    const read = await call("Project A", "evaluate_script", { pageId, function: "() => document.querySelector('[type=password]').value" });
    assert.match(read.text, /""/, "nothing reached the field");
    // autofill_login presses 1Password's shortcut as real keyboard input, which needs the window.
    const autofill = await call("Project A", "autofill_login", { pageId, uid: refOf(snapshot, /textbox "Email"/) });
    assert.equal(autofill.isError, true);
    assert.match(autofill.text, /needs Agent Chrome's own window/);
  });

  it("type prose with typos put right, and emails and the exact option exactly", async () => {
    const pageId = await open("Project A", "/login", "alpha");
    const snapshot = (await call("Project A", "take_snapshot", { pageId })).text;
    const prose = "Thanks for the quick reply, that works well for me and the whole team";
    await call("Project A", "fill", { pageId, uid: refOf(snapshot, /textbox "Notes"/), value: prose });
    await call("Project A", "fill", { pageId, uid: refOf(snapshot, /textbox "Email"/), value: "someone@example.com" });
    const read = await call("Project A", "evaluate_script", { pageId, function: "() => [document.querySelector('textarea').value, document.querySelector('[autocomplete=username]').value]" });
    assert.ok(read.text.includes(JSON.stringify(prose)), read.text);
    assert.ok(read.text.includes('"someone@example.com"'), read.text);
  });

  it("open every new_page as a new tab in the account's one browser, for any number of tabs and projects", async () => {
    writeFileSync(join(home, "accounts.json"), JSON.stringify({ hosts: [hostname()], accounts: [{ name: "delta", projects: ["Project D", "Project E"] }] }));
    utimesSync(join(home, "accounts.json"), new Date(), new Date(Date.now() + Math.random() * 100000));
    try {
      const chosen = await call("Project D", "use_account", { account: "delta" });
      assert.match(chosen.text, /opens with your first new_page/);
      assert.equal(browsers.isOpen("delta"), false, "use_account doesn't open a window with a blank tab");
      // Two projects at once on the same account, five tabs on one site between them.
      const opened = await Promise.all(
        [
          ["Project D", "/form"],
          ["Project E", "/"],
          ["Project D", "/cookie"],
          ["Project E", "/form"],
          ["Project D", "/"],
        ].map(([project, path]) => call(project, "new_page", { url: siteUrl + path, account: "delta" })),
      );
      for (const reply of opened) assert.equal(reply.isError, false, reply.text);
      const ids = opened.map((reply) => Number(/Opened tab (\d+)/.exec(reply.text)![1]));
      assert.equal(new Set(ids).size, 5, "five different tabs");
      const tabs = await browsers.tabs("delta");
      assert.equal(tabs.length, 5, "all in the one browser, none reused or closed");
      assert.ok(!tabs.some((p) => isBlank(p.url())));
      assert.equal(new Set(tabs.map((p) => p.context())).size, 1, "one browser for both projects");
    } finally {
      writeAccounts();
    }
  });

  it("stop at a bot check and tell the agent to ask the user", async () => {
    const { text } = await call("Project A", "new_page", { url: siteUrl + "/turnstile", account: "alpha" });
    assert.match(text, /showing a bot check/);
    assert.match(text, /never use a CAPTCHA-solving service/);
    const pageId = Number(/Opened tab (\d+)/.exec(text)![1]);
    const snapshot = (await call("Project A", "take_snapshot", { pageId })).text;
    const clicked = await call("Project A", "click", { pageId, uid: refOf(snapshot, /button "Continue"/) });
    assert.equal(clicked.isError, true);
    assert.match(clicked.text, /ask the user in a popup to solve it themselves in the "Agent Chrome - alpha" window/);
  });

  it("take screenshots of what's visible only", async () => {
    const screenshot = AGENT_CHROME_TOOLS.find((tool) => tool.name === "take_screenshot")!;
    assert.ok(!("fullPage" in screenshot.inputSchema.properties));
    const pageId = await open("Project A", "/form", "alpha");
    const snapshot = (await call("Project A", "take_snapshot", { pageId })).text;
    const element = await call("Project A", "take_screenshot", { pageId, uid: refOf(snapshot, /button "Press"/) });
    assert.equal(element.content[0].type, "image");
  });

  it("explain that console messages aren't available", async () => {
    const pageId = await open("Project A", "/", "alpha");
    const { text, isError } = await call("Project A", "list_console_messages", { pageId });
    assert.equal(isError, true);
    assert.match(text, /Console messages aren't available in Agent Chrome/);
  });

  it("only open web pages", async () => {
    for (const url of ["file:///C:/Windows/win.ini", "chrome://settings", "javascript:alert(1)", "view-source:https://example.com"]) {
      const { isError, text } = await call("Project A", "new_page", { url, account: "alpha" });
      assert.equal(isError, true, url);
      assert.match(text, /only open web pages/);
    }
  });

  it("are served at /agent-chrome/mcp with the token and the project header", async () => {
    const endpoint = await startMcpEndpoint({
      port: 0,
      token: "tok",
      handle: async () => null,
      agentChrome: handle,
      claimTabGroup: () => null,
      getSettings: () => settings.get(),
      updateSettings: (patch) => settings.update(patch),
      log: () => {},
    });
    try {
      const url = endpoint.url.replace(/\/mcp$/, AGENT_CHROME_PATH);
      const post = (body: unknown, headers: Record<string, string> = {}) =>
        fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer tok", [PROJECT_HEADER]: encodeURIComponent("Project B"), ...headers }, body: JSON.stringify(body) });
      const list = (await (await post({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as { result: { tools: { name: string }[] } };
      assert.deepEqual(list.result.tools.map((t) => t.name), AGENT_CHROME_TOOL_NAMES);
      const accounts = (await (await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_accounts", arguments: {} } })).json()) as { result: { content: { text: string }[] } };
      assert.match(accounts.result.content[0].text, /alpha/);
      const onlyBeta = (await (await post({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "list_accounts", arguments: {} } }, { [ACCOUNT_HEADER]: "beta" })).json()) as {
        result: { content: { text: string }[] };
      };
      assert.match(onlyBeta.result.content[0].text, /beta/);
      assert.doesNotMatch(onlyBeta.result.content[0].text, /alpha/, "the account header keeps the session to that account");
      assert.equal((await post({ jsonrpc: "2.0", id: 3, method: "tools/list" }, { Authorization: "Bearer wrong" })).status, 401);
      assert.equal((await post({ jsonrpc: "2.0", id: 4, method: "tools/list" }, { Origin: "https://evil.example" })).status, 403);
    } finally {
      endpoint.close();
    }
  });
});
