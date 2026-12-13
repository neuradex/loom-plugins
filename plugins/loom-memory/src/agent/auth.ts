import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { compactDecrypt, decodeJwt, exportJWK, generateKeyPair, importJWK, type JWK } from "jose";
import { z } from "zod";
import { credentialKey, atomicJson, dataHome, NotConnectedError, readConfig, saveConfig, validateConfig, type Config } from "./config.js";

const API_URL = "https://api.neuradex.ai";
interface Pending { nonce: string; public_key: JWK; private_key: JWK; expiresAt: number }

/** Grace for a lock directory whose owner has not published itself yet (or that an
 * earlier plugin version made without an owner). */
const UNPUBLISHED_GRACE_MS = 30_000;

function alive(pid: number): boolean {
	try { process.kill(pid, 0); return true; }
	catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/** Removes auth.lock only when its owner process is gone (or never published itself
 * within the grace). A live owner is never evicted, however long it holds the lock:
 * the holder may be between Loom's rotation of a refresh token and its save. The
 * rename takes the judged directory out of the way atomically, so two waiters cannot
 * both evict it and one of them then remove a fresh lock. */
async function evictIfAbandoned(path: string): Promise<boolean> {
	let info;
	try { info = await stat(path); } catch { return true; }
	const pid = Number(await readFile(join(path, "pid"), "utf8").catch(() => ""));
	const published = Number.isInteger(pid) && pid > 0;
	if (published ? alive(pid) : Date.now() - info.mtimeMs <= UNPUBLISHED_GRACE_MS) return false;
	const again = await stat(path).catch(() => undefined);
	if (!again || again.ino !== info.ino) return true;
	const tomb = `${path}.${randomUUID()}.evicted`;
	try { await rename(path, tomb); } catch { return true; }
	await rm(tomb, { recursive: true, force: true });
	return true;
}

/** Short exclusive lock shared by hook/MCP processes, including refresh rotation.
 * Released only by the acquisition that holds it (compare-and-delete on an owner id). */
export async function authLock<T>(home: string, fn: () => Promise<T>, waitMs = 10_000): Promise<T> {
	await mkdir(home, { recursive: true, mode: 0o700 });
	const path = join(home, "auth.lock");
	const owner = randomUUID();
	const deadline = Date.now() + waitMs;
	while (true) {
		try { await mkdir(path, { mode: 0o700 }); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if (await evictIfAbandoned(path)) continue;
			if (Date.now() >= deadline) throw new Error("Loom authentication is busy; retry shortly.");
			await new Promise(resolve => setTimeout(resolve, 50));
			continue;
		}
		try {
			await writeFile(join(path, "pid"), String(process.pid), { mode: 0o600 });
			await writeFile(join(path, "owner"), owner, { mode: 0o600 });
		} catch (error) { await rm(path, { recursive: true, force: true }); throw error; }
		break;
	}
	try { return await fn(); }
	finally {
		const current = await readFile(join(path, "owner"), "utf8").catch(() => undefined);
		if (current === owner) await rm(path, { recursive: true, force: true });
	}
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
		// Releasing the lock can fail too; a lock whose owner is gone is reclaimed at once.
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

/** How long a refresh waits for Loom to answer at all, and how long it then reads the
 * answer (properties for tests). */
export const refreshLimits = { timeoutMs: 8_000, bodyMs: 60_000 };

export const tokenDigest = (token: string) => createHash("sha256").update(token).digest("base64url");

/** Runs a refresh of the stored credential and settles when it has ended. `rejected`
 * names, by digest, a token Loom refused, to be replaced even before its expiry. */
export type Refresher = (home: string, rejected: string | undefined, fetcher: typeof fetch) => Promise<void>;

/**
 * Who rotates the refresh token, and how long a caller waits for the result.
 *
 * Loom rotates a refresh token as it answers, so a process stopped between that answer
 * and the save loses the only valid one. Hooks (12 s) and MCP servers can be stopped by
 * the host at any moment, so the CLI sets `start` to a detached `cli.js refresh-token`
 * process that the host cannot stop; callers only wait, up to `waitMs` (and
 * `deadline`), for the saved result. In-process (the default) suits tests and library
 * use, where nothing stops the process mid-rotation.
 */
export const refreshPolicy: { start: Refresher; waitMs: number; deadline?: number } = {
	start: (home, rejected, fetcher) => refreshStored(home, rejected, fetcher), waitMs: 10_000,
};

/** `cli.js refresh-token` in its own process group, so the host stopping the caller
 * (a hook at its timeout, an MCP server at session end) does not stop it. Only a
 * digest of a rejected token is passed on the command line, never a token. Settles
 * when that process exits. */
export function detachedRefresher(cliPath: string): Refresher {
	return (_home, rejected) => new Promise<void>((resolve, reject) => {
		const child = spawn(process.execPath, [cliPath, "refresh-token", ...rejected ? ["--rejected", rejected] : []],
			{ detached: true, stdio: "ignore", env: process.env, windowsHide: true });
		child.once("error", reject);
		child.once("exit", code => code === 0 ? resolve() : reject(new Error("Loom token refresh is temporarily unavailable; captured experiences remain queued.")));
		child.unref();
	});
}

const fresh = (config: Config) => !!config.oauth && config.oauth.expiresAt > Date.now() + 60_000;

/**
 * The only code that sends a refresh token to Loom, under authLock. A no-op when the
 * stored credential no longer needs it (fresh, or no longer the rejected one). Once Loom
 * has answered, the body is read and the new token saved with no short timeout in
 * between. needsReconnect is saved only over the very credential that Loom refused.
 */
export async function refreshStored(home: string, rejected?: string, fetcher = fetch, lockWaitMs?: number): Promise<void> {
	await authLock(home, async () => {
		const latest = await readConfig(home);
		if (!latest.oauth || latest.oauth.needsReconnect) return;
		if (rejected ? tokenDigest(latest.token) !== rejected : fresh(latest)) return;
		const used = latest.oauth.refreshToken;
		const unchanged = (config: Config) => config.oauth?.refreshToken === used && config.token === latest.token;
		const controller = new AbortController();
		let timer = setTimeout(() => controller.abort(), refreshLimits.timeoutMs);
		try {
			const response = await fetcher(`${latest.url}/oauth/token`, {
				method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: used }),
				redirect: "error", signal: controller.signal,
			});
			// Loom has answered and may have rotated: only a stalled body ends this now.
			clearTimeout(timer); timer = setTimeout(() => controller.abort(), refreshLimits.bodyMs);
			if (!response.ok) {
				await response.body?.cancel().catch(() => {});
				if (response.status === 400 || response.status === 401) {
					const now = await readConfig(home);
					if (now.oauth && unchanged(now) && !now.oauth.needsReconnect) {
						await saveConfig({ ...now, oauth: { ...now.oauth, needsReconnect: true } }, home);
					}
					return;
				}
				throw new Error("Loom token refresh is temporarily unavailable; captured experiences remain queued.");
			}
			const tokens = tokensSchema.parse(await response.json());
			checkIdentity(tokens.access_token, latest.userId!);
			const now = await readConfig(home);
			if (!unchanged(now)) return;
			await saveConfig({ ...now, token: tokens.access_token,
				oauth: { refreshToken: tokens.refresh_token, expiresAt: Date.now() + tokens.expires_in * 1000 } }, home);
		} finally { clearTimeout(timer); }
	}, lockWaitMs);
}

