import type { AgentIdentity } from "./http-endpoint";
import type { JsonRpcMessage } from "./chrome-bridge";
import { appliedValue, BROWSER_KEY, type BrowserChoice, type BrowserPlan, parseBrowserChoice } from "./browser-choice";
import { toolError } from "./tab-ownership";

type Handle = (message: JsonRpcMessage, project: string | null, account?: string | null, who?: AgentIdentity) => Promise<JsonRpcMessage | null>;

/** The part of Paseo's API used here. */
interface WorkspacesApi {
  ref(workspaceId: string): unknown;
}
interface WorkspaceHandle {
  refresh(): Promise<{ metadata?: Record<string, unknown> | null } | null>;
}

/** A pick is read again after this long, so a changed one is noticed by the next call or so. */
const FRESH_MS = 2_000;
/** A call waits at most this long for Paseo to say what's picked. */
const READ_WAIT_MS = 2_000;

/**
 * The browser the user has picked for each Paseo session, as it is now. An agent keeps the MCP
 * config it was created with, so without this a session's running agent would stay on the browser it
 * started with, whatever the user picks later.
 */
export class SessionPicks {
  private readonly reads = new Map<string, { at: number; pick: Promise<BrowserChoice | null> }>();
  private readonly known = new Map<string, BrowserChoice>();

  constructor(
    /** Null until Paseo has handed over its API, which it does with the first hook. */
    private readonly workspaces: () => WorkspacesApi | null,
    private readonly now: () => number = Date.now,
    private readonly waitMs = READ_WAIT_MS,
  ) {}

  /** The session's pick; "project" when there's none. Null if that can't be told and never could. */
  async of(session: string | null | undefined): Promise<BrowserChoice | null> {
    if (!session) return null;
    const last = this.reads.get(session);
    if (last && this.now() - last.at < FRESH_MS) return last.pick;
    const pick = this.read(session);
    this.reads.set(session, { at: this.now(), pick });
    return pick;
  }

  private async read(session: string): Promise<BrowserChoice | null> {
    const api = this.workspaces();
    if (api) {
      let timer: NodeJS.Timeout | undefined;
      try {
        const workspace = await Promise.race([
          (api.ref(session) as WorkspaceHandle).refresh(),
          new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("timed out")), this.waitMs))),
        ]);
        if (workspace) this.known.set(session, parseBrowserChoice(workspace.metadata?.[BROWSER_KEY]));
      } catch {
        // What was last known still stands.
      } finally {
        clearTimeout(timer);
      }
    }
    return this.known.get(session) ?? null;
  }
}

interface SessionBrowserDeps {
  picks: Pick<SessionPicks, "of">;
  /** What a pick means for a project (planBrowsers with this PC's accounts and switches). */
  plan(choice: BrowserChoice, project: string): BrowserPlan;
  /** Notes on the session which browser it now uses, for the folder tree to show. */
  record(session: string, value: string): void;
}

const EVERYDAY_PICKED =
  "The user has set this session to their everyday Chrome, so Agent Chrome isn't available to it. Use the chrome tools. If you don't have those, this agent was started without them: tell the user that a new agent in this session gets them, or that they can pick an Agent Chrome account for the session instead.";

/**
 * Agent Chrome's handler, kept to the session's pick as it is now rather than as it was when the
 * agent was created. An agent whose pick has changed is told once, with its next reply, since its
 * instructions still name the old one. Agents from before sessions were sent along, and calls while
 * the pick can't be read, go by what the agent was created with.
 */
export function withSessionBrowser(agentChrome: Handle, { picks, plan, record }: SessionBrowserDeps): Handle {
  /** What each agent last heard it's kept to: an account, scratch, or null for the project's own. */
  const told = new Map<string, string | null>();
  return async (message, project, account = null, who) => {
    const pick = message.method === "tools/call" && project ? await picks.of(who?.session) : null;
    if (!pick || !project || !who?.session) return agentChrome(message, project, account, who);
    if (pick.kind === "everyday") return toolError(message, EVERYDAY_PICKED);
    const planned = plan(pick, project);
    const reply = await agentChrome(message, project, planned.only, who);
    const agent = who.agent ?? who.session;
    const before = told.has(agent) ? told.get(agent) : account;
    if (planned.only === before) return reply;
    told.set(agent, planned.only);
    record(who.session, appliedValue(planned.choice, { everyday: planned.everyday, agentChrome: planned.agentChrome.map((a) => a.name) }));
    return withNote(reply, changedNote(planned));
  };
}

function changedNote({ only, agentChrome }: BrowserPlan): string {
  const now =
    only === null
      ? `the project's own Agent Chrome accounts again: ${agentChrome.map((a) => a.name).join(", ") || "none"}`
      : agentChrome.some((a) => a.scratch)
        ? "only the scratch profile, which has no logins: never sign in to anything there"
        : `only the ${only} account, which is signed in to its own logins`;
  return `The user has changed this session's browser. It now uses ${now}. This replaces what your instructions say about which account or profile you have. Tabs you had in another account are no longer yours to use.`;
}

function withNote(reply: JsonRpcMessage | null, note: string): JsonRpcMessage | null {
  const result = reply?.result as { content?: unknown[] } | undefined;
  if (!reply || !Array.isArray(result?.content)) return reply;
  return { ...reply, result: { ...result, content: [...result.content, { type: "text", text: note }] } };
}
