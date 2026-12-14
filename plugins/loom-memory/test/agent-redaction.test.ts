import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { Store } from "../src/agent/store.js";
import { credentialRedactor, RETIRED_CREDENTIALS, saveConfig, validateConfig, type Config } from "../src/agent/config.js";
import { collect } from "../src/agent/collector.js";
import { drain } from "../src/agent/delivery.js";
import { captureHook, recallHook } from "../src/agent/hooks.js";
import { REDACTED, Redactor } from "../src/agent/redact.js";

// Synthetic credentials only. Never a real config.json.
const synthetic = (label: string): string => `${label}-${randomBytes(24).toString("base64url")}`;
const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "loom-redaction-test-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}
async function fixture(overrides: Partial<Config> = {}) {
	const home = scratch();
	const access = synthetic("access"); const refresh = synthetic("refresh");
	const config = validateConfig({ token: access, userId: randomUUID(), url: "http://127.0.0.1:9999",
		oauth: { refreshToken: refresh, expiresAt: Date.now() + 3_600_000 }, ...overrides });
	await saveConfig(config, home);
	const store = new Store(home, config); cleanup.push(() => store.close());
	const path = join(home, "session.jsonl"); writeFileSync(path, "");
	const source = store.source("host-session", path);
	return { home, store, config, path, source, access, refresh };
}
const queued = (store: Store): string => store.db.prepare("SELECT group_concat(body, '\n') AS bodies FROM outbox").get()!.bodies as string;
const printedConfig = (access: string, refresh: string) =>
	JSON.stringify({ token: access, oauth: { refreshToken: refresh, expiresAt: 1 } }, null, 2);

