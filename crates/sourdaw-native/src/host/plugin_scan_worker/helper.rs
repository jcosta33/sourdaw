//! Helper registry: spawn, bounded wait, tree tie and stop helpers.

use super::*;

/// Every helper this process has running, and whether it was told to stop.
///
/// Production uses the one process-wide [`HELPER_REGISTRY`]; every function
/// below takes the registry it works on so a test's stop never leaks into
/// another test's spawns.
///
/// Spawning and deregistering happen under the lock that a stop holds while
/// it kills, so no helper starts after a stop and no kill can land on a pid
/// the OS has already handed to another process: a pid leaves the set before
/// or as its process is reaped, never after.
///
/// Once stopped, no entry point returns to its caller: a thread that asks to
/// spawn, reap or forget a helper parks for the rest of the process's life
/// (see [`park_until_process_exit`]).
pub(super) struct HelperRegistry {
    pub(super) state: Mutex<HelperRegistryState>,
}

pub(super) struct HelperRegistryState {
    pub(super) stopping: bool,
    pub(super) live: BTreeSet<u32>,
    /// The tree token of every scan whose own sweep has not yet returned
    /// ([`SCAN_TREE_TOKEN_ENV`]). A token outlives its supervisor's entry in
    /// `live`: the scan sweeps only after the supervisor is reaped, and a
    /// stop that lands in between must still sweep for it.
    pub(super) tree_tokens: BTreeSet<String>,
}

/// Stop exists only for a process about to exit, and a stopped scan has no
/// truthful answer: any value returned to the walk — a refusal or an exit
/// status — would let it publish a registry that drops every candidate it
/// did not reach. So the calling thread never returns, and the process's
/// exit ends it. The loop absorbs `park`'s spurious wake-ups.
pub(super) fn park_until_process_exit() -> ! {
    loop {
        std::thread::park();
    }
}

impl HelperRegistry {
    pub(super) const fn new() -> Self {
        Self {
            state: Mutex::new(HelperRegistryState {
                stopping: false,
                live: BTreeSet::new(),
                tree_tokens: BTreeSet::new(),
            }),
        }
    }

    /// Nothing panics while holding the lock, so a poisoned one still holds
    /// a consistent set.
    pub(super) fn lock(&self) -> MutexGuard<'_, HelperRegistryState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The lock, or never: once stopped, the guard is released and the
    /// calling thread parks.
    pub(super) fn lock_unless_stopped(&self) -> MutexGuard<'_, HelperRegistryState> {
        let state = self.lock();
        if state.stopping {
            drop(state);
            park_until_process_exit();
        }
        state
    }

    /// Spawn and register a helper, with the tree token its scan set on
    /// `command`, so a stop can sweep what escaped the helper's parentage.
    pub(super) fn spawn(
        &self,
        command: &mut Command,
        tree_token: Option<&str>,
    ) -> Result<Child, ScanFailure> {
        let mut state = self.lock_unless_stopped();
        let child = command
            .spawn()
            .map_err(|error| ScanFailure::HelperUnstartable {
                cause: error.to_string(),
            })?;
        state.live.insert(child.id());
        if let Some(tree_token) = tree_token {
            state.tree_tokens.insert(tree_token.to_owned());
        }
        Ok(child)
    }

    /// Drop a scan's tree token once its own sweep has returned. Once
    /// stopped, the caller parks instead, as on every other entry point.
    #[cfg(unix)]
    pub(super) fn release_tree_token(&self, tree_token: &str) {
        let mut state = self.lock_unless_stopped();
        state.tree_tokens.remove(tree_token);
    }

    /// Reap the helper if it has exited, deregistering it under the same lock.
    /// Whatever the plugin left running in the helper's tree is killed first,
    /// on a clean exit as on any other (see [`reap_exited_helper`]).
    pub(super) fn try_reap(&self, child: &mut Child) -> std::io::Result<Option<ExitStatus>> {
        let mut state = self.lock_unless_stopped();
        let Some(status) = reap_exited_helper(child)? else {
            return Ok(None);
        };
        state.live.remove(&child.id());
        Ok(Some(status))
    }

    /// Take a helper out of the set before its spawner reaps it itself.
    pub(super) fn forget(&self, child: &Child) {
        let mut state = self.lock_unless_stopped();
        state.live.remove(&child.id());
    }

    /// Kill every live helper's tree and park every later caller, so the
    /// stopped scan never answers. A parked scan never finishes its own sweep
    /// by tree token ([`sweep_scan_tree`]), so the stop sweeps, after the
    /// kills by parentage, for every token still registered. The sweeps
    /// share one [`TREE_SWEEP_BOUND`], so a stop with many scans live delays
    /// the process's exit by that bound, plus one pass for each later token,
    /// rather than by one bound per scan. A scan thread sweeping the same
    /// token at the same time kills the same processes.
    pub(super) fn stop(&self) {
        let mut state = self.lock();
        state.stopping = true;
        for pid in &state.live {
            kill_helper_tree(*pid);
        }
        let deadline = Instant::now() + TREE_SWEEP_BOUND;
        for tree_token in &state.tree_tokens {
            sweep_scan_tree(tree_token, deadline);
        }
    }
}

