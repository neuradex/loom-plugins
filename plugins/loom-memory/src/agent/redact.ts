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

// Characters of a credential value: base64/base64url, JWT dots, URL escapes. No
// brackets, commas, `$` or quotes, so code such as f(refresh_token=tok),
// os.environ["CLIENT_SECRET"] or $(cat token.txt) is never consumed.
const VALUE = "[A-Za-z0-9_.~+/%-]";
// An unquoted value must end at a delimiter, so a prefix of a longer expression is
// never taken; a quoted value must fill its whole string.
// Backticks close markdown inline code (`CLIENT_SECRET=…`); : | < > ! close
// values in tables, markup and shell.
const END = String.raw`(?=$|[\s&"'\\,;)\]}#\x60:|<>!])`;
const CLOSE = String.raw`(?=\\*["'])`;
// Aligned JSON or YAML can pad a field: allow a long but bounded run of spaces
// on each side of the colon. The runs are separated by the required colon.
const FIELD_SPACE = 64;
// Padding around the colon: up to four line breaks, each line's run of up to
// FIELD_SPACE spaces and tabs counted on its own, raw or JSON-escaped (\t, \n, \r\n,
// and a lone \r, which old Mac files and some terminals print as a line break)
// at any depth up to six levels of escaping (32 backslashes), so a pretty-printed
// field split across lines and indented ("accessToken":\n\t\t"…") is still
// recognized inside a captured record.
const RUN = String.raw`(?:[ \t]|\\{1,32}t){0,${FIELD_SPACE}}`;
// \r\n is one break; a lone \r or \n is one too. The escaped forms differ at the
// letter after their backslashes, so no two alternatives match the same text.
const BREAK = String.raw`(?:\r\n?|\n|\\{1,32}r(?:\\{1,32}n)?|\\{1,32}n)`;
const GAP = String.raw`${RUN}(?:${BREAK}${RUN}){0,4}`;
// Every repetition below is bounded or followed by a required literal, so matching
// stays linear in the input: this runs inside the synchronous collect transaction.
// OAuth-shaped fields, at any depth of JSON string escaping:
//   "refreshToken":"…"   \"refresh_token\":\"…\"   'client_secret': '…'
const QUOTED_FIELD = new RegExp(String.raw`((?:refresh|access)_?token|client_?secret)(\\*["']${GAP}:${GAP}\\*["'])((?:bearer[ \t]{1,8})?)${VALUE}{8,}=*${CLOSE}`, "gi");
// Form bodies and environment assignments: refresh_token=…&, CLIENT_SECRET=…
const FORM_FIELD = new RegExp(String.raw`((?:refresh|access)_token|client_secret)=(?!=)(${VALUE}{16,}=*)${END}`, "gi");
// Authorization: Bearer …, also as an escaped JSON header ("authorization":"Bearer …").
const BEARER = new RegExp(String.raw`(authorization\\*["']?[ \t]{0,8}[:=][ \t]{0,8}(?:\\*["'][ \t]{0,8})?bearer[ \t]{1,8})${VALUE}{8,}=*${END}`, "gi");
// The plugin's own sign-in addresses: a pasted loopback callback (one-time code and
// state) and a direct authorization link (state), whose whole query is replaced, and
// the login link's secret. They are matched however the address was stored: with
// localhost or [::1], percent-encoded (%3A %2F %3F), with JSON-escaped slashes, or
// with JSON unicode escapes (\u002f \u003a \u003f, at any escaping depth).
// One backslash run serves both escapes, so a long run of backslashes is scanned once.
const SLASH = String.raw`(?:\\{0,8}(?:\/|(?<=\\)u002[fF])|%2F)`;
const COLON = String.raw`(?::|%3A|\\{1,8}u003[aA])`;
const QUESTION = String.raw`(?:\?|%3F|\\{1,8}u003[fF])`;
const LOOPBACK = String.raw`(?:127\.0\.0\.1|localhost|\[::1\]|%5B%3A%3A1%5D)${COLON}\d{1,5}`;
// A query runs until whitespace, a quote, markup or an escaped quote (\" at any depth);
// escaped separators such as \u0026 or \\u0026 are part of it.
// Unbounded but linear: the two alternatives never match the same character and
// nothing follows, so there is no backtracking. A prefix cap would leave the rest of a
// padded query (with its code) in place.
const QUERY = String.raw`(?:[^\s"'<>\x60\\]|\\{1,8}(?![\\"']))+`;
const LOGIN_QUERY = new RegExp(String.raw`(${LOOPBACK}${SLASH}callback${QUESTION}|${SLASH}oauth${SLASH}authorize${QUESTION})${QUERY}`, "gi");
const LOGIN_KEY = new RegExp(String.raw`(${LOOPBACK}${SLASH}(?:login|direct)${SLASH})[A-Za-z0-9_-]{32,64}`, "gi");
// One scan decides whether the patterns above need to run at all.
const HINT = /(?:refresh|access)_?token|client_?secret|authoriz|callback|login|direct/i;

/** An unquoted assignment can be code (refresh_token=self.refresh_token): take its
 * value only when it looks generated, carrying a digit or a base64/URL symbol, or
 * when it is long. */
function generated(value: string): boolean {
	return value.length >= 32 || /[0-9+/~%-]/.test(value);
}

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
			.replace(QUOTED_FIELD, (_, key: string, separator: string, bearer: string) => `${key}${separator}${bearer}${REDACTED}`)
			.replace(FORM_FIELD, (match: string, key: string, value: string) => generated(value) ? `${key}=${REDACTED}` : match)
			.replace(BEARER, (_, prefix: string) => `${prefix}${REDACTED}`)
			.replace(LOGIN_QUERY, (_, prefix: string) => `${prefix}${REDACTED}`)
			.replace(LOGIN_KEY, (_, prefix: string) => `${prefix}${REDACTED}`);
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
