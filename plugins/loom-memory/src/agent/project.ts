import { chmodSync, closeSync, existsSync, fchmodSync, fstatSync, linkSync, lstatSync, openSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync, renameSync, rmSync } from "node:fs";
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
 * directory that appeared at `file` (not something this switch wrote) is never moved.
 * When nothing was moved, `placeholder` says whether the placeholder had been created (the
 * rename failed) or not (nothing was attempted at `file`). */
function moveAside(file: string, aside: string): { moved: true } | { moved: false; placeholder: boolean; error: unknown } {
	try { writeFileSync(aside, "", { flag: "wx", mode: 0o600 }); }
	catch (error) { return { moved: false, placeholder: false, error }; }
	try { renameSync(file, aside); return { moved: true }; }
	catch (error) { rmSync(aside, { force: true }); return { moved: false, placeholder: true, error }; }
}
/** How putting a file back at the path went. "restored": `from` is at the path, and its old
 * name is gone. "occupied": something else already was at the path, which is kept, and
 * `from` stays on disk. "failed": `from` stays on disk, and the path may be empty or hold a
 * partial copy that this call created. */
type PutBack = { result: "restored" } | { result: "occupied" | "failed"; error: unknown };
/** Puts `from` back at `file` without ever replacing anything that is there: a hard link,
 * or where there are none (a filesystem without them), a copy created exclusively (a
 * symlink recreated, a regular file opened with O_EXCL and written). Nothing is checked
 * first and then replaced: every step that creates the path fails on one that exists. */
function putBack(from: string, file: string): PutBack {
	const occupied = (error: unknown): PutBack => ({ result: (error as NodeJS.ErrnoException).code === "EEXIST" ? "occupied" : "failed", error });
	try { linkSync(from, file); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return { result: "occupied", error };
		let info;
		try { info = lstatSync(from); } catch (cause) { return { result: "failed", error: cause }; }
		if (info.isSymbolicLink()) {
			try { symlinkSync(readlinkSync(from), file); } catch (cause) { return occupied(cause); }
		} else if (info.isFile()) {
			let fd: number;
			try { fd = openSync(file, "wx", info.mode & 0o7777); } catch (cause) { return occupied(cause); }
			// A write that fails part way leaves this call's own partial copy at the path (it
			// is not removed by name, which could remove a newcomer); `from` stays whole.
			try { writeFileSync(fd, readFileSync(from)); fchmodSync(fd, info.mode & 0o7777); }
			catch (cause) { return { result: "failed", error: cause }; }
			finally { closeSync(fd); }
		} else return { result: "failed", error };
	}
	rmSync(from, { force: true });
	return { result: "restored" };
}
const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

/** What is at `file` now, so that a write made after this can be undone: `written()` with
 * what the write put there once it has landed, `undo()` to put back what was there (a
 * regular file's bytes and permissions, a symlink, or nothing). Undo changes nothing when
 * the path no longer holds exactly what was written, so an edit made since by someone else
 * (a rewrite in place, a chmod, a replacement) is never clobbered: the file is first moved
 * aside in one step (never a directory: see moveAside), checked there, and put back without
 * replacing anything that appeared at the path meanwhile when it is not ours; what was there
 * before is put back the same way, never over a newcomer (see putBack). A previous regular
 * file is on disk before the write is moved aside, and is deleted only once the path holds
 * it again, or holds again the change of someone else that replaced the write. Undo
 * returns only then; in every other case it throws naming every file it left beside the
 * path (and a previous symlink's target), and deletes none of them. */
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
			const replaced = previous ? `the file it replaced is kept at ${previous}`
				: before.kind === "link" ? `the symlink it replaced pointed to ${before.target}` : undefined;
			/** Undo could not finish: what is where, and what to move back by hand. */
			const unfinished = (cause: unknown, at: string, aside?: string) => new Error(`.loom.yml could not be put back (${reason(cause)}): ${at}`
				+ `${aside ? `; the switch's write is kept at ${aside}` : ""}${replaced ? `; ${replaced}` : ""}.`
				+ ` ${previous || aside ? `Move ${previous && aside ? "one of them" : "it"} to ${file}` : before.kind === "link" ? `Recreate that symlink at ${file}` : `Remove ${file}`}.`);
			const aside = `${file}.${randomUUID()}.undo`;
			const move = moveAside(file, aside);
			if (!move.moved) {
				// Nothing was moved. A directory or another change that took the path since the
				// check is kept, as at the check; while the write is still there, or when no
				// placeholder could be made, the previous file stays on disk.
				if (move.placeholder && !holds(file, ours)) { if (previous) rmSync(previous, { force: true }); return; }
				throw unfinished(move.error, holds(file, ours) ? `${file} still holds the switch's write` : `${file} was changed since the switch`);
			}
			if (!holds(aside, ours)) {
				// Changed between the check and the move: put it back. When that fails, or
				// something new is at the path by now, it stays beside it rather than be lost.
				const back = putBack(aside, file);
				if (back.result === "restored") { if (previous) rmSync(previous, { force: true }); return; }
				throw new Error(`.loom.yml could not be put back (${reason(back.error)}): a change made to it during the undo is kept at ${aside}${replaced ? `; ${replaced}` : ""}. Move ${previous ? "one of them" : "it"} to ${file}.`);
			}
			let restore: PutBack = { result: "restored" };
			if (before.kind === "link") {
				try { symlinkSync(before.target, file); }
				catch (error) { restore = { result: (error as NodeJS.ErrnoException).code === "EEXIST" ? "occupied" : "failed", error }; }
			} else if (previous) restore = putBack(previous, file);
			if (restore.result === "restored") { rmSync(aside, { force: true }); return; }
			// Something new took the path while it was empty: it is kept, and neither file goes
			// back over it.
			if (restore.result === "occupied") throw unfinished(restore.error, `${file} already holds something else (another change made during the undo, or a partial copy the undo could not finish), which is kept`, aside);
			// The previous file could not be put back: the switch's write goes back instead,
			// rather than nothing at all, and the previous file stays beside it.
			const back = putBack(aside, file);
			throw unfinished(restore.error, back.result === "restored" ? `${file} holds the switch's write again`
				: back.result === "occupied" ? `${file} already holds something else (another change made during the undo, or a partial copy the undo could not finish), which is kept` : `${file} could not be restored either (${reason(back.error)})`,
				back.result === "restored" ? undefined : aside);
		},
	};
}
