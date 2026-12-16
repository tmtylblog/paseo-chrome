import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Account } from "./accounts";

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
