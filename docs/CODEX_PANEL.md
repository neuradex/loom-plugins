# Codex approval in the Orca panel

The Codex marketplace MCP startup checks hook approval. The Orca worker reads the last local result for each Codex home. Opening or refreshing the panel never runs Codex. An approval status describes a past check and does not guarantee delivery or successful uploads.

| Case | Planned verification |
| --- | --- |
| All approved, none approved, modified, prompt hook blocked alone | Exercise the installed MCP and the panel with disposable profiles |
| Other subsets and mixed trust | Enumerate subsets and check titles against the blocked events |
| Several homes, stale and current results | Permute order and combine approved, blocked and unknown results |
| Missing, future, exactly seven days old, corrupt or unfamiliar records | Test the read boundary and strict decoding with generated inputs |
| Probe failure, crash and retry | Reserve unknown before probing and verify recovery on the next start |
| Concurrent starts, equal timestamps, reverse completion | Randomize completion order and check that only the latest reservation can publish |
| Unwritable home, unreadable file, links and private input | Exercise denied access and inspect the persisted fields and worker response |
| Panel refresh, language, time, graph choice | Render all three languages, advance time, refresh and exercise the existing graph controls |
