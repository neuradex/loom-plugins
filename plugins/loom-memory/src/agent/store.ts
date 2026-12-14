import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync, statSync, openSync, closeSync, readSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { accountKey, credentialRedactor, digest, type Config } from "./config.js";
import type { Redactor } from "./redact.js";
import { readSettings } from "./settings.js";

export interface Episode {
	idempotency_key: string;
	session_id: string;
	actor_type: "user" | "assistant" | "tool" | "system";
	type: string;
	content: string;
	metadata: Record<string, unknown>;
	created_at?: string;
}
export interface Source {
	id: string; session: string; path: string; offset: number; identity: string;
	segment: string; last_seen: number; ended: number; error: string | null; tail_hash: string; sealed: number;
	client_context: string | null;
	/** The session's declared agent and harness (session-identity.ts), as JSON. */
	session_identity: string | null;
}
export interface QueueRow { id: string; body: string; bytes: number; segment: string }
interface QueuedRow extends QueueRow { seq: number }

/** Cuts `text` into as many parts as `lengths` has, each in proportion to its
 * length there, without splitting a surrogate pair. */
function resplit(text: string, lengths: readonly number[]): string[] {
	const total = lengths.reduce((sum, length) => sum + length, 0) || 1;
	const parts: string[] = []; let start = 0; let covered = 0;
	for (const [index, length] of lengths.entries()) {
		covered += length;
		let end = index === lengths.length - 1 ? text.length : Math.min(text.length, Math.round(covered * text.length / total));
		if (end > start && end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
		end = Math.max(end, start);
		parts.push(text.slice(start, end)); start = end;
	}
	return parts;
}

interface FileStat {
	/** Exact `dev:ino`, from BigInt stats so NTFS ids above 2^53 stay distinct. */
	identity: string;
	/** The form collect() stores in sources.identity (numeric stats). It equals
	 * `identity` below 2^53; above that it is rounded and can name another file. */
	recorded: string;
	/** dev and ino are safe integers: no other id rounds to this one's recorded
	 * form. 2^53 itself is exact but is also what 2^53+1 rounds to. */
	unambiguous: boolean;
	size: number;
}
function fileStat(path: string): FileStat | undefined {
	try {
		const stat = statSync(path, { bigint: true });
		// Filesystems without stable file ids (SMB, FAT, some FUSE) report ino 0 for
		// every file; such a path keeps its own source, keyed by path.
		if (stat.ino === 0n) return undefined;
		const safe = BigInt(Number.MAX_SAFE_INTEGER);
		return { identity: `${stat.dev}:${stat.ino}`, recorded: `${Number(stat.dev)}:${Number(stat.ino)}`,
			unambiguous: stat.dev <= safe && stat.ino <= safe, size: Number(stat.size) };
	} catch { return undefined; }
}
/** Digest of the bytes before a cursor, which collect() records to detect a file
 * truncated and regrown in place. */
export function tailHash(fd: number, position: number): string {
	const tail = Buffer.alloc(Math.min(64, position));
	readSync(fd, tail, 0, tail.length, position - tail.length);
	return digest(tail.toString("base64"));
}
/** Whether collect() would continue this source's cursor on the file as it is now
 * rather than restart it at byte 0. */
function cursorHolds(source: Source, file: FileStat): boolean {
	if (source.identity !== file.recorded || source.offset > file.size) return false;
	if (!source.offset || !source.tail_hash) return true;
	try {
		const fd = openSync(source.path, "r");
		try { return tailHash(fd, source.offset) === source.tail_hash; } finally { closeSync(fd); }
	} catch { return false; }
}

/** SQLite transactions bind the source cursor to its durable outbox. A crash can
 * replay a record, but cannot advance a cursor past an event that was not queued. */
/** How long a write waits for another process's SQLite write lock. */
const WRITER_WAIT_MS = 3000;

const busy = (error: unknown) => ((error as { errcode?: number }).errcode ?? 0) % 256 === 5;
const pause = () => new Promise(resolve => setTimeout(resolve, 5));

/** Another process held this database's write lock when a transaction that does not wait
 * (Store.immediate) began. writeTransaction retries the whole of its own transaction on it. */
export class WriterBusy extends Error {
	override name = "WriterBusy";
	constructor() { super("Loom's local database is busy; retry shortly."); }
}

/** 分割記録の兄弟部分を引く質問。テストで質問計画を確かめるため公開する。 */
export const RECORD_PARTS_SQL = "SELECT seq,id,body,bytes,segment FROM outbox WHERE segment=? AND seq BETWEEN ? AND ? ORDER BY seq";

export class Store {
	readonly db: DatabaseSync;
	/** `initWaitMs` bounds SQLite's own (event-loop blocking) wait while the schema is set
	 * up; Store.opening passes 0 and polls instead. */
	constructor(readonly home: string, readonly config: Config, initWaitMs = WRITER_WAIT_MS) {
		const dir = join(home, "accounts", accountKey(config));
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		this.db = new DatabaseSync(join(dir, "capture.sqlite"));
		try { this.init(dir, initWaitMs); }
		catch (error) { try { this.db.close(); } catch { /* already closed */ } throw error; }
	}
	/** As the constructor, but a schema setup or migration that meets another process's
	 * write lock does not block the event loop: it is retried, for up to the usual 3 s (then
	 * WriterBusy), and `waiting` runs before every retry and may throw to give up. */
	static async opening(home: string, config: Config, waiting: () => void = () => {}): Promise<Store> {
		const until = Date.now() + WRITER_WAIT_MS;
		for (;;) {
			try { return new Store(home, config, 0); }
			catch (error) {
				if (!busy(error)) throw error;
				// Still contended after the usual wait: the same retryable error as every
				// other writer wait on this path, not SQLite's raw busy error.
				if (Date.now() >= until) throw new WriterBusy();
			}
			await pause();
			waiting();
		}
	}
	private init(dir: string, initWaitMs: number): void {
		chmodSync(join(dir, "capture.sqlite"), 0o600);
		this.db.exec(`
			PRAGMA busy_timeout=${initWaitMs}; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
			CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, session TEXT NOT NULL,
			 path TEXT NOT NULL, offset INTEGER NOT NULL DEFAULT 0, identity TEXT NOT NULL DEFAULT '', tail_hash TEXT NOT NULL DEFAULT '',
			 segment TEXT NOT NULL, last_seen INTEGER NOT NULL, ended INTEGER NOT NULL DEFAULT 0,
			 checkpoint INTEGER NOT NULL DEFAULT 0, error TEXT);
			CREATE TABLE IF NOT EXISTS segments (id TEXT PRIMARY KEY, source TEXT NOT NULL,
			 closed INTEGER NOT NULL DEFAULT 0, finalized INTEGER NOT NULL DEFAULT 0,
			 created_at INTEGER NOT NULL DEFAULT (unixepoch()*1000));
			CREATE TABLE IF NOT EXISTS outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT,
			 id TEXT UNIQUE NOT NULL, segment TEXT NOT NULL, body TEXT NOT NULL, bytes INTEGER NOT NULL,
			 queued_at INTEGER NOT NULL DEFAULT (unixepoch()*1000));
			-- drain() の「未送信イベントの残る区間か」と recordParts() の兄弟検索は segment で引く。
			-- 索引がないと毎回 outbox 全体を走査するため、開くたびに用意する(既存の保存先も更新時にここで得る)。
			-- 二次索引は rowid(=seq)を含むので、segment=? AND seq BETWEEN も同じ索引で絞れる。
			CREATE INDEX IF NOT EXISTS outbox_segment ON outbox(segment);
			CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, session TEXT NOT NULL,
			 context TEXT NOT NULL, offered TEXT NOT NULL, picked TEXT, state TEXT NOT NULL DEFAULT 'open');
			CREATE TABLE IF NOT EXISTS project_sessions (session TEXT PRIMARY KEY, cwd TEXT NOT NULL, file TEXT, graph TEXT);
			CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS bug_report_drafts (id TEXT PRIMARY KEY, payload TEXT NOT NULL,
			 state TEXT NOT NULL, result TEXT, expires INTEGER NOT NULL);
		`);
		this.addSourceColumn("sealed", "INTEGER NOT NULL DEFAULT 0");
		this.addSourceColumn("client_context", "TEXT");
		this.addSourceColumn("session_identity", "TEXT");
		this.addColumn("segments", "session_identity", "TEXT");
		// Where a session's graph came from (graph-source.ts); NULL for bindings made before.
		this.addColumn("project_sessions", "source", "TEXT");
		// The session's cwd at its latest hook, when it moved from `cwd`: receiptless tool
		// calls there follow the session's binding, as its hooks do.
		this.addColumn("project_sessions", "last_cwd", "TEXT");
		this.db.exec("CREATE TABLE IF NOT EXISTS project_graphs (graph TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS graph_switches (session TEXT PRIMARY KEY, value TEXT NOT NULL)");
		this.db.exec(`PRAGMA busy_timeout=${WRITER_WAIT_MS}`);
	}
	/** Concurrent hook processes may open a pre-migration store at the same time. */
	private addSourceColumn(name: string, definition: string): void { this.addColumn("sources", name, definition); }
	private addColumn(table: string, name: string, definition: string): void {
		const exists = () => this.db.prepare(`PRAGMA table_info(${table})`).all().some(row => row.name === name);
		if (exists()) return;
		try { this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`); }
		catch (error) { if (!exists()) throw error; }
	}
	close(): void { this.db.close(); }
	/** Scrubs this plugin's own credentials and OAuth-shaped values from captured text. */
	redactor(): Redactor { return credentialRedactor(this.home, this.config); }
	transaction<T>(fn: () => T): T {
		this.db.exec("BEGIN IMMEDIATE");
		return this.finish(fn);
	}
	/** As transaction(), but SQLite's writer wait does not block the event loop: the write
	 * lock is polled (each attempt with no busy wait of its own) for up to the usual
	 * 3 s, so a caller's deadline timer still fires while another process writes.
	 * `waiting` runs before every retry and may throw to give up; nothing is written then.
	 * A WriterBusy thrown by `fn` (another database's Store.immediate) rolls this
	 * transaction back and retries it the same way. */
	async writeTransaction<T>(fn: () => T, waiting: () => void = () => {}): Promise<T> {
		const until = Date.now() + WRITER_WAIT_MS;
		for (;;) {
			if (this.begin()) {
				try { return this.finish(fn); }
				catch (error) { if (!(error instanceof WriterBusy) || Date.now() >= until) throw error; }
			} else if (Date.now() >= until) throw new WriterBusy();
			await pause();
			waiting();
		}
	}
	/** A transaction that does not wait for the write lock: WriterBusy when another
	 * process holds it. For a write nested in another database's writeTransaction. */
	immediate<T>(fn: () => T): T {
		if (!this.begin()) throw new WriterBusy();
		return this.finish(fn);
	}
	/** BEGIN IMMEDIATE without SQLite's busy wait: false when another process writes. */
	private begin(): boolean {
		this.db.exec("PRAGMA busy_timeout=0");
		try { this.db.exec("BEGIN IMMEDIATE"); return true; }
		catch (error) { if (!busy(error)) throw error; return false; }
		finally { this.db.exec(`PRAGMA busy_timeout=${WRITER_WAIT_MS}`); }
	}
	private finish<T>(fn: () => T): T {
		try { const result = fn(); this.db.exec("COMMIT"); return result; }
		catch (error) { this.db.exec("ROLLBACK"); throw error; }
	}
	get<T>(key: string, fallback: T): T {
		const row = this.db.prepare("SELECT value FROM settings WHERE key=?").get(key);
		return row ? JSON.parse(row.value as string) as T : fallback;
	}
	set(key: string, value: unknown): void {
		this.db.prepare("INSERT OR REPLACE INTO settings VALUES (?,?)").run(key, JSON.stringify(value));
	}
	/** One source per transcript file in a host session. Orca's profile homes reach
	 * ~/.claude/projects through a symlink, so a session that moves profile reports
	 * another path for the same file: that path reuses the source and its cursor
	 * instead of re-reading the file from byte 0. The id scheme is unchanged so that
	 * existing sources keep their cursors. */
	source(session: string, path: string, context?: string, identity?: string | null): Source {
		const id = digest(JSON.stringify([session, path]));
		return this.transaction(() => {
			const existing = this.db.prepare("SELECT * FROM sources WHERE id=?").get(id) as unknown as Source | undefined;
			if (existing && !existing.sealed) return this.identify(this.tag(existing, context), identity);
			const alias = path ? this.alias(session, id, path) : undefined;
			if (alias) return this.identify(this.tag(alias, context), identity);
			// A source sealed by a graph switch stays sealed.
			if (existing) return existing;
			const segment = `agent:${randomUUID()}`;
			this.db.prepare("INSERT INTO sources(id,session,path,segment,last_seen,client_context,session_identity) VALUES (?,?,?,?,?,?,?)")
				.run(id, session, path, segment, Date.now(), context ?? null, identity ?? null);
			this.db.prepare("INSERT INTO segments(id,source) VALUES (?,?)").run(segment, id);
			return this.db.prepare("SELECT * FROM sources WHERE id=?").get(id) as unknown as Source;
		});
	}
	/** The session's live source for the same file as `path`, by its current path or
	 * by the identity its last read recorded. When its stored path no longer names
	 * that file (the profile directory it went through was removed), the source
	 * follows the file to `path`, so the stored path always names the file its
	 * cursor describes. */
	private alias(session: string, id: string, path: string): Source | undefined {
		const target = fileStat(path);
		if (!target) return undefined;
		for (const source of this.db.prepare("SELECT * FROM sources WHERE session=? AND id<>? AND sealed=0 AND path<>'' ORDER BY offset DESC")
			.all(session, id) as unknown as Source[]) {
			if (fileStat(source.path)?.identity === target.identity) return source;
			// A rounded recorded identity cannot tell this file from its neighbours.
			if (!target.unambiguous || source.identity !== target.recorded) continue;
			this.db.prepare("UPDATE sources SET path=? WHERE id=?").run(path, source.id);
			return { ...source, path };
		}
		return undefined;
	}
	/** Sessions that started before 0.4.1 are labelled on their next hook. */
	private tag(source: Source, context?: string): Source {
		if (!context || source.client_context) return source;
		this.db.prepare("UPDATE sources SET client_context=? WHERE id=?").run(context, source.id);
		return { ...source, client_context: context };
	}
	/** A source's identity is fixed by its first valid declaration. A later hook that
	 * declares nothing, part of it, or something else leaves it as it is; a different
	 * value is noted on stderr (never on stdout, which carries hook output). */
	private identify(source: Source, identity?: string | null): Source {
		if (!identity || source.session_identity === identity) return source;
		if (source.session_identity) {
			process.stderr.write("loom-memory: this session already declared its agent; a different declaration was ignored.\n");
			return source;
		}
		this.db.prepare("UPDATE sources SET session_identity=? WHERE id=?").run(identity, source.id);
		return { ...source, session_identity: identity };
	}
	/** Stores written before 0.4.1 can hold two live sources for one transcript file,
	 * both polled forever and each uploading every line. Keep the furthest cursor that
	 * is valid for the file as it is now, and seal the rest the way a graph switch
	 * does: rows they already queued still upload and their segments still receive a
	 * session-end, but no line is read a second time. */
	collapseDuplicateSources(): number {
		return this.transaction(() => {
			const sessions = this.db.prepare("SELECT session FROM sources WHERE sealed=0 AND path<>'' GROUP BY session HAVING count(*)>1")
				.all() as Array<{ session: string }>;
			let sealed = 0;
			for (const { session } of sessions) {
				const groups = new Map<string, { file: FileStat; sources: Source[] }>();
				for (const source of this.db.prepare("SELECT * FROM sources WHERE session=? AND sealed=0 AND path<>''").all(session) as unknown as Source[]) {
					const file = fileStat(source.path);
					if (file) groups.set(file.identity, { file, sources: [...groups.get(file.identity)?.sources ?? [], source] });
				}
				for (const { file, sources: group } of groups.values()) {
					// A cursor recorded for another generation of the file restarts at byte 0.
					const rank = (source: Source) => [cursorHolds(source, file) ? 1 : 0, source.offset] as const;
					const keep = group.reduce((best, source) => {
						const [valid, offset] = rank(source); const [bestValid, bestOffset] = rank(best);
						return valid > bestValid || (valid === bestValid && offset > bestOffset) ? source : best;
					});
					for (const source of group.filter(source => source.id !== keep.id)) {
						this.db.prepare("UPDATE sources SET sealed=1,ended=1,error=NULL,path='' WHERE id=?").run(source.id);
						this.db.prepare("UPDATE segments SET closed=1 WHERE source=?").run(source.id);
						sealed++;
					}
				}
			}
			return sealed;
		});
	}
	sources(): Source[] {
		return this.db.prepare("SELECT * FROM sources").all() as unknown as Source[];
	}
	/** Called inside the cursor transaction. Closed ingestion segments are immutable;
 * resumed host sessions get another segment while metadata retains the host id. */
	append(source: Source, event: Omit<Episode, "session_id">): void {
		if (source.sealed) throw new Error("This capture source belongs to an earlier graph segment.");
		if (this.db.prepare("SELECT 1 FROM outbox WHERE id=?").get(event.idempotency_key)) return;
		const closed = this.db.prepare("SELECT closed FROM segments WHERE id=?").get(source.segment);
		if (closed?.closed) {
			source.segment = `agent:${randomUUID()}`;
			this.db.prepare("INSERT INTO segments(id,source) VALUES (?,?)").run(source.segment, source.id);
			this.db.prepare("UPDATE sources SET segment=?,ended=0 WHERE id=?").run(source.segment, source.id);
		}
		const body = JSON.stringify({ ...event, session_id: source.segment });
		const bytes = Buffer.byteLength(body);
		const pending = this.get("queueBytes", 0);
		if (pending + bytes > this.config.maxQueueBytes) {
			throw new Error("Capture queue is full. Source cursor retained; free disk space or restore uploads, then flush. No event was sampled away.");
		}
		this.db.prepare("INSERT OR IGNORE INTO outbox(id,segment,body,bytes) VALUES (?,?,?,?)")
			.run(event.idempotency_key, source.segment, body, bytes);
		this.set("queueBytes", pending + bytes);
		// The segment keeps the identity its episodes carried, for its session-end:
		// a later rename, or the source's identity in another graph, cannot change it.
		const identity = event.metadata.session_identity;
		if (identity) this.db.prepare("UPDATE segments SET session_identity=? WHERE id=?").run(JSON.stringify(identity), source.segment);
		this.db.prepare("UPDATE sources SET last_seen=?,error=NULL WHERE id=?").run(Date.now(), source.id);
	}
	markEnded(session: string): void {
		this.db.prepare("UPDATE sources SET ended=1 WHERE session=?").run(session);
	}
	closeIdleSegments(now = Date.now()): void {
		// Only close after the collector has caught up (the caller checks the file).
		this.db.prepare(`UPDATE segments SET closed=1 WHERE id IN
		 (SELECT source.segment FROM sources source JOIN segments segment ON segment.id=source.segment
		 WHERE source.error IS NULL AND (source.ended=1 OR source.last_seen<?
		 OR (source.checkpoint=1 AND segment.created_at<?)))`)
			.run(now - this.config.segmentIdleMs, now - this.config.segmentMaxMs);
	}
	batch(): QueueRow[] {
		const select = () => this.db.prepare("SELECT seq,id,body,bytes,segment FROM outbox ORDER BY seq LIMIT ?")
			.all(this.config.batchEvents) as unknown as QueuedRow[];
		let rows = select();
		if (this.scrubQueued(rows)) rows = select();
		const batch: QueueRow[] = []; let bytes = Buffer.byteLength('{"episodes":[]}');
		for (const { seq: _, ...row } of rows) {
			if (bytes + row.bytes + 1 > this.config.batchBytes) break;
			batch.push(row); bytes += row.bytes + 1;
		}
		return batch;
	}
	/** Rows queued before 0.4.5, or before a credential was known, are scrubbed when
	 * they reach the head of the upload queue, and the stored copy is replaced so the
	 * outbox stops holding it. The parts of a split record are scrubbed together, so
	 * a credential that straddles two parts is found too. Returns whether any row changed. */
	private scrubQueued(rows: QueuedRow[]): boolean {
		const redactor = this.redactor();
		const done = new Set<string>(); let changed = false;
		for (const row of rows) {
			if (done.has(row.id)) continue;
			const group = this.recordParts(row);
			for (const part of group) done.add(part.row.id);
			const contents = group.map((part) => part.episode.content);
			const joined = contents.join("");
			const clean = group.length > 1 ? redactor.text(joined) : joined;
			const pieces = clean === joined ? contents : resplit(clean, contents.map((content) => content.length));
			for (const [index, { row: queued, episode }] of group.entries()) {
				const body = redactor.json(pieces[index] === episode.content ? queued.body : JSON.stringify({ ...episode, content: pieces[index] }));
				if (body !== queued.body) { this.replaceQueued(queued, body); changed = true; }
			}
		}
		return changed;
	}
	/** The queued parts of the record `row` belongs to, in part order: appendRecord
	 * queues them in one transaction, so they sit at consecutive sequence numbers. */
	private recordParts(row: QueuedRow): Array<{ row: QueuedRow; episode: Episode }> {
		let episode: Episode;
		try { episode = JSON.parse(row.body) as Episode; } catch { return [{ row, episode: { content: "" } as Episode }]; }
		const { record_id: record, part, parts } = episode.metadata ?? {};
		if (typeof episode.content !== "string" || typeof record !== "string" || typeof part !== "number" || typeof parts !== "number" || parts < 2) {
			return [{ row, episode: typeof episode.content === "string" ? episode : { ...episode, content: "" } }];
		}
		const siblings = this.db.prepare(RECORD_PARTS_SQL)
			.all(row.segment, row.seq - (part - 1), row.seq + (parts - part)) as unknown as QueuedRow[];
		return siblings.flatMap((sibling) => {
			try {
				const parsed = JSON.parse(sibling.body) as Episode;
				return parsed.metadata?.record_id === record && typeof parsed.content === "string" ? [{ row: sibling, episode: parsed }] : [];
			} catch { return []; }
		}).sort((a, b) => Number(a.episode.metadata.part) - Number(b.episode.metadata.part));
	}
	private replaceQueued(row: QueuedRow, body: string): void {
		const bytes = Buffer.byteLength(body);
		this.transaction(() => {
			const result = this.db.prepare("UPDATE outbox SET body=?,bytes=? WHERE id=? AND body=?").run(body, bytes, row.id, row.body);
			if (result.changes) this.set("queueBytes", this.get("queueBytes", 0) - row.bytes + bytes);
		});
	}
	ack(rows: QueueRow[]): void {
		this.transaction(() => {
			for (const row of rows) this.db.prepare("DELETE FROM outbox WHERE id=?").run(row.id);
			this.set("queueBytes", this.get("queueBytes", 0) - rows.reduce((n, row) => n + row.bytes, 0));
		});
	}
	status(): Record<string, unknown> {
		return {
			...readSettings(this.home),
			recall: this.get("recall", { status: "not_attempted" }),
			queue: this.db.prepare("SELECT COUNT(*) events,COALESCE(SUM(bytes),0) bytes,MIN(queued_at) oldest_queued_at FROM outbox").get(),
			sources: this.db.prepare("SELECT COUNT(*) total,SUM(error IS NOT NULL) blocked FROM sources").get(),
			blockedSources: this.db.prepare("SELECT id,offset,error FROM sources WHERE error IS NOT NULL LIMIT 20").all(),
			segments: this.db.prepare("SELECT COUNT(*) pending FROM segments WHERE closed=1 AND finalized=0").get(),
			delivery: this.get("delivery", {}),
			metrics: this.get("metrics", {}),
			usage: this.db.prepare("SELECT state,COUNT(*) count FROM receipts GROUP BY state").all(),
		};
	}
}
