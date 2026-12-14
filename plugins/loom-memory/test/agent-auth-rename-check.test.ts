import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** What the data directory looks like to the holder: sticky and another user's, or with a
 * delete right (an ACL) that access() does not report, so renames in it are refused. */
const dir = vi.hoisted(() => ({ home: "", foreignSticky: false, denyRename: false, lockRefuses: false, keep: "", statFails: false, mounted: false }));
vi.mock("node:fs/promises", async original => {
	const fs = await original<typeof import("node:fs/promises")>();
	return { ...fs,
		stat: async (...args: Parameters<typeof fs.stat>) => {
			const info = await fs.stat(...args);
			if (dir.foreignSticky && String(args[0]) === dir.home) return Object.assign(Object.create(Object.getPrototypeOf(info)), info, { mode: Number(info.mode) | 0o1000, uid: Number(info.uid) + 1 });
			return info;
		},
		/** auth.lock refuses a change to itself (an immutable or append-only attribute). */
		open: async (...args: Parameters<typeof fs.open>) => {
			const handle = await fs.open(...args);
			if (dir.lockRefuses && String(args[0]) === `${dir.home}/auth.lock`) handle.utimes = async () => { throw Object.assign(new Error("EPERM: operation not permitted, futime"), { code: "EPERM" }); };
			if (dir.statFails && String(args[0]) === `${dir.home}/auth.lock`) handle.stat = async () => { throw Object.assign(new Error("EIO: i/o error, fstat"), { code: "EIO" }); };
			return handle;
		},
		/** The mount table lists auth.lock as a mount point: a bind mount of it onto itself,
		 * which keeps its device, inode and owner. */
		readFile: async (...args: Parameters<typeof fs.readFile>) => {
			const text = await fs.readFile(...args);
			if (!dir.mounted || String(args[0]) !== "/proc/self/mountinfo") return text;
			const lock = `${await fs.realpath(dir.home)}/auth.lock`.replace(/\\/g, "\\134").replace(/ /g, "\\040");
			return `${String(text)}999 1 0:1 / ${lock} rw,relatime shared:1 - tmpfs tmpfs rw\n`;
		},
		/** A trial directory whose name ends with `keep` cannot be removed. */
		rm: async (...args: Parameters<typeof fs.rm>) => {
			if (dir.keep && String(args[0]).endsWith(dir.keep)) throw Object.assign(new Error("EBUSY: resource busy, rmdir"), { code: "EBUSY" });
			return fs.rm(...args);
		},
		rename: async (...args: Parameters<typeof fs.rename>) => {
			if (dir.denyRename && String(args[0]).startsWith(dir.home)) throw Object.assign(new Error("EACCES: permission denied, rename"), { code: "EACCES" });
			return fs.rename(...args);
		},
	};
});
const { AuthLockReleaseError, authLock, enroll } = await import("../src/agent/auth.js");
const { SignJWT } = await import("jose");

const cleanup: Array<() => void> = [];
afterEach(() => { dir.home = dir.keep = ""; dir.mounted = false; dir.foreignSticky = dir.denyRename = dir.lockRefuses = dir.statFails = false; vi.restoreAllMocks(); for (const fn of cleanup.splice(0).reverse()) fn(); });

/** A release refused because the guard is busy: the lock is marked released, and whether a
 * takeover is promised rests on what the next waiter's rename can do. */
async function busyRelease(mode?: number) {
	const home = mkdtempSync(join(tmpdir(), "loom-rename-check-")); dir.home = home;
	cleanup.push(() => { dir.keep = ""; rmSync(home, { recursive: true, force: true }); });
	if (mode !== undefined) chmodSync(home, mode);
	const other = new DatabaseSync(join(home, "auth.guard"));
	cleanup.push(() => { try { other.exec("ROLLBACK"); } catch { /* not begun */ } other.close(); });
	const refused = authLock(home, async () => { other.exec("BEGIN IMMEDIATE"); return "done"; });
	await refused.catch(() => {});
	return { home, refused };
}

