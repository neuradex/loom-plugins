import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/agent/store.js";
import { accountKey, digest, saveConfig, validateConfig } from "../src/agent/config.js";
import { collect } from "../src/agent/collector.js";
import { drain } from "../src/agent/delivery.js";
import { captureHook, handleHook } from "../src/agent/hooks.js";
import { createRuntime } from "../src/agent/runtime.js";
import { decodeIdentity, encodeIdentity, sessionIdentity } from "../src/agent/session-identity.js";

const cleanup: Array<() => void> = [];
afterEach(() => { vi.unstubAllEnvs(); for (const fn of cleanup.splice(0).reverse()) fn(); });
function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "loom-identity-test-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}
function fixture() {
	const dir = scratch();
	const store = new Store(dir, validateConfig({ token: "test-token", url: "http://127.0.0.1:9999" }));
	cleanup.push(() => store.close());
	const path = join(dir, "session.jsonl"); writeFileSync(path, "");
	return { dir, store, path };
}
function scratchStore() {
	const dir = scratch();
	const path = join(dir, "session.jsonl"); writeFileSync(path, "");
	return { dir, path };
}
/** The capture store schema as loom-memory 0.4.5 (main) creates it. */
const MAIN_0_4_5_SCHEMA = `
CREATE TABLE sources (id TEXT PRIMARY KEY, session TEXT NOT NULL,
 path TEXT NOT NULL, offset INTEGER NOT NULL DEFAULT 0, identity TEXT NOT NULL DEFAULT '', tail_hash TEXT NOT NULL DEFAULT '',
 segment TEXT NOT NULL, last_seen INTEGER NOT NULL, ended INTEGER NOT NULL DEFAULT 0,
 checkpoint INTEGER NOT NULL DEFAULT 0, error TEXT, sealed INTEGER NOT NULL DEFAULT 0, client_context TEXT);
CREATE TABLE segments (id TEXT PRIMARY KEY, source TEXT NOT NULL,
 closed INTEGER NOT NULL DEFAULT 0, finalized INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL DEFAULT (unixepoch()*1000));
CREATE TABLE outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT,
 id TEXT UNIQUE NOT NULL, segment TEXT NOT NULL, body TEXT NOT NULL, bytes INTEGER NOT NULL,
 queued_at INTEGER NOT NULL DEFAULT (unixepoch()*1000));
CREATE TABLE receipts (id TEXT PRIMARY KEY, session TEXT NOT NULL,
 context TEXT NOT NULL, offered TEXT NOT NULL, picked TEXT, state TEXT NOT NULL DEFAULT 'open');
CREATE TABLE project_sessions (session TEXT PRIMARY KEY, cwd TEXT NOT NULL, file TEXT, graph TEXT);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE bug_report_drafts (id TEXT PRIMARY KEY, payload TEXT NOT NULL,
 state TEXT NOT NULL, result TEXT, expires INTEGER NOT NULL);
CREATE TABLE project_graphs (graph TEXT PRIMARY KEY);
CREATE TABLE graph_switches (session TEXT PRIMARY KEY, value TEXT NOT NULL);
`;
function successful(requests: Array<{ path: string; body: any }>): typeof fetch {
	return (async (url, init) => {
		const path = new URL(String(url)).pathname; const body = JSON.parse(init!.body as string);
		requests.push({ path, body });
		return Response.json(path.endsWith("/batch") ? {
			results: body.episodes.map((ep: any, i: number) => ({ idempotency_key: ep.idempotency_key, episode_id: i + 1 })),
		} : { enqueued: true });
	}) as typeof fetch;
}
const KEYS = ["LOOM_HARNESS", "LOOM_HARNESS_VERSION", "LOOM_AGENT_ID", "LOOM_AGENT_NAME", "LOOM_AGENT_ROLE"];
/** Isolate hook tests from whatever harness runs the test suite. */
function loomEnv(values: Record<string, string>): void {
	for (const key of KEYS) vi.stubEnv(key, values[key] ?? undefined);
}
const BOT = { LOOM_HARNESS: "orca", LOOM_HARNESS_VERSION: "1.472.0", LOOM_AGENT_ID: "3d560c04", LOOM_AGENT_NAME: "Loom Bmax", LOOM_AGENT_ROLE: "bot" };
const BOT_IDENTITY = { harness: { name: "orca", version: "1.472.0" }, agent: { id: "3d560c04", name: "Loom Bmax", role: "bot" } };

