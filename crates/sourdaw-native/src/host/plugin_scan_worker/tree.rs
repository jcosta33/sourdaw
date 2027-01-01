//! Unix process-tree supervision: supervisor lifecycle, socket watch and exit relay.

use super::*;

/// The trusted process the application starts between itself and each Unix
/// helper, re-entering the helper's own executable: the marker is followed by
/// the helper's whole command line. It runs no plugin code. It spawns the
/// helper, watches the application through a socket only the application
/// holds the other end of, and after the helper's exit or the application's
/// end kills every process the helper's tree left (see
/// [`supervise_helper_tree`]).
pub(super) const TREE_SUPERVISOR_ARGUMENT: &str = "--sourdaw-plugin-scan-tree-supervisor";

/// How often the tree supervisor looks at its helper, at the application's
/// socket and, on macOS, at the helper's descendants.
///
/// Ten milliseconds, the application's own reap poll ([`wait_bounded`]), so
/// a helper's exit reaches the application about as soon as it did when the
/// application polled the helper itself. On macOS it is also the window
/// named on [`kill_own_descendants`] that only the application's token
/// sweep covers ([`sweep_scan_tree`]); a walk costs one `proc_listchildpids` and one `proc_pidinfo` per live
/// descendant, which for any tree a plugin legitimately starts is a few
/// microseconds a tick.
#[cfg(unix)]
pub(super) const TREE_SUPERVISOR_TICK: Duration = Duration::from_millis(10);

/// The tree supervisor's own bound on its helper. Past the helper's own
/// deadline, so it decides only when the helper's watchdog is held and the
/// application's socket stays open anyway.
#[cfg(unix)]
pub(super) const TREE_SUPERVISOR_DEADLINE: Duration =
    Duration::from_secs(HELPER_DEADLINE.as_secs() + 2);

/// The wall-clock bound on the tree supervisor's final sweep, on a scan's
/// own sweep by tree token, and on all of a stop's token sweeps together. A
/// process the kernel cannot kill yet, such as one in uninterruptible sleep,
/// holds the sweep no longer than this: it has already been sent `SIGKILL`,
/// and dies when it wakes.
pub(super) const TREE_SWEEP_BOUND: Duration = Duration::from_secs(1);

/// How long the application waits, after releasing a tree supervisor at the
/// scan's bound, for the supervisor to end its tree and exit before the
/// application kills what it can reach itself. Above [`TREE_SWEEP_BOUND`]
/// plus a tick, so a supervisor that is working is never preempted.
#[cfg(unix)]
pub(super) const TREE_RELEASE_GRACE: Duration = Duration::from_millis(1500);

/// Test builds only: a tree supervisor whose environment names this dies of
/// `SIGKILL` right after spawning its helper, before it reports the start —
/// the death a plugin can cause by killing its parent.
#[cfg(all(test, unix))]
pub(super) const TEST_TREE_SUPERVISOR_DIES_AFTER_SPAWN_ENV: &str =
    "SOURDAW_TEST_TREE_SUPERVISOR_DIES_AFTER_SPAWN";

/// Test builds only: a tree supervisor whose environment names this dies of
/// `SIGKILL` when the application releases it, before its own end path —
/// the death a plugin or the OOM killer can cause inside the release grace.
#[cfg(all(test, unix))]
pub(super) const TEST_TREE_SUPERVISOR_DIES_ON_RELEASE_ENV: &str =
    "SOURDAW_TEST_TREE_SUPERVISOR_DIES_ON_RELEASE";

/// Test builds only: the helper's command line for this test binary's tree
/// supervisor entry, as JSON, because the test harness refuses the
/// supervisor marker as an unknown option.
#[cfg(test)]
pub(super) const TEST_TREE_SUPERVISOR_ARGV_ENV: &str = "SOURDAW_TEST_TREE_SUPERVISOR_ARGV";

/// How the tree supervisor's watch over a running helper ended.
#[cfg(unix)]
pub(super) enum TreeEnd {
    HelperExited,
    SpawnerGone,
    Deadline,
    Unobservable(std::io::Error),
}

