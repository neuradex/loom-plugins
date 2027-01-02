# Changelog

What changed for users of the `loom-memory` plugin, newest first. To update, see the [README](README.md#update-or-remove).

Dates are when the version reached `main`. Versions up to 0.3.1 also have [GitHub releases](https://github.com/neuradex/loom-plugins/releases). A change that was merged without a new version number is listed under the next version.

## 0.7.2 (2027-01-02)

- Fewer prompts go without their memories when DNS is slow. Automatic recall first tries the address of a connection the plugin verified within the last 24 hours. Setups with an HTTP proxy work as before.

## 0.7.1 (2026-12-27)

- Codex explains how to approve skipped Loom hooks. After you approve them and start a new chat, Loom tells Codex to ignore the old warning, including when your Codex home or plugins folder is a symbolic link.
- `list_sessions` now lists only meetings and conversations. Documents no longer appear when you ask for all sessions.

## 0.7.0 (2026-12-24)

- Find stored meetings and past conversations by date, title, topic or attendee, then read a session in order.
- Narrow a memory search to a period and see when each match was recorded. Dates default to your computer's time zone.
- `memory_search` tells you when search by meaning covered only some result types or was unavailable, and suggests trying again.
- Pass a knowledge ID such as `kn:123` to `read_session` to list its source conversations.
- For a topic ID such as `tp:123`, `read_session` now lists source sessions without opening the first one.

## 0.6.2 (2026-12-21)

- After a chat has nothing left to upload and no hook activity for a few minutes, its background worker stops. A tool call, a waiting capture, or a hook starts it again. A worker that dies or stops responding is replaced.
- If the worker is killed while it is taking the capture lock, the replacement can upload at once instead of waiting out the unpublished-lock grace.
- Recall sends only the host and path of the project's Git remote, such as `github.com/acme/app`. Before, a token in the URL's query, or after an uppercase `HTTPS://`, was sent with it.
- Bug reports and the MCP server state the plugin's real version. 0.6.0 and 0.6.1 reported 0.5.0.

## 0.6.1 (2026-12-15)

- Uploading stays fast when many records are waiting: the local queue is now indexed by segment. Existing queues get the index on update; no queued records change.

## 0.6.0 (2026-12-14)

- A launcher such as Orca can choose the graph for a workspace with `LOOM_MEMORY_GRAPH` and `LOOM_MEMORY_GRAPH_ROOT`. Without these variables, nothing changes.
- The status now says what chose the graph.
- Recall now works in Grok: memories arrive with the first tool the agent runs. Grok conversations are recorded as conversations, with tool results.
- When recall fails, the agent is told why, and you see a message if it timed out.

## 0.5.0 (2026-12-14)

- New working board: the agent can note the questions it is investigating and is reminded of open ones with each prompt. See it with `/loom-memory:board`. The board stays on your machine.
- Recalled memories and `read_session` show who was speaking when Loom knows the name.
- Launchers can declare which agent a session belongs to with `LOOM_HARNESS` and `LOOM_AGENT_*` variables.
- Clearer errors when Loom is slow or unreachable, including whether a save may have gone through.
- The status works in folders whose sessions used several graphs.
- Credentials split over several lines are also removed from records.

## 0.4.6 (2026-12-13)

- Sign in by opening one link shown at session start. Capture and recall start without `/mcp` steps or a restart.
- `cli.js login` supports a browser on another machine.
- Login links and sign-in addresses are removed from records.

## 0.4.5 (2026-12-12)

- The plugin's own credentials, and values that look like OAuth tokens, are removed from records, recall queries and bug reports before they are stored or sent. Records still waiting from earlier versions are cleaned before upload.

## 0.4.4 (2026-12-12)

- `read_session` still lists a topic's sessions when one of them can't be read, and its errors are clearer.

## 0.4.3 (2026-12-12)

- New `read_session` tool: the agent can read a meeting or past conversation in order.
- `memory_search` can be limited to knowledge, topics or single utterances.

## 0.4.2 (2026-12-03)

- Switch to your organization's team graph by the organization's name. Every member can use it; no owner has to create it.
- If you aren't allowed to create a graph, the message points you to the team graph.

## 0.4.1 (2026-11-26)

- A transcript reached through two paths is recorded once. Duplicates that were already uploaded are not removed.
- Sessions that run in Orca are labelled as terminal, chat, worker or bot.

## 0.4.0 (2026-10-08)

- Ask the agent to report a bug to Loom support. You see a preview first, and the session is attached only if you ask.

## 0.3.4 (2026-10-08)

- A status line at session start shows the graph, uploads and recall. Hide it with `notifications.session_start: false`.
- New commands: `/loom-memory:graph`, `/loom-memory:switch` and `/loom-memory:create`.

## 0.3.3 (2026-10-07)

- Recall shows every matching memory as a short card, instead of a few long ones cut off at the limit.
- Recall waits up to 6 seconds instead of 4, so fewer prompts go without memories.

## 0.3.2 (2026-10-05)

- A stuck process no longer blocks recording in all other sessions. Restart sessions that still run an older version.

## 0.3.1 (2026-10-01)

- The plugin recovers by itself when its background process hangs. Waiting records are kept. Restart open sessions after updating.

## 0.3.0 (2026-09-17)

- List, create and switch graphs from the agent. Waiting records stay with the graph they were recorded for.

## 0.2.3 (2026-09-17)

- The plugin reads the same `.loom.yml` as Loom CLI, for the graph and notifications.

## 0.2.2 (2026-09-17)

- Recall failures are quiet by default. Turn the warnings on with `notifications.recall_errors: true`.

## 0.2.1 (2026-09-17)

- Fixed the plugin not starting in Codex when installed from the marketplace. Codex users on 0.2.0 need this update.

## 0.2.0 (2026-09-17)

- Sign in with a browser instead of copying an API key.

## 0.1.0 (2026-09-17)

- First public version, with marketplaces for Claude Code and Codex.
