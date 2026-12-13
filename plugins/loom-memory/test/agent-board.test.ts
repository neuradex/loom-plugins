import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Store } from "../src/agent/store.js";
import { saveConfig, validateConfig } from "../src/agent/config.js";
import { createRuntime } from "../src/agent/runtime.js";
import { handleHook } from "../src/agent/hooks.js";
import { createAgentServer } from "../src/agent/server.js";
import { drain } from "../src/agent/delivery.js";
import { boardBudget, boardHookAcross, BOARD_REQUESTS_PER_PUMP, BOARD_TAG_OPEN, promptKey, BUDGET_CHARS, closeInquiry, deliverBoard, groundingKey, openInquiry, rememberGrounding, renderBoardBlock, snapshot, toRepoRelative, TURN_SKEW_MS } from "../src/agent/board.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); for (const fn of cleanup.splice(0).reverse()) await fn(); });
const unlimited = { requests: 1_000, budgetMs: 60_000 };
const inquiriesSent = (requests: Request[]) => requests.filter((request) => request.path === "/ingest/inquiries");
/** An acknowledged-batch row for a typed prompt, as the collector shapes it. */
function typedPrompt(key: string, at: number, text: string, session = "host-session") {
	return { id: key, body: JSON.stringify({ actor_type: "user", type: "message", created_at: new Date(at).toISOString(),
		content: JSON.stringify({ type: "user", message: { role: "user", content: text } }), metadata: { source_session_id: session, part: 1, parts: 1 } }) };
}
/** Resolves when released; for holding a request in flight. */
function gate() { let open!: () => void; const opened = new Promise<void>((resolve) => { open = resolve; }); return { opened, open }; }

interface Request { path: string; body: any }
function fixture(token = "test-token") {
	const home = mkdtempSync(join(tmpdir(), "loom-board-test-")); cleanup.push(() => rmSync(home, { force: true, recursive: true }));
	const store = new Store(home, validateConfig({ token, url: "http://127.0.0.1:9999" })); cleanup.push(() => store.close());
	const cwd = join(home, "repo");
	const transcript = join(home, "session.jsonl"); writeFileSync(transcript, "");
	const requests: Request[] = [];
	let nextInquiryId = 100;
	const fetcher = (async (url, init) => {
		const path = new URL(String(url)).pathname; const body = JSON.parse(init!.body as string); requests.push({ path, body });
		if (path === "/retrieve") return Response.json({ candidate_lines: ['<knowledge id="1">A past decision</knowledge>'], candidates: [{ ref: "kn:1", label: "A past decision" }] });
		if (path === "/ingest/inquiries") return Response.json({ ok: true, id: body.id ?? nextInquiryId++, indexed: body.status !== "open" });
		if (path.endsWith("/batch")) return Response.json({ results: body.episodes.map((ep: any, i: number) => ({ idempotency_key: ep.idempotency_key, episode_id: 500 + i })) });
		return Response.json({ ok: true });
	}) as typeof fetch;
	const base = { session_id: "host-session", transcript_path: transcript, cwd };
	const hook = (input: Record<string, unknown>) => handleHook(store, { ...base, ...input }, fetcher);
	return { home, store, cwd, transcript, requests, fetcher, hook };
}
async function mcp(store: Store, fetcher: typeof fetch) {
	const [a, b] = InMemoryTransport.createLinkedPair();
	const server = createAgentServer(store, fetcher); const client = new Client({ name: "test", version: "1" });
	await server.connect(a); await client.connect(b); cleanup.push(() => client.close());
	const call = async (name: string, args: Record<string, unknown>) => {
		const result = await client.callTool({ name, arguments: args });
		return { isError: result.isError, value: JSON.parse((result.content as any)[0].text) };
	};
	return call;
}

describe("working board: ledger and grounding", () => {
	it("anchors a question to the file open when it was asked and grounds the close on files touched since", async () => {
		const { store, cwd, hook } = fixture();
		await hook({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: join(cwd, "src", "a.ts") } });
		const item = openInquiry(store, "host-session", "Is the retry guard already applied in a.ts?");
		expect(item.id).toBe("q1"); expect(item.anchors).toEqual(["file:src/a.ts"]);
		await hook({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(cwd, "src", "b.ts") } });
		await hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls src" } });
		await hook({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "/etc/hosts" } });
		const closed = closeInquiry(store, "host-session", "q1", { answer: "No — b.ts:12 wraps it, a.ts calls through." });
		expect(closed.ok && closed.item.state).toBe("resolved");
		expect(closed.ok && closed.item.grounded).toEqual(["file:src/b.ts"]);
	});
	it("uses the most recent files for a question registered after the hunt, and lets an explicit grounding win", () => {
		const { store } = fixture();
		store.db.prepare("INSERT INTO touches(session,file) VALUES (?,?),(?,?)").run("host-session", "x.ts", "host-session", "y.ts");
		const late = openInquiry(store, "host-session", "late question");
		const auto = closeInquiry(store, "host-session", late.id, { answer: "found" });
		expect(auto.ok && auto.item.grounded).toEqual(["file:y.ts", "file:x.ts"]);
		const explicit = openInquiry(store, "host-session", "another");
		const narrowed = closeInquiry(store, "host-session", explicit.id, { answer: "found", grounded: ["sym:x.ts#guard", "not an anchor", "rule:Bad Slug"] });
		expect(narrowed.ok && narrowed.item.grounded).toEqual(["sym:x.ts#guard"]);
	});
	it("refuses empty answers and double closes with a readable reason", () => {
		const { store } = fixture();
		const item = openInquiry(store, "host-session", "q");
		expect(closeInquiry(store, "host-session", item.id, { answer: "   " })).toEqual({ ok: false, reason: "empty_answer" });
		expect(closeInquiry(store, "host-session", item.id, { answer: "a", status: "abandoned" }).ok).toBe(true);
		expect(closeInquiry(store, "host-session", item.id, { answer: "b" })).toEqual({ ok: false, reason: "already_closed" });
		expect(closeInquiry(store, "host-session", "q9", { answer: "b" })).toEqual({ ok: false, reason: "not_found" });
	});
	it("keeps repo-relative paths and drops everything outside the project", () => {
		expect(toRepoRelative("/repo/src/a.ts", "/repo")).toBe("src/a.ts");
		expect(toRepoRelative("src/a.ts", "/repo")).toBe("src/a.ts");
		expect(toRepoRelative("/elsewhere/a.ts", "/repo")).toBeNull();
		expect(toRepoRelative("/repo", "/repo")).toBeNull();
		expect(toRepoRelative(42, "/repo")).toBeNull();
	});
});

