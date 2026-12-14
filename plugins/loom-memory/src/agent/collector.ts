import { openSync, closeSync, fstatSync, readSync } from "node:fs";
import { digest } from "./config.js";
import { Store, tailHash, WriterBusy, type Episode, type Source } from "./store.js";
import { decodeIdentity, redactIdentity } from "./session-identity.js";

const READ_BYTES = 1_048_576;
const MAX_RECORD_BYTES = 16_777_216;
export type JsonRecord = Record<string, unknown>;
const object = (value: unknown): JsonRecord => value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};

function outcome(value: unknown): JsonRecord {
	if (typeof value === "string") { try { value = JSON.parse(value); } catch { return { outcomeUnknown: true }; } }
	const result = object(value);
	if (typeof result.isError === "boolean") return { isError: result.isError };
	if (typeof result.is_error === "boolean") return { isError: result.is_error };
	if (typeof result.exit_code === "number") return { isError: result.exit_code !== 0 };
	return { outcomeUnknown: true };
}

export function actorOf(record: JsonRecord): Episode["actor_type"] {
	if (record.type === "hook_observation") {
		if (record.hook_event_name === "UserPromptSubmit") return "user";
		if (["Stop", "SubagentStop"].includes(String(record.hook_event_name)) && record.last_assistant_message) return "assistant";
		if (["PostToolUse", "PostToolUseFailure"].includes(String(record.hook_event_name))) return "tool";
		if (record.hook_event_name === "PreToolUse") return "assistant";
	}
	const message = object(record.message);
	if (Array.isArray(message.content) && message.content.length > 0 && message.content.every((part) => object(part).type === "tool_result")) return "tool";
	const payload = object(record.payload);
	const type = String(payload.type ?? "");
	if (["function_call_output", "custom_tool_call_output"].includes(type)) return "tool";
	if (["function_call", "custom_tool_call"].includes(type)) return "assistant";
	// Grok の agent-transcripts は {role, message: {content}} の形で、role が message の外にある。
	const role = message.role ?? (record.type === "response_item" ? payload.role
		: record.type === undefined && Object.keys(message).length ? record.role : undefined);
	if (role === "user" || role === "assistant" || role === "tool") return role;
	return "system";
}

/** 複数呼び出しの行の calls メタデータの上限。本文の分割幅は batchBytes - 8192 を基準にしており、
 * 残りの 8 KiB にメタデータ全体が収まるようにする。 */
const CALLS_BUDGET_BYTES = 2048;
function callOf(id: unknown, toolName: unknown, input: unknown): JsonRecord {
	if (typeof input === "string") {
		const rawInput = input;
		try { input = JSON.parse(rawInput); } catch { input = { description: rawInput.slice(0, 200) }; }
	}
	const hints = Object.fromEntries(Object.entries(object(input)).filter(([key, value]) =>
		["description", "command", "path", "file_path", "url", "query", "pattern"].includes(key) && typeof value === "string")
		.map(([key, value]) => [key, (value as string).slice(0, 200)]));
	return { id, toolName, input: hints };
}

/** 1 行の形のメタデータ (shapeOf) の上限。分割された各パートに丸ごと付くので、id や toolName が
 * 異常に長くても、パートが batchBytes を超えて送れなくならないようにする。 */
const SHAPE_BUDGET_BYTES = 2048;
const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
function clipStrings(value: unknown, chars: number): unknown {
	if (typeof value === "string") return value.length > chars ? value.slice(0, chars) : value;
	if (Array.isArray(value)) return value.map((item) => clipStrings(item, chars));
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clipStrings(item, chars)]));
	return value;
}
/** 上限を超えたメタデータだけを縮める (普通の行はそのまま)。calls を減らし、次に文字列を短く切り、
 * 最後は呼び出しの詳細を捨てる。元の値はすべて本文の生レコードに残っている。 */
