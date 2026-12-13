/** Who is speaking on the assistant side of a session, as the harness that started
 * the agent declares it. Loom reads only these generic variables, never a harness's
 * own ones, so any harness (Orca or another) can declare its agents the same way:
 *
 *   LOOM_HARNESS            the harness's name, e.g. "orca"
 *   LOOM_HARNESS_VERSION    its version, e.g. "1.472.0" (only with LOOM_HARNESS)
 *   LOOM_AGENT_ID           a stable id for the agent, e.g. the bot's id
 *   LOOM_AGENT_NAME         its display name, e.g. "Loom Bmax" (only with the id)
 *   LOOM_AGENT_ROLE         what it is, e.g. "bot" or "worker" (only with id and name)
 *
 * Read in the hook process, which inherits the host's environment. A harness that
 * starts one agent from another must set or clear these for the child; Loom cannot
 * tell an inherited value from a declared one. Nothing here is a credential.
 *
 * An agent is either complete (id and name) or absent: a half-declared agent is
 * dropped rather than stored with a gap. The server reads this to name the agent of
 * a session and to pick the converter for the harness's format; it never decides
 * who the graph owner is. */
export interface SessionIdentity {
	harness?: { name: string; version?: string };
	agent?: { id: string; name: string; role?: string };
}

const MAX = 200;

/** Control characters (C0, C1), line and paragraph separators, and bidi controls and marks. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

/** A declared value: one line of text, at most 200 characters. A value holding any
 * control character, line break included, is rejected as written, before trimming. */
function value(raw: unknown): string | undefined {
	if (typeof raw !== "string" || CONTROL.test(raw)) return undefined;
	const text = raw.trim();
	if (!text || text.length > MAX) return undefined;
	return text;
}

function build(get: (key: string) => unknown): SessionIdentity | undefined {
	const identity: SessionIdentity = {};
	const harness = value(get("harness"));
	if (harness) {
		const version = value(get("harness_version"));
		identity.harness = version ? { name: harness, version } : { name: harness };
	}
	const id = value(get("agent_id")); const name = value(get("agent_name"));
	if (id && name) {
		const role = value(get("agent_role"));
		identity.agent = role ? { id, name, role } : { id, name };
	}
	return identity.harness || identity.agent ? identity : undefined;
}

export function sessionIdentity(env: NodeJS.ProcessEnv): SessionIdentity | undefined {
	return build((key) => env[`LOOM_${key.toUpperCase()}`]);
}

/** The identity a subagent's own session carries: the harness, never the parent's
 * agent, since the subagent is not that agent. */
export function subagentIdentity(identity: SessionIdentity | undefined): SessionIdentity | undefined {
	return identity?.harness ? { harness: identity.harness } : undefined;
}

/** Every field through the credential redactor, so a token declared by mistake is
 * scrubbed before it is stored and again on every path that sends the identity.
 * The result is validated again, so a field that redaction made too long is
 * dropped the same way on every path. */
export function redactIdentity(identity: SessionIdentity | undefined, redact: (text: string) => string): SessionIdentity | undefined {
	if (!identity) return undefined;
	const out: SessionIdentity = {};
	if (identity.harness) {
		const { name, version } = identity.harness;
		out.harness = version === undefined ? { name: redact(name) } : { name: redact(name), version: redact(version) };
	}
	if (identity.agent) {
		const { id, name, role } = identity.agent;
		out.agent = role === undefined ? { id: redact(id), name: redact(name) } : { id: redact(id), name: redact(name), role: redact(role) };
	}
	return decodeIdentity(encodeIdentity(out));
}

/** The stored form: canonical JSON, so an unchanged identity compares equal. */
export function encodeIdentity(identity: SessionIdentity | undefined): string | null {
	return identity ? JSON.stringify(identity) : null;
}

/** A stored identity, validated again; anything malformed reads as none. */
export function decodeIdentity(stored: string | null | undefined): SessionIdentity | undefined {
	if (!stored) return undefined;
	let parsed: unknown;
	try { parsed = JSON.parse(stored); } catch { return undefined; }
	if (!parsed || typeof parsed !== "object") return undefined;
	const { harness, agent } = parsed as { harness?: Record<string, unknown>; agent?: Record<string, unknown> };
	return build((key) => {
		const [group, field] = key.startsWith("harness") ? [harness, key === "harness" ? "name" : "version"] : [agent, key.slice("agent_".length)];
		return group && typeof group === "object" ? group[field] : undefined;
	});
}
