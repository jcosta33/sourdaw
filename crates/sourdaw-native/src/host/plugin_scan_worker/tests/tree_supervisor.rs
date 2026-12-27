//! Tree supervision, reporting, token sweeps and escaped descendants..

use super::support::*;
use super::*;

#[cfg(unix)]
const TOKEN_CARRIER_ENV: &str = "SOURDAW_TEST_TOKEN_CARRIER";

/// A process that carries a scan's tree token and nothing else of its
/// tree: this test binary, so the token is readable on macOS, where an
/// Apple platform binary's environment is not.
#[cfg(unix)]
#[test]
fn token_carrier_child() {
    if std::env::var_os(TOKEN_CARRIER_ENV).is_none() {
        return;
    }
    std::thread::sleep(Duration::from_secs(30));
}

/// How a scan's supervisor leaves the registry's live set before the
/// scan's own sweep by tree token runs.
#[cfg(unix)]
enum SupervisorExit {
    /// `try_reap` reaps it: the scan ended on its own.
    Reaped,
    /// `forget` drops it and the scan reaps it itself: the scan's bound.
    Forgotten,
}

/// #7122: a scan sweeps by its tree token only after its supervisor has
/// left the registry's live set, through `try_reap` when the scan ends
/// and through `forget` at its bound. A stop that lands in that gap parks
/// the scan before its sweep, so the token must still be registered for
/// the stop to sweep it. A short-lived stand-in supervisor leaves by
/// `exit`, while a carrier outside the registry holds the same token in
/// its environment; the stop must kill the carrier.
#[cfg(unix)]
fn stop_after_the_supervisor_leaves(exit: SupervisorExit) {
    use std::os::unix::process::CommandExt;
    let registry = HelperRegistry::new();
    let tree_token = uuid::Uuid::new_v4().to_string();
    let mut stragglers = Stragglers::cleaning(Vec::new());
    let mut carrier = Command::new(std::env::current_exe().expect("test executable should exist"));
    carrier
        .args([
            "--exact",
            "host::plugin_scan_worker::tests::tree_supervisor::token_carrier_child",
        ])
        .env(TOKEN_CARRIER_ENV, "1")
        .env(SCAN_TREE_TOKEN_ENV, &tree_token)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    stragglers
        .children
        .push(carrier.spawn().expect("the token carrier should start"));
    let mut supervisor = Command::new("true");
    supervisor.process_group(0);
    let mut supervisor = registry
        .spawn(&mut supervisor, Some(&tree_token))
        .expect("the stand-in supervisor should start");
    match exit {
        SupervisorExit::Reaped => {
            let deadline = Instant::now() + Duration::from_secs(2);
            let reaped = loop {
                if let Some(status) = registry
                    .try_reap(&mut supervisor)
                    .expect("the stand-in supervisor stays observable")
                {
                    break Some(status);
                }
                if Instant::now() >= deadline {
                    break None;
                }
                std::thread::sleep(Duration::from_millis(10));
            };
            assert!(
                reaped.is_some(),
                "the stand-in supervisor should exit at once"
            );
        }
        SupervisorExit::Forgotten => {
            registry.forget(&supervisor);
            let _ = supervisor.wait();
        }
    }

    registry.stop();

    let status = exit_status_within(&mut stragglers.children[0], Duration::from_secs(2));
    assert_eq!(
        status.and_then(|status| std::os::unix::process::ExitStatusExt::signal(&status)),
        Some(libc::SIGKILL),
        "the escaped process of a scan whose supervisor left survived the stop: {status:?}"
    );
}

/// Mutation this catches: the token released when `try_reap`
/// deregisters the supervisor, rather than after the scan's sweep.
#[cfg(unix)]
#[test]
fn a_stop_sweeps_the_token_of_a_scan_whose_supervisor_is_already_reaped() {
    stop_after_the_supervisor_leaves(SupervisorExit::Reaped);
}

/// Mutation this catches: the token released when `forget` drops the
/// supervisor at the scan's bound, rather than after the scan's sweep.
#[cfg(unix)]
#[test]
fn a_stop_sweeps_the_token_of_a_scan_whose_supervisor_was_forgotten() {
    stop_after_the_supervisor_leaves(SupervisorExit::Forgotten);
}

