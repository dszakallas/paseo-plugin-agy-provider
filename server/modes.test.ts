import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contributeServer from "../index.server.ts";
import {
  DANGEROUSLY_SKIP_PERMISSIONS_MODE,
  DANGEROUSLY_SKIP_PERMISSIONS_MODE_ID,
  enrichCatalogModes,
  enrichConfigModes,
} from "./modes.ts";

function isolateGeminiHome(t: { after(fn: () => void): void }): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-modes-"));
  const prevHome = process.env.GEMINI_HOME;
  const prevSteer = process.env.PASEO_AGY_STEER_DIR;
  process.env.GEMINI_HOME = dir;
  process.env.PASEO_AGY_STEER_DIR = path.join(dir, "steer");
  t.after(() => {
    if (prevHome === undefined) delete process.env.GEMINI_HOME;
    else process.env.GEMINI_HOME = prevHome;
    if (prevSteer === undefined) delete process.env.PASEO_AGY_STEER_DIR;
    else process.env.PASEO_AGY_STEER_DIR = prevSteer;
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test("mode enrichment only adds visuals and does not synthesize modes", () => {
  assert.equal(DANGEROUSLY_SKIP_PERMISSIONS_MODE.isUnattended, true);

  const catalog = enrichCatalogModes({
    models: [],
    modes: [
      { id: "default", label: "Default" },
      { id: "auto", label: "Auto" },
    ],
  });
  assert.equal(catalog.modes.length, 2);
  assert.equal(catalog.modes[0]!.icon, "Shield");
  assert.equal(catalog.modes[1]!.icon, "ShieldCheck");

  const config = enrichConfigModes({
    models: [],
    modes: [{ id: "plan", label: "Plan" }],
    thinkingOptions: [],
    settings: [],
    mode: "plan",
  });
  assert.equal(config.mode, "plan");
  assert.equal(config.modes[0]!.icon, "ShieldEllipsis");
});

test("provider adopts shared ACP options and auto-accept mode", async (t) => {
  isolateGeminiHome(t);
  let providerOptions: any;
  let registered: any;

  contributeServer(
    {
      registerProvider: (provider: any) => void (registered = provider),
      before: () => () => {},
      handle: () => {},
      registerUsageSource: () => {},
    } as unknown as PluginServerContext,
    ((options: any) => {
      providerOptions = options;
      return { id: "agy", label: "x", connect: async () => ({}) };
    }) as any,
  );

  const acp = providerOptions.acpOptions;
  assert.equal(acp.perModelThinkingOptions, true);
  assert.equal(acp.waitForInitialCommands, true);
  assert.equal(acp.loadReplayQuietPeriodMs, 200);
  assert.equal(acp.autoAcceptMode.mode.id, DANGEROUSLY_SKIP_PERMISSIONS_MODE_ID);
  assert.equal(acp.autoAcceptMode.nativeMode, "default");
  assert.equal(acp.autoAcceptMode.default, false);

  const keepsTurnOpen = acp.deferTurnOnRunningTools.keepsTurnOpen;
  assert.equal(keepsTurnOpen({ name: "run_command", input: { IsDaemon: true } }), false);
  assert.equal(
    keepsTurnOpen({ name: "schedule", input: { CronExpression: "*/15 * * * *" } }),
    false,
  );
  assert.equal(keepsTurnOpen({ name: "run_command", input: { CommandLine: "sleep 1" } }), true);
  assert.equal(keepsTurnOpen({ name: "run_command", input: null }), true);

  assert.match(registered.docsUrl, /troubleshooting$/);
  assert.equal(typeof registered.status, "function");
  assert.equal(typeof registered.installation?.inspect, "function");
});

test("catalog modes pass through without synthetic auto or dangerous modes", async (t) => {
  isolateGeminiHome(t);
  let eventCallback: ((event: unknown) => void) | undefined;

  const connection = {
    capabilities: ["session.configure"],
    send: async (input: any) => {
      if (input.type === "catalog") {
        eventCallback!({
          type: "catalog",
          requestId: input.requestId,
          catalog: {
            models: [],
            modes: [
              { id: "default", label: "Default" },
              { id: "auto", label: "Auto" },
              { id: "plan", label: "Plan" },
            ],
          },
        });
      }
    },
    onEvent: (cb: (event: unknown) => void) => {
      eventCallback = cb;
      return () => {};
    },
    close: async () => {},
  };

  let registered: any;
  contributeServer(
    {
      registerProvider: (p: any) => void (registered = p),
      before: () => () => {},
      handle: () => {},
      registerUsageSource: () => {},
    } as unknown as PluginServerContext,
    (() => ({ id: "agy", label: "x", connect: async () => connection })) as any,
  );

  const conn = await registered.connect({ versions: [1], capabilities: [] });
  const received: any[] = [];
  conn.onEvent((event: any) => received.push(event));

  await conn.send({ type: "catalog", requestId: "cat-1", cwd: "/tmp" });
  assert.equal(received.length, 1);
  assert.deepEqual(
    received[0].catalog.modes.map((mode: any) => mode.id),
    ["default", "auto", "plan"],
  );
});

test("permission requests are forwarded to the UI and never auto-answered", async (t) => {
  isolateGeminiHome(t);
  let eventCallback: ((event: unknown) => void) | undefined;
  const sentInputs: any[] = [];

  const connection = {
    capabilities: ["session.configure", "session.persistence"],
    send: async (input: any) => {
      sentInputs.push(input);
      if (input.type === "session.open") {
        eventCallback!({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          capabilities: ["session.configure", "session.persistence"],
          persistence: { version: 1, data: { sessionId: "native-123" } },
          cwd: input.config.cwd,
        });
        eventCallback!({
          type: "session.ready",
          requestId: input.requestId,
          sessionId: input.sessionId,
        });
      }
    },
    onEvent: (cb: (event: unknown) => void) => {
      eventCallback = cb;
      return () => {};
    },
    close: async () => {},
  };

  let registered: any;
  contributeServer(
    {
      registerProvider: (p: any) => void (registered = p),
      before: () => () => {},
      handle: () => {},
      registerUsageSource: () => {},
    } as unknown as PluginServerContext,
    (() => ({ id: "agy", label: "x", connect: async () => connection })) as any,
  );

  const conn = await registered.connect({ versions: [1], capabilities: [] });
  const received: any[] = [];
  conn.onEvent((event: any) => received.push(event));

  await conn.send({
    type: "session.open",
    requestId: "open-1",
    sessionId: "sess-danger",
    config: {
      cwd: "/tmp",
      env: {},
      mcpServers: {},
      mode: "dangerously-skip-permissions",
      settings: {},
      persist: true,
    },
    history: "replay",
  });

  const openInput = sentInputs.find((input) => input.type === "session.open");
  assert.equal(openInput.config.mode, DANGEROUSLY_SKIP_PERMISSIONS_MODE_ID);

  eventCallback!({
    type: "session.permission",
    sessionId: "sess-danger",
    request: {
      id: "permission:tool-1",
      name: "run_command",
      kind: "tool",
      actions: [{ id: "allow_once", label: "Allow once", behavior: "allow" }],
    },
  });

  assert.equal(received.some((event) => event.type === "session.permission"), true);
  assert.equal(sentInputs.some((input) => input.type === "session.permission"), false);
});
