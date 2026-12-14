import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { decodeJwt } from "jose";
import { z } from "zod";
import { AlreadyConnectedError, AuthLockReleaseError, authLock, currentEnrollment, enroll, enrollmentUrl, tokensSchema } from "./auth.js";
import { atomicJson, dataHome, LOGIN_SECRET_LIMIT, retireLoginKeys } from "./config.js";

/**
 * The plugin's own browser login: OAuth 2.1 authorization code with PKCE against
 * Loom's authorization server, as a public client registered through Dynamic Client
 * Registration (RFC 7591) with a loopback redirect (RFC 8252 §7.3).
 *
 * A small detached listener (`cli.js login-listener`) on 127.0.0.1 serves every
 * session on the machine. The link people are given is the listener's own
 * `http://127.0.0.1:<port>/login/<key>`; the session-start message, memory_status and
 * the agent's guidance carry it, so the model sees it too. What makes that safe:
 *
 * - The key is random and lives only in the owner's 0600 `login.json`, so another
 *   local user who finds the port cannot start a sign-in.
 * - Only a top-level browser navigation the person started (Sec-Fetch-Mode navigate,
 *   Sec-Fetch-Site none: opened from the agent, a terminal, or typed) is redirected to
 *   Loom. Any other client that requests the link, a model's fetch tool included, gets
 *   a page saying to open it in a browser, and never an authorization URL or state.
 *   A visit another site started is refused.
 * - Each redirect starts a separate flow whose state and PKCE verifier exist only in
 *   the listener's memory; the callback must carry a state this listener issued.
 * - The direct authorization link for a browser on another machine (it carries a
 *   state) comes only from `/direct/<cliKey>`, where cliKey is a second secret in
 *   `login.json` that is never shown: `cli.js login` prints it in the person's terminal.
 * - The first enrollment to save wins; nothing replaces a working credential. After
 *   it, no new flow starts, but tabs already open on a flow are still answered.
 * - A listener's two keys go on the retired list (retired-credentials.json) when
 *   login.json stops naming it, so text captured later still has them scrubbed.
 *
 * Threat model. Protected: other local users (they cannot read the 0600 files and the
 * listener checks no identity besides the keys in them); web pages in the person's
 * browser (Host check against DNS rebinding, Sec-Fetch-Site/Origin refusal of visits
 * another site starts, no CORS, so a page cannot read a flow's state or authorization
 * link); and a model or tool that only sees the link (it gets no state, so it cannot
 * pin the sign-in to an account of its choosing). Not protected: any process running
 * as the same OS user. Such a process can send the Sec-Fetch headers a browser sends,
 * read `cliKey` from `login.json`, or run `cli.js login`, and so start a sign-in of its
 * own; it can equally read `config.json` and use the saved credentials, so the login
 * flow adds no access it lacks. Same-user processes are trusted on purpose, as they
 * are by every credential file in this directory.
 *
 * `login.json` (pid, port, a random id it answers with, the two keys, expiry) names the
 * listener. Every reader validates it and asks the listener for that id before trusting
 * it. The registration is kept in `oauth-client.json` and reused only when its issuer
 * and redirect URI are exactly this listener's.
 */

export const LOGIN_FILE = "login.json";
/** Ends a sign-in callback that finds Loom already connected: nothing was exchanged. */
export const ALREADY_CONNECTED = "already_connected";
export const CLIENT_FILE = "oauth-client.json";
/** How long an idle listener stays up. Every hand-out of its link extends it, up to
 * MAX_LIFETIME_MS from its start. */
export const LOGIN_TTL_MS = 30 * 60_000;
export const MAX_LIFETIME_MS = 2 * 60 * 60_000;
/** One authorization flow: Loom keeps its authorization request for 10 minutes. */
export const FLOW_TTL_MS = 10 * 60_000;
/** Loom's authorization code is valid for 2 minutes after the person signs in. */
export const CODE_TTL_TEXT = "2 minutes";
export const CODE_TTL_MS = 2 * 60_000;
const CALLBACK_PATH = "/callback";
const LOGIN_PATH = "/login";
const SCOPE = "memory:read memory:write";
const CLIENT_NAME = "Loom Memory plugin";
const MAX_FLOWS = 32;

