# Loom Memory for Claude Code and Codex

This plugin captures the complete JSONL records exposed by a connected local coding session, queues them durably, and sends batches to the existing Loom Memory API. It also recalls memories before user prompts and provides search, read, session-transcript (`read_session`), remember and explicit usage-report tools.

It does not choose which experiences are important. Conversation records, tool calls/results, failures, exposed reasoning records, compaction and unfamiliar host records are retained. Hidden model state and events that the host never exposes cannot be captured. A referenced image/file is captured as the host records it; an external asset's bytes are not fetched automatically.

The capture/extraction/recall/feedback loop has been exercised with real Claude Code and Codex sessions and a local service stack. Codex was verified through explicit MCP and hook configuration. Local vector search and a 20-client ingestion/replay test also passed. See [the local live-test evidence and its limits](../../docs/LOCAL_TEST.md).

## Build and configure

Node.js **22.13 or later** is required, including its built-in `node:sqlite` module. Node 22 may print an experimental SQLite warning to stderr. The bundle includes its JavaScript dependencies; installed clients do not need this repository's `node_modules`.

From the repository root:

```sh
npm ci
npm run build
```

Install the plugin and start a session. While the plugin is not signed in, the session-start hook shows `Loom memory is off until you sign in: http://127.0.0.1:<port>/login/<secret>`, and `memory_status` returns the same link as `login_url`. Open it, sign in, and the local collector is enrolled: the plugin runs Loom's OAuth itself (Dynamic Client Registration + PKCE) through a loopback listener whose per-visit state and verifier never leave its memory, so there is no `/mcp` step and no tool call to make. Authenticating the remote `loom` MCP in the host and relaying `connect_collector` into `complete_connection` still works. There is no separate token-copy or `configure` step. Local tools stay available while login is pending and adopt the completed enrollment without restarting. If the link was not ready at session start, the first prompt shows it. Claude Code may also say "1 MCP server needs authentication": that is the remote `loom` server, a separate optional connection authenticated in `/mcp`. The plugin login alone is enough for capture and recall.

On a remote or headless host, forward the listener's port (`ssh -L <port>:127.0.0.1:<port> <host>`) and open the same link in the other machine's browser. Without forwarding, `node dist/cli.js login` on this host prints a one-time direct link; after signing in, pass the address of the page that failed to load to `node dist/cli.js login --callback '<address>'`, or to `complete_connection` as `callback_url`, within 2 minutes. The command prints the port its sign-in returns to.

