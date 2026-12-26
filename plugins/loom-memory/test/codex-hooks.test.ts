import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { approvalNotice, approvalStatus, checkCodexHooks } from "../src/agent/codex-hooks.js";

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

it("maps subsets independently of order, unrelated hooks and retries", () => {
	fc.assert(fc.property(fc.shuffledSubarray(names), fc.shuffledSubarray(hooks, { minLength: 8 }), (blocked, rows) => {
		const sample = rows.map((row, i) => blocked.includes(row.eventName)
			? { ...row, trustStatus: i % 2 ? "modified" : "untrusted" } : row);
		const result = status([...sample, { ...hooks[0], pluginId: "other", trustStatus: "untrusted" }]);
		expect(status(sample.reverse())).toBe(result);
		const notice = approvalNotice(result);
		expect(notice).not.toContain("private");
		if (!blocked.length) { expect(notice).toBe(""); return; }
		expect(notice).toContain("Once per conversation");
		expect(notice).toContain("/hooks");
		expect(notice.includes("session saving and automatic memory recall are off")).toBe(blocked.length === 8);
		if (blocked.length < 8) {
			expect(notice.includes("Automatic memory recall is off")).toBe(blocked.includes("userPromptSubmit"));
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
		for (const id of ["a", "b", "slow"]) mkdirSync(join(dir, id));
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
		const [a, b, slow] = await Promise.all(["a", "b", "slow"].map(id => checkCodexHooks(cli(id))));
		expect(a).toBe("approved");
		expect(b).toContain("session saving");
		expect(slow).toBe("unknown");
	} finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
});
