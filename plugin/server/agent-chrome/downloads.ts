import { randomBytes } from "node:crypto";
import { access, copyFile, mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { agentChromeHome } from "./accounts";
import type { BrowserContext, CDPSession, Page } from "./browser-types";

/** How long the shared folder may take to answer before it counts as out of reach. */
const REACH_MS = 5_000;
/** How often files still waiting on this PC are tried again. */
const RETRY_MS = 60_000;
/** How long a reply waits for a download its agent has under way. */
const REPLY_WAIT_MS = 5_000;
/** A finished download its agent never came back to hear about is forgotten after this long. */
const FORGET_MS = 60 * 60_000;
/** The folder in the inbox that Chrome saves in while the shared folder can't be reached. */
const PARTIAL = ".partial";

/** DevTools' Browser.downloadProgress. */
interface Progress {
  guid: string;
  state: "inProgress" | "completed" | "canceled";
  receivedBytes: number;
  totalBytes: number;
  filePath?: string;
}

/** One download, for the agent whose tab it came from. */
interface Entry {
  name: string;
  url: string;
  account: string;
  at: number;
  /** DevTools' ID for it, once DevTools has announced it. */
  guid: string | null;
  /** Whether Patchright has announced it, which is what says whose tab it came from. */
  placed: boolean;
  /** callerKey of that agent, or null for a tab the user opened. */
  by: string | null;
  state: "saving" | "saved" | "waiting" | "failed";
  /** All of it is here but Chrome hasn't let it through: it's asking whether to keep it. */
  held: boolean;
  /** Where the file is now. */
  path: string;
  error: string;
  told: boolean;
  /** The agent has heard that it isn't finished; it's next told when it is. */
  mentioned: boolean;
}

/** An account's browser, and whether Chrome saves straight into the folder there. */
interface Source {
  account: string;
  session: CDPSession;
  direct: boolean | null;
}

/**
 * Keeps what's downloaded in Agent Chrome. Patchright has Chrome save every download under a random
 * name in a temporary folder that's deleted when the browser closes, so without this nothing a
 * person or an agent downloads is ever found again.
 *
 * Normally Chrome saves straight into the folder everyone looks in (`folder`, which may be on
 * another computer) as it would in an ordinary Chrome, so its own Downloads list is right too. The
 * folder is a setting in the profile (setDownloadFolder in launch.ts). DevTools could name one
 * instead, but Chrome then overwrites files of the same name.
 *
 * While that folder can't be reached, Chrome saves to one on this PC under a random name, and the
 * file is put in `inbox` under its own; it's tried again every minute. Its line in Chrome's own
 * list then says "Deleted", since the file has moved. Nothing is ever overwritten either way: a
 * second "invoice.pdf" becomes "invoice (1).pdf".
 */
export class Downloads {
  private readonly entries: Entry[] = [];
  private readonly sources = new Set<Source>();
  private moving: Promise<void> = Promise.resolve();
  private probe: Promise<boolean> | null = null;
  private timer: NodeJS.Timeout | null = null;
  readonly inbox: string;
  /** Where Chrome saves while the folder can't be reached. */
  private readonly partial: string;

  constructor(
    private readonly shared: () => string | null,
    private readonly log: (message: string) => void = () => {},
    options: { inbox?: string } = {},
  ) {
    this.inbox = options.inbox ?? join(agentChromeHome(), "Downloads");
    this.partial = join(this.inbox, PARTIAL);
  }

  /** Where downloads end up. */
  folder(): string {
    return resolve(this.shared() ?? join(homedir(), "Downloads", "Paseo Browser Downloads"));
  }

  start(): void {
    void this.moveWaiting();
    this.timer = setInterval(() => {
      void this.moveWaiting();
      for (const source of this.sources) void this.choose(source);
    }, RETRY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Takes over the downloads of a browser that has just started. `downloader` says which agent is
   * using a page. DevTools says where a file went, and Patchright which page it came from; they
   * announce each download within a moment of each other, in either order.
   */
  async attach(context: BrowserContext, account: string, downloader: (page: Page) => string | null): Promise<void> {
    const session = await context.browser()?.newBrowserCDPSession();
    if (!session) throw new Error("no browser-level DevTools session");
    const source: Source = { account, session, direct: null };
    session.on("Browser.downloadWillBegin", (event) => {
      const { guid, url, suggestedFilename } = event as { guid: string; url: string; suggestedFilename: string };
      this.entry(account, url, suggestedFilename, (e) => e.guid === null).guid = guid;
    });
    session.on("Browser.downloadProgress", (event) => void this.progress(source, event as Progress));
    context.on("download", (download) => {
      const entry = this.entry(account, download.url(), download.suggestedFilename(), (e) => !e.placed);
      entry.placed = true;
      entry.by = downloader(download.page());
    });
    context.on("close", () => this.sources.delete(source));
    this.sources.add(source);
    await this.choose(source);
  }

  /** The entry the other announcement of this download made, or a new one. */
  private entry(account: string, url: string, suggested: string, open: (entry: Entry) => boolean): Entry {
    const name = safeName(suggested);
    const found = this.entries.find((e) => e.account === account && e.url === url && e.name === name && open(e));
    if (found) return found;
    const entry: Entry = { name, url, account, at: Date.now(), guid: null, placed: false, by: null, state: "saving", held: false, path: "", error: "", told: false, mentioned: false };
    this.entries.push(entry);
    return entry;
  }

  /** Has Chrome save straight into the folder, or on this PC while that can't be reached. */
  private async choose(source: Source): Promise<void> {
    const direct = await this.reachable(this.folder());
    if (source.direct === direct || !this.sources.has(source)) return;
    try {
      if (!direct) await mkdir(this.partial, { recursive: true });
      await source.session.send("Browser.setDownloadBehavior", direct ? { behavior: "default", eventsEnabled: true } : { behavior: "allowAndName", downloadPath: this.partial, eventsEnabled: true });
      if (!direct) this.log(`Agent Chrome can't reach ${this.folder()}; ${source.account} downloads wait in ${this.inbox}`);
      source.direct = direct;
    } catch (error) {
      if (this.sources.has(source)) this.log(`Agent Chrome couldn't set where ${source.account} downloads go: ${firstLine(error)}`);
    }
  }

  private async progress(source: Source, { guid, state, receivedBytes, totalBytes, filePath }: Progress): Promise<void> {
    const entry = this.entries.find((e) => e.guid === guid);
    if (!entry || entry.state !== "saving") return;
    if (state === "inProgress") {
      entry.held = totalBytes > 0 && receivedBytes >= totalBytes;
      return;
    }
    try {
      if (state !== "completed") {
        const lost = source.direct === true && !(await this.reachable(this.folder()));
        if (lost) await this.choose(source);
        throw new Error(lost ? "the downloads folder can't be reached. Download it again: it will wait on this PC until it can be" : "it was cancelled or cut off");
      }
      const path = filePath || join(this.partial, guid);
      if (resolve(path).startsWith(this.partial)) {
        entry.path = await place(path, this.inbox, entry.name);
        // Still "saving" until that's settled: a path the file is about to leave is no use to the agent.
        await this.moveWaiting();
        if (entry.path.startsWith(this.inbox)) entry.state = "waiting";
        return;
      }
      Object.assign(entry, { path, state: "saved" });
      this.log("Agent Chrome saved a download to the downloads folder");
    } catch (error) {
      Object.assign(entry, { state: "failed", error: firstLine(error) });
      this.log(`Agent Chrome couldn't save a ${entry.account} download: ${entry.error}`);
    }
  }

  /** Moves files from the inbox to the folder; whatever can't be moved now stays for the next try. */
  moveWaiting(): Promise<void> {
    this.moving = this.moving.then(() => this.move()).catch((error: unknown) => this.log(`Agent Chrome couldn't move its downloads: ${String(error).split("\n")[0]}`));
    return this.moving;
  }

  private async move(): Promise<void> {
    const names = (await readdir(this.inbox).catch(() => [])).filter((name) => !name.endsWith(".tmp") && name !== PARTIAL);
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
    // One Chrome is asking the user about may never finish.
    for (let waited = 0; waited < waitMs && this.entries.some((e) => e.state === "saving" && !e.held); waited += 50) await new Promise((done) => setTimeout(done, 50));
  }

  /**
   * What an agent should hear about its downloads with its next reply, once each. Gives one that's
   * under way a few seconds to finish.
   */
  async note(by: string, waitMs = REPLY_WAIT_MS): Promise<string> {
    const mine = () => this.entries.filter((e) => e.by === by && !e.told);
    for (let waited = 0; waited < waitMs && mine().some((e) => e.state === "saving" && !e.mentioned); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    const lines = mine().filter((e) => e.state !== "saving" || !e.mentioned).map((e) => {
      if (e.state !== "saving") e.told = true;
      else e.mentioned = true;
      if (e.state === "saved") return `Downloaded: ${e.path}`;
      if (e.state === "waiting") return `Downloaded: ${e.path} (it moves to ${this.folder()} once that can be reached)`;
      if (e.state === "failed") return `The download of ${e.name} failed: ${e.error}`;
      if (e.held) return `${e.name} has arrived, but Chrome is asking whether to keep it. Only the user can answer that, in this browser's Downloads: ask them, and don't answer it yourself.`;
      return `Still downloading: ${e.name}. It will be in ${this.folder()}; a later reply says when.`;
    });
    const old = Date.now() - FORGET_MS;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i];
      if (e.state !== "saving" && (e.told || e.at < old)) this.entries.splice(i, 1);
    }
    return lines.length ? `\n\n${lines.join("\n")}` : "";
  }
}

function firstLine(error: unknown): string {
  return String(error instanceof Error ? error.message : error).split("\n")[0];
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
