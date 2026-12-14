import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { JsonRecord } from "./collector.js";
import { digest } from "./config.js";

/**
 * The working board, after Loom CLI's src/inquiry: questions the model opens while
 * it hunts for an answer, and closes with what it found. This version is local
 * only: nothing on the board is sent to the graph, and the hooks never block a
 * turn. Open questions come back under <loom.system.board> with the next prompt,
 * which is where the model is asked to close them.
 *
 * The board is one JSON file per host session under the data home, outside the
 * per-graph SQLite stores: a graph switch moves capture, not the board. Writes
 * replace the file by rename and run under capture.lock (the hook already holds
 * it; the MCP tools take it), so a tool call and a hook cannot lose each other's
 * change.
 */

export const BOARD_TAG_OPEN = "<loom.system.board>";
export const BOARD_TAG_CLOSE = "</loom.system.board>";
/** About 300 tokens. The block is re-read on every prompt; this is the rein. */
export const BUDGET_CHARS = 1200;
export const QUESTION_MAX = 2_000;
export const ANSWER_MAX = 32_000;
/** The highest id number the board issues: one past it is still a safe integer. */
export const ID_LIMIT = Number.MAX_SAFE_INTEGER - 1;
/** Closed questions kept per session (the most recently closed); open ones are always kept. */
export const CLOSED_KEPT = 100;
/** Board files neither written nor shown with open questions for this long are
 * removed when any board is written. */
export const BOARD_TTL_MS = 30 * 24 * 3_600_000;
const LINE_MAX = 140;

export type InquiryState = "open" | "resolved" | "abandoned";
export interface Inquiry {
	id: string; question: string; why: string | null; state: InquiryState; answer: string | null;
	opened_at: number; closed_at: number | null;
	/** Close order within the board; timestamps can tie within a millisecond. */
	closed_seq?: number;
}
export interface Board {
	version: 1; next: number; touched: boolean; inquiries: Inquiry[];
	/** Whether the session's latest prompt is still being answered, as the hooks saw
	 * it: a prompt opens the turn; Stop, Interrupt and SessionEnd end it. The board
	 * tools write only during an open turn, whatever state the receipt is in. */
	turn?: "open" | "ended";
	/** The receipt id the open turn's recall issues (or would have issued). The
	 * hooks write it best effort: the turn of record is the one they keep in SQLite
	 * (hooks.ts currentTurn), and a board write needs both to name the receipt. */
	turnReceipt?: string;
}
export type CloseResult = { ok: true; item: Inquiry } | { ok: false; reason: "not_found" | "already_closed" | "empty_answer" };

const empty = (): Board => ({ version: 1, next: 1, touched: false, inquiries: [] });

function boardDir(home: string): string { return join(home, "board"); }
function boardPath(home: string, session: string): string { return join(boardDir(home), `${digest(session).slice(0, 32)}.json`); }

export function readBoard(home: string, session: string): Board {
	let raw: string;
	try { raw = readFileSync(boardPath(home, session), "utf8"); }
	catch { return empty(); }
	let parsed: Partial<Board> | null;
	try { parsed = JSON.parse(raw) as Partial<Board> | null; } catch { return empty(); }
	if (!parsed || typeof parsed !== "object" || parsed.version !== 1 || !Array.isArray(parsed.inquiries)) return empty();
	// A file edited by hand or cut short keeps its well-formed rows; the rest are dropped.
	const inquiries = parsed.inquiries.map(validInquiry).filter((item): item is Inquiry => item !== null);
	// Ids the board could have issued only: a number past ID_LIMIT (written by hand)
	// neither overflows the next id nor holds it back. Every id up to ID_LIMIT is
	// counted, and a saved next up to ID_LIMIT + 1 is kept, so an id the board issued
	// is always below the next one. A loop, not a spread: a board can hold more rows
	// than a call can take arguments.
	let highest = 0;
	for (const item of inquiries) {
		const number = Number(/^q(\d{1,16})$/.exec(item.id)?.[1] ?? 0);
		if (number <= ID_LIMIT && number > highest) highest = number;
	}
	const saved = Number.isSafeInteger(parsed.next) && parsed.next! > 0 && parsed.next! <= ID_LIMIT + 1 ? parsed.next! : 1;
	return { version: 1, next: Math.max(saved, highest + 1), touched: parsed.touched === true, inquiries,
		...(parsed.turn === "open" || parsed.turn === "ended" ? { turn: parsed.turn } : {}),
		...(typeof parsed.turnReceipt === "string" ? { turnReceipt: parsed.turnReceipt } : {}) };
}

