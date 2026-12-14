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

/** What `path` holds against what `write` put there: "yes" for the same regular file,
 * bytes and permissions; "no" when the path was seen to hold something else (an edit in
 * place, a chmod, a replacement, a directory); `{ error }` when that could not be told (the
 * path is gone, or reading it failed), which is never taken as someone else's change. */
type Held = "yes" | "no" | { error: unknown };
function holds(path: string, write: ProjectWrite): Held {
	let info;
	try { info = lstatSync(path, { bigint: true }); } catch (error) { return { error }; }
	if (!info.isFile() || info.ino !== write.ino || Number(info.mode & 0o7777n) !== write.mode) return "no";
	try { return readFileSync(path).equals(write.bytes) ? "yes" : "no"; } catch (error) { return { error }; }
}

/** Moves the non-directory at `file` to a fresh `aside` path in one step. The aside name is
 * first taken by an empty placeholder file: renaming a directory onto a file fails, so a
 * directory that appeared at `file` (not something this switch wrote) is never moved.
 * When nothing was moved, `placeholder` says whether the placeholder had been created (the
 * rename failed) or not (nothing was attempted at `file`), and `left` whether that empty
 * placeholder is still at `aside` because removing it failed too. */
function moveAside(file: string, aside: string): { moved: true } | { moved: false; placeholder: boolean; left: boolean; error: unknown } {
	try { writeFileSync(aside, "", { flag: "wx", mode: 0o600 }); }
	catch (error) { return { moved: false, placeholder: false, left: false, error }; }
	try { renameSync(file, aside); return { moved: true }; }
	catch (error) {
		let left = false;
		try { rmSync(aside, { force: true }); } catch { left = true; }
		return { moved: false, placeholder: true, left, error };
	}
}
/** How putting a file back at the path went. "restored": `from` is at the path (checked
 * after it was put there: the same inode, or a symlink with the same target), and `from`
 * itself is still on disk for the caller to delete. "occupied": something else already
 * was at the path, which is kept, and `from` stays on disk. "displaced": the copy was put
 * there, but by the check the path no longer names it (something replaced it, or it could
 * not be inspected): nothing is deleted. "failed": `from` stays on disk, and the path may
 * be empty or hold a partial copy that this call created. */
type PutBack = { result: "restored" } | { result: "occupied" | "displaced" | "failed"; error: unknown };
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;
/** Whether `file` names the inode `ino` (a regular file put there by this undo). */
function names(file: string, ino: bigint): PutBack {
	try {
		const info = lstatSync(file, { bigint: true });
		if (info.isFile() && info.ino === ino) return { result: "restored" };
		return { result: "displaced", error: new Error(`something else replaced the copy put back at ${file}`) };
	} catch (error) { return { result: "displaced", error }; }
}
/** Creates a symlink to `target` at `file`, never over anything there, and checks that
 * the path still is that symlink afterwards. */
function placeLink(target: string, file: string): PutBack {
	try { symlinkSync(target, file); }
	catch (error) { return { result: errno(error) === "EEXIST" ? "occupied" : "failed", error }; }
	try {
		if (lstatSync(file).isSymbolicLink() && readlinkSync(file) === target) return { result: "restored" };
		return { result: "displaced", error: new Error(`something else replaced the symlink put back at ${file}`) };
	} catch (error) { return { result: "displaced", error }; }
}
/** Puts `from` back at `file` without ever replacing anything that is there: a hard link,
 * or where there are none (a filesystem without them), a copy created exclusively (a
 * symlink recreated, a regular file opened with O_EXCL and written). Nothing is checked
 * first and then replaced: every step that creates the path fails on one that exists.
 * What was put there is checked afterwards to still be at the path; `from` is never
 * deleted here (see PutBack). */
