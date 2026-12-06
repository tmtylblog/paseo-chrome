import type { Locator, Page } from "./browser-types";
import { aimAt, clickTiming, movePlan, typePlan, wheelPlan, type Point, type Random } from "./humanize";
import { readyWindow, type MouseStep, type WindowControl } from "./windows";

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** How page coordinates (CSS pixels) map to the screen for one action. */
interface Mapping {
  hwnd: number;
  /** Physical screen pixels of the page's top-left corner. */
  origin: Point;
  /** Physical pixels per CSS pixel (DPI scaling times page zoom). */
  scale: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/**
 * Human-looking input for Agent Chrome. With a window to post to (Windows, a visible window), the
 * mouse and wheel go to the account's window as Windows messages along human paths, which Chrome
 * treats exactly like a real mouse; keys go over CDP with a person's rhythm. Without one (headless
 * tests, other platforms), the same plans are played through CDP.
 *
 * Every action first makes the window ready: restored if minimised (or refused if it won't
 * restore), brought to the front, and the tab focused, so the page sees real focus.
 */
export class HumanInput {
  private readonly pointer = new WeakMap<Page, Point>();

  constructor(
    private readonly windows: WindowControl | null,
    private readonly random: Random = Math.random,
  ) {}

  /** Brings the page's window and tab forward, as a person switching to it would. */
  async focus(page: Page, title: string): Promise<Mapping | null> {
    const info = this.windows ? await readyWindow(this.windows, title) : null;
    await page.bringToFront();
    if (!info) return null;
    // Evaluated in Patchright's isolated world, which the page can't see.
    const geo = (await page.evaluate(
      "({ dpr: devicePixelRatio, screenX, screenY, outerWidth, outerHeight, innerWidth, innerHeight })",
    )) as { dpr: number; screenX: number; screenY: number; outerWidth: number; outerHeight: number; innerWidth: number; innerHeight: number };
    let origin: Point;
    if (info.origin) {
      origin = { x: info.origin[0], y: info.origin[1] };
    } else {
      // Chrome didn't expose its page area; work it out from the window's size instead.
      const dipScale = info.dpi / 96;
      const border = (geo.outerWidth - geo.innerWidth * (geo.dpr / dipScale)) / 2;
      origin = {
        x: Math.round((geo.screenX + border) * dipScale),
        y: Math.round((geo.screenY + geo.outerHeight - geo.innerHeight * (geo.dpr / dipScale) - border) * dipScale),
      };
    }
    return { hwnd: info.hwnd, origin, scale: geo.dpr };
  }

  async click(page: Page, title: string, locator: Locator, { clickCount = 1 } = {}): Promise<void> {
    return stopOnDialog(async () => {
      const mapping = await this.focus(page, title);
      const box = await this.reveal(page, locator, mapping);
      const target = aimAt(box, this.random);
      await this.moveTo(page, mapping, target, Math.min(box.width, box.height));
      for (let i = 0; i < clickCount; i++) {
        const { before, hold } = clickTiming(this.random);
        await this.buttons(page, mapping, i === 0 ? before : 70 + this.random() * 60, hold);
      }
    });
  }

  async hover(page: Page, title: string, locator: Locator): Promise<void> {
    return stopOnDialog(async () => {
      const mapping = await this.focus(page, title);
      const box = await this.reveal(page, locator, mapping);
      await this.moveTo(page, mapping, aimAt(box, this.random), Math.min(box.width, box.height));
    });
  }

  /** Scrolls by about `deltaY` CSS pixels (positive is down) with the wheel, over `locator` if given. */
  async scroll(page: Page, title: string, deltaY: number, locator?: Locator): Promise<void> {
    return stopOnDialog(async () => {
      const mapping = await this.focus(page, title);
      if (locator) {
        const box = await this.reveal(page, locator, mapping);
        await this.moveTo(page, mapping, aimAt(box, this.random), Math.min(box.width, box.height));
      } else if (!this.pointer.has(page)) {
        const view = await viewport(page);
        await this.moveTo(page, mapping, { x: view.width * (0.3 + this.random() * 0.4), y: view.height * (0.3 + this.random() * 0.4) }, 200);
      }
      await this.wheel(page, mapping, deltaY);
    });
  }

  /** Types into whatever has focus, with a person's rhythm, and with `typos` the odd slip put right. */
  async type(page: Page, title: string, text: string, { typos = false } = {}): Promise<void> {
    return stopOnDialog(async () => {
      await this.focus(page, title);
      await this.playKeys(page, typePlan(text, { typos, random: this.random }));
    });
  }

  /**
   * Presses a browser or extension shortcut (virtual-key codes) as real keyboard input. Those only
   * answer real input, not keys sent to the page. Needs the account's window, so not in headless.
   */
  async shortcut(page: Page, title: string, keys: number[]): Promise<void> {
    if (!this.windows) throw new Error("This needs Agent Chrome's own window on Windows.");
    const mapping = await this.focus(page, title);
    await this.windows.keys(mapping!.hwnd, keys);
  }

  /** Presses a key or combination such as `Enter` or `Control+A`, holding it like a person. */
  async press(page: Page, title: string, combo: string): Promise<void> {
    return stopOnDialog(async () => {
      await this.focus(page, title);
      const keys = combo.split("+").map((key) => key.trim()).filter(Boolean);
      for (const key of keys) {
        await this.cdp(page, () => page.keyboard.down(key));
        await sleep(30 + this.random() * 50);
      }
      for (const key of [...keys].reverse()) {
        await sleep(40 + this.random() * 60);
        await this.cdp(page, () => page.keyboard.up(key));
      }
    });
  }

