import { access, lstat, mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { chmodSync, constants } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { compactDecrypt, decodeJwt, exportJWK, generateKeyPair, importJWK, type JWK } from "jose";
import { z } from "zod";
import { credentialKey, atomicJson, dataHome, NotConnectedError, readConfig, saveConfig, validateConfig, type Config } from "./config.js";

const API_URL = "https://api.neuradex.ai";
interface Pending { nonce: string; public_key: JWK; private_key: JWK; expiresAt: number }

/** The auth lock was held by another process for the whole wait: transient, unlike a
 * data directory that cannot be written or a key that cannot be generated. */
export class AuthBusyError extends Error {
	override name = "AuthBusyError";
	constructor() { super("Loom authentication is busy; retry shortly."); }
}

/** Something other than a lock directory is at auth.lock (a file, or a symlink, dangling or
 * not), a stale lock cannot be moved aside, or auth.lock or its guard cannot be inspected:
 * an on-disk fault that waiting does not clear, unlike a lock another process holds. */
export class AuthLockFaultError extends Error {
	override name = "AuthLockFaultError";
	constructor(path: string) { super(`Loom's authentication lock (${path}) is not a lock directory this plugin can use; remove it.`); }
}

/** Why a release could not remove the lock. `busy`: another process held auth.guard for the
 * whole release wait. `guard`: auth.guard could not be opened or locked, which the next
 * attempt needs too. `check`: under the guard, the lock could not be checked (its owner file
 * unreadable or missing). `fault`: auth.lock is something other than a directory (a file,
 * or a symlink), or this holder's directory could not be moved aside: the next attempt has
 * to move it aside the same way, and fails on it as AuthLockFaultError until it is
 * removed: immediately when the lock is marked released (or is no directory at all),
 * otherwise once the lock is stale. */
export type ReleaseFailure = "busy" | "guard" | "check" | "fault";

/** The work under the lock finished, but the lock could not be released. The lock is
 * marked released when that is possible, and `marked` is true only when the next waiter of
 * this version can use that mark: auth.lock is still this holder's directory, its owner
 * file names this holder and can be read, the marker is a regular file, the data directory
 * lets the next waiter rename the lock aside, and the failure was neither the guard itself
 * nor a fault. Only then does the next waiter take it over at once; otherwise it waits for
 * the 30 s staleness cutoff (or, with a broken guard, for the guard to be fixed; with a
 * fault at auth.lock, or a lock it cannot rename, for it to be removed). Either way the
 * call does not report success. `result` is what the work under
 * the lock returned: it completed, and what it saved stays saved. */
export class AuthLockReleaseError extends Error {
	override name = "AuthLockReleaseError";
	/** `next` says what the next waiter meets: `immediate` when it acts on this lock at once
	 * (the marker exists and names this holder, or auth.lock is not a directory at all), and
	 * `movable` false when the rename it then makes fails the same way (a fault, or a data
	 * directory this process cannot write). `unverified` says why that rename could not be
	 * checked (a sticky data directory of another user, or a trial rename that failed for
	 * another reason than a denial): no takeover is promised then. `unmarked` says why no
	 * marker could be made. `leftover` names a trial directory that checking the rename left
	 * behind because it could not be removed (it is not auth.lock; nothing waits on it). */
	constructor(readonly marked: boolean, readonly result: unknown = undefined, readonly reason: ReleaseFailure = "busy", readonly guard = "auth.guard",
		readonly next: { immediate?: boolean; movable?: boolean; unverified?: string | undefined; unmarked?: string | undefined; leftover?: string | undefined } = {}) {
		const lock = lockPath(guard);
		const stuck = `sign-in and token refresh stay unavailable until ${lock} is removed.`;
		super(`Loom's authentication lock could not be released (${reason === "busy" ? "another process held its guard busy"
			: reason === "guard" ? `its guard, ${guard}, could not be opened`
			: reason === "fault" ? `${lock} is not a lock directory, or could not be moved aside` : "it could not be checked"})${marked
			? `; it is marked released, so the next attempt takes it over at once, unless a rule refuses renaming ${lock} by its name (a security policy on that path): that was not verified, since it cannot be seen without renaming the lock, and the trial rename used another name. Retry shortly.`
			: reason === "guard" ? `; sign-in and token refresh stay unavailable until ${guard} is a file the current user can open, or is removed.`
			: next.movable === false ? `${next.unmarked && !next.immediate ? `; it could not be marked released (${next.unmarked})` : ""}; the next attempt has to move it aside${reason === "fault"
				? " too" : ", which the data directory does not allow,"} and ${next.immediate
				? "fails the same way immediately"
				: "waits for it as for a held lock until this process exits or the lock is 30 s old, then fails the same way"}, so ${stuck}`
			: next.unverified ? `${next.unmarked && !next.immediate ? `; it could not be marked released (${next.unmarked})` : ""}; whether the next attempt can move it aside could not be checked (${next.unverified}), so no takeover is promised: the next attempt ${next.immediate
				? "tries it at once"
				: "waits for it as for a held lock until this process exits or the lock is 30 s old"}, and if that move is refused, ${stuck}`
			: `${next.unmarked ? `; it could not be marked released (${next.unmarked})` : ""}; the next attempt waits for it as for a held lock until this process exits or the lock is 30 s old, so retry after that.`}`
			+ (next.leftover ? ` A trial directory made to check that, ${next.leftover}, could not be removed; remove it.` : ""));
	}
}

/** auth.lock beside a guard path (both live in the data directory). */
const lockPath = (guard: string) => join(dirname(guard), "auth.lock");

function alive(pid: number): boolean {
	try { process.kill(pid, 0); return true; }
	catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}
const code = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** Taking over a stale lock (check its holder, then rename it aside) and releasing one's
 * own (check the owner token, then remove it) are each several filesystem steps. Both run
 * under an SQLite write lock on auth.guard, so no other waiter can evict or replace the
 * lock between the check and the act: two waiters that judged the same holder dead cannot
 * both rename, the second moving the first's fresh lock aside. The guard is an OS lock
 * that the kernel drops when its holder exits, so it needs no eviction of its own; it is
 * held only for those few steps and never written (its journal stays in memory, so a
 * data directory that cannot take a new file still reaches the real fault). Returns
 * GUARD_BUSY when another process still holds it after `waitMs`. */
async function guarded<T>(home: string, fn: () => Promise<T>, waitMs: number): Promise<T | typeof GUARD_BUSY> {
	const file = join(home, "auth.guard");
	let db: DatabaseSync | undefined;
	try { db = new DatabaseSync(file); db.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY"); chmodSync(file, 0o600); }
	catch {
		try { db?.close(); } catch { /* already closed */ }
		throw new AuthLockFaultError(file);
	}
	try {
		const until = Date.now() + waitMs;
		for (;;) {
			try { db.exec("BEGIN IMMEDIATE"); break; }
			catch (error) {
				if (((error as { errcode?: number }).errcode ?? 0) % 256 !== 5) throw new AuthLockFaultError(file);
				if (Date.now() >= until) return GUARD_BUSY;
				await new Promise(resolve => setTimeout(resolve, 5));
			}
		}
		try { return await fn(); } finally { db.exec("ROLLBACK"); }
	} finally { db.close(); }
}
const GUARD_BUSY = Symbol("busy");

/** Stale holders: older than 30 s (a crashed holder cannot leave authentication locked
 * for good), one that published its PID and has exited, or one whose holder marked it
 * released (a `released.<owner token>` file) when it could not get the guard to remove
 * it. Anything at the path that is not a real directory (a file, a symlink, dangling or
 * not) is a fault, not contention, and so is a stale lock that cannot be renamed aside. Returns true when the caller
 * should try to take the lock again. */
async function evictIfStale(home: string, path: string): Promise<boolean> {
	// What is at auth.lock is judged before the guard is opened, so a file or symlink there
	// is reported as itself even where auth.guard cannot be created.
	try { if (!(await lstat(path)).isDirectory()) throw new AuthLockFaultError(path); }
	catch (error) { if (error instanceof AuthLockFaultError) throw error; if (code(error) === "ENOENT") return true; throw new AuthLockFaultError(path); }
	const result = await guarded(home, async () => {
		let info;
		try { info = await lstat(path); }
		catch (error) { if (code(error) === "ENOENT") return true; throw new AuthLockFaultError(path); }
		if (!info.isDirectory()) throw new AuthLockFaultError(path);
		const pid = Number(await readFile(join(path, "pid"), "utf8").catch(() => ""));
		const dead = Number.isInteger(pid) && pid > 0 && !alive(pid);
		if (!dead && !await released(path) && Date.now() - info.mtimeMs <= 30_000) return false;
		// Releases and takeovers by this version wait on the guard; an older version's
		// does not, so the entry judged stale must still be the one at this path.
		const again = await lstat(path).catch(() => undefined);
		if (!again || again.ino !== info.ino) return true;
		const tomb = `${path}.${randomBytes(8).toString("hex")}.evicted`;
		try { await rename(path, tomb); }
		catch (error) { if (code(error) === "ENOENT") return true; throw new AuthLockFaultError(path); }
		await rm(tomb, { recursive: true, force: true }).catch(() => {});
		return true;
	}, 0);
	// Another process is taking over or releasing right now: wait as for a held lock.
	return result === GUARD_BUSY ? false : result;
}

/** An owner token as this version writes it: 32 hex digits, so a marker name built from
 * one read back from disk cannot leave the lock directory. */
const OWNER = /^[0-9a-f]{32}$/;
/** The released marker of one owner. Each holder has its own file, created exclusively
 * and never rewritten: a holder evicted as stale that marks the replacement's lock adds a
 * file naming its own token, which neither releases the replacement nor erases the
 * replacement's own marker. */
const marker = (path: string, owner: string) => join(path, `released.${owner}`);

/** Whether the lock's current holder marked it released. */
async function released(path: string): Promise<boolean> {
	const owner = await readFile(join(path, "owner"), "utf8").catch(() => undefined);
	if (owner === undefined || !OWNER.test(owner)) return false;
	return lstat(marker(path, owner)).then(info => info.isFile(), () => false);
}

/** Polling stops this far before the wait ends, so a late timer does not carry it past. */
const LOCK_SLACK_MS = 20;
/** How long a holder waits for the guard to release its lock. Others hold the guard only
 * for a few filesystem steps; one left behind is reclaimed as stale. */
const RELEASE_WAIT_MS = 2_000;

/** Short exclusive lock shared by hook/MCP processes, including refresh rotation. A
 * signed-out hook passes a shorter `waitMs` to keep to its deadline; the wait never
 * runs past it, and a wake that comes after it (a late timer, a blocked event loop, a slow
 * filesystem call) does not take the lock: the clock is checked before every attempt and
 * again, after the last await, immediately before `fn`. A lock taken too late is released
 * unused. */
export async function authLock<T>(home: string, fn: () => Promise<T>, waitMs = 10_000, signal?: AbortSignal): Promise<T> {
	const deadline = Date.now() + waitMs;
	await mkdir(home, { recursive: true, mode: 0o700 });
	const path = join(home, "auth.lock");
	for (;;) {
		signal?.throwIfAborted();
		if (Date.now() >= deadline) throw new AuthBusyError();
		try { await mkdir(path, { mode: 0o700 }); break; }
		catch (error) {
			if (code(error) !== "EEXIST") throw error;
			if (await evictIfStale(home, path)) continue;
			const left = deadline - Date.now() - LOCK_SLACK_MS;
			if (left <= 0) throw new AuthBusyError();
			await new Promise(resolve => setTimeout(resolve, Math.min(50, left)));
		}
	}
	// The PID lets a waiter take over at once from a holder that exited; the owner token
	// keeps a holder evicted as stale from removing its replacement's lock.
	const mine = await lstat(path).then(info => info.ino, () => undefined);
	const owner = randomBytes(16).toString("hex");
	const published = await writeFile(join(path, "pid"), String(process.pid))
		.then(() => writeFile(join(path, "owner"), owner)).then(() => true, () => false);
	let result: T;
	try {
		signal?.throwIfAborted();
		if (Date.now() >= deadline) throw new AuthBusyError();
		result = await fn();
	} catch (error) {
		await release().catch(() => {});
		throw error;
	}
	await release(result);
	return result;

	/** Removes the lock when it is still this holder's. Any release that cannot say so
	 * (the guard is busy or cannot be opened, the owner cannot be read, the removal fails)
	 * marks the lock released where it can and throws; it never returns as if the lock were
	 * gone. */
	async function release(result?: unknown): Promise<void> {
		let entered = false, settled = false, busy = false, fault = false, foreign = false;
		try {
			const done = await guarded(home, async () => {
				entered = true;
				const info = await lstat(path).catch((error: unknown) => { if (code(error) === "ENOENT") return undefined; throw error; });
				// Gone, or a different directory (another inode): a replacement's.
				if (!info || (info.isDirectory() && mine !== undefined && info.ino !== mine)) { settled = true; return; }
				// A file or a symlink is no released lock: the next caller faults on it.
				if (!info.isDirectory()) { fault = foreign = true; throw new AuthLockFaultError(path); }
				if (published) {
					const current = await readFile(join(path, "owner"), "utf8").catch((error: unknown) => { if (code(error) === "ENOENT") return undefined; throw error; });
					if (current === undefined) {
						// This holder's directory (same inode) without its owner file: the token is
						// put back, exclusively, so the marker below can be matched to it. A
						// replacement that reused the inode and writes its own token afterwards
						// overwrites it, and the marker then names nobody.
						if (mine === undefined) { settled = true; return; }
						await writeFile(join(path, "owner"), owner, { flag: "wx", mode: 0o600 }).catch((error: unknown) => { if (code(error) !== "EEXIST") throw error; });
						if (await readFile(join(path, "owner"), "utf8") !== owner) { settled = true; return; }
						throw new Error("The lock's owner file was missing.");
					}
					if (current !== owner) { settled = true; return; }
				} else if (mine === undefined) { settled = true; return; }
				// Moved aside in one step, so a removal that fails part way never leaves this
				// lock at auth.lock without its owner file.
				const tomb = `${path}.${randomBytes(8).toString("hex")}.released`;
				try { await rename(path, tomb); }
				catch (error) {
					if (code(error) === "ENOENT") { settled = true; return; }
					// The next waiter's eviction renames the same way: no takeover to promise.
					fault = true; throw error;
				}
				settled = true;
				await rm(tomb, { recursive: true, force: true }).catch(() => {});
			}, RELEASE_WAIT_MS);
			if (done !== GUARD_BUSY) return;
			busy = true;
		} catch {
			// Closing the guard failed after the lock was removed (or found not ours): released.
			if (settled) return;
		}
		const reason: ReleaseFailure = busy ? "busy" : fault ? "fault" : entered ? "check" : "guard";
		// The lock was not removed (without the guard it cannot be, safely: a waiter may be
		// replacing it). Marking it with this owner's token lets the next waiter that gets the
		// guard take it over at once; a marker that lands in a replacement names the wrong
		// owner. Whether that will work is checked, not assumed: see AuthLockReleaseError.
		// Something other than this holder's directory gets no marker: a symlink there would
		// carry it elsewhere. A directory that cannot be moved aside is marked where it can
		// be, so the next waiter meets the rename fault immediately instead of after the 30 s
		// cutoff; no takeover is promised for it, and the error says which of the two it is.
		// A marker that cannot be written is reported as such, never as written.
		let unmarked: string | undefined = published ? undefined : "its owner was never written";
		if (published && !foreign) {
			// A marker name already taken counts only when it is a regular file, as released()
			// reads it: anything else there is reported as taking the name, not as a mark.
			await writeFile(marker(path, owner), "", { flag: "wx", mode: 0o600 }).catch(async (error: unknown) => {
				if (code(error) !== "EEXIST") { unmarked = error instanceof Error ? error.message : String(error); return; }
				if (!await lstat(marker(path, owner)).then(info => info.isFile(), () => false)) unmarked = `its marker name, ${marker(path, owner)}, is taken by something that is not a regular file`;
			});
		}
		// What the next waiter meets is checked, not assumed: whether its released() check
		// passes on this lock (the marker is there and names this holder), and whether the
		// rename it then makes can work (not after a fault; not in a data directory this
		// process cannot write).
		const found = published && !foreign && await takeover();
		if (published && !foreign && !found && unmarked === undefined) unmarked = "its owner file no longer names this holder, or the marker is missing";
		// A check that itself fails is no promise: the release error still says what it knows.
		const { move, leftover } = fault ? { move: false } : await renamable()
			.catch((error: unknown) => ({ move: `it could not be checked: ${error instanceof Error ? error.message : String(error)}`, leftover: undefined }));
		const movable = move === true;
		throw new AuthLockReleaseError(reason !== "guard" && found && movable, result, reason, join(home, "auth.guard"),
			{ immediate: foreign || found, ...(typeof move === "string" ? { unverified: move } : { movable: move }), unmarked: foreign ? undefined : unmarked, leftover });
	}
	/** Whether the next waiter's released() check would pass on this holder's lock. */
	async function takeover(): Promise<boolean> {
		const info = await lstat(path).catch(() => undefined);
		if (!info?.isDirectory() || (mine !== undefined && info.ino !== mine)) return false;
		if (await readFile(join(path, "owner"), "utf8").catch(() => undefined) !== owner) return false;
		return released(path);
	}
	/** Whether the next waiter's eviction can rename auth.lock aside: `move` is true when
	 * checked, false when refused, or why it could not be checked; `leftover` names a trial
	 * directory that could not be removed. Renaming needs write access to the data directory,
	 * which a read-only parent or filesystem does not allow (access() tells). In a sticky
	 * directory only its owner or the lock's owner may rename, and the next waiter may be
	 * neither: the promise is kept only for a sticky directory of this user's own that no
	 * other user can write (the data directory this plugin creates is mode 0700 under the
	 * user's home), never for root in another's, or for a directory others can write. What
	 * would refuse auth.lock's own name but not a fresh one is looked at on auth.lock itself:
	 * it has to be this holder's directory, of this user, not a mount point (another device,
	 * or on Linux a mount listed at its path: a bind mount of auth.lock onto itself keeps its
	 * device and inode but cannot be renamed), and accept a change of its own times back to
	 * themselves (an immutable or append-only attribute refuses that, as it refuses the
	 * rename). A delete right that access() does not report (an ACL) is tried: a directory of
	 * this process's own, made beside auth.lock, is renamed and removed. A rule that refuses
	 * only the name auth.lock (a security policy on that path) cannot be seen without renaming
	 * the lock, which is not done: a takeover promised here is not verified against one, and
	 * AuthLockReleaseError says so. */
	async function renamable(): Promise<{ move: boolean | string; leftover?: string }> {
		const text = (error: unknown) => error instanceof Error ? error.message : String(error);
		if (!await access(home, constants.W_OK | constants.X_OK).then(() => true, () => false)) return { move: false };
		const uid = process.getuid?.();
		const info = await stat(home).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));
		if (info instanceof Error) return { move: `${home} could not be inspected: ${info.message}` };
		if ((info.mode & 0o1000) && uid !== undefined) {
			if (info.uid !== uid) return { move: `${home} is sticky and owned by another user, so a waiter that does not own auth.lock may not move it` };
			if (info.mode & 0o022) return { move: `${home} is sticky and other users can write it, so a waiter of another user may not move auth.lock` };
		}
		if (uid !== undefined) {
			const lock = await inspectLock(info.dev, uid);
			if (lock !== true) return { move: lock };
		}
		const probe = `${path}.${randomBytes(8).toString("hex")}.probe`;
		try { await mkdir(probe, { mode: 0o700 }); }
		catch (error) { return { move: `a trial rename in ${home} could not be set up: ${text(error)}` }; }
		// A trial directory that cannot be removed is named, never left in silence; an empty
		// one left behind does not withdraw what the trial showed.
		const remove = (dir: string) => rm(dir, { recursive: true, force: true }).then(() => undefined, (error: unknown) => `${dir} (${text(error)})`);
		try { await rename(probe, `${probe}.moved`); }
		catch (error) {
			const leftover = await remove(probe);
			return { move: code(error) === "EACCES" || code(error) === "EPERM" ? false : `a trial rename in ${home} failed: ${text(error)}`, ...(leftover ? { leftover } : {}) };
		}
		const leftover = await remove(`${probe}.moved`);
		return { move: true, ...(leftover ? { leftover } : {}) };
	}
	/** What refuses auth.lock's own name but would not refuse a fresh directory: true when
	 * none of it is seen, false when the lock refuses a change, or why it is not promised. */
	async function inspectLock(dev: number, uid: number): Promise<boolean | string> {
		let handle;
		try { handle = await open(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0)); }
		catch (error) { return `${path} could not be opened to check it: ${error instanceof Error ? error.message : String(error)}`; }
		try {
			let lock;
			try { lock = await handle.stat(); }
			catch (error) { return `${path} could not be inspected: ${error instanceof Error ? error.message : String(error)}`; }
			if (!lock.isDirectory() || (mine !== undefined && lock.ino !== mine)) return `${path} is no longer this holder's lock directory`;
			if (lock.uid !== uid) return `${path} belongs to another user`;
			if (lock.dev !== dev) return `${path} is a mount point, which cannot be renamed`;
			const mounted = await mountPoint(path);
			if (mounted !== false) return mounted === true ? `${path} is a mount point, which cannot be renamed` : mounted;
			try { await handle.utimes(lock.atime, lock.mtime); }
			catch (error) { return code(error) === "EPERM" || code(error) === "EACCES" ? false : `${path} could not be checked: ${error instanceof Error ? error.message : String(error)}`; }
			return true;
		} finally { await handle.close().catch(() => {}); }
	}
}

