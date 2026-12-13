import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { NotConnectedError, saveConfig } from "../src/agent/config.js";
import { createAgentServer, HEARTBEAT_META } from "../src/agent/server.js";
import { connectionHook, createRuntime } from "../src/agent/runtime.js";
import { AuthBusyError, AuthLockFaultError, authLock } from "../src/agent/auth.js";
import { resolveProject } from "../src/agent/project.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
function scratch() {
	const home = mkdtempSync(join(tmpdir(), "loom-deadline-"));
	cleanup.push(() => rmSync(home, { recursive: true, force: true }));
	return home;
}
async function connect(server: McpServer): Promise<Client> {
	const [a, b] = InMemoryTransport.createLinkedPair(); const client = new Client({ name: "test", version: "1" });
	await server.connect(a); await client.connect(b); cleanup.push(() => client.close());
	return client;
}
const body = (result: any) => JSON.parse(result.content[0].text);
/** Signed in once, now needing reconnection, with one collected event queued: the rows a
 * heartbeat must still return. */
async function reconnecting(home: string) {
	await saveConfig({ token: "fixture", userId: "db753701-85ee-4a28-8579-15b6d3c67254", url: "http://127.0.0.1:9",
		oauth: { refreshToken: "r", expiresAt: Date.now() + 3_600_000, needsReconnect: true } }, home);
	const runtime = createRuntime(home); cleanup.push(() => runtime.close());
	const store = await runtime.routing.base();
	const source = store.source("s", join(home, "t.jsonl"));
	store.transaction(() => store.append(source, { idempotency_key: "k1", actor_type: "user", type: "message", content: "x", metadata: {} }));
	return runtime;
}

describe("sign-in guidance against the tool deadline", () => {
	it("answers with the timeout when guidance that started in time blocks the event loop past the deadline", async () => {
		const source = async () => { throw new NotConnectedError(); };
		// Started before the 50 ms deadline, it holds the loop until 205 ms and then wins the race.
		const notSignedIn = async () => { const until = Date.now() + 205; while (Date.now() < until) { /* busy */ } return "open this link"; };
		const client = await connect(createAgentServer(source as never, fetch, undefined, notSignedIn, { toolDeadlineMs: 50 }));
		const result = await client.callTool({ name: "memory_search", arguments: { query: "q" } });
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).not.toContain("open this link");
		expect(JSON.stringify(result.content)).toContain("within 0.05 s");
	});
});

describe("memory_status when the connect_collector request cannot be prepared", () => {
	it("says a data directory that cannot hold connection.json is not a busy lock, and names no request", async () => {
		const home = scratch();
		mkdirSync(join(home, "connection.json"));
		const runtime = createRuntime(home); cleanup.push(() => runtime.close());
		const client = await connect(runtime.server);
		const result = await client.callTool({ name: "memory_status", arguments: {} });
		expect(result.isError).toBeUndefined();
		const status = body(result);
		expect(status).toMatchObject({ connection: "authentication_required", request: null });
		expect(status.request_error).not.toContain("busy");
		expect(status.request_error).toContain("Retrying will not help");
		// No link and no request: the guidance does not tell the agent to pass one.
		expect(status.login).not.toContain("with memory_status's request");
		expect(status.login).toContain("only once memory_status returns a request");
	});
	it("still calls a held auth lock busy, and names no request", async () => {
		const home = scratch();
		mkdirSync(join(home, "auth.lock"));
		const runtime = createRuntime(home); cleanup.push(() => runtime.close());
		const client = await connect(runtime.server);
		const status = body(await client.callTool({ name: "memory_status", arguments: {} }));
		expect(status.request).toBeNull();
		expect(status.request_error).toContain("busy");
		expect(status.login).not.toContain("with memory_status's request");
	}, 20_000);
	it("keeps the heartbeat's collected rows, inside the 2 s lock wait, when the auth lock is held", async () => {
		const home = scratch();
		const runtime = await reconnecting(home);
		mkdirSync(join(home, "auth.lock"));
		const client = await connect(runtime.server);
		const began = Date.now();
		const result = await client.callTool({ name: "memory_status", arguments: {}, _meta: { [HEARTBEAT_META]: true } });
		// The lock wait is 2 s; the rest of the call is local work.
		expect(Date.now() - began).toBeLessThan(2_300);
		expect(result.isError).toBeUndefined();
		const status = body(result);
		expect(status).toMatchObject({ connection: "authentication_required", request: null, queue: { events: 1 } });
		expect(status.request_error).toContain("busy");
	}, 20_000);
	it("keeps the heartbeat's collected rows when the request fails for good", async () => {
		const home = scratch();
		const runtime = await reconnecting(home);
		mkdirSync(join(home, "connection.json"));
		const client = await connect(runtime.server);
		const result = await client.callTool({ name: "memory_status", arguments: {}, _meta: { [HEARTBEAT_META]: true } });
		expect(result.isError).toBeUndefined();
		expect(body(result)).toMatchObject({ connection: "authentication_required", request: null, queue: { events: 1 } });
	});
	it("says a regular file at auth.lock is an on-disk fault, not a busy lock, without waiting", async () => {
		const home = scratch();
		writeFileSync(join(home, "auth.lock"), "");
		const runtime = createRuntime(home); cleanup.push(() => runtime.close());
		const client = await connect(runtime.server);
		const began = Date.now();
		const status = body(await client.callTool({ name: "memory_status", arguments: {}, _meta: { [HEARTBEAT_META]: true } }));
		expect(Date.now() - began).toBeLessThan(1_000);
		expect(status.request).toBeNull();
		expect(status.request_error).not.toContain("busy");
		expect(status.request_error).toContain("not a lock directory");
		expect(status.request_error).toContain("Retrying will not help");
	});
});

