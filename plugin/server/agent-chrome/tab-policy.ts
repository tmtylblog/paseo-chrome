/**
 * The rules for sharing, sleeping and closing Agent Chrome's tabs, with no browser in them so they
 * can be tested on their own. tab-keeper.ts applies them.
 *
 * - A tab stays open as long as the Paseo session that opened it does. Idle, it's put to sleep.
 * - Sites that are a chore to sign in to (keep-open sites) keep one tab per account, always, shared
 *   by whichever session needs it.
 * - A tab whose session has ended is reused for the same site, or closed a little later.
 * - Tabs the user opened, or was handed with show_window, are left alone.
 */

const MINUTE = 60_000;
/** A tab somebody else used this recently isn't free, even between that agent's turns. */
export const HOLD_MS = 10 * MINUTE;
/** The same for agents made before sessions were identified, whose turns can't be followed. */
export const HOLD_UNKNOWN_MS = 30 * MINUTE;
/** An agent's own keep-open tab isn't reused for another page this soon, so two calls at once don't share it. */
export const OWN_HOLD_MS = 30_000;
/** Idle this long, a tab is put to sleep. */
export const SLEEP_AFTER_MS = 30 * MINUTE;
/** A tab is closed this long after its session ended. */
export const CLOSE_AFTER_MS = 10 * MINUTE;

/** Who is calling: the project always, the Paseo session (workspace) and agent when known. */
export interface Caller {
  project: string;
  session: string | null;
  agent: string | null;
}

/** A tab with something typed or unsaved in it is left alone this long, unless what was typed has gone. */
export const TYPED_MS = 24 * 60 * MINUTE;
/** Agents made before sessions were identified can't be followed, so their tabs close after this long unused. */
export const FORGOTTEN_MS = 7 * 24 * 60 * MINUTE;

/** Tells one agent from another; agents made before they were identified share their project's key. */
export function callerKey(caller: Caller): string {
  return caller.agent ?? `project:${caller.project}`;
}

/** What the rules need to know about a tab. */
export interface TabFacts {
  id: number;
  account: string;
  url: string;
  /** The project that opened it, or null for a tab the user opened. */
  owner: string | null;
  /** The Paseo session it's kept open for, or null when that isn't known. */
  session: string | null;
  /** callerKey of the agent that last used it, or null. */
  usedBy: string | null;
  lastUsed: number;
  /** Handed to the user with show_window. */
  handoff: boolean;
  /** Showing a dialog. */
  dialog: boolean;
  /** Something was typed into the page it's still on, or the user has been in it. */
  typed: boolean;
  asleep: boolean;
  /** The keep-open site it's on, or null. */
  keep: string | null;
}

/** What the rules need to know about sessions (see sessions.ts). */
export interface SessionFacts {
  isWorking(session: string | null): boolean;
  /** When the session ended (ms), or null while it's open or can't be told. */
  endedAt(session: string | null): number | null;
}

/** Sites that keep a tab open when the accounts file has no "keepOpen" list: host names, with an optional path. */
export const DEFAULT_KEEP_OPEN = ["console.cloud.google.com", "admin.google.com", "play.google.com/console", "developer.apple.com", "appstoreconnect.apple.com"];

/** Where the keep-open sites send people to sign in: a tab on its way through one keeps its site. */
const SIGN_IN_HOSTS = new Set(["accounts.google.com", "idmsa.apple.com", "appleid.apple.com", "account.apple.com"]);

function parse(url: string): URL | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

/** The keep-open site `url` is on, or null. */
export function keepSite(url: string, sites: string[]): string | null {
  const parsed = parse(url);
  if (!parsed) return null;
  return (
    sites.find((site) => {
      const slash = site.indexOf("/");
      const host = slash < 0 ? site : site.slice(0, slash);
      const path = slash < 0 ? "" : site.slice(slash).replace(/\/+$/, "");
      return parsed.hostname === host && (!path || parsed.pathname === path || parsed.pathname.startsWith(`${path}/`));
    }) ?? null
  );
}

/** The keep-open site of a tab now at `url` that was on `before`: sign-in pages don't change it. */
export function nextKeep(url: string, before: string | null, sites: string[]): string | null {
  const site = keepSite(url, sites);
  if (site) return site;
  const host = parse(url)?.hostname;
  return before && host && SIGN_IN_HOSTS.has(host) && sites.includes(before) ? before : null;
}

