//! Worker arguments, response protocol and response-directory limits.

use super::*;

pub const WORKER_ARGUMENT: &str = "--sourdaw-plugin-scan-worker";

/// The worker that creates a live CLAP instance and inspects it.
///
/// One instance answers everything discovery needs from a plugin that is not
/// merely a descriptor — its parameter contract, its declared audio ports, and
/// whether it has an editor. Adding a query does not add a process: the
/// isolation shape is unchanged, still one bounded child per plugin whose crash
/// or hang is the supervisor's problem and not the app's.
pub const INSTANCE_WORKER_ARGUMENT: &str = "--sourdaw-plugin-instance-scan-worker";

/// The whole time one candidate's helper is allowed to run, whichever pass
/// spawned it.
///
/// `pub(crate)` because the scan walk hands every candidate exactly this bound
/// (`commands::plugins`). A helper handed less is killed for the walk's clock
/// rather than its own, and the refusal it reports cannot be told apart from a
/// plugin that genuinely hangs — so the two bounds have to be the same value.
///
/// Ten seconds because a large sampled instrument legitimately needs more than
/// a couple of them to load its entry point and answer: killing it earlier
/// quarantines a working plugin for being big, and quarantine is a record the
/// user has to clear by hand. A plugin that is genuinely wedged is still
/// bounded — this decides how long a scan waits before saying so, not whether
/// it ever does.
pub(crate) const WORKER_TIMEOUT: Duration = Duration::from_secs(10);

/// The largest response a leaf worker may write and the supervisor will read.
///
/// Sized from measurement, and the measurement is enforced rather than trusted:
/// `the_response_limit_admits_the_stated_worst_case_parameter_list` serializes
/// a parameter list at `MAX_RESPONSE_PARAMETERS`, every descriptor maximal (a
/// 128-byte name beside a 128-byte module — the scanner's own text caps — plus
/// a full-width id, three full-width floats and four booleans), and fails the
/// moment the compact JSON outgrows this bound or loses its headroom.
///
/// The former 256 KiB cap was sized for the CLAP world, where the scanner
/// bounds its own parameter walks (at most 256 descriptors carrying at most
/// 32 KiB of name text), so no instance response could come near it. VST3's
/// parameter walk is bounded by nothing but the plugin's own parameter count,
/// and a large instrument answers in full — so the old cap refused the whole
/// response, the helper exited 3, and the plugin's registry row was stored as
/// if it had never answered (#3866).
///
/// The supervisor's read is `take(MAX_RESPONSE_BYTES + 1)`, so its buffering
/// is this constant and nothing more. The worker child collects the parameter
/// list before any serialization; that cost is the scanner's shape, unchanged
/// by this bound.
pub(super) const MAX_RESPONSE_BYTES: u64 = 16 * 1024 * 1024;

/// The parameter-count policy behind [`MAX_RESPONSE_BYTES`], stated here
/// because the scanner does not bound the count for every format: 16,384
/// descriptors is beyond any known instrument, including modular-scale hosts
/// that expose thousands. At the enforced measurement
/// (`the_response_limit_admits_the_stated_worst_case_parameter_list`) that
/// list serializes to 7,542,027 bytes compact, and the byte cap is the
/// smallest power of two that keeps at least twofold headroom above it.
#[cfg(test)]
pub(super) const MAX_RESPONSE_PARAMETERS: usize = 16_384;

/// Env var a host sets to describe how a leaf worker process is launched.
///
/// The default — re-executing this process — holds only where the executable
/// scans its own arguments on startup. A host whose executable is a runtime
/// rather than the application (it is handed a script, and would treat a bare
/// `--sourdaw-plugin-scan-worker` as an unknown option) has to say how to get
/// back into worker mode, and this is where it says it.
///
/// The value is a JSON object, deliberately transport- and shell-agnostic:
///
/// ```json
/// { "program": "…", "args": ["…"], "env": { "…": "…" } }
/// ```
///
/// `args` is prepended to the worker arguments and `env` is added to the child's
/// environment. Nothing about the policy moves: the child is still bounded, still
/// killed as a process group at the deadline, and still the only process that
/// loads a plugin entry point.
pub const SCAN_WORKER_COMMAND_ENV: &str = "SOURDAW_PLUGIN_SCAN_WORKER_COMMAND";

