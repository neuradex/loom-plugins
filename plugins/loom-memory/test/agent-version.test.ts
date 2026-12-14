import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Store } from "../src/agent/store.js";
import { validateConfig } from "../src/agent/config.js";
import { createAgentServer } from "../src/agent/server.js";
import { createSupervisedServer } from "../src/agent/supervisor.js";
import { PLUGIN_VERSION } from "../src/agent/version.js";

// プラグインの版は .claude-plugin/plugin.json の一か所で決まり、MCP サーバー・監督プロセス・
// バグ報告がすべてその値を名乗ること、他の表記がずれたら失敗することを確かめる。
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const manifest = json("plugins/loom-memory/.claude-plugin/plugin.json");

async function connect(server: { connect(transport: InMemoryTransport): Promise<void> }) {
	const [a, b] = InMemoryTransport.createLinkedPair(); const client = new Client({ name: "version-test", version: "1" });
	await server.connect(a); await client.connect(b); cleanup.push(() => client.close()); return client;
}
function store() {
	const home = mkdtempSync(join(tmpdir(), "loom-version-test-")); cleanup.push(() => rmSync(home, { recursive: true, force: true }));
	const s = new Store(home, validateConfig({ token: "test-token", url: "http://127.0.0.1:9999" })); cleanup.push(() => s.close());
	return { home, store: s };
}

describe("plugin version", () => {
	it("comes from the Claude plugin manifest", () => {
		expect(PLUGIN_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
		expect(PLUGIN_VERSION).toBe(manifest.version);
	});
	it("matches every other manifest and catalog", () => {
		expect(json("plugins/loom-memory/.codex-plugin/plugin.json").version).toBe(PLUGIN_VERSION);
		expect(json(".claude-plugin/marketplace.json").plugins[0].version).toBe(PLUGIN_VERSION);
	});
	it("is reported by the MCP server and the supervisor", async () => {
		const { store: s } = store();
		expect((await connect(createAgentServer(s, fetch))).getServerVersion()).toMatchObject({ name: "loom-memory", version: PLUGIN_VERSION });
		// 監督プロセスは initialize に自分で答える (ワーカーはツール呼び出しまで起動しない)。
		const supervisor = createSupervisedServer(join(tmpdir(), "missing-worker.js")); cleanup.push(() => supervisor.close());
		expect((await connect(supervisor.server)).getServerVersion()).toMatchObject({ name: "loom-memory", version: PLUGIN_VERSION });
	});
	it("is the client_version of a bug report", async () => {
		const { home, store: s } = store();
		const receipt = randomUUID(); writeFileSync(join(home, "session.jsonl"), "");
		s.db.prepare("INSERT INTO receipts(id,session,context,offered) VALUES (?, 'session', 'test', '[]')").run(receipt);
		const result = await (await connect(createAgentServer(s, fetch))).callTool({ name: "prepare_bug_report", arguments: { title: "t", body: "b", receipt } });
		expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text).preview.client_version).toBe(PLUGIN_VERSION);
	});
	it("is not written anywhere else in the source", () => {
		const dir = "plugins/loom-memory/src";
		const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(file => file.endsWith(".ts"));
		const literals = files.flatMap(file => [...readFileSync(join(dir, file), "utf8").matchAll(/version\s*[:=]\s*["'`]\d+\.\d+\.\d+/gi)].map(m => `${file}: ${m[0]}`));
		expect(literals).toEqual([]);
	});
});