const loginFileSchema = z.object({
	pid: z.number().int().positive(),
	port: z.number().int().min(1024).max(65_535),
	id: z.string().regex(/^[A-Za-z0-9_-]{22,64}$/),
	/** The secret in the link. Only the owner of this 0600 file and the person given the
	 * link can start a sign-in; another local user who finds the port cannot. */
	key: z.string().regex(/^[A-Za-z0-9_-]{32,64}$/),
	/** For `cli.js login`'s direct link only; never shown anywhere. */
	cliKey: z.string().regex(/^[A-Za-z0-9_-]{32,64}$/),
	expiresAt: z.number(),
	/** A listener this one took over from that still finishes the flows it started, so
	 * a callback address pasted from one of them still reaches it. */
	retiring: z.object({ pid: z.number().int().positive(), port: z.number().int().min(1024).max(65_535), id: z.string().regex(/^[A-Za-z0-9_-]{22,64}$/) }).strict().optional(),
	/** Keys of replaced listeners that could not be put on the retired list: kept here,
	 * where the redactor also reads, until a later takeover retires them. */
	unretired: z.array(z.string().regex(/^[A-Za-z0-9_-]{32,64}$/)).max(LOGIN_SECRET_LIMIT).optional(),
}).strict();
type LoginFile = z.infer<typeof loginFileSchema>;
const clientSchema = z.object({
	issuer: z.string(), clientId: z.string().regex(/^[A-Za-z0-9_.-]{1,200}$/), redirectUri: z.string(), port: z.number().int(),
}).strict();
type ClientRecord = z.infer<typeof clientSchema>;
/** What may be shown: the listener's start link and its port (for SSH forwarding). */
export interface LoginLink { url: string; port: number; expiresAt: number }

/** An error whose message is safe to show the person and the agent. */
export class LoginError extends Error {}
/** The listener is too close to its total lifetime to start another flow. */
class RetiringError extends LoginError {}

const loopback = (port: number, path: string) => `http://127.0.0.1:${port}${path}`;
const digestOf = (value: string) => createHash("sha256").update(value).digest("base64url");
function sameSecret(a: string, b: string): boolean {
	const x = Buffer.from(digestOf(a)), y = Buffer.from(digestOf(b));
	return timingSafeEqual(x, y);
}

function pidAlive(pid: number): boolean {
	// EPERM is another user's process: never ours.
	try { process.kill(pid, 0); return true; } catch { return false; }
}

/** login.json, only when well-formed and within a sane lifetime. */
async function readLogin(home: string, now: number | null = Date.now()): Promise<LoginFile | undefined> {
	try {
		const login = loginFileSchema.parse(JSON.parse(await readFile(join(home, LOGIN_FILE), "utf8")));
		return now === null || login.expiresAt > now && login.expiresAt <= now + LOGIN_TTL_MS + 60_000 ? login : undefined;
	} catch { return undefined; }
}

type Listener = Pick<LoginFile, "pid" | "port" | "id">;
/** Whether the named listener is running, and what it says of itself. */
async function status(listener: Listener, touch = false): Promise<{ expiresAt: number; acceptsUntil: number } | undefined> {
	if (!pidAlive(listener.pid)) return undefined;
	try {
		const response = await fetch(`${loopback(listener.port, "/status")}${touch ? "?touch=1" : ""}`, { redirect: "error", signal: AbortSignal.timeout(1_500) });
		const body = z.object({ id: z.string(), expiresAt: z.number(), acceptsUntil: z.number() }).parse(await response.json());
		return body.id === listener.id && body.expiresAt <= Date.now() + LOGIN_TTL_MS + 60_000 ? body : undefined;
	} catch { return undefined; }
}
/** The listener named by login.json, when it can still take a new sign-in; `touch`
 * extends its life. */
async function probe(login: LoginFile, touch: boolean): Promise<LoginFile | undefined> {
	const body = await status(login, touch);
	// A listener that could not see a new sign-in through to its end is not handed
	// out; a fresh one takes over while this one finishes the flows it started.
	return body && body.acceptsUntil > Date.now() ? { ...login, expiresAt: body.expiresAt } : undefined;
}
const isConnected = (config: Awaited<ReturnType<typeof currentEnrollment>> | undefined) => !!config?.oauth && !config.oauth.needsReconnect;
const linkOf = (login: LoginFile): LoginLink => ({ url: loopback(login.port, `${LOGIN_PATH}/${login.key}`), port: login.port, expiresAt: login.expiresAt });

/** A child process that keeps the loopback listener open after the caller exits. */
export function detachedListener(cliPath: string): () => number | undefined {
	return () => {
		const child = spawn(process.execPath, [cliPath, "login-listener"], { detached: true, stdio: "ignore", env: process.env, windowsHide: true });
		child.on("error", () => { /* No link this time; the /mcp path still works. */ });
		child.unref();
		// Its pid: a caller keeps waiting while it is still starting.
		return child.pid;
	};
}

/**
 * The login link of the running listener, starting one when there is none. Handing
 * a link out extends the listener's life, so a link given to one session is never
 * replaced under it by another session asking. Undefined when no listener can be
 * started within `waitMs`.
 */
