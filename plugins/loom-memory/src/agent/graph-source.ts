import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { findProject, readProjectFile, type Project } from "./project.js";

/** Where a session's graph came from: LOOM_MEMORY_GRAPH, the nearest .loom.yml, or neither
 * (the account default in config.json, which is personal memory unless it names a graph). */
export type GraphSource = "env" | ".loom.yml" | "default";
export interface GraphDecision extends Project { source: GraphSource; note?: string }

/** The slug format create_graph and .loom.yml accept (graphs.ts). */
export const GRAPH_SLUG = /^[a-z0-9][a-z0-9-]{0,49}(\/[a-z0-9][a-z0-9-]{0,49})?$/;

/** The physical path (every symlink and `..` resolved by the filesystem, in the order the
 * kernel would), or undefined when it cannot be had: a missing path is never guessed at. */
function physical(path: string): string | undefined {
	try { return realpathSync.native(path); } catch { return undefined; }
}

/** Where a path really is: its realpath, or, when that fails (a folder that does not exist),
 * the realpath of its nearest existing ancestor (found by dropping trailing components of the
 * path as given, so `link/missing` follows the link) with the rest appended. Used to find the
 * .loom.yml files above a path; never to decide that a path is inside the root. */
export function located(path: string): string {
	const real = physical(path);
	if (real) return real;
	const parent = dirname(path);
	return parent === path ? resolve(path) : join(located(parent), basename(path));
}

/** The routing ledger's key for a cwd, so that hooks and receiptless tool calls name one folder
 * the same way however it was reached (a symlink, `link/..`, a folder that does not exist). */
export function ledgerKey(cwd: string): string {
	return located(cwd);
}

/** The decision keeps this folder personal because of a .loom.yml (not the variable, not the
 * account default): no receiptless tool call there may answer another graph. */
export function pinsPersonal(decision: GraphDecision): boolean {
	return decision.graph === null && decision.source === ".loom.yml";
}

/** Whether a path's realpath succeeds. */
export function resolves(path: string): boolean { return physical(path) !== undefined; }

/** Whether `child` is `root` or below it. Both must be physical paths. The comparison is exact:
 * realpath already gives a case-insensitive filesystem's own spelling, and on a case-sensitive
 * one (Linux, a case-sensitive NTFS or APFS directory) `Team` and `team` are different folders. */
export function contains(root: string, child: string, separator = sep): boolean {
	if (child === root) return true;
	return child.startsWith(root.endsWith(separator) ? root : root + separator);
}

/** One .loom.yml on a path's ancestry. `empty`: as the nearest file it binds personal memory
 * (graph empty, a bare `graph:`, or no graph key). `pins`: it keeps memory personal for
 * everything below it (a graph key that is empty), or it is a doubt: it could not be read, or
 * its graph is not a string. */
interface Found { file: string; hasGraph: boolean; empty: boolean; pins: boolean }
function ancestry(start: string): Found[] {
	const found: Found[] = [];
	for (let dir = start; ; dir = dirname(dir)) {
		const file = join(dir, ".loom.yml");
		if (existsSync(file)) {
			try {
				const doc = readProjectFile(file);
				const graph = doc.graph;
				const doubt = graph != null && typeof graph !== "string";
				const empty = doubt || !(typeof graph === "string" && graph.trim());
				const hasGraph = Object.hasOwn(doc, "graph");
				found.push({ file, hasGraph, empty, pins: doubt || (hasGraph && empty) });
			} catch { found.push({ file, hasGraph: true, empty: true, pins: true }); }
		}
		if (dirname(dir) === dir) return found;
	}
}

