import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { decodeJwt } from "jose";
import { z } from "zod";
import { authLock, currentEnrollment, enroll, enrollmentUrl, tokensSchema } from "./auth.js";
import { atomicJson, dataHome } from "./config.js";

/**
 * The plugin's own browser login: OAuth 2.1 authorization code with PKCE against
 * Loom's authorization server, as a public client registered through Dynamic Client
 * Registration (RFC 7591) with a loopback redirect (RFC 8252 §7.3).
 *
 * Before this, a person had to find the remote `loom` server in the host's MCP menu,
 * authenticate it there, and then ask the agent to relay `connect_collector` into
 * `complete_connection`. Now the person opens one link; a small listener on
 * 127.0.0.1 receives the code, exchanges it, verifies the account exactly like the
 * collector hand-off does, and saves the credential where capture reads it. Capture
 * starts without a further step. The hand-off path still works.
 *
 * The listener is a detached process (`cli.js login-listener`), because the hooks
 * that hand out the link live for seconds and the MCP worker can be restarted. One
 * listener serves every session on the machine: `login.json` names it.
 *
 * Loom accepts a loopback redirect only by exact match of the registered URI, so a
 * registration is tied to a port. The client is kept in `oauth-client.json` and the
 * same port is tried again next time; a new registration is made only when that
 * port is taken.
 */

export const LOGIN_FILE = "login.json";
export const CLIENT_FILE = "oauth-client.json";
/** How long one link (and its listener) stays usable. Loom's own authorization request
 * lives 10 minutes from the moment the link is opened. */
export const LOGIN_TTL_MS = 30 * 60_000;
/** A link with less time than this left is not handed out; a fresh listener replaces it. */
const LOGIN_MIN_REMAINING_MS = 5 * 60_000;
/** A listener that has claimed login.json but not yet registered (a network round trip). */
const CLAIM_MS = 20_000;
const CALLBACK_PATH = "/callback";
const SCOPE = "memory:read memory:write";
const CLIENT_NAME = "Loom Memory plugin";

interface LoginState {
	pid: number; expiresAt: number;
	/** Absent while the listener is still registering. */
	url?: string; issuer?: string; clientId?: string; redirectUri?: string; port?: number; state?: string; verifier?: string;
}
interface ClientRecord { issuer: string; clientId: string; redirectUri: string; port: number }
/** What may be shown: the link, its callback port (for SSH forwarding), and its expiry. Never the verifier. */
export interface LoginLink { url: string; port: number; expiresAt: number }

/** An error whose message is safe to show the person and the agent. */
export class LoginError extends Error {}

async function readJson<T>(path: string): Promise<T | undefined> {
	try { return JSON.parse(await readFile(path, "utf8")) as T; } catch { return undefined; }
}
function alive(pid: unknown): boolean {
	if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
	try { process.kill(pid, 0); return true; }
	catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}
const readLogin = (home: string) => readJson<LoginState>(join(home, LOGIN_FILE));
function usable(login: LoginState | undefined, now = Date.now()): login is LoginState & Required<Pick<LoginState, "url" | "port">> {
	return !!login?.url && !!login.port && alive(login.pid) && login.expiresAt - now > LOGIN_MIN_REMAINING_MS;
}
const linkOf = (login: LoginState): LoginLink => ({ url: login.url!, port: login.port!, expiresAt: login.expiresAt });

/** A child process that keeps the loopback listener open after the caller exits. */
export function detachedListener(cliPath: string): () => void {
	return () => {
		const child = spawn(process.execPath, [cliPath, "login-listener"], { detached: true, stdio: "ignore", env: process.env, windowsHide: true });
		child.on("error", () => { /* No link this time; the /mcp path still works. */ });
		child.unref();
	};
}

/**
 * The current login link, starting a listener when there is none. Returns undefined
 * when no listener can be started (no launcher, Loom unreachable) within `waitMs`.
 */
export async function loginLink(home = dataHome(), options: { launch?: (() => void) | undefined; waitMs?: number | undefined } = {}): Promise<LoginLink | undefined> {
	const existing = await readLogin(home);
	if (usable(existing)) return linkOf(existing);
	if (!options.launch) return undefined;
	// A listener that is still registering is not started twice.
	if (!(existing && alive(existing.pid) && !existing.url && existing.expiresAt > Date.now())) options.launch();
	const started = Date.now();
	const deadline = started + (options.waitMs ?? 5_000);
	while (Date.now() < deadline) {
		await new Promise(resolve => setTimeout(resolve, 100));
		const login = await readLogin(home);
		if (usable(login)) return linkOf(login);
		// A listener that could not start (Loom unreachable, no port) has exited and
		// removed its claim: do not hold a hook for the rest of the wait.
		if (login ? !alive(login.pid) : Date.now() - started > 1_500) return undefined;
	}
	return undefined;
}

