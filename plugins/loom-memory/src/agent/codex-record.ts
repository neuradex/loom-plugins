import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PLUGIN_VERSION } from "./version.js";
import type { HookApproval } from "./codex-hooks.js";

// The directory identity survives plugin upgrades and aliases. Never persist its name.
function profileKey(home: string) {
	const { dev, ino, birthtimeNs } = statSync(home, { bigint: true });
	if (!ino) throw new Error("No directory identity");
	return createHash("sha256").update(`codex-home:${dev}:${ino}:${birthtimeNs}`).digest("hex");
}

function writeObservation(home: string, action: (db: DatabaseSync) => void) {
	mkdirSync(home, { recursive: true, mode: 0o700 });
	const file = join(home, "codex-approval-v1.sqlite");
	for (const suffix of ["", "-journal", "-wal", "-shm"]) {
		const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
		if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024)) throw new Error("Invalid observation file");
	}
	const db = new DatabaseSync(file);
	try {
		db.exec("PRAGMA busy_timeout=250; PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE");
		if (db.prepare("PRAGMA user_version").get()?.user_version !== 0) throw new Error("Unknown format");
		const objects = db.prepare("SELECT type, name FROM sqlite_schema LIMIT 2").all();
		if (objects.length && (objects.length !== 1 || objects[0]?.type !== "table" || objects[0].name !== "observations")) {
			throw new Error("Unknown schema");
		}
		db.exec(`CREATE TABLE IF NOT EXISTS observations(
			profile TEXT PRIMARY KEY, attempt TEXT, checked INTEGER, version TEXT, state TEXT, blocked TEXT
		) STRICT, WITHOUT ROWID`);
		action(db);
		db.exec("COMMIT");
	} finally { db.close(); }
}

/** Commit unknown before starting the probe. SQLite serializes reservations even
 * in the same millisecond. No transaction stays open while Codex answers. */
export function reserveCheck(home: string, codexHome: string): (answer: HookApproval) => void {
	try {
		const profile = profileKey(codexHome);
		const attempt = randomUUID();
		writeObservation(home, db => {
			const now = Date.now();
			db.prepare("DELETE FROM observations WHERE checked <= ?").run(now - 7 * 86_400_000);
			db.prepare("INSERT OR REPLACE INTO observations VALUES (?,?,?,?,'unknown','[]')")
				.run(profile, attempt, now, PLUGIN_VERSION);
		});
		let finished = false;
		return answer => {
			if (finished) return;
			finished = true;
			if (answer === "unknown") return;
			const state = answer === "approved" ? answer : answer.state;
			const blocked = answer === "approved" ? [] : answer.skipped;
			try {
				writeObservation(home, db => {
					db.prepare("UPDATE observations SET state=?, blocked=? WHERE profile=? AND attempt=? AND state='unknown'")
						.run(state, JSON.stringify(blocked), profile, attempt);
				});
			} catch { /* Leave unknown. Recording must never interrupt MCP startup. */ }
		};
	} catch { return () => {}; }
}