/// How a leaf worker process is launched. See [`SCAN_WORKER_COMMAND_ENV`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScanWorkerCommand {
    /// `PathBuf` and `String`, not `OsString`: serde renders an `OsString` as a
    /// tagged byte enum rather than a plain JSON string, so a host writing the
    /// obvious `"program": "/path"` would fail to parse.
    pub program: PathBuf,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

impl ScanWorkerCommand {
    /// Re-execute this process: the application binary scans its own argv.
    pub(super) fn from_current_exe() -> Result<Self, ScanFailure> {
        Ok(Self {
            program: std::env::current_exe().map_err(|error| {
                ScanFailure::LauncherUnresolvable {
                    cause: error.to_string(),
                }
            })?,
            args: Vec::new(),
            env: BTreeMap::new(),
        })
    }

    /// Parse a host's declaration.
    ///
    /// An unparseable or empty declaration is an error rather than a silent
    /// fallback to re-execution: falling back would launch the wrong program for
    /// every plugin on the machine and report each one as a scan failure, which
    /// reads to a user as "this system has no working plugins" instead of "this
    /// setting is wrong".
    pub(super) fn from_json(declared: &str) -> Result<Self, ScanFailure> {
        let command: Self =
            serde_json::from_str(declared).map_err(|error| ScanFailure::LauncherInvalid {
                cause: error.to_string(),
            })?;
        if command.program.as_os_str().is_empty() {
            return Err(ScanFailure::LauncherNamesNoProgram);
        }
        Ok(command)
    }

    /// Read the host's declaration, or fall back to re-execution.
    pub(super) fn resolve() -> Result<Self, ScanFailure> {
        let Some(declared) = std::env::var_os(SCAN_WORKER_COMMAND_ENV) else {
            return Self::from_current_exe();
        };
        let declared = declared.to_str().ok_or(ScanFailure::LauncherNotUtf8)?;
        Self::from_json(declared)
    }
}

#[derive(Serialize, Deserialize)]
pub(super) struct WorkerResponse<T> {
    pub(super) worker_pid: u32,
    pub(super) result: Result<T, String>,
}

/// The private directory one helper writes its response into.
///
/// `pin` is the supervisor's own handle on the directory it created. The
/// plugin runs in the helper, is handed this path, and may rename the
/// directory or leave a symlink in its place before it exits; the pin is what
/// keeps [`ResponseDirectory::probe_write`] checking the directory the
/// supervisor made rather than whatever the path names by then. On Unix the
/// probe creates through the pinned descriptor; on Windows the pin is opened
/// without delete sharing, so the directory cannot be renamed or removed while
/// it is held. It is `None` only on platforms that have neither.
pub(super) struct ResponseDirectory {
    pub(super) path: PathBuf,
    pub(super) pin: Option<fs::File>,
}

#[test]
pub(super) fn scoped_scan_response_directory() {
    crate::host::runtime_scope::RuntimeScope::test_in_process(
        concat!(module_path!(), "::scoped_scan_response_directory"),
        |root| {
            let directory = ResponseDirectory::create().unwrap();
            let path = directory.path.clone();
            assert_eq!(
                path.parent().unwrap(),
                root.join("native/data/private/scan-responses")
            );
            assert!(path.is_dir());
            drop(directory);
            assert!(!path.exists());
        },
    );
}

#[test]
pub(super) fn a_refused_scope_creates_no_scan_response_directory() {
    crate::host::runtime_scope::RuntimeScope::test_in_refused_process(
        concat!(
            module_path!(),
            "::a_refused_scope_creates_no_scan_response_directory"
        ),
        || {
            assert!(matches!(
                ResponseDirectory::create(),
                Err(ScanFailure::Scope(RuntimeScopeRefusal::Invalid))
            ))
        },
    );
}

