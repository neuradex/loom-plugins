# Codex hook approval observations

## Local record

The Codex marketplace launch (`mcp --codex`) asks a short-lived Codex app-server for `hooks/list`. Loom never grants trust. The probe opens no chat. Codex itself can update local state and try to sync its marketplace. A different Codex binary on PATH can give a different answer.

The marketplace launcher infers the Codex home from the resolved plugin cache path. Before looking up, reserving or rechecking approval, Loom checks only that `config.toml` is a regular file in that directory. It follows symbolic links at that filename and checks only the target’s metadata without opening the file. If the check fails, Loom skips the probe and leaves existing observations untouched. The panel can still show a previous observation until it expires. The SessionStart correction is independent of this check.

Linking the entire Codex home preserves the layout. Linking only `plugins` can point the probe at the target's parent instead. If that directory is another configured Codex home with no Loom installation, the result is unknown. If **both homes have Loom**, the notice can report the other home's approval. The file check cannot distinguish the two installations.

Loom keeps one row per Codex home in `codex-approval-v1.sqlite` in its data directory. The fields are a hash of directory device, inode and creation time, a random attempt ID, start time in milliseconds, plugin version, state and blocked event names. No paths, commands or account identifiers are stored. Aliases and named profiles sharing one home share a row. Directory metadata can be correlated locally and can be reused, especially if creation time is unavailable. A recreated home can get a new identity.

A short transaction reserves an unknown row before each startup probe. Reservation order breaks timestamp ties. Only that attempt can complete its pending row. Reads ignore future, malformed, unfamiliar, wrong-version and seven-day-old records. New startup reservations prune expired rows. An inaccessible store can prevent a reservation and leave a previous observation on disk. Close clients and remove the file to clear the observations without changing hook trust or recorded sessions.

## Approval in an open terminal

Codex can reuse an MCP server across conversations. SessionStart rechecks a partial observation even when SessionStart itself was already approved. A user may have approved the remaining hooks before any of them run. All other events trigger a recheck only if they were listed as blocked. One conditional update replaces the observation with unknown. Only the winning hook starts a detached check. It does not wait for Codex. Failure or the two-second timeout leaves unknown until the next MCP startup. A newer reservation always takes precedence. Local tool results read the latest available observation on each call, including errors. The existing `memory_status` field name `codex_hook_approval_at_start` is retained for compatibility.

Codex marketplace hooks set `PLUGIN_ROOT` to the plugin directory. Loom resolves symbolic links before comparing this directory with the running plugin. When they match, SessionStart tells the model to disregard the startup notice even if the observation is locked, missing or from another version. A host that omits or rewrites the variable can miss this correction. That line also appears on a normal approved start. Only subsequent tool results can supply a confirmed partial warning. Results returned during the check carry no warning. If approval remains partial, compaction or resume can each trigger another detached check when SessionStart runs. Overlapping starts share the pending check. UserPromptSubmit, PreToolUse and PostToolUse can carry the correction when they win the recheck. Other events can invalidate an observation without delivering context. A running hook alone cannot establish that all hooks are approved.

## What the model receives

With Codex CLI 0.177.4 and a loopback provider, we initially skipped eight hooks, approved sets via `/hooks`, used `/new`, asked two arithmetic questions, ran `/compact`, asked again and resumed the same chat. The provider inspected message markers and returned scripted responses. No live model was used to verify TUI compaction.

- With all hooks approved and no tool calls, the same MCP stayed alive. The first request after `/new` contained the cached warning followed by the correction. The next turn retained both. After compaction Codex supplied the warning again followed by fresh SessionStart context. Resume and fork retained past corrections and added another.
- When only SessionStart and UserPromptSubmit were approved, or only Stop was blocked, approving the remaining hooks and using `/new` previously repeated the old list before Stop ran. SessionStart now cancels that instruction immediately. If the partial state is unchanged, tool responses can still report the remaining events after the check finishes.
- Calling `memory_status` can start a new MCP. A later tool result can report the latest blocked events even when the first request only had a cancellation while a check was pending.
- With only the six hooks other than SessionStart and UserPromptSubmit approved, no hook ran before the first request. The old all-blocked instruction arrived alone. It can wrongly describe all saving as off. The subsequent status call reported only the two remaining blocked events. The first request is a known limitation.

Restart Codex CLI with the same profile to check for pending approvals. Choose **Review hooks** at startup and approve the Loom hooks you reviewed. Start a new conversation. If the startup prompt does not appear after restarting, no hooks need approval. In 0.177.4, skipping startup review after an update could leave `/hooks` showing **Trusted** while Codex still blocked execution. A local observation cannot confirm successful capture or upload.
