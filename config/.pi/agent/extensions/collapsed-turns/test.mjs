import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const agentDir = join(homedir(), ".pi/agent");
const version = readFileSync(join(agentDir, "install/current-version"), "utf8").trim();
const modules = join(agentDir, "install/releases", version, "node_modules");
const codingPath = join(modules, "@earendil-works/pi-coding-agent/dist/index.js");
const tuiPath = join(modules, "@earendil-works/pi-tui/dist/index.js");
const { createJiti } = createRequire(codingPath)("jiti");
const jiti = createJiti(import.meta.url, {
	moduleCache: false,
	alias: {
		"@earendil-works/pi-coding-agent": codingPath,
		"@earendil-works/pi-tui": tuiPath,
	},
});
const { AssistantMessageComponent, InteractiveMode, ToolExecutionComponent, UserMessageComponent, initTheme } =
	await import(codingPath);
const themeModule = await import(join(dirname(codingPath), "modes/interactive/theme/theme.js"));
const { Container, Text, Spacer, stripTerminalSequences, visibleWidth } = await import(tuiPath);
initTheme("dark");
const getTheme = () => themeModule.theme;
const {
	default: extension,
	CompletedActivity,
	ToolCallRow,
	collapseCompletedActivity,
	installCollapsedTurns,
} = await jiti.import(fileURLToPath(new URL("./index.ts", import.meta.url)));
const render = (component, width = 120) => component.render(width).join("\n");
const text = (value) => ({ type: "text", text: value });
const thinking = (value) => ({ type: "thinking", thinking: value });
const toolCall = { type: "toolCall", id: "test-call", name: "test", arguments: {} };
function assistant(content, stopReason = "stop") {
	return new AssistantMessageComponent({ role: "assistant", content, stopReason }, true);
}
function tool(isError = false) {
	const component = new ToolExecutionComponent("test", "test-call", {}, {}, undefined, { requestRender() {} }, "/tmp");
	component.updateResult({ content: [text(isError ? "TOOL FAILED" : "TOOL OUTPUT")], isError });
	return component;
}
function mode(children) {
	const chatContainer = new Container();
	children.forEach((child) => chatContainer.addChild(child));
	return {
		chatContainer,
		session: { isStreaming: false },
		ui: { requestRender() {} },
		hideThinkingBlock: true,
	};
}
const question = () => new UserMessageComponent("QUESTION");
const groupOf = (state) => state.chatContainer.children.find((child) => child instanceof CompletedActivity);

test("a completed turn becomes a single activity row plus the unchanged final answer", () => {
	const final = assistant([thinking("PRIVATE DETAIL"), text("FINAL ANSWER")]);
	const originalMessage = structuredClone(final.lastMessage);
	const state = mode([
		question(),
		assistant([thinking("EARLIER THOUGHT"), text("COMMENTARY"), toolCall]),
		tool(),
		final,
	]);
	collapseCompletedActivity(state, getTheme);
	assert.equal(state.chatContainer.children.length, 2);
	const output = render(state.chatContainer);
	assert.match(output, /QUESTION/);
	assert.match(output, /Work · 1 tool call · thinking/);
	assert.match(output, /FINAL ANSWER/);
	assert.doesNotMatch(output, /PRIVATE DETAIL|EARLIER THOUGHT|COMMENTARY|TOOL OUTPUT/);
	assert.equal(output.split("\n").filter((line) => line.includes("Work")).length, 1);
	assert.deepEqual(final.lastMessage, originalMessage);
});

