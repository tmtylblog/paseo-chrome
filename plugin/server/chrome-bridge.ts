import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { hostname } from "node:os";
import type { Readable } from "node:stream";
import { endServer } from "./end-process";

export type JsonRpcId = string | number;

export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: JsonRpcId | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface ChromeBridgeOptions {
  command: string;
  args: string[];
  log: (message: string) => void;
  /** Called when a new server process starts, whose page IDs start again from 1. */
  onNewServer?: () => void;
}

interface Session {
  initializeResult: Record<string, unknown>;
  toolNames: string[];
}

const PROTOCOL_VERSION = "2025-06-18";
const REQUEST_TIMEOUT_MS = 5 * 60_000;
/** Agents' own calls time out after a minute. */
const CONNECT_WAIT_MS = 45_000;
const WAITING_FOR_ALLOW =
  `The user's Chrome hasn't let agents in yet. It's most likely showing them a dialog, "Allow remote debugging?", on ${process.env.COMPUTERNAME || hostname()}, which may be behind other windows. ` +
  "Don't restart anything and don't keep trying. Ask the user in a popup to click Allow at that PC, with Done / Not now options, then make one new call; if a second dialog comes up, they need to click Allow on that one too, within a minute. If the page is one an Agent Chrome account can reach, use that instead: it needs no click.";

/**
 * One Chrome DevTools MCP process shared by every agent on the daemon. Chrome asks the user to
 * approve each new debugging connection, so a single long-lived connection means one prompt
 * instead of one per agent.
 *
 * Requests from agents are forwarded with fresh IDs so concurrent agents can't collide. Each
 * agent's own initialize is answered from the cached handshake.
 */
export class ChromeBridge {
  private child: ChildProcess | null = null;
  /** When it was started (ms). */
  private childStarted = 0;
  private session: Promise<Session> | null = null;
  private chromeConnection: Promise<void> | null = null;
  private connectError: string | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, (response: JsonRpcMessage) => void>();

  constructor(private readonly options: ChromeBridgeOptions) {}

  /** Starts the MCP server. Listing tools doesn't touch Chrome, so this never prompts. */
  ensureStarted(): Promise<Session> {
    this.session ??= this.startSession().catch((error: unknown) => {
      this.stop();
      throw error;
    });
    return this.session;
  }

  /**
   * Opens the Chrome connection ahead of the first tool call, so Chrome's approval prompt shows
   * while an agent is starting rather than timing out the agent's first browser action.
   */
  connectToChrome(): Promise<void> {
    this.connectError = null;
    return (this.chromeConnection ??= this.request("tools/call", { name: "list_pages", arguments: {} }).then(
      (response) => {
        const result = response.result as { isError?: boolean } | undefined;
        if (response.error || result?.isError) {
          this.options.log(`Chrome connection failed: ${JSON.stringify(response.error ?? result)}`);
          this.connectError = response.error?.message ?? (result as { content?: { text?: string }[] }).content?.[0]?.text ?? null;
          this.chromeConnection = null;
        }
      },
      () => {
        this.chromeConnection = null;
      },
    ));
  }

