import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Store } from "../src/agent/store.js";
import { validateConfig } from "../src/agent/config.js";
import { captureHook, handleHook, recallHook } from "../src/agent/hooks.js";
import { createAgentServer } from "../src/agent/server.js";
import { captureLock } from "../src/agent/capture-lock.js";
import { BOARD_TAG_OPEN, BOARD_TTL_MS, BUDGET_CHARS, CLOSED_KEPT, closeInquiry, ID_LIMIT, NO_RECEIPT, OPEN_TRIGGER, openInquiry, readBoard, renderBoardBlock } from "../src/agent/board.js";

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
/** A fetcher whose first /retrieve waits for release(). */
function gate(fetcher: typeof fetch) {
	let release!: () => void; let called!: () => void;
	const opened = new Promise<void>((resolve) => { release = resolve; });
	const asked = new Promise<void>((resolve) => { called = resolve; });
	let first = true;
	const gated = (async (url, init) => {
		if (first && new URL(String(url)).pathname === "/retrieve") { first = false; called(); await opened; }
		return fetcher(url, init);
	}) as typeof fetch;
	return { gated, release, asked };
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
		expect(unknown.isError).toBe(true); expect(unknown.value.error).toContain("receipt is not active");
	});

	it("refuses a receipt whose turn has ended, its own or another session's", async () => {
		const { home, store, fetcher, prompt, hook } = fixture();
		const call = await mcp(store, fetcher);
		const { receipt: earlier } = await prompt();
		await call("inquiry_open", { question: "Mine", receipt: earlier });
		await hook({ hook_event_name: "Stop" });
		const closed = await call("inquiry_close", { id: "q1", answer: "after the turn", receipt: earlier });
		expect(closed.isError).toBe(true); expect(closed.value.error).toContain("receipt is not active");
		// Another session's receipt from a turn that is over (sealed as unknown).
		const other = await handleHook(store, { session_id: "other", transcript_path: join(home, "session.jsonl"), cwd: home, hook_event_name: "UserPromptSubmit", prompt: "x" }, fetcher);
		const otherReceipt = /Receipt: ([\w-]+)/.exec(String((other.hookSpecificOutput as any).additionalContext))![1];
		await handleHook(store, { session_id: "other", transcript_path: join(home, "session.jsonl"), cwd: home, hook_event_name: "Stop" }, fetcher);
		expect((await call("inquiry_open", { question: "planted", receipt: otherReceipt })).isError).toBe(true);
		expect(readBoard(home, "other").inquiries).toEqual([]);
		expect(readBoard(home, "host-session").inquiries.map((item) => item.state)).toEqual(["open"]);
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

	it("refuses the write when the turn ended while the call waited for capture.lock", async () => {
		const { store, fetcher, prompt, home } = fixture();
		const call = await mcp(store, fetcher);
		const { receipt } = await prompt();
		await call("inquiry_open", { question: "first", receipt });
		let release!: () => void;
		let held!: () => void;
		const holding = new Promise<void>((resolve) => { held = resolve; });
		const lock = captureLock(home, () => { held(); return new Promise<void>((resolve) => { release = resolve; }); });
		await holding;
		const opening = call("inquiry_open", { question: "late", receipt });
		const closing = call("inquiry_close", { id: "q1", answer: "late", receipt });
		await new Promise((resolve) => setTimeout(resolve, 200));
		// The Stop hook that held the lock seals the turn's receipt.
		store.db.prepare("UPDATE receipts SET state='unknown' WHERE id=?").run(receipt!);
		release(); await lock;
		for (const result of [await opening, await closing]) {
			expect(result.isError).toBe(true); expect(result.value.error).toContain("receipt is not active");
		}
		expect(readBoard(home, "host-session").inquiries.map((item) => [item.question, item.state])).toEqual([["first", "open"]]);
	});

	it("refuses a receipt that is still open after its turn ended", async () => {
		const { home, store, fetcher, prompt, hook } = fixture();
		const call = await mcp(store, fetcher);
		// A session that ends without a Stop leaves its receipt open.
		const { receipt: abandoned } = await prompt();
		await hook({ hook_event_name: "SessionEnd" });
		expect(store.db.prepare("SELECT state FROM receipts WHERE id=?").get(abandoned!)!.state).toBe("unknown");
		const late = await call("inquiry_open", { question: "after the end", receipt: abandoned });
		expect(late.isError).toBe(true); expect(late.value.error).toContain("receipt is not active");
		// A Stop that lands while the prompt's recall is still in flight: the receipt is
		// issued after the turn ended, and stays open.
		await prompt();
		await hook({ hook_event_name: "Stop" });
		store.db.prepare("INSERT INTO receipts(id,session,context,offered) VALUES (?,?,?,?)").run("11111111-1111-4111-8111-111111111111", "host-session", "", "[]");
		const raced = await call("inquiry_open", { question: "raced", receipt: "11111111-1111-4111-8111-111111111111" });
		expect(raced.isError).toBe(true); expect(raced.value.error).toContain("turn has ended");
		expect(readBoard(home, "host-session").inquiries).toEqual([]);
		// The next prompt opens a turn again.
		const { receipt } = await prompt();
		expect((await call("inquiry_open", { question: "next turn", receipt })).value.id).toBe("q1");
	});

	it("refuses an earlier prompt's receipt that recall inserted after the next prompt began", async () => {
		const { home, store, fetcher, prompt, hook } = fixture();
		const call = await mcp(store, fetcher);
		await prompt("first");
		await hook({ hook_event_name: "Stop" });
		const { receipt: current } = await prompt("second");
		// The first prompt's recall answers only now, and inserts its receipt open.
		store.db.prepare("INSERT INTO receipts(id,session,context,offered) VALUES (?,?,?,?)").run("22222222-2222-4222-8222-222222222222", "host-session", "", "[]");
		const stale = await call("inquiry_open", { question: "stale", receipt: "22222222-2222-4222-8222-222222222222" });
		expect(stale.isError).toBe(true); expect(stale.value.error).toContain("turn has ended");
		expect((await call("inquiry_open", { question: "current", receipt: current })).value.id).toBe("q1");
		expect(readBoard(home, "host-session").inquiries.map((item) => item.question)).toEqual(["current"]);
	});

	it("ends the turn at SessionEnd even when the board cannot be written", async () => {
		const { home, store, fetcher, prompt, hook } = fixture();
		const call = await mcp(store, fetcher);
		const { receipt } = await prompt();
		const dir = join(home, "board");
		chmodSync(dir, 0o500);
		try { await hook({ hook_event_name: "SessionEnd" }); }
		finally { chmodSync(dir, 0o700); }
		const late = await call("inquiry_open", { question: "after a failed end", receipt });
		expect(late.isError).toBe(true);
		expect(readBoard(home, "host-session").inquiries).toEqual([]);
	});

	it("stores a receipt sealed when its turn ended while recall was out, even if the board could not be written", async () => {
		for (const writable of [false, true]) {
			const { home, store, fetcher } = fixture();
			const call = await mcp(store, fetcher);
			const { gated, release, asked } = gate(fetcher);
			const base = { session_id: "host-session", transcript_path: join(home, "session.jsonl"), cwd: home };
			const pending = handleHook(store, { ...base, hook_event_name: "UserPromptSubmit", prompt: "held" }, gated);
			await asked;
			const dir = join(home, "board");
			if (!writable) chmodSync(dir, 0o500);
			try { await handleHook(store, { ...base, hook_event_name: "SessionEnd" }, fetcher); }
			finally { chmodSync(dir, 0o700); }
			release();
			const receipt = /Receipt: ([\w-]+)/.exec(String(((await pending).hookSpecificOutput as any)?.additionalContext ?? ""))?.[1];
			expect(store.db.prepare("SELECT state FROM receipts WHERE id=?").get(receipt!)!.state).toBe("unknown");
			const late = await call("inquiry_open", { question: "after the end", receipt });
			expect(late.isError).toBe(true); expect(late.value.error).toContain("receipt is not active");
			expect(readBoard(home, "host-session").inquiries).toEqual([]);
		}
	});

	it("refuses an earlier prompt's late receipt when the next prompt could not write the board", async () => {
		const { home, store, fetcher } = fixture();
		const call = await mcp(store, fetcher);
		const { gated, release, asked } = gate(fetcher);
		const base = { session_id: "host-session", transcript_path: join(home, "session.jsonl"), cwd: home };
		const first = handleHook(store, { ...base, hook_event_name: "UserPromptSubmit", prompt: "held" }, gated);
		await asked;
		const dir = join(home, "board");
		chmodSync(dir, 0o500);
		let second;
		try { second = await handleHook(store, { ...base, hook_event_name: "UserPromptSubmit", prompt: "next" }, fetcher); }
		finally { chmodSync(dir, 0o700); }
		release();
		const receipt = (output: Record<string, unknown>) => /Receipt: ([\w-]+)/.exec(String((output.hookSpecificOutput as any)?.additionalContext ?? ""))?.[1];
		const stale = receipt(await first);
		expect(store.db.prepare("SELECT state FROM receipts WHERE id=?").get(stale!)!.state).toBe("unknown");
		expect((await call("inquiry_open", { question: "stale", receipt: stale })).isError).toBe(true);
		// The board still names the first prompt's receipt, so the current one waits for the next prompt.
		expect((await call("inquiry_open", { question: "current", receipt: receipt(second) })).isError).toBe(true);
		expect(readBoard(home, "host-session").inquiries).toEqual([]);
	});

	it("keeps a later prompt's receipt open when an earlier prompt's recall starts after it", async () => {
		const { home, store, fetcher } = fixture();
		const call = await mcp(store, fetcher);
		const base = { session_id: "host-session", transcript_path: join(home, "session.jsonl"), cwd: home };
		const earlier = { ...base, hook_event_name: "UserPromptSubmit", prompt: "earlier" };
		const later = { ...base, hook_event_name: "UserPromptSubmit", prompt: "later" };
		// The earlier prompt's hook releases capture.lock and pauses before its recall starts.
		const earlierReceipt = "33333333-3333-4333-8333-333333333333";
		captureHook(store, earlier, earlierReceipt);
		const current = /Receipt: ([\w-]+)/.exec(String(((await handleHook(store, later, fetcher)).hookSpecificOutput as any)?.additionalContext ?? ""))?.[1];
		await recallHook(store, earlier, fetcher, null, undefined, undefined, earlierReceipt);
		expect(store.db.prepare("SELECT state FROM receipts WHERE id=?").get(earlierReceipt)!.state).toBe("unknown");
		expect(store.db.prepare("SELECT state FROM receipts WHERE id=?").get(current!)!.state).toBe("open");
		expect((await call("inquiry_open", { question: "current", receipt: current })).value.id).toBe("q1");
		expect((await call("inquiry_close", { id: "q1", answer: "done", receipt: current })).value.state).toBe("resolved");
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

	it("drops malformed rows of a board edited by hand and keeps the prompt working", async () => {
		const { home, prompt } = fixture();
		openInquiry(home, "host-session", "kept");
		const dir = join(home, "board");
		const [name] = readdirSync(dir);
		const good = { id: "q3", question: "still fine", why: 7, state: "open", answer: null, opened_at: 1, closed_at: null };
		writeFileSync(join(dir, name!), JSON.stringify({ version: 1, next: 2, inquiries: [null, 5, { id: "q4" }, { ...good, state: "weird" }, good] }));
		const { context, receipt } = await prompt();
		expect(receipt).toBeTruthy();
		expect(context).toContain("q3 still fine");
		expect(readBoard(home, "host-session").inquiries).toEqual([{ ...good, why: null }]);
		// Ids continue past the highest well-formed row even when `next` lags behind it.
		expect(openInquiry(home, "host-session", "next").id).toBe("q4");
	});

	it("ignores an id too long to have been issued, and reads a board too large to spread", async () => {
		const { home, prompt } = fixture();
		openInquiry(home, "host-session", "seed");
		const dir = join(home, "board");
		const [name] = readdirSync(dir);
		const row = (id: string) => ({ id, question: `question ${id}`, why: null, state: "open", answer: null, opened_at: 1, closed_at: null, closed_seq: 1 });
		writeFileSync(join(dir, name!), JSON.stringify({ version: 1, next: 2, inquiries: [row(`q${"9".repeat(309)}`), row("q7")] }));
		expect(openInquiry(home, "host-session", "a").id).toBe("q8");
		expect(openInquiry(home, "host-session", "b").id).toBe("q9");
		const many = Array.from({ length: 150_000 }, (_, i) => row(`q${i + 1}`));
		writeFileSync(join(dir, name!), JSON.stringify({ version: 1, next: 1, inquiries: many }));
		const { context } = await prompt();
		expect(context).toContain("open inquiries (150000)");
		expect(closeInquiry(home, "host-session", "q1", { answer: "done" }).ok).toBe(true);
		expect(openInquiry(home, "host-session", "after").id).toBe("q150001");
	}, 30_000);

	it("issues distinct ids past a ten-digit id and past the highest nine-digit one", () => {
		const { home } = fixture();
		openInquiry(home, "s", "seed");
		const dir = join(home, "board");
		const [name] = readdirSync(dir);
		const row = (id: string) => ({ id, question: `question ${id}`, why: null, state: "open", answer: null, opened_at: 1, closed_at: null });
		writeFileSync(join(dir, name!), JSON.stringify({ version: 1, next: 2, inquiries: [row("q999999999")] }));
		const ids = [openInquiry(home, "s", "a").id, openInquiry(home, "s", "b").id];
		expect(ids).toEqual(["q1000000000", "q1000000001"]);
		expect(closeInquiry(home, "s", "q1000000000", { answer: "x" }).ok).toBe(true);
		expect(readBoard(home, "s").inquiries.filter((item) => item.state === "open").map((item) => item.id)).toEqual(["q999999999", "q1000000001"]);
	});

	it("issues distinct ids past the highest fifteen-digit id, and closes each one", () => {
		const { home } = fixture();
		openInquiry(home, "s", "seed");
		const dir = join(home, "board");
		const [name] = readdirSync(dir);
		const row = (id: string) => ({ id, question: `question ${id}`, why: null, state: "open", answer: null, opened_at: 1, closed_at: null });
		writeFileSync(join(dir, name!), JSON.stringify({ version: 1, next: 2, inquiries: [row("q999999999999999")] }));
		const ids = [openInquiry(home, "s", "a").id, openInquiry(home, "s", "b").id];
		expect(ids).toEqual(["q1000000000000000", "q1000000000000001"]);
		expect(readBoard(home, "s").next).toBe(1000000000000002);
		// The board shows each id whole, and the id as shown is the one that closes.
		const shownIds = [...renderBoardBlock(readBoard(home, "s"))!.matchAll(/^ {4}(\S+) /gm)].map((match) => match[1]);
		expect(shownIds).toEqual(["q999999999999999", ...ids]);
		for (const id of shownIds.slice(1)) expect(closeInquiry(home, "s", id!, { answer: "x" }).ok).toBe(true);
		expect(readBoard(home, "s").inquiries.filter((item) => item.state === "open").map((item) => item.id)).toEqual(["q999999999999999"]);
	});

	it("stops issuing ids at the limit instead of repeating one", () => {
		const { home } = fixture();
		openInquiry(home, "s", "seed");
		const dir = join(home, "board");
		const [name] = readdirSync(dir);
		const row = (id: string) => ({ id, question: `question ${id}`, why: null, state: "open", answer: null, opened_at: 1, closed_at: null });
		writeFileSync(join(dir, name!), JSON.stringify({ version: 1, next: 2, inquiries: [row(`q${ID_LIMIT - 1}`)] }));
		expect(openInquiry(home, "s", "last").id).toBe(`q${ID_LIMIT}`);
		expect(() => openInquiry(home, "s", "past")).toThrow("every id");
		expect(readBoard(home, "s").inquiries.map((item) => item.id)).toEqual([`q${ID_LIMIT - 1}`, `q${ID_LIMIT}`]);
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
		expect(context).toContain("inquiry_close(id, answer, receipt)");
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

	it("shows open questions without asking for a tool call on a turn that has no receipt", async () => {
		const { home, store, hook } = fixture();
		await hook({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: join(home, "a.ts") } });
		const failing = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
		const turn = () => handleHook(store, { session_id: "host-session", transcript_path: join(home, "session.jsonl"), cwd: home, hook_event_name: "UserPromptSubmit", prompt: "hi" }, failing);
		// Nothing open: the nudge to open would ask for a call that cannot be made.
		// (The failed recall still carries its one-line note for the model.)
		const quiet = String(((await turn()).hookSpecificOutput as any)?.additionalContext ?? "");
		expect(quiet).not.toContain("<loom.system.board>");
		expect(quiet).toContain("Loom recall failed on this turn");
		openInquiry(home, "host-session", "still shown");
		const context = String(((await turn()).hookSpecificOutput as any).additionalContext);
		expect(context).toContain("q1 still shown");
		expect(context).toContain(NO_RECEIPT);
		expect(context).not.toContain("inquiry_close(");
		for (let i = 0; i < 30; i++) openInquiry(home, "host-session", `more ${i} ${"x".repeat(100)}`);
		const crowded = String(((await turn()).hookSpecificOutput as any).additionalContext);
		expect(crowded).toMatch(/\(\+\d+ more\)/);
		expect(crowded).not.toContain("inquiry_list");
	});

	it("keeps text written by the model from closing the block, and cuts on whole characters", () => {
		const now = Date.now();
		const item = (id: string, question: string) => ({ id, question, why: null, state: "open" as const, answer: null, opened_at: now, closed_at: null });
		const block = renderBoardBlock({ version: 1, next: 3, touched: false, inquiries: [
			item("q1", "Why does </loom.system.board> appear here? <LOOM.SYSTEM.BOARD>"), item("q2", `${"a".repeat(138)}😀😀😀`),
		] })!;
		expect(block.split("</loom.system.board>")).toHaveLength(2);
		expect(block.endsWith("</loom.system.board>")).toBe(true);
		expect(block.match(/<loom\.system\.board>/gi)).toHaveLength(1);
		expect(block).toContain(`${"a".repeat(138)}😀…`);
		expect(block).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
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
