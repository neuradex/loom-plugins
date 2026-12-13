/** A speaker name or role as recall cards and read_session print it: `NAME [role]`.
 *
 * The name comes from the server (an episode's actor_label, a session's agent name)
 * and ultimately from a harness or a person's display name, so it is printed as it
 * is, with only what would break the line taken out: a line break becomes a space,
 * and other control characters (C0, C1) and bidirectional controls are dropped. */
const LINE_BREAK = /\r\n|[\n\r\u000b\u000c\u0085\u2028\u2029]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

export function speakerName(value: string): string {
	return value.replace(LINE_BREAK, " ").replace(CONTROL, "");
}
