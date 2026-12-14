import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** What the data directory looks like to the holder: sticky and another user's, or with a
 * delete right (an ACL) that access() does not report, so renames in it are refused. */
const dir = vi.hoisted(() => ({ home: "", foreignSticky: false, denyRename: false }));
vi.mock("node:fs/promises", async original => {
	const fs = await original<typeof import("node:fs/promises")>();
	return { ...fs,
		stat: async (...args: Parameters<typeof fs.stat>) => {
			const info = await fs.stat(...args);
			if (dir.foreignSticky && String(args[0]) === dir.home) return Object.assign(Object.create(Object.getPrototypeOf(info)), info, { mode: Number(info.mode) | 0o1000, uid: Number(info.uid) + 1 });
			return info;
		},
		rename: async (...args: Parameters<typeof fs.rename>) => {
			if (dir.denyRename && String(args[0]).startsWith(dir.home)) throw Object.assign(new Error("EACCES: permission denied, rename"), { code: "EACCES" });
			return fs.rename(...args);
		},
	};
});
const { AuthLockReleaseError, authLock } = await import("../src/agent/auth.js");

const cleanup: Array<() => void> = [];
afterEach(() => { dir.home = ""; dir.foreignSticky = dir.denyRename = false; for (const fn of cleanup.splice(0).reverse()) fn(); });

/** A release refused because the guard is busy: the lock is marked released, and whether a
 * takeover is promised rests on what the next waiter's rename can do. */
async function busyRelease() {
	const home = mkdtempSync(join(tmpdir(), "loom-rename-check-")); dir.home = home;
	cleanup.push(() => rmSync(home, { recursive: true, force: true }));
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
	it("still promises it in the user's own data directory", async () => {
		const { home, refused } = await busyRelease();
		await expect(refused).rejects.toMatchObject({ marked: true });
		expect(readdirSync(home).filter(name => name.includes(".probe"))).toEqual([]);
		expect(existsSync(join(home, "auth.lock"))).toBe(true);
	}, 10_000);
});
