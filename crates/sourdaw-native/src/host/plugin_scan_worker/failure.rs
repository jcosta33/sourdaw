//! Scan failures, their published text and storage-fault attribution.

use super::*;

/// Why a scan through the bounded helper failed, as the supervisor sees it.
///
/// The variants are the failure kinds the supervisor treats differently:
/// [`ScanFailure::is_process_failure`] decides crash quarantine and
/// [`ScanFailure::is_response_limit_refusal`] decides which reason a row
/// carries. `Display` is the message the registry and the renderer receive, so
/// its text is a contract — rewording one needs a grep of `src/` and
/// `electron/` first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScanFailure {
    /// The helper child exited with a non-zero status, including a
    /// [`RESPONSE_WRITE_REFUSAL_EXIT_CODE`] the supervisor could not confirm.
    ExitedUnsuccessfully { path: PathBuf },
    /// The helper child ran past its bound and was killed.
    TimedOut,
    /// The helper exited cleanly but left something other than a regular file
    /// at its response path. Fixed text and the plugin path only: it is stored
    /// as a quarantine reason, so it never carries plugin-originated bytes or
    /// OS error text.
    ResponseTampered { path: PathBuf },
    /// The response measured past [`MAX_RESPONSE_BYTES`].
    ResponseOverLimit { bytes: usize },
    /// The helper reported that it could not write its response, and the
    /// supervisor's own write into the same directory failed with a storage
    /// fault; see [`process_failure`].
    ResponseWriteRefused { path: PathBuf },
    /// No scan backend is registered for the format.
    NoBackend { format: PluginFormat },
    /// The default launcher, this executable, could not be resolved.
    LauncherUnresolvable { cause: String },
    /// [`SCAN_WORKER_COMMAND_ENV`] did not parse as a command.
    LauncherInvalid { cause: String },
    /// [`SCAN_WORKER_COMMAND_ENV`] parsed but names an empty program.
    LauncherNamesNoProgram,
    /// [`SCAN_WORKER_COMMAND_ENV`] is not valid UTF-8.
    LauncherNotUtf8,
    /// The runtime scope that holds response directories refused.
    Scope(RuntimeScopeRefusal),
    /// The private response directory could not be created.
    ResponseDirectoryUncreatable { cause: String },
    /// The private response directory could not be pinned.
    ResponseDirectoryUnopenable { cause: String },
    /// The helper, or its tree supervisor, could not be spawned.
    HelperUnstartable { cause: String },
    /// The helper's exit could not be observed.
    HelperUnobservable { cause: String },
    /// The tree supervisor ended before it said it was spawning the helper.
    SupervisorEndedEarly,
    /// The response file could not be opened or read.
    ResponseUnreadable { cause: String },
    /// The helper exited cleanly without leaving a response.
    NoResponse { cause: String },
    /// The response did not parse as the helper's envelope.
    ResponseInvalid { cause: String },
    /// The response names this process as its writer.
    SameProcess,
    /// Text this module does not generate: the error the helper reported in
    /// its response (the plugin's own), or a caller's refusal.
    Refused(String),
}

impl ScanFailure {
    /// Whether this is the process-level failure crash quarantine exists to
    /// catch: the helper child exited unsuccessfully, ran past its bound and
    /// was killed, or left a response that is not a regular file.
    ///
    /// The helper itself only ever writes a regular file, so a FIFO, symlink,
    /// device or reparse point at the response path is the plugin's own code
    /// tampering with the helper's output — as much evidence against the
    /// binary as a crash.
    ///
    /// Distinct from a data-level refusal — a malformed response, an
    /// oversized payload, an unregistered format — which says the *read*
    /// failed, not that the binary itself is dangerous to keep re-running.
    /// Only a process failure is evidence worth quarantining a binary over
    /// (#2911).
    pub fn is_process_failure(&self) -> bool {
        matches!(
            self,
            Self::ExitedUnsuccessfully { .. } | Self::ResponseTampered { .. } | Self::TimedOut
        )
    }

    /// Whether this is the helper's own response limit rather than anything
    /// the plugin did — an oversized response, or any other failure to write
    /// one.
    pub fn is_response_limit_refusal(&self) -> bool {
        matches!(
            self,
            Self::ResponseOverLimit { .. } | Self::ResponseWriteRefused { .. }
        )
    }
}