export async function loginLink(home = dataHome(), options: { launch?: (() => number | undefined | void) | undefined; waitMs?: number | undefined } = {}): Promise<LoginLink | undefined> {
	const existing = await readLogin(home);
	const live = existing && await probe(existing, true);
	if (live) return linkOf(live);
	if (!options.launch) return undefined;
	const child = options.launch();
	const started = Date.now();
	const deadline = started + (options.waitMs ?? 5_000);
	while (Date.now() < deadline) {
		await new Promise(resolve => setTimeout(resolve, 100));
		const login = await readLogin(home);
		const ready = login && await probe(login, true);
		if (ready) return linkOf(ready);
		// The listener publishes right after binding. A cold start (a first run, a slow
		// disk, macOS scanning a new process) can take seconds, so the wait goes on while
		// the process just started, or the one login.json names, is alive; only when
		// neither is does it end early.
		if (Date.now() - started > 2_000 && !(login && pidAlive(login.pid)) && !(typeof child === "number" && pidAlive(child))) return undefined;
	}
	return undefined;
}

async function listen(server: Server, port: number): Promise<number> {
	await new Promise<void>((resolve, reject) => {
		const fail = (error: Error) => { server.off("listening", ok); reject(error); };
		const ok = () => { server.off("error", fail); resolve(); };
		server.once("error", fail); server.once("listening", ok);
		server.listen(port, "127.0.0.1");
	});
	return (server.address() as { port: number }).port;
}

