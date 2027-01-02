import { channel } from "node:diagnostics_channel";
import { readFileSync as readHint } from "node:fs";
import { request as httpsRequest } from "node:https";
import { isIP as addressFamily } from "node:net";
import { join as joinPath } from "node:path";
import { TLSSocket } from "node:tls";
import { atomicJson, digest } from "./config.js";

function eligible(url: URL): boolean {
	return url.protocol === "https:" && !url.username && !url.password && !addressFamily(url.hostname)
		&& !url.hostname.startsWith("[") && !Object.keys(process.env).some(key => /^(https?|all)_proxy$/i.test(key) && process.env[key]);
}

function addressFile(home: string, origin: string): string {
	return joinPath(home, `recall-address-${digest(origin)}.json`);
}

// Only the MCP worker subscribes. A new connection (not a request on a
// pooled socket) supplies the address actually selected by ordinary fetch.
export function observeConnections(home: string): void {
	channel("undici:client:connected").subscribe(message => {
		try {
			const { connectParams, socket } = message as { connectParams: { protocol: string; host: string }; socket: TLSSocket };
			if (!(socket instanceof TLSSocket) || !socket.authorized || !socket.remoteAddress) return;
			const url = new URL(`${connectParams.protocol}//${connectParams.host}`);
			if (!eligible(url) || socket.remotePort !== Number(url.port || 443)) return;
			void atomicJson(addressFile(home, url.origin), {
				origin: url.origin, address: socket.remoteAddress, time: Date.now(),
			}).catch(() => {});
		} catch { /* Connection metadata is optional. */ }
	});
}

export function recentAddress(home: string, url: URL, now = Date.now()): string | undefined {
	if (!eligible(url)) return;
	try {
		const entry = JSON.parse(readHint(addressFile(home, url.origin), "utf8"));
		if (entry.origin === url.origin && Number.isSafeInteger(entry.time) && entry.time <= now
			&& now - entry.time < 86_400_000 && typeof entry.address === "string" && addressFamily(entry.address)) return entry.address;
	} catch { /* Missing or damaged hints never prevent normal fetch. */ }
}

export function recallFetch(home: string, base: string, fetcher: typeof fetch): typeof fetch {
	const target = base + "/retrieve";
	return async (input, init) => {
		if (input !== target || init?.method !== "POST" || typeof init.body !== "string") return fetcher(input, init);
		const url = new URL(target);
		const address = recentAddress(home, url);
		if (!address) return fetcher(input, init);
		return await tryAddress(url, address, init, init.body) ?? fetcher(input, init);
	};
}

// Only a pre-send failure resolves to undefined. Never queue headers or a
// body on a connecting socket, even if a late TLS event follows destruction.
function tryAddress(url: URL, address: string, init: RequestInit, body: string): Promise<Response | undefined> {
	return new Promise((resolve, reject) => {
		const signal = init.signal;
		signal?.throwIfAborted();
		const req = httpsRequest(url, {
			method: "POST", agent: false, servername: url.hostname, rejectUnauthorized: true,
			family: addressFamily(address), lookup: (_, _options, done) => done(null, address, addressFamily(address)),
		});
		let phase: "connecting" | "sent" | "closed" = "connecting";
		const timer = setTimeout(fail, 1_000);
		function close() {
			phase = "closed";
			clearTimeout(timer);
			signal?.removeEventListener("abort", fail);
			req.destroy();
		}
		function fail() {
			if (phase === "closed") return;
			const unsent = phase === "connecting";
			close();
			if (signal?.aborted) reject(signal.reason);
			else if (unsent) resolve(undefined);
			else reject(new TypeError("Recall connection failed"));
		}
		signal?.addEventListener("abort", fail, { once: true });
		req.on("error", fail);
		req.once("close", fail);
		req.once("socket", socket => {
			socket.once("secureConnect", () => {
				if (phase !== "connecting" || req.destroyed || signal?.aborted || !(socket instanceof TLSSocket) || !socket.authorized) return fail();
				phase = "sent";
				clearTimeout(timer);
				try {
					new Headers(init.headers).forEach((value, key) => req.setHeader(key, value));
					// Unlike fetch, this request does not decode a compressed body.
					req.setHeader("accept-encoding", "identity");
					req.setHeader("content-length", Buffer.byteLength(body));
					req.end(body);
				} catch { fail(); }
			});
		});
		req.once("response", res => {
			const status = res.statusCode!;
			res.on("error", fail);
			if (status < 200 || status > 599) return fail();
			if ([301, 302, 303, 307, 308].includes(status) && res.headers.location !== undefined) return fail();
			const headers = new Headers();
			if (res.headers["retry-after"]) headers.set("retry-after", res.headers["retry-after"]);
			if (status >= 300 || status === 204 || status === 205) {
				resolve(new Response(null, { status, headers }));
				close();
				return;
			}
			const chunks: Buffer[] = [];
			res.on("data", chunk => chunks.push(chunk));
			res.once("end", () => {
				resolve(new Response(Buffer.concat(chunks), { status, headers }));
				close();
			});
		});
	});
}
