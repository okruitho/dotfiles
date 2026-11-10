# wt-cleanup

A Rust command that removes clean, integrated worktrees in the current repository.
Requires `wt` (Worktrunk 0.80 or later, with JSON schema 2).

```sh
cargo install --path ~/dotfiles/tools/wt-cleanup --locked
wt-cleanup --dry-run   # Preview only.
wt-cleanup             # Preview, confirm, then queue background removals.
wt-cleanup --yes       # Skip the cleanup confirmation.
wt-cleanup --foreground # Wait for removals to finish.
```

Uses Worktrunk's integration checks, including squash and rebase merges. Like
`wt remove`, this includes branches with no added changes or at the same commit
as the default branch; it does not require a merged GitHub PR.

Skips the main worktree, the default branch, the current worktree, detached HEADs,
dirty worktrees (including untracked files), locks, prunable entries, in-progress
Git operations, mismatched paths, duplicate branch checkouts, and unknown status.
Ignored files, such as build outputs, do not make a worktree dirty and will be
removed along with it.

Uses existing local refs, including the default branch's upstream when Worktrunk
considers it ahead. It does not fetch or update branches. Fetch manually first if
needed. Each candidate's eligibility, path, branch, and HEAD are checked again
immediately before removal. Avoid running cleanup alongside an active agent,
build, or editor in another worktree: a clean worktree is not proof it is idle,
and the recheck cannot eliminate races with concurrent writers.

Removal uses `wt remove -- <path>`, with normal Worktrunk hooks and safety
checks. Directory deletion and branch cleanup run in Worktrunk's background
workers, so a successful exit means removals were queued, not completed.
Discovery, confirmation, eligibility rechecks, and Worktrunk's pre-remove hooks
still run before returning. Background results are logged under the main
worktree's `.git/wt/logs/<branch>/internal/remove.log`. Use `--foreground` to wait
for completion and report removal failures directly.

No force flags, process killing, or remote branch deletion. Worktrunk also
deletes the local branch if it still considers it integrated; otherwise it
retains it. `--yes` only skips this command's confirmation, not Worktrunk's hook
approvals. Without `--yes`, confirmation requires a terminal.

```sh
cargo test --locked
cargo fmt --check
```

The CLI tests use a fake `wt` in temporary directories; they never remove real
worktrees. They require a Unix system with `/bin/sh`.
