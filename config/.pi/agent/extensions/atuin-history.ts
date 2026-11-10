/**
 * Records shell commands run through pi in atuin history.
 *
 * Agent bash tool calls are recorded with author "pi" (kind agent), user `!`/`!!` commands with
 * kind user. Each pi process gets its own atuin session, so these commands show up in global
 * search but not in the up-arrow (session) history of the shell that launched pi.
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { BashOperations, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLocalBashOperations } from "@earendil-works/pi-coding-agent";

// Survives extension reloads, so one pi process keeps one atuin session.
const SESSION = Symbol.for("pi-atuin.session");
const session: string = ((globalThis as any)[SESSION] ??= randomUUID().replace(/-/g, ""));

function atuin(args: string[], cwd: string): Promise<string> {
	return new Promise((resolve) => {
		execFile("atuin", args, { cwd, env: { ...process.env, ATUIN_SESSION: session } }, (err, stdout) =>
			resolve(err ? "" : stdout.trim()),
		);
	});
}

function start(command: string, cwd: string, kind: "agent" | "user"): Promise<string> {
	return atuin(["history", "start", "--author", "pi", "--author-kind", kind, "--", command], cwd);
}

async function end(id: Promise<string>, exitCode: number, cwd: string): Promise<void> {
	const resolved = await id;
	// Empty when atuin is missing or filtered the command out.
	if (resolved) {
		await atuin(["history", "end", "--exit", String(exitCode), resolved], cwd);
	}
}

// The bash tool only reports the exit code in its result text.
function exitCodeOf(result: any, isError: boolean): number {
	const text = (result?.content ?? [])
		.filter((c: any) => c.type === "text")
		.map((c: any) => c.text)
		.join("\n");
	const code = /Command exited with code (\d+)\s*$/.exec(text);
	if (code) return Number(code[1]);
	if (!isError) return 0;
	if (/Command aborted\s*$/.test(text)) return 130;
	if (/Command timed out after/.test(text)) return 124;
	return 1;
}

export default function (pi: ExtensionAPI) {
	const pending = new Map<string, { id: Promise<string>; cwd: string }>();

	pi.on("tool_execution_start", (event, ctx) => {
		const command = event.args?.command;
		if (event.toolName !== "bash" || typeof command !== "string") return;
		pending.set(event.toolCallId, { id: start(command, ctx.cwd, "agent"), cwd: ctx.cwd });
	});

	pi.on("tool_execution_end", (event) => {
		const entry = pending.get(event.toolCallId);
		if (!entry) return;
		pending.delete(event.toolCallId);
		void end(entry.id, exitCodeOf(event.result, event.isError), entry.cwd);
	});

	pi.on("user_bash", () => {
		const local = createLocalBashOperations();
		const operations: BashOperations = {
			exec: async (command, cwd, options) => {
				const id = start(command, cwd, "user");
				let exitCode = 1;
				try {
					const result = await local.exec(command, cwd, options);
					exitCode = result.exitCode ?? 130;
					return result;
				} finally {
					void end(id, exitCode, cwd);
				}
			},
		};
		return { operations };
	});
}
