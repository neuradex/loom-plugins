import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { accountKey, NotConnectedError, readConfig, saveConfig, validateConfig } from "../src/agent/config.js";
import { createAgentServer, HEARTBEAT_META } from "../src/agent/server.js";
import { connectionHook, createRuntime } from "../src/agent/runtime.js";
import { AuthBusyError, AuthLockFaultError, AuthLockReleaseError, authLock } from "../src/agent/auth.js";
import { projectFileSnapshot, resolveProject, writeProjectGraph } from "../src/agent/project.js";
import { Store, WriterBusy } from "../src/agent/store.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
function scratch() {
	const home = mkdtempSync(join(tmpdir(), "loom-deadline-"));
	cleanup.push(() => rmSync(home, { recursive: true, force: true }));
	return home;
}
async function connect(server: McpServer): Promise<Client> {
	const [a, b] = InMemoryTransport.createLinkedPair(); const client = new Client({ name: "test", version: "1" });
	await server.connect(a); await client.connect(b); cleanup.push(() => client.close());
	return client;
}
const body = (result: any) => JSON.parse(result.content[0].text);
/** Signed in once, now needing reconnection, with one collected event queued: the rows a
 * heartbeat must still return. */
async function reconnecting(home: string) {
	await saveConfig({ token: "fixture", userId: "db753701-85ee-4a28-8579-15b6d3c67254", url: "http://127.0.0.1:9",
		oauth: { refreshToken: "r", expiresAt: Date.now() + 3_600_000, needsReconnect: true } }, home);
	const runtime = createRuntime(home); cleanup.push(() => runtime.close());
	const store = await runtime.routing.base();
	const source = store.source("s", join(home, "t.jsonl"));
	store.transaction(() => store.append(source, { idempotency_key: "k1", actor_type: "user", type: "message", content: "x", metadata: {} }));
	return runtime;
}

describe("sign-in guidance against the tool deadline", () => {
	it("answers with the timeout when guidance that started in time blocks the event loop past the deadline", async () => {
		const source = async () => { throw new NotConnectedError(); };
		// Started before the 50 ms deadline, it holds the loop until 205 ms and then wins the race.
		const notSignedIn = async () => { const until = Date.now() + 205; while (Date.now() < until) { /* busy */ } return "open this link"; };
		const client = await connect(createAgentServer(source as never, fetch, undefined, notSignedIn, { toolDeadlineMs: 50 }));
		const result = await client.callTool({ name: "memory_search", arguments: { query: "q" } });
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).not.toContain("open this link");
		expect(JSON.stringify(result.content)).toContain("within 0.05 s");
	});
});

describe("memory_status when the connect_collector request cannot be prepared", () => {
	it("says a data directory that cannot hold connection.json is not a busy lock, and names no request", async () => {
		const home = scratch();
		mkdirSync(join(home, "connection.json"));
		const runtime = createRuntime(home); cleanup.push(() => runtime.close());
		const client = await connect(runtime.server);
		const result = await client.callTool({ name: "memory_status", arguments: {} });
		expect(result.isError).toBeUndefined();
		const status = body(result);
		expect(status).toMatchObject({ connection: "authentication_required", request: null });
		expect(status.request_error).not.toContain("busy");
		expect(status.request_error).toContain("Retrying will not help");
		// No link and no request: the guidance does not tell the agent to pass one.
		expect(status.login).not.toContain("with memory_status's request");
		expect(status.login).toContain("only once memory_status returns a request");
	});
	it("still calls a held auth lock busy, and names no request", async () => {
		const home = scratch();
		mkdirSync(join(home, "auth.lock"));
		const runtime = createRuntime(home); cleanup.push(() => runtime.close());
		const client = await connect(runtime.server);
		const status = body(await client.callTool({ name: "memory_status", arguments: {} }));
		expect(status.request).toBeNull();
		expect(status.request_error).toContain("busy");
		expect(status.login).not.toContain("with memory_status's request");
	}, 20_000);
	it("keeps the heartbeat's collected rows, inside the 2 s lock wait, when the auth lock is held", async () => {
		const home = scratch();
		const runtime = await reconnecting(home);
		mkdirSync(join(home, "auth.lock"));
		const client = await connect(runtime.server);
		const began = Date.now();
		const result = await client.callTool({ name: "memory_status", arguments: {}, _meta: { [HEARTBEAT_META]: true } });
		// The lock wait is 2 s; the rest of the call is local work.
		expect(Date.now() - began).toBeLessThan(2_300);
		expect(result.isError).toBeUndefined();
		const status = body(result);
		expect(status).toMatchObject({ connection: "authentication_required", request: null, queue: { events: 1 } });
		expect(status.request_error).toContain("busy");
	}, 20_000);
	it("keeps the heartbeat's collected rows when the request fails for good", async () => {
		const home = scratch();
		const runtime = await reconnecting(home);
		mkdirSync(join(home, "connection.json"));
		const client = await connect(runtime.server);
		const result = await client.callTool({ name: "memory_status", arguments: {}, _meta: { [HEARTBEAT_META]: true } });
		expect(result.isError).toBeUndefined();
		expect(body(result)).toMatchObject({ connection: "authentication_required", request: null, queue: { events: 1 } });
	});
	it("says a regular file at auth.lock is an on-disk fault, not a busy lock, without waiting", async () => {
		const home = scratch();
		writeFileSync(join(home, "auth.lock"), "");
		const runtime = createRuntime(home); cleanup.push(() => runtime.close());
		const client = await connect(runtime.server);
		const began = Date.now();
		const status = body(await client.callTool({ name: "memory_status", arguments: {}, _meta: { [HEARTBEAT_META]: true } }));
		expect(Date.now() - began).toBeLessThan(1_000);
		expect(status.request).toBeNull();
		expect(status.request_error).not.toContain("busy");
		expect(status.request_error).toContain("not a lock directory");
		expect(status.request_error).toContain("Retrying will not help");
	});
});