async function register(issuer: string, redirectUri: string, fetcher: typeof fetch): Promise<string> {
	const response = await fetcher(`${issuer}/oauth/register`, {
		method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
		body: JSON.stringify({ client_name: CLIENT_NAME, redirect_uris: [redirectUri], grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"], token_endpoint_auth_method: "none", scope: SCOPE }),
		redirect: "error", signal: AbortSignal.timeout(8_000),
	});
	if (!response.ok) throw new LoginError(`Loom refused to register the plugin for login (HTTP ${response.status}).`);
	return clientSchema.shape.clientId.parse((await response.json() as { client_id?: unknown }).client_id);
}

/** The paste-back fallback for a browser on another machine: the address of the
 * callback page it could not load. Accepted only as this listener's own callback
 * address; only its code and state are passed on, to the listener, which alone holds
 * the matching verifier. The URL itself is never fetched. */
export async function finishLoginFromUrl(home: string, callbackUrl: string): Promise<LoginOutcome> {
	// Already connected (this callback was used, or another sign-in finished): nothing to
	// do, whether or not a listener is still up.
	if (isConnected(await currentEnrollment(home))) return ALREADY_CONNECTED;
	const login = await readLogin(home, null);
	// The current listener, or one it took over from that still finishes its flows: a
	// flow started just before the takeover must not be refused here.
	const running: Listener[] = [];
	for (const listener of [login, login?.retiring]) if (listener && await status(listener)) running.push(listener);
	if (!running.length) throw new LoginError("No Loom login is waiting. Read memory_status for a new login link.");
	// Exactly the registered redirect URI, as Loom sent it, before any URL normalization.
	const pasted = callbackUrl.trim();
	const live = running.find(listener => pasted.startsWith(`${loopback(listener.port, CALLBACK_PATH)}?`));
	if (!live || /[\s#]/.test(pasted)) {
		throw new LoginError(`callback_url must be the address of this login's callback page, starting with ${loopback(running[0]!.port, CALLBACK_PATH)}?`);
	}
	const url = new URL(pasted);
	if (url.searchParams.get("error")) throw new LoginError("The sign-in was cancelled or refused. Open the login link again.");
	const code = url.searchParams.get("code"), state = url.searchParams.get("state");
	if (!code || !state) throw new LoginError("callback_url has no code and state. Paste the full address, including everything after the ?.");
	const response = await fetch(`${loopback(live.port, CALLBACK_PATH)}?${new URLSearchParams({ code, state })}`,
		{ redirect: "error", signal: AbortSignal.timeout(30_000) });
	const outcome = decodeURIComponent(response.headers.get("x-loom-login") ?? "");
	const warning = decodeURIComponent(response.headers.get(WARNING_HEADER) ?? "");
	const saved = response.headers.get(SAVED_HEADER) === "1";
	await response.body?.cancel();
	if (outcome !== "signed_in" && outcome !== ALREADY_CONNECTED) {
		// This sign-in was saved, but releasing the lock failed: that is what happened, not
		// an earlier connection, and the message names what was left behind.
		if (saved && outcome) throw new LoginError(outcome);
		// A late resend of a callback another sign-in beat: report the connection, not
		// the refused flow.
		if (isConnected(await currentEnrollment(home))) return ALREADY_CONNECTED;
		throw new LoginError(outcome || "The sign-in could not be completed. Open the login link again.");
	}
	// Signed in, with what the page said about the lock: never dropped on the way back.
	if (outcome === "signed_in" && warning) return { signed_in: warning };
	return outcome;
}

/** Headers the callback page carries for finishLoginFromUrl beside x-loom-login: what the
 * page says about a sign-in saved with a warning, and that a refused outcome is a sign-in
 * that was saved (the lock could not be released). */
const WARNING_HEADER = "x-loom-login-warning", SAVED_HEADER = "x-loom-login-saved";
/** How a pasted callback ended: signed in, already connected, or signed in with a warning
 * the person must see (`signed_in` holds it). */
export type LoginOutcome = "signed_in" | typeof ALREADY_CONNECTED | { signed_in: string };
/** A sign-in that was saved, though releasing the lock afterwards failed. */
class SavedLoginError extends LoginError {}

function page(response: ServerResponse, status: number, title: string, body: string, outcome?: string, extra: Record<string, string> = {}): void {
	if (response.headersSent) return;
	const escape = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
	response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
		"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'", "x-content-type-options": "nosniff",
		...(outcome ? { "x-loom-login": encodeURIComponent(outcome) } : {}), ...extra });
	response.end(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${escape(title)}</title>` +
		`<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#222}</style></head>` +
		`<body><h1>${escape(title)}</h1><p>${escape(body)}</p></body></html>`);
}

type Ending = "signed_in" | "expired" | "superseded" | "connected";

/**
 * Runs the loopback listener until a sign-in succeeds (here or through the /mcp
 * path), it has been idle for its lifetime, or another listener took over. Resolves
 * with how it ended, or "busy" when another live listener already serves.
 */
export async function runLoginListener(home = dataHome(), options: { fetcher?: typeof fetch; ttlMs?: number; flowTtlMs?: number;
	codeTtlMs?: number; maxLifetimeMs?: number; onFinished?: () => Promise<void> | void; cliPath?: string; stop?: AbortSignal } = {}): Promise<Ending | "busy"> {
	const fetcher = options.fetcher ?? fetch;
	const ttl = options.ttlMs ?? LOGIN_TTL_MS;
	const flowTtl = options.flowTtlMs ?? FLOW_TTL_MS;
	// A code issued just before Loom's authorization request expires is still good for
	// its own 2 minutes, so a flow's callback is accepted that much longer. (Scaled with
	// a shortened flow lifetime, for tests.)
	const codeTtl = options.codeTtlMs ?? CODE_TTL_MS * flowTtl / FLOW_TTL_MS;
	const callbackTtl = flowTtl + codeTtl;
	// Trusted once, at start: the process environment, the existing enrollment or the
	// built-in default. Never login.json, oauth-client.json or a callback.
	const issuer = enrollmentUrl(await currentEnrollment(home));
	const id = randomBytes(24).toString("base64url");
	const key = randomBytes(32).toString("base64url");
	const cliKey = randomBytes(32).toString("base64url");
	const startedAt = Date.now();
	const maxLifetime = options.maxLifetimeMs ?? MAX_LIFETIME_MS;
	let expiresAt = startedAt + ttl;
	/** The last moment a new flow can start and still finish within the total lifetime. */
	const acceptsUntil = startedAt + maxLifetime - callbackTtl;
	let port = 0;
	let registration: Promise<ClientRecord> | undefined;
	const flows = new Map<string, { verifier: string; client: ClientRecord; createdAt: number }>();
	/** Callbacks being answered. They run one at a time, so only one sign-in can win. */
	let exchanging = 0;
	let callbacks: Promise<void> = Promise.resolve();
	let signedIn = false;
	/** The listener this one took over from, while it may still be finishing flows. */
	let retiring: Listener | undefined;
	let previous: LoginFile | undefined;
	/** Replaced listeners' keys not yet on the retired list. */
	let unretired: string[] | undefined;
	const record = (): LoginFile => ({ pid: process.pid, port, id, key, cliKey, expiresAt, ...retiring && { retiring }, ...unretired && { unretired } });
	let resolveEnd!: (how: Ending) => void;
	const ended = new Promise<Ending>(resolve => { resolveEnd = resolve; });

	/** Whether login.json still names this listener, whatever its expiry. */
	const ours = async () => (await readLogin(home, null))?.id === id;
	const publish = () => authLock(home, async () => {
		if (!await ours()) return false;
		await atomicJson(join(home, LOGIN_FILE), record());
		return true;
	});
	/** Never past the total lifetime: a link handed out again and again does not keep a
	 * listener up for ever. */
	const extend = async (until: number) => {
		const capped = Math.min(until, startedAt + maxLifetime);
		if (capped > expiresAt) { expiresAt = capped; await publish(); }
	};
	/** A stored registration is reused only when it is exactly this listener's. */
	const client = () => registration ??= (async () => {
		const redirectUri = loopback(port, CALLBACK_PATH);
		let saved: ClientRecord | undefined;
		try { saved = clientSchema.parse(JSON.parse(await readFile(join(home, CLIENT_FILE), "utf8"))); } catch { /* none or invalid */ }
		if (saved && saved.issuer === issuer && saved.redirectUri === redirectUri && saved.port === port) return saved;
		const fresh = { issuer, clientId: await register(issuer, redirectUri, fetcher), redirectUri, port };
		await atomicJson(join(home, CLIENT_FILE), fresh);
		return fresh;
	})().catch((error: unknown) => { registration = undefined; throw error; });

	const liveFlows = (now = Date.now()) => [...flows.values()].filter(flow => now - flow.createdAt <= callbackTtl).length;
	async function startFlow(): Promise<string> {
		// A flow must be able to finish before the listener's total lifetime ends.
		if (Date.now() >= acceptsUntil) throw new RetiringError();
		const registered = await client();
		const now = Date.now();
		// Registering can take seconds: check again that the flow still fits.
		if (now >= acceptsUntil || now > expiresAt) throw new RetiringError();
		for (const [state, flow] of flows) if (now - flow.createdAt > callbackTtl) flows.delete(state);
		// A sign-in in progress is never pushed out by newer visits.
		if (flows.size >= MAX_FLOWS) {
			// A slot is held for Loom's request lifetime plus the code's.
			throw new LoginError(`Too many Loom sign-ins are open on this machine. Finish one, or wait ${Math.max(1, Math.ceil(callbackTtl / 60_000))} minutes.`);
		}
		const verifier = randomBytes(32).toString("base64url");
		const state = randomBytes(24).toString("base64url");
		flows.set(digestOf(state), { verifier, client: registered, createdAt: now });
		await extend(now + callbackTtl + 60_000);
		const authorize = new URL(`${issuer}/oauth/authorize`);
		for (const [name, value] of Object.entries({ response_type: "code", client_id: registered.clientId, redirect_uri: registered.redirectUri,
			code_challenge: digestOf(verifier), code_challenge_method: "S256", state, scope: SCOPE, resource: `${issuer}/mcp` })) authorize.searchParams.set(name, value);
		return authorize.toString();
	}

	/** Returns false when Loom was already connected and nothing was exchanged; when the
	 * sign-in was saved but its lock only marked released, what that release error says. */
	async function exchange(code: string | null, state: string | null): Promise<boolean | string> {
		// Single use: a flow is gone as soon as a callback names it.
		const digest = state ? digestOf(state) : "";
		const flow = flows.get(digest); flows.delete(digest);
		if (!flow || Date.now() - flow.createdAt > callbackTtl) throw new LoginError("This sign-in does not belong to a current Loom login on this machine, or it expired. Open the login link again.");
		if (!code) throw new LoginError("The sign-in did not return an authorization code.");
		// A sign-in that completed first (here, or through /mcp) wins; a later one does
		// not spend its code or replace that credential.
		const connected = await currentEnrollment(home);
		if (signedIn || connected?.oauth && !connected.oauth.needsReconnect) return false;
		// The issuer is checked against the trusted enrollment before the code and
		// verifier are sent anywhere.
		if (enrollmentUrl(await currentEnrollment(home)) !== issuer || flow.client.issuer !== issuer) {
			throw new LoginError("The Loom configuration changed during sign-in. Open the login link again.");
		}
		const response = await fetcher(`${issuer}/oauth/token`, {
			method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
			body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: flow.verifier,
				client_id: flow.client.clientId, redirect_uri: flow.client.redirectUri }),
			redirect: "error", signal: AbortSignal.timeout(8_000),
		});
		if (!response.ok) throw new LoginError(`Loom did not accept this sign-in; the code is valid for ${CODE_TTL_TEXT} after signing in. Open the login link again.`);
		const tokens = tokensSchema.parse(await response.json());
		const userId = z.string().uuid().parse(decodeJwt(tokens.access_token).sub);
		let released: AuthLockReleaseError | undefined;
		try { released = await enroll(home, tokens, userId, fetcher, issuer); }
		catch (error) {
			if (error instanceof AlreadyConnectedError) return false;
			if (error instanceof AuthLockReleaseError) throw new SavedLoginError(`Your Loom sign-in was saved, but ${error.message}`);
			throw new LoginError(error instanceof Error && error.name === "Error" ? error.message : "Loom account verification failed.");
		}
		return released ? `Your Loom sign-in was saved, but ${released.message}` : true;
	}

	async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		// Only this listener's own origin: a page elsewhere that rebinds a DNS name to
		// 127.0.0.1 must not read a flow's authorization link.
		if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(request.headers.host ?? "")) { response.writeHead(421).end(); return; }
		const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
		if (request.method !== "GET") { response.writeHead(405).end(); return; }
		const fromElsewhere = () => {
			// A page on another site may navigate here; only the person's own visit
			// (typed, opened from the terminal or agent, or forwarded) starts a sign-in.
			const site = request.headers["sec-fetch-site"];
			const origin = request.headers.origin;
			return site === "cross-site" || site === "same-site" || origin !== undefined && origin !== `http://${request.headers.host}`;
		};
		if (url.pathname === "/status") {
			if (url.searchParams.get("touch")) await extend(Date.now() + ttl).catch(() => { /* still serving; extended next time */ });
			response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
			response.end(JSON.stringify({ id, expiresAt, acceptsUntil })); return;
		}
		const authorizeOr503 = async (): Promise<string | undefined> => {
			try { return await startFlow(); }
			catch (error) {
				if (error instanceof RetiringError) page(response, 410, "This Loom login link has expired", "Ask your coding agent for a new login link.");
				else page(response, 503, "Loom sign-in is not available right now", error instanceof LoginError ? `${error.message} Reload this page to retry.` : "Loom could not be reached. Reload this page to retry.");
				return undefined;
			}
		};
		/** Signed in, here or elsewhere: no new flow starts, but tabs already open are
		 * still answered. */
		const done = async () => signedIn || isConnected(await currentEnrollment(home).catch(() => undefined));
		if (url.pathname.startsWith("/direct/")) {
			// For a browser on another machine without port forwarding: cli.js login reads
			// cliKey from the owner's login.json and prints the result in the terminal.
			if (!sameSecret(url.pathname.slice("/direct/".length), cliKey) || fromElsewhere()) { response.writeHead(404).end(); return; }
			if (await done()) { response.writeHead(409, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }).end(ALREADY_CONNECTED); return; }
			const authorize = await authorizeOr503(); if (!authorize) return;
			response.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
			response.end(authorize); return;
		}
		if (url.pathname === LOGIN_PATH || url.pathname.startsWith(`${LOGIN_PATH}/`)) {
			if (!sameSecret(url.pathname.slice(LOGIN_PATH.length + 1), key)) { response.writeHead(404).end(); return; }
			if (fromElsewhere()) {
				page(response, 403, "Loom sign-in was not started", "Another website opened this link, so the sign-in was refused. " +
					"Copy the login link, paste it into your browser's address bar and press Enter.");
				return;
			}
			if (await done()) { page(response, 200, "Loom is already connected", "Loom is already signed in on this machine; nothing was changed. You can close this tab.", ALREADY_CONNECTED); return; }
			if (Date.now() > expiresAt) { page(response, 410, "This Loom login link has expired", "Ask your coding agent for a new login link."); return; }
			// Only the person's own browser gets a flow: a client that reads the link but is
			// not a top-level navigation they started never sees a state.
			if (request.headers["sec-fetch-mode"] !== "navigate" || request.headers["sec-fetch-site"] !== "none") {
				const cli = options.cliPath ? `node ${shellQuote(options.cliPath)} login` : "the plugin's `node dist/cli.js login`";
				page(response, 200, "Open this link in your web browser", "This is the Loom sign-in link. Open it in your web browser (paste it into the address bar) to sign in. " +
					`If your browser is too old to send Sec-Fetch headers, run ${cli} in a terminal on this machine instead.`);
				return;
			}
			const authorize = await authorizeOr503(); if (!authorize) return;
			response.writeHead(302, { location: authorize, "cache-control": "no-store", "referrer-policy": "no-referrer" }).end(); return;
		}
		if (url.pathname !== CALLBACK_PATH) { response.writeHead(404).end(); return; }
		if (url.searchParams.get("error")) {
			flows.delete(digestOf(url.searchParams.get("state") ?? ""));
			page(response, 400, "Loom sign-in was not completed", "The sign-in was cancelled or refused. Open the login link again to retry.", "The sign-in was cancelled or refused. Open the login link again.");
			return;
		}
		// Callbacks run one at a time and the listener does not end while one waits or
		// runs, so a browser is always answered and only the first sign-in is saved.
		exchanging++;
		const run = callbacks.then(async () => {
			let won: boolean | string;
			try { won = await exchange(url.searchParams.get("code"), url.searchParams.get("state")); }
			catch (error) {
				const message = error instanceof LoginError ? error.message : "The sign-in could not be completed. Open the login link again.";
				page(response, 400, "Loom sign-in failed", message, message, error instanceof SavedLoginError ? { [SAVED_HEADER]: "1" } : {}); return;
			}
			if (!won) {
				page(response, 200, "Loom is already connected", "An earlier sign-in on this machine already connected Loom; nothing was changed. You can close this tab.", ALREADY_CONNECTED);
				return;
			}
			signedIn = true;
			try { await options.onFinished?.(); } catch { /* the credential is saved; delivery resumes on its own schedule */ }
			page(response, 200, "Loom is connected", "You can close this tab and return to your coding agent. Memory capture and recall start by themselves."
				+ (typeof won === "string" ? ` ${won}` : ""), "signed_in", typeof won === "string" ? { [WARNING_HEADER]: encodeURIComponent(won) } : {});
			// Other tabs still open on a flow are answered (already connected) first.
			if (!liveFlows()) resolveEnd("signed_in");
		});
		callbacks = run.catch(() => {});
		try { await run; } finally { exchanging--; }
	}

	const server = createServer((request, response) => {
		handle(request, response).catch(() => {
			page(response, 500, "Loom sign-in failed", "Something went wrong. Open the login link again.", "The sign-in could not be completed. Open the login link again.");
			if (!response.writableEnded) response.end();
		});
	});
	let watch: ReturnType<typeof setInterval> | undefined;
	try {
		let saved: ClientRecord | undefined;
		try { saved = clientSchema.parse(JSON.parse(await readFile(join(home, CLIENT_FILE), "utf8"))); } catch { /* none */ }
		// Prefer the registered port; a listener this one replaced frees it within a second.
		for (let attempt = 0; saved && saved.issuer === issuer && saved.port >= 1024 && !port && attempt < 4; attempt++) {
			try { port = await listen(server, saved.port); }
			catch { await new Promise(resolve => setTimeout(resolve, 500)); }
		}
		if (!port) port = await listen(server, 0);
		const claimed = await authLock(home, async () => {
			const other = await readLogin(home, null);
			if (other && other.id !== id) {
				// A live listener is replaced only when it is retiring (probe says so).
				if (await readLogin(home) && await probe(other, false)) return false;
				// Its keys leave login.json: keep them scrubbed from captured text. If they cannot
				// be retired they stay in login.json (unretired) rather than keep every future
				// listener from starting.
				const leaving = [other.key, other.cliKey, ...other.unretired ?? []];
				// (Only after about 500 takeovers with the retired list unwritable would the bound
				// drop the oldest carried keys.)
				if (!await retireLoginKeys(home, leaving).then(() => true, () => false)) unretired = leaving.slice(0, LOGIN_SECRET_LIMIT);
				if (await status(other)) {
					retiring = { pid: other.pid, port: other.port, id: other.id };
					const { retiring: _older, ...record } = other;
					previous = record;
				}
			}
			await atomicJson(join(home, LOGIN_FILE), record());
			return true;
		});
		if (!claimed) return "busy";
		void client().catch(() => { /* retried on the next visit to the link */ });
		// Stopped (a signal): end as if expired, so login.json goes and its keys are retired.
		if (options.stop?.aborted) resolveEnd("expired");
		options.stop?.addEventListener("abort", () => resolveEnd("expired"), { once: true });
		watch = setInterval(() => {
			void (async () => {
				if (exchanging) return;
				const config = await currentEnrollment(home).catch(() => undefined);
				const mine = await ours();
				// A callback may have arrived while this tick was reading.
				if (exchanging) return;
				// Signed in, here or through /mcp: a tab still open on a flow gets its
				// "already connected" page rather than a closed port, so the listener stays
				// until those flows are answered or expire (or login.json is gone).
				if (signedIn || isConnected(config)) { if (!liveFlows() || !await readLogin(home, null)) resolveEnd(signedIn ? "signed_in" : "connected"); }
				else if (Date.now() > expiresAt) resolveEnd("expired");
				// A listener another one replaced still answers the flows it started; one
				// whose login.json was removed (sign-in finished elsewhere) just ends.
				else if (!mine && (!liveFlows() || !await readLogin(home))) resolveEnd("superseded");
			})().catch(() => {});
		}, 500);
		return await ended;
	} finally {
		clearInterval(watch);
		// Stop accepting, let callbacks already in line be answered, then close.
		const closed = new Promise<void>(resolve => server.close(() => resolve()));
		while (exchanging) { await callbacks; await new Promise(resolve => setImmediate(resolve)); }
		server.closeIdleConnections?.();
		await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 2_000))]);
		server.closeAllConnections?.();
		await closed;
		await authLock(home, async () => {
			// Its link and CLI key stay scrubbed from text captured after it is gone. If they
			// cannot be retired, login.json stays as their record: readers check the
			// listener's id, so a stale file is never trusted, and the next listener
			// retires its keys when it takes over.
			await retireLoginKeys(home, [key, cliKey, ...unretired ?? []]);
			if (!await ours()) return;
			// A listener this one took over from may still be finishing flows: it becomes
			// the named listener again so pasted callbacks still find it. It is past its
			// deadline for new flows, so it is not handed out.
			if (previous && await status(previous)) await atomicJson(join(home, LOGIN_FILE), previous);
			else await rm(join(home, LOGIN_FILE), { force: true });
		}).catch(() => {});
	}
}

