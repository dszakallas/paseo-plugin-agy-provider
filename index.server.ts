import { homedir } from "node:os";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import { agyCommand } from "./server/command.ts";
import {
  filterViableMcpServers,
  isMcpInitializationErrorMessage,
  resolveMcpServers,
  stripAnsi,
} from "./server/mcp.ts";
import {
  formatQuotaExceededMessage,
  isQuotaExceededErrorMessage,
} from "./server/quota.ts";
import {
  type SessionOpenSnapshot,
  applyConfigEventSnapshot,
  applyConfigureChanges,
  isRecoverableTurnFailureMessage,
} from "./server/recovery.ts";
import {
  DANGEROUSLY_SKIP_PERMISSIONS_MODE,
  enrichCatalogModes,
  enrichConfigModes,
} from "./server/modes.ts";
import { agyProviderMetadata } from "./server/status.ts";
import { antigravityTransformer } from "./server/transformers.ts";
import registerAgyUsageSource from "./server/usage.ts";
import { enqueueSteer, installSteerHook, removeSteerHook } from "./server/steer.ts";

// `ProviderInput` is not exported from the package root; session.open is the only shape used here.
type ProviderInput = {
  type: string;
  sessionId?: string;
  config?: { cwd?: string; systemPrompt?: string; mcpServers?: Record<string, unknown> };
};

type RebuildState = {
  sessionId: string;
  phase: "closing" | "opening" | "replaying";
  closeRequestId: string;
  openRequestId: string;
  clientMessageId?: string;
  turnId?: string;
  fallbackError: string;
  onCloseSettled: () => void;
  onOpenReady: () => void;
  onOpenFailed: (message: string) => void;
};

let recoverySequence = 0;

/** Concatenates the text parts of a prompt. */
function promptText(prompt: { input?: { type?: string; content?: unknown } }): string {
  if (prompt.input?.type !== "message" || !Array.isArray(prompt.input.content)) return "";
  return prompt.input.content
    .filter(
      (part): part is { type: "text"; text: string } =>
        !!part && typeof part === "object" && (part as { type?: string }).type === "text",
    )
    .map((part) => part.text)
    .join("\n")
    .trim();
}

// Adds the MCP servers agy-cli would load and preflight-checks them so unviable servers
// never brick the ACP session executor. A failure here must never block the session.
export async function withMcpServers<T>(input: T): Promise<T> {
  const open = input as unknown as ProviderInput;
  if (open?.type !== "session.open" || !open.config) return input;
  try {
    const existingNames = new Set(Object.keys(open.config.mcpServers ?? {}));
    const resolved = resolveMcpServers(open.config.cwd || process.cwd(), open.config.mcpServers);
    const mcpServers = await filterViableMcpServers(
      resolved,
      open.config.cwd || process.cwd(),
      {
        existingServerNames: existingNames,
        warn: (msg) => console.warn(`[agy-provider] ${msg}`),
      },
    );
    return { ...input, config: { ...open.config, mcpServers } };
  } catch (error) {
    console.warn(`[agy-provider] Failed to resolve MCP servers: ${(error as Error).message}`);
    return input;
  }
}

