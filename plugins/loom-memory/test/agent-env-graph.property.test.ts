/**
 * The env-graph routing rule against the real code, on random folder trees (see
 * verification/README.md for the Lean model of the same rule). Each run builds a tree with
 * .loom.yml pins and symlinks, picks LOOM_MEMORY_GRAPH_ROOT, and runs hooks, cwd moves,
 * switch_graph and receiptless tool calls in random order. It checks:
 *
 * - P1: a session first bound where its real cwd is not inside the real ROOT never gets the
 *   graph LOOM_MEMORY_GRAPH chose (acme/team; no .loom.yml or switch here ever names it).
 * - P2: a `graph: ""` pin on the real ancestry is never overridden by the variable, unless the
 *   real cwd is inside the real ROOT.
 * - Receiptless tool calls never answer the variable's graph (the cut), which covers P1/P2 for them.
 * - Pins win for tools: where the real path's nearest .loom.yml binds personal and the
 *   variable may not apply, a receiptless tool call answers personal memory, whatever sessions
 *   moved there.
 * - The cut: a receiptless tool call never answers the graph LOOM_MEMORY_GRAPH chose.
 * - Agreement: a receiptless tool call where a session's latest hook ran answers that
 *   session's graph, refuses as ambiguous, or answers personal memory (a pinned folder, or the
 *   cut). With the receipt, a call always answers the session's graph.
 */
import { afterEach, expect, it } from "vitest";
import fc from "fast-check";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { parse } from "yaml";
import { saveConfig } from "../src/agent/config.js";
import { createRuntime } from "../src/agent/runtime.js";
import { RoutingError } from "../src/agent/routing.js";
import { randomUUID } from "node:crypto";

const RUNS = Number(process.env.FC_RUNS ?? 40);
const TEAM = "acme/team";
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

/** Folders of the tree, two subtrees under the scratch base. */
const DIRS = ["w", "w/a", "w/a/b", "p", "p/c", "p/c/d"];
const pin = fc.constantFrom("none", "personal", "settings", "acme/a");
const target = fc.integer({ min: 0, max: DIRS.length - 1 });
const link = fc.record({ at: target, to: target });
/** A cwd: a folder, a link, a link followed by "..", or a missing child of a folder or a link. */
const cwd = fc.record({ kind: fc.constantFrom("dir", "link", "linkUp", "missing", "linkMissing"), dir: target, link: fc.nat(2) });
const op = fc.oneof(
	fc.record({ kind: fc.constant("hook" as const), session: fc.nat(2), cwd }),
	fc.record({ kind: fc.constant("tool" as const), session: fc.nat(2), cwd }),
	fc.record({ kind: fc.constant("switch" as const), session: fc.nat(2), cwd, graph: fc.constantFrom("acme/b", null) }),
);
const root = fc.oneof(
	fc.record({ kind: fc.constant("unset" as const) }),
	fc.record({ kind: fc.constant("dir" as const), dir: target }),
	fc.record({ kind: fc.constant("link" as const), link: fc.nat(2) }),
	fc.record({ kind: fc.constant("relative" as const) }),
	fc.record({ kind: fc.constant("missing" as const) }),
);
const scenario = fc.record({
	pins: fc.array(pin, { minLength: DIRS.length, maxLength: DIRS.length }),
	links: fc.array(link, { minLength: 1, maxLength: 3 }),
	root,
	ops: fc.array(op, { minLength: 1, maxLength: 8 }),
});

// realpathSync.native: the JS realpathSync collapses "link/.." lexically before resolving.
const real = (path: string) => { try { return realpathSync.native(path); } catch { return undefined; } };
const inside = (root: string | undefined, path: string) => {
	if (!root || !isAbsolute(root)) return false;
	const r = real(root), p = real(path);
	return !!r && !!p && (p === r || p.startsWith(r.endsWith("/") ? r : `${r}/`));
};
/** The realpath, or the nearest existing ancestor's realpath with the rest appended. */
const placed = (path: string): string => real(path) ?? (dirname(path) === path ? path : join(placed(dirname(path)), path.slice(dirname(path).length + 1)));
/** The nearest .loom.yml on the placed real path binds personal (empty graph, or no graph key). */
function nearestPlacedEmpty(path: string): boolean {
	for (let dir = placed(path); ; dir = dirname(dir)) {
		const file = join(dir, ".loom.yml");
		if (existsSync(file)) { const doc = parse(readFileSync(file, "utf8")) ?? {}; return !(typeof doc.graph === "string" && doc.graph.trim()); }
		if (dirname(dir) === dir) return false;
	}
}
/** A `graph: ""` (or bare `graph:`) .loom.yml anywhere on the real ancestry. */
function personalPinOnRealPath(path: string): boolean {
	const p = real(path);
	if (!p) return false;
	for (let dir = p; ; dir = dirname(dir)) {
		const file = join(dir, ".loom.yml");
		if (existsSync(file)) {
			const doc = parse(readFileSync(file, "utf8")) ?? {};
			if (Object.hasOwn(doc, "graph") && !(typeof doc.graph === "string" && doc.graph.trim())) return true;
		}
		if (dirname(dir) === dir) return false;
	}
}

