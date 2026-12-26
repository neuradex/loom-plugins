# Codex approval in the Orca panel

The Codex marketplace MCP startup checks hook approval. The Orca worker reads the last local result for each Codex home. Opening or refreshing the panel never runs Codex. An approval status describes a past check and does not guarantee delivery or successful uploads.

## Local observations

Only the marketplace launch with `mcp --codex` records the existing startup probe. The local file `codex-approval-v1.sqlite` in the Loom data directory holds one row per observed Codex home. Each contains a directory identifier, random attempt identifier, start time in milliseconds, agent plugin version, approval state and blocked event names. The identifiers stay in the file. Only the notice kind, modification flag and time reach the panel. The worker opens the file read-only on each status read, including Refresh and the one-minute poll.

The directory identifier hashes filesystem device, inode and creation time. Aliases and named profiles sharing a Codex home share one observation. Separate homes with the same Loom data directory are considered together. This pseudonym is local metadata, not an account identifier or proof of identity. A recreated directory or changed filesystem can produce a new identity. Reused metadata can collide, particularly without a creation time. A machine with access to the directory can correlate the hash. A manual installation without an identifiable marketplace home cannot produce an observation.

A short SQLite transaction reserves the row as unknown before the probe begins. Reservation order defines start order, including ties. Only the matching attempt can complete its own pending row. A failed probe or interrupted process leaves unknown. Stale rows expire at seven days and are pruned on the next reservation. An inaccessible store can prevent a reservation, so an earlier observation could remain until expiry. Removing the local file with the clients closed clears these observations without changing Codex trust, the capture queue or graph choices.

## Display rules

One recent approved home shows a check. Several recent homes show only warnings supported by all of them. Unknown, malformed, future or unsupported observations suppress the notice. Every home must block UserPromptSubmit for the recall warning, and all eight events must be blocked everywhere for the saving warning. A trusted prompt hook can still register a source and capture records without a stop hook, although the last reply may be missed. The time refers to the newest contributing start.

Only a result in which every blocked event is modified counts as modified. Mixed trust uses the ordinary approval reminder. An update can invalidate all approvals, but a downgrade or another change to plugin contents can produce the same Codex result. The notice cannot establish which change occurred.

## Verification

`tests/codex-panel.test.ts` checks the writer and reader together. `plugins/orca-loom/src/panel.test.tsx` exercises the component tree and the worker. `CodexObservation.lean` models the conditional update with distinct directory and attempt identifiers. It assumes atomic reservations and does not prove filesystem identity, SQLite or the implementation.

| Case | Verification |
| --- | --- |
| All approved, none approved, modified, prompt hook blocked alone | Exercise the installed MCP and the panel with disposable profiles |
| Other subsets and mixed trust | Enumerate subsets and check titles against the blocked events |
| Several homes, stale and current results | Permute order and combine approved, blocked and unknown results |
| Missing, future, exactly seven days old, corrupt or unfamiliar records | Test the read boundary and strict decoding with generated inputs |
| Probe failure, crash and retry | Reserve unknown before probing and verify recovery on the next start |
| Concurrent starts, equal timestamps, reverse completion | Randomize completion order and check that only the latest reservation can publish |
| Unwritable home, unreadable file, links and private input | Exercise denied access and inspect the persisted fields and worker response |
| Panel refresh, language, time, graph choice | Render all three languages, advance time, refresh and exercise the existing graph controls |
