import { afterEach, expect, it } from "vitest";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { CompactEncrypt, importJWK, SignJWT, jwtVerify } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
/** Stops a detached login listener and waits for it: on the way out it retires its keys
 * into its home, which must not be removed under it. */
async function stopListener(home: string): Promise<void> {
	let pid: number;
	try { pid = JSON.parse(readFileSync(join(home, "login.json"), "utf8")).pid; process.kill(pid); } catch { return; }
	for (let i = 0; i < 100; i++) {
		try { process.kill(pid, 0); } catch { return; }
		await new Promise(done => setTimeout(done, 50));
	}
}

it("runs the shipped hook command and stdio MCP bundle against a real HTTP batch receiver", async () => {
	const dir = mkdtempSync(join(tmpdir(), "loom-bundle-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const received: Array<{ path: string; body: any; authorization: string | undefined }> = [];
	let failRecall = false;
	// Recall is a network round trip. Holding the shared capture lock across it
	// stalls every other session's hooks and the collector for the whole request.
	const lockHeldDuringRecall: boolean[] = [];
	const http = createServer(async (req, res) => {
		const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		received.push({ path: req.url!, body, authorization: req.headers.authorization });
		if (req.url === "/retrieve") lockHeldDuringRecall.push(existsSync(join(home, "capture.lock")));
		res.setHeader("content-type", "application/json");
		if (req.url === "/retrieve" && failRecall) { res.statusCode = 503; res.end("{}"); return; }
		if (req.url === "/retrieve") res.end(JSON.stringify({ candidate_lines: ['<knowledge id="7">Remember the prior outage</knowledge>'], candidates: [{ ref: "kn:7", label: "outage" }] }));
		else if (req.url === "/ingest/episodes/batch") res.end(JSON.stringify({ results: body.episodes.map((ep: any, i: number) => ({ idempotency_key: ep.idempotency_key, episode_id: i + 1 })), inserted: body.episodes.length, skipped: 0 }));
		else res.end(JSON.stringify({ ok: true }));
	});
	await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
	cleanup.push(() => new Promise<void>((done) => http.close(() => done())));
	const address = http.address() as { port: number };
	const bundle = join(dir, "plugin");
	await promisify(execFile)(process.execPath, [resolve("scripts/build-memory-plugin.mjs"), bundle]);
	writeFileSync(join(bundle, "package.json"), '{"type":"module"}');
	const home = join(dir, "home"); mkdirSync(home);
	writeFileSync(join(home, "config.json"), JSON.stringify({ token: "fixture-token", url: `http://127.0.0.1:${address.port}`, flushMs: 1000 }));
	const transcript = join(dir, "session.jsonl");
	const raw = '{"type":"user","uuid":"event-1","message":{"role":"user","content":"all of this experience"}}';
	writeFileSync(transcript, raw + "\n");
	const hooks = JSON.parse(readFileSync(resolve("plugins/loom-memory/hooks/hooks.json"), "utf8"));
	const hookCommand = hooks.hooks.UserPromptSubmit[0].hooks[0].command as string;
	expect(hookCommand).toBe('node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" hook');
	const env = { PATH: process.env.PATH!, LOOM_MEMORY_HOME: home };
	writeFileSync(join(dir, ".loom.yml"), "graph: acme/bundle\n");
	const invalid = spawn(process.execPath, [join(bundle, "dist/cli.js"), "configure"], { env, stdio: ["pipe", "pipe", "pipe"] });
	const invalidOutput: Buffer[] = [];
	invalid.stdout.on("data", (chunk) => invalidOutput.push(chunk)); invalid.stderr.on("data", (chunk) => invalidOutput.push(chunk));
	invalid.stdin.end("SECRET_CONFIG_CANARY");
	expect(await new Promise<number | null>((done) => invalid.on("exit", done))).toBe(1);
	expect(Buffer.concat(invalidOutput).toString()).not.toContain("SECRET_CONFIG_CANARY");
	const hook = spawn(process.execPath, [join(bundle, "dist/cli.js"), "hook"], { env, stdio: ["pipe", "pipe", "pipe"] });
	const output: Buffer[] = []; const errors: Buffer[] = [];
	hook.stdout.on("data", (chunk) => output.push(chunk)); hook.stderr.on("data", (chunk) => errors.push(chunk));
	hook.stdin.end(JSON.stringify({ cwd: dir, hook_event_name: "UserPromptSubmit", session_id: "test-session", transcript_path: transcript, prompt: "What happened before?" }));
	const exit = await new Promise<number | null>((done) => hook.on("exit", done));
	expect(exit, Buffer.concat(errors).toString()).toBe(0);
	expect(JSON.parse(Buffer.concat(output).toString()).hookSpecificOutput.additionalContext).toContain("kn:7");
	expect(lockHeldDuringRecall).toEqual([false]);
	const mcpConfig = JSON.parse(readFileSync(resolve("plugins/loom-memory/.mcp.json"), "utf8"));
	const args = (mcpConfig.mcpServers["loom-memory"].args as string[]).map((arg) => arg.replace("${CLAUDE_PLUGIN_ROOT}", bundle));
	const client = new Client({ name: "bundle-fixture", version: "1" });
	const transport = new StdioClientTransport({ command: process.execPath, args, env, stderr: "pipe" });
	await client.connect(transport); cleanup.push(() => client.close());
	expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("report_memory_use");
	await expect.poll(() => received.filter((request) => request.path === "/ingest/episodes/batch").length, { timeout: 5000 }).toBe(1);
	const batch = received.find((request) => request.path === "/ingest/episodes/batch")!;
	expect(batch.authorization).toBe("Bearer fixture-token");
	expect(batch.body.episodes[0].content).toBe(raw);
	const status = await client.callTool({ name: "memory_status", arguments: {} });
	expect(JSON.stringify(status)).not.toContain("fixture-token");
	// Real installed hook processes reload YAML and keep failures inspectable
	// through the already-running MCP, without adding user-visible noise.
	failRecall = true;
	const failedHook = async () => {
		const child = spawn(process.execPath, [join(bundle, "dist/cli.js"), "hook"], { env, stdio: ["pipe", "pipe", "pipe"] });
		const chunks: Buffer[] = []; child.stdout.on("data", chunk => chunks.push(chunk)); child.stderr.resume();
		child.stdin.end(JSON.stringify({ cwd: dir, hook_event_name: "UserPromptSubmit", session_id: "test-session", transcript_path: transcript, prompt: "recall unavailable" }));
		expect(await new Promise<number | null>(done => child.on("exit", done))).toBe(0);
		return JSON.parse(Buffer.concat(chunks).toString());
	};
	expect(await failedHook()).toEqual({});
	writeFileSync(join(dir, ".loom.yml"), "graph: acme/bundle\nnotifications:\n  recall_errors: true\n");
	expect((await failedHook()).systemMessage).toContain("Loom recall is unavailable");
	const failureStatus = await client.callTool({ name: "memory_status", arguments: { cwd: dir } });
	const statusContent = failureStatus.content as Array<{ type: string; text: string }>;
	expect(JSON.parse(statusContent[0]!.text).recall.lastError).toEqual({ kind: "http", httpStatus: 503 });
}, 15_000);


it("connects a fresh installed bundle once and keeps capture/recall/feedback after restarting", async () => {
 const dir = mkdtempSync(join(tmpdir(), "loom-login-bundle-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
 const home = join(dir,"home"); mkdirSync(home);
 const userId = "11111111-1111-4111-8111-111111111111";
 const secret = new TextEncoder().encode("local-issuer-fixture");
 const token = await new SignJWT({scope:"memory:read memory:write"}).setProtectedHeader({alg:"HS256"})
  .setSubject(userId).setAudience("mcp").setIssuedAt().setExpirationTime("1h").sign(secret);
 const received: Array<{path:string; body:any; graph:string | undefined}> = [];
 const http = createServer(async (req,res) => {
  try {
   await jwtVerify((req.headers.authorization ?? "").slice(7),secret,{audience:"mcp"});
   const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
   const body = JSON.parse(Buffer.concat(chunks).toString());received.push({path:req.url!,body,graph:req.headers["x-loom-graph"] as string | undefined});
   res.setHeader("content-type","application/json");
   if(req.url==="/mcp")res.end(JSON.stringify({jsonrpc:"2.0",id:body.id,result:{content:[{type:"text",text:JSON.stringify({graphs:[{kind:"personal",id:userId},{kind:"shared",id:"backend",slug:"acme/backend"},{kind:"shared",id:"frontend",slug:"acme/frontend"}]})}]}}));
   else if(req.url==="/retrieve")res.end(JSON.stringify({candidate_lines:['<knowledge id="7">prior lesson</knowledge>'],candidates:[{ref:"kn:7"}]}));
   else if(req.url==="/ingest/episodes/batch")res.end(JSON.stringify({results:body.episodes.map((ep:any)=>({idempotency_key:ep.idempotency_key}))}));
   else res.end(JSON.stringify({ok:true}));
  }catch{res.statusCode=401;res.end('{}');}
 });
 await new Promise<void>(done=>http.listen(0,"127.0.0.1",done));
 cleanup.push(()=>new Promise<void>(done=>http.close(()=>done())));
 const url=`http://127.0.0.1:${(http.address() as {port:number}).port}`;
 const bundle=join(dir,"plugin");
 await promisify(execFile)(process.execPath,[resolve("scripts/build-memory-plugin.mjs"),bundle]);
 writeFileSync(join(bundle,"package.json"),'{"type":"module"}');
 const env={PATH:process.env.PATH!,LOOM_MEMORY_HOME:home,LOOM_MEMORY_API_URL:url};
 const openClient=async()=>{
  const client=new Client({name:"fresh-host",version:"1"});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[join(bundle,"dist/cli.js"),"mcp"],env,stderr:"pipe"}));
  cleanup.push(()=>client.close());return client;
 };
 const hook=async(input:unknown)=>{
  const child=spawn(process.execPath,[join(bundle,"dist/cli.js"),"hook"],{env,stdio:["pipe","pipe","pipe"]});
  const output:Buffer[]=[];child.stdout.on("data",chunk=>output.push(chunk));child.stderr.resume();child.stdin.end(JSON.stringify(input));
  expect(await new Promise(done=>child.on("exit",done))).toBe(0);
  return JSON.parse(Buffer.concat(output).toString());
 };
 const client=await openClient();
 for(const event of ["PreToolUse","PostToolUse","Stop","PreCompact"])expect(await hook({hook_event_name:event,session_id:"fresh"})).toEqual({});
 const initial=await client.callTool({name:"memory_status",arguments:{}});
 const status=JSON.parse((initial.content as any)[0].text);expect(status.connection).toBe("authentication_required");
 const encrypted=await new CompactEncrypt(new TextEncoder().encode(JSON.stringify({nonce:status.request.nonce,user_id:userId,expires_at:Date.now()+120000,
  access_token:token,refresh_token:"fixture-refresh",expires_in:3600,scope:"memory:read memory:write"})))
  .setProtectedHeader({alg:"ECDH-ES",enc:"A256GCM"}).encrypt(await importJWK(status.request.public_key,"ECDH-ES"));
 const completed=await client.callTool({name:"complete_connection",arguments:{encrypted}});expect(completed.isError).toBeUndefined();
 expect(JSON.stringify(completed)).not.toContain(token);
 const transcript=join(dir,"session.jsonl");writeFileSync(transcript,JSON.stringify({type:"user",message:{role:"user",content:"complete first experience"}})+"\n");
 writeFileSync(join(dir,".loom.yml"), "graph: acme/backend\nnotifications:\n  recall_errors: false\n");
 const input={cwd:dir,hook_event_name:"UserPromptSubmit",session_id:"fresh",transcript_path:transcript,prompt:"What was the prior lesson?"};
 const recalled=await hook(input);expect(recalled.systemMessage).toBeUndefined();
 const receipt=recalled.hookSpecificOutput.additionalContext.match(/Receipt: ([\w-]+)/)[1];
 const switched = await client.callTool({name:"switch_graph",arguments:{receipt,graph:"acme/frontend"}});
 expect(switched.isError).toBeUndefined();
 expect(readFileSync(join(dir,".loom.yml"),"utf8")).toContain("graph: acme/frontend");
 writeFileSync(transcript, readFileSync(transcript,"utf8") + JSON.stringify({type:"user",message:{role:"user",content:"experience after switch"}})+"\n");
 expect((await client.callTool({name:"report_memory_use",arguments:{receipt,picked:["kn:7"]}})).isError).toBeUndefined();
 await hook({...input,hook_event_name:"Stop"});
 await expect.poll(()=>received.filter(x=>x.path==="/ingest/picks").length,{timeout:5000}).toBe(1);
 expect(received.find(x=>x.path==="/ingest/episodes/batch")!.body.episodes[0].content).toContain("complete first experience");
 await client.close();
 const restarted=await openClient();
 const result=await restarted.callTool({name:"memory_status",arguments:{receipt}});
 expect(JSON.parse((result.content as any)[0].text)).toMatchObject({connection:"connected",account:userId,graph:"acme/backend",queue:{events:0}});
 await expect.poll(()=>received.filter(x=>x.path==="/ingest/episodes/batch" && x.graph==="acme/frontend").length,{timeout:5000}).toBe(1);
 const batches=received.filter(x=>x.path==="/ingest/episodes/batch");
 expect(batches.filter(x=>x.graph==="acme/backend").flatMap(x=>x.body.episodes).map(x=>x.content).join("")).not.toContain("experience after switch");
 expect(batches.filter(x=>x.graph==="acme/frontend").flatMap(x=>x.body.episodes).map(x=>x.content).join("")).not.toContain("complete first experience");
 expect(received.find(x=>x.path==="/ingest/picks")!.graph).toBe("acme/backend");
 const nextTurn=await hook({...input,prompt:"What about now?"});
 expect(nextTurn.systemMessage).toBeUndefined();
 expect(received.filter(x=>x.path==="/retrieve").at(-1)!.graph).toBe("acme/frontend");
},20000);

it("signs a fresh installed bundle in from the session-start link alone, through its detached listener", async () => {
	const dir = mkdtempSync(join(tmpdir(), "loom-link-bundle-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const home = join(dir, "home"); mkdirSync(home);
	const userId = "33333333-3333-4333-8333-333333333333";
	const secret = new TextEncoder().encode("local-issuer-fixture");
	const clients = new Map<string, string[]>();
	const codes = new Map<string, { challenge: string; redirectUri: string }>();
	const http = createServer(async (req, res) => {
		const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const text = Buffer.concat(chunks).toString();
		const url = new URL(req.url!, "http://x");
		res.setHeader("content-type", "application/json");
		if (url.pathname === "/oauth/register") {
			const id = `mcp_${clients.size + 1}`; clients.set(id, JSON.parse(text).redirect_uris);
			res.statusCode = 201; res.end(JSON.stringify({ client_id: id })); return;
		}
		if (url.pathname === "/oauth/authorize") {
			const q = Object.fromEntries(url.searchParams);
			if (!clients.get(q.client_id!)?.includes(q.redirect_uri!)) { res.statusCode = 400; res.end("{}"); return; }
			const code = `code-${codes.size + 1}`; codes.set(code, { challenge: q.code_challenge!, redirectUri: q.redirect_uri! });
			res.statusCode = 302; res.setHeader("location", `${q.redirect_uri}?code=${code}&state=${encodeURIComponent(q.state!)}`); res.end(); return;
		}
		if (url.pathname === "/oauth/token") {
			const form = new URLSearchParams(text); const grant = codes.get(form.get("code")!);
			const { createHash } = await import("node:crypto");
			if (!grant || createHash("sha256").update(form.get("code_verifier")!).digest("base64url") !== grant.challenge) { res.statusCode = 400; res.end("{}"); return; }
			const token = await new SignJWT({ scope: "memory:read memory:write" }).setProtectedHeader({ alg: "HS256" })
				.setSubject(userId).setAudience("mcp").setIssuedAt().setExpirationTime("1h").sign(secret);
			res.end(JSON.stringify({ access_token: token, refresh_token: "fixture-refresh", expires_in: 3600, scope: "memory:read memory:write" })); return;
		}
		try { await jwtVerify((req.headers.authorization ?? "").slice(7), secret, { audience: "mcp" }); }
		catch { res.statusCode = 401; res.end("{}"); return; }
		if (url.pathname === "/mcp") res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ graphs: [{ kind: "personal", id: userId }] }) }] } }));
		else if (url.pathname === "/retrieve") res.end(JSON.stringify({ candidate_lines: [], candidates: [] }));
		else res.end(JSON.stringify({ ok: true }));
	});
	await new Promise<void>(done => http.listen(0, "127.0.0.1", done));
	cleanup.push(() => new Promise<void>(done => { http.closeAllConnections(); http.close(() => done()); }));
	const api = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
	const bundle = join(dir, "plugin");
	await promisify(execFile)(process.execPath, [resolve("scripts/build-memory-plugin.mjs"), bundle]);
	writeFileSync(join(bundle, "package.json"), '{"type":"module"}');
	const env = { PATH: process.env.PATH!, LOOM_MEMORY_HOME: home, LOOM_MEMORY_API_URL: api };
	const hook = async (input: unknown) => {
		const child = spawn(process.execPath, [join(bundle, "dist/cli.js"), "hook"], { env, stdio: ["pipe", "pipe", "pipe"] });
		const output: Buffer[] = []; child.stdout.on("data", chunk => output.push(chunk)); child.stderr.resume(); child.stdin.end(JSON.stringify(input));
		expect(await new Promise(done => child.on("exit", done))).toBe(0);
		return JSON.parse(Buffer.concat(output).toString());
	};
	// A listener left behind by a failed assertion must not outlive the test.
	cleanup.push(() => stopListener(home));
	const start = await hook({ hook_event_name: "SessionStart", session_id: "fresh", cwd: dir });
	const link = String(start.systemMessage).match(/sign in: (\S+)/)?.[1];
	expect(link).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/login\/[\w-]{43}$/);
	expect(start.hookSpecificOutput.additionalContext).toContain(link);
	// Node's fetch is not a browser navigation: it gets a page, not a sign-in.
	expect(await (await fetch(link!)).text()).toContain("Open this link in your web browser");
	const { request } = await import("node:http");
	const target = new URL(link!);
	const authorize = await new Promise<string>((done, fail) => request({ host: target.hostname, port: target.port, path: target.pathname,
		headers: { "sec-fetch-mode": "navigate", "sec-fetch-site": "none" } }, res => { res.resume(); done(res.headers.location!); }).on("error", fail).end());
	const page = await fetch(authorize);
	expect(await page.text()).toContain("Loom is connected");
	const config = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
	expect(config).toMatchObject({ userId, url: api });
	for (let i = 0; i < 50 && existsSync(join(home, "login.json")); i++) await new Promise(done => setTimeout(done, 100));
	expect(existsSync(join(home, "login.json"))).toBe(false);
	const prompt = await hook({ hook_event_name: "UserPromptSubmit", session_id: "fresh", cwd: dir, prompt: "hello" });
	expect(prompt.hookSpecificOutput.additionalContext).toMatch(/Receipt: [\w-]+/);
}, 20_000);