  /** Scrolls the element into view with the wheel if it's off screen, and returns its box. */
  private async reveal(page: Page, locator: Locator, mapping: Mapping | null): Promise<Box> {
    let lastY: number | null = null;
    for (let attempt = 0; attempt < 25; attempt++) {
      const box = await locator.boundingBox();
      if (!box) throw new Error("That element isn't visible on the page.");
      const view = await viewport(page);
      const inRows = box.y >= 0 && box.y + box.height <= view.height;
      const inColumns = box.x >= 0 && box.x + box.width <= view.width;
      if (inRows && inColumns) return box;
      // Off to the side, or the wheel stopped moving it (a fixed element, or the end of the page):
      // let the page bring it in instead.
      if (inRows || box.y === lastY) {
        await locator.scrollIntoViewIfNeeded();
        const settled = await locator.boundingBox();
        if (settled) return settled;
        throw new Error("That element isn't visible on the page.");
      }
      lastY = box.y;
      if (!this.pointer.has(page)) {
        await this.moveTo(page, mapping, { x: view.width * 0.5, y: view.height * 0.5 }, 200);
      }
      // Bring it to about a third of the way down, as people do when they scroll to something.
      const delta = box.y < 0 ? box.y - view.height / 3 : box.y + box.height - view.height * 0.6;
      await this.wheel(page, mapping, Math.sign(delta) * Math.max(100, Math.min(Math.abs(delta), view.height * 0.8)));
      await sleep(150 + this.random() * 200);
    }
    throw new Error("Couldn't scroll that element into view.");
  }

  private async moveTo(page: Page, mapping: Mapping | null, target: Point, targetSize: number): Promise<void> {
    const view = mapping ? null : await viewport(page);
    const from = this.pointer.get(page) ?? { x: (view?.width ?? 800) * (0.2 + this.random() * 0.3), y: (view?.height ?? 600) * (0.4 + this.random() * 0.3) };
    if (mapping) {
      const toScreen = (p: Point) => ({ x: Math.round(mapping.origin.x + p.x * mapping.scale), y: Math.round(mapping.origin.y + p.y * mapping.scale) });
      const plan = movePlan(toScreen(from), toScreen(target), { targetSize: targetSize * mapping.scale, random: this.random });
      await this.windows!.post(mapping.hwnd, plan.map((p) => ({ at: p.at, op: "move", x: p.x, y: p.y })));
    } else {
      const start = Date.now();
      for (const p of movePlan(from, target, { targetSize, random: this.random })) {
        await sleep(p.at - (Date.now() - start));
        await this.cdp(page, () => page.mouse.move(p.x, p.y));
      }
    }
    this.pointer.set(page, target);
  }

  private async buttons(page: Page, mapping: Mapping | null, before: number, hold: number): Promise<void> {
    if (mapping) {
      const { x, y } = this.screenPoint(page, mapping);
      await this.windows!.post(mapping.hwnd, [
        { at: before, op: "down", x, y },
        { at: before + hold, op: "up", x, y },
      ]);
    } else {
      await sleep(before);
      await this.cdp(page, () => page.mouse.down());
      await sleep(hold);
      await this.cdp(page, () => page.mouse.up());
    }
  }

  private async wheel(page: Page, mapping: Mapping | null, deltaY: number): Promise<void> {
    const plan = wheelPlan(deltaY, this.random);
    if (mapping) {
      const { x, y } = this.screenPoint(page, mapping);
      const steps: MouseStep[] = plan.map((s) => ({ at: s.at, op: "wheel", delta: s.delta, x, y }));
      await this.windows!.post(mapping.hwnd, steps);
    } else {
      const start = Date.now();
      for (const s of plan) {
        await sleep(s.at - (Date.now() - start));
        await this.cdp(page, () => page.mouse.wheel(0, s.delta > 0 ? -100 : 100));
      }
    }
  }

  /**
   * Runs one CDP input call, but stops waiting if the page opens a dialog: CDP input waits for the
   * page to handle the event, and a page stuck in alert() or confirm() never does until the agent
   * answers it with handle_dialog. The rest of the action is abandoned.
   */
  private cdp(page: Page, action: () => Promise<unknown>): Promise<void> {
    return new Promise((resolve, reject) => {
      const onDialog = () => reject(new DialogOpened());
      page.once("dialog", onDialog);
      action().then(
        () => {
          page.off("dialog", onDialog);
          resolve();
        },
        (error) => {
          page.off("dialog", onDialog);
          reject(error);
        },
      );
    });
  }

  /** Where the pointer is, in screen pixels. */
  private screenPoint(page: Page, mapping: Mapping): Point {
    const at = this.pointer.get(page) ?? { x: 400, y: 300 };
    return { x: Math.round(mapping.origin.x + at.x * mapping.scale), y: Math.round(mapping.origin.y + at.y * mapping.scale) };
  }

  private async playKeys(page: Page, plan: { at: number; key: string; down: boolean }[]): Promise<void> {
    const start = Date.now();
    for (const step of plan) {
      await sleep(step.at - (Date.now() - start));
      await this.cdp(page, () => (step.down ? page.keyboard.down(step.key) : page.keyboard.up(step.key)));
    }
  }
}

class DialogOpened extends Error {}

async function stopOnDialog(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (!(error instanceof DialogOpened)) throw error;
  }
}

async function viewport(page: Page): Promise<{ width: number; height: number }> {
  return (await page.evaluate("({ width: innerWidth, height: innerHeight })")) as { width: number; height: number };
}
