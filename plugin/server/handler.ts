import { createHash } from "node:crypto";
import { AD_SCREEN_LABEL, AD_SCREEN_REFUSAL, isAdScreen, type OffLimits } from "./ad-screens";
import type { ChromeBridge, JsonRpcMessage } from "./chrome-bridge";
import type { AgentIdentity } from "./http-endpoint";
import type { SettingsStore } from "./settings";
import type { TabGroupHints } from "./tab-groups";
import { structuredPages, type StructuredPage, toolError, type TabOwnership } from "./tab-ownership";

interface HandlerDeps {
  bridge: Pick<ChromeBridge, "handle"> & Partial<Pick<ChromeBridge, "notConnected">>;
  settings: SettingsStore;
  ownership: TabOwnership;
  tabGroups: TabGroupHints;
  /**
   * Whether the browser the user picked for the agent's Paseo session includes their everyday
   * Chrome, which then goes before the project's switch; null if there's no telling.
   */
  picked?: (project: string, who?: AgentIdentity) => Promise<boolean | null>;
  /** The pages agents must stay off. Only tests pass their own. */
  offLimits?: OffLimits;
}

/**
 * Web pages only. Chrome's own pages (chrome://inspect lists every tab, chrome://newtab your top
 * sites), extension pages, view-source: and local files are all off limits. data: pages run in a
 * blank origin with none of your logins.
 */
const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "data:"]);

const MAX_TIMEOUT_MS = 60_000;

/** Tools that can send a tab to another page. */
const MOVES = new Set(["navigate_page", "click", "drag", "fill", "fill_form", "press_key", "type_text", "evaluate_script", "handle_dialog", "upload_file"]);

/**
 * Handles one MCP message from an agent in `project`, applying the user's settings: projects
 * switched off get no browser, with the tab restriction on agents only reach their own tabs, and
 * while scripts need approval, navigation can't be used to run them.
 */
export function createHandler({ bridge, settings, ownership, tabGroups, picked, offLimits = isAdScreen }: HandlerDeps) {
  return async (message: JsonRpcMessage, project: string | null, _account?: string | null, who?: AgentIdentity): Promise<JsonRpcMessage | null> => {
    if (message.method !== "tools/call") return bridge.handle(message);
    if (!project) {
      // Every agent the plugin sets up says which project it's in.
      return toolError(message, "This Chrome connection doesn't say which Paseo project it belongs to.");
    }
    const everyday = (await picked?.(project, who)) ?? null;
    if (everyday === false && settings.isProjectEnabled(project)) {
      return toolError(message, "The user has set this session to Agent Chrome, so their everyday Chrome isn't available to it. Use the Agent Chrome tools.");
    }
    if (!everyday && !settings.isProjectEnabled(project)) {
      return toolError(
        message,
        `Chrome is switched off for the "${project}" project. The user can switch it on in the Paseo Chrome extension.`,
      );
    }
    const { restrictToOwnTabs, askBeforeRiskyTools } = settings.get();
    message = withLimits(message, project);
    const refused =
      navigationRefusal(message, askBeforeRiskyTools) ?? (restrictToOwnTabs ? ownership.check(message, project) : null);
    if (refused) return refused;

    const { name, arguments: args = {} } = message.params as { name?: unknown; arguments?: Record<string, unknown> };
    if ((name === "new_page" || name === "navigate_page") && offLimits(args.url)) return toolError(message, AD_SCREEN_REFUSAL);

    const notConnected = await bridge.notConnected?.();
    if (notConnected) return toolError(message, notConnected);

    /** The reply as this project may see it. */
    const shown = (reply: JsonRpcMessage) => withoutAddresses(ownership.filter(message, reply, project, restrictToOwnTabs), pagesIn(reply), offLimits);

    if (!isNewPage(message)) {
      const owned = typeof args.pageId === "number" && ownership.owns(args.pageId, project);
      // Lists have no page of their own, and closing a tab the project opened shows nothing of it.
      if (name === "list_pages" || (name === "close_page" && owned)) {
        const reply = await bridge.handle(message);
        return reply && shown(reply);
      }
      // Which page the tab is on, from the server: before, so nothing happens on one that's off
      // limits, and after, since the call may have led there and its reply would show it.
      const before = await pageOf(bridge, args.pageId);
      if (before.failed) return toolError(message, before.failed);
      if (offLimits(before.url)) return toolError(message, `${AD_SCREEN_REFUSAL} That tab is on a Google ad screen, so leave it alone.`);
      const reply = await bridge.handle(message);
      // Always, since it also notes which tabs the call opened.
      const visible = reply && shown(reply);
      if (name === "close_page") return visible;
      const after = await pageOf(bridge, args.pageId);
      if (after.failed) return toolError(message, after.failed);
      if (!offLimits(after.url)) return visible;
      if (owned && MOVES.has(String(name))) await empty(bridge, args.pageId as number);
      return toolError(message, AD_SCREEN_REFUSAL);
    }
    // new_page calls are queued one at a time, so the pages listed just before are all that existed.
    return tabGroups.track(project, async () => {
      const before = await pageIds(bridge);
      const reply = await bridge.handle(message);
      if (reply && before) ownership.claimNewPage(reply, before, project);
      const visible = reply && shown(reply);
      // The address was fine, but it may have led on to one that isn't.
      const opened = reply && pagesIn(reply).find((page) => page.selected);
      if (!opened || !offLimits(opened.url) || before?.has(opened.id)) return visible;
      if (ownership.owns(opened.id, project)) await empty(bridge, opened.id);
      return toolError(message, AD_SCREEN_REFUSAL);
    });
  };
}