it("prints the local login link from `cli.js login` without waiting for Loom", async () => {
	const dir = mkdtempSync(join(tmpdir(), "loom-cli-login-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const home = join(dir, "home"); mkdirSync(home);
	const bundle = join(dir, "plugin");
	await promisify(execFile)(process.execPath, [resolve("scripts/build-memory-plugin.mjs"), bundle]);
	writeFileSync(join(bundle, "package.json"), '{"type":"module"}');
	cleanup.push(() => stopListener(home));
	// Loom is unreachable: only the direct link for another machine needs it.
	const env = { PATH: process.env.PATH!, LOOM_MEMORY_HOME: home, LOOM_MEMORY_API_URL: "http://127.0.0.1:1" };
	const began = Date.now();
	const { stdout } = await promisify(execFile)(process.execPath, [join(bundle, "dist/cli.js"), "login"], { env, timeout: 15_000 });
	expect(stdout).toMatch(/http:\/\/127\.0\.0\.1:\d+\/login\/[\w-]{43}/);
	expect(stdout).toContain("ssh -L");
	expect(stdout).toContain("could not be prepared");
	expect(Date.now() - began).toBeLessThan(12_000);
}, 20_000);

it("keeps the rotated refresh token when the host kills a hook in the middle of a refresh", async () => {
	const dir = mkdtempSync(join(tmpdir(), "loom-rotate-bundle-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const home = join(dir, "home"); mkdirSync(home);
	const userId = "44444444-4444-4444-8444-444444444444";
	const secret = new TextEncoder().encode("local-issuer-fixture");
	const sign = () => new SignJWT({ scope: "memory:read memory:write" }).setProtectedHeader({ alg: "HS256" })
		.setSubject(userId).setAudience("mcp").setIssuedAt().setExpirationTime("1h").sign(secret);
	const fresh = await sign();
	let hookPid = 0; const refreshes: string[] = [];
	const http = createServer(async (req, res) => {
		const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
		res.setHeader("content-type", "application/json");
		if (req.url === "/oauth/token") {
			refreshes.push(new URLSearchParams(Buffer.concat(chunks).toString()).get("refresh_token")!);
			// Loom rotates as it answers; the host stops the hook before the body is in.
			res.writeHead(200); res.flushHeaders();
			try { process.kill(hookPid, "SIGKILL"); } catch { /* already gone */ }
			setTimeout(() => res.end(JSON.stringify({ access_token: fresh, refresh_token: "rotated-1", expires_in: 3600, scope: "memory:read memory:write" })), 1_000);
			return;
		}
		res.end(JSON.stringify({ candidate_lines: [], candidates: [] }));
	});
	await new Promise<void>(done => http.listen(0, "127.0.0.1", done));
	cleanup.push(() => new Promise<void>(done => { http.closeAllConnections(); http.close(() => done()); }));
	const url = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
	const bundle = join(dir, "plugin");
	await promisify(execFile)(process.execPath, [resolve("scripts/build-memory-plugin.mjs"), bundle]);
	writeFileSync(join(bundle, "package.json"), '{"type":"module"}');
	writeFileSync(join(home, "config.json"), JSON.stringify({ token: await sign(), url, userId, oauth: { refreshToken: "refresh-0", expiresAt: 1 } }));
	const env = { PATH: process.env.PATH!, LOOM_MEMORY_HOME: home };
	const child = spawn(process.execPath, [join(bundle, "dist/cli.js"), "hook"], { env, stdio: ["pipe", "ignore", "ignore"] });
	hookPid = child.pid!;
	child.stdin.end(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "rotate", prompt: "hello", cwd: dir }));
	expect(await new Promise(done => child.on("exit", (_code, signal) => done(signal)))).toBe("SIGKILL");
	let saved: any;
	for (let i = 0; i < 100; i++) {
		saved = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
		if (saved.oauth.refreshToken !== "refresh-0" && !existsSync(join(home, "auth.lock"))) break;
		await new Promise(done => setTimeout(done, 50));
	}
	expect(refreshes).toEqual(["refresh-0"]);
	expect(saved.oauth.refreshToken).toBe("rotated-1");
	expect(saved.token).toBe(fresh); expect(saved.oauth.needsReconnect).toBeUndefined();
	expect(existsSync(join(home, "auth.lock"))).toBe(false);
}, 20_000);
