import { approvalNotice, type HookApproval } from "../src/agent/codex-hooks.js";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import fc from "fast-check";
import { createSupervisedServer } from "../src/agent/supervisor.js";
import { validateConfig, type Config } from "../src/agent/config.js";
import { Store } from "../src/agent/store.js";
import { appendRecord } from "../src/agent/collector.js";

const bundle = mkdtempSync(join(tmpdir(), "loom-supervised-bundle-"));
const cleanup: Array<() => unknown> = [];
beforeAll(async () => {
	await promisify(execFile)(process.execPath, [resolve("scripts/build-memory-plugin.mjs"), bundle]);
	writeFileSync(join(bundle, "package.json"), '{"type":"module"}');
});
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); vi.unstubAllEnvs(); });
afterAll(() => rmSync(bundle, { recursive: true, force: true }));

async function fixture(options: { codexHooks?: () => HookApproval; heartbeatMs?: number; capture?: boolean; idleMs?: number; requestTimeoutMs?: number } = {}) {
	const home = mkdtempSync(join(tmpdir(), "loom-supervised-home-"));
	cleanup.push(() => rmSync(home, { recursive: true, force: true }));
	let acceptUploads = false;
	let writes = 0;
	const delivered: Array<{ idempotency_key: string; content: string }> = [];
	const http = createServer(async (req, res) => {
		const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
		if (req.url?.endsWith("/graphs")) { writes++; return; } // committed, response lost
		if (req.url === "/ingest/episodes/batch") {
			if (!acceptUploads) { res.writeHead(429, { "retry-after": "1" }); res.end(); return; }
			delivered.push(...body.episodes);
			res.end(JSON.stringify({ results: body.episodes.map((ep: { idempotency_key: string }) => ({ idempotency_key: ep.idempotency_key })) })); return;
		}
		res.end('{"ok":true}');
	});
	await new Promise<void>(done => http.listen(0, "127.0.0.1", done));
	cleanup.push(() => new Promise<void>(done => { http.closeAllConnections(); http.close(() => done()); }));
	const config = validateConfig({ token: "fixture-token", url: `http://127.0.0.1:${(http.address() as { port: number }).port}`,
		capture: options.capture ?? false, flushMs: 1000 });
	writeFileSync(join(home, "config.json"), JSON.stringify(config));
	const store = new Store(home, config);
	const raw = JSON.stringify({ type: "user", uuid: "preserve-me", message: { role: "user", content: "retain every byte through recovery" } });
	appendRecord(store, store.source("surviving-session", ""), raw, 0);
	const key = store.batch()[0]!.id; store.close();
	vi.stubEnv("LOOM_MEMORY_HOME", home);
	const supervisor = createSupervisedServer(join(bundle, "dist/cli.js"), {
		...(options.codexHooks ? { codexHooks: options.codexHooks } : {}),
		requestTimeoutMs: options.requestTimeoutMs ?? 2000, healthTimeoutMs: 500, heartbeatMs: options.heartbeatMs ?? 60_000,
		...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }),
	});
	cleanup.push(() => supervisor.close());
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await supervisor.server.connect(serverSide);
	const client = new Client({ name: "persistent-host", version: "1" });
	await client.connect(clientSide); cleanup.push(() => client.close());
	expect((await client.listTools()).tools.map(tool => tool.name)).toContain("memory_status");
	return { home, config, raw, key, supervisor, client, delivered,
		allowUploads() { acceptUploads = true; }, writes: () => writes };
}
function value(result: Awaited<ReturnType<Client["callTool"]>>) {
	return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
}
async function expectDelivered(f: Awaited<ReturnType<typeof fixture>>) {
	try { await expect.poll(() => f.delivered.length, { timeout: 8000 }).toBe(1); }
	catch (error) {
		const store = new Store(f.home, f.config);
		try {
			const pidFile = join(f.home, "capture.lock", "pid");
			console.error(JSON.stringify({ workerPid: f.supervisor.workerPid,
				captureLock: existsSync(join(f.home, "capture.lock")),
				captureOwner: existsSync(pidFile) ? readFileSync(pidFile, "utf8") : null,
				lease: store.get("uploader", {}), delivery: store.get("delivery", {}), queue: store.batch().length }));
		} finally { store.close(); }
		throw error;
	}
}
function alive(pid: number): boolean {
	try { process.kill(pid, 0); return true; } catch { return false; }
}
function queued(home: string, config: Config): number {
	const store = new Store(home, config);
	try { return store.batch().length; } finally { store.close(); }
}
async function waitUntilWorkerGone(supervisor: { workerPid: number | null }, pid: number, timeout = 8000): Promise<void> {
	await expect.poll(() => supervisor.workerPid, { timeout }).toBe(null);
	// A stopped worker ignores stdin EOF and SIGTERM; it stays until the SDK's SIGKILL.
	await expect.poll(() => alive(pid), { timeout }).toBe(false);
}
function runHook(home: string, input: unknown): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [join(bundle, "dist/cli.js"), "hook"], {
			env: { ...process.env, LOOM_MEMORY_HOME: home },
		});
		let stderr = "";
		child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
		child.on("error", reject);
		child.on("close", (code) => code === 0 ? resolve() : reject(new Error(stderr || `hook exited ${code}`)));
		child.stdin.end(JSON.stringify(input));
	});
}
function readRetryAt(home: string, config: Config): number {
	const store = new Store(home, config);
	try { return store.get("delivery", { retryAt: 0 }).retryAt; } finally { store.close(); }
}
/** For idle-stop tests. The supervisor looks again every 50 ms while a health check runs; an equal
 * heartbeat can stay in step with it on a slow machine, so the worker never looks idle. */
