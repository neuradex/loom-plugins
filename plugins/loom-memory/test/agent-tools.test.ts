import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Store } from "../src/agent/store.js";
import { NotConnectedError, validateConfig } from "../src/agent/config.js";
import { handleHook, RECALL_TIMEOUT_MESSAGE } from "../src/agent/hooks.js";
import { createAgentServer, deliverUsage } from "../src/agent/server.js";
import { saveConfig } from "../src/agent/config.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { TOOL_DEADLINE_MS } from "../src/agent/failure.js";
import { SUPERVISOR_REQUEST_TIMEOUT_MS } from "../src/agent/supervisor.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
async function fixture() {
	const home = mkdtempSync(join(tmpdir(), "loom-tools-test-")); cleanup.push(() => rmSync(home, { force: true, recursive: true }));
	const store = new Store(home, validateConfig({ token: "test-token", url: "http://127.0.0.1:9999" })); cleanup.push(() => store.close());
	const transcript = join(home, "session.jsonl"); writeFileSync(transcript, "");
	const requests: Array<{ path: string; body: any }> = [];
	const fetcher = (async (url, init) => {
		const path = new URL(String(url)).pathname; const body = JSON.parse(init!.body as string); requests.push({ path, body });
		if (path === "/retrieve") return Response.json({
			candidate_lines: ['<knowledge id="1">A past decision</knowledge>'], candidates: [{ ref: "kn:1", label: "A past decision" }],
		});
		if (path === "/retrieve/query") return Response.json({ results: [{ ref: "ep:2", snippet: "another experience" }] });
		if (path === "/retrieve/read") return Response.json({ results: [{ ref: "ep:2", content: "exact evidence" }] });
		return Response.json({ ok: true });
	}) as typeof fetch;
	const [a, b] = InMemoryTransport.createLinkedPair();
	const server = createAgentServer(store, fetcher); const client = new Client({ name: "test", version: "1" });
	await server.connect(a); await client.connect(b); cleanup.push(() => client.close());
	const input = { session_id: "session", transcript_path: transcript, hook_event_name: "UserPromptSubmit", prompt: "Help with the prior decision" };
	const response = await handleHook(store, input, fetcher);
	const context = (response.hookSpecificOutput as any).additionalContext as string;
	const receipt = context.match(/Receipt: ([\w-]+)/)![1]!;
	return { store, client, requests, fetcher, input, receipt, context };
}

