# Codex approval in the Orca panel

The Orca worker opens the [agent's local observations](CODEX_APPROVAL.md) read-only on each status read, including Refresh and the one-minute poll. It never runs Codex. Only the notice kind, modification flag and check time reach the panel. If the worker and agent use different Loom data directories, the worker cannot see that agent's observations.

## Display rules

A single recent approved home shows a check. Several recent homes show only warnings supported by all of them. Unknown, malformed, future or unsupported observations suppress the notice. At seven days an observation expires. A missing or unreadable file leaves the panel quiet.

Every recent home must block UserPromptSubmit for the recall warning. The saving warning requires all eight events to be blocked everywhere. A trusted prompt hook can still register a source and capture records without a stop hook, although the last reply may be missed. The displayed time uses the newest contributing check, which may be a recheck during a conversation.

The update message requires every blocked event in every recent home to be modified. A downgrade or another change to plugin contents can produce the same Codex result. A check cannot establish which change occurred or verify successful uploads.

## Verification

The following cases used Codex CLI 0.177.4, disposable marketplace installs and a scripted loopback provider. The Orca 1.4.302 test runtime mounted the worker and panel against snapshots of the agent's file. Each result describes a status refresh. The desktop host may wait until its next poll.

| Case | Result |
| --- | --- |
| No approvals, then all approved through /hooks | The initial warning remained until a hook ran. After /new and the first prompt the same MCP process was still running and the panel showed approval. |
| Only SessionStart and UserPromptSubmit approved | Six events remained blocked. The panel showed neither a warning nor a check. |
| Only the other six approved | The first model request still contained the original warning. By the end of that turn the panel showed the recall warning for the two blocked events. The later tool result also reflected the partial approval. |
| Plugin contents changed after approval | The panel showed the update message. Reapproval followed by a fresh MCP startup restored the check. |
| One approved and one untrusted Codex home | The panel showed neither a warning nor a check. |

The root test suite checks all 256 subsets, generated malformed input, expiration, profile combinations and the agent's recheck transitions. The Orca tests exercise Refresh, relative time, Korean word wrapping, command text and graph selection. Offline Chromium renders used synthetic account and workspace data at 220, 280 and 350 px in both themes. Actual desktop fonts and layout remain unverified.
