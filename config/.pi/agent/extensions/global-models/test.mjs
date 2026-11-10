import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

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
const { ModelSelectorComponent, initTheme } = await import(codingPath);
const { KeybindingsManager } = await import(join(dirname(codingPath), "core/keybindings.js"));
const { theme } = await import(join(dirname(codingPath), "modes/interactive/theme/theme.js"));
const { stripTerminalSequences, visibleWidth, setKeybindings } = await import(tuiPath);
const { default: extension, installGlobalModels } = await jiti.import(
	fileURLToPath(new URL("./index.ts", import.meta.url)),
);
initTheme("dark");
setKeybindings(new KeybindingsManager());

const model = (id, name = id, provider = "amazon-bedrock") => ({ id, name, provider });
const sol = model("global.openai.sol", "Sol Zephyr");
const astra = model("global.openai.astra", "Astra");
const regional = model("us.openai.sol", "Sol Zephyr");
const unrelated = model("gpt-5", "Global model name", "openai");
const allModels = [regional, unrelated, sol, astra, model("us.global.fake"), model("globalish.fake")];
const ids = (picker) => picker.filteredModels.map((item) => item.id);
const render = (picker, width = 120) => stripTerminalSequences(picker.render(width).join("\n"));
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fixture(t, options = {}) {
	if (!process.env.PI_GLOBAL_MODELS_BASELINE) {
		const uninstall = installGlobalModels(ModelSelectorComponent.prototype, () => theme);
		t.after(uninstall);
	}
	let snapshot = options.models ?? allModels;
	let completeRefresh;
	const runtime = {
		getAvailableSnapshot: () => snapshot,
		getModel: (provider, id) => snapshot.find((item) => item.provider === provider && item.id === id),
		getError: () => undefined,
		refresh: () =>
			new Promise((resolve) => {
				completeRefresh = resolve;
			}),
	};
	const selected = [];
	const defaults = [];
	let cancelled = false;
	const picker = new ModelSelectorComponent(
		{ requestRender() {} },
		options.current ?? regional,
		runtime,
		(options.scoped ?? []).map((model) => ({ model })),
		(value) => selected.push(value),
		() => {
			cancelled = true;
		},
		options.query,
		(value) => defaults.push(value),
		options.defaultModel,
	);
	t.after(() => picker.dispose());
	return {
		picker,
		selected,
		defaults,
		get cancelled() {
			return cancelled;
		},
		async refresh(models = snapshot, errors = new Map()) {
			snapshot = models;
			completeRefresh({ errors, aborted: false });
			await flush();
		},
	};
}

test("global prefix tab is the default, even with a regional current model", (t) => {
	const { picker } = fixture(t);
	assert.equal(picker.scope, "global");
	assert.deepEqual(ids(picker), [sol.id, astra.id]);
	assert.match(render(picker), /Scope: global\. \| all/);
	assert.match(render(picker), /tab.*scope/);
	assert.equal(picker.getSearchInput().getValue(), "");
});

test("Tab cycles global and all without scoped models", (t) => {
	const { picker } = fixture(t);
	picker.handleInput("\t");
	assert.equal(picker.scope, "all");
	assert.equal(ids(picker).length, allModels.length);
	picker.handleInput("\t");
	assert.equal(picker.scope, "global");
	assert.deepEqual(ids(picker), [sol.id, astra.id]);
});

test("scoped models retain their own tab and configured order", (t) => {
	const { picker } = fixture(t, { scoped: [astra, regional] });
	assert.equal(picker.scope, "global");
	assert.match(render(picker), /Scope: global\. \| all \| scoped/);
	picker.handleInput("\t");
	assert.equal(picker.scope, "all");
	picker.handleInput("\t");
	assert.equal(picker.scope, "scoped");
	assert.deepEqual(ids(picker), [astra.id, regional.id]);
	picker.handleInput("\t");
	assert.equal(picker.scope, "global");
});

test("search is preserved and reapplied across tabs", (t) => {
	const { picker } = fixture(t, { query: "zephyr" });
	assert.deepEqual(ids(picker), [sol.id]);
	picker.handleInput("\t");
	assert.equal(picker.getSearchInput().getValue(), "zephyr");
	assert.deepEqual(new Set(ids(picker)), new Set([sol.id, regional.id]));
	picker.handleInput("\t");
	assert.deepEqual(ids(picker), [sol.id]);
});