/**
 * Adjusts arguments every project shares the effects of. Timeouts are capped because several tools
 * hold one queue in the server for everyone, so a huge timeout would stall every project. Isolated
 * contexts share cookies by name, so each project's names get a tag of their own.
 */
function withLimits(message: JsonRpcMessage, project: string): JsonRpcMessage {
  const params = message.params as { name?: unknown; arguments?: Record<string, unknown> } | undefined;
  const args = params?.arguments;
  if (!args) return message;
  const next = { ...args };
  if (typeof next.timeout === "number" && !(next.timeout > 0 && next.timeout <= MAX_TIMEOUT_MS)) {
    next.timeout = MAX_TIMEOUT_MS;
  }
  if (typeof next.isolatedContext === "string") {
    const tag = createHash("sha256").update(project).digest("hex").slice(0, 8);
    if (!next.isolatedContext.endsWith(`-${tag}`)) next.isolatedContext = `${next.isolatedContext}-${tag}`;
  }
  return { ...message, params: { ...params, arguments: next } };
}

function listPages(bridge: Pick<ChromeBridge, "handle">): Promise<JsonRpcMessage | null> {
  return bridge.handle({ jsonrpc: "2.0", id: 0, method: "tools/call", params: { name: "list_pages", arguments: {} } });
}

/** Every page ID the server knows of, or null if it couldn't say. */
async function pageIds(bridge: Pick<ChromeBridge, "handle">): Promise<Set<number> | null> {
  const reply = await listPages(bridge);
  const pages = (reply?.result as { structuredContent?: { pages?: unknown } } | undefined)?.structuredContent?.pages;
  if (!Array.isArray(pages)) return null;
  return new Set(pages.map((page) => page?.id).filter((id): id is number => typeof id === "number"));
}

/** The pages a reply lists, from its structured content, which pages can't write to. */
function pagesIn(reply: JsonRpcMessage): StructuredPage[] {
  const { pages, openedPages } = (reply.result as { structuredContent?: { pages?: unknown; openedPages?: unknown } } | undefined)?.structuredContent ?? {};
  return [...structuredPages(pages), ...structuredPages(openedPages)];
}

/**
 * The address of the page a call is for: the tab with that ID or, for a call that names none, the
 * selected one. `failed` says why the server couldn't tell, in which case the call isn't made:
 * Chrome isn't reachable, usually. A tab that's gone has no address, and the server says so itself.
 */
