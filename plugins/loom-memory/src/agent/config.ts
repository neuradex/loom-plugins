import { mkdir, readFile, writeFile, chmod, rename, rm } from "node:fs/promises";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { Redactor } from "./redact.js";

export const configSchema = z.object({
	token: z.string().min(1),
	userId: z.string().uuid().optional(),
	oauth: z.object({ refreshToken: z.string().min(1), expiresAt: z.number().positive(), needsReconnect: z.boolean().optional() }).strict().optional(),
	url: z.string().url().default("https://api.neuradex.ai"),
	graph: z.string().min(1).optional(),
	// One enrollment enables full capture. This is not a per-event importance filter.
	capture: z.boolean().default(true),
	recall: z.boolean().default(true),
	batchEvents: z.number().int().min(1).max(500).default(100),
	batchBytes: z.number().int().min(16_384).max(2_097_152).default(524_288),
	flushMs: z.number().int().min(1_000).max(60_000).default(10_000),
	maxQueueBytes: z.number().int().min(1_048_576).default(1_073_741_824),
	segmentIdleMs: z.number().int().min(10_000).default(60_000),
	segmentMaxMs: z.number().int().min(60_000).default(300_000),
}).strict();
export type Config = z.infer<typeof configSchema>;
export class NotConnectedError extends Error {
	constructor() { super("Loom is not signed in. Read memory_status for a login link."); }
}

export const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
export function dataHome(): string {
	return resolve(process.env.LOOM_MEMORY_HOME ?? join(homedir(), ".loom", "agent-memory"));
}

export function validateConfig(value: unknown): Config {
	const config = configSchema.parse(value);
	if (config.oauth && !config.userId) throw new Error("OAuth configuration requires an account identity.");
	const url = new URL(config.url);
	if (url.username || url.password || url.search || url.hash ||
		(url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
		throw new Error("Memory URL must use HTTPS (HTTP is allowed only on loopback), without credentials, query or fragment.");
	}
	config.url = config.url.replace(/\/+$/, "");
	return config;
}

export async function readConfig(home = dataHome()): Promise<Config> {
	let value: unknown;
	try { value = JSON.parse(await readFile(join(home, "config.json"), "utf8")); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			throw new NotConnectedError();
		}
		throw new Error("Loom Memory config.json cannot be read or parsed. Repair it with the configure command.");
	}
	return validateConfig(value);
}

export async function saveConfig(value: unknown, home = dataHome()): Promise<void> {
	const config = validateConfig(value);
	await mkdir(home, { recursive: true, mode: 0o700 });
	await retireCredentials(home, config);
	await atomicJson(join(home, "config.json"), config);
}

/** Credentials replaced by a refresh or a new enrollment, kept so that a value an
 * agent printed shortly before the rotation is still scrubbed when its transcript
 * line is collected afterwards. A separate file, because config.json is strict and
 * older plugin versions sharing this home would reject an extra field. */
export const RETIRED_CREDENTIALS = "retired-credentials.json";
/** Retired credentials kept (a refresh or re-enrollment retires at most two). */
const RETIRED_LIMIT = 16;
const RETIRED_MAX_AGE_MS = 7 * 86_400_000;
/** Login secrets (a listener's link key and CLI key) expire by age, like credentials,
 * not by count: a key that falls out could still be in a transcript collected later.
 * This cap only bounds a broken setup. A listener lives at least 30 minutes and has two
 * keys, so 7 days hold at most about 670; login.json's `unretired` shares the cap, so
 * everything carried there always fits here. Kept apart from RETIRED_LIMIT so login
 * secrets never push a credential out. */
export const LOGIN_SECRET_LIMIT = 1024;
interface RetiredCredential { value: string; retiredAt: number; kind?: "login" }
/** Newest first: at most RETIRED_LIMIT credentials and LOGIN_SECRET_LIMIT login secrets. */
function capRetired(entries: RetiredCredential[]): RetiredCredential[] {
	const login = entries.filter((entry) => entry.kind === "login").slice(0, LOGIN_SECRET_LIMIT);
	return entries.filter((entry) => entry.kind !== "login").slice(0, RETIRED_LIMIT).concat(login);
}

function credentialsIn(value: unknown): string[] {
	const config = value && typeof value === "object" ? value as { token?: unknown; oauth?: { refreshToken?: unknown } } : {};
	return [config.token, config.oauth?.refreshToken].filter((item): item is string => typeof item === "string" && item.length > 0);
}

function readRetired(home: string, now = Date.now()): RetiredCredential[] {
	try {
		const entries = JSON.parse(readFileSync(join(home, RETIRED_CREDENTIALS), "utf8")) as unknown;
		if (!Array.isArray(entries)) return [];
		return entries.filter((entry): entry is RetiredCredential => typeof entry?.value === "string" && entry.value.length > 0 &&
			typeof entry.retiredAt === "number" && now - entry.retiredAt < RETIRED_MAX_AGE_MS);
	} catch { return []; }
}

