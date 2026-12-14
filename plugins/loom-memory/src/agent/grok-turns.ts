import { digest } from "./config.js";
import type { JsonRecord } from "./collector.js";
import type { Store } from "./store.js";
import { grokStateKey } from "./grok.js";
import { closeSync, openSync, readSync } from "node:fs";

/**
 * Grok のターン台帳。セッションごとに 1 つ、グラフに関係なく 1 か所 (登録用ストア = home) に置く。
 * グラフごとに持つと、switch_graph の後に古いプロンプトの判定・預かり・receipt の後始末が
 * グラフをまたいで食い違うため。読み書きは必ず home のトランザクションの中で行う。
 *
 * receipt の行そのものは、そのターンの想起を取得したグラフのストアにある。台帳には id だけを持ち、
 * 閉じるときはセッションの全グラフに対して id で更新する。
 *
 * 以前の版はグラフごとに grokStateKey の行を持っていた。台帳がまだ無いセッションでは、最初に読むときに
 * 全グラフのその行を 1 つの台帳にまとめ (今のターンは最も新しいプロンプト)、元の行は消す。
 */

/** cli が渡す範囲: 台帳を置くホームと、receipt を閉じる対象の全グラフ (ホームを含む)。 */
export interface GrokScope { home: Store; stores: readonly Store[] }

/** 渡す前の想起の有効期間。ターンの終わりを取りこぼしたときに古い想起を渡さないため。 */
const PENDING_TTL_MS = 30 * 60_000;
/** 覚えておくターンの件数。遅れて届く報告と再送を見分けるのに足りるだけ。挿入順で古いものから捨てる。
 * ツール呼び出しの持ち主とツール結果は件数で捨てず、1 つずつ別のキーでセッションの終わりまで覚える
 * (捨てた後の再送が、新しいターンの想起を取ったり、同じ行をもう一度書いたりしないように)。 */
const KEEP_TURNS = 64;

export type TurnEnd = "aborted" | "sealed";
interface Turn {
	/** プロンプトの時刻を比較できる文字列にしたもの。時刻の無いプロンプトが今のターンになったときは届いた時刻。
	 * 今のターンになれなかった時刻の無いプロンプトは null。以前の版から移したターンは、ミリ秒までしか
	 * 分からないのでそのミリ秒の最後 (同じミリ秒の中のプロンプトはどれも新しくない)、時刻が分からなければ
	 * "" (時刻のあるどのプロンプトよりも古い)。 */
	order: string | null;
	/** 以前の版から移したターンのミリ秒の始め。ツール呼び出しはこれより前なら前のターンのもの
	 * (同じミリ秒の中では前後が分からないので、持ち主から外さない)。 */
	floor?: string;
	/** このターンの想起の取得を始めたか (同じプロンプトの再送で二度取得しない)。 */
	claimed?: boolean;
	receipt?: string;
	/** 中断・失敗で終わった。遅れて来た取得結果も預けない。late は今のターンになれなかったプロンプト。 */
	ended?: TurnEnd | "late";
}
interface GrokLedger {
	v: 2;
	current?: string;
	turns: Record<string, Turn>;
	pending?: { turn: string; at: number; context: string; systemMessage?: string };
}

const ledgerKey = (session: string) => `grokTurns:${session}`;
const resultPrefix = (session: string) => `grokResult:${session}:`;
const resultKey = (session: string, key: string) => `${resultPrefix(session)}${digest(key)}`;
/** tool_use_id → PreToolUse の時点のターン ("" はどのターンのものでもない)。done は結果をもう受け取った。
 * 一度覚えた呼び出しの持ち主は、再送でも変えない。 */
interface ToolOwner { turn: string; done?: boolean }
const toolPrefix = (session: string) => `grokTool:${session}:`;
const toolKey = (session: string, id: string) => `${toolPrefix(session)}${digest(id)}`;

