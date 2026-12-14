import { chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, linkSync, lstatSync, openSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync, renameSync, rmSync } from "node:fs";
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
	const { pinned: _, ...project } = findProject(cwd);
	return project;
}
/** As resolveProject, and `pinned`: whether that .loom.yml has a `graph` key at all (`graph: ""`
 * and a bare `graph:` included), as opposed to holding only other settings. */
export function findProject(cwd: string): Project & { pinned: boolean } {
	if (!isAbsolute(cwd)) throw new Error("Loom needs an absolute project cwd.");
	const start = resolve(cwd);
	for (let dir = start; ; dir = dirname(dir)) {
		const file = join(dir, ".loom.yml");
		if (existsSync(file)) {
			const doc = readProjectFile(file);
			if (doc.graph != null && typeof doc.graph !== "string") throw new Error("Loom .loom.yml graph must be a string. Capture is paused until it is repaired.");
			return { cwd: start, file, graph: typeof doc.graph === "string" ? doc.graph.trim() || null : null, pinned: Object.hasOwn(doc, "graph") };
		}
		if (dirname(dir) === dir) return { cwd: start, file: null, graph: null, pinned: false };
	}
}

/** What one write of .loom.yml put at the path: the device and inode, bytes and permissions
 * of the file it renamed into place, taken from that file before the rename. */
export interface ProjectWrite { dev: bigint; ino: bigint; bytes: Buffer; mode: number }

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
			written = { dev: info.dev, ino: info.ino, bytes, mode: Number(info.mode & 0o7777n) };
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
/** A file's identity: its inode number on its device. The number alone is not enough: a
 * file on another filesystem (one bind-mounted over the path) can carry the same one. */
