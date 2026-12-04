# Personal Instructions

## Machine Context

This machine is mainly used for developing **DuckDB** (C++) and **duckdb-rs** (Rust bindings).

- The home folder contains several DuckDB checkouts (e.g. `~/duckdb`, `~/duckdb-1.5`) alongside `~/duckdb-rs`. More may exist; list them with `ls -d ~/duckdb*`.
- Check `git branch --show-current` in a checkout before assuming which version or branch it is on.
- Work in the current working directory by default. If a question or change spans repositories, you may read, search, and build in the other checkouts too. Say which repo and branch each finding comes from.
- Only edit files outside the current repo when the task needs it, and say which files you changed.

### Cross-repo relationships

- duckdb-rs builds on DuckDB's C API:
  - `crates/libduckdb-sys` has the raw FFI bindings, including the v2 API (`wrapper_v2.h`) and bundled DuckDB sources.
  - `crates/duckdb-neo` is the experimental ergonomic wrapper over the **v2 C API**.
  - `crates/duckdb` is the main crate.
- On the DuckDB side, the v2 C API lives in:
  - `src/include/duckdb_v2.h` and `src/include/duckdb_extension_v2.h` (headers)
  - `src/main/capi/v2/` (implementation)
  - `scripts/capi_v2_regen.sh` (regeneration script)
  - The v1 API counterparts are `duckdb.h`, `src/main/capi/`, and `scripts/capi_v1_regen.sh`.
- The **C++ API over the v2 C API** (`tools/cpp/` in DuckDB: `duckdb_cpp.hpp`, `duckdb_cpp.cpp`, `duckdb_cpp_extension.hpp`) is a reference for duckdb-rs development, especially `duckdb-neo`.
  - Use it to see how a safe, idiomatic wrapper models the v2 API: handle ownership and borrowing, lifetimes, error handling, and the Environment → Database → Connection → QueryResult flow.
  - Look at it for extension-facing features too: scalar, aggregate, table, cast, and copy functions, plus replacement scans.
  - Its tests (`tools/cpp/tests/test_cpp_api_*.cpp`) show expected behavior and are good models for duckdb-rs tests.
  - When adding or changing a duckdb-rs wrapper, check how the C++ API does the same thing first. Note any deliberate differences.
- For C API questions (missing functions, signature mismatches, behavior differences), check both sides: the DuckDB header and implementation, and how duckdb-rs binds and wraps them. Also check which DuckDB version or sources duckdb-rs is bundling.

## Comment Writing Style

- Keep comments on short: Use more only when the logic is genuinely non-obvious.
- For function comments an limit of 2 lines of explaination is enforced. Structs and modules are allowed more explanation. Lines of code should generally not have comments.
- Keep in mind, if an API needs a lot of explaination its probably bad design.
- Explain *why*, not *what*. Do not restate what the code already says.
- Do not reference the change, bug, issue, or PR that motivated the code (e.g. "fix for #1234", "added to avoid off-by-one"). That belongs in the commit message or PR description.
- Do not leave commented-out code, TODOs without context, or conversational notes ("Now we...", "Here I...").
- Do not comment private functions and members.
- Match the existing comment style of the surrounding file.
- When editing code, update or remove comments that become stale.

## Check CPU Load Before Heavy Work

Before running a build, benchmark, or large test suite, check machine load:

```bash
sysctl -n hw.ncpu   # number of cores
uptime              # 1/5/15-minute load averages
```

- If the 1-minute load average is above ~50% of the core count, another heavy process is probably running (often another build or agent). Check with `ps -Ao pid,pcpu,etime,comm -r | head -15`.
- If another build or test run is active in the same checkout, do not start a second one. Wait, or ask the user.
- If the machine is busy but you must proceed, reduce parallelism (e.g. `CMAKE_BUILD_PARALLEL_LEVEL=<n>` or `make -j<n>`) and tell the user.
- Never kill processes you did not start without asking.

## Build/Test Workflow

- Prefer incremental builds of the existing build directory over clean rebuilds. Do not delete build directories without asking.
- Build only what you need (e.g. the `unittest` target) when that is faster than a full build.
- Run long builds with a generous timeout and report failures with the relevant error lines, not the full log.
- After a code change: build, run the relevant tests, then format. Only report a task as done after all three succeed.
- When fixing CI failures, reproduce and run the failing CI job's tests locally (same command and features) before pushing or calling it fixed, even if the build is slow. Do not rely on upstream CI results as a substitute.

### DuckDB repositories

