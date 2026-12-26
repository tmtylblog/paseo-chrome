// A Claude Code PreToolUse hook that keeps agents from opening Google's ad screens in browsers this
// plugin doesn't control: Claude in Chrome, Claude's own browser, Paseo's and Playwright's. The
// plugin's own tools check for themselves (plugin/server/ad-screens.ts, whose list this repeats;
// test/ad-screens-hook.test.ts keeps the two the same). hooks/install.mjs adds it to the settings.
//
// It sees what a tool is asked to do, not where a tab ends up, so it stops an agent going to such a
// page but not a click on a link that leads there.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const REFUSAL = "Google bans agents here. Use the API, or ask a person.";

/** The tools it's for, as a hook matcher. */
export const MATCHER = "mcp__([Cc]laude[-_]in[-_][Cc]hrome|Claude_Browser|.*[Pp]laywright.*)__.*|mcp__paseo__browser_.*";

const HOSTS = [
  "admanager.google.com",
  "ads.google.com",
  "adwords.google.com",
  "adsense.google.com",
  "admob.google.com",
  "apps.admob.com",
  "campaignmanager.google.com",
  "ddm.google.com",
  "displayvideo.google.com",
  "searchads.google.com",
  "realtimebidding.google.com",
];
const GOOGLE_PATHS = /^\/(?:authorizedbuyers|adsense|admanager|dfp|adx|dfa|ddm|doubleclick)(?:\/|$)|^\/ads\/?$/i;

export function isAdScreen(value) {
  if (typeof value !== "string") return false;
  // These tools also take an address without its https://.
  const text = value.trim();
  let at;
  try {
    at = new URL(/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text) ? text : `https://${text}`);
    if (at.protocol === "blob:") at = new URL(at.pathname);
  } catch {
    return false;
  }
  const host = at.hostname.replace(/\.+$/, "");
  if (HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return true;
  return (host === "google.com" || host === "www.google.com") && GOOGLE_PATHS.test(at.pathname);
}

/** Whether a call opens an ad screen: by its address, or by a script that names one. */
export function opensAdScreen(tool, input) {
  const script = /javascript|evaluate|run_code|script/i.test(tool);
  const check = (value, key) => {
    if (typeof value === "string") {
      if (/^(?:url|urls|uri|href)$/i.test(key)) return isAdScreen(value);
      return script && (value.match(/https?:\/\/[^\s"'`<>\\)]+/gi) ?? []).some(isAdScreen);
    }
    if (Array.isArray(value)) return value.some((item) => check(item, key));
    if (value && typeof value === "object") return Object.entries(value).some(([k, v]) => check(v, k));
    return false;
  };
  return check(input, "");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { tool_name: tool = "", tool_input: input = {} } = JSON.parse(readFileSync(0, "utf8"));
  if (opensAdScreen(tool, input)) {
    // Exit code 2 refuses the call and shows the agent why.
    console.error(REFUSAL);
    process.exitCode = 2;
  }
}
