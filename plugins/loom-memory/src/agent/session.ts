import { memoryFailureMessage } from "./failure.js";
import { MemoryApiError, type MemoryAuth, type MemoryClient, type MemorySessionPage, type MemoryTopicSources } from "../memory.js";
import { renderTranscript } from "./transcript.js";

/** /retrieve/session bounds (nd-cloud memory retrieval/session-read.ts). Checking them
 * here saves a 400 round trip; the memory API still enforces them. */
export const SESSION_DEFAULT_LIMIT = 50;
export const SESSION_MAX_LIMIT = 200;
export const SESSION_DEFAULT_CHARS = 2_000;
export const SESSION_MIN_CHARS = 80;
export const SESSION_MAX_CHARS = 50_000;
export const SESSION_REF = /^(?:ep|tp):\d+$/;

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
export const SERVER_TOO_OLD = "This Loom server is too old for read_session: it has no /retrieve/session or /retrieve/topic-sources endpoint (added in nd-cloud #608). " +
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
	if ((args.ref === undefined) === (args.session_id === undefined)) throw new Error("Give exactly one of `ref` (an ep: or tp: id from search) or `session_id`.");
	if (args.ref?.startsWith("tp:") && args.cursor !== undefined) {
		throw new Error("A cursor continues one session, not a topic. Call again with the session_id this tool returned and that cursor.");
	}
}

async function readTopic(memory: MemoryClient, auth: MemoryAuth, args: ReadSessionArgs, ref: string) {
	const sources: MemoryTopicSources = await memory.topicSources(auth, { ref });
	const topic = {
		topic: { id: sources.ref, title: sources.title },
		episodes: sources.episodes,
		episodes_without_session: sources.episodes_without_session,
		sessions: sources.sessions,
		sessions_truncated: sources.sessions_truncated,
	};
	const first = sources.sessions[0];
	if (!first) return { ...topic, next: "This topic has no readable source sessions; read its episodes with memory_read instead." };
	let page: MemorySessionPage;
	try {
		page = await memory.session(auth, {
			ref: first.first_ref, ...(args.from_start ? {} : { from_ref: true }),
			limit: args.limit ?? SESSION_DEFAULT_LIMIT, max_chars_per_item: args.max_chars ?? SESSION_DEFAULT_CHARS,
			...(args.include_withheld ? { include_withheld: true } : {}),
		});
	} catch (error) {
		// The topic and its sessions were read; keep them, so a failed first session
		// (read_timeout, ref_not_in_session) still leaves the agent a way forward.
		return {
			...topic, error: explain(error).message,
			next: "The first listed session could not be read. Retry, or read a listed session with its first_ref or session_id.",
		};
	}
	return {
		...topic, ...pageView(page),
		next: (args.from_start ? "Read the first listed session from its start." : "Read the first listed session from where this topic starts in it (from_start: true reads it from the beginning).") +
			" Continue it with session_id and next_cursor; read another listed session with its first_ref or session_id.",
	};
}

/** read_session: a session by id, the session around an ep: ref, or the first
 * session a tp: topic was built from, rendered as transcript lines. */
export async function readSession(memory: MemoryClient, auth: MemoryAuth, args: ReadSessionArgs): Promise<object> {
	check(args);
	try {
		if (args.ref?.startsWith("tp:")) return await readTopic(memory, auth, args, args.ref);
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
