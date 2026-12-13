import { isAbsolute, relative, resolve, sep } from "node:path";
import type { JsonRecord } from "./collector.js";
import { createHash, randomUUID } from "node:crypto";
import { api, CredentialUnavailableError, deadUploader, DeliveryError } from "./delivery.js";
import { Store } from "./store.js";

/**
 * The working board, ported from Loom CLI's src/inquiry: questions the model opens
 * while it hunts for an answer, closed with what it found. A closed question lands
 * in the graph as knowledge (/ingest/inquiries, category "inquiry"), so the next
 * session gets the answer instead of repeating the hunt. An open question lands
 * too, unindexed, so the server's open-inquiry channel can show it as unresolved.
 *
 * The client never accumulates anything itself; it is only the producer. What this
 * host lacks compared to Loom CLI is a per-LLM-call tail: the board is injected
 * once per prompt (UserPromptSubmit) and, at most once per question, as a forced
 * follow-up turn when the model tries to stop with a hunted-but-unclosed question.
 */

export const BOARD_TAG_OPEN = "<loom.system.board>";
export const BOARD_TAG_CLOSE = "</loom.system.board>";
/** About 300 tokens. The block is re-read on every prompt; this is the rein. */
export const BUDGET_CHARS = 1200;
const LINE_MAX = 140;
const TITLE_MAX = 180;
/** Same ceiling as the server's `anchors: max(16)`; a longer list is a 400, which drops the landing. */
export const MAX_ANCHORS = 16;
/** Lower than the server ceiling so the model keeps room to narrow by hand. */
export const AUTO_GROUNDED_MAX = 8;
/** How long a landing waits for the turn's captured user message to be acknowledged
 * before it goes out without a grounding episode. A wrong turn's episode is worse
 * than none, so grounding is never guessed from an older acknowledgement. */
export const LANDING_GROUNDING_WAIT_MS = 60_000;
/** The transcript's timestamp for a user message and the UserPromptSubmit hook's
 * clock can disagree by up to this much either way. A message within it of the
 * turn's start may belong to the turn; one within it of the previous turn's start
 * may belong to that turn instead, and is never cited. */
export const TURN_SKEW_MS = 10_000;
/** One pump lands at most this many board requests across all its graphs, after
 * every graph's capture and usage, and starts one only if it can finish (with an
 * OAuth refresh retry) before the budget ends: the MCP worker's 60 s watchdog
 * covers the whole pump. The backlog continues on the next pump, a second later.
 * The SessionEnd/explicit flush has no watchdog and no next pump to rely on: it
 * lands everything it can within FLUSH_BUDGET_MS, waits for a busy board lease,
 * and does not wait for grounding once capture has drained. */
export const BOARD_REQUESTS_PER_PUMP = 3;
export const BOARD_PUMP_BUDGET_MS = 35_000;
export const FLUSH_BUDGET_MS = 120_000;
/** One request's timeout; with a refresh retry a request can take twice this. */
export const BOARD_REQUEST_TIMEOUT_MS = 10_000;
/** A pump's board allowance, shared by every graph the pump visits. */
export interface BoardBudget { requests: number; deadline: number; requestMs: number; final: boolean }
export function boardBudget(limits: { requests: number; budgetMs: number; requestMs?: number; final?: boolean } = { requests: BOARD_REQUESTS_PER_PUMP, budgetMs: BOARD_PUMP_BUDGET_MS }): BoardBudget {
	return { requests: limits.requests, deadline: Date.now() + limits.budgetMs, requestMs: limits.requestMs ?? BOARD_REQUEST_TIMEOUT_MS, final: limits.final ?? false };
}
export function flushBudget(): BoardBudget { return boardBudget({ requests: Infinity, budgetMs: FLUSH_BUDGET_MS, final: true }); }
const fits = (budget: BoardBudget) => budget.requests > 0 && Date.now() + 2 * budget.requestMs <= budget.deadline;
/** Acknowledged user messages kept per session, so a question from an earlier turn
 * whose message was acknowledged in the same batch as a later one still finds its own. */
const GROUNDING_HISTORY = 16;
const SERVER_ANSWER_MAX = 32_000;
/** The server's limit on question and why. */
const SERVER_TEXT_MAX = 2_000;

export type InquiryState = "open" | "resolved" | "abandoned";
export interface Inquiry {
	session: string; id: string; title: string; why: string | null; state: InquiryState; answer: string | null;
	grounded: string[]; anchors: string[]; ref: number | null; opened_at: number; closed_at: number | null;
	opened_seq: number; landed: string; landing_error: string | null; nudged: number;
	/** Grounding window floors (exclusive) of the turns that opened and closed it; null without hooks. */
	open_floor: number | null; close_floor: number | null;
	/** Content keys of the prompts that began those turns; null when unknown. */
	open_prompt: string | null; close_prompt: string | null;
	/** grounded_by the open landed with (JSON), kept for the close's lineage. */
	open_grounded: string | null;
	/** Set before an open is sent: it may have committed even if its reply was lost. */
	open_attempted: number;
}
export interface Todo { title: string; state: "pending" | "active" | "done" }
export interface BoardSnapshot { todos: Todo[]; inquiries: Inquiry[] }
export type CloseResult = { ok: true; item: Inquiry } | { ok: false; reason: "not_found" | "already_closed" | "empty_answer" };

