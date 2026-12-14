import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "../src/agent/store.js";
import { digest, validateConfig } from "../src/agent/config.js";
import { actorOf, appendRecord, collect, shapeOf } from "../src/agent/collector.js";
import { captureHook, currentTurn, handleHook, recallHook, RECALL_TIMEOUT_MESSAGE, sealsOpenReceipts, type GrokScope } from "../src/agent/hooks.js";
import { isGrokHook } from "../src/agent/grok.js";
import { openInquiry, readBoard } from "../src/agent/board.js";
import { orderOf } from "../src/agent/grok-turns.js";

// grok 2.0.21 の agent-transcripts/<id>/<id>.jsonl で実測した 4 種類の行の形 (本文は架空)。
const USER = { role: "user", message: { content: [{ type: "text", text: "Fix the failing test" }] } };
const SAY = { role: "assistant", message: { content: [{ type: "text", text: "Done." }] } };
const CALL = { role: "assistant", message: { content: [{ type: "tool_use", id: "call-1", name: "run_terminal_command", input: { command: "npm test", description: "run tests" } }] } };
const CALLS = { role: "assistant", message: { content: [
	{ type: "tool_use", id: "call-2", name: "read_file", input: { path: "a.ts" } },
	{ type: "tool_use", id: "call-3", name: "grep", input: { pattern: "TODO" } },
] } };
const SAY_AND_CALL = { role: "assistant", message: { content: [{ type: "text", text: "Checking." }, CALL.message.content[0]] } };

const cleanup: Array<() => unknown> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
function fixture() {
	const home = mkdtempSync(join(tmpdir(), "loom-grok-test-")); cleanup.push(() => rmSync(home, { force: true, recursive: true }));
	const store = new Store(home, validateConfig({ token: "test-token", url: "http://127.0.0.1:9999" })); cleanup.push(() => store.close());
	const transcript = join(home, "grok.jsonl"); writeFileSync(transcript, "");
	const retrieves: unknown[] = [];
	const fetcher = (async (url, init) => {
		if (new URL(String(url)).pathname === "/retrieve") retrieves.push(JSON.parse(init!.body as string));
		return Response.json({ candidate_lines: ['<knowledge id="1">A past decision</knowledge>'], candidates: [{ ref: "kn:1", label: "A past decision" }] });
	}) as typeof fetch;
	// Grok の標準入力: camelCase に Claude の snake_case の別名が並ぶ。SessionStart と UserPromptSubmit には transcript_path が無い。
	// 時刻は実物と同じナノ秒の形で、指定が無ければイベントを送るたびに 1 秒進める (同じ時刻のプロンプトは
	// 遅れて届いたものとして、今のターンより古い PreToolUse は前のターンのものとして扱う)。
	let clock = Date.parse("2026-12-14T08:00:00Z");
	const grok = (event: string, extra: Record<string, unknown> = {}) => ({
		timestamp: `${new Date((clock += 1000)).toISOString().slice(0, 19)}.273122450+00:00`,
		hookEventName: event.replace(/[A-Z]/g, (c, i) => (i ? "_" : "") + c.toLowerCase()), hook_event_name: event,
		sessionId: "grok-session", session_id: "grok-session", cwd: home, workspaceRoot: home, permissionMode: "default",
		permission_mode: "default", ...extra,
	});
	const withTranscript = (event: string, extra: Record<string, unknown> = {}) => grok(event, { transcriptPath: transcript, transcript_path: transcript, ...extra });
	// Grok のツール呼び出し: PreToolUse (持ち主のターンを覚える) の後に PostToolUse(Failure)。
	const tool = async (id: string, extra: Record<string, unknown> = {}, event = "PostToolUse", fetch_: typeof fetch = fetcher) => {
		await handleHook(store, withTranscript("PreToolUse", { tool_use_id: id, ...extra }), fetch_);
		return handleHook(store, withTranscript(event, { tool_use_id: id, tool_response: "ok", ...extra }), fetch_);
	};
	const receipts = () => store.db.prepare("SELECT state FROM receipts ORDER BY rowid").all().map((row) => row.state);
	return { store, transcript, fetcher, retrieves, grok, withTranscript, tool, receipts };
}
/** switch_graph の後を再現する: ターン台帳を置くホームと、グラフ A・B。cli と同じ scope を渡す。 */
function graphs() {
	const f = fixture();
	const { store: a } = fixture();
	const { store: b } = fixture();
	const scope: GrokScope = { home: f.store, stores: [f.store, a, b] };
	const on = (store: Store, input: Record<string, unknown>, fetch_: typeof fetch = f.fetcher) => handleHook(store, input, fetch_, undefined, scope);
	const tool = async (store: Store, id: string, fetch_: typeof fetch = f.fetcher) => {
		await on(store, f.withTranscript("PreToolUse", { tool_use_id: id }), fetch_);
		return on(store, f.withTranscript("PostToolUse", { tool_use_id: id, tool_response: "ok" }), fetch_);
	};
	const states = (store: Store) => store.db.prepare("SELECT state FROM receipts ORDER BY rowid").all().map((row) => row.state);
	return { ...f, home: f.store, a, b, scope, on, tool, states };
}
const receiptOf = (text: string | undefined) => text?.match(/Receipt: ([\w-]+)/)?.[1];
const card = (text: string) => (async () => Response.json({ candidate_lines: [`<knowledge id="9">${text}</knowledge>`], candidates: [{ ref: "kn:9", label: text }] })) as typeof fetch;
const context = (output: Record<string, unknown>) => (output.hookSpecificOutput as { additionalContext?: string } | undefined)?.additionalContext;

describe("Grok transcripts", () => {
	it("reads the top-level role of Grok's transcript lines", () => {
		expect([USER, SAY, CALL, CALLS, SAY_AND_CALL].map(actorOf)).toEqual(["user", "assistant", "assistant", "assistant", "assistant"]);
		expect(shapeOf(USER).type).toBe("message");
		expect(shapeOf(SAY_AND_CALL).type).toBe("message");
		expect(shapeOf(CALL)).toEqual({ type: "tool_call", metadata: { id: "call-1", toolName: "run_terminal_command", input: { command: "npm test", description: "run tests" } } });
		expect(shapeOf(CALLS)).toEqual({ type: "tool_call", metadata: { id: "call-2", toolName: "read_file", input: { path: "a.ts" }, calls: [
			{ id: "call-2", toolName: "read_file", input: { path: "a.ts" } }, { id: "call-3", toolName: "grep", input: { pattern: "TODO" } },
		] } });
	});
	it("bounds the calls metadata of a many-call line so every queued part fits a batch", () => {
		const home = mkdtempSync(join(tmpdir(), "loom-grok-calls-")); cleanup.push(() => rmSync(home, { force: true, recursive: true }));
		const store = new Store(home, validateConfig({ token: "t", url: "http://127.0.0.1:9999", batchBytes: 16_384 })); cleanup.push(() => store.close());
		const line = { role: "assistant", message: { content: Array.from({ length: 80 }, (_, i) => ({ type: "tool_use", id: `c${i}`, name: "run_terminal_command", input: { command: "x".repeat(200) } })) } };
		const source = store.source("s", join(home, "t.jsonl"));
		store.transaction(() => appendRecord(store, source, JSON.stringify(line), 0));
		const rows = store.db.prepare("SELECT bytes FROM outbox").all().map((row) => Number(row.bytes));
		expect(Math.max(...rows)).toBeLessThan(16_384);
		expect(store.batch().length).toBeGreaterThan(0);
		const metadata = JSON.parse(store.batch()[0]!.body).metadata;
		expect(metadata.calls.length).toBeGreaterThan(0);
		expect(metadata.calls.length + metadata.callsOmitted).toBe(80);
	});
	it("does not take a top-level role from records that name their own type", () => {
		expect(actorOf({ type: "summary", role: "user", message: { content: "x" } })).toBe("system");
		expect(actorOf({ role: "user" })).toBe("system");
	});
	it("collects a Grok transcript as conversation, not capture records", () => {
		const { store, transcript } = fixture();
		writeFileSync(transcript, [USER, CALLS, SAY].map((line) => JSON.stringify(line)).join("\n") + "\n");
		const source = store.source("grok-session", transcript);
		expect(collect(store, source.id)).toBe(3);
		const episodes = store.batch().map((row) => JSON.parse(row.body));
		expect(episodes.map((ep) => [ep.actor_type, ep.type])).toEqual([["user", "message"], ["assistant", "tool_call"], ["assistant", "message"]]);
	});
});

