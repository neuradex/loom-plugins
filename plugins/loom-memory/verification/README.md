# Verification of the LOOM_MEMORY_GRAPH routing rule

`EnvGraph.lean` is a small model of the rule that decides which graph a session captures to
when the Orca Loom plugin sets `LOOM_MEMORY_GRAPH` and `LOOM_MEMORY_GRAPH_ROOT`
(`src/agent/graph-source.ts`), and of the receiptless lookup in the routing ledger
(`Routing.select` with only a cwd, `src/agent/routing.ts`). It uses core Lean 4 only (no
Mathlib), so it checks in a few seconds.

Check it: `./check.sh` (needs `lean` from elan on PATH; the toolchain is pinned in
`lean-toolchain`). CI runs it in the `lean` job.

## What is proved

| Theorem | Statement |
|---|---|
| `outside_root_never_env` | With a root, a new session gets the graph `LOOM_MEMORY_GRAPH` chose only if its cwd's realpath succeeds and lies inside the root's real path. |
| `invalid_root_never_env` | A root that is not absolute or does not resolve never lets the variable choose. |
| `personal_pin_never_overridden` | A `graph: ""` .loom.yml on the real ancestry is never overridden by the variable, unless the cwd resolves inside a real root. |
| `tool_never_env_decision`, `tool_never_env_binding`, `tool_unresolved` | The cut: a receiptless tool call answers personal memory where its answer would depend on `LOOM_MEMORY_GRAPH` (the decision there is the variable's, a matching session was routed by it, or the cwd does not resolve). |
| `tool_respects_pin` | Where a .loom.yml keeps a folder personal, a receiptless tool call there answers personal memory or refuses, whatever sessions moved there. |
| `hook_then_tool_agree` | After a session's hook at a real path, a receiptless tool call there answers that session's graph, refuses as ambiguous, or answers personal memory (a pin, or the cut); never a third graph. |
| `switch_then_tool_agree` | The same holds after switch_graph, because a switch keeps the session's latest cwd. |

## What is modelled, and what is not

- Paths are real paths, lists of components from the root. Resolving symlinks and `..`, and
  placing a folder that does not exist by its nearest existing ancestor (`located`), happen
  before the model; whether the cwd itself resolved is the `resolved` input. That the code
  computes these the same way for hooks and tool calls (one `ledgerKey`) is checked by the
  TypeScript tests, not here.
- A folder's .loom.yml is one of: none, personal (`graph: ""` or a bare `graph:`), settings only,
  a graph slug, unreadable. The lexical walk is an input (`Lexical`, `lexPinned`): it is the
  behaviour from before this change, which the model does not restate.
- The ledger is a list of bindings (session, real path at first hook, latest real path, graph).
  Hooks, receiptless tool calls and switch_graph are modelled; capture, uploads, locks and the
  switch journal are not.
- `mutate.py` (run from the repository root) breaks the TypeScript rule in 28 ways; each break must make the env-graph tests fail.
- The same properties are tested against the real code on random folder trees with symlinks,
  pins, roots inside and outside, cwd moves and switches: `test/agent-env-graph.property.test.ts`
  (fast-check).
