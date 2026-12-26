import type { JsonRpcMessage } from "./chrome-bridge";

/** Tools that act on Chrome as a whole rather than on one page, and are safe to pass through. */
const PAGE_LIST_TOOLS = new Set(["list_pages", "new_page"]);

/**
 * Isolated-context names are printed in page lists, so they're limited to characters that can't
 * break a list line.
 */
const ISOLATED_CONTEXT_NAME = /^[A-Za-z0-9 _.-]{1,64}$/;

/** Tools that read the last performance trace, whichever page they're given. */
const TRACE_READERS = new Set(["performance_stop_trace", "performance_analyze_insight"]);
const TRACE_TOOLS = new Set(["performance_start_trace", "performance_stop_trace"]);

/**
 * Tools whose replies are about the browser as a whole. The server adds the selected tab's state
 * (open dialog, emulation) to them, and that tab can be someone else's, so only the page lists are
 * kept.
 */
const PAGE_LIST_REPLIES = new Set(["list_pages", "new_page", "close_page", "select_page"]);
const PAGE_LIST_HEADINGS = new Set(["## Pages", "## Opened pages"]);

interface ToolCallParams {
  name?: unknown;
  arguments?: Record<string, unknown>;
}

export interface StructuredPage {
  id: number;
  url?: string;
  selected?: boolean;
}

interface ToolResult {
  content?: { type: string; text?: string }[];
  structuredContent?: { pages?: unknown; openedPages?: unknown };
  isError?: boolean;
}

/**
 * Keeps each project's agents to the tabs that project opened. Chrome DevTools MCP gives every
 * page an ID and page tools must name one, so a call that names a page the project doesn't own is
 * refused, and page lists in replies are cut down to the project's own pages.
 *
 * A project owns the tab `new_page` opens and any popup that opens from one of its tabs while a
 * tool runs. Which pages those are comes only from the server's structured content (its
 * `--experimentalStructuredContent` output), never from reply text, because reply text carries
 * things web pages control, like dialog and console messages and page titles. A page can only be
 * claimed the first time its ID is seen, so nothing can claim a tab that already existed.
 *
 * Ownership lives in memory and is cleared when the Chrome MCP server restarts, since page IDs
 * start again from 1.
 */
export class TabOwnership {
  private readonly owners = new Map<number, string>();
  private readonly seen = new Set<number>();
  /** Chrome DevTools MCP keeps one performance trace for everyone; this is whose it is. */
  private traceOwner: string | null = null;

  reset(): void {
    this.owners.clear();
    this.seen.clear();
    this.traceOwner = null;
  }

  /**
   * Gives `project` the tab a new_page call opened. `before` is every page ID that existed just
   * before the call, read from the server. The new tab is the selected page in the reply, and it
   * must be new and have the highest ID: if the page the agent opened stops counting as a page (say
   * it redirects to an extension page), the server falls back to selecting an existing tab, which
   * must not be handed over. A tab opened despite an error, such as one held up by a dialog, still
   * counts.
   */
  claimNewPage(reply: JsonRpcMessage, before: Set<number>, project: string): void {
    const result = reply.result as ToolResult | undefined;
    const pages = structuredPages(result?.structuredContent?.pages);
    for (const id of before) this.seen.add(id);
    const highest = Math.max(...pages.map((page) => page.id), ...before);
    const opened = pages.find((page) => page.selected);
    if (opened && !before.has(opened.id) && !this.seen.has(opened.id) && opened.id === highest) {
      this.owners.set(opened.id, project);
    }
  }

  /** Whether the project opened this tab. */
  owns(pageId: number, project: string): boolean {
    return this.owners.get(pageId) === project;
  }

  /** Returns an error reply if the call reaches outside the project's tabs, otherwise null. */
  check(message: JsonRpcMessage, project: string): JsonRpcMessage | null {
    if (message.method !== "tools/call") return null;
    const params = (message.params ?? {}) as ToolCallParams;
    const isolatedContext = params.arguments?.isolatedContext;
    if (isolatedContext !== undefined && !(typeof isolatedContext === "string" && ISOLATED_CONTEXT_NAME.test(isolatedContext))) {
      return toolError(message, "isolatedContext names can only use letters, numbers, spaces, dots, dashes and underscores.");
    }
    const name = String(params.name);
    if (TRACE_READERS.has(name) && this.traceOwner !== project) {
      return toolError(message, "The last performance trace was recorded by another project. Record your own with performance_start_trace.");
    }
    if (TRACE_TOOLS.has(name) && params.arguments?.filePath !== undefined) {
      // A trace file records every tab in the browser, not just the one it was started on.
      return toolError(message, "Saving performance traces to a file isn't available, because the file would include other tabs.");
    }
    if (PAGE_LIST_TOOLS.has(name)) return null;
    const pageId = params.arguments?.pageId;
    if (typeof pageId !== "number" || !Number.isInteger(pageId)) {
      // Every page tool names its page. One that doesn't would act on whichever tab is selected.
      return toolError(message, "Pass the pageId of a tab this project opened.");
    }
    if (this.owners.get(pageId) === project) return null;
    return toolError(
      message,
      `Page ${pageId} wasn't opened by this project, so it's off limits. Open your own tab with new_page, or call list_pages to see the tabs this project opened.`,
    );
  }

