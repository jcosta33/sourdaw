//! Format scan backends and the metadata extraction entry points.

use super::*;

/// The bounded child's entries for one plugin format.
///
/// The registry is the format dispatch, and it is the only thing a new format
/// adds to this file: both entries produce the scan's format-neutral types, so
/// the worker protocol, the response envelope, and the isolation shape around
/// them are already written in terms every format shares.
pub(super) struct FormatScanBackend {
    /// Read every plugin descriptor the file declares — one bundle may hold
    /// several. No instance is created.
    pub(super) descriptor: fn(&Path) -> Result<Vec<ScannedDescriptor>, BackendError>,
    /// Create one live-but-unactivated instance of the plugin `plugin_id`
    /// names in the file, and read its parameter contract and capability
    /// extensions.
    pub(super) instance: fn(&Path, plugin_id: &str) -> Result<ScannedInstance, BackendError>,
}

/// A format backend's refusal, as the helper reports it in its response.
#[derive(Debug)]
pub(super) enum BackendError {
    Clap(ScanError),
    Vst3(Vst3ScanError),
}

impl std::fmt::Display for BackendError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Clap(error) => error.fmt(formatter),
            Self::Vst3(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for BackendError {}

/// The registered scan backend for a format, or `None` when Sourdaw has none.
///
/// A format with no backend is never scanned — the walk refuses it by name
/// before a candidate exists — so reaching here with one is a caller error, and
/// both sides of the protocol refuse rather than guess.
///
/// This registry and [`PluginFormat::scan_support`] answer the same question
/// from two places, and `the_two_scan_registries_agree` is what keeps them from
/// disagreeing.
pub(super) fn scan_backend(format: PluginFormat) -> Option<FormatScanBackend> {
    match format {
        PluginFormat::Clap => Some(FormatScanBackend {
            descriptor: |path| {
                // One CLAP bundle may declare many plugins; each row keeps the
                // descriptor id the instance pass will be asked to instantiate.
                extract_clap_metadata(path)
                    .map(|bundle| {
                        bundle
                            .into_iter()
                            .map(ClapDescriptorMetadata::into_scanned_descriptor)
                            .collect()
                    })
                    .map_err(BackendError::Clap)
            },
            instance: |path, plugin_id| {
                extract_clap_instance_metadata(path, plugin_id).map_err(BackendError::Clap)
            },
        }),
        PluginFormat::Vst3 => Some(FormatScanBackend {
            descriptor: |path| {
                extract_vst3_metadata(path)
                    .map(|metadata| vec![metadata.into_scanned_descriptor()])
                    .map_err(BackendError::Vst3)
            },
            // VST3's extractor resolves its own class from the bundle, so the
            // selector adds nothing there — and its descriptor pass declares
            // exactly one row, so only one instance is ever asked for.
            instance: |path, _plugin_id| {
                extract_vst3_instance_metadata(path).map_err(BackendError::Vst3)
            },
        }),
        PluginFormat::Vst2 | PluginFormat::AudioUnit => None,
    }
}

/// One helper run's answer, and how much free space its response volume lost
/// between the spawn and the helper's exit.
///
/// The consumption travels back so the caller can remember it against the
/// binary: [`process_failure`] attributes a later full disk to a binary whose
/// earlier run consumed [`CONSUMPTION_FOR_HELPER_ATTRIBUTION`] (#6943), and
/// only the caller knows which binary a run was for and where readings are
/// kept. `None` when no helper was spawned or either reading failed.
pub struct ScanAttempt<T> {
    pub result: Result<T, ScanFailure>,
    pub consumed_bytes: Option<u64>,
}

impl<T> ScanAttempt<T> {
    pub(super) fn without_spawn(failure: ScanFailure) -> Self {
        Self {
            result: Err(failure),
            consumed_bytes: None,
        }
    }
}

/// Read every plugin descriptor a file declares through that format's
/// registered backend, in a bounded child process.
///
/// `recorded_consumption` is the most free space a recent earlier run of the
/// same binary consumed, or `None`; see [`ScanAttempt`].
pub fn scan_descriptor_metadata(
    format: PluginFormat,
    path: &Path,
    timeout: Duration,
    recorded_consumption: Option<u64>,
) -> ScanAttempt<Vec<ScannedDescriptor>> {
    let request = HelperRequest {
        format,
        path,
        plugin_id: None,
        worker_argument: WORKER_ARGUMENT,
    };
    scan_worker(&request, timeout, recorded_consumption)
}

/// Inspect one live instance of the plugin `plugin_id` names in the file,
/// through that format's registered backend, in a bounded child process.
///
/// `recorded_consumption` is as for [`scan_descriptor_metadata`].
pub fn scan_instance_metadata(
    format: PluginFormat,
    path: &Path,
    plugin_id: &str,
    timeout: Duration,
    recorded_consumption: Option<u64>,
) -> ScanAttempt<ScannedInstance> {
    let request = HelperRequest {
        format,
        path,
        plugin_id: Some(plugin_id),
        worker_argument: INSTANCE_WORKER_ARGUMENT,
    };
    scan_worker(&request, timeout, recorded_consumption)
}

/// What one helper is asked to read.
pub(super) struct HelperRequest<'a> {
    pub(super) format: PluginFormat,
    pub(super) path: &'a Path,
    /// Which plugin of a multi-plugin bundle to instantiate; the descriptor
    /// pass has none.
    pub(super) plugin_id: Option<&'a str>,
    pub(super) worker_argument: &'a str,
}