/// Run one helper under supervision and end its whole tree, on every way
/// the helper or the application can end. Returns the exit code to end with;
/// a helper that died by a signal is relayed by dying of the same signal.
///
/// The contract the application relies on:
///
/// - The helper is started with every bound it had when the application
///   started it: its own process group, its watchdog with this process as
///   the parent it watches, and on Linux `PR_SET_PDEATHSIG` aimed at this
///   process ([`tie_to_spawner_death`]).
/// - The application's end of the socket on standard input is the
///   application's life. Its end-of-file — the application exited, was
///   killed, or released the tree at its bound — ends the helper's tree.
///   A plain read with a timeout watches it; no signal handler runs.
/// - After the helper exits, its group is killed while the helper is still
///   an unreaped zombie, then every process left of its tree, then the
///   helper is reaped. On Linux this process is the subreaper of the tree,
///   so every orphan, a `setsid` child of a helper that aborted included,
///   is its child; it kills and reaps until none is left
///   ([`reap_adopted_tree`]). On macOS it kills the descendants it
///   recorded while the helper ran ([`RecordedDescendants`]).
/// - The helper's exit status is relayed exactly: its code, or death by its
///   signal ([`relay_exit_status`]).
/// - Every step is reported to the application ([`TREE_REPORT_SPAWNING`]),
///   so a supervisor that dies outside this path still quarantines a plugin
///   that may have killed it ([`tree_report_refusal`]), and leaves the
///   helper's group to the application ([`kill_orphaned_helper_group`]).
/// - Whatever escapes this process — a `setsid` descendant of a supervisor
///   killed outside this path, or on macOS one orphaned between two walks —
///   still carries the scan's tree token, by which the application sweeps
///   after reaping this process ([`sweep_scan_tree`]).
#[cfg(unix)]
pub(super) fn supervise_helper_tree(helper: &[OsString]) -> i32 {
    use std::os::unix::process::CommandExt;
    let Some((program, arguments)) = helper.split_first() else {
        return 2;
    };
    let Some(mut spawner) = spawner_socket() else {
        return 2;
    };
    adopt_orphaned_descendants();
    let mut command = Command::new(program);
    command
        .args(arguments)
        .env(SCAN_PARENT_PID_ENV, std::process::id().to_string())
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(test)]
    command.env_remove(TEST_TREE_SUPERVISOR_ARGV_ENV);
    #[cfg(target_os = "linux")]
    tie_to_spawner_death(&mut command);
    report_to_spawner(&mut spawner, TREE_REPORT_SPAWNING, "");
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            report_to_spawner(&mut spawner, TREE_REPORT_SPAWN_REFUSED, &error.to_string());
            return 2;
        }
    };
    // A helper that joins this supervisor's group turns the application's
    // death into a hangup: the group is orphaned, and once the end path has
    // stopped the helper the kernel sends the whole group SIGHUP. Ignored
    // here, after the spawn so the helper keeps the default, the end path
    // still runs to completion.
    // SAFETY: setting a signal's disposition to ignore takes plain values.
    let _ = unsafe { libc::signal(libc::SIGHUP, libc::SIG_IGN) };
    #[cfg(test)]
    if std::env::var_os(TEST_TREE_SUPERVISOR_DIES_AFTER_SPAWN_ENV).is_some() {
        die_by_signal(libc::SIGKILL);
    }
    let Ok(helper) = libc::pid_t::try_from(child.id()) else {
        report_to_spawner(
            &mut spawner,
            TREE_REPORT_UNOBSERVABLE,
            "helper pid out of range",
        );
        let _ = child.kill();
        let _ = child.wait();
        return 2;
    };
    report_to_spawner(&mut spawner, TREE_REPORT_STARTED, &helper.to_string());
    let mut recorded = RecordedDescendants::new();
    let end = watch_helper_tree(&mut spawner, child.id(), helper, &mut recorded);
    #[cfg(test)]
    if matches!(end, TreeEnd::SpawnerGone)
        && std::env::var_os(TEST_TREE_SUPERVISOR_DIES_ON_RELEASE_ENV).is_some()
    {
        die_by_signal(libc::SIGKILL);
    }
    let exit = end_helper_tree(&mut spawner, &mut child, helper, end, &mut recorded);
    report_to_spawner(&mut spawner, TREE_REPORT_DONE, "");
    match exit {
        TreeExit::Code(code) => code,
        TreeExit::Relay(status) => relay_exit_status(status),
    }
}

/// How the tree supervisor ends once its tree is gone.
#[cfg(unix)]
pub(super) enum TreeExit {
    /// With its own code.
    Code(i32),
    /// The way the helper ended ([`relay_exit_status`]).
    Relay(ExitStatus),
}

#[cfg(not(unix))]
pub(super) fn supervise_helper_tree(_helper: &[OsString]) -> i32 {
    2
}

/// The supervisor's end of the application's socket, handed over as
/// standard input. Anything else there — a terminal, a file, nothing — is
/// not the contract, and the role is refused rather than run unwatched.
#[cfg(unix)]
pub(super) fn spawner_socket() -> Option<std::os::unix::net::UnixStream> {
    use std::os::fd::AsFd;
    let socket =
        std::os::unix::net::UnixStream::from(std::io::stdin().as_fd().try_clone_to_owned().ok()?);
    socket.local_addr().ok()?;
    socket.set_read_timeout(Some(TREE_SUPERVISOR_TICK)).ok()?;
    Some(socket)
}

