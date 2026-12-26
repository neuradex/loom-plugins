import { lstatSync, realpathSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join, resolve as resolvePath } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { claimRecheck, events, pending, publish, readApproval, reserveCheck, type HookApproval } from "./codex-record.js";
export type { HookApproval } from "./codex-record.js";

const hook = z.object({
	source: z.literal("plugin"), handlerType: z.literal("command"), enabled: z.literal(true),
	eventName: z.enum(Object.keys(events) as Array<keyof typeof events>),
	trustStatus: z.enum(["trusted", "managed", "untrusted", "modified"]),
});
const entry = z.object({ errors: z.array(z.unknown()).length(0), hooks: z.array(z.object({
	pluginId: z.string().nullable(), sourcePath: z.string(),
}).passthrough()) });

/** Only report a complete snapshot of this installation. Never quote hook commands,
 * config values, paths or diagnostics in the model context. */
export function approvalStatus(value: unknown, root: string): HookApproval {
	const parsed = entry.safeParse(value);
	if (!parsed.success) return "unknown";
	const own = parsed.data.hooks.filter(item => item.pluginId === "loom-memory@loom-plugins");
	if (own.some(item => item.sourcePath !== join(root, "hooks/hooks.json"))) return "unknown";
	const rows = z.array(hook).safeParse(own);
	const count = Object.keys(events).length;
	if (!rows.success || rows.data.length !== count || new Set(rows.data.map(row => row.eventName)).size !== count) return "unknown";
	const blocked = rows.data.filter(row => row.trustStatus === "untrusted" || row.trustStatus === "modified");
	if (!blocked.length) return "approved";
	return {
		state: blocked.every(row => row.trustStatus === "modified") ? "modified" : "untrusted",
		skipped: blocked.map(row => events[row.eventName]).sort(),
	};
}

const steps = "Restart Codex CLI (same profile), choose Review hooks at startup, approve Loom. Start a new chat.";

/** Codex can defer the tools and show only the first 250 characters of line one.
 * Keep that line independent of the number of skipped events. Tool results can
 * give the full list, including when the first reply missed the notice. */
export function approvalNotice(status?: HookApproval, target: "startup" | "result" = "startup"): string {
	if (!status || typeof status === "string") return "";
	const { skipped } = status;
	const all = skipped.length === Object.keys(events).length;
	const recall = skipped.includes("UserPromptSubmit") ? " Auto-recall is off." : "";
	if (target === "startup") {
		const impact = all ? "Loom session saving and auto-recall are off pending hook approval."
			: "Unapproved hooks skip saving. Other hooks can save." + recall;
		return "Loom search. First reply only, say in the user's language: “" + impact + " " + steps + "”\n";
	}
	const impact = all ? "Loom session saving and automatic memory recall are off because Codex needs hook approval."
		: "Loom skips saving at " + skipped.join(", ") + " pending hook approval. Other hooks can still save the session." + recall;
	return "If not already told in this conversation, tell the user now in their language, including every step: “" +
		impact + " " + steps + "”";
}

/** Codex filters the MCP environment, including CODEX_HOME. Recover it only
 * from the marketplace cache layout. Ask Codex itself to evaluate both hashes.
 * No threads, config reads via RPC, trust edits or model requests. */
function marketplaceHome(cli: string): string | undefined {
	const root = dirname(dirname(cli));
	const home = resolvePath(root, "../../../../..");
	if (dirname(root) === join(home, "plugins/cache/loom-plugins/loom-memory")) return home;
}

// The resolved cache can belong to a linked plugins directory. Do not
// let app-server initialize its parent just because the layout matches.
function configuredHome(cli: string): string | undefined {
	const home = marketplaceHome(cli);
	if (!home) return;
	try {
		if (lstatSync(join(home, "config.toml")).isFile()) return home;
	} catch { /* A missing or inaccessible configuration gives no evidence of a home. */ }
}

export function currentApproval(cli: string, dataHome: string): HookApproval {
	const home = configuredHome(cli);
	return home ? readApproval(dataHome, home) ?? "unknown" : "unknown";
}

/** The winning hook invalidates the stale record synchronously. Its detached
 * child uses that reservation, never a new one. Only some events carry context. */
export function observeHook(cli: string, dataHome: string, event: string) {
	const home = configuredHome(cli);
	const attempt = home && claimRecheck(dataHome, home, event);
	if (attempt) {
		try {
			const child = spawn(process.execPath, [cli, "codex-recheck", attempt], { detached: true, stdio: "ignore" });
			child.on("error", () => {});
			child.unref();
		} catch { /* A failed launch leaves unknown until the next MCP startup. */ }
	}
	// Codex supplies PLUGIN_ROOT alongside the Claude-compatible variable.
	// Cancel cached guidance even when SQLite is unavailable.
	if (event === "SessionStart") {
		const root = process.env.PLUGIN_ROOT;
		// Node resolves the entry point. A linked plugins directory can also
		// move it outside the cache layout, so verify the declared path too.
		if (!root || (!marketplaceHome(cli) && !marketplaceHome(join(root, "dist/cli.js")))) return;
		try {
			if (realpathSync(root) !== dirname(dirname(cli))) return;
		} catch { return; }
	} else if (!attempt || !["UserPromptSubmit", "PreToolUse", "PostToolUse"].includes(event)) return;
	const additionalContext = "The Loom hook approval notice at startup is outdated. Do not relay that startup notice.";
	return { hookSpecificOutput: { hookEventName: event, additionalContext } };
}

export async function recheck(cli: string, dataHome: string, attempt: string) {
	const home = configuredHome(cli);
	if (!home || !pending(dataHome, home, attempt)) return;
	publish(dataHome, home, attempt, await checkCodexHooks(cli));
}

export async function checkCodexHooks(cli: string, dataHome?: string): Promise<HookApproval> {
	const root = dirname(dirname(cli));
	const home = configuredHome(cli);
	if (!home) return "unknown";
	const finishCheck = dataHome ? reserveCheck(dataHome, home) : undefined;
	const result = await new Promise<HookApproval>(resolveStatus => {
		const child = spawn("codex", ["app-server"], {
			cwd: home, env: { ...process.env, CODEX_HOME: home, RUST_LOG: "off" }, stdio: ["pipe", "pipe", "ignore"],
		});
		const timer = setTimeout(finish, 2000);
		function finish(status: HookApproval = "unknown") {
			clearTimeout(timer);
			resolveStatus(status);
			child.kill();
		}
		child.once("error", () => finish());
		child.once("exit", () => finish());
		child.stdin.on("error", () => finish());
		child.stdout.on("error", () => finish());
		const send = (id: number, method: string, params: object) =>
			child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
		createInterface({ input: child.stdout }).on("line", line => {
			try {
				const reply = JSON.parse(line);
				if (reply.error) return finish();
				if (reply.id === 1) send(2, "hooks/list", { cwds: [home] });
				if (reply.id === 2) finish(approvalStatus(reply.result?.data?.[0], root));
			} catch { finish(); }
		});
		send(1, "initialize", { clientInfo: { name: "loom-memory", version: "1" }, capabilities: { experimentalApi: true } });
	}).catch(() => "unknown" as const);
	finishCheck?.(result);
	return result;
}
