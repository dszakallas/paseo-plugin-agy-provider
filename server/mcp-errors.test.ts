import assert from "node:assert/strict";
import { test } from "node:test";
import { isMcpInitializationErrorMessage, stripAnsi } from "./mcp-errors.ts";

test("isMcpInitializationErrorMessage identifies ACP MCP initialization failure text", () => {
  const sample =
    "The MCP server 'myserver' failed to initialize:  \x1b[31m× \x1b[0m File not found. " +
    "To get started, run:  \x1b[31m  \x1b[0m  \x1b[31m  \x1b[0m $ init: connection closed: calling " +
    '"initialize": client is closing: EOF. Fix the MCP server, or remove it from your configuration and start ' +
    "a new session, to continue.";
  assert.equal(isMcpInitializationErrorMessage(sample), true);
  assert.equal(
    isMcpInitializationErrorMessage(
      "The MCP server 'custom' failed to initialize. Fix the MCP server, or remove it from your configuration and start a new session, to continue.",
    ),
    true,
  );
  assert.equal(isMcpInitializationErrorMessage("The MCP server 'x' failed to initialize: timeout"), true);
  assert.equal(
    isMcpInitializationErrorMessage(
      "Fix the MCP server, or remove it from your configuration and start a new session, to continue.",
    ),
    true,
  );

  assert.equal(isMcpInitializationErrorMessage("Here is your answer to the prompt."), false);
  assert.equal(isMcpInitializationErrorMessage(""), false);
  assert.equal(isMcpInitializationErrorMessage(null), false);
  assert.equal(isMcpInitializationErrorMessage(undefined), false);
  assert.equal(isMcpInitializationErrorMessage(123), false);
});

test("stripAnsi removes ANSI escape sequences and normalizes whitespace", () => {
  assert.equal(
    stripAnsi("The MCP server 'tool' failed: \x1b[31m×\x1b[0m \x1b[1mnot found\x1b[0m"),
    "The MCP server 'tool' failed: × not found",
  );
  assert.equal(stripAnsi("  line with   multiple   spaces  "), "line with multiple spaces");
  assert.equal(stripAnsi(null as any), "");
  assert.equal(stripAnsi(undefined as any), "");
});