describe("hook/MCP feedback loop", () => {
	it("injects a bounded context and keeps usage unknown until explicitly reported", async () => {
		const { store, requests, fetcher, input, context } = await fixture();
		expect(context).toContain("kn:1"); expect(context.length).toBeLessThan(10_000);
		await handleHook(store, { ...input, hook_event_name: "Stop" }, fetcher);
		await deliverUsage(store, fetcher);
		expect(requests.some((request) => request.path === "/ingest/picks")).toBe(false);
		expect(store.db.prepare("SELECT state FROM receipts").get()!.state).toBe("unknown");
	});
	it("records additional search/read exposure without automatically strengthening it", async () => {
		const { store, client, receipt, requests } = await fixture();
		await client.callTool({ name: "memory_search", arguments: { query: "more", receipt } });
		await client.callTool({ name: "memory_read", arguments: { refs: ["ep:2"], receipt } });
		expect(JSON.parse(store.db.prepare("SELECT offered FROM receipts WHERE id=?").get(receipt)!.offered as string)).toEqual(["kn:1", "ep:2"]);
		expect(requests.some((request) => request.path === "/ingest/picks")).toBe(false);
	});
	it("rejects refs not offered, then delivers a valid explicit report after Stop", async () => {
		const { store, client, receipt, requests, input, fetcher } = await fixture();
		const bad = await client.callTool({ name: "report_memory_use", arguments: { receipt, picked: ["kn:999"] } });
		expect(bad.isError).toBe(true);
		const good = await client.callTool({ name: "report_memory_use", arguments: { receipt, picked: ["kn:1"] } });
		expect(good.isError).toBeUndefined(); await deliverUsage(store, fetcher);
		expect(requests.some((request) => request.path === "/ingest/picks")).toBe(false);
		await handleHook(store, { ...input, hook_event_name: "Stop" }, fetcher);
		await deliverUsage(store, fetcher); await deliverUsage(store, fetcher);
		const picks = requests.filter((request) => request.path === "/ingest/picks");
		expect(picks).toHaveLength(1); expect(picks[0]!.body).toMatchObject({ picked: ["kn:1"], offered: ["kn:1"] });
	});
	it("preserves explicit empty reports separately from silence", async () => {
		const { store, client, receipt, requests, input, fetcher } = await fixture();
		await client.callTool({ name: "report_memory_use", arguments: { receipt, picked: [] } });
		await handleHook(store, { ...input, hook_event_name: "Stop" }, fetcher); await deliverUsage(store, fetcher);
		expect(requests.find((request) => request.path === "/ingest/picks")!.body.picked).toEqual([]);
	});
	it("does not retry ambiguous non-idempotent reinforcement", async () => {
		const { store, client, receipt, input, fetcher } = await fixture();
		await client.callTool({ name: "report_memory_use", arguments: { receipt, picked: ["kn:1"] } });
		await handleHook(store, { ...input, hook_event_name: "Stop" }, fetcher);
		let calls = 0; const broken = (async () => { calls++; throw new Error("lost response after commit"); }) as typeof fetch;
		await deliverUsage(store, broken); await deliverUsage(store, broken);
		expect(calls).toBe(1); expect(store.db.prepare("SELECT state FROM receipts").get()!.state).toBe("delivery_unknown");
	});
	it("drops staged usage on interruption, while leaving captured experiences alone", async () => {
		const { store, client, receipt, input, fetcher, requests } = await fixture();
		await client.callTool({ name: "report_memory_use", arguments: { receipt, picked: ["kn:1"] } });
		await handleHook(store, { ...input, hook_event_name: "Interrupt" }, fetcher);
		await handleHook(store, { ...input, hook_event_name: "Stop" }, fetcher); await deliverUsage(store, fetcher);
		expect(requests.some((request) => request.path === "/ingest/picks")).toBe(false);
	});
	it("preserves capture and unknown feedback across repeated recall failures, telling only the model", async () => {
		const { store, input, client, fetcher, requests } = await fixture();
		writeFileSync(input.transcript_path, '{"type":"user","message":{"role":"user","content":"experience"}}\n');
		for (let i = 0; i < 2; i++) {
			const result = await handleHook(store, input, (async () => { throw new Error("SECRET_TRANSPORT_CANARY"); }) as typeof fetch);
			// 人には何も出さず、モデルには分類だけを 1 行で伝える。例外メッセージは載せない。
			expect(result.systemMessage).toBeUndefined();
			expect(result.hookSpecificOutput).toMatchObject({ hookEventName: "UserPromptSubmit", additionalContext: expect.stringContaining("Loom recall failed on this turn (unavailable)") });
			expect(JSON.stringify(result)).not.toContain("SECRET_TRANSPORT_CANARY");
		}
		expect(store.batch()).toHaveLength(1);
		expect(store.status().recall).toMatchObject({ status: "unavailable", failures: 2, lastError: { kind: "unavailable" } });
		const status = await client.callTool({ name: "memory_status", arguments: {} });
		expect(JSON.stringify(status)).not.toContain("SECRET_TRANSPORT_CANARY");
		await handleHook(store, { ...input, hook_event_name: "Stop" }, fetcher);
		await deliverUsage(store, fetcher);
		expect(requests.some((r) => r.path === "/ingest/picks")).toBe(false);
		expect(store.db.prepare("SELECT state FROM receipts").all()).toEqual([{ state: "unknown" }]);
	});
	it("reloads YAML notification preferences and exposes failure/recovery diagnostics", async () => {
		const { store, input, fetcher } = await fixture();
		const settings = join(store.home, "settings.yaml");
		writeFileSync(settings, "notifications:\n  recall_errors: true\n");
		const failed = await handleHook(store, input, (async () => new Response("SECRET_BODY", { status: 503 })) as typeof fetch);
		expect(failed.systemMessage).toContain("Loom recall is unavailable");
		expect((failed.hookSpecificOutput as any).additionalContext).toContain("(HTTP 503)");
		expect(JSON.stringify(failed)).not.toContain("SECRET_BODY");
		expect(store.status().recall).toMatchObject({ status: "unavailable", lastError: { kind: "http", httpStatus: 503 } });
		expect(JSON.stringify(store.status())).not.toContain("SECRET_BODY");
		writeFileSync(settings, "notifications:\n  recall_errors: false\n");
		// timeout は recall_errors: false でも短い 1 行を人に出す (/retrieve の遅さを黙って隠さない)。
		const timedOut = await handleHook(store, input, (async () => { throw new DOMException("timeout", "TimeoutError"); }) as typeof fetch);
		expect(timedOut.systemMessage).toBe(RECALL_TIMEOUT_MESSAGE);
		expect((timedOut.hookSpecificOutput as any).additionalContext).toContain("(timeout)");
		expect(store.status().recall).toMatchObject({ status: "unavailable", lastError: { kind: "timeout" } });
		const recovered = await handleHook(store, input, fetcher);
		expect(recovered.systemMessage).toBeUndefined(); expect(recovered.hookSpecificOutput).toBeDefined();
		expect(store.status().recall).toMatchObject({ status: "ok", failures: 0, lastSuccessAt: expect.any(Number), lastFailureAt: expect.any(Number) });
	});
	it.each([
		["notifications: [SECRET_YAML", "invalid_yaml"],
		['notifications:\n  recall_errors: "false"\n', "invalid_settings"],
	])("keeps a broken settings file quiet without blocking capture (%s)", async (yaml, code) => {
		const { store, input } = await fixture();
		writeFileSync(join(store.home, "settings.yaml"), yaml);
		writeFileSync(input.transcript_path, '{"type":"user","message":{"role":"user","content":"retained"}}\n');
		const quiet = await handleHook(store, input, (async () => Response.json({ unexpected: true })) as typeof fetch);
		expect(quiet.systemMessage).toBeUndefined();
		expect((quiet.hookSpecificOutput as any).additionalContext).toContain("(invalid_response)");
		expect(store.status()).toMatchObject({ settingsError: code, notifications: { recall_errors: false }, recall: { lastError: { kind: "invalid_response" } } });
		expect(JSON.stringify(store.status())).not.toContain("SECRET_YAML");
		expect(store.batch()).toHaveLength(1);
	});
	it("captures a completed subagent without completing the parent's staged feedback", async () => {
		const { store, client, receipt, input, fetcher, requests } = await fixture();
		const path = `${input.transcript_path}.child`;
		const raw = JSON.stringify({ type: "assistant", message: { role: "assistant", content: "child's experience" } });
		writeFileSync(path, `${raw}\n`);
		await client.callTool({ name: "report_memory_use", arguments: { receipt, picked: ["kn:1"] } });
		await handleHook(store, { ...input, hook_event_name: "SubagentStop", agent_id: "child", agent_transcript_path: path }, fetcher);
		await deliverUsage(store, fetcher);
		expect(requests.some((request) => request.path === "/ingest/picks")).toBe(false);
		expect(store.db.prepare("SELECT state FROM receipts WHERE id=?").get(receipt)!.state).toBe("open");
		const episode = store.batch()[0]!;
		expect(JSON.parse(episode.body)).toMatchObject({ content: raw, metadata: { source_session_id: "session:agent:child" } });
		expect(store.sources().find((source) => source.session === "session:agent:child")!.ended).toBe(1);
	});
});

