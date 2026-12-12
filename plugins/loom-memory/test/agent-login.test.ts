import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignJWT } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readConfig, saveConfig } from "../src/agent/config.js";
import { CLIENT_FILE, finishLoginFromUrl, LOGIN_FILE, loginLink, runLoginListener } from "../src/agent/login.js";
import { connectionHook, createRuntime, mergeHookOutput } from "../src/agent/runtime.js";
import { HEARTBEAT_META } from "../src/agent/server.js";

const USER_ID = "22222222-2222-4222-8222-222222222222";
const sign = (sub = USER_ID, scope = "memory:read memory:write") => new SignJWT({ scope }).setProtectedHeader({ alg: "HS256" })
	.setSubject(sub).setAudience("mcp").setIssuedAt().setExpirationTime("1h").sign(new TextEncoder().encode("fixture-secret"));

/** A stand-in for Loom's authorization server with the same rules as nd-cloud's
 * gateway: exact redirect_uri match, S256 PKCE, single-use codes. The identity
 * provider's login page is skipped: /oauth/authorize redirects straight back. */
interface Fake { url: string; registrations: Array<{ redirect_uris: string[] }>; tokenRequests: URLSearchParams[]; accountId: string; close(): Promise<void> }
async function fakeLoom(): Promise<Fake> {
	const clients = new Map<string, string[]>();
	const codes = new Map<string, { challenge: string; clientId: string; redirectUri: string }>();
	const fake = { registrations: [] as Array<{ redirect_uris: string[] }>, tokenRequests: [] as URLSearchParams[], accountId: USER_ID } as Fake;
	const server: Server = createServer(async (req, res) => {
		const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk as Buffer);
		const body = Buffer.concat(chunks).toString();
		const url = new URL(req.url!, "http://x");
		const json = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
		if (url.pathname === "/oauth/register") {
			const parsed = JSON.parse(body) as { redirect_uris: string[] };
			fake.registrations.push(parsed);
			const id = `mcp_${randomUUID().replace(/-/g, "")}`; clients.set(id, parsed.redirect_uris);
			return json(201, { client_id: id, redirect_uris: parsed.redirect_uris, token_endpoint_auth_method: "none" });
		}
		if (url.pathname === "/oauth/authorize") {
			const q = Object.fromEntries(url.searchParams);
			if (!clients.get(q.client_id!)?.includes(q.redirect_uri!)) { res.writeHead(400); return res.end("redirect_uri mismatch"); }
			if (q.code_challenge_method !== "S256" || q.response_type !== "code" || q.scope !== "memory:read memory:write" || q.resource !== `${fake.url}/mcp`) {
				res.writeHead(400); return res.end("bad request");
			}
			const code = randomUUID(); codes.set(code, { challenge: q.code_challenge!, clientId: q.client_id!, redirectUri: q.redirect_uri! });
			const back = new URL(q.redirect_uri!); back.searchParams.set("code", code); back.searchParams.set("state", q.state!);
			res.writeHead(302, { location: back.toString() }); return res.end();
		}
		if (url.pathname === "/oauth/token") {
			const form = new URLSearchParams(body); fake.tokenRequests.push(form);
			const grant = codes.get(form.get("code")!); codes.delete(form.get("code")!);
			if (!grant || createHash("sha256").update(form.get("code_verifier")!).digest("base64url") !== grant.challenge
				|| form.get("client_id") !== grant.clientId || form.get("redirect_uri") !== grant.redirectUri) return json(400, { error: "invalid_grant" });
			return json(200, { access_token: await sign(fake.accountId), token_type: "Bearer", expires_in: 3600, refresh_token: `refresh-${randomUUID()}`, scope: "memory:read memory:write" });
		}
		if (url.pathname === "/mcp") {
			return json(200, { result: { content: [{ type: "text", text: JSON.stringify({ graphs: [{ kind: "personal", id: fake.accountId }] }) }] } });
		}
		json(404, {});
	});
	await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
	fake.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	fake.close = () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); });
	return fake;
}