describe("the auth lock", () => {
	it("stops waiting by the end of its wait, not after", async () => {
		const home = scratch();
		mkdirSync(join(home, "auth.lock"));
		const began = Date.now();
		await expect(authLock(home, async () => "taken", 2_000)).rejects.toBeInstanceOf(AuthBusyError);
		const waited = Date.now() - began;
		expect(waited).toBeLessThanOrEqual(2_000);
		expect(waited).toBeGreaterThanOrEqual(1_900);
	});
	it("takes over at once from a holder that exited", async () => {
		const home = scratch();
		mkdirSync(join(home, "auth.lock"));
		// No process has this PID (Linux caps PIDs at 2^22).
		writeFileSync(join(home, "auth.lock", "pid"), String(2 ** 22 + 7));
		const began = Date.now();
		expect(await authLock(home, async () => "taken", 2_000)).toBe("taken");
		expect(Date.now() - began).toBeLessThan(500);
	});
	it("still waits for a holder that is alive", async () => {
		const home = scratch();
		mkdirSync(join(home, "auth.lock"));
		writeFileSync(join(home, "auth.lock", "pid"), String(process.pid));
		await expect(authLock(home, async () => "taken", 300)).rejects.toBeInstanceOf(AuthBusyError);
	});
	it("refuses a regular file at auth.lock as a fault and leaves it", async () => {
		const home = scratch();
		writeFileSync(join(home, "auth.lock"), "not a lock");
		await expect(authLock(home, async () => "taken", 2_000)).rejects.toBeInstanceOf(AuthLockFaultError);
		await expect(authLock(home, async () => "taken", 2_000)).rejects.not.toBeInstanceOf(AuthBusyError);
	});
});

describe("the session hook when the connect_collector request cannot be prepared", () => {
	it("names no request when there is no link and none was prepared", async () => {
		const home = scratch();
		mkdirSync(join(home, "connection.json"));
		const hook = await connectionHook({ hook_event_name: "SessionStart" }, home);
		const context = String((hook.hookSpecificOutput as { additionalContext: string }).additionalContext);
		expect(context).not.toContain("with memory_status's request");
		expect(context).not.toContain("the request memory_status returns");
		expect(context).not.toContain("Request:");
		expect(context).toContain("only once memory_status returns a request");
	});
	it("still passes a request that was prepared", async () => {
		const home = scratch();
		const hook = await connectionHook({ hook_event_name: "SessionStart" }, home);
		const context = String((hook.hookSpecificOutput as { additionalContext: string }).additionalContext);
		expect(context).toContain("Request:");
		expect(context).not.toContain("only once memory_status returns a request");
	});
});

