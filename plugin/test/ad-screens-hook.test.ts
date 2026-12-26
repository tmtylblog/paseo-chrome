// The Claude Code hook that keeps agents off Google's ad screens in browsers the plugin doesn't
// control. Runs the real script the way Claude Code does; opens no browser.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { AD_SCREEN_REFUSAL, isAdScreen } from "../server/ad-screens";

const HOOKS = join(__dirname, "..", "..", "hooks");
const source = readFileSync(join(HOOKS, "block-ad-screens.mjs"), "utf8");

function run(tool_name: string, tool_input: unknown) {
  const { status, stderr } = spawnSync(process.execPath, [join(HOOKS, "block-ad-screens.mjs")], { input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name, tool_input }), encoding: "utf8" });
  return { refused: status === 2, status, stderr: stderr.trim() };
}

describe("ad screens hook", () => {
  it("refuses going to one, with the same words as the plugin", () => {
    for (const [tool, input] of [
      ["mcp__claude-in-chrome__navigate", { url: "https://ads.google.com/aw/overview", tabId: 1 }],
      ["mcp__claude-in-chrome__navigate", { url: "adsense.google.com/adsense", tabId: 1 }],
      ["mcp__Claude_Browser__navigate", { url: "https://www.google.com/adsense" }],
      ["mcp__paseo__browser_navigate", { url: "https://admob.google.com/v2" }],
      ["mcp__playwright__browser_navigate", { url: "https://admanager.google.com/" }],
      ["mcp__claude-in-chrome__javascript_tool", { text: "location.href = 'https://ads.google.com/aw'" }],
    ] as const)
      assert.deepEqual(run(tool, input), { refused: true, status: 2, stderr: AD_SCREEN_REFUSAL }, `${tool} ${JSON.stringify(input)}`);
  });

  it("lets everything else through", () => {
    for (const [tool, input] of [
      ["mcp__claude-in-chrome__navigate", { url: "https://analytics.google.com/", tabId: 1 }],
      ["mcp__claude-in-chrome__navigate", { url: "back", tabId: 1 }],
      ["mcp__Claude_Browser__navigate", { url: "localhost:3000/ads" }],
      ["mcp__claude-in-chrome__computer", { action: "type", text: "see https://ads.google.com/ for details" }],
      ["mcp__claude-in-chrome__tabs_context_mcp", {}],
    ] as const)
      assert.equal(run(tool, input).status, 0, `${tool} ${JSON.stringify(input)}`);
  });

  it("has the plugin's list of addresses", () => {
    const hosts = (text: string) => [...text.slice(text.indexOf("const HOSTS"), text.indexOf("];", text.indexOf("const HOSTS"))).matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const paths = (text: string) => /const GOOGLE_PATHS = (.*);/.exec(text)![1];
    const plugin = readFileSync(join(__dirname, "..", "server", "ad-screens.ts"), "utf8");
    assert.ok(hosts(source).length > 5 && hosts(source).every((host) => isAdScreen(`https://${host}/`)));
    assert.deepEqual(hosts(source), hosts(plugin));
    assert.equal(paths(source), paths(plugin));
  });

  it("is for those browsers' tools and no others", () => {
    const matcher = new RegExp(`^(?:${JSON.parse(/MATCHER = (".*");/.exec(source)![1])})$`);
    for (const tool of ["mcp__claude-in-chrome__navigate", "mcp__Claude_in_Chrome__navigate", "mcp__claude_in_chrome__navigate", "mcp__Claude_Browser__navigate", "mcp__paseo__browser_navigate", "mcp__playwright__browser_navigate"]) assert.match(tool, matcher);
    for (const tool of ["Bash", "WebFetch", "mcp__agent_chrome__new_page", "mcp__chrome__new_page", "mcp__paseo__send_agent_prompt"]) assert.doesNotMatch(tool, matcher);
  });
});

describe("ad screens hook: installing", () => {
  const home = mkdtempSync(join(tmpdir(), "ad-hook-"));
  after(() => rmSync(home, { recursive: true, force: true }));
  const install = (...args: string[]) => spawnSync(process.execPath, [join(HOOKS, "install.mjs"), ...args], { encoding: "utf8", env: { ...process.env, HOOK_TEST_HOME: home } });

  it("adds it once to each account, keeps the rest, and takes only itself out", () => {
    const guard = { matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] };
    const files = { [join(home, ".claude")]: { permissions: { deny: ["x"] }, hooks: { PreToolUse: [guard], Stop: [] } }, [join(home, ".claude-accounts", "one")]: { model: "m" } };
    for (const [folder, settings] of Object.entries(files)) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "settings.json"), JSON.stringify(settings));
    }
    const read = () => Object.keys(files).map((folder) => JSON.parse(readFileSync(join(folder, "settings.json"), "utf8")));
    const original = read();

    assert.match(install("--check").stdout, /would change/);
    assert.deepEqual(read(), original, "a check changes nothing");

    assert.equal(install().status, 0);
    const [main, one] = read();
    assert.deepEqual(main.hooks.PreToolUse[0], guard);
    assert.equal(main.hooks.PreToolUse.length, 2);
    assert.deepEqual(main.permissions, { deny: ["x"] });
    assert.equal(one.hooks.PreToolUse.length, 1);
    assert.equal(one.model, "m");
    assert.equal(readdirSync(join(home, ".claude")).filter((name) => name.includes(".bak-")).length, 1);

    const once = read();
    assert.match(install().stdout, /already right/);
    assert.deepEqual(read(), once);

    install("--undo");
    assert.deepEqual(read()[0], original[0]);
    assert.deepEqual(read()[1], { model: "m", hooks: { PreToolUse: [] } });
  });

  it("gives an account without a settings file one", () => {
    const folder = join(home, ".claude-accounts", "new");
    mkdirSync(folder);
    writeFileSync(join(home, ".claude-accounts", "a-file.txt"), "");
    assert.equal(install().status, 0);
    assert.equal(JSON.parse(readFileSync(join(folder, "settings.json"), "utf8")).hooks.PreToolUse.length, 1);
  });

  it("leaves a settings file it can't read as it is, and says so", () => {
    const file = join(home, ".claude-accounts", "one", "settings.json");
    writeFileSync(file, "{ broken");
    const { status, stdout } = install();
    assert.equal(status, 1);
    assert.match(stdout, /FAILED, left as it was/);
    assert.equal(readFileSync(file, "utf8"), "{ broken");
  });
});
