// Agent Chrome on pages built from frames, shadow DOM and canvases: frame refs (cross-site frames
// in their own process included), click_at, drag and scroll_at, keys into frames and canvases, and
// evaluate_script's world and frame. Runs against a throwaway headless Google Chrome.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { AccountsStore } from "../server/agent-chrome/accounts";
import { AccountBrowsers } from "../server/agent-chrome/browsers";
import type { Page } from "../server/agent-chrome/browser-types";
import { createAgentChromeHandler } from "../server/agent-chrome/handler";
import { HumanInput } from "../server/agent-chrome/input";
import { Pacing } from "../server/agent-chrome/pacing";
import { AGENT_CHROME_TOOLS, AgentChromeTools } from "../server/agent-chrome/tools";
import type { MouseStep, WindowControl, WindowInfo } from "../server/agent-chrome/windows";
import type { JsonRpcMessage } from "../server/chrome-bridge";
import { SettingsStore } from "../server/settings";
import { guardTreeKills } from "../server/end-process";

guardTreeKills();

function seeded(seed = 42) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

// Every input event a page sees, with isTrusted, written into the DOM so the isolated world can read it.
const LOGGER = `<script>
  const log = (e) => document.getElementById("log").textContent += [e.type, e.isTrusted, e.buttons ?? "", Math.round(e.clientX ?? 0), Math.round(e.clientY ?? 0), e.key ?? ""].join(",") + "\\n";
</script>`;

function pages(crossOrigin: string): Record<string, string> {
  return {
    "/frames": `<title>frames</title>
      <style>body{margin:0} canvas{position:absolute;left:0;top:0;width:300px;height:200px;background:#eee}
      #area{position:absolute;left:320px;top:0;width:200px;height:200px;overflow:auto}
      iframe{position:absolute;top:220px;width:400px;height:200px;border:0} #log{position:absolute;top:440px}</style>
      <canvas tabindex="0" width="300" height="200"></canvas>
      <div id="area"><div style="width:2000px;height:2000px">scroll me</div></div>
      <iframe name="same" src="/inner" style="left:0"></iframe>
      <iframe name="cross" src="${crossOrigin}/inner" style="left:420px"></iframe>
      <div id="host" style="position:absolute;left:840px;top:0"></div>
      <pre id="log"></pre>
      ${LOGGER}
      <script>
        window.secret = 42;
        const c = document.querySelector("canvas");
        for (const type of ["mousedown", "mousemove", "mouseup", "click", "keydown"]) c.addEventListener(type, log);
        document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = '<button onclick="this.textContent=\\'shadow clicked\\'">Shadow</button>';
      </script>`,
    "/covered": `<title>covered</title>
      <button onclick="this.textContent='under clicked'" style="position:absolute;left:20px;top:20px">Under</button>
      <span style="position:absolute;left:20px;top:80px"><button onclick="this.textContent='wrapped clicked'"><b>Wrapped</b></button></span>
      <div id="panel" aria-label="Uploaded apps" style="position:absolute;left:0;top:0;width:400px;height:60px;background:#fff">Uploaded apps</div>`,
    "/inner": `<title>inner</title>
      <button onclick="this.textContent='inner clicked'">Inner</button>
      <input aria-label="Inner name"><input aria-label="Inner secret" type="password">
      <pre id="log"></pre>
      ${LOGGER}
      <script>
        window.secret = "inner-" + location.hostname;
        document.addEventListener("keydown", log);
      </script>`,
  };
}