test("first expansion shows compact calls; full details are a separate step", () => {
	const state = mode([
		question(),
		assistant([text("COMMENTARY"), toolCall]),
		tool(),
		assistant([thinking("DETAIL"), text("FINAL")]),
	]);
	collapseCompletedActivity(state, getTheme);
	const group = groupOf(state);
	group.setExpanded(true);
	let output = render(state.chatContainer);
	assert.doesNotMatch(output, /TOOL OUTPUT|DETAIL/);
	assert.match(output, /COMMENTARY/);
	assert.match(output, /Thinking/);
	assert.match(output, /FINAL/);
	group.setDetailsExpanded(true);
	output = render(state.chatContainer);
	for (const value of ["COMMENTARY", "TOOL OUTPUT", "DETAIL", "FINAL"]) assert.ok(output.includes(value), value);
	group.setExpanded(false);
	output = render(state.chatContainer);
	assert.doesNotMatch(output, /COMMENTARY|TOOL OUTPUT|DETAIL/);
	assert.match(output, /FINAL/);
});

test("each call is one line and expands independently", () => {
	const first = tool();
	const second = tool(true);
	const state = mode([question(), assistant([toolCall]), first, second, assistant([text("FINAL")])]);
	collapseCompletedActivity(state, getTheme);
	const group = groupOf(state);
	group.setExpanded(true);
	const rows = group.children.filter((child) => child instanceof ToolCallRow);
	assert.equal(rows.length, 2);
	for (const row of rows) {
		assert.equal(row.render(120).length, 1);
		assert.doesNotMatch(render(row), /TOOL OUTPUT|TOOL FAILED/);
		for (const width of [1, 2, 8, 40]) {
			for (const line of row.render(width)) assert.ok(visibleWidth(line) <= width);
		}
	}
	const event = { type: "click", button: "left", x: 2, y: 0, width: 120, height: 1, originX: 0, originY: 0 };
	assert.equal(rows[0].handleMouse(event)?.handled, true);
	assert.match(render(rows[0]), /TOOL OUTPUT/);
	assert.equal(rows[1].render(120).length, 1);
	assert.doesNotMatch(render(rows[1]), /TOOL FAILED/);
	const lines = rows[0].render(120);
	const callLine = lines.findIndex((line) => line.includes("test"));
	assert.ok(callLine >= 0);
	assert.equal(rows[0].handleMouse({ ...event, y: callLine, height: lines.length })?.handled, true);
	assert.equal(rows[0].render(120).length, 1);
	group.setDetailsExpanded(true);
	assert.match(render(rows[1]), /TOOL FAILED/);
	group.setExpanded(false);
	group.setExpanded(true);
	assert.ok(
		group.children.filter((child) => child instanceof ToolCallRow).every((row) => row.render(120).length === 1),
	);
});

test("Ctrl+O cycles through summary, compact calls, full details, and summary", () => {
	const proto = {
		async handleEvent() {},
		renderSessionItems() {},
		updateThinkingBlockVisibility() {},
		toggleToolOutputExpansion() {
			this.setToolsExpanded(!this.toolOutputExpanded);
		},
	};
	const originals = { ...proto };
	const uninstall = installCollapsedTurns(proto, getTheme);
	const state = Object.assign(
		Object.create(proto),
		mode([question(), assistant([thinking("THOUGHT"), toolCall]), tool(), assistant([text("FINAL")])]),
		{
			toolOutputExpanded: false,
			showStatus() {},
			setToolsExpanded(expanded) {
				this.toolOutputExpanded = expanded;
				for (const child of this.chatContainer.children) {
					if (child instanceof CompletedActivity) child.setExpanded(expanded);
				}
			},
		},
	);
	try {
		collapseCompletedActivity(state, getTheme);
		state.toggleToolOutputExpansion();
		assert.doesNotMatch(render(state.chatContainer), /THOUGHT|TOOL OUTPUT/);
		assert.match(render(state.chatContainer), /Thinking/);
		state.toggleToolOutputExpansion();
		assert.match(render(state.chatContainer), /THOUGHT/);
		assert.match(render(state.chatContainer), /TOOL OUTPUT/);
		state.toggleToolOutputExpansion();
		assert.equal(state.toolOutputExpanded, false);
		assert.doesNotMatch(render(state.chatContainer), /THOUGHT|TOOL OUTPUT|Thinking/);
		state.toggleToolOutputExpansion();
		assert.match(render(state.chatContainer), /Thinking/);
		assert.doesNotMatch(render(state.chatContainer), /TOOL OUTPUT/);
	} finally {
		uninstall();
	}
	assert.deepEqual(proto, originals);
});