/** A flow's direct authorization link, for a browser on another machine. It carries a
 * state, so only `cli.js login` asks for it, with the cliKey from the owner's login.json,
 * and prints it in the person's terminal. */
export async function directLoginLink(home = dataHome()): Promise<{ url: string; port: number; local: LoginLink }> {
	const login = await readLogin(home);
	if (!login || !await probe(login, false)) throw new LoginError("No Loom login is waiting. Run `login` again.");
	const response = await fetch(loopback(login.port, `/direct/${login.cliKey}`), { redirect: "error", signal: AbortSignal.timeout(10_000) });
	const text = await response.text();
	if (response.status === 409) throw new LoginError("Loom is already signed in on this machine.");
	if (!response.ok) throw new LoginError("A direct login link could not be prepared; Loom may be unreachable. Retry shortly.");
	// The port its sign-in returns to is this listener's, which may not be the one whose
	// link was printed first: another session can have replaced it in between.
	return { url: text.trim(), port: login.port, local: linkOf(login) };
}

/** A path as one POSIX shell word: single-quoted, so `$`, backticks and spaces in an
 * install path are never expanded when the person pastes the command. */
export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** What the agent should tell the person, as one paragraph. Only the listener's own
 * start link and its port (both validated numbers in a fixed template) are included.
 * `link` absent means no listener could be started; the host's MCP login is then the way in. */
