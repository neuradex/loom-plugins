import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../src/agent/config.js";
import { createRuntime } from "../src/agent/runtime.js";
import { handleHook } from "../src/agent/hooks.js";
import { contains, decideGraph } from "../src/agent/graph-source.js";
import { sessionOrientation } from "../src/agent/orientation.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
function scratch() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "loom-env-graph-")));
	cleanup.push(() => rmSync(home, { recursive: true, force: true }));
	return home;
}
/** A data home with credentials, a workspace (the Orca root) and a sibling directory outside it. */
async function layout(configGraph?: string) {
	const home = scratch();
	await saveConfig({ token: "fixture", ...(configGraph ? { graph: configGraph } : {}) }, home);
	const workspace = join(home, "workspace"); const outside = join(home, "elsewhere");
	mkdirSync(workspace); mkdirSync(outside);
	return { home, workspace, outside };
}
function runtimeWith(home: string, env: NodeJS.ProcessEnv, fetcher: typeof fetch = (async () => Response.json({})) as typeof fetch) {
	const runtime = createRuntime(home, fetcher, { env });
	cleanup.push(() => runtime.close());
	return runtime;
}
const binding = async (runtime: ReturnType<typeof createRuntime>, session: string) =>
	(await runtime.routing.base()).db.prepare("SELECT * FROM project_sessions WHERE session=?").get(session) as Record<string, unknown> | undefined;

