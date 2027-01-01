//! Leaf-helper lifetime: parent probing, watchdog deadline and descendant sweep.

use super::*;

/// How long a leaf worker may live by its own clock, whoever spawned it.
///
/// Above [`WORKER_TIMEOUT`] — the longest bound any spawner gives a helper —
/// so a live spawner's process-group kill always fires first and its
/// [`ScanFailure::TimedOut`] is what quarantine sees. This deadline only
/// decides anything when no spawner is left to fire: a helper whose spawner
/// died without killing it must not spin in a plugin's constructor forever.
pub(super) const HELPER_DEADLINE: Duration = Duration::from_secs(WORKER_TIMEOUT.as_secs() + 2);

/// The helper's exit code when its own [`HELPER_DEADLINE`] terminated it.
///
/// Distinct from 0, from the generic 2 and from
/// [`RESPONSE_WRITE_REFUSAL_EXIT_CODE`] so that, whenever a spawner does
/// observe it, it reads as what it is: a process failure of a helper the
/// plugin kept from finishing, never a clean answer or the helper's own
/// write refusal. A Unix helper that leads its process group may end by its
/// group kill instead (see [`terminate_current_process`]), which a spawner
/// classifies the same way.
pub(super) const HELPER_DEADLINE_EXIT_CODE: i32 = 4;

/// The helper's exit code when it found the process that spawned it gone.
/// Distinct from [`HELPER_DEADLINE_EXIT_CODE`] for the same reason that one
/// is distinct from the rest: which tie ended the helper is a different
/// story, and neither may be mistaken for a self-diagnosed refusal.
pub(super) const HELPER_PARENT_GONE_EXIT_CODE: i32 = 5;

/// Env var a spawner sets to its own process id for the helper's parent
/// watch. It names the helper's direct parent, so a launcher that forks
/// rather than execs the helper would read as a parent that is already gone.
/// On Unix that parent is the tree supervisor, which overrides the
/// application's value with its own pid.
pub const SCAN_PARENT_PID_ENV: &str = "SOURDAW_PLUGIN_SCAN_PARENT_PID";

pub(super) const WATCHDOG_POLL_INTERVAL: Duration = Duration::from_millis(50);

/// What the helper's watchdog does after one look at its clock and its parent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum WatchdogVerdict {
    KeepWaiting,
    Terminate(i32),
}

pub(super) fn watchdog_verdict(
    elapsed: Duration,
    deadline: Duration,
    parent_alive: bool,
) -> WatchdogVerdict {
    if !parent_alive {
        return WatchdogVerdict::Terminate(HELPER_PARENT_GONE_EXIT_CODE);
    }
    if elapsed >= deadline {
        return WatchdogVerdict::Terminate(HELPER_DEADLINE_EXIT_CODE);
    }
    WatchdogVerdict::KeepWaiting
}

/// The watchdog loop, platform-neutral: only the probe and the terminator
/// differ per OS. Returns the code it terminated with, which only a test's
/// terminator ever lets it reach.
pub(super) fn watch_helper_lifetime(
    deadline: Duration,
    parent_alive: impl Fn() -> bool,
    terminate: impl FnOnce(i32),
) -> i32 {
    let armed_at = Instant::now();
    loop {
        match watchdog_verdict(armed_at.elapsed(), deadline, parent_alive()) {
            WatchdogVerdict::KeepWaiting => std::thread::sleep(WATCHDOG_POLL_INTERVAL),
            WatchdogVerdict::Terminate(code) => {
                terminate(code);
                return code;
            }
        }
    }
}

/// Tie this helper's lifetime to `deadline` and to the process that spawned
/// it, on a thread of its own so a plugin that never returns cannot hold it.
///
/// Armed only once the arguments name a real extraction, and before any
/// plugin code runs. A failure to start the thread leaves the helper bounded
/// by its spawner alone, as every helper was before this watchdog existed,
/// rather than turning a resource fault into a plugin failure.
pub(super) fn arm_helper_watchdog(deadline: Duration) {
    let parent_alive = parent_probe();
    // Read now, before any plugin code runs: plugin code may move this process
    // out of its group, and the group it led still holds the plugin's children.
    let leads_group = leads_own_process_group();
    let _ = std::thread::Builder::new()
        .name("sourdaw-scan-helper-watchdog".to_string())
        .spawn(move || {
            watch_helper_lifetime(deadline, parent_alive, |code| {
                terminate_current_process(code, leads_group);
            });
        });
}

/// Test builds only: a re-exec child may shorten the deadline the real worker
/// entry arms, so a test reaches it in milliseconds rather than seconds.
#[cfg(test)]
pub(super) const TEST_HELPER_DEADLINE_MS_ENV: &str = "SOURDAW_TEST_HELPER_DEADLINE_MS";

