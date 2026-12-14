import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

/** Hooks into the fs calls undo makes, to land a concurrent change or a failure exactly
 * where a race or a broken filesystem would. */
const hooks: {
	rename?: (from: string, to: string) => void; link?: (from: string, to: string) => void;
	symlink?: (target: string, path: string) => void; open?: (path: string, flags: unknown) => void; write?: (path: unknown) => void;
	/** After the real call has succeeded. */
	linked?: (from: string, to: string) => void; symlinked?: (target: string, path: string) => void; opened?: (path: string, fd: number) => void;
	close?: (fd: number) => void; read?: (path: unknown) => void; fstat?: (fd: number) => void;
	rm?: (path: string) => void; removed?: (path: string) => void; readlink?: (path: string) => void;
	/** What lstat reports, given what it found and the real module. */
	lstat?: (path: string, info: fs.Stats | fs.BigIntStats, real: typeof fs) => fs.Stats | fs.BigIntStats;
} = {};
/** The inode each descriptor opened through the mock holds, until it is closed. */
const openInodes = new Map<number, bigint>();
vi.mock("node:fs", async original => {
	const real = await original<typeof import("node:fs")>();
	return { ...real,
		renameSync: (from: string, to: string) => { hooks.rename?.(from, to); return real.renameSync(from, to); },
		linkSync: (from: string, to: string) => { hooks.link?.(from, to); real.linkSync(from, to); hooks.linked?.(from, to); },
		symlinkSync: (target: string, path: string) => { hooks.symlink?.(target, path); real.symlinkSync(target, path); hooks.symlinked?.(target, path); },
		openSync: (path: string, flags: never, mode: never) => {
			hooks.open?.(path, flags); const fd = real.openSync(path, flags, mode);
			openInodes.set(fd, real.fstatSync(fd, { bigint: true }).ino); hooks.opened?.(path, fd); return fd;
		},
		closeSync: (fd: number) => { real.closeSync(fd); openInodes.delete(fd); hooks.close?.(fd); },
		fstatSync: (fd: number, options: never) => { hooks.fstat?.(fd); return real.fstatSync(fd, options); },
		lstatSync: (path: string, options: never) => { const info = real.lstatSync(path, options); return hooks.lstat && info ? hooks.lstat(path, info, real) : info; },
		readlinkSync: (path: string, options: never) => { hooks.readlink?.(path); return real.readlinkSync(path, options); },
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
/** Whether a symlink in `dir` can be given a second name (Linux, on a filesystem with hard links). */
function linksSymlinks(dir: string): boolean {
	if (process.platform !== "linux") return false;
	const probe = join(dir, "probe.link"); const second = join(dir, "probe.second");
	try { fs.symlinkSync("nowhere", probe); fs.linkSync(probe, second); return true; }
	catch { return false; }
	finally { fs.rmSync(probe, { force: true }); fs.rmSync(second, { force: true }); }
}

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
			// The descriptor the copy is written through: the first opened on the path.
			hooks.opened = (path, fd) => { if (path === file) copy ??= fd; };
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
		if (!linksSymlinks(home)) {
			// macOS, or a filesystem without hard links: the symlink is made again in place,
			// which cannot be told from another with the same target, so undo throws (an
			// accepted limit) and keeps the copies; no link is made.
			expect(() => snapshot.undo()).toThrow(/could not be put back.*\.undo/s);
			expect(fs.readlinkSync(file)).toBe(theirs);
			return;
		}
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
	it("keeps the write aside, and throws naming it, when something is created where there was no .loom.yml", () => {
		for (const when of ["before the delete", "after the delete"]) {
			const home = scratch(); const file = join(home, ".loom.yml");
			const snapshot = projectFileSnapshot(file);
			snapshot.written(writeProjectGraph(file, "b"));
			const create = () => fs.writeFileSync(file, "newcomer\n");
			if (when === "before the delete") hooks.read = (path) => { if (typeof path === "string" && path.endsWith(".undo")) { delete hooks.read; create(); } };
			else hooks.removed = (path) => { if (path.endsWith(".undo")) { delete hooks.removed; create(); } };
			let error: unknown;
			try { snapshot.undo(); } catch (thrown) { error = thrown; }
			const aside = fs.readdirSync(home).find(name => name.endsWith(".undo"));
			expect(aside && fs.readFileSync(join(home, aside), "utf8")).toBe("graph: b\n");
			expect(String(error)).toContain(join(home, aside!));
			expect(String(error)).toMatch(/could not be put back/);
			expect(String(error)).not.toMatch(/was put back as it was/);
			expect(fs.readFileSync(file, "utf8")).toBe("newcomer\n");
			for (const key of Object.keys(hooks)) delete hooks[key as keyof typeof hooks];
		}
	});
	it("does not say the write is back, and keeps it aside, when the write put back for the previous file is replaced as its copy is deleted", () => {
		const { file, snapshot, named } = switched();
		hooks.link = (from) => { if (from.endsWith(".previous")) throw fail("EIO"); };
		hooks.open = (path) => { if (path === file) { delete hooks.open; throw fail("EIO"); } };
		hooks.removed = (path) => { if (path.endsWith(".undo")) { delete hooks.removed; replaceAt(file, "newcomer\n"); } };
		let error: unknown;
		try { snapshot.undo(); } catch (thrown) { error = thrown; }
		const aside = named(".undo"); const previous = named(".previous");
		expect(aside && fs.readFileSync(aside, "utf8")).toBe("# mine\ngraph: b\n");
		expect(String(error)).toContain(aside); expect(String(error)).toContain(previous);
		expect(String(error)).not.toMatch(/holds the switch's write again/);
		expect(fs.readFileSync(file, "utf8")).toBe("newcomer\n");
	});
	it("does not take a newcomer given the freed inode number of what was put back for it", () => {
		/** From now on lstat of `file` reports `ino` whenever nothing keeps that inode alive (no
		 * name of it in `home`, no open descriptor), as for a file given the freed number. */
		const reuse = (home: string, file: string, ino: bigint) => {
			hooks.lstat = (path, info, real) => {
				if (path !== file || BigInt(info.ino) === ino) return info;
				const alive = [...openInodes.values()].includes(ino)
					|| real.readdirSync(home).some(name => real.lstatSync(join(home, name), { bigint: true }).ino === ino);
				return alive ? info : Object.assign(Object.create(Object.getPrototypeOf(info)), info, { ino: typeof info.ino === "bigint" ? ino : Number(ino) });
			};
		};
		const replace = (home: string, file: string) => { const ino = fs.lstatSync(file, { bigint: true }).ino; fs.rmSync(file); fs.writeFileSync(file, "newcomer\n"); reuse(home, file, ino); };
		// The previous file put back by a hard link, then by an exclusive copy: replaced once
		// its last copy is deleted, before the final check.
		for (const links of [true, false]) {
			const { home, file, snapshot, named } = switched();
			if (!links) hooks.link = () => { throw fail("EPERM"); };
			hooks.removed = (path) => { if (path.endsWith(".previous")) { delete hooks.removed; replace(home, file); } };
			let error: unknown;
			try { snapshot.undo(); } catch (thrown) { error = thrown; }
			expect(String(error)).toMatch(/could not be put back.*\.undo.*\.previous/s);
			expect(fs.readFileSync(named(".previous")!, "utf8")).toBe("# mine\ngraph: a\n");
			expect(fs.readFileSync(named(".undo")!, "utf8")).toBe("# mine\ngraph: b\n");
			expect(fs.readFileSync(file, "utf8")).toBe("newcomer\n");
			for (const key of Object.keys(hooks)) delete hooks[key as keyof typeof hooks];
		}
		// A symlink recreated by a link of a scratch symlink (Linux).
		const home = scratch(); const file = join(home, ".loom.yml"); const real = join(home, "real.yml");
		if (!linksSymlinks(home)) return;
		fs.writeFileSync(real, "graph: a\n"); fs.symlinkSync(real, file);
		const snapshot = projectFileSnapshot(file);
		snapshot.written(writeProjectGraph(file, "b"));
		hooks.removed = (path) => { if (path.endsWith(".undo")) { delete hooks.removed; replace(home, file); } };
		let error: unknown;
		try { snapshot.undo(); } catch (thrown) { error = thrown; }
		expect(String(error)).toContain(`pointed to ${real}`);
		const aside = fs.readdirSync(home).find(name => name.endsWith(".undo"));
		expect(aside && fs.readFileSync(join(home, aside), "utf8")).toBe("graph: b\n");
		expect(String(error)).toContain(aside);
		expect(fs.readdirSync(home).filter(name => name.endsWith(".link"))).toEqual([]);
	});
	it("names the previous file when what was put back unchecked is replaced as its second copy is deleted", () => {
		const { file, snapshot, named } = switched();
		hooks.read = (path) => { if (typeof path === "string" && path.endsWith(".undo")) { delete hooks.read; throw fail("EIO"); } };
		hooks.removed = (path) => { if (path.endsWith(".undo")) { delete hooks.removed; replaceAt(file, "newcomer\n"); } };
		let error: unknown;
		try { snapshot.undo(); } catch (thrown) { error = thrown; }
		const previous = named(".previous");
		expect(String(error)).toMatch(/EIO/);
		expect(String(error)).toContain(previous);
		expect(fs.readFileSync(previous!, "utf8")).toBe("# mine\ngraph: a\n");
		expect(fs.readFileSync(file, "utf8")).toBe("newcomer\n");
	});
	it("does not say a copy stays when it could not be made again, and names the one that does", () => {
		const { file, snapshot, named } = switched();
		let aside = "";
		hooks.removed = (path) => {
			if (!path.endsWith(".undo")) return;
			delete hooks.removed; aside = path; replaceAt(file, "newcomer\n");
			hooks.write = (target) => { if (target === aside) throw fail("EIO"); };
		};
		let error: unknown;
		try { snapshot.undo(); } catch (thrown) { error = thrown; }
		const previous = named(".previous")!;
		expect(String(error)).toContain(`deleted from ${aside} and could not be made again`);
		expect(String(error)).not.toMatch(/Both copies stay/);
		expect(String(error)).toContain(`${previous} stays where it is`);
		expect(fs.existsSync(aside)).toBe(false);
		expect(fs.readFileSync(previous, "utf8")).toBe("# mine\ngraph: a\n");
	});
	/** A symlink to real.yml at .loom.yml, switched to graph b. */
	function linkSwitched() {
		const home = scratch(); const file = join(home, ".loom.yml"); const real = join(home, "real.yml");
		fs.writeFileSync(real, "graph: a\n"); fs.symlinkSync(real, file);
		const snapshot = projectFileSnapshot(file);
		snapshot.written(writeProjectGraph(file, "b"));
		return { home, file, real, snapshot };
	}
	it.skipIf(process.platform !== "linux")("does not call a symlink it linked into place a failure or another change, and names a scratch link it could not remove", () => {
		// Reading the link back fails once it is in place.
		{
			const { home, file, real, snapshot } = linkSwitched();
			hooks.readlink = (path) => { if (path === file) { delete hooks.readlink; throw fail("EIO"); } };
			let error: unknown;
			try { snapshot.undo(); } catch (thrown) { error = thrown; }
			expect(String(error)).not.toMatch(/already holds something else/);
			expect(String(error)).toMatch(/could not be confirmed.*EIO/s);
			expect(String(error)).toContain(`pointed to ${real}`);
			const aside = fs.readdirSync(home).find(name => name.endsWith(".undo"));
			expect(aside && fs.readFileSync(join(home, aside), "utf8")).toBe("graph: b\n");
			for (const key of Object.keys(hooks)) delete hooks[key as keyof typeof hooks];
		}
		// The symlink put back is replaced as the write's copy is deleted, and the scratch
		// symlink cannot be removed.
		{
			const { home, file, snapshot } = linkSwitched();
			hooks.rm = (path) => { if (path.endsWith(".link")) throw fail("EBUSY"); };
			hooks.removed = (path) => { if (path.endsWith(".undo")) { delete hooks.removed; fs.rmSync(file); fs.writeFileSync(file, "newcomer\n"); } };
			let error: unknown;
			try { snapshot.undo(); } catch (thrown) { error = thrown; }
			const scratchLink = fs.readdirSync(home).find(name => name.endsWith(".link"));
			expect(scratchLink).toBeDefined();
			expect(String(error)).toContain(join(home, scratchLink!));
			expect(String(error)).toMatch(/could not be put back/);
		}
	});
	it.skipIf(process.platform !== "linux")("names a scratch symlink it could not remove when it could not be linked into place", () => {
		const { home, snapshot } = linkSwitched();
		hooks.link = (from) => { if (from.endsWith(".link")) throw fail("EPERM"); };
		hooks.rm = (path) => { if (path.endsWith(".link")) throw fail("EBUSY"); };
		let error: unknown;
		try { snapshot.undo(); } catch (thrown) { error = thrown; }
		const scratchLink = fs.readdirSync(home).find(name => name.endsWith(".link"));
		expect(scratchLink).toBeDefined();
		expect(String(error)).toContain(join(home, scratchLink!));
		expect(String(error)).toMatch(/could not be confirmed/);
	});
	it.skipIf(process.platform === "win32")("never waits on a FIFO that replaced the exclusive copy: keeps and names both copies", () => {
		const fifoAt = (path: string) => { fs.rmSync(path); execFileSync("mkfifo", [path]); };
		/** Any open of a FIFO, with O_NONBLOCK or without: one without could wait for a writer
		 * and freeze the worker, and one with it still opens the path. Recorded and refused. */
		let waited = false;
		const guard = (path: string) => {
			let fifo = false;
			try { fifo = fs.lstatSync(path).isFIFO(); } catch { /* absent */ }
			if (fifo) { waited = true; throw fail("EWOULDWAIT"); }
		};
		// Replaced while the copy is written, and between the check of what it is and the open.
		for (const when of ["written", "checked"] as const) {
			const { file, snapshot, named } = switched();
			let writer: number | undefined;
			hooks.link = () => { throw fail("EPERM"); };
			hooks.open = guard;
			hooks.opened = (path, fd) => {
				if (path !== file || writer !== undefined) return;
				writer = fd;
				if (when === "written") { fifoAt(file); return; }
				hooks.lstat = (path, info) => { if (path === file) { delete hooks.lstat; fifoAt(file); } return info; };
			};
			let error: unknown;
			try { snapshot.undo(); } catch (thrown) { error = thrown; }
			expect(waited).toBe(false);
			const previous = named(".previous"); const aside = named(".undo");
			expect(String(error)).toMatch(/could not be put back/);
			expect(String(error)).toContain(previous); expect(String(error)).toContain(aside);
			expect(fs.readFileSync(previous!, "utf8")).toBe("# mine\ngraph: a\n");
			expect(fs.readFileSync(aside!, "utf8")).toBe("# mine\ngraph: b\n");
			expect(fs.lstatSync(file).isFIFO()).toBe(true);
			for (const key of Object.keys(hooks)) delete hooks[key as keyof typeof hooks];
		}
	});
	it.skipIf(process.platform === "win32")("never opens the path again after the exclusive copy is written, so a device swapped in cannot stall it", () => {
		// A special file swapped in for the copy as soon as the writing descriptor is open, so it
		// is at the path before the anchor is opened. From then on any open of the path, with
		// O_NONBLOCK or without, and any read or write of it by name (readFileSync and
		// writeFileSync open it too) is taken to stall, as a device's open can. The anchor must
		// be opened through the writing descriptor's own path, /proc/self/fd or /dev/fd. The
		// path counts as the project path however it is given: the exact string, or a file URL,
		// a Buffer or any Uint8Array spelling it in any way that resolves to it or names what is
		// there (a /./ segment, a doubled slash). The anchor is the descriptor the implementation
		// checks with fstat once the writer is closed: every such fstat must be of a descriptor
		// opened through the writer's own path, with nothing opened since the writer by another
		// path still open, so a decoy opened through the writer's path and checked itself does
		// not count when the identity check is of another descriptor.
		const { file, snapshot, named } = switched();
		let writer: number | undefined, writerOpen = false;
		const touched: string[] = [];
		/** Descriptors opened through the writer's own path and still open. */
		const throughWriter = new Set<number>();
		/** Descriptors opened by any other path since the writer, and still open. */
		const strays = new Set<number>();
		/** For each fstat once the writer is closed, whether it counts as the anchor's. */
		const checks: boolean[] = [];
		/** The path a call names, and whether it was given as a string. */
		const spelled = (path: unknown): { at: string; exact: boolean } | undefined => {
			if (typeof path === "string") return { at: path, exact: true };
			if (path instanceof URL) {
				if (path.protocol !== "file:") return undefined;
				try { return { at: fileURLToPath(path), exact: false }; } catch { return undefined; }
			}
			if (path instanceof Uint8Array) return { at: Buffer.from(path.buffer, path.byteOffset, path.byteLength).toString(), exact: false };
			return undefined;
		};
		const entry = (path: string) => { try { const info = fs.lstatSync(path, { bigint: true }); return `${info.dev}:${info.ino}`; } catch { return undefined; } };
		/** Whether a call's path names the project path: the exact string, or any other form
		 * that resolves to it or names the entry that is there now. */
		const project = (path: unknown) => {
			const given = spelled(path);
			if (!given) return false;
			if (given.exact) return given.at === file;
			if (resolve(given.at) === file) return true;
			const at = entry(given.at);
			return at !== undefined && at === entry(file);
		};
		const byName = (call: string) => (path: unknown) => {
			if (writer !== undefined && project(path)) { touched.push(call); throw fail("EWOULDSTALL"); }
		};
		hooks.link = () => { throw fail("EPERM"); };
		hooks.open = byName("open");
		hooks.read = byName("read");
		hooks.write = byName("write");
		hooks.opened = (path, fd) => {
			if (writer !== undefined) {
				const at = spelled(path)?.at;
				if (writerOpen && (at === `/proc/self/fd/${writer}` || at === `/dev/fd/${writer}`)) throughWriter.add(fd);
				else strays.add(fd);
				return;
			}
			if (!project(path)) return;
			writer = fd; writerOpen = true;
			fs.rmSync(file); execFileSync("mkfifo", [file]);
		};
		hooks.close = (fd) => { if (fd === writer) writerOpen = false; throughWriter.delete(fd); strays.delete(fd); };
		hooks.fstat = (fd) => { if (writer !== undefined && !writerOpen) checks.push(throughWriter.has(fd) && strays.size === 0); };
		let error: unknown;
		try { snapshot.undo(); } catch (thrown) { error = thrown; }
		expect(touched).toEqual([]);
		expect(checks.length).toBeGreaterThan(0);
		expect(checks.every(Boolean)).toBe(true);
		const previous = named(".previous"); const aside = named(".undo");
		expect(String(error)).toMatch(/could not be put back/);
		expect(String(error)).toContain(previous); expect(String(error)).toContain(aside);
		expect(fs.readFileSync(previous!, "utf8")).toBe("# mine\ngraph: a\n");
		expect(fs.readFileSync(aside!, "utf8")).toBe("# mine\ngraph: b\n");
		expect(fs.lstatSync(file).isFIFO()).toBe(true);
	});
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("restores through an exclusive copy that a restrictive umask left unreadable to its owner", () => {
		// The umask leaves the new copy write-only (0200), so the anchor's open through
		// /proc/self/fd would be refused for read; undo must still finish and keep no copy.
		const { file, snapshot, left } = switched();
		let writer: number | undefined;
		hooks.link = () => { throw fail("EPERM"); };
		hooks.opened = (path, fd) => { if (path === file && writer === undefined) { writer = fd; fs.fchmodSync(fd, 0o200); } };
		snapshot.undo();
		expect(fs.readFileSync(file, "utf8")).toBe("# mine\ngraph: a\n");
		expect(left()).toEqual([".loom.yml"]);
		expect(fs.statSync(file).mode & 0o600).toBe(0o600);
	});
	it("does not take a file on another device with the same inode number for what was put back", () => {
		for (const links of [true, false]) {
			const { file, snapshot, named } = switched();
			if (!links) hooks.link = () => { throw fail("EPERM"); };
			// Once the last copy is deleted, the path reports the same inode number on another
			// device, as for a file bind-mounted over it.
			hooks.removed = (path) => {
				if (!path.endsWith(".previous")) return;
				delete hooks.removed;
				hooks.lstat = (path, info) => path !== file ? info
					: Object.assign(Object.create(Object.getPrototypeOf(info)), info, { dev: typeof info.dev === "bigint" ? info.dev + 1n : info.dev + 1 });
			};
			let error: unknown;
			try { snapshot.undo(); } catch (thrown) { error = thrown; }
			expect(String(error)).toMatch(/could not be put back.*\.undo.*\.previous/s);
			expect(fs.readFileSync(named(".previous")!, "utf8")).toBe("# mine\ngraph: a\n");
			expect(fs.readFileSync(named(".undo")!, "utf8")).toBe("# mine\ngraph: b\n");
			for (const key of Object.keys(hooks)) delete hooks[key as keyof typeof hooks];
		}
	});
	it("names a scratch anchor it could not remove when what was put back by a copy is replaced as the copies are deleted", () => {
		const { file, snapshot } = switched();
		let anchor = "";
		hooks.linked = (from, to) => { if (from.endsWith(".previous") && to.endsWith(".anchor")) anchor = to; };
		hooks.link = (from, to) => { if (from.endsWith(".previous") && to === file) throw fail("EIO"); };
		hooks.rm = (path) => { if (path.endsWith(".anchor")) throw fail("EBUSY"); };
		hooks.removed = (path) => { if (path.endsWith(".undo")) { delete hooks.removed; replaceAt(file, "newcomer\n"); } };
		let error: unknown;
		try { snapshot.undo(); } catch (thrown) { error = thrown; }
		expect(anchor).not.toBe("");
		expect(fs.existsSync(anchor)).toBe(true);
		expect(String(error)).toMatch(/could not be put back/);
		expect(String(error)).toContain(anchor);
	});
	it("names the scratch anchor left when the write cannot go back because the path is occupied", () => {
		const { file, snapshot, named } = switched();
		let anchor = "";
		hooks.linked = (from, to) => { if (from.endsWith(".undo") && to.endsWith(".anchor")) anchor = to; };
		hooks.link = (from, to) => {
			if (to !== file) return;
			if (from.endsWith(".previous")) throw fail("EIO");
			fs.writeFileSync(file, "newcomer\n");
		};
		hooks.open = (path) => { if (path === file) throw fail("EIO"); };
		hooks.rm = (path) => { if (path === anchor) throw fail("EBUSY"); };
		let error: unknown;
		try { snapshot.undo(); } catch (thrown) { error = thrown; }
		expect(anchor).not.toBe("");
		expect(fs.existsSync(anchor)).toBe(true);
		expect(String(error)).toContain(anchor);
		expect(String(error)).not.toMatch(/Move /);
		expect(fs.readFileSync(file, "utf8")).toBe("newcomer\n");
		expect(fs.readFileSync(named(".previous")!, "utf8")).toBe("# mine\ngraph: a\n");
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
