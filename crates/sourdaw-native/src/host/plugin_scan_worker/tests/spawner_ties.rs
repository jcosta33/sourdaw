//! Helper lifetime tied to its spawner, deadline and stop sweeps..

use super::support::*;
use super::*;

const ORPHAN_SPAWNER_PLUGIN_ENV: &str = "SOURDAW_TEST_ORPHAN_SPAWNER_PLUGIN";

const ORPHAN_HELPER_MARKER_ENV: &str = "SOURDAW_TEST_ORPHAN_HELPER";

const ORPHAN_HELPER_PID_FILE_ENV: &str = "SOURDAW_TEST_ORPHAN_HELPER_PID_FILE";

const DEADLINE_CHILD_MARKER_ENV: &str = "SOURDAW_TEST_DEADLINE_WATCHDOG_CHILD";

const PLAIN_SPAWNER_PID_FILE_ENV: &str = "SOURDAW_TEST_PLAIN_SPAWNER_HELPER_PID_FILE";

const PLAIN_SPAWNER_HELPER_LEAVES_GROUP_ENV: &str = "SOURDAW_TEST_PLAIN_SPAWNER_LEAVES_GROUP";

/// The [`PLAIN_SPAWNER_HELPER_LEAVES_GROUP_ENV`] value for a helper that
/// also holds a stopped member in the supervisor's group.
const STOPPED_MEMBER: &str = "stopped-member";

/// The stand-in spawner for the Linux kernel tie: runs a plain `sh`
/// helper, which arms no watchdog, through the real bounded spawn. The
/// test kills this process.
#[test]
fn plain_helper_spawner_child() {
    let Some(pid_file) = std::env::var_os(PLAIN_SPAWNER_PID_FILE_ENV) else {
        return;
    };
    let mut command = match std::env::var(PLAIN_SPAWNER_HELPER_LEAVES_GROUP_ENV).as_deref() {
        Ok(STOPPED_MEMBER) => {
            let mut perl = Command::new("perl");
            // As below, and before its pid is written it holds a forked
            // member of the supervisor's group stopped, so killing the
            // spawner orphans a group with a stopped member and the
            // kernel hangs the whole group up.
            perl.args([
                "-MPOSIX",
                "-e",
                "$SIG{HUP} = 'IGNORE'; setpgrp(0, getppid()) or die; \
                     my $m = fork; if (!$m) { kill('STOP', $$); sleep 30; exit 0 } \
                     waitpid($m, POSIX::WUNTRACED) == $m or die; \
                     open(F, '>', \"$ARGV[0].member\"); print F $m; close(F); \
                     open(F, '>', $ARGV[0]); print F $$; close(F); sleep 30",
            ]);
            perl
        }
        Ok(_) => {
            let mut perl = Command::new("perl");
            // Joins the supervisor's group, so only its own pid still
            // names it. It ignores SIGHUP, as a plugin can: killing the
            // spawner orphans that group, and a member already stopped
            // would otherwise bring the kernel's hangup down on the
            // helper.
            perl.args([
                    "-e",
                    "$SIG{HUP} = 'IGNORE'; setpgrp(0, getppid()) or die; open(F, '>', $ARGV[0]); print F $$; close(F); sleep 30",
                ]);
            perl
        }
        Err(_) => {
            let mut sh = Command::new("sh");
            sh.args(["-c", "echo $$ > \"$0\"; exec sleep 30"]);
            sh
        }
    };
    command.arg(pid_file);
    let _ = run_bounded_in(
        &HelperRegistry::new(),
        &TreeSupervisorLaunch::TestEntry,
        &mut command,
        WORKER_TIMEOUT,
    );
}

/// Only the tree supervisor can end this helper inside the window, on its
/// socket's end-of-file: the helper runs no watchdog, the spawner's own
/// bound dies with the spawner, and the supervisor, the helper's parent,
/// is alive, so no parent-death signal fires.
#[cfg(unix)]
#[test]
fn a_killed_spawner_takes_a_plain_helper_with_it() {
    let (helper, _stragglers) = plain_helper_of_a_killed_spawner(None);

    assert!(
        process_has_exited_within(helper, Duration::from_secs(3)),
        "plain helper {helper} outlived its killed spawner"
    );
}

