#!/usr/bin/env python3
"""Mutation check for the env-graph routing rule: applies each break to the code in turn, runs
the env-graph tests, and restores the file. Run from the repository root: python3 plugins/loom-memory/verification/mutate.py [M1 M2 ...]"""
import subprocess, sys, os
A='plugins/loom-memory/src/agent/'
M=[
("M1 containment ignores separator", A+'graph-source.ts', 'return child.startsWith(root.endsWith(separator) ? root : root + separator);', 'return child.startsWith(root);'),
("M2 no root containment check", A+'graph-source.ts', 'if (!contains(realRoot, real)) return', 'if (false) return'),
("M3 unresolved cwd counts as resolved", A+'graph-source.ts', 'const real = physical(cwd);', 'const real = located(cwd);'),
("M4 ancestor pins ignored without root", A+'graph-source.ts', '.find(found => found.pins)?.file;', '.find(() => false)?.file;'),
("M5 real-path ancestry ignored", A+'graph-source.ts', 'const physicalChain = ancestry(located(cwd));', 'const physicalChain = ancestry(resolve(cwd));'),
("M6 slug not validated", A+'graph-source.ts', 'if (graph && !GRAPH_SLUG.test(graph)) {', 'if (false) {'),
("M7 empty value not personal", A+'graph-source.ts', 'graph: graph || null, source: "env"', 'graph: graph || "acme/empty", source: "env"'),
("M8 fallback ignores real-path personal file", A+'graph-source.ts', 'nearest && nearest.file !== project.file && nearest.empty', 'false && nearest && nearest.file !== project.file && nearest.empty'),
("M9 unresolved path placed lexically", A+'graph-source.ts', 'return parent === path ? resolve(path) : join(located(parent), basename(path));', 'return resolve(path);'),
("M10 ledger keyed lexically", A+'graph-source.ts', 'return located(cwd);\n}', 'return resolve(cwd);\n}'),
("M11 hook does not record last_cwd", A+'routing.ts', 'if (now !== (binding.last_cwd ?? binding.cwd)) {', 'if (false) {'),
("M12 switch drops last_cwd", A+'routing.ts', 'graph=excluded.graph,source=excluded.source`', 'graph=excluded.graph,source=excluded.source,last_cwd=NULL`'),
("M13 tool ignores pins", A+'routing.ts', '.filter(binding => !pinned || binding.graph === null);', '.filter(() => true);'),
("M14 tool reads live config for default binding", A+'routing.ts', 'graph: !recorded && routed.source === "default" ? base.config.graph', 'graph: routed.source === "default" ? base.config.graph'),
("M15 invalid variable fails tool calls", A+'routing.ts', 'failure = error;', 'throw error;'),
("M16 tool lookup ignores last_cwd", A+'routing.ts', 'WHERE cwd=? OR last_cwd=?").all(cwd, cwd)', 'WHERE cwd=?").all(cwd)'),
("M17 legacy session follows variable", A+'routing.ts', 'legacy ? { ...resolveProject(cwd), source: "default" as const } : decideGraph(cwd, this.env)', 'decideGraph(cwd, this.env)'),
("M18 switch keeps source env", A+'routing.ts', "source='.loom.yml' WHERE session=?", "source=source WHERE session=?"),
("M19 switch note missing", A+'routing.ts', 'if (decided.source !== "env") return {};', 'return {};'),
("M20 status source missing", A+'runtime.ts', 'const source: GraphSource = project ? sourceOf(project as { file: string | null; source?: GraphSource | null }) : "default";', 'const source: GraphSource = "default";'),
("M21 orientation does not name the variable", A+'orientation.ts', 'const env = project?.source === "env";', 'const env = false;'),
("M22 binding source not stored", A+'routing.ts', 'binding.graph, binding.source ?? null);', 'binding.graph, null);'),
("M23 NULL source read as default", A+'routing.ts', 'return binding.source ?? (binding.file ? ".loom.yml" : "default");', 'return binding.source ?? "default";'),
("M24 failed decision binds anyway", A+'routing.ts', ': decideGraph(cwd, this.env);\n', ': (() => { try { return decideGraph(cwd, this.env); } catch { return { ...resolveProject(cwd), source: "default" as const }; } })();\n'),
("M25 cut ignores the env decision", A+'routing.ts', 'if (decided?.source === "env" || matching.some', 'if (matching.some'),
("M26 cut ignores env bindings", A+'routing.ts', '|| matching.some(binding => binding.source === "env") ||', '||'),
("M27 cut ignores unresolved paths", A+'routing.ts', '(failure !== undefined || !resolves(scope.cwd))', '(failure !== undefined)'),
("M28 cut ignores an invalid variable", A+'routing.ts', '(failure !== undefined || !resolves(scope.cwd))', '(!resolves(scope.cwd))'),
]
only = sys.argv[1:] 
for name, f, a, b in M:
    if only and name.split()[0] not in only: continue
    s = open(f).read()
    if s.count(a) != 1: print("BAD PATTERN", name, s.count(a)); continue
    open(f,'w').write(s.replace(a,b))
    try:
        r = subprocess.run(['npx','vitest','run','plugins/loom-memory/test/agent-env-graph.test.ts','plugins/loom-memory/test/agent-env-graph.property.test.ts'], capture_output=True, text=True, env={**os.environ,'FC_RUNS':'100'}, timeout=600)
        out = r.stdout + r.stderr
        line = [l for l in out.splitlines() if 'Tests ' in l]
        print(("killed  " if r.returncode else "SURVIVED"), name, '|', line[-1].strip() if line else out[-300:])
    finally:
        open(f,'w').write(s)
