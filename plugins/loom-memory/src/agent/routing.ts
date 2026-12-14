import { accountKey, credentialKey, readConfig, type Config } from "./config.js";
import { isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { collectWaiting } from "./collector.js";
import { captureLock } from "./capture-lock.js";
import { Store, type Source } from "./store.js";
import { projectFileSnapshot, resolveProject, writeProjectGraph, type Project } from "./project.js";
import { decideGraph, ledgerKey, pinsPersonal, resolves, type GraphDecision, type GraphSource } from "./graph-source.js";

/** A tool could not tell which graph it is for. The message tells the agent what to pass;
 * it holds no credentials or content, so callers may show it as it is. */
export class RoutingError extends Error {
	override name = "RoutingError";
	/** ambiguous_cwd: the cwd's sessions went to more than one graph (`graphs`, `project`). */
	constructor(message: string, readonly kind: "receipt_not_found" | "ambiguous_cwd" | "scope_required",
		readonly detail: { project?: Project; graphs?: string[]; bindings?: Array<string | null> } = {}) { super(message); }
}

/** Re-reads a source after one catch-up read: true once its cursor is at the end of its
 * transcript (or the transcript is gone). Throws when it stopped for another reason, or
 * after the 100th read still behind: each read has committed by then, so a retry starts
 * where this one stopped. */
function caughtUp(store: Store, source: Source, read: number): boolean {
	Object.assign(source, store.db.prepare("SELECT * FROM sources WHERE id=?").get(source.id) as unknown as Source);
	if (!source.path || !existsSync(source.path) || source.offset === statSync(source.path).size) return true;
	if (source.error !== "Catching up with transcript.") throw new Error("Complete or repair the current transcript before switching; its cursor is retained.");
	if (read >= 99) throw new Error("Transcript is still catching up. What was read so far is kept, so retrying the graph switch continues from there.");
	return false;
}

/** One code-unit ordering (locale-independent) for both arrays, so selection.graphs and
 * the status rows built from `bindings` always line up. */
function ambiguity(project: Project, graphs: Array<string | null>): { project: Project; graphs: string[]; bindings: Array<string | null> } {
	const bindings = graphs.sort((a, b) => { const x = a ?? "personal", y = b ?? "personal"; return x < y ? -1 : x > y ? 1 : 0; });
	return { project, graphs: bindings.map(graph => graph ?? "personal"), bindings };
}

/** Where a recorded binding's graph came from; one made before sources were recorded is
 * read as before: the .loom.yml it found, or else the account default. */
export function sourceOf(binding: { file: string | null; source?: GraphSource | null }): GraphSource {
	return binding.source ?? (binding.file ? ".loom.yml" : "default");
}

/** The .loom.yml that pins `cwd` now, for describing an ambiguous directory; none when it cannot be read. */
function livePin(cwd: string): Project | undefined {
	try { return resolveProject(cwd); } catch { return undefined; }
}

function bind(base: Store, binding: Binding): void {
	base.db.prepare("INSERT INTO project_sessions(session,cwd,file,graph,source) VALUES (?,?,?,?,?)").run(binding.session, binding.cwd, binding.file, binding.graph, binding.source ?? null);
}

export interface Scope { receipt?: string | undefined; cwd?: string | undefined; session?: string | undefined }
/** `source` is null on a binding made before sources were recorded. */
/** As GraphSource, and "receiptless": a tool call with only a cwd that was given personal memory
 * because its answer would have depended on LOOM_MEMORY_GRAPH (see select()). */
export type RoutedSource = GraphSource | "receiptless";
export const RECEIPTLESS_NOTE = "Without the current turn's receipt, a lookup here would depend on LOOM_MEMORY_GRAPH (or on a session it routed, or on a path that does not resolve), so it uses personal memory. Pass the receipt to use the session's own graph.";

export interface Binding extends Project { session: string; source?: GraphSource | null; last_cwd?: string | null }
interface Switch { id: string; session: string; from: string | null; graph: string | null; file: string; cwd: string; sources: Source[]; phase: "prepared" | "applied" }

/** The enrollment store owns the routing ledger. Each graph still has its own
 * durable cursor/outbox/receipt database. Bind once, then survive cwd/config edits,
 * process restarts and concurrent sessions without replaying a transcript elsewhere. */
export class Routing {
	private stores = new Map<string, Store>();
	private identity?: string;
	/** `env` holds LOOM_MEMORY_GRAPH and LOOM_MEMORY_GRAPH_ROOT (see graph-source.ts). */
	constructor(readonly home: string, readonly env: NodeJS.ProcessEnv = process.env) {}
	private open(config: Config): Store {
		const key = accountKey(config);
		let store = this.stores.get(key);
		if (!store) { store = new Store(this.home, { ...config }); this.stores.set(key, store); }
		else Object.assign(store.config, config);
		return store;
	}
	/** As open(), but a store set up for the first time (schema, migrations) polls for
	 * another process's write lock instead of blocking the event loop; `waiting` runs
	 * before every retry and may throw (a deadline). */
	private async opening(config: Config, waiting: () => void): Promise<Store> {
		const key = accountKey(config);
		let store = this.stores.get(key);
		if (!store) {
			const opened = await Store.opening(this.home, { ...config }, waiting);
			store = this.stores.get(key);
			if (store) opened.close();
			else { store = opened; this.stores.set(key, store); }
		}
		Object.assign(store.config, config);
		return store;
	}
	/** `waiting`, when given, makes opening a store poll (see opening()). */
	async base(waiting?: () => void): Promise<Store> {
		const config = await readConfig(this.home);
		const identity = credentialKey(config);
		if (this.identity && this.identity !== identity) this.close();
		this.identity = identity;
		return waiting ? this.opening(config, waiting) : this.open(config);
	}
	async all(waiting?: () => void): Promise<Store[]> {
		const base = await this.base(waiting);
		const rows = base.db.prepare("SELECT graph FROM project_sessions UNION SELECT NULLIF(graph,'') graph FROM project_graphs").all();
		const configs = rows.map(row => ({ ...base.config, graph: (row.graph as string | null) ?? undefined }));
		const stores: Store[] = [];
		for (const config of configs) stores.push(waiting ? await this.opening(config, waiting) : this.open(config));
		return [...new Set([base, ...stores])];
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
	async select(scope: Scope = {}, waiting?: () => void): Promise<{ store: Store; project?: (Project & { source?: RoutedSource | null; note?: string }) | undefined }> {
		const base = await this.base(waiting);
		if (scope.receipt) {
			for (const store of await this.all(waiting)) {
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
				else if (scope.cwd && isAbsolute(scope.cwd)) {
					const now = ledgerKey(scope.cwd);
					if (now !== (binding.last_cwd ?? binding.cwd)) {
						base.db.prepare("UPDATE project_sessions SET last_cwd=? WHERE session=?").run(now, binding.session);
						binding.last_cwd = now;
					}
				}
				return binding;
			});
			return { store: this.open({ ...base.config, graph: project.graph ?? undefined }), project };
		}
		if (scope.cwd) {
			if (!isAbsolute(scope.cwd)) throw new Error("Loom needs an absolute project cwd.");
			const cwd = ledgerKey(scope.cwd);
			// What a new session here would get. A variable that is not a slug does not change
			// where pins are, so the pins are still found with an empty (valid) value; any other
			// failure (a broken .loom.yml) is a doubt, and doubt keeps the folder personal.
			let decided: GraphDecision | undefined, failure: unknown, pinned: boolean;
			try { decided = decideGraph(scope.cwd, this.env); pinned = pinsPersonal(decided); }
			catch (error) {
				failure = error;
				try { pinned = this.env.LOOM_MEMORY_GRAPH === undefined || pinsPersonal(decideGraph(scope.cwd, { ...this.env, LOOM_MEMORY_GRAPH: "" })); }
				catch { pinned = true; }
			}
			// A cwd alone must not silently select a new graph for an existing session: the
			// sessions that started here or whose latest hook ran here decide, with the graph
			// their hooks use (the stored one, not today's .loom.yml, environment or config.json).
			// In a folder a .loom.yml keeps personal, only personal sessions count: a session
			// that moved here keeps capturing to its graph, but a tool call here never opens it.
			const matching = base.db.prepare("SELECT * FROM project_sessions WHERE cwd=? OR last_cwd=?").all(cwd, cwd) as unknown as Binding[];
			// Cut (owner rule, 2026-12-14): a receiptless lookup never answers a graph that comes from
			// the environment. When its answer would depend on LOOM_MEMORY_GRAPH (the decision here,
			// a session the variable routed, a variable that does not parse, or a path whose realpath
			// fails while the variable is set), it uses personal memory. With a receipt (hooks inject
			// one every turn) a call keeps the session's graph.
			const variable = this.env.LOOM_MEMORY_GRAPH !== undefined;
			if (decided?.source === "env" || matching.some(binding => binding.source === "env") || (variable && (failure !== undefined || !resolves(scope.cwd)))) {
				const personal = { ...base.config, graph: undefined };
				return { store: waiting ? await this.opening(personal, waiting) : this.open(personal),
					project: { cwd, file: decided?.file ?? null, graph: null, source: "receiptless", note: RECEIPTLESS_NOTE } };
			}
			const bindings = matching.filter(binding => !pinned || binding.graph === null);
			const graphs = new Set(bindings.map(binding => binding.graph));
			const recorded = bindings[0] && { cwd, file: bindings[0].file, graph: bindings[0].graph, source: sourceOf(bindings[0]) };
			if (graphs.size > 1) throw new RoutingError("Multiple Loom session graphs exist here. Pass the current turn's receipt to select its graph.", "ambiguous_cwd",
				ambiguity(livePin(cwd) ?? { cwd, file: recorded!.file, graph: recorded!.graph }, [...graphs]));
			let routed: Project & { source: GraphSource; note?: string };
			if (recorded) {
				// The decision only explains the binding, when they agree.
				routed = decided?.note && decided.source === recorded.source && decided.graph === recorded.graph ? { ...recorded, note: decided.note } : recorded;
			} else if (decided) routed = decided; // a new session here would be routed so
			else throw failure;
			const config = { ...base.config, graph: !recorded && routed.source === "default" ? base.config.graph : routed.graph ?? undefined };
			return { store: waiting ? await this.opening(config, waiting) : this.open(config), project: routed };
		}
		if ((await this.all(waiting)).some(store => store !== base)) {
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
		// A legacy session keeps the account default whatever the environment says.
		const selected = !cwd ? undefined : legacy ? { ...resolveProject(cwd), source: "default" as const } : decideGraph(cwd, this.env);
		const source: GraphSource = legacy || !selected ? "default" : selected.source;
		return { existing: false, binding: { session, cwd: cwd ? ledgerKey(cwd) : "", file: selected?.file ?? null, source,
			graph: source === "default" ? base.config.graph ?? null : selected!.graph } };
	}
	/** Caller holds capture.lock. The journal makes partial cross-database progress
	 * restartable: target cursors are installed once, before their sources activate. No
	 * wait for another process's SQLite write lock blocks the event loop: each is polled,
	 * and `waiting` runs before every retry and may throw (a deadline) to stop; what was
	 * not done yet is done by the next recovery. */
	async recover(waiting: () => void = () => {}): Promise<void> {
		const base = await this.base(waiting);
		for (const row of base.db.prepare("SELECT value FROM graph_switches").all()) {
			const change = JSON.parse(row.value as string) as Switch;
			const old = await this.opening({ ...base.config, graph: change.from ?? undefined }, waiting);
			const next = await this.opening({ ...base.config, graph: change.graph ?? undefined }, waiting);
			if (change.phase === "prepared") {
				// Clearing the old path also fences pre-upgrade uploaders which do not
				// know the sealed column; the journal retains the original path.
				await old.writeTransaction(() => {
					for (const source of change.sources) {
						old.db.prepare("UPDATE sources SET sealed=1,ended=1,error=NULL,path='' WHERE id=?").run(source.id);
						old.db.prepare("UPDATE segments SET closed=1 WHERE source=?").run(source.id);
					}
				}, waiting);
				await next.writeTransaction(() => {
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
				}, waiting);
				writeProjectGraph(change.file, change.graph);
				await base.writeTransaction(() => {
					// An upsert, not a replace: the session's last_cwd stays, so receiptless calls where
					// it now runs follow the switched graph before its next hook.
					base.db.prepare(`INSERT INTO project_sessions(session,cwd,file,graph,source) VALUES (?,?,?,?,'.loom.yml')
					 ON CONFLICT(session) DO UPDATE SET cwd=excluded.cwd,file=excluded.file,graph=excluded.graph,source=excluded.source`).run(change.session, change.cwd, change.file, change.graph);
					change.phase = "applied";
					base.db.prepare("UPDATE graph_switches SET value=? WHERE session=?").run(JSON.stringify(change), change.session);
				}, waiting);
			}
			await next.writeTransaction(() => { for (const source of change.sources) next.db.prepare("UPDATE sources SET sealed=0 WHERE id=?").run(source.id); }, waiting);
			await base.writeTransaction(() => base.db.prepare("DELETE FROM graph_switches WHERE session=?").run(change.session), waiting);
		}
	}
	/** `proceed` throws once the caller's answer has gone out (a tool deadline). It is
	 * checked once the capture lock is held, while recovering, before and inside every
	 * catch-up read, while waiting for SQLite's write lock (polled, so the caller's deadline
	 * timer still fires), and last inside the write transaction that records the binding or
	 * journals the switch. A call that runs past its answer changes no graph and writes no
	 * binding after it: the only thing it may have committed is, before the deadline, a new
	 * session's binding to the graph it is already captured to, and the catch-up reads of
	 * that graph, which capture would make anyway. */
	async switchGraph(scope: Scope, graph: string | null, proceed: () => void = () => {}): Promise<unknown> {
		return captureLock(this.home, async () => {
			proceed();
			await this.recover(proceed);
			const base = await this.base(proceed);
			let session = scope.session;
			if (scope.receipt) {
				const selected = await this.select({ receipt: scope.receipt }, proceed);
				session = selected.store.db.prepare("SELECT session FROM receipts WHERE id=? AND state='open'").get(scope.receipt)?.session as string | undefined;
			} else if (!session) await this.select(scope, proceed); // a cwd or scope that cannot be routed says so
			if (!session) throw new Error("Switching a running session requires its current receipt or session_id. Use cwd with session_id when recall was unavailable.");
			// Read only: a new session's binding is written with the outcome, below.
			const { binding, existing } = this.binding(base, session, scope.cwd);
			if (!binding.cwd && scope.cwd) Object.assign(binding, resolveProject(scope.cwd), { cwd: ledgerKey(scope.cwd) });
			if (!binding.cwd) throw new Error("Pass the absolute project cwd to establish .loom.yml before switching.");
			const current = await this.opening({ ...base.config, graph: binding.graph ?? undefined }, proceed);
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
				// commit rolls back both; a commit that fails puts the file back as it was
				// when it was written (taken after the wait for the write lock, so an edit
				// made during that wait is kept).
				let snapshot: ReturnType<typeof projectFileSnapshot> | undefined;
				try {
					await base.writeTransaction(() => {
						snapshot = undefined;
						if (!unchanged()) bind(base, binding);
						base.db.prepare("UPDATE project_sessions SET file=?,source='.loom.yml' WHERE session=?").run(file, session);
						snapshot = projectFileSnapshot(file);
						snapshot.written(writeProjectGraph(file, graph));
					}, proceed);
				} catch (error) {
					snapshot?.undo();
					throw error;
				}
				return { switched: false, graph: graph ?? "personal", file, ...this.envNote(binding.cwd) };
			}
			// Completed subagent sources stay with their original graph and drain there.
			const sources = current.sources().filter(source => !source.sealed && source.session === session);
			// A bounded catch-up ensures we never skip old experience to switch quickly. Its
			// reads commit as they go, against an accepted binding: a session with no binding
			// yet (a legacy source, or one already in its project graph's store) is bound
			// first, to the graph it is already captured to, in a write transaction that runs
			// the conflicting-binding check and the deadline check. That is the binding the
			// session's own capture records; it changes no graph. So nothing is committed for
			// a binding that turns out to be another's, a retry after the read cap continues
			// where this call stopped, and each read is its own transaction that checks the
			// clock before it reads and before it commits, with the event loop let go between
			// reads so the deadline timer can fire.
			let bound = existing;
			if (!bound && sources.length) {
				await base.writeTransaction(() => { if (!unchanged()) bind(base, binding); }, proceed);
				bound = true;
			}
			for (const source of sources) {
				for (let i = 0; ; i++) {
					await new Promise(resolve => setImmediate(resolve));
					proceed();
					await collectWaiting(current, source.id, proceed);
					if (caughtUp(current, source, i)) break;
				}
			}
			// Recovery rewrites the session's binding from the journal; a new session is bound
			// (to the graph it leaves) with the journal, so select() cannot bind it elsewhere.
			await base.writeTransaction(() => {
				const accepted = unchanged() || bound;
				if (!accepted) bind(base, binding);
				const change: Switch = { id: randomUUID(), session: session!, from: binding.graph, graph, file, cwd: binding.cwd, sources, phase: "prepared" };
				for (const destination of [change.from, graph]) base.db.prepare("INSERT OR IGNORE INTO project_graphs VALUES (?)").run(destination ?? "");
				base.db.prepare("INSERT INTO graph_switches VALUES (?,?)").run(session, JSON.stringify(change));
			}, proceed);
			await this.recover(proceed);
			return { switched: true, graph: graph ?? "personal", file, effective: "subsequent_capture", feedback: "existing_receipts_keep_original_graph", ...this.envNote(binding.cwd) };
		});
	}
	/** A switch writes .loom.yml, which LOOM_MEMORY_GRAPH outranks for new sessions here. */
	private envNote(cwd: string): { note?: string } {
		let decided;
		try { decided = decideGraph(cwd, this.env); } catch { return { note: "LOOM_MEMORY_GRAPH is set to a value that is not a graph slug; new sessions here pause capture until it is fixed." }; }
		if (decided.source !== "env") return {};
		return { note: `This session switched, but LOOM_MEMORY_GRAPH (${decided.graph ?? "personal"}) still decides the graph of new sessions started in this directory; change the workspace's graph where the variable is set (the Orca Loom panel) to change those.` };
	}
	close(): void { for (const store of this.stores.values()) store.close(); this.stores.clear(); }
}
