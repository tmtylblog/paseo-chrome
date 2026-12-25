import type { PluginHookContext } from "@getpaseo/plugin/server";
import type { OpenSessions } from "./agent-chrome/tab-keeper";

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
  const { workspaces } = await listWorkspaces(paseo);

  const match = workspaces.find(
    (workspace) => workspace.workspaceDirectory && normalize(workspace.workspaceDirectory) === target,
  );
  if (!match?.projectDisplayName) return cwd;
  return nameOf(match, workspaces);
}

/** Every open session's title by its ID, or null if Paseo didn't give the whole list. */
export async function listOpenSessions(paseo: PluginHookContext["paseo"]): Promise<OpenSessions | null> {
  const { workspaces, complete } = await listWorkspaces(paseo);
  return complete ? new Map(workspaces.map((workspace) => [workspace.id, workspace.title || workspace.name])) : null;
}

interface Workspace {
  id: string;
  name: string;
  title?: string | null;
  projectId: string;
  projectDisplayName: string;
  projectRootPath: string;
  workspaceDirectory?: string;
}

/** `complete` is false when some couldn't be read. */
async function listWorkspaces(paseo: PluginHookContext["paseo"]): Promise<{ workspaces: Workspace[]; complete: boolean }> {
  const workspaces: Workspace[] = [];
  try {
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await paseo.workspaces.list({
        includeBackground: true,
        page: { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) },
      });
      workspaces.push(...result.entries);
      if (!result.pageInfo.hasMore) return { workspaces, complete: true };
      if (!result.pageInfo.nextCursor) break;
      cursor = result.pageInfo.nextCursor;
    }
  } catch {
    // What was read so far.
  }
  return { workspaces, complete: false };
}

function nameOf(workspace: Workspace, all: Workspace[]): string {
  const shared = all.some((other) => other.projectDisplayName === workspace.projectDisplayName && other.projectId !== workspace.projectId);
  return shared ? `${workspace.projectDisplayName} (${workspace.projectRootPath})` : workspace.projectDisplayName;
}

function normalize(path: string): string {
  const slashes = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? slashes.toLowerCase() : slashes;
}