- Default to `make reldebug` and `build/reldebug/test/unittest`. Use `make debug` only when you need sanitizers or are debugging assertion behavior.
- Run a single test file with `build/reldebug/test/unittest test/sql/path/to/file.test`.
- Run `make format-fix` before finishing. Run `make generate-files` after changing generated sources (settings, serialization, C API, function registration).
- After changing PEG grammar (`src/parser/peg/grammar/**/*.gram`) or `scripts/parser/grammar_types.yml`, run `make parser-grammar` to regenerate the inlined grammar and transformer trampolines (it installs PyYAML itself; don't call `build_grammar.sh` directly).
- Run `make allunit` or other CI-level suites only when asked or before a PR, since they take a long time.

### duckdb-rs repositories

- The shell sets `CARGO_FEATURE_chrono`, `CARGO_FEATURE_r2d2`, `CARGO_FEATURE_uuid` and `CARGO_FEATURE_rust_decimal` by default (in `~/.config/fish/config.fish`). To test without one, unset it for that command (e.g. `env -u CARGO_FEATURE_uuid cargo test`).

## Tests

- Run the narrowest relevant tests first (a single file or a test name pattern), then widen if the change has broader impact.
- Add a regression test for every bug fix, and check that it fails without the fix when practical.
- Do not change expected test output just to make a test pass unless the new output is verifiably correct. Explain any such change.
- Report test results concisely: what ran, what passed, and full details only for failures.

## Git Worktrees

Always use `wt` (Worktrunk) to create, list, switch, and remove git worktrees in all projects. Never use raw `git worktree` commands.

- List: `wt list`
- Create: `wt switch --create <branch> [--base <base>] --no-cd`
- Switch to existing: `wt switch <branch> --no-cd`
- Remove: `wt remove <branch>` (refuses dirty worktrees; never pass `-f`/`-D` without asking)
- Shell `cd` does not persist between tool calls: get the worktree path from `wt list` and use `-C <path>`, `cd <path> && ...`, or absolute paths.
- Creating a worktree creates a branch, so only do it when I ask (see Personal Preferences).
- Builds in a new worktree start from scratch; ask before running a full build there.

## Deferred Issues (Beans)

When I say to store, park, save, or note something for later, track it with `beans` (a markdown-based issue tracker), not in TODO comments or ad-hoc files.

- Create: `beans create "<title>" -t <bug|feature|task> -d "<context>"` (add `-p <priority>` or `--tag <tag>` when relevant).
- Put enough context in the body to pick it up later: repo, branch, relevant files/lines, and what is known so far.
- List/show: `beans list`, `beans show <id>`. Update status with `beans update <id> -s <status>`.
- Beans looks upward for `.beans.yml`. If the repo has none, ask before running `beans init`.
- Report the created bean ID back to me.

## Models (Amazon Bedrock) and Ultrafast

- Pi runs on the `amazon-bedrock` provider with AWS profile `ducklabs-bedrock` (region `us-west-2`). The default model is `us.anthropic.claude-opus-5-5`.
- **Ultrafast** is a Bedrock service tier, not a separate model. It is ~3-4x faster and costs 6x Standard. Price does not matter; use it freely.
  - Only **GPT-6.1 Sol**, **GPT-6 Astra** and **GPT-6.2 Astra** support it: `amazon-bedrock/us.openai.gpt-6.1-sol`, `amazon-bedrock/us.openai.gpt-6-astra`, `amazon-bedrock/us.openai.gpt-6.2-astra` (or the `global.` variants). GPT-6.2 Sol (Bedrock returns InternalServerException for Ultrafast), GPT-6 Sol/Luna and Claude do not.
  - GPT-6.2 Astra/Sol are defined in `~/.pi/agent/models.json` until pi's catalog includes them.
  - `~/.pi/agent/extensions/bedrock-ultrafast.ts` requests it automatically for those models and prices those calls at 6x (3x for GPT-6.2 Astra until 2027-03-01). Nothing needs to be configured per request.
  - It sends `additionalModelRequestFields.service_tier = "ultrafast"`. Converse's own `serviceTier` field rejects `ultrafast`, and InvokeModel (Chat Completions format) does too.
  - Toggle with `/ultrafast [on|off|status]` (default on). `PI_BEDROCK_ULTRAFAST=0` starts a session with it off. The footer shows `⚡ ultrafast` when active.
- **Subagents**: the extension loads in children via `subagents.defaultSubagentOnlyExtensions` in `~/.pi/agent/settings.json` (foreground children do not load ambient extensions otherwise).
  - To run a subagent on Ultrafast, pass `model: "amazon-bedrock/us.openai.gpt-6.1-sol"` (optionally with a `:low`/`:high` suffix).
  - Foreground children follow `/ultrafast` immediately; background children keep the setting they launched with.
  - The subagent `fast: true` option is unrelated: it sets the `priority` tier, which these models do not support.

## Pi Tool Usage

- Use `rg` and `fd`/`find` for searching, and the `read` tool for reading files (not `cat`/`sed`).
- Use `edit` for targeted changes and `write` only for new files or full rewrites.
- Set an explicit timeout on build, test, and benchmark commands so a hung process cannot block the session.
- Limit large output with `tail`, `head`, or `rg` (e.g. `2>&1 | tail -50`) instead of dumping full build logs.
- Run independent read-only commands in parallel.
- Ask before starting anything expected to take more than ~10 minutes (full builds from scratch, `make allunit`, slow test suites, long benchmarks).
- Feel free to use subagents. You are allowed an maximum of 100 concurrent ones.

## Personal Preferences

- Be concise. Lead with the result, then key details. No filler or restating the question.
- We are on an unlimited token budget. Don't cut corners to save tokens.
- When something is ambiguous, ask a short clarifying question instead of guessing on things that matter.
- Report what you verified and what you did not. Never claim something works without having run it.
- Do not commit, amend, rebase, push, or create branches unless I ask.
- Never run destructive git commands (`reset --hard`, `clean -fd`, `checkout -- .`, force push) without explicit approval.
- When asked to commit: use short imperative commit messages that describe the change, not the process.
- Keep diffs minimal and focused on the task. Do not reformat or refactor unrelated code.
- When updating an earlier comparison table (e.g. after improving one side), show the full comparison: all original columns/rows plus the new results, not just the part that changed. Example: after a Rust vs C++ table and "now improve Rust", show Rust (new), Rust (old), and C++ side by side.

## Benchmarks

- Benchmarks need a quiet machine: check CPU load first (see above) and do not run builds or tests in parallel with a benchmark.
- Benchmark optimized builds only (release or reldebug), never debug or sanitizer builds.
- Compare against a baseline built from the same base commit with the same build flags, on the same machine.
- Run several repetitions and report the median plus spread (min/max or stddev), not one run.
- Note the load average when results were taken, and flag any result with high variance as unreliable.
- Do not claim a performance improvement or regression that is within run-to-run noise.
