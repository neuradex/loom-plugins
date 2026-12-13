import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { compactDecrypt, decodeJwt, exportJWK, generateKeyPair, importJWK, type JWK } from "jose";
import { z } from "zod";
import { credentialKey, atomicJson, dataHome, NotConnectedError, readConfig, saveConfig, validateConfig, type Config } from "./config.js";

const API_URL = "https://api.neuradex.ai";
interface Pending { nonce: string; public_key: JWK; private_key: JWK; expiresAt: number }

/** Grace for a lock directory whose owner has not published itself yet (or that an
 * earlier plugin version made without an owner), and for an unfinished ticket file. */
const UNPUBLISHED_GRACE_MS = 30_000;
const TICKET_PREFIX = "auth.lock.evict-";

function alive(pid: number): boolean {
	try { process.kill(pid, 0); return true; }
	catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}
const pidIn = (text: string | undefined) => { const pid = Number(text); return Number.isInteger(pid) && pid > 0 ? pid : undefined; };

/**
 * The right to remove one particular abandoned lock, named by its owner id (or, for
 * an ownerless one, its inode). Tickets are files created exclusively, so at most
 * one living process holds the right for a given lock: generation n+1 may be taken
 * only when the holder of generation n is gone. Undefined when another process is
 * evicting it, or the ticket cannot be made.
 */
async function evictionTicket(home: string, name: string): Promise<string[] | undefined> {
	const taken: string[] = [];
	for (let generation = 1; generation <= 32; generation++) {
		const path = join(home, `${TICKET_PREFIX}${name}.${generation}`);
		try { await writeFile(path, String(process.pid), { flag: "wx", mode: 0o600 }); return [...taken, path]; }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
			const info = await stat(path).catch(() => undefined);
			const pid = pidIn(await readFile(path, "utf8").catch(() => undefined));
			if (pid ? alive(pid) : !info || Date.now() - info.mtimeMs <= UNPUBLISHED_GRACE_MS) return undefined;
			taken.push(path);
		}
	}
	return undefined;
}

/**
 * Removes auth.lock only when its owner process is gone (or it never published an
 * owner within the grace). A live owner is never evicted, however long it holds the
 * lock. Only the holder of the eviction ticket for that very owner removes it, after
 * checking again that the lock is still that owner's: nobody else can remove that lock
 * in between, so a fresh lock is never removed. Any error means "not evicted" and the
 * caller keeps waiting until its own deadline.
 */
async function evictIfAbandoned(home: string, path: string): Promise<void> {
	try {
		const judge = async () => {
			const info = await stat(path).catch(() => undefined);
			if (!info) return undefined;
			const owner = await readFile(join(path, "owner"), "utf8").catch(() => undefined);
			const pid = pidIn(await readFile(join(path, "pid"), "utf8").catch(() => undefined));
			const abandoned = owner && pid ? !alive(pid) : Date.now() - info.mtimeMs > UNPUBLISHED_GRACE_MS;
			return { name: owner && pid ? `owner-${owner}` : `ino-${info.ino}`, abandoned };
		};
		const first = await judge();
		if (!first?.abandoned || !/^[\w-]{1,80}$/.test(first.name)) return;
		const tickets = await evictionTicket(home, first.name);
		if (!tickets) return;
		try {
			const again = await judge();
			if (again?.abandoned && again.name === first.name) await rm(path, { recursive: true, force: true });
		} finally { for (const ticket of tickets) await rm(ticket, { force: true }).catch(() => {}); }
	} catch { /* not evicted; the caller waits */ }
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
			await evictIfAbandoned(home, path);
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

export async function connectionRequest(home = dataHome()): Promise<{ nonce: string; public_key: JWK }> {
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
	});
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