describe("Grok hooks", () => {
	it("tells Grok's payload from Claude's", () => {
		const { grok } = fixture();
		expect(isGrokHook(grok("Stop"))).toBe(true);
		expect(isGrokHook({ hook_event_name: "Stop", session_id: "s" })).toBe(false);
	});
	it("holds the prompt's recall and hands it over once a tool has actually run", async () => {
		const { store, fetcher, retrieves, grok, withTranscript, transcript } = fixture();
		expect(await handleHook(store, grok("SessionStart", { source: "new" }), fetcher)).toEqual({});
		// transcript_path の無いイベントでは観測記録を作らない (プロンプトはトランスクリプトから読む)。
		const submitted = await handleHook(store, grok("UserPromptSubmit", { prompt: "What did we decide?", promptId: "p1" }), fetcher);
		expect(retrieves).toHaveLength(1);
		expect(store.batch()).toHaveLength(0);
		expect(store.sources()).toHaveLength(0);
		writeFileSync(transcript, [USER, CALL].map((line) => JSON.stringify(line)).join("\n") + "\n");
		// PreToolUse の additionalContext は承認の拒否や deny で捨てられ得るので、ここでは渡さず消さない。
		expect(context(await handleHook(store, withTranscript("PreToolUse", { tool_name: "run_terminal_command", tool_use_id: "call-1" }), fetcher))).toBeUndefined();
		expect(context(await handleHook(store, withTranscript("PreToolUse", { tool_name: "run_terminal_command", tool_use_id: "call-0" }), fetcher))).toBeUndefined();
		const ran = await handleHook(store, withTranscript("PostToolUse", { tool_name: "run_terminal_command", tool_use_id: "call-1", tool_response: "ok" }), fetcher);
		expect(ran.hookSpecificOutput).toMatchObject({ hookEventName: "PostToolUse" });
		expect(context(ran)).toContain("kn:1");
		expect(context(ran)).toBe(context(submitted));
		const receipt = context(ran)!.match(/Receipt: ([\w-]+)/)![1];
		expect(store.db.prepare("SELECT state FROM receipts WHERE id=?").get(receipt!)!.state).toBe("open");
		// 渡すのは 1 回だけ。
		expect(context(await handleHook(store, withTranscript("PostToolUse", { tool_use_id: "call-2", tool_response: "ok" }), fetcher))).toBeUndefined();
	});
	it("does not let a late /retrieve answer for an older prompt replace the newer prompt's card", async () => {
		const { store, grok, tool, receipts } = fixture();
		let release!: () => void;
		const gate = new Promise<void>((done) => { release = done; });
		const card = (text: string) => Response.json({ candidate_lines: [`<knowledge id="9">${text}</knowledge>`], candidates: [{ ref: "kn:9", label: text }] });
		const slow = (async () => { await gate; return card("OLD answer"); }) as typeof fetch;
		const fast = (async () => card("NEW answer")) as typeof fetch;
		const older = handleHook(store, grok("UserPromptSubmit", { prompt: "first", promptId: "p1", timestamp: "2026-12-14T00:00:01Z" }), slow);
		await handleHook(store, grok("UserPromptSubmit", { prompt: "second", promptId: "p2", timestamp: "2026-12-14T00:00:02Z" }), fast);
		release(); await older;
		// 捨てた応答では receipt を開かない。
		expect(receipts()).toEqual(["open"]);
		const delivered = context(await tool("c", {}, "PostToolUse", fast));
		expect(delivered).toContain("NEW answer");
		expect(delivered).not.toContain("OLD answer");
	});
	it("ignores an older prompt whose hook only runs after the newer prompt's card is held", async () => {
		const { store, grok, tool, receipts, retrieves, fetcher } = fixture();
		await handleHook(store, grok("UserPromptSubmit", { prompt: "newer", promptId: "p2", timestamp: "2026-12-14T00:00:02Z" }), fetcher);
		// 古いプロンプトのフックが遅れて走っても、想起も receipt の封印も新しい預かりの上書きもしない。
		await handleHook(store, grok("UserPromptSubmit", { prompt: "older", promptId: "p1", timestamp: "2026-12-14T00:00:01Z" }), fetcher);
		expect(retrieves).toHaveLength(1);
		expect(receipts()).toEqual(["open"]);
		expect(context(await tool("c"))).toContain("kn:1");
	});
	it("gives a tool completion only the card of the turn that owned the tool call", async () => {
		const { store, grok, withTranscript, tool } = fixture();
		const card = (text: string) => (async () => Response.json({ candidate_lines: [`<knowledge id="9">${text}</knowledge>`], candidates: [{ ref: "kn:9", label: text }] })) as typeof fetch;
		await handleHook(store, grok("UserPromptSubmit", { prompt: "a", promptId: "p1", timestamp: "2026-12-14T00:00:01Z" }), card("TURN A"));
		await handleHook(store, withTranscript("PreToolUse", { tool_use_id: "a-call" }), card("x"));
		await handleHook(store, grok("UserPromptSubmit", { prompt: "b", promptId: "p2", timestamp: "2026-12-14T00:00:02Z" }), card("TURN B"));
		// 前のターンのツールの結果が新しい取得の後に届いても、新しいターンの想起は渡さない。
		expect(context(await handleHook(store, withTranscript("PostToolUse", { tool_use_id: "a-call", tool_response: "ok" }), card("x")))).toBeUndefined();
		expect(context(await tool("b-call", {}, "PostToolUse", card("x")))).toContain("TURN B");
	});
	it("drops an interrupted turn's card at the next prompt even when that prompt is blank", async () => {
		const { store, fetcher, grok, tool } = fixture();
		await handleHook(store, grok("UserPromptSubmit", { prompt: "interrupted" }), fetcher);
		await handleHook(store, grok("UserPromptSubmit", { prompt: "   " }), fetcher);
		expect(context(await tool("c"))).toBeUndefined();
	});
	it("closes and empties only the turn a StopCancelled names, even after the next prompt", async () => {
		const { store, fetcher, grok, withTranscript, tool, receipts } = fixture();
		await handleHook(store, grok("UserPromptSubmit", { prompt: "first", promptId: "p1", timestamp: "2026-12-14T00:00:01Z" }), fetcher);
		await handleHook(store, grok("UserPromptSubmit", { prompt: "second", promptId: "p2", timestamp: "2026-12-14T00:00:02Z" }), fetcher);
		// 中断の報告は次のプロンプトの後に届くことがある。名指されたターン (p1) だけを閉じる。
		await handleHook(store, withTranscript("StopCancelled", { promptId: "p1", reason: "user_interrupt" }), fetcher);
		expect(receipts()).toEqual(["unknown", "open"]);
		expect(context(await tool("c"))).toContain("kn:1");
		await handleHook(store, grok("UserPromptSubmit", { prompt: "third", promptId: "p3", timestamp: "2026-12-14T00:00:03Z" }), fetcher);
		await handleHook(store, withTranscript("StopCancelled", { promptId: "p3", reason: "user_interrupt" }), fetcher);
		expect(receipts().at(-1)).toBe("aborted");
		expect(context(await tool("d"))).toBeUndefined();
	});
	it("does not hand a failed turn's card on", async () => {
		const { store, fetcher, grok, withTranscript, tool, receipts } = fixture();
		await handleHook(store, grok("UserPromptSubmit", { prompt: "q", promptId: "p1" }), fetcher);
		await handleHook(store, withTranscript("StopFailure", { promptId: "p1", error: "server_error" }), fetcher);
		expect(receipts()).toEqual(["unknown"]);
		expect(context(await tool("c"))).toBeUndefined();
	});
	it("registers StopCancelled and StopFailure in the default hooks", () => {
		const hooks = JSON.parse(readFileSync(resolve("plugins/loom-memory/hooks/hooks.json"), "utf8")).hooks;
		expect(Object.keys(hooks)).toEqual(expect.arrayContaining(["StopCancelled", "StopFailure"]));
		expect(hooks.StopCancelled).toEqual(hooks.Stop);
	});
	it("neither drops the card nor closes the receipt at a Grok Stop, which a peer hook or a continuation may follow", async () => {
		const { store, fetcher, grok, withTranscript, tool, receipts } = fixture();
		await handleHook(store, grok("UserPromptSubmit", { prompt: "q", promptId: "p1", timestamp: "2026-12-14T00:00:01Z" }), fetcher);
		await handleHook(store, withTranscript("Stop", { promptId: "p1", stop_hook_active: false, reason: "end_turn" }), fetcher);
		expect(receipts()).toEqual(["open"]);
		await handleHook(store, withTranscript("Stop", { promptId: "p1", stop_hook_active: true, reason: "end_turn" }), fetcher);
		expect(receipts()).toEqual(["open"]);
		expect(context(await tool("c"))).toContain("kn:1");
		// 報告済みの使用は、次のプロンプトで閉じるときに ready として残る。
		store.db.prepare("UPDATE receipts SET picked=?").run(JSON.stringify(["kn:1"]));
		await handleHook(store, grok("UserPromptSubmit", { prompt: "next", promptId: "p2", timestamp: "2026-12-14T00:00:02Z" }), fetcher);
		expect(receipts()).toEqual(["ready", "open"]);
	});
	it("does not let a same-session subagent prompt close the parent's open receipt", async () => {
		const { store, fetcher, retrieves, grok, tool } = fixture();
		await handleHook(store, grok("UserPromptSubmit", { prompt: "parent task" }), fetcher);
		const child = grok("UserPromptSubmit", { prompt: "child task", subagentType: "explore" });
		// Grok のプロンプトは cli では封印しない (captureHook がターン台帳で新しいターンと決めたときだけ閉じる)。
		expect(sealsOpenReceipts(child)).toBe(false);
		expect(sealsOpenReceipts(grok("UserPromptSubmit", { prompt: "next" }))).toBe(false);
		expect(sealsOpenReceipts({ hook_event_name: "UserPromptSubmit", session_id: "s", prompt: "claude" })).toBe(true);
		await handleHook(store, child, fetcher);
		expect(retrieves).toHaveLength(1);
		expect(store.db.prepare("SELECT state FROM receipts").all()).toEqual([{ state: "open" }]);
		// サブエージェントのツールは親の預かりを取らない。
		expect(context(await tool("s1", { subagentType: "explore" }))).toBeUndefined();
		expect(context(await tool("p1"))).toContain("kn:1");
	});
	it("keeps the tool result Grok leaves out of the transcript, without its camelCase copies", async () => {
		const { store, fetcher, withTranscript, transcript } = fixture();
		writeFileSync(transcript, JSON.stringify(CALL) + "\n");
		await handleHook(store, withTranscript("PostToolUse", {
			tool_name: "run_terminal_command", toolName: "run_terminal_command", tool_use_id: "call-1", toolUseId: "call-1",
			tool_input: { command: "npm test" }, toolInput: { command: "npm test" },
			tool_response: { exit_code: 1, output: "1 failed" }, toolResult: { exit_code: 1, output: "1 failed" },
		}), fetcher);
		const episodes = store.batch().map((row) => JSON.parse(row.body));
		expect(episodes.map((ep) => [ep.actor_type, ep.type])).toEqual([["assistant", "tool_call"], ["tool", "tool_result"]]);
		expect(episodes[1].metadata).toMatchObject({ toolUseId: "call-1", toolName: "run_terminal_command", isError: true, capture_origin: "hook" });
		const raw = JSON.parse(episodes[1].content);
		expect(raw).toMatchObject({ type: "hook_observation", tool_response: { exit_code: 1 } });
		expect(raw).not.toHaveProperty("toolResult");
		expect(raw).not.toHaveProperty("toolInput");
		// 次の PostToolUse ではトランスクリプトの既読行を読み直さない。
		appendFileSync(transcript, JSON.stringify(SAY) + "\n");
		await handleHook(store, withTranscript("PostToolUse", { tool_use_id: "call-4", tool_response: "ok" }), fetcher);
		expect(store.batch()).toHaveLength(4);
		await handleHook(store, withTranscript("PostToolUseFailure", { tool_name: "mcp_tool", tool_use_id: "call-5", error_details: "denied" }), fetcher);
		expect(JSON.parse(store.batch().at(-1)!.body)).toMatchObject({ actor_type: "tool", type: "tool_result", metadata: { toolUseId: "call-5", isError: true } });
	});
	it("stores one result row when two hook registrations submit the same tool event", async () => {
		const { store, fetcher, withTranscript, transcript } = fixture();
		writeFileSync(transcript, JSON.stringify(CALL) + "\n");
		const event = withTranscript("PostToolUse", { tool_use_id: "call-1", tool_response: "ok" });
		await handleHook(store, event, fetcher);
		await handleHook(store, { ...event }, fetcher);
		await handleHook(store, withTranscript("PostToolUseFailure", { tool_use_id: "call-1", error_details: "x", errorDetails: "x" }), fetcher);
		await handleHook(store, withTranscript("PostToolUseFailure", { tool_use_id: "call-1", error_details: "x", errorDetails: "x" }), fetcher);
		const rows = store.batch().map((row) => JSON.parse(row.body));
		expect(rows.map((ep) => [ep.actor_type, ep.type])).toEqual([["assistant", "tool_call"], ["tool", "tool_result"], ["tool", "tool_result"]]);
		const failure = JSON.parse(rows[2].content);
		expect(failure).toMatchObject({ error_details: "x" });
		expect(failure).not.toHaveProperty("errorDetails");
	});
	it("stores one result row when the transcript file appears between two deliveries", async () => {
		const { store, fetcher, withTranscript, transcript } = fixture();
		rmSync(transcript);
		const event = withTranscript("PostToolUse", { tool_use_id: "call-1", tool_response: "ok" });
		await handleHook(store, event, fetcher);
		writeFileSync(transcript, "");
		await handleHook(store, { ...event }, fetcher);
		expect(store.batch().map((row) => JSON.parse(row.body)).map((ep) => [ep.actor_type, ep.type, ep.metadata.toolUseId]))
			.toEqual([["tool", "tool_result", "call-1"]]);
	});
	it("keeps the tool result when an unread transcript row is malformed", async () => {
		const { store, fetcher, withTranscript, transcript } = fixture();
		writeFileSync(transcript, "{not json\n");
		const output = await handleHook(store, withTranscript("PostToolUse", { tool_use_id: "call-9", tool_response: "ok" }), fetcher);
		expect(output.systemMessage).toContain("Loom capture is waiting for recovery");
		expect(store.batch().map((row) => JSON.parse(row.body))).toMatchObject([{ actor_type: "tool", type: "tool_result", metadata: { toolUseId: "call-9" } }]);
	});
	it("hands a timed-out recall's note and its one-line systemMessage to the first tool that runs", async () => {
		const { store, grok, tool } = fixture();
		const timeout = (async () => { throw new DOMException("timeout", "TimeoutError"); }) as typeof fetch;
		const submitted = await handleHook(store, grok("UserPromptSubmit", { prompt: "slow" }), timeout);
		expect(submitted.systemMessage).toBe(RECALL_TIMEOUT_MESSAGE);
		const ran = await tool("c", {}, "PostToolUse", timeout);
		expect(context(ran)).toContain("Loom recall failed on this turn (timeout)");
		expect(ran.systemMessage).toBe(RECALL_TIMEOUT_MESSAGE);
	});
	it("keeps other recall failures from the person when recall_errors is off", async () => {
		const { store, grok, tool } = fixture();
		const down = (async () => new Response("SECRET_BODY", { status: 503 })) as typeof fetch;
		await handleHook(store, grok("UserPromptSubmit", { prompt: "q" }), down);
		const ran = await tool("c", {}, "PostToolUseFailure", down);
		expect(context(ran)).toContain("(HTTP 503)");
		expect(ran.systemMessage).toBeUndefined();
		expect(JSON.stringify(ran)).not.toContain("SECRET_BODY");
	});
	it("follows the turn's card and receipt across a graph switch", async () => {
		const { home, a, b, on, tool, fetcher, grok, withTranscript, states } = graphs();
		await on(a, grok("UserPromptSubmit", { prompt: "q", promptId: "p1" }));
		// switch_graph の後、ツールイベントはグラフ B が選ばれるが、想起はグラフ A で取得したもの。
		expect(context(await tool(b, "switch"))).toContain("kn:1");
		// SessionEnd は全グラフに適用し、A に残る報告済みの receipt も ready にする。
		a.db.prepare("UPDATE receipts SET picked=?").run(JSON.stringify(["kn:1"]));
		await on(b, withTranscript("SessionEnd", { reason: "exit" }), fetcher);
		expect(states(a)).toEqual(["ready"]);
		expect(home.get("grokTurns:grok-session", null)).toBeNull();
	});
	it("leaves Claude's hooks as they were: nothing is held for a later tool call", async () => {
		const { store, fetcher, transcript } = fixture();
		const claude = { session_id: "claude-session", transcript_path: transcript, hook_event_name: "UserPromptSubmit", prompt: "q" };
		expect(context(await handleHook(store, claude, fetcher))).toContain("kn:1");
		expect(await handleHook(store, { ...claude, hook_event_name: "PreToolUse" }, fetcher)).toEqual({});
		expect(await handleHook(store, { ...claude, hook_event_name: "PostToolUse" }, fetcher)).toEqual({});
		expect(store.db.prepare("SELECT count(*) AS n FROM settings WHERE key LIKE 'grokRecall:%'").get()!.n).toBe(0);
	});
});