/// Write one report record. Its text is cut short and kept on one line.
#[cfg(unix)]
pub(super) fn report_to_spawner(
    spawner: &mut std::os::unix::net::UnixStream,
    kind: u8,
    text: &str,
) {
    let mut record = vec![kind];
    record.extend(text.bytes().take(TREE_REPORT_MAX_BYTES / 4).map(|byte| {
        if byte == b'\n' {
            b' '
        } else {
            byte
        }
    }));
    record.push(b'\n');
    let _ = spawner.write_all(&record);
}

/// Watch until the helper exits, the application goes, or the supervisor's
/// own deadline passes, walking the helper's descendants each tick.
#[cfg(unix)]
pub(super) fn watch_helper_tree(
    spawner: &mut std::os::unix::net::UnixStream,
    helper_id: u32,
    helper: libc::pid_t,
    recorded: &mut RecordedDescendants,
) -> TreeEnd {
    let started = Instant::now();
    loop {
        match helper_has_exited(helper_id) {
            Ok(true) => return TreeEnd::HelperExited,
            Ok(false) => {}
            Err(error) => return TreeEnd::Unobservable(error),
        }
        recorded.walk(helper);
        if spawner_is_gone(spawner) {
            return TreeEnd::SpawnerGone;
        }
        if started.elapsed() >= TREE_SUPERVISOR_DEADLINE {
            return TreeEnd::Deadline;
        }
    }
}

/// One tick's wait on the application's socket. The application never
/// writes, so only end-of-file or a broken socket says it is gone.
#[cfg(unix)]
pub(super) fn spawner_is_gone(spawner: &mut std::os::unix::net::UnixStream) -> bool {
    let mut byte = [0_u8; 1];
    match spawner.read(&mut byte) {
        Ok(0) => true,
        Ok(_) => false,
        Err(error) => !matches!(
            error.kind(),
            std::io::ErrorKind::WouldBlock
                | std::io::ErrorKind::TimedOut
                | std::io::ErrorKind::Interrupted
        ),
    }
}

/// End the helper's tree the way `end` calls for, and say how this
/// supervisor ends.
#[cfg(unix)]
pub(super) fn end_helper_tree(
    spawner: &mut std::os::unix::net::UnixStream,
    child: &mut Child,
    helper: libc::pid_t,
    end: TreeEnd,
    recorded: &mut RecordedDescendants,
) -> TreeExit {
    if matches!(end, TreeEnd::HelperExited) {
        // The helper is an unreaped zombie: its pid, and with it its
        // group's id, cannot name another process yet.
        kill_led_group(helper);
        recorded.kill();
        let status = child.wait();
        reap_adopted_tree();
        return match status {
            Ok(status) => TreeExit::Relay(status),
            Err(error) => {
                report_to_spawner(spawner, TREE_REPORT_UNOBSERVABLE, &error.to_string());
                TreeExit::Code(1)
            }
        };
    }
    // Stopped first, so the helper can neither reap a descendant (freeing
    // its pid) nor fork during the walk.
    send_signal(helper, libc::SIGSTOP);
    recorded.walk(helper);
    kill_descendants(helper);
    kill_led_group(helper);
    recorded.kill();
    let _ = child.wait();
    reap_adopted_tree();
    TreeExit::Code(match end {
        TreeEnd::Deadline => HELPER_DEADLINE_EXIT_CODE,
        TreeEnd::Unobservable(error) => {
            report_to_spawner(spawner, TREE_REPORT_UNOBSERVABLE, &error.to_string());
            1
        }
        TreeEnd::HelperExited | TreeEnd::SpawnerGone => HELPER_PARENT_GONE_EXIT_CODE,
    })
}

/// Kill and reap every process this supervisor adopted, until it has no
/// child left or [`TREE_SWEEP_BOUND`] passes.
///
/// Every orphan of the helper's tree reparents to this subreaper, so all of
/// the tree that is left is this process's descendants. Each pass kills them
/// all ([`kill_descendants`]) and reaps what has died, so no zombie is
/// listed again and no process cap leaves a survivor: the loop ends when
/// `waitpid` reports no child. No pid it signals can be recycled: a direct
/// child stays its pid until this process reaps it, and a deeper descendant
/// is reached only through a parent the walk stopped first.
#[cfg(target_os = "linux")]
pub(super) fn reap_adopted_tree() {
    let bound = Instant::now() + TREE_SWEEP_BOUND;
    // SAFETY: getpid has no preconditions and cannot fail.
    let supervisor = unsafe { libc::getpid() };
    loop {
        kill_descendants(supervisor);
        if !reap_exited_children() || Instant::now() >= bound {
            return;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}

/// macOS has no subreaper, so nothing reparents here; the recorded
/// descendants are the sweep there.
#[cfg(all(unix, not(target_os = "linux")))]
pub(super) fn reap_adopted_tree() {}

/// Reap every child that has exited. Returns whether any child is left.
#[cfg(target_os = "linux")]
pub(super) fn reap_exited_children() -> bool {
    loop {
        let mut status = 0;
        // SAFETY: waitpid with WNOHANG takes plain values and a valid
        // out-pointer, and never blocks.
        let reaped = unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) };
        if reaped > 0 {
            continue;
        }
        if reaped == 0 {
            return true;
        }
        if std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
            return false;
        }
    }
}