/**
 * The graph a new session in `cwd` captures to and recalls from. The Orca Loom plugin sets
 * LOOM_MEMORY_GRAPH (a slug; empty for personal memory) and LOOM_MEMORY_GRAPH_ROOT (the
 * workspace's absolute path) on the agents it launches. Privacy wins on any doubt:
 *
 * - LOOM_MEMORY_GRAPH unset: exactly the .loom.yml routing of before (nearest file on the
 *   lexical path).
 * - LOOM_MEMORY_GRAPH_ROOT set: the pick applies only when cwd's physical path (realpath) is
 *   inside the root's physical path, and there it wins over any .loom.yml. A path whose
 *   realpath fails is not inside, nor is anything under a root that is not absolute or whose
 *   realpath fails. Environment variables are inherited by subagents, `claude -p` and shells
 *   that cd elsewhere, and an inherited pick must not re-route a session in another project.
 * - LOOM_MEMORY_GRAPH_ROOT unset or empty (a launcher that predates it): the pick applies only
 *   when no .loom.yml on cwd's lexical or physical ancestry pins it: the nearest file on
 *   either path has no `graph` key, no file on either path keeps memory personal (`graph: ""`,
 *   a bare `graph:`, or a file with no graph key above another), and every file could be
 *   read. The physical path must resolve too.
 * - Wherever the pick does not apply, routing is as without it, except that when the
 *   physical path's nearest .loom.yml keeps memory personal and the lexical one would not
 *   (a symlink out of a private project), the session is personal.
 *
 * Where the pick applies, a value that is not a valid slug throws (capture pauses, as for a
 * broken .loom.yml) rather than guess a destination. Where it does not apply, it is ignored.
 * `file` is the .loom.yml whose settings apply.
 */
export function decideGraph(cwd: string, env: NodeJS.ProcessEnv = process.env): GraphDecision {
	const { pinned, ...project } = findProject(cwd);
	const value = env.LOOM_MEMORY_GRAPH;
	if (value === undefined) return { ...project, source: project.file ? ".loom.yml" : "default" };
	const real = physical(cwd);
	const physicalChain = ancestry(located(cwd));
	const fallback = (note: string): GraphDecision => {
		const nearest = physicalChain[0];
		if (nearest && nearest.file !== project.file && nearest.empty && (project.graph !== null || !project.file)) {
			return { ...project, file: nearest.file, graph: null, source: ".loom.yml", note: `${note} The real path's ${nearest.file} keeps this directory personal.` };
		}
		return { ...project, source: project.file ? ".loom.yml" : "default", note };
	};
	const root = env.LOOM_MEMORY_GRAPH_ROOT;
	if (root) {
		if (!isAbsolute(root)) return fallback("LOOM_MEMORY_GRAPH is set but not used: LOOM_MEMORY_GRAPH_ROOT is not an absolute path.");
		const realRoot = physical(root);
		if (!realRoot) return fallback(`LOOM_MEMORY_GRAPH is set but not used: LOOM_MEMORY_GRAPH_ROOT (${root}) does not resolve.`);
		if (!real) return fallback("LOOM_MEMORY_GRAPH is set but not used: this directory's real path does not resolve.");
		if (!contains(realRoot, real)) return fallback(`LOOM_MEMORY_GRAPH is set but not used: this directory is outside LOOM_MEMORY_GRAPH_ROOT (${root}).`);
	} else {
		if (!real) return fallback("LOOM_MEMORY_GRAPH is set but not used: this directory's real path does not resolve.");
		const lexicalChain = project.file ? ancestry(project.cwd) : [];
		const pin = pinned ? project.file
			: physicalChain[0]?.hasGraph ? physicalChain[0].file
			: [...lexicalChain, ...physicalChain].find(found => found.pins)?.file;
		if (pin) return fallback(`LOOM_MEMORY_GRAPH is set but not used: ${pin} pins this directory's graph, and without LOOM_MEMORY_GRAPH_ROOT the variable never overrides a .loom.yml.`);
	}
	const graph = value.trim();
	if (graph && !GRAPH_SLUG.test(graph)) {
		throw new Error("LOOM_MEMORY_GRAPH is not a valid Loom graph slug (lowercase letters, digits and hyphens, optionally owner/name). Capture is paused until the launcher sets a valid slug, or an empty value for personal memory.");
	}
	return { ...project, graph: graph || null, source: "env",
		note: root ? `Set by LOOM_MEMORY_GRAPH for the workspace ${root}.` : "Set by LOOM_MEMORY_GRAPH (no LOOM_MEMORY_GRAPH_ROOT; no .loom.yml here sets a graph)." };
}
