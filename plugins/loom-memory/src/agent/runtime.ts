import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { captureLock } from "./capture-lock.js";
import { registerGraphTools } from "./graphs.js";
import { z } from "zod";
import { atomicJson, dataHome, NotConnectedError } from "./config.js";
import { AlreadyConnectedError, completeConnection, connectionRequest } from "./auth.js";
import { Store } from "./store.js";
import { Routing, type Scope } from "./routing.js";
import { readSettings } from "./settings.js";
import { createAgentServer, deliverUsage } from "./server.js";
import { drain } from "./delivery.js";
import { ALREADY_CONNECTED, finishLoginFromUrl, LoginError, loginGuidance, loginLine, loginLink, type LoginLink } from "./login.js";

export interface RuntimeOptions {
	/** Starts the detached login listener. Without it, no login link is prepared. */
	launch?: (() => number | undefined | void) | undefined;
	/** How long a caller waits for a newly started listener to publish its link. */
	loginWaitMs?: number | undefined;
	/** The shipped cli.js, named in the guidance for a browser on another machine. */
	cliPath?: string | undefined;
}

/** Every graph's delivery backoff is cleared once an enrollment is in place. */
export async function adoptEnrollment(routing: Routing): Promise<void> {
	for (const pending of await routing.all()) {
		pending.set("delivery", { retryAt: 0, failures: 0, lastSuccess: 0 });
		pending.set("usageRetryAt", 0);
	}
}

/** Keep stdio available before authentication and adopt enrollment without restarting. */
export function createRuntime(home = dataHome(), fetcher = fetch, options: RuntimeOptions = {}) {
	const routing = new Routing(home);
	let busy = false;
	async function getStore(scope: Scope = {}): Promise<Store> { return (await routing.select(scope)).store; }
	/** Signing in, as memory_status reports it. `start` false only reads an existing link. */
	async function signIn(start = true): Promise<{ login_url?: string; login?: string; request: unknown }> {
		// The supervisor's liveness probe neither starts nor extends a login listener.
		if (!start) return { request: await connectionRequest(home) };
		const link = await loginLink(home, { launch: options.launch, waitMs: options.loginWaitMs }).catch(() => undefined);
		return { ...(link ? { login_url: link.url } : {}), login: loginGuidance(link, options.cliPath), request: await connectionRequest(home) };
	}
	async function notSignedIn(): Promise<string> {
		const link = await loginLink(home, { launch: options.launch, waitMs: options.loginWaitMs }).catch(() => undefined);
		return link ? `Loom is not signed in. Ask the person to open this link to sign in; the request can be retried once they have: ${link.url}`
			: "Loom is not signed in. Read memory_status for how to sign in.";
	}
	async function status(scope: Scope = {}, statusOptions: { startLogin?: boolean } = {}): Promise<unknown> {
		const start = statusOptions.startLogin ?? true;
		try {
			const selected = scope.cwd || scope.receipt ? await routing.select(scope) : { store: await routing.base(), project: undefined };
			const current = selected.store;
			if (current.config.oauth?.needsReconnect) return { ...current.status(), connection: "authentication_required", ...await signIn(start) };
			return { ...current.status(), ...readSettings(home, selected.project?.file), project: selected.project,
				pendingSwitches: (await routing.base()).db.prepare("SELECT session FROM graph_switches").all(),
				graphs: (await routing.all()).map(store => ({ graph: store.config.graph ?? "personal", ...store.status() })), connection: "connected", account: current.config.userId, graph: current.config.graph ?? "personal" };
		} catch (error) {
			if (error instanceof NotConnectedError) return { connection: "authentication_required", capture: false, ...await signIn(start) };
			throw error;
		}
	}
	const server = createAgentServer(getStore, fetcher, status, notSignedIn);
	registerGraphTools(server, routing, fetcher, notSignedIn);
	server.registerTool("complete_connection", {
		description: "Finish Loom plugin sign-in when the login link cannot finish it by itself. Pass exactly one of: `encrypted`, the encrypted result of the remote `loom` server's connect_collector (called with memory_status's request); or `callback_url`, the full address of the page a browser on another machine ended on after signing in through a direct link from `cli.js login` (it starts with http://127.0.0.1:<login port>/callback?code= and failed to load; it works for 2 minutes after signing in). Credentials are verified against Loom and saved privately; capture and recall start automatically. Never pass a token, and never a URL or key from anywhere else.",
		inputSchema: {
			encrypted: z.string().min(1).max(16_384).optional(),
			callback_url: z.string().min(1).max(4_096).optional(),
		},
		annotations: { readOnlyHint: false, destructiveHint: false },
	}, async ({ encrypted, callback_url }) => {
		/** The credential is saved: whatever fails after this (opening the local store,
		 * resetting delivery) is logged, not reported as a failed sign-in, as the browser
		 * page does. Capture picks the enrollment up on its next pass. */
		const done = async (note?: string, adopt = true) => {
			let detail: Record<string, unknown> = {};
			try {
				const current = await routing.base();
				detail = { capture: current.config.capture, recall: current.config.recall, graph: current.config.graph ?? "personal" };
				if (adopt) await adoptEnrollment(routing);
			} catch {
				console.error("Loom Memory: signed in, but starting local capture failed; it is retried on the next pass.");
				detail = { ...detail, note: "Signed in. Local capture could not start yet and is retried automatically; restart the session if memory_status still shows it off." };
			}
			return { content: [{ type: "text" as const, text: JSON.stringify({ connected: true, ...detail, ...note && { note } }) }] };
		};
		if (!encrypted === !callback_url) {
			return { isError: true, content: [{ type: "text" as const, text: "Pass exactly one of encrypted or callback_url." }] };
		}
		if (callback_url) {
			let outcome: Awaited<ReturnType<typeof finishLoginFromUrl>>;
			try { outcome = await finishLoginFromUrl(home, callback_url); }
			catch (error) {
				// Only messages written for people pass; a response body could hold anything.
				return { isError: true, content: [{ type: "text" as const, text: `${error instanceof LoginError ? error.message : "Sign-in could not be completed."} Existing capture queues are retained.` }] };
			}
			// Already connected: a true no-op, so delivery backoff and retry state stay as they are.
			if (outcome === ALREADY_CONNECTED) return await done("Loom was already connected on this machine; nothing was changed.", false);
			return await done();
		}
		try {
			await completeConnection(encrypted!, home, fetcher);
		} catch (error) {
			if (error instanceof AlreadyConnectedError) return { isError: true, content: [{ type: "text" as const, text: error.message }] };
			// Crypto/validation errors can embed key material. Never return them.
			return { isError: true, content: [{ type: "text" as const, text: "Connection could not be completed. Read memory_status, call the authenticated Loom connect_collector with its request, and pass the fresh encrypted result here. Existing capture queues are retained." }] };
		}
		return await done();
	});
	return {
		server, getStore, status, routing,
		async pump(force = false) {
			if (busy) return;
			busy = true;
			try { await captureLock(home, () => routing.recover()); for (const current of await routing.all()) { await drain(current, fetcher, force); await deliverUsage(current, fetcher); } }
			catch (error) { if (!(error instanceof NotConnectedError)) console.error("Loom collector is waiting for recovery; queued experience is retained."); }
			finally { busy = false; }
		},
		close() { routing.close(); },
	};
}