describe("sessionIdentity", () => {
	it.each([
		["everything declared", BOT, BOT_IDENTITY],
		["a harness alone", { LOOM_HARNESS: "orca" }, { harness: { name: "orca" } }],
		["an agent alone, without a role", { LOOM_AGENT_ID: "a1", LOOM_AGENT_NAME: "Bot" }, { agent: { id: "a1", name: "Bot" } }],
		["values with surrounding spaces", { LOOM_HARNESS: " orca ", LOOM_AGENT_ID: " a1 ", LOOM_AGENT_NAME: " Bot " }, { harness: { name: "orca" }, agent: { id: "a1", name: "Bot" } }],
	])("reads %s", (_name, env, expected) => {
		expect(sessionIdentity(env)).toEqual(expected);
	});
	it.each([
		["nothing", {}],
		["a version without a harness", { LOOM_HARNESS_VERSION: "1.0" }],
		["an agent id without a name", { LOOM_AGENT_ID: "a1" }],
		["an agent name without an id", { LOOM_AGENT_NAME: "Bot" }],
		["a role without an agent", { LOOM_AGENT_ROLE: "bot" }],
		["blank values", { LOOM_HARNESS: "  ", LOOM_AGENT_ID: "", LOOM_AGENT_NAME: " " }],
		["a value over 200 characters", { LOOM_HARNESS: "x".repeat(201) }],
		["control characters", { LOOM_HARNESS: "or\nca", LOOM_AGENT_ID: "a\u00001", LOOM_AGENT_NAME: "Bot" }],
		["a line break that trimming would hide", { LOOM_HARNESS: "orca\n", LOOM_AGENT_ID: "\ta1", LOOM_AGENT_NAME: "Bot\r\n" }],
		["line and paragraph separators", { LOOM_HARNESS: "orca\u2028", LOOM_AGENT_ID: "a1", LOOM_AGENT_NAME: "Bot\u2029x" }],
		["bidi marks", { LOOM_HARNESS: "orca\u200e", LOOM_AGENT_ID: "a1\u200f", LOOM_AGENT_NAME: "\u061cBot" }],
		["bidi controls", { LOOM_HARNESS: "\u202eorca", LOOM_AGENT_ID: "a1", LOOM_AGENT_NAME: "Bot\u2066" }],
	])("declares no identity for %s", (_name, env) => {
		expect(sessionIdentity(env)).toBeUndefined();
	});
	it("drops only the part that is incomplete", () => {
		expect(sessionIdentity({ LOOM_HARNESS: "orca", LOOM_AGENT_ID: "a1" })).toEqual({ harness: { name: "orca" } });
		expect(sessionIdentity({ LOOM_HARNESS_VERSION: "1", LOOM_AGENT_ID: "a1", LOOM_AGENT_NAME: "Bot", LOOM_AGENT_ROLE: "\t" })).toEqual({ agent: { id: "a1", name: "Bot" } });
	});
	it("ignores a harness's own variables", () => {
		expect(sessionIdentity({ ORCA_BOT_TOOLS_TOKEN: "t", ORCA_TERMINAL_HANDLE: "structworker_1", ORCA_STRUCTURED_SESSION: "1" })).toBeUndefined();
	});
});

