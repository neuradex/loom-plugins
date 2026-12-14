import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Store } from "../src/agent/store.js";
import { validateConfig } from "../src/agent/config.js";
import { handleHook } from "../src/agent/hooks.js";
import { createAgentServer } from "../src/agent/server.js";
import { captureLock } from "../src/agent/capture-lock.js";
import { BOARD_TAG_OPEN, BOARD_TTL_MS, BUDGET_CHARS, CLOSED_KEPT, closeInquiry, OPEN_TRIGGER, openInquiry, readBoard, renderBoardBlock } from "../src/agent/board.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

function fixture() {
	const home = mkdtempSync(join(tmpdir(), "loom-board-test-")); cleanup.push(() => rmSync(home, { force: true, recursive: true }));
	const store = new Store(home, validateConfig({ token: "test-token", url: "http://127.0.0.1:9999" })); cleanup.push(() => store.close());
	const transcript = join(home, "session.jsonl"); writeFileSync(transcript, "");
	const requests: string[] = [];
	const fetcher = (async (url) => {
		const path = new URL(String(url)).pathname; requests.push(path);
		if (path === "/retrieve") return Response.json({ candidate_lines: ['<knowledge id="1">A past decision</knowledge>'], candidates: [{ ref: "kn:1", label: "A past decision" }] });
		return Response.json({ ok: true });
	}) as typeof fetch;
	const base = { session_id: "host-session", transcript_path: transcript, cwd: home };
	const hook = (input: Record<string, unknown>) => handleHook(store, { ...base, ...input }, fetcher);
	const prompt = async (text = "next step") => {
		const output = await hook({ hook_event_name: "UserPromptSubmit", prompt: text });
		const context = String((output.hookSpecificOutput as any)?.additionalContext ?? "");
		return { output, context, receipt: /Receipt: ([\w-]+)/.exec(context)?.[1] };
	};
	return { home, store, requests, fetcher, hook, prompt };
}
async function mcp(store: Store, fetcher: typeof fetch) {
	const [a, b] = InMemoryTransport.createLinkedPair();
	const server = createAgentServer(store, fetcher); const client = new Client({ name: "test", version: "1" });
	await server.connect(a); await client.connect(b); cleanup.push(() => client.close());
	return async (name: string, args: Record<string, unknown>) => {
		const result = await client.callTool({ name, arguments: args });
		const text = String((result.content as any)[0].text);
		let value: any; try { value = JSON.parse(text); } catch { value = { error: text }; }
		return { isError: result.isError === true, value };
	};
}

