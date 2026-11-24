// Runs the plugin's request handling against a throwaway headless Chrome (never your own), so it
// needs network access the first time to download Chrome DevTools MCP. Run with `npm test`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { RISKY_TOOLS, withRealChrome } from "../server/agent-config";
import { ChromeBridge, type JsonRpcMessage } from "../server/chrome-bridge";
import { createHandler } from "../server/handler";
import { startMcpEndpoint, type McpEndpoint } from "../server/http-endpoint";
import { SettingsStore } from "../server/settings";
import { TAB_GROUPS_EXTENSION_ORIGIN, TabGroupHints } from "../server/tab-groups";
import { TabOwnership } from "../server/tab-ownership";

const HEADLESS = ["-y", "chrome-devtools-mcp@1.12.0", "--headless", "--isolated", "--usageStatistics=false"];
const TOKEN = "test-token";

let home: string;
let bridge: ChromeBridge;
let settings: SettingsStore;
let endpoint: McpEndpoint;
let site: ReturnType<typeof createServer>;
let siteUrl: string;
let handle: ReturnType<typeof createHandler>;
let nextId = 1;

before(async () => {
  home = mkdtempSync(join(tmpdir(), "real-chrome-test-"));
  settings = new SettingsStore(home);
  bridge = new ChromeBridge({
    ...(process.platform === "win32" ? { command: "cmd", args: ["/c", "npx", ...HEADLESS] } : { command: "npx", args: HEADLESS }),
    log: () => {},
  });
  await bridge.ensureStarted();
  handle = createHandler({ bridge, settings, ownership: new TabOwnership(), tabGroups: new TabGroupHints() });
  endpoint = await startMcpEndpoint({
    port: 0,
    token: TOKEN,
    handle,
    claimTabGroup: () => null,
    getSettings: () => settings.get(),
    updateSettings: (patch) => settings.update(patch),
    log: () => {},
  });
  site = createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(
      request.url === "/popup"
        ? "<title>popup</title>popup"
        : `<title>home</title><a href="/popup" target="_blank">open popup</a>`,
    );
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});

after(() => {
  bridge?.stop();
  endpoint?.close();
  site?.close();
  rmSync(home, { recursive: true, force: true });
});

async function call(project: string | null, name: string, args: Record<string, unknown> = {}) {
  const reply = (await handle(
    { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } },
    project,
  )) as JsonRpcMessage;
  const result = reply.result as { content: { text?: string }[]; isError?: boolean };
  return { text: result.content.map((part) => part.text ?? "").join("\n"), isError: Boolean(result.isError) };
}

function pageIds(text: string): number[] {
  return [...text.matchAll(/^(\d+): /gm)].map((match) => Number(match[1]));
}

async function openPage(project: string, url: string): Promise<number> {
  const { text, isError } = await call(project, "new_page", { url });
  assert.equal(isError, false, text);
  const selected = /^(\d+): .* \[selected\]/m.exec(text);
  assert.ok(selected, text);
  return Number(selected[1]);
}

describe("projects", () => {
  it("are remembered as off by default, and refused while off", async () => {
    settings.remember("Off Project");
    assert.equal(settings.isProjectEnabled("Off Project"), false);
    const { text, isError } = await call("Off Project", "list_pages");
    assert.equal(isError, true);
    assert.match(text, /switched off/);
  });

  it("follow the new-projects switch and can be switched individually", () => {
    settings.update({ newProjectsEnabled: true });
    settings.remember("Alpha");
    settings.remember("Beta");
    assert.equal(settings.isProjectEnabled("Alpha"), true);
    settings.update({ projects: { "Off Project": true, Unknown: true } });
    assert.equal(settings.isProjectEnabled("Off Project"), true);
    assert.equal("Unknown" in settings.get().projects, false, "unknown projects can't be added from outside");
  });

  it("persist across restarts", () => {
    assert.deepEqual(new SettingsStore(home).get(), settings.get());
  });
});