describe("stored identity", () => {
	it("round-trips, and reads anything malformed as none", () => {
		expect(decodeIdentity(encodeIdentity(BOT_IDENTITY))).toEqual(BOT_IDENTITY);
		expect(encodeIdentity(undefined)).toBeNull();
		for (const stored of [null, undefined, "", "not json", "42", "[]", '{"agent":{"id":"a1"}}', '{"harness":{"name":7}}', '{"agent":{"id":"a","name":"b\\u0000"}}']) {
			expect(decodeIdentity(stored)).toBeUndefined();
		}
		expect(decodeIdentity('{"harness":{"name":"orca","version":5},"agent":{"id":"a","name":"B","role":["x"]},"extra":1}'))
			.toEqual({ harness: { name: "orca" }, agent: { id: "a", name: "B" } });
	});
});

describe("session identity capture", () => {
	it("puts the identity on every episode of the session, and only the harness on its subagents", () => {
		const { store, path, dir } = fixture();
		loomEnv(BOT);
		const child = join(dir, "agent.jsonl"); writeFileSync(child, '{"type":"user","content":"sub"}\n');
		writeFileSync(path, '{"type":"user","content":"a"}\n');
		captureHook(store, { session_id: "s", cwd: dir, transcript_path: path, hook_event_name: "SubagentStop", agent_id: "x", agent_transcript_path: child });
		expect(store.batch().map((row) => JSON.parse(row.body).metadata.session_identity)).toEqual([BOT_IDENTITY, { harness: BOT_IDENTITY.harness }]);
		expect(decodeIdentity(store.sources().find((source) => source.session === "s:agent:x")!.session_identity)).toEqual({ harness: BOT_IDENTITY.harness });
	});
	it("omits the key when nothing is declared, and keeps idempotency keys unchanged", () => {
		const a = fixture(); const b = fixture();
		const plain = a.store.source("s", a.path); const declared = b.store.source("s", a.path, undefined, encodeIdentity(BOT_IDENTITY));
		writeFileSync(a.path, '{"type":"user","uuid":"u1","content":"a"}\n');
		collect(a.store, plain.id); collect(b.store, declared.id);
		const [left, right] = [JSON.parse(a.store.batch()[0]!.body), JSON.parse(b.store.batch()[0]!.body)];
		expect(left.metadata).not.toHaveProperty("session_identity");
		expect(right.metadata.session_identity).toEqual(BOT_IDENTITY);
		expect(right.idempotency_key).toBe(left.idempotency_key);
	});
	it("fixes a source's identity at its first declaration: later, partial or empty declarations leave it", () => {
		const { store, path } = fixture();
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const renamed = { ...BOT_IDENTITY, agent: { ...BOT_IDENTITY.agent, name: "Loom Bmax 2" } };
		expect(decodeIdentity(store.source("s", path).session_identity)).toBeUndefined();
		store.source("s", path, undefined, encodeIdentity(BOT_IDENTITY));
		expect(stderr).not.toHaveBeenCalled();
		for (const later of [encodeIdentity(renamed), encodeIdentity({ harness: { name: "orca" } }), null, undefined]) {
			expect(decodeIdentity(store.source("s", path, undefined, later).session_identity)).toEqual(BOT_IDENTITY);
		}
		expect(stderr).toHaveBeenCalledTimes(2);
		expect(String(stderr.mock.calls[0]![0])).not.toContain("Loom Bmax");
	});
	it("keeps the identity of queued episodes and of session-end when a later hook declares another", async () => {
		const { store, path, dir } = fixture();
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		loomEnv(BOT);
		writeFileSync(path, '{"type":"user","content":"a"}\n');
		captureHook(store, { session_id: "s", cwd: dir, transcript_path: path, hook_event_name: "UserPromptSubmit" });
		loomEnv({ ...BOT, LOOM_AGENT_NAME: "Renamed" });
		writeFileSync(path, '{"type":"user","content":"a"}\n{"type":"user","content":"b"}\n');
		captureHook(store, { session_id: "s", cwd: dir, transcript_path: path, hook_event_name: "Stop" });
		store.markEnded("s");
		const requests: Array<{ path: string; body: any }> = []; await drain(store, successful(requests), true);
		expect(requests[0]!.body.episodes.map((episode: any) => episode.metadata.session_identity)).toEqual([BOT_IDENTITY, BOT_IDENTITY]);
		expect(requests[1]!.body.session_identity).toEqual(BOT_IDENTITY);
	});
	it("gives a subagent only the harness, at its own first hook, whatever its parent declares later", () => {
		const { store, path, dir } = fixture();
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const child = join(dir, "agent.jsonl"); writeFileSync(child, '{"type":"user","content":"sub"}\n');
		const stop = { session_id: "s", cwd: dir, transcript_path: path, hook_event_name: "SubagentStop", agent_id: "x", agent_transcript_path: child };
		loomEnv(BOT); captureHook(store, stop);
		loomEnv({ LOOM_HARNESS: "other", LOOM_AGENT_ID: "w1", LOOM_AGENT_NAME: "Worker" }); captureHook(store, stop);
		const identities = Object.fromEntries(store.sources().map((source) => [source.session, decodeIdentity(source.session_identity)]));
		expect(identities).toEqual({ s: BOT_IDENTITY, "s:agent:x": { harness: BOT_IDENTITY.harness } });
	});
	it("opens a store written by main (0.4.5), with a pending episode, and declares on its existing source", async () => {
		const { dir, path } = scratchStore();
		const config = validateConfig({ token: "test-token", url: "http://127.0.0.1:9999" });
		const account = join(dir, "accounts", accountKey(config)); mkdirSync(account, { recursive: true });
		const old = new DatabaseSync(join(account, "capture.sqlite"));
		old.exec(MAIN_0_4_5_SCHEMA);
		const id = digest(JSON.stringify(["s", path]));
		old.prepare("INSERT INTO sources(id,session,path,segment,last_seen) VALUES (?,?,?,?,?)").run(id, "s", path, "agent:old", Date.now());
		old.prepare("INSERT INTO segments(id,source) VALUES (?,?)").run("agent:old", id);
		const pending = { idempotency_key: "agent:pending:0", actor_type: "user", type: "capture_record", content: "{}", metadata: { source_id: id }, session_id: "agent:old" };
		old.prepare("INSERT INTO outbox(id,segment,body,bytes) VALUES (?,?,?,?)").run(pending.idempotency_key, "agent:old", JSON.stringify(pending), 10);
		old.prepare("INSERT INTO settings(key,value) VALUES ('queueBytes','10')").run();
		old.close();
		const store = new Store(dir, config); cleanup.push(() => store.close());
		expect(store.sources()[0]!.session_identity).toBeNull();
		loomEnv(BOT);
		writeFileSync(path, '{"type":"user","content":"a"}\n');
		captureHook(store, { session_id: "s", cwd: dir, transcript_path: path, hook_event_name: "Stop" });
		store.markEnded("s");
		const requests: Array<{ path: string; body: any }> = []; await drain(store, successful(requests), true);
		const episodes = requests[0]!.body.episodes;
		expect(episodes[0]).toEqual(pending);
		expect(episodes[1].metadata.session_identity).toEqual(BOT_IDENTITY);
		expect(requests[1]!.body).toMatchObject({ session_id: "agent:old", session_identity: BOT_IDENTITY });
	});
});

