//! Watchdog verdicts, exits and parent-gone handling..

#[cfg(unix)]
use super::support::*;
use super::*;

/// The Windows parent watch exits only on proof the parent is gone; a
/// watch that cannot tell leaves the decision to the deadline.
#[test]
fn only_proof_of_a_gone_parent_reads_as_gone() {
    let cases = [
        (
            ParentObservation::OpenFailed(ParentOpenFailure::NoSuchProcess),
            false,
        ),
        (
            ParentObservation::OpenFailed(ParentOpenFailure::Other),
            true,
        ),
        (ParentObservation::Waited(ParentWaitOutcome::Exited), false),
        (ParentObservation::Waited(ParentWaitOutcome::Running), true),
        (ParentObservation::Waited(ParentWaitOutcome::Failed), true),
    ];
    for (observation, alive) in cases {
        assert_eq!(parent_alive_from(observation), alive, "{observation:?}");
    }
}

/// Stopping kills the live helper, and neither the scan that was waiting
/// on it nor one started afterwards ever answers: both threads park, so
/// the walk can never publish a stopped scan. Their parked threads are
/// deliberately left for this test process's exit to end.
#[cfg(unix)]
#[test]
fn a_stopped_scan_kills_its_helpers_and_never_answers() {
    let registry = std::sync::Arc::new(HelperRegistry::new());
    let pid_file =
        std::env::temp_dir().join(format!("sourdaw-stopped-helper-{}", uuid::Uuid::new_v4()));
    let never_spawned =
        std::env::temp_dir().join(format!("sourdaw-never-spawned-{}", uuid::Uuid::new_v4()));
    let mut stragglers = Stragglers::cleaning(vec![pid_file.clone(), never_spawned.clone()]);
    let (sender, receiver) = std::sync::mpsc::channel();
    let scanning = std::sync::Arc::clone(&registry);
    let hanging_pid_file = pid_file.clone();
    std::thread::spawn(move || {
        let mut command = Command::new("sh");
        command
            .args(["-c", "echo $$ > \"$0\"; exec sleep 30"])
            .arg(&hanging_pid_file);
        let _ = sender.send(run_bounded_in(
            &scanning,
            &TreeSupervisorLaunch::TestEntry,
            &mut command,
            WORKER_TIMEOUT,
        ));
    });
    let helper = read_pid_within(&pid_file, Duration::from_secs(5))
        .expect("the hanging helper should start and write its pid");
    stragglers.pids.push(helper);

    registry.stop();

    assert!(
        process_has_exited_within(helper, Duration::from_secs(2)),
        "the stopped helper {helper} is still alive"
    );
    assert!(
        matches!(
            receiver.recv_timeout(Duration::from_millis(500)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ),
        "the scan that was waiting on a stopped helper must never answer"
    );

    let (later_sender, later_receiver) = std::sync::mpsc::channel();
    let later_registry = std::sync::Arc::clone(&registry);
    let marker = never_spawned.clone();
    std::thread::spawn(move || {
        let mut later = Command::new("sh");
        later.args(["-c", "touch \"$0\""]).arg(&marker);
        let _ = later_sender.send(run_bounded_in(
            &later_registry,
            &TreeSupervisorLaunch::TestEntry,
            &mut later,
            WORKER_TIMEOUT,
        ));
    });
    assert!(
        matches!(
            later_receiver.recv_timeout(Duration::from_millis(500)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ),
        "a scan started after stop must never answer"
    );
    assert!(
        !never_spawned.exists(),
        "a helper asked for after stop must never start"
    );
}

#[test]
fn the_watchdog_decides_from_its_parent_first_then_its_clock() {
    let deadline = Duration::from_secs(1);
    let cases = [
        (
            Duration::ZERO,
            false,
            WatchdogVerdict::Terminate(HELPER_PARENT_GONE_EXIT_CODE),
        ),
        (
            deadline,
            false,
            WatchdogVerdict::Terminate(HELPER_PARENT_GONE_EXIT_CODE),
        ),
        (
            deadline,
            true,
            WatchdogVerdict::Terminate(HELPER_DEADLINE_EXIT_CODE),
        ),
        (
            deadline * 2,
            true,
            WatchdogVerdict::Terminate(HELPER_DEADLINE_EXIT_CODE),
        ),
        (Duration::ZERO, true, WatchdogVerdict::KeepWaiting),
        (deadline / 2, true, WatchdogVerdict::KeepWaiting),
    ];
    for (elapsed, parent_alive, expected) in cases {
        assert_eq!(
            watchdog_verdict(elapsed, deadline, parent_alive),
            expected,
            "elapsed {elapsed:?}, parent alive {parent_alive}"
        );
    }
}

#[test]
fn the_watchdog_terminates_once_its_parent_is_gone() {
    let probes = std::cell::Cell::new(0);
    let terminated = std::cell::Cell::new(None);

    let code = watch_helper_lifetime(
        Duration::from_secs(60),
        || {
            probes.set(probes.get() + 1);
            probes.get() < 3
        },
        |code| terminated.set(Some(code)),
    );

    assert_eq!(code, HELPER_PARENT_GONE_EXIT_CODE);
    assert_eq!(terminated.get(), Some(HELPER_PARENT_GONE_EXIT_CODE));
    assert_eq!(
        probes.get(),
        3,
        "the watchdog keeps waiting while the parent lives"
    );
}

#[test]
fn the_watchdog_terminates_at_its_deadline_with_its_parent_alive() {
    let terminated = std::cell::Cell::new(None);

    let code = watch_helper_lifetime(
        Duration::from_millis(120),
        || true,
        |code| terminated.set(Some(code)),
    );

    assert_eq!(code, HELPER_DEADLINE_EXIT_CODE);
    assert_eq!(terminated.get(), Some(HELPER_DEADLINE_EXIT_CODE));
}

#[cfg(unix)]
#[test]
fn watchdog_exits_sit_above_every_spawner_bound_and_read_as_process_failures() {
    assert!(HELPER_DEADLINE > WORKER_TIMEOUT);
    assert_ne!(HELPER_DEADLINE_EXIT_CODE, HELPER_PARENT_GONE_EXIT_CODE);
    for code in [HELPER_DEADLINE_EXIT_CODE, HELPER_PARENT_GONE_EXIT_CODE] {
        let failure = process_failure(
            Path::new("/plugins/Wedged.clap"),
            &exit_status_for_code(code),
            before_spawn(SHORT_VOLUME),
            storage_full_probe,
        );
        assert!(failure.is_process_failure(), "exit {code}: {failure}");
    }
}