describe("decideGraph", () => {
	it("is exactly today's routing without LOOM_MEMORY_GRAPH", async () => {
		const { workspace, outside } = await layout();
		writeFileSync(join(workspace, ".loom.yml"), "graph: acme/team\n");
		expect(decideGraph(workspace, {})).toEqual({ cwd: workspace, file: join(workspace, ".loom.yml"), graph: "acme/team", source: ".loom.yml" });
		expect(decideGraph(outside, {})).toMatchObject({ file: null, graph: null, source: "default" });
		// LOOM_MEMORY_GRAPH_ROOT alone does nothing.
		expect(decideGraph(workspace, { LOOM_MEMORY_GRAPH_ROOT: workspace })).toMatchObject({ graph: "acme/team", source: ".loom.yml" });
	});

	it("applies the env pick inside LOOM_MEMORY_GRAPH_ROOT, over any .loom.yml there, and never outside it", async () => {
		const { home, workspace, outside } = await layout();
		const nested = join(workspace, "packages", "private"); mkdirSync(nested, { recursive: true });
		writeFileSync(join(workspace, ".loom.yml"), "graph: acme/other\n");
		writeFileSync(join(nested, ".loom.yml"), 'graph: ""\n');
		writeFileSync(join(outside, ".loom.yml"), 'graph: ""\n');
		const env = { LOOM_MEMORY_GRAPH: "acme/team", LOOM_MEMORY_GRAPH_ROOT: workspace };
		expect(decideGraph(workspace, env)).toMatchObject({ graph: "acme/team", source: "env", file: join(workspace, ".loom.yml") });
		expect(decideGraph(nested, env)).toMatchObject({ graph: "acme/team", source: "env" });
		// A privacy file outside the root keeps personal memory.
		expect(decideGraph(outside, env)).toMatchObject({ graph: null, source: ".loom.yml" });
		// No file outside the root: the account default, not the env pick.
		const bare = join(home, "bare"); mkdirSync(bare);
		expect(decideGraph(bare, env)).toMatchObject({ graph: null, source: "default" });
		// A sibling whose name starts with the root's is not inside it.
		const sibling = `${workspace}-copy`; mkdirSync(sibling);
		expect(decideGraph(sibling, env)).toMatchObject({ source: "default" });
		expect(decideGraph(outside, env).note).toContain("LOOM_MEMORY_GRAPH_ROOT");
	});

	it("reads an empty value as personal memory, like graph: \"\"", async () => {
		const { workspace } = await layout();
		writeFileSync(join(workspace, ".loom.yml"), "graph: acme/team\n");
		expect(decideGraph(workspace, { LOOM_MEMORY_GRAPH: "", LOOM_MEMORY_GRAPH_ROOT: workspace })).toMatchObject({ graph: null, source: "env" });
		expect(decideGraph(workspace, { LOOM_MEMORY_GRAPH: "  ", LOOM_MEMORY_GRAPH_ROOT: workspace })).toMatchObject({ graph: null, source: "env" });
	});

	it("refuses a malformed slug where it applies, and ignores it where it does not", async () => {
		const { workspace, outside } = await layout();
		for (const bad of ["Acme/Team", "acme/team/extra", "../x", "acme team", "-acme", "a".repeat(51)]) {
			expect(() => decideGraph(workspace, { LOOM_MEMORY_GRAPH: bad, LOOM_MEMORY_GRAPH_ROOT: workspace })).toThrow("LOOM_MEMORY_GRAPH");
			expect(decideGraph(outside, { LOOM_MEMORY_GRAPH: bad, LOOM_MEMORY_GRAPH_ROOT: workspace })).toMatchObject({ source: "default" });
		}
		expect(decideGraph(workspace, { LOOM_MEMORY_GRAPH: " acme/team ", LOOM_MEMORY_GRAPH_ROOT: workspace }).graph).toBe("acme/team");
	});

	it("without LOOM_MEMORY_GRAPH_ROOT applies only where no .loom.yml sets a graph", async () => {
		const { home, workspace, outside } = await layout();
		const settingsOnly = join(home, "settings-only"); mkdirSync(settingsOnly);
		writeFileSync(join(settingsOnly, ".loom.yml"), "notifications:\n  recall_errors: true\n");
		writeFileSync(join(outside, ".loom.yml"), 'graph: ""\n');
		writeFileSync(join(workspace, ".loom.yml"), "graph: acme/other\n");
		const bare = join(home, "bare"); mkdirSync(bare);
		for (const env of [{ LOOM_MEMORY_GRAPH: "acme/team" }, { LOOM_MEMORY_GRAPH: "acme/team", LOOM_MEMORY_GRAPH_ROOT: "" }]) {
			expect(decideGraph(bare, env)).toMatchObject({ graph: "acme/team", source: "env" });
			expect(decideGraph(settingsOnly, env)).toMatchObject({ graph: "acme/team", source: "env", file: join(settingsOnly, ".loom.yml") });
			expect(decideGraph(outside, env)).toMatchObject({ graph: null, source: ".loom.yml" });
			expect(decideGraph(workspace, env)).toMatchObject({ graph: "acme/other", source: ".loom.yml" });
		}
	});

	it("does not apply with a relative LOOM_MEMORY_GRAPH_ROOT", async () => {
		const { workspace } = await layout();
		const decided = decideGraph(workspace, { LOOM_MEMORY_GRAPH: "acme/team", LOOM_MEMORY_GRAPH_ROOT: "workspace" });
		expect(decided).toMatchObject({ source: "default" });
		expect(decided.note).toContain("absolute");
	});

	it("compares real paths: a symlinked root still matches, a symlink out of the root does not", async () => {
		const { home, workspace, outside } = await layout();
		writeFileSync(join(outside, ".loom.yml"), 'graph: ""\n');
		const linkedRoot = join(home, "linked-root"); symlinkSync(workspace, linkedRoot);
		expect(decideGraph(workspace, { LOOM_MEMORY_GRAPH: "acme/team", LOOM_MEMORY_GRAPH_ROOT: linkedRoot })).toMatchObject({ source: "env" });
		expect(decideGraph(linkedRoot, { LOOM_MEMORY_GRAPH: "acme/team", LOOM_MEMORY_GRAPH_ROOT: workspace })).toMatchObject({ source: "env" });
		const escape = join(workspace, "escape"); symlinkSync(outside, escape);
		expect(decideGraph(escape, { LOOM_MEMORY_GRAPH: "acme/team", LOOM_MEMORY_GRAPH_ROOT: workspace })).toMatchObject({ source: ".loom.yml", graph: null });
	});
});

