import { ModelSelectorComponent, keyHint, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, Spacer, Text, type Container, type Input } from "@earendil-works/pi-tui";

type Scope = "global" | "all" | "scoped";
type ModelItem = { provider: string; id: string };

// Pi exposes the selector, but its scope controls are private.
type Selector = Container & {
	scope: Scope;
	scopedModels: unknown[];
	allModels: ModelItem[];
	scopedModelItems: ModelItem[];
	activeModels: ModelItem[];
	filteredModels: ModelItem[];
	currentModel?: ModelItem;
	selectedIndex: number;
	searchInput: Input;
	scopeText?: Text;
	scopeHintText?: Text;
	tui: { requestRender(): void };
	loadModelsFromSnapshot(): void;
	getScopeText(): string;
	getScopeHintText(): string;
	setScope(scope: Scope): void;
	filterModels(query: string): void;
	handleInput(data: string): void;
};

const INSTALLED = Symbol.for("global-models.uninstall");

function scopes(selector: Selector): Scope[] {
	return selector.scopedModels.length ? ["global", "all", "scoped"] : ["global", "all"];
}

function activateScope(selector: Selector) {
	selector.activeModels =
		selector.scope === "global"
			? selector.allModels.filter((item) => item.id.startsWith("global."))
			: selector.scope === "scoped"
				? selector.scopedModelItems
				: selector.allModels;
	selector.filteredModels = selector.activeModels;
	const currentIndex = selector.activeModels.findIndex(
		(item) => item.provider === selector.currentModel?.provider && item.id === selector.currentModel.id,
	);
	selector.selectedIndex =
		currentIndex >= 0 ? currentIndex : Math.min(selector.selectedIndex, Math.max(0, selector.activeModels.length - 1));
}

export function installGlobalModels(proto: any, theme: () => Theme): () => void {
	const names = ["loadModelsFromSnapshot", "getScopeText", "getScopeHintText", "setScope", "handleInput"] as const;
	for (const name of names) {
		if (typeof proto[name] !== "function") throw new Error(`Unsupported Pi model selector: missing ${name}`);
	}
	proto[INSTALLED]?.();
	const original = Object.fromEntries(names.map((name) => [name, proto[name]]));
	const initialized = new WeakSet<Selector>();
	const replacements = {
		loadModelsFromSnapshot(this: Selector) {
			if (!initialized.has(this)) {
				initialized.add(this);
				this.scope = "global";
			}
			original.loadModelsFromSnapshot.call(this);
			activateScope(this);
			if (!this.scopeText) {
				this.scopeText = new Text("", 0, 0);
				this.scopeHintText = new Text("", 0, 0);
				const inputIndex = this.children.indexOf(this.searchInput);
				this.children.splice(inputIndex, 0, this.scopeText, this.scopeHintText, new Spacer(1));
			}
			this.scopeText.setText(this.getScopeText());
			this.scopeHintText?.setText(this.getScopeHintText());
		},
		getScopeText(this: Selector) {
			const tabs = scopes(this).map((scope) =>
				theme().fg(scope === this.scope ? "accent" : "muted", scope === "global" ? "global." : scope),
			);
			return theme().fg("muted", "Scope: ") + tabs.join(theme().fg("muted", " | "));
		},
		getScopeHintText(this: Selector) {
			return keyHint("tui.input.tab", "scope") + theme().fg("muted", ` (${scopes(this).join("/")})`);
		},
		setScope(this: Selector, scope: Scope) {
			if (this.scope === scope) return;
			this.scope = scope;
			this.selectedIndex = 0;
			activateScope(this);
			this.filterModels(this.searchInput.getValue());
			this.scopeText?.setText(this.getScopeText());
			this.scopeHintText?.setText(this.getScopeHintText());
		},
		handleInput(this: Selector, data: string) {
			if (!getKeybindings().matches(data, "tui.input.tab")) return original.handleInput.call(this, data);
			const available = scopes(this);
			this.setScope(available[(available.indexOf(this.scope) + 1) % available.length]!);
			this.tui.requestRender();
		},
	};
	Object.assign(proto, replacements);
	const uninstall = () => {
		for (const name of names) {
			if (proto[name] === replacements[name]) proto[name] = original[name];
		}
		if (proto[INSTALLED] === uninstall) delete proto[INSTALLED];
	};
	proto[INSTALLED] = uninstall;
	return uninstall;
}

export default function (pi: ExtensionAPI) {
	let uninstall: (() => void) | undefined;
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		uninstall = installGlobalModels(ModelSelectorComponent.prototype, () => ctx.ui.theme);
	});
	pi.on("session_shutdown", () => uninstall?.());
}