describe("the auth lock", () => {
	it("stops waiting by the end of its wait, not after", async () => {
		const home = scratch();
		mkdirSync(join(home, "auth.lock"));
		const began = Date.now();
		await expect(authLock(home, async () => "taken", 2_000)).rejects.toBeInstanceOf(AuthBusyError);
		const waited = Date.now() - began;
		expect(waited).toBeLessThanOrEqual(2_000);
		expect(waited).toBeGreaterThanOrEqual(1_900);
	});
	it("takes over at once from a holder that exited", async () => {
		const home = scratch();
		mkdirSync(join(home, "auth.lock"));
		// No process has this PID (Linux caps PIDs at 2^22).
		writeFileSync(join(home, "auth.lock", "pid"), String(2 ** 22 + 7));
		const began = Date.now();
		expect(await authLock(home, async () => "taken", 2_000)).toBe("taken");
		expect(Date.now() - began).toBeLessThan(500);
	});
	it("still waits for a holder that is alive", async () => {
		const home = scratch();
		mkdirSync(join(home, "auth.lock"));
		writeFileSync(join(home, "auth.lock", "pid"), String(process.pid));
		await expect(authLock(home, async () => "taken", 300)).rejects.toBeInstanceOf(AuthBusyError);
	});
	it("refuses a dangling symlink at auth.lock as a fault at once, instead of spinning past its wait", async () => {
		const home = scratch();
		symlinkSync(join(home, "missing"), join(home, "auth.lock"));
		const began = Date.now();
		await expect(authLock(home, async () => "taken", 30)).rejects.toBeInstanceOf(AuthLockFaultError);
		expect(Date.now() - began).toBeLessThan(500);
		expect(lstatSync(join(home, "auth.lock")).isSymbolicLink()).toBe(true);
	});
	it("refuses a symlink to a directory as a fault, not a held lock", async () => {
		const home = scratch();
		mkdirSync(join(home, "elsewhere"));
		writeFileSync(join(home, "elsewhere", "pid"), String(2 ** 22 + 7));
		symlinkSync(join(home, "elsewhere"), join(home, "auth.lock"));
		await expect(authLock(home, async () => "taken", 2_000)).rejects.toBeInstanceOf(AuthLockFaultError);
		expect(existsSync(join(home, "elsewhere", "pid"))).toBe(true);
	});
	it.skipIf(process.getuid?.() === 0)("calls a stale lock that cannot be renamed aside a fault, instead of spinning past its wait", async () => {
		const home = scratch();
		mkdirSync(join(home, "auth.lock"));
		writeFileSync(join(home, "auth.lock", "pid"), String(2 ** 22 + 7));
		// The guard exists while the directory is writable; then the rename is forbidden.
		writeFileSync(join(home, "auth.guard"), "");
		chmodSync(home, 0o500);
		cleanup.push(() => chmodSync(home, 0o700));
		const began = Date.now();
		const refused = authLock(home, async () => "taken", 30);
		await expect(refused).rejects.toBeInstanceOf(AuthLockFaultError);
		await expect(refused).rejects.toThrow(`(${join(home, "auth.lock")})`);
		expect(Date.now() - began).toBeLessThan(500);
	});
	it("does not take the lock on a wake that comes after its wait, even once the holder let go", async () => {
		const home = scratch();
		const lock = join(home, "auth.lock");
		mkdirSync(lock); writeFileSync(join(lock, "pid"), String(process.pid));
		// The event loop is held from 10 ms to 120 ms; the holder lets go at the end of it.
		setTimeout(() => { const until = Date.now() + 110; while (Date.now() < until) { /* busy */ } rmSync(lock, { recursive: true, force: true }); }, 10);
		let ran = false;
		await expect(authLock(home, async () => { ran = true; }, 50)).rejects.toBeInstanceOf(AuthBusyError);
		expect(ran).toBe(false);
	});
	it("takes over from an exited holder only while it holds the guard", async () => {
		const home = scratch();
		await authLock(home, async () => undefined);
		mkdirSync(join(home, "auth.lock"));
		writeFileSync(join(home, "auth.lock", "pid"), String(2 ** 22 + 7));
		// Another process is mid-takeover or mid-release.
		const other = new DatabaseSync(join(home, "auth.guard"));
		other.exec("BEGIN IMMEDIATE");
		try {
			await expect(authLock(home, async () => "taken", 200)).rejects.toBeInstanceOf(AuthBusyError);
			expect(readFileSync(join(home, "auth.lock", "pid"), "utf8")).toBe(String(2 ** 22 + 7));
		} finally { other.exec("ROLLBACK"); other.close(); }
		expect(await authLock(home, async () => "taken", 200)).toBe("taken");
	});
	it("releases its own lock only under the guard", async () => {
		const home = scratch();
		const other = new DatabaseSync(join(home, "auth.guard"));
		cleanup.push(() => other.close());
		const done = authLock(home, async () => { other.exec("BEGIN IMMEDIATE"); });
		await new Promise(resolve => setTimeout(resolve, 100));
		// The callback has finished; its release waits for the guard.
		expect(existsSync(join(home, "auth.lock"))).toBe(true);
		other.exec("ROLLBACK");
		await done;
		expect(existsSync(join(home, "auth.lock"))).toBe(false);
	});
	it("lets one waiter at a time in when many take over from the same exited holder", async () => {
		const home = scratch();
		mkdirSync(join(home, "auth.lock"));
		writeFileSync(join(home, "auth.lock", "pid"), String(2 ** 22 + 7));
		let inside = 0, most = 0, done = 0;
		await Promise.all(Array.from({ length: 12 }, () => authLock(home, async () => {
			most = Math.max(most, ++inside);
			await new Promise(resolve => setTimeout(resolve, 2));
			inside--; done++;
		}, 5_000)));
		expect(most).toBe(1);
		expect(done).toBe(12);
	});
	it("refuses a regular file at auth.lock as a fault and leaves it", async () => {
		const home = scratch();
		writeFileSync(join(home, "auth.lock"), "not a lock");
		await expect(authLock(home, async () => "taken", 2_000)).rejects.toBeInstanceOf(AuthLockFaultError);
		await expect(authLock(home, async () => "taken", 2_000)).rejects.not.toBeInstanceOf(AuthBusyError);
	});
});