describe("working board: hook positions", () => {
	it("stays silent for a session without board state", async () => {
		const { hook } = fixture();
		for (const event of ["PreToolUse", "PostToolUse", "Stop", "SessionEnd"]) expect(await hook({ hook_event_name: event })).toEqual({});
	});
	it("appends the board after the recall cards and nudges to open once a file was touched", async () => {
		const { store, hook, cwd } = fixture();
		const before = await hook({ hook_event_name: "UserPromptSubmit", prompt: "first" });
		expect((before.hookSpecificOutput as any).additionalContext).not.toContain(BOARD_TAG_OPEN);
		await hook({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: join(cwd, "a.ts") } });
		const nudged = await hook({ hook_event_name: "UserPromptSubmit", prompt: "second" });
		const context = (nudged.hookSpecificOutput as any).additionalContext as string;
		expect(context.indexOf("kn:1")).toBeLessThan(context.indexOf(BOARD_TAG_OPEN));
		expect(context).toContain("inquiry_open(");
		openInquiry(store, "host-session", "Where is the guard?", "decides whether to add one");
		await hook({ hook_event_name: "PostToolUse", tool_name: "TodoWrite", tool_input: { todos: [{ content: "Add guard", status: "in_progress" }, { content: "Ship", status: "completed" }] } });
		const board = (await hook({ hook_event_name: "UserPromptSubmit", prompt: "third" }) as any).hookSpecificOutput.additionalContext as string;
		expect(board).toContain("open inquiries (1)"); expect(board).toContain("q1 Where is the guard? — decides whether to add one");
		expect(board).toContain("todo 1/2 done"); expect(board).toContain("▸ Add guard");
		expect(board).not.toContain("inquiry_open(");
	});
	it("still injects the board when recall is disabled", async () => {
		const { store, fetcher } = fixture();
		store.config.recall = false;
		openInquiry(store, "host-session", "q");
		const output = await handleHook(store, { session_id: "host-session", hook_event_name: "UserPromptSubmit", prompt: "x" }, fetcher);
		expect((output.hookSpecificOutput as any).additionalContext).toContain(BOARD_TAG_OPEN);
	});
	it("forces one follow-up turn for a hunted question, then lets the turn end", async () => {
		const { store, hook, cwd } = fixture();
		const hunted = openInquiry(store, "host-session", "hunted question");
		expect(await hook({ hook_event_name: "Stop" })).toEqual({});
		await hook({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: join(cwd, "a.ts") } });
		// Opened after the last touch: nothing was hunted for it yet, so it may stay open.
		openInquiry(store, "host-session", "untouched question");
		const blocked = await hook({ hook_event_name: "Stop" });
		expect(blocked.decision).toBe("block"); expect(String(blocked.reason)).toContain(`${hunted.id} "hunted question"`);
		expect(String(blocked.reason)).not.toContain("untouched question");
		expect(await hook({ hook_event_name: "Stop", stop_hook_active: true })).toEqual({});
		expect(await hook({ hook_event_name: "Stop" })).toEqual({});
	});
	it("keeps the turn's receipts open while the board holds the turn, and seals them when the forced follow-up stops", async () => {
		const { store, hook, cwd } = fixture();
		const prompt = await hook({ hook_event_name: "UserPromptSubmit", prompt: "work" });
		const receipt = String((prompt.hookSpecificOutput as any).additionalContext).match(/Receipt: ([\w-]+)/)![1]!;
		const state = () => (store.db.prepare("SELECT state FROM receipts WHERE id=?").get(receipt) as { state: string }).state;
		openInquiry(store, "host-session", "hunted question");
		await hook({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: join(cwd, "a.ts") } });
		expect((await hook({ hook_event_name: "Stop" })).decision).toBe("block");
		expect(state()).toBe("open");
		await hook({ hook_event_name: "Stop", stop_hook_active: true });
		expect(state()).toBe("unknown");
	});
	it("delivers a usage report made before a Stop the board blocks", async () => {
		const { store, hook, cwd, fetcher, requests } = fixture();
		const prompt = await hook({ hook_event_name: "UserPromptSubmit", prompt: "work" });
		const receipt = String((prompt.hookSpecificOutput as any).additionalContext).match(/Receipt: ([\w-]+)/)![1]!;
		const call = await mcp(store, fetcher);
		expect((await call("report_memory_use", { receipt, picked: ["kn:1"] })).isError).toBeUndefined();
		openInquiry(store, "host-session", "hunted question");
		await hook({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: join(cwd, "a.ts") } });
		expect((await hook({ hook_event_name: "Stop" })).decision).toBe("block");
		expect(store.db.prepare("SELECT state FROM receipts WHERE id=?").get(receipt)).toMatchObject({ state: "ready" });
		const { deliverUsage } = await import("../src/agent/server.js");
		await deliverUsage(store, fetcher);
		expect(requests.some((request) => JSON.stringify(request.body).includes("kn:1") && request.path !== "/retrieve")).toBe(true);
	});
	it("does not seal receipts on a follow-up that another hook forced", async () => {
		const { store, hook } = fixture();
		const prompt = await hook({ hook_event_name: "UserPromptSubmit", prompt: "work" });
		const receipt = String((prompt.hookSpecificOutput as any).additionalContext).match(/Receipt: ([\w-]+)/)![1]!;
		await hook({ hook_event_name: "Stop", stop_hook_active: true });
		expect(store.db.prepare("SELECT state FROM receipts WHERE id=?").get(receipt)).toMatchObject({ state: "open" });
	});
	it("renders the whole block within budget and reports what it dropped", () => {
		const inquiries = Array.from({ length: 40 }, (_, i) => ({ id: `q${i}`, title: `question ${i} ${"x".repeat(140)}`, why: "y".repeat(80), state: "open" as const }));
		const todos = Array.from({ length: 40 }, (_, i) => ({ title: `todo ${i} ${"t".repeat(140)}`, state: i === 0 ? "active" as const : "pending" as const }));
		for (const [snap, promptOpen] of [
			[{ todos: [], inquiries }, false], [{ todos, inquiries: [] }, true], [{ todos, inquiries }, true],
			[{ todos: todos.slice(0, 7), inquiries: [] }, true], [{ todos: todos.slice(0, 3), inquiries: inquiries.slice(0, 30) }, false],
		] as const) {
			const block = renderBoardBlock(snap as any, { promptOpen })!;
			expect(block.length).toBeLessThanOrEqual(BUDGET_CHARS);
			expect(block.startsWith(BOARD_TAG_OPEN) && block.endsWith("</loom.system.board>")).toBe(true);
		}
		const both = renderBoardBlock({ todos, inquiries } as any)!;
		expect(both).toMatch(/\(\+\d+ more — inquiry_list\)/); expect(both).toMatch(/\(\+\d+ more\)\n/);
		expect(both).toContain("q0 question 0"); expect(both).toContain("todo 0");
		expect(renderBoardBlock({ todos: [], inquiries: [] })).toBeNull();
	});
});