describe("Redactor", () => {
	const access = synthetic("access"); const refresh = synthetic("refresh");
	const redactor = new Redactor([access, refresh]);

	it("replaces known credentials raw, escaped, URL-encoded and base64-encoded", () => {
		const odd = `${synthetic("odd")}/+"quoted"\\`;
		const withOdd = new Redactor([odd]);
		expect(redactor.text(`token ${access} and ${refresh}.`)).toBe(`token ${REDACTED} and ${REDACTED}.`);
		expect(redactor.text(JSON.stringify(JSON.stringify({ t: refresh })))).not.toContain(refresh);
		expect(withOdd.text(JSON.stringify({ t: odd }))).not.toContain(JSON.stringify(odd).slice(1, -1));
		expect(withOdd.text(`?t=${encodeURIComponent(odd)}`)).toBe(`?t=${REDACTED}`);
		const encoded = Buffer.from(refresh).toString("base64");
		const scrubbed = redactor.text(`echo ${encoded}`);
		// Whole 3-byte groups are replaced; at most the last bytes' encoding remains.
		expect(scrubbed.startsWith(`echo ${REDACTED}`)).toBe(true);
		expect(scrubbed.length).toBeLessThanOrEqual(`echo ${REDACTED}`.length + 4);
		expect(redactor.text(`x ${Buffer.from(access).toString("base64url")} y`)).not.toContain(Buffer.from(access).toString("base64url").slice(0, 16));
	});

	it("scrubs OAuth-shaped fields of unknown credentials, including escaped JSON", () => {
		const other = synthetic("other");
		const cases = [
			[`"refreshToken":"${other}"`, `"refreshToken":"${REDACTED}"`],
			[`\\"refreshToken\\":\\"${other}\\"`, `\\"refreshToken\\":\\"${REDACTED}\\"`],
			[`\\\\\\"accessToken\\\\\\": \\\\\\"${other}\\\\\\"`, `\\\\\\"accessToken\\\\\\": \\\\\\"${REDACTED}\\\\\\"`],
			[`{"access_token": "${other}", "refresh_token":"${other}"}`, `{"access_token": "${REDACTED}", "refresh_token":"${REDACTED}"}`],
			[`{'client_secret': '${other}'}`, `{'client_secret': '${REDACTED}'}`],
			[`"clientSecret":"${other}"`, `"clientSecret":"${REDACTED}"`],
			[`grant_type=refresh_token&refresh_token=${other}&client_secret=${other}`, `grant_type=refresh_token&refresh_token=${REDACTED}&client_secret=${REDACTED}`],
			[`export LOOM_ACCESS_TOKEN=${other}`, `export LOOM_ACCESS_TOKEN=${REDACTED}`],
			[`curl -H "Authorization: Bearer ${other}" https://x`, `curl -H "Authorization: Bearer ${REDACTED}" https://x`],
			[`\\"authorization\\":\\"Bearer ${other}\\"`, `\\"authorization\\":\\"Bearer ${REDACTED}\\"`],
		];
		for (const [input, expected] of cases) expect(new Redactor([]).text(input!)).toBe(expected);
	});

	it("leaves ordinary text, code and short values alone and is idempotent", () => {
		const plain = new Redactor(["short"]);
		const text = [
			"Bearer tokens are explained in RFC 6750.", "const refreshToken = latest.oauth.refreshToken;",
			"authorization: `Bearer ${credential}`", '"refresh_token": {"type": "string"}', "a short word",
		].join("\n");
		expect(plain.text(text)).toBe(text);
		const once = redactor.text(`"refreshToken":"${refresh}" ${access}`);
		expect(redactor.text(once)).toBe(once);
	});

	it("redacts only the value of an assignment and never consumes code around it", () => {
		const other = synthetic("other"); const plain = new Redactor([]);
		const code = [
			'data=dict(refresh_token=refresh_token, grant_type="refresh_token")', "f(refresh_token=tok)",
			'client_secret=os.environ["CLIENT_SECRET"]', "if access_token==expected:", "export ACCESS_TOKEN=$(cat token.txt)",
			"refresh_token=self.refresh_token)", "access_token=getAccessToken() # comment", "{client_secret=config.clientSecret}",
		];
		for (const line of code) expect(plain.text(line)).toBe(line);
		expect(plain.text(`f(refresh_token=${other})`)).toBe(`f(refresh_token=${REDACTED})`);
		expect(plain.text(`dict(refresh_token=${other}, x=1)`)).toBe(`dict(refresh_token=${REDACTED}, x=1)`);
		expect(plain.text(`body = "client_secret=${other}&x=1"`)).toBe(`body = "client_secret=${REDACTED}&x=1"`);
	});

	it("ends an unquoted value at a backtick or at : | < > !", () => {
		const other = synthetic("other"); const plain = new Redactor([]);
		const cases = [
			[`Set \`CLIENT_SECRET=${other}\` first.`, `Set \`CLIENT_SECRET=${REDACTED}\` first.`],
			[`Send \`Authorization: Bearer ${other}\`.`, `Send \`Authorization: Bearer ${REDACTED}\`.`],
			[`refresh_token=${other}:next`, `refresh_token=${REDACTED}:next`],
			[`| access_token=${other}| ok |`, `| access_token=${REDACTED}| ok |`],
			[`<td>client_secret=${other}</td>`, `<td>client_secret=${REDACTED}</td>`],
			[`<x refresh_token=${other}>`, `<x refresh_token=${REDACTED}>`],
			[`echo refresh_token=${other}!`, `echo refresh_token=${REDACTED}!`],
			[`Authorization: Bearer ${other}|`, `Authorization: Bearer ${REDACTED}|`],
		];
		for (const [input, expected] of cases) expect(plain.text(input!)).toBe(expected);
		// Code stays intact at the new delimiters too.
		for (const line of ["`refresh_token=self.refresh_token`", "access_token=tok|other", "<client_secret=config.value>"]) {
			expect(plain.text(line)).toBe(line);
		}
	});

	it("redacts a quoted value padded by a long but bounded run of spaces", () => {
		const other = synthetic("other"); const plain = new Redactor([]);
		const pad = " ".repeat(40);
		expect(plain.text(`"refreshToken"${pad}:${pad}"${other}"`)).toBe(`"refreshToken"${pad}:${pad}"${REDACTED}"`);
		expect(plain.text(`\\"client_secret\\":${pad}\\"${other}\\"`)).toBe(`\\"client_secret\\":${pad}\\"${REDACTED}\\"`);
		expect(plain.text(`'client_secret':\t${pad}'${other}'`)).toBe(`'client_secret':\t${pad}'${REDACTED}'`);
		// Past the bound the field is left to the known-credential pass.
		const far = " ".repeat(65);
		expect(plain.text(`"refreshToken":${far}"${other}"`)).toBe(`"refreshToken":${far}"${other}"`);
	});

	it("redacts a field split across lines, raw and inside a captured JSON record", () => {
		const other = synthetic("other"); const plain = new Redactor([]);
		expect(plain.text(`{\n  "accessToken":\n    "${other}"\n}`)).toBe(`{\n  "accessToken":\n    "${REDACTED}"\n}`);
		expect(plain.text(`"refreshToken"\r\n: "${other}"`)).toBe(`"refreshToken"\r\n: "${REDACTED}"`);
		const printed = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: `{\n  "oauth": {\n    "refreshToken":\n      "${other}"\n  }\n}` }] } });
		const scrubbed = plain.json(printed);
		expect(scrubbed).not.toContain(other);
		expect(() => JSON.parse(scrubbed)).not.toThrow();
		const twice = JSON.stringify(printed);
		expect(plain.text(twice)).not.toContain(other);
	});

	it("redacts a tab-indented field across several line breaks, at any escaping depth", () => {
		const other = synthetic("other"); const plain = new Redactor([]);
		const printed = `{\n\t"oauth": {\n\t\t"refreshToken":\n\n\n\t\t\t"${other}"\n\t}\n}`;
		expect(plain.text(printed)).not.toContain(other);
		let nested = printed;
		for (let depth = 1; depth <= 5; depth++) {
			nested = JSON.stringify(nested);
			expect(plain.text(nested), `depth ${depth}`).not.toContain(other);
		}
		expect(plain.json(JSON.stringify({ content: nested }))).not.toContain(other);
	});

	it("counts the padding of each line on its own", () => {
		const other = synthetic("other"); const plain = new Redactor([]);
		const pad = " ".repeat(40);
		for (const printed of [`"refreshToken"\n${pad}\n${pad}:"${other}"`, `"refreshToken":\n${" ".repeat(64)}"${other}"`,
			`"refreshToken":${" ".repeat(32)}\n${" ".repeat(32)}"${other}"`, `"refreshToken":\r\n\t\n\n\n${" ".repeat(64)}"${other}"`]) {
			expect(plain.text(printed)).not.toContain(other);
			let nested = printed;
			for (let depth = 1; depth <= 5; depth++) nested = JSON.stringify(nested);
			expect(plain.json(JSON.stringify({ tool_response: nested }))).not.toContain(other);
		}
	});

	it("takes a lone carriage return as a line break, raw and at any escaping depth", () => {
		const other = synthetic("other"); const plain = new Redactor([]);
		for (const printed of [`"refreshToken":\r  "${other}"`, `"refreshToken"\r\r:\r\t"${other}"`, `{\r  "accessToken":\r\n\r    "${other}"\r}`]) {
			expect(plain.text(printed)).not.toContain(other);
			let nested = printed;
			for (let depth = 1; depth <= 5; depth++) {
				nested = JSON.stringify(nested);
				expect(plain.text(nested), `depth ${depth}`).not.toContain(other);
			}
			expect(plain.json(JSON.stringify({ tool_response: nested }))).not.toContain(other);
		}
	});

	it("leaves placeholder and prose values of OAuth fields alone", () => {
		const plain = new Redactor([]);
		for (const text of ['"refresh_token": "string"', "{'client_secret': 'see docs for value'}", '"has_access_token": "yes"',
			'"refreshToken": "placeholder value"', '"accessToken": "${ACCESS_TOKEN}"', '"refresh_token": "<your refresh token>"',
			'curl -H "Authorization: Bearer $TOKEN"']) {
			expect(plain.text(text)).toBe(text);
		}
	});

	it("stays linear on adversarial input", () => {
		const redactor = new Redactor([synthetic("access"), synthetic("refresh")]);
		const inputs = [
			`authorization:${" ".repeat(20_000)}x`.repeat(10),
			`\\"authorization\\":${" ".repeat(50_000)}\\"${" ".repeat(50_000)}bearer`,
			`"accessToken":"${"a".repeat(200_000)}`, `refresh_token=${"a".repeat(200_000)}(`,
			`authorization: bearer ${"a".repeat(200_000)}(`, `${"refreshToken\\\":".repeat(20_000)}`,
			`${"\\".repeat(100_000)}"refreshToken${"\\".repeat(100_000)}`,
			`"refreshToken"${" ".repeat(64)}:${" ".repeat(64)}`.repeat(5_000),
			`${"`refresh_token=".repeat(20_000)}${"a".repeat(100_000)}é`,
			`authorization:${" ".repeat(8)}"${" ".repeat(8)}`.repeat(20_000),
			`"refreshToken"${`${"\\".repeat(31)}n`.repeat(64)}:${`${"\\".repeat(31)}x`.repeat(64)}`.repeat(25),
			`"refreshToken"${`${"\\".repeat(31)}r`.repeat(64)}:${`${"\\".repeat(31)}x`.repeat(64)}`.repeat(25),
			`"refreshToken"${"\r".repeat(64)}:${"\r ".repeat(64)}`.repeat(1_000),
		];
		for (const input of inputs) {
			const started = performance.now(); redactor.json(JSON.stringify({ content: input })); redactor.text(input);
			// Quadratic backtracking took 169 ms for a single 20k-space case; linear runs take a few ms.
			expect(performance.now() - started).toBeLessThan(100);
		}
	});

	it("keeps a JSON document valid", () => {
		const odd = `${synthetic("odd")}"},{"`;
		const document = JSON.stringify({ a: odd, b: [odd, { c: "refreshToken" }], [odd]: 1 });
		const result = new Redactor([odd]).json(document);
		expect(() => JSON.parse(result)).not.toThrow();
		expect(result).not.toContain(odd.slice(4, 30));
		const line = JSON.stringify({ content: `\\"refreshToken\\":\\"${refresh}\\"` });
		expect(JSON.parse(redactor.json(line))).toEqual({ content: `\\"refreshToken\\":\\"${REDACTED}\\"` });
	});
});

