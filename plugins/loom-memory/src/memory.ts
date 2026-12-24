/**
 * memory API 클라이언트 — 이 서비스의 유일한 바깥이다.
 *
 * 툴은 계약을 **다시 구현하지 않는다.** 랭킹도, source='user' 강제도, 그래프 경계도
 * 전부 memory 쪽 라우트가 소유하고 여기는 HTTP 로 그걸 부른다 (docs/manual-memory-ops.md).
 * 계약이 두 벌이 되면 한쪽만 고쳐지는 날이 오고, 그때 MCP 유저와 loom-cli 유저가
 * 같은 그래프에서 다른 답을 받는다.
 *
 * 자격증명은 **들고 있지 않고 넘긴다.** 클라이언트의 Bearer 를 그대로 실어 보내므로
 * 유저 해석·API 키 조회·멤버십 판정이 전부 memory 의 gatewayAuth 한 곳에서 일어난다.
 */

/** /retrieve/query 결과 (memory retrieval/structured-results.ts QueryResult) */
export interface MemoryQueryHit {
	ref: string;
	type: "knowledge" | "topic" | "episode";
	id: number;
	title: string | null;
	snippet: string;
	score: number;
	evidence_at?: string | null;
	source?: string | null;
	actor_type?: string;
	/** Episodes only, when the server includes it: the session read_session can open. */
	session_id?: string | null;
}

export interface MemorySessionSummary {
	session_id: string;
	kind: "conversation" | "meeting" | "document";
	title: string | null;
	topics: Array<{ ref: string; title: string }>;
	started_at: string;
	ended_at: string | null;
	participants: string[];
	/** false: the transcript is not open to this caller; only the topics are */
	readable: boolean;
	space?: string;
}

/** /retrieve/sessions result */
export interface MemorySessionList {
	graph_ids: string[];
	sessions: MemorySessionSummary[];
	next_cursor: string | null;
}

/** /retrieve/read 결과 (memory retrieval/read.ts MemoryReadItem) */
export interface MemoryReadHit {
	origin?: "meeting";
	recordedAt?: string;
	evidence_refs?: string[];
	evidence_more?: true;
	ref: string;
	type: "knowledge" | "topic" | "episode";
	title: string | null;
	content: string;
	date: string;
	actor_type?: string;
	actor_label?: string | null;
	session_id?: string | null;
	truncated: boolean;
}

/** /retrieve/session episode (memory retrieval/session-read.ts SessionEpisode) */
export interface MemorySessionEpisode {
	ref: string;
	ts: string;
	/** null on withheld lines (the stub's role is the importer's, not the speaker's) */
	actor_type: string | null;
	actor_label: string | null;
	content: string;
	truncated: boolean;
	withheld?: true;
}

/** /retrieve/session result (memory retrieval/session-read.ts SessionPage) */
export interface MemorySessionPage {
	session_id: string;
	/** First page only (no cursor): later pages do not recount the session. */
	total?: number;
	/** First page only: lines other members said that were left out (not readable here). */
	withheld_omitted?: number;
	episodes: MemorySessionEpisode[];
	next_cursor: string | null;
	/** Name of the agent that recorded the session (for example an Orca bot), when the
	 * server knows it. Older servers leave it out. */
	agent_name?: string | null;
}

/** /retrieve/topic-sources result (memory retrieval/session-read.ts TopicSources) */
export interface MemoryTopicSources {
	ref: string;
	title: string;
	episodes: number;
	episodes_without_session: number;
	sessions: Array<{ session_id: string; episodes: number; first_ts: string; last_ts: string; first_ref: string }>;
	sessions_truncated: boolean;
}

export interface RememberResult {
	ok: true;
	id: number;
	related: Array<{ id: number; title: string | null; distance: number }>;
}

export interface MemoryCounts {
	[key: string]: unknown;
}

export interface GraphSummary {
	id: string;
	name?: string | null;
	slug?: string | null;
	kind?: string | null;
}

/** 호출자의 자격 — 검증하지 않고 그대로 넘긴다 (판정은 memory 의 gatewayAuth) */
export interface MemoryAuth {
	/** Authorization 헤더의 Bearer 원문 */
	token: string;
	/** X-Loom-Graph — 조직 그래프 선택. 미지정이면 개인 그래프 */
	graph?: string | undefined;
}

