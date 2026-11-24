/** Pinned so a Chrome DevTools MCP release can't change agent tools between daemon restarts. */
const CHROME_DEVTOOLS_MCP_PACKAGE = "chrome-devtools-mcp@1.12.0";

/** Attaches to the Chrome you already have open instead of launching a fresh one. */
const AUTO_CONNECT = ["--autoConnect"];

/**
 * By default attaches to the Chrome you already have open (your profile, cookies and logins).
 * Chrome must have remote debugging switched on at chrome://inspect/#remote-debugging. Tests pass
 * other `connection` flags to drive a throwaway Chrome instead.
 *
 * Structured content gives the page lists tab ownership is worked out from; it isn't passed on to
 * agents. File navigations are off so agents can't read local files through the browser, and CrUX
 * is off so traced URLs aren't sent to Google.
 */
export function chromeMcpCommand(
  platform: string,
  connection: string[] = AUTO_CONNECT,
): { command: string; args: string[] } {
  const args = [
    "-y",
    CHROME_DEVTOOLS_MCP_PACKAGE,
    ...connection,
    "--experimentalStructuredContent",
    "--pageIdRouting=true",
    "--categoryExtensions=false",
    "--fileNavigations=false",
    "--performanceCrux=false",
    "--usageStatistics=false",
  ];
  // Spawned without a shell, and on Windows npx is a .cmd shim.
  return platform === "win32"
    ? { command: "cmd", args: ["/c", "npx", ...args] }
    : { command: "npx", args };
}
