import { randomBytes } from "node:crypto";
import { access, copyFile, mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { agentChromeHome } from "./accounts";
import type { Download } from "./browser-types";

/** How long the shared folder may take to answer before it counts as out of reach. */
const REACH_MS = 5_000;
/** How often files still waiting on this PC are tried again. */
const RETRY_MS = 60_000;
/** How long a reply waits for a download its agent has under way. */
const REPLY_WAIT_MS = 5_000;
/** A finished download its agent never came back to hear about is forgotten after this long. */
const FORGET_MS = 60 * 60_000;

/** One download, for the agent whose tab it came from. */
interface Entry {
  name: string;
  /** callerKey of that agent, or null for a tab the user opened. */
  by: string | null;
  account: string;
  at: number;
  state: "saving" | "saved" | "waiting" | "failed";
  /** Where the file is now. */
  path: string;
  error: string;
  told: boolean;
}

/**
 * Keeps what's downloaded in Agent Chrome. Patchright has Chrome save every download under a random
 * name in a temporary folder that's deleted when the browser closes, so without this nothing a
 * person or an agent downloads is ever found again.
 *
 * A finished file is moved out of there at once, under its own name, to a folder on this PC
 * (`inbox`), and from there to the folder everyone looks in (`folder`), which may be on another
 * computer. If that can't be reached the file waits in the inbox and is tried again every minute.
 * Nothing is ever overwritten: a second "invoice.pdf" becomes "invoice (1).pdf", also when two PCs
 * save one at the same moment.
 */
export class Downloads {
  private readonly entries: Entry[] = [];
  private readonly saving = new Set<Promise<void>>();
  private moving: Promise<void> = Promise.resolve();
  private probe: Promise<boolean> | null = null;
  private timer: NodeJS.Timeout | null = null;
  readonly inbox: string;

  constructor(
    private readonly shared: () => string | null,
    private readonly log: (message: string) => void = () => {},
    options: { inbox?: string } = {},
  ) {
    this.inbox = options.inbox ?? join(agentChromeHome(), "Downloads");
  }

  /** Where downloads end up. */
  folder(): string {
    return this.shared() ?? join(homedir(), "Downloads", "Paseo Browser Downloads");
  }

  start(): void {
    void this.moveWaiting();
    this.timer = setInterval(() => void this.moveWaiting(), RETRY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** A download has begun. */
  take(download: Download, account: string, by: string | null): void {
    const entry: Entry = { name: safeName(download.suggestedFilename()), by, account, at: Date.now(), state: "saving", path: "", error: "", told: false };
    this.entries.push(entry);
    const saving = this.keep(download, entry)
      .catch((error: unknown) => {
        entry.state = "failed";
        entry.error = String(error instanceof Error ? error.message : error).split("\n")[0];
      })
      .then(() => {
        if (entry.state === "failed") this.log(`Agent Chrome couldn't save a ${account} download: ${entry.error}`);
        this.saving.delete(saving);
      });
    this.saving.add(saving);
  }

  private async keep(download: Download, entry: Entry): Promise<void> {
    // Resolves when it's finished, one way or the other.
    const failure = await download.failure();
    if (failure) throw new Error(failure === "canceled" ? "it was cancelled" : failure);
    const temporary = await download.path();
    await mkdir(this.inbox, { recursive: true });
    entry.path = await place(temporary, this.inbox, entry.name);
    // Still "saving" until that's settled: a path the file is about to leave is no use to the agent.
    await this.moveWaiting();
    if (entry.path.startsWith(this.inbox)) entry.state = "waiting";
  }

  /** Moves files from the inbox to the folder; whatever can't be moved now stays for the next try. */
  moveWaiting(): Promise<void> {
    this.moving = this.moving.then(() => this.move()).catch((error: unknown) => this.log(`Agent Chrome couldn't move its downloads: ${String(error).split("\n")[0]}`));
    return this.moving;
  }

  private async move(): Promise<void> {
    const names = (await readdir(this.inbox).catch(() => [])).filter((name) => !name.endsWith(".tmp"));
    if (!names.length) return;
    const folder = this.folder();
    if (!(await this.reachable(folder))) {
      this.log(`Agent Chrome can't reach ${folder}; ${names.length} download${names.length === 1 ? " waits" : "s wait"} in ${this.inbox}`);
      return;
    }
    for (const name of names) {
      const from = join(this.inbox, name);
      const entry = this.entries.find((e) => e.path === from);
      try {
        const path = await place(from, folder, name);
        if (entry) Object.assign(entry, { path, state: "saved" });
        this.log("Agent Chrome saved a download to the downloads folder");
      } catch (error) {
        this.log(`Agent Chrome couldn't move a download to ${folder}: ${String(error).split("\n")[0]}`);
      }
    }
  }

  /** A computer that's off can take a minute to say so; one question at a time, and not for long. */
  private reachable(folder: string): Promise<boolean> {
    this.probe ??= mkdir(folder, { recursive: true })
      .then(() => access(folder))
      .then(
        () => true,
        () => false,
      )
      .finally(() => {
        this.probe = null;
      });
    return within(this.probe, REACH_MS).then((answer) => answer ?? false);
  }

  /** Waits for downloads under way, so closing the browsers doesn't delete them half-moved. */
  async settle(waitMs: number): Promise<void> {
    await within(Promise.all(this.saving), waitMs);
  }

  /**
   * What an agent should hear about its downloads with its next reply, once each. Gives one that's
   * under way a few seconds to finish.
   */
  async note(by: string, waitMs = REPLY_WAIT_MS): Promise<string> {
    const mine = () => this.entries.filter((e) => e.by === by && !e.told);
    for (let waited = 0; waited < waitMs && mine().some((e) => e.state === "saving"); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    const lines = mine().map((e) => {
      if (e.state !== "saving") e.told = true;
      if (e.state === "saved") return `Downloaded: ${e.path}`;
      if (e.state === "waiting") return `Downloaded: ${e.path} (it moves to ${this.folder()} once that can be reached)`;
      if (e.state === "failed") return `The download of ${e.name} failed: ${e.error}`;
      return `Still downloading: ${e.name}. It will be in ${this.folder()}.`;
    });
    const old = Date.now() - FORGET_MS;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i];
      if (e.state !== "saving" && (e.told || e.at < old)) this.entries.splice(i, 1);
    }
    return lines.length ? `\n\n${lines.join("\n")}` : "";
  }
}

/** Resolves to null if `promise` takes longer than `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([promise, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);
}

/** A site's own name for a file, made safe to use as one here: a name only, never a path. */
export function safeName(suggested: string): string {
  const name = suggested
    .replace(/^.*[\\/]/, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"|?*\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "_")
    .replace(/[. ]+$/, "")
    .trim();
  if (!name || /^\.+$/.test(name)) return "download";
  const ext = extname(name).slice(0, 20);
  const stem = name.slice(0, name.length - extname(name).length).slice(0, 150);
  // Windows keeps these names for devices, with any extension.
  return (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(stem.split(".")[0]) ? `_${stem}` : stem) + ext;
}

/**
 * Moves the file at `from` into `folder` as `name`, or "name (1)" and so on if that's taken. The
 * name is claimed first with an empty file, which only one can do, and the file then takes its
 * place whole, so nobody ever sees half of one.
 */
export async function place(from: string, folder: string, name: string): Promise<string> {
  const { size } = await stat(from);
  const part = join(folder, `.${randomBytes(8).toString("hex")}.tmp`);
  let moved = false;
  try {
    // Instant on the same disk; to another one it has to be copied.
    await rename(from, part);
    moved = true;
  } catch {
    await copyFile(from, part);
  }
  try {
    if ((await stat(part)).size !== size) throw new Error("the copy isn't complete");
    const ext = extname(name);
    const stem = name.slice(0, name.length - ext.length);
    for (let n = 0; n < 10_000; n++) {
      const target = join(folder, n === 0 ? name : `${stem} (${n})${ext}`);
      try {
        await (await open(target, "wx")).close();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
      try {
        await rename(part, target);
      } catch (error) {
        await rm(target, { force: true });
        throw error;
      }
      if (!moved) await rm(from, { force: true });
      return target;
    }
    throw new Error(`there are too many files called ${name}`);
  } catch (error) {
    if (moved) await rename(part, from).catch(() => undefined);
    else await rm(part, { force: true }).catch(() => undefined);
    throw error;
  }
}
