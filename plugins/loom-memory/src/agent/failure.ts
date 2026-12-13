import { MemoryApiError } from "../memory.js";

/** One deadline for a whole tool call in the worker: the auth lock, a token refresh,
 * every HTTP request and its body (read_session on a tp: ref makes two). It must end
 * before the supervisor's per-call deadline (supervisor.ts), which kills the worker
 * and answers "The Loom worker stopped responding". */
export const TOOL_DEADLINE_MS = 25_000;

/** HTTP requests end this much before the tool deadline, so a tool that already holds
 * part of an answer (a topic's sessions) can still return it. */
export function httpMarginMs(deadlineMs: number): number { return Math.min(1_000, Math.floor(deadlineMs / 5)); }

export class ToolDeadlineError extends Error {
	override name = "ToolDeadlineError";
	constructor(readonly deadlineMs: number) { super(`Tool call deadline of ${deadlineMs} ms passed.`); }
}

/** Refreshing the sign-in failed before anything was sent to the memory service. */
export class AuthRefreshError extends Error {
	override name = "AuthRefreshError";
	constructor(readonly reason: "timeout" | "unreachable" | "invalid_response") { super(`Loom sign-in refresh failed (${reason}).`); }
}

const REASONS: Record<string, string> = {
	refused: "the connection was refused", dns: "the host name could not be resolved",
	connect_timeout: "the connection timed out before it opened", network: "the network is unreachable",
};
const MAYBE_SAVED = "The save may still complete on the server. Do not save it again now: search for it in a few minutes, and save again only if it is still missing.";
const NOT_SAVED = "Nothing was sent, so nothing was saved; retry the save later.";
const READ_RETRY = "Retry later; memory_status shows whether recall is failing too.";

/** Wording for a failure to get an answer from Loom, or undefined when the error is
 * something else. It claims only what the error shows. For a write, `sent` says
 * whether its request may have left this machine; only then is the outcome unknown. */
export function memoryFailureMessage(error: unknown, write = false, sent = true): string | undefined {
	let message: string | undefined;
	let delivered = sent;
	if (error instanceof ToolDeadlineError) {
		message = `Loom did not finish this request within ${error.deadlineMs / 1000} s (sign-in and the memory service included). The local worker is still running.`;
	} else if (error instanceof AuthRefreshError) {
		message = `Loom could not refresh its sign-in: ${{ timeout: "the token service did not answer in time", unreachable: "the token service could not be reached", invalid_response: "the token service returned an unexpected response" }[error.reason]}.`;
		delivered = false;
	} else if (error instanceof MemoryApiError && error.code === "memory_unreachable") {
		const reason = (error.detail as { reason?: string } | null)?.reason;
		message = `The Loom memory service could not be reached: ${REASONS[reason ?? ""] ?? "the connection failed"}.`;
		delivered = false;
	} else if (error instanceof MemoryApiError && error.code === "memory_timeout") {
		message = "The Loom memory service did not answer in time.";
	} else if (error instanceof MemoryApiError && error.code === "memory_connection_lost") {
		message = "The connection to the Loom memory service broke before it answered.";
	} else if (error instanceof MemoryApiError && error.status >= 500) {
		message = `The Loom memory service returned an error (HTTP ${error.status}).`;
	}
	if (!message) return undefined;
	if (!write) return `${message} ${READ_RETRY}`;
	return `${message} ${delivered ? MAYBE_SAVED : NOT_SAVED}`;
}
