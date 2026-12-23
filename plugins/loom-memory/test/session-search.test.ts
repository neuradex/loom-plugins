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

it.each([
	["America/Santiago", "2026-09-05", 1788580800, 1788667199],
	["America/Santiago", "2026-09-06", 1788667200, 1788749999],
	["America/Santiago", "2026-04-04", 1775271600, 1775361599],
	["America/Santiago", "2026-04-05", 1775361600, 1775447999],
	["America/New_York", "2026-03-08", 1772946000, 1773028799],
	["America/New_York", "2026-11-01", 1793505600, 1793595599],
	["America/Havana", "2026-11-01", 1793505600, 1793595599],
	["Asia/Tokyo", "2026-12-14", 1797174000, 1797260399],
	["Asia/Seoul", "2026-12-14", 1797174000, 1797260399],
] as const)("calendar bounds in %s on %s", (timezone, date, since, until) => {
	expect(parsePeriod({ since: date, until: date, timezone })?.scope).toEqual({ since, until });
});

it.each([
	["America/Santiago", "2026-09-06T00:30"],
	["America/New_York", "2026-03-08T02:30"],
])("rejects a missing local time in %s", (timezone, since) => {
	expect(() => parsePeriod({ since, timezone })).toThrow(/clock change/);
});

it("joins adjacent dates across random time zones", () => {
	const date = (day: number) => new Date(day * 86400000).toISOString().slice(0, 10);
	fc.assert(fc.property(fc.constantFrom(...Intl.supportedValuesOf("timeZone")), fc.integer({ min: 18262, max: 25566 }),
		(timezone, day) => {
			const end = parsePeriod({ until: date(day), timezone })!.scope.until!;
			expect(end + 1).toBe(parsePeriod({ since: date(day + 1), timezone })!.scope.since);
		}), { numRuns: 300 });
});

it.each([
	["2026-01-01T00:00:00.900Z", "2026-01-01T00:00:00.100Z"],
	["2026-01-01T00:00:00.10000000000000000002", "2026-01-01T00:00:00.10000000000000000001"],
	["2026-01-01T09:00:00.100001+09:00", "2026-01-01T00:00:00.100000Z"],
])("rejects reversed fractions starting at %s", (since, until) => {
	expect(() => parsePeriod({ since, until }, "UTC")).toThrow(/is later than until/);
});

it.each([["100", "900"], ["900", "900"], ["9", "900"], ["10000000000000000001", "10000000000000000002"]])(
	"accepts ordered fractions .%s through .%s", (a, b) => {
		const stamp = (digits: string) => '2026-01-01T00:00:00.' + digits + 'Z';
		expect(parsePeriod({ since: stamp(a), until: stamp(b) })?.scope).toEqual({ since: 1767225600, until: 1767225600 });
	},
);

it("includes every fraction of the last second of a date", () => {
	expect(parsePeriod({ since: "2026-01-01T23:59:59.999999999", until: "2026-01-01" }, "UTC")?.scope)
		.toEqual({ since: 1767311999, until: 1767311999 });
});

it("uses the first repeated midnight east of UTC", () => {
	for (const since of ["2021-10-29", "2021-10-29T00:00"]) {
		expect(parsePeriod({ since }, "Asia/Amman")?.scope.since).toBe(Date.parse("2021-10-28T21:00Z") / 1000);
	}
});

it("rejects a skipped date but includes the preceding day", () => {
	expect(() => parsePeriod({ since: "2011-12-30" }, "Pacific/Apia")).toThrow(/clock change/);
	expect(parsePeriod({ until: "2011-12-29" }, "Pacific/Apia")?.scope.until).toBe(Date.parse("2011-12-30T09:59:59Z") / 1000);
});