describe.skipIf(process.getuid?.() === 0 || process.platform === "win32")("promising a takeover of a released lock", () => {
	it("does not promise it in a sticky data directory of another user, where the next waiter may not rename", async () => {
		dir.foreignSticky = true;
		const { refused } = await busyRelease();
		await expect(refused).rejects.toBeInstanceOf(AuthLockReleaseError);
		await expect(refused).rejects.toMatchObject({ marked: false, reason: "busy", result: "done" });
		await expect(refused).rejects.toThrow("sticky and owned by another user");
		await expect(refused).rejects.not.toThrow("takes it over at once");
	}, 10_000);
	it("does not promise it when a rename in the data directory is refused although access() allows writing", async () => {
		dir.denyRename = true;
		const { home, refused } = await busyRelease();
		await expect(refused).rejects.toMatchObject({ marked: false, reason: "busy", result: "done" });
		await expect(refused).rejects.toThrow("which the data directory does not allow");
		await expect(refused).rejects.not.toThrow("takes it over at once");
		// The trial leaves nothing behind.
		expect(readdirSync(home).filter(name => name.includes(".probe"))).toEqual([]);
	}, 10_000);
	it("does not promise it when auth.lock itself refuses a change, although a fresh directory renames", async () => {
		dir.lockRefuses = true;
		const { refused } = await busyRelease();
		await expect(refused).rejects.toMatchObject({ marked: false, reason: "busy", result: "done" });
		await expect(refused).rejects.not.toThrow("takes it over at once");
	}, 10_000);
	it("does not promise it to root in a sticky data directory of another user", async () => {
		vi.spyOn(process, "getuid").mockReturnValue(0);
		dir.foreignSticky = true;
		const { refused } = await busyRelease();
		await expect(refused).rejects.toMatchObject({ marked: false, reason: "busy" });
		await expect(refused).rejects.toThrow("sticky and owned by another user");
	}, 10_000);
	it("does not promise it in a sticky data directory of this user that other users can write", async () => {
		const { refused } = await busyRelease(0o1770);
		await expect(refused).rejects.toMatchObject({ marked: false, reason: "busy" });
		await expect(refused).rejects.toThrow("other users can write it");
	}, 10_000);
	it("names a trial directory it could not remove, without withdrawing the promise", async () => {
		dir.keep = ".probe.moved";
		const { home, refused } = await busyRelease();
		await expect(refused).rejects.toMatchObject({ marked: true });
		const left = readdirSync(home).filter(name => name.endsWith(".probe.moved"));
		expect(left).toHaveLength(1);
		await expect(refused).rejects.toThrow(join(home, left[0]!));
		await expect(refused).rejects.toThrow("could not be removed; remove it.");
	}, 10_000);
	it("names a trial directory it could not remove after a refused trial rename", async () => {
		dir.denyRename = true; dir.keep = ".probe";
		const { home, refused } = await busyRelease();
		await expect(refused).rejects.toMatchObject({ marked: false });
		const left = readdirSync(home).filter(name => name.endsWith(".probe"));
		expect(left).toHaveLength(1);
		await expect(refused).rejects.toThrow(join(home, left[0]!));
	}, 10_000);
	it("still promises it in the user's own data directory, sticky or not", async () => {
		for (const mode of [undefined, 0o1700]) {
			const { home, refused } = await busyRelease(mode);
			await expect(refused).rejects.toMatchObject({ marked: true });
			expect(readdirSync(home).filter(name => name.includes(".probe"))).toEqual([]);
			expect(existsSync(join(home, "auth.lock"))).toBe(true);
		}
	}, 15_000);
	/** An enrollment whose lock release is refused because another process holds the guard. */
	async function busyEnroll() {
		const home = mkdtempSync(join(tmpdir(), "loom-rename-check-")); dir.home = home;
		cleanup.push(() => { dir.keep = ""; rmSync(home, { recursive: true, force: true }); });
		const user = "22222222-2222-4222-8222-222222222222";
		const token = await new SignJWT({ scope: "memory:read memory:write" }).setProtectedHeader({ alg: "HS256" })
			.setSubject(user).setAudience("mcp").setIssuedAt().setExpirationTime("1h").sign(new TextEncoder().encode("fixture-secret"));
		const graphs = { result: { content: [{ type: "text", text: JSON.stringify({ graphs: [{ kind: "personal", id: user }] }) }] } };
		const fetcher = (async () => new Response(JSON.stringify(graphs), { headers: { "content-type": "application/json" } })) as typeof fetch;
		const other = new DatabaseSync(join(home, "auth.guard")); other.exec("BEGIN IMMEDIATE");
		cleanup.push(() => { other.exec("ROLLBACK"); other.close(); });
		return () => enroll(home, { access_token: token, refresh_token: "saved", expires_in: 3600, scope: "memory:read memory:write" }, user, fetcher, "https://api.neuradex.ai");
	}
	it("does not report a saved enrollment as plain success when a trial directory was left behind", async () => {
		const run = await busyEnroll();
		dir.keep = ".probe.moved";
		const refused = run();
		await expect(refused).rejects.toMatchObject({ marked: true });
		await expect(refused).rejects.toThrow(".probe.moved");
	}, 10_000);
	it.skipIf(process.platform !== "linux")("does not promise it for auth.lock bind-mounted onto itself", async () => {
		dir.mounted = true;
		const { refused } = await busyRelease();
		await expect(refused).rejects.toMatchObject({ marked: false, reason: "busy", result: "done" });
		await expect(refused).rejects.toThrow("is a mount point");
		await expect(refused).rejects.not.toThrow("takes it over at once");
	}, 10_000);
	it("reports a failure to inspect auth.lock as the release error, not as itself", async () => {
		dir.statFails = true;
		const { refused } = await busyRelease();
		await expect(refused).rejects.toBeInstanceOf(AuthLockReleaseError);
		await expect(refused).rejects.toMatchObject({ marked: false, reason: "busy", result: "done" });
		await expect(refused).rejects.toThrow("EIO: i/o error, fstat");
	}, 10_000);
	it("says the takeover was not verified against a rule on auth.lock's name, and enroll passes that on with its success", async () => {
		const { refused } = await busyRelease();
		await expect(refused).rejects.toMatchObject({ marked: true });
		await expect(refused).rejects.toThrow("that was not verified");
		const run = await busyEnroll();
		const released = await run();
		expect(released).toBeInstanceOf(AuthLockReleaseError);
		expect(released?.message).toContain("that was not verified");
	}, 10_000);
});
