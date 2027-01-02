import { execFileSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TLSSocket } from "node:tls";
import fc from "fast-check";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { digest } from "../src/agent/config.js";
import { observeConnections, recallFetch, recentAddress } from "../src/agent/recall-address.js";

const home = mkdtempSync(join(tmpdir(), "loom-recall-"));
const url = new URL("https://cards.test:9443");
const address = "127.0.0.1";
const path = (target: URL) => join(home, `recall-address-${digest(target.origin)}.json`);
const save = (target = url, time = Date.now(), ip = address, origin = target.origin) =>
	writeFileSync(path(target), JSON.stringify({ origin, time, address: ip }));
const post = { method: "POST", headers: { authorization: "Bearer synthetic" }, body: "{}" };
const fallback = vi.fn(async () => Response.json("fallback"));
beforeEach(() => {
	for (const key of Object.keys(process.env)) if (/proxy/i.test(key)) vi.stubEnv(key, undefined);
	fallback.mockClear();
	rmSync(path(url), { force: true });
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });
afterAll(() => rmSync(home, { recursive: true, force: true }));

beforeAll(() => observeConnections(home));
const publish = (authorized: boolean) => channel("undici:client:connected").publish({
	connectParams: { protocol: url.protocol, host: url.host },
	socket: Object.create(TLSSocket.prototype, {
		authorized: { value: authorized }, remotePort: { value: Number(url.port) }, remoteAddress: { value: address },
	}),
});

it("records only authorized worker connections in a private file scoped to the origin", async () => {
	publish(false);
	vi.stubEnv("HTTPS_PROXY", "http://localhost:8080");
	publish(true);
	vi.stubEnv("HTTPS_PROXY", undefined);
	await new Promise(resolve => setTimeout(resolve, 40));
	expect(recentAddress(home, url)).toBeUndefined();
	publish(true);
	await vi.waitFor(() => expect(recentAddress(home, url)).toBe(address));
	expect(statSync(path(url)).mode & 0o777).toBe(0o600);
	expect(recentAddress(home, new URL("https://cards.test"))).toBeUndefined();
});

it.each([
	["NO_PROXY", "localhost,127.0.0.1,::1"],
	["no_proxy", "*"],
	["NODE_USE_ENV_PROXY", "1"],
	["HTTPS_PROXY", ""],
	["http_proxy", ""],
	["All_Proxy", ""],
])("records and reads a verified address with %s=%s", async (key, value) => {
	vi.stubEnv(key, value);
	publish(true);
	await vi.waitFor(() => expect(recentAddress(home, url)).toBe(address));
});

it.each(["HTTP_PROXY", "https_proxy", "All_Proxy"])("uses ordinary fetch with a nonempty %s even with NO_PROXY", async key => {
	save();
	vi.stubEnv("NO_PROXY", "cards.test");
	vi.stubEnv(key, "http://localhost:8080");
	expect(recentAddress(home, url)).toBeUndefined();
	await recallFetch(home, url.origin, fallback)(url.origin + "/retrieve", post);
	expect(fallback).toHaveBeenCalledOnce();
});

it("rejects foreign, future, expired and damaged entries", () => {
	const now = Date.now(), day = 86_400_000;
	save(url, now - day + 1, "::1");
	expect(recentAddress(home, url, now)).toBe("::1");
	save(url, now - day);
	expect(recentAddress(home, url, now)).toBeUndefined();
	writeFileSync(path(url), "{");
	expect(recentAddress(home, url)).toBeUndefined();
	fc.assert(fc.property(fc.oneof(fc.constantFrom(-1, 0, day - 1, day), fc.integer()), fc.boolean(),
		fc.oneof(fc.constantFrom(address, "::1"), fc.string().map(s => "!" + s)), (age, same, ip) => {
			save(url, now - age, ip, same ? url.origin : "https://other.test");
			expect(recentAddress(home, url, now)).toBe(same && age >= 0 && age < day && !ip.startsWith("!") ? ip : undefined);
		}));
});

it("keeps normal fetch for misses, HTTP and OAuth", async () => {
	const send = recallFetch(home, url.origin, fallback);
	const target = url.origin + "/retrieve";
	await send(target, post);
	save(url, Date.now() - 86_400_000);
	await send(target, post);
	const http = new URL("http://localhost");
	save(http);
	await recallFetch(home, http.origin, fallback)(http.origin + "/retrieve", post);
	save();
	await send(url.origin + "/oauth/token", post);
	expect(fallback).toHaveBeenCalledTimes(4);
});