describe("working board: landing", () => {
	it("lands an open question once, updates the same row on close, and cites the acknowledged user message", async () => {
		const { store, hook, requests, fetcher, transcript } = fixture();
		writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "u1", timestamp: new Date(Date.now() - 5000).toISOString(), message: { role: "user", content: "Fix the guard" } }) + "\n");
		await hook({ hook_event_name: "UserPromptSubmit", prompt: "Fix the guard" });
		const item = openInquiry(store, "host-session", "Is there a guard?", "decides the fix");
		await deliverBoard(store, fetcher);
		expect(requests.filter((request) => request.path === "/ingest/inquiries")).toHaveLength(0);
		await drain(store, fetcher, true);
		expect(store.get(groundingKey("host-session"), [])).toEqual([expect.objectContaining({ id: 500 })]);
		await deliverBoard(store, fetcher);
		const opened = requests.filter((request) => request.path === "/ingest/inquiries");
		expect(opened).toHaveLength(1);
		expect(opened[0]!.body).toMatchObject({ question: "Is there a guard?", why: "decides the fix", status: "open", grounded_by: [500] });
		expect(opened[0]!.body.id).toBeUndefined();
		expect(snapshot(store, "host-session").inquiries[0]).toMatchObject({ ref: 100, landed: "open" });
		await deliverBoard(store, fetcher);
		expect(requests.filter((request) => request.path === "/ingest/inquiries")).toHaveLength(1);
		closeInquiry(store, "host-session", item.id, { answer: "Yes, guard.ts:3", grounded: ["file:guard.ts"] });
		await deliverBoard(store, fetcher);
		const closed = requests.filter((request) => request.path === "/ingest/inquiries")[1]!.body;
		expect(closed).toMatchObject({ id: 100, status: "resolved", answer: "Yes, guard.ts:3", anchors: ["file:guard.ts"], grounded_by: [500] });
		expect(closed.idempotency_key).not.toBe(opened[0]!.body.idempotency_key);
		expect(snapshot(store, "host-session").inquiries[0]).toMatchObject({ landed: "resolved" });
	});
	it("sends an unlanded close as one closed row, waits at most a minute for grounding, and stops retrying a rejected row", async () => {
		const { store, fetcher, requests } = fixture();
		const item = openInquiry(store, "host-session", "q");
		closeInquiry(store, "host-session", item.id, { answer: "a" });
		// Episodes still queued for this session: wait, unless the question is older than the grounding window.
		const source = store.source("host-session", join(store.home, "t.jsonl"));
		store.transaction(() => store.append(source, { idempotency_key: "k1", actor_type: "user", type: "message", content: "x", metadata: {} }));
		await deliverBoard(store, fetcher);
		expect(requests.filter((request) => request.path === "/ingest/inquiries")).toHaveLength(0);
		store.db.prepare("UPDATE inquiries SET opened_at=opened_at-120000, closed_at=closed_at-120000").run();
		await deliverBoard(store, fetcher);
		const sent = requests.filter((request) => request.path === "/ingest/inquiries");
		expect(sent).toHaveLength(1); expect(sent[0]!.body).toMatchObject({ status: "resolved", answer: "a" });
		expect(sent[0]!.body.id).toBeUndefined(); expect(sent[0]!.body.grounded_by).toBeUndefined();
		const rejecting = (async (url, init) => new URL(String(url)).pathname === "/ingest/inquiries" ? new Response("{}", { status: 400 }) : fetcher(url, init)) as typeof fetch;
		const bad = openInquiry(store, "host-session", "rejected");
		store.db.prepare("UPDATE inquiries SET opened_at=opened_at-120000 WHERE id=?").run(bad.id);
		await deliverBoard(store, rejecting);
		expect(snapshot(store, "host-session").inquiries.find((row) => row.id === bad.id)).toMatchObject({ landed: "", landing_error: "Memory API HTTP 400" });
		await deliverBoard(store, fetcher);
		expect(requests.filter((request) => request.path === "/ingest/inquiries")).toHaveLength(1);
	});
	it("sends the close of a question whose open landing was rejected", async () => {
		const { store, fetcher, requests } = fixture();
		const item = openInquiry(store, "host-session", "rejected open");
		const rejecting = (async (url, init) => new URL(String(url)).pathname === "/ingest/inquiries" ? new Response("{}", { status: 422 }) : fetcher(url, init)) as typeof fetch;
		await deliverBoard(store, rejecting);
		expect(snapshot(store, "host-session").inquiries[0]).toMatchObject({ landing_error: "Memory API HTTP 422" });
		closeInquiry(store, "host-session", item.id, { answer: "found it" });
		expect(snapshot(store, "host-session").inquiries[0]).toMatchObject({ landing_error: null });
		await deliverBoard(store, fetcher);
		const sent = requests.filter((request) => request.path === "/ingest/inquiries");
		expect(sent).toHaveLength(1); expect(sent[0]!.body).toMatchObject({ status: "resolved", answer: "found it" });
		expect(sent[0]!.body.id).toBeUndefined();
	});
	it("cites the typed prompt, not a host-generated user record or a late-recorded earlier prompt", async () => {
		const { store, fetcher, requests, hook } = fixture();
		vi.useFakeTimers({ toFake: ["Date"] });
		const t0 = Date.parse("2026-12-01T00:00:00Z");
		const at = (ms: number) => vi.setSystemTime(t0 + ms);
		const record = (key: string, ms: number, fields: Record<string, unknown>) => ({ id: key, body: JSON.stringify({ actor_type: "user", type: "message",
			content: JSON.stringify({ type: "user", timestamp: new Date(t0 + ms).toISOString(), ...fields }), created_at: new Date(t0 + ms).toISOString(),
			metadata: { source_session_id: "host-session", part: 1, parts: 1 } }) });
		// A slow UserPromptSubmit hook: turn A's prompt is recorded 12 s after its hook,
		// and turn B is submitted at +15 s; only A's message is acknowledged.
		at(0); await hook({ hook_event_name: "UserPromptSubmit", prompt: "turn A" });
		at(15_000); await hook({ hook_event_name: "UserPromptSubmit", prompt: "turn B" });
		at(16_000); openInquiry(store, "host-session", "asked in B");
		rememberGrounding(store, [record("a", 12_000, { message: { role: "user", content: "turn A" } })], new Map([["a", 801]]));
		at(200_000); await deliverBoard(store, fetcher);
		expect(inquiriesSent(requests).at(-1)!.body).toMatchObject({ question: "asked in B" });
		expect(inquiriesSent(requests).at(-1)!.body.grounded_by).toBeUndefined();
		// A resume summary appended after the typed prompt is not the prompt.
		at(300_000); await hook({ hook_event_name: "UserPromptSubmit", prompt: "Fix  the\nguard" });
		at(302_000); openInquiry(store, "host-session", "asked in C");
		rememberGrounding(store, [
			record("c", 300_100, { message: { role: "user", content: [{ type: "text", text: "Fix the guard" }] } }),
			record("meta", 300_200, { isMeta: true, message: { role: "user", content: "This session is being continued from a previous conversation" } }),
		], new Map([["c", 803], ["meta", 804]]));
		at(400_000); await deliverBoard(store, fetcher);
		expect(inquiriesSent(requests).at(-1)!.body).toMatchObject({ question: "asked in C", grounded_by: [803] });
		expect(store.get(groundingKey("host-session"), []).map((item: any) => item.id)).toEqual([801, 803]);
		expect(promptKey("Fix the guard")).toBe(promptKey(" Fix  the\nguard "));
	});
	it("cites only the message that began the question's turn, and the question's and answer's turns on close", async () => {
		const { store, fetcher, requests, hook } = fixture();
		vi.useFakeTimers({ toFake: ["Date"] });
		const t0 = Date.parse("2026-12-01T00:00:00Z");
		const message = (key: string, at: number, text: string) => typedPrompt(key, at, text);
		const at = (ms: number) => vi.setSystemTime(t0 + ms);
		const land = async () => { at(1_000_000); await deliverBoard(store, fetcher, boardBudget(unlimited)); };
		// Two prompts 4 s apart: turn 1's message is acknowledged, turn 2's is still queued
		// when the wait runs out. Turn 1's message is inside the skew of turn 2's start,
		// but it is not cited.
		at(0); await hook({ hook_event_name: "UserPromptSubmit", prompt: "turn 1" });
		at(4_000); await hook({ hook_event_name: "UserPromptSubmit", prompt: "turn 2" });
		at(5_000); openInquiry(store, "host-session", "asked in turn 2");
		rememberGrounding(store, [message("m1", 0 + t0, "turn 1")], new Map([["m1", 501]]));
		await land();
		expect(inquiriesSent(requests).at(-1)!.body).toMatchObject({ question: "asked in turn 2" });
		expect(inquiriesSent(requests).at(-1)!.body.grounded_by).toBeUndefined();
		// A turn well apart from the previous one finds its message within the skew.
		at(100_000); await hook({ hook_event_name: "UserPromptSubmit", prompt: "turn 3" });
		at(102_000); const asked = openInquiry(store, "host-session", "asked in turn 3");
		// Turn 4 follows; both messages are acknowledged in one batch.
		at(200_000); await hook({ hook_event_name: "UserPromptSubmit", prompt: "turn 4" });
		at(201_000); closeInquiry(store, "host-session", asked.id, { answer: "settled in turn 4" });
		rememberGrounding(store, [message("m3", t0 + 100_000 - TURN_SKEW_MS / 2, "turn 3"), message("m4", t0 + 200_300, "turn 4")], new Map([["m3", 503], ["m4", 504]]));
		await land();
		// Pending in one pump: the closed row carries both turns' messages.
		expect(inquiriesSent(requests).at(-1)!.body).toMatchObject({ question: "asked in turn 3", status: "resolved", grounded_by: [503, 504] });
		// Without a known turn (no hooks for this session) nothing is cited.
		openInquiry(store, "unhooked", "no turn");
		await land();
		expect(inquiriesSent(requests).at(-1)!.body).toMatchObject({ question: "no turn" });
		expect(inquiriesSent(requests).at(-1)!.body.grounded_by).toBeUndefined();
	});
	it("re-sends the open's lineage with a close whose own turn has no acknowledged message", async () => {
		const { store, fetcher, requests, hook } = fixture();
		vi.useFakeTimers({ toFake: ["Date"] });
		const t0 = Date.parse("2026-12-01T00:00:00Z");
		vi.setSystemTime(t0); await hook({ hook_event_name: "UserPromptSubmit", prompt: "ask" });
		const item = openInquiry(store, "host-session", "q");
		rememberGrounding(store, [typedPrompt("m", t0, "ask")], new Map([["m", 700]]));
		await deliverBoard(store, fetcher);
		expect(inquiriesSent(requests)[0]!.body).toMatchObject({ status: "open", grounded_by: [700] });
		vi.setSystemTime(t0 + 300_000); await hook({ hook_event_name: "UserPromptSubmit", prompt: "answer it" });
		closeInquiry(store, "host-session", item.id, { answer: "a" });
		await deliverBoard(store, fetcher);
		expect(inquiriesSent(requests)[1]!.body).toMatchObject({ id: 100, status: "resolved", grounded_by: [700] });
	});
	it("scrubs credentials from what the model wrote before the row leaves the machine", async () => {
		const { store, fetcher, requests } = fixture();
		const secret = "eyJhbGciOiJSUzI1NiJ9.c2VjcmV0LXZhbHVl.c2lnbmF0dXJlLXZhbHVl";
		openInquiry(store, "host-session", `Why does the call send Authorization: Bearer ${secret} twice?`, `refresh_token=${secret}`);
		closeInquiry(store, "host-session", "q1", { answer: `It reads "accessToken": "${secret}" from config.json.` });
		await deliverBoard(store, fetcher);
		const [landed] = requests.filter((request) => request.path === "/ingest/inquiries");
		expect(JSON.stringify(landed!.body)).not.toContain(secret);
		expect(landed!.body.question).toContain("[REDACTED]");
		expect(landed!.body.answer).toContain("[REDACTED]");
		// The ledger keeps the scrubbed text too: it is scrubbed before it is shortened.
		expect(JSON.stringify(snapshot(store, "host-session"))).not.toContain(secret);
	});
	it("scrubs an unknown OAuth-shaped field split across lines before the question is shortened", async () => {
		const { store, fetcher, requests } = fixture();
		const value = "Q7vLm2Rk9TzXw4Hp8NcB6YdJ3FsG";
		const question = `${"x".repeat(1_970)} "accessToken":\n"${value}" is what?`;
		openInquiry(store, "host-session", question);
		await deliverBoard(store, fetcher);
		expect(JSON.stringify(inquiriesSent(requests)[0]!.body)).not.toContain(value.slice(0, 6));
		expect(JSON.stringify(snapshot(store, "host-session"))).not.toContain(value.slice(0, 6));
	});
	it("lands the whole question; only the board display shortens it", async () => {
		const { store, fetcher, requests } = fixture();
		const question = `Why ${"does the retry guard ".repeat(24)}skip the second call?`;
		expect(question.length).toBeGreaterThan(500);
		openInquiry(store, "host-session", question);
		expect(renderBoardBlock(snapshot(store, "host-session"))!).not.toContain(question);
		await deliverBoard(store, fetcher);
		expect(inquiriesSent(requests)[0]!.body.question).toBe(question);
	});
	it("cites the question's message on close when the open landed before it was acknowledged", async () => {
		const { store, fetcher, requests, hook } = fixture();
		vi.useFakeTimers({ toFake: ["Date"] });
		const t0 = Date.parse("2026-12-01T00:00:00Z");
		vi.setSystemTime(t0); await hook({ hook_event_name: "UserPromptSubmit", prompt: "ask" });
		vi.setSystemTime(t0 + 1_000); const item = openInquiry(store, "host-session", "q");
		vi.setSystemTime(t0 + 100_000); await deliverBoard(store, fetcher);
		expect(inquiriesSent(requests)[0]!.body.grounded_by).toBeUndefined();
		rememberGrounding(store, [typedPrompt("m", t0 + 200, "ask")], new Map([["m", 910]]));
		vi.setSystemTime(t0 + 200_000); await hook({ hook_event_name: "UserPromptSubmit", prompt: "close it" });
		closeInquiry(store, "host-session", item.id, { answer: "a" });
		vi.setSystemTime(t0 + 300_000); await deliverBoard(store, fetcher);
		expect(inquiriesSent(requests)[1]!.body).toMatchObject({ status: "resolved", grounded_by: [910] });
	});
	it("scrubs an unknown OAuth field split across lines in an answer, and keeps ordinary lines", async () => {
		const { store, fetcher, requests } = fixture();
		const value = "Q7vLm2Rk9TzXw4Hp8NcB6YdJ3FsG";
		openInquiry(store, "host-session", "where is it read?"); openInquiry(store, "host-session", "steps?");
		closeInquiry(store, "host-session", "q1", { answer: `config.json has "accessToken":\n"${value}" there` });
		closeInquiry(store, "host-session", "q2", { answer: "Steps:\n1. read\n2. parse" });
		await deliverBoard(store, fetcher);
		expect(JSON.stringify(inquiriesSent(requests).map((request) => request.body))).not.toContain(value.slice(0, 6));
		expect(JSON.stringify(snapshot(store, "host-session"))).not.toContain(value.slice(0, 6));
		expect(snapshot(store, "host-session").inquiries[1]!.answer).toBe("Steps:\n1. read\n2. parse");
	});
	it("does not cite an unkeyed or same-text earlier prompt recorded after a slow hook", async () => {
		const { store, fetcher, requests, hook } = fixture();
		vi.useFakeTimers({ toFake: ["Date"] });
		const t0 = Date.parse("2026-12-01T00:00:00Z");
		const at = (ms: number) => vi.setSystemTime(t0 + ms);
		const split = (key: string, ms: number) => ({ id: key, body: JSON.stringify({ actor_type: "user", type: "message", created_at: new Date(t0 + ms).toISOString(),
			content: '{"type":"user","message":{"role":"user","content":"a long pro', metadata: { source_session_id: "host-session", part: 1, parts: 2 } }) });
		// A prompt split across capture parts has no key; recorded 12 s after its hook.
		at(0); await hook({ hook_event_name: "UserPromptSubmit", prompt: "a long prompt" });
		at(15_000); await hook({ hook_event_name: "UserPromptSubmit", prompt: "next" });
		at(16_000); openInquiry(store, "host-session", "asked after split");
		rememberGrounding(store, [split("a", 12_000)], new Map([["a", 821]]));
		at(200_000); await deliverBoard(store, fetcher);
		expect(inquiriesSent(requests).at(-1)!.body.grounded_by).toBeUndefined();
		// The same text twice: the first is recorded late, past the second's floor.
		at(300_000); await hook({ hook_event_name: "UserPromptSubmit", prompt: "continue" });
		at(325_000); await hook({ hook_event_name: "UserPromptSubmit", prompt: "continue" });
		at(326_000); openInquiry(store, "host-session", "asked after the second continue");
		rememberGrounding(store, [typedPrompt("c1", t0 + 316_000, "continue")], new Map([["c1", 822]]));
		at(500_000); await deliverBoard(store, fetcher);
		expect(inquiriesSent(requests).at(-1)!.body).toMatchObject({ question: "asked after the second continue" });
		expect(inquiriesSent(requests).at(-1)!.body.grounded_by).toBeUndefined();
	});
	it("renews its lease before each request, so a long flush keeps it", async () => {
		const { store, fetcher } = fixture();
		vi.useFakeTimers({ toFake: ["Date"] });
		for (let i = 0; i < 4; i++) openInquiry(store, "host-session", `q${i}`);
		const margins: number[] = [];
		const slow = (async (url, init) => {
			vi.setSystemTime(Date.now() + 30_000);
			margins.push(store.get<{ until: number }>("boardUploader", { until: 0 }).until - Date.now());
			return fetcher(url, init);
		}) as typeof fetch;
		await deliverBoard(store, slow, boardBudget({ requests: 10, budgetMs: 600_000, final: true }));
		expect(margins).toHaveLength(4);
		for (const margin of margins) expect(margin).toBeGreaterThan(0);
	});
	it("scrubs a configured token that the question's shortening would cut", async () => {
		const token = "Zx9".repeat(16);
		const { store, fetcher, requests } = fixture(token);
		const item = openInquiry(store, "host-session", `${"a".repeat(1_975)} ${token}`);
		closeInquiry(store, "host-session", item.id, { answer: `${"b".repeat(31_990)} ${token}` });
		await deliverBoard(store, fetcher);
		const body = JSON.stringify(inquiriesSent(requests)[0]!.body);
		expect(body).not.toContain(token.slice(0, 12));
		expect(JSON.stringify(snapshot(store, "host-session"))).not.toContain(token.slice(0, 12));
	});
	it("recovers the row of an open whose reply was lost instead of inserting a second one", async () => {
		const { store } = fixture();
		// A server that keeps idempotency keys, as /ingest/inquiries does.
		const rows = new Map<number, string>(); const keys = new Map<string, number>(); const bodies: any[] = [];
		let loseNextReply = true;
		const server = (async (url, init) => {
			const body = JSON.parse(init!.body as string); bodies.push(body);
			let id = keys.get(body.idempotency_key);
			if (id === undefined) {
				id = body.id ?? 100 + rows.size; rows.set(id!, body.status); keys.set(body.idempotency_key, id!);
			}
			if (loseNextReply) { loseNextReply = false; throw new TypeError("fetch failed"); }
			return Response.json({ ok: true, id });
		}) as typeof fetch;
		const item = openInquiry(store, "host-session", "q");
		await deliverBoard(store, server);
		expect(rows).toEqual(new Map([[100, "open"]]));
		closeInquiry(store, "host-session", item.id, { answer: "a" });
		store.set("boardRetryAt", 0);
		await deliverBoard(store, server);
		expect(rows).toEqual(new Map([[100, "resolved"]]));
		expect(bodies.map((body) => body.idempotency_key.split(":").at(-1))).toEqual(["open", "open", "close"]);
		expect(snapshot(store, "host-session").inquiries[0]).toMatchObject({ ref: 100, landed: "resolved", open_attempted: 0 });
	});
	it("does not send through a Retry-After recorded while it waited for the lease", async () => {
		const { store, fetcher, requests } = fixture();
		openInquiry(store, "host-session", "q");
		// Another process records a 429's Retry-After and releases the lease just
		// before this one claims it.
		const transaction = store.transaction.bind(store); let raced = false;
		vi.spyOn(store, "transaction").mockImplementation(<T,>(fn: () => T): T => {
			if (!raced) { raced = true; store.set("boardRetryAt", Date.now() + 60_000); }
			return transaction(fn);
		});
		await deliverBoard(store, fetcher);
		expect(inquiriesSent(requests)).toHaveLength(0);
	});
	it("holds a close whose open replay is rejected, and keeps an open retried after a lost reply recoverable", async () => {
		const { store } = fixture();
		const rows = new Map<number, string>(); const keys = new Map<string, number>(); const bodies: any[] = [];
		let mode: "lose" | "reject" | "ok" = "lose";
		const server = (async (_url, init) => {
			const body = JSON.parse(init!.body as string); bodies.push(body);
			if (mode === "reject") return new Response("{}", { status: 404 });
			let id = keys.get(body.idempotency_key);
			if (id === undefined) { id = body.id ?? 100 + rows.size; rows.set(id!, body.status); keys.set(body.idempotency_key, id!); }
			if (mode === "lose") throw new TypeError("fetch failed");
			return Response.json({ ok: true, id });
		}) as typeof fetch;
		// q1: the open commits, its reply is lost, and its retry meets a rollout's 404.
		const q1 = openInquiry(store, "host-session", "q1");
		await deliverBoard(store, server);
		mode = "reject"; store.set("boardRetryAt", 0);
		await deliverBoard(store, server);
		expect(snapshot(store, "host-session").inquiries[0]).toMatchObject({ open_attempted: 1, landing_error: "Memory API HTTP 404" });
		// Closed while the server still rejects: the replay is rejected and the close is held.
		closeInquiry(store, "host-session", q1.id, { answer: "a" });
		await deliverBoard(store, server);
		expect(bodies.filter((body) => body.status === "resolved")).toHaveLength(0);
		expect(snapshot(store, "host-session").inquiries[0]!.landing_error).toContain("held");
		mode = "ok";
		await deliverBoard(store, server);
		expect(bodies.filter((body) => body.status === "resolved")).toHaveLength(0);
		expect(rows).toEqual(new Map([[100, "open"]]));
		// q2: same lost reply and rejected retry, but closed once the server is back:
		// the replay recovers the committed row and the close updates it.
		mode = "lose"; const q2 = openInquiry(store, "host-session", "q2");
		await deliverBoard(store, server);
		mode = "reject"; store.set("boardRetryAt", 0);
		await deliverBoard(store, server);
		closeInquiry(store, "host-session", q2.id, { answer: "b" });
		mode = "ok";
		await deliverBoard(store, server);
		expect(rows).toEqual(new Map([[100, "open"], [101, "resolved"]]));
	});
	it("lands through one uploader at a time across processes", async () => {
		const { store, fetcher, requests } = fixture();
		openInquiry(store, "host-session", "q");
		const hold = gate();
		const slow = (async (url, init) => { await hold.opened; return fetcher(url, init); }) as typeof fetch;
		const first = deliverBoard(store, slow);
		await vi.waitFor(() => expect(store.get("boardUploader", { owner: "" }).owner).not.toBe(""));
		await deliverBoard(store, fetcher);
		hold.open(); await first;
		expect(inquiriesSent(requests)).toHaveLength(1);
		expect(store.get("boardUploader", { owner: "x" }).owner).toBe("");
	});
	it("still lands a close written while a rejected open was in flight", async () => {
		const { store, fetcher, requests } = fixture();
		const item = openInquiry(store, "host-session", "q");
		const hold = gate(); let calls = 0;
		const server = (async (url, init) => {
			if (calls++ === 0) { await hold.opened; return new Response("{}", { status: 422 }); }
			return fetcher(url, init);
		}) as typeof fetch;
		const landing = deliverBoard(store, server);
		await vi.waitFor(() => expect(calls).toBe(1));
		closeInquiry(store, "host-session", item.id, { answer: "found it" });
		hold.open(); await landing;
		expect(snapshot(store, "host-session").inquiries[0]).toMatchObject({ landing_error: null, open_attempted: 0 });
		await deliverBoard(store, server);
		expect(inquiriesSent(requests)).toHaveLength(1);
		expect(inquiriesSent(requests)[0]!.body).toMatchObject({ status: "resolved", answer: "found it" });
		expect(inquiriesSent(requests)[0]!.body.id).toBeUndefined();
	});
	it("keeps a batch queued when its grounding could not be recorded, so the acknowledgement is not lost", async () => {
		const { store, fetcher, transcript, hook } = fixture();
		writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "u1", timestamp: new Date().toISOString(), message: { role: "user", content: "Fix the guard" } }) + "\n");
		await hook({ hook_event_name: "UserPromptSubmit", prompt: "Fix the guard" });
		const set = store.set.bind(store); let failed = false;
		vi.spyOn(store, "set").mockImplementation((key: string, value: unknown) => {
			if (!failed && key.startsWith("userEpisodes:")) { failed = true; throw new Error("database is locked"); }
			return set(key, value);
		});
		await drain(store, fetcher, true);
		expect(store.batch().length).toBeGreaterThan(0);
		store.set("delivery", { retryAt: 0, failures: 0, lastSuccess: 0 });
		await drain(store, fetcher, true);
		expect(store.batch()).toHaveLength(0);
		expect(store.get(groundingKey("host-session"), [])).toEqual([expect.objectContaining({ id: 500 })]);
	});
	it("bounds the requests and time one pump spends on the board", async () => {
		const { store, fetcher, requests } = fixture();
		for (let i = 0; i < 10; i++) openInquiry(store, "host-session", `q${i}`);
		await deliverBoard(store, fetcher);
		expect(inquiriesSent(requests)).toHaveLength(BOARD_REQUESTS_PER_PUMP);
		// A request starts only if it can finish, refresh retry included, before the deadline.
		const ends: number[] = [];
		const slow = (async (url, init) => { await new Promise((resolve) => setTimeout(resolve, 40)); ends.push(Date.now()); return fetcher(url, init); }) as typeof fetch;
		const budget = boardBudget({ requests: 100, budgetMs: 150, requestMs: 25 });
		await deliverBoard(store, slow, budget);
		expect(ends.length).toBeGreaterThan(0);
		expect(Math.max(...ends)).toBeLessThanOrEqual(budget.deadline);
		// A request that hangs is cut at the budget's request timeout.
		const other = fixture(); openInquiry(other.store, "host-session", "q");
		const hanging = (async (_url, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)))) as typeof fetch;
		const started = Date.now();
		await deliverBoard(other.store, hanging, boardBudget({ requests: 1, budgetMs: 5_000, requestMs: 30 }));
		expect(Date.now() - started).toBeLessThan(1_000);
	});
	it("waits for the session's episodes queued in an older segment", async () => {
		const { store, fetcher, requests } = fixture();
		const source = store.source("host-session", join(store.home, "t.jsonl"));
		store.transaction(() => store.append(source, { idempotency_key: "k1", actor_type: "user", type: "message", content: "x", metadata: {} }));
		// The source moves to a new segment while the old one still holds the row.
		store.db.prepare("INSERT INTO segments(id,source) VALUES ('agent:rotated',?)").run(source.id);
		store.db.prepare("UPDATE sources SET segment='agent:rotated' WHERE id=?").run(source.id);
		openInquiry(store, "host-session", "q");
		await deliverBoard(store, fetcher);
		expect(inquiriesSent(requests)).toHaveLength(0);
	});
	it("keeps a scrubbed field within the server's limit when [REDACTED] is longer than the value", async () => {
		const { store, fetcher, requests } = fixture();
		const why = `${"w".repeat(1_974)} "accessToken": "abcd1234"`;
		expect(why.length).toBeLessThanOrEqual(2_000);
		openInquiry(store, "host-session", "q", why);
		await deliverBoard(store, fetcher);
		const [landed] = requests.filter((request) => request.path === "/ingest/inquiries");
		expect(landed!.body.why).toContain("w".repeat(1_974));
		expect(landed!.body.why).not.toContain("abcd1234");
		expect(landed!.body.why.length).toBeLessThanOrEqual(2_000);
	});
	it("backs off instead of hammering when the graph is unavailable", async () => {
		const { store, fetcher, requests } = fixture();
		openInquiry(store, "host-session", "q");
		const failing = (async (url, init) => new URL(String(url)).pathname === "/ingest/inquiries" ? new Response("", { status: 503 }) : fetcher(url, init)) as typeof fetch;
		await deliverBoard(store, failing);
		expect(store.get("boardRetryAt", 0)).toBeGreaterThan(Date.now());
		await deliverBoard(store, fetcher);
		expect(requests.filter((request) => request.path === "/ingest/inquiries")).toHaveLength(0);
	});
});