describe("working board: local ledger", () => {
	it("opens, closes and lists questions through the MCP tools, keyed by the receipt's session", async () => {
		const { store, fetcher, prompt } = fixture();
		const call = await mcp(store, fetcher);
		const { receipt } = await prompt();
		const opened = await call("inquiry_open", { question: "Where is the retry guard applied?", why: "decides where the fix goes", receipt });
		expect(opened).toMatchObject({ isError: false, value: { id: "q1", question: "Where is the retry guard applied?" } });
		expect((await call("inquiry_open", { question: "Second one", receipt })).value.id).toBe("q2");
		expect(await call("inquiry_close", { id: "q1", answer: "src/retry.ts:12 wraps every call.", receipt })).toEqual({ isError: false, value: { id: "q1", state: "resolved" } });
		expect(await call("inquiry_close", { id: "q2", answer: "Could not tell; not in src/.", status: "abandoned", receipt })).toEqual({ isError: false, value: { id: "q2", state: "abandoned" } });
		const again = await call("inquiry_close", { id: "q1", answer: "again", receipt });
		expect(again.isError).toBe(true); expect(again.value.error).toContain("already_closed");
		const missing = await call("inquiry_close", { id: "q9", answer: "x", receipt });
		expect(missing.isError).toBe(true); expect(missing.value.error).toContain("not_found");
		expect((await call("inquiry_list", { receipt })).value.inquiries).toEqual([
			{ id: "q1", state: "resolved", question: "Where is the retry guard applied?", why: "decides where the fix goes", answer: "src/retry.ts:12 wraps every call." },
			{ id: "q2", state: "abandoned", question: "Second one", why: null, answer: "Could not tell; not in src/." },
		]);
	});

	it("sends nothing and queues nothing of its own", async () => {
		const { store, fetcher, prompt, requests, hook } = fixture();
		const call = await mcp(store, fetcher);
		const { receipt } = await prompt();
		await call("inquiry_open", { question: "Is the board local only?", receipt });
		await prompt("and now?");
		await call("inquiry_close", { id: "q1", answer: "Yes, the answer stays here.", receipt });
		await hook({ hook_event_name: "Stop" }); await hook({ hook_event_name: "SessionEnd" });
		expect(requests.filter((path) => path !== "/retrieve")).toEqual([]);
		// Hook observations are queued for capture as always; none carries the board.
		const queued = store.db.prepare("SELECT body FROM outbox").all().map((row) => String(row.body)).join("\n");
		expect(queued).not.toContain("Is the board local only?");
		expect(queued).not.toContain("the answer stays here");
		expect(queued).not.toContain(BOARD_TAG_OPEN);
	});

	it("keeps each session's board apart and refuses an unknown receipt", async () => {
		const { home, store, fetcher, prompt } = fixture();
		const call = await mcp(store, fetcher);
		const { receipt } = await prompt();
		openInquiry(home, "other-session", "Someone else's question");
		await call("inquiry_open", { question: "Mine", receipt });
		expect((await call("inquiry_list", { receipt })).value.inquiries.map((item: any) => item.question)).toEqual(["Mine"]);
		const unknown = await call("inquiry_list", { receipt: "00000000-0000-4000-8000-000000000000" });
		expect(unknown.isError).toBe(true); expect(unknown.value.error).toContain("receipt was not found");
	});

	it("refuses a call without a receipt rather than guess the session", async () => {
		const { store, fetcher, hook, home } = fixture();
		const call = await mcp(store, fetcher);
		await hook({ hook_event_name: "SessionStart" });
		for (const [name, args] of [["inquiry_open", { question: "Receipt-free" }], ["inquiry_close", { id: "q1", answer: "x" }], ["inquiry_list", {}]] as const) {
			const result = await call(name, args);
			expect(result.isError, name).toBe(true);
		}
		expect(readBoard(home, "host-session").inquiries).toEqual([]);
	});

	it("waits for capture.lock before writing, so a hook process cannot lose the write", async () => {
		const { store, fetcher, prompt, home } = fixture();
		const call = await mcp(store, fetcher);
		const { receipt } = await prompt();
		let release!: () => void;
		let held!: () => void;
		const holding = new Promise<void>((resolve) => { held = resolve; });
		const lock = captureLock(home, () => { held(); return new Promise<void>((resolve) => { release = resolve; }); });
		await holding;
		const opening = call("inquiry_open", { question: "waits", receipt });
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(readBoard(home, "host-session").inquiries).toEqual([]);
		release(); await lock;
		expect((await opening).value.id).toBe("q1");
		expect(readBoard(home, "host-session").inquiries.map((item) => item.question)).toEqual(["waits"]);
	});

	it("keeps the question closed last even when it was opened first", () => {
		const { home } = fixture();
		const ids = Array.from({ length: CLOSED_KEPT + 1 }, (_, i) => openInquiry(home, "s", `question ${i}`).id);
		for (const id of [...ids].reverse()) closeInquiry(home, "s", id, { answer: `answer ${id}` });
		const kept = readBoard(home, "s").inquiries.map((item) => item.id);
		expect(kept).toHaveLength(CLOSED_KEPT);
		expect(kept).toContain("q1");
		expect(kept).not.toContain(`q${CLOSED_KEPT + 1}`);
	});

	it("keeps a board whose open questions are still shown, though nothing writes it", async () => {
		const { home, prompt } = fixture();
		openInquiry(home, "host-session", "long-lived question");
		openInquiry(home, "idle", "nobody looks");
		const dir = join(home, "board");
		const old = (Date.now() - BOARD_TTL_MS - 60_000) / 1000;
		for (const name of readdirSync(dir)) utimesSync(join(dir, name), old, old);
		expect((await prompt()).context).toContain("long-lived question");
		openInquiry(home, "writer", "any write prunes");
		expect(readBoard(home, "host-session").inquiries.map((item) => item.question)).toEqual(["long-lived question"]);
		expect(readBoard(home, "idle").inquiries).toEqual([]);
	});

	it("keeps every open question and the last closed ones, and removes boards untouched for the TTL", () => {
		const { home } = fixture();
		const open = openInquiry(home, "s", "stays open");
		for (let i = 0; i < CLOSED_KEPT + 5; i++) closeInquiry(home, "s", openInquiry(home, "s", `closed ${i}`).id, { answer: "done" });
		const board = readBoard(home, "s");
		expect(board.inquiries.filter((item) => item.state === "open").map((item) => item.id)).toEqual([open.id]);
		expect(board.inquiries.filter((item) => item.state !== "open")).toHaveLength(CLOSED_KEPT);
		// Ids keep counting past pruned rows.
		expect(openInquiry(home, "s", "after").id).toBe(`q${CLOSED_KEPT + 7}`);
		openInquiry(home, "old", "stale");
		const dir = join(home, "board");
		expect(readdirSync(dir)).toHaveLength(2);
		const old = (Date.now() - BOARD_TTL_MS - 60_000) / 1000;
		for (const name of readdirSync(dir)) utimesSync(join(dir, name), old, old);
		// The board being written is kept even though its file was old.
		openInquiry(home, "s", "touch");
		expect(readdirSync(dir)).toHaveLength(1);
		expect(readBoard(home, "old").inquiries).toEqual([]);
		expect(readBoard(home, "s").inquiries.some((item) => item.question === "touch")).toBe(true);
	});

	it("treats an unreadable board as empty", () => {
		const { home } = fixture();
		openInquiry(home, "s", "q");
		const dir = join(home, "board");
		for (const name of readdirSync(dir)) writeFileSync(join(dir, name), "{not json");
		expect(readBoard(home, "s").inquiries).toEqual([]);
		expect(openInquiry(home, "s", "fresh").id).toBe("q1");
		mkdirSync(join(home, "board", "x"), { recursive: true });
		expect(() => openInquiry(home, "s", "still writes")).not.toThrow();
	});
});

