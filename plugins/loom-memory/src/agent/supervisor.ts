import { existsSync, readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { dataHome } from "./config.js";
import { SERVER_INSTRUCTIONS } from "./hooks.js";
import { FLUSH_META, HEARTBEAT_META } from "./server.js";
import { PLUGIN_VERSION } from "./version.js";
import { approvalNotice, type HookApproval } from "./codex-hooks.js";

const RECOVERY_MESSAGE = "The Loom worker stopped responding. Its connection is being recovered; saved experience is retained. This operation was not replayed. Before retrying a write, check whether it completed.";

/** Per-call deadline; the worker's own (failure.ts TOOL_DEADLINE_MS) must end first. */
export const SUPERVISOR_REQUEST_TIMEOUT_MS = 30_000;

/** Stop the worker this long after the last real tool call, once nothing is waiting. */
export const WORKER_IDLE_MS = 5 * 60 * 1000;

/** Monotonic milliseconds. Idle must not follow a wall clock that steps backward or forward. */
const monotonic = () => performance.now();

interface LocalWork { pending: boolean; hookAt: number; enabled: boolean }

/** Captures and hook writes land in SQLite from other processes. Read them without
 * migrating or taking the worker's write lock. A database that cannot be read counts
 * as pending so the worker is not stopped while its queue is invisible. */
function localWork(): LocalWork {
	const idle = { pending: false, hookAt: 0, enabled: false };
	let home: string;
	try { home = dataHome(); } catch { return idle; }
	let capture = true;
	try {
		const config = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { capture?: boolean };
		capture = config.capture !== false;
	} catch { return idle; }
	if (!capture) return idle;
	let names: string[];
	try { names = readdirSync(join(home, "accounts")); } catch { return { pending: false, hookAt: 0, enabled: true }; }
	let pending = false;
	let hookAt = 0;
	for (const name of names) {
		const path = join(home, "accounts", name, "capture.sqlite");
		if (!existsSync(path)) continue;
		let db: DatabaseSync | undefined;
		try {
			db = new DatabaseSync(path, { readOnly: true, timeout: 1_000 });
			const queued = db.prepare("SELECT COUNT(*) AS n FROM outbox").get() as { n: number } | undefined;
			const segments = db.prepare("SELECT COUNT(*) AS n FROM segments WHERE closed=1 AND finalized=0").get() as { n: number } | undefined;
			const seen = db.prepare("SELECT MAX(last_seen) AS n FROM sources").get() as { n: number | null } | undefined;
			if ((queued?.n ?? 0) > 0 || (segments?.n ?? 0) > 0) pending = true;
			if (typeof seen?.n === "number" && seen.n > hookAt) hookAt = seen.n;
		} catch { pending = true; }
		finally { try { db?.close(); } catch { /* already closed */ } }
	}
	return { pending, hookAt, enabled: true };
}

interface Worker {
	client: Client;
	transport: StdioClientTransport;
	exited: Promise<void>;
	ended: boolean;
	stopping?: Promise<void>;
}
interface Options {
	codexHooks?: () => HookApproval;
	requestTimeoutMs?: number;
	healthTimeoutMs?: number;
	heartbeatMs?: number;
	idleMs?: number;
}

/** Keep the host's stdio connection outside the process that owns capture locks,
 * SQLite and network requests. A wedged worker must die before its replacement
 * can recover its lock. Never replay a request whose outcome is ambiguous.
 * A dead or stalled worker is replaced from the heartbeat. An idle stop is not:
 * the next real tools/list or tools/call starts it, and so does a waiting capture
 * or hook activity. The heartbeat does not refresh the idle clock.
 */
export function createSupervisedServer(workerPath: string, options: Options = {}) {
	const timeout = options.requestTimeoutMs ?? SUPERVISOR_REQUEST_TIMEOUT_MS;
	const healthTimeout = options.healthTimeoutMs ?? 15_000;
	const idleMs = options.idleMs ?? WORKER_IDLE_MS;
	const server = new Server({ name: "loom-memory", version: PLUGIN_VERSION }, {
		capabilities: { tools: {} }, instructions: approvalNotice(options.codexHooks?.()) + SERVER_INSTRUCTIONS,
	});
	let worker: Worker | undefined;
	let starting: Promise<Worker> | undefined;
	let retiring: Promise<void> = Promise.resolve();
	let closed = false;
	let checking = false;
	let inFlight = 0;
	let lastActivity = monotonic();
	/** True only after an intentional idle stop. A crash leaves this false so the heartbeat replaces the worker. */
	let resting = false;
	/** Highest sources.last_seen already counted. The first sample is a baseline, not a new hook. */
	let notedHook = -1;
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	/** True while considerIdle is running, so a second chain cannot flush or stop again. */
	let idling = false;
	let spawned = 0;

	function observe(): { pending: boolean; hook: boolean; enabled: boolean } {
		const work = localWork();
		if (!work.enabled) return { pending: false, hook: false, enabled: false };
		const hook = notedHook >= 0 && work.hookAt > notedHook;
		if (work.hookAt > notedHook) notedHook = work.hookAt;
		if (hook) lastActivity = monotonic();
		return { pending: work.pending, hook, enabled: true };
	}

	async function stop(current: Worker): Promise<void> {
		if (worker === current) worker = undefined;
		if (!current.stopping) {
			current.stopping = (async () => {
				// The SDK closes stdin, then uses the owned ChildProcess handle for
				// TERM/KILL. Its close() can return just after KILL; also await exit.
				await current.transport.close();
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					await Promise.race([current.exited, new Promise<never>((_, reject) => {
						timer = setTimeout(() => reject(new Error("Loom worker exit could not be confirmed.")), 5000);
					})]);
				} finally { clearTimeout(timer); }
			})();
			retiring = current.stopping.catch(error => { closed = true; throw error; });
			// Callers observe the failure; avoid an unhandled rejection while idle.
			void retiring.catch(() => {});
		}
		await current.stopping;
	}

	async function ready(): Promise<Worker> {
		if (closed) throw new Error("Loom supervisor is closed.");
		if (starting) return starting;
		if (worker) return worker;
		starting = (async () => {
			await retiring;
			if (closed) throw new Error("Loom supervisor is closed.");
			spawned++;
			const transport = new StdioClientTransport({ command: process.execPath,
				args: [workerPath, "mcp-worker"], stderr: "pipe",
				env: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
			});
			// Drain diagnostics so a full stderr pipe cannot stall the worker. Do not
			// relay raw exceptions, credentials or repeated recovery notices to users.
			transport.stderr?.on("data", () => {});
			let finish!: () => void;
			const current: Worker = { client: new Client({ name: "loom-supervisor", version: PLUGIN_VERSION }),
				transport, exited: new Promise<void>(resolve => { finish = resolve; }), ended: false };
			transport.onclose = () => {
				current.ended = true; finish();
				if (worker === current) worker = undefined;
			};
			try {
				await current.client.connect(transport, { timeout, maxTotalTimeout: timeout });
				if (closed || current.ended) throw new Error("Loom worker closed during startup.");
				worker = current;
				return current;
			} catch (error) { await stop(current); throw error; }
		})();
		try { return await starting; } finally { starting = undefined; }
	}

	function clearIdleTimer(): void {
		if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; }
	}

	function scheduleIdle(delay = idleMs): void {
		clearIdleTimer();
		if (closed) return;
		idleTimer = setTimeout(() => { void considerIdle(); }, delay);
	}

	async function considerIdle(): Promise<void> {
		// The timer that fired is already done; any other armed timer must be cancelled
		// before this reference is dropped, or its chain keeps running.
		clearIdleTimer();
		if (closed || idling) return;
		idling = true;
		try {
			// A real call or a health check still running waits; judge again when it finishes.
			if (inFlight > 0 || checking || starting) { scheduleIdle(Math.min(50, idleMs)); return; }
			const activity = observe();
			if (!worker) {
				// An idle stop stays down until a capture is waiting or a hook has written.
				if (resting && (activity.pending || activity.hook)) {
					resting = false;
					try { await ready(); } catch { scheduleIdle(Math.min(50, idleMs)); return; }
					scheduleIdle();
					return;
				}
				if (resting) scheduleIdle(Math.min(1_000, idleMs));
				return;
			}
			const waited = monotonic() - lastActivity;
			if (activity.pending || waited < idleMs) {
				// The pump runs once a second, so a waiting capture is noticed on that cadence.
				scheduleIdle(activity.pending ? Math.min(1_000, idleMs) : idleMs - waited);
				return;
			}
			const current = worker;
			if (!current) return;
			// Send anything still held for a short batch wait, then stop only if nothing remains.
			if (activity.enabled) {
				try {
					await current.client.callTool({ name: "memory_status", arguments: {}, _meta: { [FLUSH_META]: true } }, undefined,
						{ timeout, maxTotalTimeout: timeout });
				} catch {
					// The flush hit its deadline. Stay down: restarting now would repeat the same flush after the next idle.
					if (worker === current) {
						resting = true;
						await stop(current).catch(() => {});
					}
					return;
				}
				if (closed || inFlight > 0 || !worker || worker !== current) { scheduleIdle(Math.min(50, idleMs)); return; }
				const after = observe();
				if (after.pending || after.hook || monotonic() - lastActivity < idleMs) { scheduleIdle(Math.min(50, idleMs)); return; }
			}
			// Set before stop() clears `worker`, so a heartbeat during shutdown does not spawn a replacement.
			resting = true;
			try { await stop(current); } catch { /* close observes a failed stop */ }
		} finally { idling = false; }
	}

	async function request<T>(fn: (client: Client) => Promise<T>): Promise<T> {
		inFlight++;
		resting = false;
		try {
			const current = await ready();
			try { return await fn(current.client); }
			catch (error) { await stop(current); throw error; }
		} finally {
			inFlight--;
			lastActivity = monotonic();
			if (inFlight === 0) scheduleIdle();
		}
	}

	async function probe(): Promise<void> {
		const current = worker;
		if (!current || current.ended || closed) return;
		try {
			await current.client.callTool({ name: "memory_status", arguments: {}, _meta: { [HEARTBEAT_META]: true } }, undefined,
				{ timeout: healthTimeout, maxTotalTimeout: healthTimeout });
		} catch { await stop(current); }
	}

	server.setRequestHandler(ListToolsRequestSchema, async (message, extra) => {
		try { return await request(client => client.listTools(message.params, { timeout, maxTotalTimeout: timeout, signal: extra.signal })); }
		catch { throw new McpError(ErrorCode.InternalError, RECOVERY_MESSAGE); }
	});
	server.setRequestHandler(CallToolRequestSchema, async (message, extra) => {
		const result = await request(client => client.callTool(message.params, undefined, { timeout, maxTotalTimeout: timeout, signal: extra.signal }))
			.catch(() => ({ isError: true, content: [{ type: "text" as const, text: RECOVERY_MESSAGE }] }));
		const approval = options.codexHooks?.();
		const notice = approvalNotice(approval, "result");
		// Keep the first block (including plain-text errors) intact for existing
		// callers. Status already has a dedicated field, so use it only once.
		if (message.params.name === "memory_status" && approval && !result.isError) {
			const item = Array.isArray(result.content) && result.content[0];
			if (item?.type === "text") {
				try {
					const data = JSON.parse(item.text);
					if (data && typeof data === "object" && !Array.isArray(data)) {
						item.text = JSON.stringify({ ...data, codex_hook_approval_at_start: notice || approval });
						return result;
					}
				} catch { /* Keep an unexpected non-JSON response intact. */ }
			}
		}
		if (notice && Array.isArray(result.content)) result.content.push({ type: "text", text: notice });
		return result;
	});
	const timer = setInterval(() => {
		if (checking || closed) return;
		// No worker means it died or was killed. An idle stop sets `resting` and stays down.
		// The probe below does not refresh the idle clock.
		if (!worker) {
			// Do not call considerIdle here. A direct call leaves the scheduled timer armed
			// and starts another chain. One timer is enough to notice a waiting capture.
			if (resting) { if (!idleTimer) scheduleIdle(Math.min(1_000, idleMs)); return; }
			checking = true;
			void ready().catch(() => {}).finally(() => { checking = false; });
			return;
		}
		checking = true;
		// Exercise the real config/SQLite status path, rather than a ping which
		// would still succeed when the worker's async file operations are wedged.
		void probe().catch(() => {}).finally(() => {
			checking = false;
			if (!idleTimer) scheduleIdle(0);
		});
	}, options.heartbeatMs ?? 10_000);
	async function close(): Promise<void> {
		closed = true; clearInterval(timer); clearIdleTimer();
		if (starting) await starting.catch(() => {});
		if (worker) await stop(worker);
		await retiring;
	}
	server.onclose = () => { void close().catch(() => {}); };
	return { server, close, get workerPid() { return worker?.transport.pid ?? null; }, get workerStarts() { return spawned; } };
}