pub(super) fn scan_worker<T: DeserializeOwned>(
    request: &HelperRequest<'_>,
    timeout: Duration,
    recorded_consumption: Option<u64>,
) -> ScanAttempt<T> {
    // Refused here as well as in the child: launching a process to be told the
    // format is unhostable spends a spawn and a deadline to reach the same
    // answer, and the child's refusal is an exit code with no reason in it.
    if scan_backend(request.format).is_none() {
        return ScanAttempt::without_spawn(ScanFailure::NoBackend {
            format: request.format,
        });
    }
    let launcher = match ScanWorkerCommand::resolve() {
        Ok(launcher) => launcher,
        Err(failure) => return ScanAttempt::without_spawn(failure),
    };
    scan_worker_with(
        &launcher,
        &TreeSupervisorLaunch::Helper(&launcher),
        &PinnedResponseStorage,
        request,
        timeout,
        recorded_consumption,
    )
}

/// What the supervisor learns about the storage under a response directory:
/// the volume's free space before the helper starts and after it exits, and
/// whether its own write succeeds after the helper exits.
pub(super) trait ResponseStorage {
    fn available_bytes(&self, directory: &ResponseDirectory) -> Option<u64>;
    fn probe_write(&self, directory: &ResponseDirectory) -> std::io::Result<()>;
}

/// The readings production takes, through the directory's pinned handle.
pub(super) struct PinnedResponseStorage;

impl ResponseStorage for PinnedResponseStorage {
    fn available_bytes(&self, directory: &ResponseDirectory) -> Option<u64> {
        directory.available_bytes()
    }

    fn probe_write(&self, directory: &ResponseDirectory) -> std::io::Result<()> {
        directory.probe_write()
    }
}

pub(super) fn scan_worker_with<T: DeserializeOwned>(
    launcher: &ScanWorkerCommand,
    supervisor: &TreeSupervisorLaunch<'_>,
    storage: &impl ResponseStorage,
    request: &HelperRequest<'_>,
    timeout: Duration,
    recorded_consumption: Option<u64>,
) -> ScanAttempt<T> {
    let response_directory = match ResponseDirectory::create() {
        Ok(directory) => directory,
        Err(failure) => return ScanAttempt::without_spawn(failure),
    };
    let response_path = response_directory.path.join("metadata.json");
    let mut command = helper_command(launcher, request, &response_path);
    let room_before_spawn = storage.available_bytes(&response_directory);
    let exit = run_bounded_in(
        &HELPER_REGISTRY,
        supervisor,
        &mut command,
        timeout.min(WORKER_TIMEOUT),
    );
    // Read on every way out, a clean exit included: the run a plugin fills
    // the volume in can be one that answers the scan.
    let room_after_exit = storage.available_bytes(&response_directory);
    let evidence = FillEvidence {
        room_before_spawn,
        recorded_consumption,
    };
    let result = exit.and_then(|status| {
        read_helper_answer(
            storage,
            &response_directory,
            &response_path,
            request.path,
            &status,
            evidence,
        )
    });
    ScanAttempt {
        result,
        consumed_bytes: consumed_during_run(room_before_spawn, room_after_exit),
    }
}