const STATES: readonly InquiryState[] = ["open", "resolved", "abandoned"];
function validInquiry(value: unknown): Inquiry | null {
	if (!value || typeof value !== "object") return null;
	const row = value as Record<string, unknown>;
	if (typeof row.id !== "string" || !row.id || typeof row.question !== "string" || !row.question.trim()
		|| !STATES.includes(row.state as InquiryState) || typeof row.opened_at !== "number") return null;
	const text = (field: unknown) => typeof field === "string" && field ? field : null;
	const time = (field: unknown) => typeof field === "number" && Number.isFinite(field) ? field : null;
	return {
		id: row.id, question: row.question, why: text(row.why), state: row.state as InquiryState, answer: text(row.answer),
		opened_at: row.opened_at, closed_at: time(row.closed_at), ...(time(row.closed_seq) !== null ? { closed_seq: row.closed_seq as number } : {}),
	};
}

/** The caller holds capture.lock. */
function writeBoard(home: string, session: string, board: Board): void {
	const dir = boardDir(home);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const open = board.inquiries.filter((item) => item.state === "open");
	// The most recently closed, not the most recently opened: a question kept open a
	// long time and closed now is the answer that was just written.
	const closed = board.inquiries.filter((item) => item.state !== "open")
		.sort((a, b) => (a.closed_seq ?? 0) - (b.closed_seq ?? 0) || (a.closed_at ?? 0) - (b.closed_at ?? 0)).slice(-CLOSED_KEPT);
	const kept = new Set([...open, ...closed]);
	const next: Board = { ...board, inquiries: board.inquiries.filter((item) => kept.has(item)) };
	const path = boardPath(home, session);
	const temp = `${path}.${randomUUID()}.tmp`;
	// A failed write or rename removes its temporary file and leaves the board as it was.
	try { writeFileSync(temp, JSON.stringify(next), { mode: 0o600 }); renameSync(temp, path); }
	catch (error) { try { unlinkSync(temp); } catch { /* already gone */ } throw error; }
	prune(dir, path);
}

/** Sessions end without telling the board reliably (crashes, resumes); old files age out. */
function prune(dir: string, keep: string): void {
	let names: string[];
	try { names = readdirSync(dir); } catch { return; }
	const cutoff = Date.now() - BOARD_TTL_MS;
	for (const name of names) {
		const path = join(dir, name);
		if (path === keep) continue;
		try { if (statSync(path).mtimeMs < cutoff) unlinkSync(path); } catch { /* another process removed it */ }
	}
}

/** One line of at most `max` code points: a cut never splits a surrogate pair. */
function gist(value: unknown, max: number): string {
	const one = String(value ?? "").replace(/\s+/g, " ").trim();
	const chars = Array.from(one);
	return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : one;
}
/** Text the model wrote cannot open or close the board block it is shown in. */
const BOARD_TAG = /<\s*\/?\s*loom\.system\.board\s*>/gi;
function shown(value: unknown, max: number): string { return gist(String(value ?? "").replace(BOARD_TAG, "[loom.system.board]"), max); }

