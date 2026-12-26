import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PLUGIN_VERSION } from "./version.js";

export const events = {
	sessionStart: "SessionStart", userPromptSubmit: "UserPromptSubmit", stop: "Stop", sessionEnd: "SessionEnd",
	preToolUse: "PreToolUse", postToolUse: "PostToolUse", preCompact: "PreCompact", subagentStop: "SubagentStop",
};
export type HookApproval = "unknown" | "approved" | { state: "modified" | "untrusted"; skipped: string[] };
const names = new Set(Object.values(events));
const week = 7 * 86_400_000;

// The directory identity survives plugin upgrades and aliases. Never persist its name.
function profileKey(home: string) {
	const { dev, ino, birthtimeNs } = statSync(home, { bigint: true });
	if (!ino) throw new Error("No directory identity");
	return createHash("sha256").update(`codex-home:${dev}:${ino}:${birthtimeNs}`).digest("hex");
}

function observation<T>(home: string, mode: "write" | "read" | "correction", action: (db: DatabaseSync) => T): T {
	const write = mode === "write";
	if (write) mkdirSync(home, { recursive: true, mode: 0o700 });
	const file = join(home, "codex-approval-v1.sqlite");
	for (const suffix of ["", "-journal", "-wal", "-shm"]) {
		const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
		// A concurrent claim creates a rollback journal. Only a correction may
		// use the last committed snapshot, never a tool warning or another claim.
		if (!write && (suffix ? stat : !stat) && !(mode === "correction" && suffix === "-journal")) {
			throw new Error("Unavailable observation");
		}
		if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024)) throw new Error("Invalid observation file");
	}
	const db = new DatabaseSync(file, { readOnly: !write });
	try {
		db.exec("PRAGMA trusted_schema=OFF");
		if (write) db.exec("PRAGMA busy_timeout=250; BEGIN IMMEDIATE");
		if (mode === "correction") db.exec("PRAGMA busy_timeout=50; BEGIN");
		if (db.prepare("PRAGMA user_version").get()?.user_version !== 0) throw new Error("Unknown format");
		const objects = db.prepare("SELECT type, name FROM sqlite_schema LIMIT 2").all();
		if (objects.length && (objects.length !== 1 || objects[0]?.type !== "table" || objects[0].name !== "observations")) {
			throw new Error("Unknown schema");
		}
		if (write) db.exec(`CREATE TABLE IF NOT EXISTS observations(
			profile TEXT PRIMARY KEY, attempt TEXT, checked INTEGER, version TEXT, state TEXT, blocked TEXT
		) STRICT, WITHOUT ROWID`);
		const result = action(db);
		if (write) db.exec("COMMIT");
		return result;
	} finally { db.close(); }
}

function current(home: string, codexHome: string, mode: "read" | "correction" = "read") {
	try {
		const profile = profileKey(codexHome);
		const row = observation(home, mode, db => db.prepare("SELECT * FROM observations WHERE profile=?").get(profile));
		if (!row || Object.keys(row).length !== 6 || row.profile !== profile || row.version !== PLUGIN_VERSION) return;
		const { checked, attempt, state, blocked } = row;
		const now = Date.now();
		if (typeof checked !== "number" || !Number.isSafeInteger(checked) || checked <= 0 || checked > now || now - checked >= week ||
			typeof attempt !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(attempt) ||
			typeof blocked !== "string" || blocked.length > 256) return;
		const skipped: unknown = JSON.parse(blocked);
		if (!Array.isArray(skipped) || skipped.some(event => !names.has(event)) || new Set(skipped).size !== skipped.length) return;
		if (state !== "approved" && state !== "untrusted" && state !== "modified" && state !== "unknown") return;
		if ((state === "approved" || state === "unknown") !== (skipped.length === 0)) return;
		const status: HookApproval = state === "approved" || state === "unknown" ? state : { state, skipped };
		return { profile, attempt, checked, state, blocked, status };
	} catch { return; }
}

export function hasObservation(home: string, codexHome: string): boolean {
	return current(home, codexHome, "correction") !== undefined;
}

export function readApproval(home: string, codexHome: string): HookApproval | undefined {
	return current(home, codexHome)?.status;
}

/** Commit unknown before starting a probe. Reservation order wins even when
 * the clock ties. No transaction stays open while Codex answers. */
export function reserveCheck(home: string, codexHome: string): (answer: HookApproval) => void {
	try {
		const profile = profileKey(codexHome);
		const attempt = randomUUID();
		observation(home, "write", db => {
			const now = Date.now();
			db.prepare("DELETE FROM observations WHERE checked <= ?").run(now - week);
			db.prepare("INSERT OR REPLACE INTO observations VALUES (?,?,?,?,'unknown','[]')")
				.run(profile, attempt, now, PLUGIN_VERSION);
		});
		let finished = false;
		return answer => {
			if (finished) return;
			finished = true;
			publish(home, codexHome, attempt, answer);
		};
	} catch { return () => {}; }
}

/** SessionStart can follow a trust change even if it was already approved.
 * Other events must contradict the blocked list. Compare the validated row
 * again in the UPDATE so a concurrent reservation wins. */
export function claimRecheck(home: string, codexHome: string, event: string): string | undefined {
	if (!names.has(event)) return;
	const row = current(home, codexHome);
	if (!row || typeof row.status === "string") return;
	if (event !== "SessionStart" && !row.status.skipped.includes(event)) return;
	try {
		const attempt = randomUUID();
		return observation(home, "write", db => {
			const now = Date.now();
			const result = db.prepare(`UPDATE observations SET attempt=?, checked=?, state='unknown', blocked='[]'
				WHERE profile=? AND version=? AND attempt=? AND state=? AND blocked=? AND checked=? AND checked>? AND checked<=?`)
				.run(attempt, now, row.profile, PLUGIN_VERSION, row.attempt, row.state, row.blocked, row.checked, now - week, now);
			return result.changes === 1 ? attempt : undefined;
		});
	} catch { return; }
}

export function pending(home: string, codexHome: string, attempt: string): boolean {
	const row = current(home, codexHome);
	return row?.state === "unknown" && row.attempt === attempt;
}

export function publish(home: string, codexHome: string, attempt: string, answer: HookApproval) {
	if (answer === "unknown") return;
	const state = answer === "approved" ? answer : answer.state;
	const blocked = answer === "approved" ? [] : answer.skipped;
	try {
		const profile = profileKey(codexHome);
		observation(home, "write", db => {
			db.prepare("UPDATE observations SET state=?, blocked=? WHERE profile=? AND attempt=? AND version=? AND state='unknown'")
				.run(state, JSON.stringify(blocked), profile, attempt, PLUGIN_VERSION);
		});
	} catch { /* Leave unknown. Recording must never interrupt MCP or a hook. */ }
}
