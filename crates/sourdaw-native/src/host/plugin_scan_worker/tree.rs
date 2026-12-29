//! Unix process-tree supervision, reports and token-based sweep.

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

/// The tree supervisor's report to the application, written on the socket
/// they share as one record per line, each a kind byte and its text:
///
/// - [`TREE_REPORT_SPAWNING`], before the helper is spawned. From here on
///   plugin code may run, so a supervisor that dies with no further record
///   is a process failure, as a helper dying on its own always was.
/// - [`TREE_REPORT_SPAWN_REFUSED`] with the reason, when the spawn failed.
/// - [`TREE_REPORT_STARTED`] with the helper's pid, once it runs.
/// - [`TREE_REPORT_UNOBSERVABLE`] with the reason, when the supervisor lost
///   track of its helper.
/// - [`TREE_REPORT_DONE`], after the supervisor's own end path has killed
///   the tree; it is missing only when the supervisor died outside it.
///
/// Only the supervisor holds its end: the helper's standard input is null,
/// so no plugin process inherits it. The report lets the application tell
/// its own refusals, which never quarantine, from a helper's exit, which the
/// supervisor relays unchanged, and tells it when the tree is its to end
/// ([`kill_orphaned_helper_group`]).
#[cfg(unix)]
pub(super) const TREE_REPORT_SPAWNING: u8 = b'P';

#[cfg(unix)]
pub(super) const TREE_REPORT_SPAWN_REFUSED: u8 = b'F';

#[cfg(unix)]
pub(super) const TREE_REPORT_STARTED: u8 = b'R';

#[cfg(unix)]
pub(super) const TREE_REPORT_UNOBSERVABLE: u8 = b'U';

#[cfg(unix)]
pub(super) const TREE_REPORT_DONE: u8 = b'D';

#[cfg(unix)]
pub(super) const TREE_REPORT_MAX_BYTES: usize = 1024;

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

/// A process's identity across pid reuse: its start time, as seconds and
/// microseconds.
#[cfg(target_os = "macos")]
pub(super) type ProcessStart = (u64, u64);

/// Every descendant of the helper the supervisor has seen, with its start
/// time, so one that was orphaned to launchd — out of every later walk —
/// can still be killed, and a pid launchd reaped and the system reused for
/// an unrelated process never is.
///
/// Recording only reads: it stops nothing, so a working plugin runs
/// undisturbed. A descendant born and orphaned between two walks is never
/// recorded; the application's sweep by the scan's tree token ends it
/// ([`sweep_scan_tree`]). The residual race is a recorded process that dies,
/// and whose pid is reused, between the start-time check and the signal: a
/// window of microseconds against macOS's sequential pid allocation.
#[cfg(target_os = "macos")]
pub(super) struct RecordedDescendants(BTreeMap<libc::pid_t, ProcessStart>);

#[cfg(target_os = "macos")]
impl RecordedDescendants {
    pub(super) fn new() -> Self {
        Self(BTreeMap::new())
    }

    pub(super) fn walk(&mut self, root: libc::pid_t) {
        let mut visited = BTreeSet::from([root]);
        let mut pending = vec![root];
        while let Some(parent) = pending.pop() {
            for child in child_pids(parent) {
                if visited.len() >= DESCENDANT_SWEEP_MAX_PROCESSES {
                    return;
                }
                if !visited.insert(child) {
                    continue;
                }
                if let Some(start) = process_start(child) {
                    self.0.insert(child, start);
                }
                pending.push(child);
            }
        }
    }

    /// Stop every recorded process still the one recorded, then kill each
    /// one's live descendants and the process itself — the final live walk
    /// that reaches what it forked after the last recording.
    pub(super) fn kill(&self) {
        let bound = Instant::now() + TREE_SWEEP_BOUND;
        let alive: Vec<libc::pid_t> = self
            .0
            .iter()
            .filter(|(pid, start)| process_start(**pid) == Some(**start))
            .map(|(pid, _)| *pid)
            .collect();
        for pid in &alive {
            send_signal(*pid, libc::SIGSTOP);
        }
        for pid in alive {
            if Instant::now() < bound {
                kill_descendants(pid);
            }
            send_signal(pid, libc::SIGKILL);
        }
    }
}

/// Linux needs no record: the supervisor is its tree's subreaper, so every
/// orphan stays its descendant ([`reap_adopted_tree`]). Elsewhere there is
/// no child listing to record from.
#[cfg(all(unix, not(target_os = "macos")))]
pub(super) struct RecordedDescendants;

#[cfg(all(unix, not(target_os = "macos")))]
impl RecordedDescendants {
    pub(super) fn new() -> Self {
        Self
    }

    pub(super) fn walk(&mut self, _root: libc::pid_t) {}

    pub(super) fn kill(&self) {}
}