type Id = { dev: bigint; ino: bigint };
const same = (info: Id, id: Id) => info.dev === id.dev && info.ino === id.ino;
function holds(path: string, write: ProjectWrite): Held {
	let info;
	try { info = lstatSync(path, { bigint: true }); } catch (error) { return { error }; }
	if (!info.isFile() || !same(info, write) || Number(info.mode & 0o7777n) !== write.mode) return "no";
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
/** What keeps the inode put back at the path alive until the copies beside it are released:
 * a scratch hard link of this undo's own, or a descriptor opened on the copy while the call
 * that wrote it still held it. While it is alive no new file can be given that inode's
 * number, so the path naming that number is the path naming that very file. */
type Anchor = { link: string } | { fd: number };
/** How putting a file back at the path went. "restored": the path names `id`, what this
 * call put there (checked after it was put there, while `anchor` kept it alive), `from`
 * itself is still on disk for the caller to delete, `anchor` is the caller's to drop once it
 * has checked the path for the last time (see release), and `left` names a scratch name of
 * this call's that could not be removed. "occupied": something else already was at the path,
 * which is kept, and nothing was created. "displaced": the copy was put there, but by the
 * check the path could not be confirmed to name it (something replaced it, it could not be
 * inspected, or a symlink made in place cannot be told from another with the same target):
 * nothing is deleted. "partial": this call created the path (an exclusive copy) but could not
 * finish or close it, so the path holds that copy, finished or not, or whatever replaced it
 * since; it is kept, and nothing may be moved onto it. "failed": nothing was created at the
 * path, and `from` stays on disk. Every result but "restored" names, in its error, a scratch
 * name of this call's that could not be removed. */
type PutBack = { result: "restored"; id: Id; anchor: Anchor; left?: string } | { result: "occupied" | "displaced" | "partial" | "failed"; error: unknown };
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;
/** Linux's link() makes a second name for a symlink itself. Elsewhere (macOS, the BSDs) it
 * follows the symlink and would link the file it points to, so a symlink is never linked there. */
const LINKS_SYMLINKS = process.platform === "linux";
/** Whether `file` names the inode `id` (device and number), put there by this undo (a
 * regular file, or a symlink: a hard link to one is the same symlink): nothing when it does,
 * else why not. An inode number is that file only while something keeps the file alive (see
 * Anchor), and only on its own device: another filesystem can give a file the same number. */
function confirm(file: string, id: Id): { error: unknown } | undefined {
	try {
		const info = lstatSync(file, { bigint: true });
		if (same(info, id) && !info.isDirectory()) return undefined;
		return { error: new Error(`something else replaced the copy put back at ${file}`) };
	} catch (error) { return { error }; }
}
/** Removes a scratch name of this undo's own; when that fails, the name and why. */
function unlinkScratch(path: string): string | undefined {
	try { rmSync(path, { force: true }); return undefined; } catch (error) { return `${path} (${reason(error)})`; }
}
/** Lets go of an anchor; a scratch name that could not be removed, and why. */
function drop(anchor: Anchor): string | undefined {
	if ("link" in anchor) return unlinkScratch(anchor.link);
	try { closeSync(anchor.fd); } catch { /* a read-only descriptor: nothing was written through it */ }
	return undefined;
}
/** `back`, naming a scratch name of this call's that could not be removed. */
function naming(back: PutBack, left: string | undefined): PutBack {
	if (!left) return back;
	if (back.result === "restored") return { ...back, left: back.left ? `${back.left} and ${left}` : left };
	return { result: back.result, error: new Error(`${reason(back.error)}; a scratch link is left at ${left}, which can be removed`) };
}
/** Creates a symlink to `target` at `file`, never over anything there, and checks that the
 * path is that very symlink afterwards. Where links to a symlink can be made (Linux), the
 * symlink is made under a fresh scratch name, its inode taken there, and linked to the path,
 * which then has to name that inode and point to `target`; the scratch name is the anchor.
 * Once that link is made, nothing that follows makes the result "failed" or "occupied": the
 * path holds a link this call made, confirmed or not. A symlink made at the path in place
 * cannot be told from another one with the same target that replaced it, so it is never
 * confirmed: the result is "displaced", and the caller keeps its copies. */
function placeLink(target: string, file: string): PutBack {
	let left: string | undefined;
	if (LINKS_SYMLINKS) {
		const scratch = `${file}.${randomUUID()}.link`;
		try { symlinkSync(target, scratch); } catch (error) { return { result: "failed", error }; }
		let linked: PutBack | undefined;
		let id: Id | undefined;
		try { const info = lstatSync(scratch, { bigint: true }); id = { dev: info.dev, ino: info.ino }; } catch (error) { linked = { result: "failed", error }; }
		if (id !== undefined) {
			let made = false;
			try { linkSync(scratch, file); made = true; }
			catch (error) { linked = { result: errno(error) === "EEXIST" ? "occupied" : "failed", error }; }
			if (made) {
				const off = confirm(file, id);
				let points: string | { error: unknown } = off ?? "";
				if (!off) { try { points = readlinkSync(file); } catch (error) { points = { error }; } }
				if (points === target) return { result: "restored", id, anchor: { link: scratch } };
				linked = { result: "displaced", error: typeof points === "string" ? new Error(`the symlink put back at ${file} does not point to ${target}`) : points.error };
			}
		}
		left = unlinkScratch(scratch);
		// No link could be made (a filesystem without hard links): the symlink is made in place.
		if (linked && linked.result !== "failed") return naming(linked, left);
	}
	try { symlinkSync(target, file); }
	catch (error) { return naming({ result: errno(error) === "EEXIST" ? "occupied" : "failed", error }, left); }
	try {
		const same = lstatSync(file).isSymbolicLink() && readlinkSync(file) === target;
		return naming({ result: "displaced", error: new Error(same ? `${file} points to ${target} again, but whether it is the symlink the undo made could not be confirmed` : `something else replaced the symlink put back at ${file}`) }, left);
	} catch (error) { return naming({ result: "displaced", error }, left); }
}
/** Puts `from` back at `file` without ever replacing anything that is there: a hard link,
 * or where there are none (a filesystem without them), a copy created exclusively (a
 * symlink recreated, a regular file opened with O_EXCL and written). Nothing is checked
 * first and then replaced: every step that creates the path fails on one that exists.
 * What was put there is checked afterwards to still be at the path, while an anchor keeps
 * it alive: a scratch hard link of `from` made before the link to the path, or, for an
 * exclusive copy, a second descriptor opened through the writing one (never by the path)
 * while it still held the copy. `from` is never deleted here (see PutBack). */
function putBack(from: string, file: string): PutBack {
	let info;
	try { info = lstatSync(from, { bigint: true }); } catch (error) { return { result: "failed", error }; }
	const relink = (): PutBack => {
		let target: string;
		try { target = readlinkSync(from); } catch (error) { return { result: "failed", error }; }
		return placeLink(target, file);
	};
	if (info.isSymbolicLink() && !LINKS_SYMLINKS) return relink();
	const anchor = `${file}.${randomUUID()}.anchor`;
	let id: Id | undefined, failure: unknown, left: string | undefined;
	try { linkSync(from, anchor); } catch (error) { failure = error; }
	if (failure === undefined) {
		try { const held = lstatSync(anchor, { bigint: true }); id = { dev: held.dev, ino: held.ino }; linkSync(from, file); }
		catch (error) { failure = error; }
		if (failure === undefined) {
			const off = confirm(file, id as Id);
			if (!off) return { result: "restored", id: id as Id, anchor: { link: anchor } };
			return naming({ result: "displaced", error: off.error }, unlinkScratch(anchor));
		}
		left = unlinkScratch(anchor);
		if (id !== undefined && errno(failure) === "EEXIST") return naming({ result: "occupied", error: failure }, left);
	}
	if (info.isSymbolicLink()) return naming(relink(), left);
	if (!info.isFile()) return naming({ result: "failed", error: failure }, left);
	return naming(copy(from, file, Number(info.mode & 0o7777n)), left);
}
/** The exclusive copy of putBack: `file` is created with O_EXCL, written, and given `mode`.
 * Before the writing descriptor is closed, a second one is opened on the copy it holds: it is
 * the anchor. That one is opened through the writing descriptor itself (/proc/self/fd on
 * Linux, /dev/fd elsewhere), never by the path, so whatever replaced the copy at the path (a
 * FIFO or a device, which an open could wait on even with O_NONBLOCK) is never opened; the
 * path is then checked by lstat to still name that copy. Opening through /proc/self/fd checks
 * the copy's permissions again, so the writing descriptor first gives it 0600 whatever the
 * umask left (a umask can leave the owner without read). `mode` is set through the writing
 * descriptor after the attempt to open the anchor, whether that open succeeded or failed: a
 * failed open does not stop it, and the copy then keeps `mode` but is reported "displaced"
 * because nothing holds it. A failure to set either mode is named in the "partial" result. */
const PIN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0);
const fdPath = (fd: number) => process.platform === "linux" ? `/proc/self/fd/${fd}` : `/dev/fd/${fd}`;
function copy(from: string, file: string, mode: number): PutBack {
	let fd: number;
	// Read and write: /dev/fd opens only with access the descriptor already has.
	try { fd = openSync(file, "wx+", 0o600); }
	catch (cause) { return { result: errno(cause) === "EEXIST" ? "occupied" : "failed", error: cause }; }
	// From here the path is this call's own copy. A write that fails part way leaves it there
	// (it is not removed by name, which could remove a newcomer), and so does a close that
	// fails, which never replaces an earlier failure: either is "partial", never "failed",
	// so no one is told to move a saved copy onto it. `from` stays whole.
	let failure: unknown, id: Id | undefined, pin: number | undefined, unpinned: unknown;
	try {
		fchmodSync(fd, 0o600);
		writeFileSync(fd, readFileSync(from));
		const info = fstatSync(fd, { bigint: true });
		id = { dev: info.dev, ino: info.ino };
		try { pin = openSync(fdPath(fd), PIN_FLAGS); } catch (error) { unpinned = error; }
		fchmodSync(fd, mode);
	} catch (cause) { failure = cause; }
	try { closeSync(fd); } catch (cause) { failure ??= cause; }
	const unpin = (back: PutBack): PutBack => { if (pin !== undefined) drop({ fd: pin }); return back; };
	if (failure !== undefined || id === undefined) return unpin({ result: "partial", error: failure });
	if (pin === undefined) return { result: "displaced", error: unpinned };
	try { const held = fstatSync(pin, { bigint: true }); if (!held.isFile() || !same(held, id)) return unpin({ result: "displaced", error: new Error(`something else replaced the copy put back at ${file}`) }); }
	catch (error) { return unpin({ result: "displaced", error }); }
	const off = confirm(file, id);
	if (off) return unpin({ result: "displaced", error: off.error });
	return { result: "restored", id, anchor: { fd: pin } };
}
const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
/** What a copy beside the path held, read before it is deleted so it can be made again. */
type Saved = { link: string } | { bytes: Buffer; mode: number };
function capture(path: string): Saved | { error: unknown } {
	try {
		const info = lstatSync(path);
		if (info.isSymbolicLink()) return { link: readlinkSync(path) };
		if (info.isFile()) return { bytes: readFileSync(path), mode: info.mode & 0o7777 };
		return { error: new Error(`${path} is no longer a file`) };
	} catch (error) { return { error }; }
}
/** Makes a deleted copy again, exclusively; the error when that fails. */
function recreate(path: string, saved: Saved): unknown {
	try {
		if ("link" in saved) symlinkSync(saved.link, path);
		else { writeFileSync(path, saved.bytes, { flag: "wx", mode: saved.mode }); chmodSync(path, saved.mode); }
		return undefined;
	} catch (error) { return error ?? new Error("unknown error"); }
}

