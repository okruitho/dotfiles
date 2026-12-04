/**
 * Renders built-in tool calls as a single line: status, tool, arguments and a short result summary.
 * Ctrl+O (or clicking) expands to the full output.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { homedir } from "os";
import { interruptOnSteer } from "./lib/steer-interrupt.ts";

type Theme = any;
type Result = { content: any[]; details?: any };

interface LineState {
	result?: Result;
	isError?: boolean;
	isPartial?: boolean;
}

const empty = { render: () => [] as string[], invalidate() {} };

function shortenPath(path: string): string {
	const home = homedir();
	return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

function textOf(result: Result | undefined): string {
	const block = result?.content.find((c) => c.type === "text");
	return block?.type === "text" ? block.text : "";
}

function firstLine(text: string): string {
	return text.trim().split("\n")[0] ?? "";
}

function countLines(text: string): number {
	return text.trim() ? text.trim().split("\n").length : 0;
}

function diffStats(diff: string): string {
	let added = 0;
	let removed = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+") && !line.startsWith("+++")) added++;
		if (line.startsWith("-") && !line.startsWith("---")) removed++;
	}
	return `+${added}/-${removed}`;
}

// The call line is rendered lazily so it can show the result that renderResult stores in state afterwards.
function oneLine(
	theme: Theme,
	state: LineState,
	label: string,
	summarize: (result: Result, theme: Theme) => string,
) {
	return {
		render(width: number): string[] {
			let status: string;
			let suffix = "";
			if (!state.result || state.isPartial) {
				status = theme.fg("muted", "…");
			} else if (state.isError) {
				status = theme.fg("error", "✗");
				suffix = theme.fg("error", ` ${firstLine(textOf(state.result))}`);
			} else {
				status = theme.fg("success", "✓");
				const summary = summarize(state.result, theme);
				suffix = summary ? theme.fg("muted", ` ${summary}`) : "";
			}
			return [truncateToWidth(`${status} ${label}${suffix}`, width)];
		},
		invalidate() {},
	};
}

function expandedOutput(text: string, theme: Theme, color = "toolOutput") {
	const lines = text.replace(/\s+$/, "").split("\n");
	return {
		render: (width: number) => lines.map((line) => truncateToWidth(theme.fg(color, `  ${line}`), width)),
		invalidate() {},
	};
}

function renderResultWith(expandedText: (result: Result) => string) {
	return (result: Result, opts: { expanded: boolean; isPartial: boolean }, theme: Theme, context: any) => {
		const state = context.state as LineState;
		state.result = result;
		state.isPartial = opts.isPartial;
		state.isError = context.isError;
		if (!opts.expanded) {
			return empty;
		}
		return expandedOutput(expandedText(result), theme, context.isError ? "error" : "toolOutput");
	};
}

export default function (pi: ExtensionAPI) {
	const cwd = process.cwd();
	const title = (theme: Theme, name: string) => theme.fg("toolTitle", theme.bold(name));

	pi.registerTool({
		...interruptOnSteer(pi, createBashToolDefinition(cwd)),
		renderShell: "self",
		renderCall(args, theme, context) {
			const command = (args.command || "...").replace(/\s*\n\s*/g, " ⏎ ");
			const timeout = args.timeout ? theme.fg("dim", ` (${args.timeout}s)`) : "";
			const label = `${title(theme, "$")} ${theme.fg("accent", command)}${timeout}`;
			return oneLine(theme, context.state, label, (result) => {
				const n = countLines(textOf(result));
				return n ? `→ ${n} lines` : "";
			});
		},
		renderResult: renderResultWith(textOf),
	});

	pi.registerTool({
		...createReadToolDefinition(cwd),
		renderShell: "self",
		renderCall(args, theme, context) {
			let label = `${title(theme, "read")} ${theme.fg("accent", shortenPath(args.path || "..."))}`;
			if (args.offset !== undefined || args.limit !== undefined) {
				const start = args.offset ?? 1;
				const end = args.limit !== undefined ? start + args.limit - 1 : "";
				label += theme.fg("warning", `:${start}${end ? `-${end}` : ""}`);
			}
			return oneLine(theme, context.state, label, (result) => {
				if (result.content.some((c) => c.type === "image")) return "→ image";
				const truncated = result.details?.truncation?.truncated ? " (truncated)" : "";
				return `→ ${countLines(textOf(result))} lines${truncated}`;
			});
		},
		renderResult: renderResultWith(textOf),
	});

	pi.registerTool({
		...createEditToolDefinition(cwd),
		renderShell: "self",
		renderCall(args, theme, context) {
			const edits = Array.isArray(args.edits) && args.edits.length > 1 ? ` (${args.edits.length} edits)` : "";
			const label = `${title(theme, "edit")} ${theme.fg("accent", shortenPath(args.path || "..."))}${theme.fg("dim", edits)}`;
			return oneLine(theme, context.state, label, (result) =>
				result.details?.diff ? `→ ${diffStats(result.details.diff)}` : "",
			);
		},
		renderResult: renderResultWith((result) => result.details?.diff || textOf(result)),
	});

	pi.registerTool({
		...createWriteToolDefinition(cwd),
		renderShell: "self",
		renderCall(args, theme, context) {
			const lines = args.content ? args.content.split("\n").length : 0;
			const label = `${title(theme, "write")} ${theme.fg("accent", shortenPath(args.path || "..."))}${theme.fg("dim", ` (${lines} lines)`)}`;
			return oneLine(theme, context.state, label, () => "");
		},
		renderResult: renderResultWith(textOf),
	});
}
