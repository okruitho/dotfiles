use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::error::Error;
use std::io::{self, IsTerminal, Write};
use std::path::PathBuf;
use std::process::{Command, ExitCode, Stdio};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

const HELP: &str = "Usage: wt-cleanup [--dry-run] [--yes] [--foreground]

Remove clean, integrated worktrees in the current repository using Worktrunk.
Removals run in the background by default; success means queued, not completed.
Main, default-branch, current, locked, detached, and busy worktrees are skipped.
Merged local branches are also deleted by wt; no force flags are used.
Uses local refs, including the default branch's upstream; does not fetch.

  -n, --dry-run  Preview without removing anything
  -y, --yes      Skip the cleanup confirmation (not Worktrunk hook approvals)
  --foreground  Wait for removals to complete
  -h, --help     Show this help";

#[derive(Deserialize)]
struct Listing {
    schema: u32,
    repo: Repo,
    items: Vec<Item>,
}

#[derive(Deserialize)]
struct Repo {
    default_branch: Option<String>,
}

#[derive(Deserialize)]
struct Item {
    branch: Option<String>,
    head: Option<Head>,
    worktree: Option<Worktree>,
    default_branch: Option<Relation>,
}

#[derive(Deserialize)]
struct Head {
    sha: String,
}

#[derive(Deserialize)]
struct Worktree {
    path: PathBuf,
    main: bool,
    current: bool,
    detached: bool,
    branch_mismatch: bool,
    duplicate_branch: bool,
    changes: Option<Changes>,
    #[serde(flatten)]
    extra: BTreeMap<String, Value>,
}

#[derive(Deserialize)]
struct Changes {
    staged: bool,
    modified: bool,
    untracked: bool,
    renamed: bool,
    deleted: bool,
    conflicted: Option<bool>,
}

#[derive(Deserialize)]
struct Relation {
    integration: Option<Integration>,
}

#[derive(Deserialize)]
struct Integration {
    reason: String,
}

#[derive(Debug, PartialEq, Eq)]
struct Candidate {
    branch: String,
    path: PathBuf,
    sha: String,
    reason: String,
}

fn candidate(item: &Item, default_branch: &str) -> Option<Candidate> {
    let branch = item.branch.as_ref()?;
    let worktree = item.worktree.as_ref()?;
    if branch == default_branch
        || worktree.main
        || worktree.current
        || worktree.detached
        || worktree.branch_mismatch
        || worktree.duplicate_branch
        || ["locked", "prunable", "operation"]
            .iter()
            .any(|key| worktree.extra.contains_key(*key))
        || !worktree.path.is_absolute()
    {
        return None;
    }
    let changes = worktree.changes.as_ref()?;
    if changes.staged
        || changes.modified
        || changes.untracked
        || changes.renamed
        || changes.deleted
        || changes.conflicted != Some(false)
    {
        return None;
    }
    let reason = &item.default_branch.as_ref()?.integration.as_ref()?.reason;
    if !matches!(
        reason.as_str(),
        "same_commit"
            | "ancestor"
            | "no_added_changes"
            | "trees_match"
            | "merge_adds_nothing"
            | "patch_id_match"
    ) {
        return None;
    }
    let sha = &item.head.as_ref()?.sha;
    if branch.is_empty() || sha.is_empty() {
        return None;
    }
    Some(Candidate {
        branch: branch.clone(),
        path: worktree.path.clone(),
        sha: sha.clone(),
        reason: reason.clone(),
    })
}

fn parse_candidates(json: &[u8]) -> Result<Vec<Candidate>> {
    let listing: Listing = serde_json::from_slice(json)?;
    if listing.schema != 2 {
        return Err(format!("unsupported Worktrunk JSON schema {}", listing.schema).into());
    }
    let default_branch = listing
        .repo
        .default_branch
        .filter(|branch| !branch.is_empty())
        .ok_or("Worktrunk could not determine the default branch")?;
    Ok(listing
        .items
        .iter()
        .filter_map(|item| candidate(item, &default_branch))
        .collect())
}