// Trust just the ephemeral test certificate on these requests.
vi.mock("node:https", async importOriginal => {
	const real = await importOriginal<typeof import("node:https")>();
	return { ...real, request: vi.fn((target: URL, options: import("node:https").RequestOptions) =>
		real.request(target, { ...options, ca: readFileSync(join(home, "cert")) })) };
});

it("checks the original name, sends once, and preserves HTTP, JSON and timeout failures", async () => {
	execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
		"-nodes", "-subj", "/CN=cards.test", "-keyout", "key", "-out", "cert"], { cwd: home, stdio: "ignore" });
	const seen: unknown[] = [];
	const server = createServer({ cert: readFileSync(join(home, "cert")), key: readFileSync(join(home, "key")) }, (req, res) => {
		seen.push([req.headers.host, req.headers.authorization, req.url, req.headers["accept-encoding"]]);
		req.resume();
		switch (seen.length) {
			case 1: return res.end('{"ok":true}');
			case 2: return res.writeHead(429, { "retry-after": "12" }).end();
			case 3: return res.writeHead(307, { location: "/" }).end();
			case 4: return res.end("{");
			case 5: return req.socket.destroy();
			case 6: return res.write("partial");
		}
	});
	server.listen(0, address);
	await once(server, "listening");
	try {
		const port = (server.address() as { port: number }).port;
		const target = new URL("https://cards.test:" + port);
		const other = new URL("https://wrong.test:" + port);
		save(target); save(other);
		const before = readFileSync(path(target), "utf8");
		const send = (base = target, signal = AbortSignal.timeout(3000)) =>
			recallFetch(home, base.origin, fallback)(base.origin + "/retrieve", { ...post, signal });
		await send(other);
		expect(seen).toEqual([]);
		expect(fallback).toHaveBeenCalledTimes(1);
		expect(await (await send()).json()).toEqual({ ok: true });
		const busy = await send();
		expect([busy.status, busy.headers.get("retry-after")]).toEqual([429, "12"]);
		await expect(send()).rejects.toThrow(TypeError);
		await expect((await send()).json()).rejects.toThrow(SyntaxError);
		await expect(send()).rejects.toThrow(/^Recall connection failed$/);
		await expect(send(target, AbortSignal.timeout(300))).rejects.toMatchObject({ name: "TimeoutError" });
		expect(seen).toEqual(Array(6).fill([target.host, post.headers.authorization, "/retrieve", "identity"]));
		expect(fallback).toHaveBeenCalledTimes(1);
		expect(readFileSync(path(target), "utf8")).toBe(before);
	} finally { server.closeAllConnections(); server.close(); }
});

it("only the first event can claim the send, even with a late secureConnect", async () => {
	vi.useFakeTimers();
	save();
	await fc.assert(fc.asyncProperty(fc.shuffledSubarray(["secure", "error", "timer", "abort", "unverified"],
		{ minLength: 5 }), async events => {
		fallback.mockClear();
		const req = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn(), setHeader: vi.fn() });
		vi.mocked(request).mockReturnValueOnce(req as unknown as ReturnType<typeof request>);
		const socket = Object.setPrototypeOf(new EventEmitter(), TLSSocket.prototype);
		const controller = new AbortController();
		const result = recallFetch(home, url.origin, fallback)(url.origin + "/retrieve", { ...post, signal: controller.signal });
		req.emit("socket", socket);
		vi.advanceTimersByTime(999);
		expect(req.destroy).not.toHaveBeenCalled();
		for (const event of events) {
			if (event === "abort") controller.abort();
			else if (event === "error") req.emit("error", new Error(address));
			else if (event === "timer") vi.advanceTimersByTime(1);
			else { socket.authorized = event === "secure"; socket.emit("secureConnect"); }
		}
		await result.catch(error => expect(String(error)).not.toContain(address));
		expect(req.destroy).toHaveBeenCalled();
		expect(req.end).toHaveBeenCalledTimes(events[0] === "secure" ? 1 : 0);
		expect(req.setHeader.mock.calls.length > 0).toBe(events[0] === "secure");
		expect(fallback).toHaveBeenCalledTimes(["error", "timer", "unverified"].includes(events[0]!) ? 1 : 0);
	}));
});
