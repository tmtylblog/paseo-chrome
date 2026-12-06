import type { Page } from "./browser-types";
import type { Random } from "./humanize";

const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));

/**
 * A person's pace on each tab: a moment to let a page settle after it loads, time to read what a
 * snapshot showed (in proportion to how much text there was), and an idle gap between actions.
 * Snapshots and screenshots return straight away; the next action on the tab waits.
 *
 * `scale` shrinks every wait (tests use 0).
 */
export class Pacing {
  private readonly readyAt = new WeakMap<Page, number>();

  constructor(
    private readonly random: Random = Math.random,
    private readonly scale = 1,
  ) {}

  /** A page just loaded: people wait for it to settle before doing anything. */
  loaded(page: Page): void {
    this.push(page, 800 + this.random() * 1700);
  }

  /** The agent just read the page: reading time grows with the amount of text, skimming speed. */
  read(page: Page, text: string): void {
    const words = text.split(/\s+/).filter((w) => /[a-z]/i.test(w)).length;
    const ms = clamp((words / 450) * 60_000 * (0.5 + this.random() * 0.6), 400, 9000);
    this.push(page, ms);
  }

  /** Waits until the tab is ready for the next action. */
  async ready(page: Page): Promise<void> {
    const wait = (this.readyAt.get(page) ?? 0) - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  }

  /** An action finished: a short idle gap before the next one, longer now and then. */
  acted(page: Page): void {
    const gap = 300 + this.random() * 900 + (this.random() < 0.12 ? 1000 + this.random() * 2500 : 0);
    this.push(page, gap);
  }

  private push(page: Page, ms: number): void {
    const at = Date.now() + ms * this.scale;
    this.readyAt.set(page, Math.max(this.readyAt.get(page) ?? 0, at));
  }
}

/**
 * The site a URL belongs to, for the per-site tab limit: the host without `www.`, cut to its last
 * two labels, or three where the second-level label is short (example.co.uk).
 */
export function siteOf(url: string): string | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!host || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host === "localhost") return host || null;
  const labels = host.replace(/^www\./, "").split(".");
  if (labels.length <= 2) return labels.join(".");
  const keep = labels[labels.length - 1].length === 2 && labels[labels.length - 2].length <= 3 ? 3 : 2;
  return labels.slice(-keep).join(".");
}