describe("review round 1: privacy wins on any doubt", () => {
	const env = (root?: string) => ({ LOOM_MEMORY_GRAPH: "acme/team", ...(root ? { LOOM_MEMORY_GRAPH_ROOT: root } : {}) });

	it("without a root, a symlink into a private project still finds the real path's graph: \"\" (codex 1, grok 1)", async () => {
		const { home, workspace } = await layout();
		const priv = join(home, "private"); const src = join(priv, "src"); mkdirSync(src, { recursive: true });
		writeFileSync(join(priv, ".loom.yml"), 'graph: ""\n');
		const escape = join(workspace, "escape"); symlinkSync(src, escape);
		expect(decideGraph(escape, env())).toMatchObject({ graph: null, source: ".loom.yml" });
	});

	it("with a root, a symlink out of it keeps the real path's privacy file over a lexical team file (codex 1, grok 1)", async () => {
		const { home, workspace } = await layout();
		const priv = join(home, "private"); const src = join(priv, "src"); mkdirSync(src, { recursive: true });
		writeFileSync(join(priv, ".loom.yml"), 'graph: ""\n');
		writeFileSync(join(workspace, ".loom.yml"), "graph: acme/other\n");
		const escape = join(workspace, "escape"); symlinkSync(src, escape);
		const decided = decideGraph(escape, env(workspace));
		expect(decided).toMatchObject({ graph: null, source: ".loom.yml", file: join(priv, ".loom.yml") });
	});

	it("resolves ROOT/link/.. physically, not lexically (codex 2)", async () => {
		const { workspace, outside } = await layout();
		const sub = join(outside, "sub"); mkdirSync(sub);
		writeFileSync(join(outside, ".loom.yml"), 'graph: ""\n');
		symlinkSync(sub, join(workspace, "link"));
		const tricky = `${workspace}/link/..`;
		expect(decideGraph(tricky, env(workspace))).toMatchObject({ graph: null, source: ".loom.yml" });
	});

	it("compares paths exactly, so case-distinct siblings are distinct (codex 3)", async () => {
		expect(contains("C:\\Team", "C:\\team\\x", "\\")).toBe(false);
		expect(contains("C:\\Team", "C:\\Team\\x", "\\")).toBe(true);
		expect(contains("/a/b", "/a/bc", "/")).toBe(false);
		expect(contains("/a/b", "/a/b", "/")).toBe(true);
		expect(contains("/", "/a", "/")).toBe(true);
		const { home } = await layout();
		const upper = join(home, "Team"); const lower = join(home, "team"); mkdirSync(upper);
		// On a case-insensitive filesystem both names are one folder; only a case-sensitive one has two.
		if (!existsSync(lower)) {
			mkdirSync(lower);
			expect(decideGraph(lower, env(upper))).toMatchObject({ source: "default" });
		} else expect(decideGraph(lower, env(upper))).toMatchObject({ source: "env" });
	});

	it("a path whose realpath fails is not inside the root (grok 2)", async () => {
		const { workspace, outside } = await layout();
		writeFileSync(join(outside, ".loom.yml"), 'graph: ""\n');
		symlinkSync(outside, join(workspace, "escape"));
		const missing = join(workspace, "escape", "missing");
		expect(decideGraph(missing, env(workspace)).source).not.toBe("env");
		expect(decideGraph(join(workspace, "missing"), env(workspace)).source).not.toBe("env");
		expect(decideGraph(join(workspace, "missing"), env()).source).not.toBe("env");
	});

	it("without a root, an ancestor graph: \"\" pins a nearer .loom.yml that has no graph key (grok 3)", async () => {
		const { home } = await layout();
		const parent = join(home, "parent"); const child = join(parent, "child"); mkdirSync(child, { recursive: true });
		writeFileSync(join(parent, ".loom.yml"), 'graph: ""\n');
		writeFileSync(join(child, ".loom.yml"), "notifications:\n  recall_errors: true\n");
		expect(decideGraph(child, env())).toMatchObject({ graph: null, source: ".loom.yml", file: join(child, ".loom.yml") });
		// An unreadable ancestor is a doubt too.
		writeFileSync(join(parent, ".loom.yml"), "graph: [unclosed\n");
		expect(decideGraph(child, env()).source).not.toBe("env");
	});

	it("MCP follows a session's binding after it moves into the root (codex 4, grok 4)", async () => {
		const { home, workspace, outside } = await layout();
		writeFileSync(join(outside, ".loom.yml"), 'graph: ""\n');
		const runtime = runtimeWith(home, env(workspace));
		await runtime.routing.select({ session: "mover", cwd: outside });
		// The hook keeps the session personal after it cds into the workspace.
		expect((await runtime.routing.select({ session: "mover", cwd: workspace })).store.config.graph).toBeUndefined();
		// A receiptless tool call there agrees with the hook.
		expect((await runtime.routing.select({ cwd: workspace })).store.config.graph).toBeUndefined();
		expect(await runtime.status({ cwd: workspace })).toMatchObject({ graph: "personal" });
	});

	it("a cwd-only call does not fail when the variable later turns invalid; it uses personal memory (codex 5, then the cut)", async () => {
		const { home, workspace } = await layout();
		const first = runtimeWith(home, env(workspace));
		await first.routing.select({ session: "bound", cwd: workspace });
		first.close();
		const later = runtimeWith(home, { LOOM_MEMORY_GRAPH: "Not A Slug", LOOM_MEMORY_GRAPH_ROOT: workspace });
		expect((await later.routing.select({ session: "bound", cwd: workspace })).store.config.graph).toBe("acme/team");
		expect((await later.routing.select({ cwd: workspace })).store.config.graph).toBeUndefined();
		expect(await later.status({ cwd: workspace })).toMatchObject({ graph: "personal", graph_source: "receiptless" });
	});

	it("hooks and a cwd-only call agree on a default binding, before and after config.json changes its graph (grok 4)", async () => {
		const { home, outside } = await layout("acme/one");
		const runtime = runtimeWith(home, {});
		const hook = async () => (await runtime.routing.select({ session: "drift", cwd: outside })).store.config.graph;
		const tool = async () => (await runtime.routing.select({ cwd: outside })).store.config.graph;
		expect(await hook()).toBe("acme/one");
		expect(await tool()).toBe("acme/one");
		// config.json's graph is part of the enrollment ledger's identity: both sides move together.
		await saveConfig({ token: "fixture", graph: "acme/two" }, home);
		expect(await tool()).toBe(await hook());
		// A default binding answers with its stored graph, not today's config.json.
		const base = await runtime.routing.base();
		base.db.prepare("UPDATE project_sessions SET graph='acme/stored' WHERE session='drift'").run();
		expect(await hook()).toBe("acme/stored");
		expect(await tool()).toBe("acme/stored");
	});
});