/// A helper that answers and exits 0 still takes the child it left in its
/// process group with it: the spawner kills the group on a clean exit too.
#[cfg(unix)]
#[test]
fn a_clean_helper_exit_also_ends_the_child_left_in_its_group() {
    let pid_file =
        std::env::temp_dir().join(format!("sourdaw-clean-helper-{}", uuid::Uuid::new_v4()));
    let mut stragglers = Stragglers::cleaning(vec![pid_file.clone()]);
    let mut command = Command::new("sh");
    command
        .args(["-c", "sleep 30 & echo $! > \"$0\"; exit 0"])
        .arg(&pid_file);

    let status = run_bounded_in(
        &HelperRegistry::new(),
        &TreeSupervisorLaunch::TestEntry,
        &mut command,
        WORKER_TIMEOUT,
    )
    .expect("the helper should exit within its bound");
    let lingering = read_pid_within(&pid_file, Duration::ZERO)
        .expect("the helper writes its child's pid before it exits");
    stragglers.pids.push(lingering);

    assert!(status.success(), "the helper must exit cleanly: {status:?}");
    assert!(
        process_has_exited_within(lingering, Duration::from_secs(2)),
        "the child {lingering} outlived its cleanly exited helper"
    );
}

/// A plugin's child that left the helper's process group with `setsid`
/// is out of reach of every group kill; the helper's own descendant kill
/// on its clean exit is what ends it.
#[cfg(unix)]
#[test]
fn a_clean_helper_exit_also_ends_a_child_that_left_its_group() {
    let fixture = build_hostile_clap("linger-setsid");
    let scratch =
        std::env::temp_dir().join(format!("sourdaw-setsid-child-{}", uuid::Uuid::new_v4()));
    let pid_file = scratch.with_extension("pid");
    let response_path = scratch.with_extension("json");
    let marker = scratch.with_extension("marker");
    let mut stragglers = Stragglers::cleaning(vec![
        pid_file.clone(),
        response_path.clone(),
        marker.clone(),
    ]);
    let mut command = Command::new(std::env::current_exe().expect("test executable should exist"));
    command
        .arg("--exact")
        .arg("host::plugin_scan_worker::tests::scan_helper_process::real_worker_entry_child")
        .env(REAL_WORKER_PLUGIN_ENV, &fixture.plugin_path)
        .env(REAL_WORKER_RESPONSE_ENV, &response_path)
        .env("SOURDAW_TEST_PLUGIN_LINGER_PID_FILE", &pid_file)
        .env("SOURDAW_TEST_PLUGIN_LINGER_SETSID", "1")
        .env("SOURDAW_TEST_PLUGIN_LINGER_MARKER", &marker)
        .env_remove(SCAN_PARENT_PID_ENV)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    let status = run_bounded_in(
        &HelperRegistry::new(),
        &TreeSupervisorLaunch::TestEntry,
        &mut command,
        WORKER_TIMEOUT,
    )
    .expect("the helper should exit within its bound");
    let lingering = read_pid_within(&pid_file, Duration::ZERO)
        .expect("the plugin writes its child's pid before the helper answers");
    stragglers.pids.push(lingering);

    assert_eq!(status.code(), Some(0), "the helper must exit cleanly");
    assert!(
        process_has_exited_within(lingering, Duration::from_secs(2)),
        "the setsid child {lingering} outlived its cleanly exited helper"
    );
    assert!(!marker.exists(), "the setsid child ran to completion");
}

/// This test binary's tree supervisor: the real supervisor entry, handed
/// the helper's command line by environment because the test harness
/// would refuse the supervisor marker as an unknown option.
#[test]
fn tree_supervisor_child() {
    let Some(line) = std::env::var_os(TEST_TREE_SUPERVISOR_ARGV_ENV) else {
        return;
    };
    let line: Vec<String> = serde_json::from_str(&line.to_string_lossy())
        .expect("the helper's command line is a JSON string list");
    let arguments = [
        OsString::from("sourdaw-tree-supervisor-child"),
        OsString::from(TREE_SUPERVISOR_ARGUMENT),
    ]
    .into_iter()
    .chain(line.into_iter().map(OsString::from));
    std::process::exit(run_from_args(arguments).unwrap_or(2));
}

