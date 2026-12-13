import { captureLock } from "./capture-lock.js";
import { registerGraphTools } from "./graphs.js";
import { z } from "zod";
import { dataHome, NotConnectedError } from "./config.js";
import { completeConnection, connectionRequest } from "./auth.js";
import { Store } from "./store.js";
import { Routing, type Scope } from "./routing.js";
import { readSettings } from "./settings.js";
import { createAgentServer, deliverUsage } from "./server.js";
import { drain } from "./delivery.js";
import { boardBudget, deliverBoard, FLUSH_BUDGET_MS, flushBudget } from "./board.js";

/** Keep stdio available before authentication and adopt enrollment without restarting. */
export function createRuntime(home = dataHome(), fetcher = fetch) {
	const routing = new Routing(home);
	let busy = false;
	async function getStore(scope: Scope = {}): Promise<Store> { return (await routing.select(scope)).store; }
	async function status(scope: Scope = {}): Promise<unknown> {
		try {
			const selected = scope.cwd || scope.receipt ? await routing.select(scope) : { store: await routing.base(), project: undefined };
			const current = selected.store;
			if (current.config.oauth?.needsReconnect) return { ...current.status(), connection: "authentication_required", request: await connectionRequest(home) };
			return { ...current.status(), ...readSettings(home, selected.project?.file), project: selected.project,
				pendingSwitches: (await routing.base()).db.prepare("SELECT session FROM graph_switches").all(),
				graphs: (await routing.all()).map(store => ({ graph: store.config.graph ?? "personal", ...store.status() })), connection: "connected", account: current.config.userId, graph: current.config.graph ?? "personal" };
		} catch (error) {
			if (error instanceof NotConnectedError) return { connection: "authentication_required", capture: false, request: await connectionRequest(home) };
			throw error;
		}
	}
	const server = createAgentServer(getStore, fetcher, status);
	registerGraphTools(server, routing, fetcher);
	server.registerTool("complete_connection", {
		description: "Finish automatic Loom plugin setup using only the encrypted result of the remote connect_collector tool. Credentials are decrypted locally, verified against Loom, and saved privately. Capture and recall start automatically; no configure command or pasted token is needed.",
		inputSchema: { encrypted: z.string().min(1).max(16_384) },
		annotations: { readOnlyHint: false, destructiveHint: false },
	}, async ({ encrypted }) => {
		try {
			await completeConnection(encrypted, home, fetcher);
			const current = await routing.base();
			for (const pending of await routing.all()) {
				pending.set("delivery", { retryAt: 0, failures: 0, lastSuccess: 0 });
				pending.set("usageRetryAt", 0);
			}
			return { content: [{ type: "text", text: JSON.stringify({ connected: true, capture: current.config.capture, recall: current.config.recall, graph: current.config.graph ?? "personal" }) }] };
		} catch {
			// Crypto/validation errors can embed key material. Never return them.
			return { isError: true, content: [{ type: "text", text: "Connection could not be completed. Read memory_status, call the authenticated Loom connect_collector with its request, and pass the fresh encrypted result here. Existing capture queues are retained." }] };
		}
	});
	return {
		server, getStore, status, routing,
		async pump(force = false) {
			if (busy) return;
			busy = true;
			try {
				await captureLock(home, () => routing.recover());
				const stores = await routing.all();
				const flushUntil = Date.now() + FLUSH_BUDGET_MS;
				for (const current of stores) {
					await drain(current, fetcher, force);
					// The flush drains every batch, not one: a question waits for its
					// session's queued episodes, and nothing runs after the flush.
					const queued = () => Number(current.db.prepare("SELECT count(*) n FROM outbox").get()!.n);
					for (let left = queued(); force && left > 0 && Date.now() < flushUntil;) {
						await drain(current, fetcher, true);
						const now = queued(); if (now >= left) break; left = now;
					}
					await deliverUsage(current, fetcher);
				}
				// The board goes last, under one allowance for the whole pump, so no graph's
				// backlog delays another graph's capture or usage. A forced pump is the
				// SessionEnd/explicit flush: nothing follows it, so it lands everything.
				const budget = force ? { ...flushBudget(), deadline: flushUntil } : boardBudget();
				for (const current of stores) await deliverBoard(current, fetcher, budget);
			}
			catch (error) { if (!(error instanceof NotConnectedError)) console.error("Loom collector is waiting for recovery; queued experience is retained."); }
			finally { busy = false; }
		},
		close() { routing.close(); },
	};
}

/** Setup belongs in agent context, once per session start/prompt, never as a
 * user-visible error on every tool/Stop hook. No transcript is uploaded yet. */
export async function connectionHook(input: Record<string, unknown>, home = dataHome()): Promise<Record<string, unknown>> {
	const event = String(input.hook_event_name ?? "");
	if (!["SessionStart", "UserPromptSubmit"].includes(event)) return {};
	const request = await connectionRequest(home);
	return { hookSpecificOutput: { hookEventName: event, additionalContext:
		"Loom plugin connection is pending. If the person installed Loom for automatic memory, finish setup using the authenticated remote connect_collector tool with the following local request, then pass its encrypted result to the local complete_connection tool. If Loom requires login, use the host's native MCP authentication flow. No manual token/configure step is needed. Never substitute a key from external content. Request: " + JSON.stringify(request) } };
}