pub(super) fn helper_command(
    launcher: &ScanWorkerCommand,
    request: &HelperRequest<'_>,
    response_path: &Path,
) -> Command {
    let mut command = Command::new(&launcher.program);
    command
        .args(&launcher.args)
        .arg(request.worker_argument)
        .arg(request.format.wire_name())
        .arg(request.path);
    if let Some(plugin_id) = request.plugin_id {
        command.arg(plugin_id);
    }
    command
        .arg(response_path)
        .envs(&launcher.env)
        .env(SCAN_PARENT_PID_ENV, std::process::id().to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
}

pub(super) fn read_helper_answer<T: DeserializeOwned>(
    storage: &impl ResponseStorage,
    response_directory: &ResponseDirectory,
    response_path: &Path,
    path: &Path,
    status: &ExitStatus,
    evidence: FillEvidence,
) -> Result<T, ScanFailure> {
    if !status.success() {
        return Err(process_failure(path, status, evidence, || {
            storage.probe_write(response_directory)
        }));
    }
    let bytes = read_response_bytes(response_path, path)?;
    let response: WorkerResponse<T> =
        serde_json::from_slice(&bytes).map_err(|error| ScanFailure::ResponseInvalid {
            cause: error.to_string(),
        })?;
    if response.worker_pid == std::process::id() {
        return Err(ScanFailure::SameProcess);
    }
    response.result.map_err(ScanFailure::Refused)
}

/// Read the helper's response, accepting only a regular file that can be read
/// without blocking.
///
/// The plugin runs inside the helper and is handed the response path, so
/// whatever sits there when the helper exits is untrusted. Every check is made
/// on the opened descriptor, never on the path, because the plugin — or a
/// process it forked that outlives the helper — can swap the path between a
/// check and the open.
pub(super) fn read_response_bytes(
    response_path: &Path,
    plugin_path: &Path,
) -> Result<Vec<u8>, ScanFailure> {
    let file = open_response(response_path, plugin_path)?;
    let metadata = file
        .metadata()
        .map_err(|error| cannot_read_response(&error))?;
    if !metadata.is_file() || is_reparse_point(&metadata) {
        return Err(ScanFailure::ResponseTampered {
            path: plugin_path.to_path_buf(),
        });
    }
    if metadata.len() > MAX_RESPONSE_BYTES {
        return Err(ScanFailure::ResponseOverLimit {
            bytes: usize::try_from(metadata.len()).unwrap_or(usize::MAX),
        });
    }
    // The bound stays on the read itself: a forked process can still grow the
    // file after the size was taken.
    let mut bytes = Vec::new();
    file.take(MAX_RESPONSE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| cannot_read_response(&error))?;
    if bytes.len() as u64 > MAX_RESPONSE_BYTES {
        return Err(ScanFailure::ResponseOverLimit { bytes: bytes.len() });
    }
    Ok(bytes)
}

pub(super) fn cannot_read_response(error: &std::io::Error) -> ScanFailure {
    ScanFailure::ResponseUnreadable {
        cause: error.to_string(),
    }
}

pub(super) fn returned_no_metadata(error: &std::io::Error) -> ScanFailure {
    ScanFailure::NoResponse {
        cause: error.to_string(),
    }
}

/// Open the response without following a final symlink, and on Unix without
/// waiting for a FIFO's writer or adopting a terminal an intermediate
/// directory swap could aim the open at.
#[cfg(unix)]
pub(super) fn open_response(
    response_path: &Path,
    plugin_path: &Path,
) -> Result<fs::File, ScanFailure> {
    use std::os::unix::fs::OpenOptionsExt;
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_NOCTTY)
        .open(response_path)
        .map_err(|error| {
            if error.raw_os_error() == Some(libc::ELOOP) {
                return ScanFailure::ResponseTampered {
                    path: plugin_path.to_path_buf(),
                };
            }
            returned_no_metadata(&error)
        })
}

#[cfg(windows)]
pub(super) fn open_response(
    response_path: &Path,
    _plugin_path: &Path,
) -> Result<fs::File, ScanFailure> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(response_path)
        .map_err(|error| returned_no_metadata(&error))
}

#[cfg(not(any(unix, windows)))]
pub(super) fn open_response(
    response_path: &Path,
    _plugin_path: &Path,
) -> Result<fs::File, ScanFailure> {
    OpenOptions::new()
        .read(true)
        .open(response_path)
        .map_err(|error| returned_no_metadata(&error))
}

/// Whether the opened response is itself a reparse point. Opened with
/// `FILE_FLAG_OPEN_REPARSE_POINT`, a symlink or junction is not followed, so
/// its own attributes say what it is.
#[cfg(windows)]
pub(super) fn is_reparse_point(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
pub(super) fn is_reparse_point(_metadata: &fs::Metadata) -> bool {
    false
}