test("plain answers do not acquire an empty summary", () => {
	const state = mode([question(), assistant([text("PLAIN ANSWER")])]);
	const originals = [...state.chatContainer.children];
	collapseCompletedActivity(state, getTheme);
	assert.deepEqual(state.chatContainer.children, originals);
});

test("thinking-only activity without tools is grouped", () => {
	const state = mode([question(), assistant([thinking("DETAIL"), text("FINAL")])]);
	collapseCompletedActivity(state, getTheme);
	assert.match(render(state.chatContainer), /Work · thinking/);
	assert.doesNotMatch(render(state.chatContainer), /DETAIL/);
});

for (const expansion of ["collapsed", "compact", "full"]) {
	test(`history keeps two blank lines before the next prompt (${expansion})`, () => {
		const state = mode([
			question(),
			assistant([thinking("FIRST THOUGHT"), text("FIRST ANSWER")]),
			new Spacer(1),
			new UserMessageComponent("SECOND QUESTION"),
			assistant([text("SECOND ANSWER")]),
		]);
		collapseCompletedActivity(state, getTheme);
		const first = groupOf(state);
		if (expansion !== "collapsed") first.setExpanded(true);
		if (expansion === "full") first.setDetailsExpanded(true);
		for (let pass = 0; pass < 3; pass++) {
			for (const width of [40, 120]) {
				const lines = state.chatContainer.render(width).map((line) => stripTerminalSequences(line).trim());
				const answer = lines.indexOf("FIRST ANSWER");
				const prompt = lines.indexOf("SECOND QUESTION");
				assert.ok(answer >= 0 && prompt > answer);
				assert.deepEqual(lines.slice(answer + 1, prompt), ["", ""]);
			}
			collapseCompletedActivity(state, getTheme);
		}
	});
}

test("a new prompt after an already-collapsed answer keeps the same spacing", () => {
	const state = mode([question(), assistant([thinking("FIRST THOUGHT"), text("FIRST ANSWER")])]);
	collapseCompletedActivity(state, getTheme);
	state.chatContainer.addChild(new Spacer(1));
	state.chatContainer.addChild(new UserMessageComponent("SECOND QUESTION"));
	for (let pass = 0; pass < 3; pass++) {
		const lines = state.chatContainer.render(120).map((line) => stripTerminalSequences(line).trim());
		assert.deepEqual(lines.slice(lines.indexOf("FIRST ANSWER") + 1, lines.indexOf("SECOND QUESTION")), ["", ""]);
		collapseCompletedActivity(state, getTheme);
	}
});

test("multiple questions retain independent summaries and expansion state", () => {
	const state = mode([question(), assistant([thinking("FIRST DETAIL"), text("FIRST ANSWER")])]);
	collapseCompletedActivity(state, getTheme);
	const first = groupOf(state);
	first.setExpanded(true);
	state.chatContainer.addChild(question());
	state.chatContainer.addChild(assistant([thinking("SECOND DETAIL"), text("SECOND ANSWER")]));
	collapseCompletedActivity(state, getTheme);
	assert.equal(state.chatContainer.children.filter((child) => child instanceof CompletedActivity).length, 2);
	assert.equal(groupOf(state), first);
	assert.match(render(first), /Thinking/);
	assert.doesNotMatch(render(first), /FIRST DETAIL/);
	const output = render(state.chatContainer);
	assert.match(output, /FIRST ANSWER/);
	assert.match(output, /SECOND ANSWER/);
	assert.doesNotMatch(output, /SECOND DETAIL/);
});