pub(super) static HELPER_REGISTRY: HelperRegistry = HelperRegistry::new();

/// Kill every scan helper this process has running, and park every scan
/// thread that next asks the registry for anything, so a stopped scan never
/// answers and never publishes. For a process that is about to exit: nothing
/// undoes it, and the exit is what ends the parked threads.
pub fn stop_plugin_scan_helpers() {
    HELPER_REGISTRY.stop();
}

/// How the application starts the tree supervisor for one helper.
#[cfg_attr(
    not(unix),
    allow(
        dead_code,
        reason = "Windows bounds each helper's tree with a kill-on-close job and starts no tree supervisor"
    )
)]
pub(super) enum TreeSupervisorLaunch<'a> {
    /// The helper's own launch command, re-entered with
    /// [`TREE_SUPERVISOR_ARGUMENT`].
    Helper(&'a ScanWorkerCommand),
    /// This test binary's supervisor entry, handed the helper's command line
    /// through [`TEST_TREE_SUPERVISOR_ARGV_ENV`].
    #[cfg(test)]
    TestEntry,
}

impl TreeSupervisorLaunch<'_> {
    /// The supervisor's command for `helper`: the helper's whole command
    /// line after the marker, and the helper's environment, which the helper
    /// inherits through the supervisor.
    #[cfg(unix)]
    pub(super) fn command_for(&self, helper: &Command) -> Command {
        let helper_line = std::iter::once(helper.get_program()).chain(helper.get_args());
        let mut command = match self {
            Self::Helper(launcher) => {
                let mut command = Command::new(&launcher.program);
                command
                    .args(&launcher.args)
                    .arg(TREE_SUPERVISOR_ARGUMENT)
                    .args(helper_line);
                command
            }
            #[cfg(test)]
            Self::TestEntry => {
                let line: Vec<String> = helper_line
                    .map(|argument| argument.to_string_lossy().into_owned())
                    .collect();
                let mut command =
                    Command::new(std::env::current_exe().expect("test executable should exist"));
                command
                    .args([
                        "--exact",
                        "host::plugin_scan_worker::tests::tree_supervisor::tree_supervisor_child",
                    ])
                    .env(
                        TEST_TREE_SUPERVISOR_ARGV_ENV,
                        serde_json::to_string(&line).expect("a string list serializes"),
                    );
                command
            }
        };
        for (key, value) in helper.get_envs() {
            match value {
                Some(value) => command.env(key, value),
                None => command.env_remove(key),
            };
        }
        command
    }
}

