/** Pinned so a Chrome DevTools MCP release can't change agent tools between daemon restarts. */
const CHROME_DEVTOOLS_MCP_PACKAGE = "chrome-devtools-mcp@1.12.0";

/**
 * Attaches to the Chrome you already have open (your profile, cookies and logins) instead of
 * launching a fresh one. Chrome must have remote debugging switched on at
 * chrome://inspect/#remote-debugging.
 */
export function chromeMcpCommand(platform: string): { command: string; args: string[] } {
  const args = ["-y", CHROME_DEVTOOLS_MCP_PACKAGE, "--autoConnect", "--usageStatistics=false"];
  // Spawned without a shell, and on Windows npx is a .cmd shim.
  return platform === "win32"
    ? { command: "cmd", args: ["/c", "npx", ...args] }
    : { command: "npx", args };
}