// 7c1af89 で見つかった穴の回帰テスト。どれも 7c1af89 では失敗する。
describe("Grok turns that arrive late, replayed or across graphs", () => {
	it("1. ignores a late prompt with the same timestamp or none, and a replayed prompt", async () => {
		const { store, grok, tool, receipts } = fixture();
		const at = "2026-12-14T07:19:30.273122450+00:00";
		const retrieves: string[] = [];
		const card = (text: string) => (async () => { retrieves.push(text); return Response.json({ candidate_lines: [`<knowledge id="9">${text}</knowledge>`], candidates: [{ ref: "kn:9", label: text }] }); }) as typeof fetch;
		await handleHook(store, grok("UserPromptSubmit", { prompt: "newer", promptId: "p2", timestamp: at }), card("NEWER"));
		await handleHook(store, grok("UserPromptSubmit", { prompt: "same time", promptId: "p1", timestamp: at }), card("LATE"));
		await handleHook(store, grok("UserPromptSubmit", { prompt: "no time", promptId: "p0", timestamp: undefined }), card("LATE"));
		await handleHook(store, grok("UserPromptSubmit", { prompt: "garbled", promptId: "p-1", timestamp: "yesterday" }), card("LATE"));
		// 同じ promptId の再送は自分の receipt を閉じず、取得もしない。
		await handleHook(store, grok("UserPromptSubmit", { prompt: "newer", promptId: "p2", timestamp: at }), card("REPLAY"));
		expect(retrieves).toEqual(["NEWER"]);
		expect(receipts()).toEqual(["open"]);
		const delivered = context(await tool("c"));
		expect(delivered).toContain("NEWER");
		expect(delivered).not.toMatch(/LATE|REPLAY/);
		// ナノ秒の差でも新しいプロンプトは新しいターンになる。
		await handleHook(store, grok("UserPromptSubmit", { prompt: "next", promptId: "p3", timestamp: "2026-12-14T07:19:30.273122451+00:00" }), card("NEXT"));
		expect(receipts()).toEqual(["unknown", "open"]);
	});
	it("2. judges a prompt's age against the session's turn on every graph", async () => {
		const { a, b, on, grok, states } = graphs();
		await on(a, grok("UserPromptSubmit", { prompt: "newer", promptId: "p2", timestamp: "2026-12-14T00:00:02Z" }));
		// グラフを切り替えた後に、前のグラフの今のターンより古いプロンプトが届いた。
		await on(b, grok("UserPromptSubmit", { prompt: "older", promptId: "p1", timestamp: "2026-12-14T00:00:01Z" }));
		expect(states(a)).toEqual(["open"]);
		expect(states(b)).toEqual([]);
	});
	it("3. does not hand over a previous graph's card once its turn has passed", async () => {
		const { a, b, on, grok, tool, states } = graphs();
		await on(a, grok("UserPromptSubmit", { prompt: "first", promptId: "p1" }), card("FIRST"));
		await on(b, grok("UserPromptSubmit", { prompt: "second", promptId: "p2" }), card("SECOND"));
		expect(states(a)).toEqual(["unknown"]);
		// 前のグラフでツールが走っても、渡すのは今のターンの想起で、その receipt は開いている。
		const delivered = context(await tool(a, "c"));
		expect(delivered).toContain("SECOND");
		const receipt = receiptOf(delivered)!;
		expect(b.db.prepare("SELECT state FROM receipts WHERE id=?").get(receipt)!.state).toBe("open");
	});
	it("4. records a tool's owner inside the capture step, and never reassigns a replayed call", async () => {
		const { store, grok, withTranscript, tool } = fixture();
		await handleHook(store, grok("UserPromptSubmit", { prompt: "a", promptId: "p1" }), card("TURN A"));
		// cli はロックの中で captureHook を、ロックを放してから recallHook を呼ぶ。その間に次のプロンプトが入る。
		const pre = withTranscript("PreToolUse", { tool_use_id: "a-call" });
		const captured = captureHook(store, pre);
		await handleHook(store, grok("UserPromptSubmit", { prompt: "b", promptId: "p2" }), card("TURN B"));
		await recallHook(store, pre, card("x"), undefined, captured);
		expect(context(await handleHook(store, withTranscript("PostToolUse", { tool_use_id: "a-call", tool_response: "ok" }), card("x")))).toBeUndefined();
		// 前のターンの呼び出しの PreToolUse が再送されても、持ち主は変わらない。
		await handleHook(store, withTranscript("PreToolUse", { tool_use_id: "old-call" }), card("x"));
		await handleHook(store, grok("UserPromptSubmit", { prompt: "c", promptId: "p3" }), card("TURN C"));
		expect(context(await tool("old-call"))).toBeUndefined();
		expect(context(await tool("c-call"))).toContain("TURN C");
	});
	it("5. ignores a StopCancelled or StopFailure that names no prompt", async () => {
		const { a, b, on, grok, withTranscript, tool, states } = graphs();
		await on(a, grok("UserPromptSubmit", { prompt: "first", promptId: "p1" }), card("FIRST"));
		await on(b, grok("UserPromptSubmit", { prompt: "second", promptId: "p2" }), card("SECOND"));
		await on(b, withTranscript("StopCancelled", { reason: "user_interrupt" }));
		await on(a, withTranscript("StopFailure", { error: "server_error" }));
		expect(states(a)).toEqual(["unknown"]);
		expect(states(b)).toEqual(["open"]);
		expect(context(await tool(b, "c"))).toContain("SECOND");
	});
	it("6. keeps a reported pick ready when its turn is cancelled", async () => {
		const { store, fetcher, grok, withTranscript, receipts } = fixture();
		await handleHook(store, grok("UserPromptSubmit", { prompt: "q", promptId: "p1" }), fetcher);
		store.db.prepare("UPDATE receipts SET picked=?").run(JSON.stringify(["kn:1"]));
		await handleHook(store, withTranscript("StopCancelled", { promptId: "p1", reason: "user_interrupt" }), fetcher);
		expect(receipts()).toEqual(["ready"]);
	});
	it("7. opens no receipt for a retrieve that finishes after its turn was cancelled or passed on another graph", async () => {
		const { home, a, b, on, grok, withTranscript, tool, states } = graphs();
		let release!: () => void;
		const gate = new Promise<void>((done) => { release = done; });
		const slow = (async () => { await gate; return card("SLOW")(""); }) as typeof fetch;
		const cancelled = on(a, grok("UserPromptSubmit", { prompt: "q", promptId: "p1" }), slow);
		await on(a, withTranscript("StopCancelled", { promptId: "p1", reason: "user_interrupt" }));
		release(); await cancelled;
		expect(states(a)).toEqual([]);
		expect(context(await tool(a, "c"))).toBeUndefined();

		let release2!: () => void;
		const gate2 = new Promise<void>((done) => { release2 = done; });
		const slow2 = (async () => { await gate2; return card("OLDER")(""); }) as typeof fetch;
		const older = on(a, grok("UserPromptSubmit", { prompt: "older", promptId: "p2" }), slow2);
		await on(b, grok("UserPromptSubmit", { prompt: "newer", promptId: "p3" }), card("NEWER"));
		release2(); await older;
		expect(states(a)).toEqual([]);
		expect(states(b)).toEqual(["open"]);
		expect(states(home)).toEqual([]);
		expect(context(await tool(a, "d"))).toContain("NEWER");
	});
	it("8. stores one result row when a tool event is replayed across a graph switch and transcript creation", async () => {
		const { a, b, on, withTranscript, transcript } = graphs();
		rmSync(transcript);
		const event = withTranscript("PostToolUse", { tool_use_id: "call-1", tool_response: "ok" });
		await on(a, event);
		writeFileSync(transcript, "");
		await on(b, { ...event });
		expect([...a.batch(), ...b.batch()]).toHaveLength(1);
	});
	it("9. bounds the first call spread onto a many-call row, so the queue head always fits a batch", () => {
		const home = mkdtempSync(join(tmpdir(), "loom-grok-calls-")); cleanup.push(() => rmSync(home, { force: true, recursive: true }));
		const store = new Store(home, validateConfig({ token: "t", url: "http://127.0.0.1:9999", batchBytes: 16_384 })); cleanup.push(() => store.close());
		const line = { role: "assistant", message: { content: Array.from({ length: 4 }, (_, i) => ({
			type: "tool_use", id: i ? `c${i}` : "x".repeat(20_000), name: i ? "grep" : "n".repeat(20_000), input: { path: "a.ts" } })) } };
		const source = store.source("s", join(home, "t.jsonl"));
		store.transaction(() => appendRecord(store, source, JSON.stringify(line), 0));
		const rows = store.db.prepare("SELECT bytes FROM outbox").all().map((row) => Number(row.bytes));
		expect(Math.max(...rows)).toBeLessThan(16_384);
		expect(store.batch().length).toBeGreaterThan(0);
		// 一つの呼び出しは、同じ id の tool_use 行と同じように切られる。普通の行はそのまま。
		expect(shapeOf(CALLS).metadata).not.toHaveProperty("metadataClipped");
	});
});

