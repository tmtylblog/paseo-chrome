import { type ChildProcess, execFile } from "node:child_process";

/**
 * Ending processes on Windows without hitting anyone else's.
 *
 * Windows reuses process numbers, and a process keeps naming its parent's number after the parent
 * has gone. So `taskkill /T`, which goes by numbers alone, can take an unrelated program for a
 * child of ours and end that too. Everything here goes by a handle, or by the number together with
 * when the process started.
 */

export interface ProcessInfo {
  pid: number;
  parent: number;
  /** When it started (ms since 1970). */
  started: number;
  command: string;
}

/** Windows and we may disagree a little on when a process started. */
const START_SLACK_MS = 5_000;
/** How long a server gets to leave by itself once its input is closed. */
const LEAVE_WAIT_MS = 3_000;

/**
 * The process we started and its real descendants, children first; none unless `root.pid` is still
 * the process we started, judged by when it started and what it runs. A real child can't have
 * started before its parent, which tells it from an older process whose parent's number was reused.
 */
export function ownTree(all: ProcessInfo[], root: { pid: number; started: number; runs: string }): ProcessInfo[] {
  const top = all.find((p) => p.pid === root.pid);
  if (!top || Math.abs(top.started - root.started) > START_SLACK_MS || !top.command.includes(root.runs)) return [];
  const tree: ProcessInfo[] = [];
  const seen = new Set<number>();
  const add = (parent: ProcessInfo) => {
    if (seen.has(parent.pid)) return;
    seen.add(parent.pid);
    for (const child of all) if (child.parent === parent.pid && child.started >= parent.started) add(child);
    tree.push(parent);
  };
  add(top);
  return tree;
}

/**
 * Ends a server we started that stops when its input closes. If it's still there a few seconds
 * later, ends exactly its own tree (see ownTree). `runs` is text its command line must contain.
 */
export async function endServer(child: ChildProcess, started: number, runs: string, log: (message: string) => void, waitMs = LEAVE_WAIT_MS): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const left = new Promise<boolean>((resolve) => {
    child.once("exit", () => resolve(true));
    setTimeout(() => resolve(false), waitMs).unref?.();
  });
  child.stdin?.end();
  if (await left) return;
  if (process.platform !== "win32") return void child.kill();
  try {
    const tree = ownTree(await listProcesses(), { pid: child.pid, started, runs });
    if (tree.length) await endExactly(tree);
    else log(`Left process ${child.pid} alone: it isn't the one we started any more`);
  } catch (error) {
    log(`Couldn't end process ${child.pid}: ${String(error).split("\n")[0]}`);
  }
}

function powershell(script: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

export async function listProcesses(): Promise<ProcessInfo[]> {
  const out = await powershell(
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $epoch = [DateTime]::new(1970, 1, 1, 0, 0, 0, 0, 'Utc'); " +
      "ConvertTo-Json -Compress @(Get-CimInstance Win32_Process | Where-Object CreationDate | ForEach-Object { " +
      "@{ pid = [int]$_.ProcessId; parent = [int]$_.ParentProcessId; started = [Math]::Floor(($_.CreationDate.ToUniversalTime() - $epoch).TotalMilliseconds); command = [string]$_.CommandLine } })",
  );
  return JSON.parse(out) as ProcessInfo[];
}

/** Ends each process by its handle, once that handle's start time shows it's still the same one. */
async function endExactly(processes: ProcessInfo[]): Promise<void> {
  const list = processes.map((p) => `@(${Math.trunc(p.pid)}, ${Math.trunc(p.started)})`).join(", ");
  await powershell(
    "$epoch = [DateTime]::new(1970, 1, 1, 0, 0, 0, 0, 'Utc'); " +
      `foreach ($item in @(${list}${processes.length === 1 ? ", $null" : ""})) { if ($null -eq $item) { continue }; try { ` +
      // Reading Handle opens it and keeps it, so the check and the kill are on the same process.
      "$p = [Diagnostics.Process]::GetProcessById($item[0]); $null = $p.Handle; " +
      "if ([Math]::Abs(($p.StartTime.ToUniversalTime() - $epoch).TotalMilliseconds - $item[1]) -lt 50) { $p.Kill() } } catch { } }",
  );
}

type ChildProcessModule = typeof import("node:child_process");
let guarded = false;

/**
 * Patchright ends a Chrome that won't close, and any still open as Node exits, with
 * `taskkill /pid <n> /T /F`. This makes that end the Chrome it started by its own handle instead;
 * Chrome's other processes leave when it does. Anything else is passed through. Call it before
 * loading Patchright.
 */
export function guardTreeKills(log: (message: string) => void = () => {}): void {
  if (guarded || process.platform !== "win32") return;
  const get = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  const module = get?.("node:child_process") as ChildProcessModule | undefined;
  if (!module) return;
  guarded = true;
  guardModule(module, log);
}

/** guardTreeKills for a given child_process module, so it can be tested without ending anything. */
export function guardModule(module: { spawn: ChildProcessModule["spawn"]; spawnSync: ChildProcessModule["spawnSync"] }, log: (message: string) => void = () => {}): void {
  const { spawn, spawnSync } = module;
  const ours = new Map<number, ChildProcess>();
  module.spawn = ((...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    const { pid } = child;
    if (pid) {
      ours.set(pid, child);
      child.once("exit", () => ours.delete(pid));
    }
    return child;
  }) as typeof spawn;
  module.spawnSync = ((...args: Parameters<typeof spawnSync>) => {
    const pid = /^taskkill \/pid (\d+) \/T \/F$/i.exec(String(args[0]))?.[1];
    if (!pid) return spawnSync(...args);
    const child = ours.get(Number(pid));
    if (child) child.kill();
    else log(`Left process ${pid} alone: it isn't one this plugin started`);
    return { pid: 0, output: [], stdout: "", stderr: "", status: 0, signal: null };
  }) as typeof spawnSync;
}
