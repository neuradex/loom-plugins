import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api, CredentialUnavailableError, DeliveryError } from "./delivery.js";
import { Store } from "./store.js";
import { digest, NotConnectedError } from "./config.js";
import type { Scope } from "./routing.js";
import { accessToken } from "./auth.js";
import { currentTurn, SERVER_INSTRUCTIONS } from "./hooks.js";
import { parsePeriod, periodSchema, ToolInputError } from "../period.js";
import { LIST_SESSIONS_DESCRIPTION, listSessions, listSessionsSchema, periodBody, searchResults, SEARCH_PERIOD_DESCRIPTION } from "../session-tools.js";
import { createMemoryClient, MemoryApiError } from "../memory.js";
import { AuthRefreshError, httpMarginMs, memoryFailureMessage, TOOL_DEADLINE_MS, ToolDeadlineError } from "./failure.js";
import { RoutingError } from "./routing.js";
import { registerBugReportTools } from "./bug-report.js";
import { captureLock } from "./capture-lock.js";
import { PLUGIN_VERSION } from "./version.js";
import { ANSWER_MAX, closeInquiry, openInquiries, openInquiry, QUESTION_MAX, readBoard, turnOpen } from "./board.js";
import { readSession, SESSION_DEFAULT_CHARS, SESSION_DEFAULT_LIMIT, SESSION_MAX_CHARS, SESSION_MAX_LIMIT, SESSION_MIN_CHARS, SESSION_REF } from "./session.js";

const localTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

// Never relay arbitrary server error codes, details or parser errors to the host.
function retrievalFailure(error: unknown, listing: boolean): never {
	if (error instanceof ToolInputError || error instanceof ToolDeadlineError) throw error;
	if (error instanceof MemoryApiError) {
		if (listing && [404, 405, 501].includes(error.status)) {
			throw new Error("This Loom server does not support list_sessions. Upgrade the server or use memory_search.");
		}
		if (error.status >= 500) throw error;
		if (error.status === 401) throw new Error("Loom sign-in expired. Check memory_status and sign in again.");
		if (error.status === 403) throw new Error("Loom denied access to this graph (HTTP 403).");
		throw new Error(`Loom rejected this request (HTTP ${error.status}). Check the filters and start again without a cursor.`);
	}
	throw new Error("Invalid Loom response. Retry later.");
}

const ref = z.string().regex(/^(kn|tp|ep):\d+$/);
const receiptArg = z.string().uuid().optional().describe("Receipt from the current Loom hook context. Omit only when hooks are unavailable.");
const cwdArg = z.string().optional().describe("Absolute project directory for .loom.yml lookup when no current-turn receipt is available.");
interface Receipt { id: string; session: string; context: string; offered: string; picked: string | null; state: string }

function active(store: Store, id: string): Receipt {
	const receipt = store.db.prepare("SELECT * FROM receipts WHERE id=?").get(id) as unknown as Receipt | undefined;
	if (!receipt || receipt.state !== "open") throw new Error("This receipt is not active. Use the receipt from the current turn's Loom context.");
	return receipt;
}
/** The host session a board call acts on. The turn's receipt is the only bridge
 * from an MCP call to its host session: a guess from live capture sources can name
 * another session in the same graph and change its board, so there is none. */
function boardSession(store: Store, receipt: string): string {
	// Only an open receipt is the current turn's: the next prompt or the turn's end
	// seals it, so an earlier turn's receipt, or another session's ended one, is refused.
	return active(store, receipt).session;
}
/** For a board write, under capture.lock: a hook that sealed the receipt while the
 * call waited for the lock, or a deadline the caller was already told about, stops
 * the write. */
function lockedBoardSession(store: Store, receipt: string, call: { signal: AbortSignal }): string {
	call.signal.throwIfAborted();
	const session = boardSession(store, receipt);
	// The hooks record the turn in SQLite and in the board file; either one that has
	// moved on, or a board file the hooks could not write, refuses the write.
	if (currentTurn(store, session) !== receipt || !turnOpen(store.home, session, receipt)) throw new Error("This receipt's turn has ended. Use the receipt from the current turn's Loom context.");
	return session;
}
const boardReceipt = z.string().uuid().describe("Receipt from the current turn's Loom context. Without one (recall off or unavailable this turn) the board cannot tell which session it belongs to.");
function expose(store: Store, id: string | undefined, refs: string[]): void {
	if (!id) return;
	store.transaction(() => {
		const receipt = active(store, id);
		if (receipt.picked !== null) throw new Error("Usage was already reported. Finish this turn before adding more memories to that receipt.");
		store.db.prepare("UPDATE receipts SET offered=? WHERE id=?")
			.run(JSON.stringify([...new Set([...JSON.parse(receipt.offered) as string[], ...refs])]), id);
	});
}

