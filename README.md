# Loom Plugins

Loom gives coding agents a long-term memory. The `loom-memory` plugin records your sessions in Claude Code, Codex and Grok, sends them to your Loom account, and shows the agent relevant memories when you write a prompt. You don't have to save anything by hand.

**Before you install:** once you sign in, the plugin uploads whole sessions, including tool output and any file contents that appear in it. See [what is captured](#what-is-captured-and-how-to-limit-it).

## Requirements

- Claude Code, Codex or Grok
- Node.js 22.13 or later, available as `node` where the agent runs
- A Loom account and a browser to sign in with

## Install

Choose one way per agent. Installing twice runs everything twice.

### Claude Code

```text
/plugin marketplace add neuradex/loom-plugins
/plugin install loom-memory@loom-plugins
```

Start a new session, then [sign in](#sign-in).

### Codex

1. Install the plugin. If you can't use the marketplace, [configure it by hand](docs/HOSTS.md#codex-without-the-marketplace).

   ```sh
   codex plugin marketplace add neuradex/loom-plugins
   codex plugin add loom-memory@loom-plugins
   ```

2. **Approve the hooks.** Restart Codex CLI with the same profile and choose **Review hooks** at startup. Review the Loom commands and trust the ones you accept. If you skip all the hooks, automatic saving and recall stay off even when manual searches work.
3. Start a new conversation and [sign in](#sign-in).

Codex may miss the reminder or repeat it. Restart Codex CLI to check for pending approvals. After an update, `/hooks` in a running chat can show **Trusted** even when Codex blocks the hooks. If only some hooks are approved, they can still save sessions. Automatic recall needs `UserPromptSubmit`.

### Grok

Grok loads the plugins that are enabled in Claude Code, so installing there is enough. `grok inspect` should list `loom-memory`. Without Claude Code, [add the hooks by hand](docs/HOSTS.md#grok-without-claude-code).

## Sign in

A new session shows `Loom memory is off until you sign in:` followed by a link. Open the link in your browser and sign in. Capture and recall then start by themselves, with no API key to copy and no restart.

- **No link?** Ask the agent for the Loom login link. Grok never shows the line, so always ask there.
- **Browser on another machine?** Forward the port in the link with `ssh -L <port>:127.0.0.1:<port> <host>`, then open the link. If you can't, run `node <plugin>/dist/cli.js login` on the agent's machine and follow its instructions.

`<plugin>` is the plugin's folder, for example `~/.claude/plugins/marketplaces/loom-plugins/plugins/loom-memory`. All agents on a machine share one sign-in.

## Check that it works

In Claude Code, run `/loom-memory:graph`. Elsewhere, ask the agent for its Loom memory status. You should see `connected` and the graph in use. New sessions also start with a line like this (not in Grok):

```text
Loom → acme/backend (.loom.yml) · last 24h: 3 sessions captured · last upload 2 min ago · queue 0 · recall ok (1 min ago)
```

`queue` counts records waiting to upload; it should keep returning to 0. For full details in a terminal, run `node <plugin>/dist/cli.js status`.

Once there is something to recall, memories arrive with each prompt. In Grok they arrive with the first tool the agent runs. You can also ask the agent to search Loom, read a past conversation or meeting in order, or remember a fact.

## Choose a graph

A graph is a separate store of memories. Sessions use your personal graph unless you choose another, such as the team graph that every member of your organization can read and write.

| Claude Code command | What it does |
|---|---|
| `/loom-memory:graph` | Shows the current graph and the ones you can use |
| `/loom-memory:switch <graph>` | Switches this session and project; takes a slug, an organization name or `personal` |
| `/loom-memory:create <organization> <slug>` | Creates a graph, without switching to it; for organization owners |

In Codex and Grok, ask for the same things in words. Switching writes `.loom.yml` in your project, a file shared with Loom CLI:

```yaml
graph: acme/backend     # "" keeps the project personal
notifications:
  session_start: true   # the status line at session start
  recall_errors: false  # show every recall failure, not only timeouts
```

The nearest `.loom.yml` in the project folder or above it applies. Commit it and your teammates' sessions in that project use the same graph. **Anyone who isn't a member of that graph can't upload from there;** their records wait on their machine. If you edit `graph` by hand, start a new session.

## What is captured, and how to limit it

| | |
|---|---|
| **Recorded** | Your prompts, the agent's replies and exposed reasoning, tool calls and their results, and subagent sessions, from sessions you run after signing in. Resuming an older session uploads that whole session. |
| **Sent for recall** | Each prompt, and the host and path of the project's Git `origin` URL. |
| **Removed first** | The plugin's own sign-in credentials, and values that look like OAuth tokens. **Other secrets, such as API keys or passwords in tool output, are not removed.** |
| **Where it goes** | Your chosen graph in Loom (`api.neuradex.ai`). Records waiting to upload, past prompts and your sign-in stay in `~/.loom/agent-memory/`. |

To limit it:

- **Keep a project out of a team graph:** put `graph: ""` in its `.loom.yml`. A launcher such as Orca can override this for its workspaces, so check the graph in use.
- **Turn it off for one project** (Claude Code): run `claude plugin disable loom-memory@loom-plugins --scope local` there, then start a new session.
- **Turn it off everywhere:** quit your agents and set `"capture": false` in `~/.loom/agent-memory/config.json`. Add `"recall": false` to stop sending prompts for recall. This file also holds your credentials, so don't share it. If you use other data folders through `LOOM_MEMORY_HOME`, change the file in each. If you turn capture back on, sessions that were already being recorded also upload what they wrote in the meantime. A session started while it was off is uploaded from its start if you resume it.

More detail is in [Privacy and sign-in](docs/PRIVACY.md).

## Update or remove

| | Update | Remove |
|---|---|---|
| **Claude Code** | `claude plugin marketplace update loom-plugins`<br>`claude plugin update loom-memory@loom-plugins` | `claude plugin uninstall loom-memory@loom-plugins` |
| **Codex** | `codex plugin marketplace upgrade loom-plugins` | `codex plugin remove loom-memory@loom-plugins` |

After updating Loom, Codex may require fresh approval even if the hook commands stayed the same. Exit Codex CLI and restart it with the same profile. In our tests with Codex CLI 0.177.4, no startup prompt appeared when all hooks were approved. If you see no prompt, check hook approval in the Loom panel or with `memory_status`. If prompted, choose **Review hooks**. Open each event with **Enter**, check the source (`loom-memory@loom-plugins`) and command, then press **t** only in the hook details to trust that hook. On the event list, **t** can trust all hooks. Start a new conversation after approving Loom.

The remove command leaves a [manual Codex setup](docs/HOSTS.md#codex-without-the-marketplace) in place, and it keeps recording. Grok follows Claude Code. See the [changelog](CHANGELOG.md) for what changed.

Removing the plugin doesn't delete memories already in Loom or the files in `~/.loom/agent-memory/`.

## Troubleshooting

| Problem | What to do |
|---|---|
| Nothing appears at session start | Check `node --version`, restart Codex CLI with the same profile, review any pending Loom hooks at startup, then ask the agent for its Loom memory status. |
| The login page refuses the link | Paste the link into the address bar yourself. Links expire, so ask for a new one if it is old. |
| Claude Code says the `loom` server needs authentication | Capture and recall work without it. It is a separate, optional connection for direct search, and you can authenticate it in `/mcp`. |
| `Loom recall timed out` | That prompt got no memories. Recording is not affected. |
| The queue keeps growing | Records are kept and retried. Look at `delivery` in the status. `HTTP 403` can mean you aren't a member of the graph in `.loom.yml`. |
| Capture is paused by `.loom.yml` | The file can't be read or its `graph` is invalid. Fix it and start a new session. |
| You want another Loom account | An installation stays with its first account. Set `LOOM_MEMORY_HOME` to another folder for a separate one. |

Still stuck? Ask the agent to report a Loom bug. It shows you the report before sending it, and attaches the session only if you ask.

## Development

```sh
npm ci
npm run check
```

The source is in `plugins/loom-memory/src/`. After changing it, run `npm run build` and commit the rebuilt `dist/`, because users install the committed bundle. Tests need no account or network service. To try a checkout, run `claude --plugin-dir /absolute/path/to/loom-plugins/plugins/loom-memory`.

## More

[Changelog](CHANGELOG.md) · [Agent setup and compatibility](docs/HOSTS.md) · [Privacy and sign-in](docs/PRIVACY.md) · [How it works](docs/INTERNALS.md) · Test records: [sign-in](docs/AUTH_TEST.md), [installation](docs/INSTALL_TEST.md), [live sessions](docs/LOCAL_TEST.md)