const s256 = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
function sameSecret(a: string, b: string): boolean {
	const x = Buffer.from(a), y = Buffer.from(b);
	return x.length === y.length && timingSafeEqual(x, y);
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

const registrationSchema = z.object({ client_id: z.string().min(1).max(200) });
async function register(issuer: string, redirectUri: string, fetcher: typeof fetch): Promise<string> {
	const response = await fetcher(`${issuer}/oauth/register`, {
		method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
		body: JSON.stringify({ client_name: CLIENT_NAME, redirect_uris: [redirectUri], grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"], token_endpoint_auth_method: "none", scope: SCOPE }),
		redirect: "error", signal: AbortSignal.timeout(8_000),
	});
	if (!response.ok) throw new LoginError(`Loom refused to register the plugin for login (HTTP ${response.status}).`);
	return registrationSchema.parse(await response.json()).client_id;
}

/** Exchanges a callback's code for a credential, verifies the account and saves it. */
export async function finishLogin(home: string, query: { code?: string | null; state?: string | null }, fetcher = fetch): Promise<void> {
	await authLock(home, async () => {
		const login = await readLogin(home);
		if (!login?.state || !login.verifier || !login.issuer || !login.clientId || !login.redirectUri) {
			throw new LoginError("No Loom login is waiting for this link. Read memory_status for a new login link.");
		}
		if (!query.state || !sameSecret(query.state, login.state)) throw new LoginError("This sign-in does not belong to the current Loom login link. Open the newest link.");
		if (!query.code) throw new LoginError("The sign-in did not return an authorization code.");
		const response = await fetcher(`${login.issuer}/oauth/token`, {
			method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
			body: new URLSearchParams({ grant_type: "authorization_code", code: query.code, code_verifier: login.verifier,
				client_id: login.clientId, redirect_uri: login.redirectUri }),
			redirect: "error", signal: AbortSignal.timeout(8_000),
		});
		if (!response.ok) throw new LoginError("Loom did not accept this sign-in; it may have expired. Open the login link again.");
		const tokens = tokensSchema.parse(await response.json());
		const userId = z.string().uuid().parse(decodeJwt(tokens.access_token).sub);
		try { await enroll(home, tokens, userId, fetcher, login.issuer); }
		catch (error) { throw new LoginError(error instanceof Error && error.name === "Error" ? error.message : "Loom account verification failed."); }
		await rm(join(home, LOGIN_FILE), { force: true });
	});
}

/** The paste-back fallback: the address of the callback page a browser on another
 * machine could not load. Only its code and state are used; the URL is never fetched. */
export async function finishLoginFromUrl(home: string, callbackUrl: string, fetcher = fetch): Promise<void> {
	let url: URL;
	try { url = new URL(callbackUrl.trim()); } catch { throw new LoginError("callback_url is not a URL. Paste the full address of the page the sign-in ended on."); }
	if (url.searchParams.get("error")) throw new LoginError("The sign-in was cancelled or refused. Open the login link again.");
	await finishLogin(home, { code: url.searchParams.get("code"), state: url.searchParams.get("state") }, fetcher);
}

function page(response: ServerResponse, status: number, title: string, body: string): void {
	const escape = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
	response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
		"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" });
	response.end(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${escape(title)}</title>` +
		`<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#222}</style></head>` +
		`<body><h1>${escape(title)}</h1><p>${escape(body)}</p></body></html>`);
}

/**
 * Runs the loopback listener until a sign-in succeeds, the link expires, or another
 * process takes over or finishes the login. Resolves with how it ended.
 */
export async function runLoginListener(home = dataHome(), options: { fetcher?: typeof fetch; ttlMs?: number; onFinished?: () => Promise<void> | void } = {}): Promise<"signed_in" | "expired" | "superseded" | "busy"> {
	const fetcher = options.fetcher ?? fetch;
	const ttl = options.ttlMs ?? LOGIN_TTL_MS;
	const expiresAt = Date.now() + ttl;
	// Claim the login first, under the same lock as enrollment and refresh.
	const claimed = await authLock(home, async () => {
		const login = await readLogin(home);
		if (login && login.pid !== process.pid && alive(login.pid) && (login.url ? usable(login) : login.expiresAt > Date.now())) return false;
		await atomicJson(join(home, LOGIN_FILE), { pid: process.pid, expiresAt: Date.now() + CLAIM_MS } satisfies LoginState);
		return true;
	});
	if (!claimed) return "busy";
	const ours = async () => (await readLogin(home))?.pid === process.pid;
	let resolveEnd!: (how: "signed_in" | "expired" | "superseded") => void;
	const ended = new Promise<"signed_in" | "expired" | "superseded">(resolve => { resolveEnd = resolve; });
	let finishing = false;
	const server = createServer((request: IncomingMessage, response: ServerResponse) => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		if (request.method !== "GET" || url.pathname !== CALLBACK_PATH) { response.writeHead(404).end(); return; }
		if (url.searchParams.get("error")) {
			page(response, 400, "Loom sign-in was not completed", "The sign-in was cancelled or refused. Open the login link again to retry.");
			return;
		}
		if (finishing) { page(response, 409, "Loom sign-in is in progress", "Return to your coding agent."); return; }
		finishing = true;
		void finishLogin(home, { code: url.searchParams.get("code"), state: url.searchParams.get("state") }, fetcher).then(async () => {
			await options.onFinished?.();
			page(response, 200, "Loom is connected", "You can close this tab and return to your coding agent. Memory capture and recall start by themselves.");
			resolveEnd("signed_in");
		}, (error: unknown) => {
			finishing = false;
			page(response, 400, "Loom sign-in failed", error instanceof LoginError ? error.message : "The sign-in could not be completed. Open the login link again.");
		});
	});
	try {
		const issuer = enrollmentUrl(await currentEnrollment(home).catch(() => undefined));
		const saved = await readJson<ClientRecord>(join(home, CLIENT_FILE));
		let client = saved?.issuer === issuer ? saved : undefined;
		let port = 0;
		// A listener this one replaced gives the port up within about a second.
		for (let attempt = 0; client && !port && attempt < 4; attempt++) {
			try { port = await listen(server, client.port); }
			catch { await new Promise(resolve => setTimeout(resolve, 500)); }
		}
		if (!port) { client = undefined; port = await listen(server, 0); }
		if (!client || client.port !== port) {
			const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;
			client = { issuer, clientId: await register(issuer, redirectUri, fetcher), redirectUri, port };
			await atomicJson(join(home, CLIENT_FILE), client);
		}
		const verifier = randomBytes(32).toString("base64url");
		const state = randomBytes(24).toString("base64url");
		const authorize = new URL(`${issuer}/oauth/authorize`);
		for (const [key, value] of Object.entries({ response_type: "code", client_id: client.clientId, redirect_uri: client.redirectUri,
			code_challenge: s256(verifier), code_challenge_method: "S256", state, scope: SCOPE, resource: `${issuer}/mcp` })) authorize.searchParams.set(key, value);
		const published = await authLock(home, async () => {
			if (!await ours()) return false;
			await atomicJson(join(home, LOGIN_FILE), { pid: process.pid, expiresAt, url: authorize.toString(), issuer,
				clientId: client!.clientId, redirectUri: client!.redirectUri, port, state, verifier } satisfies LoginState);
			return true;
		});
		if (!published) return "superseded";
		// Paste-back completion in another process removes login.json; a newer
		// listener replaces it. Either way this one is no longer needed.
		const watch = setInterval(() => { void ours().then(mine => { if (!mine && !finishing) resolveEnd("superseded"); }); }, 1_000);
		const timer = setTimeout(() => resolveEnd("expired"), Math.max(0, expiresAt - Date.now()));
		const how = await ended;
		clearInterval(watch); clearTimeout(timer);
		return how;
	} finally {
		server.closeAllConnections?.();
		await new Promise<void>(resolve => server.close(() => resolve()));
		await authLock(home, async () => { if (await ours()) await rm(join(home, LOGIN_FILE), { force: true }); }).catch(() => {});
	}
}