pub(super) fn helper_deadline() -> Duration {
    #[cfg(test)]
    if let Some(milliseconds) = std::env::var(TEST_HELPER_DEADLINE_MS_ENV)
        .ok()
        .and_then(|value| value.parse().ok())
    {
        return Duration::from_millis(milliseconds);
    }
    HELPER_DEADLINE
}

pub(super) fn declared_parent_pid() -> Option<u32> {
    std::env::var(SCAN_PARENT_PID_ENV).ok()?.parse().ok()
}

/// A parent that died before this probe was built has already handed the
/// helper to another reaper, so comparing against the declared pid catches
/// it where a parent id read now would not.
#[cfg(unix)]
pub(super) fn parent_probe() -> Box<dyn Fn() -> bool + Send> {
    let expected = declared_parent_pid()
        .and_then(|pid| libc::pid_t::try_from(pid).ok())
        // SAFETY: getppid has no preconditions and cannot fail.
        .unwrap_or_else(|| unsafe { libc::getppid() });
    // SAFETY: as above.
    Box::new(move || unsafe { libc::getppid() } == expected)
}

/// What the Windows parent watch saw: the open that failed, or the answer of
/// one zero-timeout wait on the opened handle.
#[cfg(any(windows, test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ParentObservation {
    OpenFailed(ParentOpenFailure),
    Waited(ParentWaitOutcome),
}

#[cfg(any(windows, test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ParentOpenFailure {
    /// No process has the declared pid.
    NoSuchProcess,
    /// Any other refusal, such as a token that may not open a live spawner.
    Other,
}

#[cfg(any(windows, test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ParentWaitOutcome {
    Exited,
    Running,
    Failed,
}

/// Only proof the parent is gone ends the helper. A watch that cannot tell
/// reads the parent as alive and leaves the decision to the deadline and the
/// spawner's own bound: exiting on it would quarantine a plugin for a helper
/// that merely could not see its spawner.
#[cfg(any(windows, test))]
pub(super) fn parent_alive_from(observation: ParentObservation) -> bool {
    !matches!(
        observation,
        ParentObservation::OpenFailed(ParentOpenFailure::NoSuchProcess)
            | ParentObservation::Waited(ParentWaitOutcome::Exited)
    )
}

/// Windows has no parent link to read back, so the declared pid is opened
/// once and its handle waited on; with no declaration there is nothing to
/// watch and the deadline alone holds. `OpenProcess` reports a pid no process
/// has as `ERROR_INVALID_PARAMETER`.
#[cfg(windows)]
pub(super) fn parent_probe() -> Box<dyn Fn() -> bool + Send> {
    use windows::core::HRESULT;
    use windows::Win32::Foundation::{
        ERROR_INVALID_PARAMETER, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
    };

    struct ParentHandle(HANDLE);
    // SAFETY: a process handle is a kernel object reference, valid from any
    // thread; the watchdog thread is its only user.
    unsafe impl Send for ParentHandle {}

    impl ParentHandle {
        /// A method rather than a field read in the closure: edition 2021
        /// closures capture the fields they name, and the bare `HANDLE`
        /// field is not `Send` the way this wrapper is.
        fn wait_outcome(&self) -> ParentWaitOutcome {
            // SAFETY: the handle stays open for the life of the process.
            match unsafe { WaitForSingleObject(self.0, 0) } {
                WAIT_OBJECT_0 => ParentWaitOutcome::Exited,
                WAIT_TIMEOUT => ParentWaitOutcome::Running,
                _ => ParentWaitOutcome::Failed,
            }
        }
    }

    let Some(pid) = declared_parent_pid() else {
        return Box::new(|| true);
    };
    // SAFETY: OpenProcess takes plain values and reports failure as an error.
    let handle = match unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) } {
        Ok(handle) => handle,
        Err(error) => {
            let failure = if error.code() == HRESULT::from_win32(ERROR_INVALID_PARAMETER.0) {
                ParentOpenFailure::NoSuchProcess
            } else {
                ParentOpenFailure::Other
            };
            let alive = parent_alive_from(ParentObservation::OpenFailed(failure));
            return Box::new(move || alive);
        }
    };
    let parent = ParentHandle(handle);
    Box::new(move || parent_alive_from(ParentObservation::Waited(parent.wait_outcome())))
}

#[cfg(not(any(unix, windows)))]
pub(super) fn parent_probe() -> Box<dyn Fn() -> bool + Send> {
    Box::new(|| true)
}

/// Whether this process leads its own process group, which every helper a
/// spawner starts does.
#[cfg(unix)]
pub(super) fn leads_own_process_group() -> bool {
    // SAFETY: getpid has no preconditions and cannot fail.
    let pid = unsafe { libc::getpid() };
    // SAFETY: getpgrp has no preconditions and cannot fail.
    let group = unsafe { libc::getpgrp() };
    group == pid
}

