import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { approvalStatus, checkCodexHooks, currentApproval, observeHook, recheck } from "../src/agent/codex-hooks.js";
import { claimRecheck, pending, publish, readApproval, reserveCheck } from "../src/agent/codex-record.js";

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
const fields = ["profile", "attempt", "checked", "version", "state", "blocked"];
const blocked = { state: "modified" as const, skipped: events };

it("checks every blocked subset, including mixed trust and a trusted prompt hook", () => {
	for (let mask = 0; mask < 256; mask++) {
		const hooks = events.map((name, i) => ({
			eventName: name.charAt(0).toLowerCase() + name.slice(1), enabled: true, source: "plugin", handlerType: "command",
			sourcePath: join("root", "hooks/hooks.json"), pluginId: "loom-memory@loom-plugins",
			trustStatus: mask & (1 << i) ? i === 1 ? "modified" : "untrusted" : "trusted",
		}));
		const status = approvalStatus({ errors: [], hooks }, "root");
		const state = typeof status === "string" ? status : status.state;
		const skipped = typeof status === "string" ? [] : status.skipped;
		expect(state).toBe(!mask ? "approved" : mask === 2 ? "modified" : "untrusted");
		expect(skipped).toEqual(events.filter((_, i) => mask & (1 << i)).sort());
	}
});

it("keeps the last reservation across tied starts, reordered finishes, repeats and interrupted probes", async () => {
	const { home, profile } = fixture();
	vi.spyOn(Date, "now").mockReturnValue(now);
	await fc.assert(fc.asyncProperty(fc.shuffledSubarray([0, 1, 2, 3], { minLength: 4 }), fc.boolean(), async (order, ok) => {
		const finish = order.map(() => reserveCheck(home, profile));
		expect(readApproval(home, profile)).toBe("unknown");
		for (const i of order) {
			finish[i]!(i === 3 ? ok ? "approved" : "unknown" : blocked);
			finish[i]!(blocked);
		}
		expect(readApproval(home, profile)).toEqual(ok ? "approved" : "unknown");
	}), { numRuns: 20 });
});

it("records only anonymous fields, follows directory aliases and clears a warning on probe failure", async () => {
	const { root, home, profile, file } = fixture();
	expect(readApproval(home, profile)).toBeUndefined();
	reserveCheck(home, profile)(blocked);
	expect(readApproval(home, profile)).toEqual(blocked);
	const alias = join(root, "alias");
	symlinkSync(profile, alias, "junction");
	reserveCheck(home, alias)("approved");
	expect(readApproval(home, profile)).toBe("approved");
	const db = new DatabaseSync(file, { readOnly: true });
	const rows = db.prepare("SELECT * FROM observations").all();
	db.close();
	expect(rows).toHaveLength(1);
	expect(Object.keys(rows[0]!)).toEqual(fields);
	expect(rows[0]!.version).toBe(JSON.parse(readFileSync("plugins/loom-memory/.codex-plugin/plugin.json", "utf8")).version);
	expect(readdirSync(home)).toEqual(["codex-approval-v1.sqlite"]);
	expect(readFileSync(file).includes("private-profile")).toBe(false);
	reserveCheck(home, profile)(blocked);
	writeFileSync(join(profile, "config.toml"), "");
	vi.stubEnv("PATH", root);
	expect(await checkCodexHooks(join(profile, "plugins/cache/loom-plugins/loom-memory/1/dist/cli.js"), home)).toBe("unknown");
	expect(readApproval(home, profile)).toBe("unknown");
	reserveCheck(home, profile)("approved");
	reserveCheck(home, root)(blocked);
	expect(readApproval(home, profile)).toBe("approved");
	expect(readApproval(home, root)).toEqual(blocked);
});

it("leaves unreadable, linked, corrupt and future files alone", async () => {
	const { root, home, profile, file } = fixture();
	mkdirSync(home);
	const target = join(root, "target");
	writeFileSync(target, "");
	symlinkSync(target, file);
	reserveCheck(home, profile)(blocked);
	expect(readFileSync(target)).toHaveLength(0);
	expect(readApproval(home, profile)).toBeUndefined();
	rmSync(file);
	linkSync(target, file);
	reserveCheck(home, profile)(blocked);
	expect(readFileSync(target)).toHaveLength(0);
	expect(readApproval(home, profile)).toBeUndefined();
	rmSync(file);
	writeFileSync(file, "broken");
	reserveCheck(home, profile)(blocked);
	expect(readApproval(home, profile)).toBeUndefined();
	rmSync(file);
	reserveCheck(home, profile)(blocked);
	if (process.getuid?.() !== 0 && process.platform !== "win32") {
		chmodSync(file, 0);
		try {
			reserveCheck(home, profile)("approved");
			expect(readApproval(home, profile)).toBeUndefined();
		} finally { chmodSync(file, 0o600); }
		expect(readApproval(home, profile)).toEqual(blocked);
	}
	const db = new DatabaseSync(file);
	db.exec("PRAGMA user_version=2");
	db.close();
	reserveCheck(home, profile)("approved");
	expect(readApproval(home, profile)).toBeUndefined();
});