describe("Agent Chrome on frames, shadow DOM and canvases (headless)", () => {
  let home: string;
  let browsers: AccountBrowsers;
  let handle: ReturnType<typeof createAgentChromeHandler>;
  let site: ReturnType<typeof createServer>;
  let siteUrl: string;
  let nextId = 1;

  before(async () => {
    home = mkdtempSync(join(tmpdir(), "agent-chrome-frames-"));
    process.env.AGENT_CHROME_HOME = home;
    writeFileSync(join(home, "accounts.json"), JSON.stringify({ host: hostname(), accounts: [{ name: "alpha", projects: ["Frames"] }] }));
    utimesSync(join(home, "accounts.json"), new Date(), new Date(Date.now() + Math.random() * 100000));
    const accounts = new AccountsStore();
    const settings = new SettingsStore(home);
    const { chromium } = await import("patchright");
    browsers = new AccountBrowsers((dir, options) => chromium.launchPersistentContext(dir, options), () => {}, true);
    handle = createAgentChromeHandler(new AgentChromeTools({ accounts, browsers, input: new HumanInput(null, seeded()), settings, pacing: new Pacing(seeded(), 0) }));
    site = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://x");
      response.writeHead(200, { "Content-Type": "text/html" });
      // The same server on another host name is another site, so Chrome runs that frame in its own process.
      response.end(pages(siteUrl.replace("127.0.0.1", "localhost"))[url.pathname] ?? "<title>home</title>home");
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  });

  after(async () => {
    await browsers?.closeAll();
    site?.close();
    rmSync(home, { recursive: true, force: true });
  });

  async function call(name: string, args: Record<string, unknown> = {}) {
    const reply = (await handle({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }, "Frames")) as JsonRpcMessage;
    const result = reply.result as { content: { type: string; text?: string; data?: string }[]; isError?: boolean };
    return { text: result.content.map((c) => c.text ?? `[${c.type}]`).join("\n"), isError: Boolean(result.isError), content: result.content };
  }

  async function openFrames(): Promise<{ pageId: number; snapshot: string }> {
    const opened = await call("new_page", { url: siteUrl + "/frames", account: "alpha" });
    assert.equal(opened.isError, false, opened.text);
    const pageId = Number(/Opened tab (\d+)/.exec(opened.text)![1]);
    let snapshot = "";
    // The frames load after the page.
    for (let i = 0; i < 40 && (snapshot.match(/button "Inner"/g) ?? []).length < 2; i++) {
      snapshot = (await call("take_snapshot", { pageId })).text;
      if ((snapshot.match(/button "Inner"/g) ?? []).length < 2) await new Promise((r) => setTimeout(r, 100));
    }
    return { pageId, snapshot };
  }

  /** Refs for lines matching `pattern`, in snapshot order. */
  const refsOf = (snapshot: string, pattern: RegExp) =>
    snapshot
      .split("\n")
      .filter((line) => pattern.test(line))
      .map((line) => line.match(/\[ref=(\w+)\]/)?.[1])
      .filter((ref): ref is string => Boolean(ref));

  async function evaluate(pageId: number, fn: string, extra: Record<string, unknown> = {}): Promise<unknown> {
    const result = await call("evaluate_script", { pageId, function: fn, ...extra });
    assert.equal(result.isError, false, result.text);
    return JSON.parse(/```json\n([\s\S]*)\n```/.exec(result.text)![1]);
  }

  const events = async (pageId: number, frame?: string) =>
    String(await evaluate(pageId, "() => document.getElementById('log').textContent", frame ? { frame } : {}))
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [type, trusted, buttons, x, y, key] = line.split(",");
        return { type, trusted: trusted === "true", buttons: Number(buttons), x: Number(x), y: Number(y), key };
      });

  it("snapshot open shadow roots and both kinds of frame, with frame refs like f1e3", async () => {
    const { snapshot } = await openFrames();
    assert.match(snapshot, /button "Shadow" \[ref=e\d+\]/);
    const inner = refsOf(snapshot, /button "Inner"/);
    assert.equal(inner.length, 2, snapshot);
    assert.ok(inner.every((ref) => /^f\d+e\d+$/.test(ref)), inner.join(", "));
    assert.notEqual(inner[0].match(/^f\d+/)![0], inner[1].match(/^f\d+/)![0]);
  });

  it("run the cross-site frame in its own process, so the test covers out-of-process frames", async () => {
    const { pageId } = await openFrames();
    const page = browsers.get(pageId)!.page;
    const session = await page.context().newCDPSession(page);
    const { targetInfos } = (await session.send("Target.getTargets")) as { targetInfos: { type: string; url: string }[] };
    assert.ok(targetInfos.some((t) => t.type === "iframe" && t.url.includes("localhost")), JSON.stringify(targetInfos.map((t) => [t.type, t.url])));
    await session.detach();
  });

  it("click, fill, hover and screenshot elements inside frames and shadow roots through their refs", async () => {
    const { pageId, snapshot } = await openFrames();
    const [sameButton, crossButton] = refsOf(snapshot, /button "Inner"/);
    const [sameName, crossName] = refsOf(snapshot, /textbox "Inner name"/);
    for (const uid of [sameButton, crossButton, refsOf(snapshot, /button "Shadow"/)[0]]) {
      const clicked = await call("click", { pageId, uid });
      assert.equal(clicked.isError, false, clicked.text);
    }
    assert.equal(await evaluate(pageId, "() => document.querySelector('button').textContent", { frame: "same" }), "inner clicked");
    assert.equal(await evaluate(pageId, "() => document.querySelector('button').textContent", { frame: "cross" }), "inner clicked");
    assert.equal(await evaluate(pageId, "() => document.getElementById('host').shadowRoot.querySelector('button').textContent"), "shadow clicked");
    for (const [uid, value] of [
      [sameName, "Ada Lovelace"],
      [crossName, "Grace Hopper"],
    ]) {
      const filled = await call("fill", { pageId, uid, value, exact: true });
      assert.equal(filled.isError, false, filled.text);
      // A frame ref in args runs the script in that element's frame.
      assert.equal(await evaluate(pageId, "(el) => el.value", { args: [uid] }), value);
    }
    assert.equal((await call("hover", { pageId, uid: crossButton })).isError, false);
    const shot = await call("take_screenshot", { pageId, uid: crossButton });
    assert.equal(shot.content[0].type, "image", shot.text);
  });

  it("type and press keys into whatever has focus inside a cross-site frame, and refuse its password fields", async () => {
    const { pageId, snapshot } = await openFrames();
    const crossName = refsOf(snapshot, /textbox "Inner name"/)[1];
    await call("click", { pageId, uid: crossName });
    const typed = await call("type_text", { pageId, text: "typed here", exact: true, submitKey: "Enter" });
    assert.equal(typed.isError, false, typed.text);
    assert.equal(await evaluate(pageId, "(el) => el.value", { args: [crossName] }), "typed here");
    const keys = (await events(pageId, "cross")).filter((e) => e.type === "keydown");
    assert.ok(keys.length >= 11 && keys.every((e) => e.trusted), JSON.stringify(keys));
    assert.equal(keys.at(-1)!.key, "Enter");
    const secret = refsOf(snapshot, /textbox "Inner secret"/)[1];
    await call("click", { pageId, uid: secret });
    const refused = await call("type_text", { pageId, text: "hunter2" });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /never type passwords/);
  });

  it("click, drag and scroll at spots on a canvas and a scrolling area with trusted events, and send keys to a focused canvas", async () => {
    const { pageId } = await openFrames();
    const clicked = await call("click_at", { pageId, x: 150, y: 100 });
    assert.equal(clicked.isError, false, clicked.text);
    let log = await events(pageId);
    const types = log.filter((e) => e.type !== "mousemove").map((e) => e.type);
    assert.deepEqual(types, ["mousedown", "mouseup", "click"]);
    assert.ok(log.every((e) => e.trusted));
    assert.deepEqual([log.find((e) => e.type === "click")!.x, log.find((e) => e.type === "click")!.y], [150, 100]);

    const pressed = await call("press_key", { pageId, key: "a" });
    assert.equal(pressed.isError, false, pressed.text);
    log = await events(pageId);
    assert.ok(log.some((e) => e.type === "keydown" && e.key === "a" && e.trusted), "the clicked canvas has focus and gets the key");

    await evaluate(pageId, "() => { document.getElementById('log').textContent = '' }");
    const dragged = await call("drag", { pageId, x1: 40, y1: 40, x2: 260, y2: 160 });
    assert.equal(dragged.isError, false, dragged.text);
    log = (await events(pageId)).filter((e) => e.type !== "click");
    const down = log.findIndex((e) => e.type === "mousedown");
    const up = log.findIndex((e) => e.type === "mouseup");
    assert.ok(down >= 0 && up > down, JSON.stringify(log));
    assert.deepEqual([log[down].x, log[down].y], [40, 40]);
    assert.deepEqual([log[up].x, log[up].y], [260, 160]);
    const held = log.slice(down + 1, up).filter((e) => e.type === "mousemove");
    assert.ok(held.length >= 3 && held.every((e) => e.buttons === 1 && e.trusted), JSON.stringify(held));

    const scrolled = await call("scroll_at", { pageId, x: 420, y: 100, dx: 300, dy: 500 });
    assert.equal(scrolled.isError, false, scrolled.text);
    const at = (await evaluate(pageId, "() => { const a = document.getElementById('area'); return [a.scrollLeft, a.scrollTop] }")) as number[];
    assert.ok(at[0] > 0 && at[1] > 0, `scrolled to ${at}`);
    assert.equal(await evaluate(pageId, "() => scrollY"), 0, "only the area under the pointer scrolls");
  });

  it("refuse to click an element something else is covering, naming what's on top, and click it once it isn't", async () => {
    const opened = await call("new_page", { url: siteUrl + "/covered", account: "alpha" });
    assert.equal(opened.isError, false, opened.text);
    const pageId = Number(/Opened tab (\d+)/.exec(opened.text)![1]);
    const snapshot = (await call("take_snapshot", { pageId })).text;
    const under = refsOf(snapshot, /button "Under"/)[0];
    const refused = await call("click", { pageId, uid: under });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /Something else is on top of that element .*<div#panel> "Uploaded apps"/);
    assert.equal(await evaluate(pageId, "() => document.querySelector('button').textContent"), "Under");
    // Text inside a button is part of it, so clicking lands fine.
    assert.equal((await call("click", { pageId, uid: refsOf(snapshot, /button "Wrapped"/)[0] })).isError, false);
    await evaluate(pageId, "() => document.getElementById('panel').remove()");
    assert.equal((await call("click", { pageId, uid: under })).isError, false);
    assert.equal(await evaluate(pageId, "() => document.querySelector('button').textContent"), "under clicked");
  });

  it("refuse spots outside the visible page, and missing coordinates", async () => {
    const { pageId } = await openFrames();
    const outside = await call("click_at", { pageId, x: 5000, y: 10 });
    assert.equal(outside.isError, true);
    assert.match(outside.text, /outside the visible page/);
    const missing = await call("drag", { pageId, x1: 1, y1: 1, x2: 2 });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /Pass x2 and y2/);
    assert.equal((await call("scroll_at", { pageId, x: 10, y: 10 })).isError, true);
  });

  it("take screenshots at CSS scale, so image pixels are click_at's coordinates", async () => {
    const { pageId } = await openFrames();
    const shot = await call("take_screenshot", { pageId });
    const png = Buffer.from(shot.content[0].data!, "base64");
    const size = [png.readUInt32BE(16), png.readUInt32BE(20)];
    assert.deepEqual(size, await evaluate(pageId, "() => [innerWidth, innerHeight]"));
  });

  it("run scripts in the isolated world by default, the page's own world when asked, and in a named or numbered frame", async () => {
    const { pageId } = await openFrames();
    assert.equal(await evaluate(pageId, "() => window.secret ?? null"), null);
    assert.equal(await evaluate(pageId, "() => window.secret", { mainWorld: true }), 42);
    assert.equal(await evaluate(pageId, "() => window.secret", { mainWorld: true, frame: "cross" }), "inner-localhost");
    assert.equal(await evaluate(pageId, "() => location.hostname", { frame: "1" }), "127.0.0.1");
    assert.equal(await evaluate(pageId, "() => location.hostname", { frame: "2" }), "localhost");
    const wrong = await call("evaluate_script", { pageId, function: "() => 1", frame: "nope" });
    assert.equal(wrong.isError, true);
    assert.match(wrong.text, /no frame "nope"[\s\S]*1: "same"[\s\S]*2: "cross"/);
    const description = AGENT_CHROME_TOOLS.find((tool) => tool.name === "evaluate_script")!.description;
    assert.match(description, /By default it runs in an isolated world/);
    assert.match(description, /page can notice it/);
  });

  it("put no cap on tabs", async () => {
    const description = AGENT_CHROME_TOOLS.find((tool) => tool.name === "new_page")!.description;
    assert.doesNotMatch(description, /most tabs|reused/);
    const ids = new Set<number>();
    for (let i = 0; i < 8; i++) ids.add((await openFrames()).pageId);
    assert.equal(ids.size, 8);
  });
});

