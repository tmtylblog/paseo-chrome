import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Providers whose agents accept exact MCP tool preapprovals (Paseo's toolPolicy). */
const PREAPPROVAL_PROVIDERS = new Set(["claude", "codex", "opencode"]);

export function paseoHome(): string {
  const raw = process.env.PASEO_HOME ?? "~/.paseo";
  return raw.startsWith("~") ? join(homedir(), raw.slice(1)) : raw;
}

/**
 * The token agents send to the local endpoint. It's kept on disk so agents resumed after a daemon
 * restart, which keep the MCP config they were created with, can still connect.
 */
export function readOrCreateToken(home: string): string {
  const dir = join(home, "real-chrome");
  const file = join(dir, "token");
  if (existsSync(file)) {
    const token = readFileSync(file, "utf8").trim();
    if (token) return token;
  }
  mkdirSync(dir, { recursive: true });
  const token = randomBytes(32).toString("hex");
  writeFileSync(file, token + "\n", { mode: 0o600 });
  return token;
}

/**
 * Paseo rejects a toolPolicy for providers that can't honour it, which would fail the agent, so
 * only built-in providers that support it, and custom providers extending them, get one.
 */
export function supportsToolPreapproval(provider: string, home: string): boolean {
  let providers: Record<string, { extends?: string }> = {};
  try {
    const config = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    providers = config?.agents?.providers ?? {};
  } catch {
    // No readable config means no custom providers.
  }

  let current: string | undefined = provider;
  for (let hops = 0; current && hops < 10; hops++) {
    if (PREAPPROVAL_PROVIDERS.has(current)) return true;
    current = providers[current]?.extends;
  }
  return false;
}