#[cfg(not(unix))]
pub(super) fn leads_own_process_group() -> bool {
    false
}

/// End this process now, from any thread, without running exit handlers or
/// static destructors a wedged plugin may hold a lock inside, and without
/// the crash report an abort would file against the plugin's host.
///
/// `leads_group` is what [`leads_own_process_group`] answered when the
/// watchdog was armed. A helper that led its own process group — every helper
/// a spawner starts — kills that whole group, so a child the plugin forked
/// ends with it, even when the plugin has since moved the helper out of the
/// group. The helper itself then ends by that `SIGKILL` or by the `_exit`
/// after it, whichever the kernel completes first. A helper that was in
/// someone else's group, such as a test runner's, never signals that group
/// and ends by `_exit` alone.
///
/// The descendant sweep runs first to reach children that left the
/// helper's original group.
#[cfg(unix)]
pub(super) fn terminate_current_process(code: i32, leads_group: bool) {
    kill_own_descendants();
    if leads_group {
        // SAFETY: getpid has no preconditions and cannot fail.
        let pid = unsafe { libc::getpid() };
        // The group this process led when it was armed, named by its own pid.
        send_group_signal(pid, libc::SIGKILL);
    }
    // SAFETY: _exit is async-signal-safe and never returns.
    unsafe { libc::_exit(code) }
}

#[cfg(windows)]
pub(super) fn terminate_current_process(code: i32, _leads_group: bool) {
    use windows::Win32::System::Threading::{GetCurrentProcess, TerminateProcess};
    // SAFETY: GetCurrentProcess has no preconditions and returns a
    // pseudo-handle that needs no closing.
    let current = unsafe { GetCurrentProcess() };
    // SAFETY: the pseudo-handle for the current process is always valid and
    // carries PROCESS_TERMINATE.
    let terminated = unsafe { TerminateProcess(current, code as u32) };
    if terminated.is_err() {
        std::process::exit(code);
    }
}

#[cfg(not(any(unix, windows)))]
pub(super) fn terminate_current_process(code: i32, _leads_group: bool) {
    std::process::exit(code);
}

/// Make this process the reaper of every orphan in its tree, so a plugin's
/// descendant whose parent exits reparents here rather than to init and
/// stays reachable. The helper calls it for [`kill_own_descendants`]; the
/// tree supervisor calls it so that the helper's own orphans, which a dying
/// helper hands to its nearest living subreaper ancestor, land in the
/// supervisor ([`reap_adopted_tree`]). A refusal leaves only the orphan case
/// uncovered, so the scan goes ahead.
#[cfg(target_os = "linux")]
pub(super) fn adopt_orphaned_descendants() {
    // SAFETY: prctl with PR_SET_CHILD_SUBREAPER takes plain values and
    // touches no memory of ours.
    let _ = unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1) };
}

#[cfg(not(target_os = "linux"))]
pub(super) fn adopt_orphaned_descendants() {}

/// How many stop-then-kill sweeps one descendant kill makes at most.
///
/// Each sweep stops every process it finds, parents before their children,
/// so a process can fork only between its parent's sweep and its own stop;
/// the next sweep catches what it forked. The kill ends after the first
/// sweep that finds nothing new. The cap keeps a plugin that forks without
/// end from holding the helper's exit, the watchdog's included, past a
/// bounded number of process-table walks.
#[cfg(unix)]
pub(super) const DESCENDANT_SWEEP_PASSES: usize = 8;

/// The most processes one sweep visits, bounding each walk the same way.
/// Only the helper's own sweep is left with this cap: the tree supervisor
/// repeats its sweep on Linux, reaping between passes, until no child is
/// left ([`reap_adopted_tree`]).
#[cfg(all(unix, not(test)))]
pub(super) const DESCENDANT_SWEEP_MAX_PROCESSES: usize = 4096;

/// Test builds scale the cap down so a test tree can outgrow it: what the
/// cap bounds does not depend on its value, and a tree past 4096 processes
/// is too heavy to fork in a test.
#[cfg(all(unix, test))]
pub(super) const DESCENDANT_SWEEP_MAX_PROCESSES: usize = 64;

