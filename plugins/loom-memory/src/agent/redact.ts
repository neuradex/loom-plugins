/**
 * Client-side credential scrubbing for captured records. A tool result can print
 * the plugin's own config (an agent once printed oauth.refreshToken into a
 * tool_result), and inside a transcript line that value sits in escaped JSON,
 * where server-side redaction does not see it. Everything here runs on the
 * capture hot path, so it is string searching only: no parsing unless a
 * replacement would otherwise break a JSON document.
 *
 * Never log, return or throw the values this module is given.
 */

export const REDACTED = "[REDACTED]";

/** Shorter values are not realistic bearer credentials and would match ordinary text. */
export const MIN_SECRET_LENGTH = 12;

// OAuth-shaped fields, at any depth of JSON string escaping:
//   "refreshToken":"…"   \"refresh_token\":\"…\"   'client_secret': '…'
// The value stops at the first quote or backslash, so a replacement never crosses
// a JSON string boundary and the document stays valid.
const QUOTED_FIELD = /((?:refresh|access)_?token|client_?secret)(\\*["']\s*:\s*\\*["'])([^"'\\]+)/gi;
// Form bodies and environment assignments: refresh_token=…&, CLIENT_SECRET=…
const FORM_FIELD = /((?:refresh|access)_token|client_secret)=([^&\s"'\\]+)/gi;
// Authorization: Bearer …, also as an escaped JSON header ("authorization":"Bearer …").
const BEARER = /(authorization\\*["']?\s*[:=]\s*\\*["']?\s*bearer\s+)([^\s"'\\,;]+)/gi;
// One scan decides whether the three patterns above need to run at all.
const HINT = /(?:refresh|access)_?token|client_?secret|authorization/i;

/** The forms a credential takes in captured text, longest first. Escaping does not
 * change the base64url characters tokens are made of, so the raw form also matches
 * at any JSON escaping depth; the other forms cover values with other characters
 * and a value that was base64-encoded on its own. */
function forms(secret: string): string[] {
	const bytes = Buffer.from(secret, "utf8");
	// Only whole 3-byte groups encode the same way wherever the value sits in a
	// longer encoded stream's prefix; the last one or two bytes may stay visible.
	const whole = bytes.subarray(0, bytes.length - (bytes.length % 3));
	const found = new Set([
		secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret),
		whole.toString("base64"), whole.toString("base64url"),
	]);
	return [...found].filter((form) => form.length >= MIN_SECRET_LENGTH).sort((a, b) => b.length - a.length);
}

export class Redactor {
	private readonly needles: readonly string[];
	constructor(secrets: Iterable<string | undefined | null>) {
		const needles = new Set<string>();
		for (const secret of secrets) {
			if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) continue;
			for (const form of forms(secret)) needles.add(form);
		}
		this.needles = [...needles].sort((a, b) => b.length - a.length);
	}

	/** Replaces known credentials and OAuth-shaped values. Returns the same string
	 * when nothing matched. */
	text(value: string): string {
		let result = value;
		for (const needle of this.needles) {
			if (result.includes(needle)) result = result.replaceAll(needle, REDACTED);
		}
		if (!HINT.test(result)) return result;
		return result
			.replace(QUOTED_FIELD, (_, key: string, separator: string) => `${key}${separator}${REDACTED}`)
			.replace(FORM_FIELD, (_, key: string) => `${key}=${REDACTED}`)
			.replace(BEARER, (_, prefix: string) => `${prefix}${REDACTED}`);
	}

	/** text() for a JSON document: the result is valid JSON whenever the input is.
	 * A known credential containing quotes or backslashes could otherwise cut an
	 * escape sequence in half; that rare case is scrubbed value by value instead. */
	json(document: string): string {
		const result = this.text(document);
		if (result === document) return result;
		try { JSON.parse(result); return result; } catch { /* fall back below */ }
		let parsed: unknown;
		try { parsed = JSON.parse(document); }
		catch { return result; }
		return JSON.stringify(this.value(parsed));
	}

	private value(input: unknown): unknown {
		if (typeof input === "string") return this.text(input);
		if (Array.isArray(input)) return input.map((item) => this.value(item));
		if (input && typeof input === "object") {
			return Object.fromEntries(Object.entries(input).map(([key, item]) => [this.text(key), this.value(item)]));
		}
		return input;
	}
}