impl ResponseDirectory {
    pub(super) fn create() -> Result<Self, ScanFailure> {
        let parent =
            crate::host::runtime_scope::RuntimeScope::path("native/data/private/scan-responses")?
                .unwrap_or_else(std::env::temp_dir);
        let path = parent.join(format!("sourdaw-plugin-scan-{}", uuid::Uuid::new_v4()));
        #[cfg(unix)]
        let created = {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&path)
        };
        #[cfg(not(unix))]
        let created = fs::create_dir(&path);
        created.map_err(|error| ScanFailure::ResponseDirectoryUncreatable {
            cause: error.to_string(),
        })?;
        // Owned before the pin is opened, so a refused pin still removes the
        // directory on the way out.
        let mut directory = Self { path, pin: None };
        directory.pin = pin_directory(&directory.path).map_err(|error| {
            ScanFailure::ResponseDirectoryUnopenable {
                cause: error.to_string(),
            }
        })?;
        Ok(directory)
    }

    /// Write a small file of the supervisor's own into this directory and
    /// flush it to storage, so a full disk shows here and not only on a later
    /// writeback.
    pub(super) fn probe_write(&self) -> std::io::Result<()> {
        let name = format!("write-probe-{}", uuid::Uuid::new_v4());
        let mut probe = self.create_probe(&name)?;
        probe.write_all(b"probe")?;
        probe.sync_all()
    }

    /// Bytes an unprivileged writer can still use on the pinned directory's
    /// volume, or `None` when that cannot be read.
    #[cfg(unix)]
    pub(super) fn available_bytes(&self) -> Option<u64> {
        use std::os::fd::AsRawFd;
        let pin = self.pin.as_ref()?;
        let mut stats = std::mem::MaybeUninit::<libc::statvfs>::uninit();
        // SAFETY: the pinned descriptor is open for as long as `self`, and
        // `stats` is writable storage for exactly one `statvfs`.
        if unsafe { libc::fstatvfs(pin.as_raw_fd(), stats.as_mut_ptr()) } != 0 {
            return None;
        }
        // SAFETY: `fstatvfs` returned 0, so it filled `stats`.
        let stats = unsafe { stats.assume_init() };
        Some(widened(stats.f_bavail).saturating_mul(widened(stats.f_frsize)))
    }

    #[cfg(not(unix))]
    pub(super) fn available_bytes(&self) -> Option<u64> {
        None
    }

    #[cfg(unix)]
    pub(super) fn create_probe(&self, name: &str) -> std::io::Result<fs::File> {
        use std::os::fd::{AsRawFd, FromRawFd};
        let pin = self
            .pin
            .as_ref()
            .ok_or_else(|| std::io::Error::other("the response directory is not pinned"))?;
        let name = std::ffi::CString::new(name).map_err(std::io::Error::other)?;
        // SAFETY: the pinned descriptor is open for as long as `self`, `name`
        // is a NUL-terminated string that outlives the call, and the mode is
        // the variadic argument O_CREAT requires.
        let descriptor = unsafe {
            libc::openat(
                pin.as_raw_fd(),
                name.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600 as libc::c_uint,
            )
        };
        if descriptor < 0 {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: `descriptor` was just opened by this call and nothing else
        // owns it.
        Ok(unsafe { fs::File::from_raw_fd(descriptor) })
    }

    #[cfg(not(unix))]
    pub(super) fn create_probe(&self, name: &str) -> std::io::Result<fs::File> {
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(self.path.join(name))
    }
}

/// A `statvfs` count as `u64`. The field widths differ by platform — macOS
/// counts blocks in 32 bits, Linux in 64 — so a direct conversion is a no-op
/// on one of them and a lint there.
#[cfg(unix)]
pub(super) fn widened(count: impl Into<u64>) -> u64 {
    count.into()
}

#[cfg(unix)]
pub(super) fn pin_directory(path: &Path) -> std::io::Result<Option<fs::File>> {
    use std::os::unix::fs::OpenOptionsExt;
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)
        .map(Some)
}

#[cfg(windows)]
pub(super) fn pin_directory(path: &Path) -> std::io::Result<Option<fs::File>> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_SHARE_READ: u32 = 0x1;
    const FILE_SHARE_WRITE: u32 = 0x2;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)
        .map(Some)
}

#[cfg(not(any(unix, windows)))]
pub(super) fn pin_directory(_path: &Path) -> std::io::Result<Option<fs::File>> {
    Ok(None)
}

impl Drop for ResponseDirectory {
    fn drop(&mut self) {
        // The Windows pin forbids removing the directory while it is open.
        drop(self.pin.take());
        let _ = fs::remove_dir_all(&self.path);
    }
}