/** 以前の版の状態 (形は版によって違うので、読めるところだけ使う)。
 * 7c1af89 まではグラフごとに current: {turn, promptAt}、2c70145 はホームに current: string と turns。 */
interface LegacyState {
	current?: string | { turn?: unknown; promptAt?: unknown };
	turns?: Record<string, Partial<Turn>>;
	receipts?: Record<string, unknown>;
	tools?: Record<string, unknown>;
	pending?: { turn?: unknown; at?: unknown; context?: unknown; systemMessage?: unknown };
	results?: unknown[];
}
/** ミリ秒の時刻を orderOf と同じ形にする。last はそのミリ秒の最後のナノ秒 (ミリ秒より下が分からない時刻用)。 */
function msOrder(ms: number, last = false): string {
	const whole = Math.floor(ms);
	return `${String(Math.floor(whole / 1000)).padStart(12, "0")}.${String(whole % 1000).padStart(3, "0")}${last ? "999999" : "000000"}`;
}
const arrival = (): string => msOrder(Date.now());
const storesOf = (scope: GrokScope): Store[] => [...new Set([scope.home, ...scope.stores])];

/** トランスクリプトを読む単位。大きさに上限は設けず、行ごとに順に読んで一致したところで止める。 */
const READ_CHUNK = 1_048_576;
/** Grok のトランスクリプトの 1 行がユーザーの発言なら、その本文の候補を返す。Grok の行は type を持たず
 * role が message の外にある。type のある行 (summary など) や、role が message の中にしか無い行は発言ではない。 */
function userTexts(line: string): string[] {
	let record: { type?: unknown; role?: unknown; message?: { role?: unknown; content?: unknown } };
	try { record = JSON.parse(line); } catch { return []; }
	if (!record || typeof record !== "object" || record.type !== undefined) return [];
	// message.role だけの行は Grok のユーザーの発言の形ではないので証拠にしない。
	if (!record.message || typeof record.message !== "object" || record.role !== "user") return [];
	const content = record.message.content;
	if (typeof content === "string") return [content];
	if (!Array.isArray(content)) return [];
	const texts = content.filter((part) => part && typeof part === "object" && typeof part.text === "string").map((part) => part.text as string);
	return texts.length > 1 ? [...texts, texts.join(""), texts.join("\n")] : texts;
}
/** このセッションの Grok のトランスクリプト (どのグラフの sources にあっても) に、digest([セッション, null, 発言]) が
 * turn になるユーザーの発言があるか。読めないファイル・壊れた行は飛ばす。 */
function transcriptProves(scope: GrokScope, session: string, turn: string): boolean {
	const paths = new Set<string>();
	for (const store of storesOf(scope)) {
		for (const row of store.db.prepare("SELECT path FROM sources WHERE session=?").all(session) as Array<{ path?: unknown }>) {
			if (typeof row.path === "string" && row.path) paths.add(row.path);
		}
	}
	const proves = (line: string) => line.trim() !== "" && userTexts(line).some((text) => turn === digest(JSON.stringify([session, null, text])));
	for (const path of paths) {
		let fd: number;
		try { fd = openSync(path, "r"); } catch { continue; }
		try {
			const chunk = Buffer.alloc(READ_CHUNK);
			let rest: Buffer = Buffer.alloc(0);
			for (;;) {
				const read = readSync(fd, chunk, 0, READ_CHUNK, null);
				if (read === 0) break;
				let data = Buffer.concat([rest, chunk.subarray(0, read)]);
				for (let newline = data.indexOf(10); newline !== -1; newline = data.indexOf(10)) {
					if (proves(data.subarray(0, newline).toString("utf8"))) return true;
					data = data.subarray(newline + 1);
				}
				rest = Buffer.from(data);
			}
			if (rest.length && proves(rest.toString("utf8"))) return true;
		} catch { /* 読めないところまでで判断する */ }
		finally { closeSync(fd); }
	}
	return false;
}