#[cfg(target_os = "macos")]
pub(super) fn process_start(pid: libc::pid_t) -> Option<ProcessStart> {
    let info = bsd_info(pid)?;
    Some((info.pbi_start_tvsec, info.pbi_start_tvusec))
}

/// The kernel's BSD record of `pid`: its owner and start time among others.
#[cfg(target_os = "macos")]
pub(super) fn bsd_info(pid: libc::pid_t) -> Option<libc::proc_bsdinfo> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let size = libc::c_int::try_from(std::mem::size_of::<libc::proc_bsdinfo>()).ok()?;
    // SAFETY: `info` is a writable proc_bsdinfo of exactly `size` bytes
    // that outlives the call.
    let written = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        )
    };
    if written != size {
        return None;
    }
    // SAFETY: an all-zero proc_bsdinfo is a valid value, and proc_pidinfo
    // filled every byte of it.
    Some(unsafe { info.assume_init() })
}

/// A tree supervisor's report, as the application read it after the
/// supervisor exited. See [`TREE_REPORT_SPAWNING`] for the records.
#[cfg(unix)]
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct TreeReport {
    pub(super) spawning: bool,
    pub(super) spawn_refused: Option<String>,
    pub(super) helper: Option<libc::pid_t>,
    pub(super) unobservable: Option<String>,
    pub(super) done: bool,
}

#[cfg(unix)]
pub(super) fn parse_tree_report(bytes: &[u8]) -> TreeReport {
    let mut report = TreeReport::default();
    for record in bytes.split(|byte| *byte == b'\n') {
        let Some((&kind, text)) = record.split_first() else {
            continue;
        };
        match kind {
            TREE_REPORT_SPAWNING => report.spawning = true,
            TREE_REPORT_SPAWN_REFUSED => {
                report.spawn_refused = Some(String::from_utf8_lossy(text).into_owned());
            }
            TREE_REPORT_STARTED => {
                report.helper = std::str::from_utf8(text)
                    .ok()
                    .and_then(|pid| pid.parse().ok())
                    .filter(|pid| *pid > 1);
            }
            TREE_REPORT_UNOBSERVABLE => {
                report.unobservable = Some(String::from_utf8_lossy(text).into_owned());
            }
            TREE_REPORT_DONE => report.done = true,
            _ => {}
        }
    }
    report
}

/// What a tree supervisor's report says about the exit the application
/// observed: nothing when the exit stands as the helper's, or the refusal
/// that replaces it.
///
/// Only a supervisor that never reached its helper's spawn is a refusal:
/// a failed spawn, or a supervisor that ended before saying it was about to
/// spawn. No plugin code can have run then. Once the spawning record is
/// written, a supervisor that dies before or after reporting the start — a
/// plugin killing its parent, say — leaves its own signal death as the exit,
/// which reads as the process failure a helper dying on its own always did,
/// and quarantines.
#[cfg(unix)]
pub(super) fn tree_report_refusal(report: &TreeReport) -> Option<ScanFailure> {
    if let Some(reason) = &report.spawn_refused {
        return Some(ScanFailure::HelperUnstartable {
            cause: reason.clone(),
        });
    }
    if let Some(reason) = &report.unobservable {
        return Some(ScanFailure::HelperUnobservable {
            cause: reason.clone(),
        });
    }
    if !report.spawning {
        return Some(ScanFailure::SupervisorEndedEarly);
    }
    None
}

/// End the group of a helper whose tree supervisor died outside its own end
/// path, which is what the report's missing done record says. The helper
/// itself dies with the supervisor on Linux (`PR_SET_PDEATHSIG`) and by its
/// parent watch on macOS, but neither reaches the rest of its group, and
/// before supervision the application killed that group itself.
///
/// The helper leads its group, so the group's id is the helper's pid, and
/// that id stays allocated while any member of the group lives: neither
/// Linux nor macOS hands out a pid that is still a live group's id. So
/// while the group has members, `kill(-pid)` reaches exactly the helper's
/// group, and an empty group leaves nothing to kill. The one case it could
/// miss is the group emptying, its id being handed to a new process, and
/// that process leading a group of its own, all between the supervisor's
/// reap and this call: a window of microseconds against a pid space that
/// must wrap around first. The helper's own pid is never signalled here, so
/// [`kill_led_group`] does not apply: nothing pins a pid whose process
/// another reaper may already have freed.
///
/// A descendant that left the group with `setsid` is out of this kill's
/// reach: its parent chain ran through the dead supervisor, so it has
/// reparented to init or launchd, and no walk from the application finds
/// it. The sweep by the scan's tree token that follows ends it
/// ([`sweep_scan_tree`]).
#[cfg(unix)]
pub(super) fn kill_orphaned_helper_group(report: &TreeReport) {
    if report.done {
        return;
    }
    if let Some(helper) = report.helper {
        send_group_signal(helper, libc::SIGKILL);
    }
}