pub fn run_from_process_args() -> Option<i32> {
    run_from_args(std::env::args_os())
}

/// What a set of process arguments asks this process to be.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum WorkerRole<'args> {
    /// Extract one plugin's descriptor, or one live instance's parameters and
    /// capabilities, into a response file. `plugin_id` names the bundle plugin
    /// an instance inspection instantiates; the descriptor pass has none.
    Extract {
        format: PluginFormat,
        plugin_id: Option<&'args str>,
        plugin_path: &'args OsString,
        response_path: &'args OsString,
    },
    /// Supervise the helper whose whole command line, program first, follows
    /// the tree supervisor marker.
    SuperviseTree { helper: &'args [OsString] },
    /// The arguments name a worker but are not a usable invocation.
    Malformed,
}

/// Decide this process's role from its arguments.
///
/// The marker is *located* rather than required at a fixed index, because a host
/// that re-enters through a runtime puts its own arguments — a script path —
/// between the executable and ours (see [`SCAN_WORKER_COMMAND_ENV`]). Index 0 is
/// excluded from the search so an executable whose own path spells the marker
/// cannot claim the role.
///
/// Everything strict about the fixed-index form is kept: the marker must be
/// followed by exactly the arguments its role takes and nothing after them, so
/// an invocation with a stray extra argument is refused rather than
/// half-interpreted. The instance marker takes one argument more than the
/// descriptor marker: the id of the plugin in the bundle to instantiate.
///
/// The first of those arguments is the plugin's format. It is refused unless it
/// is UTF-8, names a format Sourdaw recognises, and that format has a registered
/// scan backend — a worker that guessed the format would load a plugin's entry
/// point through the wrong extractor, which is exactly the read this process
/// exists to contain. The instance marker's plugin id is UTF-8 for the same
/// reason: it becomes the CString handed to `create_plugin`, and an id the
/// worker could not decode is one it would be guessing about.
///
/// The first marker decides. The tree supervisor's command line carries the
/// helper's after its own marker, worker marker included, so the supervisor
/// marker is the one found first there and nowhere else: the application puts
/// it only in front of a helper command line it built itself.
pub(super) fn worker_role(args: &[OsString]) -> Option<WorkerRole<'_>> {
    let marker_index = args.iter().skip(1).position(|argument| {
        argument == std::ffi::OsStr::new(WORKER_ARGUMENT)
            || argument == std::ffi::OsStr::new(INSTANCE_WORKER_ARGUMENT)
            || argument == std::ffi::OsStr::new(TREE_SUPERVISOR_ARGUMENT)
    })? + 1;
    if args[marker_index] == std::ffi::OsStr::new(TREE_SUPERVISOR_ARGUMENT) {
        let helper = &args[marker_index + 1..];
        if helper.is_empty() {
            return Some(WorkerRole::Malformed);
        }
        return Some(WorkerRole::SuperviseTree { helper });
    }
    let inspects_instance = args[marker_index] == std::ffi::OsStr::new(INSTANCE_WORKER_ARGUMENT);
    // Format, path, the instance role's plugin id, then the response path.
    let plugin_id_index = if inspects_instance {
        Some(marker_index + 3)
    } else {
        None
    };
    let response_index = plugin_id_index.map_or(marker_index + 3, |index| index + 1);
    if args.len() != response_index + 1 {
        return Some(WorkerRole::Malformed);
    }
    let Some(format) = args[marker_index + 1]
        .to_str()
        .and_then(PluginFormat::from_wire_name)
        .filter(|format| scan_backend(*format).is_some())
    else {
        return Some(WorkerRole::Malformed);
    };
    let plugin_id = match plugin_id_index {
        Some(index) => match args[index].to_str() {
            Some(plugin_id) => Some(plugin_id),
            None => return Some(WorkerRole::Malformed),
        },
        None => None,
    };
    Some(WorkerRole::Extract {
        format,
        plugin_id,
        plugin_path: &args[marker_index + 2],
        response_path: &args[response_index],
    })
}