async function pageOf(bridge: Pick<ChromeBridge, "handle">, pageId: unknown): Promise<{ url?: string; failed?: string }> {
  const reply = await listPages(bridge);
  const result = reply?.result as { structuredContent?: { pages?: unknown }; content?: { text?: string }[] } | undefined;
  if (!reply || !Array.isArray(result?.structuredContent?.pages)) {
    const why = reply?.error?.message ?? result?.content?.[0]?.text?.split("\n")[0];
    return { failed: `Couldn't check which page the tab is on${why ? `: ${why}` : "."}` };
  }
  const pages = structuredPages(result.structuredContent.pages);
  return { url: pages.find((page) => (typeof pageId === "number" ? page.id === pageId : page.selected))?.url };
}

/** Takes a tab the project opened off the page it's on. */
async function empty(bridge: Pick<ChromeBridge, "handle">, pageId: number): Promise<void> {
  await bridge.handle({ jsonrpc: "2.0", id: 0, method: "tools/call", params: { name: "navigate_page", arguments: { pageId, type: "url", url: "about:blank", timeout: 10_000 } } });
}

/** Takes the addresses of off-limits pages, which can name an account, out of the page lists in a reply. */
function withoutAddresses(reply: JsonRpcMessage, pages: StructuredPage[], offLimits: OffLimits): JsonRpcMessage {
  const hidden = pages.filter((page) => offLimits(page.url));
  const result = reply.result as { content?: { type: string; text?: string }[] } | undefined;
  if (hidden.length === 0 || !result?.content) return reply;
  const content = result.content.map((part) => {
    if (part.type !== "text" || !part.text) return part;
    const lines = part.text.split("\n").map((line) => {
      const page = hidden.find((candidate) => line.startsWith(`${candidate.id}: `) && line.includes(candidate.url!));
      return page ? `${page.id}: ${AD_SCREEN_LABEL}` : line;
    });
    return { ...part, text: lines.join("\n") };
  });
  return { ...reply, result: { ...result, content } };
}

/**
 * Refuses navigation to anything but web pages. While scripts need approval, it also refuses the
 * ways navigation can run them, since evaluate_script asks the user first: a javascript: URL runs
 * in the page it's opened on, and navigate_page's initScript runs in every page it loads.
 */
function navigationRefusal(message: JsonRpcMessage, askBeforeScripts: boolean): JsonRpcMessage | null {
  const params = message.params as { name?: unknown; arguments?: Record<string, unknown> } | undefined;
  if (params?.name !== "new_page" && params?.name !== "navigate_page") return null;
  const args = params.arguments ?? {};
  const askFirst = "The user has asked to approve scripts, so run JavaScript with evaluate_script instead.";
  if (askBeforeScripts && args.initScript !== undefined) {
    return toolError(message, `initScript isn't available. ${askFirst}`);
  }
  if (args.url === undefined) return null;

  const protocol = typeof args.url === "string" ? protocolOf(args.url) : null;
  if (protocol === "javascript:") {
    return askBeforeScripts ? toolError(message, `javascript: URLs aren't available. ${askFirst}`) : null;
  }
  if (protocol && ALLOWED_PROTOCOLS.has(protocol)) return null;
  if (protocol === "about:" && /^about:blank$/i.test(String(args.url).trim())) return null;
  return toolError(message, "Agents can only open web pages (http and https URLs), not browser, extension or local file pages.");
}

/** Parses the way Chrome does, which drops tabs and line breaks and ignores case in the scheme. */
function protocolOf(url: string): string | null {
  try {
    return new URL(url).protocol;
  } catch {
    // Not an absolute URL; check what's left once characters URLs ignore are removed.
    return /^javascript:/i.test(url.replace(/[\u0000- ]/g, "")) ? "javascript:" : null;
  }
}

function isNewPage(message: JsonRpcMessage): boolean {
  return message.method === "tools/call" && message.params?.name === "new_page";
}
