/**
 * Session page → transcript text for an agent's context. Mirrors nd-cloud
 * apps/mcp/src/transcript.ts so the remote `loom` server's read_session and this
 * one print the same lines for the same session.
 *
 * A meeting stores one utterance per episode, so a JSON array of episodes spends
 * most of its tokens on repeated keys. An agent reads a meeting the way a person
 * reads minutes, so this renders lines:
 *
 *   ## 2026-11-25 (UTC)
 *   [10:01:22 ep:950287 +2] Alice [participant]: first sentence second sentence third sentence
 *   [10:01:40 ep:950290] Kim [user]: reply
 *
 * Consecutive utterances by the same speaker are merged into one line; the ref is
 * the first merged episode and `+N` says how many more follow it, so every line can
 * still be cited or read. `[user]` marks the person whose memory this is.
 *
 * An assistant line with no label of its own takes the name of the agent that
 * recorded the session (`Loom Bmax [assistant]`), when the server sends one.
 *
 * Withheld lines (only sent when the caller asks for them) carry neither text nor
 * speaker: the memory API nulls the label, and the stub's actor_type is the
 * importer's, not the speaker's, so printing it would put the wrong role on the line.
 */
import type { MemorySessionEpisode } from "../memory.js";
import { speakerName } from "./speaker.js";

/** Shown in place of a line whose text belongs to another member's personal graph. */
export const WITHHELD_TEXT = "(text not visible to you)";
/** Speaker shown on a withheld line: who said it is not visible either. */
export const WITHHELD_SPEAKER = "(another member)";

interface Line {
	date: string;
	time: string;
	ref: string;
	extra: number;
	speaker: string;
	/** The episode's own label as sent. Lines merge when they print the same speaker
	 * and carry exactly this same label (===), so two labels that print alike
	 * ("Ann  Lee", "Ann Lee") stay apart; unlabelled lines merge as they always did. */
	keyLabel: Primitive;
	texts: string[];
	mergeable: boolean;
}

export interface TranscriptOptions {
	/** The session's agent name, shown on assistant lines that carry no label. */
	agentName?: string | null | undefined;
}

type Primitive = string | number | null;

/** A value from the API as a string or number, or null for anything else. Nothing
 * is called on it: an object's toString could be missing or throw. An empty string
 * counts as absent, as it always printed. */
function primitive(value: unknown): Primitive {
	if (typeof value === "string") return value === "" ? null : value;
	if (typeof value === "number") return value;
	return null;
}

/** A role as the API sent it: text (empty included, printed as it always was) or a
 * number; anything else is null and prints as "unknown". */
function rolePrimitive(value: unknown): Primitive {
	return typeof value === "string" || typeof value === "number" ? value : null;
}

/** An episode's own label as sent: falsy values (null, "", 0) are no label, as they
 * always printed; a string or a number is a label; anything else is treated as none. */
function labelKey(label: unknown): Primitive {
	return label ? primitive(label) : null;
}

function ownLabel(label: unknown): string | null {
	const value = labelKey(label);
	return value === null ? null : speakerName(String(value));
}

/** The session's agent name counts only when it is a string. */
function agentLabel(name: unknown): string | null {
	return typeof name === "string" ? speakerName(name) : null;
}

function speakerOf(ep: MemorySessionEpisode, options: TranscriptOptions): string {
	if (ep.withheld) return WITHHELD_SPEAKER;
	const raw = rolePrimitive(ep.actor_type);
	const role = raw === null ? "unknown" : String(raw);
	const label = ownLabel(ep.actor_label) ?? (role === "assistant" ? agentLabel(options.agentName) : null);
	return label ? `${label} [${role}]` : role;
}

function splitTs(ts: string): { date: string; time: string } {
	// ISO-8601 UTC from the memory API: 2026-11-25T10:01:22.123Z
	const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(ts);
	return m?.[1] && m[2] ? { date: m[1], time: m[2] } : { date: "unknown date", time: "--:--:--" };
}

function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** Merge consecutive same-speaker episodes. Withheld lines never merge (nothing to join). */
export function mergeTurns(episodes: readonly MemorySessionEpisode[], options: TranscriptOptions = {}): Line[] {
	const lines: Line[] = [];
	for (const ep of episodes) {
		const { date, time } = splitTs(ep.ts);
		const speaker = speakerOf(ep, options);
		const keyLabel = labelKey(ep.actor_label);
		const mergeable = !ep.withheld;
		const text = ep.withheld ? WITHHELD_TEXT : oneLine(ep.content);
		const prev = lines.at(-1);
		if (prev && prev.mergeable && mergeable && prev.speaker === speaker && prev.keyLabel === keyLabel && prev.date === date) {
			lines[lines.length - 1] = { ...prev, extra: prev.extra + 1, texts: [...prev.texts, text] };
			continue;
		}
		lines.push({ date, time, ref: ep.ref, extra: 0, speaker, keyLabel, texts: [text], mergeable });
	}
	return lines;
}

export function renderTranscript(episodes: readonly MemorySessionEpisode[], options: TranscriptOptions = {}): string {
	const out: string[] = [];
	let date: string | null = null;
	for (const line of mergeTurns(episodes, options)) {
		if (line.date !== date) {
			date = line.date;
			out.push(`## ${date} (UTC)`);
		}
		const ref = line.extra > 0 ? `${line.ref} +${line.extra}` : line.ref;
		out.push(`[${line.time} ${ref}] ${line.speaker}: ${line.texts.filter(Boolean).join(" ")}`);
	}
	return out.join("\n");
}
