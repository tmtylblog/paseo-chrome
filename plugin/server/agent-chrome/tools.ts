import { writeFileSync } from "node:fs";
import type { ElementHandle, Frame, Locator, Page } from "./browser-types";
import { AD_SCREEN_LABEL, AD_SCREEN_REFUSAL, isAdScreen, type OffLimits } from "../ad-screens";
import type { JsonRpcMessage } from "../chrome-bridge";
import type { AgentIdentity } from "../http-endpoint";
import type { SettingsStore } from "../settings";
import { toolError } from "../tab-ownership";
import type { Account, AccountsStore } from "./accounts";
import { type AccountBrowsers, docOf, factsOf, type TrackedPage, unsaved, urlOf } from "./browsers";
import { challengeMessage, detectChallenge } from "./challenge";
import { checkProfile, describeHealth, loadSqlite, localHealthFile, readReport } from "./health";
import type { Downloads } from "./downloads";
import type { HumanInput, WindowRef } from "./input";
import { pcName, windowTitle } from "./launch";
import { hideOnePassword } from "./one-password";
import type { Pacing } from "./pacing";
import type { PcSettings } from "./pc-settings";
import { Sessions } from "./sessions";
import { abandoned, type Caller, callerKey, DEFAULT_KEEP_OPEN, freeTabs, inUseByAnother, keptForAnother, nextKeep, samePage } from "./tab-policy";

type Args = Record<string, unknown>;
type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

interface ToolDef {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties: false };
}

const pageId = { type: "number", description: "The tab's ID, from list_pages or new_page." };
const uid = { type: "string", description: "The element's ref from take_snapshot, such as e12, or f1e3 for an element inside a frame." };
const point = (what: string) => ({ type: "number", description: `${what}, in CSS pixels from the visible page's top-left corner: the same as pixels in take_screenshot.` });
const account = { type: "string", description: "Account to use. Defaults to the one chosen with use_account, or the only one this project has." };
const timeout = { type: "integer", description: "Maximum wait in milliseconds (up to 60000)." };
const exact = { type: "boolean", description: "Type exactly, with no typos. Use for codes, URLs, emails, numbers and anything that isn't ordinary prose." };

const schema = (properties: Record<string, unknown>, required: string[] = []): ToolDef["inputSchema"] => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