impl std::fmt::Display for ScanFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ExitedUnsuccessfully { path } => write!(
                formatter,
                "Plugin scan helper exited unsuccessfully for {}",
                path.display()
            ),
            Self::TimedOut => formatter.write_str("Plugin scan helper timed out"),
            Self::ResponseTampered { path } => write!(
                formatter,
                "Plugin scan helper response was not a regular file for {}",
                path.display()
            ),
            Self::ResponseOverLimit { bytes } => write!(
                formatter,
                "Plugin scan helper response of {bytes} bytes exceeded the scan helper's {MAX_RESPONSE_BYTES}-byte limit"
            ),
            Self::ResponseWriteRefused { path } => write!(
                formatter,
                "Plugin scan helper could not write its response for {}; the scan helper's response limit is {MAX_RESPONSE_BYTES} bytes",
                path.display()
            ),
            Self::NoBackend { format } => write!(
                formatter,
                "No plugin scan backend for format {}",
                format.wire_name()
            ),
            Self::LauncherUnresolvable { cause } => write!(
                formatter,
                "Cannot resolve plugin scan helper executable: {cause}"
            ),
            Self::LauncherInvalid { cause } => write!(
                formatter,
                "{SCAN_WORKER_COMMAND_ENV} is not a valid command: {cause}"
            ),
            Self::LauncherNamesNoProgram => {
                write!(formatter, "{SCAN_WORKER_COMMAND_ENV} names no program")
            }
            Self::LauncherNotUtf8 => write!(formatter, "{SCAN_WORKER_COMMAND_ENV} is not valid UTF-8"),
            Self::Scope(refusal) => refusal.fmt(formatter),
            Self::ResponseDirectoryUncreatable { cause } => write!(
                formatter,
                "Cannot create plugin scan response directory: {cause}"
            ),
            Self::ResponseDirectoryUnopenable { cause } => write!(
                formatter,
                "Cannot open plugin scan response directory: {cause}"
            ),
            Self::HelperUnstartable { cause } => {
                write!(formatter, "Cannot start plugin scan helper: {cause}")
            }
            Self::HelperUnobservable { cause } => {
                write!(formatter, "Cannot observe plugin scan helper: {cause}")
            }
            Self::SupervisorEndedEarly => {
                formatter.write_str("Plugin scan tree supervisor ended before it started a helper")
            }
            Self::ResponseUnreadable { cause } => {
                write!(formatter, "Cannot read plugin scan helper response: {cause}")
            }
            Self::NoResponse { cause } => {
                write!(formatter, "Plugin scan helper returned no metadata: {cause}")
            }
            Self::ResponseInvalid { cause } => {
                write!(formatter, "Plugin scan helper returned invalid metadata: {cause}")
            }
            Self::SameProcess => formatter
                .write_str("Plugin metadata extraction did not cross a process boundary"),
            Self::Refused(message) => formatter.write_str(message),
        }
    }
}

impl std::error::Error for ScanFailure {}

impl From<RuntimeScopeRefusal> for ScanFailure {
    fn from(refusal: RuntimeScopeRefusal) -> Self {
        Self::Scope(refusal)
    }
}

/// The leaf worker's exit code when it could not create or write its
/// response file.
///
/// Distinct from the generic non-zero exit ([`WorkerRole::Malformed`], no
/// backend for the format) on purpose: those and a crashing plugin all share
/// exit code 2 and are indistinguishable from here, which is fine because
/// every one of them is either a genuine process failure or a caller error
/// that never reaches a real plugin. A response-write refusal is neither — it
/// can fire for every candidate in one scan on a systemic fault (a full disk,
/// an exhausted quota, a filesystem gone read-only) that has nothing to do
/// with any plugin being dangerous, and folding it into the same exit code as
/// a crash would quarantine every binary the process ever touched.
///
/// The code alone proves nothing, though: the plugin runs inside the helper
/// and can call `exit(3)` itself (#6662). [`process_failure`] therefore keeps
/// the refusal class only when the supervisor's own write into the same
/// directory fails with a storage fault too; an exit 3 without that is a
/// process failure and quarantines.
pub(super) const RESPONSE_WRITE_REFUSAL_EXIT_CODE: i32 = 3;

