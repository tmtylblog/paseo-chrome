import type { CDPSession, Locator, Page } from "./browser-types";
import { aimAt, clickTiming, movePlan, typePlan, wheelPlan, type Point, type Random } from "./humanize";
import { quietWindow, readyWindow, type MouseStep, type WindowControl, type WindowInfo } from "./windows";

/** Which window a page is in. */
export interface WindowRef {
  /** The account's window title. */
  title: string;
  /** The account's window the tab is in, when known. */
  hwnd: number | null;
  /**
   * Makes the tab its window's showing tab without bringing the window forward (focus "never");
   * true once it's showing.
   */
  show?: () => Promise<boolean>;
}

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

const NOT_SHOWING =
  "That tab isn't showing and Agent Chrome couldn't switch to it without bringing its window forward (its tab helper isn't working, or the window is minimised and won't restore). On this PC Agent Chrome never brings windows forward, so ask the user to click that tab in the window.";

/**
 * Human-looking input for Agent Chrome. With a window to post to (Windows, a visible window), the
 * mouse and wheel go to the account's window as Windows messages along human paths, which Chrome
 * treats exactly like a real mouse; keys go over CDP with a person's rhythm. Without one (headless
 * tests, other platforms), the same plans are played through CDP.
 *
 * Normally every action first makes the window ready: restored if minimised (or refused if it
 * won't restore), brought to the front, and the tab focused, so the page sees real focus.
 *
 * In quiet mode (`quiet()`, the PC's focus "never" setting) nothing is ever brought forward: the
 * account's window is restored without activating it if it was minimised, a tab that isn't showing
 * is switched to by the tab helper (which doesn't activate the window), or refused if it can't be,
 * and button presses go over CDP, because a posted press makes
 * Chrome ask Windows for the foreground. The wheel goes over CDP too, because Chrome passes a
 * posted wheel to whichever window is under the pointer, which may be the user's. Mouse paths are
 * still posted, which neither activates nor reroutes.
 */
export class HumanInput {
  private readonly pointer = new WeakMap<Page, Point>();
  private readonly sessions = new WeakMap<Page, Promise<CDPSession>>();

  constructor(
    private readonly windows: WindowControl | null,
    private readonly random: Random = Math.random,
    private readonly quiet: () => boolean = () => false,
  ) {}

  /**
   * Gets the page's window ready for input. Normally that brings the window and tab forward, as a
   * person switching to it would; in quiet mode it makes the tab the showing one without that.
   */
  async focus(page: Page, win: WindowRef): Promise<Mapping | null> {
    if (this.quiet()) return this.quietFocus(page, win);
    const info = this.windows ? await readyWindow(this.windows, win.title) : null;
    await page.bringToFront();
    if (!info) return null;
    return this.mapping(page, info);
  }

  /** After a page loads: normally brings it forward so it has real focus; in quiet mode, nothing. */
  async loaded(page: Page, win: WindowRef): Promise<void> {
    if (!this.quiet()) await this.focus(page, win);
  }

  private async quietFocus(page: Page, win: WindowRef): Promise<Mapping | null> {
    const info = this.windows && win.hwnd ? await quietWindow(this.windows, win.hwnd) : null;
    if ((await page.evaluate("document.visibilityState")) !== "visible" && !(await win.show?.())) throw new Error(NOT_SHOWING);
    // Without its own window (a popup, or no window helper) the plans are played through CDP.
    return info ? this.mapping(page, info) : null;
  }