describe("session identity delivery", () => {
	it("declares the identity on session-end", async () => {
		const { store, path } = fixture();
		const source = store.source("s", path, "orca-bot", encodeIdentity(BOT_IDENTITY));
		writeFileSync(path, '{"type":"user","content":"a"}\n'); collect(store, source.id); store.markEnded("s");
		const requests: Array<{ path: string; body: any }> = []; await drain(store, successful(requests), true);
		expect(requests[1]!.body).toEqual({ session_id: source.segment, client_context: "orca-bot", session_identity: BOT_IDENTITY });
	});
	it("sends the identity the segment's episodes carried, not one declared after it closed", async () => {
		const { store, path } = fixture();
		const renamed = { agent: { id: "other", name: "Other Bot" } };
		const source = store.source("s", path, undefined, encodeIdentity(BOT_IDENTITY));
		writeFileSync(path, '{"type":"user","content":"a"}\n'); collect(store, source.id); store.markEnded("s");
		let fail = true; const requests: Array<{ path: string; body: any }> = []; const ok = successful(requests);
		const flaky = (async (url, init) => {
			if (fail && String(url).endsWith("/session-end")) { fail = false; return new Response("busy", { status: 503 }); }
			return ok(url, init);
		}) as typeof fetch;
		await drain(store, flaky, true).catch(() => undefined);
		store.set("delivery", { retryAt: 0, failures: 1, lastSuccess: 0 });
		store.source("s", path, undefined, encodeIdentity(renamed));
		await drain(store, flaky, true);
		const ends = requests.filter((request) => request.path.endsWith("/session-end"));
		expect(ends.map((request) => request.body)).toEqual([{ session_id: source.segment, session_identity: BOT_IDENTITY }]);
	});
	it("stores the identity scrubbed, so a rotated-out token is never sent later", async () => {
		const dir = scratch(); const secret = "loom-test-access-token-0123456789";
		const store = new Store(dir, validateConfig({ token: secret, url: "http://127.0.0.1:9999" }));
		cleanup.push(() => store.close());
		const path = join(dir, "session.jsonl"); writeFileSync(path, '{"type":"user","content":"a"}\n');
		loomEnv({ LOOM_AGENT_ID: "a1", LOOM_AGENT_NAME: `Bot ${secret}` });
		captureHook(store, { session_id: "s", cwd: dir, transcript_path: path, hook_event_name: "Stop" });
		const stored = store.sources().find((source) => source.session === "s")!.session_identity;
		expect(stored).not.toContain(secret);
		expect(decodeIdentity(stored)).toEqual({ agent: { id: "a1", name: "Bot [REDACTED]" } });
	});
	it("applies the length limit after scrubbing, the same way in episodes and in session-end", async () => {
		const dir = scratch(); const secret = "loom-test-access-token-0123456789";
		const store = new Store(dir, validateConfig({ token: secret, url: "http://127.0.0.1:9999" }));
		cleanup.push(() => store.close());
		const path = join(dir, "session.jsonl"); writeFileSync(path, "");
		// A bearer value of 8 characters becomes "[REDACTED]", 2 longer: 199 characters as declared, 201 scrubbed.
		const header = " authorization: Bearer abcdefgh";
		const name = `${"n".repeat(199 - header.length)}${header}`;
		expect(store.redactor().text(name).length).toBe(201);
		const source = store.source("s", path, undefined, JSON.stringify({ harness: { name: "orca" }, agent: { id: "a1", name } }));
		writeFileSync(path, '{"type":"user","content":"a"}\n'); collect(store, source.id); store.markEnded("s");
		const requests: Array<{ path: string; body: any }> = []; await drain(store, successful(requests), true);
		expect(requests[0]!.body.episodes[0].metadata.session_identity).toEqual({ harness: { name: "orca" } });
		expect(requests[1]!.body.session_identity).toEqual({ harness: { name: "orca" } });
	});
	it("scrubs credentials from the identity in episodes and in session-end", async () => {
		const dir = scratch(); const secret = "loom-test-access-token-0123456789";
		const store = new Store(dir, validateConfig({ token: secret, url: "http://127.0.0.1:9999" }));
		cleanup.push(() => store.close());
		const path = join(dir, "session.jsonl"); writeFileSync(path, "");
		const leaked = { agent: { id: "a1", name: `Bot ${secret}` } };
		const source = store.source("s", path, undefined, encodeIdentity(leaked));
		writeFileSync(path, '{"type":"user","content":"a"}\n'); collect(store, source.id); store.markEnded("s");
		const requests: Array<{ path: string; body: any }> = []; await drain(store, successful(requests), true);
		const sent = JSON.stringify(requests.map((request) => request.body));
		expect(sent).not.toContain(secret);
		expect(requests[0]!.body.episodes[0].metadata.session_identity.agent.name).toBe("Bot [REDACTED]");
		expect(requests[1]!.body.session_identity.agent.name).toBe("Bot [REDACTED]");
	});
	it("sends the same session-end body as before when nothing is declared", async () => {
		const { store, path } = fixture();
		const source = store.source("s", path);
		writeFileSync(path, '{"type":"user","content":"a"}\n'); collect(store, source.id); store.markEnded("s");
		const requests: Array<{ path: string; body: any }> = []; await drain(store, successful(requests), true);
		expect(requests[1]!.body).toEqual({ session_id: source.segment });
	});
	it("keeps the identity when the session switches graph", async () => {
		const home = scratch(); await saveConfig({ token: "fixture" }, home);
		writeFileSync(join(home, ".loom.yml"), "graph: acme/a\n");
		const transcript = join(home, "session.jsonl"); writeFileSync(transcript, '{"type":"user","content":"a"}\n');
		const recall = (async () => Response.json({ candidate_lines: [], candidates: [] })) as typeof fetch;
		const runtime = createRuntime(home, recall); cleanup.push(() => runtime.close());
		loomEnv(BOT);
		const a = (await runtime.routing.select({ session: "switch", cwd: home })).store;
		const output = await handleHook(a, { session_id: "switch", cwd: home, transcript_path: transcript, hook_event_name: "UserPromptSubmit", prompt: "q" }, recall);
		const receipt = ((output.hookSpecificOutput as any).additionalContext as string).match(/Receipt: ([\w-]+)/)![1]!;
		await runtime.routing.switchGraph({ receipt }, "acme/b");
		const b = (await runtime.routing.select({ session: "switch" })).store;
		expect(decodeIdentity(b.sources().find((source) => source.session === "switch")?.session_identity)).toEqual(BOT_IDENTITY);
	});
	it("moves the session's subagent sources with it: caught up and ended in the old graph, cursor kept in the new one", async () => {
		const home = scratch(); await saveConfig({ token: "fixture" }, home);
		writeFileSync(join(home, ".loom.yml"), "graph: acme/a\n");
		const transcript = join(home, "session.jsonl"); writeFileSync(transcript, '{"type":"user","content":"a"}\n');
		const child = join(home, "agent.jsonl");
		writeFileSync(child, Array.from({ length: 501 }, (_, i) => `{"type":"user","content":"sub ${i}"}`).join("\n") + "\n");
		const recall = (async () => Response.json({ candidate_lines: [], candidates: [] })) as typeof fetch;
		const runtime = createRuntime(home, recall); cleanup.push(() => runtime.close());
		loomEnv({});
		const a = (await runtime.routing.select({ session: "switch", cwd: home })).store;
		const output = await handleHook(a, { session_id: "switch", cwd: home, transcript_path: transcript, hook_event_name: "UserPromptSubmit", prompt: "q" }, recall);
		const receipt = ((output.hookSpecificOutput as any).additionalContext as string).match(/Receipt: ([\w-]+)/)![1]!;
		const stop = { session_id: "switch", cwd: home, transcript_path: transcript, hook_event_name: "SubagentStop", agent_id: "x", agent_transcript_path: child };
		captureHook(a, stop);
		await runtime.routing.switchGraph({ receipt }, "acme/b");
		const b = (await runtime.routing.select({ session: "switch" })).store;
		const childIn = (store: Store) => store.sources().find((source) => source.session === "switch:agent:x");
		// Old graph: every record in one segment, closed and ended there, also after a drain.
		await drain(a, successful([]), true);
		const segments = a.db.prepare("SELECT id, closed FROM segments WHERE source=?").all(childIn(a)!.id);
		expect(segments.map((row) => row.closed)).toEqual([1]);
		expect(childIn(a)!.ended).toBe(1);
		// New graph: the cursor moved, so a repeated SubagentStop queues nothing old.
		expect(childIn(b)?.offset).toBe(statSync(child).size);
		captureHook(b, stop);
		expect(b.batch().filter((row) => JSON.parse(row.body).metadata.source_session_id === "switch:agent:x")).toEqual([]);
	});
});
