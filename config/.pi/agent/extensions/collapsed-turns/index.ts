import {
	AssistantMessageComponent,
	InteractiveMode,
	keyHint,
	ToolExecutionComponent,
	type ExtensionAPI,
	type ExtensionUIContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	MouseRegion,
	Spacer,
	stripTerminalSequences,
	truncateToWidth,
	type Component,
} from "@earendil-works/pi-tui";

const GROUP = Symbol.for("collapsed-turns.group");
type ThemeSource = () => Theme;

// Pi has no public transcript-grouping API; keep the private bridge here.
type Assistant = Omit<AssistantMessageComponent, never> & {
	lastMessage: any;
	markdownTheme: any;
	hiddenThinkingLabel: string;
	outputPad: 0 | 1;
	markdownTransformers: any[];
};
type Tool = Omit<ToolExecutionComponent, never> & {
	expanded: boolean;
	outputPad: number;
	toolName: string;
	result?: { isError?: boolean };
	callRendererComponent?: Component;
	createCallFallback(): Component;
};
type Mode = {
	chatContainer: Container;
	ui: { requestRender(): void };
	session: { isStreaming: boolean };
	hideThinkingBlock: boolean;
	toolOutputExpanded: boolean;
	showStatus(message: string): void;
};

function isGroup(component: Component): component is CompletedActivity {
	return GROUP in component;
}

function isActivity(component: Component): boolean {
	return (
		component instanceof AssistantMessageComponent ||
		component instanceof ToolExecutionComponent ||
		component instanceof Spacer ||
		isGroup(component)
	);
}

export class ToolCallRow implements Component {
	private tool: Tool;

	constructor(
		tool: ToolExecutionComponent,
		private theme: ThemeSource,
		private requestRender: () => void,
	) {
		this.tool = tool as unknown as Tool;
	}

	render(width: number): string[] {
		if (this.tool.expanded) return this.tool.render(width).map((line) => truncateToWidth(line, width));
		const call = this.tool.callRendererComponent ?? this.tool.createCallFallback();
		const line = call.render(width).find((line) => stripTerminalSequences(line).trim()) ?? this.tool.toolName;
		const marker = this.theme().fg(
			this.tool.result?.isError ? "error" : "dim",
			this.tool.result?.isError ? "▸ ✗" : "▸",
		);
		return [truncateToWidth(`${" ".repeat(this.tool.outputPad)}${marker} ${line}`, width)];
	}

	handleMouse(event: Parameters<Container["handleMouse"]>[0]) {
		if (this.tool.expanded) return this.tool.handleMouse(event);
		if (event.type !== "click" || event.button !== "left" || event.y !== 0) return;
		this.tool.setExpanded(true);
		this.requestRender();
		return { handled: true };
	}

	invalidate() {
		this.tool.invalidate();
	}
}

export class CompletedActivity extends Container {
	readonly [GROUP] = true;
	readonly originals: Component[];
	detailsExpanded = false;
	private expanded = false;
	private answer?: AssistantMessageComponent;
	private pad: number;
	private summary: string;

	constructor(
		originals: Component[],
		private theme: ThemeSource,
		private requestRender: () => void,
	) {
		super();
		this.originals = originals;
		const assistants = originals.filter((child) => child instanceof AssistantMessageComponent) as Assistant[];
		const tools = originals.filter((child) => child instanceof ToolExecutionComponent);
		const last = assistants.at(-1);
		this.pad = last?.outputPad ?? 1;
		const thinking = assistants.some((child) =>
			child.lastMessage?.content.some((block: any) => block.type === "thinking" && block.thinking.trim()),
		);
		const errors = tools.filter((child) => (child as any).result?.isError).length;
		const reason = last?.lastMessage?.stopReason;
		const parts = ["Work"];
		if (tools.length) parts.push(`${tools.length} tool call${tools.length === 1 ? "" : "s"}`);
		if (thinking) parts.push("thinking");
		if (errors) parts.push(`${errors} tool error${errors === 1 ? "" : "s"}`);
		if (reason === "aborted") parts.push("interrupted");
		if (reason === "error") parts.push("failed");
		this.summary = parts.join(" · ");

		if (last && !last.lastMessage.content.some((block: any) => block.type === "toolCall")) {
			// Keep the original message untouched for expansion, copying, and exports.
			this.answer = new AssistantMessageComponent(
				{ ...last.lastMessage, content: last.lastMessage.content.filter((block: any) => block.type !== "thinking") },
				true,
				last.markdownTheme,
				last.hiddenThinkingLabel,
				last.outputPad,
				last.markdownTransformers,
			);
		}
		this.rebuild();
	}

	render(width: number): string[] {
		return super.render(width).map((line) => truncateToWidth(line, width));
	}

	setExpanded(expanded: boolean) {
		this.expanded = expanded;
		this.setDetailsExpanded(false);
	}

	setDetailsExpanded(expanded: boolean) {
		this.detailsExpanded = expanded;
		for (const child of this.originals) {
			if (child instanceof ToolExecutionComponent) child.setExpanded(expanded);
			if (child instanceof AssistantMessageComponent) child.setHideThinkingBlock(!expanded);
		}
		this.rebuild();
	}

	setHideThinkingBlock(hide: boolean) {
		for (const child of this.originals) {
			if (child instanceof AssistantMessageComponent) child.setHideThinkingBlock(hide);
		}
	}

