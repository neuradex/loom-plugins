import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Hooks into the fs calls undo makes, to land a concurrent change or a failure exactly
 * where a race or a broken filesystem would. */
const hooks: {
	rename?: (from: string, to: string) => void; link?: (from: string, to: string) => void;
	symlink?: (target: string, path: string) => void; open?: (path: string, flags: unknown) => void; write?: (path: unknown) => void;
} = {};
vi.mock("node:fs", async original => {
	const real = await original<typeof import("node:fs")>();
	return { ...real,
		renameSync: (from: string, to: string) => { hooks.rename?.(from, to); return real.renameSync(from, to); },
		linkSync: (from: string, to: string) => { hooks.link?.(from, to); return real.linkSync(from, to); },
		symlinkSync: (target: string, path: string) => { hooks.symlink?.(target, path); return real.symlinkSync(target, path); },
		openSync: (path: string, flags: never, mode: never) => { hooks.open?.(path, flags); return real.openSync(path, flags, mode); },
		writeFileSync: (path: never, data: never, options: never) => { hooks.write?.(path); return real.writeFileSync(path, data, options); },
	};
});
const { projectFileSnapshot, writeProjectGraph } = await import("../src/agent/project.js");
const { Store } = await import("../src/agent/store.js");
const { validateConfig } = await import("../src/agent/config.js");
const { collectWaiting } = await import("../src/agent/collector.js");