describe("working board: hooks", () => {
	it("follows the recall cards with the open questions on the next prompt, and says nothing when the board is empty", async () => {
		const { home, prompt } = fixture();
		expect((await prompt()).context).not.toContain(BOARD_TAG_OPEN);
		openInquiry(home, "host-session", "Where is the retry guard applied?", "decides the fix");
		const { context } = await prompt();
		expect(context.indexOf("kn:1")).toBeGreaterThan(-1);
		expect(context.indexOf(BOARD_TAG_OPEN)).toBeGreaterThan(context.indexOf("kn:1"));
		expect(context).toContain("q1 Where is the retry guard applied? — decides the fix");
		expect(context).toContain("inquiry_close(id, answer)");
		closeInquiry(home, "host-session", "q1", { answer: "src/retry.ts" });
		expect((await prompt()).context).not.toContain(BOARD_TAG_OPEN);
	});

	it("nudges to open a question once the session has worked with files and nothing is open", async () => {
		const { home, hook, prompt } = fixture();
		await hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
		expect((await prompt()).context).not.toContain(OPEN_TRIGGER);
		await hook({ hook_event_name: "PreToolUse", tool_name: "Grep", tool_input: { pattern: "retry" } });
		expect((await prompt()).context).toContain(OPEN_TRIGGER);
		await hook({ session_id: "codex-session", hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_input: {} });
		expect(readBoard(home, "codex-session").touched).toBe(true);
		expect((await prompt()).context).toContain(OPEN_TRIGGER);
		openInquiry(home, "host-session", "open now");
		expect((await prompt()).context).not.toContain(OPEN_TRIGGER);
	});

	it("shows the board even when recall is unavailable", async () => {
		const { home, store } = fixture();
		openInquiry(home, "host-session", "still shown");
		const failing = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
		const output = await handleHook(store, { session_id: "host-session", transcript_path: join(home, "session.jsonl"), cwd: home, hook_event_name: "UserPromptSubmit", prompt: "hi" }, failing);
		expect(String((output.hookSpecificOutput as any).additionalContext)).toContain("q1 still shown");
	});

	it("never blocks a Stop and leaves usage receipts to the turn as before", async () => {
		const { home, store, hook, prompt } = fixture();
		await prompt();
		openInquiry(home, "host-session", "left open");
		await hook({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: join(home, "a.ts") } });
		const stop = await hook({ hook_event_name: "Stop" });
		expect(stop.decision).toBeUndefined();
		expect(store.db.prepare("SELECT state FROM receipts").get()!.state).toBe("unknown");
	});

	it("keeps the whole block within its budget and counts what does not fit", () => {
		const now = Date.now();
		const inquiries = Array.from({ length: 40 }, (_, i) => ({ id: `q${i + 1}`, question: `question ${i} `.repeat(30), why: "why ".repeat(30), state: "open" as const, answer: null, opened_at: now, closed_at: null }));
		const block = renderBoardBlock({ version: 1, next: 41, touched: true, inquiries })!;
		expect(block.length).toBeLessThanOrEqual(BUDGET_CHARS);
		expect(block).toMatch(/\(\+\d+ more — inquiry_list\)/);
		expect(block).toContain("open inquiries (40)");
	});
});
