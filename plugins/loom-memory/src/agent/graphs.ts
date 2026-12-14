import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { accessToken } from "./auth.js";
import type { Store } from "./store.js";
import type { Routing } from "./routing.js";
import { NotConnectedError } from "./config.js";
import { TOOL_DEADLINE_MS, ToolDeadlineError } from "./failure.js";

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,49}(\/[a-z0-9][a-z0-9-]{0,49})?$/);
/** A graph call's deadline: `signal` aborts when it passes, `at` is the same moment by the
 * clock, which decides when a timer is late because synchronous work held the event loop. */
export interface Deadline { signal: AbortSignal; at: number; ms: number }
function checkDeadline(deadline: Deadline | undefined): void {
	if (deadline && (deadline.signal.aborted || Date.now() >= deadline.at)) throw new ToolDeadlineError(deadline.ms);
}
async function request(store: Store, path: string, body: unknown, fetcher: typeof fetch, deadline?: Deadline): Promise<any> {
	// A refresh is not cut by the call's deadline (a rotated refresh token would be lost);
	// it keeps its own 8 s bound, and nothing is sent after the deadline.
	const token = await accessToken(store.home, store.config, fetcher);
	const send = (token: string) => { checkDeadline(deadline); return fetcher(`${store.config.url}${path}`, { method: body === undefined ? "GET" : "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: "error",
		signal: deadline ? AbortSignal.any([deadline.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000) }); };
	let response = await send(token);
	if (response.status === 401 && store.config.oauth) response = await send(await accessToken(store.home, store.config, fetcher, token));
	if (!response.ok) {
		// A member's create attempt is refused with a pointer to the organization's team graph;
		// surface that sentence so the agent switches there instead of giving up on recording.
		const detail = await response.json().catch(() => null) as { message?: unknown } | null;
		const hint = typeof detail?.message === "string" ? ` ${detail.message.slice(0, 500)}` : " Verify organization ownership, access and slug. Members can use their organization's team graph from list_graphs without creating one.";
		throw new Error(`Graph request failed (HTTP ${response.status}).${hint} After a timeout, check list_graphs before retrying creation.`);
	}
	return response.json();
}
async function graphs(store: Store, fetcher: typeof fetch, deadline?: Deadline) {
	const result = await request(store, "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_graphs", arguments: {} } }, fetcher, deadline);
	const text = result.result?.content?.find((item: any) => item.type === "text")?.text;
	if (result.result?.isError || !text) throw new Error("Could not verify accessible graphs. The current graph is unchanged.");
	const parsed = z.object({ graphs: z.array(z.object({
		id: z.string(), slug: z.string().nullable().optional(), kind: z.string().optional(), name: z.string().nullable().optional(),
		isOrgDefault: z.boolean().optional(), label: z.string().optional(),
		organization: z.object({ id: z.string(), name: z.string() }).nullable().optional(),
	})) }).parse(JSON.parse(text));
	return parsed;
}
type Listed = Awaited<ReturnType<typeof graphs>>["graphs"][number];

/** What switch_graph accepts, turned into the slug written to .loom.yml (null = personal).
 * A slug wins; otherwise an organization name (or "org:<name>") selects that organization's team
 * graph, so a member can say "switch to Neuradex" without knowing the slug. .loom.yml always gets
 * the slug, which Loom CLI reads unchanged. */