export const AGENT_CHROME_TOOLS: ToolDef[] = [
  {
    name: "list_accounts",
    description:
      "List the Agent Chrome accounts this project may use, which are open, and which one is current. Use Agent Chrome for all web work. A project no account lists gets \"scratch\": a Chrome with no logins, wiped every time it starts. Never sign in to anything in scratch.",
    inputSchema: schema({}),
  },
  {
    name: "use_account",
    description:
      "Make an account current for this project. Its window opens with the first new_page in it. Each account is its own Chrome profile with its own logins; \"scratch\" has none and must never be signed in to.",
    inputSchema: schema({ account: { type: "string", description: "Account name from list_accounts." } }, ["account"]),
  },
  {
    name: "account_health",
    description:
      "Read-only: whether this project's Agent Chrome accounts still look signed in to their key sites on this PC, judged from cookie names and expiry dates (never values). A profile that's open is shown from its last daily check. Use it when a site unexpectedly asks you to sign in, then tell the user which account needs signing in again.",
    inputSchema: schema({ account: { ...account, description: "Only this account." } }),
  },
  { name: "list_pages", description: "List the open tabs this project can use, with their account.", inputSchema: schema({ account: { ...account, description: "Only list this account's tabs." } }) },
  {
    name: "new_page",
    description:
      "Open a URL in an account's window. If a tab that's already open there is free for it (yours or your session's on the same page, the account's shared tab for a console such as Google Cloud, or one left on that site by a session that has ended), that tab is loaded with the URL and used; otherwise a new tab opens. The reply says which tab you got. Tabs stay open while your Paseo session does, so there's no tool to close one.",
    inputSchema: schema(
      {
        url: { type: "string", description: "http, https, data: or about:blank URL." },
        account,
        newTab: { type: "boolean", description: "Always open another tab. Only for when you need two copies of a page side by side." },
        timeout,
      },
      ["url"],
    ),
  },
  {
    name: "show_window",
    description:
      "Bring an Agent Chrome window, with one of your tabs showing, to the front of this PC's screen on purpose, so the user can act in it: sign in, enter a 2FA code, solve a CAPTCHA or check something. It's restored if minimised, maximised if small, and its taskbar button flashes. Works on every PC, including ones where Agent Chrome otherwise never comes to the front. The reply names the PC, the window and the tab: ask the user in a popup to do the step there, and don't type into that tab until they say they're done (then take_snapshot and carry on).",
    inputSchema: schema(
      {
        pageId: { ...pageId, description: "The tab to show, from list_pages or new_page. Open the page with new_page first if it isn't open." },
        account: { ...account, description: "Show this account's window with your most recently used tab in it, if you don't pass pageId." },
      },
    ),
  },
  {
    name: "navigate_page",
    description: "Go to a URL, or back, forward, or reload.",
    inputSchema: schema({ pageId, type: { type: "string", enum: ["url", "back", "forward", "reload"] }, url: { type: "string", description: "Target URL (only type=url)." }, timeout }, ["pageId"]),
  },
  {
    name: "take_snapshot",
    description: "Text snapshot of the page's accessibility tree. Elements have refs like [ref=e12] to pass as uid to other tools. Prefer this to screenshots.",
    inputSchema: schema({ pageId }, ["pageId"]),
  },
  {
    name: "take_screenshot",
    description:
      "Screenshot of what's visible in the tab, or of the visible part of one element. There are no full-page screenshots: they resize the page, which sites can notice. Scroll to see more. One image pixel is one CSS pixel, so a spot in a whole-tab screenshot is the x, y to pass to click_at, drag and scroll_at.",
    inputSchema: schema({ pageId, uid, filePath: { type: "string", description: "Save to this file instead of returning the image." } }, ["pageId"]),
  },
  {
    name: "click",
    description: "Click an element, moving the mouse to it like a person.",
    inputSchema: schema({ pageId, uid, dblClick: { type: "boolean", description: "Double-click." } }, ["pageId", "uid"]),
  },
  {
    name: "click_at",
    description:
      "Click at a spot in the visible page rather than on an element, for canvases, videos and streamed screens (such as a remote phone or desktop) that the snapshot can't see into. Take a screenshot first to find the spot. Use click with a uid whenever the snapshot has the element.",
    inputSchema: schema({ pageId, x: point("Across"), y: point("Down"), dblClick: { type: "boolean", description: "Double-click." } }, ["pageId", "x", "y"]),
  },
  {
    name: "drag",
    description: "Press the mouse at (x1, y1), move to (x2, y2) with the button held, and let go, like a person dragging or swiping. For sliders, maps, canvases and streamed touch screens.",
    inputSchema: schema({ pageId, x1: point("Start across"), y1: point("Start down"), x2: point("End across"), y2: point("End down") }, ["pageId", "x1", "y1", "x2", "y2"]),
  },
  {
    name: "scroll_at",
    description: "Turn the mouse wheel with the pointer at a spot in the visible page: roughly dy pixels down and dx pixels right (negative for up and left). For a scrolling area with no element in the snapshot, such as a canvas or a streamed screen.",
    inputSchema: schema({ pageId, x: point("Across"), y: point("Down"), dx: { type: "number" }, dy: { type: "number" } }, ["pageId", "x", "y"]),
  },
  { name: "hover", description: "Move the mouse over an element.", inputSchema: schema({ pageId, uid }, ["pageId", "uid"]) },
  {
    name: "fill",
    description: "Click into a text field and type a value like a person (with the odd typo put right), replacing what's there; or choose an option in a select. Never for passwords: use autofill_login.",
    inputSchema: schema({ pageId, uid, value: { type: "string" }, exact }, ["pageId", "uid", "value"]),
  },
  {
    name: "type_text",
    description: "Type text into the focused element like a person (with the odd typo put right), including one inside a frame or a canvas that listens for keys. Never for passwords: use autofill_login.",
    inputSchema: schema({ pageId, text: { type: "string" }, submitKey: { type: "string", description: "Key to press afterwards, such as Enter." }, exact }, ["pageId", "text"]),
  },
  {
    name: "autofill_login",
    description:
      "Sign in with 1Password: clicks into the login field and presses 1Password's autofill shortcut, so 1Password fills the username and password. Passwords are never typed. If nothing gets filled (1Password locked, or no login saved for this site), stop and ask the user. Not available in the scratch profile, which never holds logins.",
    inputSchema: schema({ pageId, uid: { ...uid, description: "The username, email or password field's ref from take_snapshot." } }, ["pageId", "uid"]),
  },
  {
    name: "press_key",
    description: "Press a key or combination, such as Enter, Escape, Tab or Control+A. It goes to whatever has focus, including inside frames.",
    inputSchema: schema({ pageId, key: { type: "string" } }, ["pageId", "key"]),
  },
  {
    name: "scroll",
    description: "Scroll with the mouse wheel, by roughly deltaY pixels (positive is down), over an element if given.",
    inputSchema: schema({ pageId, deltaY: { type: "number" }, uid }, ["pageId", "deltaY"]),
  },
  {
    name: "wait_for",
    description: "Wait until text appears on the page.",
    inputSchema: schema({ pageId, text: { type: "string" }, timeout }, ["pageId", "text"]),
  },
  {
    name: "handle_dialog",
    description: "Accept or dismiss the alert, confirm or prompt the page is showing.",
    inputSchema: schema({ pageId, action: { type: "string", enum: ["accept", "dismiss"] }, promptText: { type: "string" } }, ["pageId", "action"]),
  },
  {
    name: "evaluate_script",
    description:
      "Run a JavaScript function in the page and return its JSON result, e.g. `() => document.title` or `(el) => el.innerText` with args. By default it runs in an isolated world: it sees the DOM but not the page's own variables, and leaves no trace the page can see. mainWorld: true runs it in the page's own world, where it sees the page's variables and functions (window.app and the like), but the page can notice it, so use it only when the isolated world can't do the job. It runs in the top page, or in the frame of the elements in args (refs like f1e3), or in the frame you name with frame.",
    inputSchema: schema(
      {
        pageId,
        function: { type: "string" },
        args: { type: "array", items: { type: "string" }, description: "Element refs passed to the function, all from the same frame." },
        mainWorld: { type: "boolean", description: "Run in the page's own world instead of the isolated one (the default). Pages can detect this." },
        frame: { type: "string", description: "Run in this frame: its name attribute, or its number (1 for the first frame in the page). A wrong value lists the frames." },
      },
      ["pageId", "function"],
    ),
  },
  {
    name: "upload_file",
    description: "Choose a local file in a file input.",
    inputSchema: schema({ pageId, uid, filePath: { type: "string" } }, ["pageId", "uid", "filePath"]),
  },
  {
    name: "list_console_messages",
    description: "Not available in Agent Chrome (see its reply); use evaluate_script to read page state.",
    inputSchema: schema({ pageId }),
  },
  { name: "get_console_message", description: "Not available in Agent Chrome (see list_console_messages).", inputSchema: schema({ pageId, msgid: { type: "number" } }) },
];

export const AGENT_CHROME_TOOL_NAMES = AGENT_CHROME_TOOLS.map((tool) => tool.name);

const CONSOLE_UNAVAILABLE =
  "Console messages aren't available in Agent Chrome: to stay undetectable it never switches on the console that DevTools uses, so it can't collect them. Use evaluate_script to read what you need from the page, or use the chrome tools (the user's own Chrome) for console debugging.";

const NO_PASSWORDS =
  "Agents never type passwords. Use autofill_login so 1Password fills the login; if 1Password can't, stop and ask the user to sign in.";

/** 1Password's autofill shortcut on Windows, Ctrl+\ (virtual-key codes). */
const AUTOFILL_SHORTCUT = [0x11, 0xdc];

interface FieldKind {
  tag: string;
  password: boolean;
  /** An ordinary text field (or textarea, or rich-text editor) where prose goes. */
  prose: boolean;
}

/** What kind of field an element is. Runs in the page's isolated world, so stays plain JavaScript. */
const FIELD_KIND = (el: unknown): FieldKind => {
  const e = el as { tagName?: string; type?: string; isContentEditable?: boolean; autocomplete?: string } | null;
  const tag = (e?.tagName ?? "").toLowerCase();
  const type = (e?.type ?? "").toLowerCase();
  const password = type === "password" || /password/i.test(e?.autocomplete ?? "");
  const prose = tag === "textarea" || Boolean(e?.isContentEditable) || (tag === "input" && (type === "text" || type === "search" || type === ""));
  return { tag, password, prose };
};

/**
 * The field that has keyboard focus, looking through every frame (out-of-process ones too) and
 * into open shadow roots. Prefers the frame whose document has focus; without one (a window that
 * isn't in front), the deepest focused element anywhere. To be safe, a password field focused in
 * any frame counts as the focused field.
 */
