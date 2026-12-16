import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { agentChromeHome } from "./accounts";

/**
 * How Agent Chrome treats the desktop on this PC.
 *
 * - `front` (the default): an account's window is brought to the front, with keyboard focus,
 *   before each action, so pages see real focus. For PCs nobody works at.
 * - `never`: Agent Chrome never brings a window to the front or takes keyboard focus, for a PC
 *   someone is using. Tabs open in the background in the account's one window and are switched to
 *   with the tab helper, which doesn't activate the window; mouse paths still go to the window as Windows messages, but presses and the wheel go over DevTools (a posted press
 *   makes Chrome ask Windows for the foreground, and a posted wheel lands on whatever window is
 *   under the pointer). autofill_login isn't available.
 */
export type FocusMode = "front" | "never";

export interface PcSettingsValues {
  focus: FocusMode;
}

const DEFAULTS: PcSettingsValues = { focus: "front" };

/**
 * This PC's own Agent Chrome settings, `%LOCALAPPDATA%\AgentChrome\settings.json`, kept apart
 * from the accounts list so a shared list can't change them. Re-read when it changes. A missing
 * file means the defaults; one that can't be read means `focus: "never"`, the cautious side.
 */
export class PcSettings {
  readonly file: string;
  private cached: { mtimeMs: number; values: PcSettingsValues } | null = null;

  constructor(private readonly log: (message: string) => void = () => {}) {
    this.file = join(agentChromeHome(), "settings.json");
  }

  get(): PcSettingsValues {
    if (!existsSync(this.file)) return DEFAULTS;
    let mtimeMs: number;
    try {
      mtimeMs = statSync(this.file).mtimeMs;
    } catch {
      return DEFAULTS;
    }
    if (this.cached?.mtimeMs === mtimeMs) return this.cached.values;
    let values: PcSettingsValues;
    try {
      values = parsePcSettings(JSON.parse(readFileSync(this.file, "utf8")));
      this.log(`Agent Chrome: this PC's focus setting is "${values.focus}"`);
    } catch (error) {
      // Someone wrote this file on purpose; the cautious reading of a broken one is the quiet mode.
      values = { focus: "never" };
      this.log(`Agent Chrome: ${this.file} can't be used (${error instanceof Error ? error.message : String(error)}); treating focus as "never"`);
    }
    this.cached = { mtimeMs, values };
    return values;
  }

  /** True when Agent Chrome must never bring a window forward or take keyboard focus. */
  focusNever(): boolean {
    return this.get().focus === "never";
  }
}

export function parsePcSettings(raw: unknown): PcSettingsValues {
  const { focus } = (raw ?? {}) as Record<string, unknown>;
  if (focus !== undefined && focus !== "front" && focus !== "never") throw new Error('"focus" must be "front" or "never"');
  return { focus: (focus as FocusMode | undefined) ?? DEFAULTS.focus };
}
