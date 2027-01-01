//! Stand-in scan workers and the real worker entry helpers shared across scan tests.

#[cfg(unix)]
use super::*;

/// A response the stand-in helper `script` leaves behind, read through the
/// real `scan_worker` path. Worker arguments arrive as `$1..$n`; the
/// response path is the last. The call runs on its own thread with a
/// bound, so a read that blocks fails the test instead of hanging it.
#[cfg(unix)]
pub(in crate::host::plugin_scan_worker) fn scan_with_stand_in_helper(
    script: String,
) -> Result<Vec<ScannedDescriptor>, ScanFailure> {
    scan_descriptor_through(
        stand_in_launcher(script, BTreeMap::new()),
        Path::new("/plugins/Stand-in.clap"),
    )
}

#[cfg(unix)]
pub(in crate::host::plugin_scan_worker) fn stand_in_launcher(
    script: String,
    env: BTreeMap<String, String>,
) -> ScanWorkerCommand {
    ScanWorkerCommand {
        program: PathBuf::from("/bin/sh"),
        args: vec![
            "-c".to_string(),
            format!("eval \"out=\\${{$#}}\"\n{script}"),
            "sh".to_string(),
        ],
        env,
    }
}

/// One descriptor pass through the real `scan_worker_with`, bounded on
/// its own thread so a read that blocks fails the test.
#[cfg(unix)]
pub(in crate::host::plugin_scan_worker) fn scan_descriptor_through(
    launcher: ScanWorkerCommand,
    plugin_path: &Path,
) -> Result<Vec<ScannedDescriptor>, ScanFailure> {
    scan_descriptor_observing(launcher, PinnedResponseStorage, plugin_path, None).result
}

/// [`scan_descriptor_through`] with the supervisor's storage readings
/// taken by `storage`, and `recorded_consumption` as an earlier scan of the
/// binary left it.
#[cfg(unix)]
pub(in crate::host::plugin_scan_worker) fn scan_descriptor_observing(
    launcher: ScanWorkerCommand,
    storage: impl ResponseStorage + Send + 'static,
    plugin_path: &Path,
    recorded_consumption: Option<u64>,
) -> ScanAttempt<Vec<ScannedDescriptor>> {
    let plugin_path = plugin_path.to_path_buf();
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let request = HelperRequest {
            format: PluginFormat::Clap,
            path: &plugin_path,
            plugin_id: None,
            worker_argument: WORKER_ARGUMENT,
        };
        let _ = sender.send(scan_worker_with::<Vec<ScannedDescriptor>>(
            &launcher,
            &TreeSupervisorLaunch::TestEntry,
            &storage,
            &request,
            WORKER_TIMEOUT,
            recorded_consumption,
        ));
    });
    receiver
        .recv_timeout(WORKER_TIMEOUT + Duration::from_secs(5))
        .expect("the scan must return instead of blocking on the response")
}

#[cfg(unix)]
pub(in crate::host::plugin_scan_worker) const REAL_WORKER_EXE_ENV: &str =
    "SOURDAW_TEST_REAL_WORKER_EXE";

#[cfg(unix)]
pub(in crate::host::plugin_scan_worker) const OVERSIZED_RESPONSE_PATH_ENV: &str =
    "SOURDAW_TEST_OVERSIZED_RESPONSE_PATH";

pub(in crate::host::plugin_scan_worker) const REAL_WORKER_PLUGIN_ENV: &str =
    "SOURDAW_TEST_REAL_WORKER_PLUGIN";

pub(in crate::host::plugin_scan_worker) const REAL_WORKER_RESPONSE_ENV: &str =
    "SOURDAW_TEST_REAL_WORKER_RESPONSE";

/// A launcher that runs [`real_worker_entry_child`] for the descriptor
/// pass the supervisor asks for: `$3` is the plugin, `$4` the response.
#[cfg(unix)]
pub(in crate::host::plugin_scan_worker) fn real_worker_launcher(
    mut env: BTreeMap<String, String>,
) -> ScanWorkerCommand {
    env.insert(
        REAL_WORKER_EXE_ENV.to_string(),
        std::env::current_exe()
            .expect("test executable should exist")
            .display()
            .to_string(),
    );
    stand_in_launcher(
        format!(
            "export {REAL_WORKER_PLUGIN_ENV}=\"$3\" {REAL_WORKER_RESPONSE_ENV}=\"$out\"\n\
                 exec \"${REAL_WORKER_EXE_ENV}\" --exact \
                 host::plugin_scan_worker::tests::scan_helper_process::real_worker_entry_child"
        ),
        env,
    )
}

/// A response `scan_worker` accepts: a pid that is not this process's.
#[cfg(unix)]
pub(in crate::host::plugin_scan_worker) const VALID_RESPONSE: &str =
    r#"{"worker_pid":1,"result":{"Ok":[]}}"#;