const cleanup: Array<() => unknown> = [];
let previousUrl: string | undefined;
beforeEach(() => { previousUrl = process.env.LOOM_MEMORY_API_URL; });
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
	if (previousUrl === undefined) delete process.env.LOOM_MEMORY_API_URL; else process.env.LOOM_MEMORY_API_URL = previousUrl;
});
async function setup() {
	const home = await mkdtemp(join(tmpdir(), "loom-login-"));
	cleanup.push(() => rm(home, { recursive: true, force: true }));
	const fake = await fakeLoom(); cleanup.push(() => fake.close());
	process.env.LOOM_MEMORY_API_URL = fake.url;
	const listeners: Array<Promise<string>> = [];
	// In-process stand-in for the detached `cli.js login-listener`.
	const launch = () => { listeners.push(runLoginListener(home)); };
	cleanup.push(async () => {
		// Make any listener still waiting give up, then let it finish.
		await rm(join(home, LOGIN_FILE), { force: true });
		await Promise.allSettled(listeners);
	});
	return { home, fake, launch, listeners };
}

describe("the plugin's own browser login", () => {
	it("hands out one link and is connected once the browser comes back, without complete_connection", async () => {
		const { home, fake, launch, listeners } = await setup();
		const link = await loginLink(home, { launch });
		expect(link?.url.startsWith(`${fake.url}/oauth/authorize?`)).toBe(true);
		expect(listeners).toHaveLength(1);
		// A second caller (another session's hook) gets the same link from the same listener.
		expect(await loginLink(home, { launch })).toEqual(link);
		expect(listeners).toHaveLength(1);
		const query = new URL(link!.url).searchParams;
		expect(query.get("redirect_uri")).toBe(`http://127.0.0.1:${link!.port}/callback`);
		expect(fake.registrations).toEqual([expect.objectContaining({ redirect_uris: [query.get("redirect_uri")] })]);
		const saved = JSON.parse(await readFile(join(home, LOGIN_FILE), "utf8"));
		expect(link!.url).not.toContain(saved.verifier);
		expect((await stat(join(home, LOGIN_FILE))).mode & 0o777).toBe(0o600);

		const page = await fetch(link!.url); // follows the redirect into the loopback listener
		expect(page.status).toBe(200);
		expect(await page.text()).toContain("Loom is connected");
		expect(await listeners[0]).toBe("signed_in");
		const config = await readConfig(home);
		expect(config).toMatchObject({ userId: USER_ID, url: fake.url, oauth: { refreshToken: expect.stringMatching(/^refresh-/) } });
		expect(existsSync(join(home, LOGIN_FILE))).toBe(false);
		expect(fake.tokenRequests[0]!.get("grant_type")).toBe("authorization_code");
	});

	it("refuses a callback from another login and keeps waiting for the real one", async () => {
		const { home, launch, listeners } = await setup();
		const link = (await loginLink(home, { launch }))!;
		const forged = await fetch(`http://127.0.0.1:${link.port}/callback?code=abc&state=not-ours`);
		expect(forged.status).toBe(400);
		expect(await forged.text()).toContain("does not belong");
		expect((await fetch(`http://127.0.0.1:${link.port}/elsewhere`)).status).toBe(404);
		const cancelled = await fetch(`http://127.0.0.1:${link.port}/callback?error=access_denied&state=x`);
		expect(cancelled.status).toBe(400);
		await expect(readConfig(home)).rejects.toThrow("not signed in");
		expect((await fetch(link.url)).status).toBe(200);
		expect(await listeners[0]).toBe("signed_in");
	});

	it("finishes from a pasted callback address when the browser is on another machine", async () => {
		const { home, launch, listeners } = await setup();
		const link = (await loginLink(home, { launch }))!;
		// The browser follows Loom's redirect to 127.0.0.1 on its own machine and fails;
		// the person copies that address.
		const redirect = await fetch(link.url, { redirect: "manual" });
		const callback = redirect.headers.get("location")!;
		expect(callback).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback\?code=/);
		await finishLoginFromUrl(home, callback);
		expect((await readConfig(home)).userId).toBe(USER_ID);
		expect(await listeners[0]).toBe("superseded");
		await expect(finishLoginFromUrl(home, callback)).rejects.toThrow("No Loom login is waiting");
	});

	it("reuses its registration on the next login and re-signs-in a revoked grant for the same account", async () => {
		const { home, fake, launch, listeners } = await setup();
		await fetch((await loginLink(home, { launch }))!.url);
		await listeners[0];
		const config = await readConfig(home);
		await saveConfig({ ...config, oauth: { ...config.oauth!, needsReconnect: true } }, home);
		const again = (await loginLink(home, { launch }))!;
		expect(fake.registrations).toHaveLength(1);
		expect(JSON.parse(await readFile(join(home, CLIENT_FILE), "utf8")).port).toBe(again.port);
		expect((await fetch(again.url)).status).toBe(200);
		expect(await listeners[1]).toBe("signed_in");
		expect((await readConfig(home)).oauth?.needsReconnect).toBeUndefined();
	});

	it("never switches an existing enrollment to another account", async () => {
		const { home, fake, launch, listeners } = await setup();
		await saveConfig({ token: "legacy", userId: randomUUID(), url: fake.url }, home);
		const link = (await loginLink(home, { launch }))!;
		const page = await fetch(link.url);
		expect(page.status).toBe(400);
		expect(await page.text()).toContain("another enrollment");
		expect((await readConfig(home)).token).toBe("legacy");
		await rm(join(home, LOGIN_FILE));
		expect(await listeners[0]).toBe("superseded");
	});

	it("gives up when the link expires and when another listener is already serving", async () => {
		const { home, launch } = await setup();
		expect(await runLoginListener(home, { ttlMs: 300 })).toBe("expired");
		expect(existsSync(join(home, LOGIN_FILE))).toBe(false);
		// Another live process (here: our parent) already serves a fresh link.
		const other = { pid: process.ppid, expiresAt: Date.now() + 1_800_000, url: "http://127.0.0.1:1/oauth/authorize?x", port: 1 };
		await writeFile(join(home, LOGIN_FILE), JSON.stringify(other));
		expect(await runLoginListener(home)).toBe("busy");
		expect(await loginLink(home, { launch })).toEqual({ url: other.url, port: 1, expiresAt: other.expiresAt });
	});

	it("puts the link in the session-start hook, memory_status and refusals, but not in the heartbeat", async () => {
		const { home, launch, listeners } = await setup();
		const runtime = createRuntime(home, fetch, { launch }); cleanup.push(() => runtime.close());
		const [a, b] = InMemoryTransport.createLinkedPair(); const client = new Client({ name: "host", version: "1" });
		await runtime.server.connect(a); await client.connect(b); cleanup.push(() => client.close());

		const heartbeat = await client.callTool({ name: "memory_status", arguments: {}, _meta: { [HEARTBEAT_META]: true } });
		expect(JSON.parse((heartbeat.content as any)[0].text)).toMatchObject({ connection: "authentication_required" });
		expect(JSON.parse((heartbeat.content as any)[0].text).login_url).toBeUndefined();
		expect(listeners).toHaveLength(0);

		const status = JSON.parse(((await client.callTool({ name: "memory_status", arguments: {} })).content as any)[0].text);
		expect(status).toMatchObject({ connection: "authentication_required", capture: false, login_url: expect.stringContaining("/oauth/authorize?"),
			request: { nonce: expect.any(String) } });
		expect(status.login).toContain(status.login_url);
		expect(status.login).toContain("ssh -L");
		expect(status.login).not.toContain("/mcp,");

		const refused = await client.callTool({ name: "memory_search", arguments: { query: "anything" } });
		expect(refused.isError).toBe(true);
		expect((refused.content as any)[0].text).toContain(status.login_url);
		const graphs = await client.callTool({ name: "list_graphs", arguments: {} });
		expect((graphs.content as any)[0].text).toContain(status.login_url);

		const start = await connectionHook({ hook_event_name: "SessionStart" }, home, { launch });
		expect(start.systemMessage).toBe(`Loom memory is off until you sign in: ${status.login_url}`);
		const context = (start.hookSpecificOutput as any).additionalContext as string;
		expect(context).toContain(status.login_url); expect(context).toContain("connect_collector");
		expect(JSON.stringify(start)).not.toContain("private_key");
		expect(JSON.stringify(start)).not.toContain(JSON.parse(await readFile(join(home, LOGIN_FILE), "utf8")).verifier);
		const prompt = await connectionHook({ hook_event_name: "UserPromptSubmit" }, home, { launch });
		expect(prompt.systemMessage).toBeUndefined();
		expect(listeners).toHaveLength(1);

		// Signing in through the link is all it takes; the running server adopts it.
		await fetch(status.login_url);
		expect(await listeners[0]).toBe("signed_in");
		const after = JSON.parse(((await client.callTool({ name: "memory_status", arguments: {} })).content as any)[0].text);
		expect(after).toMatchObject({ connection: "connected", account: USER_ID });
		expect(JSON.stringify(after)).not.toContain((await readConfig(home)).token);
	});

	it("finishes through complete_connection's callback_url and rejects ambiguous calls", async () => {
		const { home, launch } = await setup();
		const runtime = createRuntime(home, fetch, { launch }); cleanup.push(() => runtime.close());
		const [a, b] = InMemoryTransport.createLinkedPair(); const client = new Client({ name: "host", version: "1" });
		await runtime.server.connect(a); await client.connect(b); cleanup.push(() => client.close());
		const both = await client.callTool({ name: "complete_connection", arguments: { encrypted: "x", callback_url: "y" } });
		expect(both.isError).toBe(true);
		const bad = await client.callTool({ name: "complete_connection", arguments: { callback_url: "http://127.0.0.1:1/callback?code=a&state=b" } });
		expect(bad.isError).toBe(true);
		expect((bad.content as any)[0].text).toContain("No Loom login is waiting");
		const status = JSON.parse(((await client.callTool({ name: "memory_status", arguments: {} })).content as any)[0].text);
		const callback = (await fetch(status.login_url, { redirect: "manual" })).headers.get("location")!;
		const done = await client.callTool({ name: "complete_connection", arguments: { callback_url: callback } });
		expect(done.isError).toBeUndefined();
		expect(JSON.parse((done.content as any)[0].text)).toMatchObject({ connected: true, graph: "personal" });
	});

	it("does not hold a hook when Loom cannot be reached to prepare a link", async () => {
		const home = await mkdtemp(join(tmpdir(), "loom-login-")); cleanup.push(() => rm(home, { recursive: true, force: true }));
		process.env.LOOM_MEMORY_API_URL = "http://127.0.0.1:1";
		const failed: Array<Promise<unknown>> = [];
		const began = Date.now();
		const hook = await connectionHook({ hook_event_name: "SessionStart" }, home, { launch: () => { failed.push(runLoginListener(home).catch(error => error)); }, loginWaitMs: 8_000 });
		expect(Date.now() - began).toBeLessThan(4_000);
		expect(await failed[0]).toBeInstanceOf(Error);
		expect(hook.systemMessage).toBeUndefined();
		expect((hook.hookSpecificOutput as any).additionalContext).toContain("/mcp");
		expect(existsSync(join(home, LOGIN_FILE))).toBe(false);
	});

	it("falls back to the host's MCP login when no link can be prepared", async () => {
		const home = await mkdtemp(join(tmpdir(), "loom-login-")); cleanup.push(() => rm(home, { recursive: true, force: true }));
		const hook = await connectionHook({ hook_event_name: "SessionStart" }, home);
		expect(hook.systemMessage).toBeUndefined();
		expect((hook.hookSpecificOutput as any).additionalContext).toContain("/mcp");
	});

	it("keeps a reconnecting session's orientation and adds the sign-in to it", () => {
		const merged = mergeHookOutput(
			{ systemMessage: "Loom → personal", hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "orientation" } },
			{ systemMessage: "Loom memory is off until you sign in: https://x", hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "sign in" } });
		expect(merged).toEqual({ systemMessage: "Loom → personal\nLoom memory is off until you sign in: https://x",
			hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "orientation\nsign in" } });
	});
});