#[test]
fn the_tree_supervisor_marker_takes_the_helpers_whole_command_line() {
    let arguments = args(&[
        "/helper",
        TREE_SUPERVISOR_ARGUMENT,
        "/helper",
        WORKER_ARGUMENT,
        "clap",
        "/p.clap",
        "/out.json",
    ]);
    assert_eq!(
        worker_role(&arguments),
        Some(WorkerRole::SuperviseTree {
            helper: &arguments[2..]
        })
    );
    assert_eq!(
        worker_role(&args(&["/helper", TREE_SUPERVISOR_ARGUMENT])),
        Some(WorkerRole::Malformed)
    );
    let named_like_the_marker = args(&[
        "/helper",
        WORKER_ARGUMENT,
        "clap",
        TREE_SUPERVISOR_ARGUMENT,
        "/out.json",
    ]);
    assert!(
        matches!(
            worker_role(&named_like_the_marker),
            Some(WorkerRole::Extract { .. })
        ),
        "a plugin path spelling the marker must not turn a helper into a supervisor"
    );
}

/// The exit the application reads is the helper's own, code or signal,
/// and a helper the supervisor could not start is the application's
/// refusal, as it was when the application started helpers itself.
#[cfg(unix)]
#[test]
fn the_tree_supervisor_relays_its_helpers_exit_exactly() {
    use std::os::unix::process::ExitStatusExt;

    let mut exits = Command::new("sh");
    exits.args(["-c", "exit 7"]);
    let status = run_bounded(&mut exits, WORKER_TIMEOUT).expect("the helper should exit");
    assert_eq!(status.code(), Some(7));

    let mut aborts = Command::new("sh");
    aborts.args(["-c", "kill -ABRT $$"]);
    let status = run_bounded(&mut aborts, WORKER_TIMEOUT).expect("the helper should die");
    assert_eq!(status.signal(), Some(libc::SIGABRT), "{status:?}");

    let mut missing = Command::new("/nonexistent/sourdaw-scan-helper");
    let refusal = run_bounded(&mut missing, WORKER_TIMEOUT)
        .expect_err("a helper that cannot start is refused");
    assert!(
        matches!(&refusal, ScanFailure::HelperUnstartable { .. }),
        "{refusal}"
    );
    assert!(
        refusal
            .to_string()
            .starts_with("Cannot start plugin scan helper: "),
        "{refusal}"
    );
    assert!(!refusal.is_process_failure(), "{refusal}");
    assert!(!refusal.is_response_limit_refusal(), "{refusal}");
}

#[cfg(unix)]
#[test]
fn only_a_supervisor_that_never_reached_its_spawn_refuses() {
    for report in [&b"P\n"[..], b"P\nR4242\n", b"P\nR4242\nD\n"] {
        assert_eq!(
            tree_report_refusal(&parse_tree_report(report)),
            None,
            "{}",
            String::from_utf8_lossy(report)
        );
    }
    let cases: [(&[u8], &str, ScanFailure); 4] = [
        (
            b"",
            "Plugin scan tree supervisor ended before it started a helper",
            ScanFailure::SupervisorEndedEarly,
        ),
        (
            b"X\n",
            "Plugin scan tree supervisor ended before it started a helper",
            ScanFailure::SupervisorEndedEarly,
        ),
        (
            b"P\nFno such file\n",
            "Cannot start plugin scan helper: no such file",
            ScanFailure::HelperUnstartable {
                cause: "no such file".to_string(),
            },
        ),
        (
            b"P\nR4242\nUgone\nD\n",
            "Cannot observe plugin scan helper: gone",
            ScanFailure::HelperUnobservable {
                cause: "gone".to_string(),
            },
        ),
    ];
    for (report, message, variant) in cases {
        let refusal = tree_report_refusal(&parse_tree_report(report))
            .expect("a supervisor that never reached its spawn refuses");
        assert_eq!(refusal, variant);
        assert_eq!(refusal.to_string(), message);
        assert!(!refusal.is_process_failure(), "{message}");
    }
}

#[cfg(unix)]
#[test]
fn a_report_names_its_helper_and_whether_the_supervisor_finished() {
    assert_eq!(
        parse_tree_report(b"P\nR4242\n"),
        TreeReport {
            spawning: true,
            helper: Some(4242),
            ..TreeReport::default()
        }
    );
    assert!(parse_tree_report(b"P\nR4242\nD\n").done);
    assert_eq!(parse_tree_report(b"P\nR1\n").helper, None);
    assert_eq!(parse_tree_report(b"P\nRx\n").helper, None);
}

