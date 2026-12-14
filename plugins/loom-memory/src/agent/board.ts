import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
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
export interface Board { version: 1; next: number; touched: boolean; inquiries: Inquiry[] }
export type CloseResult = { ok: true; item: Inquiry } | { ok: false; reason: "not_found" | "already_closed" | "empty_answer" };

const empty = (): Board => ({ version: 1, next: 1, touched: false, inquiries: [] });

function boardDir(home: string): string { return join(home, "board"); }
function boardPath(home: string, session: string): string { return join(boardDir(home), `${digest(session).slice(0, 32)}.json`); }

export function readBoard(home: string, session: string): Board {
	let raw: string;
	try { raw = readFileSync(boardPath(home, session), "utf8"); }
	catch { return empty(); }
	try {
		const parsed = JSON.parse(raw) as Partial<Board>;
		if (parsed?.version !== 1 || !Array.isArray(parsed.inquiries)) return empty();
		return { version: 1, next: Number.isSafeInteger(parsed.next) && parsed.next! > 0 ? parsed.next! : 1, touched: parsed.touched === true, inquiries: parsed.inquiries };
	} catch { return empty(); }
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
	writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
	try { renameSync(temp, path); }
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

function gist(value: unknown, max: number): string {
	const one = String(value ?? "").replace(/\s+/g, " ").trim();
	return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

export function openInquiry(home: string, session: string, question: string, why?: string): Inquiry {
	const text = gist(question, QUESTION_MAX);
	if (!text) throw new Error("The question is empty.");
	const reason = gist(why ?? "", QUESTION_MAX);
	const board = readBoard(home, session);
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
	const closedSeq = Math.max(0, ...board.inquiries.map((candidate) => candidate.closed_seq ?? 0)) + 1;
	const closed: Inquiry = { ...item, state: input.status === "abandoned" ? "abandoned" : "resolved", answer, closed_at: Date.now(), closed_seq: closedSeq };
	writeBoard(home, session, { ...board, inquiries: board.inquiries.map((candidate) => candidate === item ? closed : candidate) });
	return { ok: true, item: closed };
}

export function openInquiries(board: Board): Inquiry[] { return board.inquiries.filter((item) => item.state === "open"); }

// ── Block ──────────────────────────────────────────────────────────────────────
// Measured in Loom CLI: the same opening instruction fired 0 times from the system
// prompt and immediately from the user-message position; after the user message
// 88%, before it 50%. UserPromptSubmit's additionalContext is the winning position.
export const OPEN_TRIGGER = "About to grep or read around to settle something? Open it first: inquiry_open(\"...\") — then dig, and inquiry_close it yourself the moment you know.";
export const CLOSE_GUIDANCE = "Answered one of these? Close it now with inquiry_close(id, answer); one you could not settle closes with status \"abandoned\" and what you ruled out. Do not carry an answered question into another turn.";

/** Pure: the same board renders the same bytes. Null when there is nothing to say.
 * The whole block, tags and notices included, stays within BUDGET_CHARS. */
export function renderBoardBlock(board: Board): string | null {
	const open = openInquiries(board);
	// Nudge to open only once the session has worked with files and nothing is open:
	// asking again on top of a waiting question, or in a session that reads nothing, is noise.
	if (open.length === 0) return board.touched ? [BOARD_TAG_OPEN, OPEN_TRIGGER, BOARD_TAG_CLOSE].join("\n") : null;
	const header = `open inquiries (${open.length})`;
	const more = (dropped: number) => `    (+${dropped} more — inquiry_list)`;
	const fixed = [BOARD_TAG_OPEN, header, CLOSE_GUIDANCE, more(open.length), BOARD_TAG_CLOSE];
	let room = BUDGET_CHARS - fixed.reduce((n, line) => n + line.length + 1, 0);
	const rows: string[] = [];
	for (const item of open) {
		const line = `    ${item.id} ${gist(item.question, LINE_MAX)}${item.why ? ` — ${gist(item.why, 60)}` : ""}`;
		if (line.length + 1 > room) break;
		rows.push(line); room -= line.length + 1;
	}
	const dropped = open.length - rows.length;
	return [BOARD_TAG_OPEN, header, ...rows, ...(dropped ? [more(dropped)] : []), CLOSE_GUIDANCE, BOARD_TAG_CLOSE].join("\n");
}

// ── Hook ───────────────────────────────────────────────────────────────────────
/** Tools that read or change one file, or search files: the work an open question is for. */
const FILE_TOOLS = new Set(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "Grep", "Glob",
	"read", "edit", "write", "str_replace", "create", "grep", "glob", "apply_patch"]);

/** Runs inside capture.lock and touches the board file only; it never blocks a
 * turn. Returns the prompt's board block, if any. */
export function boardHook(home: string, input: JsonRecord): string | undefined {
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
		// A board still in use is not idle: showing open questions keeps the file from
		// aging out under BOARD_TTL_MS while the session goes on without writing it.
		if (openInquiries(board).length) {
			const now = new Date();
			try { utimesSync(boardPath(home, session), now, now); } catch { /* removed meanwhile */ }
		}
		return renderBoardBlock(board) ?? undefined;
	}
	return undefined;
}

/** Appends the board block to a hook reply's additionalContext, after the recall
 * cards: recency within the context is the position that fired best in Loom CLI. */
export function withBoard(output: JsonRecord, block: string | undefined, event: string): JsonRecord {
	if (!block) return output;
	const existing = (output.hookSpecificOutput as JsonRecord | undefined)?.additionalContext;
	const additionalContext = typeof existing === "string" && existing ? `${existing}\n${block}` : block;
	return { ...output, hookSpecificOutput: { hookEventName: event, additionalContext } };
}