async function focusedField(page: Page): Promise<FieldKind> {
  const probe = `(() => {
    const kind = (${FIELD_KIND.toString()});
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    const tag = (el && el.tagName || "").toLowerCase();
    return { focus: document.hasFocus(), inner: tag === "iframe" || tag === "frame", kind: kind(el) };
  })()`;
  const found = (await Promise.all(page.frames().map((frame) => frame.evaluate(probe).catch(() => null)))).filter(Boolean) as {
    focus: boolean;
    inner: boolean;
    kind: FieldKind;
  }[];
  const fields = found.filter((f) => !f.inner && f.kind.tag && f.kind.tag !== "body" && f.kind.tag !== "html");
  const field = fields.find((f) => f.focus) ?? fields[0] ?? found[0];
  if (fields.some((f) => f.kind.password)) return { ...(field?.kind ?? { tag: "", prose: false }), password: true };
  return field?.kind ?? { tag: "", password: false, prose: false };
}

/**
 * The frame evaluate_script runs in: the one named by `frame` (its name attribute, or its number
 * among the page's frames), else the frame of the elements passed in, else the top page.
 */
async function scriptFrame(page: Page, frame: unknown, handles: ElementHandle[]): Promise<Frame> {
  const owners = await Promise.all(handles.map((handle) => handle.ownerFrame()));
  const children = page.frames().filter((f) => f !== page.mainFrame());
  let chosen: Frame | undefined;
  if (frame !== undefined && frame !== null && String(frame).trim() !== "") {
    const wanted = String(frame).trim();
    chosen = /^\d+$/.test(wanted) ? children[Number(wanted) - 1] : children.find((f) => f.name() === wanted);
    if (!chosen) {
      const list = children.map((f, i) => `${i + 1}: ${f.name() ? `"${f.name()}" ` : ""}${f.url().slice(0, 120)}`).join("; ");
      throw new Error(`The page has no frame "${wanted}". ${children.length ? `Its frames: ${list}.` : "It has no frames."}`);
    }
  } else {
    chosen = owners.find(Boolean) ?? page.mainFrame();
  }
  if (owners.some((owner) => owner && owner !== chosen)) throw new Error("The elements in args must all be in the frame the script runs in.");
  return chosen;
}

function pointArg(args: Args, xKey: string, yKey: string): { x: number; y: number } {
  const x = Number(args[xKey]);
  const y = Number(args[yKey]);
  if (args[xKey] === undefined || args[yKey] === undefined || !Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error(`Pass ${xKey} and ${yKey}: a spot in the visible page in CSS pixels, read from take_screenshot.`);
  }
  return { x, y };
}

/**
 * Ordinary prose, where a typo now and then is natural. Codes, URLs, emails, numbers, file paths
 * and anything code-like are typed exactly.
 */