describe("releasing the auth lock", () => {
	it("does not report success when the guard stays busy, and leaves the lock to the next waiter once it frees", async () => {
		const home = scratch();
		const other = new DatabaseSync(join(home, "auth.guard"));
		cleanup.push(() => other.close());
		let ran = false;
		// A live process holds the guard past the release wait.
		const refused = authLock(home, async () => { ran = true; other.exec("BEGIN IMMEDIATE"); });
		await expect(refused).rejects.toBeInstanceOf(AuthLockReleaseError);
		await expect(refused).rejects.toMatchObject({ marked: true });
		expect(ran).toBe(true);
		expect(existsSync(join(home, "auth.lock"))).toBe(true);
		other.exec("ROLLBACK");
		// The guard is free again: the leftover lock does not keep the next call busy.
		const began = Date.now();
		expect(await authLock(home, async () => "taken", 1_000)).toBe("taken");
		expect(Date.now() - began).toBeLessThan(500);
		expect(existsSync(join(home, "auth.lock"))).toBe(false);
	}, 10_000);
	it("does not take over a live holder's lock on a released marker that names another owner", async () => {
		const home = scratch();
		const lock = join(home, "auth.lock");
		mkdirSync(lock);
		writeFileSync(join(lock, "pid"), String(process.pid));
		writeFileSync(join(lock, "owner"), "theirs");
		writeFileSync(join(lock, "released"), "mine");
		await expect(authLock(home, async () => "taken", 200)).rejects.toBeInstanceOf(AuthBusyError);
		expect(readFileSync(join(lock, "owner"), "utf8")).toBe("theirs");
	});
	it.skipIf(process.getuid?.() === 0)("reports a file at auth.lock, not the guard, where the guard cannot be created", async () => {
		for (const make of [(path: string) => writeFileSync(path, ""), (path: string) => symlinkSync(join(dirname(path), "missing"), path)]) {
			const home = scratch();
			make(join(home, "auth.lock"));
			chmodSync(home, 0o500);
			cleanup.push(() => chmodSync(home, 0o700));
			const refused = authLock(home, async () => "taken", 200);
			await expect(refused).rejects.toBeInstanceOf(AuthLockFaultError);
			await expect(refused).rejects.toThrow(`(${join(home, "auth.lock")})`);
			expect(existsSync(join(home, "auth.guard"))).toBe(false);
		}
	});
});