// 2c70145 で見つかった穴の回帰テスト。どれも 2c70145 では失敗する。
describe("Grok turns: legacy state, unstamped turns, tool owners, receipts and result rows", () => {
	const gate = () => { let open!: () => void; const wait = new Promise<void>((done) => { open = done; }); return { open, wait }; };
	it("1. moves a session's per-graph state into the home ledger, so an older prompt on another graph seals nothing", async () => {
		const { home, a, b, on, grok, tool, states } = graphs();
		// 以前の版がグラフ A に残した状態と、開いた receipt。
		a.db.prepare("INSERT INTO receipts(id,session,context,offered) VALUES (?,?,?,?)").run("legacy-receipt", "grok-session", "q", "[]");
		a.set("grokRecall:grok-session", { current: { turn: "p2", promptAt: Date.parse("2026-12-14T07:00:02Z") }, receipts: { p2: "legacy-receipt" },
			pending: { turn: "p2", at: Date.now(), context: "LEGACY CARD Receipt: legacy-receipt" } });
		await on(b, grok("UserPromptSubmit", { prompt: "older", promptId: "p1", timestamp: "2026-12-14T07:00:01Z" }), card("OLDER"));
		expect(states(a)).toEqual(["open"]);
		expect(states(b)).toEqual([]);
		expect(context(await tool(b, "c"))).toContain("LEGACY CARD");
		expect(a.get("grokRecall:grok-session", null)).toBeNull();
		expect(home.get("grokTurns:grok-session", null)).not.toBeNull();
	});
	it("2a. keeps an unstamped current turn against an older stamped prompt", async () => {
		const { store, grok, withTranscript, receipts } = fixture();
		await handleHook(store, grok("UserPromptSubmit", { prompt: "now", promptId: "p1", timestamp: undefined }), card("FIRST"));
		await handleHook(store, grok("UserPromptSubmit", { prompt: "ancient", promptId: "p0", timestamp: "1970-01-01T00:00:00Z" }), card("ANCIENT"));
		expect(receipts()).toEqual(["open"]);
		await handleHook(store, withTranscript("PreToolUse", { tool_use_id: "c", timestamp: undefined }), card("x"));
		const delivered = context(await handleHook(store, withTranscript("PostToolUse", { tool_use_id: "c", tool_response: "ok", timestamp: undefined }), card("x")));
		expect(delivered).toContain("FIRST");
		expect(delivered).not.toContain("ANCIENT");
	});
	it("2b. lets only the delivery that started a turn retrieve, not a replay on another graph that runs first", async () => {
		// 同じプロンプトの再送 (グラフ B) が、元の配信より先に取得しない。
		const g = graphs();
		const fetched: string[] = [];
		const counted = (text: string) => (async () => { fetched.push(text); return card(text)(""); }) as typeof fetch;
		const original = g.grok("UserPromptSubmit", { prompt: "q", promptId: "p9", timestamp: undefined });
		const captured = captureHook(g.a, original, undefined, g.scope);
		await handleHook(g.b, { ...original }, counted("REPLAY"), undefined, g.scope);
		await recallHook(g.a, original, counted("ORIGINAL"), undefined, captured, undefined, undefined, g.scope);
		expect(fetched).toEqual(["ORIGINAL"]);
		expect(g.states(g.b)).toEqual([]);
		expect(g.states(g.a)).toEqual(["open"]);
	});
	const ownerFixture = () => {
		const f = fixture();
		const post = (id: string) => handleHook(f.store, f.withTranscript("PostToolUse", { tool_use_id: id, tool_response: "ok" }), card("x"));
		return { ...f, post };
	};
	it("3a. does not bind a tool call made before any turn to the next turn", async () => {
		const { store, grok, withTranscript, post, tool } = ownerFixture();
		const early = withTranscript("PreToolUse", { tool_use_id: "early" });
		await handleHook(store, early, card("x"));
		await handleHook(store, grok("UserPromptSubmit", { prompt: "a", promptId: "p1" }), card("TURN A"));
		await handleHook(store, { ...early }, card("x"));
		expect(context(await post("early"))).toBeUndefined();
		expect(context(await tool("fresh"))).toContain("TURN A");
	});
	it("3b. does not bind a call made after its turn ended to the next turn when it is replayed", async () => {
		const { store, grok, withTranscript, post, tool } = ownerFixture();
		await handleHook(store, grok("UserPromptSubmit", { prompt: "a", promptId: "p1" }), card("TURN A"));
		await handleHook(store, withTranscript("StopCancelled", { promptId: "p1", reason: "user_interrupt" }), card("x"));
		const ended = withTranscript("PreToolUse", { tool_use_id: "ended" });
		await handleHook(store, ended, card("x"));
		await handleHook(store, grok("UserPromptSubmit", { prompt: "b", promptId: "p2" }), card("TURN B"));
		await handleHook(store, { ...ended }, card("x"));
		expect(context(await post("ended"))).toBeUndefined();
		expect(context(await tool("fresh"))).toContain("TURN B");
	});
	it("3c. keeps an old call's owner after 1030 later calls, so its replay does not take the newer card", async () => {
		const { store, grok, withTranscript, post, tool } = ownerFixture();
		await handleHook(store, grok("UserPromptSubmit", { prompt: "a", promptId: "p1" }), card("TURN A"));
		const old = withTranscript("PreToolUse", { tool_use_id: "old" });
		captureHook(store, old);
		for (let i = 0; i < 1030; i++) captureHook(store, withTranscript("PreToolUse", { tool_use_id: `n${i}` }));
		await handleHook(store, grok("UserPromptSubmit", { prompt: "c", promptId: "p3" }), card("TURN C"));
		captureHook(store, { ...old });
		expect(context(await post("old"))).toBeUndefined();
		expect(context(await tool("fresh"))).toContain("TURN C");
	}, 30_000);
	it("4. opens the receipt before its card can be handed over, and leaves no open receipt for a turn cancelled meanwhile", async () => {
		const { a, b, on, grok, withTranscript, tool, states } = graphs();
		const original = a.transaction.bind(a);
		let inject: (() => void) | undefined;
		let after: (() => void) | undefined;
		a.transaction = (<T>(fn: () => T): T => {
			const receiptInsert = String(fn).includes("INSERT INTO receipts");
			if (receiptInsert && inject) { const run = inject; inject = undefined; run(); }
			const result = original(fn);
			if (receiptInsert && after) { const run = after; after = undefined; run(); }
			return result;
		}) as typeof a.transaction;
		// receipt の行を書く直前にツールが走っても、まだ想起は渡さない。
		const slow = gate();
		const asked = on(a, grok("UserPromptSubmit", { prompt: "q", promptId: "p1" }), (async () => { await slow.wait; return card("FIRST")(""); }) as typeof fetch);
		await on(a, withTranscript("PreToolUse", { tool_use_id: "x" }));
		let early: Promise<Record<string, unknown>> | undefined;
		inject = () => { early = on(b, withTranscript("PostToolUse", { tool_use_id: "x", tool_response: "ok" })); };
		slow.open(); await asked;
		expect(context((await early)!)).toBeUndefined();
		const delivered = context(await tool(a, "y"));
		expect(delivered).toContain("FIRST");
		expect(a.db.prepare("SELECT state FROM receipts WHERE id=?").get(receiptOf(delivered)!)!.state).toBe("open");
		// 行を書いた直後に中断が入ったターンの receipt は開いたまま残らない。
		const slow2 = gate();
		const cancelled = on(a, grok("UserPromptSubmit", { prompt: "r", promptId: "p2" }), (async () => { await slow2.wait; return card("SECOND")(""); }) as typeof fetch);
		after = () => { void on(b, withTranscript("StopCancelled", { promptId: "p2", reason: "user_interrupt" })); };
		slow2.open(); await cancelled;
		expect(states(a)).not.toContain("open");
		expect(context(await tool(a, "z"))).toBeUndefined();
	});
	it("5. keeps one row per tool result across graphs, after 256 later results and after a lost record of it", async () => {
		const { home, a, b, withTranscript, scope } = graphs();
		const result = (id: string) => withTranscript("PostToolUse", { tool_use_id: id, tool_response: "ok" });
		const first = result("first");
		captureHook(a, first, undefined, scope);
		for (let i = 0; i < 257; i++) captureHook(a, result(`later-${i}`), undefined, scope);
		captureHook(b, { ...first }, undefined, scope);
		const keys = (store: Store) => store.db.prepare("SELECT id FROM outbox").all().map((row) => String(row.id));
		const all = [...keys(a), ...keys(b)];
		expect(new Set(all).size).toBe(all.length);
		expect(all).toHaveLength(258);
		// 書き込みの後、記録が残る前に止まったときも、送信待ちの行で見分ける。
		const lost = result("lost");
		captureHook(a, lost, undefined, scope);
		home.db.prepare("DELETE FROM settings WHERE key LIKE 'grok%'").run();
		captureHook(b, { ...lost }, undefined, scope);
		const after = [...keys(a), ...keys(b)];
		expect(new Set(after).size).toBe(after.length);
		expect(after).toHaveLength(259);
	});
	it("6. caps the record type, so a queued part always fits a batch", () => {
		const home = mkdtempSync(join(tmpdir(), "loom-grok-type-")); cleanup.push(() => rmSync(home, { force: true, recursive: true }));
		const store = new Store(home, validateConfig({ token: "t", url: "http://127.0.0.1:9999", batchBytes: 16_384 })); cleanup.push(() => store.close());
		const source = store.source("s", join(home, "t.jsonl"));
		store.transaction(() => appendRecord(store, source, JSON.stringify({ type: "t".repeat(17_000), text: "x" }), 0));
		const rows = store.db.prepare("SELECT bytes FROM outbox").all().map((row) => Number(row.bytes));
		expect(Math.max(...rows)).toBeLessThan(16_384);
		expect(store.batch().length).toBeGreaterThan(0);
	});
});