describe("working board: MCP tools", () => {
	it("opens and closes through the receipt's session and lists the board", async () => {
		const { store, hook, fetcher, cwd } = fixture();
		const prompt = await hook({ hook_event_name: "UserPromptSubmit", prompt: "work" });
		const receipt = String((prompt.hookSpecificOutput as any).additionalContext).match(/Receipt: ([\w-]+)/)![1]!;
		const call = await mcp(store, fetcher);
		await hook({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: join(cwd, "a.ts") } });
		const opened = await call("inquiry_open", { question: "Does a.ts guard?", receipt });
		expect(opened.isError).toBeUndefined(); expect(opened.value).toMatchObject({ id: "q1", anchors: ["file:a.ts"] });
		const missing = await call("inquiry_close", { id: "q7", answer: "x", receipt });
		expect(missing.isError).toBe(true); expect(missing.value.error).toContain('Open right now: "q1"');
		const closed = await call("inquiry_close", { id: "q1", answer: "Yes, a.ts:1", receipt });
		expect(closed.value).toMatchObject({ state: "resolved", grounded: ["file:a.ts"], delivery: "queued_to_graph" });
		const board = await call("inquiry_list", { receipt });
		expect(board.value.inquiries).toEqual([expect.objectContaining({ id: "q1", state: "resolved", answer: "Yes, a.ts:1", ref: null, landed: false })]);
	});
	it("without a receipt, uses the only active session and refuses to guess between two", async () => {
		const { store, fetcher } = fixture();
		const call = await mcp(store, fetcher);
		expect((await call("inquiry_open", { question: "q" })).isError).toBe(true);
		store.db.prepare("INSERT INTO touches(session,file) VALUES (?,?)").run("only-session", "a.ts");
		expect((await call("inquiry_open", { question: "q" })).value).toMatchObject({ id: "q1" });
		expect(snapshot(store, "only-session").inquiries).toHaveLength(1);
		store.db.prepare("INSERT INTO touches(session,file) VALUES (?,?)").run("other-session", "b.ts");
		expect((await call("inquiry_open", { question: "q" })).isError).toBe(true);
	});
	it("refuses an earlier turn's receipt, which would act on another session's board", async () => {
		const { store, fetcher, hook } = fixture();
		const receiptOf = async (session: string) => String(((await hook({ session_id: session, hook_event_name: "UserPromptSubmit", prompt: "work" })).hookSpecificOutput as any).additionalContext).match(/Receipt: ([\w-]+)/)![1]!;
		const stale = await receiptOf("session-a");
		openInquiry(store, "session-a", "a's question"); openInquiry(store, "session-b", "b's question");
		await hook({ session_id: "session-a", hook_event_name: "Stop" });
		const call = await mcp(store, fetcher);
		const closed = await call("inquiry_close", { id: "q1", answer: "x", receipt: stale });
		expect(closed.isError).toBe(true);
		expect(snapshot(store, "session-a").inquiries[0]).toMatchObject({ state: "open" });
		expect((await call("inquiry_close", { id: "q1", answer: "x", receipt: await receiptOf("session-b") })).isError).toBeUndefined();
	});
	it("seals the receipts of a session that ends without a completing Stop", async () => {
		const { store, fetcher, hook, cwd } = fixture();
		const prompt = await hook({ session_id: "session-a", hook_event_name: "UserPromptSubmit", prompt: "work" });
		const receipt = String((prompt.hookSpecificOutput as any).additionalContext).match(/Receipt: ([\w-]+)/)![1]!;
		openInquiry(store, "session-a", "a's question");
		await hook({ session_id: "session-a", hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: join(cwd, "a.ts") } });
		expect((await hook({ session_id: "session-a", hook_event_name: "Stop" })).decision).toBe("block");
		// Cancelled during the forced follow-up: no completing Stop, only SessionEnd.
		await hook({ session_id: "session-a", hook_event_name: "SessionEnd" });
		const call = await mcp(store, fetcher);
		expect((await call("inquiry_close", { id: "q1", answer: "x", receipt })).isError).toBe(true);
		expect(snapshot(store, "session-a").inquiries[0]).toMatchObject({ state: "open" });
	});
	it("ends the held turn when the follow-up's Stop arrives in another graph", async () => {
		const a = fixture(); const b = fixture();
		openInquiry(a.store, "host-session", "hunted");
		await a.hook({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: join(a.cwd, "x.ts") } });
		expect((await a.hook({ hook_event_name: "Stop" })).decision).toBe("block");
		const output = boardHookAcross(b.store, [a.store, b.store], { session_id: "host-session", hook_event_name: "Stop", stop_hook_active: true });
		expect(output.heldTurnEnds).toBe(true);
		expect(a.store.get("boardHeld:host-session", false)).toBe(false);
		expect(boardHookAcross(b.store, [a.store, b.store], { session_id: "host-session", hook_event_name: "Stop", stop_hook_active: true }).heldTurnEnds).toBeUndefined();
	});
	it("keeps questions in the graph where they were opened; the board after a switch is the new graph's", async () => {
		const home = mkdtempSync(join(tmpdir(), "loom-board-stay-")); cleanup.push(() => rmSync(home, { recursive: true, force: true }));
		await saveConfig({ token: "fixture" }, home);
		const file = join(home, ".loom.yml"); writeFileSync(file, "graph: acme/a\n");
		const recall = (async () => Response.json({ candidate_lines: [], candidates: [] })) as typeof fetch;
		const runtime = createRuntime(home, recall); cleanup.push(() => runtime.close());
		const a = (await runtime.routing.select({ session: "s", cwd: home })).store;
		const prompt = await handleHook(a, { session_id: "s", cwd: home, hook_event_name: "UserPromptSubmit", prompt: "work" }, recall);
		const receipt = String((prompt.hookSpecificOutput as any).additionalContext).match(/Receipt: ([\w-]+)/)![1]!;
		const [x, y] = InMemoryTransport.createLinkedPair(); const client = new Client({ name: "t", version: "1" });
		await runtime.server.connect(x); await client.connect(y); cleanup.push(() => client.close());
		const call = async (name: string, args: Record<string, unknown>) => { const r = await client.callTool({ name, arguments: args }); return { isError: r.isError, value: JSON.parse((r.content as any)[0].text) }; };
		expect((await call("inquiry_open", { question: "asked in A", receipt })).value).toMatchObject({ id: "q1" });
		await runtime.routing.switchGraph({ receipt }, "acme/b");
		const b = (await runtime.routing.select({ session: "s" })).store;
		expect(b.config.graph).toBe("acme/b");
		// The same receipt now reaches the session's board in B.
		expect((await call("inquiry_open", { question: "asked in B", receipt })).value).toMatchObject({ id: "q1" });
		expect((await call("inquiry_list", { receipt })).value.inquiries.map((item: any) => item.title)).toEqual(["asked in B"]);
		expect(snapshot(b, "s").inquiries.map((item) => item.title)).toEqual(["asked in B"]);
		// A keeps its question as it was, open, to land there.
		expect(snapshot(a, "s").inquiries).toEqual([expect.objectContaining({ id: "q1", title: "asked in A", state: "open", landing_error: null })]);
	});
	it("assigns the next id past the highest, not the count", () => {
		const { store } = fixture();
		openInquiry(store, "s", "one"); openInquiry(store, "s", "two");
		store.db.prepare("DELETE FROM inquiries WHERE id='q1'").run();
		expect(openInquiry(store, "s", "three").id).toBe("q3");
	});
	it("lets the board's forced follow-up close with its turn's receipt after a reported Stop sealed it", async () => {
		const { store, hook, cwd, fetcher } = fixture();
		// Two live sessions: without a receipt the call is ambiguous.
		store.source("session-b", join(store.home, "b.jsonl"));
		const prompt = await hook({ hook_event_name: "UserPromptSubmit", prompt: "work" });
		const receipt = String((prompt.hookSpecificOutput as any).additionalContext).match(/Receipt: ([\w-]+)/)![1]!;
		store.source("host-session", join(store.home, "a.jsonl"));
		const call = await mcp(store, fetcher);
		await call("report_memory_use", { receipt, picked: [] });
		openInquiry(store, "host-session", "hunted");
		await hook({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: join(cwd, "a.ts") } });
		expect((await hook({ hook_event_name: "Stop" })).decision).toBe("block");
		expect((await call("inquiry_close", { id: "q1", answer: "found" })).isError).toBe(true);
		expect((await call("inquiry_close", { id: "q1", answer: "found", receipt })).isError).toBeUndefined();
		// Once the follow-up ends, the sealed receipt is refused again.
		await hook({ hook_event_name: "Stop", stop_hook_active: true });
		expect((await call("inquiry_list", { receipt })).isError).toBe(true);
	});
	it("carries an e95b35e ledger's pending rows forward", () => {
		const { store } = fixture();
		const path = (store.db.prepare("PRAGMA database_list").get() as { file: string }).file;
		const home = store.home; const config = store.config;
		const t = 1_800_000_000_000;
		store.db.exec(`DROP TABLE inquiries; CREATE TABLE inquiries (session TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, why TEXT,
			 state TEXT NOT NULL DEFAULT 'open', answer TEXT, grounded TEXT NOT NULL DEFAULT '[]', anchors TEXT NOT NULL DEFAULT '[]',
			 ref INTEGER, opened_at INTEGER NOT NULL, closed_at INTEGER, opened_seq INTEGER NOT NULL DEFAULT 0,
			 landed TEXT NOT NULL DEFAULT '', landing_error TEXT, nudged INTEGER NOT NULL DEFAULT 0, turn_at INTEGER, PRIMARY KEY (session, id))`);
		const insert = store.db.prepare("INSERT INTO inquiries(session,id,title,state,answer,ref,opened_at,closed_at,landed,landing_error,turn_at) VALUES ('s',?,?,?,?,?,?,?,?,?,?)");
		insert.run("q1", "open, maybe sent", "open", null, null, t, null, "", null, t);
		insert.run("q2", "closed, maybe sent", "resolved", "a", null, t, t + 5, "", null, t + 3);
		insert.run("q3", "landed", "open", null, 7, t, null, "open", null, t);
		insert.run("q4", "rejected", "open", null, null, t, null, "", "Memory API HTTP 422", null);
		expect(path).toBeTruthy();
		const upgraded = new Store(home, config); cleanup.push(() => upgraded.close());
		const rows = Object.fromEntries(snapshot(upgraded, "s").inquiries.map((item) => [item.id, item]));
		expect(rows.q1).toMatchObject({ open_floor: t - TURN_SKEW_MS - 1, close_floor: null, open_attempted: 1 });
		expect(rows.q2).toMatchObject({ open_floor: null, close_floor: t + 3 - TURN_SKEW_MS - 1, open_attempted: 1 });
		expect(rows.q3).toMatchObject({ open_attempted: 0 });
		expect(rows.q4).toMatchObject({ open_attempted: 0 });
	});
	it("refuses a question that is only whitespace", async () => {
		const { store, fetcher, hook } = fixture();
		const receipt = String(((await hook({ hook_event_name: "UserPromptSubmit", prompt: "work" })).hookSpecificOutput as any).additionalContext).match(/Receipt: ([\w-]+)/)![1]!;
		const call = await mcp(store, fetcher);
		expect((await call("inquiry_open", { question: " \n\t ", receipt }).catch(() => ({ isError: true }))).isError).toBe(true);
		expect(() => openInquiry(store, "host-session", "   ")).toThrow();
		expect(snapshot(store, "host-session").inquiries).toHaveLength(0);
	});
	it("forgets a session's touches in the graph it switched away from", async () => {
		const home = mkdtempSync(join(tmpdir(), "loom-board-switch-")); cleanup.push(() => rmSync(home, { recursive: true, force: true }));
		await saveConfig({ token: "fixture" }, home);
		const file = join(home, ".loom.yml"); writeFileSync(file, "graph: acme/a\n");
		const runtime = createRuntime(home); cleanup.push(() => runtime.close());
		const old = (await runtime.routing.select({ session: "moved", cwd: home })).store;
		// Capture off: no source to seal, only the board's touches.
		old.db.prepare("INSERT INTO touches(session,file) VALUES ('moved','a.ts')").run();
		const base = await runtime.routing.base();
		base.db.prepare("INSERT INTO graph_switches VALUES (?,?)").run("moved", JSON.stringify({ id: "s", session: "moved", from: "acme/a", graph: "acme/b", cwd: home, file, sources: [], phase: "prepared" }));
		await runtime.routing.recover();
		expect(old.db.prepare("SELECT count(*) n FROM touches WHERE session='moved'").get()).toMatchObject({ n: 0 });
		const call = await mcp(old, fetch);
		expect((await call("inquiry_open", { question: "q" })).isError).toBe(true);
	});
	it("does not open a ledger whose prerelease columns could not be added", () => {
		const { home, store } = fixture();
		store.db.exec("ALTER TABLE inquiries DROP COLUMN open_attempted");
		expect(home).toBeTruthy();
		const path = (store.db.prepare("PRAGMA database_list").get() as { file: string }).file;
		const holder = new DatabaseSync(path); cleanup.push(() => holder.close());
		holder.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
		expect(() => new Store(home, store.config)).toThrow();
		holder.exec("ROLLBACK");
	}, 10_000);
	it("without a receipt, counts live sessions by lifecycle rather than board history", async () => {
		const { store, fetcher } = fixture();
		const call = await mcp(store, fetcher);
		// An ended session: its touches and questions remain, but it is not a candidate.
		store.source("ended-session", join(store.home, "ended.jsonl"));
		store.db.prepare("INSERT INTO touches(session,file) VALUES (?,?)").run("ended-session", "a.ts");
		openInquiry(store, "ended-session", "old question");
		store.markEnded("ended-session");
		// A live session that has not touched a file or opened a question yet.
		store.source("live-session", join(store.home, "live.jsonl"));
		store.source("live-session:agent:x", join(store.home, "agent.jsonl"));
		expect((await call("inquiry_open", { question: "new question" })).value).toMatchObject({ id: "q1" });
		expect(snapshot(store, "live-session").inquiries.map((item) => item.title)).toEqual(["new question"]);
		// A session idle past the live window ages out.
		store.db.prepare("UPDATE sources SET last_seen=? WHERE session='live-session'").run(Date.now() - 7 * 3_600_000);
		expect((await call("inquiry_open", { question: "q" })).isError).toBe(true);
	});
});