/** Same page: the whole address, give or take a trailing slash. */
export function samePage(a: string, b: string): boolean {
  const key = (url: string) => parse(url)?.href.replace(/\/(?=$|[?#])/, "") ?? null;
  const left = key(a);
  return left !== null && left === key(b);
}

function sameSite(a: string, b: string): boolean {
  const left = parse(a)?.host;
  return Boolean(left) && left === parse(b)?.host;
}

/** Whether nobody's session needs the tab any more: it has ended, or it's long forgotten. */
export function abandoned(tab: TabFacts, sessions: SessionFacts, now: number): boolean {
  return tab.session !== null ? sessions.endedAt(tab.session) !== null : now - tab.lastUsed >= FORGOTTEN_MS;
}

/**
 * Whether the tab is kept for another session that's still open. That session's agent expects to
 * find it as it left it, so others may look but not touch. Keep-open sites' tabs are for everyone.
 */
export function keptForAnother(tab: TabFacts, caller: Caller, sessions: SessionFacts): boolean {
  return tab.session !== null && tab.session !== caller.session && tab.keep === null && sessions.endedAt(tab.session) === null;
}

/** Whether another agent is using the tab, so this caller must keep its hands off. */
export function inUseByAnother(tab: TabFacts, caller: Caller, sessions: SessionFacts, now: number): boolean {
  if (tab.usedBy === null || tab.usedBy === callerKey(caller)) return false;
  if (now - tab.lastUsed < (tab.session === null ? HOLD_UNKNOWN_MS : HOLD_MS)) return true;
  // Its session is mid-turn, so the agent may come back to it. Within one session the turn may be
  // the caller's own, so there only the time since it was last used counts.
  return tab.session !== null && tab.session !== caller.session && sessions.isWorking(tab.session);
}

/**
 * The tabs new_page could use for `url` instead of opening another, best first:
 * 1. the agent's own tab already on that page;
 * 2. another free tab of its session on that page;
 * 3. the account's tab for that keep-open site, if it's free;
 * 4. a tab of its session on that site nobody has used for a while;
 * 5. a tab on that site whose session has ended.
 * A tab of another session that's still open is never taken (unless it's a keep-open site's), nor
 * one the user opened or was handed, one showing a dialog, or one with something typed in it.
 */
export function freeTabs<T extends TabFacts>(tabs: T[], account: string, url: string, caller: Caller, sessions: SessionFacts, keepOpen: string[], now: number): T[] {
  if (!parse(url)) return [];
  const site = keepSite(url, keepOpen);
  const rank = (tab: T): number | null => {
    if (tab.account !== account || tab.owner === null || tab.handoff || tab.dialog || tab.typed) return null;
    if (inUseByAnother(tab, caller, sessions, now)) return null;
    const mine = tab.usedBy === callerKey(caller);
    const idle = now - tab.lastUsed;
    // The caller can't be told from its project's other agents, so only a tab none of them is on.
    if (caller.agent === null && idle < HOLD_UNKNOWN_MS) return null;
    const ours = caller.session !== null ? tab.session === caller.session : tab.session === null && tab.owner === caller.project;
    const page = samePage(tab.url, url);
    if (mine && page) return 1;
    if (ours && page) return 2;
    if (site !== null && tab.keep === site) return idle >= OWN_HOLD_MS ? 3 : null;
    if (!sameSite(tab.url, url)) return null;
    if (ours && idle >= HOLD_MS) return 4;
    return abandoned(tab, sessions, now) && idle >= HOLD_MS ? 5 : null;
  };
  return tabs
    .map((tab) => ({ tab, rank: rank(tab) }))
    .filter((entry): entry is { tab: T; rank: number } => entry.rank !== null)
    .sort((a, b) => a.rank - b.rank || b.tab.lastUsed - a.tab.lastUsed)
    .map((entry) => entry.tab);
}

/** What the regular clean-up does with a tab: nothing, put it to sleep, or close it. */
export function tidy(tab: TabFacts, all: TabFacts[], sessions: SessionFacts, now: number): "sleep" | "close" | null {
  if (tab.owner === null || tab.handoff || tab.dialog) return null;
  const idle = now - tab.lastUsed;
  const unsaved = tab.typed && idle < TYPED_MS;
  const ended = sessions.endedAt(tab.session);
  const over = !unsaved && abandoned(tab, sessions, now) && idle >= CLOSE_AFTER_MS && (ended === null || now - ended >= CLOSE_AFTER_MS);
  if (tab.keep !== null) {
    // One stays for good. A spare, from two sessions needing the site at once, goes with its session.
    const better = all.some(
      (other) =>
        other.id !== tab.id &&
        other.account === tab.account &&
        other.keep === tab.keep &&
        other.owner !== null &&
        (other.lastUsed > tab.lastUsed || (other.lastUsed === tab.lastUsed && other.id > tab.id)),
    );
    return over && better ? "close" : null;
  }
  if (over) return "close";
  if (tab.asleep || idle < SLEEP_AFTER_MS || unsaved) return null;
  return "sleep";
}