export function openInquiry(home: string, session: string, question: string, why?: string): Inquiry {
	const text = gist(question, QUESTION_MAX);
	if (!text) throw new Error("The question is empty.");
	const reason = gist(why ?? "", QUESTION_MAX);
	const board = readBoard(home, session);
	if (board.next > ID_LIMIT) throw new Error("This session's board has issued every id it can. Close questions on the board you have.");
	// One past the highest id ever issued, so a pruned row never makes an id repeat.
	const item: Inquiry = { id: `q${board.next}`, question: text, why: reason || null, state: "open", answer: null, opened_at: Date.now(), closed_at: null };
	writeBoard(home, session, { ...board, next: board.next + 1, inquiries: [...board.inquiries, item] });
	return item;
}

export function closeInquiry(home: string, session: string, id: string, input: { answer: string; status?: "resolved" | "abandoned" | undefined }): CloseResult {
	const board = readBoard(home, session);
	const item = board.inquiries.find((candidate) => candidate.id === id);
	if (!item) return { ok: false, reason: "not_found" };
	if (item.state !== "open") return { ok: false, reason: "already_closed" };
	const answer = String(input.answer ?? "").trim().slice(0, ANSWER_MAX);
	if (!answer) return { ok: false, reason: "empty_answer" };
	const closedSeq = board.inquiries.reduce((most, candidate) => Math.max(most, candidate.closed_seq ?? 0), 0) + 1;
	const closed: Inquiry = { ...item, state: input.status === "abandoned" ? "abandoned" : "resolved", answer, closed_at: Date.now(), closed_seq: closedSeq };
	writeBoard(home, session, { ...board, inquiries: board.inquiries.map((candidate) => candidate === item ? closed : candidate) });
	return { ok: true, item: closed };
}

export function openInquiries(board: Board): Inquiry[] { return board.inquiries.filter((item) => item.state === "open"); }
/** Whether `receipt` belongs to the session's latest prompt and the hooks have not
 * seen that turn end. */
export function turnOpen(home: string, session: string, receipt: string): boolean {
	const board = readBoard(home, session);
	return board.turn === "open" && board.turnReceipt === receipt;
}

// ── Block ──────────────────────────────────────────────────────────────────────
// Measured in Loom CLI: the same opening instruction fired 0 times from the system
// prompt and immediately from the user-message position; after the user message
// 88%, before it 50%. UserPromptSubmit's additionalContext is the winning position.
export const OPEN_TRIGGER = "About to grep or read around to settle something? Open it first: inquiry_open(\"...\") — then dig, and inquiry_close it yourself the moment you know.";
export const CLOSE_GUIDANCE = "Answered one of these? Close it now with inquiry_close(id, answer, receipt); one you could not settle closes with status \"abandoned\" and what you ruled out. Do not carry an answered question into another turn.";
/** On a turn without a receipt the board tools refuse, so the board asks for nothing. */
export const NO_RECEIPT = "No Loom receipt this turn, so the board tools are unavailable; close answered ones on the next turn that has one.";

/** Pure: the same board renders the same bytes. Null when there is nothing to say.
 * The whole block, tags and notices included, stays within BUDGET_CHARS. Without a
 * receipt on the turn the tools cannot be called: open questions are still shown,
 * with no request to call them. */
export function renderBoardBlock(board: Board, opts: { receipt: boolean } = { receipt: true }): string | null {
	const open = openInquiries(board);
	// Nudge to open only once the session has worked with files and nothing is open:
	// asking again on top of a waiting question, or in a session that reads nothing, is noise.
	if (open.length === 0) return board.touched && opts.receipt ? [BOARD_TAG_OPEN, OPEN_TRIGGER, BOARD_TAG_CLOSE].join("\n") : null;
	const guidance = opts.receipt ? CLOSE_GUIDANCE : NO_RECEIPT;
	const header = `open inquiries (${open.length})`;
	// inquiry_list needs a receipt too: without one the count is all there is to say.
	const more = (dropped: number) => opts.receipt ? `    (+${dropped} more — inquiry_list)` : `    (+${dropped} more)`;
	const fixed = [BOARD_TAG_OPEN, header, guidance, more(open.length), BOARD_TAG_CLOSE];
	let room = BUDGET_CHARS - fixed.reduce((n, line) => n + line.length + 1, 0);
	const rows: string[] = [];
	for (const item of open) {
		// The id is shown whole: it is what the model passes to inquiry_close.
		const line = `    ${shown(item.id, Infinity)} ${shown(item.question, LINE_MAX)}${item.why ? ` — ${shown(item.why, 60)}` : ""}`;
		if (line.length + 1 > room) break;
		rows.push(line); room -= line.length + 1;
	}
	const dropped = open.length - rows.length;
	return [BOARD_TAG_OPEN, header, ...rows, ...(dropped ? [more(dropped)] : []), guidance, BOARD_TAG_CLOSE].join("\n");
}