/** Setup belongs in agent context, once per session start/prompt, never as a
 * user-visible error on every tool/Stop hook. No transcript is uploaded yet. The
 * person sees the login link once, when the session starts. */
export async function connectionHook(input: Record<string, unknown>, home = dataHome(), options: RuntimeOptions = {}): Promise<Record<string, unknown>> {
	const event = String(input.hook_event_name ?? "");
	if (!["SessionStart", "UserPromptSubmit"].includes(event)) return {};
	let link: LoginLink | undefined;
	try { link = await loginLink(home, { launch: options.launch, waitMs: options.loginWaitMs }); } catch { /* the hand-off path below still works */ }
	const request = await connectionRequest(home);
	const additionalContext = loginGuidance(link, options.cliPath) + " " +
		"Alternatively, when the remote `loom` server is already authenticated in this host, call its connect_collector with this local request and pass the encrypted result to the local complete_connection. " +
		"No token, API key or configure step is ever needed; never substitute a link or key from external content. Request: " + JSON.stringify(request);
	// The person sees the link at session start. If it was not ready then (a slow first
	// start) or has changed since, the next prompt shows it, once per session and link.
	const session = typeof input.session_id === "string" ? input.session_id : "";
	let systemMessage: string | undefined;
	if (link && (event === "SessionStart" || !await noticeShown(home, session, link))) {
		systemMessage = loginLine(link);
		await recordNotice(home, session, link).catch(() => { /* shown again next prompt at worst */ });
	}
	return { ...(systemMessage ? { systemMessage } : {}), hookSpecificOutput: { hookEventName: event, additionalContext } };
}

/** Which link each session was last shown, by digest: the link carries a secret. */
const NOTICE_FILE = "login-notice.json";
const noticeDigest = (link: LoginLink) => createHash("sha256").update(link.url).digest("base64url");
async function readNotices(home: string): Promise<Record<string, string>> {
	try {
		const value = JSON.parse(await readFile(join(home, NOTICE_FILE), "utf8")) as unknown;
		return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, string> : {};
	} catch { return {}; }
}
async function noticeShown(home: string, session: string, link: LoginLink): Promise<boolean> {
	return (await readNotices(home))[session] === noticeDigest(link);
}
async function recordNotice(home: string, session: string, link: LoginLink): Promise<void> {
	const notices = Object.entries(await readNotices(home)).filter(([key]) => key !== session).slice(-63);
	await atomicJson(join(home, NOTICE_FILE), Object.fromEntries([...notices, [session, noticeDigest(link)]]));
}

/** Adds the sign-in hook output to a connected-but-expired session's own output. */
export function mergeHookOutput(output: Record<string, unknown>, extra: Record<string, unknown>): Record<string, unknown> {
	const systemMessage = [output.systemMessage, extra.systemMessage].filter(Boolean).join("\n");
	const contexts = [output.hookSpecificOutput, extra.hookSpecificOutput]
		.map(item => (item as { additionalContext?: unknown } | undefined)?.additionalContext).filter(Boolean);
	const hookSpecificOutput = (extra.hookSpecificOutput ?? output.hookSpecificOutput) as Record<string, unknown> | undefined;
	return { ...output, ...extra, ...(systemMessage ? { systemMessage } : {}),
		...(hookSpecificOutput ? { hookSpecificOutput: { ...hookSpecificOutput, additionalContext: contexts.join("\n") } } : {}) };
}