interface Row { [key: string]: unknown }
const rowToInquiry = (row: Row): Inquiry => ({
	...(row as unknown as Inquiry),
	grounded: JSON.parse(String(row.grounded ?? "[]")) as string[],
	anchors: JSON.parse(String(row.anchors ?? "[]")) as string[],
});

function gist(value: unknown, max: number): string {
	const one = String(value ?? "").replace(/\s+/g, " ").trim();
	return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** The server's anchor grammar (nd-cloud anchors.ts): prefix, no whitespace, kebab rules. */
const ANCHOR_RE = /^(file|sym|err|rule):(\S+)$/;
function normalizeAnchors(raw: readonly unknown[] | undefined): string[] {
	const seen = new Set<string>();
	for (const value of raw ?? []) {
		const text = String(value ?? "").trim();
		if (text.length > 128) continue;
		const match = ANCHOR_RE.exec(text);
		if (!match || (match[1] === "rule" && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(match[2]!))) continue;
		seen.add(text);
		if (seen.size >= MAX_ANCHORS) break;
	}
	return [...seen];
}

// ── Touches: what the session actually opened, recorded by the client ─────────
// Grounding dictated by the model goes wrong twice: at open time it has not looked
// yet and invents symbols; at close time it retypes what the client already saw.
// Only tools that take one file path count; bash/grep/glob name search scopes,
// not files that were read.
const PATH_ARGS: Record<string, string> = {
	Read: "file_path", Edit: "file_path", Write: "file_path", MultiEdit: "file_path", NotebookEdit: "notebook_path",
	read: "file_path", edit: "file_path", write: "file_path", str_replace: "path", create: "path",
};

/** `file:` anchors are repo-relative so one file is one node. Paths outside cwd are dropped. */
export function toRepoRelative(raw: unknown, cwd: string): string | null {
	if (typeof raw !== "string" || !raw.trim() || !isAbsolute(cwd)) return null;
	const absolute = isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
	const rel = relative(resolve(cwd), absolute);
	if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) return null;
	return rel.split(sep).join("/");
}

export function recordTouch(store: Store, session: string, toolName: unknown, toolInput: unknown, cwd: unknown): void {
	const key = PATH_ARGS[String(toolName ?? "")];
	if (!key || !toolInput || typeof toolInput !== "object" || typeof cwd !== "string") return;
	const file = toRepoRelative((toolInput as JsonRecord)[key], cwd);
	if (file) store.db.prepare("INSERT INTO touches(session,file) VALUES (?,?)").run(session, file);
}
function touchSeq(store: Store, session: string): number {
	return Number(store.db.prepare("SELECT COALESCE(MAX(seq),0) seq FROM touches WHERE session=?").get(session)?.seq ?? 0);
}
function touchedFiles(store: Store, session: string, afterSeq: number, limit: number): string[] {
	const rows = store.db.prepare("SELECT file FROM touches WHERE session=? AND seq>? ORDER BY seq DESC").all(session, afterSeq);
	return [...new Set(rows.map((row) => String(row.file)))].slice(0, limit);
}
function currentFile(store: Store, session: string): string | null {
	const row = store.db.prepare("SELECT file FROM touches WHERE session=? ORDER BY seq DESC LIMIT 1").get(session);
	return row ? String(row.file) : null;
}

// ── Ledger ─────────────────────────────────────────────────────────────────────
interface Turn { at: number; prev: number | null; prompt?: string | null; prevPrompt?: string | null }
/** Identifies a prompt by content, so grounding cites the message the person
 * typed and not a transcript-generated user record or a neighbouring turn's. Both
 * sides are scrubbed by the same redactor before keying. */
export function promptKey(text: string): string | null {
	const normal = text.replace(/\s+/g, " ").trim();
	return normal ? createHash("sha256").update(normal).digest("hex").slice(0, 24) : null;
}
function turnKey(session: string): string { return `turnAt:${session}`; }
function currentTurn(store: Store, session: string): Turn | null {
	const value = store.get<Turn | number | null>(turnKey(session), null);
	return typeof value === "number" ? { at: value, prev: null } : value;
}
/** Messages captured after this time (exclusive) may be the current turn's: at
 * most TURN_SKEW_MS before its start, and more than TURN_SKEW_MS after the
 * previous turn's start. Two prompts closer than twice the skew leave no window:
 * neither message is cited rather than risking the wrong one. */
