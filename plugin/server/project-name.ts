import type { PluginHookContext } from "@getpaseo/plugin/server";
import { basename } from "node:path";

const PAGE_SIZE = 200;
const MAX_PAGES = 10;

/** The project name Paseo shows in its sidebar for the workspace at `cwd`. */
export async function projectNameFor(cwd: string, paseo: PluginHookContext["paseo"]): Promise<string> {
  const target = normalize(cwd);
  try {
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await paseo.workspaces.list({
        includeBackground: true,
        page: { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) },
      });
      const match = result.entries.find((workspace) => normalize(workspace.workspaceDirectory) === target);
      if (match?.projectDisplayName) return match.projectDisplayName;
      if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor) break;
      cursor = result.pageInfo.nextCursor;
    }
  } catch {
    // Fall back to the folder name below.
  }
  return basename(cwd) || "Paseo";
}

function normalize(path: string): string {
  const slashes = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? slashes.toLowerCase() : slashes;
}