export function resolveGraphTarget(requested: string, available: readonly Listed[]): string | null {
	const wanted = requested.trim();
	if (!wanted || wanted.toLowerCase() === "personal") {
		if (!available.some(g => g.kind === "personal")) throw new Error("Personal memory is not accessible. No configuration was changed.");
		return null;
	}
	if (available.some(g => g.slug === wanted)) return wanted;
	const org = wanted.replace(/^org:/i, "").trim().toLowerCase();
	const team = available.filter(g => g.isOrgDefault && g.slug && (g.organization?.name.trim().toLowerCase() === org || g.organization?.id === org));
	if (team.length === 1) return team[0]!.slug!;
	const choices = available.map(g => g.kind === "personal" ? "personal" : `${g.slug}${g.label ? ` — ${g.label}` : ""}`).join("; ");
	if (team.length > 1) throw new Error(`"${requested}" names more than one organization. Pass the team graph's slug instead: ${choices}. No configuration was changed.`);
	throw new Error(`"${requested}" is not an accessible graph slug or organization name. Accessible: ${choices}. No configuration was changed.`);
}
export function registerGraphTools(server: McpServer, routing: Routing, fetcher = fetch, notSignedIn?: () => Promise<string>,
	options: { toolDeadlineMs?: number | undefined } = {}): void {
	const deadlineMs = options.toolDeadlineMs ?? TOOL_DEADLINE_MS;
	const text = (value: string) => ({ isError: true, content: [{ type: "text" as const, text: value }] });
	// The whole call, sign-in guidance included, races one deadline below the supervisor's,
	// as memory tools do (server.ts): the auth lock, a refresh, a 401 retry and the login
	// listener's wait together could otherwise outlast it and the host be told the worker stopped.
	const run = async (fn: (deadline: Deadline) => Promise<unknown>, afterTimeout = "Retry shortly.") => {
		const controller = new AbortController();
		const deadline: Deadline = { signal: controller.signal, at: Date.now() + deadlineMs, ms: deadlineMs };
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => { controller.abort(); reject(new ToolDeadlineError(deadlineMs)); }, deadlineMs);
		});
		const late = () => controller.signal.aborted || Date.now() >= deadline.at;
		try {
			const value = await Promise.race([fn(deadline), timeout]);
			if (late()) throw new ToolDeadlineError(deadlineMs);
			return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
		} catch (caught) {
			let error = caught;
			if (error instanceof NotConnectedError && notSignedIn) {
				const notConnected = error;
				if (late()) error = new ToolDeadlineError(deadlineMs);
				else try {
					const guidance = await Promise.race([notSignedIn().catch(() => notConnected.message), timeout]);
					if (late()) throw new ToolDeadlineError(deadlineMs);
					return text(guidance);
				} catch (failed) { error = failed; }
			}
			if (error instanceof ToolDeadlineError || late() && error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)) {
				return text(`Loom did not finish this request within ${deadlineMs / 1000} s (sign-in included). The local worker is still running. ${afterTimeout}`);
			}
			return text(error instanceof Error && !["ZodError", "SyntaxError"].includes(error.name) ? error.message : "Invalid graph response. The pending data is retained.");
		} finally { clearTimeout(timer); controller.abort(); }
	};
	server.registerTool("list_graphs", { description: "List accessible Loom graphs before switching. Each team organization has one team graph (isOrgDefault, label \"<org> (team)\") that every member can read and write without an owner creating anything — use it for work the team should share.", inputSchema: {}, annotations: { readOnlyHint: true } },
		() => run(async deadline => graphs(await routing.base(() => checkDeadline(deadline)), fetcher, deadline)));
	server.registerTool("list_graph_organizations", { description: "List organizations, your role and each organization's team graph (defaultGraph). Members already have the team graph; only owners create additional graphs.", inputSchema: {}, annotations: { readOnlyHint: true } },
		() => run(async deadline => request(await routing.base(() => checkDeadline(deadline)), "/me/organizations", undefined, fetcher, deadline)));
	server.registerTool("create_graph", {
		description: "Create an additional graph when the user explicitly asks for a new one (organization owners only), using the same API as Loom CLI. To record work the team shares, switch to the organization's existing team graph instead. Creation does not switch sessions: call switch_graph next if requested. Check list_graphs after ambiguous failure before retrying.",
		inputSchema: { organization_id: z.string().uuid(), slug, name: z.string().trim().min(1).max(200) }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
	}, ({ organization_id, ...input }) => run(async deadline => request(await routing.base(() => checkDeadline(deadline)), `/me/organizations/${organization_id}/graphs`, input, fetcher, deadline), "The graph may still be created: check list_graphs before retrying."));
	server.registerTool("switch_graph", {
		description: "Switch this running session and its .loom.yml to an accessible graph requested by the user. graph is a slug from list_graphs, an organization name (or \"org:<name>\") for that organization's team graph, or empty/\"personal\" for personal memory. Use its current receipt; if recall failed, pass the host session_id and absolute cwd. Old queued experience and receipts stay in their original graph; subsequent capture uses the selected graph. Other running sessions keep their graph.",
		inputSchema: { graph: z.string().max(205), receipt: z.string().uuid().optional(), session_id: z.string().min(1).optional(), cwd: z.string().optional() },
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
	}, ({ graph, receipt, session_id, cwd }) => run(async deadline => {
		// A cold open (schema setup, migrations) polls for another process's write lock, as
		// every later step does, so the deadline still answers while it is contended.
		const base = await routing.base(() => checkDeadline(deadline));
		const available = await graphs(base, fetcher, deadline);
		const target = resolveGraphTarget(graph, available.graphs);
		if (target !== null && !slug.safeParse(target).success) throw new Error("The requested graph has a slug .loom.yml cannot hold. No configuration was changed.");
		// A call the agent was already told timed out does not switch afterwards, even one
		// that reached the capture lock in time and was let in only after the deadline.
		checkDeadline(deadline);
		return routing.switchGraph({ receipt, session: session_id, cwd }, target, () => checkDeadline(deadline));
	}, "The switch may still have been made: check memory_status before retrying."));
}