export default function contribute(
  server: PluginServerContext,
  createProvider: typeof runAcpProvider = runAcpProvider,
) {
  const provider = createProvider({
    id: "agy",
    label: "Antigravity (ACP)",
    description: "Google's Antigravity coding agent through its official ACP server",
    icon: "icon.svg",
    command: agyCommand(),
    acpOptions: {
      // agy 1.5.14 lists thinking options for the selected model only, and none for Orchestrator.
      perModelThinkingOptions: true,
      waitForInitialCommands: true,
      loadReplayQuietPeriodMs: 200,
      // Keep a turn open after end_turn while background work continues.
      deferTurnOnRunningTools: {
        keepsTurnOpen(toolCall) {
          const input = toolCall.input;
          if (typeof input !== "object" || input === null || Array.isArray(input)) return true;
          if (input.IsDaemon === true) return false;

          // agy leaves recurring schedules in progress after registering them.
          return !(
            toolCall.name === "schedule" &&
            typeof input.CronExpression === "string" &&
            input.CronExpression.trim().length > 0
          );
        },
      },
      autoAcceptMode: {
        mode: DANGEROUSLY_SKIP_PERMISSIONS_MODE,
        nativeMode: "default",
        default: false,
      },
    },
    transformers: [antigravityTransformer],
  });

  // Steering needs a PreInvocation hook in Antigravity's global config.
  try {
    const steerHook = installSteerHook();
    if (steerHook.changed) {
      console.log(`[agy-provider] Installed steering hook in ${steerHook.path}`);
    }
  } catch (error) {
    console.warn(`[agy-provider] Could not install hooks: ${(error as Error).message}`);
  }

  server.registerProvider({
    ...provider,
    ...agyProviderMetadata,
    async connect(request) {
      const connection = await provider.connect(request);
      const listeners = new Set<(event: any) => void>();
      const sessionModes = new Map<string, string>();
      const pendingQuotaErrors = new Map<string, string>();
      const pendingMcpErrors = new Map<string, string>();
      const activeTurns = new Map<string, string>();
      const turnHadToolCalls = new Map<string, boolean>();
      const conversationIds = new Map<string, string>();
      const sessionSnapshots = new Map<string, SessionOpenSnapshot>();
      const lastPrompts = new Map<string, { input: any; retried: boolean }>();
      const rebuildingSessions = new Map<string, RebuildState>();
      const rebuildingByRequestId = new Map<string, RebuildState>();
      const recoveryPromises = new Map<string, Promise<void>>();

      const emit = (event: any) => {
        for (const listener of listeners) listener(event);
      };

      const startSessionRecovery = (
        sessionId: string,
        options: { replayPrompt?: any; turnId?: string; fallbackError: string },
      ): Promise<void> => {
        const snapshot = sessionSnapshots.get(sessionId);
        if (!snapshot?.persistence || rebuildingSessions.has(sessionId)) {
          if (options.replayPrompt && options.turnId) {
            emit({
              type: "session.turn",
              sessionId,
              turnId: options.turnId,
              state: "failed",
              error: {
                message: options.fallbackError,
                code: "connection_lost",
              },
            });
          }
          return Promise.resolve();
        }

        const seq = ++recoverySequence;
        const closeRequestId = `agy-recover-close:${sessionId}:${seq}`;
        const openRequestId = `agy-recover-open:${sessionId}:${seq}`;
        let resolveClose!: () => void;
        let resolveOpen!: () => void;
        let rejectOpen!: (error: Error) => void;

        const closePromise = new Promise<void>((resolve) => {
          resolveClose = resolve;
        });
        const openPromise = new Promise<void>((resolve, reject) => {
          resolveOpen = resolve;
          rejectOpen = reject;
        });

        const state: RebuildState = {
          sessionId,
          phase: "closing",
          closeRequestId,
          openRequestId,
          clientMessageId: options.replayPrompt?.prompt?.clientMessageId,
          turnId: options.turnId,
          fallbackError: options.fallbackError,
          onCloseSettled: () => resolveClose(),
          onOpenReady: () => resolveOpen(),
          onOpenFailed: (message) => rejectOpen(new Error(message)),
        };

        rebuildingSessions.set(sessionId, state);
        rebuildingByRequestId.set(closeRequestId, state);
        rebuildingByRequestId.set(openRequestId, state);

        const cleanupRequestIds = () => {
          rebuildingByRequestId.delete(closeRequestId);
          rebuildingByRequestId.delete(openRequestId);
        };

        const run = (async () => {
          try {
            await connection.send({
              type: "session.close",
              requestId: closeRequestId,
              sessionId,
            });
            await closePromise;

            state.phase = "opening";
            const currentSnapshot = sessionSnapshots.get(sessionId) ?? snapshot;
            const recoveryOpenInput = {
              ...currentSnapshot.openInput,
              type: "session.open",
              requestId: openRequestId,
              sessionId,
              persistence: currentSnapshot.persistence,
              history: "skip",
            } as any;
            await connection.send(recoveryOpenInput);
            await openPromise;
            cleanupRequestIds();

            // Yield one macrotask so `openSession` in `@getpaseo/plugin` finishes
            // registering `state.sessions.set(sessionId, ...)` after `session.ready`.
            await new Promise((resolve) => setTimeout(resolve, 0));

            if (options.replayPrompt && options.turnId) {
              state.phase = "replaying";
              activeTurns.set(sessionId, options.turnId);
              await connection.send(options.replayPrompt);
            } else {
              rebuildingSessions.delete(sessionId);
            }
          } catch (error) {
            cleanupRequestIds();
            rebuildingSessions.delete(sessionId);
            activeTurns.delete(sessionId);
            console.warn(
              `[agy-provider] Failed to recover session ${sessionId}: ${(error as Error).message}`,
            );
            if (options.replayPrompt && options.turnId) {
              emit({
                type: "session.turn",
                sessionId,
                turnId: options.turnId,
                state: "failed",
                error: {
                  message: options.fallbackError,
                  code: "connection_lost",
                },
              });
            }
          } finally {
            recoveryPromises.delete(sessionId);
          }
        })();

        recoveryPromises.set(sessionId, run);
        return run;
      };

      connection.onEvent((event: any) => {
        if (typeof event.requestId === "string") {
          const rebuildByReq = rebuildingByRequestId.get(event.requestId);
          if (rebuildByReq) {
            if (event.requestId === rebuildByReq.closeRequestId) {
              if (event.type === "request.completed" || event.type === "request.failed") {
                rebuildByReq.onCloseSettled();
                return;
              }
            } else if (event.requestId === rebuildByReq.openRequestId) {
              if (event.type === "session.opened") {
                const nativeSessionId = event.persistence?.data?.sessionId;
                if (typeof nativeSessionId === "string" && nativeSessionId !== "") {
                  conversationIds.set(event.sessionId, nativeSessionId);
                }
                const snap = sessionSnapshots.get(event.sessionId);
                if (snap && event.persistence) {
                  sessionSnapshots.set(event.sessionId, {
                    ...snap,
                    persistence: event.persistence,
                  });
                }
                return;
              }
              if (event.type === "session.ready") {
                rebuildByReq.onOpenReady();
                return;
              }
              if (event.type === "request.failed") {
                rebuildByReq.onOpenFailed(
                  event.error?.message ?? "Failed to reopen ACP session",
                );
                return;
              }
            }
          }
        }

        if (typeof event.sessionId === "string") {
          const rebuild = rebuildingSessions.get(event.sessionId);
          if (rebuild) {
            if (rebuild.phase === "closing" || rebuild.phase === "opening") {
              if (event.type === "session.runtime_failed" && rebuild.phase === "opening") {
                rebuild.onOpenFailed(
                  event.error?.message ?? "ACP runtime failed while reopening session",
                );
              }
              return;
            }
            if (rebuild.phase === "replaying") {
              if (
                event.type === "timeline.item" &&
                event.item?.type === "user_message" &&
                (!rebuild.clientMessageId || event.item.id === rebuild.clientMessageId)
              ) {
                return;
              }
              if (
                event.type === "session.prompt_result" &&
                (!rebuild.clientMessageId || event.clientMessageId === rebuild.clientMessageId)
              ) {
                if (event.result?.type === "failed") {
                  rebuildingSessions.delete(event.sessionId);
                  activeTurns.delete(event.sessionId);
                  if (rebuild.turnId) {
                    emit({
                      type: "session.turn",
                      sessionId: event.sessionId,
                      turnId: rebuild.turnId,
                      state: "failed",
                      error: {
                        message: event.result.error?.message ?? rebuild.fallbackError,
                        code: "connection_lost",
                      },
                    });
                  }
                }
                return;
              }
              if (event.type === "session.turn" && event.state === "started") {
                activeTurns.set(event.sessionId, event.turnId);
                rebuildingSessions.delete(event.sessionId);
                return;
              }
            }
          }
        }

        if (event.type === "catalog" && event.catalog) {
          event = {
            ...event,
            catalog: enrichCatalogModes(event.catalog),
          };
        } else if (event.type === "session.opened") {
          const nativeSessionId = event.persistence?.data?.sessionId;
          if (typeof nativeSessionId === "string" && nativeSessionId !== "") {
            conversationIds.set(event.sessionId, nativeSessionId);
          }
          const snap = sessionSnapshots.get(event.sessionId);
          if (snap && event.persistence) {
            sessionSnapshots.set(event.sessionId, {
              ...snap,
              persistence: event.persistence,
            });
          }
          if (Array.isArray(event.capabilities) && !event.capabilities.includes("prompt.steer")) {
            event = { ...event, capabilities: [...event.capabilities, "prompt.steer"] };
          }
        } else if (event.type === "session.config") {
          event = {
            ...event,
            config: enrichConfigModes(event.config),
          };
          const snap = sessionSnapshots.get(event.sessionId);
          if (snap && event.config) {
            sessionSnapshots.set(
              event.sessionId,
              applyConfigEventSnapshot(snap, event.config),
            );
          }
        } else if (event.type === "session.turn") {
          if (event.state === "started") {
            activeTurns.set(event.sessionId, event.turnId);
            turnHadToolCalls.set(event.sessionId, false);
            pendingQuotaErrors.delete(event.sessionId);
            pendingMcpErrors.delete(event.sessionId);
          } else {
            activeTurns.delete(event.sessionId);

            const isRecoverableFailure =
              event.state === "failed" &&
              isRecoverableTurnFailureMessage(event.error?.message);

            if (isRecoverableFailure) {
              const lastPrompt = lastPrompts.get(event.sessionId);
              const snapshot = sessionSnapshots.get(event.sessionId);
              const fallbackError =
                event.error?.message ??
                "Agent session was lost and could not be recovered.";
              // Replaying after tools ran can duplicate shell commands and file edits.
              const canReplay =
                turnHadToolCalls.get(event.sessionId) !== true &&
                lastPrompt &&
                !lastPrompt.retried &&
                snapshot?.persistence;

              if (canReplay) {
                lastPrompt.retried = true;
                console.warn(
                  `[agy-provider] Recovering failed ACP session ${event.sessionId} and replaying turn (${fallbackError})`,
                );
                void startSessionRecovery(event.sessionId, {
                  replayPrompt: lastPrompt.input,
                  turnId: event.turnId,
                  fallbackError,
                });
                return;
              }

              emit({
                ...event,
                state: "failed",
                error: {
                  message: fallbackError,
                  code: "connection_lost",
                  ...(event.error?.diagnostic ? { diagnostic: event.error.diagnostic } : {}),
                },
              });
              if (snapshot?.persistence) {
                void startSessionRecovery(event.sessionId, { fallbackError });
              }
              return;
            }

            turnHadToolCalls.delete(event.sessionId);

            if (event.state === "completed" || event.state === "canceled") {
              const pendingQuota = pendingQuotaErrors.get(event.sessionId);
              if (pendingQuota) {
                pendingQuotaErrors.delete(event.sessionId);
                emit({
                  ...event,
                  state: "failed",
                  error: {
                    message: pendingQuota,
                    code: "quota_exhausted",
                  },
                });
                return;
              }
              const pendingMcp = pendingMcpErrors.get(event.sessionId);
              if (pendingMcp) {
                pendingMcpErrors.delete(event.sessionId);
                emit({
                  ...event,
                  state: "failed",
                  error: {
                    message: pendingMcp,
                    code: "mcp_initialization_failed",
                  },
                });
                return;
              }
            } else if (event.state === "failed") {
              const pendingQuota = pendingQuotaErrors.get(event.sessionId);
              pendingQuotaErrors.delete(event.sessionId);
              if (pendingQuota) {
                emit({
                  ...event,
                  error: {
                    message: pendingQuota,
                    code: "quota_exhausted",
                    diagnostic: event.error?.diagnostic,
                  },
                });
                return;
              }
              const pendingMcp = pendingMcpErrors.get(event.sessionId);
              pendingMcpErrors.delete(event.sessionId);
              if (pendingMcp) {
                emit({
                  ...event,
                  error: {
                    message: pendingMcp,
                    code: "mcp_initialization_failed",
                    diagnostic: event.error?.diagnostic,
                  },
                });
                return;
              }
            }
          }
        } else if (event.type === "session.closed") {
          sessionModes.delete(event.sessionId);
          pendingQuotaErrors.delete(event.sessionId);
          pendingMcpErrors.delete(event.sessionId);
          activeTurns.delete(event.sessionId);
          turnHadToolCalls.delete(event.sessionId);
          conversationIds.delete(event.sessionId);
          sessionSnapshots.delete(event.sessionId);
          lastPrompts.delete(event.sessionId);
        } else if (event.type === "timeline.item") {
          if (event.item?.type === "tool_call" && activeTurns.has(event.sessionId)) {
            turnHadToolCalls.set(event.sessionId, true);
          } else if (
            event.item?.type === "assistant_message" ||
            event.item?.type === "reasoning"
          ) {
            if (isQuotaExceededErrorMessage(event.item?.text)) {
              const cleanMessage = formatQuotaExceededMessage(event.item.text);
              console.warn(`[agy-provider] Quota exceeded: ${cleanMessage}`);
              pendingQuotaErrors.set(event.sessionId, cleanMessage);
              return;
            }
            if (isMcpInitializationErrorMessage(event.item?.text)) {
              const cleanMessage = stripAnsi(event.item.text);
              console.warn(
                `[agy-provider] MCP initialization failure: ${cleanMessage}`,
              );
              const existing = pendingMcpErrors.get(event.sessionId);
              if (!existing || cleanMessage.length > existing.length) {
                pendingMcpErrors.set(event.sessionId, cleanMessage);
              }
              return;
            }
          }
        }
        emit(event);
      });

      const baseCapabilities = Array.isArray(connection.capabilities) ? connection.capabilities : [];
      const capabilities = baseCapabilities.includes("prompt.steer")
        ? [...baseCapabilities]
        : [...baseCapabilities, "prompt.steer"];

      return {
        ...connection,
        capabilities,
        async send(input: any) {
          const previousSnapshot =
            typeof input?.sessionId === "string"
              ? sessionSnapshots.get(input.sessionId)
              : undefined;
          const previousMode =
            typeof input?.sessionId === "string"
              ? sessionModes.get(input.sessionId)
              : undefined;
          if (typeof input?.sessionId === "string") {
            const activeRecovery = recoveryPromises.get(input.sessionId);
            if (activeRecovery) {
              await activeRecovery;
            }
          }
          if (input?.type === "session.open") {
            const mode = input.config?.mode;
            if (typeof mode === "string" && mode.length > 0) {
              sessionModes.set(input.sessionId, mode);
            }
          }
          if (input?.type === "session.configure" && typeof input.sessionId === "string") {
            if (input.changes && "mode" in input.changes) {
              if (typeof input.changes.mode === "string" && input.changes.mode.length > 0) {
                sessionModes.set(input.sessionId, input.changes.mode);
              } else if (input.changes.mode === null) {
                sessionModes.delete(input.sessionId);
              }
            }
            const snap = sessionSnapshots.get(input.sessionId);
            if (snap) {
              sessionSnapshots.set(
                input.sessionId,
                applyConfigureChanges(snap, input.changes),
              );
            }
          }
          if (input?.type === "session.prompt" && input.prompt?.delivery === "steer") {
            const turnId = activeTurns.get(input.sessionId);
            const text = promptText(input.prompt);
            if (turnId && text !== "") {
              // Paseo's ACP adapter interrupts the active turn for a second
              // prompt, so queue the message for the PreInvocation hook (see
              // server/steer.ts) instead of forwarding it as another prompt.
              enqueueSteer(conversationIds.get(input.sessionId) ?? input.sessionId, text);
              emit({
                type: "timeline.item",
                sessionId: input.sessionId,
                item: {
                  type: "user_message",
                  id: input.prompt.clientMessageId,
                  text,
                  clientMessageId: input.prompt.clientMessageId,
                },
              });
              emit({
                type: "session.prompt_result",
                sessionId: input.sessionId,
                clientMessageId: input.prompt.clientMessageId,
                result: { type: "steer", turnId },
              });
              return;
            }
            // No active turn (the steer arrived too late) or no text to inject:
            // degrade to a normal prompt so the message is never dropped.
            input = { ...input, prompt: { ...input.prompt, delivery: "auto" } };
          }
          if (input?.type === "session.prompt" && typeof input.sessionId === "string") {
            lastPrompts.set(input.sessionId, { input, retried: false });
          }
          if ((input?.type === "catalog" || input?.type === "sessions") && (!input.cwd || input.cwd === "/")) {
            input = { ...input, cwd: homedir() };
          }
          const resolvedInput = await withMcpServers(input);
          if (resolvedInput?.type === "session.open" && typeof resolvedInput.sessionId === "string") {
            const mode = sessionModes.get(resolvedInput.sessionId);
            const snapshotOpenInput =
              mode !== undefined && resolvedInput.config
                ? { ...resolvedInput, config: { ...resolvedInput.config, mode } }
                : resolvedInput;
            sessionSnapshots.set(resolvedInput.sessionId, {
              openInput: snapshotOpenInput as Record<string, any>,
              persistence: (resolvedInput as any).persistence,
            });
          }
          try {
            return await connection.send(resolvedInput);
          } catch (error) {
            // Core rejects mode changes during an active turn. Keep the saved
            // session state in sync with what actually applied.
            if (typeof input?.sessionId === "string") {
              if (previousSnapshot) sessionSnapshots.set(input.sessionId, previousSnapshot);
              else sessionSnapshots.delete(input.sessionId);
              if (previousMode !== undefined) sessionModes.set(input.sessionId, previousMode);
              else sessionModes.delete(input.sessionId);
            }
            throw error;
          }
        },
        onEvent(listener: any) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        async close() {
          listeners.clear();
          return connection.close();
        },
      };
    },
  });

  registerAgyUsageSource(server);

  return () => {
    // Leaving the hooks installed would spawn processes for a plugin that is no longer active.
    try {
      removeSteerHook();
    } catch {
      // Best effort.
    }
  };
}
