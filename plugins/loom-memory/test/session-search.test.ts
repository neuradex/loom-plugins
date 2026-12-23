import { expect, it } from "vitest";
import fc from "fast-check";
import { createMemoryClient } from "../src/memory.js";
import { parsePeriod } from "../src/period.js";
import { listSessions } from "../src/session-tools.js";

it("period properties preserve inclusive seconds and explicit offsets", () => {
	fc.assert(fc.property(fc.integer({ min: 1, max: 40_000 }), fc.integer({ min: -12, max: 14 }), (day, offset) => {
		const date = new Date(day * 86_400_000).toISOString().slice(0, 10);
		const local = date + "T03:04:05" + (offset < 0 ? "-" : "+") + String(Math.abs(offset)).padStart(2, "0") + ":00";
		expect(parsePeriod({ since: local }, "Asia/Tokyo")?.scope).toEqual({ since: Date.parse(local) / 1000 });
		expect(parsePeriod({ until: date }, "UTC")?.scope).toEqual({ until: (day + 1) * 86400 - 1 });
	}));
});

it.each([["2026-03-08", 23], ["2026-11-01", 25]] as const)("covers the whole local day %s", (date, hours) => {
	const { since, until } = parsePeriod({ since: date, until: date }, "America/New_York")!.scope;
	expect(until! - since! + 1).toBe(hours * 3600);
});

it("shuffled responses retain caller, graph, session order and cursor", async () => {
	await fc.assert(fc.asyncProperty(fc.shuffledSubarray([1, 2, 3, 4], { minLength: 4 }), async order => {
		const headers = new Map<string, Headers>();
		const pending = new Map<string, (page: Response) => void>();
		const memory = createMemoryClient("http://localhost", { fetch: async (_, init) => {
			const h = new Headers(init?.headers);
			const id = JSON.parse(String(init?.body)).query;
			headers.set(id, h);
			return new Promise<Response>(resolve => pending.set(id, resolve));
		} });
		const calls = [1, 2, 3, 4].map(id => listSessions(memory, { token: "fixture-" + id, graph: "team/" + id },
			{ kind: "any", query: String(id) }, "UTC"));
		for (const id of order) {
			const sessions = ["new", "old"].map((suffix, i) => ({
				session_id: id + suffix, started_at: "2026-01-0" + (2 - i) + "T00:00:00Z", kind: "meeting",
				title: "private", participants: ["private"], topics: [], readable: false, extra: "private",
			}));
			pending.get(String(id))!(Response.json({ sessions, next_cursor: String(id), extra: "private" }));
			await Promise.resolve();
		}
		const pages = await Promise.all(calls);
		pages.forEach((page, index) => {
			const id = index + 1;
			const h = headers.get(String(id))!;
			expect(h.get("authorization")).toBe("Bearer fixture-" + id);
			expect(h.get("x-loom-graph")).toBe("team/" + id);
			expect(page.sessions.map(s => s.session_id)).toEqual([id + "new", id + "old"]);
			expect(page.next_cursor).toBe(String(id));
			expect(JSON.stringify(page)).not.toContain("private");
		});
	}), { numRuns: 20 });
});

it("retry property preserves filters and cursor without automatic replay", async () => {
	await fc.assert(fc.asyncProperty(fc.uuid(), fc.integer({ min: 1, max: 3 }), async (cursor, failures) => {
		const sent: unknown[] = [];
		const memory = createMemoryClient("http://localhost", { fetch: async (_, init) => {
			sent.push(JSON.parse(String(init?.body)));
			return sent.length <= failures ? new Response(null, { status: 503 }) : Response.json({ sessions: [], next_cursor: null });
		} });
		const attempt = () => listSessions(memory, { token: "fixture" },
			{ kind: "conversation", query: "test", since: "2026-01-01", cursor }, "UTC");
		for (let i = 0; i < failures; i++) await expect(attempt()).rejects.toMatchObject({ status: 503 });
		expect((await attempt()).note).toContain("No stored session");
		expect(sent).toEqual(Array(failures + 1).fill({ kinds: ["conversation"], query: "test", since: 1767225600, limit: 20, cursor }));
	}), { numRuns: 15 });
});
