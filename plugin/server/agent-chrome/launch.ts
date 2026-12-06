import { existsSync, mkdirSync, writeFileSync } from "node:fs";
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
 * - `--test-type`, which stops Chrome showing a warning bar for the flag Patchright uses to keep
 *   navigator.webdriver false. It isn't visible to pages.
 * - None of Playwright's defaults that make Chrome unlike an everyday install (no field trials,
 *   background networking off, a forced colour profile). Chrome sync stays off.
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
    ignoreDefaultArgs: ["--disable-field-trial-config", "--disable-background-networking", "--force-color-profile=srgb"],
    args: ["--test-type", `--window-name=${windowTitle(account.name)}`],
  };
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
