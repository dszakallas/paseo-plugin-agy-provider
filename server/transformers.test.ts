import assert from "node:assert/strict";
import { test } from "node:test";
import { antigravityTransformer } from "./transformers.ts";

test("classifies Antigravity built-ins as commands and other entries as skills", () => {
  const command = antigravityTransformer.command!;
  assert.equal(command({ name: "compact", description: "Compact" }, { sessionId: "s" }).kind, "command");
  assert.equal(command({ name: "plan", description: "Plan" }, { sessionId: "s" }).kind, "command");
  assert.equal(
    command({ name: "agy-customizations", description: "Skills" }, { sessionId: "s" }).kind,
    "skill",
  );
});

test("passes the system prompt through session metadata only when advertised", () => {
  const sessionOpen = antigravityTransformer.sessionOpen!;
  assert.deepEqual(
    sessionOpen({
      systemPrompt: "Be concise.",
      agentMetadata: { antigravity: { systemPrompt: { append: true } } },
    }),
    { metadata: { antigravity: { systemPrompt: { append: "Be concise." } } } },
  );
  assert.deepEqual(
    sessionOpen({ systemPrompt: "Be concise.", agentMetadata: {} }),
    {},
  );
  assert.deepEqual(
    sessionOpen({ systemPrompt: "   ", agentMetadata: { antigravity: { systemPrompt: { append: true } } } }),
    {},
  );
});
