import { stat } from "node:fs/promises";
import { execCommand } from "@getpaseo/plugin/server";
import type {
  ProviderInstallation,
  ProviderLaunch,
  ProviderRegistration,
  ProviderStatus,
} from "@getpaseo/plugin/server/provider";

const MIN_AGY_VERSION = [1, 5, 4] as const;
const MIN_AGY_VERSION_LABEL = "1.5.4";
const VERSION_CACHE_LIMIT = 32;

const agyVersionCache = new Map<string, string | undefined>();
const agyVersionInFlight = new Map<string, Promise<string | undefined>>();

function parseSemverTriplet(version: string): readonly [number, number, number] | null {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isVersionAtLeast(
  actual: readonly [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (actual[index]! !== minimum[index]!) return actual[index]! > minimum[index]!;
  }
  return true;
}

async function statSignature(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return null;
  }
}

async function agyVersionCacheKey(
  launch: Pick<ProviderLaunch, "command" | "args">,
  prefix: readonly string[],
): Promise<string | null> {
  const binarySignature = await statSignature(launch.command);
  if (!binarySignature) return null;
  // Wrappers or test harnesses may invoke `[node, script.cjs, "acp"]`; include the script stat
  // when the first prefix arg points to an existing file so edits invalidate the cache.
  const scriptSignature = prefix[0] ? await statSignature(prefix[0]) : null;
  return JSON.stringify([launch.command, binarySignature, prefix, scriptSignature]);
}

/** The release `agy --version` reports, or its first line when it names no release. */
async function readAgyVersion(
  launch: Pick<ProviderLaunch, "command" | "args" | "env">,
  signal?: AbortSignal,
): Promise<string | undefined> {
  // The launch ends with the `acp` subcommand and its flags; the version comes from the CLI itself.
  const acp = launch.args.indexOf("acp");
  const prefix = acp === -1 ? launch.args : launch.args.slice(0, acp);
  const cacheKey = await agyVersionCacheKey(launch, prefix);
  if (cacheKey !== null) {
    if (agyVersionCache.has(cacheKey)) {
      return agyVersionCache.get(cacheKey);
    }
    const existing = agyVersionInFlight.get(cacheKey);
    if (existing) return existing;
  }
  const run = execCommand(launch.command, [...prefix, "--version"], {
    env: launch.env,
    timeout: 5000,
    maxBuffer: 8192,
    signal,
  }).then(({ stdout }) => {
    const firstLine = stdout.trim().split("\n")[0]?.trim();
    const version = /\b\d+\.\d+\.\d+\S*/.exec(stdout)?.[0] ?? (firstLine || undefined);
    if (cacheKey !== null) {
      if (agyVersionCache.size >= VERSION_CACHE_LIMIT) agyVersionCache.clear();
      agyVersionCache.set(cacheKey, version);
    }
    return version;
  });
  if (cacheKey !== null) {
    agyVersionInFlight.set(cacheKey, run);
    try {
      return await run;
    } finally {
      if (agyVersionInFlight.get(cacheKey) === run) agyVersionInFlight.delete(cacheKey);
    }
  }
  return run;
}

// agy 1.5.14 reads its sign-in from a token file when any of these is set, and from the OS keyring
// otherwise. https://github.com/google-antigravity/antigravity-cli/issues/1336
const sshSessionVariables = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"];

/**
 * Report rows that say whether agy runs in an SSH session, because that decides which sign-in it
 * uses. The report does not wrap, so each row stays short enough to read without scrolling.
 */
function describeSignIn(env: Readonly<Record<string, string>>): string {
  const variable = sshSessionVariables.find((name) => env[name]);
  return variable
    ? `SSH session: yes (${variable})\nSign-in: can differ from agy outside SSH`
    : "SSH session: no\nSign-in: can differ from agy over SSH";
}

export const agyInstallation: ProviderInstallation = {
  installUrl: "https://antigravity.google/docs/getting-started?tab=cli",
  async inspect({ launch, signal }) {
    if (!launch?.resolved) return { status: "not_installed" };
    const version = await readAgyVersion(launch, signal);
    return version ? { status: "installed", version } : { status: "installed" };
  },
};

export async function agyStatus({
  launch,
}: {
  launch?: ProviderLaunch;
}): Promise<ProviderStatus> {
  if (!launch) {
    return {
      available: false,
      diagnostic: `Install Antigravity ${MIN_AGY_VERSION_LABEL} or later.`,
    };
  }
  // A sign-in problem can stop ACP from starting, so the report says which sign-in either way.
  const signIn = describeSignIn(launch.env);
  let version: string | undefined;
  try {
    version = await readAgyVersion(launch);
  } catch {
    return {
      available: false,
      diagnostic: `Antigravity CLI did not report its version. Install Antigravity ${MIN_AGY_VERSION_LABEL} or later.\n${signIn}`,
    };
  }
  if (!version) {
    return {
      available: false,
      diagnostic: `Antigravity CLI did not report its version. Install Antigravity ${MIN_AGY_VERSION_LABEL} or later.\n${signIn}`,
    };
  }
  const parsed = parseSemverTriplet(version);
  if (parsed && !isVersionAtLeast(parsed, MIN_AGY_VERSION)) {
    return {
      available: false,
      diagnostic: `Antigravity CLI ${version} is older than ${MIN_AGY_VERSION_LABEL}. Update Antigravity CLI to ${MIN_AGY_VERSION_LABEL} or later (earlier versions restrict model access for ACP clients).\n${signIn}`,
    };
  }
  return { available: true, diagnostic: signIn };
}

export const agyProviderMetadata: Pick<
  ProviderRegistration,
  "docsUrl" | "installation" | "status"
> = {
  docsUrl: "https://github.com/3ae3ae/paseo-plugin-agy-provider#troubleshooting",
  installation: agyInstallation,
  status: agyStatus,
};