function looksLikeProse(value: string): boolean {
  if (!/\s/.test(value.trim())) return false;
  if (/[{}[\]<>=;$`\\|@#]|https?:|www\.|\/\w+\/|\w\.\w{2,4}\b/.test(value)) return false;
  const letters = value.replace(/[^a-z\s]/gi, "").length;
  return letters / value.length > 0.8;
}

const MAX_TIMEOUT_MS = 60_000;
const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "data:"]);

export interface ToolDeps {
  accounts: AccountsStore;
  browsers: AccountBrowsers;
  input: HumanInput;
  settings: SettingsStore;
  pacing: Pacing;
  /** This PC's own settings (focus mode). */
  pc?: PcSettings;
  /** Which Paseo sessions are open and working. */
  sessions?: Sessions;
  /** Keeps downloaded files and says where they are. */
  downloads?: Downloads;
  /** The pages agents must stay off. Only tests pass their own. */
  offLimits?: OffLimits;
}

/** Agents don't close tabs: tab-keeper.ts does, once the session they belong to has ended. */
export const TABS_STAY_OPEN =
  "Agent Chrome tabs are never closed by agents: they stay open while your session does, sleep when idle, and are closed for you afterwards. Leave this tab open and carry on; reuse it with navigate_page if you need another page.";

/** Tools that act in the page, so the agent has to have seen it as it is now. */
const ACTS = new Set(["click", "click_at", "drag", "scroll_at", "hover", "fill", "type_text", "autofill_login", "press_key", "scroll", "upload_file"]);
/** Tools that leave something in the page that sleeping would lose. */
const TYPES = new Set(["fill", "type_text", "autofill_login", "upload_file", "drag"]);
/** Tools that leave the page as it is, so they're fine on a tab kept for another session. */
const ONLY_LOOKS = new Set(["take_snapshot", "take_screenshot", "wait_for"]);
/** Where the link an element is, or is in, leads. */
const LINK_ADDRESS = (el: unknown): string | null => {
  const link = (el as { closest?: (selector: string) => { href?: unknown } | null }).closest?.("a[href], area[href]");
  return typeof link?.href === "string" ? link.href : null;
};
/** With this many tabs, new_page reminds the agent to reuse them. */
const MANY_TABS = 5;

const SCRATCH_NO_LOGINS =
  "The scratch profile never holds logins, so there's nothing to sign in with. If this task needs a login, stop and ask the user to add this project to one of their Agent Chrome accounts.";

/**
 * Runs one Agent Chrome tool for an agent in `project`. A project only reaches the accounts whose
 * lists include it (checked on every call, so editing the accounts file applies at once), and while
 * agents are kept to their own tabs, only the tabs it opened.
 */
export class AgentChromeTools {
  private readonly current = new Map<string, string>();
  private readonly sessions: Sessions;

  constructor(private readonly deps: ToolDeps) {
    this.sessions = deps.sessions ?? new Sessions();
  }

  /**
   * `account`: the one account (or scratch) the user picked for the agent's session, if any.
   * `who`: the agent's session and ID, when known.
   */
  async call(message: JsonRpcMessage, project: string, account: string | null = null, who?: AgentIdentity): Promise<JsonRpcMessage> {
    const caller: Caller = { project, session: who?.session ?? null, agent: who?.agent ?? null };
    const params = (message.params ?? {}) as { name?: unknown; arguments?: Args };
    const name = String(params.name);
    const args = params.arguments ?? {};
    try {
      const content = await this.run(name, args, caller, account);
      const downloaded = await this.deps.downloads?.note(callerKey(caller));
      if (downloaded) content.push({ type: "text", text: downloaded.trim() });
      return { jsonrpc: "2.0", id: message.id, result: { content } };
    } catch (error) {
      return toolError(message, conciseError(error));
    }
  }

  private async run(name: string, args: Args, caller: Caller, only: string | null): Promise<Content[]> {
    const { project } = caller;
    const unavailable = this.deps.accounts.unavailable();
    if (unavailable) throw new Error(`Agent Chrome isn't available here: ${unavailable}.`);
    // A session the user set to one account gets only that one, checked on every call like the rest.
    const allowed = this.deps.accounts.forSession(project, only);
    if (allowed.length === 0 && only) {
      throw new Error(
        `This session was set to the "${only}" Agent Chrome account, which isn't in the accounts file any more. Ask the user to pick another browser for this session.`,
      );
    }
    if (allowed.length === 0) throw new Error(`Agent Chrome has no profile for the "${project}" project.`);
    // canSee only lets through tabs in these accounts.
    const accountOf = (tracked: TrackedPage) => allowed.find((a) => a.name === tracked.account)!;
    switch (name) {
      case "list_accounts":
        return text(this.describeAccounts(allowed, project));
      case "account_health":
        return text(this.health(allowed, typeof args.account === "string" && args.account ? this.pick(allowed, args.account, project, true) : null));
      case "use_account": {
        const chosen = this.pick(allowed, args.account, project, true);
        this.current.set(project, chosen.name);
        const opens = this.deps.browsers.isOpen(chosen.name) ? "" : " It opens with your first new_page.";
        return text(`Using ${chosen.name}. Its window is "${windowTitle(chosen.name)}".${opens}\n\n${this.describePages(allowed, caller, chosen.name)}`);
      }
      case "close_page":
        // Gone from the tool list; refused for sessions that still have it.
        throw new Error(TABS_STAY_OPEN);
      case "list_pages":
        return text(this.describePages(allowed, caller, typeof args.account === "string" ? this.pick(allowed, args.account, project, true).name : undefined));
      case "new_page": {
        const url = this.address(args.url);
        const chosen = this.pick(allowed, args.account, project, false);
        if (!args.newTab) {
          const reused = await this.reuse(chosen, url, caller, args);
          if (reused) return text(`${reused}\n\n${this.describePages(allowed, caller)}`);
        }
        const tracked = await this.deps.browsers.newPage(chosen, project, url, caller);
        // A dialog the page opens while loading holds up loading until handle_dialog answers it.
        await this.deps.browsers.exclusive(chosen.name, async () => {
          await this.navigate(tracked, () => untilDialog(tracked, tracked.page.waitForLoadState("domcontentloaded", { timeout: timeoutOf(args) })));
        });
        await this.stayOffAdScreens(tracked, true);
        const note = tracked.dialog ? dialogNote(tracked) : await this.challengeNote(tracked);
        const mine = this.deps.browsers.list().filter((t) => t.account === chosen.name && t.usedBy === callerKey(caller) && t.owner === project).length;
        const many = mine >= MANY_TABS ? `\nYou have ${mine} tabs open in ${chosen.name}. Move one you've finished with to the next page with navigate_page instead of opening more.` : "";
        return text(`Opened tab ${tracked.id} in ${chosen.name}.${note}${many}\n\n${this.describePages(allowed, caller)}`);
      }
      case "list_console_messages":
      case "get_console_message":
        throw new Error(CONSOLE_UNAVAILABLE);
      case "show_window": {
        let shown: TrackedPage | undefined;
        if (args.pageId !== undefined) {
          shown = this.page(args.pageId, allowed, caller, name);
        } else {
          const chosen = this.pick(allowed, args.account, project, false);
          if (!this.deps.browsers.isOpen(chosen.name)) {
            throw new Error(`${chosen.name}'s window isn't open. Open the page the user needs with new_page, then call show_window with its pageId.`);
          }
          shown = this.deps.browsers
            .list()
            .filter((p) => p.account === chosen.name && !this.offLimits(urlOf(p)) && this.canSee(p, allowed, caller) && !this.takenBy(p, caller) && !keptForAnother(factsOf(p), caller, this.sessions))
            // The agent's own latest tab, before any other of its project's.
            .sort((a, b) => Number(b.usedBy === callerKey(caller)) - Number(a.usedBy === callerKey(caller)) || b.lastUsed - a.lastUsed)[0];
          if (!shown) throw new Error(`This project has no tab in ${chosen.name}. Open the page the user needs with new_page, then call show_window with its pageId.`);
          shown.lastUsed = Date.now();
        }
        const target = shown;
        await this.deps.browsers.wake(target, accountOf(target));
        const done = await this.deps.browsers.exclusive(target.account, () => this.deps.browsers.show(target), { foreground: true });
        target.handoff = callerKey(caller);
        // The user may type in it, which can't always be seen.
        target.typed = (await docOf(target.page)) ?? 0;
        const tab = (await target.page.title().catch(() => "")) || target.page.url();
        const window = windowTitle(target.account);
        const titleBar = done.title && done.title !== window ? ` (its title bar reads "${done.title}")` : "";
        const changes = [done.restored ? "restored from the taskbar" : "", done.maximized ? "maximised" : ""].filter(Boolean).join(" and ");
        const front = done.foreground
          ? `It's in front${changes ? `, ${changes},` : ""} and its taskbar button is flashing.`
          : `Windows didn't let it take the front${changes ? ` (it was ${changes})` : ""}, so its taskbar button is flashing for the user to click.`;
        return text(
          `On ${pcName()}, the "${window}" window${titleBar} is showing tab ${target.id}, "${tab}". ${front}\n` +
            `Now ask the user in a popup to do the step themselves on ${pcName()} in the "${window}" window, on the "${tab}" tab, with Done / Not now options. ` +
            `Don't click, type or navigate in tab ${target.id} until they say they're done; then take_snapshot to see the page and carry on.`,
        );
      }
    }

    const tracked = this.page(args.pageId, allowed, caller, name);
    let content: Content[] = [];
    let failed: { error: unknown } | null = null;
    try {
      content = await this.use(name, args, caller, allowed, tracked);
    } catch (error) {
      failed = { error };
    }
    // First, since either may say what's on the page it ended up at.
    await this.stayOffAdScreens(tracked, !ONLY_LOOKS.has(name));
    if (failed) throw failed.error;
    return content;
  }

  /** A tool that works in one tab, which `caller` may use. */
  private async use(name: string, args: Args, caller: Caller, allowed: Account[], tracked: TrackedPage): Promise<Content[]> {
    const accountOf = (t: TrackedPage) => allowed.find((a) => a.name === t.account)!;
    // A sleeping tab loads again, as a new page, so `page` is only read after this.
    await this.deps.browsers.wake(tracked, accountOf(tracked));
    const { page } = tracked;
    if (/^chrome-extension:/i.test(page.url())) throw new Error(`Tab ${tracked.id} is an extension's own page, which only the user may use.`);
    // The user can fill logins with 1Password in scratch; agents can't.
    const scratch = Boolean(accountOf(tracked).scratch);
    if (scratch) await hideOnePassword(page);
    const title = windowTitle(tracked.account);
    const win = this.windowRef(tracked);
    const withWindow = <T>(fn: () => Promise<T>) => this.deps.browsers.exclusive(tracked.account, fn);
    // Input at a person's pace, and never on a bot check: that's for the user to solve.
    const act = <T>(fn: () => Promise<T>) =>
      withWindow(async () => {
        if (tracked.handoff) throw new Error(handoffMessage(tracked.id));
        await this.deps.pacing.ready(page);
        // It may have gone there by itself in the meantime.
        if (this.offLimits(page.url())) throw new Error(AD_SCREEN_REFUSAL);
        const challenge = await detectChallenge(page).catch(() => null);
        if (challenge) throw new Error(challengeMessage(tracked.id, challenge, title, pcName()));
        if (scratch) await hideOnePassword(page);
        // Before typing, so that a form it submits, which loads another page, doesn't count.
        const doc = TYPES.has(name) ? ((await docOf(page)) ?? 0) : null;
        try {
          return await fn();
        } finally {
          this.deps.pacing.acted(page);
          tracked.lastUsed = Date.now();
          if (doc !== null) tracked.typed = doc;
        }
      });
    if (tracked.dialog && name !== "handle_dialog") {
      throw new Error(`Tab ${tracked.id} is showing ${withArticle(tracked.dialog.type())} dialog: "${tracked.dialog.message()}". Answer it with handle_dialog first.`);
    }

    switch (name) {
      case "navigate_page": {
        const type = args.type ?? "url";
        const opts = { timeout: timeoutOf(args), waitUntil: "domcontentloaded" as const };
        if (tracked.handoff) throw new Error(handoffMessage(tracked.id));
        await withWindow(() =>
          this.navigate(tracked, async () => {
            if (type === "url") await page.goto(this.address(args.url), opts).catch(unlessDownload);
            else if (type === "back") await page.goBack(opts);
            else if (type === "forward") await page.goForward(opts);
            else if (type === "reload") await page.reload(opts);
            else throw new Error("type must be url, back, forward or reload.");
          }),
        );
        this.moved(tracked);
        return text(`Tab ${tracked.id} is at ${page.url()}${await this.challengeNote(tracked)}`);
      }
      case "take_snapshot": {
        const snapshot = await page.ariaSnapshot({ mode: "ai", timeout: MAX_TIMEOUT_MS });
        // Reading the page again is how an agent picks up after the user said they're done.
        if (tracked.handoff === callerKey(caller) || (caller.session !== null && caller.session === tracked.session)) tracked.handoff = null;
        // Reading takes a person time; the next action on this tab waits for it.
        this.deps.pacing.read(page, snapshot);
        return text(`## Tab ${tracked.id} (${tracked.account}): ${await page.title()}\n${page.url()}\n\n${snapshot}${await this.challengeNote(tracked)}`);
      }
      case "take_screenshot": {
        // A minimised window has nothing to capture.
        await withWindow(() => this.deps.input.focus(page, win));
        // Only what's on screen: capturing beyond the viewport resizes the page, which sites notice.
        const view = (await page.evaluate("({ width: innerWidth, height: innerHeight })")) as { width: number; height: number };
        let clip: { x: number; y: number; width: number; height: number } | undefined;
        if (args.uid) {
          const box = await this.element(tracked, args.uid).boundingBox();
          if (!box) throw new Error(`${args.uid} isn't visible on the page.`);
          const x = Math.max(0, box.x);
          const y = Math.max(0, box.y);
          clip = { x, y, width: Math.min(view.width, box.x + box.width) - x, height: Math.min(view.height, box.y + box.height) - y };
          if (clip.width < 1 || clip.height < 1) throw new Error(`${args.uid} is out of view. Scroll to it first.`);
        }
        // CSS scale, so an image pixel is a CSS pixel and a spot in it is what click_at takes.
        const image = await page.screenshot({ ...(clip ? { clip } : {}), scale: "css", timeout: MAX_TIMEOUT_MS });
        if (typeof args.filePath === "string") {
          writeFileSync(args.filePath, image);
          return text(`Saved the screenshot to ${args.filePath}.`);
        }
        return [{ type: "image", data: image.toString("base64"), mimeType: "image/png" }];
      }
      case "click":
        await this.checkLink(this.element(tracked, args.uid));
        await act(() => this.deps.input.click(page, win, this.element(tracked, args.uid), { clickCount: args.dblClick ? 2 : 1 }));
        return text(`Clicked ${args.uid} in tab ${tracked.id}.${dialogNote(tracked)}`);
      case "click_at": {
        const at = pointArg(args, "x", "y");
        await act(() => this.deps.input.clickAt(page, win, at, { clickCount: args.dblClick ? 2 : 1 }));
        return text(`Clicked at (${at.x}, ${at.y}) in tab ${tracked.id}.${dialogNote(tracked)}`);
      }
      case "drag": {
        const from = pointArg(args, "x1", "y1");
        const to = pointArg(args, "x2", "y2");
        await act(() => this.deps.input.drag(page, win, from, to));
        return text(`Dragged from (${from.x}, ${from.y}) to (${to.x}, ${to.y}) in tab ${tracked.id}.${dialogNote(tracked)}`);
      }
      case "scroll_at": {
        const at = pointArg(args, "x", "y");
        const dx = args.dx === undefined ? 0 : Number(args.dx);
        const dy = args.dy === undefined ? 0 : Number(args.dy);
        if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) throw new Error("Pass dx or dy: a non-zero number of pixels.");
        await act(() => this.deps.input.scrollAt(page, win, at, dx, dy));
        return text(`Scrolled at (${at.x}, ${at.y}) in tab ${tracked.id}.${dialogNote(tracked)}`);
      }
      case "hover":
        await act(() => this.deps.input.hover(page, win, this.element(tracked, args.uid)));
        return text(`The mouse is over ${args.uid} in tab ${tracked.id}.${dialogNote(tracked)}`);
      case "fill": {
        const element = this.element(tracked, args.uid);
        const value = String(args.value ?? "");
        const field = (await element.evaluate(FIELD_KIND)) as FieldKind;
        if (field.password) throw new Error(NO_PASSWORDS);
        if (field.tag === "select") {
          // Clicking would open Chrome's own dropdown, which pages can't see into, so point at it and
          // choose the option directly.
          await act(async () => {
            await this.deps.input.hover(page, win, element);
            await element.selectOption(value);
          });
          return text(`Chose "${value}" in ${args.uid}.`);
        }
        const typos = !args.exact && field.prose && looksLikeProse(value);
        await act(async () => {
          await this.deps.input.click(page, win, element);
          if (tracked.dialog) return;
          await this.deps.input.press(page, win, "Control+A");
          if (tracked.dialog) return;
          if (value) await this.deps.input.type(page, win, value, { typos });
          else await this.deps.input.press(page, win, "Delete");
        });
        return text(`Filled ${args.uid} in tab ${tracked.id}.${dialogNote(tracked)}`);
      }
      case "type_text": {
        const value = String(args.text ?? "");
        const field = await focusedField(page);
        if (field.password) throw new Error(NO_PASSWORDS);
        const typos = !args.exact && field.prose && looksLikeProse(value);
        await act(async () => {
          await this.deps.input.type(page, win, value, { typos });
          if (typeof args.submitKey === "string" && args.submitKey && !tracked.dialog) await this.deps.input.press(page, win, args.submitKey);
        });
        return text(`Typed into tab ${tracked.id}.${dialogNote(tracked)}`);
      }
      case "autofill_login": {
        if (allowed.find((a) => a.name === tracked.account)?.scratch) throw new Error(SCRATCH_NO_LOGINS);
        if (this.deps.pc?.focusNever()) {
          throw new Error(
            `On this PC Agent Chrome never takes keyboard focus, so 1Password's autofill shortcut can't be pressed. Call show_window with pageId ${tracked.id}, then ask the user in a popup to sign in themselves in that window, and don't type into the tab until they say they're done.`,
          );
        }
        const element = this.element(tracked, args.uid);
        await act(async () => {
          await this.deps.input.click(page, win, element);
          if (tracked.dialog) return;
          await this.deps.input.shortcut(page, win, AUTOFILL_SHORTCUT);
        });
        // 1Password fills a moment after the shortcut.
        await new Promise((resolve) => setTimeout(resolve, 1500));
        return text(
          `Asked 1Password to fill the login on tab ${tracked.id}. Take a snapshot to check the fields are filled; if they aren't, 1Password may be locked or have no login for this site, so stop and ask the user.${dialogNote(tracked)}`,
        );
      }
      case "press_key":
        await act(() => this.deps.input.press(page, win, String(args.key)));
        return text(`Pressed ${args.key} in tab ${tracked.id}.${dialogNote(tracked)}`);
      case "scroll": {
        const deltaY = Number(args.deltaY);
        if (!Number.isFinite(deltaY) || deltaY === 0) throw new Error("deltaY must be a non-zero number of pixels.");
        await act(() => this.deps.input.scroll(page, win, deltaY, args.uid ? this.element(tracked, args.uid) : undefined));
        return text(`Scrolled tab ${tracked.id}.${dialogNote(tracked)}`);
      }
      case "wait_for":
        await page.getByText(String(args.text)).first().waitFor({ timeout: timeoutOf(args) });
        return text(`"${args.text}" is on tab ${tracked.id}.`);
      case "handle_dialog": {
        const dialog = tracked.dialog;
        if (!dialog) throw new Error(`Tab ${tracked.id} isn't showing a dialog.`);
        tracked.dialog = null;
        if (args.action === "accept") await dialog.accept(typeof args.promptText === "string" ? args.promptText : undefined);
        else await dialog.dismiss();
        return text(`${args.action === "accept" ? "Accepted" : "Dismissed"} the dialog on tab ${tracked.id}.`);
      }
      case "evaluate_script": {
        const source = String(args.function ?? "");
        if (!source.trim()) throw new Error("Pass the function to run.");
        const refs = Array.isArray(args.args) ? args.args.map(String) : [];
        const handles = await Promise.all(refs.map((ref) => this.element(tracked, ref).elementHandle({ timeout: 10_000 })));
        const frame = await scriptFrame(page, args.frame, handles);
        // The agent's source becomes a function inside the page, never in the daemon, and is called
        // there with the elements.
        const fn = await frame.evaluateHandle(`(${source})`, undefined, undefined, !args.mainWorld);
        let result: unknown;
        try {
          result = await fn.evaluate((f, elements) => {
            if (typeof f !== "function") throw new Error("Pass a function, such as () => document.title.");
            return (f as (...values: unknown[]) => unknown)(...elements);
          }, handles);
        } finally {
          await fn.dispose().catch(() => undefined);
          await Promise.all(handles.map((handle) => handle.dispose().catch(() => undefined)));
        }
        return text(`Script ran on tab ${tracked.id}:\n\`\`\`json\n${JSON.stringify(result ?? null, null, 2)}\n\`\`\``);
      }
      case "upload_file":
        await this.element(tracked, args.uid).setInputFiles(String(args.filePath));
        tracked.typed = (await docOf(page)) ?? 0;
        return text(`Chose ${args.filePath} in ${args.uid}.`);
      default:
        throw new Error(`Agent Chrome has no tool called ${name}.`);
    }
  }

  /**
   * Loads `url` in a tab that's already open and free for the caller (tab-policy.ts says which), and
   * returns the reply; null if there's none, so new_page opens one.
   */
  private async reuse(account: Account, url: string, caller: Caller, args: Args): Promise<string | null> {
    const { browsers } = this.deps;
    const facts = browsers.list().map(factsOf);
    for (const { tracked } of freeTabs(facts, account.name, url, caller, this.sessions, this.keepOpen(), Date.now())) {
      // Checked again, since another call may have taken it while an earlier one was looked at; then
      // it's the caller's before anything is waited for.
      if (!freeTabs([factsOf(tracked)], account.name, url, caller, this.sessions, this.keepOpen(), Date.now()).length) continue;
      const { owner, session, usedBy, lastUsed } = tracked;
      const from = urlOf(tracked);
      const wasAsleep = tracked.asleep !== null;
      const stored = tracked.asleep?.stored ? tracked.asleep : null;
      Object.assign(tracked, { owner: caller.project, session: caller.session, usedBy: callerKey(caller), lastUsed: Date.now(), listed: false });
      let failed = "";
      try {
        // It has no page yet, so it can open straight at the new one.
        if (stored) stored.url = url;
        if (!wasAsleep && (await unsaved(tracked.page))) throw new Error("something unsaved in it");
        await browsers.wake(tracked, account);
      } catch {
        // Not free after all: put it back as it was, and try the next.
        Object.assign(tracked, { owner, session, usedBy, lastUsed });
        if (stored) stored.url = from;
        continue;
      }
      await browsers.exclusive(account.name, () =>
        this.navigate(tracked, async () => {
          // Waking it has just loaded it.
          if (wasAsleep && tracked.page.url() === url) return;
          const opts = { timeout: timeoutOf(args), waitUntil: "domcontentloaded" as const };
          // Going to the address it's already at does nothing if there's a # in it.
          const loading = (tracked.page.url() === url ? tracked.page.reload(opts) : tracked.page.goto(url, opts)).catch(unlessDownload).catch((error: unknown) => {
            failed = `\nThe page didn't load: ${conciseError(error)}`;
          });
          await untilDialog(tracked, loading);
        }),
      );
      this.moved(tracked, url);
      await this.stayOffAdScreens(tracked, true);
      // Where another project had been in it is that project's business, "back" included.
      const handedOver = owner !== caller.project;
      if (handedOver) await forgetHistory(tracked.page);
      const note = tracked.dialog ? dialogNote(tracked) : await this.challengeNote(tracked);
      const where = samePage(from, url) ? "which was already open on this page and has been loaded again" : `which was open and free${handedOver ? "" : ` (it was at ${from})`}`;
      return `Using tab ${tracked.id} in ${account.name}, ${where}. It's yours now. Pass newTab: true if you need a separate tab.${failed}${note}`;
    }
    return null;
  }

  private offLimits(url: unknown): boolean {
    return (this.deps.offLimits ?? isAdScreen)(url);
  }

  /** The web address an agent asked for, if it may open it. */
  private address(value: unknown): string {
    const url = checkUrl(value);
    if (this.offLimits(url)) throw new Error(AD_SCREEN_REFUSAL);
    return url;
  }

  /** Refuses a click on a link to a page that's off limits, before it loads. */
  private async checkLink(element: Locator): Promise<void> {
    const href = await element.evaluate(LINK_ADDRESS).catch(() => null);
    if (this.offLimits(href)) throw new Error(AD_SCREEN_REFUSAL);
  }

  /**
   * Refuses the call if the tab is now on a page agents must stay off, whatever way it got there. If
   * the call may have sent it there, by a redirect, a script or a button, the tab is emptied, so it
   * doesn't stay open in the agent's hands. Otherwise it's left alone: the user may be using it.
   */
  private async stayOffAdScreens(tracked: TrackedPage, sentThere: boolean): Promise<void> {
    if (!this.offLimits(urlOf(tracked))) return;
    if (sentThere && !tracked.asleep && !tracked.handoff) {
      await this.deps.browsers
        .exclusive(tracked.account, () => tracked.page.goto("about:blank", { timeout: 10_000 }))
        .catch(() => undefined);
    }
    throw new Error(AD_SCREEN_REFUSAL);
  }

  /** Notes that the tab was sent to another page: nothing typed is left, and its keep-open site may differ. */
  private moved(tracked: TrackedPage, asked?: string): void {
    tracked.typed = null;
    const site = asked ? nextKeep(asked, null, this.keepOpen()) : null;
    tracked.keep = nextKeep(tracked.page.url(), site ?? tracked.keep, this.keepOpen());
  }

  private keepOpen(): string[] {
    return this.deps.accounts.keepOpen?.() ?? DEFAULT_KEEP_OPEN;
  }

  /**
   * Whether another session's agent is using the tab. Agents in one session may share theirs, and
   * between two agents made before sessions were identified there's no telling.
   */
  private takenBy(tracked: TrackedPage, caller: Caller): boolean {
    if (tracked.session === caller.session) return false;
    return inUseByAnother(factsOf(tracked), caller, this.sessions, Date.now());
  }

  /**
   * Navigates, then brings the window and tab forward so the page has real focus, and gives the
   * page a moment to settle before the next action.
   */
  private async navigate(tracked: TrackedPage, go: () => Promise<unknown>): Promise<void> {
    await go();
    await this.deps.input.loaded(tracked.page, this.windowRef(tracked));
    this.deps.pacing.loaded(tracked.page);
  }

  /** Where the tab's input goes, and how focus "never" switches to it. */
  private windowRef(tracked: TrackedPage): WindowRef {
    return { title: windowTitle(tracked.account), hwnd: tracked.hwnd, show: () => this.deps.browsers.showTab(tracked) };
  }

  /** account_health: a live check of closed profiles, and the last daily check for open ones. */
  private health(allowed: Account[], only: Account | null): string {
    const accounts = (only ? [only] : allowed).filter((a) => !a.scratch);
    if (!accounts.length) return "This project only has the scratch profile, which never holds logins, so there's nothing to check.";
    const sqlite = loadSqlite();
    const last = readReport(localHealthFile());
    const lines = accounts.map((account) => {
      const open = this.deps.browsers.isOpen(account.name);
      if (!sqlite) return describeHealth(account.name, last?.profiles?.[account.name] ?? { state: "error", error: "this Node.js can't read cookie databases" });
      const health = checkProfile(account, { sqlite, isOpen: open });
      const previous = last?.profiles?.[account.name];
      return describeHealth(account.name, health.state === "open" && previous?.sites ? { ...previous, state: "open" } : health);
    });
    return `## Agent Chrome sign-ins on this PC\nFrom cookie names and expiry dates only. "signed out" means the site has cookies but no live sign-in cookie.\n${lines.join("\n")}`;
  }

  /** A warning to add to a reply when the tab is showing a bot check. */
  private async challengeNote(tracked: TrackedPage): Promise<string> {
    const challenge = await detectChallenge(tracked.page).catch(() => null);
    return challenge ? `\n\n${challengeMessage(tracked.id, challenge, windowTitle(tracked.account), pcName())}` : "";
  }

  private pick(allowed: Account[], requested: unknown, project: string, explicit: boolean): Account {
    const names = allowed.map((a) => a.name).join(", ");
    if (typeof requested === "string" && requested) {
      const found = allowed.find((a) => a.name === requested);
      if (!found) throw new Error(`This project can't use an account called "${requested}". It can use: ${names}.`);
      return found;
    }
    if (explicit) throw new Error(`Say which account. This project can use: ${names}.`);
    const current = allowed.find((a) => a.name === this.current.get(project));
    if (current) return current;
    if (allowed.length === 1) return allowed[0];
    throw new Error(`Pick an account with use_account, or pass account. This project can use: ${names}.`);
  }

  /** The tab `id` for `tool`, if the caller may use it now; it's then the last to have used it. */
  private page(id: unknown, allowed: Account[], caller: Caller, tool: string): TrackedPage {
    const { project } = caller;
    if (typeof id !== "number" || !Number.isInteger(id)) throw new Error("Pass the pageId of a tab from list_pages or new_page.");
    const tracked = this.deps.browsers.get(id);
    const visible = tracked && this.canSee(tracked, allowed, caller);
    if (!tracked || !visible) {
      throw new Error(`Tab ${id} isn't one this project can use, or another project has taken it over since. Open the page with new_page, or call list_pages.`);
    }
    // Before anything else, and without waking it, which would load it.
    if (this.offLimits(urlOf(tracked))) throw new Error(`${AD_SCREEN_REFUSAL} Tab ${id} is on a Google ad screen, so leave it alone; open other pages with new_page.`);
    if (this.takenBy(tracked, caller)) {
      throw new Error(`Tab ${id} is in use by another session. Open the page you need with new_page, which gives you a tab of your own.`);
    }
    const facts = factsOf(tracked);
    if (keptForAnother(facts, caller, this.sessions)) {
      if (!ONLY_LOOKS.has(tool)) {
        throw new Error(`Tab ${id} belongs to another session that's still open, so you can look at it but not use it. Open the page you need with new_page, which gives you a tab of your own.`);
      }
      // Still its session's: looking changes nothing.
      return tracked;
    }
    const key = callerKey(caller);
    if (tracked.usedBy !== null && tracked.usedBy !== key && ACTS.has(tool)) {
      throw new Error(`Another agent has used tab ${id} since you last did, so it may be on another page. Call take_snapshot to see it, then carry on.`);
    }
    // A tab nobody's session needs any more is now this one's; one the user opened stays theirs.
    if (tracked.owner !== null && caller.session !== null && abandoned(facts, this.sessions, Date.now())) {
      tracked.session = caller.session;
      tracked.listed = false;
    }
    // Always together: a tab that says when it was last used but not by whom looks, to the agent
    // using it, like somebody else's.
    tracked.usedBy = key;
    tracked.lastUsed = Date.now();
    return tracked;
  }

  private canSee(tracked: TrackedPage, allowed: Account[], { project, session }: Caller): boolean {
    if (!allowed.some((a) => a.name === tracked.account)) return false;
    // A renamed project's new agents have its new name, but are in the same session.
    if (session !== null && tracked.session === session) return true;
    return !this.deps.settings.get().restrictToOwnTabs || tracked.owner === project;
  }

  private element(tracked: TrackedPage, ref: unknown): Locator {
    // Refs inside frames carry the frame first, such as f1e3; Patchright finds those too, out-of-process frames included.
    if (typeof ref !== "string" || !/^(?:f\d+)?[a-z]*\d+$/i.test(ref)) throw new Error("Pass the element's ref from take_snapshot, such as e12 or f1e3.");
    return tracked.page.locator(`aria-ref=${ref}`);
  }

  private describeAccounts(allowed: Account[], project: string): string {
    const current = this.current.get(project);
    const lines = allowed.map(
      (a) => `- ${a.name}${a.name === current ? " (current)" : ""}: ${this.deps.browsers.isOpen(a.name) ? "open" : "not open yet"}, window "${windowTitle(a.name)}"`,
    );
    const notes: string[] = [];
    if (allowed.some((a) => a.scratch)) {
      notes.push(
        "scratch is a Chrome with no logins, shared by projects no account lists and wiped every time it starts. Never sign in to anything there or enter personal details; if a task needs a login, ask the user to add this project to an account.",
      );
    }
    const problem = this.deps.accounts.problem();
    if (problem) notes.push(`The accounts file has a problem, so only scratch is available: ${problem}.`);
    if (this.deps.pc?.focusNever()) {
      notes.push("On this PC Agent Chrome never comes to the front: tabs open in the account's window without bringing it forward, and autofill_login isn't available.");
    }
    return `## Agent Chrome accounts for ${project}\n${lines.join("\n")}${notes.length ? `\n\n${notes.join("\n")}` : ""}`;
  }

  private describePages(allowed: Account[], caller: Caller, only?: string): string {
    const all = this.deps.browsers.list().filter((p) => p.account === (only ?? p.account) && allowed.some((a) => a.name === p.account));
    const visible = all.filter((p) => this.canSee(p, allowed, caller));
    const lines = visible.map((p) => {
      const marks = [
        p.dialog ? "dialog open" : "",
        p.usedBy === callerKey(caller) && caller.agent !== null ? "yours" : this.takenBy(p, caller) ? "in use by another session" : keptForAnother(factsOf(p), caller, this.sessions) ? "another session's" : "",
        p.asleep ? "asleep, loads when used" : "",
      ].filter(Boolean);
      return `${p.id} [${p.account}]: ${this.offLimits(urlOf(p)) ? AD_SCREEN_LABEL : urlOf(p)}${marks.length ? ` (${marks.join(", ")})` : ""}`;
    });
    const hidden = all.length - visible.length;
    if (hidden > 0) lines.push(`(${hidden} other tab${hidden === 1 ? "" : "s"} hidden: they weren't opened by this project)`);
    return `## Pages\n${lines.length ? lines.join("\n") : "(none)"}`;
  }
}