export function boundShape(metadata: JsonRecord): JsonRecord {
	if (bytesOf(metadata) <= SHAPE_BUDGET_BYTES) return metadata;
	let bounded: JsonRecord = { ...metadata, metadataClipped: true };
	if (Array.isArray(bounded.calls)) {
		const all = bounded.calls as unknown[];
		const omitted = Number(bounded.callsOmitted ?? 0);
		const calls = [...all];
		while (calls.length && bytesOf({ ...bounded, calls }) > SHAPE_BUDGET_BYTES) calls.pop();
		bounded = { ...bounded, calls, ...(calls.length < all.length || omitted ? { callsOmitted: omitted + all.length - calls.length } : {}) };
	}
	for (const chars of [512, 128, 32]) {
		if (bytesOf(bounded) <= SHAPE_BUDGET_BYTES) return bounded;
		bounded = clipStrings(bounded, chars) as JsonRecord;
	}
	if (bytesOf(bounded) <= SHAPE_BUDGET_BYTES) return bounded;
	// それでも収まらないとき (キーが異常に多い) は、数値・真偽値の結果だけを残す。
	return Object.fromEntries(Object.entries(bounded).filter(([, value]) => typeof value === "number" || typeof value === "boolean"));
}

/** Match the existing episode renderer's vocabulary. Unknown/audit records stay
 * stored, but must not be indexed as conversational memories. */
export function shapeOf(record: JsonRecord): { type: string; metadata: JsonRecord } {
	if (record.type === "hook_observation" && ["PreToolUse", "PostToolUse", "PostToolUseFailure"].includes(String(record.hook_event_name))) {
		return { type: record.hook_event_name === "PreToolUse" ? "tool_call" : "tool_result", metadata: {
			id: record.tool_use_id, toolUseId: record.tool_use_id, toolName: record.tool_name,
			...(record.hook_event_name === "PostToolUse" ? outcome(record.tool_response) : {}),
			// Grok は失敗したツール呼び出しで PostToolUse の代わりに PostToolUseFailure を送る。
			...(record.hook_event_name === "PostToolUseFailure" ? { isError: true } : {}),
		} };
	}
	const message = object(record.message);
	const payload = object(record.payload);
	const blocks = Array.isArray(message.content) ? message.content.map(object) : [];
	const tool = blocks.length === 1 ? blocks[0] : undefined;
	const toolType = tool?.type ?? payload.type;
	if (toolType === "tool_use" || toolType === "function_call" || toolType === "custom_tool_call") {
		return { type: "tool_call", metadata: callOf(tool?.id ?? payload.call_id, tool?.name ?? payload.name, tool?.input ?? payload.arguments ?? payload.input) };
	}
	// Grok は 1 行に複数の tool_use をまとめて書く。全部が tool_use なら 1 つの tool_call として扱い、
	// 先頭の呼び出しを従来どおりのキーに、全呼び出しを calls に残す。
	if (blocks.length > 1 && blocks.every((block) => block.type === "tool_use")) {
		const all = blocks.map((block) => callOf(block.id, block.name, block.input));
		// メタデータは分割された各パートに丸ごと付くので、calls は CALLS_BUDGET_BYTES に収まる分だけ残し、
		// 残りの数を callsOmitted に書く (全呼び出しは本文の生レコードに残っている)。
		const calls: JsonRecord[] = [];
		for (const call of all) {
			if (Buffer.byteLength(JSON.stringify([...calls, call])) > CALLS_BUDGET_BYTES) break;
			calls.push(call);
		}
		return { type: "tool_call", metadata: { ...all[0], calls, ...(calls.length < all.length ? { callsOmitted: all.length - calls.length } : {}) } };
	}
	if (toolType === "tool_result" || toolType === "function_call_output" || toolType === "custom_tool_call_output") {
		return { type: "tool_result", metadata: { toolUseId: tool?.tool_use_id ?? payload.call_id,
			...(tool ? { isError: tool.is_error === true } : outcome(payload.output)),
		} };
	}
	if (toolType === "reasoning" || (blocks.length > 0 && blocks.every((block) => ["thinking", "redacted_thinking"].includes(String(block.type))))) {
		return { type: "thinking", metadata: {} };
	}
	return { type: actorOf(record) === "system" ? "capture_record" : "message", metadata: {} };
}