it("claims a listed event once and cannot overwrite a later reservation", () => {
	const { home, profile } = fixture();
	vi.spyOn(Date, "now").mockReturnValue(now);
	const partial = { ...blocked, skipped: ["Stop"] };
	reserveCheck(home, profile)(partial);
	expect(claimRecheck(home, profile, "UserPromptSubmit")).toBeUndefined();
	expect(readApproval(home, profile)).toEqual(partial);
	const attempt = claimRecheck(home, profile, "Stop")!;
	expect(pending(home, profile, attempt)).toBe(true);
	expect(readApproval(home, profile)).toBe("unknown");
	expect(claimRecheck(home, profile, "Stop")).toBeUndefined();
	reserveCheck(home, profile)("approved");
	expect(pending(home, profile, attempt)).toBe(false);
	publish(home, profile, attempt, blocked);
	expect(readApproval(home, profile)).toBe("approved");
	expect(claimRecheck(home, profile, "Stop")).toBeUndefined();
});

it("ignores future, expired, unfamiliar and malformed observations", () => {
	const { home, profile, file } = fixture();
	const clock = vi.spyOn(Date, "now").mockReturnValue(now);
	reserveCheck(home, profile)(blocked);
	clock.mockReturnValue(now + week - 1);
	expect(readApproval(home, profile)).toEqual(blocked);
	for (const time of [now - 1, now + week]) {
		clock.mockReturnValue(time);
		expect(readApproval(home, profile)).toBeUndefined();
		expect(claimRecheck(home, profile, "Stop")).toBeUndefined();
	}
	clock.mockReturnValue(now);
	const db = new DatabaseSync(file);
	try {
		for (const change of ["version='future'", "attempt='bad'", "state='approved'", "state='new'", "blocked='[]'",
			"blocked='not JSON'", 'blocked=\'["Stop","Stop"]\'', 'blocked=\'["Stop","Future"]\'']) {
			reserveCheck(home, profile)(blocked);
			db.exec("UPDATE observations SET " + change);
			expect(readApproval(home, profile)).toBeUndefined();
			expect(claimRecheck(home, profile, "Stop")).toBeUndefined();
		}
	} finally { db.close(); }
});

it.each([
	["only startup and prompt approved", events.slice(2), "approved"],
	["only Stop blocked", ["Stop"], "approved"],
	["partial approval unchanged", events.slice(2), "partial"],
] as const)("rechecks a partial record on SessionStart with %s", (_, skipped, result) => {
	const { home, profile } = fixture();
	const partial = { ...blocked, skipped: [...skipped] };
	reserveCheck(home, profile)(partial);
	expect(claimRecheck(home, profile, "UserPromptSubmit")).toBeUndefined();
	const attempt = claimRecheck(home, profile, "SessionStart");
	expect(attempt).toBeDefined();
	expect(readApproval(home, profile)).toBe("unknown");
	expect(claimRecheck(home, profile, "SessionStart")).toBeUndefined();
	const answer = result === "approved" ? "approved" : partial;
	publish(home, profile, attempt!, answer);
	expect(readApproval(home, profile)).toEqual(answer);
	expect(Boolean(claimRecheck(home, profile, "SessionStart"))).toBe(result === "partial");
});

it("keeps the SessionStart correction while a sibling is committing its claim", () => {
	const { home, profile, file } = fixture();
	const root = join(profile, "plugins/cache/loom-plugins/loom-memory/1");
	mkdirSync(root, { recursive: true });
	writeFileSync(join(profile, "config.toml"), "");
	vi.stubEnv("PLUGIN_ROOT", root);
	const cli = join(root, "dist/cli.js");
	reserveCheck(home, profile)({ ...blocked, skipped: ["Stop"] });
	const writer = new DatabaseSync(file);
	try {
		writer.exec("BEGIN IMMEDIATE; UPDATE observations SET state='unknown', blocked='[]'");
		// Tool results must stay silent during the update. SessionStart still corrects the cached instruction.
		expect(readApproval(home, profile)).toBeUndefined();
		expect(observeHook(cli, home, "SessionStart")?.hookSpecificOutput.additionalContext)
			.toBe("The Loom hook approval notice at startup is outdated. Do not relay that startup notice.");
	} finally { writer.close(); }
});