test("repeated settling does not nest groups and continuations merge into the prior group", () => {
	const state = mode([question(), assistant([thinking("DETAIL"), text("EARLY ANSWER")])]);
	collapseCompletedActivity(state, getTheme);
	const first = groupOf(state);
	collapseCompletedActivity(state, getTheme);
	assert.equal(groupOf(state), first);
	state.chatContainer.addChild(assistant([thinking("MORE DETAIL"), text("LATER ANSWER")]));
	collapseCompletedActivity(state, getTheme);
	assert.equal(state.chatContainer.children.length, 2);
	assert.match(render(state.chatContainer), /LATER ANSWER/);
	assert.doesNotMatch(render(state.chatContainer), /EARLY ANSWER|MORE DETAIL/);
	assert.ok(groupOf(state).originals.every((child) => !(child instanceof CompletedActivity)));
});

test("tool errors, interruptions, failed responses, and length limits remain apparent", () => {
	const interrupted = mode([question(), assistant([toolCall], "aborted"), tool(true)]);
	collapseCompletedActivity(interrupted, getTheme);
	assert.match(render(interrupted.chatContainer), /1 tool error · interrupted/);
	const failed = mode([question(), assistant([thinking("DETAIL")], "error")]);
	collapseCompletedActivity(failed, getTheme);
	assert.match(render(failed.chatContainer), /failed/);
	assert.match(render(failed.chatContainer), /Unknown error/);
	const truncated = mode([question(), assistant([thinking("DETAIL"), text("PARTIAL")], "length")]);
	collapseCompletedActivity(truncated, getTheme);
	assert.match(render(truncated.chatContainer), /PARTIAL/);
	assert.match(render(truncated.chatContainer), /truncated before completion/);
});

test("warnings and extension notices remain visible and retain their order", () => {
	const warning = new Text("IMPORTANT WARNING");
	const state = mode([question(), assistant([toolCall]), tool(), new Spacer(1), warning, assistant([text("FINAL")])]);
	collapseCompletedActivity(state, getTheme);
	const output = render(state.chatContainer);
	assert.ok(output.indexOf("Work") < output.indexOf("IMPORTANT WARNING"));
	assert.ok(output.indexOf("IMPORTANT WARNING") < output.indexOf("FINAL"));
});

