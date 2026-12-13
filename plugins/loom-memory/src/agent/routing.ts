import { accountKey, credentialKey, readConfig, type Config } from "./config.js";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { collect } from "./collector.js";
import { captureLock } from "./capture-lock.js";
import { Store, type Source } from "./store.js";
import { resolveProject, writeProjectGraph, type Project } from "./project.js";

/** A tool could not tell which graph it is for. The message tells the agent what to pass;
 * it holds no credentials or content, so callers may show it as it is. */
export class RoutingError extends Error {
	override name = "RoutingError";
	/** ambiguous_cwd: the cwd's sessions went to more than one graph (`graphs`, `project`). */
	constructor(message: string, readonly kind: "receipt_not_found" | "ambiguous_cwd" | "scope_required",
		readonly detail: { project?: Project; graphs?: string[]; bindings?: Array<string | null> } = {}) { super(message); }
}

/** One code-unit ordering (locale-independent) for both arrays, so selection.graphs and
 * the status rows built from `bindings` always line up. */
function ambiguity(project: Project, graphs: Array<string | null>): { project: Project; graphs: string[]; bindings: Array<string | null> } {
	const bindings = graphs.sort((a, b) => { const x = a ?? "personal", y = b ?? "personal"; return x < y ? -1 : x > y ? 1 : 0; });
	return { project, graphs: bindings.map(graph => graph ?? "personal"), bindings };
}

function bind(base: Store, binding: Binding): void {
	base.db.prepare("INSERT INTO project_sessions(session,cwd,file,graph) VALUES (?,?,?,?)").run(binding.session, binding.cwd, binding.file, binding.graph);
}

export interface Scope { receipt?: string | undefined; cwd?: string | undefined; session?: string | undefined }
interface Binding extends Project { session: string }
interface Switch { id: string; session: string; from: string | null; graph: string | null; file: string; cwd: string; sources: Source[]; phase: "prepared" | "applied" }

/** The enrollment store owns the routing ledger. Each graph still has its own
 * durable cursor/outbox/receipt database. Bind once, then survive cwd/config edits,
 * process restarts and concurrent sessions without replaying a transcript elsewhere. */