// bac5fd5 で見つかった穴の回帰テスト。どれも bac5fd5 では失敗する。ミリ秒より下の時刻を使う。
describe("Grok turns: sub-millisecond legacy order, evicted owners and crash-window result rows", () => {
	// 7c1af89 がグラフ A に残した状態: promptAt はミリ秒まで (元の時刻はナノ秒まであった)。
	const ORIGINAL = "2026-12-14T07:00:02.123456789+00:00";
	const legacy = (a: Store, promptAt: number | undefined) => {
		a.db.prepare("INSERT INTO receipts(id,session,context,offered) VALUES (?,?,?,?)").run("legacy-receipt", "grok-session", "q", "[]");
		a.set("grokRecall:grok-session", { current: { turn: "p2", ...(promptAt === undefined ? {} : { promptAt }) }, receipts: { p2: "legacy-receipt" },
			pending: { turn: "p2", at: Date.now(), context: "LEGACY CARD Receipt: legacy-receipt" } });
	};
	for (const [name, timestamp] of [["the same timestamp", ORIGINAL], ["a timestamp older by nanoseconds inside that millisecond", "2026-12-14T07:00:02.123000001+00:00"]]) {
		it(`1. does not let a prompt with ${name} as a migrated turn seal it or take its card`, async () => {
			const { a, b, on, grok, tool, states } = graphs();
			legacy(a, Date.parse(ORIGINAL));
			await on(b, grok("UserPromptSubmit", { prompt: "late", promptId: "p1", timestamp }), card("LATE"));
			expect(states(a)).toEqual(["open"]);
			expect(states(b)).toEqual([]);
			const delivered = context(await tool(b, "c"));
			expect(delivered).toContain("LEGACY CARD");
			expect(delivered).not.toContain("LATE");
		});
	}
	it("1. does not give a migrated turn's card to a tool call stamped before its prompt", async () => {
		const { a, on, withTranscript, tool } = graphs();
		legacy(a, Date.parse(ORIGINAL));
		// 移したターンはミリ秒までしか分からないので、前のミリ秒の呼び出しは前のターンのもの。
		const early = { tool_use_id: "early", timestamp: "2026-12-14T07:00:02.122999999+00:00" };
		await on(a, withTranscript("PreToolUse", early));
		expect(context(await on(a, withTranscript("PostToolUse", { ...early, tool_response: "ok" })))).toBeUndefined();
		expect(context(await tool(a, "fresh"))).toContain("LEGACY CARD");
	});
	for (const [name, promptAt] of [["at the epoch", 0], ["without a time", undefined]] as const) {
		it(`1. lets a real newer prompt replace a migrated turn ${name}, even when stamped before the hook runs`, async () => {
			const { a, b, on, grok, withTranscript, states } = graphs();
			legacy(a, promptAt);
			const newer = new Date(Date.now() - 1000).toISOString().replace("Z", "456789+00:00");
			await on(b, grok("UserPromptSubmit", { prompt: "newer", promptId: "p3", timestamp: newer }), card("NEWER"));
			expect(states(a)).toEqual(["unknown"]);
			expect(states(b)).toEqual(["open"]);
			await on(b, withTranscript("PreToolUse", { tool_use_id: "c", timestamp: undefined }));
			const delivered = context(await on(b, withTranscript("PostToolUse", { tool_use_id: "c", tool_response: "ok", timestamp: undefined })));
			expect(delivered).toContain("NEWER");
		});
	}
	it("2. does not let an unstamped ownerless call take a newer card when replayed after 1030 later calls", async () => {
		const { store, grok, withTranscript, tool } = fixture();
		const orphan = withTranscript("PreToolUse", { tool_use_id: "orphan", timestamp: undefined });
		captureHook(store, orphan);
		for (let i = 0; i < 1030; i++) captureHook(store, withTranscript("PreToolUse", { tool_use_id: `n${i}` }));
		await handleHook(store, grok("UserPromptSubmit", { prompt: "a", promptId: "p1" }), card("TURN A"));
		captureHook(store, { ...orphan });
		expect(context(await handleHook(store, withTranscript("PostToolUse", { tool_use_id: "orphan", tool_response: "ok", timestamp: undefined }), card("x")))).toBeUndefined();
		expect(context(await tool("fresh"))).toContain("TURN A");
	}, 30_000);
	it("3. recognises a result the previous version stored, on the first replay after an upgrade", async () => {
		const { home, a, withTranscript, scope } = graphs();
		// 2c70145 はホームの grokRecall: の行に、記録済みの結果のキーを持っていた。その行は送信済み (送信待ちは空)。
		home.set("grokRecall:grok-session", { current: "p1", turns: { p1: { order: "001797145200.000000000", claimed: true } }, tools: {}, results: ["PostToolUse:call-1"] });
		captureHook(a, withTranscript("PostToolUse", { tool_use_id: "call-1", tool_response: "ok" }), undefined, scope);
		expect(a.db.prepare("SELECT count(*) AS n FROM outbox").get()!.n).toBe(0);
	});
	it("4. does not queue a result again when the writer stopped after its commit and only the first part was sent", () => {
		const { home, a, b, withTranscript, scope } = graphs();
		const event = withTranscript("PostToolUse", { tool_use_id: "big", tool_response: "r".repeat(220_000) });
		captureHook(a, event, undefined, scope);
		const queued = () => [a, b].flatMap((store) => store.db.prepare("SELECT id FROM outbox").all().map((row) => String(row.id)));
		const parts = queued().length;
		expect(parts).toBeGreaterThan(2);
		// 記録が残る前に止まった (ホームに何も無い) うえで、先頭のパートだけ送って消えた。
		home.db.prepare("DELETE FROM settings WHERE key LIKE 'grok%'").run();
		a.db.prepare("DELETE FROM outbox WHERE id LIKE '%:0'").run();
		captureHook(b, { ...event }, undefined, scope);
		const after = queued();
		expect(new Set(after).size).toBe(after.length);
		expect(after).toHaveLength(parts - 1);
	});
});

