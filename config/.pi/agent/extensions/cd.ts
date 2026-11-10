/**
 * Switch pi's working directory, zoxide-style.
 *
 * Pi binds cwd to the session, so switching starts a new session in the target directory
 * (or, with --carry, forks the current conversation into it).
 *
 *   /cd <path>            existing path (absolute, ~, or relative to the current cwd)
 *   /cd <keywords...>     best zoxide match (same rules as `z`)
 *   /cd -                 previous directory
 *   /cd -i [keywords]     interactive picker (also: /cd with no args)
 *   -c, --carry           keep the current conversation (fork into the new cwd)
 *   -a, --all             include directories that no longer exist (zoxide --all)
 *   -b, --base-dir <dir>  only match below <dir> (zoxide --base-dir)
 *
 * Every session start is recorded with `zoxide add`, like the shell hook.
 */

import { execFile, execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { type Focusable, Input, type TUI, fuzzyFilter, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

interface Opts {
	carry: boolean;
	interactive: boolean;
	all: boolean;
	baseDir?: string;
	keywords: string[];
}

interface Row {
	path: string;
	score: number;
}

type Mode = "zoxide" | "fuzzy";
type Result = { path: string; carry: boolean } | undefined;

// Survives the extension reload that comes with every session switch.
const STATE = Symbol.for("pi-cd.state");
const state: { previous?: string; created: Set<string> } = ((globalThis as any)[STATE] ??= { created: new Set<string>() });

let hasZoxide: boolean | undefined;
function zoxideAvailable(): boolean {
	if (hasZoxide === undefined) {
		try {
			execFileSync("zoxide", ["--version"], { stdio: "ignore" });
			hasZoxide = true;
		} catch {
			hasZoxide = false;
		}
	}
	return hasZoxide;
}

function zoxideList(keywords: string[], opts: { all?: boolean; baseDir?: string; exclude?: string } = {}): Row[] {
	if (!zoxideAvailable()) return [];
	const args = ["query", "--list", "--score"];
	if (opts.all) args.push("--all");
	if (opts.baseDir) args.push("--base-dir", opts.baseDir);
	if (opts.exclude) args.push("--exclude", opts.exclude);
	args.push("--", ...keywords);
	try {
		const out = execFileSync("zoxide", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		const rows: Row[] = [];
		for (const line of out.split("\n")) {
			const m = /^\s*([\d.]+)\s+(.+)$/.exec(line);
			if (m) rows.push({ score: Number(m[1]), path: m[2]! });
		}
		return rows;
	} catch {
		// zoxide exits non-zero when nothing matches.
		return [];
	}
}

function zoxideAdd(path: string) {
	if (zoxideAvailable()) execFile("zoxide", ["add", "--", path], () => {});
}

function zoxideRemove(path: string) {
	if (zoxideAvailable()) {
		try {
			execFileSync("zoxide", ["remove", "--", path], { stdio: "ignore" });
		} catch {}
	}
}

function expand(p: string, cwd: string): string {
	if (p === "~") return homedir();
	if (p.startsWith("~/")) return join(homedir(), p.slice(2));
	return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

function isDir(p: string): boolean {
	try {
		return statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function tildify(p: string): string {
	const home = homedir();
	return p === home ? "~" : p.startsWith(home + sep) ? "~" + p.slice(home.length) : p;
}

function parseArgs(args: string, cwd: string): Opts | string {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	const opts: Opts = { carry: false, interactive: false, all: false, keywords: [] };
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i]!;
		if (t === "--") {
			opts.keywords.push(...tokens.slice(i + 1));
			break;
		}
		if (t === "-c" || t === "--carry") opts.carry = true;
		else if (t === "-i" || t === "--interactive") opts.interactive = true;
		else if (t === "-a" || t === "--all") opts.all = true;
		else if (t === "-b" || t === "--base-dir") {
			const v = tokens[++i];
			if (!v) return `${t} needs a directory`;
			opts.baseDir = expand(v, cwd);
		} else if (/^-[a-z]{2,}$/.test(t) && [...t.slice(1)].every((c) => "cia".includes(c))) {
			for (const c of t.slice(1)) {
				if (c === "c") opts.carry = true;
				else if (c === "i") opts.interactive = true;
				else opts.all = true;
			}
		} else if (t.startsWith("-") && t !== "-") return `Unknown option ${t}`;
		else opts.keywords.push(t);
	}
	return opts;
}

// Mirrors `z`: an existing path wins, otherwise the keywords go to zoxide.
function resolveTarget(opts: Opts, cwd: string): string | undefined {
	const kw = opts.keywords;
	if (kw.length === 1 && kw[0] === "-") return state.previous;
	if (kw.length === 1) {
		const p = expand(kw[0]!, cwd);
		if (isDir(p)) return p;
	}
	return zoxideList(kw, { all: opts.all, baseDir: opts.baseDir, exclude: cwd })[0]?.path;
}

function freshSession(target: string, sessionDir: string | undefined): string {
	const sm = SessionManager.create(target, sessionDir);
	const file = sm.getSessionFile()!;
	// switchSession reads cwd from the header, so the file must exist before switching.
	writeFileSync(file, JSON.stringify(sm.getHeader()) + "\n", { flag: "wx" });
	state.created.add(file);
	return file;
}

async function switchTo(target: string, carry: boolean, ctx: ExtensionCommandContext) {
	if (!isDir(target)) {
		ctx.ui.notify(`Not a directory: ${target}`, "error");
		return;
	}
	if (target === ctx.cwd) {
		ctx.ui.notify(`Already in ${tildify(target)}`, "info");
		return;
	}
	if (!ctx.isIdle()) {
		ctx.ui.notify("Wait for the agent to finish before switching directories", "warning");
		return;
	}
	const sm = ctx.sessionManager;
	const current = sm.getSessionFile();
	// Keep a custom session dir (--session-dir / settings); otherwise use the target's default.
	const sessionDir = sm.getSessionDir() === SessionManager.create(ctx.cwd).getSessionDir() ? undefined : sm.getSessionDir();

	let file: string;
	let carried = false;
	const hasConversation = sm.getEntries().some((e) => e.type === "message");
	if (carry && hasConversation && current && existsSync(current)) {
		file = SessionManager.forkFrom(current, target, sessionDir).getSessionFile()!;
		carried = true;
	} else {
		file = freshSession(target, sessionDir);
	}

	const from = ctx.cwd;
	const result = await ctx.switchSession(file, {
		withSession: async (next) => {
			const note = carry && !carried ? " (nothing to carry over yet)" : carried ? " · conversation carried over" : "";
			next.ui.notify(`cwd → ${tildify(next.cwd)}${note}`, "info");
		},
	});
	if (result.cancelled) {
		if (state.created.delete(file)) cleanup(file);
		return;
	}
	state.previous = from;
	zoxideAdd(target);
}

// Drop session files we created that never got a conversation.
function cleanup(file: string | undefined) {
	if (!file) return;
	try {
		const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
		if (!lines.some((l) => JSON.parse(l).type === "message")) unlinkSync(file);
	} catch {}
}

class DirPicker implements Focusable {
	private input = new Input({ prompt: "❯ " });
	private mode: Mode;
	private rows: Row[] = [];
	private selected = 0;
	private scroll = 0;
	private lastQuery = "";
	private _focused = false;

	constructor(
		private tui: TUI,
		private theme: Theme,
		private done: (r: Result) => void,
		initial: string,
		private opts: Opts,
		private cwd: string,
	) {
		this.mode = zoxideAvailable() ? "zoxide" : "fuzzy";
		this.input.setValue(initial);
		this.refresh();
	}

	get focused() {
		return this._focused;
	}
	set focused(v: boolean) {
		this._focused = v;
		this.input.focused = v;
	}

	private candidates(keywords: string[]): Row[] {
		const rows = zoxideList(keywords, { all: this.opts.all, baseDir: this.opts.baseDir, exclude: this.cwd });
		if (rows.length || keywords.length) return rows;
		// No zoxide data: offer subdirectories of the cwd and its parent.
		const out: Row[] = [];
		for (const base of [this.cwd, dirname(this.cwd)]) {
			try {
				for (const e of readdirSync(base, { withFileTypes: true })) {
					const p = join(base, e.name);
					if (e.isDirectory() && !e.name.startsWith(".") && p !== this.cwd) out.push({ path: p, score: 0 });
				}
			} catch {}
		}
		return out;
	}

	private refresh() {
		const q = this.input.getValue().trim();
		const tokens = q.split(/\s+/).filter(Boolean);
		if (this.mode === "zoxide") {
			this.rows = this.candidates(tokens);
		} else {
			this.rows = fuzzyFilter(this.candidates([]), q, (row) => tildify(row.path));
		}
		this.selected = 0;
		this.scroll = 0;
		this.lastQuery = this.input.getValue();
	}

	private listHeight(): number {
		return Math.max(3, Math.floor(this.tui.terminal.rows * 0.6) - 5);
	}

	private move(delta: number) {
		if (this.rows.length) this.selected = Math.max(0, Math.min(this.rows.length - 1, this.selected + delta));
	}

	handleInput(data: string): void {
		const sel = this.rows[this.selected];
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return this.done(undefined);
		if (matchesKey(data, "alt+enter")) return this.done(sel ? { path: sel.path, carry: !this.opts.carry } : undefined);
		if (matchesKey(data, "enter")) return this.done(sel ? { path: sel.path, carry: this.opts.carry } : undefined);
		if (matchesKey(data, "tab")) {
			// Complete the input to the selected path, like shell tab completion.
			if (sel) this.input.setValue(tildify(sel.path) + "/");
			this.mode = "fuzzy";
			this.refresh();
		} else if (matchesKey(data, "up") || matchesKey(data, "ctrl+p") || matchesKey(data, "ctrl+k")) this.move(-1);
		else if (matchesKey(data, "down") || matchesKey(data, "ctrl+n") || matchesKey(data, "ctrl+j")) this.move(1);
		else if (matchesKey(data, "pageUp")) this.move(-this.listHeight());
		else if (matchesKey(data, "pageDown")) this.move(this.listHeight());
		else if (matchesKey(data, "ctrl+s")) {
			if (zoxideAvailable()) this.mode = this.mode === "zoxide" ? "fuzzy" : "zoxide";
			this.refresh();
		} else if (matchesKey(data, "ctrl+a")) {
			this.opts.all = !this.opts.all;
			this.refresh();
		} else if (matchesKey(data, "ctrl+x")) {
			if (sel) {
				zoxideRemove(sel.path);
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

	render(width: number): string[] {
		const th = this.theme;
		const inner = Math.max(10, width - 2);
		const border = (s: string) => th.fg("borderAccent", s);
		const pad = (s: string) => s + " ".repeat(Math.max(0, inner - visibleWidth(s)));
		const row = (s: string) => border("│") + pad(truncateToWidth(s, inner, "…")) + border("│");
		const lines: string[] = [];

		const title = ` ${th.bold("Change directory")} ${th.fg("dim", tildify(this.cwd))} `;
		const flags = [this.opts.carry ? "CARRY" : "", this.opts.all ? "ALL" : "", this.opts.baseDir ? `in ${tildify(this.opts.baseDir)}` : ""].filter(Boolean);
		const tags = ` ${flags.map((f) => th.fg("warning", f) + " · ").join("")}${th.fg("accent", this.mode)} `;
		const fill = Math.max(0, inner - visibleWidth(title) - visibleWidth(tags) - 1);
		lines.push(border("╭─") + truncateToWidth(title, inner - visibleWidth(tags) - 1) + border("─".repeat(fill)) + tags + border("╮"));

		const status = th.fg("muted", `${this.rows.length ? this.selected + 1 : 0}/${this.rows.length}`);
		const statusW = visibleWidth(status);
		const inputLine = this.input.render(Math.max(5, inner - statusW - 2))[0] ?? "";
		lines.push(border("│") + pad(inputLine + " ".repeat(Math.max(0, inner - visibleWidth(inputLine) - statusW - 1)) + status) + border("│"));
		lines.push(border("├" + "─".repeat(inner) + "┤"));

		const h = this.listHeight();
		if (this.selected < this.scroll) this.scroll = this.selected;
		if (this.selected >= this.scroll + h) this.scroll = this.selected - h + 1;
		const visible = this.rows.slice(this.scroll, this.scroll + h);
		for (let i = 0; i < h; i++) {
			const r = visible[i];
			if (!r) {
				lines.push(row(""));
				continue;
			}
			const isSel = this.scroll + i === this.selected;
			const marker = isSel ? th.fg("accent", "▌") : " ";
			const score = th.fg("dim", (r.score ? r.score.toFixed(1) : "").padStart(6));
			const missing = existsSync(r.path) ? "" : th.fg("error", " (missing)");
			const shown = tildify(r.path);
			const name = basename(shown);
			const parent = shown.slice(0, shown.length - name.length);
			let line = `${marker}${score}  ${th.fg("muted", parent)}${th.bold(name)}${missing}`;
			if (isSel) line = th.bg("selectedBg", pad(truncateToWidth(line, inner, "…")));
			lines.push(row(line));
		}

		const help = ` ↵ cd · alt+↵ ${this.opts.carry ? "fresh" : "carry"} · tab complete · ^S mode · ^A all · ^X forget · esc `;
		const hw = Math.max(0, inner - visibleWidth(help));
		lines.push(border("╰" + "─".repeat(hw)) + th.fg("dim", truncateToWidth(help, inner)) + border("╯"));
		return lines.map((l) => truncateToWidth(l, width));
	}

	invalidate(): void {
		this.input.invalidate();
	}
}

async function pick(opts: Opts, ctx: ExtensionCommandContext): Promise<Result> {
	if (ctx.mode === "tui") {
		return ctx.ui.custom<Result>(
			(tui, theme, _kb, done) => new DirPicker(tui, theme, done, opts.keywords.join(" "), opts, ctx.cwd),
			{ overlay: true, overlayOptions: { anchor: "center", width: "80%", maxHeight: "60%" } },
		);
	}
	if (!ctx.hasUI) return undefined;
	const rows = zoxideList(opts.keywords, { all: opts.all, baseDir: opts.baseDir, exclude: ctx.cwd }).slice(0, 30);
	if (!rows.length) return undefined;
	const choice = await ctx.ui.select("Change directory", rows.map((r) => tildify(r.path)));
	return choice ? { path: expand(choice, ctx.cwd), carry: opts.carry } : undefined;
}

function completions(prefix: string, cwd: string) {
	const tokens = prefix.split(/\s+/);
	const last = tokens[tokens.length - 1] ?? "";
	const head = tokens.slice(0, -1).join(" ");
	const withHead = (v: string) => (head ? `${head} ${v}` : v);
	if (last.startsWith("-")) return null;

	// Path-like: complete subdirectories.
	if (/^[~/.]/.test(last)) {
		const full = expand(last, cwd);
		const base = last.endsWith("/") ? full : dirname(full);
		const stem = last.endsWith("/") ? "" : basename(full);
		const shownBase = last.endsWith("/") ? last : last.slice(0, last.length - basename(last).length);
		try {
			return readdirSync(base, { withFileTypes: true })
				.filter((e) => e.isDirectory() && e.name.startsWith(stem) && (stem.startsWith(".") || !e.name.startsWith(".")))
				.slice(0, 50)
				.map((e) => ({ value: withHead(shownBase + e.name + "/"), label: e.name + "/" }));
		} catch {
			return null;
		}
	}

	const keywords = tokens.filter((t) => t && !t.startsWith("-"));
	if (!keywords.length) return null;
	return zoxideList(keywords, { exclude: cwd })
		.slice(0, 20)
		.map((r) => ({ value: withHead(tildify(r.path)), label: tildify(r.path), description: r.score.toFixed(1) }));
}

export default function (pi: ExtensionAPI) {
	let cwd = process.cwd();

	pi.on("session_start", (_event, ctx) => {
		cwd = ctx.cwd;
		zoxideAdd(ctx.cwd);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const file = ctx.sessionManager.getSessionFile();
		if (file && state.created.delete(file)) cleanup(file);
	});

	pi.registerCommand("cd", {
		description: "Change working directory (zoxide keywords, path, or - ; -i picker, -c carry conversation)",
		getArgumentCompletions: (prefix) => completions(prefix, cwd),
		handler: async (args, ctx) => {
			const opts = parseArgs(args, ctx.cwd);
			if (typeof opts === "string") {
				ctx.ui.notify(opts, "error");
				return;
			}
			if (opts.interactive || !opts.keywords.length) {
				const r = await pick(opts, ctx);
				if (r) await switchTo(r.path, r.carry, ctx);
				return;
			}
			const target = resolveTarget(opts, ctx.cwd);
			if (!target) {
				const what = opts.keywords.join(" ");
				if (opts.keywords.length === 1 && /^[~/.]/.test(what)) {
					ctx.ui.notify(`Not a directory: ${what}`, "error");
					return;
				}
				ctx.ui.notify(what === "-" ? "No previous directory" : `No match for "${what}"${zoxideAvailable() ? "" : " (zoxide not installed)"}`, "warning");
				return;
			}
			await switchTo(target, opts.carry, ctx);
		},
	});
}