const HEARTBEAT = 130;
async function waitForFailedUpload(home: string, config: Config): Promise<void> {
	await expect.poll(() => readRetryAt(home, config), { timeout: 10_000 }).toBeGreaterThan(0);
}
async function waitForRetryWindow(home: string, config: Config): Promise<void> {
	await expect.poll(() => readRetryAt(home, config) <= Date.now(), { timeout: 10_000 }).toBe(true);
}
function holdCaptureLock(home: string, pid: number, config: Config) {
	// Fix the interruption point instead of relying on the worker happening to
	// own its upload lease when the scheduler pauses it (observed in Linux CI).
	const store = new Store(home, config);
	try { store.set("uploader", { owner: "stalled-fixture", pid, until: Date.now() + 60_000 }); }
	finally { store.close(); }
	process.kill(pid, "SIGSTOP");
	// Reproduce the observed state: a live, nonresponsive worker owns the shared
	// capture lock. Other collectors leave it alone while the owner is alive and
	// inside the stale-hold bound; recovery comes from the supervisor ending it.
	const lock = join(home, "capture.lock");
	mkdirSync(lock, { recursive: true });
	// SIGSTOP can land between mkdir and the worker's asynchronous PID write.
	// Publish the fixture's owner explicitly even when that directory exists;
	// otherwise this tests an ownerless lock's grace period instead of recovery
	// from the fully published live-owner lock observed in the incident.
	writeFileSync(join(lock, "pid"), String(pid));
	expect(readFileSync(join(lock, "pid"), "utf8")).toBe(String(pid));
}

it("bounds concurrent stalled requests and recovers the same host connection without losing queued experience", async () => {
	const f = await fixture({ capture: true });
	const oldPid = f.supervisor.workerPid!;
	holdCaptureLock(f.home, oldPid, f.config);
	const start = Date.now();
	const results = await Promise.all([1, 2].map(() => f.client.callTool({ name: "memory_status", arguments: {} })));
	expect(results.every(result => result.isError)).toBe(true);
	expect(Date.now() - start).toBeLessThan(9000);
	expect(() => process.kill(oldPid, 0)).toThrow();
	const result = await f.client.callTool({ name: "memory_status", arguments: {} });
	expect(result.isError).not.toBe(true);
	expect(value(result).queue.events).toBe(1);
	expect(f.supervisor.workerPid).not.toBe(oldPid);
	f.allowUploads();
	await expectDelivered(f);
	expect(f.delivered[0]).toMatchObject({ idempotency_key: f.key, content: f.raw });
	await expect.poll(async () => value(await f.client.callTool({ name: "memory_status", arguments: {} })).queue.events).toBe(0);
}, 25_000);

it("restarts a stalled worker from the heartbeat without a tool call", async () => {
	const f = await fixture({ heartbeatMs: 100, capture: true });
	const oldPid = f.supervisor.workerPid!;
	const starts = f.supervisor.workerStarts;
	holdCaptureLock(f.home, oldPid, f.config);
	f.allowUploads();
	await expect.poll(() => alive(oldPid), { timeout: 8000 }).toBe(false);
	await expect.poll(() => {
		const pid = f.supervisor.workerPid;
		return Boolean(pid && pid !== oldPid && alive(pid));
	}, { timeout: 4000 }).toBe(true);
	expect(f.supervisor.workerStarts).toBeGreaterThan(starts);
	await expectDelivered(f);
	expect(f.delivered[0]).toMatchObject({ idempotency_key: f.key, content: f.raw });
}, 25_000);

