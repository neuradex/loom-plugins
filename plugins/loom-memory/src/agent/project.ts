import { chmodSync, existsSync, lstatSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync, renameSync, rmSync } from "node:fs";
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

/** Edit the YAML document, preserving comments and unrelated settings. */
export function writeProjectGraph(file: string, graph: string | null): void {
	if (existsSync(file)) readProjectFile(file);
	const source = existsSync(file) ? readFileSync(file, "utf8") : "";
	const doc = parseDocument(source);
	if (doc.errors.length) throw new Error("Repair .loom.yml before switching graphs.");
	doc.set("graph", graph ?? "");
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, doc.toString(), { flag: "wx", mode: existsSync(file) ? statSync(file).mode & 0o777 : 0o644 });
		renameSync(temporary, file);
	} finally { rmSync(temporary, { force: true }); }
}

/** What is at `file` now, so that a write made after this can be undone: `written()` once
 * the write has landed, `undo()` to put back what was there (a regular file's bytes and
 * permissions, a symlink, or nothing). Undo changes nothing when the path no longer holds
 * what was written, so a later edit by someone else is never clobbered. */
export function projectFileSnapshot(file: string): { written(): void; undo(): void } {
	let before: { kind: "missing" } | { kind: "link"; target: string } | { kind: "file"; bytes: Buffer; mode: number };
	try {
		const info = lstatSync(file);
		before = info.isSymbolicLink() ? { kind: "link", target: readlinkSync(file) } : { kind: "file", bytes: readFileSync(file), mode: info.mode & 0o7777 };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		before = { kind: "missing" };
	}
	let ours: bigint | undefined;
	return {
		written() { ours = lstatSync(file, { bigint: true }).ino; },
		undo() {
			if (ours === undefined) return;
			const now = (() => { try { return lstatSync(file, { bigint: true }); } catch { return undefined; } })();
			if (!now || now.ino !== ours) return;
			if (before.kind === "missing") { rmSync(file, { force: true }); return; }
			const temporary = `${file}.${randomUUID()}.tmp`;
			try {
				if (before.kind === "link") symlinkSync(before.target, temporary);
				else { writeFileSync(temporary, before.bytes, { flag: "wx", mode: before.mode }); chmodSync(temporary, before.mode); }
				renameSync(temporary, file);
			} finally { rmSync(temporary, { force: true }); }
		},
	};
}
