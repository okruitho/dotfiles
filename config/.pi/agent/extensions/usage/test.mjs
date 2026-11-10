import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { collectUsage, formatReport, parseTimeframe } from "./stats.ts";

const now = Date.parse("2026-10-27T12:00:00Z");
const range = parseTimeframe("24h", now);
const usage = (input = 100, output = 20, cacheRead = 300, cacheWrite = 40) => ({
	input,
	output,
	cacheRead,
	cacheWrite,
	totalTokens: input + output + cacheRead + cacheWrite,
	reasoning: 10,
	cacheWrite1h: 20,
	cost: { input: 0.5, output: 0.25, cacheRead: 0.125, cacheWrite: 0.375, total: 1.25 },
});
const header = (id) => ({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00Z", cwd: "/test" });
const assistant = (id, time = now - 1000, extra = {}) => ({
	type: "message",
	id,
	parentId: null,
	timestamp: new Date(time).toISOString(),
	message: {
		role: "assistant",
		provider: "test",
		model: "test-model",
		content: [],
		timestamp: time,
		stopReason: "stop",
		usage: usage(),
		...extra,
	},
});
async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "pi-usage-test-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}
async function save(root, name, entries) {
	const file = join(root, name);
	await mkdir(join(file, ".."), { recursive: true });
	await writeFile(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
	return file;
}

for (const [input, expected] of [
	["", 24 * 3600_000],
	["30m", 1800_000],
	[" 1.5H ", 5400_000],
	["7d", 7 * 86400_000],
	["2w", 14 * 86400_000],
]) {
	test(`parses duration ${JSON.stringify(input)}`, () => {
		const timeframe = parseTimeframe(input, now);
		assert.equal(timeframe.end, now);
		assert.equal(timeframe.start, now - expected);
	});
}
for (const input of [
	"0h",
	"-1h",
	"today",
	"24",
	"1mo",
	"1h 30m",
	"1e3h",
	"Infinityh",
	"1.2.3h",
	"0.000000001m",
	"9".repeat(400) + "d",
]) {
	test(`rejects invalid duration ${input.slice(0, 30)}`, () =>
		assert.throws(() => parseTimeframe(input, now), /Usage: \/usage/));
}

test("filters by usage time, not session creation; includes both bounds and all branches", async (t) => {
	const root = await fixture(t);
	await save(root, "old/session.jsonl", [
		header("old"),
		assistant("before", range.start - 1),
		assistant("start", range.start),
		assistant("abandoned", now - 10),
		assistant("end", now),
		assistant("future", now + 1),
	]);
	const report = await collectUsage([root], range);
	assert.equal(report.records, 3);
	assert.equal(report.total, 3 * 460);
	assert.equal(report.cost, 3 * 1.25);
	assert.equal(report.sessions, 1);
});

test("counts all usage categories without counting reasoning or 1h writes twice", async (t) => {
	const root = await fixture(t);
	await save(root, "session.jsonl", [
		header("categories"),
		assistant("assistant"),
		assistant("tool", now - 900, { role: "toolResult", toolName: "classify", usage: usage() }),
		...["compaction", "branch_summary", "usage"].map((type) => ({
			type,
			id: type,
			timestamp: new Date(now - 100).toISOString(),
			usage: usage(),
			kind: "new-usage-kind",
		})),
		assistant("user", now - 500, { role: "user" }),
		assistant("pending", now - 500, { stopReason: "pending" }),
	]);
	const report = await collectUsage([root], range);
	assert.equal(report.records, 5);
	assert.equal(report.input, 500);
	assert.equal(report.output, 100);
	assert.equal(report.cacheRead, 1500);
	assert.equal(report.cacheWrite, 200);
	assert.equal(report.total, 2300);
	assert.equal(report.cost, 6.25);
	assert.equal(report.unpricedRecords, 0);
});

test("deduplicates forks, overlapping roots, file copies, and live entries", async (t) => {
	const root = await fixture(t);
	const shared = assistant("shared");
	const file = await save(root, "parent/session.jsonl", [header("parent"), shared]);
	await save(root, "fork/session.jsonl", [
		{ ...header("fork"), parentSession: file },
		{ ...shared, parentId: "rewritten" },
		assistant("new"),
	]);
	await save(root, "copy.jsonl", [header("parent"), shared]);
	const report = await collectUsage([root, join(root, "parent"), file], range, {
		id: "fork",
		entries: [shared, assistant("new"), assistant("live")],
	});
	assert.equal(report.records, 3);
	assert.equal(report.total, 1380);
	assert.equal(report.cost, 3.75);
});

test("entry-ID collisions at different timestamps are separate usage", async (t) => {
	const root = await fixture(t);
	await save(root, "a.jsonl", [header("a"), assistant("same-id", now - 1)]);
	await save(root, "b.jsonl", [header("b"), assistant("same-id", now - 2)]);
	assert.equal((await collectUsage([root], range)).records, 2);
});

test("nested subagent sessions are counted instead of their parent tool roll-up", async (t) => {
	const root = await fixture(t);
	await save(root, "parent.jsonl", [
		header("parent"),
		assistant("parent"),
		assistant("rollup", now - 2, { role: "toolResult", toolName: "subagent", usage: usage(9000) }),
	]);
	await save(root, "parent/run-id/run-0/session.jsonl", [header("child"), assistant("child")]);
	const report = await collectUsage([root], range);
	assert.equal(report.records, 2);
	assert.equal(report.total, 920);
	assert.equal(report.cost, 2.5);
	assert.equal(report.sessions, 2);
});

test("reads partial logs, ignores non-session artifacts, and avoids symlink cycles", async (t) => {
	const root = await fixture(t);
	const file = await save(root, "session.jsonl", [header("partial"), assistant("one")]);
	await writeFile(file, "{broken}\n" + JSON.stringify(assistant("two")) + '\n{"partial":', { flag: "a" });
	await save(root, "events.jsonl", [assistant("not-a-session")]);
	await symlink(root, join(root, "cycle"));
	const report = await collectUsage([root, join(root, "missing")], range);
	assert.equal(report.records, 2);
	assert.equal(report.skippedLines, 2);
	assert.equal(report.unreadablePaths, 0);
	assert.match(formatReport(report), /Partial results: 2 malformed lines/);
});

test("handles empty histories and in-memory-only sessions", async (t) => {
	const root = await fixture(t);
	const empty = await collectUsage([root], range);
	assert.equal(empty.total, 0);
	assert.match(formatReport(empty), /No recorded token usage/);
	const live = await collectUsage([], range, { id: "memory", entries: [assistant("live")] });
	assert.equal(live.total, 460);
	assert.equal(live.sessions, 1);
});

test("uses message timestamps for legacy entries and ignores malformed token fields", async () => {
	const legacy = assistant(undefined);
	delete legacy.timestamp;
	const entries = [
		null,
		{},
		legacy,
		{ ...legacy },
		assistant("bad", now - 100, { usage: { input: -1, output: "20", cacheRead: NaN } }),
		assistant("failed", now - 100, { stopReason: "error", usage: { output: 10 } }),
	];
	const report = await collectUsage([], range, { id: "legacy", entries });
	assert.equal(report.records, 2);
	assert.equal(report.total, 470);
});

test("formats exact totals with unambiguous cache and reasoning labels", async () => {
	const report = await collectUsage([], range, {
		id: "format",
		entries: [assistant("large", now, { usage: usage(1000, 2000, 3000, 4000) })],
	});
	const text = formatReport(report);
	assert.match(text, /last 24h/);
	assert.match(text, /Input \(uncached\):\s+1,000/);
	assert.match(text, /Output \(incl\. reasoning\):\s+2,000/);
	assert.match(text, /Total \(incl\. cache\):\s+10,000/);
	assert.match(text, /not account-wide billing/);
});

test("uses recorded costs as-is, including repriced Ultrafast totals", async () => {
	const report = await collectUsage([], range, {
		id: "repriced",
		entries: [assistant("repriced", now, { usage: { ...usage(), cost: { ...usage().cost, total: 7.5 } } })],
	});
	assert.equal(report.cost, 7.5);
	assert.match(formatReport(report), /Spend \(USD\):\s+\$7\.50/);
});

test("falls back to complete cost components when the total is missing", async () => {
	const { total, ...components } = usage().cost;
	const report = await collectUsage([], range, {
		id: "components",
		entries: [assistant("components", now, { usage: { ...usage(), cost: components } })],
	});
	assert.equal(report.cost, total);
	assert.equal(report.unpricedRecords, 0);
});

test("counts cost-only records without adding tokens and displays sub-cent spend", async () => {
	const record = assistant("cost-only", now, { usage: { ...usage(0, 0, 0, 0), cost: { total: 0.001 } } });
	const report = await collectUsage([], range, { id: "cost-only", entries: [record, record] });
	assert.equal(report.records, 1);
	assert.equal(report.total, 0);
	assert.equal(report.cost, 0.001);
	assert.match(formatReport(report), /Spend \(USD\):\s+<\$0\.01/);
});

test("marks absent and invalid costs as unknown, rather than free", async () => {
	const costs = [undefined, null, { total: -1 }, { total: Infinity }, { total: "2" }, { input: 1 }];
	const entries = costs.map((cost, i) => assistant(`missing-${i}`, now, { usage: { ...usage(), cost } }));
	const report = await collectUsage([], range, { id: "unknown", entries });
	assert.equal(report.unpricedRecords, costs.length);
	assert.match(formatReport(report), /Spend \(USD\):\s+unavailable/);
	const partial = await collectUsage([], range, { id: "partial", entries: [...entries, assistant("known")] });
	assert.equal(partial.cost, 1.25);
	assert.match(formatReport(partial), /Spend \(USD\):\s+\$1\.25 \(partial\)/);
	assert.match(formatReport(partial), /6 usage records have no valid recorded cost/);
});

test("distinguishes recorded zero costs and empty histories from unknown spend", async () => {
	for (const entries of [[], [assistant("free", now, { usage: { ...usage(), cost: { total: 0 } } })]]) {
		const report = await collectUsage([], range, { id: "zero", entries });
		assert.equal(report.cost, 0);
		assert.equal(report.unpricedRecords, 0);
		assert.match(formatReport(report), /Spend \(USD\):\s+\$0\.00/);
		assert.doesNotMatch(formatReport(report), /unavailable|\(partial\)/);
	}
});

test("installed Pi loader registers the command; help, completion, validation, and scan work without model calls", async (t) => {
	const agentDir = join(homedir(), ".pi/agent");
	const version = readFileSync(join(agentDir, "install/current-version"), "utf8").trim();
	const codingPath = join(
		agentDir,
		"install/releases",
		version,
		"node_modules/@earendil-works/pi-coding-agent/dist/index.js",
	);
	const { createJiti } = createRequire(codingPath)("jiti");
	const jiti = createJiti(import.meta.url, {
		moduleCache: false,
		alias: { "@earendil-works/pi-coding-agent": codingPath },
	});
	const { default: extension } = await jiti.import(fileURLToPath(new URL("./index.ts", import.meta.url)));
	const root = await fixture(t);
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	const file = await save(root, "sessions/project/session.jsonl", [
		header("command"),
		assistant("recent", Date.now() - 1000),
	]);
	let command;
	extension({
		registerCommand(name, value) {
			assert.equal(name, "usage");
			command = value;
		},
	});
	assert.deepEqual(
		command.getArgumentCompletions("2").map((item) => item.value),
		["24h", "2w"],
	);
	assert.equal(command.getArgumentCompletions("nonsense"), null);
	const notifications = [];
	const statuses = [];
	const context = {
		hasUI: true,
		mode: "tui",
		ui: { notify: (text, level) => notifications.push({ text, level }), setStatus: (...args) => statuses.push(args) },
		sessionManager: {
			getSessionDir: () => join(root, "sessions/project"),
			getSessionFile: () => file,
			getSessionId: () => "command",
			getEntries: () => [],
		},
	};
	await command.handler("help", context);
	assert.match(notifications.at(-1).text, /Default: 24h/);
	await command.handler("0h", context);
	assert.equal(notifications.at(-1).level, "error");
	assert.equal(statuses.length, 0);
	await command.handler("", context);
	assert.match(notifications.at(-1).text, /Total \(incl\. cache\):\s+460/);
	assert.match(notifications.at(-1).text, /Spend \(USD\):\s+\$1\.25/);
	assert.equal(notifications.at(-1).level, "info");
	assert.deepEqual(statuses.at(-1), ["usage", undefined]);
});