it("restarts a worker the heartbeat finds dead and resumes upload", async () => {
	const f = await fixture({ heartbeatMs: 50, capture: true });
	const oldPid = f.supervisor.workerPid!;
	const starts = f.supervisor.workerStarts;
	f.allowUploads();
	process.kill(oldPid, "SIGKILL");
	await expect.poll(() => {
		const pid = f.supervisor.workerPid;
		return Boolean(pid && pid !== oldPid && alive(pid));
	}, { timeout: 3000 }).toBe(true);
	expect(f.supervisor.workerStarts).toBeGreaterThan(starts);
	await expectDelivered(f);
	expect(f.delivered[0]).toMatchObject({ idempotency_key: f.key, content: f.raw });
}, 15_000);

it("never replays an ambiguous graph creation when replacing an unresponsive worker", async () => {
	const f = await fixture();
	const oldPid = f.supervisor.workerPid!;
	const result = await f.client.callTool({ name: "create_graph", arguments: {
		organization_id: "11111111-1111-4111-8111-111111111111", slug: "once", name: "Once",
	} });
	expect(result.isError).toBe(true);
	expect(JSON.stringify(result)).toContain("not replayed");
	expect(f.writes()).toBe(1);
	expect((await f.client.callTool({ name: "memory_status", arguments: {} })).isError).not.toBe(true);
	expect(f.supervisor.workerPid).not.toBe(oldPid);
	expect(f.writes()).toBe(1);
}, 15_000);

it.each(["SIGTERM", "SIGKILL"] as const)("does not orphan a worker when the installed supervisor receives %s", async signal => {
	const home = mkdtempSync(join(tmpdir(), "loom-parent-exit-"));
	cleanup.push(() => rmSync(home, { recursive: true, force: true }));
	writeFileSync(join(home, "config.json"), JSON.stringify({ token: "fixture-token", capture: false, recall: false }));
	const transport = new StdioClientTransport({ command: process.execPath,
		args: [join(bundle, "dist/cli.js"), "mcp"], env: { LOOM_MEMORY_HOME: home }, stderr: "pipe" });
	transport.stderr?.on("data", () => {});
	const client = new Client({ name: "closing-host", version: "1" });
	await client.connect(transport); cleanup.push(() => client.close());
	expect((await client.callTool({ name: "memory_status", arguments: {} })).isError).not.toBe(true);
	const parent = transport.pid!;
	const children = execFileSync("ps", ["-axo", "pid,ppid"], { encoding: "utf8" }).trim().split("\n").slice(1)
		.map(line => line.trim().split(/\s+/).map(Number)).filter(([, ppid]) => ppid === parent).map(([pid]) => pid!);
	expect(children).toHaveLength(1);
	const child = children[0]!;
	process.kill(parent, signal);
	await expect.poll(() => { try { process.kill(child, 0); return true; } catch { return false; } }, { timeout: 3000 }).toBe(false);
}, 10_000);

it("stops the worker after idleMs without a real tool call", async () => {
	const f = await fixture({ idleMs: 250, heartbeatMs: HEARTBEAT });
	const pid = f.supervisor.workerPid!;
	expect(alive(pid)).toBe(true);
	await waitUntilWorkerGone(f.supervisor, pid);
}, 10_000);

it("does not start a worker when only heartbeats continue after idle stop", async () => {
	const f = await fixture({ idleMs: 250, heartbeatMs: HEARTBEAT });
	const pid = f.supervisor.workerPid!;
	await waitUntilWorkerGone(f.supervisor, pid);
	const starts = f.supervisor.workerStarts;
	const until = Date.now() + 400;
	while (Date.now() < until) {
		expect(f.supervisor.workerPid).toBe(null);
		expect(f.supervisor.workerStarts).toBe(starts);
		await new Promise(resolve => setTimeout(resolve, 20));
	}
}, 10_000);