// 998c76f で見つかった、更新の前に残っていた状態の回帰テスト。どれも 998c76f では失敗する。
describe("Grok turns: state left by earlier versions", () => {
	it("1. treats 7c1af89's clock fallback for a prompt without promptId or time as no time, so an earlier timestamped prompt replaces it", async () => {
		const { a, b, on, grok, withTranscript, states } = graphs();
		// 7c1af89 は promptId も時刻も無いプロンプトのターンを [セッション, null, プロンプト] の digest にし、
		// promptAt にフックの時計を入れた。プロンプトは receipt の行に残る。
		const turn = digest(JSON.stringify(["grok-session", null, "unstamped prompt"]));
		a.db.prepare("INSERT INTO receipts(id,session,context,offered) VALUES (?,?,?,?)").run("legacy-receipt", "grok-session", "unstamped prompt", "[]");
		a.set("grokRecall:grok-session", { current: { turn, promptAt: Date.now() }, receipts: { [turn]: "legacy-receipt" },
			pending: { turn, at: Date.now(), context: "OLD CARD Receipt: legacy-receipt" } });
		const earlier = new Date(Date.now() - 1000).toISOString().replace("Z", "456789+00:00");
		await on(b, grok("UserPromptSubmit", { prompt: "newer", promptId: "p3", timestamp: earlier }), card("NEWER"));
		expect(states(a)).toEqual(["unknown"]);
		expect(states(b)).toEqual(["open"]);
		await on(b, withTranscript("PreToolUse", { tool_use_id: "c", timestamp: undefined }));
		const delivered = context(await on(b, withTranscript("PostToolUse", { tool_use_id: "c", tool_response: "ok", timestamp: undefined })));
		expect(delivered).toContain("NEWER");
		expect(delivered).not.toContain("OLD CARD");
	});
	// bac5fd5 の台帳は、ツール呼び出しの持ち主を台帳の中 (tools) に持っていた。
	const v2 = (store: Store) => store.set("grokTurns:grok-session", { v: 2, current: "p1",
		turns: { p1: { order: orderOf("2026-12-14T07:00:00Z"), claimed: true } },
		tools: { inflight: { turn: "p1" }, orphan: { turn: "" } },
		pending: { turn: "p1", at: Date.now(), context: "IN-FLIGHT CARD" } });
	it("2. keeps the card for an in-flight call whose owner is in a bac5fd5 ledger", async () => {
		const { store, withTranscript } = fixture();
		v2(store);
		expect(context(await handleHook(store, withTranscript("PostToolUse", { tool_use_id: "inflight", tool_response: "ok" }), card("x")))).toBe("IN-FLIGHT CARD");
	});
	it("2. does not let an ownerless call from a bac5fd5 ledger take a newer card when replayed unstamped", async () => {
		const { store, grok, withTranscript, tool } = fixture();
		v2(store);
		await handleHook(store, grok("UserPromptSubmit", { prompt: "b", promptId: "p2" }), card("TURN B"));
		await handleHook(store, withTranscript("PreToolUse", { tool_use_id: "orphan", timestamp: undefined }), card("x"));
		expect(context(await handleHook(store, withTranscript("PostToolUse", { tool_use_id: "orphan", tool_response: "ok", timestamp: undefined }), card("x")))).toBeUndefined();
		expect(context(await tool("fresh"))).toContain("TURN B");
	});
});