/// The helper's group no longer names it, so only a signal to its own
/// pid ends it, and until it ends the supervisor cannot reap it.
#[cfg(unix)]
#[test]
fn a_killed_spawner_takes_a_helper_that_left_its_group_with_it() {
    let (helper, _stragglers) = plain_helper_of_a_killed_spawner(Some("1"));

    assert!(
        process_has_exited_within(helper, Duration::from_secs(3)),
        "helper {helper} that left its group outlived its killed spawner"
    );
}

/// Killing the spawner orphans the supervisor's group while a member of
/// it is stopped, so the kernel sends the whole group SIGHUP and
/// SIGCONT. The supervisor must survive the hangup to end the helper,
/// which ignores it.
#[cfg(unix)]
#[test]
fn a_hangup_of_the_supervisors_group_still_ends_the_helper() {
    let (helper, _stragglers) = plain_helper_of_a_killed_spawner(Some(STOPPED_MEMBER));

    assert!(
        process_has_exited_within(helper, Duration::from_secs(3)),
        "helper {helper} outlived a hangup of its supervisor's group"
    );
}

/// Start [`plain_helper_spawner_child`], wait for its helper, kill the
/// spawner and return the helper's pid with the cleanup that still ends
/// the helper if an assertion fails; the caller holds it past its
/// assertions.
#[cfg(unix)]
fn plain_helper_of_a_killed_spawner(leaves_group: Option<&str>) -> (i32, Stragglers) {
    let pid_file =
        std::env::temp_dir().join(format!("sourdaw-plain-helper-{}", uuid::Uuid::new_v4()));
    let member_file = PathBuf::from(format!("{}.member", pid_file.display()));
    let mut stragglers = Stragglers::cleaning(vec![pid_file.clone(), member_file.clone()]);
    let mut spawner = Command::new(std::env::current_exe().expect("test executable should exist"));
    spawner
        .arg("--exact")
        .arg("host::plugin_scan_worker::tests::spawner_ties::plain_helper_spawner_child")
        .env(PLAIN_SPAWNER_PID_FILE_ENV, &pid_file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(mode) = leaves_group {
        spawner.env(PLAIN_SPAWNER_HELPER_LEAVES_GROUP_ENV, mode);
    }
    let spawner = spawner.spawn().expect("the stand-in spawner should start");
    let spawner_pid = i32::try_from(spawner.id()).expect("a pid fits an i32");
    stragglers.children.push(spawner);

    let helper = read_pid_within(&pid_file, Duration::from_secs(10))
        .expect("the plain helper should start and write its pid");
    stragglers.pids.push(helper);
    // Written before the helper's own pid, when the helper forked one.
    if let Some(member) = read_pid_within(&member_file, Duration::ZERO) {
        stragglers.pids.push(member);
    }

    // SAFETY: kill takes plain values; the spawner is this test's child.
    assert_eq!(unsafe { libc::kill(spawner_pid, libc::SIGKILL) }, 0);
    for child in &mut stragglers.children {
        let _ = child.wait();
    }
    (helper, stragglers)
}

/// The stand-in spawner: scans the hanging fixture through the real
/// `scan_worker_with`, so the helper is launched exactly as production
/// launches it, parent pid and all. The test kills this process.
#[test]
fn orphan_spawner_child() {
    let Some(plugin_path) = std::env::var_os(ORPHAN_SPAWNER_PLUGIN_ENV) else {
        return;
    };
    let launcher = ScanWorkerCommand {
        program: std::env::current_exe().expect("test executable should exist"),
        // `--` hands the worker arguments to libtest as extra filters,
        // which match no test, rather than as unknown options.
        args: vec![
            "--exact".to_string(),
            "host::plugin_scan_worker::tests::spawner_ties::orphan_helper_child".to_string(),
            "--".to_string(),
        ],
        env: BTreeMap::from([
            ("SOURDAW_TEST_PLUGIN_HANG".to_string(), "1".to_string()),
            (ORPHAN_HELPER_MARKER_ENV.to_string(), "1".to_string()),
        ]),
    };
    let request = HelperRequest {
        format: PluginFormat::Clap,
        path: Path::new(&plugin_path),
        plugin_id: None,
        worker_argument: WORKER_ARGUMENT,
    };
    let _ = scan_worker_with::<Vec<ScannedDescriptor>>(
        &launcher,
        &TreeSupervisorLaunch::TestEntry,
        &PinnedResponseStorage,
        &request,
        WORKER_TIMEOUT,
        None,
    );
}

/// The stand-in helper: the real worker entry, whose plugin hangs in its
/// entry point and never returns.
#[test]
fn orphan_helper_child() {
    if std::env::var_os(ORPHAN_HELPER_MARKER_ENV).is_none() {
        return;
    }
    let pid_file = PathBuf::from(
        std::env::var_os(ORPHAN_HELPER_PID_FILE_ENV)
            .expect("the orphan helper needs a pid file to write"),
    );
    let staged = pid_file.with_extension("partial");
    fs::write(&staged, std::process::id().to_string()).expect("the pid should be written");
    fs::rename(&staged, &pid_file).expect("the pid file should be published");
    let _ = run_from_process_args();
    panic!("the hanging fixture should never return");
}

/// The defect itself: a spawner killed outright — no stop, no group kill —
/// must not leave its helper spinning. The window is far below both the
/// spawner's bound and the helper's own deadline, so neither of those can
/// end the helper inside it. What does is the tree supervisor's socket,
/// pinned on its own by `a_killed_spawner_takes_a_plain_helper_with_it`;
/// the supervisor's own death is pinned by
/// `a_killed_tree_supervisor_takes_its_helpers_group_with_it`.
#[cfg(unix)]
#[test]
fn a_helper_does_not_outlive_its_killed_spawner() {
    let fixture = build_hostile_clap("orphan");
    let pid_file =
        std::env::temp_dir().join(format!("sourdaw-orphan-helper-{}", uuid::Uuid::new_v4()));
    let mut stragglers =
        Stragglers::cleaning(vec![pid_file.clone(), pid_file.with_extension("partial")]);
    let spawner = Command::new(std::env::current_exe().expect("test executable should exist"))
        .arg("--exact")
        .arg("host::plugin_scan_worker::tests::spawner_ties::orphan_spawner_child")
        .env(ORPHAN_SPAWNER_PLUGIN_ENV, &fixture.plugin_path)
        .env(ORPHAN_HELPER_PID_FILE_ENV, &pid_file)
        .env_remove(SCAN_PARENT_PID_ENV)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("the stand-in spawner should start");
    let spawner_pid = i32::try_from(spawner.id()).expect("a pid fits an i32");
    stragglers.children.push(spawner);

    let helper = read_pid_within(&pid_file, Duration::from_secs(10))
        .expect("the stand-in helper should start and write its pid");
    stragglers.pids.push(helper);
    assert!(
        !process_is_gone_within(helper, Duration::from_millis(500)),
        "the helper {helper} must be hung in the fixture before its spawner dies"
    );

    // SAFETY: kill takes plain values; the spawner is this test's child.
    assert_eq!(unsafe { libc::kill(spawner_pid, libc::SIGKILL) }, 0);
    for child in &mut stragglers.children {
        let _ = child.wait();
    }

    assert!(
        process_has_exited_within(helper, Duration::from_secs(3)),
        "helper {helper} outlived its killed spawner"
    );
}

/// The stand-in for a plugin that never yields: the real watchdog armed
/// with a short deadline, then a spin no check between calls could break.
#[test]
fn deadline_watchdog_child() {
    if std::env::var_os(DEADLINE_CHILD_MARKER_ENV).is_none() {
        return;
    }
    arm_helper_watchdog(Duration::from_millis(300));
    loop {
        std::hint::spin_loop();
    }
}

#[test]
fn a_helper_that_never_yields_ends_at_its_own_deadline() {
    let mut child = Command::new(std::env::current_exe().expect("test executable should exist"))
        .arg("--exact")
        .arg("host::plugin_scan_worker::tests::spawner_ties::deadline_watchdog_child")
        .env(DEADLINE_CHILD_MARKER_ENV, "1")
        .env_remove(SCAN_PARENT_PID_ENV)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("the spinning stand-in should start");

    let status = exit_status_within(&mut child, Duration::from_secs(5));
    if status.is_none() {
        let _ = child.kill();
        let _ = child.wait();
    }

    assert_eq!(
        status.and_then(|status| status.code()),
        Some(HELPER_DEADLINE_EXIT_CODE),
        "the spinning helper must end itself at its deadline"
    );
}

const GROUP_HELPER_PLUGIN_ENV: &str = "SOURDAW_TEST_GROUP_HELPER_PLUGIN";

/// The real worker entry over a plugin that forks a spinning child and
/// then hangs, with the deadline shortened for this child only.
#[test]
fn group_deadline_helper_child() {
    let Some(plugin_path) = std::env::var_os(GROUP_HELPER_PLUGIN_ENV) else {
        return;
    };
    let response_path =
        std::env::temp_dir().join(format!("sourdaw-group-helper-{}", uuid::Uuid::new_v4()));
    let _ = run_from_args([
        OsString::from("sourdaw-group-helper-child"),
        OsString::from(WORKER_ARGUMENT),
        OsString::from(PluginFormat::Clap.wire_name()),
        plugin_path,
        response_path.into_os_string(),
    ]);
    panic!("the forking fixture should never return");
}

/// A helper's deadline ends its whole process group, so a child the
/// plugin forked cannot keep spinning after the helper is gone.
#[cfg(unix)]
#[test]
fn a_helper_deadline_also_ends_the_plugins_forked_child() {
    use std::os::unix::process::{CommandExt, ExitStatusExt};

    let fixture = build_hostile_clap("fork");
    let fork_pid_file =
        std::env::temp_dir().join(format!("sourdaw-forked-child-{}", uuid::Uuid::new_v4()));
    let mut stragglers = Stragglers::cleaning(vec![fork_pid_file.clone()]);
    let mut helper = Command::new(std::env::current_exe().expect("test executable should exist"));
    helper
        .arg("--exact")
        .arg("host::plugin_scan_worker::tests::spawner_ties::group_deadline_helper_child")
        .env(GROUP_HELPER_PLUGIN_ENV, &fixture.plugin_path)
        .env("SOURDAW_TEST_PLUGIN_FORK_PID_FILE", &fork_pid_file)
        .env(TEST_HELPER_DEADLINE_MS_ENV, "1000")
        .env_remove(SCAN_PARENT_PID_ENV)
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    stragglers
        .children
        .push(helper.spawn().expect("the forking helper should start"));

    let forked = read_pid_within(&fork_pid_file, Duration::from_secs(10))
        .expect("the plugin should fork its child and record its pid");
    stragglers.pids.push(forked);
    let status = stragglers
        .children
        .first_mut()
        .and_then(|child| exit_status_within(child, Duration::from_secs(5)));

    // The group kill and the `_exit` after it race for the helper itself,
    // so either end is the deadline's; the forked child is the proof.
    assert!(
        status.is_some_and(|status| status.signal() == Some(libc::SIGKILL)
            || status.code() == Some(HELPER_DEADLINE_EXIT_CODE)),
        "the helper must end at its deadline: {status:?}"
    );
    assert!(
        process_has_exited_within(forked, Duration::from_secs(2)),
        "the plugin's forked child {forked} outlived its helper"
    );
}

const RETURNING_HELPER_MARKER_ENV: &str = "SOURDAW_TEST_RETURNING_HELPER";

/// The stand-in helper for a plugin that forks a spinning child and then
/// returns: the real worker entry, ended by its own exit code.
#[test]
fn returning_helper_child() {
    if std::env::var_os(RETURNING_HELPER_MARKER_ENV).is_none() {
        return;
    }
    let code = run_from_process_args().expect("the worker arguments name an extraction");
    std::process::exit(code);
}

/// A helper that exits on its own, with no timeout and no stop, still
/// takes its process group with it: the spawner kills the group when it
/// observes the exit, before it reaps the helper.
#[cfg(unix)]
#[test]
fn a_helper_that_returns_leaves_no_forked_child_behind() {
    let fixture = build_hostile_clap("fork-return");
    let fork_pid_file =
        std::env::temp_dir().join(format!("sourdaw-returned-child-{}", uuid::Uuid::new_v4()));
    let mut stragglers = Stragglers::cleaning(vec![fork_pid_file.clone()]);
    let launcher = ScanWorkerCommand {
        program: std::env::current_exe().expect("test executable should exist"),
        // `--` hands the worker arguments to libtest as extra filters,
        // which match no test, rather than as unknown options.
        args: vec![
            "--exact".to_string(),
            "host::plugin_scan_worker::tests::spawner_ties::returning_helper_child".to_string(),
            "--".to_string(),
        ],
        env: BTreeMap::from([
            (RETURNING_HELPER_MARKER_ENV.to_string(), "1".to_string()),
            (
                "SOURDAW_TEST_PLUGIN_FORK_PID_FILE".to_string(),
                fork_pid_file.display().to_string(),
            ),
            (
                "SOURDAW_TEST_PLUGIN_FORK_THEN_RETURN".to_string(),
                "1".to_string(),
            ),
        ]),
    };

    let _ = scan_descriptor_through(launcher, &fixture.plugin_path);

    let forked = read_pid_within(&fork_pid_file, Duration::from_secs(1))
        .expect("the plugin should have forked its child and recorded its pid");
    stragglers.pids.push(forked);
    assert!(
        process_has_exited_within(forked, Duration::from_secs(3)),
        "the plugin's forked child {forked} outlived the helper that returned"
    );
}

#[cfg(unix)]
const MOVED_HELPER_TARGET_GROUP_ENV: &str = "SOURDAW_TEST_MOVED_HELPER_GROUP";

/// Wait for the original group to gain a member, arm the real watchdog,
/// then simulate a plugin moving this helper into another group.
#[cfg(unix)]
#[test]
fn moved_out_helper_child() {
    let Ok(target) = std::env::var(MOVED_HELPER_TARGET_GROUP_ENV) else {
        return;
    };
    let target: libc::pid_t = target
        .parse()
        .expect("the helper needs a group to move into");
    std::io::stdin()
        .read_exact(&mut [0])
        .expect("the runner should release the helper after the group member starts");
    arm_helper_watchdog(Duration::from_secs(1));
    assert_eq!(
        // SAFETY: setpgid takes plain values.
        unsafe { libc::setpgid(0, target) },
        0,
        "the move must succeed"
    );
    loop {
        std::hint::spin_loop();
    }
}

/// A process in the original group but outside the helper's descendant
/// tree can be reached only by the watchdog's remembered group kill.
#[cfg(unix)]
#[test]
fn a_helper_moved_out_of_its_group_still_ends_the_group_it_led() {
    use std::os::unix::process::{CommandExt, ExitStatusExt};

    let mut stragglers = Stragglers::cleaning(Vec::new());
    // SAFETY: getpgrp has no preconditions and cannot fail.
    let runner_group = unsafe { libc::getpgrp() };
    let mut helper = Command::new(std::env::current_exe().expect("test executable should exist"))
        .arg("--exact")
        .arg("host::plugin_scan_worker::tests::spawner_ties::moved_out_helper_child")
        .env(MOVED_HELPER_TARGET_GROUP_ENV, runner_group.to_string())
        .env_remove(SCAN_PARENT_PID_ENV)
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("the stand-in helper should start");
    let helper_group = libc::pid_t::try_from(helper.id()).expect("the helper has a valid pid");
    let mut release = helper.stdin.take().expect("the helper stdin is piped");
    stragglers.children.push(helper);
    let group_member = Command::new("sleep")
        .arg("30")
        .process_group(helper_group)
        .spawn()
        .expect("the runner's child should join the helper's original group");
    stragglers.children.push(group_member);
    release.write_all(b"1").expect("the helper should begin");

    let helper_status = exit_status_within(&mut stragglers.children[0], Duration::from_secs(5));
    assert_eq!(
        helper_status.and_then(|status| status.code()),
        Some(HELPER_DEADLINE_EXIT_CODE),
        "the moved helper must end by its watchdog exit: {helper_status:?}"
    );
    let member_status = exit_status_within(&mut stragglers.children[1], Duration::from_secs(2));
    assert_eq!(
        member_status.and_then(|status| status.signal()),
        Some(libc::SIGKILL),
        "the original group member must end by SIGKILL: {member_status:?}"
    );
}

/// A helper that moved itself out of its group is beyond `kill(-pid)`;
/// stop reaches it through its own pid.
#[cfg(unix)]
#[test]
fn a_stopped_scan_kills_a_helper_that_left_its_group() {
    let registry = std::sync::Arc::new(HelperRegistry::new());
    let pid_file =
        std::env::temp_dir().join(format!("sourdaw-left-group-{}", uuid::Uuid::new_v4()));
    let mut stragglers = Stragglers::cleaning(vec![pid_file.clone()]);
    // SAFETY: getpgrp has no preconditions and cannot fail.
    let runner_group = unsafe { libc::getpgrp() };
    let scanning = std::sync::Arc::clone(&registry);
    let hanging_pid_file = pid_file.clone();
    std::thread::spawn(move || {
        let mut command = Command::new("perl");
        command
                .args([
                    "-e",
                    "setpgrp(0, $ARGV[1]) or die; open(F, '>', $ARGV[0]); print F $$; close(F); sleep 30",
                ])
                .arg(&hanging_pid_file)
                .arg(runner_group.to_string());
        let _ = run_bounded_in(
            &scanning,
            &TreeSupervisorLaunch::TestEntry,
            &mut command,
            WORKER_TIMEOUT,
        );
    });
    // The pid is written only after the helper has left its group.
    let helper = read_pid_within(&pid_file, Duration::from_secs(5))
        .expect("the helper should leave its group and write its pid");
    stragglers.pids.push(helper);

    registry.stop();

    assert!(
        process_has_exited_within(helper, Duration::from_secs(2)),
        "the stopped helper {helper} survived because it left its group"
    );
    stragglers.pids.retain(|pid| *pid != helper);
}

/// A stopped scan's helper forked a child that left every group with
/// `setsid`. Only the walk of the stopped tree reaches that child, and
/// only while the helper lives: on macOS a helper killed first hands it
/// to launchd, out of every walk.
#[cfg(unix)]
#[test]
fn a_stopped_scan_kills_a_setsid_child_of_its_helper() {
    let registry = std::sync::Arc::new(HelperRegistry::new());
    let pid_file =
        std::env::temp_dir().join(format!("sourdaw-stopped-setsid-{}", uuid::Uuid::new_v4()));
    let mut stragglers = Stragglers::cleaning(vec![pid_file.clone()]);
    let scanning = std::sync::Arc::clone(&registry);
    let child_pid_file = pid_file.clone();
    std::thread::spawn(move || {
        let mut command = Command::new("perl");
        command
            .args([
                "-MPOSIX",
                "-e",
                "if (!fork) { POSIX::setsid() > 0 or die; \
                     open(F, '>', $ARGV[0]); print F $$; close(F); sleep 30; exit 0 } \
                     sleep 30",
            ])
            .arg(&child_pid_file);
        let _ = run_bounded_in(
            &scanning,
            &TreeSupervisorLaunch::TestEntry,
            &mut command,
            WORKER_TIMEOUT,
        );
    });
    let child = read_pid_within(&pid_file, Duration::from_secs(5))
        .expect("the helper's child should leave every group and write its pid");
    stragglers.pids.push(child);

    registry.stop();

    assert!(
        process_has_exited_within(child, Duration::from_secs(2)),
        "the setsid child {child} of a stopped scan's helper survived"
    );
}

/// #7122: a stopped scan's helper double-forked, and the intermediate
/// exited at once, so its `setsid` grandchild is out of the helper's
/// parentage before the stop. The stop's kill walks parentage, and the
/// stopped scan's thread parks before its own sweep, so only the stop's
/// sweep by the scan's tree token reaches the grandchild. On Linux the
/// orphan reparents to the supervisor, its subreaper, and parentage still
/// reaches it: this case discriminates on macOS only.
#[cfg(unix)]
#[test]
fn a_stopped_scan_kills_a_grandchild_orphaned_out_of_its_tree() {
    let registry = std::sync::Arc::new(HelperRegistry::new());
    let pid_file =
        std::env::temp_dir().join(format!("sourdaw-stopped-orphan-{}", uuid::Uuid::new_v4()));
    let mut stragglers = Stragglers::cleaning(vec![pid_file.clone()]);
    let fixture = build_hostile_clap("stopped-orphan");
    let mut command = hostile_command(&fixture.plugin_path);
    command.env("SOURDAW_TEST_PLUGIN_ORPHAN_PID_FILE", &pid_file);
    let scanning = std::sync::Arc::clone(&registry);
    std::thread::spawn(move || {
        let _ = run_bounded_in(
            &scanning,
            &TreeSupervisorLaunch::TestEntry,
            &mut command,
            WORKER_TIMEOUT,
        );
    });
    // The pid is written only once the grandchild is orphaned.
    let grandchild = read_pid_within(&pid_file, Duration::from_secs(5))
        .expect("the orphaned grandchild should write its pid");
    stragglers.pids.push(grandchild);

    registry.stop();

    assert!(
        process_has_exited_within(grandchild, Duration::from_secs(2)),
        "the orphaned grandchild {grandchild} of a stopped scan survived"
    );
}