function groundingFloor(store: Store, session: string): number | null {
	const turn = currentTurn(store, session);
	if (!turn) return null;
	// The same text typed twice in a row: neither time nor content can tell the two
	// messages apart when the earlier one was recorded late, so none is cited.
	if (turn.prompt && turn.prompt === turn.prevPrompt) return null;
	return Math.max(turn.at - TURN_SKEW_MS - 1, turn.prev === null ? -Infinity : turn.prev + TURN_SKEW_MS);
}
/** Scrubbed as written and again once whitespace is collapsed, as the gist will:
 * a field split across lines ("accessToken":\n"…") is matched only once it is
 * joined, and either way before anything is cut. */
function scrubFlat(store: Store, text: string): string {
	const redactor = store.redactor();
	return redactor.text(redactor.text(text).replace(/\s+/g, " ").trim());
}
/** For text that keeps its lines (an answer): line breaks around a colon are
 * joined for a second pass, so a field split across lines ("accessToken":\n"…")
 * is recognized. The joined text is kept only when that pass finds something;
 * otherwise the answer keeps its lines as written. */
function scrubLines(store: Store, text: string): string {
	const redactor = store.redactor();
	const scrubbed = redactor.text(text);
	const joined = scrubbed.replace(/[ \t]*\r?\n\s*:/g, ":").replace(/:[ \t]*\r?\n\s*/g, ": ");
	const rescrubbed = redactor.text(joined);
	return rescrubbed === joined ? scrubbed : rescrubbed;
}
export function openInquiry(store: Store, session: string, question: string, why?: string): Inquiry {
	return store.transaction(() => {
		// One past the highest id, not the count: a row removed by hand or a
		// pre-release build must not make the next id collide with a survivor.
		const highest = Number(store.db.prepare("SELECT COALESCE(MAX(CAST(SUBSTR(id,2) AS INTEGER)),0) n FROM inquiries WHERE session=? AND id LIKE 'q%'").get(session)!.n);
		const id = `q${highest + 1}`;
		// Where the model stands when it asks: the last file it opened, not a symbol it guesses.
		const here = currentFile(store, session);
		const anchors = here ? [`file:${here}`] : [];
		// Scrub before shortening: a credential cut by the gist is no longer whole
		// for the redactor to recognize, and its prefix would leave the machine.
		// Kept whole (to the server's limit): the graph's knowledge is the full question.
		// Only the board display shortens it.
		const title = gist(scrubFlat(store, question), SERVER_TEXT_MAX);
		if (!title) throw new Error("The question is empty.");
		const reason = gist(scrubFlat(store, why ?? ""), SERVER_TEXT_MAX);
		store.db.prepare(`INSERT INTO inquiries(session,id,title,why,anchors,opened_at,opened_seq,open_floor,open_prompt) VALUES (?,?,?,?,?,?,?,?,?)`)
			.run(session, id, title, reason || null, JSON.stringify(anchors), Date.now(), touchSeq(store, session), groundingFloor(store, session), currentTurn(store, session)?.prompt ?? null);
		return getInquiry(store, session, id)!;
	});
}
export function getInquiry(store: Store, session: string, id: string): Inquiry | undefined {
	const row = store.db.prepare("SELECT * FROM inquiries WHERE session=? AND id=?").get(session, id) as Row | undefined;
	return row ? rowToInquiry(row) : undefined;
}
export function closeInquiry(store: Store, session: string, id: string, input: { answer: string; grounded?: readonly unknown[] | undefined; status?: "resolved" | "abandoned" | undefined }): CloseResult {
	return store.transaction(() => {
		const item = getInquiry(store, session, id);
		if (!item) return { ok: false, reason: "not_found" };
		if (item.state !== "open") return { ok: false, reason: "already_closed" };
		const answer = scrubLines(store, String(input.answer ?? "").trim());
		if (!answer) return { ok: false, reason: "empty_answer" };
		// The model's narrowing wins: what was read and what settled the answer differ,
		// and only the reader knows the latter. Otherwise the files opened after the
		// question are the grounding; if none (a question registered after the hunt),
		// the most recent files are, so the costliest answers do not land ungrounded.
		const narrowed = normalizeAnchors(input.grounded);
		const since = touchedFiles(store, session, item.opened_seq, AUTO_GROUNDED_MAX);
		const auto = (since.length ? since : touchedFiles(store, session, 0, AUTO_GROUNDED_MAX)).map((file) => `file:${file}`);
		const grounded = narrowed.length ? narrowed : auto;
		// A close is a new body: an open landing the server rejected does not stop it,
		// and it lands as one closed row (ref is still null). The close cites its own
		// turn's message, so the turn is the close's.
		store.db.prepare("UPDATE inquiries SET state=?,answer=?,grounded=?,closed_at=?,close_floor=?,close_prompt=?,landing_error=NULL WHERE session=? AND id=?")
			.run(input.status === "abandoned" ? "abandoned" : "resolved", answer.slice(0, SERVER_ANSWER_MAX), JSON.stringify(grounded), Date.now(), groundingFloor(store, session), currentTurn(store, session)?.prompt ?? null, session, id);
		return { ok: true, item: getInquiry(store, session, id)! };
	});
}
export function openInquiries(store: Store, session: string): Inquiry[] {
	return (store.db.prepare("SELECT * FROM inquiries WHERE session=? AND state='open' ORDER BY opened_at").all(session) as Row[]).map(rowToInquiry);
}
export function snapshot(store: Store, session: string): BoardSnapshot {
	const todos = store.db.prepare("SELECT todos FROM board_todos WHERE session=?").get(session);
	return {
		todos: todos ? JSON.parse(String(todos.todos)) as Todo[] : [],
		inquiries: (store.db.prepare("SELECT * FROM inquiries WHERE session=? ORDER BY opened_at").all(session) as Row[]).map(rowToInquiry),
	};
}
/** The host's own task list (TodoWrite) is the plan; the board mirrors it rather than
 * asking the model to maintain a second one. */