/** What the agent should tell the person, as one paragraph. `link` absent means no
 * listener could be started; the host's MCP login is then the way in. */
export function loginGuidance(link: LoginLink | undefined, now = Date.now()): string {
	if (!link) {
		return "Loom memory is not signed in, so automatic capture and recall are off. A login link could not be prepared right now (read memory_status to try again). " +
			"Meanwhile the person can sign in through the host: open /mcp, choose the remote Loom server (plugin:loom-memory:loom), Authenticate, then call its connect_collector with memory_status's request and pass the encrypted result to the local complete_connection.";
	}
	const minutes = Math.max(1, Math.round((link.expiresAt - now) / 60_000));
	return `Loom memory is not signed in, so automatic capture and recall are off. Give the person this link to open in a browser (valid about ${minutes} min): ${link.url} ` +
		"— after they sign in, capture and recall start by themselves; there is no /mcp step, restart or tool call to make. " +
		`If the browser runs on another machine than this agent, its final redirect to http://127.0.0.1:${link.port}${CALLBACK_PATH} cannot arrive here: ` +
		`either forward the port first (ssh -L ${link.port}:127.0.0.1:${link.port} <this host>), or ask the person to paste the address of the page that failed to load and pass it unchanged to the local complete_connection as callback_url.`;
}

/** The one line shown to the person. */
export const loginLine = (link: LoginLink) => `Loom memory is off until you sign in: ${link.url}`;
