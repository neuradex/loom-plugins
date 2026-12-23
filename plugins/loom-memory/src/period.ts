/** Inclusive calendar periods for memory_search and list_sessions. */
import { z } from "zod";

export class ToolInputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ToolInputError";
	}
}

export interface PeriodArgs {
	since?: string | undefined;
	until?: string | undefined;
	timezone?: string | undefined;
}

export interface Period {
	/** unix seconds, inclusive — the memory API's query_time_scope / since / until */
	scope: { since?: number; until?: number };
	/** What the arguments were read as, echoed to the agent so a wrong zone is visible */
	read: { since?: string; until?: string; timezone?: string };
}

const FORMATS =
	'Write a date ("2026-12-14"), a local date and time ("2026-12-14T09:00"), or a time with its offset ("2026-12-14T09:00:00+09:00" or "...Z"). ' +
	'Work out relative words such as "last week" yourself from today\'s date.';

export function periodSchema() {
	return {
		since: z.string().optional().describe('Inclusive start, e.g. "2026-12-14" or "2026-12-14T09:00". Resolve relative dates first.'),
		until: z.string().optional().describe('Inclusive end. A date such as "2026-12-20" covers that whole day.'),
		timezone: z.string().optional().describe("IANA time zone such as Asia/Seoul. Defaults to this machine's time zone."),
	};
}

const VALUE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/i;

interface Wall {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
}

const wallMs = (w: Wall): number => {
	const date = new Date(0);
	date.setUTCFullYear(w.year, w.month - 1, w.day);
	date.setUTCHours(w.hour, w.minute, w.second, 0);
	return date.getTime();
};

function zoneFormatter(timezone: string): Intl.DateTimeFormat {
	try {
		return new Intl.DateTimeFormat("en-US", {
			timeZone: timezone,
			hourCycle: "h23",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
		});
	} catch {
		throw new ToolInputError(
			`The supplied timezone is not a time zone name this server knows. Use an IANA name such as "Asia/Seoul", "Asia/Tokyo", "America/New_York" or "UTC".`,
		);
	}
}

/** How far the zone's wall clock is ahead of UTC at this instant, in ms */
function offsetAt(ms: number, format: Intl.DateTimeFormat): number {
	const part = Object.fromEntries(format.formatToParts(ms).map((p) => [p.type, Number(p.value)]));
	const wall = wallMs({
		year: part.year ?? 0,
		month: part.month ?? 1,
		day: part.day ?? 1,
		hour: part.hour ?? 0,
		minute: part.minute ?? 0,
		second: part.second ?? 0,
	});
	return wall - Math.floor(ms / 1000) * 1000;
}

const DAY_MS = 86_400_000;

/** Try offsets on both sides of a transition, earliest instant first. */
function zonedMs(target: number, format: Intl.DateTimeFormat, allowGap: boolean): number | undefined {
	const before = target - offsetAt(target - DAY_MS, format);
	const after = target - offsetAt(target + DAY_MS, format);
	const local = (ms: number) => ms + offsetAt(ms, format);
	if (local(before) === target) return before;
	if (before === after) return undefined;
	if (local(after) === target) return after;
	if (!allowGap) return undefined;

	// Midnight is inside a forward jump. Find the first real second past the gap,
	// even when the jump started on the previous date.
	let low = after;
	let high = before;
	while (high - low > 1000) {
		const mid = Math.floor((low + high) / 2000) * 1000;
		if (local(mid) < target) low = mid;
		else high = mid;
	}
	return high;
}

interface Edge {
	seconds: number;
	/** Decimal digits without trailing zeros. A date-only end includes the entire second. */
	fraction?: string;
}

