"""Run from the repository root. Each mutation must fail its corresponding test."""
from pathlib import Path
from subprocess import run

root = Path("plugins/loom-memory/src")
cases = [
    ("normal", "session-tools.ts", "query_time_scope: period.scope", "query_time_scope: {}", "smoke"),
    ("boundary", "period.ts", "1000 -\n\t\t\t1", "1000", "period properties"),
    ("permissions", "session-tools.ts", "s.readable === true ?", "true ?", "scoped calls"),
    ("participants", "session-tools.ts", 's.readable === true && s.kind', 's.kind', "scoped calls"),
    ("failure", "agent/server.ts", "[404, 405, 501]", "[405, 501]", "legacy service"),
    ("order", "session-tools.ts", "page.sessions.map", "page.sessions.reverse().map", "shuffled responses"),
    ("caller", "session-tools.ts", "memory.sessions(auth,", 'memory.sessions({ ...auth, graph: "wrong" },', "shuffled responses"),
    ("retry", "session-tools.ts", "cursor: args.cursor", 'cursor: "lost"', "retry property"),
]
for name, file, original, broken, test in cases:
    path = root / file
    source = path.read_text()
    assert source.count(original) == 1, name
    try:
        path.write_text(source.replace(original, broken))
        if test == "smoke":
            run(["node", "scripts/build-memory-plugin.mjs"], check=True)
            command = ["node", "scripts/smoke.mjs"]
        else:
            command = ["npm", "test", "--", "session-search", "agent-read-session", "--maxWorkers=1", "-t", test]
        result = run(command, capture_output=True, text=True)
        output = result.stdout + result.stderr
        if not result.returncode or "AssertionError" not in output or (test != "smoke" and test not in output):
            raise RuntimeError(f"Unexpected result for {name}: {output[-1200:]}")
        print(f"Detected {name}", flush=True)
    finally:
        path.write_text(source)
        if test == "smoke":
            run(["node", "scripts/build-memory-plugin.mjs"], check=True)