The login link protects against other local users (the link's secret is only in the owner's 0600 `login.json`), against web pages (a visit another site starts is refused; paste the link into the address bar instead) and against a model that reads the link (it never gets a flow's state). It does not protect against processes running as the same OS user: they could start a sign-in themselves, but they can already read the saved credentials, so they are trusted on purpose.

The remote MCP remains independently usable. The bundled local helper adds full capture, prompt recall and explicit feedback. The default graph is personal. To share memory with your team, switch to your organization's team graph — every member can read and write it, and no owner has to create anything first: `/loom-memory:switch <organization name>` for this session and project, or commit `graph: <team slug>` (shown by `/loom-memory:graph`) in the project's `.loom.yml` so everyone's sessions in that repository use it. Only members can write there; a non-member's session in that repository has its capture refused (403) and queued for retry.

A launcher can also choose the graph through the environment, which is how the Orca Loom plugin applies the graph picked for a workspace. `LOOM_MEMORY_GRAPH` holds a graph slug (empty for personal memory) and `LOOM_MEMORY_GRAPH_ROOT` the workspace's absolute path. A new session whose directory's real path (symlinks resolved) is inside the root's real path uses the variable's graph, even over a `.loom.yml`; a session anywhere else (a subagent, `claude -p` or a shell that moved to another project inherits the variables), or in a directory whose real path cannot be resolved, is routed by `.loom.yml` as before, except that a symlink out of a private project stays personal. Without `LOOM_MEMORY_GRAPH_ROOT`, the variable applies only where no `.loom.yml` on the directory's lexical or real ancestry pins the graph: the nearest file has a `graph` key, or any file above has `graph: ""` or cannot be read. A file with `graph: ""` therefore always keeps everything below it personal. Tool calls carry the turn's receipt, which keeps the session's own graph. A tool call with only a directory (no receipt) never opens a graph chosen by `LOOM_MEMORY_GRAPH`: where its answer would depend on the variable, on a session the variable routed, or on a path that does not resolve, it uses personal memory (`graph_source: receiptless`); otherwise it follows the sessions that started there or last ran a hook there. Where the variable applies, a value that is not a slug pauses capture instead of guessing. Without `LOOM_MEMORY_GRAPH`, nothing changes. `memory_status` reports what chose the graph in `graph_source` (`env`, `.loom.yml` or `default`) and `graph_source_detail`. Capture begins after the authenticated connection is verified; installation before login does not upload transcripts.

Credentials come from the plugin's own browser login (the code is exchanged with a PKCE verifier that never leaves this machine), or are delegated as JWE ciphertext to a temporary key held only on this machine. Either way they are verified through the public MCP and saved with mode 0600 under `~/.loom/agent-memory/`. `LOOM_MEMORY_HOME` overrides this path and must match for hooks and the local MCP. Configuration is never loaded from a project directory. Access tokens refresh automatically under a cross-process lock, while the queue identity remains endpoint + user + graph. A revoked grant asks the assistant to reconnect and retains the queue. Different accounts cannot reuse an existing enrollment.

`configure` remains only for legacy installations and isolated test fixtures; it is not the normal installation flow. Legacy queues retain their token-based identity and are not silently migrated into OAuth accounts.

Deploy the accompanying server change that classifies `capture_record` as stored audit material without a retrieval channel before enabling capture against production. Native message and tool episode behavior is unchanged.

## Load in Claude Code

Use the built plugin directory:

```sh
claude --plugin-dir /absolute/path/to/nd-cloud/plugins/loom-memory
```

Start a new session after installing. Authenticate Loom when the host requests it. This plugin bundles its MCP server and hooks. Do not also register a second copy of its hooks manually.

## Load in Codex

The verified path on Codex 0.154.0 is explicit MCP and hook configuration: merge [codex-config.example.toml](codex-config.example.toml) into your Codex configuration, replacing every placeholder path. Preserve existing hook entries when merging. Configure the same `LOOM_MEMORY_HOME` for the MCP server and hook commands if you override the default. Review and trust these hooks through Codex before starting a new session. The example permits the narrowly scoped `report_memory_use` tool to stage feedback without another approval; other tools retain their normal policy.

The public repository includes both marketplace catalogs. Follow the [repository installation instructions](../../README.md#codex) for GitHub registration or the verified direct configuration path. Package auto-loading remains a separate compatibility check from successful download and installation. A remote host must have the scripts and transcript records in its own execution environment.

## Collection and graph growth

1. A hook registers the current session's transcript path. The collector reads complete JSONL lines from its persisted byte offset. It does not crawl unrelated historical sessions.
2. Raw record content is preserved. Existing `message`, `tool_call`, `tool_result` and `thinking` shapes keep their server semantics. Tool metadata includes pairing ids and short rendering hints; full input/output remains in the raw content. Transport/audit records use `capture_record` and remain stored, without becoming conversational search candidates.
3. When a hook has no readable transcript, its full payload is retained as a hook observation. This is a distinct observation and can overlap with a later transcript record. No content-based heuristic deletes one of these records.
4. Subagent transcripts are followed when a hook exposes `agent_transcript_path`. Hosts that omit that path are not claimed as fully covered. Remote/hosted tools absent from both hooks and the transcript are unobservable.
5. The collector and source cursor commit together to a local SQLite WAL with synchronous durability. Partial records, invalid JSON, a record exceeding 16 MiB, and a full queue retain the cursor and expose a blocked state. No sampling or truncation is used to resolve overload. A single raw record can span multiple episodes with `record_id`, `part` and `parts` metadata.
6. The MCP process pumps collection/upload in the background. Multiple local sessions share an account queue and an upload lease. Session-end also attempts a bounded detached flush. Remaining work resumes when the next MCP process starts or via `flush`.
7. After a caught-up source is idle for 60 seconds, a completed turn reaches the five-minute segment age, or a session-end signal arrives, its ingestion segment is sealed. After all episodes in that segment are acknowledged, `/ingest/session-end` starts the existing segmenter/topic/extraction cascade. Continued activity creates a new immutable ingestion segment; the original host session id stays in every record's metadata. This is an idle-based approximation of Loom's task boundaries, not per-turn reprocessing of an ever-growing whole session.

The existing server's protocol cleanup, credential redaction, tool-output quarantine, worker scheduling, extraction thresholds and credit gates still apply. Full capture does not mean every record becomes a knowledge node or every node is extracted immediately.

## Request volume and delivery

Defaults are **100 episodes**, **512 KiB serialized JSON**, and a **10-second flush interval** for small batches. A full batch may send earlier. Capture happens locally on each event; it does not issue an HTTP ingestion request per tool call. Recall is a separate synchronous request per user prompt, with a four-second timeout.

The server batch endpoint supports up to 500 episodes. The client also bounds bytes because a tool result can be much larger than a chat message. Oversized records are split without losing their content.

Transient failures retain the exact batch keys and use exponential backoff with jitter. `Retry-After` on overload takes precedence. Invalid/auth/oversized requests retain the batch and wait five minutes before another attempt; `status` reports the failure. A successful batch is removed only after every submitted key appears in the API acknowledgement. This is at-least-once delivery into an idempotent API, not an exactly-once network promise.

Segment completion uses the existing API's pending-job deduplication. If its response is lost and the job finishes before retry, the server can enqueue that same range again; permanent completion idempotency is a remaining server improvement. This differs from episode delivery, whose idempotency survives completion.

The default outbox budget is 1 GiB. On exhaustion, collection stops advancing its source cursor and reports the problem. Source files remain the recovery source, so avoid deleting/rotating uncollected transcripts while blocked. Available disk space is finite; this cannot promise losslessness if both the source and durable queue are lost.

`status` reports queued events/bytes/oldest enqueue time, blocked source count, delivery/backoff state, completed batches/events/bytes and usage-report states. `flush` processes one bounded batch and one eligible segment; the MCP loop continues draining larger queues.

```sh
node plugins/loom-memory/dist/cli.js status
node plugins/loom-memory/dist/cli.js flush
```

The configuration accepts `batchEvents`, `batchBytes`, `flushMs`, `maxQueueBytes`, `segmentIdleMs`, and `segmentMaxMs`. `capture: false` stops collection and episode uploads without deleting pending data; `recall: false` disables automatic recall.

## Usage feedback and context limits

The prompt hook gives the model a receipt and up to roughly 6,000 characters of candidates. Local offered refs include only candidates actually included, plus explicit search/read results associated with that receipt. Server retrieval metrics may count additional candidates cut by the host-size budget; they are not exact client-delivery metrics.

`report_memory_use` records explicit use locally. A completed turn makes it eligible for delivery. Missing reports remain unknown; interruptions do not become empty picks. The server's picks endpoint is not idempotent: an ambiguous delivery is marked `delivery_unknown` and is not retried automatically into duplicate reinforcement. Episode capture continues independently of reporting.

Hooks append context; they cannot freely remove earlier host messages or reproduce native reasoning-stream injection. The plugin does not claim Loom CLI's exact folding or hidden reasoning visibility.

## Working board

Loom CLI's board is ported as three local tools. The model calls `inquiry_open` when an answer will take a hunt (a grep, several files, a call path) and `inquiry_close` the moment it knows, with status `abandoned` and what it ruled out when it cannot settle it; `inquiry_list` (also `/loom-memory:board`) shows the session's board. The board is a JSON file per host session under the data home (`board/`), outside the per-graph stores, so a graph switch leaves it in place. A session keeps its open questions and the 100 it closed last; a board file that has been neither written nor shown with open questions for 30 days is removed. The tools take the turn's receipt, the only link from an MCP call to its host session; on a turn without one (recall off or unavailable) they refuse rather than guess a session, and they write only while that turn is running: the hooks record the turn and its receipt at the prompt and its end at Stop, Interrupt or SessionEnd, so an earlier prompt's receipt that recall issues late is refused. The board itself is not sent to the graph. The tool calls and the prompt block are part of the session transcript, which is captured like the rest of the session.

The board is shown, never enforced. On each prompt, the open questions follow the recall cards under `<loom.system.board>` within a 1,200-character budget, with a line asking for the close of any that are answered. When nothing is open and the session has read, searched or edited files, a one-line nudge to open a question takes their place; this needs the `PreToolUse` hook, which the Claude Code plugin registers and the Codex example config does not. The hooks never block a `Stop` or add a turn. One change to usage receipts comes with it: a `SessionEnd` that arrives without a `Stop` now seals the turn's open receipt as a `Stop` would (ready if its use was reported, otherwise unknown) instead of leaving it open.

## Scaling beyond the first version

Batching reduces request overhead, not the number of stored bytes, index updates or extraction work. Measure three separate bottlenecks: ingress requests/bytes and latency, database/outbox pressure, and downstream worker lag/cost. The local counters are the first part; server metrics remain necessary for capacity decisions.

A central collector such as Vector is a reasonable next stage if measured ingress bursts require it. Vector supplies batching, disk buffers and backpressure, but buffering does not remove downstream work or create unlimited durable capacity. A production collector must sit behind tenant-aware authentication, preserve authorized graph identity, and acknowledge only according to its durable delivery contract. Do not turn a shared collector into an unscoped Memory API writer.

If DB/worker contention becomes the bottleneck, the next architecture is authenticated batch ingress → durable queue/object storage → rate-controlled materialization into the existing episode/index/worker pipeline. Keep synchronous recall on its own path. Whether Vector is that transport component should follow throughput, lag and outage-recovery measurements; this PR does not provision new infrastructure.

- [Vector buffering and backpressure](https://vector.dev/docs/architecture/buffering-model/)
- [Vector HTTP batching and acknowledgements](https://vector.dev/docs/reference/configuration/sinks/http/)

## Bug reports

The local MCP provides `prepare_bug_report` and `submit_bug_report`, using the same
`POST /bug-reports` support inbox as Loom CLI's `/bug-report`. The gateway must
accept write-scoped MCP OAuth credentials for this endpoint before submission works.

1. Prepare with a title, body, and the affected session's receipt. If recall failed,
   pass its host `session_id` and absolute project `cwd`. Preparation is local only.
2. Review the returned title/body, plugin and host diagnostics, and attachment summary.
   Transcripts are off by default; `include_transcript: true` attaches only that
   session's registered transcript, with known credentials redacted. The attachment
   keeps complete recent JSONL records up to 1.5 MiB and reports truncation. It does
   not crawl other sessions, infer a model, or accept arbitrary file paths.
3. After the user approves, submit the returned `draft_id` with the **original**
   receipt (it remains usable after the preview turn) or the same project/session
   scope. To change any report content or attachment choice, prepare a new draft.

Drafts freeze the outgoing payload in the account/graph's private local SQLite store
and expire after 24 hours; expired rows are removed on the next preparation. Only
submission uploads support data, which does not enter the memory ingestion queue.
Successful repeats return the same report ID without posting again. A timeout,
connection loss, malformed response, or server failure leaves delivery uncertain
and blocks retries of that draft, including after a process restart. Check support
records before creating a replacement. Explicit 400/401/403/413/429 rejections retain
the draft for a deliberate retry after fixing the cause. Credential masking matches
known formats and the enrolled tokens; it cannot guarantee removal of arbitrary
secrets, so review the report and leave the transcript off when inappropriate.