  /**
   * Records pages the call opened and, if `hideOthers`, hides other projects' and the user's pages
   * in the reply. Pages are recorded even while the restriction is off, so switching it on later
   * doesn't lock agents out of their own tabs. The structured content is always stripped, since
   * agents are only meant to see the text.
   */
  filter(message: JsonRpcMessage, reply: JsonRpcMessage, project: string, hideOthers: boolean): JsonRpcMessage {
    const params = (message.params ?? {}) as ToolCallParams;
    const result = reply.result as ToolResult | undefined;
    if (message.method !== "tools/call" || !result) return reply;
    const { structuredContent, ...visible } = result;

    const pages = structuredPages(structuredContent?.pages);
    const openedPages = structuredPages(structuredContent?.openedPages);
    const unseen = (page: StructuredPage) => !this.seen.has(page.id);

    if (!result.isError) {
      // While another trace runs, the server refuses with a normal reply that starts with "Error:".
      const text = result.content?.[0]?.text ?? "";
      if (params.name === "performance_start_trace" && !text.startsWith("Error:")) this.traceOwner = project;
      // new_page is handled by claimNewPage.
      if (params.name !== "new_page" && typeof params.arguments?.pageId === "number") {
        // Popups the call's page opened. With the restriction on, check() made sure it's ours.
        for (const page of openedPages.filter(unseen)) this.owners.set(page.id, project);
      }
      if (params.name === "close_page" && typeof params.arguments?.pageId === "number" && pages.length > 0) {
        const closed = params.arguments.pageId;
        if (!pages.some((page) => page.id === closed)) this.owners.delete(closed);
      }
    }
    for (const page of [...pages, ...openedPages]) this.seen.add(page.id);

    if (!hideOthers || !visible.content) return { ...reply, result: visible };
    const hidden = [...pages, ...openedPages].filter((page) => this.owners.get(page.id) !== project);
    const listOnly = PAGE_LIST_REPLIES.has(String(params.name));
    return {
      ...reply,
      result: {
        ...visible,
        content: visible.content.map((part) => {
          if (part.type !== "text" || !part.text) return part;
          const text = listOnly ? onlyPageLists(part.text, Boolean(result.isError)) : part.text;
          return { ...part, text: hidePages(text, hidden) };
        }),
      },
    };
  }
}

/** The page-list sections of a reply, plus its first line if it's an error, which says what went wrong. */
function onlyPageLists(text: string, isError: boolean): string {
  const lines = text.split("\n");
  const kept: string[] = isError && lines[0] && !lines[0].startsWith("#") ? [lines[0]] : [];
  let inList = false;
  for (const line of lines) {
    if (line.startsWith("#")) inList = PAGE_LIST_HEADINGS.has(line);
    if (inList) kept.push(line);
  }
  return kept.join("\n");
}

export function structuredPages(value: unknown): StructuredPage[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (page): page is StructuredPage => typeof page?.id === "number" && Number.isInteger(page.id),
  );
}

/**
 * Removes the list lines for pages the project mustn't see. A page's line starts with its ID and
 * contains its URL; page titles and URLs can't contain line breaks, so each page is one line.
 */
function hidePages(text: string, hidden: StructuredPage[]): string {
  if (hidden.length === 0) return text;
  let count = 0;
  const kept = text.split("\n").filter((line) => {
    const page = hidden.find((candidate) => line.startsWith(`${candidate.id}: `));
    if (!page || (page.url && !line.includes(page.url))) return true;
    count++;
    return false;
  });
  const ids = new Set(hidden.map((page) => page.id));
  if (count > 0) {
    kept.push(`(${ids.size} other tab${ids.size === 1 ? "" : "s"} hidden: they weren't opened by this project)`);
  }
  return kept.join("\n");
}

export function toolError(message: JsonRpcMessage, text: string): JsonRpcMessage {
  return { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text }], isError: true } };
}
