import assert from "node:assert/strict";
import { test } from "node:test";
import type { AcpToolCallSnapshot } from "@getpaseo/plugin/server/acp";
import { mapToolCall } from "./tools.ts";

function call(overrides: Partial<AcpToolCallSnapshot>): AcpToolCallSnapshot {
  return {
    id: "call-1",
    title: "Tool",
    status: "completed",
    input: null,
    output: null,
    locations: [],
    ...overrides,
  };
}

test("maps agy shell calls from CommandLine and raw output", () => {
  const mapped = mapToolCall(
    call({
      name: "run_command",
      kind: "execute",
      input: { CommandLine: "printf test; exit 7", WaitMsBeforeAsync: 5000 },
      output: { output: "Command exited with code 7.\n\nCommand output:\ntest", exit_code: 7 },
    }),
    { sessionId: "s" },
  );
  assert.deepEqual(mapped.detail, {
    type: "shell",
    command: "printf test; exit 7",
    output: "Command exited with code 7.\n\nCommand output:\ntest",
    exitCode: 7,
  });
});

test("maps agy write_file calls from Path and Content", () => {
  const mapped = mapToolCall(
    call({
      name: "write_file",
      kind: "edit",
      input: { Path: "/repo/notes.txt", Content: "alpha\nbeta\n" },
      output: {},
      locations: ["/repo/notes.txt"],
    }),
    { sessionId: "s" },
  );
  assert.deepEqual(mapped.detail, {
    type: "write",
    filePath: "/repo/notes.txt",
    content: "alpha\nbeta\n",
  });
});

test("maps agy read calls from locations and line range", () => {
  const mapped = mapToolCall(
    call({
      name: "read_file",
      kind: "read",
      input: { Path: "/repo/probe.txt", StartLine: 2, EndLine: 2 },
      locations: ["/repo/probe.txt"],
    }),
    { sessionId: "s" },
  );
  assert.deepEqual(mapped.detail, {
    type: "read",
    filePath: "/repo/probe.txt",
    offset: 2,
    limit: 1,
  });
});

test("maps agy web search calls", () => {
  const mapped = mapToolCall(
    call({
      name: "search_web",
      kind: "search",
      input: { query: "IANA example domains" },
    }),
    { sessionId: "s" },
  );
  assert.deepEqual(mapped.detail, {
    type: "search",
    toolName: "web_search",
    query: "IANA example domains",
  });
});

test("qualifies MCP tool names and strips toolSummary", () => {
  const mapped = mapToolCall(
    call({
      name: "mcp_paseo_send_agent_prompt",
      input: { agentId: "agent-1", prompt: "Hello", toolSummary: "Send message" },
      output: null,
    }),
    { sessionId: "s", mcpServerNames: ["paseo"] },
  );
  assert.equal(mapped.name, "paseo.send_agent_prompt");
  assert.deepEqual(mapped.detail, {
    type: "unknown",
    input: { agentId: "agent-1", prompt: "Hello" },
    output: null,
  });
});

test("leaves an ambiguous MCP name unchanged", () => {
  const mapped = mapToolCall(
    call({
      name: "mcp_paseo_get_agent_status",
      input: { agentId: "agent-1", toolSummary: "Get status" },
    }),
    { sessionId: "s", mcpServerNames: ["paseo", "paseo_get"] },
  );
  assert.equal(mapped.name, "mcp_paseo_get_agent_status");
  assert.deepEqual(mapped.detail, {
    type: "unknown",
    input: { agentId: "agent-1" },
    output: null,
  });
});