it("starts the worker again on the next real tool call after idle stop", async () => {
	const f = await fixture({ idleMs: 250, heartbeatMs: HEARTBEAT });
	const pid = f.supervisor.workerPid!;
	await waitUntilWorkerGone(f.supervisor, pid);
	const listed = await f.client.listTools();
	expect(listed.tools.map(tool => tool.name)).toContain("memory_status");
	expect(f.supervisor.workerPid).not.toBe(null);
	expect((await f.client.callTool({ name: "memory_status", arguments: {} })).isError).not.toBe(true);
}, 10_000);

it("does not stop a worker while a real tool call is still in flight", async () => {
	const f = await fixture({ idleMs: 300, heartbeatMs: 60_000, requestTimeoutMs: 1500 });
	expect((await f.client.callTool({ name: "memory_status", arguments: {} })).isError).not.toBe(true);
	const pid = f.supervisor.workerPid!;
	let settled = false;
	// The /graphs handler never responds, so this real call runs until the request limit.
	const pending = f.client.callTool({ name: "create_graph", arguments: {
		organization_id: "11111111-1111-4111-8111-111111111111", slug: "held", name: "Held",
	} }).finally(() => { settled = true; });
	await new Promise(resolve => setTimeout(resolve, 600));
	expect(settled).toBe(false);
	expect(alive(pid)).toBe(true);
	expect(f.supervisor.workerPid).toBe(pid);
	const result = await pending;
	expect(result.isError).toBe(true);
	expect(alive(pid)).toBe(false);
}, 10_000);

it("does not idle-stop while a capture is still queued, then delivers it without a tool call", async () => {
	const f = await fixture({ idleMs: 400, heartbeatMs: HEARTBEAT, capture: true });
	const pid = f.supervisor.workerPid!;
	await waitForFailedUpload(f.home, f.config);
	await new Promise(resolve => setTimeout(resolve, 800));
	expect(alive(pid)).toBe(true);
	expect(f.supervisor.workerPid).toBe(pid);
	expect(queued(f.home, f.config)).toBe(1);
	f.allowUploads();
	await waitForRetryWindow(f.home, f.config);
	await expectDelivered(f);
	expect(f.delivered[0]).toMatchObject({ idempotency_key: f.key, content: f.raw });
	await waitUntilWorkerGone(f.supervisor, pid, 8_000);
}, 25_000);

it("uploads a hook capture that arrives after the worker has gone idle", async () => {
	const f = await fixture({ idleMs: 500, heartbeatMs: HEARTBEAT, capture: true });
	f.allowUploads();
	await expectDelivered(f);
	const pid = f.supervisor.workerPid;
	if (pid) await waitUntilWorkerGone(f.supervisor, pid, 8_000);
	else expect(f.supervisor.workerPid).toBe(null);
	const transcript = join(f.home, "live.jsonl");
	writeFileSync(transcript, `${JSON.stringify({ type: "user", uuid: "live-line", message: { role: "user", content: "still working" } })}\n`);
	await runHook(f.home, {
		hook_event_name: "UserPromptSubmit", session_id: "live", transcript_path: transcript, cwd: f.home, prompt: "still working",
	});
	await expect.poll(() => f.delivered.length, { timeout: 6_000 }).toBe(2);
	// The fake server records the batch before the worker acknowledges it in SQLite.
	await expect.poll(() => queued(f.home, f.config), { timeout: 6_000 }).toBe(0);
}, 25_000);

it("keeps one idle timer after 360 heartbeats while the worker is resting", async () => {
	// 360 heartbeats at the production 10 s interval is one hour of rest.
	// Fake only the supervisor timers. The worker process still starts and stops on real I/O.
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"], shouldAdvanceTime: true });
	const live = new Set<unknown>();
	const schedule = globalThis.setTimeout.bind(globalThis);
	const cancel = globalThis.clearTimeout.bind(globalThis);
	vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: (...args: unknown[]) => void, timeout?: number, ...args: unknown[]) => {
		let id: ReturnType<typeof setTimeout>;
		const wrapped = (...cbArgs: unknown[]) => {
			live.delete(id);
			if (typeof handler === "function") return handler(...cbArgs as []);
		};
		id = schedule(wrapped, timeout, ...args) as ReturnType<typeof setTimeout>;
		if (typeof handler === "function" && handler.toString().includes("considerIdle")) live.add(id);
		return id;
	}) as typeof setTimeout);
	vi.spyOn(globalThis, "clearTimeout").mockImplementation(((id?: ReturnType<typeof setTimeout>) => {
		live.delete(id);
		return cancel(id);
	}) as typeof clearTimeout);
	try {
		const f = await fixture({ idleMs: 250, heartbeatMs: 10_000 });
		const pid = f.supervisor.workerPid!;
		await waitUntilWorkerGone(f.supervisor, pid);
		await vi.advanceTimersByTimeAsync(360 * 10_000);
		expect(live.size).toBe(1);
		expect(f.supervisor.workerPid).toBe(null);
	} finally {
		vi.restoreAllMocks();
		vi.useRealTimers();
	}
}, 30_000);