describe("a release that cannot be completed", () => {
	const hex = (c: string) => c.repeat(32);
	it("takes over at once a lock whose holder marked it released, even when an evicted holder marked it too", async () => {
		const home = scratch();
		const lock = join(home, "auth.lock");
		mkdirSync(lock);
		writeFileSync(join(lock, "pid"), String(process.pid));
		writeFileSync(join(lock, "owner"), hex("b"));
		// The replacement's own marker, then a late marker from the holder it replaced.
		writeFileSync(join(lock, `released.${hex("b")}`), "");
		writeFileSync(join(lock, `released.${hex("a")}`), "");
		expect(await authLock(home, async () => "taken", 200)).toBe("taken");
	});
	it("does not take over a live lock marked only by another owner", async () => {
		const home = scratch();
		const lock = join(home, "auth.lock");
		mkdirSync(lock);
		writeFileSync(join(lock, "pid"), String(process.pid));
		writeFileSync(join(lock, "owner"), hex("b"));
		writeFileSync(join(lock, `released.${hex("a")}`), "");
		await expect(authLock(home, async () => "taken", 200)).rejects.toBeInstanceOf(AuthBusyError);
		expect(existsSync(lock)).toBe(true);
	});
	it("does not report success, nor promise a takeover, when the guard cannot be opened", async () => {
		const home = scratch();
		const refused = authLock(home, async () => { mkdirSync(join(home, "auth.guard")); return "done"; });
		await expect(refused).rejects.toBeInstanceOf(AuthLockReleaseError);
		// The next attempt needs the guard too: no immediate takeover is promised.
		await expect(refused).rejects.toMatchObject({ marked: false, reason: "guard", result: "done" });
		await expect(refused).rejects.not.toThrow("at once");
		// The marker is still left, so the lock is taken over at once once the guard is fixed.
		expect(existsSync(join(home, "auth.lock"))).toBe(true);
		rmSync(join(home, "auth.guard"), { recursive: true });
		const began = Date.now();
		expect(await authLock(home, async () => "taken", 1_000)).toBe("taken");
		expect(Date.now() - began).toBeLessThan(500);
	});
	it.skipIf(process.getuid?.() === 0)("does not report success when the owner cannot be read", async () => {
		const home = scratch();
		const owner = join(home, "auth.lock", "owner");
		cleanup.push(() => { if (existsSync(owner)) chmodSync(owner, 0o600); });
		const refused = authLock(home, async () => { chmodSync(owner, 0o000); });
		await expect(refused).rejects.toBeInstanceOf(AuthLockReleaseError);
		// A marker was written, but the next waiter cannot read the owner it names.
		await expect(refused).rejects.toMatchObject({ marked: false, reason: "check" });
		await expect(refused).rejects.not.toThrow("at once");
		expect(existsSync(join(home, "auth.lock"))).toBe(true);
	});
	it("treats its own lock with a missing owner file as its own: not released, but marked so the next waiter takes it at once", async () => {
		const home = scratch();
		const refused = authLock(home, async () => { rmSync(join(home, "auth.lock", "owner")); return "done"; });
		await expect(refused).rejects.toBeInstanceOf(AuthLockReleaseError);
		await expect(refused).rejects.toMatchObject({ marked: true, reason: "check", result: "done" });
		expect(existsSync(join(home, "auth.lock"))).toBe(true);
		const began = Date.now();
		expect(await authLock(home, async () => "taken", 1_000)).toBe("taken");
		expect(Date.now() - began).toBeLessThan(500);
	});
	it.skipIf(process.getuid?.() === 0)("does not promise a takeover when its lock cannot be moved aside, and says the next attempt fails the same way", async () => {
		const home = scratch();
		writeFileSync(join(home, "auth.guard"), "");
		cleanup.push(() => chmodSync(home, 0o700));
		// The data directory turns read-only under the holder: the lock cannot be renamed.
		const refused = authLock(home, async () => { chmodSync(home, 0o500); return "done"; });
		await expect(refused).rejects.toBeInstanceOf(AuthLockReleaseError);
		await expect(refused).rejects.toMatchObject({ marked: false, reason: "fault", result: "done" });
		await expect(refused).rejects.not.toThrow("at once");
		await expect(refused).rejects.toThrow("fails the same way");
		// The next waiter meets the same rename, at once.
		const began = Date.now();
		await expect(authLock(home, async () => "taken", 1_000)).rejects.toBeInstanceOf(AuthLockFaultError);
		expect(Date.now() - began).toBeLessThan(500);
	});
	it.skipIf(process.getuid?.() === 0)("does not promise a takeover for a missing owner file when the next waiter cannot rename the lock", async () => {
		const home = scratch();
		writeFileSync(join(home, "auth.guard"), "");
		cleanup.push(() => chmodSync(home, 0o700));
		const refused = authLock(home, async () => { rmSync(join(home, "auth.lock", "owner")); chmodSync(home, 0o500); return "done"; });
		await expect(refused).rejects.toMatchObject({ marked: false, reason: "check", result: "done" });
		await expect(refused).rejects.not.toThrow("at once");
		await expect(refused).rejects.toThrow("which the data directory does not allow");
		// The marker is there, so the next waiter tries the rename immediately, and faults.
		await expect(authLock(home, async () => "taken", 1_000)).rejects.toBeInstanceOf(AuthLockFaultError);
	});
	it.skipIf(process.getuid?.() === 0)("says a fault without a marker keeps the lock busy until it is stale, not that the next attempt fails immediately", async () => {
		const home = scratch();
		writeFileSync(join(home, "auth.guard"), "");
		const lock = join(home, "auth.lock");
		cleanup.push(() => { chmodSync(home, 0o700); if (existsSync(lock)) chmodSync(lock, 0o700); });
		// Neither the data directory nor the lock directory can be written: no rename, no marker.
		const refused = authLock(home, async () => { chmodSync(lock, 0o500); chmodSync(home, 0o500); return "done"; });
		await expect(refused).rejects.toMatchObject({ marked: false, reason: "fault", result: "done" });
		await expect(refused).rejects.toThrow("could not be marked released");
		await expect(refused).rejects.toThrow("until this process exits or the lock is 30 s old");
		await expect(refused).rejects.not.toThrow("immediately");
		expect(readdirSync(lock).some(name => name.startsWith("released."))).toBe(false);
		// The holder is alive and unmarked: the next waiter waits as for a held lock.
		await expect(authLock(home, async () => "taken", 200)).rejects.toBeInstanceOf(AuthBusyError);
	});
	it.skipIf(process.getuid?.() === 0)("says the next attempt fails immediately only when the marker exists", async () => {
		const home = scratch();
		writeFileSync(join(home, "auth.guard"), "");
		cleanup.push(() => chmodSync(home, 0o700));
		const refused = authLock(home, async () => { chmodSync(home, 0o500); return "done"; });
		await expect(refused).rejects.toThrow("fails the same way immediately");
		const lock = join(home, "auth.lock");
		expect(readdirSync(lock).some(name => name.startsWith("released."))).toBe(true);
	});
	it("reports a file or a symlink found at auth.lock on release as a fault, not as released", async () => {
		for (const make of [(path: string) => writeFileSync(path, ""), (path: string) => { mkdirSync(`${path}.elsewhere`); symlinkSync(`${path}.elsewhere`, path); }]) {
			const home = scratch();
			const lock = join(home, "auth.lock");
			const refused = authLock(home, async () => { rmSync(lock, { recursive: true }); make(lock); return "done"; });
			await expect(refused).rejects.toBeInstanceOf(AuthLockReleaseError);
			await expect(refused).rejects.toMatchObject({ marked: false, reason: "fault", result: "done" });
			await expect(refused).rejects.not.toThrow("at once");
			// Nothing was written through a symlink, and the next caller faults on it.
			if (existsSync(`${lock}.elsewhere`)) expect(readdirSync(`${lock}.elsewhere`)).toEqual([]);
			await expect(authLock(home, async () => "taken", 200)).rejects.toBeInstanceOf(AuthLockFaultError);
		}
	});
	it("does not call a lock marked when the marker path is taken by something the next waiter cannot use", async () => {
		const home = scratch();
		const other = new DatabaseSync(join(home, "auth.guard"));
		cleanup.push(() => other.close());
		const refused = authLock(home, async () => {
			const lock = join(home, "auth.lock");
			mkdirSync(join(lock, `released.${readFileSync(join(lock, "owner"), "utf8")}`));
			other.exec("BEGIN IMMEDIATE");
		});
		await expect(refused).rejects.toMatchObject({ marked: false, reason: "busy" });
		other.exec("ROLLBACK");
	}, 10_000);
	it("says the marker name is taken by something that is not a regular file, not that the owner is missing", async () => {
		const home = scratch();
		const other = new DatabaseSync(join(home, "auth.guard"));
		cleanup.push(() => other.close());
		let taken = "";
		const refused = authLock(home, async () => {
			const lock = join(home, "auth.lock");
			taken = join(lock, `released.${readFileSync(join(lock, "owner"), "utf8")}`);
			mkdirSync(taken);
			other.exec("BEGIN IMMEDIATE");
		});
		await expect(refused).rejects.toMatchObject({ marked: false, reason: "busy" });
		await expect(refused).rejects.toThrow(`${taken}, is taken by something that is not a regular file`);
		await expect(refused).rejects.toThrow("until this process exits or the lock is 30 s old");
		await expect(refused).rejects.not.toThrow("no longer names this holder");
		await expect(refused).rejects.not.toThrow("at once");
		other.exec("ROLLBACK");
	}, 10_000);
	it("memory_status passes on the request that was saved, and does not call the directory broken", async () => {
		const home = scratch();
		const other = new DatabaseSync(join(home, "auth.guard")); other.exec("BEGIN IMMEDIATE");
		cleanup.push(() => { other.exec("ROLLBACK"); other.close(); });
		const runtime = createRuntime(home); cleanup.push(() => runtime.close());
		const client = await connect(runtime.server);
		const status = body(await client.callTool({ name: "memory_status", arguments: {} }));
		const saved = JSON.parse(readFileSync(join(home, "connection.json"), "utf8"));
		expect(status.request).toEqual({ nonce: saved.nonce, public_key: saved.public_key });
		expect(status.request_error).toBeUndefined();
		expect(status.request_note).toContain("prepared and saved");
		expect(status.request_note).toContain("next attempt");
		expect(status.request_note).not.toContain("Retrying will not help");
		expect(status.login).not.toContain("only once memory_status returns a request");
	}, 10_000);
	it("the session hook passes on the request that was saved", async () => {
		const home = scratch();
		const other = new DatabaseSync(join(home, "auth.guard")); other.exec("BEGIN IMMEDIATE");
		cleanup.push(() => { other.exec("ROLLBACK"); other.close(); });
		const hook = await connectionHook({ hook_event_name: "SessionStart" }, home);
		const context = String((hook.hookSpecificOutput as { additionalContext: string }).additionalContext);
		const saved = JSON.parse(readFileSync(join(home, "connection.json"), "utf8"));
		expect(context).toContain(`Request: ${JSON.stringify({ nonce: saved.nonce, public_key: saved.public_key })}`);
		// Why the next complete_connection may meet the lock, true for this case.
		expect(context).toContain("another process held its guard busy");
		expect(context).toContain("takes it over at once");
	}, 10_000);
	it("the session hook passes on the request with a note that promises no takeover when the guard cannot be opened", async () => {
		const home = scratch();
		// Taking a free lock does not touch the guard; releasing it does, and cannot open it.
		mkdirSync(join(home, "auth.guard"));
		const hook = await connectionHook({ hook_event_name: "SessionStart" }, home);
		const context = String((hook.hookSpecificOutput as { additionalContext: string }).additionalContext);
		expect(context).toContain("Request:");
		expect(context).toContain("could not be opened");
		expect(context).not.toContain("at once");
		expect(context).not.toContain("not at fault");
	}, 10_000);
});