describe("Agent Chrome's coordinate input paths", () => {
  let browser: { newPage(): Promise<Page>; close(): Promise<void> };
  let page: Page;

  const CANVAS = `<style>body{margin:0}</style><canvas width="400" height="300" style="width:400px;height:300px"></canvas><pre id="log"></pre>${LOGGER}
    <script>for (const t of ["mousedown","mousemove","mouseup","wheel"]) document.querySelector("canvas").addEventListener(t, log)</script>`;

  function fakeWindows() {
    const posted: MouseStep[] = [];
    const info: WindowInfo = { hwnd: 7, minimized: false, dpi: 96, origin: [10, 90] };
    const control = {
      find: async () => info,
      info: async () => info,
      restore: async () => ({ minimized: false }),
      activate: async () => {},
      post: async (_hwnd: number, steps: MouseStep[]) => void posted.push(...steps),
    } as unknown as WindowControl;
    return { control, posted };
  }

  before(async () => {
    const { chromium } = await import("patchright");
    browser = (await chromium.launch({ channel: "chrome", headless: true })) as unknown as typeof browser;
  });

  after(async () => {
    await browser?.close();
  });

  async function freshPage(): Promise<Page> {
    page = await browser.newPage();
    await page.goto(`data:text/html,${encodeURIComponent(CANVAS)}`);
    return page;
  }

  const win = { title: "Agent Chrome - test", hwnd: 7 };

  it("normally post the drag to the window: press, moves with the button held, release, at screen positions", async () => {
    const { control, posted } = fakeWindows();
    const input = new HumanInput(control, seeded());
    await input.drag(await freshPage(), win, { x: 50, y: 60 }, { x: 300, y: 200 });
    const down = posted.findIndex((s) => s.op === "down");
    const up = posted.findIndex((s) => s.op === "up");
    assert.ok(down > 0 && up > down);
    // The page's top-left is at (10, 90) on screen and the page is at 100%.
    assert.deepEqual([posted[down].x, posted[down].y], [60, 150]);
    assert.deepEqual([posted[up].x, posted[up].y], [310, 290]);
    assert.ok(posted.slice(down + 1, up).filter((s) => s.op === "move").length >= 3);
    assert.ok(posted.slice(down, up + 1).every((s, i, all) => i === 0 || s.at >= all[i - 1].at), "steps play in order");
    await page.close();
  });

  it("normally post click_at and horizontal scroll_at too, the wheel turning right for a positive dx", async () => {
    const { control, posted } = fakeWindows();
    const input = new HumanInput(control, seeded());
    await input.clickAt(await freshPage(), win, { x: 100, y: 100 });
    assert.deepEqual(
      posted.filter((s) => s.op !== "move").map((s) => [s.op, s.x, s.y]),
      [
        ["down", 110, 190],
        ["up", 110, 190],
      ],
    );
    posted.length = 0;
    await input.scrollAt(page, win, { x: 100, y: 100 }, 300, 0);
    const wheel = posted.filter((s) => s.op !== "move");
    assert.ok(wheel.length >= 2 && wheel.every((s) => s.op === "hwheel" && s.delta > 0), JSON.stringify(wheel));
    await page.close();
  });

  it("on focus never, post only the pointer's path and drag over DevTools from press to release", async () => {
    const { control, posted } = fakeWindows();
    const input = new HumanInput(control, seeded(), () => true);
    await input.drag(await freshPage(), win, { x: 50, y: 60 }, { x: 300, y: 200 });
    assert.ok(posted.length > 0 && posted.every((s) => s.op === "move"), "nothing but moves is posted");
    const log = String(await page.evaluate("document.getElementById('log').textContent"))
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split(","));
    const down = log.findIndex((e) => e[0] === "mousedown");
    const up = log.findIndex((e) => e[0] === "mouseup");
    assert.ok(down >= 0 && up > down, log.join(" | "));
    assert.deepEqual(log[down].slice(3, 5), ["50", "60"]);
    assert.deepEqual(log[up].slice(3, 5), ["300", "200"]);
    const held = log.slice(down + 1, up).filter((e) => e[0] === "mousemove");
    assert.ok(held.length >= 3 && held.every((e) => e[1] === "true" && e[2] === "1"), held.join(" | "));
    posted.length = 0;
    await input.scrollAt(page, win, { x: 100, y: 100 }, 0, 300);
    assert.ok(posted.every((s) => s.op === "move"), "the wheel isn't posted on focus never");
    assert.ok(String(await page.evaluate("document.getElementById('log').textContent")).includes("wheel,true"));
    await page.close();
  });
});