describe("review round 2: hooks and tools agree", () => {
	const env = (root: string) => ({ LOOM_MEMORY_GRAPH: "acme/team", LOOM_MEMORY_GRAPH_ROOT: root });

	it("keys the ledger by real path, so a receiptless call at ROOT/link/.. follows the personal session there, and never the env graph (codex r2 a, the cut)", async () => {
		const { home, workspace, outside } = await layout();
		const sub = join(outside, "sub"); mkdirSync(sub);
		writeFileSync(join(outside, ".loom.yml"), 'graph: ""\n');
		symlinkSync(sub, join(workspace, "link"));
		const tricky = `${workspace}/link/..`;
		const runtime = runtimeWith(home, env(workspace));
		expect((await runtime.routing.select({ session: "team", cwd: workspace })).store.config.graph).toBe("acme/team");
		expect((await runtime.routing.select({ session: "private", cwd: tricky })).store.config.graph).toBeUndefined();
		expect((await runtime.routing.select({ cwd: tricky })).store.config.graph).toBeUndefined();
		// The cut: inside the root a receiptless answer would come from the variable, so it is personal.
		expect((await runtime.routing.select({ cwd: workspace })).store.config.graph).toBeUndefined();
	});

	it("keeps a moved session's latest cwd through a switch (codex r2 b)", async () => {
		const { home, workspace, outside } = await layout();
		writeFileSync(join(outside, ".loom.yml"), 'graph: ""\n');
		const runtime = runtimeWith(home, env(workspace));
		await runtime.routing.select({ session: "mover", cwd: outside });
		await runtime.routing.select({ session: "mover", cwd: workspace });
		await runtime.routing.switchGraph({ session: "mover", cwd: workspace }, "acme/b");
		// Before the session's next hook: the switch itself must keep last_cwd.
		expect(await binding(runtime, "mover")).toMatchObject({ graph: "acme/b", last_cwd: workspace });
		// Outside the root, with no pin, a receiptless call there follows the switched session.
		const plain = join(outside, "..", "plain"); mkdirSync(plain);
		await runtime.routing.select({ session: "mover", cwd: plain });
		await runtime.routing.switchGraph({ session: "mover", cwd: plain }, "acme/c");
		expect(await binding(runtime, "mover")).toMatchObject({ graph: "acme/c", last_cwd: realpathSync(plain) });
		expect((await runtime.routing.select({ cwd: plain })).store.config.graph).toBe("acme/c");
		expect((await runtime.routing.select({ session: "mover", cwd: workspace })).store.config.graph).toBe("acme/c");
	});
});

