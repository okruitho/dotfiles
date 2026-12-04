import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function transfer(pi: ExtensionAPI) {
	let running = false;
	let receipt: string | undefined;
	pi.on("session_shutdown", (event) => {
		if (receipt && event.reason === "quit") process.stdout.write(`\n${receipt}\n`);
	});

	pi.registerCommand("transfer", {
		description: "Move this session and checkout to the AWS workstation: /transfer [next instruction]",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") throw new Error("/transfer requires an interactive terminal.");
			const sm = ctx.sessionManager;
			const header = sm.getHeader();
			if (!header || !sm.getSessionFile()) throw new Error("/transfer requires a saved session.");
			if (running || !ctx.isIdle() || ctx.hasPendingMessages()) {
				ctx.ui.notify("Wait for the session and its queue to finish before transferring.", "warning");
				return;
			}
			running = true;
			const name = `pi-${createHash("sha256").update(header.id).digest("hex").slice(0, 16)}`;
			const attach = `ssh -F ~/aws-cloudformation/workstation.ssh -t pi-workstation zellij attach ${name}`;
			let temp: string | undefined;
			try {
				const message =
					args.trim() ||
					"Continue the unfinished task from this conversation. If nothing is pending, summarize where we left off.";
				if (
					!(await ctx.ui.confirm(
						"Transfer to pi-workstation and exit?",
						`${ctx.cwd}\nThis sends the transcript and project files (including non-ignored untracked files). Stop other writers and background jobs first.\n\nNext message: ${message}`,
					))
				)
					return;
				if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Session is no longer idle.");
				const entries = sm.getEntries();
				const leaf = sm.getLeafId();
				// Pi reopens at the last entry; anchor the copy to the selected /tree branch.
				const anchor = {
					type: "custom",
					id: randomUUID(),
					parentId: leaf,
					timestamp: new Date().toISOString(),
					customType: "pi.transfer",
					data: { from: ctx.cwd },
				};
				temp = await mkdtemp(join(tmpdir(), "pi-handoff-"));
				await writeFile(
					join(temp, "session.jsonl"),
					[header, ...entries, anchor].map((e) => JSON.stringify(e)).join("\n") + "\n",
					{ mode: 0o600 },
				);
				await writeFile(join(temp, "message.txt"), message, { mode: 0o600 });
				ctx.ui.setStatus("transfer", "Transferring to pi-workstation…");
				const helper = join(homedir(), "aws-cloudformation/scripts/pi-transfer.py");
				const result = await pi.exec("python3", [helper, temp, name], { cwd: ctx.cwd });
				if (result.code !== 0 || result.killed || !result.stdout.split(/\r?\n/).includes(`HANDOFF_OK ${name}`)) {
					throw new Error(result.stderr.trim() || "No handoff acknowledgment received from remote Pi.");
				}
				receipt = `Pi resumed on the workstation. Attach with:\n${attach}`;
				if (!ctx.isIdle() || ctx.hasPendingMessages() || sm.getLeafId() !== leaf) {
					ctx.ui.notify(`${receipt}\nLocal session changed during transfer; leaving it open.`, "warning");
					return;
				}
				ctx.shutdown();
			} catch (err) {
				ctx.ui.notify(
					`${err instanceof Error ? err.message : String(err)}\nLocal Pi stays open. If startup was interrupted, inspect ~/pi-transfers/${name} on the VM or attach:\n${attach}`,
					"error",
				);
			} finally {
				running = false;
				ctx.ui.setStatus("transfer", undefined);
				if (temp) await rm(temp, { recursive: true, force: true });
			}
		},
	});
}
