/**
 * Strips ANSI color / style escape sequences and normalizes horizontal whitespace for clean display.
 */
export function stripAnsi(text: string): string {
  if (typeof text !== "string") return "";
  return text
    .replace(/\x1B\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/[^\S\n]+/g, " ")
    .trim();
}

/**
 * Detects whether a message text corresponds to an ACP MCP server initialization failure.
 * When an MCP server fails to start (e.g. command not found, crash on startup, broken binary, etc.),
 * Google's ACP server emits an agent message chunk with a formatted error instead of failing gracefully.
 */
export function isMcpInitializationErrorMessage(text: unknown): boolean {
  if (typeof text !== "string") return false;
  return (
    /The MCP server '[^']+' failed to initialize/i.test(text) ||
    text.includes("Fix the MCP server, or remove it from your configuration and start a new session")
  );
}
