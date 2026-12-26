# Agent setup and compatibility

Manual setup, and how the plugin behaves in each agent. For the normal installation, see the [README](../README.md#install).

## What was tested

| Agent | Evidence |
|---|---|
| Claude Code | [Live sessions](LOCAL_TEST.md#claude-code) and [marketplace installation](INSTALL_TEST.md) |
| Codex 0.154.0 | [Live sessions](LOCAL_TEST.md#codex-vectors-and-concurrent-ingestion) with manual setup, and [marketplace installation](AUTH_TEST.md#production-installation-verification) |
| Grok 2.0.21 | Hook and transcript behaviour, through a Claude Code installation |

Other versions may behave differently. On a remote machine, the plugin must be installed where the agent runs and writes its transcripts.

## Codex without the marketplace

Use a permanent checkout of this repository.

1. Run `node scripts/codex-config.mjs`. It prints configuration with your checkout's path and changes nothing.
2. Merge the output into your Codex `config.toml`. Keep your existing MCP servers and hooks.
3. Restart Codex CLI with the same profile. Choose **Review hooks** at startup, check and approve the Loom commands, then start a new conversation. After an update, a running chat’s `/hooks` can incorrectly show **Trusted**. In our tests with Codex CLI 0.177.4, no startup prompt appeared when all hooks were approved. If you see no prompt, check hook approval in the Loom panel or with `memory_status`.

To update, run `git pull --ff-only` and start a new conversation. If you move the checkout, generate the configuration again. [`codex-config.example.toml`](../plugins/loom-memory/codex-config.example.toml) shows the same settings with placeholder paths. They let the agent report which memories it used without asking you; other tools keep their normal approval.

This setup registers four hooks: session start, prompt, stop and session end. The marketplace installation registers all of them.

To remove this setup, delete the Loom hooks and MCP servers from `config.toml`. `codex plugin remove` does not touch them, and the hooks keep recording until you do.

## Grok without Claude Code

Use this when Claude Code is not installed, or when the plugin is disabled for Grok (`[plugins] disabled = ["loom-memory"]` in `~/.grok/config.toml`).

1. Copy [`grok-hooks.example.json`](../plugins/loom-memory/grok-hooks.example.json) to `~/.grok/hooks/loom-memory.json`.
2. Replace `/absolute/path/to/loom-memory` with the path of `plugins/loom-memory` in a checkout.
3. Add the plugin's MCP server under `[mcp_servers]` in `~/.grok/config.toml`. It runs `node <plugin>/dist/cli.js mcp`. Without it, the agent sees memories but can't open them or report which ones it used.
4. Sign in with `node <plugin>/dist/cli.js login`.

Don't do this while Grok also loads the plugin from Claude Code, because every hook would run twice.

## How Grok differs

- **No messages at session start or with a prompt.** Grok discards that hook output. The plugin looks up memories when you send a prompt and delivers them with the result of the first tool that runs. A turn that runs no tool gets no memories.
- **Stop does not end a turn.** Other hooks can continue it, so the plugin closes a turn at the next prompt, at the end of the session, or when Grok reports that turn as cancelled or failed.
- **Tool results are not in the transcript.** The plugin records them from the tool hooks, once per call, even if two sets of hooks are installed.
- **Grok waits for hooks,** so a slow lookup delays the prompt by up to 6 seconds.

## Environment variables

| Variable | Use |
|---|---|
| `LOOM_MEMORY_HOME` | Folder for credentials, waiting records and state. Hooks and the MCP server must use the same value. |
| `LOOM_MEMORY_GRAPH` | Graph for new sessions: a slug, or empty for personal. Set by launchers such as Orca. |
| `LOOM_MEMORY_GRAPH_ROOT` | Absolute path of the folder `LOOM_MEMORY_GRAPH` applies to. |
| `LOOM_HARNESS`, `LOOM_HARNESS_VERSION` | Name and version of the program that started the agent, saved with each record. |
| `LOOM_AGENT_ID`, `LOOM_AGENT_NAME`, `LOOM_AGENT_ROLE` | Identity of the agent, saved with each record. Needs both an id and a name. |
| `LOOM_MEMORY_API_URL` | Loom server for a new sign-in, for development. HTTPS, or HTTP on this machine. |

With a root, `LOOM_MEMORY_GRAPH` applies only inside that folder, where it takes priority over `.loom.yml`. Without a root, it applies only where no `.loom.yml` sets a graph. See [how a graph is chosen](INTERNALS.md#choosing-the-graph).