test("typed search and clearing search stay in the global tab", (t) => {
	const { picker } = fixture(t);
	picker.handleInput("astra");
	assert.deepEqual(ids(picker), [astra.id]);
	picker.getSearchInput().setValue("");
	picker.filterModels("");
	assert.deepEqual(ids(picker), [sol.id, astra.id]);
});

test("current global model stays highlighted and Enter selects it", (t) => {
	const { picker, selected } = fixture(t, { current: astra });
	assert.equal(ids(picker)[picker.selectedIndex], astra.id);
	picker.handleInput("\r");
	assert.deepEqual(selected, [astra]);
	assert.equal(picker.closed, true);
});

test("arrow navigation and saving the default still work", (t) => {
	const { picker, defaults } = fixture(t);
	picker.handleInput("\x1b[B");
	assert.equal(ids(picker)[picker.selectedIndex], astra.id);
	picker.handleInput("\x13");
	assert.deepEqual(defaults, [astra]);
});

test("default search is restricted to the selected tab", (t) => {
	const { picker } = fixture(t, { query: "default", defaultModel: regional });
	assert.deepEqual(ids(picker), []);
	picker.handleInput("\t");
	assert.deepEqual(ids(picker), [regional.id]);
});

test("empty global tab does not select a hidden model and can switch to all", (t) => {
	const { picker, selected } = fixture(t, { models: [regional] });
	assert.deepEqual(ids(picker), []);
	assert.match(render(picker), /No matching models/);
	picker.handleInput("\x1b[B");
	picker.handleInput("\r");
	assert.deepEqual(selected, []);
	picker.handleInput("\t");
	assert.deepEqual(ids(picker), [regional.id]);
	picker.handleInput("\r");
	assert.deepEqual(selected, [regional]);
});

test("empty catalog still shows usable tabs and supports cancellation", (t) => {
	const state = fixture(t, { models: [] });
	state.picker.handleInput("\t");
	assert.equal(state.picker.scope, "all");
	state.picker.handleInput("\x1b");
	assert.equal(state.cancelled, true);
});

test("catalog refresh preserves global filtering and search", async (t) => {
	const state = fixture(t, { query: "zephyr" });
	const extra = model("global.openai.sol-v2", "Sol v2 Zephyr");
	await state.refresh([...allModels, extra]);
	assert.equal(state.picker.scope, "global");
	assert.deepEqual(new Set(ids(state.picker)), new Set([sol.id, extra.id]));
	assert.equal(state.picker.getSearchInput().getValue(), "zephyr");
	assert.equal((render(state.picker).match(/Scope:/g) ?? []).length, 1);
});

test("catalog refresh does not reset a user-selected all tab", async (t) => {
	const state = fixture(t);
	state.picker.handleInput("\t");
	await state.refresh([regional, astra]);
	assert.equal(state.picker.scope, "all");
	assert.deepEqual(ids(state.picker), [regional.id, astra.id]);
});

test("refresh errors keep cached global models and display the error", async (t) => {
	const state = fixture(t);
	await state.refresh(allModels, new Map([["amazon-bedrock", new Error("offline")]]));
	assert.deepEqual(ids(state.picker), [sol.id, astra.id]);
	assert.match(render(state.picker), /Could not refresh amazon-bedrock/);
});

test("rendering fits narrow widths and focus still reaches the search input", (t) => {
	const { picker } = fixture(t, { scoped: [sol] });
	picker.focused = true;
	assert.equal(picker.getSearchInput().focused, true);
	for (const width of [20, 40, 120]) {
		for (const line of picker.render(width)) assert.ok(visibleWidth(line) <= width, line);
	}
});

test("reinstalling is idempotent and cleanup restores the original methods", () => {
	const proto = ModelSelectorComponent.prototype;
	const original = proto.handleInput;
	const first = installGlobalModels(proto, () => theme);
	const second = installGlobalModels(proto, () => theme);
	first();
	assert.notEqual(proto.handleInput, original);
	second();
	assert.equal(proto.handleInput, original);
});

test("non-TUI sessions do not install the patch; TUI shutdown removes it", () => {
	const handlers = new Map();
	extension({ on: (name, callback) => handlers.set(name, callback) });
	const original = ModelSelectorComponent.prototype.handleInput;
	handlers.get("session_start")({}, { mode: "rpc" });
	assert.equal(ModelSelectorComponent.prototype.handleInput, original);
	handlers.get("session_start")({}, { mode: "tui", ui: { theme } });
	assert.notEqual(ModelSelectorComponent.prototype.handleInput, original);
	handlers.get("session_shutdown")();
	assert.equal(ModelSelectorComponent.prototype.handleInput, original);
});
