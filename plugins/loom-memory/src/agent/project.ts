import { chmodSync, closeSync, existsSync, fstatSync, linkSync, lstatSync, openSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { parseDocument, parse } from "yaml";

export interface Project { cwd: string; file: string | null; graph: string | null }
export function readProjectFile(file: string): Record<string, unknown> {
	try {
		if (statSync(file).size > 65_536) throw new Error();
		const value = parse(readFileSync(file, "utf8"), { maxAliasCount: 20 }) ?? {};
		if (typeof value !== "object" || Array.isArray(value)) throw new Error();
		return value;
	} catch { throw new Error("Loom .loom.yml cannot be read. Repair it before capture resumes; the destination was not changed."); }
}
/** Same filename, nearest-parent lookup and empty-graph meaning as loom-cli's
 * src/loom-config.ts. Credentials and API URLs never come from this file. */
export function resolveProject(cwd: string): Project {
	if (!isAbsolute(cwd)) throw new Error("Loom needs an absolute project cwd.");
	const start = resolve(cwd);
	for (let dir = start; ; dir = dirname(dir)) {
		const file = join(dir, ".loom.yml");
		if (existsSync(file)) {
			const doc = readProjectFile(file);
			if (doc.graph != null && typeof doc.graph !== "string") throw new Error("Loom .loom.yml graph must be a string. Capture is paused until it is repaired.");
			return { cwd: start, file, graph: typeof doc.graph === "string" ? doc.graph.trim() || null : null };
		}
		if (dirname(dir) === dir) return { cwd: start, file: null, graph: null };
	}
}

/** What one write of .loom.yml put at the path: the inode, bytes and permissions of the
 * file it renamed into place, taken from that file before the rename. */
export interface ProjectWrite { ino: bigint; bytes: Buffer; mode: number }

/** Edit the YAML document, preserving comments and unrelated settings. */
export function writeProjectGraph(file: string, graph: string | null): ProjectWrite {
	if (existsSync(file)) readProjectFile(file);
	const source = existsSync(file) ? readFileSync(file, "utf8") : "";
	const doc = parseDocument(source);
	if (doc.errors.length) throw new Error("Repair .loom.yml before switching graphs.");
	doc.set("graph", graph ?? "");
	const temporary = `${file}.${randomUUID()}.tmp`;
	const bytes = Buffer.from(doc.toString());
	try {
		const fd = openSync(temporary, "wx", existsSync(file) ? statSync(file).mode & 0o777 : 0o644);
		let written: ProjectWrite;
		try {
			writeFileSync(fd, bytes);
			const info = fstatSync(fd, { bigint: true });
			written = { ino: info.ino, bytes, mode: Number(info.mode & 0o7777n) };
		} finally { closeSync(fd); }
		renameSync(temporary, file);
		return written;
	} finally { rmSync(temporary, { force: true }); }
}

/** Whether `path` holds exactly what `write` put there: the same regular file, bytes and
 * permissions. An edit in place (truncated and rewritten, or chmod) or a replacement is not. */
function holds(path: string, write: ProjectWrite): boolean {
	try {
		const info = lstatSync(path, { bigint: true });
		return info.isFile() && info.ino === write.ino && Number(info.mode & 0o7777n) === write.mode && readFileSync(path).equals(write.bytes);
	} catch { return false; }
}

/** Moves the non-directory at `file` to a fresh `aside` path in one step. The aside name is
 * first taken by an empty placeholder file: renaming a directory onto a file fails, so a
 * directory that appeared at `file` (not something this switch wrote) is never moved. A
 * file, symlink or other non-directory that was moved can always be linked back. Returns
 * false, with nothing moved, when the move did not happen. */
function moveAside(file: string, aside: string): boolean {
	try { writeFileSync(aside, "", { flag: "wx", mode: 0o600 }); } catch { return false; }
	try { renameSync(file, aside); return true; }
	catch { rmSync(aside, { force: true }); return false; }
}
/** Puts `aside` back at `file` without replacing anything that appeared there meanwhile.
 * Returns true when the path holds something afterwards (the aside put back, or a
 * newcomer); false leaves `aside` on disk for the caller to keep. */
function putBack(aside: string, file: string): boolean {
	try { linkSync(aside, file); rmSync(aside, { force: true }); return true; }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return true; }
	// No hard link here (a filesystem without them): moved back by name while the path is
	// still empty.
	try { lstatSync(file); return true; } catch { /* empty */ }
	try { renameSync(aside, file); return true; } catch { return false; }
}

/** What is at `file` now, so that a write made after this can be undone: `written()` with
 * what the write put there once it has landed, `undo()` to put back what was there (a
 * regular file's bytes and permissions, a symlink, or nothing). Undo changes nothing when
 * the path no longer holds exactly what was written, so an edit made since by someone else
 * (a rewrite in place, a chmod, a replacement) is never clobbered: the file is first moved
 * aside in one step (never a directory: see moveAside), checked there, and put back without
 * replacing anything that appeared at the path meanwhile when it is not ours; what was there
 * before is put back the same way, never over a newcomer. A previous regular file is on
 * disk again before the write is moved aside, and the write is deleted only once the path
 * holds something; when neither can be put back, both stay beside the path, and undo
 * throws naming them. */
export function projectFileSnapshot(file: string): { written(write: ProjectWrite): void; undo(): void } {
	let before: { kind: "missing" } | { kind: "link"; target: string } | { kind: "file"; bytes: Buffer; mode: number };
	try {
		const info = lstatSync(file);
		before = info.isSymbolicLink() ? { kind: "link", target: readlinkSync(file) } : { kind: "file", bytes: readFileSync(file), mode: info.mode & 0o7777 };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		before = { kind: "missing" };
	}
	let ours: ProjectWrite | undefined;
	return {
		written(write) { ours = write; },
		undo() {
			if (ours === undefined || !holds(file, ours)) return;
			// The previous file goes on disk first, so no moment leaves its bytes only in memory.
			let previous: string | undefined;
			if (before.kind === "file") {
				previous = `${file}.${randomUUID()}.previous`;
				try { writeFileSync(previous, before.bytes, { flag: "wx", mode: before.mode }); chmodSync(previous, before.mode); }
				catch (error) { rmSync(previous, { force: true }); throw error; }
			}
			const aside = `${file}.${randomUUID()}.undo`;
			if (!moveAside(file, aside)) { if (previous) rmSync(previous, { force: true }); return; }
			if (!holds(aside, ours)) {
				// Changed between the check and the move: put it back, unless something new is
				// at the path by now, in which case it stays beside it rather than be lost.
				putBack(aside, file);
				if (previous) rmSync(previous, { force: true });
				return;
			}
			let failure: unknown;
			try {
				if (before.kind === "link") symlinkSync(before.target, file);
				else if (previous) linkSync(previous, file);
			} catch (error) {
				// Something new took the path while it was empty: it is kept.
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") failure = error;
			}
			if (failure === undefined) { rmSync(aside, { force: true }); if (previous) rmSync(previous, { force: true }); return; }
			// The previous file could not be put back: the switch's write goes back instead,
			// rather than nothing at all. When that fails too, both stay on disk beside the path.
			if (putBack(aside, file)) { if (previous) rmSync(previous, { force: true }); throw failure; }
			throw new Error(`.loom.yml could not be put back: the switch's write is kept at ${aside}${previous ? `, and the file it replaced at ${previous}` : ""}. Move one of them to ${file}.`);
		},
	};
}
