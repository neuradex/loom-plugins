# Loom Memory

A plugin that gives Claude Code, Codex and Grok a long-term memory. It records your sessions, uploads them to your Loom account, and shows the agent relevant memories when you write a prompt.

**To install, sign in, choose a graph, limit what is captured or fix a problem, see the [main README](https://github.com/neuradex/loom-plugins#readme).**

Once you sign in, whole sessions are uploaded, including tool output. The plugin removes its own credentials and values that look like OAuth tokens, but not other secrets.

## In this folder

| Path | Contents |
|---|---|
| `.claude-plugin/`, `.codex-plugin/` | Plugin manifests |
| `.mcp.json` | The remote `loom` server and the local `loom-memory` server |
| `hooks/` | Hooks that record sessions and recall memories |
| `commands/` | `/loom-memory:graph`, `switch`, `create` and `board` |
| `skills/` | Instructions for the agent |
| `dist/cli.js` | The built program, also usable from a terminal: `status`, `flush`, `login` |
| `src/`, `test/` | Source and tests |
| `verification/` | [Formal check](verification/README.md) of how a graph is chosen |
| `loom.yml.example` | Example project settings |
| `codex-config.example.toml`, `grok-hooks.example.json` | Examples for manual setup |