describe("capture scrubs the plugin's own credentials before queueing", () => {
	it("scrubs a printed config.json in a tool_result, in content and in metadata", async () => {
		const { store, path, source, access, refresh } = await fixture();
		const records = [
			{ type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash",
				input: { command: `curl -d refresh_token=${refresh} -H "Authorization: Bearer ${access}"`, description: `print ${refresh}` } }] } },
			{ type: "user", uuid: "u1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1",
				content: printedConfig(access, refresh) }] } },
		];
		writeFileSync(path, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
		expect(collect(store, source.id)).toBe(2);
		const stored = queued(store);
		expect(stored).not.toContain(access); expect(stored).not.toContain(refresh);
		const episodes = store.batch().map((row) => JSON.parse(row.body));
		expect(episodes[0].metadata.input.command).toContain(REDACTED);
		expect(episodes[0].metadata.input.description).toBe(`print ${REDACTED}`);
		const result = JSON.parse(episodes[1].content);
		expect(JSON.parse(result.message.content[0].content)).toEqual({ token: REDACTED, oauth: { refreshToken: REDACTED, expiresAt: 1 } });
	});

	it("scrubs an unknown credential printed across lines before it reaches the outbox", async () => {
		const { store, path, source } = await fixture();
		const other = synthetic("dummy");
		const printed = `{\n  "oauth": {\n    "refreshToken":\n      "${other}",\n    "accessToken"\r\n      : "${other}"\n  }\n}`;
		writeFileSync(path, JSON.stringify({ type: "user", uuid: "u9", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t9", content: printed }] } }) + "\n");
		expect(collect(store, source.id)).toBe(1);
		const bodies = store.db.prepare("SELECT body FROM outbox").all().map((row) => String(row.body)).join("\n");
		expect(bodies).not.toContain(other);
		expect(bodies).toContain(REDACTED);
	});

	it("does not let a credential straddle two parts of a split record", async () => {
		const { store, path, source, refresh } = await fixture({ batchBytes: 16_384 });
		// batchBytes 16 KiB splits raw lines every 682 characters; put the token across the first cut.
		const prefix = JSON.stringify({ type: "user", message: { role: "user", content: "" } }).slice(0, -3);
		const padding = "x".repeat(682 - 10 - prefix.length);
		writeFileSync(path, JSON.stringify({ type: "user", message: { role: "user", content: `${padding}${refresh}${padding}` } }) + "\n");
		collect(store, source.id);
		const stored = store.db.prepare("SELECT body FROM outbox ORDER BY seq").all().map((row) => JSON.parse(row.body as string).content).join("");
		expect(store.db.prepare("SELECT COUNT(*) AS n FROM outbox").get()!.n).toBeGreaterThan(1);
		expect(stored).not.toContain(refresh.slice(8, 24)); expect(stored).toContain(REDACTED);
	});

	it("keeps record ids stable when the known credentials change", async () => {
		const { store, path, source, refresh, home } = await fixture();
		writeFileSync(path, JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: refresh } }) + "\n");
		collect(store, source.id);
		const before = store.db.prepare("SELECT id FROM outbox").all();
		await saveConfig({ ...store.config, oauth: { ...store.config.oauth!, refreshToken: synthetic("next") } }, home);
		store.db.prepare("UPDATE sources SET offset=0, tail_hash='' WHERE id=?").run(source.id);
		collect(store, source.id);
		expect(store.db.prepare("SELECT id FROM outbox").all()).toEqual(before);
	});

	it("scrubs hook observations recorded without a transcript", async () => {
		const { store, access, refresh } = await fixture();
		captureHook(store, { hook_event_name: "PostToolUse", session_id: "hook-only", tool_name: "Bash",
			tool_input: { command: "cat ~/.loom/agent-memory/config.json" }, tool_response: { stdout: printedConfig(access, refresh) } });
		const stored = queued(store);
		expect(stored).toContain(REDACTED); expect(stored).not.toContain(access); expect(stored).not.toContain(refresh);
	});

	it("scrubs a field split by a lone carriage return from a hook observation", async () => {
		const { store } = await fixture();
		const other = synthetic("other");
		captureHook(store, { hook_event_name: "PostToolUse", session_id: "hook-only", tool_name: "Bash",
			tool_input: { command: "cat creds" }, tool_response: { stdout: `{\r  "refreshToken":\r    "${other}"\r}` } });
		const stored = queued(store);
		expect(stored).toContain(REDACTED); expect(stored).not.toContain(other);
	});

	it("scrubs a credential pasted into a prompt from the recall query and receipt", async () => {
		const { store, refresh } = await fixture();
		const sent: string[] = [];
		const fetcher = (async (_url: unknown, init: RequestInit) => {
			sent.push(String(init.body)); return Response.json({ candidate_lines: [], candidates: [] });
		}) as typeof fetch;
		await recallHook(store, { hook_event_name: "UserPromptSubmit", session_id: "s", prompt: `why does ${refresh} fail?` }, fetcher, null);
		expect(sent.join()).not.toContain(refresh);
		expect(JSON.parse(sent[0]!).text).toBe(`why does ${REDACTED} fail?`);
		expect(JSON.stringify(store.db.prepare("SELECT context FROM receipts").all())).not.toContain(refresh);
	});
});

