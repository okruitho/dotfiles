# `/usage`

Shows recorded token usage and USD spend across local Pi sessions without making a model request or adding the report to model context. Available in the terminal UI and through RPC notifications.

Run `/reload` after installing or changing this extension.

```text
/usage         # Last 24 hours
/usage 30m     # Last 30 minutes
/usage 1.5h    # Last 90 minutes
/usage 7d      # Last 7 × 24 hours
/usage 2w     # Last 14 days
/usage help
```

Durations are positive numbers followed by `m`, `h`, `d`, or `w` (case-insensitive). The report shows its start/end in local time and exact input, output, cache-read, cache-write, and total token counts. Total includes cached tokens. Reasoning is already part of output, and one-hour cache writes are already part of cache writes.

## Accounting

- Reads `<agent-dir>/sessions/` recursively, the current session directory/file, and the active session's in-memory entries. Honors `PI_CODING_AGENT_DIR` through Pi's `getAgentDir()`.
- Uses each usage entry's timestamp, not the session's creation time. The timeframe ends when the command starts; in-flight responses are excluded.
- Includes abandoned branches, pre-compaction history, compaction/branch-summary usage, cache warming, and tool-reported nested model usage.
- Sums recorded `usage.cost.total` in USD, preserving recorded pricing adjustments such as Ultrafast. Falls back to summing the four cost components when no valid total exists and every component is valid. Does not recalculate historical usage using current model prices.
- Labels spend as partial or unavailable when cost data is missing/invalid, instead of treating unknown costs as free. Positive spend below one cent displays as `<$0.01`. Costs are Pi's recorded estimates, not a provider invoice.
- Includes saved Pi subagent sessions underneath these roots. Skips `subagent` tool-result usage because it rolls up child usage already present in those sessions.
- Deduplicates copied entries in forks/clones and overlapping file/directory sources. Counts sessions that contribute at least one distinct, nonzero usage record.
- Streams files one at a time with a fixed file-size snapshot; does not load entire transcripts into memory or change session files. Symlinked roots work; directory symlinks inside a root are not traversed.
- Ignores non-session JSONL artifacts. Reports malformed session lines and unreadable paths as partial results.

This is **local recorded usage**, not provider account-wide billing. Deleted sessions, other machines, historical ephemeral sessions, custom session directories outside the scanned roots, and external-CLI subagents without saved Pi transcripts are not included. The current in-memory session is included even with `--no-session`. Usage missing from the recorded token fields cannot be reconstructed.

## Validation

```sh
node --test ~/.pi/agent/extensions/usage/test.mjs
python3 ~/.pi/agent/extensions/usage/smoke.py
```

The unit tests use Node's TypeScript support (Node 22.18+ or newer) and the installed Pi loader. The macOS/Linux smoke test launches the installed Pi terminal UI with an isolated agent directory and a synthetic session, checks automatic discovery and `/reload`, and makes no model requests.