/// A plugin that kills its tree supervisor before the supervisor reports
/// the start must still quarantine, as a helper killed on its own always
/// did: the supervisor's death after its spawning record is the plugin's
/// process failure, never the application's refusal.
#[cfg(unix)]
#[test]
fn a_supervisor_killed_right_after_its_spawn_quarantines() {
    let env = BTreeMap::from([(
        TEST_TREE_SUPERVISOR_DIES_AFTER_SPAWN_ENV.to_string(),
        "1".to_string(),
    )]);
    let error = scan_descriptor_through(
        real_worker_launcher(env),
        Path::new("/nonexistent/sourdaw-killed-supervisor.clap"),
    )
    .expect_err("a scan whose supervisor died cannot answer");

    assert!(
        matches!(error, ScanFailure::ExitedUnsuccessfully { .. }),
        "{error}"
    );
    assert!(error.is_process_failure());
}

/// A plugin forks a child, the child leaves the helper's group with
/// `setsid`, and the plugin then ends the helper by `then` before the
/// helper's own sweep can run. Returns the scan's answer and the child.
#[cfg(unix)]
fn scan_leaving_a_setsid_child(
    test_name: &str,
    then: &str,
) -> (
    Result<Vec<ScannedDescriptor>, ScanFailure>,
    i32,
    Stragglers,
    PathBuf,
) {
    let fixture = build_hostile_clap(test_name);
    let scratch =
        std::env::temp_dir().join(format!("sourdaw-{test_name}-{}", uuid::Uuid::new_v4()));
    let pid_file = scratch.with_extension("pid");
    let marker = scratch.with_extension("marker");
    let mut stragglers = Stragglers::cleaning(vec![pid_file.clone(), marker.clone()]);
    let env = BTreeMap::from([
        (
            "SOURDAW_TEST_PLUGIN_LINGER_PID_FILE".to_string(),
            pid_file.display().to_string(),
        ),
        (
            "SOURDAW_TEST_PLUGIN_LINGER_SETSID".to_string(),
            "1".to_string(),
        ),
        (
            "SOURDAW_TEST_PLUGIN_LINGER_MARKER".to_string(),
            marker.display().to_string(),
        ),
        (
            "SOURDAW_TEST_PLUGIN_LINGER_THEN".to_string(),
            then.to_string(),
        ),
    ]);
    let result = scan_descriptor_through(real_worker_launcher(env), &fixture.plugin_path);
    let lingering = read_pid_within(&pid_file, Duration::ZERO)
        .expect("the plugin writes its child's pid before it ends the helper");
    stragglers.pids.push(lingering);
    (result, lingering, stragglers, marker)
}

/// The helper's own sweep never runs when the plugin aborts it; the tree
/// supervisor's sweep after the helper's exit is what ends the child.
#[cfg(unix)]
#[test]
fn a_plugin_that_aborts_leaves_no_setsid_child_behind() {
    let (result, lingering, _stragglers, marker) =
        scan_leaving_a_setsid_child("abort-setsid", "abort");

    assert!(
        matches!(result, Err(ScanFailure::ExitedUnsuccessfully { .. })),
        "an aborting plugin is a crash: {:?}",
        result.as_ref().err()
    );
    assert!(
        process_has_exited_within(lingering, Duration::from_secs(2)),
        "the setsid child {lingering} outlived its aborted helper"
    );
    assert!(!marker.exists(), "the setsid child ran to completion");
}

/// The same for a plugin that exits 0 from inside its entry point: the
/// helper leaves no response, which reads as it always has.
#[cfg(unix)]
#[test]
fn a_plugin_that_exits_leaves_no_setsid_child_behind() {
    let (result, lingering, _stragglers, marker) = scan_leaving_a_setsid_child("exit-setsid", "0");

    assert!(
        matches!(&result, Err(failure @ ScanFailure::NoResponse { .. })
                if failure.to_string().starts_with("Plugin scan helper returned no metadata: ")),
        "a helper that exits 0 without answering returned nothing: {:?}",
        result.as_ref().err()
    );
    assert!(
        process_has_exited_within(lingering, Duration::from_secs(2)),
        "the setsid child {lingering} outlived its exited helper"
    );
    assert!(!marker.exists(), "the setsid child ran to completion");
}

