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

/** What is at `file` now, so that a write made after this can be undone: `written()` with
 * what the write put there once it has landed, `undo()` to put back what was there (a
 * regular file's bytes and permissions, a symlink, or nothing). Undo changes nothing when
 * the path no longer holds exactly what was written, so an edit made since by someone else
 * (a rewrite in place, a chmod, a replacement) is never clobbered: the file is first moved
 * aside in one step, checked there, and put back without replacing anything that appeared
 * at the path meanwhile when it is not ours; what was there before is put back the same
 * way, never over a newcomer. */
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
			const aside = `${file}.${randomUUID()}.undo`;
			try { renameSync(file, aside); } catch { return; }
			if (!holds(aside, ours)) {
				// Changed between the check and the move: put it back, unless something new is
				// at the path by now, in which case it stays beside it rather than be lost.
				try { linkSync(aside, file); rmSync(aside, { force: true }); } catch { /* kept at `aside` */ }
				return;
			}
			try {
				if (before.kind === "link") symlinkSync(before.target, file);
				else if (before.kind === "file") {
					const temporary = `${file}.${randomUUID()}.tmp`;
					try {
						writeFileSync(temporary, before.bytes, { flag: "wx", mode: before.mode }); chmodSync(temporary, before.mode);
						linkSync(temporary, file);
					} finally { rmSync(temporary, { force: true }); }
				}
			} catch (error) {
				// Something new took the path while it was empty: it is kept. Any other failure
				// leaves the switch's write where it was rather than nothing at all.
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") { try { linkSync(aside, file); } catch { /* path taken */ } throw error; }
			} finally { rmSync(aside, { force: true }); }
		},
	};
}