function migrate(scope: GrokScope, session: string): GrokLedger {
	const ledger: GrokLedger = { v: 2, turns: {} };
	let best: { order: string; turn: string; state: LegacyState } | undefined;
	for (const store of storesOf(scope)) {
		const state = store.get<LegacyState | null>(grokStateKey(session), null);
		if (!state || typeof state !== "object") continue;
		// 移した後の再送を再送として扱えるよう、知っているターンはすべて取得済みとして覚える。
		for (const [turn, receipt] of Object.entries(state.receipts ?? {})) {
			ledger.turns[turn] = { ...ledger.turns[turn], order: ledger.turns[turn]?.order ?? null, claimed: true, ...(typeof receipt === "string" ? { receipt } : {}) };
		}
		for (const [turn, value] of Object.entries(state.turns ?? {})) {
			if (value && typeof value === "object") ledger.turns[turn] = { order: typeof value.order === "string" ? value.order : null, claimed: true,
				...(typeof value.receipt === "string" ? { receipt: value.receipt } : {}), ...(value.ended ? { ended: value.ended } : {}) };
		}
		for (const [id, owner] of Object.entries(state.tools ?? {})) {
			const turn = typeof owner === "string" ? owner : owner && typeof owner === "object" ? (owner as { turn?: unknown }).turn : undefined;
			if (typeof turn === "string" && !scope.home.get<ToolOwner | null>(toolKey(session, id), null)) {
				scope.home.set(toolKey(session, id), { turn, ...((owner as { done?: unknown }).done === true ? { done: true } : {}) });
			}
		}
		for (const key of state.results ?? []) if (typeof key === "string") scope.home.set(resultKey(session, key), true);
		const turn = typeof state.current === "string" ? state.current : state.current?.turn;
		if (typeof turn !== "string") continue;
		// 7c1af89 の promptAt はミリ秒まで (Date.parse がそれより下を捨てた)。同じ時刻や、そのミリ秒の中の
		// 少し古いプロンプトを新しいとしないよう、そのミリ秒の最後として比べる。0 (1970 年) や時刻が分からない
		// ターンは、このフックの時計で埋めず "" にする (時刻のある本当に新しいプロンプトに置き換わる)。
		// ただし 7c1af89 は時刻の無いプロンプトにフックの時計 (Date.now()) を入れていた。それは出来事の時刻では
		// ないので、promptId も時刻も無かったプロンプト (ターンの id が [セッション, null, プロンプト] の digest で、
		// プロンプトは receipt の行に残っている) なら時刻が分からないものとして扱う。
		const receipt = typeof state.receipts?.[turn] === "string" ? state.receipts[turn] as string : undefined;
		const saved = receipt ? store.db.prepare("SELECT context FROM receipts WHERE id=?").get(receipt) as { context?: unknown } | undefined : undefined;
		// receipt の行は redactor().text(prompt).slice(0, 4000) を保存しているので、伏せ字や切り詰めがあると
		// その文からは元のプロンプトの digest を作れない。そのときは 7c1af89 が sources に記録したこのセッションの
		// Grok のトランスクリプトから、ユーザーの発言 (伏せ字も切り詰めも無い元の文) で照合する。どちらでも一致
		// しなければ (トランスクリプトが読めないときも) promptId のあるターンとしてミリ秒の規則のまま。
		// id の形 (64 桁の 16 進) では決めない: promptId がその形のこともある。
		// 想起に失敗したターンには receipt が無いので、トランスクリプトだけで照合する。
		const context = typeof saved?.context === "string" ? saved.context : undefined;
		const fallback = (context !== undefined && turn === digest(JSON.stringify([session, null, context])))
			|| transcriptProves(scope, session, turn);
		const at = !fallback && typeof state.current === "object" && typeof state.current.promptAt === "number" && state.current.promptAt > 0 ? state.current.promptAt : undefined;
		const order = at !== undefined ? msOrder(at, true) : ledger.turns[turn]?.order ?? "";
		ledger.turns[turn] = { ...ledger.turns[turn], order, claimed: true, ...(at !== undefined ? { floor: msOrder(at) } : {}) };
		if (!best || order > best.order) best = { order, turn, state };
	}
	if (best) {
		ledger.current = best.turn;
		const pending = best.state.pending;
		if (pending?.turn === best.turn && typeof pending.context === "string" && typeof pending.at === "number") {
			ledger.pending = { turn: best.turn, at: pending.at, context: pending.context,
				...(typeof pending.systemMessage === "string" ? { systemMessage: pending.systemMessage } : {}) };
		}
	}
	return ledger;
}
/** 呼び出し側 (change) の home のトランザクションの中で呼ぶ。 */
function read(scope: GrokScope, session: string): GrokLedger {
	const value = scope.home.get<(GrokLedger & { tools?: Record<string, unknown> }) | null>(ledgerKey(session), null);
	if (!value || value.v !== 2) return migrate(scope, session);
	// bac5fd5 の台帳はツール呼び出しの持ち主を台帳の中 (tools) に持っていた。呼び出しごとのキーに移してから
	// 使う (持ち主の無い呼び出しの再送が新しい想起を取らず、走っている呼び出しが自分の想起を失わないように)。
	const { tools, ...ledger } = value;
	for (const [id, owner] of Object.entries(tools && typeof tools === "object" ? tools : {})) {
		const turn = owner && typeof owner === "object" ? (owner as { turn?: unknown }).turn : undefined;
		if (typeof turn === "string" && !scope.home.get<ToolOwner | null>(toolKey(session, id), null)) {
			scope.home.set(toolKey(session, id), { turn, ...((owner as { done?: unknown }).done === true ? { done: true } : {}) });
		}
	}
	return { ...ledger, turns: ledger.turns ?? {} };
}
function write(home: Store, session: string, ledger: GrokLedger): void {
	const turns = Object.fromEntries(Object.entries(ledger.turns).slice(-KEEP_TURNS));
	// 今のターンは件数に関係なく残す。
	if (ledger.current && ledger.turns[ledger.current]) turns[ledger.current] = ledger.turns[ledger.current]!;
	home.set(ledgerKey(session), { ...ledger, turns });
}
function change<T>(scope: GrokScope, session: string, fn: (ledger: GrokLedger) => T): T {
	const migrating = !scope.home.get<GrokLedger | null>(ledgerKey(session), null);
	const result = scope.home.transaction(() => {
		const ledger = read(scope, session);
		const result = fn(ledger);
		write(scope.home, session, ledger);
		return result;
	});
	// 台帳に移した後で、グラフごとの古い行を消す (台帳があれば二度と読まない)。
	if (migrating) for (const store of storesOf(scope)) store.db.prepare("DELETE FROM settings WHERE key=?").run(grokStateKey(session));
	return result;
}