export function mirrorTodos(store: Store, session: string, toolInput: unknown): void {
	const todos = (toolInput as JsonRecord | null)?.todos;
	if (!Array.isArray(todos)) return;
	const mapped: Todo[] = todos.map((todo): Todo => {
		const item = (todo ?? {}) as JsonRecord;
		const status = String(item.status ?? "pending");
		return { title: gist(item.content ?? item.title, TITLE_MAX), state: status === "completed" ? "done" : status === "in_progress" ? "active" : "pending" };
	}).filter((todo) => todo.title);
	store.db.prepare("INSERT OR REPLACE INTO board_todos(session,todos) VALUES (?,?)").run(session, JSON.stringify(mapped));
}

// ── Block ──────────────────────────────────────────────────────────────────────
// Measured in Loom CLI: the same opening instruction fired 0 times from the system
// prompt and immediately from the user-message position; after the user message
// 88%, before it 50%. UserPromptSubmit's additionalContext is the winning position.
const OPEN_TRIGGER = "About to grep or read around to settle something? Open it first: inquiry_open(\"...\") — then dig, and inquiry_close it yourself the moment you know.";

const CLOSE_GUIDANCE = "Close one the moment you learn its answer: inquiry_close(id, answer, grounded). Do not carry an answered question into the next turn.";

/** Rows in order while they fit; never one past the budget. */
function fill(lines: string[], budget: number): { taken: string[]; dropped: number } {
	const taken: string[] = []; let used = 0;
	for (const line of lines) {
		if (used + line.length + 1 > budget) break;
		taken.push(line); used += line.length + 1;
	}
	return { taken, dropped: lines.length - taken.length };
}
/** Pure: the same snapshot renders the same bytes. Null when there is nothing to carry.
 * The whole block, tags and notices included, stays within BUDGET_CHARS. */
export function renderBoardBlock(snap: BoardSnapshot, opts: { promptOpen?: boolean } = {}): string | null {
	const openTodos = snap.todos.filter((todo) => todo.state !== "done");
	const doneCount = snap.todos.length - openTodos.length;
	const open = snap.inquiries.filter((item) => item.state === "open");
	// Nudge to open only when nothing is open; asking again on top of a waiting question is noise.
	const promptOpen = opts.promptOpen === true && open.length === 0;
	if (openTodos.length === 0 && open.length === 0 && !promptOpen) return null;
	const todoLines = openTodos.map((todo) => `  ${todo.state === "active" ? "▸" : " "} ${gist(todo.title, LINE_MAX)}`);
	const inquiryLines = open.map((item) => `    ${item.id} ${gist(item.title, LINE_MAX)}${item.why ? ` — ${gist(item.why, 60)}` : ""}`);
	const size = (lines: string[]) => lines.reduce((n, line) => n + line.length + 1, 0);
	const inquiryHeader = `open inquiries (${open.length})`;
	const todoHeader = `todo ${doneCount}/${snap.todos.length} done`;
	const inquiryMore = (dropped: number) => `    (+${dropped} more — inquiry_list)`;
	const todoMore = (dropped: number) => `    (+${dropped} more)`;
	// Everything but the rows is fixed; overflow notices are reserved at their longest.
	const fixed = [BOARD_TAG_OPEN, BOARD_TAG_CLOSE,
		...(open.length ? [inquiryHeader, CLOSE_GUIDANCE, inquiryMore(open.length)] : []),
		...(openTodos.length ? [todoHeader, todoMore(openTodos.length)] : []),
		...(promptOpen ? [OPEN_TRIGGER] : [])];
	const room = BUDGET_CHARS - size(fixed);
	// Questions are the point of the board: they get at least half the room, and
	// whatever the todos leave.
	const inquiryRoom = Math.min(size(inquiryLines), Math.max(Math.floor(room / 2), room - size(todoLines)));
	const inquiries = fill(inquiryLines, inquiryRoom);
	const todos = fill(todoLines, room - size(inquiries.taken));
	const sections: string[] = [];
	if (open.length) {
		sections.push(inquiryHeader, ...inquiries.taken);
		if (inquiries.dropped) sections.push(inquiryMore(inquiries.dropped));
		sections.push(CLOSE_GUIDANCE);
	}
	if (openTodos.length) {
		sections.push(todoHeader, ...todos.taken);
		if (todos.dropped) sections.push(todoMore(todos.dropped));
	}
	if (promptOpen) sections.push(OPEN_TRIGGER);
	return [BOARD_TAG_OPEN, ...sections, BOARD_TAG_CLOSE].join("\n");
}