/// #7122: a plugin that dies right after forking its `setsid` child
/// leaves no tick for the macOS supervisor's walk to record the child
/// in, and with no subreaper there the child is out of every later walk.
/// The application's sweep by the scan's tree token is what ends it.
/// This case discriminates on macOS only: on Linux the supervisor is the
/// tree's subreaper and reaps the child itself, and only
/// `a_plugin_that_kills_its_supervisor_leaves_no_setsid_child_behind`
/// needs the sweep there.
#[cfg(unix)]
#[test]
fn a_plugin_that_aborts_at_once_leaves_no_setsid_child_behind() {
    let (result, lingering, _stragglers, marker) =
        scan_leaving_a_setsid_child("abort-now-setsid", "now-abort");

    assert!(
        matches!(result, Err(ScanFailure::ExitedUnsuccessfully { .. })),
        "an aborting plugin is a crash: {:?}",
        result.as_ref().err()
    );
    assert!(
        process_has_exited_within(lingering, Duration::from_secs(2)),
        "the setsid child {lingering} outlived its helper, aborted at once"
    );
    assert!(!marker.exists(), "the setsid child ran to completion");
}

/// The same for a plugin that exits 0 at once from its entry point, and
/// likewise discriminating on macOS only.
#[cfg(unix)]
#[test]
fn a_plugin_that_exits_at_once_leaves_no_setsid_child_behind() {
    let (result, lingering, _stragglers, marker) =
        scan_leaving_a_setsid_child("exit-now-setsid", "now-0");

    assert!(
        matches!(&result, Err(ScanFailure::NoResponse { .. })),
        "a helper that exits 0 without answering returned nothing: {:?}",
        result.as_ref().err()
    );
    assert!(
        process_has_exited_within(lingering, Duration::from_secs(2)),
        "the setsid child {lingering} outlived its helper, exited at once"
    );
    assert!(!marker.exists(), "the setsid child ran to completion");
}

/// #7122: a plugin that kills its tree supervisor takes the supervisor's
/// end path with it, and its `setsid` child has reparented past the dead
/// supervisor, out of the application's group kill. The scan still
/// quarantines, and the application's sweep by the scan's tree token
/// ends the child.
#[cfg(unix)]
#[test]
fn a_plugin_that_kills_its_supervisor_leaves_no_setsid_child_behind() {
    let (result, lingering, _stragglers, marker) =
        scan_leaving_a_setsid_child("kill-parent-setsid", "now-kill-parent");

    assert!(
        result.as_ref().is_err_and(ScanFailure::is_process_failure),
        "a plugin that kills its supervisor is a process failure: {:?}",
        result.as_ref().err()
    );
    assert!(
        process_has_exited_within(lingering, Duration::from_secs(2)),
        "the setsid child {lingering} outlived its killed supervisor"
    );
    assert!(!marker.exists(), "the setsid child ran to completion");
}

/// The environment is read past the argument count the record declares,
/// so an argument shaped like the token is never taken for it, and a
/// record shorter than it declares has none.
#[test]
fn a_process_argument_record_yields_only_its_environment() {
    let mut record = 2_i32.to_ne_bytes().to_vec();
    record.extend_from_slice(b"/bin/helper\0\0\0\0helper\0A=argument\0A=1\0B=2\0\0junk\0");
    assert_eq!(
        procargs_environment(&record),
        Some(vec![&b"A=1"[..], &b"B=2"[..]])
    );

    let mut short = 3_i32.to_ne_bytes().to_vec();
    short.extend_from_slice(b"/bin/helper\0\0helper\0A=1");
    assert_eq!(procargs_environment(&short), None);
    assert_eq!(procargs_environment(b"\x01\0"), None);
    assert_eq!(procargs_environment(&(-1_i32).to_ne_bytes()), None);
}

