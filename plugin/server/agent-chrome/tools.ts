import { writeFileSync } from "node:fs";
import type { Locator } from "./browser-types";
import type { JsonRpcMessage } from "../chrome-bridge";
import type { SettingsStore } from "../settings";
import { toolError } from "../tab-ownership";
import type { Account, AccountsStore } from "./accounts";
import type { AccountBrowsers, TrackedPage } from "./browsers";
import { challengeMessage, detectChallenge } from "./challenge";
import { checkProfile, describeHealth, loadSqlite, localHealthFile, readReport } from "./health";
import type { HumanInput, WindowRef } from "./input";
import { pcName, windowTitle } from "./launch";
import { siteOf, type Pacing } from "./pacing";
import type { PcSettings } from "./pc-settings";

type Args = Record<string, unknown>;
type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

interface ToolDef {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties: false };
}

const pageId = { type: "number", description: "The tab's ID, from list_pages or new_page." };
const uid = { type: "string", description: "The element's ref from take_snapshot, such as e12." };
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
      "Open a new tab in an account's window, straight at a URL. Tabs stay open when you're done: the user closes them, so there's no tool to close one. If the account already has the most tabs allowed on that site, your project's least recently used tab there is reused for the new page instead.",
    inputSchema: schema({ url: { type: "string", description: "http, https, data: or about:blank URL." }, account, timeout }, ["url"]),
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
    description: "Screenshot of what's visible in the tab, or of the visible part of one element. There are no full-page screenshots: they resize the page, which sites can notice. Scroll to see more.",
    inputSchema: schema({ pageId, uid, filePath: { type: "string", description: "Save to this file instead of returning the image." } }, ["pageId"]),
  },
  {
    name: "click",
    description: "Click an element, moving the mouse to it like a person.",
    inputSchema: schema({ pageId, uid, dblClick: { type: "boolean", description: "Double-click." } }, ["pageId", "uid"]),
  },
  { name: "hover", description: "Move the mouse over an element.", inputSchema: schema({ pageId, uid }, ["pageId", "uid"]) },
  {
    name: "fill",
    description: "Click into a text field and type a value like a person (with the odd typo put right), replacing what's there; or choose an option in a select. Never for passwords: use autofill_login.",
    inputSchema: schema({ pageId, uid, value: { type: "string" }, exact }, ["pageId", "uid", "value"]),
  },
  {
    name: "type_text",
    description: "Type text into the focused element like a person (with the odd typo put right). Never for passwords: use autofill_login.",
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
    description: "Press a key or combination, such as Enter, Escape, Tab or Control+A.",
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
      "Run a JavaScript function in the page and return its JSON result, e.g. `() => document.title` or `(el) => el.innerText` with args. Runs in an isolated world: it sees the DOM but not the page's own variables, and leaves no trace the page can see. mainWorld: true sees the page's variables but can be noticed.",
    inputSchema: schema({ pageId, function: { type: "string" }, args: { type: "array", items: { type: "string" }, description: "Element refs passed to the function." }, mainWorld: { type: "boolean" } }, ["pageId", "function"]),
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
}

/** Agent Chrome never closes a tab: the user closes them, which helps them tell the windows apart. */
export const TABS_STAY_OPEN =
  "Agent Chrome tabs are never closed by agents: the user closes them. Leave this tab open and carry on; reuse it with navigate_page if you need another page.";

const SCRATCH_NO_LOGINS =
  "The scratch profile never holds logins, so there's nothing to sign in with. If this task needs a login, stop and ask the user to add this project to one of their Agent Chrome accounts.";

/**
 * Runs one Agent Chrome tool for an agent in `project`. A project only reaches the accounts whose
 * lists include it (checked on every call, so editing the accounts file applies at once), and while
 * agents are kept to their own tabs, only the tabs it opened.
 */
export class AgentChromeTools {
  private readonly current = new Map<string, string>();

  constructor(private readonly deps: ToolDeps) {}

  async call(message: JsonRpcMessage, project: string): Promise<JsonRpcMessage> {
    const params = (message.params ?? {}) as { name?: unknown; arguments?: Args };
    const name = String(params.name);
    const args = params.arguments ?? {};
    try {
      const content = await this.run(name, args, project);
      return { jsonrpc: "2.0", id: message.id, result: { content } };
    } catch (error) {
      return toolError(message, conciseError(error));
    }
  }