// ── Hooks ──────────────────────────────────────────────────────────────────────
export interface BoardHookOutput { context?: string; decision?: "block"; reason?: string; heldTurnEnds?: boolean }

function heldKey(session: string): string { return `boardHeld:${session}`; }
/** Whether the board has suspended this session's turn for a forced follow-up. */
export function turnHeld(store: Store, session: string): boolean { return store.get(heldKey(session), false); }
/** A Stop the board blocks keeps unreported receipts open for the forced follow-up,
 * but a receipt whose use was already reported is sealed as ready, as any Stop
 * seals it, so the report is delivered and not lost to the next prompt. */
export function sealReported(store: Store, session: string): void {
	store.db.prepare("UPDATE receipts SET state='ready' WHERE session=? AND state='open' AND picked IS NOT NULL").run(session);
}
/** Whether this Stop ends the turn for usage receipts. A Stop the board blocks does
 * not: the model is sent back to close its questions and may report memory use
 * then. The forced follow-up's own Stop (stop_hook_active) ends it instead; a
 * follow-up forced by another hook does not. Undefined for other events. */
export function stopEndsTurn(input: JsonRecord, board: BoardHookOutput): boolean | undefined {
	if (String(input.hook_event_name ?? "") !== "Stop") return undefined;
	if (board.decision === "block") return false;
	return input.stop_hook_active !== true || board.heldTurnEnds === true;
}

/** boardHook for the session's current graph, and for the forced follow-up's Stop
 * the held-turn marker in whichever graph set it: a graph switch during the
 * follow-up moves the session, not the marker. */
export function boardHookAcross(store: Store, others: readonly Store[], input: JsonRecord): BoardHookOutput {
	const output = boardHook(store, input);
	const session = String(input.session_id ?? "");
	if (!session || output.heldTurnEnds || String(input.hook_event_name ?? "") !== "Stop" || input.stop_hook_active !== true) return output;
	for (const other of others) {
		if (other === store || !other.get(heldKey(session), false)) continue;
		other.db.prepare("DELETE FROM settings WHERE key=?").run(heldKey(session));
		return { ...output, heldTurnEnds: true };
	}
	return output;
}

/** Runs inside capture.lock; touches SQLite only. Returns nothing for a session
 * without board state so hosts that do not use the board see no change. */
export function boardHook(store: Store, input: JsonRecord): BoardHookOutput {
	const event = String(input.hook_event_name ?? "");
	const session = String(input.session_id ?? "");
	if (!session) return {};
	if (event === "PreToolUse") recordTouch(store, session, input.tool_name, input.tool_input, input.cwd);
	if (event === "PostToolUse" && input.tool_name === "TodoWrite") mirrorTodos(store, session, input.tool_input);
	if (event === "UserPromptSubmit") {
		const prompt = typeof input.prompt === "string" ? promptKey(store.redactor().text(input.prompt)) : null;
		const previous = currentTurn(store, session);
		store.set(turnKey(session), { at: Date.now(), prev: previous?.at ?? null, prompt, prevPrompt: previous?.prompt ?? null } satisfies Turn);
		const block = renderBoardBlock(snapshot(store, session), { promptOpen: touchSeq(store, session) > 0 });
		return block ? { context: block } : {};
	}
	if (event === "Stop" && input.stop_hook_active === true && store.get(heldKey(session), false)) {
		store.db.prepare("DELETE FROM settings WHERE key=?").run(heldKey(session));
		return { heldTurnEnds: true };
	}
	if (event === "Stop" && input.stop_hook_active !== true) {
		store.db.prepare("DELETE FROM settings WHERE key=?").run(heldKey(session));
		// A question that was hunted after it was opened and is still open when the
		// turn ends is probably answered in the model's head. One forced follow-up
		// per question asks for the close; a question kept open on purpose survives
		// the session, which is the open-inquiry channel's job.
		const hunted = openInquiries(store, session).filter((item) => !item.nudged && touchedFiles(store, session, item.opened_seq, 1).length > 0);
		if (hunted.length) {
			store.transaction(() => {
				for (const item of hunted) store.db.prepare("UPDATE inquiries SET nudged=1 WHERE session=? AND id=?").run(session, item.id);
				store.set(heldKey(session), true);
				sealReported(store, session);
			});
			const list = hunted.map((item) => `${item.id} "${gist(item.title, 80)}"`).join(", ");
			return { decision: "block", reason: `Open Loom inquiries you dug into are still unanswered: ${list}. If you learned the answer, call inquiry_close(id, answer) now so the next session skips your hunt; if you could not settle it, close it with status "abandoned" and what you ruled out; if it must stay open across sessions, say so in one line and finish.` };
		}
	}
	if (event === "SessionEnd") {
		// A session that ends without a completing Stop (cancelled during a forced
		// follow-up) leaves its receipt open; board tools accept only open receipts,
		// so it must not outlive the session. Sealed as a Stop would seal it.
		store.db.prepare("UPDATE receipts SET state=CASE WHEN picked IS NULL THEN 'unknown' ELSE 'ready' END WHERE session=? AND state='open'").run(session);
		store.db.prepare("DELETE FROM touches WHERE session=?").run(session);
		store.db.prepare("DELETE FROM settings WHERE key IN (?,?)").run(turnKey(session), heldKey(session));
	}
	return {};
}