export async function completeConnection(encrypted: string, home = dataHome(), fetcher = fetch): Promise<void> {
	await authLock(home, async () => {
		let pending: Pending;
		try { pending = JSON.parse(await readFile(join(home, "connection.json"), "utf8")); }
		catch { throw new Error("No pending Loom connection. Read memory_status to start one."); }
		if (pending.expiresAt < Date.now()) throw new Error("Loom connection request expired. Read memory_status and connect again.");
		const key = await importJWK(pending.private_key, "ECDH-ES");
		const { plaintext } = await compactDecrypt(encrypted, key, { keyManagementAlgorithms: ["ECDH-ES"], contentEncryptionAlgorithms: ["A256GCM"] });
		const payload = z.object({ nonce: z.literal(pending.nonce), user_id: z.string().uuid(), expires_at: z.number() })
			.and(tokensSchema).parse(JSON.parse(new TextDecoder().decode(plaintext)));
		if (payload.expires_at < Date.now() || payload.expires_at > Date.now() + 180_000) throw new Error("Loom connection response expired.");
		checkIdentity(payload.access_token, payload.user_id);
		let previous: Config | undefined;
		try { previous = await readConfig(home); } catch (error) { if (!(error instanceof NotConnectedError)) throw error; }
		if (previous && (!previous.userId || previous.userId !== payload.user_id)) {
			throw new Error("This collector already belongs to another enrollment. Disconnect it before switching accounts; its queue is retained.");
		}
		// An explicit process environment override supports local development. Never
		// accept an issuer URL from a tool result or from a project's configuration.
		const url = validateConfig({ token: "url-validation", url: previous?.url ?? process.env.LOOM_MEMORY_API_URL ?? API_URL }).url;
		// /me/graphs is internal to memory, not a public ALB route. Verify through
		// the same stateless public MCP endpoint that the host just authenticated.
		const response = await fetcher(`${url}/mcp`, { method: "POST", headers: {
			authorization: `Bearer ${payload.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream",
		}, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_graphs", arguments: {} } }),
			redirect: "error", signal: AbortSignal.timeout(8000) });
		if (!response.ok) throw new Error("Loom could not verify the collector account. Reconnect Loom and retry.");
		const rpc = await response.json() as { result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> } };
		const text = rpc.result?.content?.find(item => item.type === "text")?.text;
		if (rpc.result?.isError || !text) throw new Error("Loom account verification failed.");
		const result = JSON.parse(text) as { graphs?: Array<{ kind: string; id: string }> };
		if (!result.graphs?.some(g => g.kind === "personal" && g.id === payload.user_id)) throw new Error("Loom account verification did not match.");
		await saveConfig({ ...previous, url, userId: payload.user_id, token: payload.access_token,
			oauth: { refreshToken: payload.refresh_token, expiresAt: Date.now() + payload.expires_in * 1000 } }, home);
		await rm(join(home, "connection.json"), { force: true });
	});
}

/** How long a refresh waits for Loom to answer at all, and how long it then reads the
 * answer (properties for tests). */
export const refreshLimits = { timeoutMs: 8_000, bodyMs: 15_000 };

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
 * process that the host does not stop; callers only wait, up to `waitMs` (and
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

/** A token this close to expiry is refreshed before it is used. */
export const REFRESH_MARGIN_MS = 60_000;
const fresh = (config: Config) => !!config.oauth && config.oauth.expiresAt > Date.now() + REFRESH_MARGIN_MS;

/** Settles with the promise's value, or rejects once `ms` passes and calls `onTimeout`. */
function within<T>(promise: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	return Promise.race([promise, new Promise<never>((_, reject) => {
		timer = setTimeout(() => { onTimeout(); reject(new Error("Loom token refresh timed out.")); }, ms);
	})]).finally(() => clearTimeout(timer));
}

/**
 * The only code that sends a refresh token to Loom, under authLock. A no-op when the
 * stored credential no longer needs it (fresh, or no longer the rejected one). Both the
 * wait for Loom's answer and the read of it are bounded, so the lock is always released
 * in bounded time. needsReconnect, and a new token, are saved only over the very
 * credential that was sent.
 */
export async function refreshStored(home: string, rejected?: string, fetcher = fetch, lockWaitMs?: number): Promise<void> {
	await authLock(home, async () => {
		const latest = await readConfig(home);
		if (!latest.oauth || latest.oauth.needsReconnect) return;
		if (rejected ? tokenDigest(latest.token) !== rejected : fresh(latest)) return;
		const used = latest.oauth.refreshToken;
		const unchanged = (config: Config) => config.oauth?.refreshToken === used && config.token === latest.token;
		const controller = new AbortController();
		const response = await within(fetcher(`${latest.url}/oauth/token`, {
			method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: used }),
			redirect: "error", signal: controller.signal,
		}), refreshLimits.timeoutMs, () => controller.abort());
		// Loom has answered and may have rotated: the body gets its own, longer bound. If
		// it never completes the rotated token is lost either way; the lock must not be.
		const stop = () => { controller.abort(); void response.body?.cancel().catch(() => {}); };
		const text = await within(response.text(), refreshLimits.bodyMs, stop);
		if (!response.ok) {
			if (response.status === 400 || response.status === 401) {
				const now = await readConfig(home);
				if (now.oauth && unchanged(now) && !now.oauth.needsReconnect) {
					await saveConfig({ ...now, oauth: { ...now.oauth, needsReconnect: true } }, home);
				}
				return;
			}
			throw new Error("Loom token refresh is temporarily unavailable; captured experiences remain queued.");
		}
		const tokens = tokensSchema.parse(JSON.parse(text));
		checkIdentity(tokens.access_token, latest.userId!);
		const now = await readConfig(home);
		if (!unchanged(now)) return;
		await saveConfig({ ...now, token: tokens.access_token,
			oauth: { refreshToken: tokens.refresh_token, expiresAt: Date.now() + tokens.expires_in * 1000 } }, home);
	}, lockWaitMs);
}

/** Never race two rotating refreshes or replay a queue under a newly signed-in user.
 * A due refresh runs through refreshPolicy; this only waits for its saved result, until
 * `until` at the latest. */
export async function accessToken(home: string, current: Config, fetcher = fetch, rejectedToken?: string, until = Infinity): Promise<string> {
	if (!current.oauth) return current.token;
	const latest = async () => {
		const config = await readConfig(home);
		if (credentialKey(config) !== credentialKey(current) || !config.oauth) throw new Error("Loom account changed; the old queue remains isolated.");
		if (config.oauth.needsReconnect) throw new NotConnectedError();
		return config;
	};
	const adopt = (config: Config) => { Object.assign(current, { ...config, graph: current.graph }); return config.token; };
	const before = await latest();
	if (fresh(before) && (!rejectedToken || before.token !== rejectedToken)) return adopt(before);
	// A rotation since `before` is the answer even when Loom issued a short-lived token
	// (expires_in at or under the refresh margin), as long as it has not expired.
	const rotated = (config: Config) => config.oauth!.refreshToken !== before.oauth!.refreshToken && config.oauth!.expiresAt > Date.now() + 1_000;
	const usable = (config: Config) => rotated(config) || fresh(config) && (!rejectedToken || config.token !== rejectedToken);
	let settled = false; let failure: unknown;
	void refreshPolicy.start(home, rejectedToken && before.token === rejectedToken ? tokenDigest(rejectedToken) : undefined, fetcher)
		.then(() => { settled = true; }, (error: unknown) => { settled = true; failure = error; });
	const end = Math.min(Date.now() + refreshPolicy.waitMs, refreshPolicy.deadline ?? Infinity, until);
	while (true) {
		const ended = settled;
		const config = await latest();
		if (usable(config)) return adopt(config);
		if (ended) throw failure ?? new Error("Loom token refresh is temporarily unavailable; captured experiences remain queued.");
		if (Date.now() >= end) throw new Error("Loom token refresh is still running; captured experiences remain queued.");
		await new Promise(resolve => setTimeout(resolve, 50));
	}
}
