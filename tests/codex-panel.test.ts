import { randomUUID } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { approvalStatus, checkCodexHooks } from "../plugins/loom-memory/src/agent/codex-hooks.js";
import { reserveCheck } from "../plugins/loom-memory/src/agent/codex-record.js";
import { readCodex, summarize } from "../plugins/orca-loom/src/codex.ts";

const dirs: string[] = [];
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "approval-"));
	dirs.push(root);
	const home = join(root, "loom");
	const profile = join(root, "private-profile");
	mkdirSync(profile);
	return { root, home, profile, file: join(home, "codex-approval-v1.sqlite") };
}
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const events = ["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd", "PreToolUse", "PostToolUse", "PreCompact", "SubagentStop"];
const now = 1_800_000_000_000;
const week = 7 * 86_400_000;
const row = {
	profile: "a".repeat(64), attempt: randomUUID(), checked: now, version: "0.7.0", state: "untrusted", blocked: JSON.stringify(events),
};
const partial = { ...row, profile: "b".repeat(64), blocked: '["UserPromptSubmit"]', checked: now - 1 };
const blocked = { state: "modified" as const, skipped: events };
const approved = { ...partial, state: "approved", blocked: "[]" };

it("checks every blocked subset, including mixed trust and a trusted prompt hook", () => {
	for (let mask = 0; mask < 256; mask++) {
		const hooks = events.map((name, i) => ({
			eventName: name[0].toLowerCase() + name.slice(1), enabled: true, source: "plugin", handlerType: "command",
			sourcePath: join("root", "hooks/hooks.json"), pluginId: "loom-memory@loom-plugins",
			trustStatus: mask & (1 << i) ? i === 1 ? "modified" : "untrusted" : "trusted",
		}));
		const status = approvalStatus({ errors: [], hooks }, "root");
		const state = typeof status === "string" ? status : status.state;
		const skipped = typeof status === "string" ? [] : status.skipped;
		expect(state).toBe(!mask ? "approved" : mask === 2 ? "modified" : "untrusted");
		const result = summarize([{ ...row, state, blocked: JSON.stringify(skipped) }], now);
		expect(result?.kind).toBe(!mask ? "approved" : mask === 255 ? "all" : mask & 2 ? "recall" : undefined);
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

it("keeps the last reservation across tied starts, reordered finishes, repeats and interrupted probes", async () => {
	const { home, profile } = fixture();
	vi.spyOn(Date, "now").mockReturnValue(now);
	await fc.assert(fc.asyncProperty(fc.shuffledSubarray([0, 1, 2, 3], { minLength: 4 }), fc.boolean(), async (order, ok) => {
		const finish = order.map(() => reserveCheck(home, profile));
		expect(await readCodex(home)).toBeNull();
		for (const i of order) {
			finish[i](i === 3 ? ok ? "approved" : "unknown" : blocked);
			finish[i](blocked);
		}
		expect(await readCodex(home)).toEqual(ok ? { kind: "approved", modified: false, checked: now } : null);
	}), { numRuns: 20 });
});

it("records only anonymous fields, follows directory aliases and clears a warning on probe failure", async () => {
	const { root, home, profile, file } = fixture();
	expect(await readCodex(home)).toBeNull();
	reserveCheck(home, profile)(blocked);
	expect(await readCodex(home)).toMatchObject({ kind: "all", modified: true });
	const alias = join(root, "alias");
	symlinkSync(profile, alias, "junction");
	reserveCheck(home, alias)("approved");
	expect((await readCodex(home))?.kind).toBe("approved");
	const db = new DatabaseSync(file, { readOnly: true });
	const rows = db.prepare("SELECT * FROM observations").all();
	db.close();
	expect(rows).toHaveLength(1);
	expect(Object.keys(rows[0])).toEqual(Object.keys(row));
	expect(rows[0].version).toBe(JSON.parse(readFileSync("plugins/loom-memory/.codex-plugin/plugin.json", "utf8")).version);
	expect(readdirSync(home)).toEqual(["codex-approval-v1.sqlite"]);
	expect(readFileSync(file).includes("private-profile")).toBe(false);
	reserveCheck(home, profile)(blocked);
	vi.stubEnv("PATH", root);
	expect(await checkCodexHooks(join(profile, "plugins/cache/loom-plugins/loom-memory/1/dist/cli.js"), home)).toBe("unknown");
	expect(await readCodex(home)).toBeNull();
	reserveCheck(home, profile)("approved");
	reserveCheck(home, root)(blocked);
	expect(await readCodex(home)).toBeNull();
});

it("leaves unreadable, linked, corrupt and future files alone", async () => {
	const { root, home, profile, file } = fixture();
	mkdirSync(home);
	const target = join(root, "target");
	writeFileSync(target, "");
	symlinkSync(target, file);
	reserveCheck(home, profile)(blocked);
	expect(readFileSync(target)).toHaveLength(0);
	expect(await readCodex(home)).toBeNull();
	rmSync(file);
	linkSync(target, file);
	reserveCheck(home, profile)(blocked);
	expect(readFileSync(target)).toHaveLength(0);
	expect(await readCodex(home)).toBeNull();
	rmSync(file);
	writeFileSync(file, "broken");
	reserveCheck(home, profile)(blocked);
	expect(await readCodex(home)).toBeNull();
	rmSync(file);
	reserveCheck(home, profile)(blocked);
	if (process.getuid?.() !== 0 && process.platform !== "win32") {
		chmodSync(file, 0);
		try {
			reserveCheck(home, profile)("approved");
			expect(await readCodex(home)).toBeNull();
		} finally { chmodSync(file, 0o600); }
		expect((await readCodex(home))?.kind).toBe("all");
	}
	const db = new DatabaseSync(file);
	db.exec("PRAGMA user_version=2");
	db.close();
	reserveCheck(home, profile)("approved");
	expect(await readCodex(home)).toBeNull();
});
