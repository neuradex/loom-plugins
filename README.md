# Loom Plugins

Automatic experience capture and memory recall for Claude Code, Codex and Grok. The client keeps the session records the host exposes, batches them durably to Loom, and brings relevant memories into later prompts. It does not ask the model to choose which experiences are worth storing.

This repository contains the client source, ready-to-run bundles, and both hosts' marketplace catalogs. The Memory API and graph-processing services run separately.

## Requirements and login

- Node.js **22.13 or later** on the machine running your coding agent.
- A Loom account and a host that supports local MCP processes and hooks. A browser to open the login link in (MCP OAuth in the host is optional since 0.4.6).
- Server support for `connect_collector` and `capture_record` episodes. The matching server change is [nd-cloud #540](https://github.com/neuradex/nd-cloud/pull/540); deploy it before activating this release.

The bundle is committed: installation does not require npm or a compiler.

Version 0.4.0 adds local MCP bug-report previews and submission to the Loom support inbox.

Version 0.4.1 labels sessions that run inside Orca (`orca-worker`, `orca-bot`, `orca-chat`
or `orca-terminal`, from the hook's environment and working directory) on every captured
episode and on session-end, so the Memory API can treat long-lived bot sessions apart from
dispatched work ([nd-cloud #588](https://github.com/neuradex/nd-cloud/pull/588); older
servers ignore the label). It also stops capturing one transcript twice. Orca's profile
homes reach `~/.claude/projects` through a symlink, so a session that moved profile reported
a new transcript path; 0.4.0 registered it as a second source, read the file again from the
start and kept polling both, uploading every line twice. A path that names the same file
(device and inode) now reuses the session's source and cursor, and an existing duplicate
pair is collapsed on the next upload, keeping the further valid cursor so no line is read a
second time. Records that both sources had already queued still upload, and lines that 0.4.0
already uploaded twice stay on the server until it removes them.

Version 0.4.2 lets an organization member move a session to the organization's team
graph by name. `switch_graph` and `/loom-memory:switch` accept the organization's name or
`org:<name>` as well as a slug, and `.loom.yml` still receives the plain slug, so its format
and loom-cli's reading of it are unchanged. `list_graphs` shows the team graph as
"<organization> (team)". When a member asks to create a graph, the server's refusal now
reaches the session with its pointer to the team graph, instead of a generic "owners only".
Switching by name needs the team graphs from
[nd-cloud #596](https://github.com/neuradex/nd-cloud/pull/596); an older server lists none,
so only switching by slug works there. Committing `graph: <team slug>` in `.loom.yml` applies
to everyone who opens the repository: sessions of people outside that organization get 403 on
capture, and their records stay queued and retried rather than falling back to their personal
graph.

Version 0.4.3 adds `read_session` to the local MCP server, so an agent can read a meeting
or a past conversation in order instead of one utterance at a time. It takes an `ep:` ref
from search (reading from that utterance onward), a `session_id` such as `meeting:<uuid>`, or
a `tp:` topic, which resolves to the sessions the topic was built from and reads the first of
them from where the topic starts. Pages are oldest first and continue with `next_cursor`. Lines
are rendered the way the remote `loom` server's `read_session` renders them
(`[10:01:22 ep:950287 +2] Alice [participant]: text`), merging consecutive lines of one speaker;
lines by other members that the reader cannot see appear only as a count unless
`include_withheld` is set. `memory_search` accepts `types` and its description says that a
spoken phrase or `types: ["episode"]` finds utterances, since topic-like queries let topics
outrank them; episode results point the agent to `read_session`. Requires the
`/retrieve/session` and `/retrieve/topic-sources` endpoints from
[nd-cloud #608](https://github.com/neuradex/nd-cloud/pull/608); an older server answers 404.

Version 0.4.4 tidies `read_session`'s failure paths. When a `tp:` read lists the topic's
sessions but the first session cannot be read (a `read_timeout`, or `ref_not_in_session`), the
topic and its session list still come back, with the error beside them, so the agent can retry
or pick another session. Against a server without the session endpoints the tool now says the
server is too old for `read_session` instead of reporting a raw `non_json_response`. A refusal
that tells the agent to read an utterance "with fetch" (the remote server's tool) now names
`memory_read`, an empty session (`total` 0, as an unknown `session_id` reads) carries a note
to check the id, and the `memory_search` hint no longer promises a `session_id` the search API
does not return.

Version 0.4.5 scrubs the plugin's own credentials from captured records before they are
queued. An agent that printed `~/.loom/agent-memory/config.json` into a tool result put its
refresh token into the outbox, inside escaped JSON where server-side redaction did not find
it. Every transcript line and hook observation is now scrubbed before it is split and queued:
the current access and refresh token (from the process and from `config.json`, so a rotation
by another process is seen within a second) and up to 16 credentials retired by a refresh or
re-enrollment in the last 7 days (plus, since 0.4.6, the browser login's retired link and
CLI secrets of the last 7 days, kept by age rather than count and apart from credentials so
they never push one out) are replaced with `[REDACTED]`, raw, JSON-escaped,
URL-encoded or base64-encoded. Retired values are kept in `retired-credentials.json` (mode
0600) beside `config.json`, whose strict format older versions sharing the home still read. A
generic pass also redacts OAuth-shaped values of unknown credentials at any depth of JSON
escaping: `refreshToken`, `accessToken`, `access_token`, `refresh_token`, `client_secret`
fields, `refresh_token=` form or environment assignments, and `Authorization: Bearer`. It takes
only a credential-shaped value (no spaces, brackets, commas or `$`, at least 8 characters in a
quoted field and 16 in an assignment that also looks generated), so code such as
`f(refresh_token=tok)` and placeholders such as `"refresh_token": "string"` are captured
unchanged, and every pattern matches in linear time. Rows already queued by an earlier version
are scrubbed when they reach the head of the upload queue, with the parts of a split record
scrubbed together, and the stored copy is replaced; rows further back keep their old bodies on
disk until then. Bug-report previews use the same redactor, and a credential pasted into a
prompt no longer reaches the recall query or the local receipt. Record ids still hash the line
as read, so re-reading a line does not upload it twice.

Version 0.5.0 adds a local working board after Loom CLI's: `inquiry_open` / `inquiry_close`
let the model register the questions it hunts down while coding and close them with what it
found, and open ones come back with the next prompt until they are closed. The board stays on
this machine (one file per session under the data home) and is not sent to the graph as such; its
tool calls are part of the captured transcript like everything else in the session. Its hooks
never block or extend a turn.

Version 0.4.6 signs the plugin in with one link. Until now a person whose capture was off
(`authentication_required`) had to open `/mcp`, pick `plugin:loom-memory:loom`, authenticate it,
and then ask the agent to relay `connect_collector` into `complete_connection`; pressing
Reconnect on the local `loom-memory` server instead did nothing for login. Now, when the plugin
is not signed in, the session-start hook shows one line, `Loom memory is off until you sign in:
http://127.0.0.1:<port>/login/<secret>`, and the same link is in `memory_status` (`login_url`),
`/loom-memory:graph` and every tool refusal. Opening it and signing in is all it takes: capture
and recall start by themselves in the running session.

Claude Code shows a SessionStart hook's `systemMessage` under its banner (`SessionStart:startup
says: …`) and a UserPromptSubmit one above the reply. The hook waits for the login listener
it starts until its sign-in deadline (below) less 3 seconds, about 6 seconds when nothing else
ran first; `memory_status` waits up to 8, and `login` up to 10. A first start can be slow (a
cold Node start of the bundle, macOS scanning a new process, a fresh home), so the hook keeps
waiting while the process it spawned is still alive. Before, it gave up after 2 seconds if `login.json` was not written yet, and the
session then started with no link line at all, only the host's "MCP server needs authentication"
notice. If the link still is not ready at session start, or it changed since, the first prompt
shows it. Each link is shown once per session (`login-notice/` keeps one empty marker per
session and link, named by a digest, never the link; it is created exclusively, so of several
concurrent hooks of one session, SessionStart or prompts, only one shows the line). The
sign-in part of a hook keeps to a deadline 9 seconds after the hook process started, within the
hooks' 12. The listener wait and the auth-lock wait are cut
to fit, and if the lock is busy the request is left to `memory_status`.

That host notice is about the remote `loom` server, which Claude Code connects to by itself
with its own MCP login. It may keep saying the server needs authentication after the plugin is
signed in: the plugin login alone is enough for capture and recall, and the remote server only
adds its own tools (search, fetch, remember) once authenticated in `/mcp`. The login line says
so.

The plugin runs the OAuth itself, as a public client of Loom's existing authorization server
(Dynamic Client Registration, authorization code with S256 PKCE, `resource` set to the MCP
endpoint). A small detached listener on `127.0.0.1` serves every session on the machine. Its
login link carries a random secret that only the owner's 0600 `login.json` holds, so another
local user who finds the port cannot start a sign-in. The link itself is shown to the person and
to the model (session start, `memory_status`, refusals), and is safe to be read: only a top-level
browser navigation the person started (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Site: none`, as a
browser sends when a link is opened from the agent or a terminal, or typed) is redirected to
Loom. Any other client, a model's fetch tool included, gets a page saying to open the link in a
browser, never an authorization URL or a state; a visit another site started is refused. Each
redirect starts its own flow whose state and PKCE verifier exist only in the listener's memory,
and the code comes back to its `/callback`. When 32 sign-ins are open new ones are refused rather
than pushing an open one out, and no flow is started that could not finish before the listener's
total lifetime ends; a fresh listener is handed out instead. Callbacks are answered one at a time,
and a working credential is never replaced: the first enrollment to save wins (browser link or
`/mcp`, same account or not), and a later one gets an "already connected" page. After a sign-in
(here or through `/mcp`) the listener starts no new flow but stays until the tabs already open on
a flow are answered or expire, so a slow tab gets that page instead of a closed port. A callback
that arrives after `/mcp` saved is not exchanged; only a `/mcp` save that lands while a browser
code is already at Loom's token endpoint lets that code be spent, and its tokens are then
discarded unsaved. The listener
answers only requests addressed to its own origin, sends the code only to the trusted enrollment
URL (the environment, the existing enrollment or the default; never a file it reads),
re-registers instead of using a stored registration whose redirect is not exactly its own, and
runs for 30 minutes after the link was last handed out, two hours at most. `login.json` (pid,
port, a random id, the link secret, a second secret for `cli.js login`'s direct link, expiry)
names it; readers validate it and ask the listener for that id before trusting it. The credential
gets the same account check as `complete_connection` and is saved where capture reads it. An
installation enrolled to one account is never moved to another. A legacy static token without an
account (`configure`) may be replaced by signing in with `node <plugin>/dist/cli.js login`; its
old queue stays on disk under its own key but is no longer uploaded, so run `flush` first. No
server change is needed, and the `/mcp` + `connect_collector` + `complete_connection` path keeps
working.

When the browser runs on another machine than the agent (SSH, a container, a remote dev
host), forward the port first (`ssh -L <port>:127.0.0.1:<port> <host>`) and open the same link
there. Without forwarding, `node <plugin>/dist/cli.js login` on the agent's host prints a
one-time direct link for the other browser. After signing in, that browser fails to load
`http://127.0.0.1:<port>/callback?…`; within 2 minutes (the lifetime of Loom's authorization
code) pass that address to `cli.js login --callback '<address>'`, or paste it to the agent for
`complete_connection`'s `callback_url`. Only this listener's own callback address, exactly as
Loom sent it, is accepted (also the address of a listener the current one took over from while it
finishes its flows; `login` prints the port to expect), and its code is useless without the
verifier in the listener's memory. A callback is accepted for Loom's 10-minute request lifetime
plus the code's own 2 minutes, so a sign-in finished at the last moment still completes. Once
credentials are saved, `complete_connection` reports success even if starting local capture
fails afterwards (that is logged and retried), and a callback sent again after connecting says
Loom is already connected. Commands shown to the person single-quote the install path for the
shell.
Captured records have the query of such addresses and of direct links, the login link's secret
and both `login.json` secrets replaced with `[REDACTED]` before they are queued, whether written
with `localhost`, percent-encoded, JSON-escaped (`\/`) or with JSON unicode escapes (`\u002f`);
a listener's secrets stay on the retired list after `login.json` stops naming it (or, while
that list cannot be written, in `login.json` itself). Loom's
authorization server offers no device-code grant for connector tokens, so there is no
device-code fallback.

What the browser login protects, and what it does not. It protects against other local users
(they cannot read the owner's 0600 `login.json`, so they cannot start a sign-in on the port),
against web pages in the person's browser (Host check against DNS rebinding, refusal of visits
another site started, no CORS, so a page can neither read a flow's state nor start one), and
against a model or tool that only reads the link (it gets no state, so it cannot pin the sign-in
to an account of its choosing). It does not protect against processes running as the same OS
user: such a process can send the headers a browser sends, read `cliKey` from `login.json` or run
`cli.js login`, and so start a sign-in of its own. That is deliberate. The same process can read
`config.json` and use the saved credentials directly, so the login flow gives it nothing it
lacks; like every credential file in the plugin's home, the login trusts the user's own
processes.

The plugin keeps the host MCP connection in a supervisor and runs capture/tools
in a replaceable worker. Requests have a 30-second response deadline; an independent
status probe detects idle stalls, and a 60-second collection watchdog ends a stuck
lock owner. Replacement waits for the old worker to exit before recovering its lock.
Queued records and receipts stay on disk. An interrupted write is never automatically
replayed: check whether it completed before retrying. Recovery tests pause a real
worker while it owns the capture lock and verify that the same host connection
recovers and delivers the retained record. Updates require reloading the installed
plugin once; these protections cannot be retrofitted into an already-running 0.3.0 process.

Version 0.3.2 closes two ways the shared capture lock could stall every session.
A live owner is now evicted after 120 seconds: a healthy owner only does local file
and SQLite work, and a 0.3.1+ worker ends itself after 60 seconds, so an older lock
belongs to a wedged process or to a pre-watchdog 0.3.0 process. One such process held
the lock idle for 12 hours while every hook of newer sessions waited its full
12-second budget and was then killed by the host at its own 12-second timeout. Hooks
now wait at most 3 seconds (1 second for SessionEnd) and answer with a busy notice
instead, and prompt recall, a network round trip, runs after the lock is released. An
evicted owner that wakes later cannot remove its replacement's lock. Processes still
running 0.3.0 or 0.3.1 gain none of this until the installed plugin is reloaded.

Version 0.3.3 changes what the prompt hook injects. The server's candidate lines are
full renders: a topic carries its tag list and embedded messages, and an episode carries
the whole captured transcript record as JSON (1.7–17 KB each in production). Under the
hook's block budget only three or four of the 16–17 ranked lines fit, and on a ten-question
probe the answer was the eleventh line as often as the first. The hook now renders every
candidate as a one-line card (ref, kind, date, title and a 300-character snippet of the
spoken text; machine records such as hook observations and tool results are left out) so
all ranked candidates fit in 8,000 characters, and the model reads the full text of the
ones it needs with memory_read. The recall deadline rises from 4 to 6 seconds, because the
production Memory API takes 2.5–3.8 seconds for a large personal graph and the slower third
of prompts received nothing; the hook's lock wait drops from 3 to 2 seconds so the total
stays inside the host's 12-second hook timeout.

Version 0.3.4 makes the plugin explain itself. The local MCP server's instructions now
describe the division between the remote `loom` server and this collector, that capture is
automatic, how recall cards and receipts work, and which tools manage graphs. When a
session starts, the hook tells the model the session's graph and capture state and shows
the person one line (`Loom → acme/frontend (.loom.yml) · last 24h: 3 sessions captured ·
last upload 2 min ago · queue 0 · recall ok (1 min ago)`); `notifications.session_start:
false` in `.loom.yml` or `settings.yaml` hides the line. Three slash commands cover what
people used to do in Loom CLI: `/loom-memory:graph`, `/loom-memory:switch <slug>` and
`/loom-memory:create`. No CLAUDE.md is needed for any of this; a project that should share
a team graph commits `.loom.yml` with `graph: org/slug`.

Install the plugin and start a session. Until the plugin is signed in, the session shows one line, `Loom memory is off until you sign in: <link>`; open the link, sign in to Loom, and capture and recall start by themselves. `memory_status` and `/loom-memory:graph` show the same link. Authenticating **Loom** in the host's MCP authentication UI and letting the assistant relay `connect_collector` into `complete_connection` still works too. There is no API-key copy, private JSON preparation, or `configure` command in the normal flow.

The remote MCP works on its own. The plugin adds a local helper for capture, prompt recall, receipts and delivery status. After login, the helper holds a renewable credential for the same Loom account: either from its own browser login, or encrypted to a key only the local installation can decrypt. The assistant does not receive readable tokens. Automatic capture starts in the personal graph after verification. A revoked or expired grant triggers reconnection while retaining queued experience.

Capture covers sessions connected to the installed hooks, including available messages and tool inputs/results. It does not crawl unrelated historical sessions. Credentials and the durable queue live under `~/.loom/agent-memory/`, outside the plugin cache. `LOOM_MEMORY_HOME` can override that location consistently for hooks and local MCP.

## Graphs

Every session captures to, and recalls from, one graph: your personal memory by default, or
a team graph pinned by the nearest `.loom.yml` above the project directory (`graph: org/slug`).
Commit that file and every teammate's plugin uses the same graph for that project.

- `/loom-memory:graph` shows the current graph, what pins it, and the graphs you can use.
- `/loom-memory:switch <slug>` (or `personal`) switches this session and writes `.loom.yml`.
  Experience already queued and receipts from earlier turns stay with the previous graph.
- `/loom-memory:create <organization> <slug>` creates a graph; it needs an owner role and does
  not switch by itself.

The same operations are MCP tools (`memory_status`, `list_graphs`, `switch_graph`,
`create_graph`), so Codex users ask for them in words.

## Claude Code

Run these commands inside Claude Code:

```text
/plugin marketplace add neuradex/loom-plugins
/plugin install loom-memory@loom-plugins
```

Review the requested plugin capabilities and start a new session. The package includes the remote Loom MCP, its local collector helper, and hooks. Authenticate Loom when prompted. Do not additionally register the same hooks by hand.

For a local checkout, the equivalent development entry point is:

```sh
claude --plugin-dir /absolute/path/to/loom-plugins/plugins/loom-memory
```

## Codex

Install from the marketplace commands below, authenticate Loom, and start a new thread. For hosts requiring explicit MCP and hook configuration, from your permanent checkout, generate configuration containing its actual absolute path:

```sh
node scripts/codex-config.mjs
```

Merge the output into your active Codex `config.toml`, preserving existing MCP servers and hook entries. Review/trust the hooks in Codex, then start a new thread. The generated configuration permits `report_memory_use` to stage the model's explicit feedback; other tools keep their usual approval policy. It does not modify your configuration itself. Keep the checkout at that path, or regenerate the configuration after moving it.

A Codex marketplace catalog is also included:

```sh
codex plugin marketplace add neuradex/loom-plugins
codex plugin add loom-memory@loom-plugins
```

**Compatibility:** Version 0.2.1 was verified through native marketplace installation in Codex 0.154.0: both MCP servers loaded, all eight hooks were enabled/trusted, and the existing browser login connected the collector to the production account without copying tokens. Version 0.2.0 used a Claude-only path variable that native Codex did not expand; upgrade to 0.2.1 or later. Start a new conversation to load the updated tools/hooks and check `memory_status`. Direct registration remains available for other hosts; choose one installation path to avoid duplicate hooks. See [the verification scope](docs/AUTH_TEST.md).

## Grok

Grok (verified with grok 2.0.21) loads Claude Code plugins that Claude has enabled: with
`loom-memory@loom-plugins` installed in Claude Code, every Grok session already runs this plugin's
`hooks/hooks.json` and both MCP servers from Claude's marketplace checkout
(`~/.claude/plugins/marketplaces/loom-plugins/plugins/loom-memory`); `grok inspect` lists it under
Plugins. Nothing else needs installing, and adding a hook file as well runs every hook twice.

Without Claude Code, or with the plugin turned off for Grok (`[plugins] disabled = ["loom-memory"]`
in `~/.grok/config.toml`), copy
[`plugins/loom-memory/grok-hooks.example.json`](plugins/loom-memory/grok-hooks.example.json) to
`~/.grok/hooks/loom-memory.json` and replace `/absolute/path/to/loom-memory` with a checkout of the
plugin. Grok does not read Codex's TOML. The MCP tools (`memory_read`, `report_memory_use`, …) are
then a separate `[mcp_servers]` entry; without them the model sees the cards but cannot read or
report them. Either way the hook process shares `~/.loom/agent-memory` (credentials, queue, graph
choice) with Claude Code and Codex on the same machine.

Grok differs from Claude Code in ways the client handles itself:

- **Recall arrives with the first tool that runs.** Grok discards an allowing `UserPromptSubmit`
  hook's output, so neither `additionalContext` nor `systemMessage` there reaches the model or the
  person (`SessionStart`'s context is dropped too). The hook still queries `/retrieve` when the
  prompt is submitted, holds the cards and receipt (and, on a timeout, the one-line notice), and
  hands them over as the `additionalContext` and `systemMessage` of the turn's first `PostToolUse`
  or `PostToolUseFailure`, which Grok delivers with that tool's result. `PreToolUse` only notes
  which turn owns the call (Grok drops a `PreToolUse` context when the call is rejected at approval
  or denied by a later hook), and a completion gets only its own turn's cards, never a newer
  prompt's. The call's owner is recorded with the capture, under the same lock as the prompts, and
  a replayed `PreToolUse` never moves it; a call made before any turn, after its turn ended, or
  stamped earlier than the current prompt belongs to no turn. Owners and stored results are kept
  per call until `SessionEnd`, not in a capped list. Turns follow Grok's `promptId` and one ledger per session,
  kept in the client's home store rather than per graph, so a `switch_graph` does not change which
  turn is current (per-graph state left by an earlier version is merged into it on first use; its
  millisecond prompt time counts as the end of that millisecond, and a turn with no usable time
  yields to any timestamped prompt, including one the earlier version filled in with its own clock
  because the prompt carried neither `promptId` nor a time, which is recognised when the turn id is
  the earlier version's digest of the prompt saved in its receipt or of a user message in the
  session's recorded Grok transcript (read in full, however large; typed rows such as summaries are
  not user messages, and a row counts only with a top-level `role: "user"`), even when that turn's recall failed and left no receipt; any
  other turn keeps the millisecond rule, and a tool call in that millisecond still belongs to it). A prompt becomes the current turn only when its `timestamp` (nanosecond precision)
  is strictly later than the current turn's; a prompt with the same timestamp, none or an unreadable
  one, and a replayed `promptId`, neither queries `/retrieve`, closes a receipt nor drops cards. An
  unstamped current turn is compared by the time it arrived. Only the delivery that started a turn
  queries `/retrieve`. The receipt is written before its cards are held, so cards are never handed
  over without an open receipt, and a turn that ends meanwhile leaves no receipt behind. A
  late `/retrieve` answer for a turn that is no longer current, or was cancelled, is discarded and
  leaves no open receipt on any graph. Grok's `Stop` does not end the turn (a peer hook can block
  it, and a continuation looks the same), so it neither drops the cards nor closes the receipt.
  `StopCancelled` and `StopFailure` end only the turn their `promptId` names, on whichever graph its
  receipt is: its cards are dropped and its receipt is closed (aborted for a cancel; a reported pick
  stays ready either way). A report that names no prompt changes nothing. Otherwise the receipt
  closes at the next prompt or `SessionEnd`, keeping a reported pick. The next prompt, even a blank
  one, also drops the previous turn's cards, so a turn that runs no tool gets no recall. Subagent
  events (`subagentType`) neither start recall, take the parent's cards, nor close its receipt.
  The working board follows the same turns: only a new turn opens it (its block rides with the held
  cards, or alone when recall is off), Grok's `Stop` leaves it open, and a named
  `StopCancelled`/`StopFailure` or `SessionEnd` ends it.
- **Transcripts.** Grok writes `agent-transcripts/<id>/<id>.jsonl` with `role` outside `message`
  and no `type`, `uuid` or `timestamp`, often several `tool_use` blocks in one line. The collector
  reads those lines as conversation. Tool results are not in that file, so `PostToolUse` and
  `PostToolUseFailure` are kept as hook observations, without Grok's duplicated camelCase keys,
  one row per tool call even when two hook registrations submit it, the transcript file
  appears between them or a graph switch falls between them, and even when the transcript has a
  malformed unread line, however many results came in between, and even when the writer stopped
  after queueing it and some of its parts were already sent. A row's tool metadata and record
  type are capped (calls, then id, name and hints are cut),
  so an oversized call id cannot make a queued row larger than one upload batch.
  `SessionStart` and `UserPromptSubmit` carry no transcript path; the prompt is read from the
  transcript at the next tool event or `Stop`, so it is not stored twice.
- **Latency.** Grok waits for each hook. A prompt waits for `/retrieve` (deadline 6 s), and every
  tool call waits for one local collector pass.

## Shared Loom CLI project settings

The plugin reads the same **`.loom.yml`** as Loom CLI, searching from the hook's project directory toward the filesystem root and using the nearest file:

```yaml
graph: acme/backend
notifications:
  recall_errors: false
```

`graph` selects the graph for automatic recall, experience capture and memory-use feedback. An empty or missing graph in that file selects personal memory. Server membership checks still authorize every request; a project file cannot change credentials or the API URL. With no project file, an explicitly configured collector graph remains the compatibility default (otherwise personal).

Each host session keeps its initial graph across directory changes, file edits and restarts. Start a new session to adopt a manual file edit, or use `switch_graph` to explicitly switch the running session. Sessions already captured before this update retain their original destination. Separate projects can use separate graphs concurrently; queued events and receipts remain isolated, and the uploader drains all registered graph queues.

Automatic recall failures are quiet by default, with two exceptions. The model always gets one line naming the failure's kind (`timeout`, `HTTP 503`, `authentication`, …; never a message or response body), so it does not read a missing card list as "nothing relevant". A timeout also shows the person one short line, because a slow `/retrieve` otherwise disappears without trace. `notifications.recall_errors: true` shows the hook warning for the other kinds too. Notification edits in the session's `.loom.yml` apply on the next prompt. The old 0.2.2 `~/.loom/agent-memory/settings.yaml` is only a compatibility fallback when no project file was found; new configuration belongs in `.loom.yml`. Loom CLI ignores the extra notification key and its `/graph` command preserves it.

Local MCP tools use the current turn's `receipt` to retain the same graph; this also works after a restart. Without a receipt, pass the absolute project `cwd`. If several session graphs exist for that directory, use a receipt rather than guessing. Remote-only MCP clients continue to use their explicit graph argument; they cannot read local project files.

`memory_status` lists graph queues; pass `receipt` or `cwd` to inspect a project's settings, recall diagnostics and graph. Private credentials remain in `config.json`. Capture/configuration problems retain their warnings. Invalid notification preferences fall back to quiet mode with `settingsError` in status. Unreadable YAML or an invalid graph prevents a new session from being bound, so capture does not silently move into another graph; repair the file and retry.

## Create and switch graphs

Ask the agent to list your graphs, create one, or switch this project:

- `list_graphs` lists accessible graphs.
- `list_graph_organizations` lists creation destinations and your role.
- `create_graph(organization_id, slug, name)` calls the **same** `POST /me/organizations/:id/graphs` API as Loom CLI. Organization ownership and `memory:write` are checked on the server. Creation does not silently switch other sessions.
- `switch_graph(graph, receipt)` verifies access, updates `.loom.yml` while preserving comments/settings, and switches capture for the current session. An empty `graph` selects personal memory. If recall was unavailable, supply the host `session_id` and absolute `cwd` instead of a receipt.

A switch catches up the original transcript, seals its old capture cursor, and starts the destination at that cursor. Old queued episodes, segments and usage receipts stay in their original graph; later records go to the destination. Returning to an earlier graph does not replay the intervening transcript. A durable transition journal resumes an interrupted switch before capture continues. Other running sessions keep their existing selection; new sessions use the updated file.

Remote-only MCP provides discovery and creation through the same server API. Project/session selection belongs to the local client: the server does not store a global active graph that would mix concurrent projects. After an ambiguous creation failure, check `list_graphs` before retrying.

## Check delivery and update

```sh
node plugins/loom-memory/dist/cli.js status
node plugins/loom-memory/dist/cli.js flush
```

`flush` handles one bounded batch; the running MCP server keeps draining. An empty backlog confirms delivery, while blocked sources and failed delivery state need attention. It does not by itself prove that downstream extraction or a future recall succeeded.

For Claude Code, refresh the marketplace and update the plugin through `/plugin`. For Codex direct registration, update this checkout with `git pull --ff-only` and restart the session. Published plugin changes bump the plugin version; Git tags can pin a release. Removing a plugin or its configuration does not delete your saved memories or local queue. OAuth refresh preserves the same account queue. Switching accounts requires a separate enrollment; existing queued experience is never assigned to the newly signed-in account.

## Behavior and evidence

- Default batches: 100 event parts / 512 KiB / 10 seconds, with durable cursors and retry backoff.
- Closed, acknowledged ingestion segments start the server's existing topic/extraction workflow.
- Prompt hooks offer memories; explicit usage reports feed back only after turn completion. Missing reports stay unknown.
- Raw exposed records are retained, including unfamiliar record types. Hidden reasoning, unexposed host events and external attachment bytes are not promised.

See [browser-login verification](docs/AUTH_TEST.md), [public installation verification](docs/INSTALL_TEST.md), [the detailed client contract](plugins/loom-memory/README.md) and [local live-test evidence](docs/LOCAL_TEST.md), including actual Claude/Codex sessions, vector retrieval, and a 20-user batch/replay test. Those tests do not establish production capacity or universal host compatibility.

## Development

```sh
npm ci
npm run check
```

Client source lives in `plugins/loom-memory/src/`; the bundled runtime and its third-party notices ship inside the plugin directory. After changing source or dependencies, run `npm run build` and commit the resulting bundle. CI checks tests, type safety, catalog/package consistency and bundle freshness on Node 22 and 24. No provider credentials or production service access are required for this repository's tests.

[Claude Code marketplace documentation](https://code.claude.com/docs/en/plugin-marketplaces) · [Codex plugin documentation](https://developers.openai.com/plugins/build/plugins)