describe("graph tools against the tool deadline", () => {
	const LISTED = [{ id: "u1", kind: "personal", slug: null }, { id: "t1", kind: "shared", slug: "neuradex" }];
	// A server that answers after 600 ms and ignores the abort: only the deadline can end the call.
	const slow = (async () => {
		await new Promise(resolve => setTimeout(resolve, 600));
		return Response.json({ result: { content: [{ type: "text", text: JSON.stringify({ graphs: LISTED }) }] } });
	}) as typeof fetch;
	it.each([
		["list_graphs", {}, "Retry shortly"],
		["list_graph_organizations", {}, "Retry shortly"],
		["create_graph", { organization_id: "db753701-85ee-4a28-8579-15b6d3c67254", slug: "x", name: "X" }, "check list_graphs before retrying"],
	])("%s answers within its deadline", async (name, args, tail) => {
		const home = scratch(); await saveConfig({ token: "fixture", url: "http://127.0.0.1:9" }, home);
		const runtime = createRuntime(home, slow, { toolDeadlineMs: 200 }); cleanup.push(() => runtime.close());
		const client = await connect(runtime.server);
		const began = Date.now();
		const result = await client.callTool({ name, arguments: args });
		expect(Date.now() - began).toBeLessThan(500);
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("within 0.2 s");
		expect(JSON.stringify(result.content)).toContain(tail);
	});
	it("switch_graph answers within its deadline and does not switch afterwards", async () => {
		const home = scratch(); await saveConfig({ token: "fixture", url: "http://127.0.0.1:9" }, home);
		writeFileSync(join(home, ".loom.yml"), "# settings\n");
		const runtime = createRuntime(home, slow, { toolDeadlineMs: 200 }); cleanup.push(() => runtime.close());
		const client = await connect(runtime.server);
		const result = await client.callTool({ name: "switch_graph", arguments: { session_id: "s", cwd: home, graph: "neuradex" } });
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("within 0.2 s");
		await new Promise(resolve => setTimeout(resolve, 700));
		expect(resolveProject(home).graph).not.toBe("neuradex");
	});
	it("switch_graph that reached the capture lock before the deadline does not switch once let in after it", async () => {
		const home = scratch(); await saveConfig({ token: "fixture", url: "http://127.0.0.1:9" }, home);
		writeFileSync(join(home, ".loom.yml"), "# settings\n");
		const fast = (async () => Response.json({ result: { content: [{ type: "text", text: JSON.stringify({ graphs: LISTED }) }] } })) as typeof fetch;
		const runtime = createRuntime(home, fast, { toolDeadlineMs: 250 }); cleanup.push(() => runtime.close());
		// A live holder: this process.
		const lock = join(home, "capture.lock");
		mkdirSync(lock); writeFileSync(join(lock, "pid"), String(process.pid));
		const client = await connect(runtime.server);
		const began = Date.now();
		const result = await client.callTool({ name: "switch_graph", arguments: { session_id: "s", cwd: home, graph: "neuradex" } });
		expect(Date.now() - began).toBeLessThan(500);
		expect(JSON.stringify(result.content)).toContain("within 0.25 s");
		rmSync(lock, { recursive: true, force: true });
		await new Promise(resolve => setTimeout(resolve, 400));
		expect(resolveProject(home).graph).not.toBe("neuradex");
		const base = await runtime.routing.base();
		expect(base.db.prepare("SELECT graph FROM project_sessions WHERE session='s'").get()).toBeUndefined();
		expect(base.db.prepare("SELECT session FROM graph_switches").all()).toEqual([]);
	});
	it("switch_graph still switches when the capture lock is let go before the deadline", async () => {
		const home = scratch(); await saveConfig({ token: "fixture", url: "http://127.0.0.1:9" }, home);
		writeFileSync(join(home, ".loom.yml"), "# settings\n");
		const fast = (async () => Response.json({ result: { content: [{ type: "text", text: JSON.stringify({ graphs: LISTED }) }] } })) as typeof fetch;
		const runtime = createRuntime(home, fast, { toolDeadlineMs: 2_000 }); cleanup.push(() => runtime.close());
		const lock = join(home, "capture.lock");
		mkdirSync(lock); writeFileSync(join(lock, "pid"), String(process.pid));
		setTimeout(() => rmSync(lock, { recursive: true, force: true }), 200);
		const client = await connect(runtime.server);
		const result = await client.callTool({ name: "switch_graph", arguments: { session_id: "s", cwd: home, graph: "neuradex" } });
		expect(result.isError).toBeFalsy();
		expect(resolveProject(home).graph).toBe("neuradex");
	});
	it("answers with the timeout when sign-in guidance runs past the deadline", async () => {
		const home = scratch();
		// Not signed in, and the login listener's wait is longer than the deadline.
		const launch = () => undefined;
		const runtime = createRuntime(home, fetch, { toolDeadlineMs: 200, launch, loginWaitMs: 2_000 }); cleanup.push(() => runtime.close());
		const client = await connect(runtime.server);
		const began = Date.now();
		const result = await client.callTool({ name: "list_graphs", arguments: {} });
		expect(Date.now() - began).toBeLessThan(1_000);
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("within 0.2 s");
	});
});