const LINK_SHAPE = /^http:\/\/127\.0\.0\.1:(\d{4,5})\/login\/[A-Za-z0-9_-]{32,64}$/;
/** A link is only ever shown in this exact shape. */
function shown(link: LoginLink | undefined): LoginLink | undefined {
	return link && LINK_SHAPE.test(link.url) && link.url.match(LINK_SHAPE)![1] === String(link.port) ? link : undefined;
}

export function loginGuidance(given: LoginLink | undefined, cliPath?: string, requestReady = true): string {
	const link = shown(given);
	if (!link) {
		return "Loom memory is not signed in, so automatic capture and recall are off. A login link could not be prepared right now (read memory_status to try again). " +
			"Meanwhile the person can sign in through the host: open /mcp, choose the remote Loom server (plugin:loom-memory:loom), Authenticate, then " +
			(requestReady ? "call its connect_collector with memory_status's request and pass the encrypted result to the local complete_connection."
				: "call its connect_collector only once memory_status returns a request (none could be prepared now; request_error says why), and pass the encrypted result to the local complete_connection.");
	}
	const port = Math.trunc(link.port);
	const cli = cliPath ? `node ${shellQuote(cliPath)} login` : "the plugin's `node dist/cli.js login`";
	return `Loom memory is not signed in, so automatic capture and recall are off. Give the person this link to open in a browser on this machine: ${link.url} ` +
		"— after they sign in, capture and recall start by themselves; there is no /mcp step, restart or tool call to make. Do not open or fetch the link yourself: it only works as the person's own browser visit. " +
		`If their browser is on another machine, they forward the port first (ssh -L ${port}:127.0.0.1:${port} <this host>) and open the same link there. ` +
		`Without port forwarding, the person runs ${cli} in a terminal on this host: it prints a direct link and the port its sign-in returns to (usually ${port}, but the command's own output is what counts). ` +
		`After signing in through that link, the page at http://127.0.0.1:<that port>${CALLBACK_PATH}?… fails to load; its full address, pasted within ${CODE_TTL_TEXT}, goes unchanged to the local complete_connection as callback_url (or to the command it printed).`;
}

/** The one line shown to the person. */
export const loginLine = (link: LoginLink) => shown(link)
	? `Loom memory is off until you sign in: ${link.url} (browser on another machine? ask the agent). If /mcp says the \`loom\` server needs authentication, that is a separate optional connection: this sign-in alone turns on capture and recall.`
	: "Loom memory is off until you sign in: ask the agent for a login link.";