describe("grok re-review 1: pins win for receiptless calls and unresolved paths", () => {
	const env = (root: string) => ({ LOOM_MEMORY_GRAPH: "acme/team", LOOM_MEMORY_GRAPH_ROOT: root });

	it("a receiptless call in a graph: \"\" folder never answers a team session that moved there (grok r2 1)", async () => {
		const { home, workspace, outside } = await layout();
		writeFileSync(join(outside, ".loom.yml"), 'graph: ""\n');
		const runtime = runtimeWith(home, env(workspace));
		await runtime.routing.select({ session: "team", cwd: workspace });
		// Bind once: its capture stays on the team graph after it moves.
		expect((await runtime.routing.select({ session: "team", cwd: outside })).store.config.graph).toBe("acme/team");
		expect((await runtime.routing.select({ cwd: outside })).store.config.graph).toBeUndefined();
		// A personal session there does not make it ambiguous.
		await runtime.routing.select({ session: "private", cwd: outside });
		expect((await runtime.routing.select({ cwd: outside })).store.config.graph).toBeUndefined();
		expect(await runtime.status({ cwd: outside })).toMatchObject({ graph: "personal" });
	});

	it("an unresolved path is placed by its nearest existing ancestor's real path, never a lexical team file past a symlink (grok r2 2)", async () => {
		const { home, workspace } = await layout();
		const priv = join(home, "private"); const src = join(priv, "src"); mkdirSync(src, { recursive: true });
		writeFileSync(join(priv, ".loom.yml"), 'graph: ""\n');
		writeFileSync(join(workspace, ".loom.yml"), "graph: acme/other\n");
		symlinkSync(src, join(workspace, "escape"));
		const missing = join(workspace, "escape", "missing");
		for (const variables of [env(workspace), { LOOM_MEMORY_GRAPH: "acme/team" }]) {
			expect(decideGraph(missing, variables)).toMatchObject({ graph: null, source: ".loom.yml", file: join(priv, ".loom.yml") });
		}
		const runtime = runtimeWith(home, env(workspace));
		expect((await runtime.routing.select({ session: "m", cwd: missing })).store.config.graph).toBeUndefined();
		expect((await runtime.routing.select({ cwd: missing })).store.config.graph).toBeUndefined();
	});
});

