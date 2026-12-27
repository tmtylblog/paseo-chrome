import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Account } from "./accounts";
import type { Sqlite } from "./health";

/** The options Agent Chrome passes to Patchright's launchPersistentContext (see browser-types.ts). */
export interface LaunchOptions {
  channel: string;
  headless: boolean;
  viewport: null;
  chromiumSandbox: boolean;
  colorScheme: null;
  reducedMotion: null;
  forcedColors: null;
  /** Accepted by Patchright but not in its types: turns off focus emulation. */
  focusControl: boolean;
  ignoreDefaultArgs: string[];
  args: string[];
}

/** The title every window of an account's browser has, so it can be found and told apart. */
export function windowTitle(account: string): string {
  return `Agent Chrome - ${account}`;
}

/** This PC's name as Windows shows it, so agents can tell the user which PC to look at. */
export function pcName(): string {
  return process.env.COMPUTERNAME || hostname();
}

/**
 * Patchright's launch options for an account. These are what testing measured as matching an
 * untouched Chrome:
 *
 * - Google Chrome Stable, a visible window, and Chrome's own size, user agent and colour scheme.
 *   Playwright otherwise fakes a light colour scheme, which a dark-mode PC gives away.
 * - The sandbox on. Playwright turns it off by default, which shows a warning bar and is unsafe in a
 *   browser holding real logins.
 * - No focus emulation (`focusControl`): the page sees real window focus, and the input layer
 *   brings the window forward before acting.
 * - None of Playwright's defaults that make Chrome unlike an everyday install (no field trials,
 *   background networking off, a forced colour profile, third-party storage not partitioned).
 *   Chrome sync stays off.
 * - No `--test-type`. It hid the warning bar for the flag Patchright uses to keep
 *   navigator.webdriver false, but it also makes Chrome drop its Google speech voices, which is
 *   how Fingerprint.com told Agent Chrome from Google Chrome. Without it the bar shows on the tab
 *   Chrome opens at startup, so AccountBrowsers closes that tab before any page loads; new tabs
 *   don't get the bar.
 * - `--enable-unsafe-extension-debugging`, so AccountBrowsers can load its tab helper (tab-helper.ts)
 *   over the DevTools pipe. Only the pipe Agent Chrome holds can use it; pages can't see it.
 */
export function launchOptions(account: Account, { headless = false } = {}): LaunchOptions {
  return {
    channel: "chrome",
    headless,
    viewport: null,
    chromiumSandbox: true,
    colorScheme: null,
    reducedMotion: null,
    forcedColors: null,
    focusControl: true,
    ignoreDefaultArgs: [
      "--disable-field-trial-config",
      "--disable-background-networking",
      "--force-color-profile=srgb",
      `--disable-features=${PLAYWRIGHT_DISABLED_FEATURES.join(",")}`,
    ],
    args: [`--disable-features=${AGENT_CHROME_DISABLED_FEATURES.join(",")}`, `--window-name=${windowTitle(account.name)}`, "--enable-unsafe-extension-debugging"],
  };
}

/**
 * The `--disable-features` list Patchright 1.64.3 passes by default (its chromiumSwitches). It has
 * to match exactly for ignoreDefaultArgs to drop it; a test checks it against the installed
 * Patchright.
 */
export const PLAYWRIGHT_DISABLED_FEATURES = [
  "AvoidUnnecessaryBeforeUnloadCheckSync",
  "DestroyProfileOnBrowserClose",
  "DialMediaRouteProvider",
  "GlobalMediaControls",
  "HttpsUpgrades",
  "LensOverlay",
  "PaintHolding",
  "ThirdPartyStoragePartitioning",
  "BlockOriginHeaderModificationOnRedirect",
  "AvoidCorsURLLoaderRestartOnRedirect",
  "Translate",
  "AutoDeElevate",
  "OptimizationHints",
  "NetworkTimeServiceQuerying",
  "AimEnabled",
  "msForceBrowserSignIn",
  "msEdgeUpdateLaunchServicesPreferredVersion",
];

/**
 * Playwright's list minus ThirdPartyStoragePartitioning: everyday Chrome partitions third-party
 * storage, and a page can tell when it doesn't. (Playwright turns it off for request interception,
 * which Agent Chrome doesn't use.)
 */
export const AGENT_CHROME_DISABLED_FEATURES = PLAYWRIGHT_DISABLED_FEATURES.filter((feature) => feature !== "ThirdPartyStoragePartitioning");

/**
 * Marks the profile's last session as ended cleanly before Chrome starts on it, so Chrome doesn't
 * show its "Restore pages?" bubble. While it runs, Chrome keeps `profile.exit_type` at "Crashed" in
 * the profile's Preferences and only writes "Normal" when it closes cleanly, so a browser that was
 * killed (Paseo restarting, a crash, Task Manager) would open its next session with that bubble: a
 * window of its own, titled "Restore pages?". Old tabs aren't restored either way; this only sets
 * the two fields, and leaves a Preferences file it can't read as it is. True if it changed the file.
 *
 * Measured on Chrome 159 (PR #11): a hard-killed profile opened with the bubble; with these two
 * fields set first, it opened without it. `--hide-crash-restore-bubble` isn't used: a launch switch
 * is one more thing a page could notice, and this needs none.
 */