async function retireCredentials(home: string, next: Config): Promise<void> {
	let previous: unknown;
	try { previous = JSON.parse(await readFile(join(home, "config.json"), "utf8")); } catch { return; }
	const kept = new Set(credentialsIn(next));
	const retired = credentialsIn(previous).filter((value) => !kept.has(value));
	if (!retired.length) return;
	const now = Date.now();
	const entries = [...retired.map((value) => ({ value, retiredAt: now })),
		...readRetired(home, now).filter((entry) => !retired.includes(entry.value) && !kept.has(entry.value))];
	await atomicJson(join(home, RETIRED_CREDENTIALS), capRetired(entries));
}

/** Adds values that must stay scrubbed after they stop being live (the browser login's
 * link secret and CLI key once login.json goes away). Caller holds authLock. */
export async function retireLoginKeys(home: string, values: readonly string[]): Promise<void> {
	const fresh = values.filter((value) => value.length >= 12);
	if (!fresh.length) return;
	const now = Date.now();
	// The values given are never cut: the caller removes their only other copy
	// (login.json) once this returns. The bound applies to older entries only.
	const older = readRetired(home, now).filter((entry) => !fresh.includes(entry.value));
	const olderLogin = older.filter((entry) => entry.kind === "login").slice(0, Math.max(0, LOGIN_SECRET_LIMIT - fresh.length));
	await atomicJson(join(home, RETIRED_CREDENTIALS), [...fresh.map((value) => ({ value, retiredAt: now, kind: "login" as const })),
		...older.filter((entry) => entry.kind !== "login").slice(0, RETIRED_LIMIT), ...olderLogin]);
}

/** The browser login's link secret and CLI key (login.json), which are not
 * credentials but must not leave the machine in captured text either. */
function loginKeys(home: string): string[] {
	try {
		const login = JSON.parse(readFileSync(join(home, "login.json"), "utf8")) as { key?: unknown; cliKey?: unknown; unretired?: unknown };
		const carried = Array.isArray(login.unretired) ? login.unretired.slice(0, LOGIN_SECRET_LIMIT) : [];
		return [login.key, login.cliKey, ...carried].filter((item): item is string => typeof item === "string" && item.length >= 32);
	} catch { return []; }
}

/** How often the capture path re-checks the credential files for a rotation made
 * by another process. */
const REDACTOR_RECHECK_MS = 1_000;
const redactors = new Map<string, { checkedAt: number; stamp: string; redactor: Redactor }>();
const fileStamp = (path: string): string => {
	try { const stat = statSync(path); return `${stat.ino}:${stat.mtimeMs}:${stat.size}`; } catch { return "-"; }
};

/** Scrubs this plugin's own credentials: the access and refresh token of the
 * process's config, of config.json on disk (another process may have rotated
 * them), and the recently retired ones. Cached; cheap enough to call per record. */
export function credentialRedactor(home: string, config: Config, now = Date.now()): Redactor {
	const own = credentialsIn(config);
	const key = `${home}\0${digest(own.join("\0"))}`;
	const cached = redactors.get(key);
	// A login listener another process starts writes its keys to login.json, and a record
	// captured right after may carry them: that file is checked on every call, not once a
	// second like the credential files.
	const loginStamp = fileStamp(join(home, "login.json"));
	if (cached && now - cached.checkedAt < REDACTOR_RECHECK_MS && cached.stamp.endsWith(`|${loginStamp}`)) return cached.redactor;
	const stamp = `${fileStamp(join(home, "config.json"))}|${fileStamp(join(home, RETIRED_CREDENTIALS))}|${loginStamp}`;
	if (cached && cached.stamp === stamp) { cached.checkedAt = now; return cached.redactor; }
	let stored: unknown;
	try { stored = JSON.parse(readFileSync(join(home, "config.json"), "utf8")); } catch { /* in-memory config still applies */ }
	const redactor = new Redactor([...own, ...credentialsIn(stored), ...readRetired(home, now).map((entry) => entry.value), ...loginKeys(home)]);
	if (redactors.size > 32) redactors.clear();
	redactors.set(key, { checkedAt: now, stamp, redactor });
	return redactor;
}

export async function atomicJson(path: string, value: unknown): Promise<void> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
		await chmod(temporary, 0o600);
		await rename(temporary, path);
	} finally { await rm(temporary, { force: true }); }
}

// OAuth refresh changes credentials, never the account/graph owning the outbox.
// Legacy manually configured tokens retain their original queue key.
export function accountKey(config: Config): string {
	return digest(JSON.stringify([config.url, config.graph ?? "", config.userId ? `user:${config.userId}` : config.token]));
}

// Authentication is shared across project graphs; queue ownership is not.
export function credentialKey(config: Config): string {
	return accountKey({ ...config, graph: undefined });
}
