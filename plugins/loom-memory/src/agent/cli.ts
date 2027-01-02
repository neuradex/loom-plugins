import { randomUUID } from "node:crypto";
import { authLock } from "./auth.js";
import { captureLock } from "./capture-lock.js";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { dataHome, NotConnectedError, readConfig, saveConfig } from "./config.js";
import { captureHook, endsTurn, hookBoard, hookLockWaitMs, recallHook, setTurn, startFinalDrain } from "./hooks.js";
import { isGrokHook } from "./grok.js";
import { sessionOrientation } from "./orientation.js";
import { readSettings } from "./settings.js";
import { adoptEnrollment, connectionHook, createRuntime, mergeHookOutput } from "./runtime.js";
import { ALREADY_CONNECTED, CODE_TTL_TEXT, detachedListener, directLoginLink, finishLoginFromUrl, LoginError, loginLink, runLoginListener, shellQuote } from "./login.js";
import { currentEnrollment } from "./auth.js";
import { Routing } from "./routing.js";
import { createSupervisedServer } from "./supervisor.js";
import { checkCodexHooks, currentApproval, observeHook, recheck } from "./codex-hooks.js";
import { observeConnections } from "./recall-address.js";

process.umask(0o077);
const CLI_PATH = fileURLToPath(import.meta.url);
/** Hooks and the MCP worker hand out a login link served by a detached listener. A
 * hook waits for a listener's cold start only until its sign-in deadline below (about
 * 6 seconds when nothing else ran first); memory_status waits up to 8, `login` up to 10. */
const LOGIN = { launch: detachedListener(CLI_PATH), cliPath: CLI_PATH, loginWaitMs: 8_000 };
/** Hooks have 12 seconds: their sign-in part aims to be done 9 seconds after this
 * process started, whatever capture and recall took before it, leaving room for a
 * listener probe (1.5 s at most) that overruns. */
