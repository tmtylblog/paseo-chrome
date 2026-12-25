import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { agentChromeHome, profileDir, type Account } from "./accounts";

/**
 * Whether each Agent Chrome profile still looks signed in to its key sites, read from the names
 * and expiry dates of its cookies. Cookie values are never read: the query doesn't select them,
 * and they're encrypted anyway. A profile is only checked while it's closed, from a copy of its
 * cookie database that's deleted straight after; an open profile keeps its last result.
 */

/** A site whose sign-in cookie is known by name. */
interface SiteRule {
  site: string;
  /** Cookie domains that count, matched with their subdomains. */
  domains: string[];
  /** Cookie names that mean a signed-in session, or null for the generic guess (SESSION_LIKE). */
  names: string[] | null;
}

/** Sites recognised without being listed: their session cookies are well known. */
export const KNOWN_SITES: SiteRule[] = [
  { site: "google.com", domains: ["google.com"], names: ["SID", "__Secure-1PSID", "__Secure-3PSID"] },
  { site: "login.microsoftonline.com", domains: ["login.microsoftonline.com"], names: ["ESTSAUTHPERSISTENT"] },
  { site: "slack.com", domains: ["slack.com"], names: ["d"] },
  { site: "github.com", domains: ["github.com"], names: ["user_session"] },
  { site: "linkedin.com", domains: ["linkedin.com"], names: ["li_at"] },
  { site: "x.com", domains: ["x.com", "twitter.com"], names: ["auth_token"] },
  { site: "instagram.com", domains: ["instagram.com"], names: ["sessionid"] },
  { site: "tiktok.com", domains: ["tiktok.com"], names: ["sessionid", "sessionid_ss"] },
  { site: "pinterest.com", domains: ["pinterest.com"], names: ["_auth", "_pinterest_sess"] },
  { site: "claude.ai", domains: ["claude.ai"], names: ["sessionKey"] },
  { site: "sellercentral.amazon.com", domains: ["sellercentral.amazon.com"], names: ["__Host-mselc"] },
];

/** For listed sites without a known rule: cookie names that usually carry a session. */
const SESSION_LIKE = /sess|auth|token|login|sid|jwt|remember/i;

export type SiteStatus = "signed in" | "signed out" | "no cookies";

export interface SiteHealth {
  site: string;
  /** Listed in the account's `sites`, so it should be signed in. */
  expected: boolean;
  status: SiteStatus;
  /** When the sign-in cookie runs out: a date, or "end of session". Only when signed in. */
  until?: string;
}

export interface ProfileHealth {
  /** checked: read just now. open: in use, so not read; `sites` is the last check. */
  state: "checked" | "open" | "no profile" | "error";
  checkedAt?: string;
  sites?: SiteHealth[];
  error?: string;
}

export interface HealthReport {
  host: string;
  checkedAt: string;
  /** Why nothing was checked (Agent Chrome off on this PC, no SQLite), if so. */
  note?: string;
  profiles: Record<string, ProfileHealth>;
}

interface CookieRow {
  host_key: string;
  name: string;
  has_expires: number;
  /** Seconds since 1601-01-01, Chrome's epoch. */
  expires_s: number;
}

/** The parts of node:sqlite used here. */
export interface Sqlite {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => {
    prepare(sql: string): { all(): unknown[]; run(...values: (string | number | bigint)[]): { changes: number | bigint } };
    close(): void;
  };
}

/** Node's built-in SQLite, or null where the runtime doesn't have it. Loaded at runtime, never imported. */
export function loadSqlite(): Sqlite | null {
  try {
    const get = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    return (get?.("node:sqlite") as Sqlite | undefined) ?? null;
  } catch {
    return null;
  }
}

/** This PC's last report, written by the daily check. */
export function localHealthFile(): string {
  return join(agentChromeHome(), "health.json");
}

const CHROME_EPOCH_OFFSET_S = 11_644_473_600;

function domainMatches(cookieHost: string, domain: string): boolean {
  const host = cookieHost.replace(/^\./, "").toLowerCase();
  return host === domain || host.endsWith(`.${domain}`) || domain.endsWith(`.${host}`);
}

/** How the cookies (names and expiry only) look for each site worth reporting. */
export function judgeSites(rows: CookieRow[], expected: string[] = [], now = Date.now()): SiteHealth[] {
  const rules: (SiteRule & { expected: boolean })[] = KNOWN_SITES.map((rule) => ({ ...rule, expected: false }));
  for (const site of expected) {
    // A listed site uses a known rule only for that rule's own domains (so amazon.com doesn't
    // borrow Seller Central's cookie), or for its subdomains (accounts.google.com uses Google's).
    const known = rules.find((rule) => rule.domains.some((domain) => site === domain || site.endsWith(`.${domain}`)));
    if (known) known.expected = true;
    else rules.push({ site, domains: [site], names: null, expected: true });
  }
  const result: SiteHealth[] = [];
  for (const rule of rules) {
    const cookies = rows.filter((row) => rule.domains.some((domain) => domainMatches(row.host_key, domain)));
    const sessions = cookies.filter((row) => (rule.names ? rule.names.includes(row.name) : SESSION_LIKE.test(row.name)));
    const live = sessions.filter((row) => !row.has_expires || (row.expires_s - CHROME_EPOCH_OFFSET_S) * 1000 > now);
    if (!cookies.length && !rule.expected) continue;
    if (live.length) {
      const persistent = live.filter((row) => row.has_expires);
      const until = persistent.length
        ? new Date((Math.max(...persistent.map((row) => row.expires_s)) - CHROME_EPOCH_OFFSET_S) * 1000).toISOString().slice(0, 10)
        : "end of session";
      result.push({ site: rule.site, expected: rule.expected, status: "signed in", until });
    } else {
      result.push({ site: rule.site, expected: rule.expected, status: cookies.length ? "signed out" : "no cookies" });
    }
  }
  return result;
}