describe("putting .loom.yml back after a failed write", () => {
	it("restores a regular file's bytes and permissions", () => {
		const home = scratch(); const file = join(home, ".loom.yml");
		writeFileSync(file, "# mine\ngraph: a\n"); chmodSync(file, 0o640);
		const snapshot = projectFileSnapshot(file);
		snapshot.written(writeProjectGraph(file, "b"));
		snapshot.undo();
		expect(readFileSync(file, "utf8")).toBe("# mine\ngraph: a\n");
		expect(statSync(file).mode & 0o777).toBe(0o640);
		expect(readdirSync(home)).toEqual([".loom.yml"]);
	});
	it("leaves an edit made in place to the written file alone: rewritten, or its permissions changed", () => {
		for (const edit of [(file: string) => writeFileSync(file, "graph: edited\n"), (file: string) => chmodSync(file, 0o600)]) {
			const home = scratch(); const file = join(home, ".loom.yml");
			writeFileSync(file, "# mine\ngraph: a\n"); chmodSync(file, 0o640);
			const snapshot = projectFileSnapshot(file);
			snapshot.written(writeProjectGraph(file, "b"));
			const ino = statSync(file).ino;
			edit(file);
			const expected = { bytes: readFileSync(file, "utf8"), mode: statSync(file).mode & 0o777 };
			snapshot.undo();
			expect(statSync(file).ino).toBe(ino);
			expect({ bytes: readFileSync(file, "utf8"), mode: statSync(file).mode & 0o777 }).toEqual(expected);
			expect(readdirSync(home)).toEqual([".loom.yml"]);
		}
	});
	it("does not take a replacement made right after the write for the write", () => {
		const home = scratch(); const file = join(home, ".loom.yml");
		const snapshot = projectFileSnapshot(file);
		const write = writeProjectGraph(file, "b");
		// Another editor atomically replaces it, with the same text, before written() runs.
		writeFileSync(`${file}.new`, readFileSync(file)); renameSync(`${file}.new`, file);
		snapshot.written(write);
		snapshot.undo();
		expect(resolveProject(home).graph).toBe("b");
	});
	it("restores a symlink the write replaced", () => {
		const home = scratch(); const file = join(home, ".loom.yml");
		writeFileSync(join(home, "shared.yml"), "graph: a\n"); symlinkSync("shared.yml", file);
		const snapshot = projectFileSnapshot(file);
		snapshot.written(writeProjectGraph(file, "b"));
		expect(lstatSync(file).isSymbolicLink()).toBe(false);
		snapshot.undo();
		expect(readlinkSync(file)).toBe("shared.yml");
		expect(readFileSync(join(home, "shared.yml"), "utf8")).toBe("graph: a\n");
	});
	it("removes a file the write created, and leaves one changed since alone", () => {
		const home = scratch(); const file = join(home, ".loom.yml");
		const created = projectFileSnapshot(file);
		created.written(writeProjectGraph(file, "b"));
		created.undo();
		expect(existsSync(file)).toBe(false);
		const later = projectFileSnapshot(file);
		later.written(writeProjectGraph(file, "b"));
		writeFileSync(`${file}.new`, "graph: edited\n"); renameSync(`${file}.new`, file);
		later.undo();
		expect(readFileSync(file, "utf8")).toBe("graph: edited\n");
	});
	it("undoes nothing when the write did not land", () => {
		const home = scratch(); const file = join(home, ".loom.yml");
		writeFileSync(file, "graph: a\n");
		const snapshot = projectFileSnapshot(file);
		snapshot.undo();
		expect(readFileSync(file, "utf8")).toBe("graph: a\n");
	});
});

describe("the session hook when the connect_collector request cannot be prepared", () => {
	it("names no request when there is no link and none was prepared", async () => {
		const home = scratch();
		mkdirSync(join(home, "connection.json"));
		const hook = await connectionHook({ hook_event_name: "SessionStart" }, home);
		const context = String((hook.hookSpecificOutput as { additionalContext: string }).additionalContext);
		expect(context).not.toContain("with memory_status's request");
		expect(context).not.toContain("the request memory_status returns");
		expect(context).not.toContain("Request:");
		expect(context).toContain("only once memory_status returns a request");
	});
	it("still passes a request that was prepared", async () => {
		const home = scratch();
		const hook = await connectionHook({ hook_event_name: "SessionStart" }, home);
		const context = String((hook.hookSpecificOutput as { additionalContext: string }).additionalContext);
		expect(context).toContain("Request:");
		expect(context).not.toContain("only once memory_status returns a request");
	});
});

