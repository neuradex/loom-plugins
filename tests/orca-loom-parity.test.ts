// plugins/orca-loom copies a few of loom-memory's rules because an Orca plugin cannot import
// loom-memory's modules. This checks each copy against loom-memory's own function, so the two
// cannot drift apart unnoticed.
import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountKey as memoryAccountKey, validateConfig } from "../plugins/loom-memory/src/agent/config.js";
import { resolveProject as memoryResolve, writeProjectGraph } from "../plugins/loom-memory/src/agent/project.js";
import { captureLock } from "../plugins/loom-memory/src/agent/capture-lock.js";
// The Orca plugin is outside the root TypeScript project; vitest loads it as written.
import * as orca from "../plugins/orca-loom/src/loom.ts";

const temp = () => mkdtempSync(join(tmpdir(), "orca-loom-parity-"));
const USER = "11111111-2222-4333-8444-555555555555";

describe("orca-loom matches loom-memory", () => {
	it("accepts and refuses the same API URLs", () => {
		const urls = ["https://api.neuradex.ai", "https://api.neuradex.ai/", "http://localhost:3000", "http://127.0.0.1:1", "http://[::1]:2",
			"http://loom.example", "https://u:p@loom.test", "https://loom.test/?a=1", "https://loom.test/#x", "ftp://loom.test", "not a url"];
		for (const url of urls) {
			let expected: string | null;
			try { expected = validateConfig({ token: "t", url }).url; } catch { expected = null; }
			expect(orca.validApiUrl(url), url).toBe(expected);
		}
	});

	it("names the same queue directory", () => {
		for (const [userId, graph] of [[USER, null], [USER, "acme"], [undefined, "acme/x"]] as const) {
			const config = validateConfig({ token: "tok-123", url: "https://loom.test/", ...(userId ? { userId } : {}), ...(graph ? { graph } : {}) });
			const secret = { token: "tok-123", url: orca.validApiUrl("https://loom.test/"), userId: userId ?? null };
			expect(orca.accountKey(secret, graph)).toBe(memoryAccountKey(config));
		}
	});

	it("reads .loom.yml the same way", () => {
		const root = temp(); const cwd = join(root, "w"); mkdirSync(cwd);
		for (const source of ["graph: acme\n", '"graph": acme # c\n', "graph: # personal\n", 'graph: ""\n', "graph: true\n", "graph: [x\n", "- a\n", "notifications: {}\n"]) {
			writeFileSync(join(root, ".loom.yml"), source);
			let expected: { file: string | null; graph: string | null } | "error";
			try { const p = memoryResolve(cwd); expected = { file: p.file, graph: p.graph }; } catch { expected = "error"; }
			const mine = orca.resolveProject(cwd);
			expect(mine.error ? "error" : { file: mine.file, graph: mine.graph }, source).toEqual(expected);
		}
	});

	it("writes .loom.yml the same way", async () => {
		const home = temp();
		for (const source of ["", "graph: acme\n", '# team\n"graph": acme # c\nnotifications:\n  recall_errors: true\n', "notifications:\n  session_start: false\n"]) {
			for (const graph of [null, "acme-research", "true", "acme/x"]) {
				const a = temp(); const b = temp();
				if (source) { writeFileSync(join(a, ".loom.yml"), source); writeFileSync(join(b, ".loom.yml"), source); }
				writeProjectGraph(join(a, ".loom.yml"), graph);
				if (graph === null || orca.GRAPH_SLUG.test(graph)) {
					await orca.writeWorkspaceGraph(home, b, graph);
					expect(readFileSync(join(b, ".loom.yml"), "utf8"), `${source} → ${graph}`).toBe(readFileSync(join(a, ".loom.yml"), "utf8"));
				}
			}
		}
	});

	it("waits for loom-memory's capture.lock", async () => {
		const home = temp(); const workspace = temp();
		await captureLock(home, async () => {
			await expect(orca.writeWorkspaceGraph(home, workspace, "acme")).rejects.toThrow(/busy/);
		});
		await orca.writeWorkspaceGraph(home, workspace, "acme");
		expect(memoryResolve(workspace).graph).toBe("acme");
	});
});