/** eventKey で決める記録の id。同じイベントの再送を、どのグラフの送信待ちに入っていても見分けるために使う。 */
export function recordIdOf(source: Source, origin: string, eventKey: string): string {
	return digest(JSON.stringify([source.id, origin, eventKey]));
}
/** record_type に残す長さ。各パートに付くので、異常に長い type でもパートが batchBytes を超えないようにする。 */
const RECORD_TYPE_CHARS = 128;

/** The raw JSONL record is the evidence. Unknown record types are retained rather
 * than silently lost when a host adds fields/events. No LLM selects what to keep. */
export function appendRecord(store: Store, source: Source, original: string, offset: number, origin = "transcript", eventKey?: string): void {
	let record: JsonRecord;
	try { record = object(JSON.parse(original)); }
	catch { throw new Error(`Invalid JSONL at byte ${offset}; cursor retained for recovery.`); }
	const sourceEvent = typeof record.uuid === "string" ? record.uuid : record.ordinal ?? offset;
	// The id hashes the line as read, so it stays stable when the set of known
	// credentials changes between two reads of the same line.
	// eventKey があるときは、同じイベントを別のフック登録が送り直しても同じ id になるよう、本文を含めない。
	const id = eventKey ? recordIdOf(source, origin, eventKey) : digest(JSON.stringify([source.id, origin, sourceEvent, original]));
	// Scrub before splitting, so a credential cannot straddle two parts, and before
	// shaping, so tool-call hints are taken from the scrubbed record.
	const raw = store.redactor().json(original);
	if (raw !== original) record = object(JSON.parse(raw));
	const shape = shapeOf(record);
	shape.metadata = boundShape(shape.metadata);
	// Bound the serialized HTTP request, including worst-case JSON escaping. Split
	// without dropping bytes, and retain reconstruction metadata for each raw record.
	const width = Math.max(128, Math.floor((store.config.batchBytes - 8192) / 12));
	const parts: string[] = [];
	for (let start = 0; start < raw.length;) {
		let end = Math.min(raw.length, start + width);
		if (end < raw.length && /[\uD800-\uDBFF]/.test(raw[end - 1]!)) end--;
		parts.push(raw.slice(start, end)); start = end;
	}
	const identity = redactIdentity(decodeIdentity(source.session_identity), (text) => store.redactor().text(text));
	const timestamp = typeof record.timestamp === "string" && Number.isFinite(Date.parse(record.timestamp))
		? { created_at: new Date(record.timestamp).toISOString() } : {};
	for (const [index, part] of parts.entries()) {
		store.append(source, {
			idempotency_key: `agent:${id}:${index}`,
			actor_type: actorOf(record), type: shape.type, content: part,
			metadata: {
				...shape.metadata,
				capture_origin: origin, source_session_id: source.session,
				source_id: source.id, source_offset: offset, record_id: id,
				record_type: String(record.type ?? "unknown").slice(0, RECORD_TYPE_CHARS), part: index + 1, parts: parts.length,
				...(source.client_context ? { client_context: source.client_context } : {}),
				...(identity ? { session_identity: identity } : {}),
			},
			...timestamp,
		});
	}
}

/** Reads a bounded prefix, ending only at a complete JSONL line. Source offsets
 * and all outbox inserts commit together; retrying a killed collector is safe. */
export function collect(store: Store, sourceId: string): number {
	try { return store.transaction(() => collectWithin(store, sourceId)); }
	catch (error) {
		store.db.prepare("UPDATE sources SET error=? WHERE id=?").run(
			error instanceof Error ? error.message : "Capture failed; cursor retained.", sourceId);
		throw error;
	}
}

/** As collect(), but no wait for another process's write lock blocks the event loop: the
 * lock is polled, and `waiting` runs before every retry, and inside the transaction before
 * the read and before the commit, and may throw (a deadline) to give up. A failure of the
 * read itself is recorded on the source the same way, between the same clock checks; giving up
 * while waiting, or a read that fails only after the deadline, records nothing and surfaces
 * as what `waiting` threw. */
