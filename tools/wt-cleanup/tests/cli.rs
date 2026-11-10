#![cfg(unix)]

use serde_json::{Value, json};
use std::ffi::OsString;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::process::{Command, Output, Stdio};
use tempfile::TempDir;

struct Fixture {
    dir: TempDir,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("wt");
        fs::write(
            &script,
            r#"#!/bin/sh
printf '%s\n' CALL "$@" >> "$WT_TEST_DIR/calls"
if [ "$1" = '--config-set' ]; then
    if [ "$WT_TEST_FAIL_LIST" = 1 ]; then exit 7; fi
    if [ -f "$WT_TEST_DIR/listed" ]; then
        if [ "$WT_TEST_FAIL_RECHECK" = 1 ]; then exit 8; fi
        cat "$WT_TEST_DIR/later.json"
    else
        touch "$WT_TEST_DIR/listed"
        cat "$WT_TEST_DIR/first.json"
    fi
elif [ "$1" = remove ]; then
    if [ "$WT_TEST_FAIL_REMOVE" = 1 ]; then exit 9; fi
else
    exit 10
fi
"#,
        )
        .unwrap();
        fs::set_permissions(script, fs::Permissions::from_mode(0o755)).unwrap();
        let fixture = Self { dir };
        let listing = fixture.listing();
        fixture.set_listing("first.json", &listing);
        fixture.set_listing("later.json", &listing);
        fixture
    }

    fn listing(&self) -> Value {
        json!({
            "schema": 2,
            "repo": {"default_branch": "main"},
            "items": [{
                "branch": "merged",
                "head": {"sha": "abc123"},
                "worktree": {
                    "path": self.dir.path().join("merged with spaces; $HOME"),
                    "main": false, "current": false, "detached": false,
                    "branch_mismatch": false, "duplicate_branch": false,
                    "changes": {
                        "staged": false, "modified": false, "untracked": false,
                        "renamed": false, "deleted": false, "conflicted": false
                    }
                },
                "default_branch": {"integration": {"reason": "patch_id_match"}}
            }]
        })
    }

    fn set_listing(&self, name: &str, value: &Value) {
        fs::write(
            self.dir.path().join(name),
            serde_json::to_vec(value).unwrap(),
        )
        .unwrap();
    }

    fn command(&self) -> Command {
        let mut path = OsString::from(self.dir.path());
        path.push(":");
        path.push(std::env::var_os("PATH").unwrap());
        let mut command = Command::new(env!("CARGO_BIN_EXE_wt-cleanup"));
        command
            .current_dir(self.dir.path())
            .env("PATH", path)
            .env("WT_TEST_DIR", self.dir.path())
            .stdin(Stdio::null());
        command
    }

    fn calls(&self) -> String {
        fs::read_to_string(self.dir.path().join("calls")).unwrap_or_default()
    }
}

fn stdout(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

#[test]
fn help_and_invalid_flags_do_not_invoke_worktrunk() {
    let fixture = Fixture::new();
    let output = fixture.command().arg("--help").output().unwrap();
    assert!(output.status.success());
    assert!(stdout(&output).contains("Usage: wt-cleanup"));
    assert!(
        !fixture
            .command()
            .arg("--force")
            .output()
            .unwrap()
            .status
            .success()
    );
    assert!(fixture.calls().is_empty());
}

#[test]
fn dry_run_never_removes_even_with_yes() {
    let fixture = Fixture::new();
    let output = fixture
        .command()
        .args(["--dry-run", "--yes"])
        .output()
        .unwrap();
    assert!(output.status.success());
    assert!(stdout(&output).contains("merged with spaces; $HOME"));
    assert!(stdout(&output).contains("Dry run: 1 worktree(s); nothing removed."));
    assert!(!fixture.calls().contains("\nremove\n"));
}

#[test]
fn empty_listing_needs_no_confirmation() {
    let fixture = Fixture::new();
    let mut listing = fixture.listing();
    listing["items"] = json!([]);
    fixture.set_listing("first.json", &listing);
    let output = fixture.command().output().unwrap();
    assert!(output.status.success());
    assert!(stdout(&output).contains("No clean, integrated worktrees"));
    assert!(!fixture.calls().contains("\nremove\n"));
}

#[test]
fn nonterminal_requires_explicit_confirmation_flag() {
    let fixture = Fixture::new();
    let output = fixture.command().output().unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("confirmation requires a terminal"));
    assert!(!fixture.calls().contains("\nremove\n"));
}

#[test]
fn removal_rechecks_and_passes_the_path_without_force_flags() {
    let fixture = Fixture::new();
    let output = fixture.command().arg("--yes").output().unwrap();
    assert!(output.status.success(), "{output:?}");
    assert!(stdout(&output).contains("Queued 1; skipped 0; failed 0."));
    assert!(stdout(&output).contains("Removal continues in the background"));
    let path = fixture.dir.path().join("merged with spaces; $HOME");
    assert!(
        fixture
            .calls()
            .ends_with(&format!("CALL\nremove\n--\n{}\n", path.display()))
    );
    assert_eq!(fixture.calls().matches("\nlist\n").count(), 2);
}

#[test]
fn foreground_waits_and_reports_completed_removal() {
    let fixture = Fixture::new();
    let output = fixture
        .command()
        .args(["--yes", "--foreground"])
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    assert!(stdout(&output).contains("Removed 1; skipped 0; failed 0."));
    assert!(!stdout(&output).contains("Removal continues in the background"));
    let path = fixture.dir.path().join("merged with spaces; $HOME");
    assert!(fixture.calls().ends_with(&format!(
        "CALL\nremove\n--foreground\n--\n{}\n",
        path.display()
    )));
}

#[test]
fn changed_candidates_are_not_removed() {
    for (pointer, value) in [
        ("/items/0/head/sha", json!("new-commit")),
        ("/items/0/branch", json!("new-branch")),
        ("/items/0/worktree/path", json!("/different/path")),
        ("/items/0/worktree/changes/untracked", json!(true)),
        ("/items/0/default_branch/integration", Value::Null),
    ] {
        let fixture = Fixture::new();
        let mut later = fixture.listing();
        *later.pointer_mut(pointer).unwrap() = value;
        fixture.set_listing("later.json", &later);
        let output = fixture.command().arg("--yes").output().unwrap();
        assert!(output.status.success(), "{pointer}: {output:?}");
        assert!(stdout(&output).contains("Queued 0; skipped 1; failed 0."));
        assert!(!fixture.calls().contains("\nremove\n"));
    }
}

#[test]
fn list_failures_abort_without_removal() {
    for flag in ["WT_TEST_FAIL_LIST", "WT_TEST_FAIL_RECHECK"] {
        let fixture = Fixture::new();
        let output = fixture
            .command()
            .arg("--yes")
            .env(flag, "1")
            .output()
            .unwrap();
        assert!(!output.status.success());
        assert!(!fixture.calls().contains("\nremove\n"));
    }
    let fixture = Fixture::new();
    fs::write(fixture.dir.path().join("first.json"), "invalid json").unwrap();
    assert!(
        !fixture
            .command()
            .arg("--yes")
            .output()
            .unwrap()
            .status
            .success()
    );
    assert!(!fixture.calls().contains("\nremove\n"));
}

#[test]
fn removal_failures_are_reported() {
    let fixture = Fixture::new();
    let output = fixture
        .command()
        .arg("--yes")
        .env("WT_TEST_FAIL_REMOVE", "1")
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(stdout(&output).contains("Queued 0; skipped 0; failed 1."));
    assert!(!stdout(&output).contains("Removal continues in the background"));
}