/**
 * Checks one profile from a copy of its cookie database, if the profile is closed: `isOpen` says
 * whether this daemon has it open, and Chrome's lockfile shows any other Chrome using it.
 */
export function checkProfile(account: Account, options: { sqlite: Sqlite; isOpen: boolean; now?: number }): ProfileHealth {
  const dir = profileDir(account.name);
  if (!existsSync(dir)) return { state: "no profile" };
  if (options.isOpen || existsSync(join(dir, "lockfile"))) return { state: "open" };
  const source = [join(dir, "Default", "Network", "Cookies"), join(dir, "Default", "Cookies")].find((file) => existsSync(file));
  const checkedAt = new Date(options.now ?? Date.now()).toISOString();
  if (!source) return { state: "checked", checkedAt, sites: judgeSites([], account.sites, options.now) };
  const temp = mkdtempSync(join(tmpdir(), "agent-chrome-health-"));
  try {
    const copy = join(temp, "Cookies");
    copyFileSync(source, copy);
    if (existsSync(`${source}-wal`)) copyFileSync(`${source}-wal`, `${copy}-wal`);
    const db = new options.sqlite.DatabaseSync(copy, { readOnly: true });
    let rows: CookieRow[];
    try {
      // Names and expiry only: the value columns are never selected.
      rows = db.prepare("SELECT host_key, name, has_expires, CAST(expires_utc / 1000000 AS INTEGER) AS expires_s FROM cookies").all() as CookieRow[];
    } finally {
      db.close();
    }
    return { state: "checked", checkedAt, sites: judgeSites(rows, account.sites, options.now) };
  } catch (error) {
    return { state: "error", checkedAt, error: error instanceof Error ? error.message.split("\n")[0] : String(error) };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** A report for `accounts`, carrying an open profile's last result forward from `previous`. */
export function healthReport(
  accounts: Account[],
  options: { sqlite: Sqlite | null; isOpen: (account: string) => boolean; previous?: HealthReport | null; computerName?: string; note?: string },
): HealthReport {
  const report: HealthReport = { host: options.computerName ?? hostname(), checkedAt: new Date().toISOString(), profiles: {} };
  if (options.note) report.note = options.note;
  if (!options.sqlite) {
    report.note = "This Node.js has no built-in SQLite (node:sqlite), so cookies can't be read.";
    return report;
  }
  for (const account of accounts) {
    if (account.scratch) continue;
    const health = checkProfile(account, { sqlite: options.sqlite, isOpen: options.isOpen(account.name) });
    const last = options.previous?.profiles?.[account.name];
    report.profiles[account.name] = health.state === "open" && last?.sites ? { state: "open", checkedAt: last.checkedAt, sites: last.sites } : health;
  }
  return report;
}

export function readReport(file: string): HealthReport | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as HealthReport;
  } catch {
    return null;
  }
}

export function writeReport(file: string, report: HealthReport): void {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  writeFileSync(temp, JSON.stringify(report, null, 2) + "\n");
  renameSync(temp, file);
}

const FIRST_CHECK_MS = 2 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/**
 * The daily check: a couple of minutes after the daemon starts and then once a day, writes this
 * PC's report to `localHealthFile()`, for the account_health tool and for anything that collects
 * reports from several PCs. Returns a function that stops it.
 */
export function startDailyHealth(options: {
  accounts: { all(): Account[]; unavailable(): string | null };
  isOpen: (account: string) => boolean;
  log: (message: string) => void;
}): () => void {
  const run = () => {
    try {
      const file = localHealthFile();
      const off = options.accounts.unavailable();
      const report = healthReport(off ? [] : options.accounts.all(), {
        sqlite: loadSqlite(),
        isOpen: options.isOpen,
        previous: readReport(file),
        note: off ?? undefined,
      });
      writeReport(file, report);
      const lapsed = Object.entries(report.profiles).flatMap(([name, health]) =>
        (health.sites ?? []).filter((site) => site.expected && site.status !== "signed in").map((site) => `${name} ${site.site}`),
      );
      options.log(`Agent Chrome health check written to ${file}${lapsed.length ? `; signed out of: ${lapsed.join(", ")}` : ""}`);
    } catch (error) {
      options.log(`Agent Chrome health check failed: ${String(error)}`);
    }
  };
  const first = setTimeout(run, FIRST_CHECK_MS);
  const daily = setInterval(run, DAY_MS);
  first.unref?.();
  daily.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(daily);
  };
}

/** One profile's health as lines for an agent or a log. */
export function describeHealth(name: string, health: ProfileHealth | undefined): string {
  if (!health) return `- ${name}: not checked yet`;
  const when = health.checkedAt ? ` (checked ${health.checkedAt.slice(0, 16).replace("T", " ")} UTC)` : "";
  const head =
    health.state === "open"
      ? `- ${name}: open in Agent Chrome, so not read now${health.sites ? `; last check${when}:` : "; no earlier check"}`
      : health.state === "no profile"
        ? `- ${name}: no profile on this PC yet (never opened or signed in)`
        : health.state === "error"
          ? `- ${name}: couldn't be read${when}: ${health.error}`
          : `- ${name}${when}:`;
  const sites = (health.sites ?? []).map(
    (site) =>
      `  - ${site.site}: ${site.status}${site.until ? ` until ${site.until}` : ""}${site.expected && site.status !== "signed in" ? " (EXPECTED SIGNED IN)" : ""}`,
  );
  if ((health.state === "checked" || health.sites) && !sites.length) sites.push("  - no known sign-in cookies");
  return [head, ...sites].join("\n");
}
