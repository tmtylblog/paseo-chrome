// Ending only our own processes. Nothing here starts a browser or ends a process by its number.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { describe, it } from "node:test";
import { endServer, guardModule, listProcesses, ownTree, type ProcessInfo } from "../server/end-process";

const NOW = 1_800_000_000_000;
const proc = (pid: number, parent: number, started: number, command = "x"): ProcessInfo => ({ pid, parent, started: NOW + started, command });
const root = { pid: 10, started: NOW, runs: "chrome-devtools-mcp" };
const server = proc(10, 1, 40, "cmd /c npx chrome-devtools-mcp");

describe("finding our own process tree", () => {
  it("takes the process we started and its descendants, children first", () => {
    assert.deepEqual(ownTree([server, proc(11, 10, 100), proc(12, 11, 200), proc(13, 1, 200)], root).map((p) => p.pid), [12, 11, 10]);
  });

  it("leaves out an older process whose parent's number we happen to have now", () => {
    // Docker's parent was number 10 and ended long ago; then Windows gave 10 to our server.
    const docker = proc(500, 10, -3_600_000, "Docker Desktop.exe");
    assert.deepEqual(ownTree([server, docker, proc(501, 500, -3_000_000), proc(11, 10, 100)], root).map((p) => p.pid), [11, 10]);
  });

  it("takes nothing when the number is no longer the process we started", () => {
    assert.deepEqual(ownTree([proc(10, 1, 60_000, server.command), proc(11, 10, 61_000)], root), [], "started at another time");
    assert.deepEqual(ownTree([proc(10, 1, 40, "Docker Desktop.exe")], root), [], "runs something else");
    assert.deepEqual(ownTree([proc(11, 10, 100)], root), [], "gone");
  });

  it("reads Windows' own list", { skip: process.platform !== "win32" }, async () => {
    const me = (await listProcesses()).find((p) => p.pid === process.pid);
    assert.ok(me && me.parent === process.ppid && Math.abs(me.started - (Date.now() - process.uptime() * 1000)) < 5000);
  });
});

describe("ending a server", () => {
  it("lets it leave by itself by closing its input", async () => {
    const child = spawn(process.execPath, ["-e", "process.stdin.resume(); process.stdin.on('end', () => process.exit(7))"], { stdio: ["pipe", "ignore", "ignore"] });
    const logs: string[] = [];
    await endServer(child, Date.now(), "process.stdin", (line) => logs.push(line), 10_000);
    assert.equal(child.exitCode, 7);
    await endServer(child, Date.now(), "process.stdin", (line) => logs.push(line));
    assert.equal(logs.length, 0, "nothing to do once it has left");
  });

  it("ends one that won't leave, with its own child, and nothing else", { skip: process.platform !== "win32" }, async () => {
    const stubborn = "setInterval(() => {}, 1000); /* stubborn-server */";
    const child = spawn(process.execPath, ["-e", `require("child_process").spawn(process.execPath, ["-e", "console.log(process.pid); setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "ignore"] }); ${stubborn}`], { stdio: ["pipe", "pipe", "ignore"] });
    const started = Date.now();
    const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      const grandchild = await new Promise<number>((resolve) => child.stdout!.once("data", (data) => resolve(Number(String(data)))));
      const logs: string[] = [];
      await endServer(child, started, "something else", (line) => logs.push(line), 200);
      assert.equal(child.exitCode ?? child.signalCode, null, "not what we were told to end");
      assert.match(logs[0], /Left process \d+ alone/);
      const gone = new Promise((resolve) => child.once("exit", resolve));
      await endServer(child, started, "stubborn-server", (line) => logs.push(line), 200);
      await gone;
      const left = await listProcesses();
      assert.ok(!left.some((p) => p.pid === grandchild && p.parent === child.pid), "its child went too");
      assert.equal(bystander.exitCode ?? bystander.signalCode, null, "the bystander is still running");
    } finally {
      child.kill();
      bystander.kill();
    }
  });
});

describe("Patchright's own force-stop", () => {
  it("ends the browser it started by its handle, and never runs taskkill", () => {
    const ran: string[] = [];
    let killed = 0;
    const child = Object.assign(new EventEmitter(), { pid: 77, kill: () => ++killed }) as unknown as ChildProcess;
    const logs: string[] = [];
    const module = {
      spawn: () => child,
      spawnSync: (command: string) => {
        ran.push(command);
        return { status: 0 };
      },
    } as unknown as { spawn: typeof spawn; spawnSync: (command: string, options?: object) => unknown };
    guardModule(module as unknown as Parameters<typeof guardModule>[0], (line) => logs.push(line));
    module.spawn("chrome.exe");
    module.spawnSync("taskkill /pid 77 /T /F", { shell: true });
    assert.equal(killed, 1);
    module.spawnSync("taskkill /pid 78 /T /F", { shell: true });
    child.emit("exit");
    module.spawnSync("taskkill /pid 77 /T /F", { shell: true });
    assert.equal(killed, 1, "a number that has been let go of isn't ours any more");
    assert.equal(logs.length, 2);
    module.spawnSync("where chrome");
    assert.deepEqual(ran, ["where chrome"], "other commands run as before");
  });

  it("is still the exact command the guard looks for", () => {
    const bundle = readFileSync(join(__dirname, "..", "node_modules", "patchright-core", "lib", "coreBundle.js"), "utf8");
    assert.deepEqual(bundle.match(/taskkill[^`"']*/g), ["taskkill /pid ${pid} /T /F"]);
  });

  it("is the only kind in the plugin: its own code never ends a tree by number", () => {
    const folder = join(__dirname, "..", "server");
    const offenders = readdirSync(folder, { recursive: true })
      .map(String)
      .filter((file) => file.endsWith(".ts") && file !== "end-process.ts")
      .filter((file) => /taskkill|Stop-Process/i.test(readFileSync(join(folder, file), "utf8")));
    assert.deepEqual(offenders, []);
  });
});