describe("working board: the pump", () => {
	async function graphs() {
		const home = mkdtempSync(join(tmpdir(), "loom-board-pump-")); cleanup.push(() => rmSync(home, { recursive: true, force: true }));
		await saveConfig({ token: "fixture" }, home);
		const log: Array<{ path: string; graph: string | null; body: any }> = []; let next = 100;
		const fetcher = (async (url, init) => {
			const path = new URL(String(url)).pathname; const body = JSON.parse(String(init?.body ?? "{}"));
			log.push({ path, graph: new Headers(init?.headers).get("x-loom-graph"), body });
			if (path === "/ingest/inquiries") return Response.json({ ok: true, id: body.id ?? next++ });
			if (path.endsWith("/batch")) return Response.json({ results: body.episodes.map((ep: any, i: number) => ({ idempotency_key: ep.idempotency_key, episode_id: 900 + i })) });
			return Response.json({ ok: true });
		}) as typeof fetch;
		const runtime = createRuntime(home, fetcher); cleanup.push(() => runtime.close());
		const base = await runtime.routing.base();
		for (const graph of ["acme/a", "acme/b", "acme/c", "acme/d"]) base.db.prepare("INSERT OR IGNORE INTO project_graphs VALUES (?)").run(graph);
		const stores = (await runtime.routing.all()).filter((store) => store.config.graph);
		for (const store of stores) {
			for (let i = 0; i < 3; i++) openInquiry(store, "host-session", `${store.config.graph} q${i}`);
			const source = store.source(`capture-${store.config.graph}`, "");
			store.transaction(() => store.append(source, { idempotency_key: `ep-${store.config.graph}`, actor_type: "user", type: "message", content: "x", metadata: {} }));
		}
		return { runtime, stores, log };
	}
	it("sends every graph's capture before any board request, and one board allowance for the whole pump", async () => {
		const { runtime, stores, log } = await graphs();
		expect(stores).toHaveLength(4);
		await runtime.pump();
		const firstBoard = log.findIndex((entry) => entry.path === "/ingest/inquiries");
		const lastCapture = log.map((entry) => entry.path).lastIndexOf("/ingest/episodes/batch");
		expect(new Set(log.filter((entry) => entry.path === "/ingest/episodes/batch").map((entry) => entry.graph)).size).toBe(4);
		expect(lastCapture).toBeLessThan(firstBoard);
		expect(log.filter((entry) => entry.path === "/ingest/inquiries")).toHaveLength(BOARD_REQUESTS_PER_PUMP);
	});
	it("lands everything on the final flush, replays included", async () => {
		const { runtime, stores, log } = await graphs();
		// One row whose open may have committed: its close needs a replay first.
		stores[0]!.db.prepare("UPDATE inquiries SET open_attempted=1 WHERE id='q1'").run();
		closeInquiry(stores[0]!, "host-session", "q1", { answer: "a" });
		await runtime.pump(true);
		const sent = log.filter((entry) => entry.path === "/ingest/inquiries");
		expect(sent).toHaveLength(13);
		for (const store of stores) expect(snapshot(store, "host-session").inquiries.every((item) => item.landed === item.state)).toBe(true);
	});
	it("drains every capture batch on the final flush, and waits for a busy board lease", async () => {
		const home = mkdtempSync(join(tmpdir(), "loom-board-flush-")); cleanup.push(() => rmSync(home, { recursive: true, force: true }));
		await saveConfig({ token: "fixture", batchEvents: 1 }, home);
		const log: string[] = [];
		const fetcher = (async (url, init) => {
			const path = new URL(String(url)).pathname; const body = JSON.parse(String(init?.body ?? "{}")); log.push(path);
			if (path === "/ingest/inquiries") return Response.json({ ok: true, id: body.id ?? 100 });
			if (path.endsWith("/batch")) return Response.json({ results: body.episodes.map((ep: any, i: number) => ({ idempotency_key: ep.idempotency_key, episode_id: 900 + i })) });
			return Response.json({ ok: true });
		}) as typeof fetch;
		const runtime = createRuntime(home, fetcher); cleanup.push(() => runtime.close());
		const store = await runtime.routing.base();
		const source = store.source("host-session", "");
		for (let i = 0; i < 3; i++) store.transaction(() => store.append(source, { idempotency_key: `ep${i}`, actor_type: "assistant", type: "message", content: "x", metadata: {} }));
		const item = openInquiry(store, "host-session", "q"); closeInquiry(store, "host-session", item.id, { answer: "a" });
		// Another uploader holds the board lease and releases it shortly.
		store.set("boardUploader", { owner: "other", until: Date.now() + 60_000, pid: process.pid });
		setTimeout(() => store.set("boardUploader", { owner: "", until: 0 }), 300);
		await runtime.pump(true);
		expect(log.filter((path) => path.endsWith("/batch"))).toHaveLength(3);
		expect(log.filter((path) => path === "/ingest/inquiries")).toHaveLength(1);
		expect(snapshot(store, "host-session").inquiries[0]).toMatchObject({ landed: "resolved" });
	});
});