function putBack(from: string, file: string): PutBack {
	try {
		linkSync(from, file);
		let ino: bigint;
		try { ino = lstatSync(from, { bigint: true }).ino; } catch (error) { return { result: "displaced", error }; }
		return names(file, ino);
	} catch (error) {
		if (errno(error) === "EEXIST") return { result: "occupied", error };
		let info;
		try { info = lstatSync(from); } catch (cause) { return { result: "failed", error: cause }; }
		if (info.isSymbolicLink()) {
			let target: string;
			try { target = readlinkSync(from); } catch (cause) { return { result: "failed", error: cause }; }
			return placeLink(target, file);
		}
		if (!info.isFile()) return { result: "failed", error };
		let fd: number;
		try { fd = openSync(file, "wx", info.mode & 0o7777); }
		catch (cause) { return { result: errno(cause) === "EEXIST" ? "occupied" : "failed", error: cause }; }
		// A write that fails part way leaves this call's own partial copy at the path (it
		// is not removed by name, which could remove a newcomer); `from` stays whole. A
		// close that fails is a failure of its own, and never replaces an earlier one.
		let failure: unknown, ino: bigint | undefined;
		try { writeFileSync(fd, readFileSync(from)); fchmodSync(fd, info.mode & 0o7777); ino = fstatSync(fd, { bigint: true }).ino; }
		catch (cause) { failure = cause; }
		try { closeSync(fd); } catch (cause) { failure ??= cause; }
		if (failure !== undefined || ino === undefined) return { result: "failed", error: failure };
		return names(file, ino);
	}
}
const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