/// The refusal `scan_worker` reports for a helper that exited unsuccessfully.
///
/// Every non-zero exit is [`ScanFailure::ExitedUnsuccessfully`], which
/// quarantines, unless the helper exited [`RESPONSE_WRITE_REFUSAL_EXIT_CODE`]
/// *and* `probe_write` — the supervisor's own write into the same response
/// directory — fails with a storage fault. Only then is it
/// [`ScanFailure::ResponseWriteRefused`], which never quarantines.
///
/// Anything the helper writes or exits with, the plugin running inside it can
/// write or exit with too, so the helper's word decides nothing (#6662). The
/// probe is evidence from outside the helper: a storage fault is a property of
/// the filesystem, which a plugin can produce only by making it true — and a
/// disk that is genuinely full is exactly the systemic fault this class exists
/// to keep from quarantining every candidate. A permission refusal is not
/// such evidence: the supervisor created the directory writable moments ago,
/// so a directory that refuses it now was changed by a process of this user,
/// and the plugin is one.
///
/// A full disk is the one storage fault a plugin can make true, by writing
/// until the volume runs out, so [`helper_filled_the_volume`] attributes it to
/// the helper on either of two readings in `evidence`. The volume had room for
/// a whole response and headroom before this helper started (#6936), or a
/// recent earlier run of the same binary itself consumed
/// [`CONSUMPTION_FOR_HELPER_ATTRIBUTION`], which is how a plugin splitting the
/// fill across scans shows: most of the volume on one that exits 0, the rest
/// on the next (#6943). A volume that was short before this spawn, for a
/// binary with no such run recorded, keeps the refusal. When this spawn's free
/// space could not be read, attribution rests on the recorded consumption
/// alone.
///
/// The probe runs only for exit 3, after the helper is gone, so a storage
/// fault that clears in between reads as a process failure; a full rescan
/// clears that quarantine.
pub(super) fn process_failure(
    path: &Path,
    status: &ExitStatus,
    evidence: FillEvidence,
    probe_write: impl FnOnce() -> std::io::Result<()>,
) -> ScanFailure {
    let path = path.to_path_buf();
    if status.code() == Some(RESPONSE_WRITE_REFUSAL_EXIT_CODE)
        && probe_write().is_err_and(|error| {
            is_storage_fault(&error) && !helper_filled_the_volume(&error, evidence)
        })
    {
        return ScanFailure::ResponseWriteRefused { path };
    }
    ScanFailure::ExitedUnsuccessfully { path }
}

/// The free space a volume needs before the helper starts for a full disk
/// afterwards to be the helper's doing: one maximal response plus 1 GiB.
pub(super) const ROOM_FOR_HELPER_ATTRIBUTION: u64 = MAX_RESPONSE_BYTES + 1024 * 1024 * 1024;

/// How much free space one run of a binary must have consumed for a later
/// full disk to be that binary's doing: 1 GiB.
///
/// A scan helper writes one response of at most [`MAX_RESPONSE_BYTES`], and
/// a plugin's scan entry points have no reason to write files at all, so a
/// run that took a gibibyte from the volume wrote far more than any scan
/// needs. A user filling the disk between scans is never measured against a
/// binary, because no helper of it was running.
pub(super) const CONSUMPTION_FOR_HELPER_ATTRIBUTION: u64 = 1024 * 1024 * 1024;

/// The readings [`helper_filled_the_volume`] decides a full disk from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct FillEvidence {
    /// The volume's free space before this helper spawned.
    pub(super) room_before_spawn: Option<u64>,
    /// The most free space a recent earlier run of the same binary consumed
    /// between its spawn and its exit.
    pub(super) recorded_consumption: Option<u64>,
}

