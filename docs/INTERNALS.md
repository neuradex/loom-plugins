# How the Loom Memory plugin works

For people who maintain or debug the plugin. User documentation is in the [README](../README.md); data handling and sign-in are in [PRIVACY.md](PRIVACY.md); differences between agents are in [HOSTS.md](HOSTS.md).

All paths below are inside `plugins/loom-memory/`.

## Parts

- **Hooks** (`hooks/hooks.json`) run `dist/cli.js hook` for each event of the agent. They record new transcript lines and look up memories.
- **The local MCP server** (`dist/cli.js mcp`) provides the tools. Its worker uploads waiting records, collects transcripts and confirms segments in the background. The worker stops after a few minutes once nothing is left to send and no hook has run; a waiting capture, a hook, or the next tool call starts it again.
- **The remote `loom` MCP server** is Loom's own. The agent connects to it with a separate login. It works without the plugin, and the plugin works without it.
- **The data folder** (`~/.loom/agent-memory/`, or `LOOM_MEMORY_HOME`) is shared by every agent on the machine. Each account and graph has its own SQLite database there.

`dist/cli.js` is a committed bundle with its dependencies included, so installed plugins need only Node.js.

## Command line

`node dist/cli.js <command>`:

| Command | Use |
|---|---|
| `status` | Prints sign-in, graph, queue, delivery and recall state as JSON |
| `flush` | Uploads one batch without waiting for it to fill, and prints the status. A retry delay after a failed upload still applies. |
| `login` | Prints a login link, and a direct link for a browser on another machine |
| `login --callback '<address>'` | Finishes a sign-in made through the direct link |
| `configure` | Reads a configuration with a static token from stdin. For old installations and tests only. |
| `hook`, `mcp` | Started by the agent |

An empty queue means Loom has accepted the records. It does not prove that they have been processed into memories yet.

## Capture

1. A hook reports the session's transcript file. The plugin reads complete JSONL lines from the position it saved last.
2. Credentials are removed, and the line is added to the queue. The new position and the queued records are saved in one transaction, so a crash can repeat a line but not skip one.
3. If there is no readable transcript, the hook's own data is stored as a separate observation.

Details:

- The same file reached through another path, such as a symlink, keeps its saved position. A file that was truncated and rewritten is read from the start.
- A record's id is a hash of the line as read, so reading a line again does not store it twice.
- Large records are split into parts and can be rebuilt from their metadata. A single line over 16 MiB, invalid JSON or a full queue stops that transcript at its position and is reported in the status. Nothing is dropped.
- Records are grouped into segments. A segment closes after 60 seconds without activity, at the end of a session, or at the end of a turn once it is 5 minutes old. It stays open while its transcript has a reading error. When all its records are uploaded, the plugin asks Loom to process it. The queue is indexed by segment, so this check does not read the whole queue; the database adds the index when it is opened.

## Delivery

- By default a batch holds up to 100 records or 512 KiB, and small batches wait up to 10 seconds. One process uploads for each graph, however many sessions are open.
- A record leaves the queue only after Loom confirms its key. Loom ignores repeated keys, so retrying is safe.
- Temporary failures are retried with growing, randomized delays, and `Retry-After` is respected. Rejected requests (`400`, `401`, `403`, `404`, `413`, `422`) are retried after 5 minutes or more. A rejected batch is not discarded, and later records for that graph wait behind it.
- The queue is limited to 1 GiB per graph. When it is full, capture stops at its saved position, so don't delete transcripts until it recovers.

`config.json` accepts `capture`, `recall`, `batchEvents`, `batchBytes`, `flushMs`, `maxQueueBytes`, `segmentIdleMs` and `segmentMaxMs`. Limits and defaults are in `src/agent/config.ts`.

## Recall and usage reports

- On each prompt, the plugin asks Loom for related memories, with a 6-second limit. It shows each one as a card of one line: reference, kind, date, title and a snippet of up to 300 characters. All cards together take at most 8,000 characters. The agent opens the full text with `memory_read`.
- Tool calls, tool results and other machine records are not shown as cards.
- If the lookup fails, the agent always gets one line naming the kind of failure, so that it doesn't conclude that nothing is stored. The person sees a message for a timeout. Other failures are shown only with `notifications.recall_errors: true`.
- Each lookup has a **receipt**. Tools use it to stay on the session's graph, and `report_memory_use` uses it to say which offered memories were used.
- Reports are sent only after the turn ends. An empty report means that none were used; a missing one stays unknown. If it is unclear whether a report arrived, it is not sent again, because Loom would count it twice.

`list_sessions` finds stored sessions by name or overlapping period, newest first. Use `memory_search` for a subject within a period and `memory_read` for the full evidence. See [session search verification](SESSION_SEARCH.md).

`read_session` reads a conversation or meeting in order. Use an utterance (`ep:`) or session id and continue with `next_cursor`. Topic (`tp:`) and knowledge (`kn:`) refs list readable source sessions only. Choose a `first_ref` or `session_id` before paging. Knowledge reads may include `evidence_refs` and `evidence_more` when more utterances exist. Lines from other members that you can't read are only counted, unless `include_withheld` is set.

## Choosing the graph

A session gets its graph at its first hook and keeps it when it changes folder or restarts. The first rule that applies decides:

1. `LOOM_MEMORY_GRAPH`, when the session's real path is inside `LOOM_MEMORY_GRAPH_ROOT`.
2. `LOOM_MEMORY_GRAPH` without a root, only where no `.loom.yml` sets a graph or keeps the folder personal with an empty `graph`.
3. The nearest `.loom.yml`, from the project folder upwards. An empty or missing `graph` means personal.
4. The account's default, normally personal.

When in doubt, the plugin chooses privacy:

- The variable is ignored outside its root and where a path can't be resolved, because subagents and shells inherit it. Where it applies but isn't a valid slug, capture pauses.
- While the variable is set, a symlink out of a project with a personal `.loom.yml` stays personal.
- An unreadable `.loom.yml` or an invalid `graph` pauses new sessions instead of choosing another graph. Invalid `notifications` only fall back to the defaults.
- A tool call with only a folder and no receipt never opens a graph chosen by the variable. It uses personal memory, and the status shows `graph_source: receiptless`.
- If sessions in a folder used several graphs, tools ask for a receipt instead of guessing.

The rule is modelled and checked in Lean; see [`verification/`](../plugins/loom-memory/verification/README.md).

**Switching.** `switch_graph` checks access, reads the transcript up to the present, closes the old position and starts the new graph from there. Waiting records and receipts stay with the old graph. An interrupted switch is completed before capture continues. Other running sessions keep their graph. Organization names are turned into a slug before they are written to `.loom.yml`, so Loom CLI can read the file.

**Settings file.** Without any `.loom.yml`, `notifications` can also come from `settings.yaml` in the data folder. This exists for compatibility with version 0.2.2.

## Working board

The agent can note a question with `inquiry_open` while it looks for an answer, and close it with `inquiry_close`. `inquiry_list` and `/loom-memory:board` show the board.

- Open questions are shown again with each prompt, in at most 1,200 characters. The board never blocks or extends a turn.
- When nothing is open and the session has worked with files, one line suggests opening a question. This needs the `PreToolUse` hook, which the manual Codex setup doesn't register.
- The tools need the receipt of the running turn, so they don't work on a turn without one.
- The board is one local file per session. It keeps open questions and the last 100 closed ones, and is not uploaded. The tool calls are still part of the recorded transcript.

## Bug reports

1. `prepare_bug_report` creates a local draft with the text, diagnostics and, if asked, the transcript of that one session (at most the latest 1.5 MiB).
2. The person reviews the preview.
3. `submit_bug_report` sends exactly that draft. Any change needs a new draft.

If it is unclear whether a report arrived, the draft is not sent again. The draft can be retried only if Loom answered `400`, `401`, `403`, `413` or `429`. Reports go to Loom support and not into your memories.

## Processes, limits and locks

| Limit | Value |
|---|---|
| Agent's limit for a hook | 12 s (3 s at session end) |
| Hook waiting for the capture lock | 2 s (1 s at session end) |
| Sign-in part of a hook | Ends about 9 s after the hook started |
| One tool call in the worker | 25 s |
| One tool call in the supervisor | 30 s |
| Worker health check | Every 10 s, 15 s limit |
| One collection pass | 60 s, then the worker ends itself |
| Capture lock held by a live process | 120 s, then it is taken over |

- The MCP server is a small supervisor that keeps the agent's connection and runs the work in a separate worker. If the worker hangs or dies, the supervisor waits for it to exit and starts another. A worker stopped because the chat was idle stays stopped until a tool call, a waiting capture, or a hook needs it, and that stop sends any records still waiting. Requests with an unknown result are never repeated.
- The capture lock covers local work only. Network requests run without it, so a slow server can't block other sessions.
- The lock directory appears only after its owner PID is written, so a crash cannot leave it unpublished.
- A lock can be released only by the process that took it.
- Credentials are renewed under a separate lock shared by all processes.
- Error messages of a failed save say whether it may have reached Loom.

## Sign-in server

`src/agent/login.ts` starts with a full description and threat model. The main rules:

- It registers itself with Loom as a public OAuth client and uses the authorization code flow with PKCE. State and verifiers stay in its memory.
- Only a page opened by the person (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Site: none`) is sent on to Loom.
- At most 32 sign-ins can be open. More are refused, so an open one is never dropped.
- The first sign-in to be saved wins. Later ones see an "already connected" page.
- Codes go only to the Loom address from the environment, the existing sign-in or the default, never to one read from a file or a response.

## Server support

The hosted Loom service supports all of this. Older servers may lack team graphs, `list_sessions`, `read_session` or bug reports from a signed-in plugin. They ignore labels they don't know.

## Releasing a change

- `npm run check` runs the type check, tests, build, manifest validation and a smoke test of the bundle. CI also checks that the committed bundle is current, on Node.js 22 and 24.
- A published change needs a higher version in both plugin manifests and the Claude marketplace file. `npm run validate` checks that they agree. The code reads its version from `plugins/loom-memory/.claude-plugin/plugin.json` when it is built (`src/agent/version.ts`); a test fails if a version is written anywhere else in the source, and the smoke test fails if the bundle reports a different version than the manifest.
- Add the user-facing notes to [CHANGELOG.md](../CHANGELOG.md).