// ── Hook ───────────────────────────────────────────────────────────────────────
/** Tools that read or change one file, or search files: the work an open question is for. */
const FILE_TOOLS = new Set(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "Grep", "Glob",
	"read", "edit", "write", "str_replace", "create", "grep", "glob", "apply_patch"]);

/** Runs inside capture.lock and touches the board file only; it never blocks a
 * turn. Returns the board to show with the prompt; it is rendered once the turn's
 * receipt is known. */
export function boardHook(home: string, input: JsonRecord, receipt?: string): Board | undefined {
	const event = String(input.hook_event_name ?? "");
	const session = String(input.session_id ?? "");
	if (!session) return undefined;
	if (event === "PreToolUse" && FILE_TOOLS.has(String(input.tool_name ?? ""))) {
		const board = readBoard(home, session);
		if (!board.touched) writeBoard(home, session, { ...board, touched: true });
		return undefined;
	}
	if (event === "UserPromptSubmit") {
		const board = readBoard(home, session);
		// Writing the open turn also refreshes the file's time: a board still shown is
		// not idle under BOARD_TTL_MS, though nothing else writes it.
		// A failed write leaves an earlier turn's receipt in the file; the turn the
		// hooks keep in SQLite has moved to this prompt, so that receipt cannot write.
		try { writeBoard(home, session, { ...board, turn: "open", ...(receipt ? { turnReceipt: receipt } : {}) }); }
		catch { /* The board is shown as read; its tools refuse until a turn is recorded. */ }
		return board;
	}
	// The ended turn closes the board. The write is best effort: the hooks end the
	// turn in SQLite as well, and a receipt recall issues afterwards is stored sealed.
	if (event === "Stop" && input.stop_hook_active !== true || event === "Interrupt" || event === "SessionEnd") {
		const board = readBoard(home, session);
		if (board.turn === "open") {
			try { writeBoard(home, session, { ...board, turn: "ended" }); } catch { /* the turn already ended in SQLite */ }
		}
	}
	return undefined;
}

/** Grok の StopCancelled / StopFailure が名指して終えたターンの板を閉じる (Grok の Stop はターンを終えないので
 * boardHook は閉じない)。板の今のターンがそのターンの receipt のときだけ。書き込みは boardHook と同じく最善努力。 */
export function endBoardTurn(home: string, session: string, receipt: string): void {
	const board = readBoard(home, session);
	if (board.turn !== "open" || board.turnReceipt !== receipt) return;
	try { writeBoard(home, session, { ...board, turn: "ended" }); } catch { /* the turn already ended in SQLite */ }
}

/** Appends the board block to a hook reply's additionalContext, after the recall
 * cards: recency within the context is the position that fired best in Loom CLI. */
export function withBoard(output: JsonRecord, board: Board | undefined, event: string, receipt: boolean): JsonRecord {
	const block = board ? renderBoardBlock(board, { receipt }) : null;
	if (!block) return output;
	const existing = (output.hookSpecificOutput as JsonRecord | undefined)?.additionalContext;
	const additionalContext = typeof existing === "string" && existing ? `${existing}\n${block}` : block;
	return { ...output, hookSpecificOutput: { hookEventName: event, additionalContext } };
}
