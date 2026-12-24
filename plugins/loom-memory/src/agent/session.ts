import { memoryFailureMessage } from "./failure.js";
import { MemoryApiError, type MemoryAuth, type MemoryClient, type MemorySessionPage } from "../memory.js";
import { renderTranscript } from "./transcript.js";

/** /retrieve/session bounds (nd-cloud memory retrieval/session-read.ts). Checking them
 * here saves a 400 round trip; the memory API still enforces them. */
export const SESSION_DEFAULT_LIMIT = 50;
export const SESSION_MAX_LIMIT = 200;
export const SESSION_DEFAULT_CHARS = 2_000;
export const SESSION_MIN_CHARS = 80;
export const SESSION_MAX_CHARS = 50_000;
export const SESSION_REF = /^(?:ep|tp|kn):\d+$/;

export interface ReadSessionArgs {
	ref?: string | undefined;
	session_id?: string | undefined;
	from_start?: boolean | undefined;
	cursor?: string | undefined;
	limit?: number | undefined;
	max_chars?: number | undefined;
	include_withheld?: boolean | undefined;
}

interface PageView {
	session_id: string;
	total_utterances?: number;
	withheld_omitted?: number;
	note?: string;
	utterances_in_page: number;
	transcript: string;
	next_cursor: string | null;
}

/** Same shape as the remote `loom` server's read_session (nd-cloud apps/mcp tools.ts). */
function pageView(page: MemorySessionPage): PageView {
	return {
		session_id: page.session_id,
		// Counted on the first page only; later pages leave it out rather than recount.
		...(page.total !== undefined ? { total_utterances: page.total } : {}),
		// Without this a member who holds no readable copy of a team meeting reads an empty
		// or thin page as "nothing else was said".
		...(page.withheld_omitted ? {
			withheld_omitted: page.withheld_omitted,
			note: `${page.withheld_omitted} lines by other members are not readable to you and were left out. Pass include_withheld: true to see where they fall in the conversation (no text, no speaker).`,
		} : {}),
		// An unknown session_id is not an error to the memory API: it is an empty session.
		...(page.total === 0 && !page.withheld_omitted ? {
			note: "This session has no utterances readable in this graph. Check the session_id (memory_read shows it on an episode) and the session's graph, or start from an ep: ref.",
		} : {}),
		utterances_in_page: page.episodes.length,
		transcript: renderTranscript(page.episodes, { agentName: page.agent_name }),
		next_cursor: page.next_cursor,
	};
}

/** Codes /retrieve/session and /retrieve/topic-sources answer with on a 404. Any other
 * 404 (Hono's plain-text "404 Not Found" arrives as non_json_response) means the
 * server predates those endpoints. */
const SESSION_NOT_FOUND_CODES = new Set(["ref_not_found", "ref_has_no_session", "ref_not_in_session"]);
export const SERVER_TOO_OLD = "This Loom server is too old for read_session: it has no /retrieve/session or /retrieve/topic-sources endpoint. " +
	"Read single utterances with memory_read instead.";

/** The memory API explains a session-read refusal in `detail`; the generic client
 * error keeps only the status and code. Its wording names the remote `loom` server's
 * `fetch` tool ("Read it on its own with fetch."), which is memory_read here. */
function explain(error: unknown): Error {
	if (!(error instanceof MemoryApiError)) return error instanceof Error ? error : new Error(String(error));
	if (error.status === 404 && !SESSION_NOT_FOUND_CODES.has(error.code)) return new Error(SERVER_TOO_OLD);
	const detail = (error.detail as { detail?: unknown } | null)?.detail;
	if (error.code === "read_timeout") return new Error("The session read hit the memory service's deadline (read_timeout). Retry, or ask for a smaller limit.");
	const failure = memoryFailureMessage(error);
	if (failure) return new Error(failure);
	if (typeof detail === "string" && [400, 404].includes(error.status)) return new Error(`${error.code}: ${detail.replace(/\bwith fetch\b/g, "with memory_read")}`);
	return error;
}

function check(args: ReadSessionArgs): void {
	if ((args.ref === undefined) === (args.session_id === undefined)) throw new Error("Give exactly one of `ref` (an ep:, tp: or kn: id from search) or `session_id`.");
	if (args.ref && !args.ref.startsWith("ep:")) {
		const { cursor, limit, from_start, max_chars, include_withheld } = args;
		const paging = Object.entries({ cursor, limit, from_start, max_chars, include_withheld })
			.filter(([, value]) => value !== undefined).map(([key]) => key);
		if (paging.length) throw new Error(
			`A ${args.ref.slice(0, 3)} ref only lists source sessions. ${paging.join(", ")} would be ignored. ` +
			"Call again with just the ref, then read a session with its first_ref or session_id.");
	}
}

async function readSources(memory: MemoryClient, auth: MemoryAuth, ref: string) {
	const kind = ref.startsWith("kn:") ? "knowledge" : "topic";
	const sources = await memory.topicSources(auth, { ref }).catch((error: unknown) => {
		if (kind === "knowledge" && error instanceof MemoryApiError && error.status === 400 && error.code === "invalid_body") {
			throw new Error("This Memory server does not support kn: source sessions yet. Read the knowledge directly or use an ep: or tp: ref.");
		}
		throw error;
	});
	return {
		[kind]: { id: sources.ref, title: sources.title },
		episodes: sources.episodes,
		episodes_without_session: sources.episodes_without_session,
		sessions: sources.sessions,
		sessions_truncated: sources.sessions_truncated,
		next: sources.sessions.length
			? "Call read_session with ref set to a session's first_ref to read from the first source utterance, or with its session_id to read the whole session."
			: `This ${kind} has no readable source sessions.`,
	};
}

export async function readSession(memory: MemoryClient, auth: MemoryAuth, args: ReadSessionArgs): Promise<object> {
	check(args);
	try {
		if (args.ref && !args.ref.startsWith("ep:")) return await readSources(memory, auth, args.ref);
		const page = await memory.session(auth, {
			// From an ep: ref the first page starts at that utterance unless from_start; a cursor already says where.
			...(args.ref ? { ref: args.ref, ...(args.cursor === undefined && !args.from_start ? { from_ref: true } : {}) } : { session_id: args.session_id }),
			cursor: args.cursor,
			limit: args.limit ?? SESSION_DEFAULT_LIMIT,
			max_chars_per_item: args.max_chars ?? SESSION_DEFAULT_CHARS,
			...(args.include_withheld ? { include_withheld: true } : {}),
		});
		return pageView(page);
	} catch (error) {
		throw explain(error);
	}
}