// ── Landing ────────────────────────────────────────────────────────────────────
interface Grounding { id: number; at: number; prompt?: string | null }
/** The session's recently acknowledged user messages, oldest first. */
export function groundingKey(session: string): string { return `userEpisodes:${session}`; }

/** What a captured user record says about being a typed prompt: excluded when the
 * host generated it (isMeta, a resume or compaction summary), otherwise keyed by
 * its text when the record is whole in one part. */
function promptOf(content: unknown, parts: unknown): { generated: boolean; prompt: string | null } {
	if (typeof content !== "string") return { generated: false, prompt: null };
	if (parts !== 1) return { generated: /"(isMeta|isCompactSummary|isVisibleInTranscriptOnly)"\s*:\s*true/.test(content), prompt: null };
	let record: JsonRecord;
	try { record = JSON.parse(content) as JsonRecord; } catch { return { generated: false, prompt: null }; }
	if (record.isMeta === true || record.isCompactSummary === true || record.isVisibleInTranscriptOnly === true) return { generated: true, prompt: null };
	if (record.type === "hook_observation") return { generated: false, prompt: typeof record.prompt === "string" ? promptKey(record.prompt) : null };
	const body = (record.message as JsonRecord | undefined)?.content;
	const text = typeof body === "string" ? body
		: Array.isArray(body) ? body.filter((block) => (block as JsonRecord)?.type === "text").map((block) => String((block as JsonRecord).text ?? "")).join("\n") : "";
	return { generated: false, prompt: promptKey(text) };
}

/** Called with each acknowledged batch: remembers the captured user messages of each
 * host session with their episode ids, capture times and prompt keys. Board
 * landings cite the one that began the question's turn as grounded_by. */
export function rememberGrounding(store: Store, rows: Array<{ id: string; body: string }>, acknowledged: Map<string, number | undefined>): void {
	const found = new Map<string, Grounding[]>();
	for (const row of rows) {
		const id = acknowledged.get(row.id);
		if (typeof id !== "number") continue;
		let episode: { actor_type?: string; type?: string; content?: unknown; created_at?: string; metadata?: { source_session_id?: unknown; part?: unknown; parts?: unknown } };
		try { episode = JSON.parse(row.body); } catch { continue; }
		if (episode.actor_type !== "user" || episode.type !== "message" || episode.metadata?.part !== 1) continue;
		const session = episode.metadata?.source_session_id;
		const at = typeof episode.created_at === "string" ? Date.parse(episode.created_at) : NaN;
		if (typeof session !== "string" || !Number.isFinite(at)) continue;
		const { generated, prompt } = promptOf(episode.content, episode.metadata?.parts);
		if (generated) continue;
		found.set(session, [...found.get(session) ?? [], { id, at, prompt }]);
	}
	for (const [session, added] of found) {
		const known = store.get<Grounding[]>(groundingKey(session), []);
		const merged = [...new Map([...known, ...added].map((item) => [item.id, item])).values()]
			.sort((a, b) => a.at - b.at).slice(-GROUNDING_HISTORY);
		store.set(groundingKey(session), merged);
	}
}

/** The user message that began a turn: the latest acknowledged one after the turn's
 * floor and no later than the event, whose prompt key matches the turn's when the
 * turn's is known. A message recorded late after a slow hook can pass the time floor
 * of the next turn; its key does not, and a message without a key (a record split
 * across capture parts) is not cited for a keyed turn. None when the turn is unknown or its message is
 * not acknowledged yet; a wrong turn's message is worse than none. */