/**
 * memory 가 돌려준 실패. **status 를 들고 다니는 게 요점이다** — 401 은 재인증,
 * 403 은 권한, 400 은 모델이 고칠 수 있는 입력 오류로 서로 다르게 번역된다.
 */
export class MemoryApiError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		readonly detail?: unknown,
	) {
		super(`memory ${status} ${code}`);
		this.name = "MemoryApiError";
	}

	/** 토큰이 죽었다 — 커넥터에게 다시 인가받으라고 말해야 하는 유일한 경우 */
	get isAuth(): boolean {
		return this.status === 401;
	}
}

export interface MemoryClient {
	query(auth: MemoryAuth, body: QueryBody): Promise<{ results: MemoryQueryHit[]; vector_search?: string }>;
	read(auth: MemoryAuth, body: ReadBody): Promise<{ results: MemoryReadHit[] }>;
	remember(auth: MemoryAuth, body: RememberBody): Promise<RememberResult>;
	counts(auth: MemoryAuth): Promise<MemoryCounts>;
	recent(auth: MemoryAuth, n: number): Promise<{ episodes: unknown[] }>;
	graphs(auth: MemoryAuth): Promise<{ graphs: GraphSummary[] }>;
	sessions(auth: MemoryAuth, body: SessionsBody): Promise<MemorySessionList>;
	session(auth: MemoryAuth, body: SessionBody): Promise<MemorySessionPage>;
	topicSources(auth: MemoryAuth, body: { ref: string }): Promise<MemoryTopicSources>;
}

export interface QueryBody {
	text: string;
	limit?: number | undefined;
	types?: ReadonlyArray<"knowledge" | "topic" | "episode"> | undefined;
	query_time_scope?: { since?: number; until?: number };
}

/** since/until: unix seconds, inclusive; a session counts when it overlaps the period */
export interface SessionsBody {
	kinds?: ReadonlyArray<"conversation" | "meeting" | "document">;
	since?: number;
	until?: number;
	query?: string;
	limit?: number;
	cursor?: string;
}

export interface ReadBody {
	refs: string[];
	max_chars_per_item?: number | undefined;
}

/** Exactly one of session_id / ref; from_ref only with ref and without cursor (memory enforces). */
export interface SessionBody {
	session_id?: string | undefined;
	ref?: string | undefined;
	from_ref?: boolean | undefined;
	cursor?: string | undefined;
	limit?: number | undefined;
	max_chars_per_item?: number | undefined;
	include_withheld?: boolean | undefined;
}

export interface RememberBody {
	content: string;
	title?: string | undefined;
	category?: string | undefined;
	tags?: string[] | undefined;
	topic_id?: number | undefined;
}