const hookDeadline = () => Date.now() - process.uptime() * 1_000 + 9_000;
async function stdin(): Promise<unknown> {
	const chunks: Buffer[] = []; let bytes = 0;
	for await (const chunk of process.stdin) {
		const buffer = Buffer.from(chunk); bytes += buffer.length;
		if (bytes > 16_777_216) throw new Error("Hook input exceeds 16 MiB; use transcript collection for large records.");
		chunks.push(buffer);
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
async function main(): Promise<void> {
	const command = process.argv[2];
	if (command === "configure") {
		const config = await stdin();
		// Refresh and enrollment rewrite config.json and the retired-credential list
		// under this lock too.
		await authLock(dataHome(), () => saveConfig(config));
		console.log("Loom Memory configured. Full experience capture is enabled unless capture=false was supplied."); return;
	}
	if (command === "login-listener") {
		// Detached; started by a hook, memory_status or `login`. Prints nothing.
		const stop = new AbortController();
		for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.once(signal, () => stop.abort());
		await runLoginListener(dataHome(), { cliPath: CLI_PATH, stop: stop.signal, onFinished: async () => {
			const routing = new Routing(dataHome());
			try { await adoptEnrollment(routing); } finally { routing.close(); }
		} });
		return;
	}
	if (command === "login") {
		// For a person at a terminal on this host, e.g. when the browser is on another machine.
		const home = dataHome();
		const current = await currentEnrollment(home);
		if (current?.oauth && !current.oauth.needsReconnect) { console.log("Loom is already signed in on this machine."); return; }
		if (process.argv[3] === "--callback") {
			const outcome = await finishLoginFromUrl(home, process.argv[4] ?? "");
			console.log(outcome === ALREADY_CONNECTED ? "Loom is already signed in on this machine; nothing was changed."
				: `Loom is connected. Memory capture and recall start by themselves.${typeof outcome === "object" ? ` ${outcome.signed_in}` : ""}`); return;
		}
		const link = await loginLink(home, { ...LOGIN, waitMs: 10_000 });
		if (!link) throw new Error("A Loom login link could not be prepared. Check the network connection and retry.");
		// The local link is ready as soon as the listener is; print it before asking Loom
		// for anything.
		console.log(["Sign in to Loom with a browser on this machine:", `  ${link.url}`, "",
			"Browser on another machine? Either forward the port and open the link above there:",
			`  ssh -L ${link.port}:127.0.0.1:${link.port} <this host>`].join("\n"));
		let direct: Awaited<ReturnType<typeof directLoginLink>>;
		try { direct = await directLoginLink(home); }
		catch (error) {
			console.log(error instanceof LoginError && /already signed in/.test(error.message) ? error.message
				: "A one-time direct link for another machine could not be prepared now (Loom unreachable); retry `login` later or forward the port.");
			return;
		}
		// Another session may have replaced the listener meanwhile: everything below names
		// the listener that issued the direct link.
		if (direct.port !== link.port) {
			console.log(["", "The login listener was just replaced; use this link and port instead of the ones above:", `  ${direct.local.url}`,
				`  ssh -L ${direct.port}:127.0.0.1:${direct.port} <this host>`].join("\n"));
		}
		console.log([
			"or open this one-time link there (valid for 10 minutes; do not share it):", `  ${direct.url}`,
			`then copy the address of the page that fails to load (it starts with http://127.0.0.1:${direct.port}/callback?) and, within ${CODE_TTL_TEXT}, run:`,
			`  node ${shellQuote(CLI_PATH)} login --callback '<address>'`,
		].join("\n"));
		return;
	}
	if (command === "codex-recheck") {
		if (process.argv[3]) await recheck(CLI_PATH, dataHome(), process.argv[3]);
		return;
	}
	if (!["hook", "mcp", "mcp-worker", "flush", "status"].includes(command ?? "")) {
		console.log("Usage: node cli.js configure < config.json | login | mcp | hook | flush | status"); return;
	}
	if (command === "mcp") {
		const codex = process.argv[3] === "--codex";
		if (codex) await checkCodexHooks(CLI_PATH, dataHome());
		const supervisor = createSupervisedServer(CLI_PATH, codex
			? { codexHooks: () => currentApproval(CLI_PATH, dataHome()) } : {});
		const shutdown = () => { void supervisor.close().finally(() => process.exit(0)); };
		// The SDK's stdio transport does not close itself on stdin EOF. Without
		// this, the heartbeat keeps an orphaned supervisor and worker alive.
		process.stdin.once("end", shutdown);
		await supervisor.server.connect(new StdioServerTransport());
		for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, shutdown);
		return;
	}
	if (command === "mcp-worker") {
		observeConnections(dataHome());
		// Also handles abrupt supervisor death: its private stdin pipe reaches EOF.
		process.stdin.once("end", () => process.exit(0));
		const runtime = createRuntime(dataHome(), fetch, LOGIN);
		let pumping = false;
		const pump = async () => {
			if (pumping) return;
			pumping = true;
			// A stalled lock owner blocks every session until other collectors evict
			// it (STALE_HOLD_MS). Ending this worker sooner keeps that window short;
			// the supervisor confirms exit before restart.
			const watchdog = setTimeout(() => process.exit(1), 60_000);
			try { await runtime.pump(); } finally { clearTimeout(watchdog); pumping = false; }
		};
		const timer = setInterval(() => { void pump(); }, 1000);
		runtime.server.server.onclose = () => { clearInterval(timer); process.exit(0); };
		await runtime.server.connect(new StdioServerTransport());
		void pump(); return;
	}
	if (command === "status") {
		const runtime = createRuntime(dataHome(), fetch, LOGIN);
		try { console.log(JSON.stringify(await runtime.status(), null, 2)); } finally { runtime.close(); }
		return;
	}
	const input = command === "hook" ? await stdin() as Record<string, unknown> : undefined;
	const correction = input && !isGrokHook(input) ? observeHook(CLI_PATH, dataHome(), String(input.hook_event_name ?? "")) : undefined;
	const printHook = (output: Record<string, unknown>) =>
		console.log(JSON.stringify(correction ? mergeHookOutput(output, correction) : output));
	let config;
	try { config = await readConfig(); }
	catch (error) {
		if (input && error instanceof NotConnectedError) { printHook(await connectionHook(input, dataHome(), { ...LOGIN, deadline: hookDeadline() })); return; }
		throw error;
	}
	const runtime = createRuntime();
	try {
		if (input) {
			const event = String(input.hook_event_name ?? "");
			// Only cursor and receipt work holds the lock, and only for a wait that
			// ends before the host's hook timeout would.
			const { store, project, captureError, board, receipt, scope } = await captureLock(dataHome(), async () => {
				await runtime.routing.recover();
				const selected = await runtime.routing.select({ session: typeof input.session_id === "string" ? input.session_id : undefined,
					cwd: typeof input.cwd === "string" ? input.cwd : undefined });
				const session = String(input.session_id ?? "");
				const grok = isGrokHook(input);
				// A switch can leave the current turn's receipt, and the turn itself, in an
				// earlier graph: a prompt or a turn's end closes both in every graph.
				// Grok は captureHook がターン台帳で決める (Stop はターンを終えず、遅れて届いたプロンプトは何も閉じない)。
				if (!grok && (event === "UserPromptSubmit" || endsTurn(input))) {
					for (const prior of await runtime.routing.all()) {
						prior.db.prepare("UPDATE receipts SET state=CASE WHEN ? THEN 'aborted' WHEN picked IS NULL OR ? THEN 'unknown' ELSE 'ready' END WHERE session=? AND state='open'")
							.run(event === "Interrupt" ? 1 : 0, event === "UserPromptSubmit" ? 1 : 0, session);
						setTurn(prior, session, undefined);
					}
				}
				// Grok のターン台帳はホームのストアに 1 つだけ置き、receipt と今のターンはすべてのグラフで閉じる
				// (グラフを切り替えても、ターンの順序と持ち主は 1 か所で決まる)。
				const scope = grok ? { home: await runtime.routing.base(), stores: await runtime.routing.all() } : undefined;
				// The id the prompt's recall will issue; the open turn is recorded as its.
				const receipt = randomUUID();
				const captureError = captureHook(selected.store, input, receipt, scope);
				// The board is a local file under the data home; it shares the lock with capture.
				const board = hookBoard(selected.store, input, receipt);
				return { ...selected, captureError, board, receipt, scope };
			}, { waitMs: hookLockWaitMs(event) });
			// Recall is a network round trip; it runs after the lock is released.
			let output = await recallHook(store, input, fetch, project?.file, captureError, board, receipt, scope);
			if (event === "SessionStart") {
				// The model's orientation and the person's one-line status, once per session.
				const orientation = sessionOrientation(store, project, readSettings(dataHome(), project?.file));
				const systemMessage = [output.systemMessage, orientation.systemMessage].filter(Boolean).join("\n");
				output = { ...output, ...(systemMessage ? { systemMessage } : {}), hookSpecificOutput: { hookEventName: event, additionalContext: orientation.additionalContext } };
			}
			printHook(config.oauth?.needsReconnect ? mergeHookOutput(output, await connectionHook(input, dataHome(), { ...LOGIN, deadline: hookDeadline() })) : output);
			if (event === "SessionEnd") startFinalDrain(CLI_PATH);
		} else if (command === "flush") {
			await runtime.pump(true);
			console.log(JSON.stringify(await runtime.status()));
		} else console.log(JSON.stringify(await runtime.status(), null, 2));
	} finally { runtime.close(); }
}
main().catch((error) => {
	// Never print raw API payloads or config validation objects (which can hold tokens).
	const message = error instanceof Error && !["ZodError", "SyntaxError"].includes(error.name) ? error.message : "Invalid Loom configuration/input.";
	if (process.argv[2] === "hook") console.log(JSON.stringify({ systemMessage: message }));
	else { console.error(message); process.exitCode = 1; }
});