it(`holds P1, P2 and hook/tool agreement on ${RUNS} random trees`, async () => {
	await fc.assert(fc.asyncProperty(scenario, async ({ pins, links, root: rootChoice, ops }) => {
		const base = realpathSync(mkdtempSync(join(tmpdir(), "loom-prop-")));
		const home = join(base, "home");
		try {
			await saveConfig({ token: "fixture" }, home);
			for (const dir of DIRS) mkdirSync(join(base, dir), { recursive: true });
			DIRS.forEach((dir, i) => {
				const file = join(base, dir, ".loom.yml");
				if (pins[i] === "personal") writeFileSync(file, 'graph: ""\n');
				if (pins[i] === "settings") writeFileSync(file, "notifications:\n  recall_errors: true\n");
				if (pins[i] === "acme/a") writeFileSync(file, "graph: acme/a\n");
			});
			const linkPaths = links.map((l, i) => {
				const path = join(base, DIRS[l.at]!, `lnk${i}`);
				symlinkSync(join(base, DIRS[l.to]!), path);
				return path;
			});
			const linkAt = (n: number) => linkPaths[n % linkPaths.length]!;
			const rootPath = rootChoice.kind === "unset" ? undefined
				: rootChoice.kind === "dir" ? join(base, DIRS[rootChoice.dir]!)
				: rootChoice.kind === "link" ? linkAt(rootChoice.link)
				: rootChoice.kind === "relative" ? "w" : join(base, "nowhere");
			const env: NodeJS.ProcessEnv = { LOOM_MEMORY_GRAPH: TEAM, ...(rootPath ? { LOOM_MEMORY_GRAPH_ROOT: rootPath } : {}) };
			const runtime = createRuntime(home, (async () => Response.json({})) as typeof fetch, { env });
			try {
				const path = (c: { kind: string; dir: number; link: number }) =>
					c.kind === "dir" ? join(base, DIRS[c.dir]!)
					: c.kind === "link" ? linkAt(c.link)
					: c.kind === "linkUp" ? `${linkAt(c.link)}/..`
					: c.kind === "linkMissing" ? join(linkAt(c.link), "missing")
					: join(base, DIRS[c.dir]!, "missing");
				/** Whether the variable may choose the graph for a new session in `at`. */
				const mayUseEnv = (at: string) => rootPath ? inside(rootPath, at) : !personalPinOnRealPath(at);
				const db = async () => (await runtime.routing.base()).db;
				const latest = new Map<string, string>(); // session → cwd of its latest hook
				const agree = async (session: string) => {
					const at = latest.get(session);
					if (!at) return;
					const mine = await runtime.routing.select({ session, cwd: at });
					const own = mine.store.config.graph ?? null;
					// With the turn's receipt, a call answers the session's own graph, wherever it is.
					const receipt = randomUUID();
					mine.store.db.prepare("INSERT INTO receipts(id,session,context,offered) VALUES (?,?,'','[]')").run(receipt, session);
					expect((await runtime.routing.select({ receipt, cwd: at })).store.config.graph ?? null).toBe(own);
					let answer: string | null;
					try { answer = (await runtime.routing.select({ cwd: at })).store.config.graph ?? null; }
					catch (error) { if (!(error instanceof RoutingError && error.kind === "ambiguous_cwd")) throw error; return; }
					expect(answer).not.toBe(TEAM);
					if (answer !== own) expect(answer).toBeNull();
				};
				for (const step of ops) {
					const session = `s${step.session}`;
					const at = path(step.cwd);
					if (step.kind === "hook") {
						const fresh = !(await db()).prepare("SELECT 1 FROM project_sessions WHERE session=?").get(session);
						const graph = (await runtime.routing.select({ session, cwd: at })).store.config.graph ?? null;
						if (fresh && graph === TEAM) expect(mayUseEnv(at)).toBe(true); // P1, P2
						latest.set(session, at);
						await agree(session);
					} else if (step.kind === "tool") {
						let graph: string | null | undefined;
						try { graph = (await runtime.routing.select({ cwd: at })).store.config.graph ?? null; }
						catch (error) { if (!(error instanceof RoutingError && error.kind === "ambiguous_cwd")) throw error; }
						expect(graph).not.toBe(TEAM); // the cut
						if (!mayUseEnv(at) && nearestPlacedEmpty(at)) expect(graph).toBeNull(); // pins win, never ambiguous
					} else {
						// switch_graph writes .loom.yml in the folder the session was bound in, which a real
						// hook's cwd always is; a folder that does not exist cannot take one (as before this PR).
						const bound = (await db()).prepare("SELECT cwd FROM project_sessions WHERE session=?").get(session) as { cwd: string } | undefined;
						if (!latest.has(session) || !bound || !existsSync(bound.cwd)) continue;
						await runtime.routing.switchGraph({ session, cwd: latest.get(session) }, step.graph);
						await agree(session);
					}
				}
			} finally { runtime.close(); }
		} finally { rmSync(base, { recursive: true, force: true }); }
	}), { numRuns: RUNS });
}, 600_000);
