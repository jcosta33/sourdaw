//! Supervisor liveness, deadlines and process-group containment..

use super::support::*;
use super::*;

#[test]
fn crashed_helper_does_not_take_down_the_supervisor() {
    let fixture = build_hostile_clap("crash");
    let mut command = hostile_command(&fixture.plugin_path);
    let status = run_bounded(&mut command, WORKER_TIMEOUT)
        .expect("the crashed child should still be observable within the worker timeout");
    assert!(!status.success());
}

#[test]
fn hung_helper_is_killed_at_the_deadline() {
    let fixture = build_hostile_clap("hang");
    let mut command = hostile_command(&fixture.plugin_path);
    command.env("SOURDAW_TEST_PLUGIN_HANG", "1");
    let error = run_bounded(&mut command, Duration::from_millis(500))
        .expect_err("the hung child should exceed the deadline");
    assert_eq!(error, ScanFailure::TimedOut);
}

#[cfg(unix)]
#[test]
fn timeout_kills_the_helper_process_group() {
    let pid_path = std::env::temp_dir().join(format!("sourdaw-scan-child-{}", std::process::id()));
    // A stale file from an earlier run under the same test-binary pid
    // must never be mistaken for this run's helper.
    let _ = fs::remove_file(&pid_path);
    let mut command = Command::new("sh");
    command.args([
        "-c",
        &format!("sleep 30 & echo $! > {}; wait", pid_path.display()),
    ]);
    // Long enough for `sh` to fork `sleep` and write its pid even on a
    // loaded runner; the orphaned `sleep 30` still outlives this
    // deadline, so the group kill below is still what gets exercised.
    assert!(run_bounded(&mut command, Duration::from_secs(2)).is_err());
    let pid = fs::read_to_string(&pid_path).expect(
        "the helper must write its child's pid before the deadline; \
             a missing file means the deadline fired first",
    );
    let _ = fs::remove_file(&pid_path);
    let pid: i32 = pid.trim().parse().expect(
        "the helper's pid file must hold the child's pid; an empty file means the \
             deadline fired between creating and writing it",
    );
    assert!(
        process_is_gone_within(pid, Duration::from_secs(2)),
        "sleep {pid} is still alive after the group kill's reap window"
    );
}

#[cfg(unix)]
#[test]
fn pid_files_admit_only_positive_process_ids() {
    let path = std::env::temp_dir().join(format!("sourdaw-test-pid-{}", uuid::Uuid::new_v4()));
    let _cleanup = Stragglers::cleaning(vec![path.clone()]);
    for (text, expected) in [
        ("42\n", Some(42)),
        ("-1", None),
        ("0", None),
        ("invalid", None),
    ] {
        fs::write(&path, text).expect("the pid fixture should be written");
        assert_eq!(read_pid_within(&path, Duration::ZERO), expected, "{text:?}");
    }
}