export function markCleanExit(dir: string): boolean {
  const file = join(dir, "Default", "Preferences");
  if (!existsSync(file)) return false;
  const prefs = JSON.parse(readFileSync(file, "utf8")) as { profile?: Record<string, unknown> };
  if (!prefs || typeof prefs !== "object") throw new Error("Preferences isn't a JSON object");
  const profile = (prefs.profile && typeof prefs.profile === "object" ? prefs.profile : (prefs.profile = {})) as Record<string, unknown>;
  if (profile.exit_type === "Normal" && profile.exited_cleanly === true) return false;
  profile.exit_type = "Normal";
  profile.exited_cleanly = true;
  writePreferences(file, prefs);
  return true;
}

/** Written next to it and renamed over it, so a failed write never leaves a broken Preferences. */
function writePreferences(file: string, prefs: object): void {
  const temporary = `${file}.agent-chrome-${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(prefs));
  renameSync(temporary, file);
}

/**
 * Sets where Chrome saves downloads, without asking each time, as its Settings page would. Done
 * before Chrome starts on the profile; one that has no Preferences yet gets them. True if it changed
 * anything.
 */
export function setDownloadFolder(dir: string, folder: string): boolean {
  const file = join(dir, "Default", "Preferences");
  const prefs = (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}) as Record<string, Record<string, unknown> | undefined>;
  if (!prefs || typeof prefs !== "object") throw new Error("Preferences isn't a JSON object");
  const { download, savefile } = prefs;
  if (download?.default_directory === folder && download.prompt_for_download === false && savefile?.default_directory === folder) return false;
  prefs.download = { ...download, default_directory: folder, prompt_for_download: false, directory_upgrade: true };
  prefs.savefile = { ...savefile, default_directory: folder };
  mkdirSync(join(dir, "Default"), { recursive: true });
  writePreferences(file, prefs);
  return true;
}

const CHROME_EPOCH_OFFSET_MS = 11_644_473_600_000;
const KEEP_SIGN_INS_MS = 30 * 24 * 60 * 60_000;

/**
 * Keeps the sign-ins that only last until the browser closes, which Chrome would drop as it starts:
 * Agent Chrome's browsers close with every Paseo restart, and some sites (Google Cloud, Apple
 * Developer) are a chore to sign in to again. While the profile is closed, its session cookies are
 * marked as lasting 30 days, as "Continue where you left off" would keep them. The site still
 * decides how long the sign-in itself is good for. Only expiry columns are touched; values, which
 * are encrypted, are never read. Returns how many were kept.
 *
 * Measured on Chrome 159: 25 of 25 restarts stayed signed in. Chrome's own way, the
 * --restore-last-session switch, isn't used: the window then loses its --window-name, and
 * Patchright sometimes hangs at launch waiting for a restored tab Chrome hasn't loaded. Setting the
 * preference in the profile doesn't work either, since Chrome protects it.
 */
export function keepSignIns(dir: string, sqlite: Sqlite | null, now = Date.now()): number {
  const file = join(dir, "Default", "Network", "Cookies");
  if (!sqlite || !existsSync(file)) return 0;
  const db = new sqlite.DatabaseSync(file);
  try {
    // Microseconds since 1601, more than a JavaScript number holds exactly.
    const expires = BigInt(now + KEEP_SIGN_INS_MS + CHROME_EPOCH_OFFSET_MS) * 1000n;
    return Number(db.prepare("UPDATE cookies SET is_persistent = 1, has_expires = 1, expires_utc = ? WHERE is_persistent = 0").run(expires).changes);
  } finally {
    db.close();
  }
}

/**
 * Gives a new profile the account's name and a strong theme colour before Chrome first opens it, so
 * its window is easy to tell apart. Existing profiles are left as they are.
 */
export function seedProfile(dir: string, account: Account): void {
  if (existsSync(join(dir, "Default"))) return;
  mkdirSync(join(dir, "Default"), { recursive: true });
  // SkColor is stored as a signed 32-bit integer. Variant 3 is Chrome's "vibrant".
  const argb = (0xff000000 | parseInt(account.color.slice(1), 16)) | 0;
  const theme = { user_color: argb, user_color2: argb, color_variant: 3, color_variant2: 3 };
  writeFileSync(join(dir, "Default", "Preferences"), JSON.stringify({ profile: { name: account.name }, browser: { theme } }));
  writeFileSync(
    join(dir, "Local State"),
    JSON.stringify({ profile: { info_cache: { Default: { name: account.name, is_using_default_name: false } } } }),
  );
}