/** Whether `path` is a mount point on Linux (a bind mount keeps the device of what it
 * mounts, so only the mount table tells): true, false, or why that could not be told. */
async function mountPoint(path: string): Promise<boolean | string> {
	if (process.platform !== "linux") return false;
	const text = (error: unknown) => error instanceof Error ? error.message : String(error);
	let real: string, table: string;
	try { real = await realpath(path); } catch (error) { return `${path} could not be resolved to check whether it is a mount point: ${text(error)}`; }
	try { table = await readFile("/proc/self/mountinfo", "utf8"); }
	catch (error) { return `whether ${path} is a mount point could not be checked: ${text(error)}`; }
	// The fifth field is the mount point, with space, tab, newline and backslash escaped in octal.
	const unescape = (field: string) => field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
	return table.split("\n").some(line => { const field = line.split(" ")[4]; return field !== undefined && unescape(field) === real; });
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
 * ends the other path's pending request, so a late result cannot overwrite it. Returns
 * nothing when the lock was released too; when it could only be marked released, the
 * sign-in still succeeded and the AuthLockReleaseError is returned, for the caller to pass
 * on: what it says about the next waiter was not verified against every rule. */
export async function enroll(home: string, tokens: z.infer<typeof tokensSchema>, userId: string, fetcher = fetch, issuer?: string): Promise<AuthLockReleaseError | undefined> {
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
	return authLock(home, async () => {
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
	}).then(() => undefined, (error: unknown) => {
		// The credential is saved and the lock is marked released for the next waiter, so
		// sign-in succeeded. A lock left unmarked keeps authentication busy for up to 30 s:
		// that is not reported as success, and neither is a trial directory left behind.
		// A marked lock is returned, not swallowed: its takeover was not verified against a
		// rule on auth.lock's own name, and the caller passes that on with the success.
		if (!saved || !(error instanceof AuthLockReleaseError) || !error.marked || error.next.leftover) throw error;
		return error;
	});
}

/** Returns, as enroll does, the release error of a saved sign-in whose lock is marked released. */
export async function completeConnection(encrypted: string, home = dataHome(), fetcher = fetch): Promise<AuthLockReleaseError | undefined> {
	let pending: Pending;
	try { pending = JSON.parse(await readFile(join(home, "connection.json"), "utf8")); }
	catch { throw new Error("No pending Loom connection. Read memory_status to start one."); }
	if (pending.expiresAt < Date.now()) throw new Error("Loom connection request expired. Read memory_status and connect again.");
	const key = await importJWK(pending.private_key, "ECDH-ES");
	const { plaintext } = await compactDecrypt(encrypted, key, { keyManagementAlgorithms: ["ECDH-ES"], contentEncryptionAlgorithms: ["A256GCM"] });
	const payload = z.object({ nonce: z.literal(pending.nonce), user_id: z.string().uuid(), expires_at: z.number() })
		.and(tokensSchema).parse(JSON.parse(new TextDecoder().decode(plaintext)));
	if (payload.expires_at < Date.now() || payload.expires_at > Date.now() + 180_000) throw new Error("Loom connection response expired.");
	return enroll(home, payload, payload.user_id, fetcher);
}

/** Never race two rotating refreshes or replay a queue under a newly signed-in user. */
export async function accessToken(home: string, current: Config, fetcher = fetch, rejectedToken?: string, deadline?: AbortSignal): Promise<string> {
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
			redirect: "error", signal: deadline ?? AbortSignal.timeout(8000),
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
	}, undefined, deadline);
}
