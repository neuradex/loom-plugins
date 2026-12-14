import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Completions of mkdir() calls on a path ending in auth.lock are delayed by this much. */
const slow = vi.hoisted(() => ({ ms: 0 }));
vi.mock("node:fs/promises", async original => {
	const fs = await original<typeof import("node:fs/promises")>();
	return { ...fs, mkdir: async (...args: Parameters<typeof fs.mkdir>) => {
		const made = await fs.mkdir(...args);
		if (String(args[0]).endsWith("auth.lock") && slow.ms) await new Promise(resolve => setTimeout(resolve, slow.ms));
		return made;
	} };
});
const { AuthBusyError, authLock } = await import("../src/agent/auth.js");

const homes: string[] = [];
afterEach(() => { slow.ms = 0; for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

describe("the auth lock on a slow filesystem", () => {
	it("does not enter the callback when taking the lock used up the wait, and releases it", async () => {
		const home = mkdtempSync(join(tmpdir(), "loom-slowfs-")); homes.push(home);
		slow.ms = 80;
		let ran = false;
		await expect(authLock(home, async () => { ran = true; }, 30)).rejects.toBeInstanceOf(AuthBusyError);
		expect(ran).toBe(false);
		expect(existsSync(join(home, "auth.lock"))).toBe(false);
	});
	it("still enters the callback when the lock is taken within the wait", async () => {
		const home = mkdtempSync(join(tmpdir(), "loom-slowfs-")); homes.push(home);
		slow.ms = 20;
		expect(await authLock(home, async () => "taken", 2_000)).toBe("taken");
	});
});