function groundingFor(store: Store, session: string, floor: number | null, prompt: string | null, eventAt: number): number[] {
	if (floor === null || floor === undefined) return [];
	const match = store.get<Grounding[]>(groundingKey(session), [])
		.filter((candidate) => candidate.at > floor && candidate.at <= eventAt && (!prompt || candidate.prompt === prompt)).at(-1);
	return match ? [match.id] : [];
}
/** The question's turn message: what the open landed with, or, when it landed
 * with none (its message was not acknowledged within the wait), found now. */
function openGrounding(store: Store, item: Inquiry): number[] {
	const landed = item.open_grounded ? JSON.parse(item.open_grounded) as number[] : [];
	return landed.length ? landed : groundingFor(store, item.session, item.open_floor, item.open_prompt, item.opened_at);
}

const BOARD_LEASE = "boardUploader";
/** One board uploader across processes (MCP workers, the detached SessionEnd flush),
 * like the episode uploader's lease: two would race an open against its close. */
function claimBoardLease(store: Store): string | null {
	const owner = randomUUID();
	return store.transaction(() => {
		// Read under the lease: a process that read an old retry time and then took
		// the lease after another recorded a Retry-After would send through it.
		if (store.get("boardRetryAt", 0) > Date.now()) return null;
		const lease = store.get<{ owner: string; until: number; pid?: number }>(BOARD_LEASE, { owner: "", until: 0 });
		if (lease.until > Date.now() && !deadUploader(lease.pid)) return null;
		store.set(BOARD_LEASE, { owner, until: Date.now() + 60_000, pid: process.pid });
		return owner;
	});
}
/** Extends the lease before each request, so it outlives the request (60 s against
 * at most two request timeouts); false when another process holds it now. */
function renewBoardLease(store: Store, owner: string): boolean {
	return store.transaction(() => {
		if (store.get(BOARD_LEASE, { owner: "" }).owner !== owner) return false;
		store.set(BOARD_LEASE, { owner, until: Date.now() + 60_000, pid: process.pid });
		return true;
	});
}
function releaseBoardLease(store: Store, owner: string): void {
	store.transaction(() => { if (store.get(BOARD_LEASE, { owner: "" }).owner === owner) store.set(BOARD_LEASE, { owner: "", until: 0 }); });
}

/** A request the server rejects outright will be rejected again. */
const rejected = (error: unknown) => error instanceof DeliveryError && [400, 404, 413, 422].includes(error.status);

/** Opened questions land once as `open`; a close updates the same row. Sending a
 * second insert would split one question into an open row and a closed row, and
 * the open-inquiry channel would hold an answered question forever. */
export async function deliverBoard(store: Store, fetcher = fetch, budget: BoardBudget = boardBudget()): Promise<void> {
	if (!fits(budget)) return;
	let owner = claimBoardLease(store);
	// The final flush waits for another uploader rather than exiting with rows queued.
	while (!owner && budget.final && store.get("boardRetryAt", 0) <= Date.now() && fits(budget)) {
		await new Promise((resolve) => setTimeout(resolve, 250));
		owner = claimBoardLease(store);
	}
	if (!owner) return;
	try { await landPending(store, fetcher, budget, owner); }
	finally { releaseBoardLease(store, owner); }
}