it("stops the worker after idleMs when the wall clock jumps backward", async () => {
	const f = await fixture({ idleMs: 300, heartbeatMs: 40 });
	const pid = f.supervisor.workerPid!;
	const real = Date.now;
	vi.spyOn(Date, "now").mockImplementation(() => real() - 3_600_000);
	await waitUntilWorkerGone(f.supervisor, pid, 4_000);
}, 10_000);

it("keeps worker lifetime consistent across random tool-call and idle waits", async () => {
	await fc.assert(fc.asyncProperty(
		fc.array(fc.constantFrom("call", "list", "idle", "short"), { minLength: 3, maxLength: 8 }),
		async steps => {
			const f = await fixture({ idleMs: 220, heartbeatMs: 40 });
			let lastReal = Date.now();
			for (const step of steps) {
				if (step === "call") {
					expect((await f.client.callTool({ name: "memory_status", arguments: {} })).isError).not.toBe(true);
					lastReal = Date.now();
					expect(f.supervisor.workerPid).not.toBe(null);
				} else if (step === "list") {
					expect((await f.client.listTools()).tools.length).toBeGreaterThan(0);
					lastReal = Date.now();
					expect(f.supervisor.workerPid).not.toBe(null);
				} else if (step === "short") {
					await new Promise(resolve => setTimeout(resolve, 40));
					if (lastReal === 0) expect(f.supervisor.workerPid).toBe(null);
					else if (Date.now() - lastReal < 180) expect(f.supervisor.workerPid).not.toBe(null);
				} else {
					const idlePid = f.supervisor.workerPid;
					if (idlePid) await waitUntilWorkerGone(f.supervisor, idlePid);
					else await expect.poll(() => f.supervisor.workerPid, { timeout: 3000 }).toBe(null);
					await new Promise(resolve => setTimeout(resolve, 120));
					expect(f.supervisor.workerPid).toBe(null);
					lastReal = 0;
				}
			}
			await f.supervisor.close();
		},
	), { numRuns: 8 });
}, 60_000);

it("includes one recovery notice per affected result while keeping plain and approved clients quiet", async () => {
	const partial = { state: "untrusted" as const, skipped: ["UserPromptSubmit"] };
	for (const state of [undefined, "unknown", "approved", partial] as const) {
		const { client } = await fixture(state ? { codexHooks: () => state } : {});
		const count = state === partial ? 1 : 0;
		expect(client.getInstructions()?.match(/First reply only/g) ?? []).toHaveLength(count);
		const status = await client.callTool({ name: "memory_status", arguments: {} });
		expect(status.content).toHaveLength(1);
		expect(value(status).codex_hook_approval_at_start).toBe(approvalNotice(state, "result") || state);
		const errors = await Promise.all(["memory_search", "complete_connection"].map(name => client.callTool({ name, arguments: {} })));
		for (const result of errors) {
			expect(result.isError).toBe(true);
			expect(result.content).toHaveLength(1 + count);
			expect(JSON.stringify(result.content)).toMatch(/Invalid|Pass exactly one/);
			expect(JSON.stringify(result.content).match(/choose Review hooks at startup/g) ?? []).toHaveLength(count);
		}
	}
}, 15000);

it("keeps the supervisor recovery error and the notice when a worker times out", async () => {
	const codexHooks = { state: "untrusted" as const, skipped: ["Stop"] };
	const f = await fixture({ capture: true, codexHooks: () => codexHooks });
	holdCaptureLock(f.home, f.supervisor.workerPid!, f.config);
	const failed = await f.client.callTool({ name: "memory_status", arguments: {} });
	expect(failed.isError).toBe(true);
	expect(failed.content).toEqual([
		{ type: "text", text: expect.stringContaining("This operation was not replayed") },
		{ type: "text", text: approvalNotice(codexHooks, "result") },
	]);
}, 10000);
