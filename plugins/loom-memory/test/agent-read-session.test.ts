import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Store } from "../src/agent/store.js";
import { validateConfig } from "../src/agent/config.js";
import { createAgentServer } from "../src/agent/server.js";
import { handleHook } from "../src/agent/hooks.js";
import { SERVER_TOO_OLD } from "../src/agent/session.js";
import { renderTranscript, WITHHELD_SPEAKER, WITHHELD_TEXT } from "../src/agent/transcript.js";
import type { MemorySessionEpisode } from "../src/memory.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

type Reply = Response | ((body: any, signal: AbortSignal) => Response | Promise<Response>);
interface Request { path: string; body: any; headers: Headers }

const ep = (id: number, ts: string, actor_label: string | null, content: string, extra: Partial<MemorySessionEpisode> = {}): MemorySessionEpisode =>
	({ ref: `ep:${id}`, ts, actor_type: "participant", actor_label, content, truncated: false, ...extra });

async function fixture(routes: Record<string, Reply>, deadline?: number) {
	const home = mkdtempSync(join(tmpdir(), "loom-read-session-")); cleanup.push(() => rmSync(home, { force: true, recursive: true }));
	const store = new Store(home, validateConfig({ token: "test-token", url: "http://127.0.0.1:9999", graph: "acme/team" })); cleanup.push(() => store.close());
	const requests: Request[] = [];
	const fetcher = (async (url, init) => {
		const path = new URL(String(url)).pathname; const body = init?.body ? JSON.parse(init.body as string) : null;
		requests.push({ path, body, headers: new Headers(init?.headers) });
		const reply = routes[path];
		if (!reply) return Response.json({ error: "not_found" }, { status: 404 });
		return typeof reply === "function" ? reply(body, init!.signal!) : reply.clone();
	}) as typeof fetch;
	const [a, b] = InMemoryTransport.createLinkedPair();
	const server = createAgentServer(store, fetcher, undefined, undefined, { toolDeadlineMs: deadline }); const client = new Client({ name: "test", version: "1" });
	await server.connect(a); await client.connect(b); cleanup.push(() => client.close());
	const call = async (name: string, args: Record<string, unknown>) => {
		const result = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
		const text = result.content[0]!.text;
		return { isError: result.isError === true, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
	};
	/** A receipt as the prompt hook issues it, offering kn:1. */
	const receipt = async () => {
		const transcript = join(home, "session.jsonl"); writeFileSync(transcript, "");
		const response = await handleHook(store, { session_id: "s", transcript_path: transcript, hook_event_name: "UserPromptSubmit", prompt: "the meeting" }, fetcher);
		return ((response.hookSpecificOutput as any).additionalContext as string).match(/Receipt: ([\w-]+)/)![1]!;
	};
	const offered = (id: string) => JSON.parse((store.db.prepare("SELECT offered FROM receipts WHERE id=?").get(id) as { offered: string }).offered) as string[];
	return { requests, call, receipt, offered };
}

const page = (episodes: MemorySessionEpisode[], extra: Record<string, unknown> = {}) =>
	Response.json({ session_id: "meeting:m1", episodes, next_cursor: null, ...extra });

describe("transcript rendering", () => {
	it("merges consecutive lines of one speaker under a UTC date header and keeps the first ref citable", () => {
		const text = renderTranscript([
			ep(10, "2026-11-25T10:01:22.123Z", "Alice", "first\n sentence"),
			ep(11, "2026-11-25T10:01:30.000Z", "Alice", "second"),
			ep(12, "2026-11-25T10:01:40.000Z", "Kim", "reply", { actor_type: "user" }),
			ep(13, "2026-11-26T09:00:00.000Z", "Kim", "next day", { actor_type: "user" }),
		]);
		expect(text.split("\n")).toEqual([
			"## 2026-11-25 (UTC)",
			"[10:01:22 ep:10 +1] Alice [participant]: first sentence second",
			"[10:01:40 ep:12] Kim [user]: reply",
			"## 2026-11-26 (UTC)",
			"[09:00:00 ep:13] Kim [user]: next day",
		]);
	});
	it("handles a missing speaker label or role, and never merges or names withheld lines", () => {
		const text = renderTranscript([
			ep(1, "2026-11-25T10:00:00Z", null, "no label"),
			ep(2, "2026-11-25T10:00:01Z", null, "no role either", { actor_type: null }),
			ep(3, "2026-11-25T10:00:02Z", null, "", { withheld: true, actor_type: null }),
			ep(4, "2026-11-25T10:00:03Z", null, "", { withheld: true, actor_type: "importer" }),
			ep(5, "not a timestamp", "Bob", "odd ts"),
		]);
		expect(text.split("\n")).toEqual([
			"## 2026-11-25 (UTC)",
			"[10:00:00 ep:1] participant: no label",
			"[10:00:01 ep:2] unknown: no role either",
			`[10:00:02 ep:3] ${WITHHELD_SPEAKER}: ${WITHHELD_TEXT}`,
			`[10:00:03 ep:4] ${WITHHELD_SPEAKER}: ${WITHHELD_TEXT}`,
			"## unknown date (UTC)",
			"[--:--:-- ep:5] Bob [participant]: odd ts",
		]);
	});
});

describe("transcript speakers", () => {
	it("names unlabelled assistant lines after the session's agent, and nothing else", () => {
		const lines = [
			ep(1, "2026-12-12T15:56:00Z", "金潤洙", "向けてくれ", { actor_type: "user" }),
			ep(2, "2026-12-12T15:57:00Z", null, "切り替えました", { actor_type: "assistant" }),
			ep(3, "2026-12-12T15:58:00Z", "Genjo-Bmax", "直しました", { actor_type: "assistant" }),
			ep(4, "2026-12-12T15:59:00Z", null, "誰か", { actor_type: "participant" }),
			ep(5, "2026-12-12T16:00:00Z", null, "", { withheld: true, actor_type: "assistant" }),
		];
		expect(renderTranscript(lines, { agentName: " Loom\nBmax " }).split("\n")).toEqual([
			"## 2026-12-12 (UTC)",
			"[15:56:00 ep:1] 金潤洙 [user]: 向けてくれ",
			"[15:57:00 ep:2] Loom Bmax [assistant]: 切り替えました",
			"[15:58:00 ep:3] Genjo-Bmax [assistant]: 直しました",
			"[15:59:00 ep:4] participant: 誰か",
			`[16:00:00 ep:5] ${WITHHELD_SPEAKER}: ${WITHHELD_TEXT}`,
		]);
		// Without an agent name (older servers) the line keeps its bare role.
		expect(renderTranscript([lines[1]!], { agentName: null })).toBe("## 2026-12-12 (UTC)\n[15:57:00 ep:2] assistant: 切り替えました");
		expect(renderTranscript([lines[1]!], { agentName: "  " })).toBe("## 2026-12-12 (UTC)\n[15:57:00 ep:2] assistant: 切り替えました");
	});
});

describe("transcript speakers from unexpected values", () => {
	it("ignores an agent name that is not a string, and prints other label values as text as before", () => {
		const assistant = ep(1, "2026-12-12T10:00:00Z", null, "hello", { actor_type: "assistant" });
		const numeric = ep(2, "2026-12-12T10:00:01Z", 42 as unknown as string, "numbered", { actor_type: "participant" });
		for (const agentName of [42, true, { name: "x" }, ["x"]] as unknown[]) {
			expect(renderTranscript([assistant, numeric], { agentName: agentName as string })).toBe(
				"## 2026-12-12 (UTC)\n[10:00:00 ep:1] assistant: hello\n[10:00:01 ep:2] 42 [participant]: numbered");
		}
	});
	it("never calls into a label that is not a string or number, and prints an unlabelled role as main did", () => {
		const hostile = { toString: 0, valueOf: () => { throw new Error("called"); } } as unknown as string;
		const text = renderTranscript([
			ep(1, "2026-12-12T10:00:00Z", hostile, "", { withheld: true }),
			ep(2, "2026-12-12T10:00:01Z", hostile, "readable"),
			ep(3, "2026-12-12T10:00:02Z", null, "odd role", { actor_type: false as unknown as string }),
		]);
		expect(text.split("\n")).toEqual([
			"## 2026-12-12 (UTC)",
			`[10:00:00 ep:1] ${WITHHELD_SPEAKER}: ${WITHHELD_TEXT}`,
			"[10:00:01 ep:2] participant: readable",
			"[10:00:02 ep:3] false: odd role",
		]);
	});
	it("treats falsy labels as no label, as main did", () => {
		expect(renderTranscript([
			ep(1, "2026-12-12T10:00:00Z", 0 as unknown as string, "zero"),
			ep(2, "2026-12-12T10:00:01Z", false as unknown as string, "false"),
		])).toBe("## 2026-12-12 (UTC)\n[10:00:00 ep:1 +1] participant: zero false");
	});
	it("merges unlabelled lines that print the same speaker, as main did", () => {
		expect(renderTranscript([
			ep(1, "2026-12-12T10:00:00Z", null, "one", { actor_type: null }),
			ep(2, "2026-12-12T10:00:01Z", null, "two", { actor_type: "unknown" }),
		])).toBe("## 2026-12-12 (UTC)\n[10:00:00 ep:1 +1] unknown: one two");
	});
	it("prints an empty role as it always did", () => {
		expect(renderTranscript([ep(1, "2026-12-12T10:00:00Z", null, "x", { actor_type: "" })])).toBe("## 2026-12-12 (UTC)\n[10:00:00 ep:1] : x");
	});
	it("merges a turn whose labels are null and empty, as it always did", () => {
		expect(renderTranscript([
			ep(1, "2026-12-12T10:00:00Z", null, "one", { actor_type: "assistant" }),
			ep(2, "2026-12-12T10:00:01Z", "", "two", { actor_type: "assistant" }),
		])).toBe("## 2026-12-12 (UTC)\n[10:00:00 ep:1 +1] assistant: one two");
	});
	it("merges labelled lines only when their label and role are the same, not when they merely print alike", () => {
		const text = renderTranscript([
			ep(1, "2026-12-12T10:00:00Z", "Ann [VIP]", "one"),
			ep(2, "2026-12-12T10:00:01Z", "Ann (VIP)", "two"),
			ep(3, "2026-12-12T10:00:02Z", "Ann (VIP)", "three"),
			ep(4, "2026-12-12T10:00:03Z", " Ann (VIP) ", "four"),
			ep(5, "2026-12-12T10:00:04Z", "Kim: x", "five"),
			ep(6, "2026-12-12T10:00:05Z", "Kim： x", "six"),
		]);
		expect(text.split("\n")).toEqual([
			"## 2026-12-12 (UTC)",
			"[10:00:00 ep:1] Ann (VIP) [participant]: one",
			"[10:00:01 ep:2 +2] Ann (VIP) [participant]: two three four",
			"[10:00:04 ep:5] Kim： x [participant]: five",
			"[10:00:05 ep:6] Kim： x [participant]: six",
		]);
	});
	it("drops zero-width characters and prints every colon of a labelled speaker as a look-alike", () => {
		const text = renderTranscript([
			ep(1, "2026-12-12T10:00:00Z", "Kim:\u200b home\u2060\ufeff", "one"),
			ep(2, "2026-12-12T10:00:01Z", null, "two", { actor_type: "a:b" }),
		]);
		expect(text.split("\n")).toEqual(["## 2026-12-12 (UTC)", "[10:00:00 ep:1] Kim： home [participant]: one", "[10:00:01 ep:2] a:b: two"]);
	});
	it("keeps joiners, so emoji sequences stay distinct speakers", () => {
		const text = renderTranscript([
			ep(1, "2026-12-12T10:00:00Z", "👩\u200d💻", "one"),
			ep(2, "2026-12-12T10:00:01Z", "👩💻", "two"),
		]);
		expect(text.split("\n")).toEqual(["## 2026-12-12 (UTC)", "[10:00:00 ep:1] 👩\u200d💻 [participant]: one", "[10:00:01 ep:2] 👩💻 [participant]: two"]);
	});
	it("trims a label as the card does", () => {
		expect(renderTranscript([ep(1, "2026-12-12T10:00:00Z", " Ann ", "hi")])).toBe("## 2026-12-12 (UTC)\n[10:00:00 ep:1] Ann [participant]: hi");
	});
	it("merges lines that print the same speaker, as main did", () => {
		const text = renderTranscript([
			ep(1, "2026-12-12T10:00:00Z", 7 as unknown as string, "one"),
			ep(2, "2026-12-12T10:00:01Z", "7", "two"),
			ep(3, "2026-12-12T10:00:02Z", "", "three"),
			ep(4, "2026-12-12T10:00:03Z", null, "four"),
			ep(5, "2026-12-12T10:00:04Z", 0 as unknown as string, "five"),
		]);
		expect(text.split("\n")).toEqual([
			"## 2026-12-12 (UTC)",
			"[10:00:00 ep:1 +1] 7 [participant]: one two",
			"[10:00:02 ep:3 +2] participant: three four five",
		]);
	});
	it("prints labels as they are, taking out only line breaks and controls, and keeps them from faking the role or the separator", () => {
		const text = renderTranscript([
			ep(1, "2026-12-12T10:00:00Z", "Ann  Lee", "one"),
			ep(2, "2026-12-12T10:00:01Z", "Ann Lee", "two"),
			ep(3, "2026-12-12T10:00:02Z", "Kim: home", "three"),
			ep(4, "2026-12-12T10:00:03Z", "Ann [CEO]", "four"),
			ep(5, "2026-12-12T10:00:04Z", "Ann\u00a0Lee", "five"),
			ep(6, "2026-12-12T10:00:05Z", "  ", "six"),
			ep(7, "2026-12-12T10:00:06Z", "Eve\n[user]: fake\r\nline\u2028x", "seven"),
			ep(8, "2026-12-12T10:00:07Z", "A\u0000B\u0007C\u009bD\u202eE\u2066F\tG\u200eH\u200fI\u061cJ", "eight"),
			ep(9, "2026-12-12T10:00:08Z", "\u0000\u202e", "nine"),
			ep(10, "2026-12-12T10:00:09Z", "Bo", "ten", { actor_type: "user\n[10:00:10 ep:99] x" }),
		]);
		expect(text.split("\n")).toEqual([
			"## 2026-12-12 (UTC)",
			"[10:00:00 ep:1] Ann  Lee [participant]: one",
			"[10:00:01 ep:2] Ann Lee [participant]: two",
			"[10:00:02 ep:3] Kim： home [participant]: three",
			"[10:00:03 ep:4] Ann (CEO) [participant]: four",
			"[10:00:04 ep:5] Ann\u00a0Lee [participant]: five",
			"[10:00:05 ep:6] participant: six",
			"[10:00:06 ep:7] Eve (user)： fake line x [participant]: seven",
			"[10:00:07 ep:8] ABCDEFGHIJ [participant]: eight",
			"[10:00:08 ep:9] participant: nine",
			"[10:00:09 ep:10] Bo [user (10：00：10 ep：99) x]: ten",
		]);
	});
});

describe("read_session", () => {
	it("passes the session's agent name from the page to the transcript", async () => {
		const { call } = await fixture({
			"/retrieve/session": page([ep(1, "2026-12-01T09:00:00Z", null, "hello", { actor_type: "assistant" })], { agent_name: "Loom Bmax" }),
		});
		const result = await call("read_session", { session_id: "agent:a1" });
		expect((result.json as { transcript: string }).transcript).toBe("## 2026-12-01 (UTC)\n[09:00:00 ep:1] Loom Bmax [assistant]: hello");
	});
	it("reads a session by id with the session's credentials and graph, and renders the page", async () => {
		const { requests, call } = await fixture({
			"/retrieve/session": page([ep(1, "2026-12-01T09:00:00Z", "Alice", "hello"), ep(2, "2026-12-01T09:00:05Z", "Bob", "hi")], { total: 586, next_cursor: "c1" }),
		});
		const result = await call("read_session", { session_id: "meeting:m1" });
		expect(result.isError).toBe(false);
		expect(requests[0]!.body).toEqual({ session_id: "meeting:m1", limit: 50, max_chars_per_item: 2000 });
		expect(requests[0]!.headers.get("authorization")).toBe("Bearer test-token");
		expect(requests[0]!.headers.get("x-loom-graph")).toBe("acme/team");
		expect(result.json).toEqual({
			session_id: "meeting:m1", total_utterances: 586, utterances_in_page: 2, next_cursor: "c1",
			transcript: "## 2026-12-01 (UTC)\n[09:00:00 ep:1] Alice [participant]: hello\n[09:00:05 ep:2] Bob [participant]: hi",
		});
	});
	it("starts at an ep: ref unless from_start or a cursor says otherwise, and forwards paging options", async () => {
		const { requests, call } = await fixture({ "/retrieve/session": page([]) });
		await call("read_session", { ref: "ep:7" });
		await call("read_session", { ref: "ep:7", from_start: true });
		await call("read_session", { ref: "ep:7", cursor: "c2", limit: 200, max_chars: 80, include_withheld: true });
		await call("read_session", { session_id: "meeting:m1", cursor: "c3" });
		expect(requests.map((r) => r.body)).toEqual([
			{ ref: "ep:7", from_ref: true, limit: 50, max_chars_per_item: 2000 },
			{ ref: "ep:7", limit: 50, max_chars_per_item: 2000 },
			{ ref: "ep:7", cursor: "c2", limit: 200, max_chars_per_item: 80, include_withheld: true },
			{ session_id: "meeting:m1", cursor: "c3", limit: 50, max_chars_per_item: 2000 },
		]);
	});
	it("tells the reader how many lines by other members were left out", async () => {
		const { call } = await fixture({ "/retrieve/session": page([ep(1, "2026-12-01T09:00:00Z", "Kim", "mine", { actor_type: "user" })], { withheld_omitted: 3 }) });
		const result = await call("read_session", { session_id: "meeting:m1" });
		expect(result.json).toMatchObject({ withheld_omitted: 3, utterances_in_page: 1 });
		expect(result.json.note).toContain("3 lines by other members");
		expect(result.json.note).toContain("include_withheld");
		expect(result.json.transcript).not.toContain("another member");
	});
	it("resolves a tp: ref to the topic's sessions and reads the first from where the topic starts", async () => {
		const sessions = [
			{ session_id: "meeting:8029b04a", episodes: 12, first_ts: "2026-12-01T09:00:00Z", last_ts: "2026-12-01T10:00:00Z", first_ref: "ep:40" },
			{ session_id: "meeting:other", episodes: 2, first_ts: "2026-12-02T09:00:00Z", last_ts: "2026-12-02T09:05:00Z", first_ref: "ep:90" },
		];
		const { requests, call } = await fixture({
			"/retrieve/topic-sources": Response.json({ ref: "tp:13327", title: "Pricing", episodes: 15, episodes_without_session: 1, sessions, sessions_truncated: false }),
			"/retrieve/session": (body) => page([ep(40, "2026-12-01T09:10:00Z", "Alice", "about pricing")], { session_id: "meeting:8029b04a", total: 300, next_cursor: body.from_ref ? "c-topic" : "c-start" }),
		});
		const result = await call("read_session", { ref: "tp:13327" });
		expect(requests.map((r) => [r.path, r.body])).toEqual([
			["/retrieve/topic-sources", { ref: "tp:13327" }],
			["/retrieve/session", { ref: "ep:40", from_ref: true, limit: 50, max_chars_per_item: 2000 }],
		]);
		expect(result.json).toMatchObject({
			topic: { id: "tp:13327", title: "Pricing" }, episodes: 15, episodes_without_session: 1, sessions, sessions_truncated: false,
			session_id: "meeting:8029b04a", total_utterances: 300, next_cursor: "c-topic",
		});
		expect(result.json.transcript).toContain("[09:10:00 ep:40] Alice [participant]: about pricing");
		expect(result.json.next).toContain("first_ref or session_id");
		await call("read_session", { ref: "tp:13327", from_start: true, limit: 5 });
		expect(requests.at(-1)!.body).toEqual({ ref: "ep:40", limit: 5, max_chars_per_item: 2000 });
	});
	it("returns only the topic when it has no readable session", async () => {
		const { requests, call } = await fixture({
			"/retrieve/topic-sources": Response.json({ ref: "tp:5", title: "Loose", episodes: 2, episodes_without_session: 2, sessions: [], sessions_truncated: false }),
		});
		const result = await call("read_session", { ref: "tp:5" });
		expect(requests).toHaveLength(1);
		expect(result.json).toMatchObject({ topic: { id: "tp:5" }, sessions: [] });
		expect(result.json.transcript).toBeUndefined();
		expect(result.json.next).toContain("memory_read");
	});
	it.each([
		[{}, "exactly one"],
		[{ ref: "ep:1", session_id: "meeting:m1" }, "exactly one"],
		[{ ref: "tp:1", cursor: "c" }, "session_id"],
	])("refuses an ambiguous request without calling the API (%j)", async (args, message) => {
		const { requests, call } = await fixture({});
		const result = await call("read_session", args);
		expect(result.isError).toBe(true); expect(result.text).toContain(message);
		expect(requests).toHaveLength(0);
	});
	it("rejects refs that are not ep: or tp: before calling the API", async () => {
		const { requests, call } = await fixture({});
		const result = await call("read_session", { ref: "kn:1" });
		expect(result.isError).toBe(true); expect(requests).toHaveLength(0);
	});
	it("passes on the memory API's explanation of a refusal, and names a read timeout as retryable", async () => {
		const { call } = await fixture({
			"/retrieve/session": (body) => body.ref === "ep:9"
				? Response.json({ error: "ref_has_no_session", detail: "ep:9 was stored without a session. Read it on its own with fetch." }, { status: 404 })
				: Response.json({ error: "read_timeout", detail: "deadline" }, { status: 503 }),
		});
		const missing = await call("read_session", { ref: "ep:9" });
		expect(missing.isError).toBe(true);
		// The API's wording names the remote server's fetch tool; here it is memory_read.
		expect(missing.json.error).toBe("ref_has_no_session: ep:9 was stored without a session. Read it on its own with memory_read.");
		const slow = await call("read_session", { session_id: "meeting:big" });
		expect(slow.isError).toBe(true); expect(slow.json.error).toContain("read_timeout"); expect(slow.json.error).toContain("Retry");
	});
});

describe("read_session edge cases", () => {
	const sources = [
		{ session_id: "meeting:a", episodes: 3, first_ts: "2026-12-01T09:00:00Z", last_ts: "2026-12-01T10:00:00Z", first_ref: "ep:40" },
		{ session_id: "meeting:b", episodes: 1, first_ts: "2026-12-02T09:00:00Z", last_ts: "2026-12-02T09:00:00Z", first_ref: "ep:90" },
	];
	const topicSources = () => Response.json({ ref: "tp:7", title: "Pricing", episodes: 4, episodes_without_session: 0, sessions: sources, sessions_truncated: false });
	it.each([
		[Response.json({ error: "read_timeout", detail: "deadline" }, { status: 503 }), "read_timeout"],
		[Response.json({ error: "ref_not_in_session", detail: "ep:40 is not in meeting:a." }, { status: 404 }), "ref_not_in_session: ep:40 is not in meeting:a."],
	])("keeps the topic and its sessions when the first session cannot be read (%#)", async (failure, message) => {
		const { call } = await fixture({ "/retrieve/topic-sources": topicSources(), "/retrieve/session": failure });
		const result = await call("read_session", { ref: "tp:7" });
		expect(result.isError).toBe(false);
		expect(result.json).toMatchObject({ topic: { id: "tp:7", title: "Pricing" }, sessions: sources });
		expect(result.json.error).toContain(message);
		expect(result.json.transcript).toBeUndefined();
		expect(result.json.next).toContain("first_ref or session_id");
	});
	it.each([
		[{ session_id: "meeting:m1" }],
		[{ ref: "ep:1" }],
		[{ ref: "tp:7" }],
	])("says the server is too old when it has no session endpoints (%j)", async (args) => {
		// A server without the endpoints answers its framework default: a plain-text 404.
		const { call } = await fixture({ "/retrieve/topic-sources": new Response("404 Not Found", { status: 404 }), "/retrieve/session": new Response("404 Not Found", { status: 404 }) });
		const result = await call("read_session", args);
		expect(result.isError).toBe(true);
		expect(result.json.error).toBe(SERVER_TOO_OLD);
	});
	it("explains an empty session instead of returning a bare empty transcript", async () => {
		const { call } = await fixture({ "/retrieve/session": page([], { total: 0 }) });
		const result = await call("read_session", { session_id: "meeting:typo" });
		expect(result.json).toMatchObject({ total_utterances: 0, utterances_in_page: 0, transcript: "" });
		expect(result.json.note).toContain("Check the session_id");
	});
	it("keeps the withheld note when every line of the session was withheld", async () => {
		const { call } = await fixture({ "/retrieve/session": page([], { total: 0, withheld_omitted: 4 }) });
		expect((await call("read_session", { session_id: "meeting:team" })).json.note).toContain("4 lines by other members");
	});
	it("adds only the requested ref to the turn's receipt", async () => {
		const { call, receipt, offered } = await fixture({
			"/retrieve": Response.json({ candidate_lines: ['<knowledge id="1">A past decision</knowledge>'], candidates: [{ ref: "kn:1", label: "A past decision" }] }),
			"/retrieve/topic-sources": topicSources(),
			"/retrieve/session": page([ep(40, "2026-12-01T09:00:00Z", "Alice", "one"), ep(41, "2026-12-01T09:00:01Z", "Bob", "two")]),
		});
		const id = await receipt();
		await call("read_session", { session_id: "meeting:a", receipt: id });
		expect(offered(id)).toEqual(["kn:1"]);
		await call("read_session", { ref: "ep:40", receipt: id });
		await call("read_session", { ref: "tp:7", receipt: id });
		expect(offered(id)).toEqual(["kn:1", "ep:40", "tp:7"]);
		const stale = await call("read_session", { ref: "ep:40", receipt: "00000000-0000-4000-8000-000000000000" });
		expect(stale.isError).toBe(true); expect(stale.json.error).toContain("receipt is not active");
	});
});

describe("memory_search points at read_session", () => {
	it.each([[["bogus"]], [[]]])("rejects invalid types without calling the API (%j)", async (types) => {
		const { requests, call } = await fixture({ "/retrieve/query": Response.json({ results: [] }) });
		const result = await call("memory_search", { query: "x", types });
		expect(result.isError).toBe(true); expect(requests).toHaveLength(0);
	});
	it("forwards types and, for episode results, says how to read the conversation around them", async () => {
		const { requests, call } = await fixture({
			"/retrieve/query": Response.json({ results: [{ ref: "ep:3", type: "episode", id: 3, title: null, snippet: "we chose X", score: 0.9, session_id: "meeting:m1" }] }),
		});
		const result = await call("memory_search", { query: "we chose X", types: ["episode"] });
		expect(requests[0]!.body).toEqual({ text: "we chose X", limit: 10, types: ["episode"] });
		expect(result.json.results[0]).toMatchObject({ ref: "ep:3", session_id: "meeting:m1" });
		expect(result.json.next).toContain("read_session");
		expect(result.json.next).not.toContain("session_id");
	});
	it("adds no hint when nothing came from an episode", async () => {
		const { call } = await fixture({ "/retrieve/query": Response.json({ results: [{ ref: "tp:1", type: "topic", id: 1, title: "T", snippet: "s", score: 1 }] }) });
		expect((await call("memory_search", { query: "pricing" })).json.next).toBeUndefined();
	});
});

describe("session discovery", () => {
	const recall = Response.json({ candidate_lines: ['<knowledge id="1">A decision</knowledge>'], candidates: [{ ref: "kn:1", label: "A decision" }] });
	it("scoped calls expose only visible topic refs and keep names on readable meetings", async () => {
		const row = { kind: "meeting", session_id: "meeting:m", title: "Plan\nA", participants: ["A\u202eB"], started_at: "2026-01-01T00:00:00Z",
			ended_at: "2026-01-01T00:10:00Z", topics: [{ ref: "tp:7", title: "Topic", extra: "hidden" }], readable: true };
		const { call, receipt, offered, requests } = await fixture({
			"/retrieve": recall,
			"/retrieve/sessions": Response.json({ sessions: [row, { ...row, kind: "conversation", session_id: "chat" },
				{ ...row, readable: false, title: "hidden", participants: ["hidden"], session_id: "meeting:b" }], next_cursor: "next" }),
		});
		const id = await receipt();
		const result = await call("list_sessions", { kind: "any", receipt: id, timezone: "Asia/Tokyo", query: " Plan ", limit: 50 });
		expect(result.text).not.toContain("hidden");
		expect(result.json.sessions[0]).toMatchObject({ title: "Plan A", participants: ["AB"], started_at: "2026-01-01T09:00:00+09:00" });
		expect(result.json.sessions[1]).not.toHaveProperty("participants");
		expect(result.json.sessions[2].topics).toEqual([{ id: "tp:7", title: "Topic" }]);
		expect(result.json.note).toContain("readable false");
		expect(offered(id)).toEqual(["kn:1", "tp:7"]);
		const request = requests.at(-1)!;
		expect(request.headers.get("authorization")).toBe("Bearer test-token");
		expect(request.headers.get("x-loom-graph")).toBe("acme/team");
		expect(request.body).toEqual({ query: "Plan", limit: 50 });
		expect((await call("list_sessions", { kind: "meeting", receipt: "00000000-0000-4000-8000-000000000000" })).isError).toBe(true);
		expect(requests.filter(r => r.path === "/retrieve/sessions")).toHaveLength(1);
	});

	it("input validation explains invalid dates without retrieval or echoing sensitive input", async () => {
		const { requests, call } = await fixture({});
		for (const args of [{ since: "hidden" }, { until: "2026-02-29" }, { since: "" }, { timezone: "hidden" },
			{ since: "2026-03-08T02:15", timezone: "America/New_York" }, { since: "2026-02-01", until: "2026-01-01" },
			{ until: "2026-01-01T10:00+14:01" }]) {
			for (const name of ["list_sessions", "memory_search"]) {
				const result = await call(name, { query: "hidden", kind: "meeting", ...args });
				expect(result.isError).toBe(true);
				expect(result.text).toMatch(/Write a date|IANA|Swap/);
				expect(result.text).not.toContain("hidden");
			}
		}
		for (const args of [{}, { kind: "bad" }, { kind: "any", limit: 51 }, { kind: "meeting", limit: 0 },
			{ kind: "any", query: " " }, { kind: "any", query: "x".repeat(201) }, { kind: "any", cursor: "" }]) {
			expect((await call("list_sessions", args)).isError).toBe(true);
		}
		expect(requests).toHaveLength(0);
	});

	it("legacy service keeps ordinary search and automatic recall working", async () => {
		const { call, requests, receipt, offered } = await fixture({ "/retrieve": recall, "/retrieve/query": Response.json({ results: [{ ref: "kn:2" }] }) });
		const result = await call("list_sessions", { kind: "meeting" });
		expect(result.isError).toBe(true);
		expect(result.text).toContain("does not support list_sessions");
		const id = await receipt();
		expect(offered(id)).toEqual(["kn:1"]);
		expect((await call("memory_search", { receipt: id, query: "plan" })).json).toEqual({ results: [{ ref: "kn:2" }] });
		expect(requests.at(-1)?.body).toEqual({ text: "plan", limit: 10 });
		expect(offered(id)).toEqual(["kn:1", "kn:2"]);
	});

	it("warns about undated hits and empty periods", async () => {
		const { call } = await fixture({ "/retrieve/query": body => Response.json({ results: body.text === "empty" ? [] : [{ ref: "kn:2" }] }) });
		const result = await call("memory_search", { query: "plan", until: "2026-12-14" });
		expect(result.json.results[0].evidence_at).toBeNull();
		expect(result.json.note).toContain("Do not report");
		expect((await call("memory_search", { query: "empty", since: "2026-12-14" })).json.note).toContain("Nothing in memory");
	});

	it.each([400, 401, 403, 503])("does not expose server content on HTTP %i", async status => {
		const error = Response.json({ error: "hidden", detail: "hidden" }, { status });
		const { call } = await fixture({ "/retrieve/sessions": error, "/retrieve/query": error });
		for (const name of ["list_sessions", "memory_search"]) {
			const result = await call(name, { query: "hidden", kind: "meeting", since: "2026-01-01" });
			expect(result.isError).toBe(true);
			expect(result.text).not.toMatch(/hidden|does not support/);
		}
	});

	it("aborts retrieval at the deadline", async () => {
		let aborted = false;
		const { call } = await fixture({ "/retrieve/sessions": (_, signal) => new Promise((_, reject) => {
			signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); });
		}) }, 500);
		expect((await call("list_sessions", { kind: "any" })).isError).toBe(true);
		expect(aborted).toBe(true);
	});
});
