import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { SERVER_INSTRUCTIONS } from "./hooks.js";
import { HEARTBEAT_META } from "./server.js";
import { PLUGIN_VERSION } from "./version.js";

const RECOVERY_MESSAGE = "The Loom worker stopped responding. Its connection is being recovered; saved experience is retained. This operation was not replayed. Before retrying a write, check whether it completed.";

/** 1 回の呼び出しの上限。ワーカー側 (failure.ts の TOOL_DEADLINE_MS) が先に終わること。 */
export const SUPERVISOR_REQUEST_TIMEOUT_MS = 30_000;

/** 最後の実際のツール呼び出しから、この時間ワーカーを使わなければプロセスを止める。 */
export const WORKER_IDLE_MS = 5 * 60 * 1000;

interface Worker {
	client: Client;
	transport: StdioClientTransport;
	exited: Promise<void>;
	ended: boolean;
	stopping?: Promise<void>;
}
interface Options {
	requestTimeoutMs?: number;
	healthTimeoutMs?: number;
	heartbeatMs?: number;
	idleMs?: number;
}

/** ホストとの stdio 接続は、キャプチャロック・SQLite・通信を持つプロセスの外に置く。
 * 固まったワーカーは、置き換えがロックを取り戻す前に死ななければならない。
 * 結果が曖昧な要求は再送しない。
 * 実際の tools/list と tools/call だけがワーカーを起こし、心拍は既に動いているときだけ見る。
 */
export function createSupervisedServer(workerPath: string, options: Options = {}) {
	const timeout = options.requestTimeoutMs ?? SUPERVISOR_REQUEST_TIMEOUT_MS;
	const healthTimeout = options.healthTimeoutMs ?? 15_000;
	const idleMs = options.idleMs ?? WORKER_IDLE_MS;
	const server = new Server({ name: "loom-memory", version: PLUGIN_VERSION }, {
		capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS,
	});
	let worker: Worker | undefined;
	let starting: Promise<Worker> | undefined;
	let retiring: Promise<void> = Promise.resolve();
	let closed = false;
	let checking = false;
	let inFlight = 0;
	let lastActivity = 0;
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	let spawned = 0;

	async function stop(current: Worker): Promise<void> {
		if (worker === current) worker = undefined;
		if (!current.stopping) {
			current.stopping = (async () => {
				// SDK は stdin を閉じ、所有する ChildProcess で TERM/KILL する。
				// close() は KILL の直後に戻ることがあるので、終了も待つ。
				await current.transport.close();
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					await Promise.race([current.exited, new Promise<never>((_, reject) => {
						timer = setTimeout(() => reject(new Error("Loom worker exit could not be confirmed.")), 5000);
					})]);
				} finally { clearTimeout(timer); }
			})();
			retiring = current.stopping.catch(error => { closed = true; throw error; });
			// 呼び出し側が失敗を見る。待機中の未処理拒否は避ける。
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
			// 診断は捨てる。stderr が詰まるとワーカーが止まる。生の例外・資格情報・繰り返しの回復通知は利用者に出さない。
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
		idleTimer = undefined;
		if (closed || !worker) return;
		// 進行中の実呼び出しと心拍の最中は止めない。終わってから改めて判定する。
		if (inFlight > 0 || checking || starting) { scheduleIdle(Math.min(50, idleMs)); return; }
		const waited = Date.now() - lastActivity;
		if (waited < idleMs) { scheduleIdle(idleMs - waited); return; }
		const current = worker;
		if (!current) return;
		try { await stop(current); } catch { /* 停止の失敗は close 側でも見る */ }
	}

	async function request<T>(fn: (client: Client) => Promise<T>): Promise<T> {
		inFlight++;
		try {
			const current = await ready();
			try { return await fn(current.client); }
			catch (error) { await stop(current); throw error; }
		} finally {
			inFlight--;
			lastActivity = Date.now();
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
		try { return await request(client => client.callTool(message.params, undefined, { timeout, maxTotalTimeout: timeout, signal: extra.signal })); }
		catch { return { isError: true, content: [{ type: "text", text: RECOVERY_MESSAGE }] }; }
	});
	const timer = setInterval(() => {
		if (checking || closed) return;
		// ワーカーが止まっているときは ready() を呼ばない。心拍は遊休時刻も更新しない。
		if (!worker) return;
		checking = true;
		// ping ではなく実際の設定/SQLite の status 経路を通す。非同期のファイル操作が固まっていても ping は成功しうる。
		void probe().catch(() => {}).finally(() => {
			checking = false;
			void considerIdle();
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