// 497fb44 で見つかった穴の回帰テスト。どれも 497fb44 では失敗する。
describe("Grok turns: 7c1af89 clock fallbacks whose saved prompt was redacted or cut", () => {
	// 7c1af89 と同じ形: ターンの id は元のプロンプトの digest、receipt の行は redactor().text(prompt).slice(0, 4000)、
	// sources にはこのセッションの Grok のトランスクリプト (ユーザーの発言は元の文のまま) がある。
	const legacyFallback = (a: Store, raw: string) => {
		const turn = digest(JSON.stringify(["grok-session", null, raw]));
		const saved = a.redactor().text(raw).slice(0, 4000);
		expect(saved).not.toBe(raw);
		const transcript = join(a.home, "legacy-grok.jsonl");
		writeFileSync(transcript, JSON.stringify({ role: "user", message: { content: [{ type: "text", text: raw }] } }) + "\n");
		a.source("grok-session", transcript);
		a.db.prepare("INSERT INTO receipts(id,session,context,offered) VALUES (?,?,?,?)").run("legacy-receipt", "grok-session", saved, "[]");
		a.set("grokRecall:grok-session", { current: { turn, promptAt: Date.now() }, receipts: { [turn]: "legacy-receipt" },
			pending: { turn, at: Date.now(), context: "OLD CARD Receipt: legacy-receipt" } });
	};
	const shapes: Array<[string, (a: Store) => string]> = [
		["a 4001-character prompt", () => "x".repeat(4001)],
		["a pasted token", () => "use Authorization: Bearer abcDEF0123456789ghiJKL0123456789xyz now"],
		["a refresh_token= value", () => "refresh_token=Abc123DEF456ghi789JKL0 in the log"],
	];
	for (const [name, prompt] of shapes) {
		it(`1. lets an earlier timestamped prompt replace a fallback turn saved with ${name}`, async () => {
			const { a, b, on, grok, withTranscript, states } = graphs();
			legacyFallback(a, prompt(a));
			const earlier = new Date(Date.now() - 1000).toISOString().replace("Z", "456789+00:00");
			await on(b, grok("UserPromptSubmit", { prompt: "newer", promptId: "p3", timestamp: earlier }), card("NEWER"));
			expect(states(a)).toEqual(["unknown"]);
			expect(states(b)).toEqual(["open"]);
			await on(b, withTranscript("PreToolUse", { tool_use_id: "c", timestamp: undefined }));
			const delivered = context(await on(b, withTranscript("PostToolUse", { tool_use_id: "c", tool_response: "ok", timestamp: undefined })));
			expect(delivered).toContain("NEWER");
			expect(delivered).not.toContain("OLD CARD");
		});
	}
	it("1. keeps the millisecond rule for a real timestamped turn whose saved prompt was cut", async () => {
		const { a, b, on, grok, tool, states } = graphs();
		const original = "2026-12-14T07:00:02.123456789+00:00";
		a.db.prepare("INSERT INTO receipts(id,session,context,offered) VALUES (?,?,?,?)").run("legacy-receipt", "grok-session", "y".repeat(4000), "[]");
		a.set("grokRecall:grok-session", { current: { turn: "p2", promptAt: Date.parse(original) }, receipts: { p2: "legacy-receipt" },
			pending: { turn: "p2", at: Date.now(), context: "LEGACY CARD Receipt: legacy-receipt" } });
		await on(b, grok("UserPromptSubmit", { prompt: "late", promptId: "p1", timestamp: original }), card("LATE"));
		expect(states(a)).toEqual(["open"]);
		expect(states(b)).toEqual([]);
		expect(context(await tool(b, "c"))).toContain("LEGACY CARD");
	});
});

// 077e206 で見つかった穴の回帰テスト。どれも 077e206 では失敗する。
describe("Grok turns: a 64-hex promptId whose saved prompt was redacted or cut", () => {
	const ORIGINAL = "2026-12-14T07:00:02.123456789+00:00";
	const HEX = "ab".repeat(32);
	const prompts: Array<[string, string]> = [
		["cut", "z".repeat(4001)],
		["redacted", "use Authorization: Bearer abcDEF0123456789ghiJKL0123456789xyz now"],
	];
	const timings: Array<[string, string]> = [
		["the same timestamp", ORIGINAL],
		["a timestamp one nanosecond earlier", "2026-12-14T07:00:02.123456788+00:00"],
		["a timestamp one second earlier", "2026-12-14T07:00:01.123456789+00:00"],
	];
	for (const withTranscript of [false, true]) {
		for (const [shape, raw] of prompts) {
			for (const [name, timestamp] of timings) {
				it(`1. keeps the millisecond rule for a hex promptId with a ${shape} prompt${withTranscript ? " and a transcript" : ""} against ${name}`, async () => {
					const { a, b, on, grok, tool, states } = graphs();
					const saved = a.redactor().text(raw).slice(0, 4000);
					expect(saved).not.toBe(raw);
					a.db.prepare("INSERT INTO receipts(id,session,context,offered) VALUES (?,?,?,?)").run("legacy-receipt", "grok-session", saved, "[]");
					a.set("grokRecall:grok-session", { current: { turn: HEX, promptAt: Date.parse(ORIGINAL) }, receipts: { [HEX]: "legacy-receipt" },
						pending: { turn: HEX, at: Date.now(), context: "LEGACY CARD Receipt: legacy-receipt" } });
					if (withTranscript) {
						const transcript = join(a.home, "legacy-grok.jsonl");
						writeFileSync(transcript, JSON.stringify({ role: "user", message: { content: [{ type: "text", text: raw }] } }) + "\n");
						a.source("grok-session", transcript);
					}
					await on(b, grok("UserPromptSubmit", { prompt: "late", promptId: "p1", timestamp }), card("LATE"));
					expect(states(a)).toEqual(["open"]);
					expect(states(b)).toEqual([]);
					const delivered = context(await tool(b, "c"));
					expect(delivered).toContain("LEGACY CARD");
					expect(delivered).not.toContain("LATE");
				});
			}
		}
	}
});