pub(super) fn run_from_args(args: impl IntoIterator<Item = OsString>) -> Option<i32> {
    let args: Vec<OsString> = args.into_iter().collect();
    let (format, plugin_id, plugin_path, response_path) = match worker_role(&args)? {
        WorkerRole::Malformed => return Some(2),
        WorkerRole::SuperviseTree { helper } => return Some(supervise_helper_tree(helper)),
        WorkerRole::Extract {
            format,
            plugin_id,
            plugin_path,
            response_path,
        } => (format, plugin_id, plugin_path, response_path),
    };
    // `worker_role` already refused a format with no backend, so this cannot be
    // `None` — but the dispatch reads from the registry rather than assuming
    // CLAP, which is the whole point of the argument.
    let Some(backend) = scan_backend(format) else {
        return Some(2);
    };
    adopt_orphaned_descendants();
    arm_helper_watchdog(helper_deadline());
    let result = match plugin_id {
        Some(plugin_id) => write_response(
            Path::new(response_path),
            &WorkerResponse {
                worker_pid: std::process::id(),
                result: (backend.instance)(Path::new(plugin_path), plugin_id)
                    .map_err(|error| error.to_string()),
            },
        ),
        None => write_response(
            Path::new(response_path),
            &WorkerResponse {
                worker_pid: std::process::id(),
                result: (backend.descriptor)(Path::new(plugin_path))
                    .map_err(|error| error.to_string()),
            },
        ),
    };
    kill_own_descendants();
    Some(if result.is_ok() {
        0
    } else {
        RESPONSE_WRITE_REFUSAL_EXIT_CODE
    })
}

/// Write the helper's answer, returning `Err` only when the response file
/// itself cannot be created or written — the one failure
/// [`RESPONSE_WRITE_REFUSAL_EXIT_CODE`] reports and the supervisor can check.
///
/// The two answers the helper cannot write in full still leave a file, so
/// neither reaches that exit code. A response that does not serialize is
/// replaced by an `Err` naming why, which the supervisor reads as a data-level
/// refusal. A response past [`MAX_RESPONSE_BYTES`] is stated as its length
/// alone: the file is extended to the serialized size without its bytes
/// (sparse where the filesystem allows), and the supervisor's own size check
/// reads that as [`ScanFailure::ResponseOverLimit`] with the true size.
pub(super) fn write_response<T: Serialize>(
    path: &Path,
    response: &WorkerResponse<T>,
) -> Result<(), ResponseWriteError> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(ResponseWriteError::Uncreatable)?;
    let bytes = match serde_json::to_vec(response) {
        Ok(bytes) => bytes,
        Err(error) => unserializable_response(response.worker_pid, &error)?,
    };
    if bytes.len() as u64 > MAX_RESPONSE_BYTES {
        return file
            .set_len(bytes.len() as u64)
            .map_err(ResponseWriteError::Unwritable);
    }
    file.write_all(&bytes)
        .map_err(ResponseWriteError::Unwritable)
}

/// Why the helper could not write its response: the one failure
/// [`RESPONSE_WRITE_REFUSAL_EXIT_CODE`] reports.
#[derive(Debug)]
pub(super) enum ResponseWriteError {
    Uncreatable(std::io::Error),
    Unwritable(std::io::Error),
    Unserializable(serde_json::Error),
}

impl std::fmt::Display for ResponseWriteError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Uncreatable(error) => {
                write!(formatter, "Cannot create plugin scan response: {error}")
            }
            Self::Unwritable(error) => {
                write!(formatter, "Cannot write plugin scan response: {error}")
            }
            Self::Unserializable(error) => {
                write!(formatter, "Cannot serialize plugin scan response: {error}")
            }
        }
    }
}

impl std::error::Error for ResponseWriteError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Uncreatable(error) | Self::Unwritable(error) => Some(error),
            Self::Unserializable(error) => Some(error),
        }
    }
}

/// The response that stands in for one that would not serialize. Its `Err`
/// is the worker protocol's wire text, read back as [`ScanFailure::Refused`].
pub(super) fn unserializable_response(
    worker_pid: u32,
    error: &serde_json::Error,
) -> Result<Vec<u8>, ResponseWriteError> {
    serde_json::to_vec(&WorkerResponse::<()> {
        worker_pid,
        result: Err(format!("Cannot serialize plugin scan response: {error}")),
    })
    .map_err(ResponseWriteError::Unserializable)
}