/// #7122: an orphaned tree wider than one sweep's process cap is still
/// killed to its last process, because the supervisor repeats its sweep,
/// reaping between passes, until no child is left. Every child execs
/// with an empty environment, so it carries no tree token and only the
/// supervisor's subreaper loop can reach it. Mutation this catches:
/// [`reap_adopted_tree`] sweeping once.
#[cfg(target_os = "linux")]
#[test]
fn an_orphaned_tree_past_the_sweep_cap_is_killed_to_its_last_process() {
    let fixture = build_hostile_clap("past-sweep-cap");
    let pid_file = std::env::temp_dir().join(format!(
        "sourdaw-past-sweep-cap-{}.pids",
        uuid::Uuid::new_v4()
    ));
    let mut stragglers = Stragglers::cleaning(vec![pid_file.clone()]);
    let count = DESCENDANT_SWEEP_MAX_PROCESSES * 3;
    let env = BTreeMap::from([
        (
            "SOURDAW_TEST_PLUGIN_BARE_CHILDREN_PID_FILE".to_string(),
            pid_file.display().to_string(),
        ),
        (
            "SOURDAW_TEST_PLUGIN_BARE_CHILDREN".to_string(),
            count.to_string(),
        ),
    ]);
    let result = scan_descriptor_through(real_worker_launcher(env), &fixture.plugin_path);
    let children: Vec<i32> = fs::read_to_string(&pid_file)
        .expect("the plugin writes its children's pids before it aborts")
        .lines()
        .filter_map(|pid| pid.parse().ok())
        .filter(|pid| *pid > 0)
        .collect();
    stragglers.pids.extend(&children);

    assert!(
        matches!(result, Err(ScanFailure::ExitedUnsuccessfully { .. })),
        "an aborting plugin is a crash: {:?}",
        result.as_ref().err()
    );
    assert_eq!(children.len(), count, "every fork must succeed");
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut survivors = children;
    loop {
        survivors.retain(|pid| !process_has_exited_within(*pid, Duration::ZERO));
        if survivors.is_empty() || Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        survivors.is_empty(),
        "{} of {count} orphans outlived the supervisor's sweep",
        survivors.len()
    );
}

#[cfg(unix)]
const LINGERING_SPAWNER_PLUGIN_ENV: &str = "SOURDAW_TEST_LINGERING_SPAWNER_PLUGIN";

/// The stand-in spawner for a scan whose plugin leaves a `setsid` child
/// and hangs. The test kills this process.
#[cfg(unix)]
#[test]
fn lingering_spawner_child() {
    let Some(plugin_path) = std::env::var_os(LINGERING_SPAWNER_PLUGIN_ENV) else {
        return;
    };
    let _ = scan_descriptor_through(
        real_worker_launcher(BTreeMap::new()),
        Path::new(&plugin_path),
    );
}

/// The application killed outright mid-scan: the helper hangs and its
/// parent, the tree supervisor, is alive, so the helper's own ties hold
/// until its deadline, far past the window. The supervisor's socket
/// end-of-file is what ends the helper and its `setsid` child.
#[cfg(unix)]
#[test]
fn a_killed_spawner_leaves_no_setsid_child_behind() {
    let fixture = build_hostile_clap("spawner-setsid");
    let scratch =
        std::env::temp_dir().join(format!("sourdaw-spawner-setsid-{}", uuid::Uuid::new_v4()));
    let pid_file = scratch.with_extension("pid");
    let marker = scratch.with_extension("marker");
    let mut stragglers = Stragglers::cleaning(vec![pid_file.clone(), marker.clone()]);
    let spawner = Command::new(std::env::current_exe().expect("test executable should exist"))
        .arg("--exact")
        .arg("host::plugin_scan_worker::tests::tree_supervisor::lingering_spawner_child")
        .env(LINGERING_SPAWNER_PLUGIN_ENV, &fixture.plugin_path)
        .env("SOURDAW_TEST_PLUGIN_LINGER_PID_FILE", &pid_file)
        .env("SOURDAW_TEST_PLUGIN_LINGER_SETSID", "1")
        .env("SOURDAW_TEST_PLUGIN_LINGER_MARKER", &marker)
        .env("SOURDAW_TEST_PLUGIN_LINGER_THEN", "hang")
        .env_remove(SCAN_PARENT_PID_ENV)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("the stand-in spawner should start");
    let spawner_pid = i32::try_from(spawner.id()).expect("a pid fits an i32");
    stragglers.children.push(spawner);

    let lingering = read_pid_within(&pid_file, Duration::from_secs(10))
        .expect("the plugin should fork its setsid child and record its pid");
    stragglers.pids.push(lingering);
    assert!(
        !process_is_gone_within(lingering, Duration::from_millis(300)),
        "the setsid child {lingering} must be running before its spawner dies"
    );

    // SAFETY: kill takes plain values; the spawner is this test's child.
    assert_eq!(unsafe { libc::kill(spawner_pid, libc::SIGKILL) }, 0);
    for child in &mut stragglers.children {
        let _ = child.wait();
    }

    assert!(
        process_has_exited_within(lingering, Duration::from_secs(3)),
        "the setsid child {lingering} outlived its killed spawner"
    );
    assert!(!marker.exists(), "the setsid child ran to completion");
}