// main の今のターン (板のツールが書ける receipt) を Grok のターン台帳に合わせる。
describe("Grok turns and the working board's current turn", () => {
	it("moves the current turn only on a new Grok turn, keeps it across Grok's Stop, and ends it with the named StopCancelled", async () => {
		const { store, grok, withTranscript, tool } = fixture();
		await handleHook(store, grok("UserPromptSubmit", { prompt: "a", promptId: "p1", timestamp: "2026-12-14T07:00:02Z" }), card("TURN A"));
		const turn = currentTurn(store, "grok-session");
		expect(turn).toBeDefined();
		// 遅れて届いたプロンプトと Grok の Stop は今のターンを変えない。
		await handleHook(store, grok("UserPromptSubmit", { prompt: "late", promptId: "p0", timestamp: "2026-12-14T07:00:01Z" }), card("LATE"));
		await handleHook(store, withTranscript("Stop", { promptId: "p1", stop_hook_active: false }), card("x"));
		expect(currentTurn(store, "grok-session")).toBe(turn);
		// 預けた想起の receipt が今のターンの receipt。
		expect(context(await tool("c"))).toContain(`Receipt: ${turn}`);
		await handleHook(store, withTranscript("StopCancelled", { promptId: "p1", reason: "user_interrupt" }), card("x"));
		expect(currentTurn(store, "grok-session")).toBeUndefined();
	});
});

// 595a236 で見つかった穴の回帰テスト。どれも 595a236 では失敗する。
describe("Grok turns: failed fallback recall, same-millisecond tools, and the board", () => {
	it("1. treats a transcript-proven 7c1af89 fallback whose recall failed as no time", async () => {
		const { a, b, on, grok, withTranscript, states } = graphs();
		// 想起に失敗したターン: receipt は無く、預かりは失敗の 1 行だけ。プロンプトはトランスクリプトに残る。
		const raw = "x".repeat(4001);
		const turn = digest(JSON.stringify(["grok-session", null, raw]));
		const transcript = join(a.home, "legacy-grok.jsonl");
		writeFileSync(transcript, JSON.stringify({ role: "user", message: { content: [{ type: "text", text: raw }] } }) + "\n");
		a.source("grok-session", transcript);
		a.set("grokRecall:grok-session", { current: { turn, promptAt: Date.now() }, receipts: {},
			pending: { turn, at: Date.now(), context: "OLD FAILURE NOTE" } });
		const earlier = new Date(Date.now() - 1000).toISOString().replace("Z", "456789+00:00");
		await on(b, grok("UserPromptSubmit", { prompt: "newer", promptId: "p3", timestamp: earlier }), card("NEWER"));
		expect(states(b)).toEqual(["open"]);
		await on(b, withTranscript("PreToolUse", { tool_use_id: "c", timestamp: undefined }));
		const delivered = context(await on(b, withTranscript("PostToolUse", { tool_use_id: "c", tool_response: "ok", timestamp: undefined })));
		expect(delivered).toContain("NEWER");
		expect(delivered).not.toContain("OLD FAILURE NOTE");
	});
	it("2. gives a migrated turn's card to a later tool call in the same millisecond", async () => {
		const { a, on, withTranscript } = graphs();
		const original = "2026-12-14T07:00:02.123456789+00:00";
		a.db.prepare("INSERT INTO receipts(id,session,context,offered) VALUES (?,?,?,?)").run("legacy-receipt", "grok-session", "q", "[]");
		a.set("grokRecall:grok-session", { current: { turn: "p2", promptAt: Date.parse(original) }, receipts: { p2: "legacy-receipt" },
			pending: { turn: "p2", at: Date.now(), context: "LEGACY CARD Receipt: legacy-receipt" } });
		const later = { tool_use_id: "later", timestamp: "2026-12-14T07:00:02.123999000+00:00" };
		await on(a, withTranscript("PreToolUse", later));
		expect(context(await on(a, withTranscript("PostToolUse", { ...later, tool_response: "ok" })))).toContain("LEGACY CARD");
	});
	for (const [event, extra] of [["StopCancelled", { reason: "user_interrupt" }], ["StopFailure", { error: "server_error" }]] as const) {
		it(`3. closes the board when a named ${event} ends the turn`, async () => {
			const { store, fetcher, grok, withTranscript, tool } = fixture();
			await handleHook(store, grok("UserPromptSubmit", { prompt: "q", promptId: "p1" }), fetcher);
			expect(readBoard(store.home, "grok-session").turn).toBe("open");
			await handleHook(store, withTranscript(event, { promptId: "p1", ...extra }), fetcher);
			expect(readBoard(store.home, "grok-session").turn).toBe("ended");
			expect(context(await tool("c"))).toBeUndefined();
		});
	}
	it("4. hands the open questions to the first tool even when recall is disabled", async () => {
		const { store, fetcher, grok, tool, retrieves } = fixture();
		(store.config as { recall: boolean }).recall = false;
		openInquiry(store.home, "grok-session", "which module owns the cursor");
		await handleHook(store, grok("UserPromptSubmit", { prompt: "q", promptId: "p1" }), fetcher);
		expect(retrieves).toHaveLength(0);
		expect(context(await tool("c"))).toContain("which module owns the cursor");
	});
});

// 38d7056 で見つかった穴の回帰テスト。どれも 38d7056 では失敗する。
describe("Grok turns: the transcript that proves a 7c1af89 fallback", () => {
	// 想起に失敗した 7c1af89 のターン: receipt は無く、預かりは失敗の 1 行だけ。promptAt はフックの時計。
	const failedLegacy = (a: Store, raw: string, lines: string[]) => {
		const turn = digest(JSON.stringify(["grok-session", null, raw]));
		const transcript = join(a.home, "legacy-grok.jsonl");
		writeFileSync(transcript, lines.join("\n") + "\n");
		a.source("grok-session", transcript);
		a.set("grokRecall:grok-session", { current: { turn, promptAt: Date.now() }, receipts: {},
			pending: { turn, at: Date.now(), context: "OLD FAILURE NOTE" } });
	};
	const userLine = (text: string) => JSON.stringify({ role: "user", message: { content: [{ type: "text", text }] } });
	const replace = async (g: ReturnType<typeof graphs>) => {
		const earlier = new Date(Date.now() - 1000).toISOString().replace("Z", "456789+00:00");
		await g.on(g.b, g.grok("UserPromptSubmit", { prompt: "newer", promptId: "p3", timestamp: earlier }), card("NEWER"));
		await g.on(g.b, g.withTranscript("PreToolUse", { tool_use_id: "c", timestamp: undefined }));
		return context(await g.on(g.b, g.withTranscript("PostToolUse", { tool_use_id: "c", tool_response: "ok", timestamp: undefined })));
	};
	it("1. reads a transcript just over 32 MiB to the matching user message", async () => {
		const g = graphs();
		const raw = "the prompt that failed";
		const filler = JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text: "f".repeat(1_048_000) }] } });
		failedLegacy(g.a, raw, [...Array.from({ length: 33 }, () => filler), userLine(raw)]);
		expect(statSync(join(g.a.home, "legacy-grok.jsonl")).size).toBeGreaterThan(32 * 1_048_576);
		const delivered = await replace(g);
		expect(g.states(g.b)).toEqual(["open"]);
		expect(delivered).toContain("NEWER");
		expect(delivered).not.toContain("OLD FAILURE NOTE");
	});
	it("does not take an untyped row with only message.role user as the matching user message", async () => {
		// c1a9fae で見つかった穴の回帰テスト (c1a9fae では失敗する)。
		const g = graphs();
		const raw = "the prompt that failed";
		failedLegacy(g.a, raw, [JSON.stringify({ message: { role: "user", content: [{ type: "text", text: raw }] } })]);
		const delivered = await replace(g);
		expect(g.states(g.b)).toEqual([]);
		expect(delivered).toContain("OLD FAILURE NOTE");
		expect(delivered).not.toContain("NEWER");
	});
	it("2. does not take a typed summary row with role user as the matching user message", async () => {
		const g = graphs();
		const raw = "the prompt that failed";
		failedLegacy(g.a, raw, [JSON.stringify({ type: "summary", role: "user", message: { content: [{ type: "text", text: raw }] } })]);
		const delivered = await replace(g);
		expect(g.states(g.b)).toEqual([]);
		expect(delivered ?? "").not.toContain("NEWER");
	});
});
