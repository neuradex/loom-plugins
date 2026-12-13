import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resolveProject } from "../src/agent/project.js";
import { saveConfig } from "../src/agent/config.js";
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

it("memory_status in a cwd whose sessions went to two graphs still reports every graph and says why it could not choose", async () => {
	// Production (bmax, 2026-12-13): a bot directory had sessions captured to personal before
	// .loom.yml pinned the team graph. With recall down no receipt exists, and status answered
	// only "temporarily unavailable", hiding both the reason and the per-graph recall state.
	const home = scratch(); await saveConfig({ token: "fixture", url: "http://127.0.0.1:9" }, home);
	const runtime = createRuntime(home, (async () => Response.json({ ok: true })) as typeof fetch); cleanup.push(() => runtime.close());
	const base = await runtime.routing.base();
	const insert = base.db.prepare("INSERT INTO project_sessions(session,cwd,file,graph) VALUES (?,?,?,?)");
	insert.run("before-pin", home, null, null);
	insert.run("after-pin", home, join(home, ".loom.yml"), "neuradex");
	const [a, b] = InMemoryTransport.createLinkedPair(); const client = new Client({ name: "status", version: "1" });
	await runtime.server.connect(a); await client.connect(b); cleanup.push(() => client.close());

	const result = await client.callTool({ name: "memory_status", arguments: { cwd: home } });
	expect(result.isError).toBeUndefined();
	const status = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
	expect(status.graph).toBeNull();
	expect(status.selection.error).toContain("Multiple Loom session graphs exist here");
	expect(status.graphs.map((g: { graph: string }) => g.graph).sort()).toEqual(["neuradex", "personal"]);
});
