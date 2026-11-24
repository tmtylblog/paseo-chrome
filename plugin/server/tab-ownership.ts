import type { JsonRpcMessage } from "./chrome-bridge";

/** Tools that act on Chrome as a whole rather than on one page, and are safe to pass through. */
const PAGE_LIST_TOOLS = new Set(["list_pages", "new_page"]);

const PAGE_LINE = /^(\d+): /;

interface ToolCallParams {
  name?: unknown;
  arguments?: Record<string, unknown>;
}

interface ToolResult {
  content?: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/**
 * Keeps each project's agents to the tabs that project opened. Chrome DevTools MCP gives every
 * page an ID and page tools must name one, so a call that names a page the project doesn't own is
 * refused, and page lists in replies are cut down to the project's own pages.
 *
 * A project owns the tab `new_page` opens and any popup that opens from one of its tabs while a
 * tool runs. Ownership lives in memory: page IDs restart when the Chrome MCP server does.
 */
export class TabOwnership {
  private readonly owners = new Map<number, string>();

  /** Returns an error reply if the call reaches outside the project's tabs, otherwise null. */
  check(message: JsonRpcMessage, project: string): JsonRpcMessage | null {
    if (message.method !== "tools/call") return null;
    const params = (message.params ?? {}) as ToolCallParams;
    const pageId = params.arguments?.pageId;
    if (typeof pageId !== "number" || this.owners.get(pageId) === project) return null;
    if (typeof params.name === "string" && PAGE_LIST_TOOLS.has(params.name)) return null;
    return toolError(
      message,
      `Page ${pageId} wasn't opened by this project, so it's off limits. Open your own tab with new_page, or call list_pages to see the tabs this project opened.`,
    );
  }

  /**
   * Records pages the call opened and, if `hideOthers`, hides other projects' and the user's pages
   * in the reply. Pages are recorded even while the restriction is off, so switching it on later
   * doesn't lock agents out of their own tabs.
   */
  filter(message: JsonRpcMessage, reply: JsonRpcMessage, project: string, hideOthers: boolean): JsonRpcMessage {
    const params = (message.params ?? {}) as ToolCallParams;
    const result = reply.result as ToolResult | undefined;
    if (message.method !== "tools/call" || !result?.content) return reply;

    const text = result.content.map((part) => part.text ?? "").join("\n");
    if (params.name === "new_page" && !result.isError) {
      const opened = selectedPageId(text);
      if (opened !== null) this.owners.set(opened, project);
    }
    if (typeof params.arguments?.pageId === "number") {
      for (const id of section(text, "## Opened pages")) this.owners.set(id, project);
    }
    if (params.name === "close_page" && !result.isError && typeof params.arguments?.pageId === "number") {
      const closed = params.arguments.pageId;
      if (!section(text, "## Pages").includes(closed)) this.owners.delete(closed);
    }
    if (!hideOthers) return reply;

    return {
      ...reply,
      result: {
        ...result,
        content: result.content.map((part) =>
          part.type === "text" && part.text ? { ...part, text: this.filterText(part.text, project) } : part,
        ),
        ...(result.structuredContent ? { structuredContent: this.filterStructured(result.structuredContent, project) } : {}),
      },
    };
  }

  private filterText(text: string, project: string): string {
    const lines = text.split("\n");
    const kept: string[] = [];
    let inPageList = false;
    let hidden = 0;
    for (const line of lines) {
      if (line.startsWith("## ")) {
        if (inPageList && hidden > 0) kept.push(hiddenNote(hidden));
        inPageList = line === "## Pages" || line === "## Opened pages";
        hidden = 0;
        kept.push(line);
        continue;
      }
      const match = inPageList ? PAGE_LINE.exec(line) : null;
      if (match && this.owners.get(Number(match[1])) !== project) {
        hidden++;
        continue;
      }
      kept.push(line);
    }
    if (inPageList && hidden > 0) kept.push(hiddenNote(hidden));
    return kept.join("\n");
  }

  private filterStructured(content: Record<string, unknown>, project: string): Record<string, unknown> {
    const filtered: Record<string, unknown> = { ...content };
    for (const key of ["pages", "openedPages"]) {
      const pages = content[key];
      if (Array.isArray(pages)) {
        filtered[key] = pages.filter(
          (page) => typeof page?.id === "number" && this.owners.get(page.id) === project,
        );
      }
    }
    return filtered;
  }
}

function hiddenNote(count: number): string {
  return `(${count} other tab${count === 1 ? "" : "s"} hidden: they weren't opened by this project)`;
}

/** The page marked [selected] in a `## Pages` list, which after new_page is the new tab. */
function selectedPageId(text: string): number | null {
  for (const line of text.split("\n")) {
    const match = PAGE_LINE.exec(line);
    if (match && / \[selected\]/.test(line)) return Number(match[1]);
  }
  return null;
}

/** Page IDs listed under a heading, up to the next heading. */
function section(text: string, heading: string): number[] {
  const ids: number[] = [];
  let inside = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("## ")) {
      inside = line === heading;
      continue;
    }
    const match = inside ? PAGE_LINE.exec(line) : null;
    if (match) ids.push(Number(match[1]));
  }
  return ids;
}

export function toolError(message: JsonRpcMessage, text: string): JsonRpcMessage {
  return { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text }], isError: true } };
}