test("summary respects narrow widths and invalidation after expansion", () => {
	const state = mode([question(), assistant([thinking("DETAIL"), text("FINAL")])]);
	collapseCompletedActivity(state, getTheme);
	const group = groupOf(state);
	for (const width of [1, 2, 8, 20, 80]) {
		for (const line of group.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
	}
	group.setExpanded(true);
	group.invalidate();
	assert.doesNotMatch(render(group), /DETAIL/);
	group.setDetailsExpanded(true);
	group.invalidate();
	assert.match(render(group), /DETAIL/);
	group.setExpanded(false);
	group.invalidate();
	assert.doesNotMatch(render(group), /DETAIL/);
});

test("clicking the summary toggles details", () => {
	const state = mode([question(), assistant([thinking("DETAIL"), text("FINAL")])]);
	collapseCompletedActivity(state, getTheme);
	const group = groupOf(state);
	const height = group.render(120).length;
	const event = { type: "click", button: "left", x: 2, y: 1, width: 120, height };
	assert.equal(group.handleMouse(event)?.handled, true);
	assert.match(render(group), /Thinking/);
	assert.doesNotMatch(render(group), /DETAIL/);
	assert.equal(group.handleMouse({ ...event, height: group.render(120).length })?.handled, true);
	assert.doesNotMatch(render(group), /DETAIL/);
});

test("only the settled boundary collapses live activity; history collapses while idle", async () => {
	const proto = {
		async handleEvent(event) {
			this.lastEvent = event.type;
		},
		renderSessionItems() {
			this.rendered = true;
		},
		updateThinkingBlockVisibility() {},
	};
	const originals = { ...proto };
	const uninstall = installCollapsedTurns(proto, getTheme);
	const state = Object.assign(Object.create(proto), mode([question(), assistant([thinking("DETAIL"), text("FINAL")])]));
	state.session.isStreaming = true;
	await state.handleEvent({ type: "agent_end" });
	assert.equal(groupOf(state), undefined);
	state.renderSessionItems();
	assert.equal(groupOf(state), undefined);
	state.session.isStreaming = false;
	await state.handleEvent({ type: "agent_settled" });
	assert.ok(groupOf(state));
	const historical = Object.assign(
		Object.create(proto),
		mode([question(), assistant([thinking("HISTORY"), text("ANSWER")])]),
	);
	historical.renderSessionItems();
	assert.ok(groupOf(historical));
	groupOf(state).setExpanded(true);
	state.hideThinkingBlock = true;
	state.updateThinkingBlockVisibility();
	assert.equal(
		groupOf(state).originals.find((child) => child instanceof AssistantMessageComponent).hideThinkingBlock,
		true,
	);
	uninstall();
	assert.deepEqual(proto, originals);
});

test("existing one-line thinking and tool renderers remain compatible", async () => {
	const handlers = new Map();
	const definitions = new Map();
	const mock = {
		on: (event, handler) => handlers.set(event, handler),
		registerTool: (definition) => definitions.set(definition.name, definition),
	};
	const root = dirname(dirname(fileURLToPath(import.meta.url)));
	(await jiti.import(join(root, "one-line-thinking.ts"))).default(mock);
	handlers.get("session_start")({}, { hasUI: true, ui: { theme: getTheme() } });
	(await jiti.import(join(root, "one-line-tools.ts"))).default(mock);
	const bash = new ToolExecutionComponent(
		"bash",
		"bash-call",
		{ command: "echo renderer-test" },
		{},
		definitions.get("bash"),
		{ requestRender() {} },
		"/tmp",
	);
	bash.updateResult({ content: [text("renderer-output\nsecond-output")], isError: false });
	const state = mode([
		question(),
		assistant([thinking("COMPAT DETAIL"), toolCall]),
		bash,
		assistant([text("COMPAT ANSWER")]),
	]);
	collapseCompletedActivity(state, getTheme);
	assert.doesNotMatch(render(state.chatContainer), /COMPAT DETAIL|renderer-test/);
	groupOf(state).setExpanded(true);
	assert.match(render(state.chatContainer), /COMPAT DETAIL/);
	assert.match(render(state.chatContainer), /renderer-test/);
	assert.doesNotMatch(render(state.chatContainer), /renderer-output|second-output/);
	const row = groupOf(state).children.find((child) => child instanceof ToolCallRow);
	assert.equal(row.render(120).length, 1);
	groupOf(state).setDetailsExpanded(true);
	assert.match(render(state.chatContainer), /renderer-output/);
	assert.match(render(state.chatContainer), /second-output/);
});

test("settled events on the real interactive prototype collapse and survive shutdown snapshots", async () => {
	const handlers = new Map();
	extension({ on: (event, handler) => handlers.set(event, handler) });
	handlers.get("session_start")({}, { mode: "tui", ui: { theme: getTheme() } });
	const state = Object.setPrototypeOf(
		mode([question(), assistant([thinking("SHUTDOWN DETAIL"), text("SHUTDOWN ANSWER")])]),
		InteractiveMode.prototype,
	);
	Object.assign(state, {
		isInitialized: true,
		footer: { invalidate() {} },
		programStatus: { handleEvent() {} },
		async checkShutdownRequested() {},
	});
	try {
		await state.handleEvent({ type: "agent_settled" });
		assert.ok(groupOf(state));
		assert.doesNotMatch(render(state.chatContainer), /SHUTDOWN DETAIL/);
	} finally {
		handlers.get("session_shutdown")();
	}
	assert.match(render(state.chatContainer), /SHUTDOWN ANSWER/);
});

test("extension does not patch the interactive runtime in non-TUI modes", () => {
	const handlers = new Map();
	extension({ on: (event, handler) => handlers.set(event, handler) });
	for (const mode of ["rpc", "json", "print"]) handlers.get("session_start")({}, { mode });
	handlers.get("session_shutdown")();
});
