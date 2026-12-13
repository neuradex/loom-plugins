/** A speaker name or role as recall cards and read_session print it: `NAME [role]`.
 *
 * The name comes from the server (an episode's actor_label, a session's agent name)
 * and ultimately from a harness or a person's display name, so it is printed as it
 * is, with only what would break the line taken out: a line break becomes a space,
 * and other control characters (C0, C1), bidirectional controls and marks, and
 * the invisible U+200B, U+2060 and U+FEFF are dropped. Joiners (U+200C, U+200D)
 * stay: emoji sequences and some scripts need them. */
const LINE_BREAK = /\r\n|[\n\r\u000b\u000c\u0085\u2028\u2029]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2060\ufeff\u202a-\u202e\u2066-\u2069]/g;

export function speakerName(value: string): string {
	return value.replace(LINE_BREAK, " ").replace(CONTROL, "");
}

/** `NAME [role]`, as printed next to a label. A display name is chosen by its owner
 * ("Kim [assistant]"), so brackets inside the name or the role print as ( ) and only
 * the outer pair marks the role. The caller also swaps its own line separator. */
export function labelledSpeaker(label: string, role: string): string {
	const plain = (text: string) => text.replace(/\[/g, "(").replace(/\]/g, ")");
	return `${plain(label)} [${plain(role)}]`;
}