describe("final re-review: receiptless lookups never answer an env graph (the cut)", () => {
	const env = (root: string) => ({ LOOM_MEMORY_GRAPH: "acme/team", LOOM_MEMORY_GRAPH_ROOT: root });

	it("a legacy personal binding keyed by a symlink path is not replaced by the env graph before its next hook (codex final 1, L3)", async () => {
		const { home, workspace } = await layout();
		const linked = join(home, "linked"); symlinkSync(workspace, linked);
		const runtime = runtimeWith(home, env(workspace));
		// A binding written before the ledger was keyed by real path: the symlink path, personal.
		(await runtime.routing.base()).db.prepare("INSERT INTO project_sessions(session,cwd,file,graph) VALUES ('legacy',?,NULL,NULL)").run(linked);
		expect((await runtime.routing.select({ cwd: linked })).store.config.graph).toBeUndefined();
		expect(await runtime.status({ cwd: linked })).toMatchObject({ graph: "personal", graph_source: "receiptless" });
		// Its own hook keeps it personal.
		expect((await runtime.routing.select({ session: "legacy", cwd: linked })).store.config.graph).toBeUndefined();
	});

	it("ROOT/missing/.. with a team session at ROOT answers personal: the realpath fails (codex final 2, F7)", async () => {
		const { home, workspace } = await layout();
		const runtime = runtimeWith(home, env(workspace));
		expect((await runtime.routing.select({ session: "team", cwd: workspace })).store.config.graph).toBe("acme/team");
		const tricky = `${workspace}/missing/..`;
		expect((await runtime.routing.select({ cwd: tricky })).store.config.graph).toBeUndefined();
		// With the receipt the team session keeps its graph.
		const team = await runtime.routing.select({ session: "team", cwd: workspace });
		const receipt = randomUUID();
		team.store.db.prepare("INSERT INTO receipts(id,session,context,offered) VALUES (?,?,'','[]')").run(receipt, "team");
		expect((await runtime.routing.select({ receipt, cwd: tricky })).store.config.graph).toBe("acme/team");
	});

	it("an unresolved path answers personal even when only a .loom.yml session matches it (the cut, F8)", async () => {
		const { home, workspace, outside } = await layout();
		writeFileSync(join(outside, ".loom.yml"), "graph: acme/a\n");
		const runtime = runtimeWith(home, env(workspace));
		expect((await runtime.routing.select({ session: "a", cwd: outside })).store.config.graph).toBe("acme/a");
		expect((await runtime.routing.select({ cwd: outside })).store.config.graph).toBe("acme/a");
		expect((await runtime.routing.select({ cwd: `${outside}/missing/..` })).store.config.graph).toBeUndefined();
	});

	it("an invalid variable gives a receiptless call personal memory instead of an error (the cut, F9)", async () => {
		const { home, workspace } = await layout();
		const runtime = runtimeWith(home, { LOOM_MEMORY_GRAPH: "Not A Slug", LOOM_MEMORY_GRAPH_ROOT: workspace });
		expect((await runtime.routing.select({ cwd: workspace })).store.config.graph).toBeUndefined();
		expect(await runtime.status({ cwd: workspace })).toMatchObject({ graph: "personal", graph_source: "receiptless" });
	});

	it("keys the ledger by real path: a receiptless call in the real folder follows a session that reached it through a symlink (B6)", async () => {
		const { home, workspace, outside } = await layout();
		const sub = join(outside, "sub"); mkdirSync(sub);
		writeFileSync(join(workspace, ".loom.yml"), "graph: acme/a\n");
		writeFileSync(join(outside, ".loom.yml"), "graph: acme/p\n");
		symlinkSync(sub, join(workspace, "lnk"));
		const runtime = runtimeWith(home, {});
		// Lexically ROOT/lnk/.. is the workspace (acme/a); really it is `outside`.
		expect((await runtime.routing.select({ session: "via-link", cwd: `${workspace}/lnk/..` })).store.config.graph).toBe("acme/a");
		expect((await runtime.routing.select({ cwd: outside })).store.config.graph).toBe("acme/a");
	});

	it("without the variable, receiptless calls are as before", async () => {
		const { home, workspace } = await layout();
		writeFileSync(join(workspace, ".loom.yml"), "graph: acme/a\n");
		const runtime = runtimeWith(home, {});
		await runtime.routing.select({ session: "a", cwd: workspace });
		expect((await runtime.routing.select({ cwd: workspace })).store.config.graph).toBe("acme/a");
		expect((await runtime.routing.select({ cwd: `${workspace}/missing/..` })).store.config.graph).toBe("acme/a");
	});
});

