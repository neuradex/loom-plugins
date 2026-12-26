import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import fc from "fast-check";
import { expect, it } from "vitest";
import { claimRecheck, events as names, publish, reserveCheck } from "../plugins/loom-memory/src/agent/codex-record.js";
import { readCodex, summarize } from "../plugins/orca-loom/src/codex.ts";

const events = Object.values(names);
const now = 1_800_000_000_000;
const week = 7 * 86_400_000;
const row = {
	profile: "a".repeat(64), attempt: randomUUID(), checked: now, version: "0.7.0", state: "untrusted", blocked: JSON.stringify(events),
};
const partial = { ...row, profile: "b".repeat(64), blocked: '["UserPromptSubmit"]', checked: now - 1 };
const blocked = { state: "modified" as const, skipped: events };
const approved = { ...partial, state: "approved", blocked: "[]" };

it("only describes effects shared by the blocked events", () => {
	for (let mask = 0; mask < 256; mask++) {
		const list = events.filter((_, i) => mask & (1 << i));
		const state = list.length ? "modified" : "approved";
		const result = summarize([{ ...row, state, blocked: JSON.stringify(list) }], now);
		const kind = !mask ? "approved" : mask === 255 ? "all" : list.includes("UserPromptSubmit") ? "recall" : undefined;
		expect(result?.kind).toBe(kind);
	}
});

it("requires a common warning in every recent home, independent of order", () => {
	expect(summarize([], now)).toBeNull();
	expect(summarize([row], now + week - 1)?.kind).toBe("all");
	expect(summarize([row], now + week)).toBeNull();
	expect(summarize([row], now - 1)).toBeNull();
	expect(summarize([row, approved], now + week - 1)?.kind).toBe("all");
	for (const other of [approved, { ...approved, state: "unknown" }, { ...partial, blocked: '["Stop"]' }, row]) {
		expect(summarize([row, other], now)).toBeNull();
	}
	expect(summarize([approved, { ...approved, profile: row.profile }], now)).toBeNull();
	fc.assert(fc.property(fc.boolean(), fc.boolean(), fc.boolean(), (a, b, reverse) => {
		const rows = [{ ...row, state: a ? "modified" : "untrusted" }, { ...partial, state: b ? "modified" : "untrusted" }];
		expect(summarize(reverse ? rows.reverse() : rows, now)).toEqual({ kind: "recall", modified: a && b, checked: now });
	}));
});

it("rejects malformed and unfamiliar records without quoting them", () => {
	for (const change of [{ checked: -1 }, { checked: 0.5 }, { attempt: "invalid" }, { state: "unknown" },
		{ version: "private" }, { state: "later" }, { state: "approved" }, { extra: true }, { blocked: "[]" },
		{ blocked: '["UserPromptSubmit","UserPromptSubmit"]' }, { blocked: '["UserPromptSubmit","future"]' }]) {
		expect(summarize([{ ...row, ...change }], now)).toBeNull();
	}
	fc.assert(fc.property(fc.jsonValue(), value => {
		expect(summarize([{ ...row, blocked: JSON.stringify([value, "invalid"]) }], now)).toBeNull();
		expect(summarize([{ ...row, blocked: "!" + JSON.stringify(value) }], now)).toBeNull();
	}));
});

it("reads the agent's reservations and rechecks without treating one trusted hook as full approval", async () => {
	const home = mkdtempSync(join(tmpdir(), "panel-"));
	const other = join(home, "other");
	const file = join(home, "codex-approval-v1.sqlite");
	try {
		mkdirSync(other);
		expect(await readCodex(home)).toBeNull();
		reserveCheck(home, home)(blocked);
		expect(await readCodex(home)).toMatchObject({ kind: "all", modified: true });
		const attempt = claimRecheck(home, home, "SessionStart")!;
		expect(attempt).toBeTruthy();
		expect(await readCodex(home)).toBeNull();
		publish(home, home, attempt, { state: "untrusted", skipped: ["Stop"] });
		expect(await readCodex(home)).toBeNull();
		reserveCheck(home, home)({ state: "untrusted", skipped: ["UserPromptSubmit"] });
		expect(await readCodex(home)).toMatchObject({ kind: "recall", modified: false });
		const next = claimRecheck(home, home, "UserPromptSubmit")!;
		expect(await readCodex(home)).toBeNull();
		publish(home, home, next, "approved");
		expect((await readCodex(home))?.kind).toBe("approved");
		reserveCheck(home, other)(blocked);
		expect(await readCodex(home)).toBeNull();
		reserveCheck(home, home)(blocked);
		expect((await readCodex(home))?.kind).toBe("all");
		reserveCheck(home, other)("unknown");
		expect(await readCodex(home)).toBeNull();
		reserveCheck(home, other)(blocked);
		const db = new DatabaseSync(file);
		try { db.exec("PRAGMA user_version=2"); } finally { db.close(); }
		expect(await readCodex(home)).toBeNull();
		writeFileSync(file, "broken");
		expect(await readCodex(home)).toBeNull();
	} finally { rmSync(home, { recursive: true, force: true }); }
});
