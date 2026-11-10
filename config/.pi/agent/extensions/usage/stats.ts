import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

export interface Timeframe {
	label: string;
	start: number;
	end: number;
}

export interface UsageReport {
	timeframe: Timeframe;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
	cost: number;
	unpricedRecords: number;
	records: number;
	sessions: number;
	skippedLines: number;
	unreadablePaths: number;
}

interface LiveSession {
	id: string;
	entries: readonly unknown[];
}

type ObjectValue = Record<string, unknown>;

const UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
export const HELP =
	"Usage: /usage [duration]\nExamples: /usage 30m, /usage 24h, /usage 7d, /usage 2w\nDefault: 24h. Positive decimals are accepted, e.g. 1.5h.";

export function parseTimeframe(args: string, now = Date.now()): Timeframe {
	const label = args.trim().toLowerCase() || "24h";
	const match = /^(\d+(?:\.\d+)?)([mhdw])$/.exec(label);
	const duration = match ? Number(match[1]) * UNITS[match[2]]! : NaN;
	const start = now - duration;
	if (!Number.isFinite(duration) || duration < 1 || !Number.isFinite(new Date(start).getTime())) {
		throw new Error(HELP);
	}
	return { label, start, end: now };
}

function object(value: unknown): ObjectValue | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as ObjectValue) : undefined;
}

function tokens(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function recordedCost(value: unknown): number | undefined {
	const cost = object(value);
	if (!cost) return;
	const valid = (amount: unknown): amount is number =>
		typeof amount === "number" && Number.isFinite(amount) && amount >= 0;
	if (valid(cost.total)) return cost.total;
	const components = [cost.input, cost.output, cost.cacheRead, cost.cacheWrite];
	if (components.every(valid)) {
		const total = components.reduce((sum, amount) => sum + amount, 0);
		if (valid(total)) return total;
	}
}

function usageRecord(value: unknown) {
	const entry = object(value);
	if (!entry) return;
	const message = object(entry.message);
	let usage: ObjectValue | undefined;
	if (entry.type === "message") {
		if (message?.role !== "assistant" && message?.role !== "toolResult") return;
		if (message.stopReason === "pending") return;
		if (message.role === "toolResult" && message.toolName === "subagent") return;
		usage = object(message.usage);
	} else if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") {
		usage = object(entry.usage);
	}
	if (!usage) return;
	const timestamp = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
	const time = Number.isFinite(timestamp) ? timestamp : message?.timestamp;
	if (typeof time !== "number" || !Number.isFinite(time)) return;
	const input = tokens(usage.input);
	const output = tokens(usage.output);
	const cacheRead = tokens(usage.cacheRead);
	const cacheWrite = tokens(usage.cacheWrite);
	const total = input + output + cacheRead + cacheWrite;
	const cost = recordedCost(usage.cost);
	if (total === 0 && !cost) return;
	const identity = [
		entry.type,
		entry.id,
		time,
		message?.role,
		message?.timestamp,
		message?.provider ?? entry.provider,
		message?.model ?? entry.model,
		message?.toolCallId,
		entry.kind,
		input,
		output,
		cacheRead,
		cacheWrite,
		entry.id ? undefined : message,
	];
	const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
	return { key, time, input, output, cacheRead, cacheWrite, total, cost };
}

export async function collectUsage(
	roots: readonly string[],
	timeframe: Timeframe,
	live?: LiveSession,
): Promise<UsageReport> {
	const report: UsageReport = {
		timeframe,
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		total: 0,
		cost: 0,
		unpricedRecords: 0,
		records: 0,
		sessions: 0,
		skippedLines: 0,
		unreadablePaths: 0,
	};
	const seen = new Set<string>();
	const sessions = new Set<string>();
	const visited = new Set<string>();
	const add = (entry: unknown, session: string) => {
		const record = usageRecord(entry);
		if (!record || record.time < timeframe.start || record.time > timeframe.end || seen.has(record.key)) return;
		seen.add(record.key);
		sessions.add(session);
		for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) report[key] += record[key];
		if (record.cost === undefined) report.unpricedRecords++;
		else report.cost += record.cost;
		report.records++;
	};

	const scanFile = async (path: string, size: number) => {
		if (size === 0) return;
		const stream = createReadStream(path, { encoding: "utf8", end: size - 1 });
		const lines = createInterface({ input: stream, crlfDelay: Infinity });
		let session: string | undefined;
		try {
			for await (const line of lines) {
				if (!line.trim()) continue;
				let entry: ObjectValue | undefined;
				try {
					entry = object(JSON.parse(line));
				} catch {
					if (!session) return;
					report.skippedLines++;
					continue;
				}
				if (!session) {
					if (entry?.type !== "session") return;
					session = typeof entry.id === "string" ? entry.id : path;
				} else {
					add(entry, session);
				}
			}
		} finally {
			lines.close();
			stream.destroy();
		}
	};

	const walk = async (path: string, optional = false): Promise<void> => {
		try {
			const canonical = await realpath(path);
			if (visited.has(canonical)) return;
			visited.add(canonical);
			const info = await stat(canonical);
			if (info.isDirectory()) {
				for (const child of await readdir(canonical, { withFileTypes: true })) {
					if (child.isDirectory() || (child.isFile() && child.name.endsWith(".jsonl"))) {
						await walk(join(canonical, child.name));
					}
				}
			} else if (info.isFile() && canonical.endsWith(".jsonl")) {
				await scanFile(canonical, info.size);
			}
		} catch (error) {
			if (!optional || (error as NodeJS.ErrnoException).code !== "ENOENT") report.unreadablePaths++;
		}
	};

	for (const root of roots) await walk(root, true);
	if (live) for (const entry of live.entries) add(entry, live.id);
	report.sessions = sessions.size;
	return report;
}

export function formatReport(report: UsageReport): string {
	const number = (value: number) => value.toLocaleString("en-US");
	const { timeframe } = report;
	const dollars =
		report.cost > 0 && report.cost < 0.01
			? "<$0.01"
			: report.cost.toLocaleString("en-US", { style: "currency", currency: "USD" });
	const spend = report.unpricedRecords
		? report.unpricedRecords === report.records
			? "unavailable"
			: `${dollars} (partial)`
		: dollars;
	const lines = [
		`Token usage — last ${timeframe.label}`,
		`${new Date(timeframe.start).toLocaleString()} → ${new Date(timeframe.end).toLocaleString()}`,
		`All local Pi sessions · ${number(report.sessions)} contributing sessions · ${number(report.records)} usage records`,
		"",
		`Input (uncached):          ${number(report.input)}`,
		`Output (incl. reasoning):  ${number(report.output)}`,
		`Cache read:                ${number(report.cacheRead)}`,
		`Cache write:               ${number(report.cacheWrite)}`,
		`Total (incl. cache):       ${number(report.total)}`,
		`Spend (USD):              ${spend}`,
		"",
		"Saved subagent sessions included; copied history and subagent tool roll-ups excluded.",
		"Spend uses Pi-recorded cost estimates, not an invoice.",
		"Local records only, not account-wide billing. In-flight responses are not included.",
	];
	if (report.records === 0) lines.push("No recorded token usage in this timeframe.");
	if (report.unpricedRecords) {
		lines.push(
			`${number(report.unpricedRecords)} usage record${report.unpricedRecords === 1 ? " has" : "s have"} no valid recorded cost; spend excludes them.`,
		);
	}
	if (report.skippedLines || report.unreadablePaths) {
		lines.push(
			`Partial results: ${report.skippedLines} malformed lines and ${report.unreadablePaths} unreadable paths skipped.`,
		);
	}
	return lines.join("\n");
}