  /**
   * Waits for Chrome to let us in; null once it has, or why not. Until the user has clicked Allow,
   * every call hangs for the minute the server gives it, which is also when agents give up and only
   * see that it timed out. So this answers a little sooner, with the reason.
   */
  async notConnected(waitMs = CONNECT_WAIT_MS): Promise<string | null> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), waitMs)));
    const outcome = await Promise.race([this.connectToChrome(), late]);
    clearTimeout(timer);
    if (outcome === "late") return WAITING_FOR_ALLOW;
    if (this.chromeConnection) return null;
    const why = this.connectError ?? "Couldn't connect to Chrome.";
    return /waiting for the browser connection/i.test(why) ? WAITING_FOR_ALLOW : why;
  }

  /** Handles one message from an agent. Returns the reply, or null for notifications. */
  async handle(message: JsonRpcMessage): Promise<JsonRpcMessage | null> {
    const isRequest = message.id !== undefined && message.id !== null;
    if (!isRequest) {
      // Agents' initialized and cancelled notifications have no counterpart on the shared session.
      return null;
    }
    const id = message.id as JsonRpcId;

    if (message.method === "initialize") {
      const { initializeResult } = await this.ensureStarted();
      return { jsonrpc: "2.0", id, result: initializeResult };
    }
    if (message.method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }
    if (!message.method) {
      return null;
    }

    const response = await this.request(message.method, message.params);
    // Chrome was restarted, say, and asks the user again: the next call waits for that first.
    const text = (response.result as { isError?: boolean; content?: { text?: string }[] } | undefined)?.isError ? JSON.stringify(response.result) : "";
    if (/waiting for the browser connection|Could not connect to Chrome/i.test(text)) this.chromeConnection = null;
    return { ...response, id };
  }

  /**
   * The server leaves when its input closes, which also happens if this plugin is stopped before
   * endServer is done.
   */
  stop(): void {
    const child = this.child;
    this.child = null;
    this.session = null;
    this.chromeConnection = null;
    this.failPending("Chrome MCP server stopped");
    if (child) void endServer(child, this.childStarted, "chrome-devtools-mcp", this.options.log);
  }

  private async request(method: string, params?: Record<string, unknown>): Promise<JsonRpcMessage> {
    await this.ensureStarted();
    return this.send(method, params);
  }

  private send(method: string, params?: Record<string, unknown>): Promise<JsonRpcMessage> {
    const child = this.child;
    if (!child?.stdin?.writable) {
      return Promise.resolve(errorResponse("Chrome MCP server is not running"));
    }
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(errorResponse(`Chrome MCP request '${method}' timed out`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
      child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  private async startSession(): Promise<Session> {
    this.options.onNewServer?.();
    const child = spawn(this.options.command, this.options.args, {
      stdio: ["pipe", "pipe", "pipe"],
      // The plugin's flags must be the whole configuration: a chrome-devtools-mcp config file the
      // user keeps for other uses could otherwise switch off page-ID routing, which tab ownership
      // relies on.
      env: { ...process.env, CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: "1" },
    });
    this.child = child;
    this.childStarted = Date.now();
    // A write to a server that has just exited fails with EPIPE; the exit handler deals with it.
    child.stdin!.on("error", (error) => this.options.log(`Chrome MCP server input closed: ${error.message}`));

    onNewlines(child.stdout!, (line) => this.onLine(child, line));
    createInterface({ input: child.stderr! }).on("line", (line) => this.options.log(line));
    child.on("error", (error) => this.options.log(`Chrome MCP server failed to start: ${error.message}`));
    child.on("exit", (code) => {
      this.options.log(`Chrome MCP server exited with code ${code}`);
      if (this.child === child) {
        this.child = null;
        this.session = null;
        this.chromeConnection = null;
        this.failPending("Chrome MCP server exited");
      }
    });

    const initialize = await this.send("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "paseo-real-chrome", version: "1.0.0" },
    });
    if (initialize.error || !initialize.result) {
      throw new Error(`Chrome MCP initialize failed: ${JSON.stringify(initialize.error)}`);
    }
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    const toolNames: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.send("tools/list", cursor ? { cursor } : {});
      const result = page.result as { tools?: { name: string }[]; nextCursor?: string } | undefined;
      toolNames.push(...(result?.tools ?? []).map((tool) => tool.name));
      cursor = result?.nextCursor;
    } while (cursor);

    this.options.log(`Chrome MCP server ready with ${toolNames.length} tools`);
    return { initializeResult: initialize.result as Record<string, unknown>, toolNames };
  }

  private onLine(child: ChildProcess, line: string): void {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) return;

    if (message.method && message.id !== undefined && message.id !== null) {
      // The server asking us something (ping, roots). We declared no client capabilities.
      const reply =
        message.method === "ping"
          ? { jsonrpc: "2.0", id: message.id, result: {} }
          : { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } };
      child.stdin?.write(JSON.stringify(reply) + "\n");
      return;
    }

    if (typeof message.id === "number") {
      const resolve = this.pending.get(message.id);
      this.pending.delete(message.id);
      resolve?.(message);
    }
  }

  private failPending(reason: string): void {
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const resolve of waiting) resolve(errorResponse(reason));
  }
}

/**
 * Calls `onLine` for each `\n`-terminated line. MCP's stdio transport separates messages with `\n`
 * only; readline would also split on U+2028 and U+2029, which JSON leaves unescaped and which web
 * pages can put in their titles and text.
 */
function onNewlines(stream: Readable, onLine: (line: string) => void): void {
  let buffered = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffered += chunk;
    let end: number;
    while ((end = buffered.indexOf("\n")) !== -1) {
      const line = buffered.slice(0, end).replace(/\r$/, "");
      buffered = buffered.slice(end + 1);
      if (line) onLine(line);
    }
  });
}

function errorResponse(message: string): JsonRpcMessage {
  return { jsonrpc: "2.0", error: { code: -32603, message } };
}