async function landPending(store: Store, fetcher: typeof fetch, budget: BoardBudget, owner: string): Promise<void> {
	const canSend = () => fits(budget) && renewBoardLease(store, owner);
	const send = (body: JsonRecord) => { budget.requests--; return api<{ ok?: boolean; id?: number }>(store, "/ingest/inquiries", body, fetcher, budget.requestMs); };
	const acknowledged = (result: { ok?: boolean; id?: number }): number => {
		if (!result?.ok || typeof result.id !== "number") throw new Error("Loom did not acknowledge the inquiry.");
		return result.id;
	};
	const backOff = (error: unknown) => {
		const denied = error instanceof CredentialUnavailableError || error instanceof DeliveryError && [401, 403].includes(error.status);
		store.set("boardRetryAt", Date.now() + (denied ? 300_000 : Math.max(15_000, error instanceof DeliveryError ? error.retryAfterMs : 0)));
	};
	const where = "WHERE session=? AND id=?";
	const pending = (store.db.prepare("SELECT * FROM inquiries WHERE landed<>state AND landing_error IS NULL ORDER BY opened_at, closed_at").all() as Row[]).map(rowToInquiry);
	for (const item of pending) {
		if (!canSend()) return;
		const closing = item.state !== "open";
		const eventAt = closing ? item.closed_at ?? item.opened_at : item.opened_at;
		// Episodes of this session still queued, in any of its segments (a source moves
		// to a new segment while an older one drains): the grounding message may be
		// among them. Wait for them, but not past the window.
		const queued = store.db.prepare(`SELECT 1 FROM outbox WHERE segment IN
		 (SELECT segments.id FROM segments JOIN sources ON sources.id=segments.source WHERE sources.session=?) LIMIT 1`).get(item.session);
		// The final flush drained capture first; what is still queued will not be
		// acknowledged by this process, and nothing follows it.
		if (queued && !budget.final && Date.now() < eventAt + LANDING_GROUNDING_WAIT_MS) continue;
		// The fields were scrubbed when written; scrub again for credentials learned
		// since. "[REDACTED]" can be longer than what it replaces, so cut to the
		// server's limits after.
		const redactor = store.redactor();
		const scrub = (text: string, max: number) => redactor.text(text).slice(0, max);
		const common = {
			question: scrub(item.title, SERVER_TEXT_MAX),
			...(item.why ? { why: scrub(item.why, SERVER_TEXT_MAX) } : {}),
		};
		const keyBase = `inquiry:${item.session}:${item.id}:${item.opened_at}`;
		const openGrounded = openGrounding(store, item);
		const openAnchors = normalizeAnchors(item.anchors.map((anchor) => redactor.text(anchor)));
		const openBody = {
			...common, status: "open",
			...(openAnchors.length ? { anchors: openAnchors } : {}),
			...(openGrounded.length ? { grounded_by: openGrounded } : {}),
			// Open and close must differ; the same key would hand the close the open's idempotent reply.
			idempotency_key: `${keyBase}:open`,
		};
		let ref = item.ref;
		if (closing && ref === null && item.open_attempted) {
			// An earlier open may have committed while its reply was lost (a dropped
			// response, a killed worker). The server keeps inquiry keys, so replaying the
			// open returns that row's id instead of inserting; a close sent without it
			// would insert a second row and leave the first open forever.
			try {
				ref = acknowledged(await send(openBody));
				store.db.prepare(`UPDATE inquiries SET ref=?,open_attempted=0,open_grounded=? ${where}`).run(ref, JSON.stringify(openGrounded), item.session, item.id);
			} catch (error) {
				if (!rejected(error)) { backOff(error); return; }
				// A rejected replay proves nothing about the earlier attempt: a rollout's
				// 404 or a changed validation rule rejects it before the key is looked up.
				// Sending the close without the id could duplicate a committed open, so the
				// row is held, visible in inquiry_list, instead.
				store.db.prepare(`UPDATE inquiries SET landing_error=? ${where} AND state=?`)
					.run(`${(error as Error).message}: replaying an earlier open was rejected; the close is held so it cannot duplicate that open`, item.session, item.id, item.state);
				continue;
			}
			if (!canSend()) return;
		}
		let body: JsonRecord = openBody;
		if (closing) {
			const closeAnchors = normalizeAnchors([...item.grounded, ...item.anchors].map((anchor) => redactor.text(anchor)));
			// Lineage is the question's turn and the answer's turn. The server replaces
			// grounded_by with what a close sends, so the open's message is sent again.
			const groundedBy = [...new Set([...openGrounded, ...groundingFor(store, item.session, item.close_floor, item.close_prompt, eventAt)])];
			body = {
				...common, status: item.state,
				...(ref !== null ? { id: ref } : {}),
				...(item.answer ? { answer: scrub(item.answer, SERVER_ANSWER_MAX) } : {}),
				...(closeAnchors.length ? { anchors: closeAnchors } : {}),
				...(groundedBy.length ? { grounded_by: groundedBy } : {}),
				idempotency_key: `${keyBase}:close`,
			};
		} else {
			// Committed before the request: if the reply is lost, the close knows to recover the row.
			store.db.prepare(`UPDATE inquiries SET open_attempted=1 ${where}`).run(item.session, item.id);
		}
		try {
			const id = acknowledged(await send(body));
			// A close may have been written while this open was in flight; landed then
			// trails state and the close goes next, with this id.
			store.db.prepare(`UPDATE inquiries SET ref=?,landed=?,open_attempted=0${closing ? "" : ",open_grounded=?"} ${where}`)
				.run(...(closing ? [id, item.state] : [id, item.state, JSON.stringify(openGrounded)]), item.session, item.id);
		} catch (error) {
			if (!rejected(error)) { backOff(error); return; }
			// Keep the ledger row, record the classification and stop retrying what was
			// sent. Only the state that was sent is marked: a close written while a
			// rejected open was in flight is a new body and still lands.
			store.transaction(() => {
				// The rejection shows this request created nothing. Only a first attempt
				// shows the row was never created: an earlier attempt may have committed.
				if (!closing && !item.open_attempted) store.db.prepare(`UPDATE inquiries SET open_attempted=0 ${where}`).run(item.session, item.id);
				store.db.prepare(`UPDATE inquiries SET landing_error=? ${where} AND state=?`).run((error as Error).message, item.session, item.id, item.state);
			});
		}
	}
}
