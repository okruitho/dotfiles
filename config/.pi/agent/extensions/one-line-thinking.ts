/**
 * Renders hidden thinking blocks as a single line preview of the reasoning text instead of a static label.
 * Ctrl+T (or clicking a block) still expands to the full text.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AssistantMessageComponent } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

const ORIGINAL = Symbol.for("one-line-thinking.originalUpdateContent");

let ui: { theme: any } | undefined;

function oneLine(text: string, pad: number) {
	const flat = text.replace(/\s+/g, " ").trim();
	return {
		render(width: number): string[] {
			const theme = ui?.theme;
			const label = theme ? theme.fg("thinkingText", theme.italic(`∴ ${flat}`)) : `∴ ${flat}`;
			return [" ".repeat(pad) + truncateToWidth(label, Math.max(1, width - 2 * pad))];
		},
		invalidate() {},
	};
}

// Mirrors how AssistantMessageComponent groups consecutive non-empty thinking blocks into runs.
function thinkingRuns(message: any): string[] {
	const runs: string[] = [];
	const content = message?.content ?? [];
	for (let i = 0; i < content.length; i++) {
		if (content[i].type !== "thinking") continue;
		const blocks: string[] = [];
		for (; i < content.length && content[i].type === "thinking"; i++) {
			const thinking = content[i].thinking.trim();
			if (thinking) blocks.push(thinking);
		}
		i--;
		if (blocks.length) runs.push(blocks.join(" "));
	}
	return runs;
}

export default function (pi: ExtensionAPI) {
	const proto = AssistantMessageComponent.prototype as any;
	// Keep the real original across /reload so patches do not stack.
	const original = proto[ORIGINAL] ?? proto.updateContent;
	proto[ORIGINAL] = original;

	proto.updateContent = function (this: any, message: any, ...rest: any[]) {
		original.call(this, message, ...rest);
		const runs = thinkingRuns(message);
		// Thinking blocks are the only MouseRegion children of the content container.
		const regions = this.contentContainer.children.filter((c: any) => "child" in c && "onMouse" in c);
		regions.forEach((region: any, runIndex: number) => {
			const hidden = this.thinkingVisibilityOverrides.get(runIndex) ?? this.hideThinkingBlock;
			if (hidden && runs[runIndex]) {
				region.child = oneLine(runs[runIndex], this.outputPad);
			}
		});
	};

	pi.on("session_start", (_event, ctx) => {
		if (ctx.hasUI) ui = ctx.ui;
	});
}