describe("graph tools against the tool deadline", () => {
	const LISTED = [{ id: "u1", kind: "personal", slug: null }, { id: "t1", kind: "shared", slug: "neuradex" }];
	// A server that answers after 600 ms and ignores the abort: only the deadline can end the call.
	const slow = (async () => {
		await new Promise(resolve => setTimeout(resolve, 600));
		return Response.json({ result: { content: [{ type: "text", text: JSON.stringify({ graphs: LISTED }) }] } });
	}) as typeof fetch;
	it.each([
		["list_graphs", {}, "Retry shortly"],
		["list_graph_organizations", {}, "Retry shortly"],
		["create_graph", { organization_id: "db753701-85ee-4a28-8579-15b6d3c67254", slug: "x", name: "X" }, "check list_graphs before retrying"],
	])("%s answers within its deadline", async (name, args, tail) => {
		const home = scratch(); await saveConfig({ token: "fixture", url: "http://127.0.0.1:9" }, home);
		const runtime = createRuntime(home, slow, { toolDeadlineMs: 200 }); cleanup.push(() => runtime.close());
		const client = await connect(runtime.server);
		const began = Date.now();
		const result = await client.callTool({ name, arguments: args });
		expect(Date.now() - began).toBeLessThan(500);
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("within 0.2 s");
		expect(JSON.stringify(result.content)).toContain(tail);
	});
	it("switch_graph answers within its deadline and does not switch afterwards", async () => {
		const home = scratch(); await saveConfig({ token: "fixture", url: "http://127.0.0.1:9" }, home);
		writeFileSync(join(home, ".loom.yml"), "# settings\n");
		const runtime = createRuntime(home, slow, { toolDeadlineMs: 200 }); cleanup.push(() => runtime.close());
		const client = await connect(runtime.server);
		const result = await client.callTool({ name: "switch_graph", arguments: { session_id: "s", cwd: home, graph: "neuradex" } });
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("within 0.2 s");
		await new Promise(resolve => setTimeout(resolve, 700));
		expect(resolveProject(home).graph).not.toBe("neuradex");
	});
	it("switch_graph that reached the capture lock before the deadline does not switch once let in after it", async () => {
		const home = scratch(); await saveConfig({ token: "fixture", url: "http://127.0.0.1:9" }, home);
		writeFileSync(join(home, ".loom.yml"), "# settings\n");
		const fast = (async () => Response.json({ result: { content: [{ type: "text", text: JSON.stringify({ graphs: LISTED }) }] } })) as typeof fetch;
		const runtime = createRuntime(home, fast, { toolDeadlineMs: 250 }); cleanup.push(() => runtime.close());
		// A live holder: this process.
		const lock = join(home, "capture.lock");
		mkdirSync(lock); writeFileSync(join(lock, "pid"), String(process.pid));
		const client = await connect(runtime.server);
		const began = Date.now();
		const result = await client.callTool({ name: "switch_graph", arguments: { session_id: "s", cwd: home, graph: "neuradex" } });
		expect(Date.now() - began).toBeLessThan(500);
		expect(JSON.stringify(result.content)).toContain("within 0.25 s");
		rmSync(lock, { recursive: true, force: true });
		await new Promise(resolve => setTimeout(resolve, 400));
		expect(resolveProject(home).graph).not.toBe("neuradex");
		const base = await runtime.routing.base();
		expect(base.db.prepare("SELECT graph FROM project_sessions WHERE session='s'").get()).toBeUndefined();
		expect(base.db.prepare("SELECT session FROM graph_switches").all()).toEqual([]);
	});
	/** A session with no binding yet, whose call passes the first `admitted` deadline checks. */
	async function unbound() {
		const home = scratch(); await saveConfig({ token: "fixture", url: "http://127.0.0.1:9" }, home);
		writeFileSync(join(home, ".loom.yml"), "# settings\n");
		const runtime = createRuntime(home); cleanup.push(() => runtime.close());
		const base = await runtime.routing.base();
		const untouched = () => {
			expect(base.db.prepare("SELECT graph FROM project_sessions WHERE session='s'").get()).toBeUndefined();
			expect(base.db.prepare("SELECT session FROM graph_switches").all()).toEqual([]);
			expect(resolveProject(home).graph).not.toBe("neuradex");
		};
		return { home, runtime, untouched };
	}
	const after = (admitted: number) => { let calls = 0; return () => { if (++calls > admitted) throw new Error("deadline passed"); }; };
	it.each([[1, "while setting up"], [2, "before journaling"]])("a switch admitted in time leaves no binding when the deadline passes after %i check(s), %s", async admitted => {
		const { home, runtime, untouched } = await unbound();
		await expect(runtime.routing.switchGraph({ session: "s", cwd: home }, "neuradex", after(admitted))).rejects.toThrow("deadline passed");
		untouched();
	});
	it("a switch to the graph a new session already has leaves no binding when the deadline passes", async () => {
		const { home, runtime, untouched } = await unbound();
		await expect(runtime.routing.switchGraph({ session: "s", cwd: home }, null, after(2))).rejects.toThrow("deadline passed");
		untouched();
		expect(readFileSync(join(home, ".loom.yml"), "utf8")).toBe("# settings\n");
	});
	it("a switch that waits on another SQLite writer past the deadline does not journal", async () => {
		const { home, runtime, untouched } = await unbound();
		const accounts = join(home, "accounts");
		const db = join(accounts, readdirSync(accounts)[0]!, "capture.sqlite");
		// Another process holds the routing ledger's write lock for 400 ms.
		const holder = spawn(process.execPath, ["--no-warnings", "-e",
			"const d=new (require('node:sqlite').DatabaseSync)(process.argv[1]);d.exec('PRAGMA busy_timeout=3000;BEGIN IMMEDIATE');console.log('held');setTimeout(()=>d.exec('ROLLBACK'),400)", db]);
		cleanup.push(() => holder.kill());
		await new Promise(resolve => holder.stdout.once("data", resolve));
		const deadline = Date.now() + 150;
		await expect(runtime.routing.switchGraph({ session: "s", cwd: home }, "neuradex", () => { if (Date.now() >= deadline) throw new Error("deadline passed"); }))
			.rejects.toThrow("deadline passed");
		untouched();
	});
	it("switch_graph answers by its deadline while another process holds SQLite's write lock past it", async () => {
		const { home, runtime, untouched } = await unbound();
		const fast = (async () => Response.json({ result: { content: [{ type: "text", text: JSON.stringify({ graphs: LISTED }) }] } })) as typeof fetch;
		const tool = createRuntime(home, fast, { toolDeadlineMs: 300 }); cleanup.push(() => tool.close());
		const accounts = join(home, "accounts");
		const db = join(accounts, readdirSync(accounts)[0]!, "capture.sqlite");
		const holder = spawn(process.execPath, ["--no-warnings", "-e",
			"const d=new (require('node:sqlite').DatabaseSync)(process.argv[1]);d.exec('PRAGMA busy_timeout=3000;BEGIN IMMEDIATE');console.log('held');setTimeout(()=>d.exec('ROLLBACK'),2500)", db]);
		cleanup.push(() => holder.kill());
		await new Promise(resolve => holder.stdout.once("data", resolve));
		const client = await connect(tool.server);
		const began = Date.now();
		const result = await client.callTool({ name: "switch_graph", arguments: { session_id: "s", cwd: home, graph: "neuradex" } });
		expect(Date.now() - began).toBeLessThan(1_000);
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("within 0.3 s");
		await new Promise(resolve => holder.once("exit", resolve));
		await new Promise(resolve => setTimeout(resolve, 50));
		untouched();
		void runtime;
	}, 10_000);
	/** Another process's select() binds the session (graph `graph`) after switch_graph read it as missing. */
	function bindsMeanwhile(home: string, graph: string | null, cwd = home) {
		let calls = 0;
		return () => {
			if (++calls !== 2) return;
			const accounts = join(home, "accounts");
			const other = new DatabaseSync(join(accounts, readdirSync(accounts)[0]!, "capture.sqlite"));
			try { other.prepare("INSERT INTO project_sessions(session,cwd,file,graph) VALUES ('s',?,?,?)").run(cwd, join(home, ".loom.yml"), graph); }
			finally { other.close(); }
		};
	}
	it("a switch to the graph a new session has stops, changing no file, when another process bound it elsewhere meanwhile", async () => {
		const { home, runtime } = await unbound();
		await expect(runtime.routing.switchGraph({ session: "s", cwd: home }, null, bindsMeanwhile(home, "neuradex"))).rejects.toThrow("Nothing was changed");
		expect(readFileSync(join(home, ".loom.yml"), "utf8")).toBe("# settings\n");
		const base = await runtime.routing.base();
		expect(base.db.prepare("SELECT graph FROM project_sessions WHERE session='s'").get()).toEqual({ graph: "neuradex" });
	});
	it("a switch to the graph a new session has completes when another process bound it the same way meanwhile", async () => {
		const { home, runtime } = await unbound();
		expect(await runtime.routing.switchGraph({ session: "s", cwd: home }, null, bindsMeanwhile(home, null))).toMatchObject({ switched: false });
		expect(resolveProject(home).graph).toBeNull();
	});
	it("a journaled switch stops, journaling nothing, when another process bound the session elsewhere meanwhile", async () => {
		const { home, runtime } = await unbound();
		await expect(runtime.routing.switchGraph({ session: "s", cwd: home }, "neuradex", bindsMeanwhile(home, "other"))).rejects.toThrow("Nothing was changed");
		const base = await runtime.routing.base();
		expect(base.db.prepare("SELECT session FROM graph_switches").all()).toEqual([]);
		expect(base.db.prepare("SELECT graph FROM project_sessions WHERE session='s'").get()).toEqual({ graph: "other" });
		expect(readFileSync(join(home, ".loom.yml"), "utf8")).toBe("# settings\n");
	});
	it("a journaled switch completes when another process bound the session the same way meanwhile", async () => {
		const { home, runtime } = await unbound();
		expect(await runtime.routing.switchGraph({ session: "s", cwd: home }, "neuradex", bindsMeanwhile(home, null))).toMatchObject({ switched: true });
		const base = await runtime.routing.base();
		expect(base.db.prepare("SELECT graph FROM project_sessions WHERE session='s'").get()).toEqual({ graph: "neuradex" });
		expect(resolveProject(home).graph).toBe("neuradex");
	});
	/** A session captured before project routing: a source with two transcript lines and no binding. */
	async function legacy() {
		const { home, runtime } = await unbound();
		const base = await runtime.routing.base();
		const transcript = join(home, "t.jsonl");
		writeFileSync(transcript, `${JSON.stringify({ type: "user", message: { role: "user", content: "a" } })}\n${JSON.stringify({ type: "user", message: { role: "user", content: "b" } })}\n`);
		const source = base.source("s", transcript);
		const caught = () => ({ offset: (base.db.prepare("SELECT offset FROM sources WHERE id=?").get(source.id) as { offset: number }).offset,
			rows: (base.db.prepare("SELECT count(*) n FROM outbox").get() as { n: number }).n });
		return { home, runtime, base, caught };
	}
	it("a journaled switch of a legacy session commits no catch-up when another process bound the session elsewhere meanwhile", async () => {
		const { home, runtime, base, caught } = await legacy();
		await expect(runtime.routing.switchGraph({ session: "s", cwd: home }, "neuradex", bindsMeanwhile(home, "other"))).rejects.toThrow("Nothing was changed");
		expect(caught()).toEqual({ offset: 0, rows: 0 });
		expect(base.db.prepare("SELECT session FROM graph_switches").all()).toEqual([]);
	});
	it("a journaled switch of a legacy session catches up and switches when the session was bound the same way meanwhile", async () => {
		const { home, runtime, caught } = await legacy();
		expect(await runtime.routing.switchGraph({ session: "s", cwd: home }, "neuradex", bindsMeanwhile(home, null))).toMatchObject({ switched: true });
		expect(caught().rows).toBe(2);
		expect(resolveProject(home).graph).toBe("neuradex");
	});
	it("a switch whose catch-up waits on another SQLite writer stops at the deadline, without SQLite's 3 s wait", async () => {
		const { home, runtime, untouched } = await unbound();
		await runtime.routing.select({ session: "s", cwd: home });
		const base = await runtime.routing.base();
		const transcript = join(home, "t.jsonl");
		writeFileSync(transcript, `${JSON.stringify({ type: "user", message: { role: "user", content: "a" } })}\n`);
		base.source("s", transcript);
		const accounts = join(home, "accounts");
		const db = join(accounts, readdirSync(accounts)[0]!, "capture.sqlite");
		const holder = spawn(process.execPath, ["--no-warnings", "-e",
			"const d=new (require('node:sqlite').DatabaseSync)(process.argv[1]);d.exec('PRAGMA busy_timeout=3000;BEGIN IMMEDIATE');console.log('held');setTimeout(()=>d.exec('ROLLBACK'),2500)", db]);
		cleanup.push(() => holder.kill());
		await new Promise(resolve => holder.stdout.once("data", resolve));
		const deadline = Date.now() + 150;
		const began = Date.now();
		await expect(runtime.routing.switchGraph({ session: "s", cwd: home }, "neuradex", () => { if (Date.now() >= deadline) throw new Error("deadline passed"); }))
			.rejects.toThrow("deadline passed");
		expect(Date.now() - began).toBeLessThan(1_000);
		await new Promise(resolve => holder.once("exit", resolve));
		expect(base.db.prepare("SELECT session FROM graph_switches").all()).toEqual([]);
		expect(resolveProject(home).graph).not.toBe("neuradex");
		void untouched;
	}, 10_000);
	it("a store set up while another process holds its write lock gives up when told to, without SQLite's 3 s wait", async () => {
		const home = scratch();
		const config = validateConfig({ token: "fixture", url: "http://127.0.0.1:9", graph: "fresh" });
		const dir = join(home, "accounts", accountKey(config)); mkdirSync(dir, { recursive: true });
		const holder = spawn(process.execPath, ["--no-warnings", "-e",
			"const d=new (require('node:sqlite').DatabaseSync)(process.argv[1]);d.exec('PRAGMA journal_mode=DELETE;BEGIN EXCLUSIVE');console.log('held');setTimeout(()=>d.exec('ROLLBACK'),2500)", join(dir, "capture.sqlite")]);
		cleanup.push(() => holder.kill());
		await new Promise(resolve => holder.stdout.once("data", resolve));
		const deadline = Date.now() + 150;
		const began = Date.now();
		await expect(Store.opening(home, config, () => { if (Date.now() >= deadline) throw new Error("deadline passed"); })).rejects.toThrow("deadline passed");
		expect(Date.now() - began).toBeLessThan(1_000);
	}, 10_000);
	it("Store.opening reports a schema setup still contended after its wait as WriterBusy", async () => {
		const home = scratch();
		const config = validateConfig({ token: "fixture", url: "http://127.0.0.1:9", graph: "fresh" });
		const dir = join(home, "accounts", accountKey(config)); mkdirSync(dir, { recursive: true });
		const holder = spawn(process.execPath, ["--no-warnings", "-e",
			"const d=new (require('node:sqlite').DatabaseSync)(process.argv[1]);d.exec('PRAGMA journal_mode=DELETE;BEGIN EXCLUSIVE');console.log('held');setTimeout(()=>d.exec('ROLLBACK'),5000)", join(dir, "capture.sqlite")]);
		cleanup.push(() => holder.kill());
		await new Promise(resolve => holder.stdout.once("data", resolve));
		await expect(Store.opening(home, config)).rejects.toBeInstanceOf(WriterBusy);
	}, 15_000);
	it("switch_graph answers by its deadline while the base store's first open is contended", async () => {
		const home = scratch(); await saveConfig({ token: "fixture", url: "http://127.0.0.1:9" }, home);
		writeFileSync(join(home, ".loom.yml"), "# settings\n");
		const fast = (async () => Response.json({ result: { content: [{ type: "text", text: JSON.stringify({ graphs: LISTED }) }] } })) as typeof fetch;
		// A cold runtime: no store is open, so switch_graph's first step sets up the schema.
		const runtime = createRuntime(home, fast, { toolDeadlineMs: 300 }); cleanup.push(() => runtime.close());
		const dir = join(home, "accounts", accountKey(await readConfig(home))); mkdirSync(dir, { recursive: true });
		const holder = spawn(process.execPath, ["--no-warnings", "-e",
			"const d=new (require('node:sqlite').DatabaseSync)(process.argv[1]);d.exec('PRAGMA journal_mode=DELETE;BEGIN EXCLUSIVE');console.log('held');setTimeout(()=>d.exec('ROLLBACK'),2500)", join(dir, "capture.sqlite")]);
		cleanup.push(() => holder.kill());
		await new Promise(resolve => holder.stdout.once("data", resolve));
		const client = await connect(runtime.server);
		const began = Date.now();
		const result = await client.callTool({ name: "switch_graph", arguments: { session_id: "s", cwd: home, graph: "neuradex" } });
		expect(Date.now() - began).toBeLessThan(1_000);
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("within 0.3 s");
		await new Promise(resolve => holder.once("exit", resolve));
		await new Promise(resolve => setTimeout(resolve, 50));
		expect(resolveProject(home).graph).not.toBe("neuradex");
	}, 10_000);
	it("a legacy session's catch-up stopped by the deadline keeps what it read, writes no journal, and a retry continues from there", async () => {
		const { home, runtime, base } = await legacy();
		const transcript = join(home, "t.jsonl");
		// 1,200 lines: three reads of 500.
		writeFileSync(transcript, Array.from({ length: 1_200 }, (_, i) => JSON.stringify({ type: "user", message: { role: "user", content: `m${i}` } })).join("\n") + "\n");
		const offset = () => (base.db.prepare("SELECT offset FROM sources WHERE session='s'").get() as { offset: number }).offset;
		// The deadline passes once the first read has committed: the second read, checked
		// before it starts and again inside its transaction, commits nothing.
		let checks = 0;
		const stop = () => { if (offset() > 0 && ++checks > 2) throw new Error("deadline passed"); };
		await expect(runtime.routing.switchGraph({ session: "s", cwd: home }, "neuradex", stop)).rejects.toThrow("deadline passed");
		const first = offset();
		expect(first).toBeGreaterThan(0);
		expect(first).toBeLessThan(statSync(transcript).size);
		expect(base.db.prepare("SELECT session FROM graph_switches").all()).toEqual([]);
		expect(resolveProject(home).graph).not.toBe("neuradex");
		expect(await runtime.routing.switchGraph({ session: "s", cwd: home }, "neuradex")).toMatchObject({ switched: true });
		expect((base.db.prepare("SELECT count(*) n FROM outbox").get() as { n: number }).n).toBe(1_200);
	});
	it("switch_graph still switches when the capture lock is let go before the deadline", async () => {
		const home = scratch(); await saveConfig({ token: "fixture", url: "http://127.0.0.1:9" }, home);
		writeFileSync(join(home, ".loom.yml"), "# settings\n");
		const fast = (async () => Response.json({ result: { content: [{ type: "text", text: JSON.stringify({ graphs: LISTED }) }] } })) as typeof fetch;
		const runtime = createRuntime(home, fast, { toolDeadlineMs: 2_000 }); cleanup.push(() => runtime.close());
		const lock = join(home, "capture.lock");
		mkdirSync(lock); writeFileSync(join(lock, "pid"), String(process.pid));
		setTimeout(() => rmSync(lock, { recursive: true, force: true }), 200);
		const client = await connect(runtime.server);
		const result = await client.callTool({ name: "switch_graph", arguments: { session_id: "s", cwd: home, graph: "neuradex" } });
		expect(result.isError).toBeFalsy();
		expect(resolveProject(home).graph).toBe("neuradex");
	});
	it("answers with the timeout when sign-in guidance runs past the deadline", async () => {
		const home = scratch();
		// Not signed in, and the login listener's wait is longer than the deadline.
		const launch = () => undefined;
		const runtime = createRuntime(home, fetch, { toolDeadlineMs: 200, launch, loginWaitMs: 2_000 }); cleanup.push(() => runtime.close());
		const client = await connect(runtime.server);
		const began = Date.now();
		const result = await client.callTool({ name: "list_graphs", arguments: {} });
		expect(Date.now() - began).toBeLessThan(1_000);
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("within 0.2 s");
	});
});
