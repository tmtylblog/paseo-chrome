/**
 * The parts of Patchright's API that Agent Chrome uses, as local types.
 *
 * Paseo's plugin compiler follows every import, type-only ones included, into a dependency's
 * declaration files, and Patchright's declarations reference Electron, which a plugin can't
 * resolve. So no plugin source may name "patchright" in an import: these structural types stand in
 * for its own, and the package is loaded at runtime by loadPatchright().
 */

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface JSHandle {
  evaluate<R, A>(fn: (value: unknown, arg: A) => R, arg: A): Promise<R>;
  dispose(): Promise<void>;
}

export interface ElementHandle extends JSHandle {
  boundingBox(): Promise<Box | null>;
  /** The frame the element lives in. */
  ownerFrame(): Promise<Frame | null>;
}

export interface Locator {
  boundingBox(): Promise<Box | null>;
  scrollIntoViewIfNeeded(): Promise<void>;
  /** `arg` is passed to `fn` in the page; type it on fn's own second parameter. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  evaluate<R>(fn: (element: never, arg: any) => R, arg?: unknown): Promise<R>;
  elementHandle(options?: { timeout?: number }): Promise<ElementHandle>;
  selectOption(value: string): Promise<unknown>;
  setInputFiles(files: string): Promise<void>;
  first(): Locator;
  waitFor(options?: { timeout?: number }): Promise<void>;
}

export interface Dialog {
  type(): string;
  message(): string;
  accept(promptText?: string): Promise<void>;
  dismiss(): Promise<void>;
  /** The page that opened it. */
  page(): Page | null;
}

export interface Download {
  suggestedFilename(): string;
  /** Resolves once it's finished: null, or why it failed. */
  failure(): Promise<string | null>;
  /** The finished file, in Patchright's temporary folder. */
  path(): Promise<string>;
  page(): Page;
}

export interface Frame {
  url(): string;
  name(): string;
  parentFrame(): Frame | null;
  frameElement(): Promise<ElementHandle>;
  /** Patchright's evaluate: the last argument picks the isolated world (true, the default) or the page's own. */
  evaluate(expression: string, arg?: unknown, options?: undefined, isolatedContext?: boolean): Promise<unknown>;
  evaluateHandle(expression: string, arg?: unknown, options?: undefined, isolatedContext?: boolean): Promise<JSHandle>;
}

interface Keyboard {
  down(key: string): Promise<void>;
  up(key: string): Promise<void>;
}

interface Mouse {
  move(x: number, y: number): Promise<void>;
  down(): Promise<void>;
  up(): Promise<void>;
  wheel(deltaX: number, deltaY: number): Promise<void>;
}

type NavigationOptions = { timeout?: number; waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit" };

/** A raw DevTools session (Playwright's CDPSession). */
export interface CDPSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  detach(): Promise<void>;
}

export interface Page {
  readonly keyboard: Keyboard;
  readonly mouse: Mouse;
  context(): BrowserContext;
  url(): string;
  title(): Promise<string>;
  isClosed(): boolean;
  goto(url: string, options?: NavigationOptions): Promise<unknown>;
  waitForLoadState(state?: "load" | "domcontentloaded" | "networkidle", options?: { timeout?: number }): Promise<void>;
  goBack(options?: NavigationOptions): Promise<unknown>;
  goForward(options?: NavigationOptions): Promise<unknown>;
  reload(options?: NavigationOptions): Promise<unknown>;
  close(): Promise<void>;
  bringToFront(): Promise<void>;
  opener(): Promise<Page | null>;
  frames(): Frame[];
  mainFrame(): Frame;
  locator(selector: string): Locator;
  getByText(text: string): Locator;
  ariaSnapshot(options?: { mode?: "ai" | "default"; timeout?: number }): Promise<string>;
  screenshot(options?: { clip?: Box; timeout?: number; scale?: "css" | "device" }): Promise<Buffer>;
  /** Patchright's evaluate: the last argument picks the isolated world (true, the default) or the page's own. */
  evaluate(expression: string, arg?: unknown, options?: undefined, isolatedContext?: boolean): Promise<unknown>;
  evaluateHandle(expression: string, arg?: unknown, options?: undefined, isolatedContext?: boolean): Promise<JSHandle>;
  on(event: "dialog", listener: (dialog: Dialog) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  once(event: "dialog", listener: (dialog: Dialog) => void): unknown;
  off(event: "dialog", listener: (dialog: Dialog) => void): unknown;
}

/** A service worker, such as an extension's background worker. */
export interface Worker {
  url(): string;
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
}

export interface Browser {
  newBrowserCDPSession(): Promise<CDPSession>;
  isConnected(): boolean;
}

export interface BrowserContext {
  pages(): Page[];
  /** The browser; Patchright returns it for persistent contexts too. */
  browser(): Browser | null;
  serviceWorkers(): Worker[];
  newPage(): Promise<Page>;
  /** Takes a Page; typed loosely so Patchright's own context still fits this interface. */
  newCDPSession(page: object): Promise<CDPSession>;
  waitForEvent(event: "page", options?: { timeout?: number }): Promise<Page>;
  close(): Promise<void>;
  on(event: "page", listener: (page: Page) => void): unknown;
  on(event: "download", listener: (download: Download) => void): unknown;
  on(event: "dialog", listener: (dialog: Dialog) => void): unknown;
  on(event: "close", listener: () => void): unknown;
}

export interface Chromium {
  launchPersistentContext(userDataDir: string, options: object): Promise<BrowserContext>;
}
