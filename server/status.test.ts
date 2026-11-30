import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { agyInstallation, agyStatus } from "./status.ts";

async function launchAgent(source: string) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "paseo-agy-status-"));
  const executable = path.join(directory, "agy.cjs");
  await writeFile(executable, source);
  return {
    directory,
    executable,
    launch: {
      command: process.execPath,
      args: [executable, "acp"],
      env: {},
    },
  };
}

test("accepts agy 1.5.4 and reports the SSH sign-in mode", async (t) => {
  const { directory, launch } = await launchAgent(`
    if (process.argv.includes("--version")) console.log("Antigravity CLI 1.5.18");
  `);
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.deepEqual(await agyStatus({ launch }), {
    available: true,
    diagnostic: "SSH session: no\nSign-in: can differ from agy over SSH",
  });
  assert.deepEqual(
    await agyStatus({ launch: { ...launch, env: { SSH_CONNECTION: "set" } } }),
    {
      available: true,
      diagnostic: "SSH session: yes (SSH_CONNECTION)\nSign-in: can differ from agy outside SSH",
    },
  );
});

test("rejects agy older than 1.5.4 without starting the ACP server", async (t) => {
  const { directory, launch } = await launchAgent(`
    if (process.argv.includes("--version")) console.log("1.5.3");
  `);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const status = await agyStatus({ launch });
  assert.equal(status.available, false);
  assert.match(status.diagnostic, /1\.5\.3 is older than 1\.5\.4/);
});

test("reports the installed version and links the install docs", async (t) => {
  const { directory, launch } = await launchAgent(`
    if (process.argv.includes("--version")) console.log("Antigravity CLI 1.6.2");
  `);
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.deepEqual(
    await agyInstallation.inspect!({
      launch: { ...launch, resolved: true },
      signal: new AbortController().signal,
    }),
    { status: "installed", version: "1.6.2" },
  );
  assert.deepEqual(
    await agyInstallation.inspect!({
      launch: { ...launch, resolved: false },
      signal: new AbortController().signal,
    }),
    { status: "not_installed" },
  );
});
