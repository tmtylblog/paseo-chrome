/**
 * Google's ad platform screens, which agents may not open, read or act in, in any browser this
 * plugin gives them. From January 2027 Google's platform policies ban AI agents and agentic browsers
 * from Ad Manager, Campaign Manager 360, Display & Video 360, Search Ads 360 and Authorized Buyers.
 * Google Ads, AdSense and AdMob aren't named there and are included to be safe. The APIs are allowed.
 *
 * Only agents' calls come through here, so the user's own use of these pages doesn't change.
 *
 * Left alone on purpose: Analytics, Search Console, Merchant Center, Play, Google Cloud, the Google
 * sign-in pages (which all Google products share) and the public product and help pages.
 */
export const AD_SCREEN_REFUSAL = "Google bans agents here. Use the API, or ask a person.";

/** What agents see in place of such a page's address in a list of tabs. */
export const AD_SCREEN_LABEL = "(a Google ad screen, off limits to agents)";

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
  // Authorized Buyers has no address of its own; the rest of it is under google.com, below.
  "realtimebidding.google.com",
];

/** The screens under google.com itself, most of which lead to the addresses above. */
const GOOGLE_PATHS = /^\/(?:authorizedbuyers|adsense|admanager|dfp|adx|dfa|ddm|doubleclick)(?:\/|$)|^\/ads\/?$/i;

/** Whether agents must stay off the page at `url`. */
export type OffLimits = (url: unknown) => boolean;

export const isAdScreen: OffLimits = (url) => {
  if (typeof url !== "string") return false;
  let at: URL;
  try {
    at = new URL(url.trim());
    // A page made by another carries that one's address inside its own.
    if (at.protocol === "blob:") at = new URL(at.pathname);
  } catch {
    return false;
  }
  // "ads.google.com." is the same site to Chrome.
  const host = at.hostname.replace(/\.+$/, "");
  if (HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return true;
  return (host === "google.com" || host === "www.google.com") && GOOGLE_PATHS.test(at.pathname);
};
