/** A speaker name as recall cards and read_session print it: `NAME [role]`.
 *
 * The name comes from the server (an episode's actor_label, a session's agent name)
 * and ultimately from a harness or a person's display name, so it can hold anything.
 * Printed as is, it could break the line it sits in: a newline splits the line, a
 * `[`/`]` fakes the role, a `:` or `·` moves the speaker/text separator into the
 * name, and decoded `<`/`>` puts markup into the model's context. Control characters
 * (NUL included) become spaces, and these characters
 * are swapped for look-alikes that carry no meaning in either format. */
const NEUTRAL: Record<string, string> = { "[": "(", "]": ")", "<": "‹", ">": "›", ":": "：", "·": "・" };

export function speakerName(value: string): string | null {
	// eslint-disable-next-line no-control-regex
	const text = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().replace(/[[\]<>:·]/g, (c) => NEUTRAL[c]!);
	return text || null;
}