/** Marks the supervisor's liveness probe, which must not start a login listener. */
export const HEARTBEAT_META = "loom-memory/heartbeat";
/** Asks the worker to send every waiting capture before an idle stop. Not a host tool call. */
export const FLUSH_META = "loom-memory/flush";

interface Call { signal: AbortSignal; http: AbortSignal; httpDeadlineAt: number; sent: boolean }

export function createAgentServer(source: Store | ((scope?: Scope) => Promise<Store>), fetcher = fetch,
	status?: (scope?: Scope, options?: { startLogin?: boolean }) => Promise<unknown>, notSignedIn?: () => Promise<string>,
	options: { toolDeadlineMs?: number | undefined; flush?: (() => Promise<void>) | undefined } = {}): McpServer {
	const deadlineMs = options.toolDeadlineMs ?? TOOL_DEADLINE_MS;
	const server = new McpServer({ name: "loom-memory", version: PLUGIN_VERSION }, { instructions: SERVER_INSTRUCTIONS });
	const getStore = async (scope: Scope) => typeof source === "function" ? source(scope) : source;
	registerBugReportTools(server, getStore, fetcher);
	// Requests carry the call's HTTP deadline, so one the agent was told failed cannot
	// commit afterwards. `sent` records that a request may have left this machine.
	const memoryFor = (store: Store, call: Call) => createMemoryClient(store.config.url, { signal: call.http, fetch: (async (url, init) => {
		init?.signal?.throwIfAborted();
		// Timers cannot fire while synchronous work (routing, SQLite) holds the event loop,
		// so the signal alone can be late: check the clock before anything is sent.
		if (Date.now() >= call.httpDeadlineAt) throw new ToolDeadlineError(deadlineMs);
		call.sent = true;
		return fetcher(url, init);
	}) as typeof fetch });
	// A refresh that stalls or cannot connect fails before memory is asked anything.
	// It deliberately does not take the call's deadline: aborting a refresh after the
	// server rotated the refresh token would lose the new one and force a reconnect.
	// It stays bounded by its own 8 s timeout (auth.ts) and saves the rotated token.
	const authFor = async (store: Store) => {
		try { return { token: await accessToken(store.home, store.config, fetcher), graph: store.config.graph }; }
		catch (error) {
			if (!(error instanceof Error)) throw error;
			if (["TimeoutError", "AbortError"].includes(error.name)) throw new AuthRefreshError("timeout");
			if (error.name === "TypeError") throw new AuthRefreshError("unreachable");
			if (["ZodError", "SyntaxError"].includes(error.name)) throw new AuthRefreshError("invalid_response");
			throw error;
		}
	};
	const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
	// The whole call, auth included, races one deadline below the supervisor's; its HTTP
	// requests end a little earlier (httpMarginMs) so a partial answer can still return.
	// A call that loses keeps no request open, and `signal` stops it recording exposure
	// the agent never saw. `write` marks calls whose outcome is unknown once sent.
	const run = async (fn: (store: Store, call: Call) => Promise<unknown> | unknown, scope: Scope = {}, write = false) => {
		const controller = new AbortController();
		const httpMs = deadlineMs - httpMarginMs(deadlineMs);
		const call: Call = { signal: controller.signal, http: AbortSignal.any([controller.signal, AbortSignal.timeout(httpMs)]),
			httpDeadlineAt: Date.now() + httpMs, sent: false };
		const deadlineAt = Date.now() + deadlineMs;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => { controller.abort(); reject(new ToolDeadlineError(deadlineMs)); }, deadlineMs);
		});
		try { return json(await Promise.race([(async () => fn(await getStore(scope), call))(), deadline])); }
		catch (caught) {
			let error = caught;
			// The sign-in guidance races the same deadline: once it has passed, the bounded
			// failure answers instead of a link that is still being prepared.
			if (error instanceof NotConnectedError && notSignedIn) {
				const notConnected = error;
				// A timer can be late while synchronous work holds the event loop: the clock decides.
				if (controller.signal.aborted || Date.now() >= deadlineAt) error = new ToolDeadlineError(deadlineMs);
				else try {
					const guidance = await Promise.race([notSignedIn().catch(() => notConnected.message), deadline]);
					// Guidance that started in time can still hold the event loop past the
					// deadline and win the race before the timer fires: the clock decides again.
					if (controller.signal.aborted || Date.now() >= deadlineAt) throw new ToolDeadlineError(deadlineMs);
					return { ...json({ error: guidance }), isError: true };
				} catch (late) { error = late; }
			}
			const failure = memoryFailureMessage(error, write, call.sent);
			if (failure) return { ...json({ error: failure }), isError: true };
			return { ...json({ error: error instanceof Error && !["ZodError", "SyntaxError"].includes(error.name) ? error.message : "Invalid Loom configuration or response." }), isError: true };
		} finally { clearTimeout(timer); controller.abort(); }
	};
	server.registerTool("memory_search", {
		description: "Search past experiences, decisions and knowledge in Loom. A result being read is not proof it was used. " +
			"Topic-like queries let topics and knowledge outrank single utterances; to find what someone said in a meeting or past conversation, search with the spoken phrase or pass types: [\"episode\"]. " +
			"An ep: result is one utterance: pass its ref to read_session to read the meeting or conversation around it. " + SEARCH_PERIOD_DESCRIPTION,
		inputSchema: {
			...periodSchema(), query: z.string().min(1), receipt: receiptArg, cwd: cwdArg, limit: z.number().int().min(1).max(50).default(10),
			types: z.array(z.enum(["knowledge", "topic", "episode"])).min(1).optional().describe("Restrict result kinds. Default: all three."),
		},
		annotations: { readOnlyHint: true },
	}, async ({ query, receipt, cwd, limit, types, ...when }) => run(async (store, call) => {
		if (receipt) active(store, receipt);
		const period = parsePeriod(when, localTimezone());
		const response = await memoryFor(store, call).query(await authFor(store), { text: query, limit, types, ...periodBody(period) })
			.catch(error => retrievalFailure(error, false));
		const result = searchResults(response, period);
		call.signal.throwIfAborted();
		expose(store, receipt, result.results.map((hit) => hit.ref));
		return result.results.some((hit) => hit.type === "episode" || hit.ref.startsWith("ep:"))
			? { ...result, next: "ep: results are single utterances. read_session with ref: <ep ref> reads the meeting or conversation around one in order." }
			: result;
	}, { receipt, cwd }));
	server.registerTool("list_sessions", {
		description: LIST_SESSIONS_DESCRIPTION,
		inputSchema: { ...listSessionsSchema(), receipt: receiptArg, cwd: cwdArg },
		annotations: { readOnlyHint: true },
	}, async ({ receipt, cwd, ...args }) => run(async (store, call) => {
		if (receipt) active(store, receipt);
		const result = await listSessions(memoryFor(store, call), await authFor(store), args, localTimezone())
			.catch(error => retrievalFailure(error, true));
		call.signal.throwIfAborted();
		expose(store, receipt, result.sessions.flatMap(session => session.topics.map(topic => topic.id)));
		return result;
	}, { receipt, cwd }));
	server.registerTool("memory_read", {
		description: "Read stored memories by ref. Follow evidence_refs for exact utterances or use read_session with the kn: ref for source conversations. An episode carries its session_id when it has one; read_session reads that session in order.",
		inputSchema: { refs: z.array(ref).min(1).max(5), receipt: receiptArg, cwd: cwdArg }, annotations: { readOnlyHint: true },
	}, async ({ refs, receipt, cwd }) => run(async (store, call) => {
		if (receipt) active(store, receipt);
		const result = await memoryFor(store, call).read(await authFor(store), { refs, max_chars_per_item: 8000 });
		call.signal.throwIfAborted();
		expose(store, receipt, result.results.map((hit) => hit.ref)); return result;
	}, { receipt, cwd }));
	server.registerTool("read_session", {
		description: "Read one captured session (a meeting transcript or a past conversation) in time order, as transcript lines. " +
			"Search returns single utterances; use this when you need what was said before and after one, or the whole meeting. " +
			"Give `ref` as an `ep:` id from memory_search to read from that utterance onward (its session is found for you), or `session_id` (for example `meeting:<uuid>`, as memory_read returns for an episode) to read from the beginning. " +
			"Give a `tp:` topic or `kn:` knowledge id as `ref` to list readable source sessions, then read one with its first_ref or session_id. " +
			"Source lists do not accept cursor, limit, from_start, max_chars or include_withheld. " +
			"Each line is `[time ref +N] Speaker [user|participant|...]: text`; `[user]` is the person whose memory this is, `+N` means N more consecutive utterances by the same speaker were merged into the line. " +
			"Pages are oldest first; pass `next_cursor` back as `cursor`, with the session_id this tool returned, to continue. " +
			"Lines spoken by other members whose text you cannot read are left out and counted in `withheld_omitted`, unless `include_withheld` is true.",
		inputSchema: {
			ref: z.string().regex(SESSION_REF, "ref must look like ep:123, tp:45 or kn:6. Use an id returned by memory_search").optional()
				.describe("ep:<n> to read the session around that utterance, or tp:<n> or kn:<n> to list source sessions"),
			session_id: z.string().min(1).max(512).optional().describe("A session id such as meeting:<uuid>. Use instead of ref to read a session from its start."),
			from_start: z.boolean().optional().describe("With an ep: ref, read its session from the first line instead of from that utterance. Default false."),
			cursor: z.string().min(1).max(512).optional().describe("next_cursor from the previous page"),
			limit: z.number().int().min(1).max(SESSION_MAX_LIMIT).optional().describe(`Utterances per page (1-${SESSION_MAX_LIMIT}, default ${SESSION_DEFAULT_LIMIT})`),
			max_chars: z.number().int().min(SESSION_MIN_CHARS).max(SESSION_MAX_CHARS).optional().describe(`Truncate each utterance at this many characters (default ${SESSION_DEFAULT_CHARS})`),
			include_withheld: z.boolean().optional().describe("Also show where other members spoke when you cannot read their text (no text, no speaker). Default false."),
			receipt: receiptArg, cwd: cwdArg,
		},
		annotations: { readOnlyHint: true },
	}, async ({ receipt, cwd, ...args }) => run(async (store, call) => {
		if (receipt) active(store, receipt);
		const result = await readSession(memoryFor(store, call), await authFor(store), args);
		call.signal.throwIfAborted();
		// Only the ref the agent asked for joins the offered set: a page holds up to 200
		// utterances, and a transcript line is not a recall candidate.
		if (args.ref) expose(store, receipt, [args.ref]);
		return result;
	}, { receipt, cwd }));
	server.registerTool("remember", {
		description: "Save a durable fact the user explicitly wants remembered. Search first. This writes user-sourced knowledge; do not use it for your own guesses. Experiences are captured automatically.",
		inputSchema: { content: z.string().min(1), title: z.string().optional(), receipt: receiptArg, cwd: cwdArg }, annotations: { readOnlyHint: false, destructiveHint: false },
	}, async ({ content, title, receipt, cwd }) => run(async (store, call) => memoryFor(store, call).remember(await authFor(store), { content, title }), { receipt, cwd }, true));
	server.registerTool("report_memory_use", {
		description: "Report the complete set of offered memories actually used on this turn, just before finishing. Empty means explicitly none. Only a completed turn sends feedback; a missing report stays unknown.",
		inputSchema: { receipt: z.string().uuid(), picked: z.array(ref).max(64) }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
	}, async ({ receipt: id, picked }) => run((store) => store.transaction(() => {
		const receipt = active(store, id);
		const offered = new Set(JSON.parse(receipt.offered) as string[]);
		if (picked.some((item) => !offered.has(item))) throw new Error("Report contains a memory not offered on this receipt. Read/search it with this receipt first.");
		const encoded = JSON.stringify([...new Set(picked)].sort());
		if (receipt.picked !== null && receipt.picked !== encoded) throw new Error("A different report was already recorded for this turn.");
		store.db.prepare("UPDATE receipts SET picked=? WHERE id=?").run(encoded, id);
		return { recorded: true, delivery: "after_turn_completion" };
	}), { receipt: id }));
	// Tool descriptions beat the system prompt: they are read right before the call.
	// Keep them in step with SERVER_INSTRUCTIONS.
	server.registerTool("inquiry_open", {
		description: "Register a question whose answer will take a hunt — a grep, several files, tracing a call path. Open it before you start digging, or the moment you notice you are already digging; if you only realize afterwards, open it then and close it right away with what you found. You are expected to answer it yourself. Open questions are shown again with the next prompt until you close them. The board is local to this machine and session.",
		inputSchema: { question: z.string().trim().min(1).max(QUESTION_MAX).describe("The question, one self-contained sentence"), why: z.string().max(QUESTION_MAX).optional().describe("What it would decide / what you would do differently (optional)"), receipt: boardReceipt },
		annotations: { readOnlyHint: false, destructiveHint: false },
	}, async ({ question, why, receipt }) => run(async (store, call) => {
		const item = await captureLock(store.home, () => openInquiry(store.home, lockedBoardSession(store, receipt, call), question, why));
		return { id: item.id, question: item.question, next: `Close it with inquiry_close("${item.id}", answer) the moment you learn the answer.` };
	}, { receipt }));
	server.registerTool("inquiry_close", {
		description: "Close an open question with what you learned, the moment you learn it. Write the answer for someone who has the question and nothing else — put the path, symbol, or value in it. Use status 'abandoned' if you could not settle it and say what you ruled out.",
		inputSchema: {
			id: z.string().min(1).describe("The inquiry id, e.g. q2"), answer: z.string().trim().min(1).max(ANSWER_MAX).describe("What you learned, self-contained"),
			status: z.enum(["resolved", "abandoned"]).optional(), receipt: boardReceipt,
		},
		annotations: { readOnlyHint: false, destructiveHint: false },
	}, async ({ id, answer, status, receipt }) => run(async (store, call) => {
		let session = "";
		const result = await captureLock(store.home, () => closeInquiry(store.home, session = lockedBoardSession(store, receipt, call), id, { answer, status }));
		if (!result.ok) {
			const open = openInquiries(readBoard(store.home, session)).map((item) => `"${item.id}" (${item.question.slice(0, 50)})`).join(", ");
			throw new Error(`inquiry_close failed: ${result.reason}. Open right now: ${open || "(none)"}.`);
		}
		return { id: result.item.id, state: result.item.state };
	}, { receipt }));
	server.registerTool("inquiry_list", {
		description: "Show this session's working board: open and closed inquiries with their answers.",
		inputSchema: { receipt: boardReceipt }, annotations: { readOnlyHint: true },
	}, async ({ receipt }) => run((store) => {
		const board = readBoard(store.home, boardSession(store, receipt));
		return { inquiries: board.inquiries.map(({ id, state, question, why, answer }) => ({ id, state, question, why, answer })) };
	}, { receipt }));
	server.registerTool("memory_status", {
		description: "Show capture backlog, blocked sources and delivery state without exposing credentials or conversation content. When Loom is not signed in it returns login_url: a link for the person to open in a browser, after which capture starts by itself.",
		inputSchema: { receipt: receiptArg, cwd: cwdArg }, annotations: { readOnlyHint: true },
	}, async ({ receipt, cwd }, extra) => {
		// An idle stop asks for one forced drain first. Failures stay in the queue and in the status below.
		if (extra._meta?.[FLUSH_META] === true && options.flush) await options.flush().catch(() => {});
		if (!status) return run((store) => store.status());
		const background = extra._meta?.[HEARTBEAT_META] === true || extra._meta?.[FLUSH_META] === true;
		try { return json(await status({ receipt, cwd }, { startLogin: !background })); }
		catch (error) {
			// A receipt from another account or a missing scope is the agent's to fix: say so.
			if (error instanceof RoutingError) return { ...json({ error: error.message }), isError: true };
			return { ...json({ error: "Loom status is temporarily unavailable. Existing queues are retained." }), isError: true };
		}
	});
	return server;
}