/// End this process the way the helper ended, so the application reads the
/// status it would have read from the helper itself: the same code, or
/// death by the same signal. Only a status that is neither, which `wait`
/// never returns, or a signal this process somehow survives, falls back to
/// an exit code: 1, or the shell's `128 + signal`.
#[cfg(unix)]
pub(super) fn relay_exit_status(status: ExitStatus) -> i32 {
    use std::os::unix::process::ExitStatusExt;
    if let Some(code) = status.code() {
        return code;
    }
    let Some(signal) = status.signal() else {
        return 1;
    };
    die_by_signal(signal);
    128 + signal
}

/// Die of `signal`. Its default action is restored first, because the Rust
/// runtime handles `SIGSEGV` and `SIGBUS` itself, and core dumps are turned
/// off, because the crash was the helper's, not this process's.
#[cfg(unix)]
pub(super) fn die_by_signal(signal: libc::c_int) {
    let no_core = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: setrlimit only reads `no_core`, which outlives the call.
    let _ = unsafe { libc::setrlimit(libc::RLIMIT_CORE, &no_core) };
    // SAFETY: restoring a signal's default disposition takes plain values.
    let _ = unsafe { libc::signal(signal, libc::SIG_DFL) };
    // SAFETY: raise takes a plain value; with the default disposition the
    // signal ends this process.
    let _ = unsafe { libc::raise(signal) };
}

/// Signal one process group. A group id not above 1 is refused rather than
/// read as this process's own group or as every process.
#[cfg(unix)]
pub(super) fn send_group_signal(group: libc::pid_t, signal: libc::c_int) {
    if group <= 1 {
        return;
    }
    // SAFETY: kill takes plain values; a pid below -1 names one group.
    let _ = unsafe { libc::kill(-group, signal) };
}

/// Kill a process that started as the leader of its own group, and that
/// group: the group holds the children it forked, and the process itself
/// may have moved to another group since. Safe only while `leader` is
/// unreaped, which pins both its pid and its group's id.
#[cfg(unix)]
pub(super) fn kill_led_group(leader: libc::pid_t) {
    send_group_signal(leader, libc::SIGKILL);
    send_signal(leader, libc::SIGKILL);
}

/// Have the kernel kill the helper when the tree supervisor that spawned it
/// dies.
///
/// `PR_SET_PDEATHSIG` fires when the *thread* that forked the child exits,
/// not the process. That is safe here because the supervisor spawns the
/// helper and watches it on one thread, which therefore outlives the helper.
/// The parent check after it closes the race with a supervisor that died
/// before the signal was armed. Only async-signal-safe calls run between
/// fork and exec.
///
/// The signal reaches the helper alone, not its group, and only the
/// supervisor's death fires it. The application's stop and its kill at the
/// scan's bound kill the helper's group and live tree themselves
/// ([`kill_helper_tree`]). Any other death of the supervisor — an outside
/// `SIGKILL`, the OOM killer, a plugin killing its parent — leaves no done
/// record in its report, and the application kills the helper's group when
/// it reaps the supervisor ([`kill_orphaned_helper_group`]), then sweeps a
/// `setsid` descendant of such a tree by its tree token
/// ([`sweep_scan_tree`]). The application's
/// own death is the supervisor's socket end-of-file, after which the
/// supervisor ends the whole tree ([`supervise_helper_tree`]).
#[cfg(target_os = "linux")]
pub(super) fn tie_to_spawner_death(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    // SAFETY: getpid has no preconditions and cannot fail.
    let spawner = unsafe { libc::getpid() };
    let tie = move || {
        // A refused prctl leaves the helper's own parent watch and the
        // spawner's deadline in force, so the spawn goes ahead.
        // SAFETY: prctl with PR_SET_PDEATHSIG takes plain values and is
        // async-signal-safe.
        let _ = unsafe { libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) };
        // SAFETY: getppid has no preconditions and is async-signal-safe.
        if unsafe { libc::getppid() } != spawner {
            // SAFETY: _exit is async-signal-safe and never returns.
            unsafe { libc::_exit(HELPER_PARENT_GONE_EXIT_CODE) }
        }
        Ok(())
    };
    // SAFETY: the hook runs between fork and exec, and calls only prctl,
    // getppid and _exit, all async-signal-safe; it allocates nothing and
    // touches no memory shared with the parent.
    unsafe {
        command.pre_exec(tie);
    }
}
