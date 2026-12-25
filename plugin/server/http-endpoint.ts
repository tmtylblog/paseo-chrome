import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { JsonRpcMessage } from "./chrome-bridge";
import type { Settings } from "./settings";
import { TAB_GROUPS_EXTENSION_ORIGIN } from "./tab-groups";

const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** Agents send their project name here so their tabs can be grouped. */
export const PROJECT_HEADER = "x-paseo-project";
/**
 * Set on an agent's agent_chrome server when the user picked one Agent Chrome account (or scratch)
 * for its Paseo session: the account name, URL-encoded. Its tools are then kept to that one account.
 */
export const ACCOUNT_HEADER = "x-paseo-account";
/** The Paseo session (workspace) an agent was made in, so tabs can stay open as long as it does. */
export const SESSION_HEADER = "x-paseo-session";
/** A random ID given to each agent when it's made, which tells agents sharing tabs apart. */
export const AGENT_HEADER = "x-paseo-agent";
/** Agent Chrome's MCP server, next to the chrome tools' /mcp. */
export const AGENT_CHROME_PATH = "/agent-chrome/mcp";
/**
 * Sent on /mcp by agents that also have their own agent_chrome server. Agents without it were made
 * before Agent Chrome existed and get its tools on /mcp instead (see agent-chrome/merged.ts).
 */
export const SEPARATE_AGENT_CHROME_HEADER = "x-paseo-agent-chrome";

/** From SESSION_HEADER and AGENT_HEADER; null for agents made before those existed. */
export interface AgentIdentity {
  session: string | null;
  agent: string | null;
}

/** `account` is the session's one Agent Chrome account, from ACCOUNT_HEADER, or null. */
type Handle = (message: JsonRpcMessage, project: string | null, account?: string | null, who?: AgentIdentity) => Promise<JsonRpcMessage | null>;

interface EndpointOptions {
  token: string;
  handle: Handle;
  /** Handles Agent Chrome's MCP messages, when that mode is available. */
  agentChrome?: Handle;
  /** /mcp for agents without their own agent_chrome server: the chrome tools plus Agent Chrome's. */
  mergedHandle?: Handle;
  claimTabGroup: () => string | null;
  getSettings: () => Settings;
  updateSettings: (patch: unknown) => Settings;
}

export interface McpEndpoint {
  url: string;
  close(): void;
}

/**
 * A stateless MCP Streamable HTTP endpoint on loopback. Agents connect to /mcp for the chrome tools,
 * whose messages go to `handle`, and to /agent-chrome/mcp for Agent Chrome. Agent requests need the bearer token, and requests from web pages
 * (any with an Origin header) are refused so a site can't reach the browser through it. The
 * Paseo Chrome extension, and only it, may call /tab-groups/claim and /settings.
 */
export async function startMcpEndpoint(
  options: EndpointOptions & { port: number; log: (message: string) => void },
): Promise<McpEndpoint> {
  const server = createServer((request, response) => {
    serve(request, response, options).catch((error: unknown) => {
      options.log(`MCP request failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!response.headersSent) response.writeHead(500).end();
    });
  });

  const port = await listen(server, options.port).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== "EADDRINUSE") throw error;
    options.log(`Port ${options.port} is in use; agents created now get a temporary port`);
    return listen(server, 0);
  });

  return { url: `http://127.0.0.1:${port}/mcp`, close: () => server.close() };
}

async function serve(request: IncomingMessage, response: ServerResponse, options: EndpointOptions): Promise<void> {
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  if (path === "/tab-groups/claim") {
    if (request.method !== "POST" || request.headers.origin !== TAB_GROUPS_EXTENSION_ORIGIN) {
      response.writeHead(403).end();
      return;
    }
    sendJson(response, { project: options.claimTabGroup() });
    return;
  }
  if (path === "/settings") {
    // POST only: Chrome leaves the Origin header off an extension's GETs, and it's the only check.
    if (request.method !== "POST" || request.headers.origin !== TAB_GROUPS_EXTENSION_ORIGIN) {
      response.writeHead(403).end();
      return;
    }
    let patch: Record<string, unknown>;
    try {
      patch = JSON.parse((await readBody(request)) || "{}");
    } catch {
      response.writeHead(400).end();
      return;
    }
    // An empty body reads the settings without changing them.
    sendJson(response, Object.keys(patch ?? {}).length ? options.updateSettings(patch) : options.getSettings());
    return;
  }
  const separate = request.headers[SEPARATE_AGENT_CHROME_HEADER] === "separate";
  const chromeHandle = !separate && options.mergedHandle ? options.mergedHandle : options.handle;
  const handle = path === "/mcp" ? chromeHandle : path === AGENT_CHROME_PATH ? options.agentChrome : undefined;
  if (!handle) {
    response.writeHead(404).end();
    return;
  }
  if (request.headers.origin) {
    response.writeHead(403).end();
    return;
  }
  if (request.headers.authorization !== `Bearer ${options.token}`) {
    response.writeHead(401).end();
    return;
  }
  if (request.method === "DELETE") {
    response.writeHead(200).end();
    return;
  }
  if (request.method !== "POST") {
    // No server-initiated stream; agents get every reply on their POST.
    response.writeHead(405, { Allow: "POST, DELETE" }).end();
    return;
  }

  let body: unknown;
  try {
    body = JSON.parse(await readBody(request));
  } catch {
    sendJson(response, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }

  const header = (name: string) => {
    const value = request.headers[name];
    return typeof value === "string" && value ? decodeURIComponent(value) : null;
  };
  const project = header(PROJECT_HEADER);
  const account = header(ACCOUNT_HEADER);
  const who = { session: header(SESSION_HEADER), agent: header(AGENT_HEADER) };
  const messages = (Array.isArray(body) ? body : [body]) as JsonRpcMessage[];
  const replies = (await Promise.all(messages.map((message) => handle(message, project, account, who)))).filter(
    (reply): reply is JsonRpcMessage => reply !== null,
  );
  if (replies.length === 0) {
    response.writeHead(202).end();
    return;
  }
  sendJson(response, Array.isArray(body) ? replies : replies[0]);
}

function sendJson(response: ServerResponse, payload: unknown): void {
  response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}
