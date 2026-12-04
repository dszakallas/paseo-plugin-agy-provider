# Design

## Architecture

The plugin registers one Paseo provider, `agy`, built on Paseo's shared ACP
provider (`runAcpProvider`). Paseo owns the `agy acp` process, the ACP session,
catalog discovery, mode/config state, permission prompts, history replay, and
persistence. The plugin adds Antigravity-specific policy and presentation.

`index.server.ts` registers the provider and wraps its connection:

- `send` resolves MCP servers, records session config for recovery, and
  intercepts steering prompts while a turn is active.
- `onEvent` rewrites quota and MCP initialization failures, forwards steering
  results, and tracks tool activity for recovery decisions.
- The wrapper never answers permission requests. Paseo's shared ACP policy does
  that through `autoAcceptMode`.

`server/transformers.ts` uses the shared ACP transformer API:

- `sessionOpen` passes Paseo's system prompt as
  `_meta.antigravity.systemPrompt.append` when the agent advertises the
  capability.
- `toolCall` maps Antigravity's current raw input and output shapes into typed
  Paseo rows and qualifies namespaced `mcp_*` tool names.
- `command` separates Antigravity's built-in commands from invocable skills so
  Paseo can suggest skills in prompts.

`server/status.ts` exposes the installed CLI version, the minimum supported
version, and the SSH sign-in note. `server/command.ts` selects the executable for
the daemon host. `server/usage.ts` registers the quota sidebar source, and
`scripts/login.ts` runs ACP authentication in a workspace terminal.

## Shared ACP configuration

`index.server.ts` configures the shared adapter with:

- `perModelThinkingOptions`: agy lists thinking levels for the selected model
  only.
- `waitForInitialCommands`: publish the catalog after agy sends its initial
  command list.
- `loadReplayQuietPeriodMs`: keep late session history inside the replay
  window.
- `deferTurnOnRunningTools`: keep the turn open while non-daemon background
  tools run, except recurring `schedule` registrations.
- `autoAcceptMode`: the explicit **Dangerously skip permissions** mode. The
  adapter switches agy to its native `default` mode and answers ACP allow-once
  requests. It does not answer question elicitations and refuses to switch mode
  during an active turn.

The mode is not the default. The plugin does not pass
`--dangerously-skip-permissions` at process startup.

## Remaining workarounds

### Turn steering

Paseo's shared ACP adapter interrupts the active turn when a second prompt
arrives, so `delivery: "steer"` is handled by the plugin. While a turn is active,
the message is written to a per-conversation queue and a `PreInvocation` hook
injects it into Antigravity before the next model call. The hook is installed on
plugin load and removed on unload.

### Quota failures

Antigravity reports exhausted quota as assistant text and then completes the
turn. The wrapper detects the known messages, suppresses the raw text, and
converts the completed turn into a `quota_exhausted` failure with a cleaned
message.

### MCP configuration discovery

Antigravity stores MCP servers outside the ACP session, so the plugin resolves
them before `session.open`:

1. Global `~/.gemini/antigravity-cli/mcp_config.json`,
   `~/.gemini/config/mcp_config.json`, or the legacy `~/.gemini/mcp_config.json`
   (substitute `$GEMINI_HOME` when set).
2. Servers supplied by Paseo.
3. Workspace `.agents/mcp_config.json` files from the repository root down to
   the session working directory, with the nearest file winning.

`server/mcp.ts` merges the sources, handles `"disabled": true`, and probes each
new server before passing it to ACP. A failing stdio command or unreachable HTTP
endpoint is dropped with a warning so one broken server does not abort the
session.

### MCP initialization failures

Antigravity streams MCP startup errors into the assistant transcript. The
wrapper detects the message shape, removes ANSI formatting, suppresses the
chunks, and fails the turn with `mcp_initialization_failed` so the user sees one
actionable error.

### Session recovery

A turn that fails with `Session not found` or a closed transport is rebuilt from
its saved open input and persistence. The prompt is replayed only when no tool
call ran during that turn, because replaying after shell commands or edits can
duplicate work. The session is still reopened without replay so the next prompt
can continue.

### Root directories

Catalog and session discovery requests with a missing or `/` working directory
use the daemon user's home directory.

## Deliberately removed

- Prepending the system prompt to the first user message and stripping it from
  replayed history. The ACP metadata path replaces it.
- Legacy mode aliases (`yolo`, `auto_edit`), the process-wide
  `PASEO_AGY_DANGEROUSLY_SKIP_PERMISSIONS` flag, and synthetic `auto` and
  `dangerously-skip-permissions` catalog entries. Paseo and Antigravity provide
  the catalog; Paseo adds the auto-accept mode.
- Legacy tool schemas (`view_file`, `write_to_file`,
  `replace_file_content`, and their PascalCase fields). The transformer maps the
  current `agy` tool surface.
- The legacy `agy_acp_server` executable override pattern.

## Tests

`npm test` runs the node test suites for command resolution, status probing,
transformers, tool mapping, MCP discovery and preflight, quota parsing,
steering, recovery, modes, and usage.
`npm run typecheck` checks the plugin against the pinned `@getpaseo/plugin`
version.
