// plugins/orca-loom copies a few of loom-memory's rules because an Orca plugin cannot import
// loom-memory's modules. This checks each copy against loom-memory's own function, so the two
// cannot drift apart unnoticed.
import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountKey as memoryAccountKey, validateConfig } from "../plugins/loom-memory/src/agent/config.js";
import { resolveProject as memoryResolve } from "../plugins/loom-memory/src/agent/project.js";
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

	it("accepts and refuses the same config.json", () => {
		const good = { token: "t", userId: USER, oauth: { refreshToken: "r", expiresAt: 1 }, url: "https://loom.test" };
		const configs: unknown[] = [good, { token: "t" }, {}, null, [], "x", { token: "" }, { token: 1 },
			{ ...good, userId: "not-a-uuid" }, { ...good, userId: USER.toUpperCase() }, { ...good, userId: "11111111-2222-0333-8444-555555555555" },
			{ ...good, userId: "00000000-0000-0000-0000-000000000000" }, { token: "t", oauth: good.oauth },
			{ ...good, oauth: { expiresAt: 1 } }, { ...good, oauth: { refreshToken: "", expiresAt: 1 } }, { ...good, oauth: { refreshToken: "r", expiresAt: 0 } },
			{ ...good, oauth: { refreshToken: "r", expiresAt: -1 } }, { ...good, oauth: { refreshToken: "r", expiresAt: 1.5 } },
			{ ...good, oauth: { ...good.oauth, needsReconnect: true } }, { ...good, oauth: { ...good.oauth, needsReconnect: "yes" } },
			{ ...good, oauth: { ...good.oauth, extra: 1 } }, { ...good, oauth: null }, { ...good, extra: 1 },
			{ ...good, url: "http://loom.test" }, { ...good, url: 5 }, { ...good, graph: "" }, { ...good, graph: "acme" }, { ...good, graph: 1 },
			{ ...good, capture: false }, { ...good, recall: "no" }, { ...good, userId: undefined, oauth: undefined },
			...[["batchEvents", 0, 1, 500, 501, 1.5], ["batchBytes", 16_383, 16_384, 2_097_152, 2_097_153], ["flushMs", 999, 1_000, 60_000, 60_001],
				["maxQueueBytes", 1_048_575, 1_048_576, 2 ** 40], ["segmentIdleMs", 9_999, 10_000], ["segmentMaxMs", 59_999, 60_000, "60000"]]
				.flatMap(([key, ...values]) => values.map((value) => ({ ...good, [key as string]: value })))];
		for (const config of configs) {
			let expected: boolean;
			try { validateConfig(structuredClone(config)); expected = true; } catch { expected = false; }
			expect(orca.acceptedConfig(config), JSON.stringify(config)).toBe(expected);
		}
	});
});