const cleanup: Array<() => void> = [];
afterEach(() => { for (const key of Object.keys(hooks)) delete hooks[key as keyof typeof hooks]; for (const fn of cleanup.splice(0).reverse()) fn(); });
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
	/** A switch from `before` to graph b, ready to be undone. */
	function switched(before = "# mine\ngraph: a\n") {
		const home = scratch(); const file = join(home, ".loom.yml");
		fs.writeFileSync(file, before);
		const snapshot = projectFileSnapshot(file);
		snapshot.written(writeProjectGraph(file, "b"));
		const left = () => fs.readdirSync(home).sort();
		const named = (suffix: string) => { const name = left().find(entry => entry.endsWith(suffix)); return name && join(home, name); };
		return { home, file, snapshot, left, named };
	}
	it("keeps the previous file on disk, and the write, when neither can be put back, and names both", () => {
		const { file, snapshot, named } = switched();
		hooks.link = () => { throw fail("EIO"); };
		hooks.open = (path) => { if (path === file) throw fail("EIO"); };
		let error: unknown;
		try { snapshot.undo(); } catch (thrown) { error = thrown; }
		expect(String(error)).toContain("could not be put back");
		const previous = named(".previous"); const aside = named(".undo");
		expect(previous && fs.readFileSync(previous, "utf8")).toBe("# mine\ngraph: a\n");
		expect(aside && fs.readFileSync(aside, "utf8")).toBe("# mine\ngraph: b\n");
		expect(String(error)).toContain(previous); expect(String(error)).toContain(aside);
	});
	it("puts the write back, rather than nothing, when only the previous file cannot be put back, and keeps the previous file", () => {
		const { file, snapshot, left, named } = switched("graph: a\n");
		hooks.link = (from) => { if (from.endsWith(".previous")) throw fail("EIO"); };
		hooks.open = (path) => { if (path === file) { delete hooks.open; throw fail("EIO"); } };
		expect(() => snapshot.undo()).toThrow("EIO");
		expect(fs.readFileSync(file, "utf8")).toBe("graph: b\n");
		expect(left()).toHaveLength(2);
		expect(fs.readFileSync(named(".previous")!, "utf8")).toBe("graph: a\n");
	});
	it("does not call a newcomer at the path a restore: keeps it, and keeps and names both files", () => {
		const { file, snapshot, left, named } = switched();
		hooks.link = (from) => { if (from.endsWith(".previous")) { delete hooks.link; fs.writeFileSync(file, "newcomer\n"); } };
		expect(() => snapshot.undo()).toThrow(/could not be put back.*\.undo.*\.previous/s);
		expect(fs.readFileSync(file, "utf8")).toBe("newcomer\n");
		expect(left()).toHaveLength(3);
		expect(fs.readFileSync(named(".previous")!, "utf8")).toBe("# mine\ngraph: a\n");
		expect(fs.readFileSync(named(".undo")!, "utf8")).toBe("# mine\ngraph: b\n");
	});
	it("names the original symlink's target when neither it nor the write can be put back", () => {
		const home = scratch(); const file = join(home, ".loom.yml"); const real = join(home, "real.yml");
		fs.writeFileSync(real, "graph: a\n"); fs.symlinkSync(real, file);
		const snapshot = projectFileSnapshot(file);
		snapshot.written(writeProjectGraph(file, "b"));
		hooks.symlink = () => { throw fail("EIO"); };
		hooks.link = () => { throw fail("EIO"); };
		hooks.open = (path) => { if (path === file) throw fail("EIO"); };
		expect(() => snapshot.undo()).toThrow(`pointed to ${real}`);
		expect(fs.readdirSync(home).some(name => name.endsWith(".undo"))).toBe(true);
	});
	it("keeps the previous file, and names the change kept aside, when a change made during the undo cannot be put back", () => {
		for (const failure of ["EIO", "EEXIST"]) {
			const { file, snapshot, left, named } = switched();
			hooks.rename = (from) => { if (from === file) { delete hooks.rename; fs.writeFileSync(file, "# edited\ngraph: c\n"); } };
			hooks.link = (from) => {
				if (!from.endsWith(".undo")) return;
				if (failure === "EEXIST") fs.writeFileSync(file, "newcomer\n"); else throw fail("EIO");
			};
			hooks.open = (path) => { if (path === file) throw fail("EIO"); };
			expect(() => snapshot.undo()).toThrow(/during the undo is kept at .*\.undo.*\.previous/s);
			expect(fs.readFileSync(named(".undo")!, "utf8")).toBe("# edited\ngraph: c\n");
			expect(fs.readFileSync(named(".previous")!, "utf8")).toBe("# mine\ngraph: a\n");
			expect(left()).toHaveLength(failure === "EEXIST" ? 3 : 2);
			for (const key of Object.keys(hooks)) delete hooks[key as keyof typeof hooks];
		}
	});
	it("restores the previous file without hard links, by an exclusive copy", () => {
		const { file, snapshot, left } = switched();
		hooks.link = () => { throw fail("EPERM"); };
		snapshot.undo();
		expect(fs.readFileSync(file, "utf8")).toBe("# mine\ngraph: a\n");
		expect(left()).toEqual([".loom.yml"]);
	});
	it("never overwrites a file or symlink created at the path just before the no-hard-link copy", () => {
		for (const make of [(file: string) => fs.writeFileSync(file, "newcomer\n"), (file: string) => fs.symlinkSync("/nowhere", file)]) {
			const { file, snapshot, left } = switched();
			hooks.link = () => { throw fail("EPERM"); };
			hooks.open = (path) => { if (path === file) { delete hooks.open; make(file); } };
			expect(() => snapshot.undo()).toThrow(/could not be put back.*\.undo.*\.previous/s);
			const info = fs.lstatSync(file);
			if (info.isSymbolicLink()) expect(fs.readlinkSync(file)).toBe("/nowhere"); else expect(fs.readFileSync(file, "utf8")).toBe("newcomer\n");
			expect(left()).toHaveLength(3);
			for (const key of Object.keys(hooks)) delete hooks[key as keyof typeof hooks];
		}
	});
	it("keeps the previous file when the placeholder cannot be created and nothing was moved", () => {
		const { file, snapshot, named } = switched();
		hooks.write = (path) => { if (typeof path === "string" && path.endsWith(".undo")) throw fail("EDQUOT"); };
		expect(() => snapshot.undo()).toThrow(/EDQUOT.*still holds the switch's write.*\.previous/s);
		expect(fs.readFileSync(file, "utf8")).toBe("# mine\ngraph: b\n");
		expect(fs.readFileSync(named(".previous")!, "utf8")).toBe("# mine\ngraph: a\n");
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
	it("does not commit the error when the deadline passes during its UPDATE", async () => {
		const dir = scratch();
		const store = new Store(dir, validateConfig({ token: "t", url: "http://127.0.0.1:9" })); cleanup.push(() => store.close());
		const path = join(dir, "t.jsonl"); fs.mkdirSync(path);
		const source = store.source("s", path);
		let calls = 0;
		const late = new Error("deadline passed");
		// Before the read, after it, and inside the recording transaction before the UPDATE
		// the clock is fine; it is past the deadline once the UPDATE has run.
		await expect(collectWaiting(store, source.id, () => { if (calls++ >= 3) throw late; })).rejects.toBe(late);
		expect(calls).toBe(4);
		expect((store.db.prepare("SELECT error FROM sources WHERE id=?").get(source.id) as { error: string | null }).error).toBeNull();
	});
});
