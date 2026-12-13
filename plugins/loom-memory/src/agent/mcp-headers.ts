import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessToken, authLock } from "./auth.js";
import { readConfig, saveConfig, type Config } from "./config.js";

/**
 * The host's headersHelper for the remote `loom` MCP server (`cli.js mcp-headers`):
 * the plugin's own sign-in, so that server needs no second login.
 *
 * Claude Code stops a headersHelper after 10 seconds, so this helper never refreshes a
 * token itself. A refresh rotates the refresh token, and a helper stopped between Loom's
 * answer and the save would lose the only valid one. When a refresh is due, a detached
 * `cli.js refresh-token` process does it through the plugin's normal refresh path. The
 * host cannot stop that process. The helper only waits, within its budget, for the new
 * token to be saved.
 *
 * Only `{ "Authorization": "Bearer …" }` for a token Loom's MCP endpoint was just seen
 * to accept, or `{}`. `{}` is also the answer on any doubt (a timeout, a 5xx, a busy
 * lock, a refresh still running): the host then falls back to its own MCP login.
 */
export const MCP_HEADERS_BUDGET_MS = 6_500;
const PROBE_TIMEOUT_MS = 1_500;
/** A token this close to expiry is refreshed before it is handed out: the same margin
 * as the refresh itself (accessToken), which leaves a token with more time unchanged. */
const REFRESH_MARGIN_MS = 60_000;

/** Starts a refresh the caller does not wait on; `rejected` names, by digest, a token
 * Loom refused, to be replaced even before its expiry. */
export type BackgroundRefresh = (rejected?: string) => void;

export const tokenDigest = (token: string) => createHash("sha256").update(token).digest("base64url");

/** `cli.js refresh-token` in its own process group, so stopping the helper does not
 * stop it. Only a digest of the token is passed on the command line, never the token. */
export function detachedRefresh(cliPath: string): BackgroundRefresh {
	return (rejected) => {
		const child = spawn(process.execPath, [cliPath, "refresh-token", ...rejected ? ["--rejected", rejected] : []],
			{ detached: true, stdio: "ignore", env: process.env, windowsHide: true });
		child.on("error", () => { /* the helper gives {} and the host's own login applies */ });
		child.unref();
	};
}

/** The work of `cli.js refresh-token`: the plugin's normal refresh, with its normal
 * lock and timeout. With `rejected`, only while the stored token is still that one. */
export async function refreshForHelper(home: string, rejected?: string, fetcher = fetch): Promise<void> {
	const config = await readConfig(home);
	if (!config.oauth || config.oauth.needsReconnect) return;
	if (rejected && tokenDigest(config.token) !== rejected) return; // already replaced
	await accessToken(home, config, fetcher, rejected ? config.token : undefined);
}

/** One request to the MCP endpoint. Only a 401 is a rejection and only a 2xx an
 * acceptance; a timeout, a 5xx or anything else is unknown. */
async function tokenVerdict(endpoint: string, token: string, fetcher: typeof fetch, timeoutMs: number): Promise<"ok" | "rejected" | "unknown"> {
	if (timeoutMs < 200) return "unknown";
	try {
		const response = await fetcher(endpoint, { method: "POST", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "loom-memory-headers", version: "1" } } }) });
		await response.body?.cancel();
		return response.status === 401 ? "rejected" : response.ok ? "ok" : "unknown";
	} catch { return "unknown"; }
}

/** Waits for a token other than `previous` to be saved; undefined when the sign-in now
 * needs reconnecting or nothing changed by `until`. */
async function savedAfter(home: string, previous: string, until: number): Promise<Config | undefined> {
	while (Date.now() < until) {
		await new Promise(resolve => setTimeout(resolve, 100));
		let config: Config;
		try { config = await readConfig(home); } catch { return undefined; }
		if (!config.oauth || config.oauth.needsReconnect) return undefined;
		if (config.token !== previous) return config;
	}
	return undefined;
}

/** Loom rejected even a freshly refreshed token: the sign-in is marked to need
 * reconnecting, so the login link is offered again and a browser sign-in may replace
 * it. Skipped when the lock is not free within `waitMs`. */
async function markRejected(home: string, token: string, waitMs: number): Promise<void> {
	if (waitMs < 50) return;
	await authLock(home, async () => {
		const latest = await readConfig(home);
		if (latest.oauth && latest.token === token && !latest.oauth.needsReconnect) {
			await saveConfig({ ...latest, oauth: { ...latest.oauth, needsReconnect: true } }, home);
		}
	}, waitMs).catch(() => { /* marked on a later call */ });
}

export async function mcpHeaders(home: string, serverUrl: string | undefined,
	options: { refresh?: BackgroundRefresh | undefined; fetcher?: typeof fetch } = {}): Promise<Record<string, string>> {
	const started = Date.now();
	const end = started + MCP_HEADERS_BUDGET_MS;
	const left = () => end - Date.now();
	const fetcher = options.fetcher ?? fetch;
	try {
		let config = await readConfig(home);
		if (!config.oauth || config.oauth.needsReconnect || !serverUrl) return {};
		// Exactly the registered endpoint, at most with one trailing slash.
		const endpoint = `${config.url.replace(/\/+$/, "")}/mcp`;
		if (serverUrl !== endpoint && serverUrl !== `${endpoint}/`) return {};
		let refreshed = false;
		if (config.oauth.expiresAt <= Date.now() + REFRESH_MARGIN_MS) {
			if (!options.refresh) return {};
			options.refresh();
			const next = await savedAfter(home, config.token, end - PROBE_TIMEOUT_MS);
			if (!next) return {};
			config = next; refreshed = true;
		}
		const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
		const verdict = await tokenVerdict(endpoint, config.token, fetcher, Math.min(PROBE_TIMEOUT_MS, left()));
		if (verdict !== "rejected") return verdict === "ok" ? bearer(config.token) : {};
		if (!refreshed) {
			// Rejected before its expiry (revoked, or Loom's keys rotated): one refresh, if
			// there is time to see it saved and checked.
			if (!options.refresh || left() < 2 * PROBE_TIMEOUT_MS) return {};
			options.refresh(tokenDigest(config.token));
			const next = await savedAfter(home, config.token, end - PROBE_TIMEOUT_MS);
			if (!next) return {};
			const again = await tokenVerdict(endpoint, next.token, fetcher, Math.min(PROBE_TIMEOUT_MS, left()));
			if (again !== "rejected") return again === "ok" ? bearer(next.token) : {};
			config = next;
		}
		await markRejected(home, config.token, Math.min(500, left() - 100));
		return {};
	} catch { return {}; }
}
