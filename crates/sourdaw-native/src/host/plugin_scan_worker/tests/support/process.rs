//! Process fixtures and liveness helpers shared by the containment and tree tests.

use super::*;

/// The production bounded spawn, through this test binary's tree
/// supervisor entry.
pub(in crate::host::plugin_scan_worker) fn run_bounded(
    command: &mut Command,
    timeout: Duration,
) -> Result<ExitStatus, ScanFailure> {
    run_bounded_in(
        &HELPER_REGISTRY,
        &TreeSupervisorLaunch::TestEntry,
        command,
        timeout,
    )
}

pub(in crate::host::plugin_scan_worker) fn args(values: &[&str]) -> Vec<OsString> {
    values.iter().map(OsString::from).collect()
}

#[cfg(unix)]
/// A killed process stays visible to `kill(pid, 0)` until its parent
/// reaps it, so "the group was killed" is only provable over a reap
/// window: keep polling until the signal probe reports ESRCH.
pub(in crate::host::plugin_scan_worker) fn process_is_gone_within(
    pid: i32,
    window: Duration,
) -> bool {
    let deadline = Instant::now() + window;
    loop {
        // SAFETY: `libc::kill` takes plain integers and touches no memory
        // of ours; signal 0 only probes whether `pid` exists.
        let probe = unsafe { libc::kill(pid, 0) };
        let gone =
            probe == -1 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH);
        if gone {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Whether `pid` has exited within `window`. An orphan is reaped by
/// whichever process adopted it, not by this test, so on Linux a zombie
/// still awaiting that reaper already counts as exited.
#[cfg(unix)]
pub(in crate::host::plugin_scan_worker) fn process_has_exited_within(
    pid: i32,
    window: Duration,
) -> bool {
    let deadline = Instant::now() + window;
    loop {
        #[cfg(target_os = "linux")]
        {
            let zombie = fs::read_to_string(format!("/proc/{pid}/stat"))
                .ok()
                .and_then(|stat| {
                    stat.rsplit_once(')')
                        .map(|(_, rest)| rest.trim_start().starts_with('Z'))
                })
                .unwrap_or(false);
            if zombie {
                return true;
            }
        }
        if process_is_gone_within(pid, Duration::ZERO) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Wait for `child` to exit, never longer than `window`.
pub(in crate::host::plugin_scan_worker) fn exit_status_within(
    child: &mut Child,
    window: Duration,
) -> Option<ExitStatus> {
    let deadline = Instant::now() + window;
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            return Some(status);
        }
        if Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Read a pid a child process wrote, never waiting longer than `window`.
#[cfg(unix)]
pub(in crate::host::plugin_scan_worker) fn read_pid_within(
    path: &Path,
    window: Duration,
) -> Option<i32> {
    let deadline = Instant::now() + window;
    loop {
        if let Some(pid) = fs::read_to_string(path)
            .ok()
            .and_then(|text| text.trim().parse::<i32>().ok())
            .filter(|pid| *pid > 0)
        {
            return Some(pid);
        }
        if Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Kills whatever a lifetime test left running, so a regression fails
/// the test instead of leaving a spinning process behind it.
#[cfg(unix)]
pub(in crate::host::plugin_scan_worker) struct Stragglers {
    pub(in crate::host::plugin_scan_worker) children: Vec<Child>,
    pub(in crate::host::plugin_scan_worker) pids: Vec<i32>,
    pub(in crate::host::plugin_scan_worker) files: Vec<PathBuf>,
}

#[cfg(unix)]
impl Stragglers {
    pub(in crate::host::plugin_scan_worker) fn cleaning(files: Vec<PathBuf>) -> Self {
        Self {
            children: Vec::new(),
            pids: Vec::new(),
            files,
        }
    }
}

#[cfg(unix)]
impl Drop for Stragglers {
    fn drop(&mut self) {
        for pid in &self.pids {
            if !process_is_gone_within(*pid, Duration::ZERO) {
                send_signal(*pid, libc::SIGKILL);
            }
        }
        for child in &mut self.children {
            let _ = child.kill();
            let _ = child.wait();
        }
        for file in &self.files {
            let _ = fs::remove_file(file);
        }
    }
}
