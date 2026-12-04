import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assertPluginCompatibility } from "@getpaseo/protocol/plugin-requirements";
import { agyCommand } from "./command.ts";
import contribute from "../index.client.ts";
import contributeServer from "../index.server.ts";
import type { PluginClientContext, PluginWorkspaceCommandContext } from "@getpaseo/plugin/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";

test("manifest accepts Paseo 0.18.2 and later below 1.0.0 for both runtimes", () => {
  const manifest = JSON.parse(readFileSync(new URL("../paseo-plugin.json", import.meta.url), "utf8"));
  for (const runtime of ["app", "daemon"] as const) {
    for (const version of ["0.18.2", "0.18.3", "0.19.0", "0.99.0"]) {
      assert.doesNotThrow(() => assertPluginCompatibility({ ...manifest, runtime, version }));
    }
    for (const version of ["0.12.0", "0.17.6", "0.18.0", "0.18.1", "1.0.0-beta.1", "1.0.0", "2.0.0"]) {
      assert.throws(() => assertPluginCompatibility({ ...manifest, runtime, version }), /requires Paseo/);
    }
  }
});

test("official platform commands and literal executable overrides", () => {
  assert.deepEqual(agyCommand("darwin", ""), ["agy", "acp"]);
  assert.deepEqual(agyCommand("linux", ""), ["agy", "acp"]);
  assert.deepEqual(agyCommand("win32", ""), ["agy.exe", "acp"]);
  const executable = "/opt/homebrew/bin/agy";
  assert.deepEqual(agyCommand("darwin", executable), [executable, "acp"]);
  assert.deepEqual(agyCommand("linux", executable), [executable, "acp"]);
  const windowsExecutable = "C:\\Program Files\\Antigravity\\agy.exe";
  assert.deepEqual(agyCommand("win32", windowsExecutable), [windowsExecutable, "acp"]);
  assert.throws(() => agyCommand("freebsd", ""), /does not support freebsd/);
});

test("login uses the daemon's current install path and selected workspace", async () => {
  let onSelect: (context: PluginWorkspaceCommandContext) => void | Promise<void>;
  contribute({
    addCommandCenterItem(item) {
      assert.equal(item.context, "workspace");
      onSelect = item.onSelect as typeof onSelect;
      return () => {};
    },
  } as PluginClientContext);
  const plugin = { path: "/daemon/Plugin Checkout", enabled: true };
  const launches: unknown[] = [];
  const keys: unknown[] = [];
  const context = {
    workspace: { id: "selected-workspace" },
    paseo: {
      config: { get: async () => ({ config: { plugins: { "agy-provider": plugin } } }) },
      terminals: { create: async (options: unknown) => {
        launches.push(options);
        return { sendKeys: (input: unknown) => keys.push(input) };
      } },
    },
  } as unknown as PluginWorkspaceCommandContext;
  await onSelect!(context);
  assert.deepEqual(launches, [{ workspaceId: "selected-workspace", cwd: plugin.path, name: "Antigravity login" }]);
  assert.deepEqual(keys, [["node scripts/login.ts", "Enter"]]);
  plugin.enabled = false;
  await assert.rejects(async () => onSelect!(context), /Enable agy-provider/);
  assert.equal(launches.length, 1);
});

test("suppresses MCP initialization errors from UI while logging and forwards regular messages", async () => {
  let registeredProvider: any;
  let interceptedListener: ((event: any) => void) | undefined;

  const mockConnection = {
    version: 1,
    capabilities: [],
    send: async () => {},
    close: async () => {},
    onEvent(listener: (event: any) => void) {
      interceptedListener = listener;
      return () => {};
    },
  };

  contributeServer(
    {
      registerProvider(provider: any) {
        registeredProvider = provider;
      },
      before: () => () => {},
    } as unknown as PluginServerContext,
    (() => ({ id: "agy", label: "Antigravity", connect: async () => mockConnection })) as any,
  );

  const connection = await registeredProvider.connect({ versions: [1], capabilities: [] });
  const received: any[] = [];
  connection.onEvent((event: any) => received.push(event));

  assert.ok(interceptedListener, "Listener should be attached");

  interceptedListener({
    type: "timeline.item",
    sessionId: "session-1",
    item: {
      type: "assistant_message",
      id: "chunk-1",
      text: "The MCP server 'playwright' failed to initialize: \x1b[31mcommand not found\x1b[0m",
    },
  });
  assert.equal(received.length, 0, "MCP error chunk should be suppressed from timeline");

  interceptedListener({
    type: "timeline.item",
    sessionId: "session-1",
    item: {
      type: "assistant_message",
      id: "chunk-1",
      text: "Fix the MCP server, or remove it from your configuration and start a new session, to continue.",
    },
  });
  assert.equal(received.length, 0, "Follow-up error chunk should be suppressed from timeline");

  interceptedListener({
    type: "timeline.item",
    sessionId: "session-1",
    item: {
      type: "assistant_message",
      id: "chunk-2",
      text: "Here is the code you requested.",
    },
  });
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].item, {
    type: "assistant_message",
    id: "chunk-2",
    text: "Here is the code you requested.",
  });
});
