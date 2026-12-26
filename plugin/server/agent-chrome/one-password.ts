import { existsSync } from "node:fs";
import { cp, mkdir, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { agentChromeHome, profileDir } from "./accounts";
import type { BrowserContext, Page } from "./browser-types";

/** 1Password's ID in the Chrome Web Store, which its files carry with them. */
export const ONE_PASSWORD_ID = "aeblfdkhhhdcdjpifhhbdiojplfjncoa";

/** How long its welcome tab may take to appear after it's loaded into a new profile. */
const WELCOME_MS = 20_000;

const installedIn = (profile: string) => join(profile, "Default", "Extensions", ONE_PASSWORD_ID);

function newer(a: string, b: string): number {
  const parts = (v: string) => v.split(/[._]/).map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

/** The newest 1Password installed in any account's profile on this PC, or null. */
async function newest(): Promise<{ version: string; path: string } | null> {
  const profiles = dirname(profileDir("x"));
  const found: { version: string; path: string }[] = [];
  for (const name of await readdir(profiles).catch(() => [])) {
    const dir = installedIn(join(profiles, name));
    for (const version of await readdir(dir).catch(() => [])) {
      if (/^\d/.test(version) && existsSync(join(dir, version, "manifest.json"))) found.push({ version, path: join(dir, version) });
    }
  }
  return found.sort((a, b) => newer(b.version, a.version))[0] ?? null;
}

/**
 * A copy of 1Password's files that Chrome will load, in Agent Chrome's own folder, one per version.
 * It's program files only: what someone is signed in to is kept elsewhere in a profile and is never
 * copied. Chrome refuses a folder with the store's `_metadata` in it, so that's left out.
 */
async function copyOf(source: { version: string; path: string }): Promise<string> {
  const folder = join(agentChromeHome(), "1Password");
  const target = join(folder, source.version);
  if (existsSync(join(target, "manifest.json"))) return target;
  const part = `${target}.${process.pid}.tmp`;
  await mkdir(folder, { recursive: true });
  await rm(part, { recursive: true, force: true });
  await cp(source.path, part, { recursive: true, filter: (from) => from !== join(source.path, "_metadata") });
  await rename(part, target);
  // Older copies may still be in use by a browser; Windows then keeps them until next time.
  for (const name of await readdir(folder)) if (name !== source.version) await rm(join(folder, name), { recursive: true, force: true }).catch(() => undefined);
  return target;
}

/**
 * Makes sure a browser has 1Password: a profile it was never installed in, or was removed from, gets
 * a copy of the one another account on this PC has. The scratch profile is wiped each time it
 * starts, so it gets one every time. One that's installed but switched off is left as it is.
 *
 * `closing` is told about the welcome tab 1Password opens in a new profile before it's closed; it's
 * only closed when `tidy` (scratch), since in an account it's where the user signs in to it.
 */
export async function ensureOnePassword(context: BrowserContext, dir: string, options: { tidy: boolean; closing: (page: Page) => void }): Promise<"has it" | "added" | "none to copy"> {
  if (existsSync(installedIn(dir))) return "has it";
  const source = await newest();
  if (!source) return "none to copy";
  const path = await copyOf(source);
  const session = await context.browser()?.newBrowserCDPSession();
  if (!session) throw new Error("no browser-level DevTools session");
  let id: string;
  try {
    ({ id } = (await session.send("Extensions.loadUnpacked", { path })) as { id: string });
  } finally {
    await session.detach().catch(() => undefined);
  }
  if (options.tidy) void closeWelcome(context, `chrome-extension://${id}/`, options.closing).catch(() => undefined);
  return "added";
}

async function closeWelcome(context: BrowserContext, prefix: string, closing: (page: Page) => void): Promise<void> {
  for (let waited = 0; waited < WELCOME_MS; waited += 200) {
    const page = context.pages().find((p) => !p.isClosed() && p.url().startsWith(prefix) && /welcome/i.test(p.url()));
    if (page && context.pages().some((p) => p !== page && !p.isClosed())) {
      closing(page);
      await page.close();
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/**
 * Takes 1Password's own menus off the page, for a browser where only the user may fill logins with
 * it (scratch): before every agent action, so there's nothing for it to click, choose with the keys
 * or read. They come back when the user next goes to a field.
 */
export async function hideOnePassword(page: Page): Promise<void> {
  const script = `(() => { for (const el of document.querySelectorAll("com-1password-menu, com-1password-modal, com-1password-notification")) el.remove(); })()`;
  await Promise.all(page.frames().map((frame) => frame.evaluate(script).catch(() => undefined)));
}