export interface MemoryClientOptions {
	/** 테스트 주입 지점 — 미지정이면 전역 fetch */
	fetch?: typeof globalThis.fetch;
	/** 호출 상한 (ms). memory 가 안 돌아오면 툴이 영원히 매달리지 않는다 */
	timeoutMs?: number;
	/** The caller's own deadline (a tool call's), combined with timeoutMs. Aborting it
	 * aborts the request in flight, so it cannot commit after the caller has answered. */
	signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 30_000;

export function createMemoryClient(baseUrl: string, options: MemoryClientOptions = {}): MemoryClient {
	const doFetch = options.fetch ?? globalThis.fetch;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

	async function call<T>(auth: MemoryAuth, path: string, init: RequestInit = {}): Promise<T> {
		const headers = new Headers(init.headers);
		headers.set("authorization", `Bearer ${auth.token}`);
		if (auth.graph) headers.set("x-loom-graph", auth.graph);
		if (init.body !== undefined) headers.set("content-type", "application/json");

		let res: Response;
		try {
			res = await doFetch(`${baseUrl}${path}`, {
				...init,
				headers,
				signal: options.signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), options.signal]) : AbortSignal.timeout(timeoutMs),
				// A redirect means a response already came back; following it could turn a
				// committed write into a "connection refused" on the next hop.
				redirect: "error",
			});
		} catch (err) {
			// 네트워크·타임아웃은 **거절이 아니다.** 둘을 같은 코드로 뭉개면 클라이언트가
			// "권한 없음"과 "서버에 못 닿음"을 구분하지 못한다 (0025 의 교훈과 같은 축).
			// Only fetch's own failures are transport errors; anything else the injected
			// fetch throws (a caller's deadline before sending) keeps its meaning.
			if (!isFetchFailure(err)) throw err;
			throw transportError(err, "request");
		}

		// The deadline also covers the body: a 200 whose JSON stalls aborts here.
		let text: string;
		try {
			text = await res.text();
		} catch (err) {
			throw transportError(err, "body");
		}
		const parsed: unknown = text ? safeJson(text) : null;

		if (!res.ok) {
			const code =
				parsed && typeof parsed === "object" && typeof (parsed as { error?: unknown }).error === "string"
					? (parsed as { error: string }).error
					: `http_${res.status}`;
			throw new MemoryApiError(res.status, code, parsed);
		}
		return parsed as T;
	}

	return {
		query: (auth, body) => call(auth, "/retrieve/query", { method: "POST", body: JSON.stringify(body) }),
		read: (auth, body) => call(auth, "/retrieve/read", { method: "POST", body: JSON.stringify(body) }),
		remember: (auth, body) => call(auth, "/ingest/knowledge", { method: "POST", body: JSON.stringify(body) }),
		counts: (auth) => call(auth, "/me/memory/counts"),
		recent: (auth, n) => call(auth, `/me/memory/recent?n=${n}`),
		graphs: (auth) => call(auth, "/me/graphs"),
		sessions: (auth, body) => call(auth, "/retrieve/sessions", { method: "POST", body: JSON.stringify(body) }),
		session: (auth, body) => call(auth, "/retrieve/session", { method: "POST", body: JSON.stringify(body) }),
		topicSources: (auth, body) => call(auth, "/retrieve/topic-sources", { method: "POST", body: JSON.stringify(body) }),
	};
}

/** A failure of the transport itself, never built from a response body: a server that
 * answers 503 `{ "error": "memory_unreachable" }` gives a plain MemoryApiError.
 * - `unreachable`: the connection never opened (`reason`), so nothing was sent;
 * - `timeout`: a deadline ended a request that may have reached the service;
 * - `connection_lost`: the connection broke after it opened, or a redirect came back.
 * Status stays 503, so none reads as an authentication failure. */
export class MemoryTransportError extends MemoryApiError {
	constructor(readonly kind: "unreachable" | "timeout" | "connection_lost", readonly reason?: "refused" | "dns" | "connect_timeout" | "network", message?: string) {
		super(503, `memory_${kind}`, { reason, message });
		this.name = "MemoryTransportError";
	}
}

/** Errors a connection gives before any request byte is sent: nothing reached the service. */
const NOT_SENT: Record<string, "refused" | "dns" | "connect_timeout" | "network"> = {
	ECONNREFUSED: "refused", ENOTFOUND: "dns", EAI_AGAIN: "dns", UND_ERR_CONNECT_TIMEOUT: "connect_timeout",
	EHOSTUNREACH: "network", ENETUNREACH: "network", ENETDOWN: "network",
};

function isFetchFailure(err: unknown): boolean {
	return err instanceof TypeError || err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}

/** Once headers arrived (phase "body"), the request was sent whatever the cause says. */
function transportError(err: unknown, phase: "request" | "body"): MemoryTransportError {
	const message = err instanceof Error ? err.message : String(err);
	const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
	if (timedOut) return new MemoryTransportError("timeout", undefined, message);
	const cause = err instanceof Error ? (err as { cause?: { code?: unknown } }).cause : undefined;
	const reason = phase === "request" && typeof cause?.code === "string" ? NOT_SENT[cause.code] : undefined;
	return reason ? new MemoryTransportError("unreachable", reason, message) : new MemoryTransportError("connection_lost", undefined, message);
}

function safeJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return { error: "non_json_response", body: text.slice(0, 200) };
	}
}
