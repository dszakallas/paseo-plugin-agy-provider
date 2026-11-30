import type { AcpTransformer } from "@getpaseo/plugin/server/acp";
import { z } from "zod";
import { mapToolCall } from "./tools.ts";

const systemPromptCapability = z.object({
  antigravity: z.object({ systemPrompt: z.object({ append: z.literal(true) }) }),
});

// agy 1.5.13 advertises these built-in commands and its invocable skills in one ACP list.
const builtInCommands = new Set([
  "goal",
  "compact",
  "schedule",
  "browser",
  "plan",
  "grill-me",
  "teamwork",
  "learn",
  "boost",
]);

export const antigravityTransformer: AcpTransformer = {
  command(command) {
    return { ...command, kind: builtInCommands.has(command.name) ? "command" : "skill" };
  },
  toolCall: mapToolCall,
  sessionOpen({ systemPrompt, agentMetadata }) {
    const prompt = systemPrompt?.trim();
    if (!prompt) return {};
    if (!systemPromptCapability.safeParse(agentMetadata).success) return {};
    return {
      metadata: { antigravity: { systemPrompt: { append: prompt } } },
    };
  },
};
