import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { guardTreeKills } from "../end-process";
import type { Chromium } from "./browser-types";

/** This plugin's ID in Paseo's config, from paseo-plugin.json. */
const PLUGIN_ID = "real-chrome";
/** Kept out of any literal import or require, so Paseo's compiler doesn't follow it (see browser-types.ts). */
const PACKAGE = ["patch", "right"].join("");

/**
 * The plugin's own directory. Paseo runs the plugin from a compiled bundle and tells it nothing
 * about where it lives, so this reads the path Paseo was configured with
 * (`plugins["real-chrome"].path` in `<paseo home>/config.json`). `AGENT_CHROME_PLUGIN_DIR`
 * overrides it.
 */
export function pluginDirectory(paseoHome: string): string | null {
  const override = process.env.AGENT_CHROME_PLUGIN_DIR;
  if (override) return override;
  try {
    const config = JSON.parse(readFileSync(join(paseoHome, "config.json"), "utf8")) as { plugins?: Record<string, { path?: unknown }> };
    const path = config.plugins?.[PLUGIN_ID]?.path;
    return typeof path === "string" && path ? path : null;
  } catch {
    return null;
  }
}

/**
 * Loads Patchright from the plugin's node_modules at runtime. It isn't bundled: Paseo's bundle
 * can't hold it (it reads its own files from disk), and its `require` only reaches Paseo's own
 * packages, so this builds a require rooted in the plugin directory.
 */
export function loadPatchright(paseoHome: string): Chromium {
  const directory = pluginDirectory(paseoHome);
  if (!directory) throw new Error(`Agent Chrome can't find this plugin's folder in ${join(paseoHome, "config.json")}.`);
  const anchor = join(directory, "package.json");
  if (!existsSync(anchor)) throw new Error(`Agent Chrome expected the plugin at ${directory}, but there's no package.json there.`);
  guardTreeKills((message) => console.log(message));
  const load = createRequire(anchor);
  let module: { chromium?: Chromium };
  try {
    module = load(PACKAGE) as { chromium?: Chromium };
  } catch (error) {
    throw new Error(`Agent Chrome couldn't load Patchright from ${directory}; run npm ci there. (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`);
  }
  if (!module.chromium) throw new Error("Patchright loaded without a chromium export.");
  return module.chromium;
}