/** Playwright errors carry the method name, stack lines and a call log; agents need the first line. */
function conciseError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.split(/\nCall log:/)[0].split("\n")[0].replace(/^[\w.]+: (Error: )?/, "").trim() || raw;
}

/** An address that turns out to be a file downloads it and leaves the page where it was. */
function unlessDownload(error: unknown): void {
  if (!/Download is starting/i.test(String(error))) throw error;
}

/** Clears the page's back and forward list. */
async function forgetHistory(page: Page): Promise<void> {
  try {
    const session = await page.context().newCDPSession(page);
    try {
      await session.send("Page.resetNavigationHistory");
    } finally {
      await session.detach();
    }
  } catch {
    // The page has closed.
  }
}

/** Tells the agent about a dialog its action opened, which it must answer before anything else. */
/** Waits for `loading`, or stops waiting as soon as the page is held up by a dialog. */
async function untilDialog(tracked: TrackedPage, loading: Promise<unknown>): Promise<void> {
  let stop = false;
  const dialog = (async () => {
    while (!stop && !tracked.dialog) await new Promise((resolve) => setTimeout(resolve, 100));
  })();
  try {
    await Promise.race([loading, dialog]);
  } finally {
    stop = true;
    loading.catch(() => undefined);
  }
}

/** Refusal for input on a tab handed to the user with show_window. */
function handoffMessage(tab: number): string {
  return (
    `Tab ${tab} is handed to the user (show_window), so it takes no input from agents until they're done. ` +
    `Wait for them to answer your popup, then take_snapshot to see the page; after that you can carry on.`
  );
}

function dialogNote(tracked: TrackedPage): string {
  const dialog = tracked.dialog;
  return dialog ? `\nThe page opened ${withArticle(dialog.type())} dialog: "${dialog.message()}". Answer it with handle_dialog.` : "";
}

function text(value: string): Content[] {
  return [{ type: "text", text: value }];
}

function timeoutOf(args: Args): number {
  const t = args.timeout;
  return typeof t === "number" && t > 0 && t <= MAX_TIMEOUT_MS ? t : MAX_TIMEOUT_MS;
}

/** Web pages only, as in the chrome tools: no browser, extension or local file pages, no javascript: URLs. */
function checkUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("Pass a URL.");
  const url = value.trim();
  if (/^about:blank$/i.test(url)) return url;
  let protocol: string | null = null;
  try {
    protocol = new URL(url).protocol;
  } catch {
    // Not absolute.
  }
  if (protocol && ALLOWED_PROTOCOLS.has(protocol)) return url;
  throw new Error("Agents can only open web pages (http and https URLs), not browser, extension or local file pages.");
}

function withArticle(word: string): string {
  return `${/^[aeiou]/i.test(word) ? "an" : "a"} ${word}`;
}
