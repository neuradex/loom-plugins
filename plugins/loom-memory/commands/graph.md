---
description: Show which Loom graph this session captures to and recalls from, and the graphs you can switch to.
---
# /loom-memory:graph

Report where this session's memory goes, without changing anything.

1. Call the local `memory_status` tool with the absolute project directory as `cwd` (and the current turn's receipt if one was injected). Read `graph` (a slug, or `personal`), `graph_source` and `graph_source_detail` (what chose it: `env` for the `LOOM_MEMORY_GRAPH` variable an Orca workspace sets, `.loom.yml`, or `default` for the account default, `receiptless` when no receipt was passed and the answer would have come from that variable, so personal memory is shown: pass the receipt), `project.file` (the nearest `.loom.yml`, or null), `connection`, `queue` and `recall`. If `graph` is null and `selection` is present, sessions in this directory went to more than one graph (`selection.graphs`) and no receipt chose one: say so, and report the queue and recall of each entry in `graphs` instead of a single top-level value.
2. If `connection` is `authentication_required`, stop there: say that Loom memory is off until the person signs in, and give `login_url` on its own line to open in a browser (add `login`'s note on remote hosts only if their browser is on another machine). Capture starts by itself after they sign in.
3. Otherwise call `list_graphs` for the graphs this account can use.
4. Answer in a few lines: the current graph and what chose it (`graph_source_detail`); the other graphs by slug, naming each organization's team graph (`isOrgDefault`, label `<org> (team)`) as the place for shared team work; whether capture is connected and the queue is draining; whether recall worked on the last prompt. Mention that `/loom-memory:switch <slug>` changes the graph for this session and the project, and `/loom-memory:create` makes a new one.

Why the file matters: the graph is pinned per session by the nearest `.loom.yml` above the project directory, so a teammate who commits that file sends everyone's capture to the same team graph.

Inside an Orca workspace whose Loom panel picked a graph, the launcher sets `LOOM_MEMORY_GRAPH` (and `LOOM_MEMORY_GRAPH_ROOT`, the workspace path); new sessions under that path use that graph even over a `.loom.yml`, and sessions elsewhere ignore it.