/** Never race two rotating refreshes or replay a queue under a newly signed-in user.
 * A due refresh runs through refreshPolicy; this only waits for its saved result. */
export async function accessToken(home: string, current: Config, fetcher = fetch, rejectedToken?: string): Promise<string> {
	if (!current.oauth) return current.token;
	const latest = async () => {
		const config = await readConfig(home);
		if (credentialKey(config) !== credentialKey(current) || !config.oauth) throw new Error("Loom account changed; the old queue remains isolated.");
		if (config.oauth.needsReconnect) throw new NotConnectedError();
		return config;
	};
	const adopt = (config: Config) => { Object.assign(current, { ...config, graph: current.graph }); return config.token; };
	const before = await latest();
	// A rejected token is replaced by a rotation (a new refresh token), not by waiting.
	const usable = (config: Config) => fresh(config) &&
		(!rejectedToken || config.token !== rejectedToken || config.oauth!.refreshToken !== before.oauth!.refreshToken);
	if (usable(before)) return adopt(before);
	let settled = false; let failure: unknown;
	void refreshPolicy.start(home, rejectedToken && before.token === rejectedToken ? tokenDigest(rejectedToken) : undefined, fetcher)
		.then(() => { settled = true; }, (error: unknown) => { settled = true; failure = error; });
	const until = Math.min(Date.now() + refreshPolicy.waitMs, refreshPolicy.deadline ?? Infinity);
	while (true) {
		const ended = settled;
		const config = await latest();
		if (usable(config)) return adopt(config);
		if (ended) throw failure ?? new Error("Loom token refresh is temporarily unavailable; captured experiences remain queued.");
		if (Date.now() >= until) throw new Error("Loom token refresh is still running; captured experiences remain queued.");
		await new Promise(resolve => setTimeout(resolve, 50));
	}
}