/// The environment variable carrying one scan's tree token. The application
/// sets it on the helper's command, so the supervisor, the helper and every
/// process the plugin forks or execs with its environment inherit it.
#[cfg(unix)]
pub(super) const SCAN_TREE_TOKEN_ENV: &str = "SOURDAW_SCAN_TREE_TOKEN";

/// Kill every process left of one scan's tree, found by the token it
/// inherited ([`SCAN_TREE_TOKEN_ENV`]) rather than by parentage: the
/// application's last line of tree containment, run once the supervisor is
/// reaped and the helper's group killed, on every way out of the scan.
///
/// Parentage cannot reach two kinds of escaped descendant: a `setsid` child
/// of a tree whose supervisor was killed from outside its end path (an
/// outside `SIGKILL`, the OOM killer, a plugin killing its parent), which
/// reparented past the dead supervisor; and, on macOS, a `setsid` child its
/// plugin orphaned to launchd between two of the supervisor's walks
/// ([`RecordedDescendants`]). Both still carry the token in the environment
/// they started with. Jenkins' ProcessTreeKiller finds escaped build
/// processes the same way, by an environment cookie they inherited.
///
/// Each pass reads, one process at a time, the initial environment of every
/// process of this effective user other than this one, and stops each one
/// it has not already killed whose environment holds exactly `NAME=token`
/// as soon as it has read it; once the pass is done it kills them all. A
/// stopped process cannot fork before its kill. The sweep ends after a pass
/// that finds nothing new, at [`DESCENDANT_SWEEP_PASSES`] passes, or after
/// the first pass that ends past `deadline`. A killed process is a zombie whose environment no
/// longer reads, so it drops out of later passes.
///
/// Residual limits:
///
/// - A descendant that execs with an environment stripped of the token is
///   out of reach. That is deliberate evasion, outside the threat model on
///   [`kill_own_descendants`].
/// - On Linux, a non-dumpable descendant (one that set `PR_SET_DUMPABLE` to
///   0, or exec'd a setuid or file-capability binary) has a root-owned
///   `/proc/<pid>` and an unreadable environment, so the sweep cannot see
///   it.
/// - On macOS, `KERN_PROCARGS2` returns no environment for a process
///   running an Apple platform binary (`/bin/sh`, `/bin/sleep`, `perl`), so
///   a descendant that execs one is invisible to the sweep. A plugin's own
///   forks, and anything it execs that is not Apple-signed, are seen.
/// - A process that dies, and whose pid is reused, between the read of its
///   environment and its stop: a window of microseconds, the same race
///   accepted on [`RecordedDescendants`]. Once stopped, a process can end
///   only by another's kill.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(super) fn sweep_scan_tree(token: &str, deadline: Instant) {
    let entry = format!("{SCAN_TREE_TOKEN_ENV}={token}");
    let mut killed = BTreeSet::new();
    for _ in 0..DESCENDANT_SWEEP_PASSES {
        let stopped = stop_processes_carrying(entry.as_bytes(), &killed);
        if stopped.is_empty() {
            return;
        }
        for pid in stopped {
            send_signal(pid, libc::SIGKILL);
            killed.insert(pid);
        }
        if Instant::now() >= deadline {
            return;
        }
    }
}

/// Elsewhere there is no listing of another process's environment to sweep
/// by: on other Unix systems containment is the tree supervisor's alone, and
/// on Windows the kill-on-close job bounds the whole tree.
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub(super) fn sweep_scan_tree(_token: &str, _deadline: Instant) {}

/// One pass of [`sweep_scan_tree`]: stop every process of this effective
/// user, other than this one and those in `killed`, whose initial
/// environment holds `entry`, right after reading it, and return them. A
/// process whose owner or environment cannot be read is skipped.
#[cfg(target_os = "linux")]
pub(super) fn stop_processes_carrying(
    entry: &[u8],
    killed: &BTreeSet<libc::pid_t>,
) -> Vec<libc::pid_t> {
    use std::os::unix::fs::MetadataExt;
    // SAFETY: getpid has no preconditions and cannot fail.
    let own = unsafe { libc::getpid() };
    // SAFETY: geteuid has no preconditions and cannot fail.
    let user = unsafe { libc::geteuid() };
    let Ok(processes) = fs::read_dir("/proc") else {
        return Vec::new();
    };
    let mut stopped = Vec::new();
    for process in processes.flatten() {
        let Some(pid) = process
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<libc::pid_t>().ok())
        else {
            continue;
        };
        if pid <= 0 || pid == own || killed.contains(&pid) {
            continue;
        }
        if !fs::metadata(format!("/proc/{pid}")).is_ok_and(|owner| owner.uid() == user) {
            continue;
        }
        let carries = fs::read(format!("/proc/{pid}/environ")).is_ok_and(|environment| {
            environment
                .split(|byte| *byte == 0)
                .any(|variable| variable == entry)
        });
        if carries {
            send_signal(pid, libc::SIGSTOP);
            stopped.push(pid);
        }
    }
    stopped
}

