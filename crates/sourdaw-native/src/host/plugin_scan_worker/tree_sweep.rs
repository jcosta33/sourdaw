//! Descendant recording and token-based process-tree sweep.

use super::*;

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
