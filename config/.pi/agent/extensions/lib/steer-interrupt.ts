/**
 * Lets a steering message (Enter while the agent is busy) stop a bash command that is only waiting,
 * such as `sleep`, `wait`, `watch` or `tail -f`, so the message reaches the model right away.
 * Builds, tests and other commands still run to completion; Alt+Enter follow-ups never interrupt.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const WAIT_LIKE = /(?:^|[\s;&|(`])(?:sleep|wait|watch)(?=[\s;&|)`]|$)|\btail\b[^;&|]*\s-[a-zA-Z]*[fF]\b|--watch\b/;
const QUEUE_POLL_MS = 25;
const QUEUE_TIMEOUT_MS = 5000;

interface Running {
	command: string;
	controller: AbortController;
	interrupted: boolean;
}

type Execute = (id: string, params: any, signal: AbortSignal | undefined, ...rest: any[]) => Promise<any>;

/** Returns `tool` with an execute that a steering message can abort when the command is wait-like. */
export function interruptOnSteer<T extends { execute: Execute }>(pi: ExtensionAPI, tool: T): T {
	const running = new Map<string, Running>();

	pi.on("input", (event, ctx) => {
		if (event.streamingBehavior !== "steer" || event.source === "extension") return { action: "continue" };
		const targets = [...running.values()].filter((r) => WAIT_LIKE.test(r.command));
		if (targets.length === 0) return { action: "continue" };

		// Abort only once the message is queued, so the loop sees it when the tool returns.
		const deadline = Date.now() + QUEUE_TIMEOUT_MS;
		const poll = () => {
			if (ctx.hasPendingMessages()) {
				for (const r of targets) {
					r.interrupted = true;
					r.controller.abort();
				}
			} else if (Date.now() < deadline && !ctx.isIdle()) {
				setTimeout(poll, QUEUE_POLL_MS);
			}
		};
		setTimeout(poll, 0);
		return { action: "continue" };
	});

	return {
		...tool,
		async execute(id, params, signal, ...rest) {
			const entry: Running = { command: String(params?.command ?? ""), controller: new AbortController(), interrupted: false };
			const forward = () => entry.controller.abort(signal?.reason);
			if (signal?.aborted) forward();
			else signal?.addEventListener("abort", forward, { once: true });
			running.set(id, entry);
			try {
				return await tool.execute(id, params, entry.controller.signal, ...rest);
			} catch (err) {
				if (!entry.interrupted || signal?.aborted) throw err;
				const message = err instanceof Error ? err.message : String(err);
				throw new Error(`${message}\n\nStopped early because the user sent a message.`);
			} finally {
				running.delete(id);
				signal?.removeEventListener("abort", forward);
			}
		},
	};
}