export class Routing {
	private stores = new Map<string, Store>();
	private identity?: string;
	constructor(readonly home: string) {}
	private open(config: Config): Store {
		const key = accountKey(config);
		let store = this.stores.get(key);
		if (!store) { store = new Store(this.home, { ...config }); this.stores.set(key, store); }
		else Object.assign(store.config, config);
		return store;
	}
	async base(): Promise<Store> {
		const config = await readConfig(this.home);
		const identity = credentialKey(config);
		if (this.identity && this.identity !== identity) this.close();
		this.identity = identity;
		return this.open(config);
	}
	async all(): Promise<Store[]> {
		const base = await this.base();
		const rows = base.db.prepare("SELECT graph FROM project_sessions UNION SELECT NULLIF(graph,'') graph FROM project_graphs").all();
		return [...new Set([base, ...rows.map(row => this.open({ ...base.config, graph: (row.graph as string | null) ?? undefined }))])];
	}
	/** The stores of these session bindings only, opened exactly as select() opens a
	 * binding: null is no graph header (personal), which is not the enrollment store
	 * when config.json names a graph. A damaged database of another graph is never opened. */
	async only(bindings: ReadonlyArray<string | null>): Promise<Array<{ graph: string; store?: Store; error?: string }>> {
		const base = await this.base();
		return bindings.map(binding => {
			const graph = binding ?? "personal";
			try { return { graph, store: this.open({ ...base.config, graph: binding ?? undefined }) }; }
			catch { return { graph, error: "This graph's local database could not be opened." }; }
		});
	}
	async select(scope: Scope = {}): Promise<{ store: Store; project?: Project | undefined }> {
		const base = await this.base();
		if (scope.receipt) {
			for (const store of await this.all()) {
				const receipt = store.db.prepare("SELECT session FROM receipts WHERE id=?").get(scope.receipt);
				if (receipt) {
					const project = base.db.prepare("SELECT * FROM project_sessions WHERE session=?").get(receipt.session as string) as unknown as Binding | undefined;
					return { store, project: project ? { ...project, graph: store.config.graph ?? null } : undefined };
				}
			}
			throw new RoutingError("This Loom receipt was not found in the current account.", "receipt_not_found");
		}
		if (scope.session) {
			const project = base.transaction(() => {
				const { binding, existing } = this.binding(base, scope.session!, scope.cwd);
				if (!existing) bind(base, binding);
				return binding;
			});
			return { store: this.open({ ...base.config, graph: project.graph ?? undefined }), project };
		}
		if (scope.cwd) {
			const project = resolveProject(scope.cwd);
			// A cwd alone must not silently select a new graph for an existing session.
			const bindings = base.db.prepare("SELECT * FROM project_sessions WHERE cwd=?").all(project.cwd) as unknown as Binding[];
			const graphs = new Set(bindings.map(binding => binding.graph));
			if (graphs.size > 1) throw new RoutingError("Multiple Loom session graphs exist here. Pass the current turn's receipt to select its graph.", "ambiguous_cwd",
				ambiguity(project, [...graphs]));
			if (bindings[0]) project.graph = bindings[0].graph;
			return { store: this.open({ ...base.config, graph: bindings[0] || project.file ? project.graph ?? undefined : base.config.graph }), project };
		}
		if ((await this.all()).some(store => store !== base)) {
			throw new RoutingError("Pass the current Loom receipt or an absolute project cwd so the tool uses the correct .loom.yml graph.", "scope_required");
		}
		return { store: base };
	}
	/** The session's recorded binding, or the one it would get (not written). Sessions
	 * collected before project routing keep their original graph. */
	private binding(base: Store, session: string, cwd: string | undefined): { binding: Binding; existing: boolean } {
		const existing = base.db.prepare("SELECT * FROM project_sessions WHERE session=?").get(session) as unknown as Binding | undefined;
		if (existing) return { binding: existing, existing: true };
		const legacy = base.db.prepare("SELECT 1 FROM sources WHERE session=? UNION SELECT 1 FROM receipts WHERE session=? LIMIT 1").get(session, session);
		const selected = cwd ? resolveProject(cwd) : undefined;
		return { existing: false, binding: { session, cwd: cwd ?? "", file: selected?.file ?? null,
			graph: legacy || !selected?.file ? base.config.graph ?? null : selected.graph } };
	}
	/** Caller holds capture.lock. The journal makes partial cross-database progress
	 * restartable: target cursors are installed once, before their sources activate. */
	async recover(): Promise<void> {
		const base = await this.base();
		for (const row of base.db.prepare("SELECT value FROM graph_switches").all()) {
			const change = JSON.parse(row.value as string) as Switch;
			const old = this.open({ ...base.config, graph: change.from ?? undefined });
			const next = this.open({ ...base.config, graph: change.graph ?? undefined });
			if (change.phase === "prepared") {
				// Clearing the old path also fences pre-upgrade uploaders which do not
				// know the sealed column; the journal retains the original path.
				old.transaction(() => {
					for (const source of change.sources) {
						old.db.prepare("UPDATE sources SET sealed=1,ended=1,error=NULL,path='' WHERE id=?").run(source.id);
						old.db.prepare("UPDATE segments SET closed=1 WHERE source=?").run(source.id);
					}
				});
				next.transaction(() => {
					if (next.get(`switch:${change.id}`, false)) return;
					for (const source of change.sources) {
						const segment = `agent:${randomUUID()}`;
						next.db.prepare("INSERT INTO segments(id,source) VALUES (?,?)").run(segment, source.id);
						next.db.prepare(`INSERT INTO sources(id,session,path,offset,identity,tail_hash,segment,last_seen,ended,error,sealed,client_context,session_identity)
						 VALUES (?,?,?,?,?,?,?,?,0,NULL,1,?,?) ON CONFLICT(id) DO UPDATE SET offset=excluded.offset,
						 path=excluded.path,identity=excluded.identity,tail_hash=excluded.tail_hash,segment=excluded.segment,last_seen=excluded.last_seen,ended=0,checkpoint=0,error=NULL,sealed=1,
						 client_context=COALESCE(excluded.client_context,sources.client_context),
						 session_identity=COALESCE(excluded.session_identity,sources.session_identity)`)
						 .run(source.id, source.session, source.path, source.offset, source.identity, source.tail_hash, segment, Date.now(), source.client_context ?? null, source.session_identity ?? null);
					}
					next.set(`switch:${change.id}`, true);
				});
				writeProjectGraph(change.file, change.graph);
				base.transaction(() => {
					base.db.prepare("INSERT OR REPLACE INTO project_sessions(session,cwd,file,graph) VALUES (?,?,?,?)").run(change.session, change.cwd, change.file, change.graph);
					change.phase = "applied";
					base.db.prepare("UPDATE graph_switches SET value=? WHERE session=?").run(JSON.stringify(change), change.session);
				});
			}
			next.transaction(() => { for (const source of change.sources) next.db.prepare("UPDATE sources SET sealed=0 WHERE id=?").run(source.id); });
			base.db.prepare("DELETE FROM graph_switches WHERE session=?").run(change.session);
		}
	}
	/** `proceed` throws once the caller's answer has gone out (a tool deadline). It is
	 * checked once the capture lock is held, before catching up, while waiting for SQLite's
	 * write lock (polled, so the caller's deadline timer still fires), and last inside the
	 * write transaction that records the binding or journals the switch. Until then nothing
	 * of this call is written, so a call that runs past its answer leaves no binding and
	 * changes no graph. */
	async switchGraph(scope: Scope, graph: string | null, proceed: () => void = () => {}): Promise<unknown> {
		return captureLock(this.home, async () => {
			proceed();
			await this.recover();
			const base = await this.base();
			let session = scope.session;
			if (scope.receipt) {
				const selected = await this.select({ receipt: scope.receipt });
				session = selected.store.db.prepare("SELECT session FROM receipts WHERE id=? AND state='open'").get(scope.receipt)?.session as string | undefined;
			} else if (!session) await this.select(scope); // a cwd or scope that cannot be routed says so
			if (!session) throw new Error("Switching a running session requires its current receipt or session_id. Use cwd with session_id when recall was unavailable.");
			// Read only: a new session's binding is written with the outcome, below.
			const { binding, existing } = this.binding(base, session, scope.cwd);
			if (!binding.cwd && scope.cwd) Object.assign(binding, resolveProject(scope.cwd));
			if (!binding.cwd) throw new Error("Pass the absolute project cwd to establish .loom.yml before switching.");
			const current = this.open({ ...base.config, graph: binding.graph ?? undefined });
			const file = binding.file ?? join(binding.cwd, ".loom.yml");
			/** Inside the write transaction: select() binds a new session without the capture
			 * lock, so a binding read as missing may have been committed since. One identical
			 * to what this switch assumed changes nothing; any other means this switch's graph,
			 * cwd and sources are stale, and it stops before writing anything. */
			const unchanged = () => {
				proceed();
				if (existing) return true;
				const now = base.db.prepare("SELECT * FROM project_sessions WHERE session=?").get(session) as unknown as Binding | undefined;
				if (!now) return false;
				if (now.cwd !== binding.cwd || (now.file ?? null) !== (binding.file ?? null) || (now.graph ?? null) !== (binding.graph ?? null)) {
					throw new Error("This session started capturing to another graph while switching. Nothing was changed; retry the switch.");
				}
				return true;
			};
			proceed();
			if ((binding.graph ?? null) === graph) {
				// The binding is written first and .loom.yml last, so a failure before the
				// commit rolls back both; a commit that fails puts the file back as it was.
				const previous = existsSync(file) ? { bytes: readFileSync(file), mode: statSync(file).mode & 0o777 } : undefined;
				let written = false;
				try {
					await base.writeTransaction(() => {
						if (!unchanged()) bind(base, binding);
						base.db.prepare("UPDATE project_sessions SET file=? WHERE session=?").run(file, session);
						writeProjectGraph(file, graph);
						written = true;
					}, proceed);
				} catch (error) {
					if (written) {
						if (previous) writeFileSync(file, previous.bytes, { mode: previous.mode });
						else rmSync(file, { force: true });
					}
					throw error;
				}
				return { switched: false, graph: graph ?? "personal", file };
			}
			// Completed subagent sources stay with their original graph and drain there.
			const sources = current.sources().filter(source => !source.sealed && source.session === session);
			for (const source of sources) {
				// A bounded catch-up ensures we never skip old experience to switch quickly.
				for (let i = 0; i < 100; i++) {
					collect(current, source.id);
					const refreshed = current.db.prepare("SELECT * FROM sources WHERE id=?").get(source.id) as unknown as Source;
					Object.assign(source, refreshed);
					if (!source.path || !existsSync(source.path) || source.offset === statSync(source.path).size) break;
					if (source.error !== "Catching up with transcript.") throw new Error("Complete or repair the current transcript before switching; its cursor is retained.");
					if (i === 99) throw new Error("Transcript is still catching up. Retry the graph switch shortly.");
				}
			}
			const change: Switch = { id: randomUUID(), session, from: binding.graph, graph, file, cwd: binding.cwd, sources, phase: "prepared" };
			// Recovery rewrites the session's binding from the journal; a new session is bound
			// (to the graph it leaves) with the journal, so select() cannot bind it elsewhere.
			await base.writeTransaction(() => {
				if (!unchanged()) bind(base, binding);
				for (const destination of [change.from, graph]) base.db.prepare("INSERT OR IGNORE INTO project_graphs VALUES (?)").run(destination ?? "");
				base.db.prepare("INSERT INTO graph_switches VALUES (?,?)").run(session, JSON.stringify(change));
			}, proceed);
			await this.recover();
			return { switched: true, graph: graph ?? "personal", file, effective: "subsequent_capture", feedback: "existing_receipts_keep_original_graph" };
		});
	}
	close(): void { for (const store of this.stores.values()) store.close(); this.stores.clear(); }
}