  private async mapping(page: Page, info: WindowInfo): Promise<Mapping> {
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

  async click(page: Page, win: WindowRef, locator: Locator, { clickCount = 1 } = {}): Promise<void> {
    return stopOnDialog(async () => {
      const mapping = await this.focus(page, win);
      const box = await this.reveal(page, locator, mapping);
      const target = aimAt(box, this.random);
      const covering = await coveredBy(locator, box, target);
      if (covering) {
        throw new Error(`Something else is on top of that element where the click would land: ${covering}. Close or dismiss it first; take a screenshot to see.`);
      }
      await this.moveTo(page, mapping, target, Math.min(box.width, box.height));
      for (let i = 0; i < clickCount; i++) {
        const { before, hold } = clickTiming(this.random);
        await this.buttons(page, mapping, i === 0 ? before : 70 + this.random() * 60, hold, i + 1);
      }
    });
  }

  async hover(page: Page, win: WindowRef, locator: Locator): Promise<void> {
    return stopOnDialog(async () => {
      const mapping = await this.focus(page, win);
      const box = await this.reveal(page, locator, mapping);
      await this.moveTo(page, mapping, aimAt(box, this.random), Math.min(box.width, box.height));
    });
  }

  /**
   * Clicks at a point in the viewport (CSS pixels), for canvas and video surfaces with no element
   * to aim at. The same paths as click: the mouse travels there along a human path (posted
   * messages, or CDP without a window), and the press is posted normally or goes over CDP in quiet
   * mode.
   */
  async clickAt(page: Page, win: WindowRef, point: Point, { clickCount = 1 } = {}): Promise<void> {
    return stopOnDialog(async () => {
      const mapping = await this.focus(page, win);
      await inView(page, [point]);
      await this.moveTo(page, mapping, point, 24);
      for (let i = 0; i < clickCount; i++) {
        const { before, hold } = clickTiming(this.random);
        await this.buttons(page, mapping, i === 0 ? before : 70 + this.random() * 60, hold, i + 1);
      }
    });
  }

  /**
   * Presses at `from`, moves to `to` along a human path with the button held, and releases.
   * Normally the press, every move and the release are posted to the window (Windows carries the
   * held button on each move). In quiet mode a posted press would make Chrome ask for the
   * foreground, so the whole drag goes over CDP (press, moves with the button held, release).
   */
  async drag(page: Page, win: WindowRef, from: Point, to: Point): Promise<void> {
    return stopOnDialog(async () => {
      const mapping = await this.focus(page, win);
      await inView(page, [from, to]);
      await this.moveTo(page, mapping, from, 24);
      const { before, hold } = clickTiming(this.random);
      if (mapping && !this.quiet()) {
        const toScreen = (p: Point) => ({ x: Math.round(mapping.origin.x + p.x * mapping.scale), y: Math.round(mapping.origin.y + p.y * mapping.scale) });
        const start = toScreen(from);
        const path = movePlan(start, toScreen(to), { targetSize: 24 * mapping.scale, random: this.random });
        const moveAt = before + hold;
        const end = moveAt + (path.at(-1)?.at ?? 0) + hold;
        await this.windows!.post(mapping.hwnd, [
          { at: before, op: "down", ...start },
          ...path.map((p): MouseStep => ({ at: moveAt + p.at, op: "move", x: p.x, y: p.y })),
          { at: end, op: "up", ...toScreen(to) },
        ]);
      } else {
        const session = mapping ? await this.session(page) : null;
        const send = (type: string, p: Point, buttons: number) =>
          this.cdp(page, () =>
            session
              ? session.send("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: type === "mouseMoved" && !buttons ? "none" : "left", buttons, clickCount: 1 })
              : type === "mousePressed"
                ? page.mouse.down()
                : type === "mouseReleased"
                  ? page.mouse.up()
                  : page.mouse.move(p.x, p.y),
          );
        await sleep(before);
        await send("mousePressed", from, 1);
        await sleep(hold);
        const start = Date.now();
        for (const p of movePlan(from, to, { targetSize: 24, random: this.random })) {
          await sleep(p.at - (Date.now() - start));
          await send("mouseMoved", p, 1);
        }
        await sleep(hold);
        await send("mouseReleased", to, 0);
      }
      this.pointer.set(page, to);
    });
  }

  /**
   * Turns the wheel at a point in the viewport (CSS pixels): about `dy` pixels down and `dx` right
   * (negative for up and left), by the same paths as scroll.
   */
  async scrollAt(page: Page, win: WindowRef, point: Point, dx: number, dy: number): Promise<void> {
    return stopOnDialog(async () => {
      const mapping = await this.focus(page, win);
      await inView(page, [point]);
      await this.moveTo(page, mapping, point, 60);
      if (dy) await this.wheel(page, mapping, dy);
      if (dx) await this.wheel(page, mapping, dx, true);
    });
  }

  /** Scrolls by about `deltaY` CSS pixels (positive is down) with the wheel, over `locator` if given. */
  async scroll(page: Page, win: WindowRef, deltaY: number, locator?: Locator): Promise<void> {
    return stopOnDialog(async () => {
      const mapping = await this.focus(page, win);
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
  async type(page: Page, win: WindowRef, text: string, { typos = false } = {}): Promise<void> {
    return stopOnDialog(async () => {
      await this.focus(page, win);
      await this.playKeys(page, typePlan(text, { typos, random: this.random }));
    });
  }

  /**
   * Presses a browser or extension shortcut (virtual-key codes) as real keyboard input. Those only
   * answer real input, not keys sent to the page. Needs the account's window, so not in headless.
   */
  async shortcut(page: Page, win: WindowRef, keys: number[]): Promise<void> {
    if (this.quiet()) {
      throw new Error(
        "On this PC Agent Chrome never takes keyboard focus, so 1Password's autofill shortcut can't be pressed. Call show_window for the tab, then ask the user in a popup to sign in in that window themselves.",
      );
    }
    if (!this.windows) throw new Error("This needs Agent Chrome's own window on Windows.");
    const mapping = await this.focus(page, win);
    await this.windows.keys(mapping!.hwnd, keys);
  }

  /** Presses a key or combination such as `Enter` or `Control+A`, holding it like a person. */
  async press(page: Page, win: WindowRef, combo: string): Promise<void> {
    return stopOnDialog(async () => {
      await this.focus(page, win);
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

  private async buttons(page: Page, mapping: Mapping | null, before: number, hold: number, clickCount: number): Promise<void> {
    if (mapping && !this.quiet()) {
      const { x, y } = this.screenPoint(page, mapping);
      await this.windows!.post(mapping.hwnd, [
        { at: before, op: "down", x, y },
        { at: before + hold, op: "up", x, y },
      ]);
    } else if (mapping) {
      // Quiet mode: the pointer got here by posted moves, but a posted press would make Chrome
      // take the foreground, so the press and release go over CDP at the same spot.
      const at = this.pointer.get(page) ?? { x: 400, y: 300 };
      const session = await this.session(page);
      const event = { x: at.x, y: at.y, button: "left", clickCount };
      await sleep(before);
      await this.cdp(page, () => session.send("Input.dispatchMouseEvent", { type: "mousePressed", buttons: 1, ...event }));
      await sleep(hold);
      await this.cdp(page, () => session.send("Input.dispatchMouseEvent", { type: "mouseReleased", buttons: 0, ...event }));
    } else {
      await sleep(before);
      await this.cdp(page, () => page.mouse.down());
      await sleep(hold);
      await this.cdp(page, () => page.mouse.up());
    }
  }

  /** Wheel notches for about `delta` CSS pixels: down (or, `horizontal`, right) when positive. */
  private async wheel(page: Page, mapping: Mapping | null, delta: number, horizontal = false): Promise<void> {
    const plan = wheelPlan(delta, this.random);
    // wheelPlan's notches are negative for down; CDP takes pixels, positive for down and right.
    const pixels = (notch: number) => (notch > 0 ? -100 : 100);
    if (mapping && this.quiet()) {
      // Quiet mode: Chrome hands a wheel message to whatever window is under the pointer, so a
      // posted wheel would scroll the user's window instead of a covered one. CDP it is.
      const at = this.pointer.get(page) ?? { x: 400, y: 300 };
      const session = await this.session(page);
      const start = Date.now();
      for (const s of plan) {
        await sleep(s.at - (Date.now() - start));
        await this.cdp(page, () =>
          session.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: at.x, y: at.y, deltaX: horizontal ? pixels(s.delta) : 0, deltaY: horizontal ? 0 : pixels(s.delta) }),
        );
      }
    } else if (mapping) {
      const { x, y } = this.screenPoint(page, mapping);
      // WM_MOUSEHWHEEL is positive for right, the other way round from WM_MOUSEWHEEL.
      const steps: MouseStep[] = plan.map((s) => (horizontal ? { at: s.at, op: "hwheel", delta: -s.delta, x, y } : { at: s.at, op: "wheel", delta: s.delta, x, y }));
      await this.windows!.post(mapping.hwnd, steps);
    } else {
      const start = Date.now();
      for (const s of plan) {
        await sleep(s.at - (Date.now() - start));
        await this.cdp(page, () => page.mouse.wheel(horizontal ? pixels(s.delta) : 0, horizontal ? 0 : pixels(s.delta)));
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

  private session(page: Page): Promise<CDPSession> {
    let session = this.sessions.get(page);
    if (!session) {
      session = page.context().newCDPSession(page);
      this.sessions.set(page, session);
      session.catch(() => this.sessions.delete(page));
    }
    return session;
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

/**
 * What the click at `point` would really land on, if that isn't the element: an open panel or
 * overlay on top takes the press, and the wrong thing gets clicked. Asked in the element's own
 * frame and through open shadow roots. Null when the element (or something inside it, or a
 * wrapper it sits in) is what's there, or when it can't be told.
 */
async function coveredBy(locator: Locator, box: Box, point: Point): Promise<string | null> {
  // A locator that can't evaluate (or a page mid-navigation) just skips the check.
  return Promise.resolve()
    .then(() => locator.evaluate(
      (element, { box, point }: { box: Box; point: Point }) => {
        // Runs in the page, so stays plain JavaScript (and this project has no DOM types).
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        type Dom = any;
        const el = element as Dom;
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height || !box.width || !box.height) return null;
        const x = r.left + (point.x - box.x) * (r.width / box.width);
        const y = r.top + (point.y - box.y) * (r.height / box.height);
        let root: Dom = el.ownerDocument;
        let hit: Dom = null;
        for (;;) {
          const next: Dom = root.elementFromPoint(x, y);
          if (!next || next === hit) break;
          hit = next;
          if (!next.shadowRoot) break;
          root = next.shadowRoot;
        }
        if (!hit) return null;
        // No named inner functions here: bundlers wrap those in a helper the page doesn't have.
        for (let n: Dom = hit; n; n = n.parentNode ?? n.host ?? null) if (n === el) return null;
        for (let n: Dom = el; n; n = n.parentNode ?? n.host ?? null) if (n === hit) return null;
        const label = String(hit.getAttribute("aria-label") || hit.innerText || "").trim().replace(/\s+/g, " ").slice(0, 60);
        return `<${String(hit.tagName).toLowerCase()}${hit.id ? `#${hit.id}` : ""}>${label ? ` "${label}"` : ""}`;
      },
      { box, point },
    ))
    .catch(() => null);
}

/** Refuses points outside the visible page, which would land on Chrome's own window or nowhere. */
async function inView(page: Page, points: Point[]): Promise<void> {
  const view = await viewport(page);
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || p.x < 0 || p.y < 0 || p.x >= view.width || p.y >= view.height) {
      throw new Error(`(${p.x}, ${p.y}) is outside the visible page, which is ${view.width} x ${view.height} CSS pixels from its top-left corner. Take a screenshot to find the spot.`);
    }
  }
}

async function viewport(page: Page): Promise<{ width: number; height: number }> {
  return (await page.evaluate("({ width: innerWidth, height: innerHeight })")) as { width: number; height: number };
}