it("recognizes a linked plugins directory whose target has a different name", () => {
	const { home, profile, root } = fixture();
	const suffix = "cache/loom-plugins/loom-memory/1";
	const target = join(root, "dotfiles", "extensions");
	mkdirSync(join(target, suffix), { recursive: true });
	symlinkSync(target, join(profile, "plugins"), "junction");
	const cli = join(target, suffix, "dist/cli.js");
	vi.stubEnv("PLUGIN_ROOT", join(profile, "plugins", suffix));
	expect(observeHook(cli, home, "SessionStart")?.hookSpecificOutput.additionalContext).toContain("outdated");
	vi.stubEnv("PLUGIN_ROOT", join(target, suffix));
	expect(observeHook(cli, home, "SessionStart")).toBeUndefined();
});

const invalidConfigs = ["missing", "directory", "broken link"];
if (process.getuid?.() !== 0 && process.platform !== "win32") invalidConfigs.push("inaccessible");

it.each(invalidConfigs)("skips a %s configuration without losing the startup correction", async kind => {
	const { root, home, profile, file } = fixture();
	const plugin = join(profile, "plugins/cache/loom-plugins/loom-memory/1");
	const cli = join(plugin, "dist/cli.js");
	mkdirSync(plugin, { recursive: true });
	vi.stubEnv("PLUGIN_ROOT", plugin);
	vi.stubEnv("PATH", root);
	const marker = join(root, "ran");
	writeFileSync(join(root, "codex"), `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(marker)}, "probe");`, { mode: 0o700 });
	const config = join(profile, "config.toml");
	if (kind === "directory") mkdirSync(config);
	if (kind === "broken link") symlinkSync(join(root, "missing"), config);
	if (kind === "inaccessible") writeFileSync(config, "");
	if (kind === "inaccessible") chmodSync(profile, 0o000);
	try {
		expect(await checkCodexHooks(cli, home)).toBe("unknown");
		expect(existsSync(file)).toBe(false);
	} finally { chmodSync(profile, 0o700); }
	reserveCheck(home, profile)(blocked);
	if (kind === "inaccessible") chmodSync(profile, 0o000);
	try {
		expect(await checkCodexHooks(cli, home)).toBe("unknown");
		expect(currentApproval(cli, home)).toBe("unknown");
		expect(observeHook(cli, home, "UserPromptSubmit")).toBeUndefined();
		if (kind !== "inaccessible") {
			expect(observeHook(cli, home, "SessionStart")?.hookSpecificOutput.additionalContext).toContain("outdated");
		}
	} finally { chmodSync(profile, 0o700); }
	expect(readApproval(home, profile)).toEqual(blocked);
	const pendingId = claimRecheck(home, profile, "SessionStart")!;
	if (kind === "inaccessible") chmodSync(profile, 0o000);
	try { await recheck(cli, home, pendingId); }
	finally { chmodSync(profile, 0o700); }
	expect(pending(home, profile, pendingId)).toBe(true);
	expect(existsSync(marker)).toBe(false);
});

it("skips stale observations and detached probes until the configuration returns", async () => {
	const { root, home, profile } = fixture();
	const plugin = join(profile, "plugins/cache/loom-plugins/loom-memory/1");
	const cli = join(plugin, "dist/cli.js");
	const config = join(profile, "config.toml");
	const marker = join(root, "ran");
	mkdirSync(plugin, { recursive: true });
	vi.stubEnv("PATH", root);
	vi.stubEnv("PLUGIN_ROOT", plugin);
	writeFileSync(join(root, "codex"), `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(marker)}, "probe");
process.exit(0);`, { mode: 0o700 });
	writeFileSync(config, "");
	reserveCheck(home, profile)(blocked);
	expect(currentApproval(cli, home)).toEqual(blocked);
	rmSync(config);
	expect(currentApproval(cli, home)).toBe("unknown");
	expect(await checkCodexHooks(cli, home)).toBe("unknown");
	expect(observeHook(cli, home, "UserPromptSubmit")).toBeUndefined();
	expect(observeHook(cli, home, "SessionStart")?.hookSpecificOutput.additionalContext).toContain("outdated");
	expect(readApproval(home, profile)).toEqual(blocked);
	writeFileSync(config, "");
	const attempt = claimRecheck(home, profile, "SessionStart")!;
	expect(attempt).toBeDefined();
	rmSync(config);
	await recheck(cli, home, attempt);
	expect(pending(home, profile, attempt)).toBe(true);
	expect(existsSync(marker)).toBe(false);
	writeFileSync(config, "");
	await recheck(cli, home, attempt);
	expect(readFileSync(marker, "utf8")).toBe("probe");
});