/** Picks are not idempotent on the server. An ambiguous HTTP outcome is retained
 * as unknown, never blindly retried into duplicate reinforcement. */
export async function deliverUsage(store: Store, fetcher = fetch): Promise<void> {
	if (store.get("usageRetryAt", 0) > Date.now()) return;
	const receipt = store.transaction(() => {
		const row = store.db.prepare("SELECT * FROM receipts WHERE state='ready' LIMIT 1").get() as unknown as Receipt | undefined;
		if (row) store.db.prepare("UPDATE receipts SET state='attempted' WHERE id=?").run(row.id);
		return row;
	});
	if (!receipt) return;
	if ((JSON.parse(receipt.offered) as string[]).length === 0) {
		store.db.prepare("UPDATE receipts SET state='no_candidates' WHERE id=?").run(receipt.id); return;
	}
	try {
		await api(store, "/ingest/picks", {
			session_id: store.get(`recallSession:${receipt.id}`, `agent-recall:${digest(receipt.session)}`),
			picked: JSON.parse(receipt.picked!), offered: JSON.parse(receipt.offered), context: receipt.context,
		}, fetcher);
		store.db.prepare("UPDATE receipts SET state='sent' WHERE id=?").run(receipt.id);
	} catch (error) {
		// No feedback reached the service if obtaining credentials failed, or the
		// service explicitly denied authentication. Retain it for reconnection.
		const denied = error instanceof CredentialUnavailableError || error instanceof DeliveryError && [401, 403].includes(error.status);
		store.db.prepare("UPDATE receipts SET state=? WHERE id=?").run(denied ? "ready" : "delivery_unknown", receipt.id);
		if (denied) store.set("usageRetryAt", Date.now() + 300_000);
	}
}
