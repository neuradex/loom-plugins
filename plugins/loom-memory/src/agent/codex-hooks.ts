import { spawn } from "node:child_process";
import { dirname, join, resolve as resolvePath } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";

const events = {
	sessionStart: "SessionStart", userPromptSubmit: "UserPromptSubmit", stop: "Stop", sessionEnd: "SessionEnd",
	preToolUse: "PreToolUse", postToolUse: "PostToolUse", preCompact: "PreCompact", subagentStop: "SubagentStop",
};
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
export function approvalStatus(value: unknown, root: string): string {
	const parsed = entry.safeParse(value);
	if (!parsed.success) return "unknown";
	const own = parsed.data.hooks.filter(item => item.pluginId === "loom-memory@loom-plugins");
	if (own.some(item => item.sourcePath !== join(root, "hooks/hooks.json"))) return "unknown";
	const rows = z.array(hook).safeParse(own);
	const count = Object.keys(events).length;
	if (!rows.success || rows.data.length !== count || new Set(rows.data.map(row => row.eventName)).size !== count) return "unknown";
	const blocked = rows.data.filter(row => row.trustStatus === "untrusted" || row.trustStatus === "modified");
	if (!blocked.length) return "approved";
	if (blocked.length === count) return "Loom session saving and automatic memory recall are off because Codex needs hook approval.";
	const names = blocked.map(row => events[row.eventName]).sort().join(", ");
	return "Codex needs approval for these skipped Loom hooks: " + names + ". " +
		(blocked.some(row => row.eventName === "userPromptSubmit") ? "Automatic memory recall is off. " : "") +
		"Loom skips saving at those events. Other hooks can still save the session.";
}

export function approvalNotice(status?: string): string {
	if (!status || status === "unknown" || status === "approved") return "";
	return "Once per conversation, briefly tell the user in your first reply, only if not already mentioned: " +
		status + " Review and approve Loom hooks in /hooks in Codex CLI using the same profile, then start a new conversation. " +
		"Do not repeat this notice in later replies. ";
}

/** Codex filters the MCP environment, including CODEX_HOME. Recover it only
 * from the marketplace cache layout. Ask Codex itself to evaluate both hashes.
 * No threads, config reads via RPC, trust edits or model requests. */
export async function checkCodexHooks(cli: string): Promise<string> {
	const root = dirname(dirname(cli));
	const home = resolvePath(root, "../../../../..");
	if (dirname(root) !== join(home, "plugins/cache/loom-plugins/loom-memory")) return "unknown";
	return new Promise<string>(resolveStatus => {
		const child = spawn("codex", ["app-server"], {
			cwd: home, env: { ...process.env, CODEX_HOME: home, RUST_LOG: "off" }, stdio: ["pipe", "pipe", "ignore"],
		});
		const timer = setTimeout(finish, 2000);
		function finish(status = "unknown") {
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
	}).catch(() => "unknown");
}
