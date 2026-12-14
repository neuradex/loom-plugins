import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RECORD_PARTS_SQL, Store } from "../src/agent/store.js";
import { validateConfig } from "../src/agent/config.js";
import { READY_SEGMENT_SQL, drain } from "../src/agent/delivery.js";

// 一時ディレクトリ上の SQLite だけを使う。実際の Loom 保存先は開かない。
const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

const config = validateConfig({ token: "test-token", url: "http://127.0.0.1:9999" });

function home(): string {
	const dir = mkdtempSync(join(tmpdir(), "loom-outbox-index-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}
function open(dir: string, initWaitMs?: number): Store {
	const store = initWaitMs === undefined ? new Store(dir, config) : new Store(dir, config, initWaitMs);
	cleanup.push(() => { try { store.close(); } catch { /* 閉じ済み */ } });
	return store;
}
const file = (store: Store) => (store.db.prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>)
	.find((row) => row.name === "main")!.file;
const indexes = (db: DatabaseSync) => db.prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='outbox' AND sql IS NOT NULL").all();
const hasIndex = (db: DatabaseSync) => indexes(db).some((row) => row.name === "outbox_segment");
const plan = (db: DatabaseSync, sql: string, ...params: Array<string | number>) =>
	(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map((row) => row.detail);
const snapshot = (db: DatabaseSync) => ({
	outbox: db.prepare("SELECT * FROM outbox ORDER BY seq").all(),
	segments: db.prepare("SELECT * FROM segments ORDER BY id").all(),
	sources: db.prepare("SELECT * FROM sources ORDER BY id").all(),
});

/** 索引導入前の保存先を再現する: 今の Store で作り、索引だけ落として行を入れる。 */
function legacy(rows: number, segments = 3): { dir: string; path: string; before: ReturnType<typeof snapshot> } {
	const dir = home();
	const store = new Store(dir, config);
	store.db.exec("DROP INDEX IF EXISTS outbox_segment");
	const insert = store.db.prepare("INSERT INTO outbox(id,segment,body,bytes) VALUES (?,?,?,?)");
	store.db.exec("BEGIN");
	for (let segment = 0; segment < segments; segment++) {
		store.db.prepare("INSERT INTO segments(id,source,closed,finalized) VALUES (?,?,1,0)").run(`agent:seg-${segment}`, `src-${segment}`);
	}
	for (let i = 0; i < rows; i++) insert.run(`ev-${i}`, `agent:seg-${i % segments}`, JSON.stringify({ content: `row ${i}` }), 20);
	store.db.exec("COMMIT");
	expect(hasIndex(store.db)).toBe(false);
	const path = file(store);
	const before = snapshot(store.db);
	store.close();
	return { dir, path, before };
}

describe("outbox(segment) index", () => {
	// 正常: 新しい保存先は索引を持ち、drain の NOT EXISTS と兄弟検索がそれを使う。
	it("normal: a new store has the index and both outbox.segment queries use it", () => {
		const store = open(home());
		expect(indexes(store.db)).toEqual([{ name: "outbox_segment", sql: "CREATE INDEX outbox_segment ON outbox(segment)" }]);
		const ready = plan(store.db, READY_SEGMENT_SQL);
		expect(ready.some((detail) => /SEARCH outbox USING (COVERING )?INDEX outbox_segment \(segment=\?\)/.test(detail))).toBe(true);
		expect(ready.some((detail) => /SCAN outbox/.test(detail))).toBe(false);
		const parts = plan(store.db, RECORD_PARTS_SQL, "agent:x", 1, 3);
		expect(parts.some((detail) => /SEARCH outbox USING INDEX outbox_segment \(segment=\? AND rowid>\? AND rowid<\?\)/.test(detail))).toBe(true);
		expect(parts.some((detail) => /SCAN outbox|TEMP B-TREE/.test(detail))).toBe(false);
	});

	// 正常(挙動): 索引があっても、送信待ちの残る区間は終わらせず、空になってから終わらせる。
	it("normal: drain finalizes a closed segment only after its queued events are acknowledged", async () => {
		const store = open(home());
		expect(hasIndex(store.db)).toBe(true);
		store.db.prepare("INSERT INTO segments(id,source,closed,finalized) VALUES ('agent:a','src',1,0),('agent:b','src',1,0)").run();
		store.db.prepare("INSERT INTO outbox(id,segment,body,bytes) VALUES ('e1','agent:a',?,2)").run(JSON.stringify({ idempotency_key: "e1", content: "x" }));
		// 送信待ちの残る agent:a は選ばれない。
		expect(store.db.prepare(READY_SEGMENT_SQL).get()).toMatchObject({ id: "agent:b" });
		const paths: string[] = [];
		const fetcher = (async (url: string | URL, init?: RequestInit) => {
			const path = new URL(String(url)).pathname; paths.push(path);
			const body = JSON.parse(String(init!.body));
			return Response.json(path.endsWith("/batch")
				? { results: body.episodes.map((ep: { idempotency_key: string }) => ({ idempotency_key: ep.idempotency_key })) }
				: { enqueued: true });
		}) as typeof fetch;
		// 一回目: e1 を送って確認を受け、空になった区間を一つ終わらせる(LIMIT 1)。
		await drain(store, fetcher, true);
		const finalized = () => store.db.prepare("SELECT id FROM segments WHERE finalized=1 ORDER BY id").all().map((row) => row.id);
		expect(store.db.prepare("SELECT COUNT(*) n FROM outbox").get()).toEqual({ n: 0 });
		expect(finalized()).toHaveLength(1);
		await drain(store, fetcher, true);
		expect(finalized()).toEqual(["agent:a", "agent:b"]);
		expect(paths.filter((path) => path.endsWith("/session-end"))).toHaveLength(2);
	});

	// 更新: 索引のない既存の保存先を開くと索引ができ、行は一つも変わらない。
	it("upgrade: opening a store without the index creates it and keeps every row", () => {
		const { dir, before } = legacy(500);
		const store = open(dir);
		expect(hasIndex(store.db)).toBe(true);
		expect(snapshot(store.db)).toEqual(before);
		expect(store.db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
	});

	// 既存: 索引がすでにあれば、作り直しても失敗せず、書き込みロックも要らない。
	it("idempotent: reopening with the index present succeeds, even while another process writes", () => {
		const { dir, path } = legacy(10);
		open(dir).close();
		const writer = new DatabaseSync(path); cleanup.push(() => writer.close());
		writer.exec("BEGIN IMMEDIATE");
		// 待ち時間 0: 書き込みが要るなら即座に busy で失敗するはず。
		const again = open(dir, 0);
		writer.exec("ROLLBACK");
		expect(indexes(again.db)).toHaveLength(1);
		expect(hasIndex(again.db)).toBe(true);
		again.close();
		const third = open(dir);
		expect(indexes(third.db)).toHaveLength(1);
	});

	// 境界値: 行のない outbox、および大きい outbox。どちらも索引ができ、件数は変わらない。
	it("boundary: an empty outbox and a large outbox both get the index with rows unchanged", () => {
		const empty = legacy(0, 0);
		const a = open(empty.dir);
		expect(hasIndex(a.db)).toBe(true);
		expect(snapshot(a.db)).toEqual(empty.before);

		const large = legacy(20_000, 50);
		const b = open(large.dir);
		expect(hasIndex(b.db)).toBe(true);
		expect(b.db.prepare("SELECT COUNT(*) n FROM outbox").get()).toEqual({ n: 20_000 });
		expect(snapshot(b.db)).toEqual(large.before);
		// 範囲の両端: 索引経由でも seq BETWEEN の端を含む。
		const rows = b.db.prepare(RECORD_PARTS_SQL).all("agent:seg-0", 1, 101).map((row) => row.id);
		expect(rows).toEqual(["ev-0", "ev-50", "ev-100"]);
	});

	// 失敗: 他プロセスが書き込み中で索引を作れないと、開くのは失敗し、何も変わらない。
	it("failure: a blocked index build fails the open and leaves the store unchanged", () => {
		const { dir, path, before } = legacy(100);
		const writer = new DatabaseSync(path); cleanup.push(() => writer.close());
		writer.exec("BEGIN IMMEDIATE");
		expect(() => new Store(dir, config, 0)).toThrow();
		writer.exec("ROLLBACK");
		expect(hasIndex(writer)).toBe(false);
		expect(snapshot(writer)).toEqual(before);
	});

	// 権限: 更新後も保存先は所有者だけが読み書きでき、索引は同じファイルに入る(新しいファイルはない)。
	it("permissions: the upgraded store stays owner-only and the index lives in the same file", () => {
		const { dir, path } = legacy(10);
		const store = open(dir);
		expect(hasIndex(store.db)).toBe(true);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(readdirSync(dirname(path)).filter((name) => !name.startsWith("capture.sqlite"))).toEqual([]);
	});

	// 同時実行と順序: 二つのプロセス相当が同時に古い保存先を開いても、両方成功し索引は一つ。
	it("concurrency: two opens racing on an old store both succeed with one index", async () => {
		const { dir, path, before } = legacy(1000);
		const writer = new DatabaseSync(path); cleanup.push(() => writer.close());
		writer.exec("BEGIN IMMEDIATE");
		const both = Promise.all([Store.opening(dir, config), Store.opening(dir, config)]);
		setTimeout(() => writer.exec("ROLLBACK"), 50);
		const [a, b] = await both;
		cleanup.push(() => a.close(), () => b.close());
		expect(indexes(a.db)).toHaveLength(1);
		expect(hasIndex(b.db)).toBe(true);
		expect(snapshot(b.db)).toEqual(before);
	});

	// 再試行: 一度失敗した開き直しでも、次の試行で索引ができる(IF NOT EXISTS なので重複しない)。
	it("retry: Store.opening waits out a writer and the next attempt creates the index", async () => {
		const { dir, path, before } = legacy(100);
		const writer = new DatabaseSync(path); cleanup.push(() => writer.close());
		writer.exec("BEGIN IMMEDIATE");
		let waits = 0;
		const opening = Store.opening(dir, config, () => { waits++; if (waits === 3) writer.exec("ROLLBACK"); });
		const store = await opening; cleanup.push(() => store.close());
		expect(waits).toBeGreaterThanOrEqual(3);
		expect(hasIndex(store.db)).toBe(true);
		expect(indexes(store.db)).toHaveLength(1);
		expect(snapshot(store.db)).toEqual(before);
	});
});
