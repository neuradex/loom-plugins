import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { approvalNotice, approvalStatus, checkCodexHooks, currentApproval } from "../src/agent/codex-hooks.js";

const names = ["sessionStart", "userPromptSubmit", "stop", "sessionEnd", "preToolUse", "postToolUse", "preCompact", "subagentStop"];
const root = join(tmpdir(), "installation");
const hooks = names.map(eventName => ({
	eventName, source: "plugin", sourcePath: join(root, "hooks/hooks.json"), pluginId: "loom-memory@loom-plugins",
	handlerType: "command", enabled: true, trustStatus: "trusted", command: "private",
}));
const status = (rows: unknown[]) => approvalStatus({ errors: [], hooks: rows }, root);

it("does not infer approval from hook timing or report unrelated, disabled or incomplete evidence", () => {
	expect(status(hooks)).toBe("approved");
	expect(status(hooks.map(row => ({ ...row, trustStatus: "managed" })))).toBe("approved");
	expect(approvalNotice("approved")).toBe("");
	expect(approvalNotice("unknown")).toBe("");
	expect(approvalNotice()).toBe("");
	expect(approvalStatus({ hooks, errors: ["private"] }, root)).toBe("unknown");
	for (const change of [{ enabled: false }, { sourcePath: "other" }, { trustStatus: "future" },
		{ pluginId: "other" }, { eventName: "stop" }, { source: "user" }, { handlerType: "other" }]) {
		expect(status([{ ...hooks[0], ...change }, ...hooks.slice(1)])).toBe("unknown");
	}
	expect(status(hooks.slice(1))).toBe("unknown");
});

const steps = "Restart Codex CLI (same profile), choose Review hooks at startup, approve Loom. Start a new chat.";

it("fits every approval subset in the deferred server listing and gives the full detail on tool calls", () => {
	let longest = 0;
	for (let mask = 0; mask < 256; mask++) {
		const state = status(hooks.map((row, i) => mask & (1 << i) ? { ...row, trustStatus: "untrusted" } : row));
		const line = approvalNotice(state);
		const detail = approvalNotice(state, "result");
		if (!mask) { expect([line, detail]).toEqual(["", ""]); continue; }
		const listing = "- mcp__loom_memory: " + line.slice(0, -1);
		expect(line.endsWith(steps + "”\n")).toBe(true);
		expect(listing).not.toContain("\n");
		expect(listing.length).toBeLessThanOrEqual(250);
		longest = Math.max(longest, listing.length);
		expect(line).toContain("Loom search. First reply only, say in the user's language:");
		expect(detail).toContain("If not already told in this conversation");
		for (const notice of [line, detail]) {
			expect(notice).toContain(steps);
			expect(notice).not.toContain("/hooks");
			expect(notice.includes("Other hooks can save") || notice.includes("Other hooks can still save")).toBe(mask !== 255);
			expect(notice.includes("recall")).toBe(Boolean(mask & 2));
		}
		if (mask === 2) expect(detail).toContain("Loom skips saving at UserPromptSubmit pending hook approval. Other hooks can still save the session. Auto-recall is off.");
	}
	expect(longest).toBe(250);
});

it("maps subsets independently of order, unrelated hooks and retries", () => {
	fc.assert(fc.property(fc.shuffledSubarray(names), fc.shuffledSubarray(hooks, { minLength: 8 }), (blocked, rows) => {
		const sample = rows.map((row, i) => blocked.includes(row.eventName)
			? { ...row, trustStatus: i % 2 ? "modified" : "untrusted" } : row);
		const result = status([...sample, { ...hooks[0], pluginId: "other", trustStatus: "untrusted" }]);
		expect(status(sample.reverse())).toEqual(result);
		const notice = approvalNotice(result, "result");
		expect(notice).not.toContain("private");
		if (!blocked.length) { expect(notice).toBe(""); return; }
		expect(notice).toContain(steps);
		expect(notice.includes("session saving and automatic memory recall are off")).toBe(blocked.length === 8);
		if (blocked.length < 8) {
			expect(notice.includes("Auto-recall is off")).toBe(blocked.includes("userPromptSubmit"));
			for (const name of names) expect(notice.split(/[^a-zA-Z]+/).includes(name[0]!.toUpperCase() + name.slice(1))).toBe(blocked.includes(name));
		}
	}));
});

it("bounds failed probes and isolates concurrent cache roots", async () => {
	const dir = mkdtempSync(join(tmpdir(), "loom-probe-"));
	const cli = (id: string) => join(dir, id, "plugins/cache/loom-plugins/loom-memory/1/dist/cli.js");
	const bin = join(dir, "codex");
	try {
		vi.stubEnv("PATH", dir);
		expect(await checkCodexHooks("manual")).toBe("unknown");
		expect(await checkCodexHooks(cli("missing"))).toBe("unknown");
		for (const id of ["a", "slow"]) {
			mkdirSync(join(dir, id));
			writeFileSync(join(dir, id, "config.toml"), "", { mode: 0o000 });
		}
		mkdirSync(join(dir, "b"));
		symlinkSync(join(dir, "a", "config.toml"), join(dir, "b", "config.toml"));
		const data = join(dir, "data");
		writeFileSync(bin, "denied");
		expect(await checkCodexHooks(cli("a"))).toBe("unknown");
		rmSync(bin);
		writeFileSync(bin, `#!${process.execPath}
const home = process.env.CODEX_HOME;
const rows = ${JSON.stringify(hooks)};
for (const row of rows) {
	row.sourcePath = home + "/plugins/cache/loom-plugins/loom-memory/1/hooks/hooks.json";
	if (home.endsWith("/b")) row.trustStatus = "modified";
}
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
	const {id,method} = JSON.parse(line);
	if (home.endsWith("slow")) return;
	if (method === "initialize") console.log(JSON.stringify({id,result:{}}));
	else if (method === "hooks/list") console.log(JSON.stringify({id,result:{data:[{hooks:rows,errors:[]}]}}));
});`, { mode: 0o700 });
		const [a, b, slow] = await Promise.all(["a", "b", "slow"].map(id => checkCodexHooks(cli(id), data)));
		expect(a).toBe("approved");
		expect(approvalNotice(b)).toContain("session saving");
		expect(currentApproval(cli("b"), data)).toEqual(b);
		expect(slow).toBe("unknown");
	} finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
});