/** プロンプトとターン終わりの報告が名指すターン。Grok の promptId、無ければプロンプトから決める。 */
export function turnOf(input: JsonRecord): string {
	return typeof input.promptId === "string" && input.promptId ? input.promptId
		: digest(JSON.stringify([input.session_id, input.timestamp, input.prompt]));
}
const named = (input: JsonRecord): string | undefined => typeof input.promptId === "string" && input.promptId ? input.promptId : undefined;

/** Grok の時刻 (ナノ秒まで、+00:00 などのオフセット付き) を、文字列のまま大小を比べられる形にする。
 * Date.parse はミリ秒より下を捨てるので、秒までを Date で、小数部は桁をそろえてつなぐ。 */
export function orderOf(timestamp: unknown): string | null {
	if (typeof timestamp !== "string") return null;
	const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(timestamp);
	if (!m) return null;
	const seconds = Date.parse(`${m[1]}${m[3]}`);
	if (!Number.isFinite(seconds) || seconds < 0) return null;
	return `${String(seconds / 1000).padStart(12, "0")}.${(m[2] ?? "").padEnd(9, "0")}`;
}

/** このフック配信で beginTurn が新しいターンと決めたプロンプト。cli は captureHook と recallHook に同じ
 * input を渡すので、取得を始めてよいのは、そのターンを始めた配信だけになる (再送が先に取得しない)。 */
