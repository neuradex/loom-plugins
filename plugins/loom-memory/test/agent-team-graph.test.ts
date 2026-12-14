import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resolveProject } from "../src/agent/project.js";
import { accountKey, readConfig, saveConfig } from "../src/agent/config.js";
import { mkdirSync } from "node:fs";
import { createRuntime } from "../src/agent/runtime.js";
import { resolveGraphTarget } from "../src/agent/graphs.js";

/* A member (not an owner) of an organization records team work: the organization's team graph
 * is listed, switch_graph takes the organization name, .loom.yml gets the slug Loom CLI reads,
 * and capture/recall route to it. A member's create attempt surfaces the server's pointer to it. */

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
function scratch() {
	const home = mkdtempSync(join(tmpdir(), "loom-team-"));
	cleanup.push(() => rmSync(home, { recursive: true, force: true }));
	return home;
}

const NEURADEX = { id: "db753701-85ee-4a28-8579-15b6d3c67254", name: "Neuradex", kind: "team" };
const LISTED = [
	{ id: "u1", kind: "personal", slug: null, name: "me", isOrgDefault: false, label: "Personal", organization: { id: "p1", name: "me", kind: "personal" } },
	{ id: "t1", kind: "shared", slug: "neuradex", name: "Neuradex", isOrgDefault: true, label: "Neuradex (team)", organization: NEURADEX },
	{ id: "c1", kind: "shared", slug: "lawfirm-offer", name: "lawfirm", isOrgDefault: false, label: "lawfirm-offer (Neuradex)", organization: NEURADEX },
];

describe("resolveGraphTarget", () => {
	it("a slug wins, an organization name selects its team graph, personal is null", () => {
		expect(resolveGraphTarget("lawfirm-offer", LISTED)).toBe("lawfirm-offer");
		expect(resolveGraphTarget("Neuradex", LISTED)).toBe("neuradex");
		expect(resolveGraphTarget("org:neuradex", LISTED)).toBe("neuradex");
		expect(resolveGraphTarget(NEURADEX.id, LISTED)).toBe("neuradex");
		expect(resolveGraphTarget("personal", LISTED)).toBeNull();
		expect(resolveGraphTarget("", LISTED)).toBeNull();
	});

	it("an unknown name fails and lists what is accessible, labels included", () => {
		expect(() => resolveGraphTarget("Acme", LISTED)).toThrow(/not an accessible.*neuradex — Neuradex \(team\).*No configuration was changed/);
	});

	it("an old server without team-graph fields still switches by slug", () => {
		const old = [{ id: "u1", kind: "personal", slug: null }, { id: "t1", kind: "shared", slug: "acme/b" }];
		expect(resolveGraphTarget("acme/b", old)).toBe("acme/b");
		expect(() => resolveGraphTarget("Acme", old)).toThrow(/not an accessible/);
	});
});

it("a member switches to the team graph by organization name, end to end through the tools", async () => {
	const home = scratch(); await saveConfig({ token: "fixture", url: "http://127.0.0.1:9" }, home);
	const file = join(home, ".loom.yml"); writeFileSync(file, "# team settings\nnotifications:\n  recall_errors: false\n");
	const fetcher = (async (url, init) => {
		const path = new URL(String(url)).pathname;
		if (path === "/mcp") return Response.json({ result: { content: [{ type: "text", text: JSON.stringify({ graphs: LISTED }) }] } });
		if (path.endsWith("/graphs") && init?.method === "POST") {
			return Response.json({ error: "owner_required", message: "Only organization owners can create graphs. Every member can already read and write this organization's team graph 'neuradex' — switch to it.", team_graph: { id: "t1", slug: "neuradex" } }, { status: 403 });
		}
		return Response.json({ ok: true });
	}) as typeof fetch;
	const runtime = createRuntime(home, fetcher); cleanup.push(() => runtime.close());
	const [a, b] = InMemoryTransport.createLinkedPair(); const client = new Client({ name: "team", version: "1" });
	await runtime.server.connect(a); await client.connect(b); cleanup.push(() => client.close());

	const listed = await client.callTool({ name: "list_graphs", arguments: {} });
	expect(JSON.stringify(listed.content)).toContain("Neuradex (team)");

	// The member tries to create first (what the agent did in production): the refusal names the team graph.
	const created = await client.callTool({ name: "create_graph", arguments: { organization_id: NEURADEX.id, slug: "genchona", name: "Genchona" } });
	expect(created.isError).toBe(true);
	expect(JSON.stringify(created.content)).toContain("team graph 'neuradex'");

	const switched = await client.callTool({ name: "switch_graph", arguments: { session_id: "member-session", cwd: home, graph: "Neuradex" } });
	expect(switched.isError).toBeUndefined();
	expect(resolveProject(home).graph).toBe("neuradex");
	expect(readFileSync(file, "utf8")).toContain("# team settings");
	// Capture and recall for this session now go to the team graph (it is the X-Loom-Graph the Memory API sees).
	expect((await runtime.routing.select({ session: "member-session" })).store.config.graph).toBe("neuradex");

	const back = await client.callTool({ name: "switch_graph", arguments: { session_id: "member-session", cwd: home, graph: "personal" } });
	expect(back.isError).toBeUndefined();
	expect(resolveProject(home).graph).toBeNull();
});