  private async run(name: string, args: Args, project: string): Promise<Content[]> {
    const unavailable = this.deps.accounts.unavailable();
    if (unavailable) throw new Error(`Agent Chrome isn't available here: ${unavailable}.`);
    const allowed = this.deps.accounts.forProject(project);
    if (allowed.length === 0) throw new Error(`Agent Chrome has no profile for the "${project}" project.`);
    switch (name) {
      case "list_accounts":
        return text(this.describeAccounts(allowed, project));
      case "account_health":
        return text(this.health(allowed, typeof args.account === "string" && args.account ? this.pick(allowed, args.account, project, true) : null));
      case "use_account": {
        const chosen = this.pick(allowed, args.account, project, true);
        this.current.set(project, chosen.name);
        const opens = this.deps.browsers.isOpen(chosen.name) ? "" : " It opens with your first new_page.";
        return text(`Using ${chosen.name}. Its window is "${windowTitle(chosen.name)}".${opens}\n\n${this.describePages(allowed, project, chosen.name)}`);
      }
      case "close_page":
        // Gone from the tool list; refused for sessions that still have it.
        throw new Error(TABS_STAY_OPEN);
      case "list_pages":
        return text(this.describePages(allowed, project, typeof args.account === "string" ? this.pick(allowed, args.account, project, true).name : undefined));
      case "new_page": {
        const url = checkUrl(args.url);
        const chosen = this.pick(allowed, args.account, project, false);
        const site = siteOf(url);
        const max = this.deps.accounts.maxTabsPerSite();
        const onSite = site ? this.deps.browsers.list().filter((p) => p.account === chosen.name && siteOf(p.page.url()) === site) : [];
        if (site && onSite.length >= max) {
          // Tabs are never closed, so at the limit the project's own stalest tab on the site takes
          // the new page; if the project has none there, it's for the user to close one.
          const reuse = onSite.filter((p) => p.owner === project && !p.dialog && !p.handoff).sort((a, b) => a.lastUsed - b.lastUsed)[0];
          if (!reuse) {
            throw new Error(
              `${chosen.name} already has ${onSite.length} tabs open on ${site}, the most allowed, and none of them is this project's to reuse. Agents never close tabs, so ask the user to close one, or work in a tab you have with navigate_page.`,
            );
          }
          const was = reuse.page.url();
          reuse.lastUsed = Date.now();
          await this.deps.browsers.exclusive(chosen.name, () =>
            this.navigate(reuse, () => reuse.page.goto(url, { timeout: timeoutOf(args), waitUntil: "domcontentloaded" })),
          );
          return text(
            `${chosen.name} already has ${onSite.length} tabs open on ${site}, the most allowed, so your least recently used tab there, tab ${reuse.id} (was ${was}), now shows the new page. No tab was closed.${await this.challengeNote(reuse)}\n\n${this.describePages(allowed, project)}`,
          );
        }
        const tracked = await this.deps.browsers.newPage(chosen, project, url);
        // A dialog the page opens while loading holds up loading until handle_dialog answers it.
        await this.deps.browsers.exclusive(chosen.name, async () => {
          await this.navigate(tracked, () => untilDialog(tracked, tracked.page.waitForLoadState("domcontentloaded", { timeout: timeoutOf(args) })));
        });
        const note = tracked.dialog ? dialogNote(tracked) : await this.challengeNote(tracked);
        return text(`Opened tab ${tracked.id} in ${chosen.name}.${note}\n\n${this.describePages(allowed, project)}`);
      }
      case "list_console_messages":
      case "get_console_message":
        throw new Error(CONSOLE_UNAVAILABLE);
      case "show_window": {
        let shown: TrackedPage | undefined;
        if (args.pageId !== undefined) {
          shown = this.page(args.pageId, allowed, project);
        } else {
          const chosen = this.pick(allowed, args.account, project, false);
          if (!this.deps.browsers.isOpen(chosen.name)) {
            throw new Error(`${chosen.name}'s window isn't open. Open the page the user needs with new_page, then call show_window with its pageId.`);
          }
          shown = this.deps.browsers
            .list()
            .filter((p) => p.account === chosen.name && this.canSee(p, allowed, project))
            .sort((a, b) => b.lastUsed - a.lastUsed)[0];
          if (!shown) throw new Error(`This project has no tab in ${chosen.name}. Open the page the user needs with new_page, then call show_window with its pageId.`);
          shown.lastUsed = Date.now();
        }
        const target = shown;
        const done = await this.deps.browsers.exclusive(target.account, () => this.deps.browsers.show(target), { foreground: true });
        target.handoff = true;
        const tab = (await target.page.title().catch(() => "")) || target.page.url();
        const name = windowTitle(target.account);
        const titleBar = done.title && done.title !== name ? ` (its title bar reads "${done.title}")` : "";
        const changes = [done.restored ? "restored from the taskbar" : "", done.maximized ? "maximised" : ""].filter(Boolean).join(" and ");
        const front = done.foreground
          ? `It's in front${changes ? `, ${changes},` : ""} and its taskbar button is flashing.`
          : `Windows didn't let it take the front${changes ? ` (it was ${changes})` : ""}, so its taskbar button is flashing for the user to click.`;
        return text(
          `On ${pcName()}, the "${name}" window${titleBar} is showing tab ${target.id}, "${tab}". ${front}\n` +
            `Now ask the user in a popup to do the step themselves on ${pcName()} in the "${name}" window, on the "${tab}" tab, with Done / Not now options. ` +
            `Don't click, type or navigate in tab ${target.id} until they say they're done; then take_snapshot to see the page and carry on.`,
        );
      }
    }

    const tracked = this.page(args.pageId, allowed, project);
    const { page } = tracked;
    const title = windowTitle(tracked.account);
    const win: WindowRef = { title, hwnd: tracked.hwnd };
    const withWindow = <T>(fn: () => Promise<T>) => this.deps.browsers.exclusive(tracked.account, fn);
    // Input at a person's pace, and never on a bot check: that's for the user to solve.
    const act = <T>(fn: () => Promise<T>) =>
      withWindow(async () => {
        if (tracked.handoff) throw new Error(handoffMessage(tracked.id));
        await this.deps.pacing.ready(page);
        const challenge = await detectChallenge(page).catch(() => null);
        if (challenge) throw new Error(challengeMessage(tracked.id, challenge, title, pcName()));
        try {
          return await fn();
        } finally {
          this.deps.pacing.acted(page);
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
            if (type === "url") await page.goto(checkUrl(args.url), opts);
            else if (type === "back") await page.goBack(opts);
            else if (type === "forward") await page.goForward(opts);
            else if (type === "reload") await page.reload(opts);
            else throw new Error("type must be url, back, forward or reload.");
          }),
        );
        return text(`Tab ${tracked.id} is at ${page.url()}${await this.challengeNote(tracked)}`);
      }
      case "take_snapshot": {
        const snapshot = await page.ariaSnapshot({ mode: "ai", timeout: MAX_TIMEOUT_MS });
        // Reading the page again is how an agent picks up after the user said they're done.
        tracked.handoff = false;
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
        const image = await page.screenshot({ ...(clip ? { clip } : {}), timeout: MAX_TIMEOUT_MS });
        if (typeof args.filePath === "string") {
          writeFileSync(args.filePath, image);
          return text(`Saved the screenshot to ${args.filePath}.`);
        }
        return [{ type: "image", data: image.toString("base64"), mimeType: "image/png" }];
      }
      case "click":
        await act(() => this.deps.input.click(page, win, this.element(tracked, args.uid), { clickCount: args.dblClick ? 2 : 1 }));
        return text(`Clicked ${args.uid} in tab ${tracked.id}.${dialogNote(tracked)}`);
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
        const field = (await page.evaluate(`(${FIELD_KIND.toString()})(document.activeElement)`)) as FieldKind;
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
        // The agent's source becomes a function inside the page, never in the daemon, and is called
        // there with the elements.
        const fn = await page.evaluateHandle(`(${source})`, undefined, undefined, !args.mainWorld);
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
        return text(`Chose ${args.filePath} in ${args.uid}.`);
      default:
        throw new Error(`Agent Chrome has no tool called ${name}.`);
    }
  }

  /**
   * Navigates, then brings the window and tab forward so the page has real focus, and gives the
   * page a moment to settle before the next action.
   */
  private async navigate(tracked: TrackedPage, go: () => Promise<unknown>): Promise<void> {
    await go();
    await this.deps.input.loaded(tracked.page, { title: windowTitle(tracked.account), hwnd: tracked.hwnd });
    this.deps.pacing.loaded(tracked.page);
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

  private page(id: unknown, allowed: Account[], project: string): TrackedPage {
    if (typeof id !== "number" || !Number.isInteger(id)) throw new Error("Pass the pageId of a tab from list_pages or new_page.");
    const tracked = this.deps.browsers.get(id);
    const visible = tracked && this.canSee(tracked, allowed, project);
    if (!tracked || !visible) {
      throw new Error(`Tab ${id} isn't one this project can use. Open your own with new_page, or call list_pages.`);
    }
    tracked.lastUsed = Date.now();
    return tracked;
  }

  private canSee(tracked: TrackedPage, allowed: Account[], project: string): boolean {
    if (!allowed.some((a) => a.name === tracked.account)) return false;
    return !this.deps.settings.get().restrictToOwnTabs || tracked.owner === project;
  }

  private element(tracked: TrackedPage, ref: unknown): Locator {
    if (typeof ref !== "string" || !/^[a-z]*\d+$/i.test(ref)) throw new Error("Pass the element's ref from take_snapshot, such as e12.");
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
      notes.push("On this PC Agent Chrome never comes to the front: each tab opens in its own background window, and autofill_login isn't available.");
    }
    return `## Agent Chrome accounts for ${project}\n${lines.join("\n")}${notes.length ? `\n\n${notes.join("\n")}` : ""}`;
  }

  private describePages(allowed: Account[], project: string, only?: string): string {
    const all = this.deps.browsers.list().filter((p) => p.account === (only ?? p.account) && allowed.some((a) => a.name === p.account));
    const visible = all.filter((p) => this.canSee(p, allowed, project));
    const lines = visible.map((p) => `${p.id} [${p.account}]: ${p.page.url()}${p.dialog ? " (dialog open)" : ""}`);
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