/// The application's end of one tree supervisor's socket. Holding it keeps
/// the supervisor watching; closing it, on purpose or by the application's
/// death, ends the helper's tree.
pub(super) struct TreeTie {
    #[cfg(unix)]
    pub(super) socket: Option<std::os::unix::net::UnixStream>,
}

impl TreeTie {
    /// Release the supervisor at the scan's bound and give it
    /// [`TREE_RELEASE_GRACE`] to end its tree and exit. Returns whether it
    /// did and was reaped; otherwise the caller kills what it can reach.
    ///
    /// Shutting down the application's writing half is end-of-file to the
    /// supervisor, while the socket stays open for its [`Self::report`].
    #[cfg(unix)]
    pub(super) fn release_and_reap(
        &mut self,
        registry: &HelperRegistry,
        child: &mut Child,
    ) -> bool {
        let Some(socket) = self.socket.as_ref() else {
            return false;
        };
        // An error means the supervisor's end is already closed, which is
        // the same end-of-file.
        let _ = socket.shutdown(std::net::Shutdown::Write);
        let deadline = Instant::now() + TREE_RELEASE_GRACE;
        while Instant::now() < deadline {
            match registry.try_reap(child) {
                Ok(Some(_)) => return true,
                Ok(None) => std::thread::sleep(Duration::from_millis(10)),
                Err(_) => return false,
            }
        }
        false
    }

    #[cfg(not(unix))]
    pub(super) fn release_and_reap(
        &mut self,
        _registry: &HelperRegistry,
        _child: &mut Child,
    ) -> bool {
        false
    }