	private rebuild() {
		this.clear();
		this.addChild(new Spacer(1));
		this.addChild(
			new MouseRegion(
				{
					render: (width) => {
						const label = this.theme().fg("dim", `${this.expanded ? "▾" : "▸"} ${this.summary}`);
						const action = !this.expanded ? "to expand" : this.detailsExpanded ? "to collapse" : "for full details";
						const hint = keyHint("app.tools.expand", action);
						return [truncateToWidth(`${" ".repeat(this.pad)}${label} (${hint})`, width)];
					},
					invalidate() {},
				},
				(event) => {
					if (event.type !== "click" || event.button !== "left") return;
					this.setExpanded(!this.expanded);
					this.requestRender();
					return { handled: true };
				},
			),
		);
		if (this.expanded) {
			for (const child of this.originals) {
				this.addChild(
					child instanceof ToolExecutionComponent ? new ToolCallRow(child, this.theme, this.requestRender) : child,
				);
			}
		} else if (this.answer) {
			this.addChild(this.answer);
		}
	}
}

export function collapseCompletedActivity(mode: Mode, theme: ThemeSource) {
	const children: Component[] = [];
	let pending: Component[] = [];
	const flush = () => {
		if (!pending.length) return;
		const hasNewActivity = pending.some(
			(child) => child instanceof AssistantMessageComponent || child instanceof ToolExecutionComponent,
		);
		let end = pending.length;
		while (end > 0 && pending[end - 1] instanceof Spacer) end--;
		// Keep separators outside the group so collapsing cannot hide them.
		const trailing = pending.slice(end);
		const originals = pending.slice(0, end).flatMap((child) => (isGroup(child) ? child.originals : [child]));
		const assistants = originals.filter((child) => child instanceof AssistantMessageComponent) as Assistant[];
		const needsGroup =
			originals.some((child) => child instanceof ToolExecutionComponent) ||
			assistants.length > 1 ||
			assistants.some((child) =>
				child.lastMessage?.content.some((block: any) => block.type === "thinking" && block.thinking.trim()),
			);
		if (hasNewActivity && needsGroup) {
			children.push(new CompletedActivity(originals, theme, () => mode.ui.requestRender()), ...trailing);
		} else {
			children.push(...pending);
		}
		pending = [];
	};
	for (const child of mode.chatContainer.children) {
		if (isActivity(child)) {
			pending.push(child);
		} else {
			// User messages, warnings, and extension notices stay visible and in order.
			flush();
			children.push(child);
		}
	}
	flush();
	mode.chatContainer.children = children;
	mode.ui.requestRender();
}

export function installCollapsedTurns(
	proto: any,
	theme: ThemeSource,
	options: { ready?(): boolean; capture?(mode: Mode): void } = {},
): () => void {
	const handleEvent = proto.handleEvent;
	const renderSessionItems = proto.renderSessionItems;
	const updateThinkingBlockVisibility = proto.updateThinkingBlockVisibility;
	const toggleToolOutputExpansion = proto.toggleToolOutputExpansion;
	const wrappedToggle = function (this: Mode) {
		const groups = this.chatContainer.children.filter(isGroup);
		if (this.toolOutputExpanded && groups.some((group) => !group.detailsExpanded)) {
			for (const group of groups) group.setDetailsExpanded(true);
			this.showStatus("Tool output: full details");
			this.ui.requestRender();
			return;
		}
		return toggleToolOutputExpansion.call(this);
	};
	const wrappedEvent = async function (this: Mode, event: { type: string }) {
		await handleEvent.call(this, event);
		options.capture?.(this);
		if (event.type === "agent_settled" && (options.ready?.() ?? true)) collapseCompletedActivity(this, theme);
	};
	const wrappedRender = function (this: Mode, ...args: any[]) {
		const result = renderSessionItems.apply(this, args);
		options.capture?.(this);
		if (!this.session.isStreaming && (options.ready?.() ?? true)) collapseCompletedActivity(this, theme);
		return result;
	};
	const wrappedThinking = function (this: Mode, ...args: any[]) {
		const result = updateThinkingBlockVisibility.apply(this, args);
		for (const child of this.chatContainer.children) {
			if (isGroup(child)) child.setHideThinkingBlock(this.hideThinkingBlock);
		}
		return result;
	};
	proto.handleEvent = wrappedEvent;
	proto.renderSessionItems = wrappedRender;
	proto.updateThinkingBlockVisibility = wrappedThinking;
	if (toggleToolOutputExpansion) proto.toggleToolOutputExpansion = wrappedToggle;
	return () => {
		if (proto.handleEvent === wrappedEvent) proto.handleEvent = handleEvent;
		if (proto.renderSessionItems === wrappedRender) proto.renderSessionItems = renderSessionItems;
		if (proto.updateThinkingBlockVisibility === wrappedThinking) {
			proto.updateThinkingBlockVisibility = updateThinkingBlockVisibility;
		}
		if (proto.toggleToolOutputExpansion === wrappedToggle) {
			proto.toggleToolOutputExpansion = toggleToolOutputExpansion;
		}
	};
}

export default function (pi: ExtensionAPI) {
	let ui: ExtensionUIContext | undefined;
	let mode: Mode | undefined;
	// Reload rebuilds history before session_start supplies the UI context.
	const uninstall = installCollapsedTurns(InteractiveMode.prototype, () => ui!.theme, {
		ready: () => ui !== undefined,
		capture: (current) => {
			mode = current;
		},
	});
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") {
			uninstall();
			return;
		}
		ui = ctx.ui;
		if (mode && !mode.session.isStreaming) collapseCompletedActivity(mode, () => ui!.theme);
	});
	pi.on("session_shutdown", () => {
		uninstall();
		// Exit snapshots can still render groups after shutdown.
		mode = undefined;
	});
}
