import type { PluginHookContext } from "@getpaseo/plugin/server";

const PAGE_SIZE = 200;
const MAX_PAGES = 10;

/**
 * The name the plugin knows the project for the workspace at `cwd` by: the name Paseo shows in its
 * sidebar. Settings and tab ownership are keyed by it, so if two different Paseo projects share a
 * name, each gets its root folder added to keep them apart. A folder Paseo doesn't list as a
 * workspace is known by its full path.
 */
export async function projectNameFor(cwd: string, paseo: PluginHookContext["paseo"]): Promise<string> {
  const target = normalize(cwd);
  const workspaces: { projectId: string; projectDisplayName: string; projectRootPath: string; workspaceDirectory?: string }[] = [];
  try {
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await paseo.workspaces.list({
        includeBackground: true,
        page: { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) },
      });
      workspaces.push(...result.entries);
      if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor) break;
      cursor = result.pageInfo.nextCursor;
    }
  } catch {
    // Fall back to the folder below.
  }

  const match = workspaces.find(
    (workspace) => workspace.workspaceDirectory && normalize(workspace.workspaceDirectory) === target,
  );
  if (!match?.projectDisplayName) return cwd;
  const shared = workspaces.some(
    (workspace) => workspace.projectDisplayName === match.projectDisplayName && workspace.projectId !== match.projectId,
  );
  return shared ? `${match.projectDisplayName} (${match.projectRootPath})` : match.projectDisplayName;
}

function normalize(path: string): string {
  const slashes = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? slashes.toLowerCase() : slashes;
}