describe("when Loom does not answer", () => {
	// Production (2026-12-13): /retrieve/query hung server-side. The HTTP deadline equalled the
	// supervisor's, so the supervisor killed the worker and the agent read "The Loom worker
	// stopped responding". Each failure now gets wording that claims only what it shows.
	async function slow(fetcher: typeof fetch, toolDeadlineMs = 600, oauth = false) {
		const home = mkdtempSync(join(tmpdir(), "loom-slow-test-")); cleanup.push(() => rmSync(home, { force: true, recursive: true }));
		const config = oauth
			? { token: "old-token", url: "http://127.0.0.1:9999", userId: "11111111-1111-4111-8111-111111111111", oauth: { refreshToken: "r", expiresAt: Date.now() - 1000 } }
			: { token: "test-token", url: "http://127.0.0.1:9999" };
		await saveConfig(config, home);
		const store = new Store(home, validateConfig(config)); cleanup.push(() => store.close());
		const [a, b] = InMemoryTransport.createLinkedPair();
		const server = createAgentServer(store, fetcher, undefined, undefined, { toolDeadlineMs }); const client = new Client({ name: "test", version: "1" });
		await server.connect(a); await client.connect(b); cleanup.push(() => client.close());
		const call = async (name: string, args: Record<string, unknown>) => {
			const started = Date.now();
			const result = await client.callTool({ name, arguments: args });
			const body = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
			return { elapsed: Date.now() - started, isError: result.isError, text: body.error as string, body };
		};
		return { call, store };
	}
	/** Like a real request: never answers, but stops when its signal aborts. */
	const signals: AbortSignal[] = [];
	const hangUntilAborted = (init?: RequestInit) => new Promise<Response>((_, reject) => {
		const signal = init?.signal; if (signal) signals.push(signal);
		signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
	});
	const hang = (async (_url, init) => hangUntilAborted(init)) as typeof fetch;
	const failing = (code: string) => (async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) }); }) as typeof fetch;
	const topic = { ref: "tp:1", title: "t", episodes: 1, episodes_without_session: 0, sessions_truncated: false,
		sessions: [{ session_id: "meeting:s", episodes: 1, first_ts: "", last_ts: "", first_ref: "ep:1" }] };

	it("ends the whole call before the supervisor's deadline would kill the worker, and aborts its request", async () => {
		expect(TOOL_DEADLINE_MS).toBeLessThan(SUPERVISOR_REQUEST_TIMEOUT_MS);
		signals.length = 0;
		const { call } = await slow(hang);
		const result = await call("memory_search", { query: "anything" });
		expect(result.isError).toBe(true);
		expect(result.elapsed).toBeGreaterThanOrEqual(400);
		expect(result.elapsed).toBeLessThan(1_500);
		expect(result.text).toContain("did not answer in time");
		expect(result.text).not.toContain("stopped responding");
		expect(signals.length).toBe(1);
		expect(signals[0]!.aborted).toBe(true);
	});
	it("gives a topic read one budget for both requests and keeps the topic's sessions when the second stalls", async () => {
		const fetcher = (async (url, init) => {
			if (new URL(String(url)).pathname === "/retrieve/topic-sources") {
				await new Promise(resolve => setTimeout(resolve, 400));
				return Response.json(topic);
			}
			return hangUntilAborted(init);
		}) as typeof fetch;
		const { call } = await slow(fetcher, 600);
		const result = await call("read_session", { ref: "tp:1" });
		// One budget: the session request ends at 600 ms less the margin. A budget that
		// restarted for the second request would end at 400 + 480 ms or later.
		expect(result.elapsed).toBeLessThan(800);
		expect(result.isError).toBeUndefined();
		expect(result.body.sessions).toEqual(topic.sessions);
		expect(result.text).toContain("did not answer in time");
		expect(result.text).not.toContain("memory 503");
	});
	it("tells the agent not to save again when a sent save timed out, and aborts the save", async () => {
		signals.length = 0;
		const { call } = await slow(hang);
		const result = await call("remember", { content: "a fact" });
		expect(result.text).toContain("Do not save it again now");
		expect(result.text).not.toContain("Retry later");
		expect(signals[0]!.aborted).toBe(true);
	});
	it("treats a gateway error on a save as an unknown outcome", async () => {
		const { call } = await slow((async () => new Response("<html>504</html>", { status: 504 })) as typeof fetch);
		const result = await call("remember", { content: "a fact" });
		expect(result.text).toContain("HTTP 504");
		expect(result.text).toContain("Do not save it again now");
	});
	it("says a save whose connection never opened was not saved, naming why", async () => {
		const refused = await slow(failing("ECONNREFUSED"));
		const result = await refused.call("remember", { content: "a fact" });
		expect(result.text).toContain("connection was refused");
		expect(result.text).toContain("nothing was saved");
		expect(result.text).not.toMatch(/did not (answer|finish)/);
		const connectTimeout = await slow(failing("UND_ERR_CONNECT_TIMEOUT"));
		expect((await connectTimeout.call("memory_search", { query: "x" })).text).toContain("timed out before it opened");
		const reset = await slow(failing("ECONNRESET"));
		const lost = await reset.call("remember", { content: "a fact" });
		expect(lost.text).toContain("broke before it answered");
		expect(lost.text).toContain("Do not save it again now");
	});
	it("names an HTTP timeout, including one while the body is read", async () => {
		const timeout = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");
		const headers = await slow((async () => { throw timeout(); }) as typeof fetch);
		expect((await headers.call("memory_search", { query: "x" })).text).toContain("did not answer in time");
		const body = await slow((async () => new Response(new ReadableStream({ start(c) { c.error(timeout()); } }))) as typeof fetch);
		const result = await body.call("memory_search", { query: "x" });
		expect(result.text).toContain("did not answer in time");
		expect(result.text).not.toContain("aborted due to timeout");
	});
	it("reports a failed sign-in refresh as such, and a save behind it as not sent", async () => {
		const memoryCalls: string[] = [];
		const refresh = (behaviour: () => Promise<Response>) => (async (url, init) => {
			const path = new URL(String(url)).pathname;
			if (path === "/oauth/token") return behaviour();
			memoryCalls.push(path); return hangUntilAborted(init);
		}) as typeof fetch;
		const stalled = await slow(refresh(async () => new Response(new ReadableStream({ start(c) { c.error(new DOMException("timeout", "TimeoutError")); } }))), 600, true);
		const search = await stalled.call("memory_search", { query: "x" });
		expect(search.text).toContain("could not refresh its sign-in: the token service did not answer in time");
		expect(search.text).not.toContain("aborted due to timeout");
		const refused = await slow(refresh(async () => { throw new TypeError("fetch failed"); }), 600, true);
		const save = await refused.call("remember", { content: "a fact" });
		expect(save.text).toContain("token service could not be reached");
		expect(save.text).toContain("nothing was saved");
		// A refresh keeps its own 8 s timeout and is not aborted by the tool's deadline:
		// aborting it after the server rotated the refresh token would lose the new one.
		let refreshSignal: AbortSignal | undefined;
		const hungRefresh = (async (url, init) => {
			if (new URL(String(url)).pathname === "/oauth/token") { refreshSignal = init?.signal ?? undefined; return hangUntilAborted(init); }
			memoryCalls.push(new URL(String(url)).pathname); return hangUntilAborted(init);
		}) as typeof fetch;
		const hung = await slow(hungRefresh, 300, true);
		const late = await hung.call("remember", { content: "a fact" });
		expect(late.text).toContain("did not finish this request within 0.3 s");
		expect(late.text).toContain("nothing was saved");
		expect(refreshSignal?.aborted).toBe(false);
		expect(memoryCalls).toEqual([]);
	});
	it("does not start a save once the deadline has passed, even if synchronous work kept its timers from firing", async () => {
		const home = mkdtempSync(join(tmpdir(), "loom-sync-test-")); cleanup.push(() => rmSync(home, { force: true, recursive: true }));
		const store = new Store(home, validateConfig({ token: "test-token", url: "http://127.0.0.1:9999" })); cleanup.push(() => store.close());
		const sent: string[] = [];
		const fetcher = (async (url) => { sent.push(String(url)); return Response.json({ ok: true, id: 1, related: [] }); }) as typeof fetch;
		// Routing that blocks the event loop past the deadline (a slow SQLite read, for example).
		const source = async () => { const until = Date.now() + 400; while (Date.now() < until) { /* busy */ } return store; };
		const [a, b] = InMemoryTransport.createLinkedPair();
		const server = createAgentServer(source, fetcher, undefined, undefined, { toolDeadlineMs: 200 }); const client = new Client({ name: "test", version: "1" });
		await server.connect(a); await client.connect(b); cleanup.push(() => client.close());
		const result = await client.callTool({ name: "remember", arguments: { content: "a fact" } });
		expect(sent).toEqual([]);
		const text = JSON.stringify(result.content);
		expect(text).toContain("did not finish this request within 0.2 s");
		expect(text).not.toContain("connection");
		expect(text).toContain("nothing was saved");
	});
	it("does not wait for sign-in guidance once the deadline has passed", async () => {
		const home = mkdtempSync(join(tmpdir(), "loom-late-login-")); cleanup.push(() => rmSync(home, { force: true, recursive: true }));
		const store = new Store(home, validateConfig({ token: "test-token", url: "http://127.0.0.1:9999" })); cleanup.push(() => store.close());
		// A late refresh rejection: not connected, just before the deadline.
		const source = async () => { await new Promise(resolve => setTimeout(resolve, 150)); throw new NotConnectedError(); };
		let slowListenerDone = false;
		const notSignedIn = async () => { await new Promise(resolve => setTimeout(resolve, 2_000)); slowListenerDone = true; return "open this link"; };
		const [a, b] = InMemoryTransport.createLinkedPair();
		const server = createAgentServer(source as never, fetch, undefined, notSignedIn, { toolDeadlineMs: 300 }); const client = new Client({ name: "test", version: "1" });
		await server.connect(a); await client.connect(b); cleanup.push(() => client.close());
		const began = Date.now();
		const result = await client.callTool({ name: "memory_search", arguments: { query: "q" } });
		expect(Date.now() - began).toBeLessThan(1_000);
		expect(slowListenerDone).toBe(false);
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("within 0.3 s");
	});
	it("does not start sign-in guidance when the deadline passed while synchronous work held the event loop", async () => {
		const home = mkdtempSync(join(tmpdir(), "loom-late-login-")); cleanup.push(() => rmSync(home, { force: true, recursive: true }));
		const source = async () => { const until = Date.now() + 400; while (Date.now() < until) { /* busy */ } throw new NotConnectedError(); };
		let asked = 0;
		const notSignedIn = async () => { asked++; return "open this link"; };
		const [a, b] = InMemoryTransport.createLinkedPair();
		const server = createAgentServer(source as never, fetch, undefined, notSignedIn, { toolDeadlineMs: 200 }); const client = new Client({ name: "test", version: "1" });
		await server.connect(a); await client.connect(b); cleanup.push(() => client.close());
		const result = await client.callTool({ name: "memory_search", arguments: { query: "q" } });
		expect(asked).toBe(0);
		expect(JSON.stringify(result.content)).toContain("within 0.2 s");
	});
	it("still gives sign-in guidance when not connected well before the deadline", async () => {
		const source = async () => { throw new NotConnectedError(); };
		const [a, b] = InMemoryTransport.createLinkedPair();
		const server = createAgentServer(source as never, fetch, undefined, async () => "open this link", { toolDeadlineMs: 2_000 }); const client = new Client({ name: "test", version: "1" });
		await server.connect(a); await client.connect(b); cleanup.push(() => client.close());
		const result = await client.callTool({ name: "memory_search", arguments: { query: "q" } });
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("open this link");
	});
	describe("after a save reached a real HTTP server", () => {
		async function serve(handler: Parameters<typeof createServer>[1]): Promise<string> {
			const server: Server = createServer(handler);
			await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
			cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
			return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		}
		async function save(url: string) {
			const home = mkdtempSync(join(tmpdir(), "loom-http-test-")); cleanup.push(() => rmSync(home, { force: true, recursive: true }));
			const store = new Store(home, validateConfig({ token: "test-token", url })); cleanup.push(() => store.close());
			const [a, b] = InMemoryTransport.createLinkedPair();
			const server = createAgentServer(store, fetch, undefined, undefined, { toolDeadlineMs: 5_000 }); const client = new Client({ name: "test", version: "1" });
			await server.connect(a); await client.connect(b); cleanup.push(() => client.close());
			return JSON.stringify((await client.callTool({ name: "remember", arguments: { content: "a fact" } })).content);
		}
		it("a redirect to a refused port is not 'nothing was saved'", async () => {
			// The save committed, then the server redirected to a port nothing listens on (1).
			let received = 0;
			const url = await serve((_req, res) => { received++; res.writeHead(303, { location: "http://127.0.0.1:1/" }).end(); });
			const text = await save(url);
			expect(received).toBe(1);
			expect(text).not.toContain("nothing was saved");
			expect(text).toContain("Do not save it again now");
		});
		it("a server's own 503 memory_unreachable body is not 'nothing was saved'", async () => {
			const url = await serve((_req, res) => { res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: "memory_unreachable" })); });
			const text = await save(url);
			expect(text).toContain("HTTP 503");
			expect(text).not.toContain("nothing was saved");
			expect(text).toContain("Do not save it again now");
		});
	});
});
