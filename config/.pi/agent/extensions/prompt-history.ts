/**
 * Persistent, cross-session prompt history with an atuin-style search overlay.
 *
 * - Every interactive prompt is appended to ~/.pi/agent/prompt-history.jsonl.
 * - Ctrl+R in any editor (or /history [query]) opens the search overlay.
 * - Up-arrow in the editor falls back to prompts from earlier sessions in the same directory.
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Editor, Input, type Focusable, type TUI, fuzzyFilter, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

interface Entry {
	ts: number;
	cwd: string;
	session?: string;
	text: string;
}

interface Row {
	entry: Entry;
	count: number;
	score: number;
	hits: number[];
}

type Filter = "global" | "directory" | "session";
type Mode = "fuzzy" | "grep" | "regex";
type Result = { action: "insert" | "send"; text: string } | undefined;

const FILTERS: Filter[] = ["global", "directory", "session"];
const MODES: Mode[] = ["fuzzy", "grep", "regex"];
const SEED_LIMIT = 500;
const ORIGINAL_INPUT = Symbol.for("prompt-history.originalHandleInput");
const ORIGINAL_NAV = Symbol.for("prompt-history.originalNavigateHistory");
const SEEDED = Symbol.for("prompt-history.seeded");

const historyFile = () => join(getAgentDir(), "prompt-history.jsonl");

let entries: Entry[] | undefined;
let current: { ctx: ExtensionContext; cwd: string; session?: string; pi: ExtensionAPI } | undefined;
let overlayOpen = false;

function parseLines(raw: string): Entry[] {
	const out: Entry[] = [];
	for (const line of raw.split("\n")) {
		if (!line) continue;
		try {
			const e = JSON.parse(line);
			if (typeof e.text === "string" && e.text.trim()) out.push(e);
		} catch {}
	}
	return out;
}

// One-time import of user prompts from existing session files.
function backfill(sessionsRoot: string): Entry[] {
	const out: Entry[] = [];
	const walk = (dir: string) => {
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of names) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else if (name.endsWith(".jsonl")) {
				let cwd = "";
				let session: string | undefined;
				for (const line of readFileSync(path, "utf8").split("\n")) {
					if (!line) continue;
					try {
						const e = JSON.parse(line);
						if (e.type === "session") {
							cwd = e.cwd ?? "";
							session = e.id;
						} else if (e.type === "message" && e.message?.role === "user") {
							const c = e.message.content;
							const text = typeof c === "string" ? c : (c ?? []).filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n");
							if (text.trim()) out.push({ ts: Date.parse(e.timestamp) || 0, cwd, session, text: text.trim() });
						}
					} catch {}
				}
			}
		}
	};
	walk(sessionsRoot);
	out.sort((a, b) => a.ts - b.ts);
	return out;
}

function load(ctx?: ExtensionContext): Entry[] {
	if (entries) return entries;
	const file = historyFile();
	if (existsSync(file)) {
		entries = parseLines(readFileSync(file, "utf8"));
	} else {
		const sessionDir = ctx?.sessionManager.getSessionDir();
		const root = sessionDir ? dirname(sessionDir) : join(getAgentDir(), "sessions");
		entries = backfill(root);
		writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : ""));
	}
	return entries;
}

function record(text: string) {
	const trimmed = text.trim();
	if (!trimmed || !current) return;
	const list = load(current.ctx);
	const e: Entry = { ts: Date.now(), cwd: current.cwd, session: current.session, text: trimmed };
	list.push(e);
	appendFileSync(historyFile(), JSON.stringify(e) + "\n");
}

function remove(text: string) {
	entries = load(current?.ctx).filter((e) => e.text !== text);
	writeFileSync(historyFile(), entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : ""));
}

function ago(ts: number): string {
	const s = Math.max(0, (Date.now() - ts) / 1000);
	if (s < 60) return `${Math.floor(s)}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m`;
	if (s < 86400) return `${Math.floor(s / 3600)}h`;
	if (s < 86400 * 30) return `${Math.floor(s / 86400)}d`;
	if (s < 86400 * 365) return `${Math.floor(s / (86400 * 30))}mo`;
	return `${Math.floor(s / (86400 * 365))}y`;
}

// Greedy in-order character positions, used only for highlighting fuzzy hits.
function fuzzyHits(query: string, text: string): number[] {
	const hits: number[] = [];
	const lower = text.toLowerCase();
	let from = 0;
	for (const token of query.toLowerCase().split(/\s+/).filter(Boolean)) {
		for (const ch of token) {
			const i = lower.indexOf(ch, from);
			if (i < 0) return hits;
			hits.push(i);
			from = i + 1;
		}
	}
	return hits;
}

function rangeHits(ranges: [number, number][]): number[] {
	const hits: number[] = [];
	for (const [s, e] of ranges) for (let i = s; i < e; i++) hits.push(i);
	return hits;
}

function search(all: Entry[], query: string, mode: Mode, filter: Filter): { rows: Row[]; error?: string } {
	const cwd = current?.cwd;
	const session = current?.session;
	const seen = new Map<string, Row>();
	// Newest first, deduplicated by text.
	for (let i = all.length - 1; i >= 0; i--) {
		const e = all[i]!;
		if (filter === "directory" && e.cwd !== cwd) continue;
		if (filter === "session" && e.session !== session) continue;
		const row = seen.get(e.text);
		if (row) row.count++;
		else seen.set(e.text, { entry: e, count: 1, score: 0, hits: [] });
	}
	const rows = [...seen.values()];
	const q = query.trim();
	if (!q) return { rows };

	if (mode === "fuzzy") {
		return {
			rows: fuzzyFilter(rows, q, (row) => row.entry.text).map((row, index) => ({
				...row,
				score: index,
				hits: fuzzyHits(q, row.entry.text),
			})),
		};
	}

	let res: RegExp[];
	try {
		res =
			mode === "regex"
				? [new RegExp(q, /[A-Z]/.test(q) ? "g" : "gi")]
				: q.split(/\s+/).map((t) => new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), /[A-Z]/.test(t) ? "g" : "gi"));
	} catch (err) {
		return { rows: [], error: (err as Error).message };
	}
	const out: Row[] = [];
	for (const r of rows) {
		const ranges: [number, number][] = [];
		let ok = true;
		for (const re of res) {
			re.lastIndex = 0;
			let found = false;
			for (const m of r.entry.text.matchAll(re)) {
				if (m[0].length === 0) continue;
				ranges.push([m.index!, m.index! + m[0].length]);
				found = true;
			}
			if (!found) {
				ok = false;
				break;
			}
		}
		if (ok) out.push({ ...r, hits: rangeHits(ranges) });
	}
	return { rows: out };
}

class HistorySearch implements Focusable {
	private input = new Input({ prompt: "❯ " });
	private filter: Filter;
	private mode: Mode = "fuzzy";
	private rows: Row[] = [];
	private error?: string;
	private selected = 0;
	private scroll = 0;
	private lastQuery = "";
	private _focused = false;

	constructor(
		private tui: TUI,
		private theme: Theme,
		private done: (r: Result) => void,
		initialQuery: string,
		private all: () => Entry[],
	) {
		this.filter = "global";
		this.input.setValue(initialQuery);
		this.refresh();
	}

	get focused() {
		return this._focused;
	}
	set focused(v: boolean) {
		this._focused = v;
		this.input.focused = v;
	}

	private refresh() {
		const r = search(this.all(), this.input.getValue(), this.mode, this.filter);
		this.rows = r.rows;
		this.error = r.error;
		this.selected = 0;
		this.scroll = 0;
		this.lastQuery = this.input.getValue();
	}

	private move(delta: number) {
		if (!this.rows.length) return;
		this.selected = Math.max(0, Math.min(this.rows.length - 1, this.selected + delta));
	}

	handleInput(data: string): void {
		const sel = this.rows[this.selected];
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || matchesKey(data, "ctrl+g")) return this.done(undefined);
		if (matchesKey(data, "alt+enter")) return this.done(sel ? { action: "send", text: sel.entry.text } : undefined);
		if (matchesKey(data, "enter") || matchesKey(data, "tab")) return this.done(sel ? { action: "insert", text: sel.entry.text } : undefined);
		// Results are drawn newest-at-bottom, so "up" walks to older/worse matches.
		if (matchesKey(data, "up") || matchesKey(data, "ctrl+p") || matchesKey(data, "ctrl+k")) this.move(1);
		else if (matchesKey(data, "down") || matchesKey(data, "ctrl+n") || matchesKey(data, "ctrl+j")) this.move(-1);
		else if (matchesKey(data, "pageUp")) this.move(this.listHeight());
		else if (matchesKey(data, "pageDown")) this.move(-this.listHeight());
		else if (matchesKey(data, "ctrl+r")) {
			this.filter = FILTERS[(FILTERS.indexOf(this.filter) + 1) % FILTERS.length]!;
			this.refresh();
		} else if (matchesKey(data, "ctrl+s")) {
			this.mode = MODES[(MODES.indexOf(this.mode) + 1) % MODES.length]!;
			this.refresh();
		} else if (matchesKey(data, "ctrl+x")) {
			if (sel) {
				remove(sel.entry.text);
				const keep = this.selected;
				this.refresh();
				this.selected = Math.min(keep, Math.max(0, this.rows.length - 1));
			}
		} else {
			this.input.handleInput(data);
			if (this.input.getValue() !== this.lastQuery) this.refresh();
		}
		this.tui.requestRender();
	}

	private listHeight(): number {
		// Overlay is capped at 70% of the terminal; reserve rows for chrome and preview.
		return Math.max(3, Math.floor(this.tui.terminal.rows * 0.7) - 9);
	}

	private highlight(text: string, hits: Set<number>, offset: number): string {
		const th = this.theme;
		let out = "";
		let run = "";
		let runHit = false;
		const flush = () => {
			if (run) out += runHit ? th.bold(th.fg("accent", run)) : run;
			run = "";
		};
		for (let i = 0; i < text.length; i++) {
			const h = hits.has(offset + i);
			if (h !== runHit) {
				flush();
				runHit = h;
			}
			run += text[i];
		}
		flush();
		return out;
	}

	render(width: number): string[] {
		const th = this.theme;
		const inner = Math.max(10, width - 2);
		const border = (s: string) => th.fg("borderAccent", s);
		const pad = (s: string) => s + " ".repeat(Math.max(0, inner - visibleWidth(s)));
		const row = (s: string) => border("│") + pad(truncateToWidth(s, inner, "…")) + border("│");
		const lines: string[] = [];

		const title = ` ${th.bold("Prompt history")} `;
		const tags = ` ${th.fg("warning", this.filter.toUpperCase())} ${th.fg("muted", "·")} ${th.fg("accent", this.mode)} `;
		const fill = Math.max(0, inner - visibleWidth(title) - visibleWidth(tags) - 1);
		lines.push(border("╭─") + title + border("─".repeat(fill)) + tags + border("╮"));

		const h = this.listHeight();
		if (this.selected < this.scroll) this.scroll = this.selected;
		if (this.selected >= this.scroll + h) this.scroll = this.selected - h + 1;
		const visible = this.rows.slice(this.scroll, this.scroll + h);
		const dirW = Math.min(16, Math.max(6, Math.floor(inner * 0.15)));

		// Atuin-style: best/newest match sits right above the prompt.
		for (let i = 0; i < h - visible.length; i++) lines.push(row(""));
		for (let i = visible.length - 1; i >= 0; i--) {
			const r = visible[i]!;
			const isSel = this.scroll + i === this.selected;
			const flat = r.entry.text.replace(/\r?\n/g, "⏎");
			const time = th.fg("dim", ago(r.entry.ts).padStart(4));
			const dir = th.fg("muted", truncateToWidth(basename(r.entry.cwd) || "~", dirW, "…").padEnd(dirW));
			const count = r.count > 1 ? th.fg("dim", ` ×${r.count}`) : "";
			const marker = isSel ? th.fg("accent", "▌") : " ";
			const textW = Math.max(5, inner - 4 - 1 - dirW - 2 - visibleWidth(count) - 2);
			const hits = new Set(r.hits);
			// Keep the first hit in view for long prompts.
			const first = r.hits.length ? Math.min(...r.hits) : 0;
			const start = first > textW - 10 ? Math.max(0, first - 10) : 0;
			const slice = flat.slice(start, start + textW * 2);
			let body = this.highlight(slice, hits, start);
			if (start > 0) body = th.fg("dim", "…") + body;
			body = truncateToWidth(body, textW, "…");
			let line = `${marker}${time} ${dir}  ${body}${count}`;
			if (isSel) line = th.bg("selectedBg", pad(truncateToWidth(line, inner, "…")));
			lines.push(row(line));
		}

		lines.push(border("├" + "─".repeat(inner) + "┤"));
		const sel = this.rows[this.selected];
		const status = this.error
			? th.fg("error", this.error)
			: th.fg("muted", `${this.rows.length ? this.selected + 1 : 0}/${this.rows.length}`);
		const statusW = visibleWidth(status);
		const inputLine = this.input.render(Math.max(5, inner - statusW - 2))[0] ?? "";
		lines.push(border("│") + pad(inputLine + " ".repeat(Math.max(0, inner - visibleWidth(inputLine) - statusW - 1)) + status) + border("│"));

		// Preview of the selected prompt, wrapped.
		lines.push(border("├" + "─".repeat(inner) + "┤"));
		const preview = sel ? wrapTextWithAnsi(th.fg("text", sel.entry.text), inner - 2).slice(0, 3) : [];
		if (sel && wrapTextWithAnsi(sel.entry.text, inner - 2).length > 3) preview[2] = truncateToWidth(preview[2]! + " …", inner - 2);
		for (let i = 0; i < 3; i++) lines.push(row(" " + (preview[i] ?? "")));
		const meta = sel ? th.fg("dim", ` ${sel.entry.cwd} · ${new Date(sel.entry.ts).toLocaleString()}`) : "";
		lines.push(row(meta));

		const help = " ↵ insert · alt+↵ send · ^R scope · ^S mode · ^X delete · esc ";
		const hw = Math.max(0, inner - visibleWidth(help));
		lines.push(border("╰" + "─".repeat(hw)) + th.fg("dim", truncateToWidth(help, inner)) + border("╯"));
		return lines.map((l) => truncateToWidth(l, width));
	}

	invalidate(): void {
		this.input.invalidate();
	}
}

async function open(initialQuery: string, apply: (text: string) => void) {
	if (!current || overlayOpen || current.ctx.mode !== "tui") return;
	const { ctx, pi } = current;
	load(ctx);
	overlayOpen = true;
	try {
		const result = await ctx.ui.custom<Result>(
			(tui, theme, _kb, done) => new HistorySearch(tui, theme, done, initialQuery, () => load(ctx)),
			{ overlay: true, overlayOptions: { anchor: "bottom-center", width: "100%", maxHeight: "70%", margin: { left: 1, right: 1, bottom: 1 } } },
		);
		if (!result) return;
		if (result.action === "insert") apply(result.text);
		else {
			apply("");
			record(result.text);
			pi.sendUserMessage(result.text, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
		}
	} finally {
		overlayOpen = false;
	}
}

export default function (pi: ExtensionAPI) {
	const proto = Editor.prototype as any;
	// Keep the real originals across /reload so patches do not stack.
	const originalInput = proto[ORIGINAL_INPUT] ?? proto.handleInput;
	const originalNav = proto[ORIGINAL_NAV] ?? proto.navigateHistory;
	proto[ORIGINAL_INPUT] = originalInput;
	proto[ORIGINAL_NAV] = originalNav;

	proto.handleInput = function (this: any, data: string) {
		if (current && matchesKey(data, "ctrl+r")) {
			const initial = this.getText().includes("\n") ? "" : this.getText();
			void open(initial, (text) => {
				this.setText(text);
				this.tui?.requestRender?.();
			});
			return;
		}
		return originalInput.call(this, data);
	};

	// Lazily extend the editor's in-memory history with older prompts from this directory.
	proto.navigateHistory = function (this: any, direction: number) {
		if (current && !this[SEEDED]) {
			this[SEEDED] = true;
			try {
				const have = new Set<string>(this.history);
				const all = load(current.ctx);
				for (let i = all.length - 1; i >= 0 && this.history.length < SEED_LIMIT; i--) {
					const e = all[i]!;
					if (e.cwd !== current.cwd || have.has(e.text)) continue;
					have.add(e.text);
					this.history.push(e.text);
				}
			} catch {}
		}
		return originalNav.call(this, direction);
	};

	pi.on("session_start", (_event, ctx) => {
		current = { ctx, pi, cwd: ctx.cwd, session: ctx.sessionManager.getSessionId() };
	});

	pi.on("session_shutdown", () => {
		current = undefined;
	});

	pi.on("input", (event, ctx) => {
		if (event.source === "interactive" && ctx.mode === "tui") {
			try {
				record(event.text);
			} catch {}
		}
		return { action: "continue" };
	});

	pi.registerCommand("history", {
		description: "Search prompt history (also Ctrl+R in the editor)",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("Prompt history search needs the interactive UI", "warning");
				return;
			}
			await open(args.trim(), (text) => ctx.ui.setEditorText(text));
		},
	});
}