describe("rotated and previously queued credentials", () => {
	it("remembers rotated credentials in a private file and still scrubs them", async () => {
		const { store, home, path, access, refresh } = await fixture();
		const next = { ...store.config, token: synthetic("access2"), oauth: { ...store.config.oauth!, refreshToken: synthetic("refresh2") } };
		await saveConfig(next, home);
		expect(statSync(join(home, RETIRED_CREDENTIALS)).mode & 0o777).toBe(0o600);
		const retired = JSON.parse(readFileSync(join(home, RETIRED_CREDENTIALS), "utf8")) as Array<{ value: string }>;
		expect(retired.map((entry) => entry.value).sort()).toEqual([access, refresh].sort());
		// Saving the same credentials again (a needsReconnect flag) retires nothing.
		await saveConfig({ ...next, oauth: { ...next.oauth, needsReconnect: true } }, home);
		expect(JSON.parse(readFileSync(join(home, RETIRED_CREDENTIALS), "utf8"))).toHaveLength(2);
		const fresh = new Store(home, validateConfig(next)); cleanup.push(() => fresh.close());
		writeFileSync(path, JSON.stringify({ type: "user", message: { role: "user", content: `${access} ${refresh} ${next.token}` } }) + "\n");
		collect(fresh, fresh.source("host-session-2", path).id);
		expect(queued(fresh)).not.toMatch(new RegExp(`${access}|${refresh}|${next.token}`));
	});

	it("picks up a rotation that another process wrote to config.json", async () => {
		const { store, home } = await fixture();
		const rotated = synthetic("rotated");
		credentialRedactor(home, store.config, 1_000);
		await saveConfig({ ...store.config, token: rotated }, home);
		expect(credentialRedactor(home, store.config, 1_500).text(rotated)).toBe(rotated);
		expect(credentialRedactor(home, store.config, 3_000).text(rotated)).toBe(REDACTED);
	});

	it("caps and ages out the retired list", async () => {
		const { store, home } = await fixture();
		let config = store.config;
		for (let i = 0; i < 12; i++) {
			config = { ...config, token: synthetic(`a${i}`), oauth: { ...config.oauth!, refreshToken: synthetic(`r${i}`) } };
			await saveConfig(config, home);
		}
		const retired = JSON.parse(readFileSync(join(home, RETIRED_CREDENTIALS), "utf8")) as Array<{ value: string; retiredAt: number }>;
		expect(retired).toHaveLength(16);
		writeFileSync(join(home, RETIRED_CREDENTIALS), JSON.stringify(retired.map((entry) => ({ ...entry, retiredAt: 0 }))));
		expect(credentialRedactor(home, { ...config, token: synthetic("other") }).text(retired[0]!.value)).toBe(retired[0]!.value);
	});

	it("scrubs a credential that straddles two parts of a record queued by an earlier version", async () => {
		const { store, refresh } = await fixture();
		const raw = JSON.stringify({ type: "user", message: { role: "user", content: `before ${refresh} after` } });
		const cut = raw.indexOf(refresh) + 10;
		const pieces = [raw.slice(0, cut), raw.slice(cut)];
		let total = 0;
		for (const [index, content] of pieces.entries()) {
			const body = JSON.stringify({ idempotency_key: `legacy:${index}`, actor_type: "user", type: "message", content,
				metadata: { record_id: "legacy-record", part: index + 1, parts: 2 }, session_id: "agent:legacy" });
			store.db.prepare("INSERT INTO outbox(id,segment,body,bytes) VALUES (?,?,?,?)").run(`legacy:${index}`, "agent:legacy", body, Buffer.byteLength(body));
			total += Buffer.byteLength(body);
		}
		store.set("queueBytes", total);
		const rows = store.batch();
		const joined = rows.map((row) => JSON.parse(row.body).content).join("");
		expect(joined).toBe(raw.replace(refresh, REDACTED));
		expect(rows.map((row) => JSON.parse(row.body).metadata.part)).toEqual([1, 2]);
		expect(queued(store)).not.toContain(refresh.slice(0, 10));
		expect(store.get("queueBytes", 0)).toBe(rows.reduce((sum, row) => sum + row.bytes, 0));
	});

	it("scrubs rows queued by an earlier version before upload and in the outbox", async () => {
		const { store, refresh } = await fixture();
		const body = JSON.stringify({ idempotency_key: "legacy", session_id: "agent:legacy", actor_type: "tool", type: "tool_result",
			content: JSON.stringify({ message: { content: `\\"refreshToken\\":\\"${refresh}\\"` } }), metadata: {} });
		store.db.prepare("INSERT INTO outbox(id,segment,body,bytes) VALUES (?,?,?,?)").run("legacy", "agent:legacy", body, Buffer.byteLength(body));
		store.set("queueBytes", Buffer.byteLength(body));
		const sent: string[] = [];
		const fetcher = (async (url: unknown, init: RequestInit) => {
			sent.push(String(init.body));
			const episodes = JSON.parse(String(init.body)).episodes ?? [];
			return Response.json({ results: episodes.map((ep: { idempotency_key: string }) => ({ idempotency_key: ep.idempotency_key })) });
		}) as typeof fetch;
		const [row] = store.batch();
		expect(row!.body).not.toContain(refresh);
		expect(queued(store)).not.toContain(refresh);
		expect(store.get("queueBytes", 0)).toBe(row!.bytes);
		await drain(store, fetcher, true);
		expect(sent.join()).not.toContain(refresh);
		expect(store.get("queueBytes", -1)).toBe(0);
	});
});
