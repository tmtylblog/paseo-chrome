import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WINDOW_HELPER_SCRIPT } from "./window-helper-script";

export interface WindowInfo {
  hwnd: number;
  minimized: boolean;
  /** Dots per inch; 96 is 100% scaling. */
  dpi: number;
  /** Screen position of the page area in physical pixels, or null if Chrome didn't expose it. */
  origin: [number, number] | null;
}

/** A mouse step at a screen position in physical pixels. Every step carries the pointer's position. */
export type MouseStep =
  | { at: number; op: "move" | "down" | "up"; x: number; y: number }
  | { at: number; op: "wheel"; delta: number; x: number; y: number };

/** The window chores Agent Chrome needs from the OS. */
export interface WindowControl {
  find(title: string): Promise<WindowInfo | null>;
  restore(hwnd: number): Promise<{ minimized: boolean }>;
  activate(hwnd: number): Promise<void>;
  post(hwnd: number, steps: MouseStep[]): Promise<void>;
  /** Presses a shortcut as real keyboard input; the window must be in front. Virtual-key codes. */
  keys(hwnd: number, keys: number[]): Promise<void>;
  stop(): void;
}

const REQUEST_TIMEOUT_MS = 60_000;

/**
 * Drives the window helper (window-helper-script.ts), one PowerShell process kept running for the
 * daemon's lifetime so its C# is compiled once. The script is written to `dir` before it starts.
 */
export class PowerShellWindows implements WindowControl {
  private child: ChildProcess | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  constructor(
    private readonly dir: string,
    private readonly log: (message: string) => void = () => {},
  ) {}

  find(title: string) {
    return this.send("find", { title }) as Promise<WindowInfo | null>;
  }
  restore(hwnd: number) {
    return this.send("restore", { hwnd }) as Promise<{ minimized: boolean }>;
  }
  async activate(hwnd: number) {
    await this.send("activate", { hwnd });
  }
  async post(hwnd: number, steps: MouseStep[]) {
    if (steps.length) await this.send("post", { hwnd, steps });
  }
  async keys(hwnd: number, keys: number[]) {
    await this.send("keys", { hwnd, keys });
  }

  stop(): void {
    this.child?.kill();
    this.child = null;
    for (const { reject } of this.pending.values()) reject(new Error("The window helper stopped."));
    this.pending.clear();
  }

  private start(): ChildProcess {
    if (this.child && this.child.exitCode === null) return this.child;
    const script = join(this.dir, "window-helper.ps1");
    mkdirSync(this.dir, { recursive: true });
    let current = "";
    try {
      current = readFileSync(script, "utf8");
    } catch {}
    if (current !== WINDOW_HELPER_SCRIPT) writeFileSync(script, WINDOW_HELPER_SCRIPT);
    const child = spawn("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let buffered = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      buffered += chunk;
      let end: number;
      while ((end = buffered.indexOf("\n")) !== -1) {
        const line = buffered.slice(0, end).trim();
        buffered = buffered.slice(end + 1);
        if (!line) continue;
        try {
          const reply = JSON.parse(line) as { id: number; ok: boolean; result?: unknown; error?: string };
          const waiter = this.pending.get(reply.id);
          this.pending.delete(reply.id);
          if (reply.ok) waiter?.resolve(reply.result ?? null);
          else waiter?.reject(new Error(reply.error ?? "Window helper failed"));
        } catch {
          // Not a reply; PowerShell noise.
        }
      }
    });
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => this.log(`Agent Chrome window helper: ${chunk.trim()}`));
    child.on("exit", () => {
      if (this.child === child) this.child = null;
      for (const { reject } of this.pending.values()) reject(new Error("The window helper exited."));
      this.pending.clear();
    });
    this.child = child;
    return child;
  }

  private send(cmd: string, args: Record<string, unknown>): Promise<unknown> {
    const child = this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The window helper didn't answer '${cmd}'.`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      child.stdin!.write(JSON.stringify({ id, cmd, ...args }) + "\n");
    });
  }
}

/**
 * The account's window, ready for input: found, restored if it was minimised, and in front with
 * keyboard focus. Refuses if the window can't be found or won't come back from being minimised,
 * since input posted to a minimised window goes nowhere and a hidden page that receives input is a
 * giveaway.
 */
export async function readyWindow(windows: WindowControl, title: string): Promise<WindowInfo> {
  let info = await windows.find(title);
  if (!info) {
    throw new Error(`The "${title}" window isn't open. It may have been closed by hand; call use_account to open it again.`);
  }
  if (info.minimized) {
    const { minimized } = await windows.restore(info.hwnd);
    if (minimized) {
      throw new Error(`The "${title}" window is minimised and wouldn't restore. Restore it on the desktop, then try again.`);
    }
    info = (await windows.find(title)) ?? info;
  }
  await windows.activate(info.hwnd);
  return info;
}
