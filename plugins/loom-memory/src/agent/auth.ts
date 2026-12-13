import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { compactDecrypt, decodeJwt, exportJWK, generateKeyPair, importJWK, type JWK } from "jose";
import { z } from "zod";
import { credentialKey, atomicJson, dataHome, NotConnectedError, readConfig, saveConfig, validateConfig, type Config } from "./config.js";

const API_URL = "https://api.neuradex.ai";
interface Pending { nonce: string; public_key: JWK; private_key: JWK; expiresAt: number }

/** Short exclusive lock shared by hook/MCP processes, including refresh rotation. */
export async function authLock<T>(home: string, fn: () => Promise<T>, waitMs = 10_000): Promise<T> {
	await mkdir(home, { recursive: true, mode: 0o700 });
	const path = join(home, "auth.lock");
	const deadline = Date.now() + waitMs;
	while (true) {
		try { await mkdir(path, { mode: 0o700 }); break; }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			// A crashed holder cannot leave authentication permanently locked.
			const age = await stat(path).then(s => Date.now() - s.mtimeMs).catch(() => 0);
			if (age > 30_000) { await rm(path, { recursive: true, force: true }); continue; }
			if (Date.now() >= deadline) throw new Error("Loom authentication is busy; retry shortly.");
			await new Promise(resolve => setTimeout(resolve, 50));
		}
	}
	try { return await fn(); } finally { await rm(path, { recursive: true, force: true }); }
}

export async function connectionRequest(home = dataHome(), lockWaitMs?: number): Promise<{ nonce: string; public_key: JWK }> {
	return authLock(home, async () => {
		let pending: Pending | undefined;
		try { pending = JSON.parse(await readFile(join(home, "connection.json"), "utf8")); } catch { /* first connection */ }
		if (!pending || pending.expiresAt < Date.now()) {
			const keys = await generateKeyPair("ECDH-ES", { extractable: true });
			pending = { nonce: randomBytes(32).toString("base64url"), public_key: await exportJWK(keys.publicKey),
				private_key: await exportJWK(keys.privateKey), expiresAt: Date.now() + 600_000 };
			await atomicJson(join(home, "connection.json"), pending);
		}
		return { nonce: pending.nonce, public_key: pending.public_key };
	}, lockWaitMs);
}

export const tokensSchema = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1),
	expires_in: z.number().positive().max(86_400), scope: z.string() });

export function checkIdentity(token: string, userId: string): void {
	// Signature trust comes from the fixed HTTPS issuer (and MCP on enrollment).
	const claims = decodeJwt(token);
	const scope = Array.isArray(claims.scope) ? claims.scope : typeof claims.scope === "string" ? claims.scope.split(" ") : [];
	if (claims.sub !== userId || claims.aud !== "mcp" || !scope.includes("memory:read") || !scope.includes("memory:write")) {
		throw new Error("Loom returned a credential for a different identity or permission scope.");
	}
}

/** The memory API this installation enrolls against. An explicit process environment
 * override supports local development. Never accept an issuer URL from a tool result,
 * a browser callback or a project's configuration. */
export function enrollmentUrl(previous?: Config): string {
	return validateConfig({ token: "url-validation", url: previous?.url ?? process.env.LOOM_MEMORY_API_URL ?? API_URL }).url;
}

/** Reads the existing enrollment, if any, without treating "not connected" as an error. */
export async function currentEnrollment(home: string): Promise<Config | undefined> {
	try { return await readConfig(home); } catch (error) { if (!(error instanceof NotConnectedError)) throw error; return undefined; }
}

/** Another sign-in (browser link or /mcp hand-off) finished first: nothing was saved. */
export class AlreadyConnectedError extends Error {
	constructor() { super("Loom was already connected by an earlier sign-in on this machine; nothing was changed."); this.name = "AlreadyConnectedError"; }
}
const connectedOAuth = (config: Config | undefined) => !!config?.oauth && !config.oauth.needsReconnect;

/** An installation enrolled to one Loom account is never moved to another; its queue
 * belongs to that account. A legacy static token (configured by hand, no account
 * identity) may be replaced by a sign-in: its queue keeps its own token-based key. */
function refuseOtherAccount(previous: Config | undefined, userId: string): void {
	if (previous?.userId && previous.userId !== userId) {
		throw new Error("This collector already belongs to another Loom account. Its queue is retained; sign in with that account.");
	}
}

/** Verifies a connector credential against Loom and saves it. Both the encrypted
 * collector hand-off and the plugin's own browser login end here. The network check
 * runs outside authLock (other processes wait on that lock for at most 10 s); the
 * account is re-checked under the lock before saving. A completed enrollment also
 * ends the other path's pending request, so a late result cannot overwrite it. */