describe("keeping agents in their own tabs", () => {
  let alphaPage: number;
  let betaPage: number;

  before(async () => {
    settings.update({ restrictToOwnTabs: true });
    alphaPage = await openPage("Alpha", `${siteUrl}/`);
    betaPage = await openPage("Beta", `${siteUrl}/?beta`);
  });

  it("lists only the project's own tabs", async () => {
    const { text } = await call("Alpha", "list_pages");
    assert.deepEqual(pageIds(text), [alphaPage]);
    assert.match(text, /other tabs? hidden/);
  });

  it("refuses tools on another project's tab, or a tab the user opened", async () => {
    for (const [name, args] of [
      ["take_snapshot", { pageId: betaPage }],
      ["evaluate_script", { pageId: betaPage, function: "() => document.cookie" }],
      ["select_page", { pageId: betaPage }],
      ["close_page", { pageId: betaPage }],
      ["take_snapshot", { pageId: 1 }],
    ] as const) {
      const { text, isError } = await call("Alpha", name, args);
      assert.equal(isError, true, `${name} should be refused`);
      assert.match(text, /wasn't opened by this project/);
    }
    assert.ok(pageIds((await call("Beta", "list_pages")).text).includes(betaPage), "Beta's tab is still open");
  });

  it("allows tools on the project's own tab", async () => {
    const { text, isError } = await call("Alpha", "take_snapshot", { pageId: alphaPage });
    assert.equal(isError, false, text);
    assert.match(text, /open popup/);
  });

  it("gives the project popups opened from its tabs", async () => {
    const snapshot = (await call("Alpha", "take_snapshot", { pageId: alphaPage })).text;
    const uid = /uid=(\S+) link "open popup"/.exec(snapshot)?.[1];
    assert.ok(uid, snapshot);
    const clicked = await call("Alpha", "click", { pageId: alphaPage, uid });
    const popup = /## Opened pages\n(\d+): /.exec(clicked.text);
    assert.ok(popup, `click reply should list the popup:\n${clicked.text}`);
    const popupId = Number(popup[1]);
    assert.equal((await call("Alpha", "take_snapshot", { pageId: popupId })).isError, false);
    assert.equal((await call("Beta", "take_snapshot", { pageId: popupId })).isError, true);
  });

  it("lets go of tabs the project closes", async () => {
    const extra = await openPage("Alpha", `${siteUrl}/?extra`);
    assert.equal((await call("Alpha", "close_page", { pageId: extra })).isError, false);
    assert.equal(pageIds((await call("Alpha", "list_pages")).text).includes(extra), false);
  });

  it("shows every tab when switched off, and still remembers owners when switched back on", async () => {
    settings.update({ restrictToOwnTabs: false });
    const all = pageIds((await call("Alpha", "list_pages")).text);
    assert.ok(all.includes(betaPage) && all.includes(1));
    assert.equal((await call("Alpha", "take_snapshot", { pageId: betaPage })).isError, false);
    const openedWhileOff = await openPage("Alpha", `${siteUrl}/?off`);

    settings.update({ restrictToOwnTabs: true });
    assert.equal((await call("Alpha", "take_snapshot", { pageId: openedWhileOff })).isError, false);
    assert.equal((await call("Alpha", "take_snapshot", { pageId: betaPage })).isError, true);
  });
});

describe("asking before scripts and uploads", () => {
  const config = { provider: "claude", cwd: "/x" } as Parameters<typeof withRealChrome>[0];
  const toolNames = ["take_snapshot", "evaluate_script", "upload_file", "click"];
  const preapprovedTools = (askBeforeRiskyTools: boolean) =>
    (withRealChrome(config, { url: "u", token: "t", project: "p", toolNames, preapprove: true, askBeforeRiskyTools })
      .toolPolicy?.preapproved ?? []).map((entry) => (entry as { tool: string }).tool);

  it("leaves scripts and uploads off the preapproved list when on", () => {
    assert.deepEqual(preapprovedTools(true), ["take_snapshot", "click"]);
    assert.ok([...RISKY_TOOLS].every((tool) => !preapprovedTools(true).includes(tool)));
  });

  it("preapproves everything when off", () => {
    assert.deepEqual(preapprovedTools(false), toolNames);
  });
});

describe("endpoint", () => {
  const settingsUrl = () => endpoint.url.replace("/mcp", "/settings");

  it("only lets the extension read and change settings", async () => {
    const post = (headers: Record<string, string>, body = "{}") =>
      fetch(settingsUrl(), { method: "POST", headers, body });
    assert.equal((await post({})).status, 403);
    assert.equal((await post({ Origin: "https://evil.example" }, '{"restrictToOwnTabs":false}')).status, 403);
    assert.equal((await fetch(settingsUrl(), { headers: { Origin: TAB_GROUPS_EXTENSION_ORIGIN } })).status, 403);
    const read = await post({ Origin: TAB_GROUPS_EXTENSION_ORIGIN });
    assert.equal(read.status, 200);
    assert.equal(typeof ((await read.json()) as { restrictToOwnTabs: unknown }).restrictToOwnTabs, "boolean");
    const write = await fetch(settingsUrl(), {
      method: "POST",
      headers: { Origin: TAB_GROUPS_EXTENSION_ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ askBeforeRiskyTools: false }),
    });
    assert.equal(((await write.json()) as { askBeforeRiskyTools: boolean }).askBeforeRiskyTools, false);
  });

  it("refuses MCP calls from web pages and without the token", async () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const auth = { Authorization: `Bearer ${TOKEN}` };
    assert.equal((await fetch(endpoint.url, { method: "POST", body })).status, 401);
    assert.equal(
      (await fetch(endpoint.url, { method: "POST", body, headers: { ...auth, Origin: TAB_GROUPS_EXTENSION_ORIGIN } })).status,
      403,
    );
    assert.equal((await fetch(endpoint.url, { method: "POST", body, headers: auth })).status, 200);
  });
});