function parseEdge(edge: "since" | "until", raw: string, timezone: string | undefined): Edge {
	if (raw.length > 64) throw new ToolInputError(`${edge} is too long. ${FORMATS}`);
	const value = raw.trim();
	const m = VALUE_RE.exec(value);
	if (!m) throw new ToolInputError(`${edge} could not be read. ${FORMATS}`);
	const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
	const wholeDay = m[4] === undefined;
	const wall: Wall = { year, month, day, hour: Number(m[4] ?? 0), minute: Number(m[5] ?? 0), second: Number(m[6] ?? 0) };
	const check = new Date(wallMs(wall));
	if (
		year < 1970 ||
		check.getUTCMonth() + 1 !== month ||
		check.getUTCDate() !== day ||
		wall.hour > 23 ||
		wall.minute > 59 ||
		wall.second > 59
	) {
		throw new ToolInputError(`${edge} is not a real date and time. Check the month, day and hour. ${FORMATS}`);
	}
	const fraction = (m[7] ?? "").replace(/0+$/, "");
	const offset = m[8];
	if (offset) {
		if (/^z$/i.test(offset)) return { seconds: wallMs(wall) / 1000, fraction };
		const digits = offset.replace(/\D/g, "");
		const minutes = Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2));
		if (minutes > 14 * 60 || Number(digits.slice(2)) > 59) {
			throw new ToolInputError(`${edge} has an offset no time zone uses. ${FORMATS}`);
		}
		const sign = offset.startsWith("-") ? -1 : 1;
		return { seconds: wallMs(wall) / 1000 - sign * minutes * 60, fraction };
	}
	if (!timezone) {
		throw new ToolInputError(
			`${edge} does not say which time zone it is in, and a day starts at different moments in different places. ` +
				'Add timezone with the person\'s IANA time zone (for example timezone: "Asia/Seoul"), or write the offset in the value ("2026-12-14T00:00:00+09:00").',
		);
	}
	const format = zoneFormatter(timezone);
	const target = wallMs(wall);
	const instant = zonedMs(target, format, wholeDay);
	if (instant === undefined || instant + offsetAt(instant, format) >= target + DAY_MS) {
		throw new ToolInputError(`${edge} falls in a clock change. Use a time with an explicit offset. ${FORMATS}`);
	}
	if (wholeDay && edge === "until") {
		const next = zonedMs(target + DAY_MS, format, true)!;
		return { seconds: next / 1000 - 1 };
	}
	return { seconds: instant / 1000, fraction };
}

/** An instant as that zone's wall clock with its offset: `2026-12-15T10:00:00+09:00`. Without a zone, unchanged. */
export function inZone(iso: string, timezone: string | undefined): string {
	const ms = Date.parse(iso);
	if (!timezone || Number.isNaN(ms)) return iso;
	const offset = offsetAt(ms, zoneFormatter(timezone));
	const minutes = Math.round(Math.abs(offset) / 60_000);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${new Date(ms + offset).toISOString().slice(0, 19)}${offset < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/** Undefined when neither end was given. Throws ToolInputError when a value cannot be used as written. */
export function parsePeriod(args: PeriodArgs, defaultTimezone?: string): Period | undefined {
	const timezone = args.timezone?.trim() || defaultTimezone;
	if (args.timezone !== undefined) {
		if (args.timezone.length > 64) throw new ToolInputError('Use an IANA timezone such as "Asia/Seoul".');
		zoneFormatter(args.timezone.trim());
	}
	if (args.since === undefined && args.until === undefined) return undefined;
	const start = args.since === undefined ? undefined : parseEdge("since", args.since, timezone);
	const end = args.until === undefined ? undefined : parseEdge("until", args.until, timezone);
	const show = (seconds: number) => inZone(new Date(seconds * 1000).toISOString(), timezone);
	const since = start?.seconds;
	const until = end?.seconds;
	// Canonical decimal strings sort exactly, even beyond floating-point precision.
	const reversedFraction = end?.fraction !== undefined && (start?.fraction ?? "") > end.fraction;
	if (since !== undefined && until !== undefined && (since > until || (since === until && reversedFraction))) {
		throw new ToolInputError(
			`since (${show(since)}) is later than until (${show(until)}). Swap them, or drop until to search from since up to now.`,
		);
	}
	return {
		scope: { ...(since !== undefined ? { since } : {}), ...(until !== undefined ? { until } : {}) },
		read: {
			...(since !== undefined ? { since: show(since) } : {}),
			...(until !== undefined ? { until: show(until) } : {}),
			...(timezone ? { timezone } : {}),
		},
	};
}
