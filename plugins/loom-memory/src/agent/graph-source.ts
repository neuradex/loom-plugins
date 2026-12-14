import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { findProject, type Project } from "./project.js";

/** Where a session's graph came from: LOOM_MEMORY_GRAPH, the nearest .loom.yml, or neither
 * (the account default in config.json, which is personal memory unless it names a graph). */
export type GraphSource = "env" | ".loom.yml" | "default";
export interface GraphDecision extends Project { source: GraphSource; note?: string }

/** The slug format create_graph and .loom.yml accept (graphs.ts). */
export const GRAPH_SLUG = /^[a-z0-9][a-z0-9-]{0,49}(\/[a-z0-9][a-z0-9-]{0,49})?$/;

/** The real path, or the lexical one when it does not exist (yet). */
function real(path: string): string {
	try { return realpathSync.native(path); } catch { return resolve(path); }
}
function inside(cwd: string, root: string): boolean {
	const rel = relative(real(root), real(cwd));
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * The graph a new session in `cwd` captures to and recalls from. The Orca Loom plugin sets
 * LOOM_MEMORY_GRAPH (a slug; empty for personal memory) and LOOM_MEMORY_GRAPH_ROOT (the
 * workspace's absolute path) on the agents it launches. Policy:
 *
 * - LOOM_MEMORY_GRAPH unset: exactly the .loom.yml routing of before.
 * - LOOM_MEMORY_GRAPH_ROOT set: the env pick applies only when cwd is inside that root (real
 *   paths compared), and there it wins over any .loom.yml. Outside it, .loom.yml routes as
 *   before: environment variables are inherited by subagents, `claude -p` and shells that cd
 *   elsewhere, and an inherited pick must not re-route a session in another project, least
 *   of all one whose .loom.yml says `graph: ""` to keep memory personal. A root that is not
 *   absolute cannot be compared, so the pick does not apply.
 * - LOOM_MEMORY_GRAPH_ROOT unset or empty (a launcher that predates it): the pick applies only
 *   where no .loom.yml sets `graph` (no file, or a file without that key). An explicit
 *   .loom.yml choice, `graph: ""` included, is never overridden.
 *
 * Where the pick applies, a value that is not a valid slug throws (capture pauses, as for a
 * broken .loom.yml) rather than guess a destination. Where it does not apply, it is ignored.
 * `file` stays the nearest .loom.yml either way: its notification settings still apply.
 */
export function decideGraph(cwd: string, env: NodeJS.ProcessEnv = process.env): GraphDecision {
	const { pinned, ...project } = findProject(cwd);
	const fromFile = (note?: string): GraphDecision => ({ ...project, source: project.file ? ".loom.yml" : "default", ...(note ? { note } : {}) });
	const value = env.LOOM_MEMORY_GRAPH;
	if (value === undefined) return fromFile();
	const root = env.LOOM_MEMORY_GRAPH_ROOT;
	if (root) {
		if (!isAbsolute(root)) return fromFile("LOOM_MEMORY_GRAPH is set but not used: LOOM_MEMORY_GRAPH_ROOT is not an absolute path.");
		if (!inside(project.cwd, root)) return fromFile(`LOOM_MEMORY_GRAPH is set but not used: this directory is outside LOOM_MEMORY_GRAPH_ROOT (${root}).`);
	} else if (pinned) {
		return fromFile(`LOOM_MEMORY_GRAPH is set but not used: ${project.file} sets graph, and without LOOM_MEMORY_GRAPH_ROOT the variable never overrides a .loom.yml.`);
	}
	const graph = value.trim();
	if (graph && !GRAPH_SLUG.test(graph)) {
		throw new Error("LOOM_MEMORY_GRAPH is not a valid Loom graph slug (lowercase letters, digits and hyphens, optionally owner/name). Capture is paused until the launcher sets a valid slug, or an empty value for personal memory.");
	}
	return { ...project, graph: graph || null, source: "env",
		note: root ? `Set by LOOM_MEMORY_GRAPH for the workspace ${root}.` : "Set by LOOM_MEMORY_GRAPH (no LOOM_MEMORY_GRAPH_ROOT; no .loom.yml here sets a graph)." };
}
