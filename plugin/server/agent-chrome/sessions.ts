import type { SessionFacts } from "./tab-policy";

/** A turn that never reported its end stops counting after this long. */
const LONGEST_TURN_MS = 24 * 60 * 60_000;
/** Paseo's list has to miss a session this many times in a row before it counts as ended. */
const MISSES = 2;

/**
 * Which Paseo sessions (workspaces) are open, and which have an agent mid-turn. Archiving is
 * reported as it happens; reconcile() checks against Paseo's own list, for sessions archived while
 * the plugin wasn't running.
 */
export class Sessions implements SessionFacts {
  /** Agents mid-turn: their session and when the turn began. */
  private readonly turns = new Map<string, { session: string | null; since: number }>();
  private readonly ended = new Map<string, number>();
  private readonly missed = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  turnStarted(agent: string, session: string | null): void {
    this.turns.set(agent, { session, since: this.now() });
  }

  /** The turn ended, or the agent closed or was archived. */
  turnEnded(agent: string): void {
    this.turns.delete(agent);
  }

  archived(session: string): void {
    if (!this.ended.has(session)) this.ended.set(session, this.now());
    for (const [agent, turn] of this.turns) if (turn.session === session) this.turns.delete(agent);
  }

  isWorking(session: string | null): boolean {
    if (session === null) return false;
    const oldest = this.now() - LONGEST_TURN_MS;
    return [...this.turns.values()].some((turn) => turn.session === session && turn.since > oldest);
  }

  endedAt(session: string | null): number | null {
    return session === null ? null : (this.ended.get(session) ?? null);
  }

  /**
   * Compares what's known with Paseo's complete list of open sessions. `known` are the sessions
   * that have tabs and were on that list before: Paseo leaves some kinds off it, and never having
   * been listed doesn't mean a session has ended.
   */
  reconcile(open: Set<string>, known: Iterable<string>): void {
    for (const session of open) {
      // Unarchived.
      this.ended.delete(session);
      this.missed.delete(session);
    }
    for (const session of new Set(known)) {
      if (open.has(session) || this.ended.has(session)) continue;
      const misses = (this.missed.get(session) ?? 0) + 1;
      this.missed.set(session, misses);
      if (misses >= MISSES) this.archived(session);
    }
  }
}