/** What is at `file` now, so that a write made after this can be undone: `written()` with
 * what the write put there once it has landed, `undo()` to put back what was there (a
 * regular file's bytes and permissions, a symlink, or nothing). Undo changes nothing when
 * the path no longer holds exactly what was written, so an edit made since by someone else
 * (a rewrite in place, a chmod, a replacement) is never clobbered; when what the path holds
 * cannot be inspected, it still saves the previous file beside it and throws naming it: the file is first moved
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
			if (ours === undefined) return;
			// A change seen at the path is kept. One that could not be told is not taken as a
			// change: the previous file still goes on disk, and undo throws naming it.
			const first = holds(file, ours);
			if (first === "no") return;
			const unchecked = first === "yes" ? undefined : first.error;
			// The previous file goes on disk first, so no moment leaves its bytes only in memory.
			let previous: string | undefined;
			if (before.kind === "file") {
				previous = `${file}.${randomUUID()}.previous`;
				try { writeFileSync(previous, before.bytes, { flag: "wx", mode: before.mode }); chmodSync(previous, before.mode); }
				catch (error) {
					const at = unchecked === undefined ? `${file} still holds the switch's write` : `what ${file} holds could not be checked (${reason(unchecked)})`;
					try { rmSync(previous, { force: true }); }
					catch { throw new Error(`.loom.yml could not be put back (${reason(error)}): ${at}; a partial copy of the file it replaced is left at ${previous}, which can be removed.`); }
					if (unchecked === undefined) throw error;
					throw new Error(`.loom.yml could not be put back (${reason(error)}): ${at}, and the file it replaced could not be saved beside it.`);
				}
			}
			const replaced = previous ? `the file it replaced is kept at ${previous}`
				: before.kind === "link" ? `the symlink it replaced pointed to ${before.target}` : undefined;
			if (unchecked !== undefined) throw new Error(`.loom.yml could not be put back (${reason(unchecked)}): what ${file} holds could not be checked, so nothing was changed there${replaced ? `; ${replaced}` : before.kind === "missing" ? "; there was no .loom.yml before the switch" : ""}.`);
			/** Deletes copies no longer needed once the path holds what it should. One that
			 * cannot be deleted is named, and the path is said to be done. */
			const discard = (done: string, ...paths: Array<string | undefined>) => {
				const left: string[] = [];
				for (const path of paths) if (path) { try { rmSync(path, { force: true }); } catch (error) { left.push(`${path} (${reason(error)})`); } }
				if (left.length) throw new Error(`.loom.yml ${done}, but ${left.join(" and ")} could not be removed; remove ${left.length > 1 ? "them" : "it"}.`);
			};
			/** The path holds what undo put back there, as `holding` tells (nothing while it does,
			 * else why not): each copy beside it is deleted only while it still does, checked
			 * before every deletion and after the last, while `anchor` keeps what was put back
			 * alive, so an inode number seen at the path is that file and no newcomer given the
			 * same number. The anchor is dropped only after the last check. When the path no
			 * longer holds it, the copies deleted so far are made again from what was read of
			 * them, and undo throws naming every copy (the previous file, when it is not one of
			 * them, and a previous symlink's target), saying which could not be made again, and
			 * which stay on disk; a copy that cannot be read is not deleted. `scratch` names a
			 * scratch name the put-back could not remove (see PutBack): it is named whichever way
			 * this ends. Returns the copies (and scratch names) left undeleted. */
			const release = (holding: () => { error: unknown } | undefined, first: unknown, copies: Array<[label: string, path: string | undefined]>,
				anchor?: Anchor, scratch?: string, goneAt = `${file} no longer holds what the undo put back there, and whatever is there now is kept`): string[] => {
				const kept = copies.filter((copy): copy is [string, string] => copy[1] !== undefined);
				const gone: Array<{ path: string; saved: Saved }> = [];
				const left: string[] = [];
				let held = anchor;
				const unpin = () => { const scratch = held && drop(held); held = undefined; return scratch; };
				const still = () => {
					const now = holding();
					if (now === undefined) return;
					const dropped = unpin();
					const failed = new Map(gone.map(({ path, saved }) => [path, recreate(path, saved)] as const));
					const parts = kept.map(([label, path]) => failed.get(path) !== undefined
						? `${label} was deleted from ${path} and could not be made again there (${reason(failed.get(path))})` : `${label} is kept at ${path}`);
					const stay = kept.filter(([, path]) => failed.get(path) === undefined).map(([, path]) => path);
					if (previous && !kept.some(([, path]) => path === previous)) { parts.push(`the file it replaced is kept at ${previous}`); stay.push(previous); }
					if (before.kind === "link") parts.push(`the symlink it replaced pointed to ${before.target}`);
					for (const name of [dropped, scratch]) if (name) parts.push(`a scratch link is left at ${name}, which can be removed`);
					throw new Error(`.loom.yml could not be put back (${first !== undefined ? `${reason(first)}; then ` : ""}${reason(now.error)}): ${goneAt}; ${parts.join("; ")}.`
						+ (stay.length ? ` ${stay.join(" and ")} ${stay.length > 1 ? "stay where they are" : "stays where it is"}: nothing was moved onto what is at ${file}.` : ` Nothing was moved onto what is at ${file}.`));
				};
				for (const [, path] of kept) {
					const saved = capture(path);
					if ("error" in saved) { left.push(`${path} (${reason(saved.error)})`); continue; }
					still();
					try { rmSync(path, { force: true }); gone.push({ path, saved }); } catch (error) { left.push(`${path} (${reason(error)})`); }
				}
				still();
				const dropped = unpin();
				if (dropped) left.push(dropped);
				if (scratch) left.push(scratch);
				return left;
			};
			/** What a "restored" put-back holds: its inode at the path. */
			const at = (back: { id: Id }) => () => confirm(file, back.id);
			const settle = (back: { id: Id; anchor: Anchor; left?: string }, done: string, copies: Array<[string, string | undefined]>) => {
				const left = release(at(back), undefined, copies, back.anchor, back.left);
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
			const lost = (back: { error: unknown }) => `${file} could not be confirmed to hold the copy the undo put there (${reason(back.error)}); whatever is there now is kept`;
			const partial = (back?: { error: unknown }) => `${file} holds a copy the undo created but could not finish${back ? ` (${reason(back.error)})` : ""}, or whatever replaced it since, which is kept`;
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
					if (check === "no") {
						settle(back, "holds again the change made to it during the undo",
							[["a change made to it during the undo", aside], ["the file the switch replaced", previous]]);
						return;
					}
					// The aside is a second name of what is at the path again. A failure to delete
					// it never replaces this error, which names the previous file or symlink target;
					// neither does a failed check, whose error names them too.
					const left = release(at(back), check.error, [["what was at it during the undo", aside]], back.anchor, back.left);
					throw new Error(`.loom.yml could not be put back (${reason(check.error)}): what was at ${file} during the undo could not be checked, so it was put back there unchanged`
						+ `${left.length ? `; a second copy of it is left at ${left.join(" and ")}, which can be removed` : ""}${replaced ? `; ${replaced}` : ""}.`);
				}
				const where = back.result === "occupied" ? `; ${taken}` : back.result === "displaced" ? `; ${lost(back)}` : back.result === "partial" ? `; ${partial()}` : "";
				throw new Error(`.loom.yml could not be put back (${reason(back.error)}): ${check === "no" ? "a change made to it during the undo" : "what was at it during the undo"} is kept at ${aside}${where}${replaced ? `; ${replaced}` : ""}.`
					+ (back.result === "failed" ? ` Move ${previous ? "one of them" : "it"} to ${file}.` : ` ${previous ? "Both copies stay" : "That copy stays"} where ${previous ? "they are" : "it is"}: nothing was moved onto what is at ${file}.`));
			}
			if (before.kind === "missing") {
				// The path is empty again, as before the switch: the write set aside is deleted only
				// while nothing has been created there since, checked before and after.
				const absent = () => {
					try { lstatSync(file); return { error: new Error(`something was created at ${file} during the undo`) }; }
					catch (error) { return errno(error) === "ENOENT" ? undefined : { error }; }
				};
				const left = release(absent, undefined, [["the switch's write", aside]], undefined, undefined,
					`${file}, where there was no .loom.yml before the switch, holds something else now (or could not be checked), which is kept`);
				if (left.length) throw new Error(`.loom.yml was put back as it was before the switch, but ${left.join(" and ")} could not be removed; remove it.`);
				return;
			}
			const restore = before.kind === "link" ? placeLink(before.target, file) : putBack(previous as string, file);
			if (restore.result === "restored") {
				settle(restore, "was put back as it was before the switch", [["the switch's write", aside], ["the file it replaced", previous]]);
				return;
			}
			// Something new took the path while it was empty, or replaced what was put back, or
			// the copy could not be finished: it is kept, and neither file goes back over it.
			if (restore.result === "occupied") throw unfinished(restore.error, taken, aside, false);
			if (restore.result === "displaced") throw unfinished(restore.error, lost(restore), aside, false);
			if (restore.result === "partial") throw unfinished(restore.error, partial(), aside, false);
			// The previous file could not be put back: the switch's write goes back instead,
			// rather than nothing at all, and the previous file stays beside it.
			const back = putBack(aside, file);
			if (back.result === "restored") {
				// The aside is deleted only while the path still names the write put back (see
				// release); when it no longer does, the aside is made again and named, and the
				// write is not said to be back.
				const left = release(at(back), restore.error, [["the switch's write", aside]], back.anchor, back.left);
				if (left.length) throw unfinished(restore.error, `${file} holds the switch's write again, and ${left.join(" and ")} could not be removed`, undefined, false);
				throw unfinished(restore.error, `${file} holds the switch's write again`, undefined, false);
			}
			throw unfinished(restore.error, back.result === "occupied" ? `${taken} (${reason(back.error)})` : back.result === "displaced" ? lost(back)
				: back.result === "partial" ? partial(back) : `${file} could not be restored either (${reason(back.error)})`, aside, back.result === "failed");
		},
	};
}