/** What is at `file` now, so that a write made after this can be undone: `written()` with
 * what the write put there once it has landed, `undo()` to put back what was there (a
 * regular file's bytes and permissions, a symlink, or nothing). Undo changes nothing when
 * the path no longer holds exactly what was written, so an edit made since by someone else
 * (a rewrite in place, a chmod, a replacement) is never clobbered: the file is first moved
 * aside in one step (never a directory: see moveAside), checked there, and put back without
 * replacing anything that appeared at the path meanwhile when it is not ours; what was there
 * before is put back the same way, never over a newcomer (see putBack), and checked to be
 * at the path before the other copy is deleted. A previous regular file is on disk before
 * the write is moved aside, and is deleted only once the path holds it again, or was seen
 * to hold again the change of someone else that replaced the write. Undo returns only then;
 * in every other case it throws naming every file it left beside the path (and a previous
 * symlink's target), and deletes none of them. It never tells anyone to move a saved copy
 * onto something that is at the path. */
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
			if (ours === undefined || holds(file, ours) !== "yes") return;
			// The previous file goes on disk first, so no moment leaves its bytes only in memory.
			let previous: string | undefined;
			if (before.kind === "file") {
				previous = `${file}.${randomUUID()}.previous`;
				try { writeFileSync(previous, before.bytes, { flag: "wx", mode: before.mode }); chmodSync(previous, before.mode); }
				catch (error) {
					try { rmSync(previous, { force: true }); }
					catch { throw new Error(`.loom.yml could not be put back (${reason(error)}): ${file} still holds the switch's write; a partial copy of the file it replaced is left at ${previous}, which can be removed.`); }
					throw error;
				}
			}
			const replaced = previous ? `the file it replaced is kept at ${previous}`
				: before.kind === "link" ? `the symlink it replaced pointed to ${before.target}` : undefined;
			/** Deletes copies no longer needed once the path holds what it should. One that
			 * cannot be deleted is named, and the path is said to be done. */
			const discard = (done: string, ...paths: Array<string | undefined>) => {
				const left: string[] = [];
				for (const path of paths) if (path) { try { rmSync(path, { force: true }); } catch (error) { left.push(`${path} (${reason(error)})`); } }
				if (left.length) throw new Error(`.loom.yml ${done}, but ${left.join(" and ")} could not be removed; remove ${left.length > 1 ? "them" : "it"}.`);
			};
			/** Undo could not finish: what is at the path, which copies stay beside it, and,
			 * only when nothing someone else made can be at the path, where to move one. */
			const unfinished = (cause: unknown, at: string, aside: string | undefined, move: boolean) => {
				const copies = [aside, previous].filter(Boolean);
				return new Error(`.loom.yml could not be put back (${reason(cause)}): ${at}`
					+ `${aside ? `; the switch's write is kept at ${aside}` : ""}${replaced ? `; ${replaced}` : ""}.`
					+ (move && copies.length ? ` Move ${copies.length > 1 ? "one of them" : "it"} to ${file}.`
						: move && before.kind === "link" ? ` Recreate that symlink at ${file}.`
						: copies.length ? ` ${copies.length > 1 ? "Both copies stay" : "That copy stays"} where ${copies.length > 1 ? "they are" : "it is"}: nothing was moved onto what is at ${file}.` : ""));
			};
			const taken = `${file} already holds something else (another change made during the undo, or a partial copy the undo could not finish), which is kept`;
			const lost = (back: { error: unknown }) => `${file} no longer holds the copy the undo put there (${reason(back.error)}); whatever is there now is kept`;
			const aside = `${file}.${randomUUID()}.undo`;
			const move = moveAside(file, aside);
			if (!move.moved) {
				// Nothing was moved. A directory or another change seen at the path since the
				// check is kept, as at the check; while the write is still there, when no
				// placeholder could be made, or when the path could not be inspected, the
				// previous file stays on disk.
				const now = holds(file, ours);
				const attempt = move.left ? `an empty placeholder is left at ${aside}` : `the undo tried to set the write aside at ${aside}`;
				if (move.placeholder && now === "no" && !move.left) { discard("was changed since the switch, and that change is kept", previous); return; }
				const at = now === "yes" ? `${file} still holds the switch's write`
					: now === "no" ? `${file} was changed since the switch, and that change is kept`
					: `what ${file} holds could not be checked (${reason(now.error)})`;
				throw unfinished(move.error, `${at}; ${move.placeholder ? attempt : `the undo could not create its placeholder at ${aside}`}`, undefined, false);
			}
			const check = holds(aside, ours);
			if (check !== "yes") {
				// Changed between the check and the move, or not checkable there: put it back.
				// When that fails, or something new is at the path by now, it stays beside it
				// rather than be lost; the previous file is kept unless the change was seen.
				const back = putBack(aside, file);
				if (back.result === "restored") {
					if (check === "no") { discard("holds again the change made to it during the undo", aside, previous); return; }
					discard("holds again what was there during the undo", aside);
					throw new Error(`.loom.yml could not be put back (${reason(check.error)}): what was at ${file} during the undo could not be checked, so it was put back there unchanged${replaced ? `; ${replaced}` : ""}.`);
				}
				const where = back.result === "occupied" ? `; ${taken}` : back.result === "displaced" ? `; ${lost(back)}` : "";
				throw new Error(`.loom.yml could not be put back (${reason(back.error)}): ${check === "no" ? "a change made to it during the undo" : "what was at it during the undo"} is kept at ${aside}${where}${replaced ? `; ${replaced}` : ""}.`
					+ (back.result === "failed" ? ` Move ${previous ? "one of them" : "it"} to ${file}.` : ` ${previous ? "Both copies stay" : "That copy stays"} where ${previous ? "they are" : "it is"}: nothing was moved onto what is at ${file}.`));
			}
			let restore: PutBack = { result: "restored" };
			if (before.kind === "link") restore = placeLink(before.target, file);
			else if (previous) restore = putBack(previous, file);
			if (restore.result === "restored") { discard("was put back as it was before the switch", aside, previous); return; }
			// Something new took the path while it was empty, or replaced what was put back: it
			// is kept, and neither file goes back over it.
			if (restore.result === "occupied") throw unfinished(restore.error, taken, aside, false);
			if (restore.result === "displaced") throw unfinished(restore.error, lost(restore), aside, false);
			// The previous file could not be put back: the switch's write goes back instead,
			// rather than nothing at all, and the previous file stays beside it.
			const back = putBack(aside, file);
			if (back.result === "restored") {
				try { rmSync(aside, { force: true }); }
				catch (error) { throw unfinished(restore.error, `${file} holds the switch's write again, and a second copy of it could not be removed (${reason(error)})`, aside, false); }
				throw unfinished(restore.error, `${file} holds the switch's write again`, undefined, false);
			}
			throw unfinished(restore.error, back.result === "occupied" ? taken : back.result === "displaced" ? lost(back)
				: `${file} could not be restored either (${reason(back.error)})`, aside, back.result === "failed");
		},
	};
}
