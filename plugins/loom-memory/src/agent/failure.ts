import { MemoryApiError } from "../memory.js";

/** One deadline for a whole tool call in the worker: the auth lock, a token refresh,
 * every HTTP request and its body (read_session on a tp: ref makes two). It must end
 * before the supervisor's per-call deadline (supervisor.ts), which kills the worker
 * and answers "The Loom worker stopped responding". */
export const TOOL_DEADLINE_MS = 25_000;

export class ToolDeadlineError extends Error { override name = "ToolDeadlineError"; }

const WRITE_AMBIGUOUS = "The save may still have completed: search for it before saving again.";

/** Wording for a failure to get an answer from Loom, or undefined when the error is
 * something else. It claims only what the error shows: a deadline is not a refused
 * connection, and neither one says where the delay was. */
export function memoryFailureMessage(error: unknown, write = false): string | undefined {
	let message: string | undefined;
	if (error instanceof ToolDeadlineError) {
		message = `Loom did not finish this request within ${TOOL_DEADLINE_MS / 1000} s (sign-in and the memory service included). The local worker is still running.`;
	} else if (error instanceof MemoryApiError && error.code === "memory_timeout") {
		message = "The Loom memory service did not answer in time.";
	} else if (error instanceof MemoryApiError && error.code === "memory_unreachable") {
		message = "The Loom memory service could not be reached (the connection failed: network, DNS or refused).";
	}
	if (!message) return undefined;
	return write ? `${message} ${WRITE_AMBIGUOUS}` : `${message} Retry later; memory_status shows whether recall is failing too.`;
}
