import { z } from "zod";
import type { MemoryAuth, MemoryClient, MemoryQueryHit, MemorySessionSummary, QueryBody } from "./memory.js";
import { inZone, type Period, type PeriodArgs, parsePeriod, periodSchema } from "./period.js";
import { speakerName } from "./agent/speaker.js";

const cleanName = (value: string | null) => value ? speakerName(value).trim() || null : null;

const LIST_DEFAULT_LIMIT = 20;
/** /retrieve/sessions server bounds (memory retrieval/session-list.ts) */
const LIST_MAX_LIMIT = 50;
const LIST_MAX_QUERY_CHARS = 200;

export const SEARCH_PERIOD_DESCRIPTION =
	"For questions about a time (\"last week\", \"since the release\"), pass since/until: only what was said in that period comes back, and evidence_at uses that time zone. Without a period, evidence_at is UTC when supplied. " +
	"An omitted date was not supplied. A null date means the time is unknown. " +
	"Knowledge actor_type identifies human (user), agent (assistant) or mixed evidence when known. " +
	"Read the full evidence with memory_read before relying on a match. To see which meetings or conversations there were, use list_sessions instead.";

/** What to add to a query's body. Nothing without a period: such a request must stay exactly as it was. */
export function periodBody(period: Period | undefined): Pick<QueryBody, "query_time_scope"> {
	return period ? { query_time_scope: period.scope } : {};
}

/** When the thing was said, in the zone the agent asked in. Null when memory does not know. */
function evidenceAt(hit: MemoryQueryHit, period: Period): string | null {
	return typeof hit.evidence_at === "string" && Number.isFinite(Date.parse(hit.evidence_at))
		? inZone(hit.evidence_at, period.read.timezone) : null;
}

function periodNote(hits: readonly Pick<MemoryQueryHit, "evidence_at">[]): string | undefined {
	if (hits.length === 0) {
		return "Nothing in memory matched inside this period. That is not proof it did not happen: try other words, a wider period, or list_sessions for the same period to see what was recorded.";
	}
	if (hits.some((hit) => hit.evidence_at === null)) {
		return "Results with evidence_at null have no recorded time, so the period could not be applied to them. Do not report them as something from this period.";
	}
	return undefined;
}

export function searchNote(status: string | undefined, periodWarning?: string) {
	const warning = status === "partial" ? "Meaning search ran for only some result types. Try searching again."
		: status && status !== "completed" ? "Meaning search was unavailable. Only word and related lexical signals were used. Try searching again."
		: undefined;
	return [warning, periodWarning].filter(Boolean).join(" ");
}

export function searchResults(response: { results: MemoryQueryHit[]; vector_search?: string }, period?: Period) {
	const { results: hits, vector_search } = response;
	if (!period) {
		const note = searchNote(vector_search);
		return note ? { ...response, note } : response;
	}
	const results = hits.map(hit => {
		const { ref, type, id, title, snippet, score, source, actor_type, session_id } = hit;
		return { ref, type, id, title, snippet, score, source, actor_type, session_id,
			...(hit.evidence_at !== undefined ? { evidence_at: evidenceAt(hit, period) } : {}) };
	});
	const note = searchNote(vector_search, periodNote(results));
	return { results, period: period.read, vector_search, ...(note ? { note } : {}) };
}

// ── list_sessions ───────────────────────────────────────────────────────────

export const LIST_SESSIONS_DESCRIPTION =
	"List this person's recorded meetings and past conversations, newest first, optionally within a period or by name. " +
	"Use it for \"the last meeting\", \"last week's meetings\", \"the meeting with Alice\": pick one and pass its `session_id` to read_session to read it in order, continuing with next_cursor until the end. " +
	"Only meetings that have ended and been stored in memory are listed, so a meeting that is still running, just ended, or was never recorded is not here; when nothing comes back, say no stored meeting was found rather than that there was none. " +
	"Meetings usually have no title: `topics` says what each one was about. " +
	"`readable: false` means its transcript is not open to this person; use memory_read with its topic ids instead. " +
	"To find what was said about a subject, use memory_search with since/until, then memory_read for the full text.";

export function listSessionsSchema() {
	return {
		kind: z
			.enum(["meeting", "conversation", "any"])
			.describe('"meeting" for recorded meetings, "conversation" for past chats and coding sessions, "any" for both.'),
		...periodSchema(),
		query: z
			.string()
			.trim()
			.min(1)
			.max(LIST_MAX_QUERY_CHARS)
			.optional()
			.describe("Words that must all appear in the title, a topic title or an attendee's name. A few words, not a sentence."),
		limit: z.number().int().min(1).max(LIST_MAX_LIMIT).optional().describe(`Sessions per page (1-${LIST_MAX_LIMIT}, default ${LIST_DEFAULT_LIMIT})`),
		cursor: z.string().min(1).max(1024).optional().describe("next_cursor from the previous page, with the same other arguments"),
	};
}

export interface ListSessionsArgs extends PeriodArgs {
	kind: "meeting" | "conversation" | "any";
	query?: string | undefined;
	limit?: number | undefined;
	cursor?: string | undefined;
}

export async function listSessions(memory: MemoryClient, auth: MemoryAuth, args: ListSessionsArgs, defaultTimezone?: string) {
	const period = parsePeriod(args, defaultTimezone);
	const timezone = args.timezone?.trim() || defaultTimezone;
	const page = await memory.sessions(auth, {
		kinds: args.kind === "any" ? ["meeting", "conversation"] : [args.kind],
		...period?.scope,
		...(args.query ? { query: args.query } : {}),
		limit: args.limit ?? LIST_DEFAULT_LIMIT,
		...(args.cursor ? { cursor: args.cursor } : {}),
	});
	const notes: string[] = [];
	if (page.sessions.length === 0) {
		notes.push(
			"No stored session matched. Only sessions that ended and were stored in memory are listed, so this does not mean none took place." +
				(args.query ? " query matches names and topic titles only; memory_search looks at what was said." : ""),
		);
	} else if (args.kind !== "conversation") {
		notes.push("Only meetings that ended and were stored in memory are listed; a newer one may exist.");
	}
	if (page.sessions.some((s) => !s.readable)) {
		notes.push("Sessions with readable false cannot be opened with read_session; read their topics by id instead.");
	}
	return {
		...(period ? { period: period.read } : {}),
		sessions: page.sessions.map((s) => toListed(s, timezone)),
		next_cursor: page.next_cursor,
		...(notes.length > 0 ? { note: notes.join(" ") } : {}),
	};
}

function toListed(s: MemorySessionSummary, timezone: string | undefined) {
	// A topic can be visible even when the caller cannot see the meeting itself.
	const title = s.readable === true ? cleanName(s.title) : null;
	return {
		session_id: s.session_id,
		kind: s.kind,
		...(title ? { title } : {}),
		started_at: inZone(s.started_at, timezone),
		...(s.ended_at ? { ended_at: inZone(s.ended_at, timezone) } : {}),
		...(s.readable === true && s.kind === "meeting" && s.participants.length > 0 ? { participants: s.participants.map(cleanName).filter((n) => n !== null) } : {}),
		topics: s.topics.map((t) => ({ id: t.ref, title: cleanName(t.title) ?? "" })),
		readable: s.readable,
		...(s.space ? { space: s.space } : {}),
	};
}