/// Kill every process descended from this helper: the first line of the
/// helper's tree containment, on its clean response exit and its watchdog
/// exit.
///
/// `setsid` moves a plugin's child out of the helper's process group, so
/// the group kills (this process's own on its watchdog exit, the tree
/// supervisor's after any exit) miss it; it does not move the child out of
/// the helper's parentage, which is what this walks. On Linux the helper is
/// also the subreaper of its tree ([`adopt_orphaned_descendants`]), so an
/// orphan stays in it.
///
/// Every exit this sweep cannot run on — the plugin calling `exit`, `_exit`
/// or `abort`, a fatal signal, a panic, a fork after the last pass, or the
/// helper killed outright — is the tree supervisor's to clean up
/// ([`supervise_helper_tree`]), which outlives the helper and is the
/// backstop for all of them. On macOS, with no subreaper, the supervisor
/// finds an orphan only through a walk it took while the orphan's parent
/// lived, so a descendant that is born and orphaned between two of its
/// walks ([`TREE_SUPERVISOR_TICK`]) reparents to launchd, as does one that
/// double-forks inside that window; the application's sweep by the scan's
/// tree token ends those ([`sweep_scan_tree`]). Plugin code runs with the
/// user's own rights in any case, so the bound contains accident and
/// carelessness, not a plugin set on escaping.
#[cfg(unix)]
pub(super) fn kill_own_descendants() {
    // SAFETY: getpid has no preconditions and cannot fail.
    kill_descendants(unsafe { libc::getpid() });
}

#[cfg(not(unix))]
pub(super) fn kill_own_descendants() {}

/// Stop and kill every descendant of `root`, in at most
/// [`DESCENDANT_SWEEP_PASSES`] sweeps.
#[cfg(unix)]
pub(super) fn kill_descendants(root: libc::pid_t) {
    let mut killed = BTreeSet::new();
    for _ in 0..DESCENDANT_SWEEP_PASSES {
        let found = stop_unkilled_descendants(root, &killed);
        if found.is_empty() {
            return;
        }
        for pid in found {
            send_signal(pid, libc::SIGKILL);
            killed.insert(pid);
        }
    }
}

/// One sweep: walk `root`'s tree top-down, stopping each descendant not
/// already killed before reading its children, and return those.
#[cfg(unix)]
pub(super) fn stop_unkilled_descendants(
    root: libc::pid_t,
    killed: &BTreeSet<libc::pid_t>,
) -> Vec<libc::pid_t> {
    let mut found = Vec::new();
    let mut visited = BTreeSet::from([root]);
    let mut pending = vec![root];
    while let Some(parent) = pending.pop() {
        for child in child_pids(parent) {
            if visited.len() >= DESCENDANT_SWEEP_MAX_PROCESSES {
                return found;
            }
            if !visited.insert(child) {
                continue;
            }
            if !killed.contains(&child) {
                send_signal(child, libc::SIGSTOP);
                found.push(child);
            }
            pending.push(child);
        }
    }
    found
}

/// Signal one process. Never a group: a pid that is not positive is refused
/// rather than read as one.
#[cfg(unix)]
pub(super) fn send_signal(pid: libc::pid_t, signal: libc::c_int) {
    if pid <= 0 {
        return;
    }
    // SAFETY: kill takes plain values; a positive pid names one process.
    let _ = unsafe { libc::kill(pid, signal) };
}

/// The children of `parent`, from every one of its threads: a child is
/// listed under the thread that forked it.
#[cfg(target_os = "linux")]
pub(super) fn child_pids(parent: libc::pid_t) -> Vec<libc::pid_t> {
    let Ok(tasks) = fs::read_dir(format!("/proc/{parent}/task")) else {
        return Vec::new();
    };
    tasks
        .flatten()
        .filter_map(|task| fs::read_to_string(task.path().join("children")).ok())
        .flat_map(|children| {
            children
                .split_ascii_whitespace()
                .filter_map(|pid| pid.parse().ok())
                .collect::<Vec<libc::pid_t>>()
        })
        .collect()
}

/// The children of `parent`. `proc_listchildpids` fills at most the buffer
/// and returns how many pids it wrote; a child past the buffer is left to
/// the next sweep.
#[cfg(target_os = "macos")]
pub(super) fn child_pids(parent: libc::pid_t) -> Vec<libc::pid_t> {
    let mut pids: Vec<libc::pid_t> = vec![0; DESCENDANT_SWEEP_MAX_PROCESSES];
    let Ok(buffer_bytes) = libc::c_int::try_from(std::mem::size_of_val(pids.as_slice())) else {
        return Vec::new();
    };
    // SAFETY: `pids` is a writable buffer of exactly `buffer_bytes` bytes
    // that outlives the call.
    let written =
        unsafe { libc::proc_listchildpids(parent, pids.as_mut_ptr().cast(), buffer_bytes) };
    let Ok(written) = usize::try_from(written) else {
        return Vec::new();
    };
    pids.truncate(written.min(DESCENDANT_SWEEP_MAX_PROCESSES));
    pids.retain(|pid| *pid > 0 && *pid != parent);
    pids
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
pub(super) fn child_pids(_parent: libc::pid_t) -> Vec<libc::pid_t> {
    Vec::new()
}
