import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { collectUsage, formatReport, HELP, parseTimeframe } from "./stats.ts";

export default function (pi: ExtensionAPI) {
	let scanning = false;
	pi.registerCommand("usage", {
		description: "Show tokens and USD spend across local Pi sessions: /usage [30m|24h|7d|2w] (default 24h)",
		getArgumentCompletions: (prefix) => {
			const values = ["30m", "1h", "6h", "24h", "7d", "30d", "2w", "help"].filter((value) =>
				value.startsWith(prefix.trim().toLowerCase()),
			);
			return values.length ? values.map((value) => ({ value, label: value })) : null;
		},
		handler: async (args, ctx) => {
			if (/^(help|--help|-h)$/i.test(args.trim())) {
				ctx.ui.notify(HELP, "info");
				return;
			}
			let timeframe;
			try {
				timeframe = parseTimeframe(args);
			} catch {
				ctx.ui.notify(HELP, "error");
				return;
			}
			if (scanning) {
				ctx.ui.notify("A usage scan is already running.", "info");
				return;
			}
			scanning = true;
			ctx.ui.setStatus("usage", "Scanning token usage…");
			try {
				const roots = [join(getAgentDir(), "sessions"), ctx.sessionManager.getSessionDir()];
				const file = ctx.sessionManager.getSessionFile();
				if (file) roots.push(file);
				const report = await collectUsage(roots, timeframe, {
					id: ctx.sessionManager.getSessionId(),
					entries: ctx.sessionManager.getEntries(),
				});
				ctx.ui.notify(
					formatReport(report),
					report.skippedLines || report.unreadablePaths || report.unpricedRecords ? "warning" : "info",
				);
			} catch (error) {
				ctx.ui.notify(`Could not read token usage: ${error instanceof Error ? error.message : String(error)}`, "error");
			} finally {
				scanning = false;
				ctx.ui.setStatus("usage", undefined);
			}
		},
	});
}