export async function enroll(home: string, tokens: z.infer<typeof tokensSchema>, userId: string, fetcher = fetch, issuer?: string): Promise<void> {
	checkIdentity(tokens.access_token, userId);
	const before = await currentEnrollment(home);
	if (connectedOAuth(before)) throw new AlreadyConnectedError();
	refuseOtherAccount(before, userId);
	const url = enrollmentUrl(before);
	if (issuer !== undefined && issuer !== url) throw new Error("The Loom login was started against a different server. Open a new login link.");
	// /me/graphs is internal to memory, not a public ALB route. Verify through
	// the same stateless public MCP endpoint that the host just authenticated.
	const response = await fetcher(`${url}/mcp`, { method: "POST", headers: {
		authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream",
	}, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_graphs", arguments: {} } }),
		redirect: "error", signal: AbortSignal.timeout(8000) });
	if (!response.ok) throw new Error("Loom could not verify the collector account. Reconnect Loom and retry.");
	const rpc = await response.json() as { result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> } };
	const text = rpc.result?.content?.find(item => item.type === "text")?.text;
	if (rpc.result?.isError || !text) throw new Error("Loom account verification failed.");
	const result = JSON.parse(text) as { graphs?: Array<{ kind: string; id: string }> };
	if (!result.graphs?.some(g => g.kind === "personal" && g.id === userId)) throw new Error("Loom account verification did not match.");
	let saved = false;
	await authLock(home, async () => {
		const previous = await currentEnrollment(home);
		// A working sign-in is never replaced, even for the same account: whichever
		// enrollment saves first (browser link or /mcp hand-off) wins, and an enrollment
		// is only for an installation that is not connected or needs reconnecting.
		if (connectedOAuth(previous)) throw new AlreadyConnectedError();
		refuseOtherAccount(previous, userId);
		if (enrollmentUrl(previous) !== url) throw new Error("The Loom configuration changed during sign-in. Open a new login link.");
		await saveConfig({ ...previous, url, userId, token: tokens.access_token,
			oauth: { refreshToken: tokens.refresh_token, expiresAt: Date.now() + tokens.expires_in * 1000 } }, home);
		saved = true;
		// The credential is saved: housekeeping that fails now must not turn this into a
		// reported failure. A pending hand-off request ends here; the browser login's
		// listener sees the enrollment and winds itself down.
		await rm(join(home, "connection.json"), { force: true }).catch(() => {});
	}).catch((error: unknown) => {
		// Releasing the lock can fail too; a stale lock is reclaimed after 30 seconds.
		if (!saved) throw error;
	});
}

export async function completeConnection(encrypted: string, home = dataHome(), fetcher = fetch): Promise<void> {
	let pending: Pending;
	try { pending = JSON.parse(await readFile(join(home, "connection.json"), "utf8")); }
	catch { throw new Error("No pending Loom connection. Read memory_status to start one."); }
	if (pending.expiresAt < Date.now()) throw new Error("Loom connection request expired. Read memory_status and connect again.");
	const key = await importJWK(pending.private_key, "ECDH-ES");
	const { plaintext } = await compactDecrypt(encrypted, key, { keyManagementAlgorithms: ["ECDH-ES"], contentEncryptionAlgorithms: ["A256GCM"] });
	const payload = z.object({ nonce: z.literal(pending.nonce), user_id: z.string().uuid(), expires_at: z.number() })
		.and(tokensSchema).parse(JSON.parse(new TextDecoder().decode(plaintext)));
	if (payload.expires_at < Date.now() || payload.expires_at > Date.now() + 180_000) throw new Error("Loom connection response expired.");
	await enroll(home, payload, payload.user_id, fetcher);
}

/** Never race two rotating refreshes or replay a queue under a newly signed-in user. */
export async function accessToken(home: string, current: Config, fetcher = fetch, rejectedToken?: string,
	limits: { lockWaitMs?: number; timeoutMs?: number } = {}): Promise<string> {
	if (!current.oauth) return current.token;
	return authLock(home, async () => {
		const latest = await readConfig(home);
		if (credentialKey(latest) !== credentialKey(current) || !latest.oauth) throw new Error("Loom account changed; the old queue remains isolated.");
		if (latest.oauth.needsReconnect) throw new NotConnectedError();
		if (latest.oauth.expiresAt > Date.now() + 60_000 && (!rejectedToken || latest.token !== rejectedToken)) {
			Object.assign(current, { ...latest, graph: current.graph }); return latest.token;
		}
		const response = await fetcher(`${latest.url}/oauth/token`, {
			method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: latest.oauth.refreshToken }),
			redirect: "error", signal: AbortSignal.timeout(limits.timeoutMs ?? 8000),
		});
		if (!response.ok) {
			if (response.status === 400 || response.status === 401) {
				latest.oauth.needsReconnect = true; await saveConfig(latest, home);
				throw new NotConnectedError();
			}
			throw new Error("Loom token refresh is temporarily unavailable; captured experiences remain queued.");
		}
		const tokens = tokensSchema.parse(await response.json());
		checkIdentity(tokens.access_token, latest.userId!);
		const updated = { ...latest, token: tokens.access_token,
			oauth: { refreshToken: tokens.refresh_token, expiresAt: Date.now() + tokens.expires_in * 1000 } };
		await saveConfig(updated, home); Object.assign(current, { ...updated, graph: current.graph }); return updated.token;
	}, limits.lockWaitMs);
}