describe("a directory whose sessions went to two graphs", () => {
	// Production (bmax, 2026-12-13): bot directories had sessions captured to personal before
	// .loom.yml pinned the team graph. With recall down no receipt exists, and status answered
	// only "temporarily unavailable", hiding the reason and each graph's recall state.
	async function mixed(oauth?: Record<string, unknown>) {
		const home = scratch();
		await saveConfig({ token: "fixture", url: "http://127.0.0.1:9", ...(oauth ? { userId: "11111111-1111-4111-8111-111111111111", oauth } : {}) }, home);
		writeFileSync(join(home, ".loom.yml"), "graph: neuradex\n");
		const runtime = createRuntime(home, (async () => Response.json({ ok: true })) as typeof fetch); cleanup.push(() => runtime.close());
		const base = await runtime.routing.base();
		const insert = base.db.prepare("INSERT INTO project_sessions(session,cwd,file,graph) VALUES (?,?,?,?)");
		insert.run("before-pin", home, null, null);
		insert.run("after-pin", home, join(home, ".loom.yml"), "neuradex");
		// Another project's session: its graph is the account's, not this directory's.
		insert.run("elsewhere", join(home, "other-project"), null, "lawfirm-offer");
		const team = (await runtime.routing.all()).find(store => store.config.graph === "neuradex")!;
		base.set("recall", { status: "ok", failures: 0, lastSuccessAt: 1 });
		team.set("recall", { status: "unavailable", failures: 7, lastError: { kind: "timeout" } });
		const [a, b] = InMemoryTransport.createLinkedPair(); const client = new Client({ name: "status", version: "1" });
		await runtime.server.connect(a); await client.connect(b); cleanup.push(() => client.close());
		const call = async (name: string, args: Record<string, unknown>) => {
			const result = await client.callTool({ name, arguments: args });
			return { isError: result.isError, body: JSON.parse((result.content as Array<{ text: string }>)[0]!.text) };
		};
		return { home, call };
	}

	it("memory_status shows each graph's own recall, the pin, and why none was chosen, with nothing at the top level", async () => {
		const { home, call } = await mixed();
		const { isError, body } = await call("memory_status", { cwd: home });
		expect(isError).toBeUndefined();
		expect(body.graph).toBeNull();
		expect(body.recall).toBeUndefined();
		expect(body.queue).toBeUndefined();
		expect(body.project).toMatchObject({ file: join(home, ".loom.yml"), graph: "neuradex" });
		expect(body.selection.graphs).toEqual(["neuradex", "personal"]);
		expect(body.selection.error).toContain("more than one graph (neuradex, personal)");
		expect(body.graphs.map((g: { graph: string }) => g.graph).sort()).toEqual(["neuradex", "personal"]);
		const byGraph = Object.fromEntries(body.graphs.map((g: { graph: string; recall: unknown }) => [g.graph, g.recall]));
		expect(byGraph.personal).toMatchObject({ status: "ok" });
		expect(byGraph.neuradex).toMatchObject({ status: "unavailable", failures: 7 });
	});
	it("an unrelated graph's damaged database neither breaks nor joins this directory's status", async () => {
		const home = scratch(); await saveConfig({ token: "fixture", url: "http://127.0.0.1:9" }, home);
		const config = await readConfig(home);
		const damaged = join(home, "accounts", accountKey({ ...config, graph: "lawfirm-offer" }));
		mkdirSync(damaged, { recursive: true }); writeFileSync(join(damaged, "capture.sqlite"), "not a database");
		const runtime = createRuntime(home, (async () => Response.json({ ok: true })) as typeof fetch); cleanup.push(() => runtime.close());
		const base = await runtime.routing.base();
		const insert = base.db.prepare("INSERT INTO project_sessions(session,cwd,file,graph) VALUES (?,?,?,?)");
		insert.run("before-pin", home, null, null);
		insert.run("after-pin", home, null, "neuradex");
		insert.run("elsewhere", join(home, "other-project"), null, "lawfirm-offer");
		const status = await runtime.status({ cwd: home }) as { graphs: Array<{ graph: string }>; selection: { graphs: string[] } };
		expect(status.selection.graphs).toEqual(["neuradex", "personal"]);
		expect(status.graphs.map(g => g.graph).sort()).toEqual(["neuradex", "personal"]);
	});
	it("labels a null-graph session personal and shows the personal database, also when config.json names a graph", async () => {
		// Legacy enrollment: config.json carries graph acme, so the enrollment store is acme's,
		// while a session bound to no graph writes to the personal database.
		const home = scratch(); await saveConfig({ token: "fixture", url: "http://127.0.0.1:9", graph: "acme" }, home);
		const runtime = createRuntime(home, (async () => Response.json({ ok: true })) as typeof fetch); cleanup.push(() => runtime.close());
		const base = await runtime.routing.base();
		expect(base.config.graph).toBe("acme");
		const insert = base.db.prepare("INSERT INTO project_sessions(session,cwd,file,graph) VALUES (?,?,?,?)");
		insert.run("personal-session", home, null, null);
		insert.run("team-session", home, null, "neuradex");
		base.set("recall", { status: "unavailable", failures: 99 });
		const personal = (await runtime.routing.select({ session: "personal-session" })).store;
		expect(personal).not.toBe(base);
		personal.set("recall", { status: "ok", failures: 0, lastSuccessAt: 5 });
		const status = await runtime.status({ cwd: home }) as { graphs: Array<{ graph: string; recall?: unknown }> };
		const byGraph = Object.fromEntries(status.graphs.map(g => [g.graph, g.recall]));
		expect(Object.keys(byGraph).sort()).toEqual(["neuradex", "personal"]);
		expect(byGraph.personal).toMatchObject({ status: "ok", lastSuccessAt: 5 });
	});
	it("reports a damaged personal database instead of showing the enrollment store under personal", async () => {
		const home = scratch(); await saveConfig({ token: "fixture", url: "http://127.0.0.1:9", graph: "acme" }, home);
		const config = await readConfig(home);
		const damaged = join(home, "accounts", accountKey({ ...config, graph: undefined }));
		mkdirSync(damaged, { recursive: true }); writeFileSync(join(damaged, "capture.sqlite"), "not a database");
		const runtime = createRuntime(home, (async () => Response.json({ ok: true })) as typeof fetch); cleanup.push(() => runtime.close());
		const base = await runtime.routing.base();
		const insert = base.db.prepare("INSERT INTO project_sessions(session,cwd,file,graph) VALUES (?,?,?,?)");
		insert.run("personal-session", home, null, null);
		insert.run("team-session", home, null, "neuradex");
		const status = await runtime.status({ cwd: home }) as { graphs: Array<{ graph: string; error?: string; recall?: unknown }> };
		const personal = status.graphs.find(g => g.graph === "personal")!;
		expect(personal.error).toContain("could not be opened");
		expect(personal.recall).toBeUndefined();
	});
	it("lists selection.graphs and the status rows in the same locale-independent order", async () => {
		// Under da-DK collation "aa" sorts after "z"; a localeCompare ordering for one array and
		// a code-unit sort for the other made the two disagree.
		const original = String.prototype.localeCompare;
		String.prototype.localeCompare = function (this: string, other: string) { return original.call(this, other, "da-DK"); } as typeof original;
		try {
			const home = scratch(); await saveConfig({ token: "fixture", url: "http://127.0.0.1:9" }, home);
			const runtime = createRuntime(home, (async () => Response.json({ ok: true })) as typeof fetch); cleanup.push(() => runtime.close());
			const base = await runtime.routing.base();
			const insert = base.db.prepare("INSERT INTO project_sessions(session,cwd,file,graph) VALUES (?,?,?,?)");
			insert.run("p", home, null, null);
			insert.run("a", home, null, "aarhus");
			insert.run("z", home, null, "zeta");
			const status = await runtime.status({ cwd: home }) as { graphs: Array<{ graph: string }>; selection: { graphs: string[] } };
			expect(status.selection.graphs).toEqual(["aarhus", "personal", "zeta"]);
			expect(status.graphs.map(g => g.graph)).toEqual(status.selection.graphs);
		} finally { String.prototype.localeCompare = original; }
	});
	it("keeps the selection and graphs when the account must reconnect", async () => {
		const { home, call } = await mixed({ refreshToken: "r", expiresAt: Date.now() + 3_600_000, needsReconnect: true });
		const { body } = await call("memory_status", { cwd: home });
		expect(body.connection).toBe("authentication_required");
		expect(body.selection.graphs).toEqual(["neuradex", "personal"]);
		expect(body.graphs).toHaveLength(2);
	});
	it("keeps the selection and graphs when the account must reconnect and the auth lock is busy", async () => {
		const { home, call } = await mixed({ refreshToken: "r", expiresAt: Date.now() + 3_600_000, needsReconnect: true });
		mkdirSync(join(home, "auth.lock"));
		const { isError, body } = await call("memory_status", { cwd: home });
		expect(isError).toBeUndefined();
		expect(body.connection).toBe("authentication_required");
		expect(body.selection.graphs).toEqual(["neuradex", "personal"]);
		expect(body.graphs).toHaveLength(2);
		expect(body.request).toBeNull();
		expect(body.login).toContain("not signed in");
	}, 20_000);
	it("an unknown receipt is reported as such, not as a fallback status", async () => {
		const { call } = await mixed();
		const { isError, body } = await call("memory_status", { receipt: "00000000-0000-4000-8000-000000000000" });
		expect(isError).toBe(true);
		expect(body.error).toContain("receipt was not found");
	});
	it("prepare_bug_report without scope still says which input is missing", async () => {
		const { call } = await mixed();
		const { isError, body } = await call("prepare_bug_report", { title: "t", body: "b" });
		expect(isError).toBe(true);
		expect(body.error).toContain("Pass the current Loom receipt or an absolute project cwd");
	});
});
