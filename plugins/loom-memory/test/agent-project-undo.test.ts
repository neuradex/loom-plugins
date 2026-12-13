import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Hooks into the fs calls undo makes, to land a concurrent change or a failure exactly
 * where a race or a broken filesystem would. */
const hooks: { rename?: (from: string, to: string) => void; link?: (from: string, to: string) => void } = {};
vi.mock("node:fs", async original => {
	const real = await original<typeof import("node:fs")>();
	return { ...real,
		renameSync: (from: string, to: string) => { hooks.rename?.(from, to); return real.renameSync(from, to); },
		linkSync: (from: string, to: string) => { hooks.link?.(from, to); return real.linkSync(from, to); },
	};
});
const { projectFileSnapshot, writeProjectGraph } = await import("../src/agent/project.js");
const { Store } = await import("../src/agent/store.js");
const { validateConfig } = await import("../src/agent/config.js");
const { collectWaiting } = await import("../src/agent/collector.js");

const cleanup: Array<() => void> = [];
afterEach(() => { delete hooks.rename; delete hooks.link; for (const fn of cleanup.splice(0).reverse()) fn(); });
function scratch() {
	const home = fs.mkdtempSync(join(tmpdir(), "loom-undo-"));
	cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }));
	return home;
}
const fail = (code: string) => Object.assign(new Error(code), { code });

describe("undoing a .loom.yml write against a concurrent change or a failing filesystem", () => {
	it("never moves a directory that replaced the write between the check and the move", () => {
		const home = scratch(); const file = join(home, ".loom.yml");
		fs.writeFileSync(file, "graph: a\n");
		const snapshot = projectFileSnapshot(file);
		snapshot.written(writeProjectGraph(file, "b"));
		hooks.rename = (from) => {
			if (from !== file) return;
			delete hooks.rename;
			fs.rmSync(file); fs.mkdirSync(file); fs.writeFileSync(join(file, "theirs"), "x");
		};
		snapshot.undo();
		expect(fs.lstatSync(file).isDirectory()).toBe(true);
		expect(fs.readFileSync(join(file, "theirs"), "utf8")).toBe("x");
		expect(fs.readdirSync(home)).toEqual([".loom.yml"]);
	});
	it("keeps the previous file on disk, and the write, when neither can be linked back", () => {
		const home = scratch(); const file = join(home, ".loom.yml");
		fs.writeFileSync(file, "# mine\ngraph: a\n");
		const snapshot = projectFileSnapshot(file);
		snapshot.written(writeProjectGraph(file, "b"));
		hooks.link = () => { throw fail("EIO"); };
		hooks.rename = (from) => { if (from.endsWith(".undo")) throw fail("EIO"); };
		expect(() => snapshot.undo()).toThrow("could not be put back");
		const left = fs.readdirSync(home);
		const previous = left.find(name => name.endsWith(".previous"));
		const aside = left.find(name => name.endsWith(".undo"));
		expect(previous && fs.readFileSync(join(home, previous), "utf8")).toBe("# mine\ngraph: a\n");
		expect(aside && fs.readFileSync(join(home, aside), "utf8")).toBe("# mine\ngraph: b\n");
	});
	it("puts the write back, rather than nothing, when only the previous file cannot be linked", () => {
		const home = scratch(); const file = join(home, ".loom.yml");
		fs.writeFileSync(file, "graph: a\n");
		const snapshot = projectFileSnapshot(file);
		snapshot.written(writeProjectGraph(file, "b"));
		hooks.link = (from) => { if (from.endsWith(".previous")) throw fail("EIO"); };
		expect(() => snapshot.undo()).toThrow("EIO");
		expect(fs.readFileSync(file, "utf8")).toBe("graph: b\n");
		expect(fs.readdirSync(home)).toEqual([".loom.yml"]);
	});
});

describe("a catch-up read that fails after the deadline", () => {
	it("records no source error and surfaces the deadline", async () => {
		const dir = scratch();
		const store = new Store(dir, validateConfig({ token: "t", url: "http://127.0.0.1:9" })); cleanup.push(() => store.close());
		// A directory where the transcript should be: the read throws.
		const path = join(dir, "t.jsonl"); fs.mkdirSync(path);
		const source = store.source("s", path);
		let calls = 0;
		const late = new Error("deadline passed");
		// The clock is fine before the read, and past the deadline once the read has thrown.
		await expect(collectWaiting(store, source.id, () => { if (calls++ >= 1) throw late; })).rejects.toBe(late);
		const row = store.db.prepare("SELECT error FROM sources WHERE id=?").get(source.id) as { error: string | null };
		expect(row.error).toBeNull();
		// Within the deadline, the same failure is recorded.
		await expect(collectWaiting(store, source.id, () => {})).rejects.toThrow();
		expect((store.db.prepare("SELECT error FROM sources WHERE id=?").get(source.id) as { error: string | null }).error).toBeTruthy();
	});
});
