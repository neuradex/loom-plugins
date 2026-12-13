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
import { labelledSpeaker, speakerName } from "./speaker.js";

/** Shown in place of a line whose text belongs to another member's personal graph. */
export const WITHHELD_TEXT = "(text not visible to you)";
/** Speaker shown on a withheld line: who said it is not visible either. */
export const WITHHELD_SPEAKER = "(another member)";

interface Line {
	date: string;
	time: string;
	ref: string;
	extra: number;
	speaker: unknown;
	key: string | null;
	texts: string[];
	mergeable: boolean;
}

export interface TranscriptOptions {
	/** The session's agent name, shown on assistant lines that carry no label. */
	agentName?: string | null | undefined;
}

/** An episode's own label, trimmed: falsy values (null, "", 0) are no label, as they
 * always printed, and so is a blank one; a string or a number is a label; anything
 * else is treated as none, and nothing is called on it (an object's toString could
 * be missing or throw). */
function ownLabel(label: unknown): string | null {
	if (!label || (typeof label !== "string" && typeof label !== "number")) return null;
	return speakerName(String(label)).trim() || null;
}

/** The session's agent name counts only when it is a non-blank string. */
function agentLabel(name: unknown): string | null {
	return typeof name === "string" ? speakerName(name).trim() || null : null;
}

/** Unlabelled lines keep the role exactly as it always printed; next to a label the
 * role is cleaned like the label, so neither can break the line or fake a speaker.
 * `key` is set for a labelled line: the label and role as cleaned, before any
 * look-alike swap, so two labels that print alike ("Ann [VIP]", "Ann (VIP)") stay
 * apart. */
function speakerOf(ep: MemorySessionEpisode, options: TranscriptOptions): { speaker: unknown; key: string | null } {
	if (ep.withheld) return { speaker: WITHHELD_SPEAKER, key: null };
	const role = ep.actor_type ?? "unknown";
	const label = ownLabel(ep.actor_label) ?? (role === "assistant" ? agentLabel(options.agentName) : null);
	if (!label) return { speaker: role, key: null };
	const shownRole = typeof role === "string" ? speakerName(role) : String(role);
	// `: ` ends the speaker on a transcript line, so a colon the speaker would end
	// with or follow by a space prints as a full-width look-alike.
	return { speaker: labelledSpeaker(label, shownRole).replace(/:(?=\s|$)/g, "："), key: JSON.stringify([label, shownRole]) };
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
		const { speaker, key } = speakerOf(ep, options);
		const mergeable = !ep.withheld;
		const text = ep.withheld ? WITHHELD_TEXT : oneLine(ep.content);
		const prev = lines.at(-1);
		if (prev && prev.mergeable && mergeable && prev.speaker === speaker && prev.key === key && prev.date === date) {
			lines[lines.length - 1] = { ...prev, extra: prev.extra + 1, texts: [...prev.texts, text] };
			continue;
		}
		lines.push({ date, time, ref: ep.ref, extra: 0, speaker, key, texts: [text], mergeable });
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