const starters = new WeakSet<object>();

/**
 * 新しいプロンプト (UserPromptSubmit) を台帳に入れる。capture.lock の中で 1 回呼ぶ。
 * - 一度見たターン (同じ promptId の再送) は replay: 何も変えない。
 * - 今のターンより厳密に新しい時刻を持つときだけ new: 今のターンにし、別のターンの預かりを捨てる。
 *   時刻の無い今のターンは届いた時刻で比べる (それより古い時刻のプロンプトには負けない)。
 * - それ以外 (同じ時刻・時刻が無い・古い) は late: 今のターンを奪わず、見たことだけ覚える。
 */
export function beginTurn(scope: GrokScope, session: string, input: JsonRecord, receipt?: string): "new" | "replay" | "late" {
	const verdict = change(scope, session, (ledger) => {
		const turn = turnOf(input);
		if (ledger.turns[turn]) return "replay";
		const order = orderOf(input.timestamp);
		const current = ledger.current ? ledger.turns[ledger.current] : undefined;
		if (current && !(order !== null && current.order !== null && order > current.order)) {
			ledger.turns[turn] = { order, ended: "late" };
			return "late";
		}
		// receipt はこのターンの想起が出す id (板の今のターン)。中断の報告が想起より先に来ても、その id で閉じられる。
		ledger.turns[turn] = { order: order ?? arrival(), ...(receipt ? { receipt } : {}) };
		ledger.current = turn;
		if (ledger.pending && ledger.pending.turn !== turn) delete ledger.pending;
		return "new";
	});
	if (verdict === "new") starters.add(input);
	return verdict;
}
/** このターンの想起の取得を 1 回だけ始める。このターンを始めた配信で、今のターンのまま終わっていないときだけ true。 */
export function claimRetrieval(scope: GrokScope, session: string, input: JsonRecord): boolean {
	if (!starters.has(input)) return false;
	starters.delete(input);
	return change(scope, session, (ledger) => {
		const turn = turnOf(input);
		const state = ledger.turns[turn];
		if (ledger.current !== turn || !state || state.ended || state.claimed) return false;
		state.claimed = true;
		return true;
	});
}
/** 取得した想起を預ける。receipt の行を書いた後に呼ぶ (渡す想起の receipt は必ず開いている)。
 * 比べてから書く: 今のターンで終わっていないときだけ receipt の id と預かりを記録して true。 */
export function holdRecall(scope: GrokScope, session: string, input: JsonRecord, context: string, systemMessage?: string, receipt?: string): boolean {
	return change(scope, session, (ledger) => {
		const turn = turnOf(input);
		const state = ledger.turns[turn];
		if (ledger.current !== turn || !state || state.ended) return false;
		if (receipt) state.receipt = receipt;
		ledger.pending = { turn, at: Date.now(), context, ...(systemMessage ? { systemMessage } : {}) };
		return true;
	});
}
/** PreToolUse の時点の今のターンを、その呼び出しの持ち主として覚える。capture.lock の中で呼ぶ。
 * 一度覚えた呼び出し (再送) の持ち主は変えない。今のターンが無い・終わっている・呼び出しの時刻が今の
 * ターンより古いときも「持ち主なし」として覚え、後の再送が新しいターンのものにならないようにする。 */