    /// What the exited supervisor reported. Read without blocking: the
    /// supervisor has exited, and nothing else holds its end.
    #[cfg(unix)]
    pub(super) fn report(&mut self) -> TreeReport {
        let Some(socket) = self.socket.as_mut() else {
            return TreeReport::default();
        };
        if socket.set_nonblocking(true).is_err() {
            return TreeReport::default();
        }
        let mut report = Vec::new();
        let mut buffer = [0_u8; 256];
        while report.len() < TREE_REPORT_MAX_BYTES {
            match socket.read(&mut buffer) {
                Ok(0) => break,
                Ok(read) => report.extend_from_slice(&buffer[..read]),
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
        parse_tree_report(&report)
    }
}

/// Start the helper under a tree supervisor and wait for it within
/// `timeout`.
///
/// The supervisor leads its own process group; the helper it starts leads
/// another. The application holds one end of a socket pair, the supervisor
/// the other as its standard input, so the application's death in any form
/// reaches the supervisor as end-of-file. Exit status and response file
/// reach the application exactly as the helper left them.
#[cfg(unix)]
pub(super) fn run_bounded_in(
    registry: &HelperRegistry,
    supervisor: &TreeSupervisorLaunch<'_>,
    command: &mut Command,
    timeout: Duration,
) -> Result<ExitStatus, ScanFailure> {
    use std::os::unix::process::CommandExt;
    let (application_end, supervisor_end) =
        std::os::unix::net::UnixStream::pair().map_err(|error| ScanFailure::HelperUnstartable {
            cause: error.to_string(),
        })?;
    let tree_token = uuid::Uuid::new_v4().to_string();
    command.env(SCAN_TREE_TOKEN_ENV, &tree_token);
    let mut supervised = supervisor.command_for(command);
    supervised
        .process_group(0)
        .stdin(Stdio::from(std::os::fd::OwnedFd::from(supervisor_end)))
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = registry.spawn(&mut supervised, Some(&tree_token))?;
    // Drops the application's copy of the supervisor's end.
    drop(supervised);
    let mut tie = TreeTie {
        socket: Some(application_end),
    };
    let waited = wait_bounded(registry, &mut child, timeout, &mut tie);
    // Every way out of the wait, the bound and a lost observation included,
    // has reaped the supervisor; one that died before its done record left
    // the helper's group to the application. Whatever of the tree escaped
    // both still carries the scan's token.
    let report = tie.report();
    kill_orphaned_helper_group(&report);
    sweep_scan_tree(&tree_token, Instant::now() + TREE_SWEEP_BOUND);
    registry.release_tree_token(&tree_token);
    let status = waited?;
    match tree_report_refusal(&report) {
        Some(refusal) => Err(refusal),
        None => Ok(status),
    }
}

#[cfg(not(unix))]
pub(super) fn run_bounded_in(
    registry: &HelperRegistry,
    _supervisor: &TreeSupervisorLaunch<'_>,
    command: &mut Command,
    timeout: Duration,
) -> Result<ExitStatus, ScanFailure> {
    // The kill-on-close job bounds the whole tree; no token is needed.
    let mut child = registry.spawn(command, None)?;
    #[cfg(windows)]
    let _job = KillOnCloseJob::assign(&child);
    wait_bounded(registry, &mut child, timeout, &mut TreeTie {})
}

/// A job that kills the helper's whole tree when its handle closes — when the
/// spawner reaps the helper, or when the OS closes the handle of a spawner
/// that died. Failing to create or assign it never fails the scan: the
/// helper's own watchdog still holds, and it is also what covers the short
/// window between spawn and assignment.
#[cfg(windows)]
pub(super) struct KillOnCloseJob(windows::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl KillOnCloseJob {
    pub(super) fn assign(child: &Child) -> Option<Self> {
        use std::os::windows::io::AsRawHandle;
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        // SAFETY: an anonymous job with default security; failure is an error.
        let job = Self(unsafe { CreateJobObjectW(None, PCWSTR::null()) }.ok()?);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: `limits` outlives the call and the length is its own size.
        unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                std::ptr::from_ref(&limits).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        }
        .ok()?;
        // SAFETY: the child's handle is open until `child` is dropped, which
        // is after this call.
        unsafe { AssignProcessToJobObject(job.0, HANDLE(child.as_raw_handle())) }.ok()?;
        Some(job)
    }
}

#[cfg(windows)]
impl Drop for KillOnCloseJob {
    fn drop(&mut self) {
        // SAFETY: this wrapper owns the handle and closes it once.
        let _ = unsafe { windows::Win32::Foundation::CloseHandle(self.0) };
    }
}

pub(super) fn wait_bounded(
    registry: &HelperRegistry,
    child: &mut Child,
    timeout: Duration,
    tie: &mut TreeTie,
) -> Result<ExitStatus, ScanFailure> {
    let deadline = Instant::now() + timeout;
    loop {
        match registry.try_reap(child) {
            Ok(Some(status)) => return Ok(status),
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Ok(None) => {
                terminate_process_tree(registry, child, tie);
                return Err(ScanFailure::TimedOut);
            }
            Err(error) => {
                terminate_process_tree(registry, child, tie);
                return Err(ScanFailure::HelperUnobservable {
                    cause: error.to_string(),
                });
            }
        }
    }
}

/// Kill and reap the helper's tree: on Unix by releasing its tree
/// supervisor, which can reach what the application cannot, and by the
/// application's own kill when the supervisor does not end in time.
pub(super) fn terminate_process_tree(
    registry: &HelperRegistry,
    child: &mut Child,
    tie: &mut TreeTie,
) {
    if tie.release_and_reap(registry, child) {
        return;
    }
    registry.forget(child);
    kill_helper_tree(child.id());
    let _ = child.kill();
    let _ = child.wait();
}

/// Reap the application's child once it has exited — on Unix the tree
/// supervisor, which ran its helper — after killing its tree.
///
/// The group is killed while the helper is still an unreaped zombie: a zombie
/// keeps its pid, so the group id cannot yet belong to an unrelated process.
/// Killing after the reap would race the pid's reuse. `waitid` with `WNOWAIT`
/// observes the exit without reaping, and `try_wait` then reaps it.
#[cfg(unix)]
pub(super) fn reap_exited_helper(child: &mut Child) -> std::io::Result<Option<ExitStatus>> {
    if !helper_has_exited(child.id())? {
        return Ok(None);
    }
    kill_helper_tree(child.id());
    child.try_wait()
}

#[cfg(not(unix))]
pub(super) fn reap_exited_helper(child: &mut Child) -> std::io::Result<Option<ExitStatus>> {
    child.try_wait()
}

/// Whether the helper has exited, leaving it waitable.
#[cfg(unix)]
pub(super) fn helper_has_exited(pid: u32) -> std::io::Result<bool> {
    let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
    // SAFETY: `info` is a writable siginfo_t that outlives the call, and
    // WNOHANG keeps the call from blocking; WNOWAIT leaves the child unreaped.
    let observed = unsafe {
        libc::waitid(
            libc::P_PID,
            pid,
            info.as_mut_ptr(),
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        )
    };
    if observed == -1 {
        let error = std::io::Error::last_os_error();
        if error.kind() == std::io::ErrorKind::Interrupted {
            return Ok(false);
        }
        return Err(error);
    }
    // SAFETY: an all-zero siginfo_t is a valid value, and waitid either left
    // it so (nothing has exited yet) or filled it in.
    let info = unsafe { info.assume_init() };
    Ok(siginfo_pid(&info) != 0)
}

/// Kill the tree under the application's child, the tree supervisor. Both
/// the supervisor and the helper it starts begin as the leaders of the
/// process groups named by their pids.
///
/// The supervisor is stopped first, so it can reap nothing — no child's pid
/// can be freed — during the kill. Every descendant is then swept while
/// each is alive and stopped: a descendant that called `setsid`, or a helper
/// that moved to another group, has left the group but not the tree, and on
/// macOS, with no subreaper, a helper killed before the sweep would hand
/// its children to launchd, out of every walk. Each of the supervisor's
/// children's groups is killed next, with the child itself (the helper's,
/// and on Linux the group of any `setsid` orphan it adopted;
/// [`kill_led_group`]): the children were listed before the sweep and stay
/// unreaped, so their pids still name them. The supervisor's own group and
/// the supervisor go last. ESRCH from any of the signals means that process
/// or group is already gone.
#[cfg(unix)]
pub(super) fn kill_helper_tree(pid: u32) {
    let Ok(group) = libc::pid_t::try_from(pid) else {
        return;
    };
    send_signal(group, libc::SIGSTOP);
    let children = child_pids(group);
    kill_descendants(group);
    for &child in &children {
        kill_led_group(child);
    }
    #[cfg(all(test, target_os = "macos"))]
    await_children_released(&children);
    kill_led_group(group);
}

/// Test builds only, macOS: wait, within a second, until each killed child
/// of the supervisor has finished exiting and so holds no children, which
/// launchd then holds instead. It pins the kill's order against the timing
/// of an exit: whatever runs after it sees the helper already gone, as a
/// slower walk on a loaded machine would.
#[cfg(all(test, target_os = "macos"))]
pub(super) fn await_children_released(children: &[libc::pid_t]) {
    let deadline = Instant::now() + Duration::from_secs(1);
    while children.iter().any(|child| !child_pids(*child).is_empty()) {
        if Instant::now() >= deadline {
            return;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[cfg(all(unix, target_os = "linux"))]
pub(super) fn siginfo_pid(info: &libc::siginfo_t) -> libc::pid_t {
    // SAFETY: waitid filled the SIGCHLD member, or left it zeroed.
    unsafe { info.si_pid() }
}

#[cfg(all(unix, not(target_os = "linux")))]
pub(super) fn siginfo_pid(info: &libc::siginfo_t) -> libc::pid_t {
    info.si_pid
}

#[cfg(windows)]
pub(super) fn kill_helper_tree(pid: u32) {
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .status();
}

#[cfg(not(any(unix, windows)))]
pub(super) fn kill_helper_tree(_pid: u32) {}