/// One pass of [`sweep_scan_tree`]: stop every process of this effective
/// user, other than this one and those in `killed`, whose initial
/// environment holds `entry`, right after reading it, and return them. A
/// process whose owner or environment cannot be read is skipped.
#[cfg(target_os = "macos")]
pub(super) fn stop_processes_carrying(
    entry: &[u8],
    killed: &BTreeSet<libc::pid_t>,
) -> Vec<libc::pid_t> {
    // SAFETY: getpid has no preconditions and cannot fail.
    let own = unsafe { libc::getpid() };
    // SAFETY: geteuid has no preconditions and cannot fail.
    let user = unsafe { libc::geteuid() };
    let Some(mut arguments) = process_arguments_buffer() else {
        return Vec::new();
    };
    let mut stopped = Vec::new();
    for pid in all_pids() {
        if pid <= 0 || pid == own || killed.contains(&pid) {
            continue;
        }
        if bsd_info(pid).is_none_or(|info| info.pbi_uid != user) {
            continue;
        }
        let carries = process_arguments(pid, &mut arguments)
            .and_then(procargs_environment)
            .is_some_and(|environment| environment.contains(&entry));
        if carries {
            send_signal(pid, libc::SIGSTOP);
            stopped.push(pid);
        }
    }
    stopped
}

/// Every pid on the system. `proc_listallpids` sizes its answer when handed
/// no buffer; the room above that count takes processes started since.
#[cfg(target_os = "macos")]
pub(super) fn all_pids() -> Vec<libc::pid_t> {
    // SAFETY: a null buffer of zero bytes asks only for the count.
    let counted = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    let Ok(counted) = usize::try_from(counted) else {
        return Vec::new();
    };
    let mut pids: Vec<libc::pid_t> = vec![0; counted + 64];
    let Ok(buffer_bytes) = libc::c_int::try_from(std::mem::size_of_val(pids.as_slice())) else {
        return Vec::new();
    };
    // SAFETY: `pids` is a writable buffer of exactly `buffer_bytes` bytes
    // that outlives the call.
    let written = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), buffer_bytes) };
    let Ok(written) = usize::try_from(written) else {
        return Vec::new();
    };
    pids.truncate(written.min(pids.len()));
    pids
}

/// A buffer the size of the system's argument limit, which bounds what
/// `KERN_PROCARGS2` returns for any process.
#[cfg(target_os = "macos")]
pub(super) fn process_arguments_buffer() -> Option<Vec<u8>> {
    let mut mib = [libc::CTL_KERN, libc::KERN_ARGMAX];
    let mut limit: libc::c_int = 0;
    let mut size = std::mem::size_of::<libc::c_int>();
    // SAFETY: `mib` names a two-level integer sysctl, and `limit` is a
    // writable c_int of exactly `size` bytes; both outlive the call.
    let read = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            2,
            std::ptr::from_mut(&mut limit).cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if read != 0 {
        return None;
    }
    Some(vec![0; usize::try_from(limit).ok()?])
}

/// The raw `KERN_PROCARGS2` record of `pid`, read into `buffer`.
#[cfg(target_os = "macos")]
pub(super) fn process_arguments(pid: libc::pid_t, buffer: &mut [u8]) -> Option<&[u8]> {
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    let mut size = buffer.len();
    // SAFETY: `mib` names a three-level sysctl, and `buffer` is writable for
    // `size` bytes; the kernel writes no more and updates `size` to what it
    // wrote. All three outlive the call.
    let read = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            3,
            buffer.as_mut_ptr().cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if read != 0 {
        return None;
    }
    buffer.get(..size)
}

/// The environment strings of a `KERN_PROCARGS2` record: a native-endian
/// `i32` argument count, the executable path, its NUL padding, that many
/// argument strings, then the environment strings up to an empty one. A
/// record too short for what it declares has no environment.
#[cfg(any(target_os = "macos", test))]
pub(super) fn procargs_environment(record: &[u8]) -> Option<Vec<&[u8]>> {
    let (count, rest) = record.split_first_chunk::<4>()?;
    let count = usize::try_from(i32::from_ne_bytes(*count)).ok()?;
    let mut strings = rest.split(|byte| *byte == 0);
    strings.next()?;
    let mut strings = strings.skip_while(|padding| padding.is_empty());
    for _ in 0..count {
        strings.next()?;
    }
    Some(strings.take_while(|string| !string.is_empty()).collect())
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