fn list_candidates() -> Result<Vec<Candidate>> {
    let output = Command::new("wt")
        .args([
            "--config-set",
            "list.json-schema=2",
            "--config-set",
            "list.full=false",
            "list",
            "--format=json",
            "--no-progressive",
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::inherit())
        .output()?;
    if !output.status.success() {
        return Err(format!("wt list failed ({})", output.status).into());
    }
    parse_candidates(&output.stdout)
}

fn run() -> Result<()> {
    let mut dry_run = false;
    let mut yes = false;
    let mut foreground = false;
    for arg in std::env::args_os().skip(1) {
        match arg.to_str() {
            Some("-n" | "--dry-run") => dry_run = true,
            Some("-y" | "--yes") => yes = true,
            Some("--foreground") => foreground = true,
            Some("-h" | "--help") => {
                println!("{HELP}");
                return Ok(());
            }
            _ => return Err(format!("unknown argument {arg:?}\n\n{HELP}").into()),
        }
    }

    let candidates = list_candidates()?;
    if candidates.is_empty() {
        println!("No clean, integrated worktrees to remove.");
        return Ok(());
    }
    println!("Clean, integrated worktrees (local refs; no fetch):");
    for candidate in &candidates {
        println!(
            "  {:?}  {:?}  ({})",
            candidate.branch, candidate.path, candidate.reason
        );
    }
    if dry_run {
        println!(
            "Dry run: {} worktree(s); nothing removed.",
            candidates.len()
        );
        return Ok(());
    }
    if !yes {
        if !io::stdin().is_terminal() {
            return Err("confirmation requires a terminal; use --dry-run or --yes".into());
        }
        print!(
            "Remove these {} worktree(s) and their merged local branches? [y/N] ",
            candidates.len()
        );
        io::stdout().flush()?;
        let mut answer = String::new();
        io::stdin().read_line(&mut answer)?;
        if !matches!(answer.trim().to_ascii_lowercase().as_str(), "y" | "yes") {
            println!("Cancelled; nothing removed.");
            return Ok(());
        }
    }

    let mut succeeded = 0;
    let mut skipped = 0;
    let mut failed = 0;
    for candidate in candidates {
        // Approval must not carry over to a changed branch or worktree.
        if !list_candidates()?.contains(&candidate) {
            eprintln!(
                "Skipping {:?}: changed or no longer eligible.",
                candidate.path
            );
            skipped += 1;
            continue;
        }
        let mut command = Command::new("wt");
        command.arg("remove");
        if foreground {
            command.arg("--foreground");
        }
        let status = command.arg("--").arg(&candidate.path).status()?;
        if status.success() {
            succeeded += 1;
        } else {
            eprintln!("Failed to remove {:?} ({status}).", candidate.path);
            failed += 1;
        }
    }
    let outcome = if foreground { "Removed" } else { "Queued" };
    println!("{outcome} {succeeded}; skipped {skipped}; failed {failed}.");
    if !foreground && succeeded != 0 {
        println!(
            "Removal continues in the background; check .git/wt/logs/<branch>/internal/remove.log in the main worktree for results."
        );
    }
    if failed != 0 {
        return Err("one or more worktrees could not be removed".into());
    }
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("wt-cleanup: {error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn eligible() -> Value {
        json!({
            "branch": "merged",
            "head": {"sha": "abc123"},
            "worktree": {
                "path": "/tmp/repo.merged",
                "main": false, "current": false, "detached": false,
                "branch_mismatch": false, "duplicate_branch": false,
                "changes": {
                    "staged": false, "modified": false, "untracked": false,
                    "renamed": false, "deleted": false, "conflicted": false
                }
            },
            "default_branch": {"integration": {"reason": "ancestor"}}
        })
    }

    fn select(item: Value) -> Vec<Candidate> {
        parse_candidates(
            &serde_json::to_vec(&json!({
                "schema": 2, "repo": {"default_branch": "main"}, "items": [item]
            }))
            .unwrap(),
        )
        .unwrap()
    }

    #[test]
    fn accepts_all_worktrunk_integration_reasons() {
        for reason in [
            "same_commit",
            "ancestor",
            "no_added_changes",
            "trees_match",
            "merge_adds_nothing",
            "patch_id_match",
        ] {
            let mut item = eligible();
            item["default_branch"]["integration"]["reason"] = json!(reason);
            assert_eq!(select(item).len(), 1, "{reason}");
        }
    }

    #[test]
    fn skips_protected_and_dirty_worktrees() {
        for field in [
            "main",
            "current",
            "detached",
            "branch_mismatch",
            "duplicate_branch",
        ] {
            let mut item = eligible();
            item["worktree"][field] = json!(true);
            assert!(select(item).is_empty(), "{field}");
        }
        for field in [
            "staged",
            "modified",
            "untracked",
            "renamed",
            "deleted",
            "conflicted",
        ] {
            let mut item = eligible();
            item["worktree"]["changes"][field] = json!(true);
            assert!(select(item).is_empty(), "{field}");
        }
        for field in ["locked", "prunable", "operation"] {
            for value in [json!({"reason": "busy"}), Value::Null] {
                let mut item = eligible();
                item["worktree"][field] = value;
                assert!(select(item).is_empty(), "{field}");
            }
        }
        let mut item = eligible();
        item["branch"] = json!("main");
        assert!(select(item).is_empty());
    }

    #[test]
    fn skips_unknown_and_non_worktree_states() {
        for pointer in [
            "/branch",
            "/head",
            "/worktree",
            "/worktree/changes",
            "/worktree/changes/conflicted",
            "/default_branch",
            "/default_branch/integration",
        ] {
            let mut item = eligible();
            *item.pointer_mut(pointer).unwrap() = Value::Null;
            assert!(select(item).is_empty(), "{pointer}");
        }
        let mut item = eligible();
        item["default_branch"]["integration"]["reason"] = json!("future_reason");
        assert!(select(item).is_empty());
        let mut item = eligible();
        item["worktree"]["path"] = json!("relative/path");
        assert!(select(item).is_empty());
    }

    #[test]
    fn rejects_incomplete_or_incompatible_listings() {
        for value in [
            json!([]),
            json!({"schema": 3, "repo": {"default_branch": "main"}, "items": []}),
            json!({"schema": 2, "repo": {}, "items": []}),
            json!({"schema": 2, "repo": {"default_branch": "main"}, "items": [{"worktree": {"path": "/tmp/repo"}}]}),
        ] {
            assert!(parse_candidates(&serde_json::to_vec(&value).unwrap()).is_err());
        }
        assert!(parse_candidates(b"not json").is_err());
    }
}