describe("session routing with LOOM_MEMORY_GRAPH", () => {
	it("binds a new session to the env graph and records where it came from", async () => {
		const { home, workspace } = await layout();
		writeFileSync(join(workspace, ".loom.yml"), "graph: acme/other\n");
		const runtime = runtimeWith(home, { LOOM_MEMORY_GRAPH: "acme/team", LOOM_MEMORY_GRAPH_ROOT: workspace });
		const selected = await runtime.routing.select({ session: "s1", cwd: workspace });
		expect(selected.store.config.graph).toBe("acme/team");
		expect(selected.project).toMatchObject({ graph: "acme/team", source: "env", file: join(workspace, ".loom.yml") });
		expect(await binding(runtime, "s1")).toMatchObject({ graph: "acme/team", source: "env" });
		// With the turn's receipt (hooks inject one every turn), status shows the session's graph.
		const receipt = randomUUID();
		selected.store.db.prepare("INSERT INTO receipts(id,session,context,offered) VALUES (?,?,'','[]')").run(receipt, "s1");
		const status = await runtime.status({ receipt, cwd: workspace }) as Record<string, unknown>;
		expect(status).toMatchObject({ graph: "acme/team", graph_source: "env" });
		expect(String(status.graph_source_detail)).toContain("LOOM_MEMORY_GRAPH");
		// Without it, the cut: never the env graph.
		expect(await runtime.status({ cwd: workspace })).toMatchObject({ graph: "personal", graph_source: "receiptless" });
	});

	it("keeps a running session's graph when the variable changes (child processes, restarts)", async () => {
		const { home, workspace } = await layout();
		const first = runtimeWith(home, { LOOM_MEMORY_GRAPH: "acme/team", LOOM_MEMORY_GRAPH_ROOT: workspace });
		await first.routing.select({ session: "pinned", cwd: workspace });
		first.close();
		const later = runtimeWith(home, { LOOM_MEMORY_GRAPH: "acme/else", LOOM_MEMORY_GRAPH_ROOT: workspace });
		expect((await later.routing.select({ session: "pinned", cwd: workspace })).store.config.graph).toBe("acme/team");
		expect((await later.routing.select({ session: "fresh", cwd: workspace })).store.config.graph).toBe("acme/else");
	});

	it("does not re-route an inherited variable into a privacy-pinned directory outside the root", async () => {
		const { home, workspace, outside } = await layout("acme/config-default");
		writeFileSync(join(outside, ".loom.yml"), 'graph: ""\n');
		const runtime = runtimeWith(home, { LOOM_MEMORY_GRAPH: "acme/team", LOOM_MEMORY_GRAPH_ROOT: workspace });
		const selected = await runtime.routing.select({ session: "child", cwd: outside });
		expect(selected.store.config.graph).toBeUndefined();
		expect(await binding(runtime, "child")).toMatchObject({ graph: null, source: ".loom.yml" });
		const status = await runtime.status({ cwd: outside }) as Record<string, unknown>;
		expect(status).toMatchObject({ graph: "personal", graph_source: ".loom.yml" });
		expect(String(status.graph_source_detail)).toContain("outside");
	});

	it("routes an empty value to personal memory even when config.json names a graph", async () => {
		const { home, workspace } = await layout("acme/config-default");
		const runtime = runtimeWith(home, { LOOM_MEMORY_GRAPH: "", LOOM_MEMORY_GRAPH_ROOT: workspace });
		const selected = await runtime.routing.select({ session: "personal", cwd: workspace });
		expect(selected.store.config.graph).toBeUndefined();
		expect(await binding(runtime, "personal")).toMatchObject({ graph: null, source: "env" });
	});

	it("pauses capture on a malformed slug without writing a binding", async () => {
		const { home, workspace } = await layout();
		const runtime = runtimeWith(home, { LOOM_MEMORY_GRAPH: "Not A Slug", LOOM_MEMORY_GRAPH_ROOT: workspace });
		await expect(runtime.routing.select({ session: "bad", cwd: workspace })).rejects.toThrow("LOOM_MEMORY_GRAPH");
		expect(await binding(runtime, "bad")).toBeUndefined();
		runtime.close();
		// The next hook, once the launcher sets a valid value, binds the session normally.
		const fixed = runtimeWith(home, { LOOM_MEMORY_GRAPH: "acme/team", LOOM_MEMORY_GRAPH_ROOT: workspace });
		expect((await fixed.routing.select({ session: "bad", cwd: workspace })).store.config.graph).toBe("acme/team");
	});

	it("keeps a pre-upgrade session in its original graph whatever the variable says", async () => {
		const { home, workspace } = await layout();
		const runtime = runtimeWith(home, { LOOM_MEMORY_GRAPH: "Not A Slug", LOOM_MEMORY_GRAPH_ROOT: workspace });
		(await runtime.getStore()).source("existing", "");
		expect((await runtime.routing.select({ session: "existing", cwd: workspace })).store.config.graph).toBeUndefined();
		expect(await binding(runtime, "existing")).toMatchObject({ graph: null, source: "default" });
	});

	it("gives a receiptless call personal memory where a new session would get the env graph (the cut)", async () => {
		const { home, workspace } = await layout("acme/config-default");
		const runtime = runtimeWith(home, { LOOM_MEMORY_GRAPH: "acme/team", LOOM_MEMORY_GRAPH_ROOT: workspace });
		expect((await runtime.routing.select({ cwd: workspace })).store.config.graph).toBeUndefined();
		const status = await runtime.status({ cwd: workspace }) as Record<string, unknown>;
		expect(status).toMatchObject({ graph: "personal", graph_source: "receiptless" });
		expect(String(status.graph_source_detail)).toContain("receipt");
	});

	it("reads a binding made before sources were recorded as before: its .loom.yml, else the default", async () => {
		const { home, workspace, outside } = await layout();
		writeFileSync(join(workspace, ".loom.yml"), "graph: acme/team\n");
		const runtime = runtimeWith(home, {});
		const base = await runtime.routing.base();
		const insert = base.db.prepare("INSERT INTO project_sessions(session,cwd,file,graph) VALUES (?,?,?,?)");
		insert.run("old-file", workspace, join(workspace, ".loom.yml"), "acme/team");
		insert.run("old-default", outside, null, null);
		expect(await runtime.status({ cwd: workspace })).toMatchObject({ graph: "acme/team", graph_source: ".loom.yml" });
		expect(await runtime.status({ cwd: outside })).toMatchObject({ graph: "personal", graph_source: "default" });
	});

	it("reports today's sources without the variable", async () => {
		const { home, workspace, outside } = await layout();
		writeFileSync(join(workspace, ".loom.yml"), "graph: acme/team\n");
		const runtime = runtimeWith(home, {});
		await runtime.routing.select({ session: "a", cwd: workspace });
		await runtime.routing.select({ session: "b", cwd: outside });
		expect(await binding(runtime, "a")).toMatchObject({ graph: "acme/team", source: ".loom.yml" });
		expect(await binding(runtime, "b")).toMatchObject({ graph: null, source: "default" });
		expect(await runtime.status({ cwd: workspace })).toMatchObject({ graph: "acme/team", graph_source: ".loom.yml" });
		expect(await runtime.status({ cwd: outside })).toMatchObject({ graph: "personal", graph_source: "default" });
	});

	it("retains a non-member's forbidden uploads in the env graph, as for .loom.yml", async () => {
		const { home, workspace } = await layout();
		const graphs: Array<string | null> = [];
		const fetcher = (async (_url, init) => { graphs.push(new Headers(init?.headers).get("x-loom-graph")); return new Response("denied", { status: 403 }); }) as typeof fetch;
		const runtime = runtimeWith(home, { LOOM_MEMORY_GRAPH: "acme/forbidden", LOOM_MEMORY_GRAPH_ROOT: workspace }, fetcher);
		const { store } = await runtime.routing.select({ session: "denied", cwd: workspace });
		await handleHook(store, { session_id: "denied", hook_event_name: "Stop" }, fetcher);
		await runtime.pump(true);
		expect(graphs).toEqual(["acme/forbidden"]);
		expect(store.status()).toMatchObject({ queue: { events: 1 }, delivery: { failures: 1 } });
		expect((await runtime.routing.base()).status()).toMatchObject({ queue: { events: 0 } });
	});

	it("says the env pinned the graph in the session orientation", async () => {
		const { home, workspace } = await layout();
		const runtime = runtimeWith(home, { LOOM_MEMORY_GRAPH: "acme/team", LOOM_MEMORY_GRAPH_ROOT: workspace });
		const { store, project } = await runtime.routing.select({ session: "o", cwd: workspace });
		const orientation = sessionOrientation(store, project, { notifications: { session_start: true } });
		expect(orientation.additionalContext).toContain("LOOM_MEMORY_GRAPH");
		expect(orientation.systemMessage).toContain("LOOM_MEMORY_GRAPH");
	});

	it("records a switch to the graph an env-routed session already has as pinned by .loom.yml", async () => {
		const { home, workspace } = await layout();
		const runtime = runtimeWith(home, { LOOM_MEMORY_GRAPH: "acme/team", LOOM_MEMORY_GRAPH_ROOT: workspace });
		await runtime.routing.select({ session: "keep", cwd: workspace });
		const result = await runtime.routing.switchGraph({ session: "keep", cwd: workspace }, "acme/team") as Record<string, unknown>;
		expect(result).toMatchObject({ switched: false });
		expect(await binding(runtime, "keep")).toMatchObject({ graph: "acme/team", source: ".loom.yml" });
	});

	it("records a switch of an env-routed session as pinned by .loom.yml, and says new sessions still follow the variable", async () => {
		const { home, workspace } = await layout();
		const runtime = runtimeWith(home, { LOOM_MEMORY_GRAPH: "acme/team", LOOM_MEMORY_GRAPH_ROOT: workspace });
		await runtime.routing.select({ session: "sw", cwd: workspace });
		const result = await runtime.routing.switchGraph({ session: "sw", cwd: workspace }, "acme/b") as Record<string, unknown>;
		expect(await binding(runtime, "sw")).toMatchObject({ graph: "acme/b", source: ".loom.yml" });
		expect(String(result.note)).toContain("LOOM_MEMORY_GRAPH");
		const same = await runtime.routing.switchGraph({ session: "sw", cwd: workspace }, "acme/b") as Record<string, unknown>;
		expect(same).toMatchObject({ switched: false });
		expect((await runtime.routing.select({ session: "next", cwd: workspace })).store.config.graph).toBe("acme/team");
	});
});