/** Claude Code stops a headersHelper after 10 seconds. The helper ends well before:
 * a killed helper could lose a refresh token Loom has just rotated. */
export const MCP_HEADERS_BUDGET_MS = 7_000;
const HELPER_LOCK_WAIT_MS = 1_000, HELPER_REFRESH_TIMEOUT_MS = 3_000, HELPER_PROBE_TIMEOUT_MS = 1_500;

/** Whether Loom's MCP endpoint accepts the token: one cheap request.
 * Only a 401 counts as a rejection; anything else (an outage, a timeout) is unknown. */
async function tokenVerdict(endpoint: string, token: string, fetcher: typeof fetch, timeoutMs: number): Promise<"ok" | "rejected" | "unknown"> {
	if (timeoutMs < 200) return "unknown";
	try {
		const response = await fetcher(endpoint, { method: "POST", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "loom-memory-headers", version: "1" } } }) });
		await response.body?.cancel();
		return response.status === 401 ? "rejected" : response.ok ? "ok" : "unknown";
	} catch { return "unknown"; }
}

/** A token Loom rejects even right after a refresh: the sign-in is marked to need
 * reconnecting, so the login link is offered again and a new sign-in may replace it. */
async function markRejected(home: string, token: string): Promise<void> {
	await authLock(home, async () => {
		const latest = await readConfig(home);
		if (latest.oauth && latest.token === token && !latest.oauth.needsReconnect) {
			await saveConfig({ ...latest, oauth: { ...latest.oauth, needsReconnect: true } }, home);
		}
	}, HELPER_LOCK_WAIT_MS);
}

/**
 * Headers for the host's own connection to the remote `loom` MCP server (its
 * headersHelper), so that server uses the plugin's sign-in instead of asking for a
 * second one. Only the plugin's OAuth credential, whose token is issued for Loom's MCP
 * endpoint, and only when the host names exactly that endpoint of the enrolled Loom.
 * The token is checked against that endpoint first: one Loom rejects is refreshed
 * once, and if the fresh one is rejected too the sign-in is marked to need
 * reconnecting. Anything else, any error or a lock held by another process included,
 * gives no header within MCP_HEADERS_BUDGET_MS: the host then falls back to its own
 * MCP login.
 */
export async function mcpHeaders(home: string, serverUrl: string | undefined, fetcher = fetch): Promise<Record<string, string>> {
	const started = Date.now();
	const left = () => MCP_HEADERS_BUDGET_MS - (Date.now() - started);
	try {
		const config = await readConfig(home);
		if (!config.oauth || config.oauth.needsReconnect || !serverUrl) return {};
		// Exactly the registered endpoint, at most with one trailing slash.
		const endpoint = `${config.url.replace(/\/+$/, "")}/mcp`;
		if (serverUrl !== endpoint && serverUrl !== `${endpoint}/`) return {};
		const limits = { lockWaitMs: HELPER_LOCK_WAIT_MS, timeoutMs: HELPER_REFRESH_TIMEOUT_MS };
		const before = config.token;
		let token = await accessToken(home, config, fetcher, undefined, limits);
		if (await tokenVerdict(endpoint, token, fetcher, Math.min(HELPER_PROBE_TIMEOUT_MS, left())) !== "rejected") return { Authorization: `Bearer ${token}` };
		if (token === before) {
			// Rejected before its expiry (revoked, or Loom's keys rotated): one forced
			// refresh, when there is time for it and a check of its result.
			if (left() < HELPER_LOCK_WAIT_MS + HELPER_REFRESH_TIMEOUT_MS + HELPER_PROBE_TIMEOUT_MS) return {};
			token = await accessToken(home, config, fetcher, token, limits);
			const verdict = await tokenVerdict(endpoint, token, fetcher, Math.min(HELPER_PROBE_TIMEOUT_MS, left()));
			if (verdict !== "rejected") return { Authorization: `Bearer ${token}` };
		}
		await markRejected(home, token);
		return {};
	} catch { return {}; }
}
