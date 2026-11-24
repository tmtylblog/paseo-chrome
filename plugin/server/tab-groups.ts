/** Chrome ID of the Paseo Real Chrome extension, fixed by the key in its manifest. */
export const TAB_GROUPS_EXTENSION_ORIGIN = "chrome-extension://gjjoeklkbjaaikpjjebjojgjgoaamfmg";

/** How long a finished new_page waits for the extension to claim its tab. */
const CLAIM_WINDOW_MS = 15_000;

interface PendingTab {
  project: string;
  finishedAt: number | null;
}

/**
 * Tells the Paseo Real Chrome extension which project a newly opened tab belongs to. Chrome's
 * debugging protocol can't create tab groups, so the extension does the grouping and asks here
 * whenever a blank tab appears.
 *
 * new_page calls run one at a time, so the tab Chrome creates belongs to the oldest unclaimed
 * call. A tab you open by hand during that second could take the claim instead.
 */
export class TabGroupHints {
  private readonly pending: PendingTab[] = [];
  private queue: Promise<unknown> = Promise.resolve();

  track<T>(project: string, openPage: () => Promise<T>): Promise<T> {
    const run = async () => {
      const entry: PendingTab = { project, finishedAt: null };
      this.pending.push(entry);
      try {
        return await openPage();
      } finally {
        entry.finishedAt = Date.now();
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  claim(): string | null {
    const now = Date.now();
    while (this.pending.length > 0) {
      const entry = this.pending.shift()!;
      if (entry.finishedAt === null || now - entry.finishedAt < CLAIM_WINDOW_MS) {
        return entry.project;
      }
    }
    return null;
  }
}