/// Whether the probe's full disk is one the helper made: the volume had
/// [`ROOM_FOR_HELPER_ATTRIBUTION`] before this spawn and none after it, or a
/// recent run of the binary consumed [`CONSUMPTION_FOR_HELPER_ATTRIBUTION`].
///
/// Both readings span a helper's run and nothing outside it, so the one
/// wrong quarantine they admit comes from another process writing during
/// that run: more than the headroom inside this helper's deadline, or more
/// than the consumption bound inside an earlier run's, recorded against that
/// binary for the window the registry keeps it. That cost is bounded: the
/// quarantine is persisted with its reason, named in every scan response, and
/// cleared by the user's retry-quarantined rescan. A plugin that instead
/// escapes needs a volume already within the headroom of full, where filling
/// it costs the user little more, or must fill it in runs of under a gibibyte
/// each, one helper run per scan that rereads its changed file. A plugin cannot make a filesystem read-only
/// or a device fail, so only `StorageFull` is attributed.
///
/// `QuotaExceeded` stays unattributed (#6942) because no pre-spawn reading can
/// say whose limit a later EDQUOT hit. `statvfs` reports the volume, not a
/// quota. macOS APFS has no user quotas and the `libc` crate binds no
/// `quotactl` there. On Linux, `quotactl(Q_GETQUOTA)` needs the block device
/// behind the response directory, which only a `/proc/self/mountinfo` parse
/// finds, and `quotactl_fd` needs kernel 5.14 and a raw syscall. Either reads
/// one user quota, while EDQUOT also comes from group quotas, project quotas
/// on ext4 and XFS, btrfs qgroups and NFS server quotas, none of which it
/// sees. Attributing against user headroom alone would quarantine a good
/// plugin whenever one of those is the limit hit.
pub(super) fn helper_filled_the_volume(error: &std::io::Error, evidence: FillEvidence) -> bool {
    let had_room = evidence
        .room_before_spawn
        .is_some_and(|room| room >= ROOM_FOR_HELPER_ATTRIBUTION);
    let consumed_before = evidence
        .recorded_consumption
        .is_some_and(|consumed| consumed >= CONSUMPTION_FOR_HELPER_ATTRIBUTION);
    error.kind() == std::io::ErrorKind::StorageFull && (had_room || consumed_before)
}

/// The free space a run consumed: the fall from the reading before its spawn
/// to the reading after its exit. Space freed meanwhile reads as none.
pub(super) fn consumed_during_run(
    room_before_spawn: Option<u64>,
    room_after_exit: Option<u64>,
) -> Option<u64> {
    Some(room_before_spawn?.saturating_sub(room_after_exit?))
}

/// Whether a write failed because of the storage itself rather than anything
/// a same-user process can set on a file or directory: a full disk, an
/// exhausted quota, a read-only filesystem, or a device I/O error. A
/// permission or missing-entry error is never one; see [`process_failure`].
pub(super) fn is_storage_fault(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        std::io::ErrorKind::StorageFull
            | std::io::ErrorKind::QuotaExceeded
            | std::io::ErrorKind::ReadOnlyFilesystem
    ) || is_device_io_error(error)
}

/// A failing disk. Matched by OS code because std leaves it uncategorized.
#[cfg(unix)]
pub(super) fn is_device_io_error(error: &std::io::Error) -> bool {
    error.raw_os_error() == Some(libc::EIO)
}

#[cfg(windows)]
pub(super) fn is_device_io_error(error: &std::io::Error) -> bool {
    const ERROR_IO_DEVICE: i32 = 1117;
    error.raw_os_error() == Some(ERROR_IO_DEVICE)
}

#[cfg(not(any(unix, windows)))]
pub(super) fn is_device_io_error(_error: &std::io::Error) -> bool {
    false
}

/// The registry-facing reason for a response-write refusal.
///
/// The plugin answered — the instance was created and inspected successfully,
/// and the helper failed only when writing the answer down — so the generic
/// "could not safely complete inspection" reason would blame the plugin for
/// silence that was the helper's. This says which one it was, with the limit
/// as a number and nothing else: it is published through
/// `parameter_metadata_reason`, whose contract is a safe scanner disposition,
/// never a plugin-originated diagnostic payload.
pub fn response_limit_metadata_reason() -> String {
    format!(
        "The plugin answered the scan, but the scan helper could not write its response — its response limit is {MAX_RESPONSE_BYTES} bytes — so no parameter contract was recorded."
    )
}