/// A tree supervisor killed from outside the application's control — an
/// outside `SIGKILL`, the OOM killer, a plugin killing its parent — takes
/// the helper's whole group with it: the helper runs no watchdog, and
/// the child it forked into its group is reached only by the
/// application's group kill on reaping a supervisor that never finished
/// ([`kill_orphaned_helper_group`]). A `setsid` child of such a tree is
/// the token sweep's to end
/// (`a_plugin_that_kills_its_supervisor_leaves_no_setsid_child_behind`).
#[cfg(unix)]
#[test]
fn a_killed_tree_supervisor_takes_its_helpers_group_with_it() {
    let scratch =
        std::env::temp_dir().join(format!("sourdaw-killed-tree-{}", uuid::Uuid::new_v4()));
    let parent_file = scratch.with_extension("parent");
    let helper_file = scratch.with_extension("helper");
    let grouped_file = scratch.with_extension("grouped");
    let mut stragglers = Stragglers::cleaning(vec![
        parent_file.clone(),
        helper_file.clone(),
        grouped_file.clone(),
    ]);
    let (parent_path, helper_path, grouped_path) = (
        parent_file.clone(),
        helper_file.clone(),
        grouped_file.clone(),
    );
    std::thread::spawn(move || {
        let mut command = Command::new("sh");
        command
            .args([
                "-c",
                "sleep 30 & echo $! > \"$2\"; echo $PPID > \"$0\"; echo $$ > \"$1\"; \
                     exec sleep 30",
            ])
            .arg(&parent_path)
            .arg(&helper_path)
            .arg(&grouped_path);
        let _ = run_bounded_in(
            &HelperRegistry::new(),
            &TreeSupervisorLaunch::TestEntry,
            &mut command,
            WORKER_TIMEOUT,
        );
    });
    let helper = read_pid_within(&helper_file, Duration::from_secs(10))
        .expect("the plain helper should start and write its pid");
    stragglers.pids.push(helper);
    let grouped = read_pid_within(&grouped_file, Duration::from_secs(1))
        .expect("the plain helper writes its grouped child's pid first");
    stragglers.pids.push(grouped);
    let supervisor = read_pid_within(&parent_file, Duration::from_secs(1))
        .expect("the plain helper writes its parent's pid before its own");

    // SAFETY: kill takes plain values; the supervisor is this test's
    // child, unreaped until the scan thread reaps it.
    assert_eq!(unsafe { libc::kill(supervisor, libc::SIGKILL) }, 0);

    assert!(
        process_has_exited_within(grouped, Duration::from_secs(3)),
        "the helper's grouped child {grouped} outlived its killed tree supervisor"
    );
    assert!(
        process_has_exited_within(helper, Duration::from_secs(3)),
        "plain helper {helper} outlived its killed tree supervisor"
    );
}

/// A tree supervisor that dies inside the release grace, before its own
/// end path, leaves the helper's group to the application on the
/// timeout path too; the scan still answers that it timed out.
#[cfg(unix)]
#[test]
fn a_supervisor_killed_while_released_at_the_bound_takes_its_helpers_group_with_it() {
    let scratch =
        std::env::temp_dir().join(format!("sourdaw-released-tree-{}", uuid::Uuid::new_v4()));
    let helper_file = scratch.with_extension("helper");
    let grouped_file = scratch.with_extension("grouped");
    let mut stragglers = Stragglers::cleaning(vec![helper_file.clone(), grouped_file.clone()]);
    let mut command = Command::new("sh");
    command
        .args([
            "-c",
            "sleep 30 & echo $! > \"$1\"; echo $$ > \"$0\"; exec sleep 30",
        ])
        .arg(&helper_file)
        .arg(&grouped_file)
        .env(TEST_TREE_SUPERVISOR_DIES_ON_RELEASE_ENV, "1");

    let result = run_bounded(&mut command, Duration::from_secs(1));

    if let Some(helper) = read_pid_within(&helper_file, Duration::ZERO) {
        stragglers.pids.push(helper);
    }
    let grouped = read_pid_within(&grouped_file, Duration::ZERO)
        .expect("the helper writes its grouped child's pid within the bound");
    stragglers.pids.push(grouped);
    assert!(
        matches!(result, Err(ScanFailure::TimedOut)),
        "a scan that reached its bound timed out: {result:?}"
    );
    assert!(
        process_has_exited_within(grouped, Duration::from_secs(2)),
        "the helper's grouped child {grouped} outlived its supervisor's death at the bound"
    );
}