export function noteTool(scope: GrokScope, session: string, input: JsonRecord): void {
	const id = input.tool_use_id;
	if (typeof id !== "string" || !id) return;
	change(scope, session, (ledger) => {
		const key = toolKey(session, id);
		if (scope.home.get<ToolOwner | null>(key, null)) return;
		const current = ledger.current ? ledger.turns[ledger.current] : undefined;
		const at = orderOf(input.timestamp);
		const since = current?.floor ?? current?.order;
		const stale = at !== null && since != null && at < since;
		scope.home.set(key, { turn: ledger.current && current && !current.ended && !stale ? ledger.current : "" });
	});
}
/** ツールが実際に走ったときに、その呼び出しを持っていたターンの預かりだけを渡して消す。
 * 持ち主がわからない・もう結果を受け取った呼び出しには渡さない。 */
export function takeCard(scope: GrokScope, session: string, toolUseId: unknown): GrokLedger["pending"] {
	if (typeof toolUseId !== "string" || !toolUseId) return undefined;
	return change(scope, session, (ledger) => {
		const key = toolKey(session, toolUseId);
		const owner = scope.home.get<ToolOwner | null>(key, null);
		if (!owner || owner.done) return undefined;
		scope.home.set(key, { ...owner, done: true });
		const pending = ledger.pending;
		if (!owner.turn || !pending || pending.turn !== owner.turn || ledger.current !== owner.turn || ledger.turns[owner.turn]?.ended) return undefined;
		delete ledger.pending;
		return Date.now() - pending.at < PENDING_TTL_MS ? pending : undefined;
	});
}
/** StopCancelled / StopFailure が名指すターンを終える。promptId が無い報告はどのターンか決められないので
 * 何もしない。まだ始まっていないターン (報告が先に届いた) も終わったことを覚え、後のプロンプトを再送として扱う。
 * 閉じるべき receipt の id を返す。 */
export function endTurn(scope: GrokScope, session: string, input: JsonRecord, how: TurnEnd): string | undefined {
	const turn = named(input);
	if (!turn) return undefined;
	return change(scope, session, (ledger) => {
		const state = ledger.turns[turn] ?? (ledger.turns[turn] = { order: null });
		state.ended = how;
		if (ledger.pending?.turn === turn) delete ledger.pending;
		return state.receipt;
	});
}
/** ツール結果を記録済みか。件数で捨てず、セッションの終わりまで 1 結果 1 キーでホームに覚える。 */
/** 更新後の最初の再送でも以前の版が覚えた結果を見分けるよう、台帳がまだ無ければ先に移してから確かめる。 */
export function seenResult(scope: GrokScope, session: string, key: string): boolean {
	if (!scope.home.get<GrokLedger | null>(ledgerKey(session), null)) change(scope, session, () => undefined);
	return scope.home.get<boolean | null>(resultKey(session, key), null) === true;
}
export function markResult(home: Store, session: string, key: string): void {
	home.set(resultKey(session, key), true);
}
export function forgetSession(scope: GrokScope, session: string): void {
	scope.home.transaction(() => {
		scope.home.db.prepare("DELETE FROM settings WHERE key=?").run(ledgerKey(session));
		for (const prefix of [resultPrefix(session), toolPrefix(session)]) {
			scope.home.db.prepare("DELETE FROM settings WHERE substr(key,1,?)=?").run(prefix.length, prefix);
		}
	});
	for (const store of storesOf(scope)) store.db.prepare("DELETE FROM settings WHERE key=?").run(grokStateKey(session));
}

/** receipt を閉じる SQL の state。aborted でも、報告済みの使用は ready として残す。 */
export function closedState(how: TurnEnd): string {
	return how === "aborted" ? "CASE WHEN picked IS NULL THEN 'aborted' ELSE 'ready' END"
		: "CASE WHEN picked IS NULL THEN 'unknown' ELSE 'ready' END";
}
export function closeReceipt(stores: readonly Store[], receipt: string, how: TurnEnd): void {
	for (const store of stores) store.db.prepare(`UPDATE receipts SET state=${closedState(how)} WHERE id=? AND state='open'`).run(receipt);
}
