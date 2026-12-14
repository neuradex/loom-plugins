import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Hooks into the fs calls undo makes, to land a concurrent change or a failure exactly
 * where a race or a broken filesystem would. */
const hooks: {
	rename?: (from: string, to: string) => void; link?: (from: string, to: string) => void;
	symlink?: (target: string, path: string) => void; open?: (path: string, flags: unknown) => void; write?: (path: unknown) => void;
	/** After the real call has succeeded. */
	linked?: (from: string, to: string) => void; symlinked?: (target: string, path: string) => void; opened?: (path: string, fd: number) => void;
	close?: (fd: number) => void; read?: (path: unknown) => void;
	rm?: (path: string) => void; removed?: (path: string) => void;
} = {};
vi.mock("node:fs", async original => {
	const real = await original<typeof import("node:fs")>();
	return { ...real,
		renameSync: (from: string, to: string) => { hooks.rename?.(from, to); return real.renameSync(from, to); },
		linkSync: (from: string, to: string) => { hooks.link?.(from, to); real.linkSync(from, to); hooks.linked?.(from, to); },
		symlinkSync: (target: string, path: string) => { hooks.symlink?.(target, path); real.symlinkSync(target, path); hooks.symlinked?.(target, path); },
		openSync: (path: string, flags: never, mode: never) => { hooks.open?.(path, flags); const fd = real.openSync(path, flags, mode); hooks.opened?.(path, fd); return fd; },
		closeSync: (fd: number) => { real.closeSync(fd); hooks.close?.(fd); },
		readFileSync: (path: never, options: never) => { hooks.read?.(path); return real.readFileSync(path, options); },
		writeFileSync: (path: never, data: never, options: never) => { hooks.write?.(path); return real.writeFileSync(path, data, options); },
		rmSync: (path: string, options: never) => { hooks.rm?.(path); real.rmSync(path, options); hooks.removed?.(path); },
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
	it("names the attempted aside path when its placeholder cannot be created", () => {
		const { snapshot } = switched();
		let attempted = "";
		hooks.write = (path) => { if (typeof path === "string" && path.endsWith(".undo")) { attempted = path; throw fail("EDQUOT"); } };
		let error: unknown;
		try { snapshot.undo(); } catch (thrown) { error = thrown; }
		expect(attempted).not.toBe("");
		expect(String(error)).toContain(attempted);
		expect(String(error)).toMatch(/\.previous/);
	});
	/** Something else renamed onto the path: the kind of change that replaces a copy just put back. */
	const replaceAt = (file: string, text: string) => { fs.writeFileSync(`${file}.theirs`, text); fs.renameSync(`${file}.theirs`, file); };
	it("deletes neither copy, and does not return, when the hard-linked previous file is replaced right after it is put back", () => {
		const { file, snapshot, left, named } = switched();
		hooks.linked = (from, to) => { if (from.endsWith(".previous") && to === file) { delete hooks.linked; replaceAt(file, "newcomer\n"); } };
		expect(() => snapshot.undo()).toThrow(/could not be put back.*\.undo.*\.previous/s);
		expect(fs.readFileSync(file, "utf8")).toBe("newcomer\n");
		expect(fs.readFileSync(named(".previous")!, "utf8")).toBe("# mine\ngraph: a\n");
		expect(fs.readFileSync(named(".undo")!, "utf8")).toBe("# mine\ngraph: b\n");
		expect(left()).toHaveLength(3);
	});
	it("deletes neither copy when the exclusive copy is detached from the path while it is written", () => {
		for (const detach of [(file: string) => replaceAt(file, "newcomer\n"), (file: string) => fs.unlinkSync(file)]) {
			const { file, snapshot, named } = switched();
			hooks.link = () => { throw fail("EPERM"); };
			hooks.opened = (path) => { if (path === file) { delete hooks.opened; detach(file); } };
			expect(() => snapshot.undo()).toThrow(/could not be put back.*\.undo.*\.previous/s);
			expect(fs.readFileSync(named(".previous")!, "utf8")).toBe("# mine\ngraph: a\n");
			expect(fs.readFileSync(named(".undo")!, "utf8")).toBe("# mine\ngraph: b\n");
			if (fs.existsSync(file)) expect(fs.readFileSync(file, "utf8")).toBe("newcomer\n");
			for (const key of Object.keys(hooks)) delete hooks[key as keyof typeof hooks];
		}
	});
	it("keeps the write aside and names the symlink's target when the recreated symlink is replaced right after", () => {
		const home = scratch(); const file = join(home, ".loom.yml"); const real = join(home, "real.yml");
		fs.writeFileSync(real, "graph: a\n"); fs.symlinkSync(real, file);
		const snapshot = projectFileSnapshot(file);
		snapshot.written(writeProjectGraph(file, "b"));
		const replace = () => { delete hooks.symlinked; delete hooks.linked; fs.rmSync(file); fs.writeFileSync(file, "newcomer\n"); };
		hooks.symlinked = (_target, path) => { if (path === file) replace(); };
		hooks.linked = (_from, to) => { if (to === file) replace(); };
		let error: unknown;
		try { snapshot.undo(); } catch (thrown) { error = thrown; }
		expect(String(error)).toContain(`pointed to ${real}`);
		const aside = fs.readdirSync(home).find(name => name.endsWith(".undo"));
		expect(aside && fs.readFileSync(join(home, aside), "utf8")).toBe("graph: b\n");
		expect(String(error)).toContain(aside);
		expect(fs.readFileSync(file, "utf8")).toBe("newcomer\n");
	});
	it("keeps the previous file, and does not return, when the path vanishes and the move fails", () => {
		const { file, snapshot, named } = switched();
		hooks.rename = (from) => { if (from === file) { delete hooks.rename; fs.rmSync(file); } };
		expect(() => snapshot.undo()).toThrow(/could not be checked.*\.previous/s);
		expect(fs.readFileSync(named(".previous")!, "utf8")).toBe("# mine\ngraph: a\n");
	});
	it("keeps the previous file, and does not return, when the write set aside cannot be read to check it", () => {
		const { file, snapshot, named } = switched();
		hooks.read = (path) => { if (typeof path === "string" && path.endsWith(".undo")) { delete hooks.read; throw fail("EIO"); } };
		expect(() => snapshot.undo()).toThrow(/EIO.*could not be checked.*\.previous/s);
		expect(fs.readFileSync(file, "utf8")).toBe("# mine\ngraph: b\n");
		expect(fs.readFileSync(named(".previous")!, "utf8")).toBe("# mine\ngraph: a\n");
	});
	it("never tells anyone to move a saved copy onto what is at the path, or to recreate a symlink where the write is back", () => {
		const { file, snapshot } = switched();
		hooks.link = (from) => { if (from.endsWith(".previous")) { delete hooks.link; fs.writeFileSync(file, "newcomer\n"); } };
		let error: unknown;
		try { snapshot.undo(); } catch (thrown) { error = thrown; }
		expect(String(error)).toMatch(/\.undo.*\.previous.*stay/s);
		expect(String(error)).not.toMatch(/Move /);
		for (const key of Object.keys(hooks)) delete hooks[key as keyof typeof hooks];
		const home = scratch(); const link = join(home, ".loom.yml"); const real = join(home, "real.yml");
		fs.writeFileSync(real, "graph: a\n"); fs.symlinkSync(real, link);
		const linked = projectFileSnapshot(link);
		linked.written(writeProjectGraph(link, "b"));
		hooks.symlink = () => { throw fail("EIO"); };
		let second: unknown;
		try { linked.undo(); } catch (thrown) { second = thrown; }
		expect(String(second)).toMatch(/holds the switch's write again.*pointed to/s);
		expect(String(second)).not.toMatch(/Recreate/);
	});
	it("keeps the previous file and throws naming it when the first check cannot read the path", () => {
		const { file, snapshot, named } = switched();
		hooks.read = (path) => { if (path === file) { delete hooks.read; throw fail("EIO"); } };
		let error: unknown;
		try { snapshot.undo(); } catch (thrown) { error = thrown; }
		const previous = named(".previous");
		expect(previous && fs.readFileSync(previous, "utf8")).toBe("# mine\ngraph: a\n");
		expect(String(error)).toMatch(/EIO.*could not be checked/s);
		expect(String(error)).toContain(previous);
		expect(fs.readFileSync(file, "utf8")).toBe("# mine\ngraph: b\n");
	});
	it("never says to move a saved copy onto an exclusive copy the undo created but could not finish", () => {
		// The previous file cannot be put back, and the copy of the write then put back in
		// its place cannot be closed: the finished copy is at the path.
		{
			const { file, snapshot, named } = switched();
			let copy: number | undefined;
			hooks.link = () => { throw fail("EPERM"); };
			hooks.open = (path) => { if (path === file) { delete hooks.open; throw fail("EIO"); } };
			hooks.opened = (path, fd) => { if (path === file) copy = fd; };
			hooks.close = (fd) => { if (fd === copy) { delete hooks.close; throw fail("EIO"); } };
			let error: unknown;
			try { snapshot.undo(); } catch (thrown) { error = thrown; }
			expect(String(error)).not.toMatch(/Move /);
			expect(String(error)).toMatch(/could not finish.*stay/s);
			expect(fs.readFileSync(file, "utf8")).toBe("# mine\ngraph: b\n");
			expect(fs.readFileSync(named(".previous")!, "utf8")).toBe("# mine\ngraph: a\n");
			for (const key of Object.keys(hooks)) delete hooks[key as keyof typeof hooks];
		}
		// A change made during the undo is put back by a copy whose write fails part way.
		{
			const { file, snapshot, named } = switched();
			let copy: number | undefined;
			hooks.rename = (from) => { if (from === file) { delete hooks.rename; fs.writeFileSync(file, "# edited\ngraph: c\n"); } };
			hooks.link = () => { throw fail("EPERM"); };
			hooks.opened = (path, fd) => { if (path === file) copy = fd; };
			hooks.write = (path) => { if (typeof path === "number" && path === copy) throw fail("ENOSPC"); };
			let error: unknown;
			try { snapshot.undo(); } catch (thrown) { error = thrown; }
			expect(String(error)).not.toMatch(/Move /);
			expect(String(error)).toMatch(/kept at .*\.undo.*could not finish.*stay/s);
			expect(fs.readFileSync(named(".undo")!, "utf8")).toBe("# edited\ngraph: c\n");
		}
	});
	it("names the previous file and the inspection failure when the aside put back unchecked cannot be deleted", () => {
		const { file, snapshot, named } = switched();
		hooks.read = (path) => { if (typeof path === "string" && path.endsWith(".undo")) { delete hooks.read; throw fail("EIO"); } };
		hooks.rm = (path) => { if (path.endsWith(".undo")) throw fail("EBUSY"); };
		let error: unknown;
		try { snapshot.undo(); } catch (thrown) { error = thrown; }
		const previous = named(".previous"); const aside = named(".undo");
		expect(String(error)).toMatch(/EIO.*could not be checked/s);
		expect(String(error)).toContain(previous); expect(String(error)).toContain(aside);
		expect(fs.readFileSync(previous!, "utf8")).toBe("# mine\ngraph: a\n");
		expect(fs.readFileSync(file, "utf8")).toBe("# mine\ngraph: b\n");
	});
	it("calls a symlink swapped in during the undo and put back as the same inode a restore", () => {
		const { home, file, snapshot, left } = switched();
		const theirs = join(home, "theirs.yml"); fs.writeFileSync(theirs, "graph: c\n");
		hooks.rename = (from) => { if (from === file) { delete hooks.rename; fs.rmSync(file); fs.symlinkSync(theirs, file); } };
		const inode = () => fs.lstatSync(file).ino;
		let swapped: number | undefined;
		hooks.linked = (_from, to) => { if (to === file) swapped = inode(); };
		snapshot.undo();
		expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
		expect(fs.readlinkSync(file)).toBe(theirs);
		expect(inode()).toBe(swapped);
		expect(left()).toEqual([".loom.yml", "theirs.yml"]);
	});
	it("keeps both copies when a newcomer replaces the restored file while the copies are deleted", () => {
		for (const at of [".undo", ".previous"]) {
			const { file, snapshot, named } = switched();
			hooks.removed = (path) => { if (path.endsWith(at)) { delete hooks.removed; replaceAt(file, "newcomer\n"); } };
			let error: unknown;
			try { snapshot.undo(); } catch (thrown) { error = thrown; }
			expect(String(error)).toMatch(/could not be put back.*\.undo.*\.previous/s);
			expect(fs.readFileSync(file, "utf8")).toBe("newcomer\n");
			expect(fs.readFileSync(named(".previous")!, "utf8")).toBe("# mine\ngraph: a\n");
			expect(fs.readFileSync(named(".undo")!, "utf8")).toBe("# mine\ngraph: b\n");
			for (const key of Object.keys(hooks)) delete hooks[key as keyof typeof hooks];
		}
	});
	it("does not discard the write when another symlink with the same target replaces the one recreated", () => {
		const home = scratch(); const file = join(home, ".loom.yml"); const real = join(home, "real.yml");
		fs.writeFileSync(real, "graph: a\n"); fs.symlinkSync(real, file);
		const snapshot = projectFileSnapshot(file);
		snapshot.written(writeProjectGraph(file, "b"));
		const swap = () => { delete hooks.symlinked; delete hooks.linked; fs.rmSync(file); fs.symlinkSync(real, file); };
		hooks.symlinked = (_target, path) => { if (path === file) swap(); };
		hooks.linked = (_from, to) => { if (to === file) swap(); };
		let error: unknown;
		try { snapshot.undo(); } catch (thrown) { error = thrown; }
		expect(String(error)).toContain(`pointed to ${real}`);
		const aside = fs.readdirSync(home).find(name => name.endsWith(".undo"));
		expect(aside && fs.readFileSync(join(home, aside), "utf8")).toBe("graph: b\n");
		expect(fs.readlinkSync(file)).toBe(real);
	});
	it("still names both copies when closing a failed copy fails too", () => {
		const { file, snapshot } = switched();
		let copy: number | undefined;
		hooks.link = () => { throw fail("EPERM"); };
		hooks.opened = (path, fd) => { if (path === file && copy === undefined) copy = fd; };
		hooks.write = (path) => { if (typeof path === "number" && path === copy) throw fail("EIO"); };
		hooks.close = (fd) => { if (fd === copy) { delete hooks.close; throw fail("EBADF"); } };
		expect(() => snapshot.undo()).toThrow(/could not be put back.*\.undo.*\.previous/s);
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