export async function collectWaiting(store: Store, sourceId: string, waiting: () => void): Promise<number> {
	let read = false;
	try {
		return await store.writeTransaction(() => {
			// Also inside the transaction, before the read and again before the commit, so a
			// read let in or finished after the deadline commits nothing.
			waiting();
			read = true;
			const count = collectWithin(store, sourceId);
			read = false;
			waiting();
			return count;
		}, waiting);
	}
	catch (error) {
		if (!read || error instanceof WriterBusy) throw error;
		const message = error instanceof Error ? error.message : "Capture failed; cursor retained.";
		// A read that failed only after the deadline records nothing: the clock is checked
		// before the error is recorded, as before any commit, and what `waiting` threw is
		// what surfaces.
		waiting();
		// Checked again after the UPDATE, inside the same transaction: an UPDATE that ran
		// across the deadline is rolled back rather than committed as the result.
		await store.writeTransaction(() => { waiting(); store.db.prepare("UPDATE sources SET error=? WHERE id=?").run(message, sourceId); waiting(); }, waiting)
			.catch((recording: unknown) => { if (!(recording instanceof WriterBusy)) throw recording; });
		throw error;
	}
}

/** One bounded read of a source into the outbox. The caller holds a write transaction on
 * `store`, which commits the cursor and the rows together. */
export function collectWithin(store: Store, sourceId: string): number {
	let count = 0;
	const source = store.db.prepare("SELECT * FROM sources WHERE id=?").get(sourceId) as unknown as Source;
	if (!source.path || source.sealed) return count;
	const fd = openSync(source.path, "r");
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) throw new Error("Transcript path is not a regular file.");
		const identity = `${stat.dev}:${stat.ino}`;
		let offset = identity !== source.identity || stat.size < source.offset ? 0 : source.offset;
		const tail = (position: number): string => tailHash(fd, position);
		// A file can be truncated and regrow between polls without changing its
		// inode. Check the old cursor's tail before trusting that byte offset.
		if (offset && source.tail_hash && tail(offset) !== source.tail_hash) offset = 0;
		if (stat.size === offset) {
			store.db.prepare("UPDATE sources SET error=NULL WHERE id=?").run(source.id);
			return count;
		}
		let bytes = Math.min(READ_BYTES, stat.size - offset);
		let buffer: Buffer;
		let end: number;
		do {
			buffer = Buffer.alloc(bytes);
			const read = readSync(fd, buffer, 0, bytes, offset);
			buffer = buffer.subarray(0, read);
			end = buffer.lastIndexOf(10);
			if (end >= 0 || bytes >= stat.size - offset || bytes >= MAX_RECORD_BYTES) break;
			bytes = Math.min(bytes * 2, MAX_RECORD_BYTES, stat.size - offset);
		} while (true);
		if (end < 0) {
			store.db.prepare("UPDATE sources SET error=? WHERE id=?").run(
				bytes >= MAX_RECORD_BYTES ? "Record exceeds 16 MiB; source retained, manual recovery required." : "Waiting for a complete JSONL line.", source.id);
			return count;
		}
		let start = 0;
		while (start <= end && count < 500) {
			const newline = buffer.indexOf(10, start);
			const raw = buffer.subarray(start, newline).toString("utf8").replace(/\r$/, "");
			if (raw.length) { appendRecord(store, source, raw, offset + start); count++; }
			start = newline + 1;
		}
		offset += start;
		store.db.prepare("UPDATE sources SET offset=?,identity=?,tail_hash=?,error=? WHERE id=?")
			.run(offset, identity, tail(offset), offset < stat.size ? "Catching up with transcript." : null, source.id);
	} finally { closeSync(fd); }
	return count;
}

export function collectAll(store: Store): void {
	// Fair bounded polling prevents long-lived accounts with many registered
	// transcripts from monopolizing the uploader lease or one event-loop tick.
	const cursor = store.get("sourcePollCursor", "");
	let sources = store.db.prepare("SELECT * FROM sources WHERE sealed=0 AND id>? ORDER BY id LIMIT 32").all(cursor) as unknown as Source[];
	if (!sources.length) sources = store.db.prepare("SELECT * FROM sources WHERE sealed=0 ORDER BY id LIMIT 32").all() as unknown as Source[];
	for (const source of sources) {
		try { collect(store, source.id); }
		catch { /* Each source retains its own error and cursor; other sessions can progress. */ }
	}
	if (sources.length) store.set("sourcePollCursor", sources.at(-1)!.id);
}
