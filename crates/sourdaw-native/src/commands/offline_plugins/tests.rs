//! The offline render's own plugin instances, end to end: the real
//! `render_graph_offline` body over an `AppState` whose engine holds a live
//! instance of `sourdaw-harness-fx`, loaded from the dylib `cargo test` built —
//! once as a `.clap` file and once as a `.vst3` bundle — and asserted against
//! exact samples.
//!
//! The cases live here rather than in the fixture crate's own `tests/`: an
//! offline instance is vetted against a scan policy, and a policy over a test's
//! own folder is test-gated to this crate (`PluginScanPolicy::with_allowed_roots`)
//! so that production has exactly one way to obtain one. The live instance is
//! recorded straight into `engine_plugins` the way a load records it; no audio
//! device is involved anywhere.

use super::*;
use crate::block_on_test;
use crate::commands::crumbs::CrumbsState;
use crate::commands::graph::{
    apply_graph_commands, begin_graph_offline_with, next_graph_offline_section,
    render_graph_offline_with, OfflineRenderHead, OfflineRenderRequest, MAX_OFFLINE_RENDER_FRAMES,
    OFFLINE_SECTION_FRAMES,
};
use crate::commands::plugins::{
    create_hosted_runtime, read_plugin_state_chunk, VettedRegistryEntry,
};
use crate::host::native_bridge::HostedPluginSlot;
use crate::host::plugin_folder_grants::grant_at;
use crate::host::plugin_folder_grants::test_support::TempTree;
use crate::host::plugin_registry_store::plugin_file_fingerprint;
use crate::host::ui_thread::UiThreadTask;
use crate::state::{EnginePluginInstanceData, PluginRegistryEntry, TimelineSample};
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::vst3_wrapper::{decode_state as decode_vst3_container, format_class_id};
use daw_plugin_host::{
    AudioPlugin, ClapWrapper, HostMidiEvent, HostMidiMessage, HostParameterUpdate,
    PluginParameterEvent, ProcessingGate, Vst3Wrapper,
};
use serde_json::{json, Value};
use sourdaw_harness_fx::state::{decode, RecordedState, MODE_NEVER_SET};
use sourdaw_harness_fx::{
    CLAP_HARD_REALTIME_PLUGIN_ID, CLAP_INSTRUMENT_PLUGIN_ID, CLAP_PLUGIN_ID,
    CLAP_PROCESS_ERROR_PLUGIN_ID, CLAP_START_REFUSED_PLUGIN_ID, ECHO_FRAMES, FAILING_PROCESS_CALL,
    GAIN_PARAM_ID, IO_CHANGED_ON_RESTORE_PARAM_ID, LATENCY_FRAMES, MODULATED_PARAM_ID,
    REMAP_CC1_PARAM_ID, VST3_CLASS_ID, VST3_EMITTER_CLASS_ID, VST3_INSTRUMENT_CLASS_ID,
    VST3_PROCESS_ERROR_CLASS_ID, VST3_START_REFUSED_CLASS_ID,
};
use std::cell::RefCell;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Mutex, OnceLock};
use std::thread::{self, ThreadId};
use std::time::{Instant, SystemTime};

const LIVE_RATE: f64 = 48_000.0;
const EXPORT_RATE: f64 = 44_100.0;
const CLAP_RENDER_OFFLINE: i32 = 1;
const VST3_REALTIME: i32 = 0;
const VST3_OFFLINE: i32 = 2;
/// Late enough that nothing ahead of it in the graph is still settling.
const IMPULSE_FRAME: usize = 16_384;
const DRY_IMPULSE_FRAME: usize = 12_000;
const FRAMES: usize = IMPULSE_FRAME + LATENCY_FRAMES + ECHO_FRAMES + 2_048;
const LIVE_GAIN: f64 = 0.25;
/// A minute at the export rate: long enough that a cancel lands mid-render.
const LONG_RENDER_FRAMES: u32 = 44_100 * 60;
const INSTANCE: &str = "fx-live";
const ENGINE_PLUGIN_ID: usize = 1_042;

#[derive(Clone, Copy, Debug)]
enum Format {
    Clap,
    Vst3,
}

// ── The fixture plugin on disk ──────────────────────────────────────────

static CDYLIB_PATH: OnceLock<PathBuf> = OnceLock::new();

/// The private snapshot of the built cdylib this process tests against,
/// cached once per test process. Concurrent inner `cargo build` runs refresh
/// Cargo's top-level cdylib link non-atomically, so tests copy the resolved
/// artifact into their own immutable temp snapshot instead of reading or
/// loading Cargo's shared link after other processes may replace it.
fn built_cdylib_path() -> &'static Path {
    CDYLIB_PATH.get_or_init(discover_built_cdylib).as_path()
}

/// Resolves the built cdylib through Cargo's JSON artifact stream and copies
/// it once into a private per-process temp snapshot. Relocate Cargo's target
/// dir with the `CARGO_TARGET_DIR` environment variable (inherited by the inner
/// build); Cargo does not propagate an outer `--target-dir` CLI flag to test
/// processes.
fn discover_built_cdylib() -> PathBuf {
    let cargo = env::var_os("CARGO").unwrap_or_else(|| OsString::from(env!("CARGO")));
    let manifest_path = std::fs::canonicalize(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../sourdaw-harness-fx/Cargo.toml"),
    )
    .expect("the harness-fx manifest path should resolve");

    let mut command = Command::new(cargo);
    command.args(["build", "--lib", "--manifest-path"]);
    command.arg(&manifest_path);
    command.args([
        "--locked",
        "--offline",
        "--message-format=json-render-diagnostics",
    ]);
    if !cfg!(debug_assertions) {
        command.arg("--release");
    }

    let output = command
        .output()
        .expect("cargo build should execute to locate the harness-fx cdylib");
    assert!(
        output.status.success(),
        "cargo build failed with status {}: {}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );

    let stdout = String::from_utf8(output.stdout)
        .expect("cargo --message-format=json-render-diagnostics stdout should be valid UTF-8");
    let cargo_artifact_path =
        parse_cdylib_artifact_from_cargo_json(&stdout, &manifest_path, cdylib_file_name())
            .expect("could not resolve the built harness-fx cdylib from cargo JSON");
    snapshot_cdylib(&cargo_artifact_path)
}

fn snapshot_cdylib(cargo_artifact_path: &Path) -> PathBuf {
    let unique_nanos = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .expect("the system clock should be after the unix epoch")
        .as_nanos();
    let dir = env::temp_dir().join(format!(
        "sourdaw-harness-fx-snapshot-{}-{unique_nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).expect("the snapshot directory should be created");
    let snapshot_path = dir.join(cdylib_file_name());

    let start = Instant::now();
    let deadline = Duration::from_secs(10);
    let copy_result: Result<(), String> = loop {
        match fs::copy(cargo_artifact_path, &snapshot_path) {
            Ok(_) => break Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if start.elapsed() >= deadline {
                    break Err(format!(
                        "timed out after {deadline:?} copying cdylib snapshot from {cargo_artifact_path:?} to {snapshot_path:?}: {error}"
                    ));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(error) => {
                break Err(format!(
                    "failed to copy cdylib snapshot from {cargo_artifact_path:?} to {snapshot_path:?}: {error}"
                ));
            }
        }
    };
    copy_result.expect("the cdylib snapshot copy should succeed");

    let length = fs::metadata(&snapshot_path)
        .expect("the snapshot metadata should resolve")
        .len();
    assert!(
        length > 0,
        "the snapshot cdylib must not be empty: {snapshot_path:?}"
    );
    snapshot_path
}

fn parse_cdylib_artifact_from_cargo_json(
    stdout: &str,
    expected_manifest_path: &Path,
    expected_file_name: &str,
) -> Result<PathBuf, String> {
    let mut build_succeeded: Option<bool> = None;
    let mut matches: Vec<PathBuf> = Vec::new();

    for (index, line) in stdout.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let value: serde_json::Value = serde_json::from_str(trimmed)
            .map_err(|error| format!("line {} is not valid JSON: {error}", index + 1))?;
        let Some(fields) = value.as_object() else {
            return Err(format!("line {} is not a JSON object", index + 1));
        };

        let Some(reason) = fields.get("reason").and_then(serde_json::Value::as_str) else {
            continue;
        };

        if reason == "build-finished" {
            let Some(success) = fields.get("success").and_then(serde_json::Value::as_bool) else {
                return Err(format!(
                    "line {} build-finished message is missing boolean 'success'",
                    index + 1
                ));
            };
            build_succeeded = Some(success);
            continue;
        }

        if reason != "compiler-artifact" {
            continue;
        }

        let Some(manifest_path) = fields
            .get("manifest_path")
            .and_then(serde_json::Value::as_str)
        else {
            continue;
        };
        if !manifest_paths_match(Path::new(manifest_path), expected_manifest_path) {
            continue;
        }

        let Some(profile) = fields.get("profile").and_then(serde_json::Value::as_object) else {
            continue;
        };
        if profile.get("test").and_then(serde_json::Value::as_bool) != Some(false) {
            continue;
        }

        let Some(target) = fields.get("target").and_then(serde_json::Value::as_object) else {
            continue;
        };
        if !json_array_contains_str(target.get("crate_types"), "cdylib")
            || !json_array_contains_str(target.get("kind"), "cdylib")
        {
            continue;
        }

        let Some(filenames) = fields
            .get("filenames")
            .and_then(serde_json::Value::as_array)
        else {
            continue;
        };
        for filename in filenames {
            if let Some(path) = filename.as_str() {
                if file_name_any_separator(path) == Some(expected_file_name) {
                    matches.push(PathBuf::from(path));
                }
            }
        }
    }

    match build_succeeded {
        Some(true) => {}
        Some(false) => {
            return Err("cargo reported build-finished with success=false".to_owned());
        }
        None => {
            return Err("cargo JSON output did not include a build-finished message".to_owned());
        }
    }

    match matches.len() {
        1 => Ok(matches.remove(0)),
        0 => Err(format!(
            "expected one cdylib artifact named '{expected_file_name}' for {expected_manifest_path:?}, found none"
        )),
        count => Err(format!(
            "expected one cdylib artifact named '{expected_file_name}' for {expected_manifest_path:?}, found {count}: {matches:?}"
        )),
    }
}

fn manifest_paths_match(actual: &Path, expected: &Path) -> bool {
    match (
        std::fs::canonicalize(actual),
        std::fs::canonicalize(expected),
    ) {
        (Ok(actual_canonical), Ok(expected_canonical)) => actual_canonical == expected_canonical,
        _ => actual == expected,
    }
}

fn json_array_contains_str(value: Option<&serde_json::Value>, expected: &str) -> bool {
    value
        .and_then(serde_json::Value::as_array)
        .is_some_and(|items| items.iter().any(|item| item.as_str() == Some(expected)))
}

fn file_name_any_separator(path: &str) -> Option<&str> {
    let file_name = path.rsplit(['/', '\\']).next()?;
    if file_name.is_empty() {
        None
    } else {
        Some(file_name)
    }
}
fn cdylib_file_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "libsourdaw_harness_fx.dylib"
    } else if cfg!(target_os = "windows") {
        "sourdaw_harness_fx.dll"
    } else {
        "libsourdaw_harness_fx.so"
    }
}

/// A fresh temp directory holding the dylib as a `.clap` file and a `.vst3`
/// bundle, torn down on drop.
struct InstalledFx {
    root: PathBuf,
    clap_path: PathBuf,
    vst3_bundle: PathBuf,
}

impl InstalledFx {
    fn create(test_name: &str) -> Self {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("the clock is after the epoch")
            .as_nanos();
        let root = std::fs::canonicalize(std::env::temp_dir())
            .expect("the temp directory resolves")
            .join(format!(
                "sourdaw-offline-fx-{test_name}-{}-{unique}",
                std::process::id()
            ));
        std::fs::create_dir_all(&root).expect("the temp root is created");
        let source = built_cdylib_path();
        assert!(
            source.exists(),
            "the fixture cdylib must be built: {source:?}"
        );
        let clap_path = root.join("HarnessFx.clap");
        std::fs::copy(source, &clap_path).expect("the cdylib copies into the .clap path");
        let vst3_bundle = root.join("HarnessFx.vst3");
        install_vst3_module(source, &vst3_bundle);
        Self {
            root,
            clap_path,
            vst3_bundle,
        }
    }

    fn path(&self, format: Format) -> &Path {
        match format {
            Format::Clap => &self.clap_path,
            Format::Vst3 => &self.vst3_bundle,
        }
    }

    /// What a load records about the file it opened.
    fn load_resolution(&self, format: Format, descriptor_id: &str) -> VettedRegistryEntry {
        let path = self.path(format);
        let format_name = match format {
            Format::Clap => "clap",
            Format::Vst3 => "vst3",
        };
        VettedRegistryEntry {
            entry: PluginRegistryEntry {
                path: path.to_str().expect("utf8 path").to_string(),
                stable_id: format!("harness-fx-{format_name}"),
                descriptor_id: descriptor_id.to_string(),
                format: format_name.to_string(),
                name: "Sourdaw Harness Fx".to_string(),
                num_inputs: 2,
                num_outputs: 2,
                has_custom_ui: false,
                capability_metadata_reason: None,
                chain_kind: DeviceKind::Effect,
                scanned_fingerprint: None,
            },
            fingerprint: plugin_file_fingerprint(path, format_name)
                .expect("the installed plugin fingerprints"),
        }
    }

    /// What a load records about an instrument class: the same file, scanned
    /// as a generator.
    fn instrument_resolution(&self, format: Format, descriptor_id: &str) -> VettedRegistryEntry {
        let mut resolution = self.load_resolution(format, descriptor_id);
        resolution.entry.chain_kind = DeviceKind::Generator;
        resolution
    }

    fn seams(&self) -> OfflinePluginSeams {
        OfflinePluginSeams {
            scan_policy: PluginScanPolicy::with_allowed_roots(vec![self.root.clone()]),
            capture_state: read_live_state,
            construct: create_hosted_runtime,
            after_build: None,
            after_admission: None,
            after_mapping: None,
            before_restore: None,
            before_re_read: None,
            before_runtime_gate: None,
            after_settle: None,
        }
    }
}

impl Drop for InstalledFx {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn install_vst3_module(source: &Path, bundle: &Path) {
    let module = vst3_module_path(bundle);
    std::fs::create_dir_all(module.parent().expect("the module path has a parent"))
        .expect("the bundle directories are created");
    std::fs::copy(source, &module).expect("the cdylib copies into the bundle");
    if cfg!(target_os = "macos") {
        std::fs::write(bundle.join("Contents").join("Info.plist"), INFO_PLIST)
            .expect("the bundle's Info.plist is written");
    }
}

#[cfg(target_os = "macos")]
fn vst3_module_path(bundle: &Path) -> PathBuf {
    daw_plugin_host::vst3_module::macos_executable_path(bundle).expect("a macOS bundle layout")
}

#[cfg(target_os = "windows")]
fn vst3_module_path(bundle: &Path) -> PathBuf {
    daw_plugin_host::vst3_module::windows_module_paths(bundle, std::env::consts::ARCH)
        .expect("a Windows bundle layout")
        .remove(0)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn vst3_module_path(bundle: &Path) -> PathBuf {
    daw_plugin_host::vst3_module::linux_module_path(bundle, std::env::consts::ARCH)
        .expect("a Linux bundle layout")
        .expect("the VST3 layout names this architecture")
}

const INFO_PLIST: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key>
    <string>HarnessFx</string>
    <key>CFBundleIdentifier</key>
    <string>com.sourdaw.harness-fx</string>
    <key>CFBundlePackageType</key>
    <string>BNDL</string>
</dict>
</plist>
"#;

// ── A UI thread that counts what it is asked to run ─────────────────────

/// A UI thread of its own, as a shell's main loop is, counting every task it
/// runs: an offline instance's construction and its release are one each.
struct RecordingUiThread {
    work: mpsc::Sender<Arc<UiThreadTask>>,
    thread_id: ThreadId,
    tasks_run: Arc<AtomicUsize>,
    thread: Option<thread::JoinHandle<()>>,
}

impl RecordingUiThread {
    fn start() -> Self {
        let (work, queued) = mpsc::channel::<Arc<UiThreadTask>>();
        let (announce, announced) = mpsc::channel();
        let tasks_run = Arc::new(AtomicUsize::new(0));
        let thread = thread::spawn(move || {
            announce
                .send(thread::current().id())
                .expect("the UI thread announces itself");
            while let Ok(task) = queued.recv() {
                task.run();
            }
        });
        let thread_id = announced.recv().expect("the UI thread starts");
        Self {
            work,
            thread_id,
            tasks_run,
            thread: Some(thread),
        }
    }

    fn tasks_run(&self) -> usize {
        self.tasks_run.load(Ordering::SeqCst)
    }
}

impl Drop for RecordingUiThread {
    fn drop(&mut self) {
        let (closed, _) = mpsc::channel();
        drop(std::mem::replace(&mut self.work, closed));
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl UiThread for RecordingUiThread {
    fn is_ui_thread(&self) -> bool {
        thread::current().id() == self.thread_id
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<UiThreadTask>,
    ) -> Result<(), crate::host::ui_thread::UiThreadError> {
        let (done, waited) = mpsc::sync_channel(1);
        let queued = Arc::clone(task);
        let counted = Arc::clone(&self.tasks_run);
        self.work
            .send(UiThreadTask::new(move || {
                queued.run();
                // Counted before the answer: the caller reads the count as soon
                // as it is answered.
                counted.fetch_add(1, Ordering::SeqCst);
                let _ = done.send(());
            }))
            .map_err(|_| "the UI thread is gone".to_string())?;
        waited
            .recv()
            .map_err(|_| "the UI thread never answered".to_string().into())
    }
}

/// Run one test interleaving after the UI task completes, before the command
/// can revalidate its graph admission.
struct AfterFirstUiVisit<'a, F> {
    ui: &'a RecordingUiThread,
    callback: Mutex<Option<F>>,
}

impl<'a, F> AfterFirstUiVisit<'a, F> {
    fn new(ui: &'a RecordingUiThread, callback: F) -> Self {
        Self {
            ui,
            callback: Mutex::new(Some(callback)),
        }
    }
}

impl<F: FnOnce() + Send> UiThread for AfterFirstUiVisit<'_, F> {
    fn is_ui_thread(&self) -> bool {
        self.ui.is_ui_thread()
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<UiThreadTask>,
    ) -> Result<(), crate::host::ui_thread::UiThreadError> {
        self.ui.run_on_ui_thread(task)?;
        if let Some(callback) = self.callback.lock().unwrap().take() {
            thread::scope(|scope| scope.spawn(callback).join().unwrap());
        }
        Ok(())
    }
}

/// Every count below is read straight after the call that ran the task
/// returns, so a task has to be counted before its caller is answered.
///
/// The window between the answer and a late count is a few instructions, so
/// the loop runs with half the cores kept busy: preempting the UI thread inside
/// it is what a loaded CI runner does. The other half, and the time bound, are
/// for the tests of this process running beside it, several of which hold
/// wall-clock deadlines.
#[test]
fn a_ui_thread_task_is_counted_before_its_caller_is_answered() {
    const ROUND_TRIPS: usize = 20_000;
    const LOAD_BOUND: std::time::Duration = std::time::Duration::from_millis(500);
    let cores = thread::available_parallelism().map_or(2, usize::from);
    let _load = SpinLoad::start((cores / 2).max(1));
    let ui = Arc::new(RecordingUiThread::start());
    let started = std::time::Instant::now();

    for expected in 1..=ROUND_TRIPS {
        if started.elapsed() > LOAD_BOUND {
            break;
        }
        ui.run_on_ui_thread(&UiThreadTask::new(|| {}))
            .expect("the UI thread runs the task");
        assert_eq!(
            ui.tasks_run(),
            expected,
            "an answered task must already be counted"
        );
    }
}

/// Threads that keep cores busy until dropped, on every path out of a test.
struct SpinLoad {
    spinning: Arc<std::sync::atomic::AtomicBool>,
    spinners: Vec<thread::JoinHandle<()>>,
}

impl SpinLoad {
    fn start(threads: usize) -> Self {
        let spinning = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let spinners = (0..threads)
            .map(|_| {
                let spinning = Arc::clone(&spinning);
                thread::spawn(move || {
                    while spinning.load(Ordering::Relaxed) {
                        std::hint::spin_loop();
                    }
                })
            })
            .collect();
        Self { spinning, spinners }
    }
}

impl Drop for SpinLoad {
    fn drop(&mut self) {
        self.spinning.store(false, Ordering::Relaxed);
        for spinner in self.spinners.drain(..) {
            let _ = spinner.join();
        }
    }
}

// ── The live instance ───────────────────────────────────────────────────

/// A live, realtime instance at the live rate, whose Gain the user moved to
/// `LIVE_GAIN` after the load — delivered through its process path, the way
/// a knob reaches a running plugin.
fn live_runtime(fx: &InstalledFx, format: Format, descriptor_id: &str) -> HostedRuntime {
    let mut runtime: HostedRuntime = match format {
        Format::Clap => ClapWrapper::new(
            fx.clap_path.to_str().expect("utf8"),
            descriptor_id,
            LIVE_RATE,
        )
        .expect("the live CLAP instance loads")
        .into(),
        Format::Vst3 => Vst3Wrapper::new(&fx.vst3_bundle, descriptor_id, LIVE_RATE)
            .expect("the live VST3 instance loads")
            .into(),
    };
    let silence = [0.0f32; 64];
    let (mut left, mut right) = ([0.0f32; 64], [0.0f32; 64]);
    let inputs: [&[f32]; 2] = [&silence, &silence];
    let mut outputs: [&mut [f32]; 2] = [&mut left, &mut right];
    HostedPluginRuntime::process_with_parameter_updates(
        &mut runtime,
        &inputs,
        &mut outputs,
        64,
        &[HostParameterUpdate {
            param_id: GAIN_PARAM_ID,
            value: LIVE_GAIN,
            sample_offset: 0,
        }],
    );
    runtime
}

/// Record `runtime` as an engine-attached instance, the way a load does.
fn attach(
    state: &AppState,
    runtime: HostedRuntime,
    load_resolution: VettedRegistryEntry,
    chain_kind: DeviceKind,
) -> Arc<SharedHostedPlugin> {
    let shared = Arc::new(SharedHostedPlugin::new(runtime));
    record_engine_instance(
        state,
        Arc::clone(&shared),
        load_resolution,
        chain_kind,
        ENGINE_PLUGIN_ID,
    );
    shared
}

/// Record `shared` under the instance id, replacing any record already there.
fn record_engine_instance(
    state: &AppState,
    shared: Arc<SharedHostedPlugin>,
    load_resolution: VettedRegistryEntry,
    chain_kind: DeviceKind,
    engine_plugin_id: usize,
) {
    state.engine_plugins.lock().expect("engine plugins").insert(
        INSTANCE.to_string(),
        EnginePluginInstanceData {
            engine_plugin_id,
            runtime: shared,
            name: "Sourdaw Harness Fx".to_string(),
            parameters: Vec::new(),
            has_gui: false,
            chain_kind,
            parameter_events: None,
            load_resolution,
        },
    );
}

/// The descriptor id of the class that processes every block.
fn processing_class(format: Format) -> String {
    match format {
        Format::Clap => CLAP_PLUGIN_ID.to_string(),
        Format::Vst3 => format_class_id(&VST3_CLASS_ID),
    }
}

/// The descriptor id of the class that fails one process call.
fn failing_class(format: Format) -> String {
    match format {
        Format::Clap => CLAP_PROCESS_ERROR_PLUGIN_ID.to_string(),
        Format::Vst3 => format_class_id(&VST3_PROCESS_ERROR_CLASS_ID),
    }
}

/// The descriptor id of the class that refuses to start processing.
fn start_refusing_class(format: Format) -> String {
    match format {
        Format::Clap => CLAP_START_REFUSED_PLUGIN_ID.to_string(),
        Format::Vst3 => format_class_id(&VST3_START_REFUSED_CLASS_ID),
    }
}

/// The descriptor id of the class that sounds the notes it is sent.
fn instrument_class(format: Format) -> String {
    match format {
        Format::Clap => CLAP_INSTRUMENT_PLUGIN_ID.to_string(),
        Format::Vst3 => format_class_id(&VST3_INSTRUMENT_CLASS_ID),
    }
}

/// An engine holding one live instance of the instrument class, attached as a
/// generator, with Gain at `LIVE_GAIN`.
fn state_with_live_instrument(
    fx: &InstalledFx,
    format: Format,
) -> (AppState, Arc<SharedHostedPlugin>) {
    let state = AppState::default();
    let descriptor = instrument_class(format);
    let live = attach(
        &state,
        live_runtime(fx, format, &descriptor),
        fx.instrument_resolution(format, &descriptor),
        DeviceKind::Generator,
    );
    register_material(&state);
    (state, live)
}

fn state_with_live_fx(fx: &InstalledFx, format: Format) -> (AppState, Arc<SharedHostedPlugin>) {
    state_with_live_class(fx, format, &processing_class(format))
}

fn state_with_live_class(
    fx: &InstalledFx,
    format: Format,
    descriptor: &str,
) -> (AppState, Arc<SharedHostedPlugin>) {
    let state = AppState::default();
    let live = attach(
        &state,
        live_runtime(fx, format, descriptor),
        fx.load_resolution(format, descriptor),
        DeviceKind::Effect,
    );
    register_material(&state);
    (state, live)
}

fn recorded(chunk: &[u8], format: Format) -> RecordedState {
    let component = match format {
        Format::Clap => chunk.to_vec(),
        Format::Vst3 => decode_vst3_container(chunk).expect("a VST3 container").0,
    };
    decode(&component).expect("the chunk is the fixture's own")
}

// ── Batches ─────────────────────────────────────────────────────────────

/// Material at the export rate, so a clip plays it sample for sample.
fn register_material(state: &AppState) {
    let mut impulse = vec![0.0f32; 4];
    impulse[0] = 1.0;
    let mut samples = state.timeline_samples.lock().expect("samples");
    samples.insert(
        "impulse".to_string(),
        TimelineSample {
            left: impulse.clone().into(),
            right: impulse.into(),
            sample_rate: EXPORT_RATE as f32,
        },
    );
    samples.insert(
        "dc".to_string(),
        TimelineSample {
            left: vec![0.5f32; FRAMES].into(),
            right: vec![0.5f32; FRAMES].into(),
            sample_rate: EXPORT_RATE as f32,
        },
    );
}

fn fx_device() -> Value {
    json!({ "id": "d-fx", "name": "Harness Fx", "type": "plugin", "bypassed": false,
            "parameterValues": {}, "externalPluginId": "com.sourdaw.harness-fx",
            "externalInstanceId": INSTANCE })
}

fn strip(track_id: &str, devices: Value) -> Value {
    json!({ "kind": "create-track-strip", "trackId": track_id, "name": track_id,
            "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 },
            "devices": devices, "honorMuted": true, "contributesAudio": true })
}

fn clip(track_id: &str, source: &str, start_frame: usize, frames: usize) -> Value {
    json!({ "kind": "schedule-clip", "playback": {
        "trackId": track_id, "source": { "sourceId": source },
        "startTime": start_frame as f64 / EXPORT_RATE, "sourceOffsetSeconds": 0,
        "durationSeconds": frames as f64 / EXPORT_RATE, "playbackRate": 1, "gain": 1,
        "fade": { "microFadeSeconds": 0 } } })
}

fn batch(commands: Vec<Value>) -> Value {
    json!({ "schemaVersion": 1, "commands": commands })
}

fn impulse_track(devices: Value) -> Vec<Value> {
    vec![
        strip("t1", devices),
        clip("t1", "impulse", IMPULSE_FRAME, 4),
    ]
}

fn render<Ui: UiThread + 'static>(
    batch: Value,
    state: &AppState,
    ui: &Arc<Ui>,
    seams: &OfflinePluginSeams,
    render_id: Option<&str>,
) -> Result<Vec<f32>, String> {
    render_frames(batch, FRAMES as u32, state, ui, seams, render_id)
}

fn render_frames<Ui: UiThread + 'static>(
    batch: Value,
    frames: u32,
    state: &AppState,
    ui: &Arc<Ui>,
    seams: &OfflinePluginSeams,
    render_id: Option<&str>,
) -> Result<Vec<f32>, String> {
    render_frames_from(
        batch,
        frames,
        OfflineRenderHead::EngineFrameZero,
        state,
        ui,
        seams,
        render_id,
    )
}

fn decode_stereo_frames(bytes: &[u8]) -> (Vec<f32>, Vec<f32>) {
    let frames = bytes.len() / 8;
    let mut left = Vec::with_capacity(frames);
    let mut right = Vec::with_capacity(frames);
    for frame in bytes.as_chunks::<8>().0 {
        left.push(f32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]));
        right.push(f32::from_le_bytes([frame[4], frame[5], frame[6], frame[7]]));
    }
    (left, right)
}

fn render_frames_from<Ui: UiThread + 'static>(
    batch: Value,
    frames: u32,
    head: OfflineRenderHead,
    state: &AppState,
    ui: &Arc<Ui>,
    seams: &OfflinePluginSeams,
    render_id: Option<&str>,
) -> Result<Vec<f32>, String> {
    render_frames_stereo_from(batch, frames, head, state, ui, seams, render_id)
        .map(|(left, _)| left)
}

fn render_frames_stereo_from<Ui: UiThread + 'static>(
    batch: Value,
    frames: u32,
    head: OfflineRenderHead,
    state: &AppState,
    ui: &Arc<Ui>,
    seams: &OfflinePluginSeams,
    render_id: Option<&str>,
) -> Result<(Vec<f32>, Vec<f32>), String> {
    block_on_test(render_graph_offline_with(
        batch,
        OfflineRenderRequest {
            frames,
            sample_rate: EXPORT_RATE,
            head,
        },
        render_id.map(str::to_string),
        Arc::clone(ui) as Arc<dyn UiThread>,
        state,
        seams,
    ))
    .map_err(|refusal| refusal.to_string())
    .map(|bytes| decode_stereo_frames(&bytes))
}

static SECTIONED_RENDER_SEQUENCE: AtomicUsize = AtomicUsize::new(0);

fn sectioned_render_id(label: &str) -> String {
    format!(
        "{label}-{}",
        SECTIONED_RENDER_SEQUENCE.fetch_add(1, Ordering::Relaxed)
    )
}

/// Begin one retained sectioned render under `render_id`.
fn request_sectioned<Ui: UiThread + 'static>(
    batch_json: Value,
    frames: u32,
    head: OfflineRenderHead,
    render_id: &str,
    state: &AppState,
    ui: &Arc<Ui>,
    seams: &OfflinePluginSeams,
) -> Result<(), String> {
    block_on_test(begin_graph_offline_with(
        batch_json,
        OfflineRenderRequest {
            frames,
            sample_rate: EXPORT_RATE,
            head,
        },
        render_id.to_string(),
        Arc::clone(ui) as Arc<dyn UiThread>,
        state,
        seams,
    ))
    .map(|_| ())
    .map_err(|refusal| refusal.to_string())
}

/// Pull a sectioned render's whole left channel. An empty section is progress
/// while the compensation head is still being consumed.
fn render_sectioned_frames_from<Ui: UiThread + 'static>(
    batch_json: Value,
    frames: u32,
    head: OfflineRenderHead,
    state: &AppState,
    ui: &Arc<Ui>,
    seams: &OfflinePluginSeams,
    render_id: &str,
) -> Result<Vec<f32>, String> {
    render_sectioned_frames_stereo_from(batch_json, frames, head, state, ui, seams, render_id)
        .map(|(left, _)| left)
}

/// Pull a sectioned render's whole stereo pair. An empty section is progress
/// while the compensation head is still being consumed.
fn render_sectioned_frames_stereo_from<Ui: UiThread + 'static>(
    batch_json: Value,
    frames: u32,
    head: OfflineRenderHead,
    state: &AppState,
    ui: &Arc<Ui>,
    seams: &OfflinePluginSeams,
    render_id: &str,
) -> Result<(Vec<f32>, Vec<f32>), String> {
    request_sectioned(batch_json, frames, head, render_id, state, ui, seams)?;
    block_on_test(async {
        let expected = frames as usize * 2 * 4;
        let mut bytes = Vec::with_capacity(expected);
        while bytes.len() < expected {
            bytes.extend_from_slice(
                &next_graph_offline_section(render_id.to_string(), state).await?,
            );
        }
        Ok(decode_stereo_frames(&bytes))
    })
}

/// Wait until a render's session and admission slot are both gone.
fn wait_until_render_released(state: &AppState, render_id: &str) {
    let started = Instant::now();
    loop {
        let released = {
            let renders = state.offline_renders.lock().expect("renders");
            renders.session(render_id).is_none() && renders.in_flight(render_id).is_none()
        };
        if released {
            return;
        }
        assert!(
            started.elapsed() < Duration::from_secs(30),
            "render '{render_id}' was not released"
        );
        thread::sleep(Duration::from_millis(5));
    }
}

/// `g * (D[n - L] + 0.5 * D[n - L - E])`, with `g` read per frame.
fn through_the_effect(dry: &[f32], gain_at: impl Fn(usize) -> f32) -> Vec<f32> {
    (0..dry.len())
        .map(|frame| {
            let tap = |delay: usize| frame.checked_sub(delay).map_or(0.0, |at| dry[at]);
            gain_at(frame) * (tap(LATENCY_FRAMES) + 0.5 * tap(LATENCY_FRAMES + ECHO_FRAMES))
        })
        .collect()
}

fn assert_frames_equal(actual: &[f32], expected: &[f32]) {
    assert_eq!(actual.len(), expected.len());
    for (frame, (actual, expected)) in actual.iter().zip(expected).enumerate() {
        assert_eq!(actual, expected, "frame {frame}");
    }
}

thread_local! {
    /// What each offline instance's state read and activation rate said just
    /// before its render.
    static OFFLINE_STATE: RefCell<Vec<(Vec<u8>, f64)>> = const { RefCell::new(Vec::new()) };
}

/// What a test watches on every offline instance its render builds.
#[derive(Clone, Default)]
struct OfflineInstanceWatch {
    gates: Arc<Mutex<Vec<Arc<ProcessingGate>>>>,
    teardown_threads: Arc<Mutex<Vec<ThreadId>>>,
}

impl OfflineInstanceWatch {
    /// The `after_build` seam that watches every built instance, then runs
    /// `then` over them.
    fn after_build(&self, then: Option<fn(&[Arc<SharedHostedPlugin>])>) -> AfterBuild {
        let gates = Arc::clone(&self.gates);
        let teardown_threads = Arc::clone(&self.teardown_threads);
        Box::new(move |runtimes: &[Arc<SharedHostedPlugin>]| {
            gates
                .lock()
                .expect("gates")
                .extend(runtimes.iter().map(|runtime| runtime.processing_gate()));
            for runtime in runtimes {
                runtime.witness_teardown(Arc::clone(&teardown_threads));
            }
            if let Some(then) = then {
                then(runtimes);
            }
        })
    }

    /// Every watched instance left its processing state on the render thread,
    /// after its last block — not forced out of it by its own teardown.
    fn assert_every_instance_left_processing(&self) {
        let gates = self.gates.lock().expect("gates");
        assert!(!gates.is_empty(), "the render built an offline instance");
        for gate in gates.iter() {
            assert!(
                gate.has_stopped(),
                "the offline instance stopped processing"
            );
            assert_eq!(
                gate.off_audio_thread_stops(),
                0,
                "the render thread left processing; teardown did not have to force it"
            );
        }
    }

    /// Every watched instance was torn down, and on the UI thread.
    fn assert_every_instance_torn_down_on(&self, ui: &RecordingUiThread) {
        let built = self.gates.lock().expect("gates").len();
        let teardown_threads = self.teardown_threads.lock().expect("teardown threads");
        assert_eq!(
            *teardown_threads,
            vec![ui.thread_id; built],
            "every offline instance is torn down, on the UI thread"
        );
    }
}

fn record_offline_state(runtimes: &[Arc<SharedHostedPlugin>]) {
    for runtime in runtimes {
        let chunk = runtime
            .get_state_after_pending_parameters_drain(Duration::from_secs(2))
            .expect("the offline instance gives its state");
        let rate = runtime
            .with_control(Duration::from_secs(2), |plugin| {
                Ok::<_, String>(plugin.activation_sample_rate())
            })
            .expect("the offline instance answers");
        OFFLINE_STATE.with(|states| states.borrow_mut().push((chunk, rate)));
    }
}

// ── (a) The print contains the plugin ───────────────────────────────────

fn the_print_is_the_dry_render_through_the_live_instances_settings(format: Format) {
    let fx = InstalledFx::create(&format!("print-{format:?}"));
    let (state, live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(Some(record_offline_state)));
    OFFLINE_STATE.with(|states| states.borrow_mut().clear());

    let dry = render(batch(impulse_track(json!([]))), &state, &ui, &seams, None)
        .expect("the dry render renders");
    let print = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .expect("the attached effect renders offline");

    assert!(
        dry[IMPULSE_FRAME] != 0.0,
        "the dry render carries the impulse"
    );
    assert_frames_equal(&print, &through_the_effect(&dry, |_| LIVE_GAIN as f32));

    let offline_states = OFFLINE_STATE.with(|states| states.borrow().clone());
    assert_eq!(offline_states.len(), 1, "one offline instance was built");
    let expected_offline = match format {
        Format::Clap => CLAP_RENDER_OFFLINE,
        Format::Vst3 => VST3_OFFLINE,
    };
    let (offline_chunk, offline_rate) = &offline_states[0];
    let offline_recorded = recorded(offline_chunk, format);
    assert_eq!(offline_recorded.configured_mode, expected_offline);
    assert_eq!(
        offline_recorded.gain, LIVE_GAIN,
        "the live state was restored"
    );
    assert_eq!(
        *offline_rate, EXPORT_RATE,
        "the offline instance runs at the export rate"
    );

    let live_state = read_plugin_state_chunk(INSTANCE, &state).expect("the live state reads");
    let live_recorded = recorded(&live_state, format);
    let expected_live = match format {
        Format::Clap => MODE_NEVER_SET,
        Format::Vst3 => VST3_REALTIME,
    };
    assert_eq!(
        live_recorded.configured_mode, expected_live,
        "the live instance is still realtime"
    );
    assert_eq!(live_recorded.gain, LIVE_GAIN);
    let live_rate = live
        .with_control(Duration::from_secs(2), |plugin| {
            Ok::<_, String>(plugin.activation_sample_rate())
        })
        .expect("the live instance answers");
    assert_eq!(live_rate, LIVE_RATE, "the live instance was never re-rated");
    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(
        ui.tasks_run(),
        2,
        "one construction and one release, both on the UI thread"
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
}

#[test]
fn a_clap_print_is_the_dry_render_through_the_live_instances_settings() {
    the_print_is_the_dry_render_through_the_live_instances_settings(Format::Clap);
}

#[test]
fn a_vst3_print_is_the_dry_render_through_the_live_instances_settings() {
    the_print_is_the_dry_render_through_the_live_instances_settings(Format::Vst3);
}

#[test]
fn stock_eq_and_hosted_plugins_both_sound_in_a_native_print() {
    for format in [Format::Clap, Format::Vst3] {
        let fx = InstalledFx::create(&format!("stock-eq-{format:?}"));
        let (state, _live) = state_with_live_fx(&fx, format);
        let ui = Arc::new(RecordingUiThread::start());
        let seams = fx.seams();
        // The narrow boosted band changes the impulse and keeps its tail in
        // the normal float range for the duration of this comparison.
        let eq = json!({
            "id": "d-eq", "type": "builtin-eq", "bypassed": false,
            "parameterValues": { "high_gain": 24, "high_freq": 7500, "high_q": 8 }
        });
        let print = |devices| render(batch(impulse_track(devices)), &state, &ui, &seams, None);

        let dry = print(json!([])).expect("dry material prints");
        let eq_only = print(json!([eq.clone()])).expect("stock EQ prints");
        let mixed = print(json!([eq, fx_device()])).expect("stock EQ and hosted plugin print");

        assert_eq!(dry[IMPULSE_FRAME], 1.0);
        assert!(eq_only[IMPULSE_FRAME] > dry[IMPULSE_FRAME] + 0.1);
        assert!(!eq_only.iter().any(|sample| (0.5 * sample).is_subnormal()));
        let expected = through_the_effect(&eq_only, |_| LIVE_GAIN as f32);
        assert!(!expected.iter().any(|sample| sample.is_subnormal()));
        assert_frames_equal(&mixed, &expected);
    }
}

// ── (b) Plugin delay compensation ───────────────────────────────────────

fn a_dry_track_lands_aligned_with_the_offline_instances_latency_in(format: Format) {
    let fx = InstalledFx::create(&format!("pdc-{format:?}"));
    let (state, _live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    let dry_track = vec![
        strip("t2", json!([])),
        clip("t2", "impulse", DRY_IMPULSE_FRAME, 4),
    ];

    let dry_alone =
        render(batch(dry_track.clone()), &state, &ui, &seams, None).expect("the dry track renders");
    let plugin_track_dry =
        render(batch(impulse_track(json!([]))), &state, &ui, &seams, None).expect("renders");
    let mut both = impulse_track(json!([fx_device()]));
    both.extend(dry_track);
    let print = render(batch(both), &state, &ui, &seams, None).expect("both tracks render");

    let through = through_the_effect(&plugin_track_dry, |_| LIVE_GAIN as f32);
    let expected: Vec<f32> = (0..FRAMES)
        .map(|frame| {
            let held = frame
                .checked_sub(LATENCY_FRAMES)
                .map_or(0.0, |at| dry_alone[at]);
            through[frame] + held
        })
        .collect();
    assert!(dry_alone[DRY_IMPULSE_FRAME] != 0.0);
    assert_eq!(
        print[DRY_IMPULSE_FRAME], 0.0,
        "the dry track no longer leads"
    );
    assert_eq!(
        print[DRY_IMPULSE_FRAME + LATENCY_FRAMES],
        dry_alone[DRY_IMPULSE_FRAME],
        "the dry impulse lands the plugin's latency late"
    );
    assert_frames_equal(&print, &expected);
}

/// An export prints the compensation from the head: the engine renders the
/// depth it holds the master to, the hosted instance's own latency, ahead of
/// the requested frames and drops it, so the dry track keeps its timeline
/// frame, the latent strip arrives on it too, and the print keeps its length.
fn a_trimmed_print_starts_on_the_masters_timeline_frame_zero_in(format: Format) {
    let fx = InstalledFx::create(&format!("pdc-head-{format:?}"));
    let (state, _live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    let dry_track = vec![
        strip("t2", json!([])),
        clip("t2", "impulse", DRY_IMPULSE_FRAME, 4),
    ];
    let mut both = impulse_track(json!([fx_device()]));
    both.extend(dry_track.clone());

    let dry_alone =
        render(batch(dry_track), &state, &ui, &seams, None).expect("the dry track renders");
    let untrimmed = render(batch(both.clone()), &state, &ui, &seams, None).expect("renders");
    let trimmed = render_frames_from(
        batch(both),
        FRAMES as u32,
        OfflineRenderHead::MasterCompensationTrimmed,
        &state,
        &ui,
        &seams,
        None,
    )
    .expect("the trimmed print renders");

    assert_eq!(
        trimmed.len(),
        FRAMES,
        "the print keeps the frames it was asked for"
    );
    assert_eq!(
        trimmed[DRY_IMPULSE_FRAME], dry_alone[DRY_IMPULSE_FRAME],
        "the dry impulse is back on its own timeline frame"
    );
    let untrimmed_tail = FRAMES - LATENCY_FRAMES;
    assert_frames_equal(&trimmed[..untrimmed_tail], &untrimmed[LATENCY_FRAMES..]);
}

#[test]
fn a_trimmed_clap_print_starts_on_the_masters_timeline_frame_zero() {
    a_trimmed_print_starts_on_the_masters_timeline_frame_zero_in(Format::Clap);
}

#[test]
fn a_trimmed_vst3_print_starts_on_the_masters_timeline_frame_zero() {
    a_trimmed_print_starts_on_the_masters_timeline_frame_zero_in(Format::Vst3);
}

/// A trimmed print whose requested frames sit on the ceiling, behind a hosted
/// instance that declares latency, is refused as a head past the ceiling —
/// the distinct refusal the caller answers by rendering elsewhere — before a
/// block renders.
fn a_trimmed_print_whose_head_passes_the_ceiling_is_refused_as_such_in(format: Format) {
    let fx = InstalledFx::create(&format!("pdc-head-ceiling-{format:?}"));
    let (state, _live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    let frames = u32::try_from(MAX_OFFLINE_RENDER_FRAMES).expect("the ceiling fits a u32");

    let refusal = render_frames_from(
        batch(impulse_track(json!([fx_device()]))),
        frames,
        OfflineRenderHead::MasterCompensationTrimmed,
        &state,
        &ui,
        &seams,
        None,
    )
    .expect_err("the head takes the print past the ceiling");

    assert_eq!(
        refusal,
        format!(
            "offline-render-head-past-ceiling: frame count {MAX_OFFLINE_RENDER_FRAMES} plus the \
             {LATENCY_FRAMES}-frame compensation head exceeds the offline render ceiling of \
             {MAX_OFFLINE_RENDER_FRAMES}"
        )
    );
}

#[test]
fn a_trimmed_clap_print_whose_head_passes_the_ceiling_is_refused_as_such() {
    a_trimmed_print_whose_head_passes_the_ceiling_is_refused_as_such_in(Format::Clap);
}

#[test]
fn a_trimmed_vst3_print_whose_head_passes_the_ceiling_is_refused_as_such() {
    a_trimmed_print_whose_head_passes_the_ceiling_is_refused_as_such_in(Format::Vst3);
}

#[test]
fn a_dry_track_lands_aligned_with_an_offline_clap_instances_latency() {
    a_dry_track_lands_aligned_with_the_offline_instances_latency_in(Format::Clap);
}

#[test]
fn a_dry_track_lands_aligned_with_an_offline_vst3_instances_latency() {
    a_dry_track_lands_aligned_with_the_offline_instances_latency_in(Format::Vst3);
}

// ── (c) Automation reaches the offline instance ─────────────────────────

fn a_hosted_parameter_write_mid_render_moves_the_offline_instance_in(format: Format) {
    // Two points inside one render block, neither on its head: the whole path
    // — mapping, engine stamp, bridge queue, wrapper, plugin — has to carry
    // each one to its own sample for the print to match.
    const BLOCK_HEAD: usize = 8_192;
    const FIRST_WRITE: usize = BLOCK_HEAD + 10;
    const SECOND_WRITE: usize = BLOCK_HEAD + 200;
    let fx = InstalledFx::create(&format!("automation-{format:?}"));
    let (state, _live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    let dc_track = |devices: Value| vec![strip("t1", devices), clip("t1", "dc", 0, FRAMES)];
    let write = |value: f64, frame: usize| {
        json!({ "kind": "write-device-parameter",
            "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d-fx",
                        "parameterId": GAIN_PARAM_ID.to_string() },
            "write": { "shape": "step", "value": value, "time": frame as f64 / EXPORT_RATE } })
    };

    let dry = render(batch(dc_track(json!([]))), &state, &ui, &seams, None).expect("renders");
    let mut automated = dc_track(json!([fx_device()]));
    automated.push(write(1.0, FIRST_WRITE));
    automated.push(write(0.5, SECOND_WRITE));
    let print = render(batch(automated), &state, &ui, &seams, None).expect("renders");

    assert_eq!(BLOCK_HEAD % daw_engine::offline::OFFLINE_BLOCK_FRAMES, 0);
    const { assert!(SECOND_WRITE < BLOCK_HEAD + daw_engine::offline::OFFLINE_BLOCK_FRAMES) };
    let expected = through_the_effect(&dry, |frame| match frame {
        frame if frame < FIRST_WRITE => LIVE_GAIN as f32,
        frame if frame < SECOND_WRITE => 1.0,
        _ => 0.5,
    });
    assert_frames_equal(&print, &expected);
}

#[test]
fn a_hosted_parameter_write_mid_render_moves_an_offline_clap_instance_on_its_sample() {
    a_hosted_parameter_write_mid_render_moves_the_offline_instance_in(Format::Clap);
}

#[test]
fn a_hosted_parameter_write_mid_render_moves_an_offline_vst3_instance_on_its_sample() {
    a_hosted_parameter_write_mid_render_moves_the_offline_instance_in(Format::Vst3);
}

// ── (d) Refusals by name, with no output ────────────────────────────────

#[test]
fn a_clap_class_that_requires_real_time_refuses_the_render_by_name() {
    let fx = InstalledFx::create("hard-realtime");
    let state = AppState::default();
    attach(
        &state,
        live_runtime(&fx, Format::Clap, CLAP_HARD_REALTIME_PLUGIN_ID),
        fx.load_resolution(Format::Clap, CLAP_HARD_REALTIME_PLUGIN_ID),
        DeviceKind::Effect,
    );
    register_material(&state);
    let ui = Arc::new(RecordingUiThread::start());

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &fx.seams(),
        None,
    )
    .expect_err("a plugin that cannot render offline refuses the render");

    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("requires real-time rendering and cannot render offline"),
        "{refusal}"
    );
}

// ── A reload under the same id mid-capture ──────────────────────────────

thread_local! {
    /// The live instance a capture seam swaps in under the captured id.
    static RELOAD: RefCell<Option<(HostedRuntime, VettedRegistryEntry)>> = const { RefCell::new(None) };
}

/// The files offline instances were constructed from. Construction runs on
/// the UI thread, so this is a process static, written only by the one test
/// whose construct seam records into it.
static CONSTRUCTED_FROM: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn construct_recording_its_file(
    backend: HostBackend,
    path: &str,
    descriptor_id: &str,
    sample_rate: f64,
    mode: ProcessMode,
) -> Result<HostedRuntime, PluginError> {
    CONSTRUCTED_FROM
        .lock()
        .expect("constructed")
        .push(path.to_string());
    create_hosted_runtime(backend, path, descriptor_id, sample_rate, mode)
}

/// Read the live state, then unload the instance and load another file under
/// the same id before the read returns — what a graph rebuild can do.
fn capture_then_reload_under_the_same_id(
    runtime: &SharedHostedPlugin,
    state: &AppState,
    render_control: &OfflineRenderControl,
) -> Result<Vec<u8>, PluginCommandError> {
    let chunk = read_live_state(runtime, state, render_control)?;
    if let Some((reloaded, load_resolution)) = RELOAD.with(|reload| reload.borrow_mut().take()) {
        attach(state, reloaded, load_resolution, DeviceKind::Effect);
    }
    Ok(chunk)
}

/// The state an offline instance restores and the file it is built from are
/// one live load's: a reload under the instance's id between the state read
/// and the build never pairs the first load's state with the second's file.
#[test]
fn a_reload_under_the_same_id_never_pairs_one_loads_state_with_anothers_file() {
    let fx = InstalledFx::create("reload-first");
    let reloaded_fx = InstalledFx::create("reload-second");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let descriptor = processing_class(Format::Clap);
    RELOAD.with(|reload| {
        *reload.borrow_mut() = Some((
            live_runtime(&reloaded_fx, Format::Clap, &descriptor),
            reloaded_fx.load_resolution(Format::Clap, &descriptor),
        ))
    });
    CONSTRUCTED_FROM.lock().expect("constructed").clear();
    let mut seams = fx.seams();
    seams.scan_policy =
        PluginScanPolicy::with_allowed_roots(vec![fx.root.clone(), reloaded_fx.root.clone()]);
    seams.capture_state = capture_then_reload_under_the_same_id;
    seams.construct = construct_recording_its_file;

    let outcome = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    );

    assert!(
        RELOAD.with(|reload| reload.borrow().is_none()),
        "the reload landed during the state read"
    );
    // The record and its load were read together before the state read, so
    // the reload only moves the next render: this one prints the first load.
    outcome.expect("the render prints the load whose state it read");
    let constructed_from = CONSTRUCTED_FROM.lock().expect("constructed").clone();
    assert_eq!(
        constructed_from,
        vec![fx.clap_path.to_str().expect("utf8").to_string()],
        "the offline instance is built from the file whose state it restores"
    );
}

/// A live runtime reloaded away while the render reads its state is held by
/// the render alone once the read returns. That last reference is retired for
/// the sweep to tear down on the UI thread, never dropped on the render's own
/// thread.
#[test]
fn a_live_runtime_reloaded_away_during_its_state_read_is_retired_not_dropped_by_the_render() {
    let fx = InstalledFx::create("retired-first");
    let reloaded_fx = InstalledFx::create("retired-second");
    let (state, live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let teardown_threads = Arc::new(Mutex::new(Vec::new()));
    live.witness_teardown(Arc::clone(&teardown_threads));
    let reloaded_away = Arc::downgrade(&live);
    drop(live);
    let descriptor = processing_class(Format::Clap);
    RELOAD.with(|reload| {
        *reload.borrow_mut() = Some((
            live_runtime(&reloaded_fx, Format::Clap, &descriptor),
            reloaded_fx.load_resolution(Format::Clap, &descriptor),
        ))
    });
    let mut seams = fx.seams();
    seams.scan_policy =
        PluginScanPolicy::with_allowed_roots(vec![fx.root.clone(), reloaded_fx.root.clone()]);
    seams.capture_state = capture_then_reload_under_the_same_id;

    render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .expect("the render prints the load whose state it read");

    assert!(
        RELOAD.with(|reload| reload.borrow().is_none()),
        "the reload landed during the state read"
    );
    assert!(
        teardown_threads.lock().expect("teardown").is_empty(),
        "the reloaded-away runtime was not torn down by the render"
    );
    {
        let retired = state.retired_engine_plugins.lock().expect("retired");
        assert_eq!(retired.len(), 1, "the render's last reference is retired");
        assert!(
            std::ptr::eq(Arc::as_ptr(&retired[0]), reloaded_away.as_ptr()),
            "the retired runtime is the one reloaded away"
        );
    }

    state.sweep_retired_engine_plugins(ui.as_ref());
    assert_eq!(
        *teardown_threads.lock().expect("teardown"),
        vec![ui.thread_id],
        "the sweep tears it down on the UI thread"
    );
}

/// The mapping and the build read the live records under separate locks. A
/// reload under the instance's id between them — here an instrument from
/// another file, under another engine plugin id — is refused by the plugin the
/// batch was mapped against, and nothing is built.
#[test]
fn a_reload_between_the_mapping_and_the_build_refuses_the_render_by_name() {
    let fx = InstalledFx::create("replaced-first");
    let reloaded_fx = InstalledFx::create("replaced-second");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let descriptor = processing_class(Format::Clap);
    let reloaded = Arc::new(SharedHostedPlugin::new(live_runtime(
        &reloaded_fx,
        Format::Clap,
        &descriptor,
    )));
    let reload = Mutex::new(Some((
        reloaded,
        reloaded_fx.load_resolution(Format::Clap, &descriptor),
    )));
    let mut seams = fx.seams();
    seams.scan_policy =
        PluginScanPolicy::with_allowed_roots(vec![fx.root.clone(), reloaded_fx.root.clone()]);
    seams.after_mapping = Some(Box::new(move |state: &AppState| {
        if let Some((shared, load_resolution)) = reload.lock().expect("reload").take() {
            record_engine_instance(
                state,
                shared,
                load_resolution,
                DeviceKind::Generator,
                ENGINE_PLUGIN_ID + 1,
            );
        }
    }));

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .expect_err("a print of another plugin than the one mapped is refused");

    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("its live instance was replaced while the render started"),
        "{refusal}"
    );
    assert_eq!(ui.tasks_run(), 0, "nothing is built");
}

/// An engine plugin id restarts with the engine, so a replacement loaded from
/// another file whose plugin reports the same name and kind can land under the
/// very id the batch was mapped with. It is still not the plugin the batch was
/// mapped against, and the render refuses it by name.
#[test]
fn a_same_named_replacement_under_the_mapped_engine_id_refuses_the_render_by_name() {
    let fx = InstalledFx::create("same-name-first");
    let replacement_fx = InstalledFx::create("same-name-second");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let descriptor = processing_class(Format::Clap);
    let replacement = Arc::new(SharedHostedPlugin::new(live_runtime(
        &replacement_fx,
        Format::Clap,
        &descriptor,
    )));
    let reload = Mutex::new(Some((
        replacement,
        replacement_fx.load_resolution(Format::Clap, &descriptor),
    )));
    let mut seams = fx.seams();
    seams.scan_policy =
        PluginScanPolicy::with_allowed_roots(vec![fx.root.clone(), replacement_fx.root.clone()]);
    seams.after_mapping = Some(Box::new(move |state: &AppState| {
        if let Some((shared, load_resolution)) = reload.lock().expect("reload").take() {
            record_engine_instance(
                state,
                shared,
                load_resolution,
                DeviceKind::Effect,
                ENGINE_PLUGIN_ID,
            );
        }
    }));

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .map(|print| print.len())
    .expect_err("a print of a replacement under the mapped id is refused");

    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("its live instance was replaced while the render started"),
        "{refusal}"
    );
    assert_eq!(ui.tasks_run(), 0, "nothing is built");
}

/// The same live runtime re-attached under a new engine plugin id between the
/// mapping and the build is the plugin the batch was mapped against: the
/// render prints it, exactly as it prints with the id unchanged.
#[test]
fn an_unchanged_instance_re_attached_under_a_new_engine_id_still_prints() {
    let fx = InstalledFx::create("re-attached");
    let (state, live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let descriptor = processing_class(Format::Clap);
    let unchanged = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &fx.seams(),
        None,
    )
    .expect("the instance prints under the id it was mapped with");

    let reattach = Mutex::new(Some((live, fx.load_resolution(Format::Clap, &descriptor))));
    let mut seams = fx.seams();
    seams.after_mapping = Some(Box::new(move |state: &AppState| {
        if let Some((shared, load_resolution)) = reattach.lock().expect("reattach").take() {
            record_engine_instance(
                state,
                shared,
                load_resolution,
                DeviceKind::Effect,
                ENGINE_PLUGIN_ID + 1,
            );
        }
    }));

    let reattached = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .expect("the same runtime under a new engine id prints");

    assert!(
        reattached.iter().any(|sample| *sample != 0.0),
        "the print carries the effect's output"
    );
    assert_frames_equal(&reattached, &unchanged);
}

// ── Granted plugin folders ──────────────────────────────────────────────

/// A forbidden set inside `tree`, clear of the fixture's own folder.
fn forbidden_in(tree: &TempTree) -> ForbiddenRoots {
    ForbiddenRoots {
        home: Some(tree.dir("home/musician")),
        default_roots: vec![tree.dir("defaults/VST3")],
        app_storage_roots: vec![tree.dir("app-storage")],
        renderer_writable_grants: Vec::new(),
    }
}

/// An export through the production seams over a grant store that holds the
/// fixture's folder, or nothing.
fn export_through_production_seams(name: &str, granted: bool) -> Result<Vec<f32>, String> {
    let fx = InstalledFx::create(name);
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let tree = TempTree::create(name);
    let forbidden = forbidden_in(&tree);
    if granted {
        grant_at(&tree.store(), &forbidden, &fx.root).expect("the fixture folder is grantable");
    }
    let seams = OfflinePluginSeams::over_grant_store(Some(&tree.store()), &forbidden);
    render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
}

/// The re-vet authorizes what a live load does: a plugin under a folder the
/// user granted prints.
#[test]
fn a_plugin_under_a_granted_folder_passes_the_offline_re_vet_and_prints() {
    let print = export_through_production_seams("granted-folder", true)
        .expect("a plugin from a granted folder renders offline");
    assert!(
        print.iter().any(|sample| *sample != 0.0),
        "the print carries the effect's output"
    );
}

/// The same export with nothing granted is refused by name: the grant is what
/// admitted it.
#[test]
fn a_plugin_under_an_ungranted_folder_is_refused_by_the_offline_re_vet() {
    let refusal = export_through_production_seams("ungranted-folder", false)
        .expect_err("a plugin outside every authorized folder is refused");
    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("Unauthorized plugin scan path"),
        "{refusal}"
    );
}

/// An instance live-loaded before a scan quarantined its binary is not
/// rebuilt offline from that binary: the export is refused by name.
#[test]
fn a_plugin_quarantined_after_its_live_load_refuses_the_render_by_name() {
    let fx = InstalledFx::create("quarantined-after-load");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    state.plugin_registry_store.quarantine_failure(
        fx.path(Format::Clap),
        "Plugin scan helper timed out".to_string(),
        1,
    );
    let ui = Arc::new(RecordingUiThread::start());

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &fx.seams(),
        None,
    )
    .expect_err("a quarantined binary is never printed through");

    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("a plugin scan quarantined it (Plugin scan helper timed out)"),
        "{refusal}"
    );
}

#[test]
fn an_unreadable_live_state_refuses_the_render_by_name_and_builds_nothing() {
    let fx = InstalledFx::create("unreadable-state");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    seams.capture_state = |_, _, _| {
        Err(PluginCommandError::Control(
            PluginControlRefusal::TimedOut {
                plugin: "the seam keeps it".to_string(),
            },
        ))
    };

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .expect_err("a print without the live state is not the project");

    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains(
                "its live state could not be read: Timed out waiting for plugin control access: \
                 the seam keeps it"
            ),
        "{refusal}"
    );
    assert_eq!(ui.tasks_run(), 0, "nothing was constructed");
}

#[test]
fn the_probe_admits_the_attached_effect_the_render_prints() {
    let fx = InstalledFx::create("probe");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);

    let probe = block_on_test(crate::commands::graph::map_graph_batch(
        json!([]),
        batch(impulse_track(json!([fx_device()]))),
        EXPORT_RATE,
        None,
        &state,
    ))
    .expect("the probe answers");

    assert_eq!(probe["acceptance"], "accepted", "{probe}");
    assert_eq!(probe["reports"][0]["deviceIds"], json!(["d-fx"]));
}

// ── (d2) A hosted instrument ────────────────────────────────────────────

/// One scheduled note on the instrument's device, at an export-rate frame.
fn note(frame: usize, key: u8, velocity: u8, is_note_on: bool) -> Value {
    json!({ "time": frame as f64 / EXPORT_RATE, "note": key, "velocity": velocity,
            "channel": 0, "isNoteOn": is_note_on })
}

fn schedule_notes(notes: Vec<Value>) -> Value {
    json!({ "kind": "schedule-midi", "trackId": "t1", "deviceId": "d-fx",
            "probabilitySeed": 0, "notes": notes })
}

/// Three held notes, none sharing a velocity: one starting and ending inside
/// a block, one inside another, and one on block edges (blocks are 512 frames).
/// Each is `(on, off, key, velocity)`.
const HELD_NOTES: [(usize, usize, u8, u8); 3] = [
    (700, 1_300, 60, 127),
    (1_800, 2_000, 64, 64),
    (2_560, 3_072, 67, 32),
];

fn held_note_commands() -> Vec<Value> {
    let notes = HELD_NOTES
        .iter()
        .flat_map(|(on, off, key, velocity)| {
            [
                note(*on, *key, *velocity, true),
                note(*off, *key, *velocity, false),
            ]
        })
        .collect();
    vec![strip("t1", json!([fx_device()])), schedule_notes(notes)]
}

/// What the instrument class writes for a velocity at `LIVE_GAIN`: the
/// velocity as the format's wrapper normalises it, times the gain.
fn instrument_level(format: Format, velocity: u8) -> f32 {
    let normalised = match format {
        Format::Clap => (f64::from(velocity) / 127.0) as f32,
        Format::Vst3 => f32::from(velocity) / 127.0,
    };
    LIVE_GAIN as f32 * normalised
}

/// The print the held notes owe: each note's level from its note-on's frame up
/// to, not including, its note-off's frame, and silence elsewhere.
fn the_held_notes_printed(format: Format) -> Vec<f32> {
    let mut expected = vec![0.0f32; FRAMES];
    for (on, off, _, velocity) in HELD_NOTES {
        expected[on..off].fill(instrument_level(format, velocity));
    }
    expected
}

fn a_hosted_instrument_prints_the_notes_scheduled_on_it(format: Format) {
    let fx = InstalledFx::create(&format!("instrument-{format:?}"));
    let (state, _live) = state_with_live_instrument(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(Some(record_offline_state)));
    OFFLINE_STATE.with(|states| states.borrow_mut().clear());

    let print = render(batch(held_note_commands()), &state, &ui, &seams, None)
        .expect("the attached instrument renders offline");

    assert_frames_equal(&print, &the_held_notes_printed(format));
    let offline_states = OFFLINE_STATE.with(|states| states.borrow().clone());
    assert_eq!(offline_states.len(), 1, "one offline instance was built");
    let (offline_chunk, offline_rate) = &offline_states[0];
    let expected_offline = match format {
        Format::Clap => CLAP_RENDER_OFFLINE,
        Format::Vst3 => VST3_OFFLINE,
    };
    assert_eq!(
        recorded(offline_chunk, format).configured_mode,
        expected_offline
    );
    assert_eq!(*offline_rate, EXPORT_RATE);
    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(
        ui.tasks_run(),
        2,
        "one construction and one release, both on the UI thread"
    );
}

#[test]
fn a_clap_instrument_prints_the_notes_scheduled_on_it_on_their_samples() {
    a_hosted_instrument_prints_the_notes_scheduled_on_it(Format::Clap);
}

#[test]
fn a_vst3_instrument_prints_the_notes_scheduled_on_it_on_their_samples() {
    a_hosted_instrument_prints_the_notes_scheduled_on_it(Format::Vst3);
}

fn mixed_midi_print_preserves_both_instruments_and_rack_timing(format: Format) {
    const FERMENTER_ON: usize = 480;
    const FERMENTER_OFF: usize = 2_048;
    const DRY_MARKER: usize = 1_081;
    const GAIN_CHANGE: usize = 2 * daw_engine::offline::OFFLINE_BLOCK_FRAMES;

    let fx = InstalledFx::create(&format!("mixed-midi-{format:?}"));
    let (state, _live_instrument) = state_with_live_instrument(&fx, format);
    let effect_device = attach_second_live_fx(&fx, &state);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();

    let fermenter = vec![
        strip(
            "fermenter",
            json!([{ "id": "d-fermenter", "type": "fermenter", "bypassed": false,
                     "parameterValues": {} }]),
        ),
        json!({ "kind": "schedule-midi", "trackId": "fermenter", "deviceId": "d-fermenter",
                "probabilitySeed": 0, "notes": [note(FERMENTER_ON, 55, 101, true),
                                                  note(FERMENTER_OFF, 55, 0, false)] }),
    ];
    let dry_fermenter = render(batch(fermenter.clone()), &state, &ui, &seams, None)
        .expect("the isolated Fermenter note prints");
    assert!(dry_fermenter[..FERMENTER_ON]
        .iter()
        .all(|sample| *sample == 0.0));
    assert!(
        dry_fermenter[FERMENTER_ON..HELD_NOTES[0].0]
            .iter()
            .any(|sample| *sample != 0.0),
        "Fermenter sounds before the first hosted note"
    );

    let mut commands = fermenter;
    commands.extend(held_note_commands());
    commands.extend([
        strip(
            "midi-rack",
            json!([
                { "id": "d-gain", "type": "builtin-gain", "bypassed": false,
                  "parameterValues": { "gain_db": -20 } },
                effect_device,
            ]),
        ),
        strip("dry", json!([])),
        json!({ "kind": "set-track-output", "trackId": "fermenter",
                "target": { "kind": "track", "trackId": "midi-rack" } }),
        json!({ "kind": "set-track-output", "trackId": "t1",
                "target": { "kind": "track", "trackId": "midi-rack" } }),
        clip("dry", "impulse", DRY_MARKER, 4),
        json!({ "kind": "write-device-parameter",
                "target": { "kind": "device-parameter", "trackId": "midi-rack",
                            "deviceId": "d-gain", "parameterId": "gain_db" },
                "write": { "shape": "step", "time": GAIN_CHANGE as f64 / EXPORT_RATE,
                           "value": 0 } }),
    ]);
    let print = render(batch(commands), &state, &ui, &seams, None)
        .expect("the two instruments and their shared rack print offline");

    // The hosted instrument's own fixture law gives exact, distinct held
    // levels. The Gain step falls inside the first held note. A Gain placed
    // after the effect would change its two delayed taps too early.
    let gained: Vec<f32> = dry_fermenter
        .into_iter()
        .zip(the_held_notes_printed(format))
        .enumerate()
        .map(|(frame, (builtin, hosted))| {
            let gain = if frame < GAIN_CHANGE { 0.1 } else { 1.0 };
            (builtin + hosted) * gain
        })
        .collect();
    let mut expected = through_the_effect(&gained, |_| LIVE_GAIN as f32);
    assert!(
        expected[FERMENTER_ON + LATENCY_FRAMES..HELD_NOTES[0].0 + LATENCY_FRAMES]
            .iter()
            .any(|sample| *sample != 0.0),
        "an audible built-in voice reaches the effects before the hosted onset"
    );
    // The separately routed unity impulse is held by exactly the hosted
    // effect's latency at the engine's master, with no echo or Gain applied.
    expected[DRY_MARKER + LATENCY_FRAMES] += 1.0;
    assert_frames_equal(&print, &expected);
}

#[test]
fn mixed_midi_prints_keep_fermenter_and_clap_notes_aligned_through_the_rack() {
    mixed_midi_print_preserves_both_instruments_and_rack_timing(Format::Clap);
}

#[test]
fn mixed_midi_prints_keep_fermenter_and_vst3_notes_aligned_through_the_rack() {
    mixed_midi_print_preserves_both_instruments_and_rack_timing(Format::Vst3);
}

// Load each binary through the hosted runtime that owns the device slot,
// then exercise the cross-strip connection on the native output callback.
#[test]
fn a_track_output_reaches_the_hosted_programme_ports_on_the_native_callback() {
    use daw_plugin_host::traits::{
        AudioPortConnection, AudioPortDirection, AudioPortIdentity, AudioPortRole,
    };

    const BLOCK: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES;
    const RENDERED: usize = 8 * BLOCK;
    let sources = [
        ("first", BLOCK - 1, [0.75, -0.25]),
        ("second", 2 * BLOCK + 17, [-0.375, 0.625]),
    ];
    for format in [Format::Clap, Format::Vst3] {
        let fx = InstalledFx::create(&format!("routed-programme-{format:?}"));
        let (mut engine, mut output) =
            daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback");
        let (state, hosted) = state_with_live_fx(&fx, format);
        let ports = hosted
            .with_control(Duration::from_secs(2), |runtime| {
                runtime.audio_ports().map(<[_]>::to_vec)
            })
            .expect("the instance has an active port layout");
        assert_eq!(ports.len(), 2, "{format:?}");
        for (direction, clap_name) in [
            (AudioPortDirection::Input, "Input"),
            (AudioPortDirection::Output, "Output"),
        ] {
            let port = ports
                .iter()
                .find(|port| port.direction == direction)
                .unwrap();
            assert_eq!(port.role, Some(AudioPortRole::Main), "{format:?}");
            assert_eq!(port.channels, Some(2), "{format:?}");
            let identity = port.availability.as_ref().expect("usable programme port");
            assert_eq!(
                port.connection,
                AudioPortConnection::Programme,
                "{format:?}"
            );
            match format {
                Format::Clap => {
                    assert_eq!(port.name.as_deref(), Some(clap_name));
                    assert_eq!(*identity, AudioPortIdentity::Clap(0));
                }
                Format::Vst3 => {
                    assert_eq!(port.name.as_deref(), Some("Main"));
                    assert!(matches!(identity, AudioPortIdentity::Vst3Live(_)));
                }
            }
        }

        engine
            .add_hosted_plugin(ENGINE_PLUGIN_ID, Box::new(HostedPluginSlot::new(hosted)))
            .expect("register the inspected instance as a hosted slot");
        *state.engine.lock().expect("engine") = Some(engine);
        let mut commands = vec![strip("return", json!([fx_device()]))];
        let mut dry = vec![[0.0; 2]; RENDERED];
        for (track, frame, [left, right]) in sources {
            state.timeline_samples.lock().expect("samples").insert(
                track.into(),
                TimelineSample {
                    left: vec![left, 0.0].into(),
                    right: vec![right, 0.0].into(),
                    sample_rate: LIVE_RATE as f32,
                },
            );
            commands.extend([
                strip(track, json!([])),
                json!({ "kind": "set-track-output", "trackId": track,
                        "target": { "kind": "track", "trackId": "return" } }),
                json!({ "kind": "schedule-clip", "playback": {
                    "trackId": track, "source": { "sourceId": track },
                    "startTime": frame as f64 / LIVE_RATE, "sourceOffsetSeconds": 0,
                    "durationSeconds": 2.0 / LIVE_RATE, "playbackRate": 1, "gain": 1,
                    "fade": { "microFadeSeconds": 0 } } }),
            ]);
            dry[frame] = [left, right];
        }
        commands.push(json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }));
        let result = block_on_test(apply_graph_commands(
            batch(commands),
            &state,
            &CrumbsState::default(),
        ))
        .expect("submit the route to the native graph");
        assert_eq!(result["application"], "applied", "{result}");

        let expected = [0, 1].map(|channel| {
            let signal: Vec<_> = dry.iter().map(|stereo| stereo[channel]).collect();
            through_the_effect(&signal, |_| LIVE_GAIN as f32)
        });
        for first_frame in (0..RENDERED).step_by(BLOCK) {
            output.service_owner_commands();
            let pcm = output
                .render_pcm(BLOCK)
                .expect("native stereo callback PCM");
            assert_eq!(pcm.len(), BLOCK * 2);
            let (frames, _) = pcm.as_chunks::<2>();
            for (offset, samples) in frames.iter().enumerate() {
                let frame = first_frame + offset;
                assert_eq!(
                    *samples,
                    [expected[0][frame], expected[1][frame]],
                    "{format:?} frame {frame}",
                );
            }
        }
    }
}

fn assert_detector_callback_pcm<const BLOCK: usize>(
    output: &mut daw_engine::CaptureLifecycleDriver,
    expected: &[[f32; 2]],
) {
    let (blocks, remainder) = expected.as_chunks::<BLOCK>();
    assert!(
        remainder.is_empty(),
        "expected PCM fills whole callback blocks"
    );
    for (block, expected) in blocks.iter().enumerate() {
        output.service_owner_commands();
        let pcm = assert_no_alloc::assert_no_alloc(|| output.render_pcm(BLOCK))
            .expect("native stereo callback PCM");
        assert_eq!(pcm.len(), BLOCK * 2);
        for (offset, (actual, expected)) in pcm.as_chunks::<2>().0.iter().zip(expected).enumerate()
        {
            assert_eq!(
                actual,
                expected,
                "callback frame {}",
                block * BLOCK + offset
            );
        }
    }
}

#[test]
fn native_clap_auxiliary_return_preserves_programme_and_selected_port() {
    verify_native_clap_aux_return(sourdaw_harness_fx::CLAP_AUX_INSTRUMENT_PLUGIN_ID, true);
}

#[test]
fn native_clap_auxiliary_return_follows_the_same_id_with_reordered_ports() {
    verify_native_clap_aux_return(sourdaw_harness_fx::CLAP_AUX_REORDERED_PLUGIN_ID, false);
}

#[test]
fn native_clap_auxiliary_return_accepts_mono_layouts() {
    use daw_engine::timeline::ClapAuxReturnReadiness;
    use sourdaw_harness_fx::{
        CLAP_AUX_B_PORT_ID, CLAP_MONO_AUX_LAST_PLUGIN_ID, CLAP_MONO_AUX_PLUGIN_ID,
        CLAP_MONO_AUX_PORT_ID,
    };
    const BLOCK: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES;
    for descriptor_id in [CLAP_MONO_AUX_PLUGIN_ID, CLAP_MONO_AUX_LAST_PLUGIN_ID] {
        let fx = InstalledFx::create("clap-mono-aux-return");
        let mut device = fx_device();
        device["externalPluginId"] = json!(descriptor_id);
        let (mut engine, mut output) =
            daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback");
        let state = AppState::default();
        let hosted = attach(
            &state,
            live_runtime(&fx, Format::Clap, descriptor_id),
            fx.instrument_resolution(Format::Clap, descriptor_id),
            DeviceKind::Generator,
        );
        let raw = hosted
            .with_control(Duration::from_secs(2), |runtime| {
                runtime.audio_ports().map(<[_]>::to_vec)
            })
            .expect("active port layout");
        let mono = raw
            .iter()
            .find(|port| port.name.as_deref() == Some("Mono Return"))
            .expect("declared mono");
        assert_eq!(mono.channels, Some(1));
        let stereo = raw
            .iter()
            .find(|port| port.name.as_deref() == Some("Return B"))
            .expect("declared stereo");
        assert_eq!(stereo.channels, Some(2));
        engine
            .add_hosted_plugin(
                ENGINE_PLUGIN_ID,
                Box::new(HostedPluginSlot::new(Arc::clone(&hosted))),
            )
            .expect("register instrument");
        *state.engine.lock().expect("engine") = Some(engine);
        let ports = crate::commands::plugins::read_clap_aux_outputs(INSTANCE, &state)
            .expect("active stereo witness");
        assert_eq!(ports.len(), 2);
        assert!(ports
            .iter()
            .any(|port| port.port_id == CLAP_MONO_AUX_PORT_ID && port.channel_count == 1));
        assert!(ports
            .iter()
            .any(|port| port.port_id == CLAP_AUX_B_PORT_ID && port.channel_count == 2));
        let witness = &ports
            .iter()
            .find(|port| port.port_id == CLAP_AUX_B_PORT_ID)
            .expect("stereo witness")
            .layout_witness;
        let apply = |commands| {
            block_on_test(apply_graph_commands(
                batch(commands),
                &state,
                &CrumbsState::default(),
            ))
            .expect("submit graph")
        };
        let create_bus = |id: &str| json!({ "kind": "create-bus-strip", "busId": id, "name": id, "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 }, "devices": [], "honorMuted": true, "contributesAudio": true });
        let note = |frame: usize, is_note_on: bool| json!({ "time": frame as f64 / LIVE_RATE, "note": 60, "velocity": 127, "channel": 0, "isNoteOn": is_note_on });
        let applied = |result: Value| assert_eq!(result["application"], "applied", "{result}");
        applied(apply(vec![
            create_bus("return"),
            create_bus("upstream"),
            strip("t1", json!([device])),
            json!({ "kind": "set-track-output", "trackId": "upstream", "target": { "kind": "track", "trackId": "t1" } }),
            schedule_notes(vec![note(BLOCK - 1, true), note(2 * BLOCK + 1, false)]),
        ]));
        let bus_id = state.graph.lock().unwrap().bus_native_id("return").unwrap();
        output.render(1).expect("settle stopped graph");
        let connect = || json!({ "kind": "connect-clap-aux-return", "sourceTrackId": "t1", "busId": "return", "source": { "deviceId": "d-fx", "instanceId": INSTANCE, "layoutWitness": witness, "portId": CLAP_MONO_AUX_PORT_ID } });
        applied(apply(vec![connect()]));
        let ports = crate::commands::plugins::read_clap_aux_outputs(INSTANCE, &state)
            .expect("updated options");
        assert!(ports
            .iter()
            .any(|port| port.port_id == CLAP_MONO_AUX_PORT_ID && port.name == "Mono Return"));
        output.render(1).expect("settle return");
        let play = json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0, "locate": false });
        let stop = json!({ "kind": "set-transport", "playing": false, "positionSeconds": 0 });
        let write = |id: &str, kind: &str, value: f32| json!({ "kind": "write-parameter", "target": { "kind": kind, "trackId": id }, "write": { "shape": "step", "time": 0, "value": value } });
        let verify = |output: &mut daw_engine::CaptureLifecycleDriver,
                      master: [f32; 2],
                      bus: [f32; 2],
                      pan: bool| {
            for block in 0..3 {
                output.service_owner_commands();
                let pcm = assert_no_alloc::assert_no_alloc(|| output.render_pcm(BLOCK))
                    .expect("callback PCM")
                    .to_vec();
                let (left, right) = output.bus_input(bus_id, BLOCK).expect("rendered bus input");
                for (offset, actual) in pcm.as_chunks::<2>().0.iter().enumerate() {
                    let frame = block * BLOCK + offset;
                    let sign = if (BLOCK - 1..2 * BLOCK + 1).contains(&frame) {
                        if (frame - (BLOCK - 1)) % 113 < 56 {
                            1.0
                        } else {
                            -1.0
                        }
                    } else {
                        0.0
                    };
                    let expected = master.map(|sample| sample * sign);
                    if pan {
                        for channel in 0..2 {
                            assert!(
                                (actual[channel] - expected[channel]).abs() <= 1e-6,
                                "{descriptor_id} master frame {frame}: {actual:?} vs {expected:?}"
                            );
                        }
                    } else {
                        assert_eq!(*actual, expected, "{descriptor_id} master frame {frame}");
                    }
                    assert_eq!(
                        [left[offset], right[offset]],
                        bus.map(|sample| sample * sign),
                        "{descriptor_id} bus frame {frame}"
                    );
                }
            }
            applied(apply(vec![stop.clone()]));
            output.render(1).expect("settle stop");
        };
        let mono = [0.09375, 0.09375];
        let programme = [0.125, -0.0625];
        applied(apply(vec![write("t1", "track-fader", 0.0), play.clone()]));
        verify(&mut output, mono, mono, false);
        applied(apply(vec![write("t1", "track-fader", 1.0), play.clone()]));
        verify(
            &mut output,
            [programme[0] + mono[0], programme[1] + mono[1]],
            mono,
            false,
        );
        applied(apply(vec![
            write("t1", "track-fader", 0.0),
            write("return", "track-fader", 0.5),
            play.clone(),
        ]));
        verify(&mut output, mono.map(|sample| sample * 0.5), mono, false);
        applied(apply(vec![
            write("return", "track-fader", 1.0),
            write("return", "track-pan", 25.0),
            play.clone(),
        ]));
        let split = mono[0] * std::f32::consts::FRAC_1_SQRT_2;
        verify(&mut output, [split, mono[1] + split], mono, true);
        applied(apply(vec![write("return", "track-mute-gate", 0.0)]));
        for _ in 0..8 {
            output.render(BLOCK).expect("settle mute");
        }
        applied(apply(vec![write("t1", "track-fader", 1.0), play.clone()]));
        verify(&mut output, programme, mono, false);
        applied(apply(vec![
            write("return", "track-mute-gate", 1.0),
            write("return", "track-pan", 0.0),
        ]));
        for _ in 0..8 {
            output.render(BLOCK).expect("settle unmute");
        }
        applied(apply(vec![json!({ "kind": "disconnect-clap-aux-return" })]));
        output.render(1).expect("settle disconnect");
        applied(apply(vec![play.clone()]));
        verify(&mut output, programme, [0.0; 2], false);
        applied(apply(vec![connect()]));
        output.render(1).expect("settle restored return");
        hosted
            .try_with_control(Duration::from_millis(20), |plugin| match plugin {
                daw_plugin_host::HostedRuntime::Clap(plugin) => {
                    plugin.reactivate_for_latency().map(|_| ())
                }
                daw_plugin_host::HostedRuntime::Vst3(_) => panic!("expected CLAP"),
            })
            .expect("invalidate activation");
        applied(apply(vec![play]));
        verify(&mut output, programme, [0.0; 2], false);
        assert_eq!(
            state
                .engine
                .lock()
                .unwrap()
                .as_mut()
                .unwrap()
                .transport_position_snapshot()
                .clap_aux_return_readiness
                .into_iter()
                .flatten()
                .next()
                .map(|(_, readiness)| readiness),
            Some(ClapAuxReturnReadiness::ActivationInvalidated)
        );
    }
}

mod clap_return_alignment;

#[test]
fn native_clap_auxiliary_returns_keep_distinct_buses_in_both_orders() {
    use sourdaw_harness_fx::{
        CLAP_AUX_B_PORT_ID, CLAP_MONO_AUX_LAST_PLUGIN_ID, CLAP_MONO_AUX_PLUGIN_ID,
        CLAP_MONO_AUX_PORT_ID,
    };
    const BLOCK: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES;
    const PROGRAMME: [f32; 2] = [0.125, -0.0625];
    const MONO: [f32; 2] = [0.09375, 0.09375];
    const STEREO: [f32; 2] = [-0.09375, 0.03125];
    const SILENCE: [f32; 2] = [0.0; 2];
    const OTHER_INSTANCE: &str = "fx-other";
    const OTHER_DEVICE: &str = "other-fx";
    for descriptor_id in [CLAP_MONO_AUX_PLUGIN_ID, CLAP_MONO_AUX_LAST_PLUGIN_ID] {
        for bus_order in [["return-a", "return-b"], ["return-b", "return-a"]] {
            let fx = InstalledFx::create("clap-paired-returns");
            let mut device = fx_device();
            device["externalPluginId"] = json!(descriptor_id);
            let mut other_device = device.clone();
            other_device["id"] = json!(OTHER_DEVICE);
            other_device["externalInstanceId"] = json!(OTHER_INSTANCE);
            let (mut engine, mut output) =
                daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback");
            let state = AppState::default();
            let hosted = attach(
                &state,
                live_runtime(&fx, Format::Clap, descriptor_id),
                fx.instrument_resolution(Format::Clap, descriptor_id),
                DeviceKind::Generator,
            );
            engine
                .add_hosted_plugin(
                    ENGINE_PLUGIN_ID,
                    Box::new(HostedPluginSlot::new(Arc::clone(&hosted))),
                )
                .expect("register instrument");
            let other = Arc::new(SharedHostedPlugin::new(live_runtime(
                &fx,
                Format::Clap,
                descriptor_id,
            )));
            state.engine_plugins.lock().expect("engine plugins").insert(
                OTHER_INSTANCE.to_owned(),
                EnginePluginInstanceData {
                    engine_plugin_id: ENGINE_PLUGIN_ID + 1,
                    runtime: Arc::clone(&other),
                    name: "Second CLAP fixture".to_owned(),
                    parameters: Vec::new(),
                    has_gui: false,
                    chain_kind: DeviceKind::Generator,
                    parameter_events: None,
                    load_resolution: fx.instrument_resolution(Format::Clap, descriptor_id),
                },
            );
            engine
                .add_hosted_plugin(ENGINE_PLUGIN_ID + 1, Box::new(HostedPluginSlot::new(other)))
                .expect("register the distinct instrument");
            *state.engine.lock().expect("engine") = Some(engine);
            let ports = crate::commands::plugins::read_clap_aux_outputs(INSTANCE, &state)
                .expect("active layout witnesses");
            let expected_ports = if descriptor_id == CLAP_MONO_AUX_PLUGIN_ID {
                [CLAP_MONO_AUX_PORT_ID, CLAP_AUX_B_PORT_ID]
            } else {
                [CLAP_AUX_B_PORT_ID, CLAP_MONO_AUX_PORT_ID]
            };
            assert_eq!(
                ports.iter().map(|port| port.port_id).collect::<Vec<_>>(),
                expected_ports
            );
            let witness = &ports[0].layout_witness;
            assert_eq!(&ports[1].layout_witness, witness);
            let apply = |commands| {
                block_on_test(apply_graph_commands(
                    batch(commands),
                    &state,
                    &CrumbsState::default(),
                ))
                .expect("submit graph")
            };
            let create_bus = |id: &str| {
                json!({ "kind": "create-bus-strip", "busId": id, "name": id,
                "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 },
                "devices": [], "honorMuted": true, "contributesAudio": true })
            };
            let note = |frame: usize, is_note_on: bool| {
                json!({ "time": frame as f64 / LIVE_RATE,
                "note": 60, "velocity": 127, "channel": 0, "isNoteOn": is_note_on })
            };
            let applied = |result: Value| assert_eq!(result["application"], "applied", "{result}");
            let refused =
                |result: Value| assert_eq!(result["application"], "not-applied", "{result}");
            applied(apply(vec![
                create_bus(bus_order[0]),
                create_bus(bus_order[1]),
                create_bus("spare"),
                create_bus("upstream"),
                strip("t1", json!([device])),
                strip("other", json!([other_device])),
                json!({ "kind": "set-track-output", "trackId": "upstream",
                    "target": { "kind": "track", "trackId": "t1" } }),
                schedule_notes(vec![note(BLOCK - 1, true), note(2 * BLOCK + 1, false)]),
            ]));
            let bus_ids = ["return-a", "return-b"].map(|id| {
                state
                    .graph
                    .lock()
                    .unwrap()
                    .bus_native_id(id)
                    .expect("Bus ID")
            });
            output.render(1).expect("settle stopped graph");

            let connect = |bus_id: &str, port_id, layout: &str| {
                json!({
                    "kind": "connect-clap-aux-return", "sourceTrackId": "t1", "busId": bus_id,
                    "source": { "deviceId": "d-fx", "instanceId": INSTANCE, "layoutWitness": layout, "portId": port_id }
                })
            };
            let play = json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0, "locate": false });
            let stop = json!({ "kind": "set-transport", "playing": false, "positionSeconds": 0 });
            let write = |id: &str, kind: &str, value: f32| {
                json!({
                    "kind": "write-parameter", "target": { "kind": kind, "trackId": id },
                    "write": { "shape": "step", "time": 0, "value": value }
                })
            };
            let verify = |output: &mut daw_engine::CaptureLifecycleDriver,
                          master: [f32; 2],
                          buses: [[f32; 2]; 2]| {
                for block in 0..3 {
                    output.service_owner_commands();
                    let pcm = assert_no_alloc::assert_no_alloc(|| output.render_pcm(BLOCK))
                        .expect("stereo callback PCM")
                        .to_vec();
                    for (bus_id, expected) in bus_ids.into_iter().zip(buses) {
                        let (left, right) = output.bus_input(bus_id, BLOCK).expect("Bus input");
                        for offset in 0..BLOCK {
                            let frame = block * BLOCK + offset;
                            let sign = clap_return_fixture_sign(frame, BLOCK);
                            assert_eq!(
                                [left[offset], right[offset]],
                                expected.map(|sample| sample * sign),
                                "{descriptor_id} {bus_order:?} Bus {bus_id} frame {frame}"
                            );
                        }
                    }
                    for (offset, actual) in pcm.as_chunks::<2>().0.iter().enumerate() {
                        let frame = block * BLOCK + offset;
                        let sign = clap_return_fixture_sign(frame, BLOCK);
                        assert_eq!(
                            *actual,
                            master.map(|sample| sample * sign),
                            "{descriptor_id} {bus_order:?} Master frame {frame}"
                        );
                    }
                }
                applied(apply(vec![stop.clone()]));
                output.render(1).expect("settle stop");
            };

            applied(apply(vec![play.clone()]));
            verify(&mut output, PROGRAMME, [SILENCE; 2]);
            applied(apply(vec![connect(
                "return-a",
                CLAP_MONO_AUX_PORT_ID,
                witness,
            )]));
            output.render(1).expect("settle Bus A");

            let other_stereo =
                crate::commands::plugins::read_clap_aux_outputs(OTHER_INSTANCE, &state)
                    .expect("read the second instrument's active outputs")
                    .into_iter()
                    .find(|port| port.port_id == CLAP_AUX_B_PORT_ID && port.channel_count == 2)
                    .expect("declared stereo port on the second instrument");
            let other_result = apply(vec![json!({
                "kind": "connect-clap-aux-return", "sourceTrackId": "other", "busId": "return-b",
                "source": {
                    "deviceId": OTHER_DEVICE, "instanceId": OTHER_INSTANCE,
                    "layoutWitness": other_stereo.layout_witness, "portId": other_stereo.port_id
                }
            })]);
            assert_eq!(other_result["application"], "not-applied", "{other_result}");
            assert_eq!(
                other_result["reason"],
                "commands[0]: Connect both auxiliary returns to outputs on the same activated CLAP instrument"
            );

            let second_connection = apply(vec![connect("return-b", CLAP_AUX_B_PORT_ID, witness)]);
            let incarnation = second_connection["engineIncarnation"]
                .as_str()
                .expect("the applied return names its engine")
                .to_owned();
            applied(second_connection);
            output.render(1).expect("settle Bus B");
            applied(apply(vec![play.clone()]));
            verify(&mut output, [0.125, 0.0625], [MONO, STEREO]);

            let scope_required =
                "Disconnect a CLAP auxiliary return by Bus and current engine incarnation";
            for (disconnect, reason) in [
                (
                    json!({ "kind": "disconnect-clap-aux-return" }),
                    scope_required,
                ),
                (
                    json!({ "kind": "disconnect-clap-aux-return", "busId": "return-a" }),
                    scope_required,
                ),
                (
                    json!({ "kind": "disconnect-clap-aux-return", "engineIncarnation": incarnation }),
                    scope_required,
                ),
                (
                    json!({ "kind": "disconnect-clap-aux-return", "busId": "return-a",
                            "engineIncarnation": "stale-incarnation" }),
                    "stale or unavailable",
                ),
            ] {
                let result = apply(vec![disconnect]);
                assert_eq!(result["application"], "not-applied", "{result}");
                assert!(
                    result["reason"]
                        .as_str()
                        .unwrap_or_default()
                        .contains(reason),
                    "{result}"
                );
                applied(apply(vec![play.clone()]));
                verify(&mut output, [0.125, 0.0625], [MONO, STEREO]);
            }

            refused(apply(vec![connect("return-b", 0, witness)]));
            refused(apply(vec![connect(
                "return-a",
                CLAP_AUX_B_PORT_ID,
                witness,
            )]));
            refused(apply(vec![connect(
                "spare",
                CLAP_MONO_AUX_PORT_ID,
                witness,
            )]));
            refused(apply(vec![connect(
                "return-a",
                CLAP_MONO_AUX_PORT_ID,
                "stale",
            )]));
            applied(apply(vec![
                write("t1", "track-fader", 0.0),
                write("return-b", "track-fader", 0.0),
                play.clone(),
            ]));
            verify(&mut output, MONO, [MONO, STEREO]);
            applied(apply(vec![
                write("return-a", "track-fader", 0.0),
                write("return-b", "track-fader", 0.5),
                play.clone(),
            ]));
            verify(
                &mut output,
                STEREO.map(|sample| sample * 0.5),
                [MONO, STEREO],
            );

            applied(apply(vec![json!({
                "kind": "disconnect-clap-aux-return", "busId": "return-a",
                "engineIncarnation": incarnation
            })]));
            output.render(1).expect("settle scoped disconnect");
            applied(apply(vec![
                write("return-b", "track-fader", 1.0),
                play.clone(),
            ]));
            verify(&mut output, STEREO, [SILENCE, STEREO]);

            applied(apply(vec![connect(
                "return-a",
                CLAP_MONO_AUX_PORT_ID,
                witness,
            )]));
            output.render(1).expect("settle restored Bus A");
            hosted
                .try_with_control(Duration::from_millis(20), |plugin| match plugin {
                    daw_plugin_host::HostedRuntime::Clap(plugin) => {
                        plugin.reactivate_for_latency().map(|_| ())
                    }
                    daw_plugin_host::HostedRuntime::Vst3(_) => panic!("expected CLAP"),
                })
                .expect("invalidate the shared activation");
            applied(apply(vec![write("t1", "track-fader", 1.0), play]));
            verify(&mut output, PROGRAMME, [SILENCE; 2]);
            let position =
                block_on_test(crate::commands::engine_transport::engine_transport_position(&state))
                    .expect("settled return readiness payload");
            let readiness = serde_json::to_value(position).expect("transport wire payload");
            assert_eq!(
                readiness["clapAuxReturnReadiness"],
                json!({
                    "return-a": "activation-invalidated", "return-b": "activation-invalidated"
                })
            );
        }
    }
}

fn clap_return_fixture_sign(frame: usize, block: usize) -> f32 {
    if !(block - 1..2 * block + 1).contains(&frame) {
        return 0.0;
    }
    if (frame - (block - 1)) % 113 < 56 {
        1.0
    } else {
        -1.0
    }
}

fn verify_native_clap_aux_return(descriptor_id: &str, return_b_first: bool) {
    use daw_engine::timeline::ClapAuxReturnReadiness;
    use sourdaw_harness_fx::{CLAP_AUX_A_PORT_ID, CLAP_AUX_B_PORT_ID};

    const BLOCK: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES;
    let fx = InstalledFx::create("clap-aux-return");
    let mut device = fx_device();
    device["externalPluginId"] = json!(descriptor_id);
    let (mut engine, mut output) =
        daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback");
    let state = AppState::default();
    let hosted = attach(
        &state,
        live_runtime(&fx, Format::Clap, descriptor_id),
        fx.instrument_resolution(Format::Clap, descriptor_id),
        DeviceKind::Generator,
    );
    engine
        .add_hosted_plugin(
            ENGINE_PLUGIN_ID,
            Box::new(HostedPluginSlot::new(Arc::clone(&hosted))),
        )
        .expect("register the multi-output instrument");
    *state.engine.lock().expect("engine") = Some(engine);
    let ports = crate::commands::plugins::read_clap_aux_outputs(INSTANCE, &state)
        .expect("read the loaded fixture's stereo auxiliary output witnesses");
    assert_eq!(
        ports
            .iter()
            .map(|port| (port.port_id, port.name.as_str()))
            .collect::<Vec<_>>(),
        if return_b_first {
            [
                (CLAP_AUX_B_PORT_ID, "Return B"),
                (CLAP_AUX_A_PORT_ID, "Return A"),
            ]
        } else {
            [
                (CLAP_AUX_A_PORT_ID, "Return A"),
                (CLAP_AUX_B_PORT_ID, "Return B"),
            ]
        }
    );
    let apply = |commands| {
        block_on_test(apply_graph_commands(
            batch(commands),
            &state,
            &CrumbsState::default(),
        ))
        .expect("submit the graph batch")
    };
    let create_bus = |id: &str| {
        json!({ "kind": "create-bus-strip", "busId": id, "name": id,
                "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false,
                           "vcaMultiplier": 1 }, "devices": [], "honorMuted": true, "contributesAudio": true })
    };
    let note = |frame: usize, is_note_on: bool| {
        json!({ "time": frame as f64 / LIVE_RATE, "note": 60, "velocity": 127,
                "channel": 0, "isNoteOn": is_note_on })
    };
    // A silent upstream bus makes Return ready before the instrument without the aux edge.
    let result = apply(vec![
        create_bus("return"),
        create_bus("upstream"),
        strip("t1", json!([device])),
        json!({ "kind": "set-track-output", "trackId": "upstream",
                "target": { "kind": "track", "trackId": "t1" } }),
        schedule_notes(vec![note(BLOCK - 1, true), note(2 * BLOCK + 1, false)]),
    ]);
    assert_eq!(result["application"], "applied", "{result}");
    output.render(1).expect("settle the stopped topology");
    let connect = |port_id, layout_witness: &str| {
        json!({
            "kind": "connect-clap-aux-return", "sourceTrackId": "t1", "busId": "return",
            "source": { "deviceId": "d-fx", "instanceId": INSTANCE, "layoutWitness": layout_witness, "portId": port_id }
        })
    };
    let layout = &ports[1].layout_witness;
    let assert_applied = |result: Value| assert_eq!(result["application"], "applied", "{result}");
    let assert_refused = |result: Value, reason: &str| {
        assert_eq!(result["application"], "not-applied", "{result}");
        assert!(
            result["reason"]
                .as_str()
                .unwrap_or_default()
                .contains(reason),
            "{result}"
        );
    };
    assert_refused(apply(vec![connect(0, layout)]), "stale or unavailable");
    assert_refused(
        apply(vec![connect(CLAP_AUX_A_PORT_ID, "stale")]),
        "stale or unavailable",
    );

    let play =
        json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0, "locate": false });
    let stop = json!({ "kind": "set-transport", "playing": false, "positionSeconds": 0 });
    let reverse = json!({ "kind": "set-track-output", "trackId": "return",
        "target": { "kind": "bus", "busId": "upstream" } });
    let disconnect = json!({ "kind": "disconnect-clap-aux-return" });
    let programme = [0.125, -0.0625];
    let return_a = [0.0625, 0.125];
    let return_b = [-0.09375, 0.03125];

    // A route that already runs back to the instrument prevents adding the aux edge.
    assert_applied(apply(vec![reverse.clone()]));
    output.render(1).expect("settle the reverse edge");
    assert_refused(apply(vec![connect(CLAP_AUX_A_PORT_ID, layout)]), "cycle");
    assert_applied(apply(vec![
        json!({ "kind": "set-track-output", "trackId": "return",
        "target": { "kind": "master" } }),
    ]));
    output
        .render(1)
        .expect("restore the Bus's ordinary Master output");

    assert_applied(apply(vec![connect(CLAP_AUX_A_PORT_ID, layout)]));
    output.render(1).expect("settle the return command");
    assert_eq!(
        state
            .engine
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .transport_position_snapshot()
            .clap_aux_return_readiness
            .into_iter()
            .flatten()
            .next()
            .map(|(_, readiness)| readiness),
        Some(ClapAuxReturnReadiness::Ready)
    );
    // A later ordinary edge must also account for the installed return.
    assert_refused(apply(vec![reverse]), "cycle");

    let write = |track_id: &str, kind: &str, value: f32| {
        json!({
            "kind": "write-parameter", "target": { "kind": kind, "trackId": track_id },
            "write": { "shape": "step", "time": 0, "value": value }
        })
    };
    let assert_playback = |output: &mut daw_engine::CaptureLifecycleDriver, expected: [f32; 2]| {
        for block in 0..3 {
            output.service_owner_commands();
            let pcm = assert_no_alloc::assert_no_alloc(|| output.render_pcm(BLOCK))
                .expect("native stereo callback PCM");
            assert_eq!(pcm.len(), BLOCK * 2);
            for (offset, actual) in pcm.as_chunks::<2>().0.iter().enumerate() {
                let frame = block * BLOCK + offset;
                let expected = if (BLOCK - 1..2 * BLOCK + 1).contains(&frame) {
                    let phase = frame - (BLOCK - 1);
                    let sign = if phase % 113 < 56 { 1.0 } else { -1.0 };
                    expected.map(|sample| sample * sign)
                } else {
                    [0.0; 2]
                };
                for (sample, expected) in actual.iter().zip(expected) {
                    assert!(
                        (sample - expected).abs() <= 1e-6,
                        "frame {frame}: {actual:?} differs ({sample} vs {expected})"
                    );
                }
            }
        }
    };
    let verify = |output: &mut daw_engine::CaptureLifecycleDriver, expected: [f32; 2]| {
        assert_playback(output, expected);
        assert_applied(apply(vec![stop.clone()]));
        output.render(1).expect("settle stopped transport");
    };
    assert_applied(apply(vec![play.clone()]));
    assert_refused(apply(vec![disconnect.clone()]), "settled stopped transport");
    verify(&mut output, [0.1875, 0.0625]);

    // For these passes the source fader is at zero, so the stereo Master read
    // independently exposes exactly the Bus's post-control PCM.
    assert_applied(apply(vec![write("t1", "track-fader", 0.0), play.clone()]));
    verify(&mut output, return_a);
    assert_applied(apply(vec![
        write("return", "track-fader", 0.5),
        play.clone(),
    ]));
    verify(&mut output, return_a.map(|sample| sample * 0.5));
    assert_applied(apply(vec![
        write("return", "track-fader", 1.0),
        write("return", "track-pan", 25.0),
        play.clone(),
    ]));
    let split = return_a[0] * std::f32::consts::FRAC_1_SQRT_2;
    verify(&mut output, [split, return_a[1] + split]);

    // Settle the ordinary Bus mute glide while parked, before observing PCM.
    assert_applied(apply(vec![write("return", "track-mute-gate", 0.0)]));
    for _ in 0..8 {
        output.render(BLOCK).expect("settle the mute glide");
    }
    assert_applied(apply(vec![write("t1", "track-fader", 1.0), play.clone()]));
    verify(&mut output, programme);
    assert_applied(apply(vec![
        write("return", "track-mute-gate", 1.0),
        write("return", "track-pan", 0.0),
    ]));
    for _ in 0..8 {
        output.render(BLOCK).expect("settle the unmute glide");
    }

    assert_applied(apply(vec![connect(CLAP_AUX_B_PORT_ID, layout)]));
    output.render(1).expect("settle the alternative row");
    assert_applied(apply(vec![play.clone()]));
    verify(
        &mut output,
        [programme[0] + return_b[0], programme[1] + return_b[1]],
    );
    assert_applied(apply(vec![disconnect]));
    output.render(1).expect("settle the disconnection");
    assert_applied(apply(vec![play.clone()]));
    verify(&mut output, programme);

    assert_applied(apply(vec![connect(CLAP_AUX_A_PORT_ID, layout)]));
    output.render(1).expect("settle the restored return");
    let readiness = || {
        state
            .engine
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .transport_position_snapshot()
            .clap_aux_return_readiness
            .into_iter()
            .flatten()
            .next()
            .map(|(_, readiness)| readiness)
    };
    let unserved_before = hosted.unserved_blocks();
    hosted
        .try_with_control(Duration::from_millis(20), |_| {
            assert_no_alloc::assert_no_alloc(|| output.render_pcm(1)).map(|_| ())
        })
        .expect("render one callback while the hosted process claim is contended");
    assert!(hosted.unserved_blocks() > unserved_before);
    assert_eq!(readiness(), Some(ClapAuxReturnReadiness::Ready));
    hosted
        .try_with_control(Duration::from_millis(20), |plugin| match plugin {
            daw_plugin_host::HostedRuntime::Clap(plugin) => {
                plugin.reactivate_for_latency().map(|_| ())
            }
            daw_plugin_host::HostedRuntime::Vst3(_) => panic!("the fixture must be CLAP"),
        })
        .expect("restart the same plugin with its previous port table");
    assert_refused(
        apply(vec![connect(CLAP_AUX_A_PORT_ID, layout)]),
        "stale or unavailable",
    );
    assert_applied(apply(vec![play]));
    assert_playback(&mut output, programme);
    assert_eq!(
        readiness(),
        Some(ClapAuxReturnReadiness::ActivationInvalidated),
        "the rolling callback publishing programme-only PCM must mark the hosted activation invalid"
    );
    let position =
        block_on_test(crate::commands::engine_transport::engine_transport_position(&state))
            .expect("the normal transport read exposes the callback observation");
    let wire = serde_json::to_value(position).expect("the transport observation serializes");
    assert_eq!(wire["playing"], true);
    assert_eq!(
        wire["clapAuxReturnReadiness"]["return"],
        "activation-invalidated"
    );
}

#[test]
fn native_clap_detector_preserves_stereo_pcm_across_live_and_offline_blocks() {
    use sourdaw_harness_fx::{CLAP_DETECTOR_PLUGIN_ID, CLAP_DETECTOR_PORT_ID};

    const BLOCK: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES;
    const FRAMES: usize = 3 * BLOCK;
    let fx = InstalledFx::create("detector-route");
    let (mut engine, mut output) =
        daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback");
    let (state, hosted) = state_with_live_class(&fx, Format::Clap, CLAP_DETECTOR_PLUGIN_ID);
    engine
        .add_hosted_plugin(ENGINE_PLUGIN_ID, Box::new(HostedPluginSlot::new(hosted)))
        .expect("register the detector fixture");
    *state.engine.lock().expect("engine") = Some(engine);
    let generation = state.graph.lock().unwrap().engine_incarnation().unwrap();
    let endpoint = json!({
        "deviceId": "d-fx", "instanceId": INSTANCE, "enginePluginId": ENGINE_PLUGIN_ID,
        "engineIncarnation": generation, "portId": CLAP_DETECTOR_PORT_ID,
    });

    let programme = [(31, [0.5, -0.125]), (BLOCK, [-0.25, 0.375])];
    let key = [
        (BLOCK - 1, [0.1875, -0.125]),
        (BLOCK, [-0.25, 0.0625]),
        (2 * BLOCK + 9, [0.25, -0.03125]),
    ];
    for (name, impulses) in [("programme", programme.as_slice()), ("key", key.as_slice())] {
        let mut left = vec![0.0; FRAMES];
        let mut right = vec![0.0; FRAMES];
        for &(frame, [l, r]) in impulses {
            left[frame] = l;
            right[frame] = r;
        }
        state.timeline_samples.lock().unwrap().insert(
            name.into(),
            TimelineSample {
                left: left.into(),
                right: right.into(),
                sample_rate: LIVE_RATE as f32,
            },
        );
    }
    let schedule = |name: &str| {
        json!({ "kind": "schedule-clip", "playback": {
        "trackId": name, "source": { "sourceId": name }, "startTime": 0, "sourceOffsetSeconds": 0,
        "durationSeconds": FRAMES as f64 / LIVE_RATE, "playbackRate": 1, "gain": 1,
        "fade": { "microFadeSeconds": 0 } } })
    };
    let mut effect = fx_device();
    effect["externalPluginId"] = json!(CLAP_DETECTOR_PLUGIN_ID);
    let connect = json!({ "kind": "connect-clap-detector", "sourceStripId": "key-bus",
                           "sourceChannel": "right", "target": endpoint });
    let mut arrangement = vec![
        strip("programme", json!([effect])),
        json!({ "kind": "create-bus-strip", "busId": "key-bus", "name": "Key",
                "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false,
                           "vcaMultiplier": 1 }, "devices": [], "honorMuted": true, "contributesAudio": true }),
        strip("key", json!([])),
        json!({ "kind": "set-track-output", "trackId": "key",
                "target": { "kind": "bus", "busId": "key-bus" } }),
        schedule("programme"),
        schedule("key"),
    ];
    let apply = |commands| {
        block_on_test(apply_graph_commands(
            batch(commands),
            &state,
            &CrumbsState::default(),
        ))
        .expect("submit the graph batch")
    };
    let result = apply(arrangement.clone());
    assert_eq!(result["application"], "applied", "{result}");

    output.render(1).expect("settle the stopped setup fence");
    let assert_refused = |result: Value, reason: &str| {
        assert_eq!(result["application"], "not-applied", "{result}");
        assert!(
            result["reason"]
                .as_str()
                .unwrap_or_default()
                .contains(reason),
            "{result}"
        );
    };
    let mut main_port = connect.clone();
    main_port["target"]["portId"] = json!(0);
    assert_refused(apply(vec![main_port]), "unique mono auxiliary input");
    let mut stale_target = connect.clone();
    stale_target["target"]["engineIncarnation"] = json!("retired");
    assert_refused(apply(vec![stale_target]), "identity is stale");

    let result = apply(vec![connect.clone()]);
    assert_eq!(result["application"], "applied", "{result}");
    output
        .render(1)
        .expect("settle the connected detector fence");
    arrangement.push(connect.clone());
    assert_refused(apply(vec![connect]), "already connected");
    assert_refused(
        apply(vec![json!({
            "kind": "set-track-input-monitoring", "trackId": "key", "enabled": true
        })]),
        "without capture monitoring",
    );
    assert_refused(
        apply(vec![json!({
            "kind": "insert-device", "trackId": "key", "index": 0,
            "device": { "id": "limiter", "name": "Crust", "type": "crust",
                        "bypassed": false, "parameterValues": {} },
        })]),
        "cannot align",
    );

    let mut aliased_device = arrangement[0]["devices"][0].clone();
    aliased_device["id"] = json!("fx-alias");
    let mut aliased_target = endpoint.clone();
    aliased_target["deviceId"] = json!("fx-alias");
    assert_refused(
        apply(vec![
            strip("aliased-target", json!([aliased_device])),
            json!({ "kind": "remove-device", "trackId": "programme", "deviceId": "d-fx" }),
            json!({ "kind": "connect-clap-detector", "sourceStripId": "key-bus",
                    "sourceChannel": "right", "target": aliased_target }),
        ]),
        "already placed on a strip",
    );

    let cycle = apply(vec![
        json!({ "kind": "set-track-output", "trackId": "programme",
        "target": { "kind": "bus", "busId": "key-bus" } }),
    ]);
    assert_refused(cycle, "cycle");

    let play = json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0,
                       "locate": false });
    let disconnect = json!({ "kind": "disconnect-clap-detector", "target": endpoint });
    let result = apply(vec![play.clone()]);
    assert_eq!(result["application"], "applied", "{result}");

    assert_refused(apply(vec![disconnect.clone()]), "settled stopped transport");

    let mut dry = vec![[0.0, 0.0]; FRAMES];
    for (frame, [l, r]) in programme {
        dry[frame] = [l, r];
    }
    let mut wet = dry.clone();
    for (frame, [l, r]) in key {
        dry[frame][0] += l;
        dry[frame][1] += r;
        wet[frame][0] += l;
        wet[frame][1] += r + 4.0 * r;
    }
    assert_detector_callback_pcm::<BLOCK>(&mut output, &wet);

    let print = block_on_test(render_graph_offline_with(
        batch(arrangement),
        OfflineRenderRequest {
            frames: FRAMES as u32,
            sample_rate: LIVE_RATE,
            head: OfflineRenderHead::EngineFrameZero,
        },
        None,
        Arc::new(RecordingUiThread::start()),
        &state,
        &fx.seams(),
    ))
    .expect("render the same detector graph with its own offline CLAP instance");
    let (samples, remainder) = print.as_chunks::<4>();
    assert!(remainder.is_empty());
    assert_eq!(samples.len(), FRAMES * 2);
    for (index, (actual, expected)) in samples.iter().zip(wet.iter().flatten()).enumerate() {
        assert_eq!(
            f32::from_le_bytes(*actual),
            *expected,
            "offline sample {index}"
        );
    }

    let result = apply(vec![json!({ "kind": "set-transport", "playing": false,
                                    "positionSeconds": 0 })]);
    assert_eq!(result["application"], "applied", "{result}");
    // Settling just one frame leaves the previous callback's detector marker
    // outside this span. The first disconnected block must still read silence.
    output
        .render(1)
        .expect("settle the stopped transport fence");
    let position = state
        .engine
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .transport_position_snapshot();
    assert!(!position.playing);
    let fenced = state.graph.lock().unwrap().fenced_batches();
    assert_eq!(position.batches_applied, fenced);
    let result = apply(vec![disconnect, play]);
    assert_eq!(result["application"], "applied", "{result}");
    assert_detector_callback_pcm::<BLOCK>(&mut output, &dry);
}

#[test]
fn native_vst3_detector_routes_one_live_aux_across_callback_and_restart() {
    use crate::commands::graph::apply_live_batch;
    use crate::commands::timeline_sample_lifecycle::{
        register_timeline_material, timeline_sample_lifecycle,
    };
    use crate::host::ui_thread::call_on_ui_thread;
    use daw_plugin_host::traits::{AudioPortConnection, AudioPortDirection, AudioPortIdentity};
    use sourdaw_harness_fx::{
        LOG_ACTIVATE, LOG_BUS_INFO, LOG_DEACTIVATE, LOG_DETECTOR_ARRANGEMENT_READ,
        LOG_DETECTOR_A_ACTIVATE, LOG_DETECTOR_B_ACTIVATE, REFUSE_DETECTOR_PARAM_ID,
        SURROUND_OUTPUT_PARAM_ID, VST3_DETECTOR_CLASS_ID, WIDEN_OUTPUT_PARAM_ID,
    };

    const BLOCK: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES;
    const FRAMES: usize = 3 * BLOCK;
    let ui = Arc::new(RecordingUiThread::start());
    let fx = InstalledFx::create("vst3-detector-route");
    let descriptor = format_class_id(&VST3_DETECTOR_CLASS_ID);
    let bundle = fx.vst3_bundle.clone();
    let class = descriptor.clone();
    let wrapper = call_on_ui_thread(ui.as_ref(), move || {
        Vst3Wrapper::new(&bundle, &class, LIVE_RATE)
    })
    .expect("construct the effect on its UI thread")
    .expect("instantiate the stereo VST3 detector fixture");
    let (mut engine, mut output) =
        daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback");
    let state = AppState::default();
    let hosted = attach(
        &state,
        wrapper.into(),
        fx.load_resolution(Format::Vst3, &descriptor),
        DeviceKind::Effect,
    );
    engine
        .add_hosted_plugin(
            ENGINE_PLUGIN_ID,
            Box::new(HostedPluginSlot::new(Arc::clone(&hosted))),
        )
        .expect("register the detector fixture");
    *state.engine.lock().unwrap() = Some(engine);

    let lifecycle_request =
        |request| block_on_test(timeline_sample_lifecycle(request, &state)).unwrap();
    let owner = lifecycle_request(json!({ "action": "open" }))["owner"]
        .as_str()
        .unwrap()
        .to_owned();
    let lease = lifecycle_request(json!({ "action": "prepare", "owner": owner, "materials": [
        { "sourceId": "programme", "version": "1", "frames": FRAMES, "channels": 2, "sampleRate": LIVE_RATE },
        { "sourceId": "key", "version": "1", "frames": FRAMES, "channels": 2, "sampleRate": LIVE_RATE },
    ] }))["lease"].as_str().unwrap().to_owned();
    let programme = [(31, [0.5, -0.125]), (BLOCK, [-0.25, 0.375])];
    let key = [
        (BLOCK - 1, [0.1875, -0.125]),
        (BLOCK, [-0.25, 0.0625]),
        (2 * BLOCK + 9, [0.25, -0.03125]),
    ];
    let mut dry = vec![[0.0, 0.0]; FRAMES];
    let mut wet = dry.clone();
    for (name, impulses) in [("programme", programme.as_slice()), ("key", key.as_slice())] {
        let mut stereo = vec![[0.0; 2]; FRAMES];
        for &(frame, [l, r]) in impulses {
            stereo[frame] = [l, r];
            dry[frame][0] += l;
            dry[frame][1] += r;
            wet[frame][0] += l;
            wet[frame][1] += if name == "key" { r + 4.0 * r } else { r };
        }
        let pcm = stereo
            .into_iter()
            .flatten()
            .flat_map(f32::to_le_bytes)
            .collect();
        block_on_test(register_timeline_material(
            lease.clone(),
            name.into(),
            "1".into(),
            LIVE_RATE,
            2,
            pcm,
            &state,
        ))
        .expect("register exact stereo timeline material");
    }
    let schedule = |name: &str| {
        json!({ "kind": "schedule-clip", "playback": {
        "trackId": name, "source": { "sourceId": name, "materialVersion": "1" }, "startTime": 0, "sourceOffsetSeconds": 0,
        "durationSeconds": FRAMES as f64 / LIVE_RATE, "playbackRate": 1, "gain": 1,
        "fade": { "microFadeSeconds": 0 } } })
    };
    let mut effect = fx_device();
    effect["externalPluginId"] = json!(descriptor);
    let arrangement = vec![
        strip("programme", json!([effect])),
        json!({ "kind": "create-bus-strip", "busId": "key-bus", "name": "Key",
                "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false,
                           "vcaMultiplier": 1 }, "devices": [], "honorMuted": true, "contributesAudio": true }),
        strip("key", json!([])),
        json!({ "kind": "set-track-output", "trackId": "key",
                "target": { "kind": "bus", "busId": "key-bus" } }),
        schedule("programme"),
        schedule("key"),
    ];
    let crumbs = CrumbsState::default();
    let with_lease = |commands| {
        let mut batch = batch(commands);
        batch["timelineLease"] = json!(lease);
        batch
    };
    let apply = |commands| {
        block_on_test(apply_live_batch(
            with_lease(commands),
            &state,
            &crumbs,
            Some(ui.as_ref()),
        ))
        .expect("submit the graph batch")
    };
    let assert_applied = |result: Value| assert_eq!(result["application"], "applied", "{result}");
    let assert_refused = |result: Value, reason: &str| {
        assert_eq!(result["application"], "not-applied", "{result}");
        assert!(
            result["reason"].as_str().unwrap().contains(reason),
            "{result}"
        );
    };
    assert_applied(apply(arrangement.clone()));
    output.render(1).expect("settle the stopped topology fence");

    let endpoint = |port_name| {
        let identity = hosted
            .with_control(Duration::from_secs(2), |plugin| {
                let ports = plugin.audio_ports().expect("settled VST3 ports");
                let port = ports
                    .iter()
                    .find(|port| {
                        port.direction == AudioPortDirection::Input
                            && port.name.as_deref() == Some(port_name)
                    })
                    .expect("named VST3 input");
                match port.availability {
                    Ok(AudioPortIdentity::Vst3Live(identity)) => Ok::<_, String>(identity),
                    _ => panic!("VST3 port must identify its settled layout"),
                }
            })
            .expect("read the live VST3 input identity");
        json!({ "deviceId": "d-fx", "instanceId": INSTANCE, "enginePluginId": ENGINE_PLUGIN_ID,
                "engineIncarnation": state.graph.lock().unwrap().engine_incarnation().unwrap(),
                "portIdentity": identity })
    };
    let connect = |target: &Value| {
        json!({ "kind": "connect-vst3-detector", "sourceStripId": "key-bus",
                                    "sourceChannel": "right", "target": target })
    };
    let disconnect =
        |target: &Value| json!({ "kind": "disconnect-vst3-detector", "target": target });
    let play = || json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0, "locate": true });
    let stop = || json!({ "kind": "set-transport", "playing": false, "positionSeconds": 0 });
    let write_controller = |param, value| {
        hosted
            .with_control_on_ui_thread(Duration::from_secs(2), ui.as_ref(), move |plugin| {
                plugin.apply_host_parameter_write_to_editor(param, value);
            })
            .expect("write the probe controller on the UI thread");
    };
    let service_restart = || {
        hosted
            .with_control_on_ui_thread(Duration::from_secs(2), ui.as_ref(), |plugin| {
                plugin.apply_component_restart()
            })
            .expect("run the plugin-requested restart on the fixture UI thread")
    };
    let trace = || {
        let chunk = hosted
            .with_control_on_ui_thread(Duration::from_secs(2), ui.as_ref(), |plugin| {
                plugin.get_state()
            })
            .expect("read the lifecycle state on the UI thread")
            .expect("VST3 state");
        decode_vst3_container(&chunk)
            .expect("a wrapped component state")
            .0
    };

    assert_refused(
        apply(vec![connect(&endpoint("Main"))]),
        "unique mono auxiliary",
    );
    let mut wrong_instance = endpoint("Key B");
    wrong_instance["enginePluginId"] = json!(ENGINE_PLUGIN_ID + 1);
    assert_refused(apply(vec![connect(&wrong_instance)]), "identity is stale");

    write_controller(REFUSE_DETECTOR_PARAM_ID, 1.0);
    let refused_token = endpoint("Key B");
    assert_refused(
        apply(vec![connect(&refused_token)]),
        "refused the selected detector activation",
    );
    assert_applied(apply(vec![play()]));
    assert_detector_callback_pcm::<BLOCK>(&mut output, &dry);
    assert_applied(apply(vec![stop()]));
    output
        .render(1)
        .expect("settle the stopped fence after refusal");
    write_controller(REFUSE_DETECTOR_PARAM_ID, 0.0);
    assert_refused(
        apply(vec![connect(&refused_token)]),
        "unique mono auxiliary",
    );

    let selection = endpoint("Key B");
    let trace_start = trace().len();
    assert_applied(apply(vec![connect(&selection)]));
    let lifecycle = trace();
    let lifecycle = &lifecycle[trace_start..];
    let selected = lifecycle
        .iter()
        .position(|&call| call == LOG_DETECTOR_B_ACTIVATE)
        .unwrap();
    let activated = lifecycle
        .iter()
        .position(|&call| call == LOG_ACTIVATE)
        .unwrap();
    assert_eq!(lifecycle.first(), Some(&LOG_DEACTIVATE));
    assert!(!lifecycle.contains(&LOG_DETECTOR_A_ACTIVATE));
    for readback in [
        &lifecycle[1..selected],
        &lifecycle[selected + 1..activated],
        &lifecycle[activated + 1..],
    ] {
        assert!(readback.contains(&LOG_BUS_INFO), "{lifecycle:?}");
        assert!(
            readback.contains(&LOG_DETECTOR_ARRANGEMENT_READ),
            "{lifecycle:?}"
        );
    }
    output
        .render(1)
        .expect("settle the activated detector route");
    assert_refused(
        apply(vec![disconnect(&endpoint("Key A"))]),
        "identity is stale",
    );
    assert_refused(
        apply(vec![json!({
            "kind": "set-track-output", "trackId": "programme",
            "target": { "kind": "bus", "busId": "key-bus" }
        })]),
        "cycle",
    );

    let mut offline = arrangement.clone();
    offline.push(connect(&selection));
    let refusal = block_on_test(render_graph_offline_with(
        with_lease(offline),
        OfflineRenderRequest {
            frames: FRAMES as u32,
            sample_rate: LIVE_RATE,
            head: OfflineRenderHead::EngineFrameZero,
        },
        None,
        Arc::clone(&ui) as Arc<dyn UiThread>,
        &state,
        &fx.seams(),
    ))
    .expect_err("a VST3 detector identity cannot bind an offline instance");
    assert!(refusal
        .to_string()
        .contains("Offline rendering does not support VST3 detector routes"));

    assert_applied(apply(vec![play()]));
    assert_detector_callback_pcm::<BLOCK>(&mut output, &wet);
    assert_applied(apply(vec![stop()]));
    output
        .render(1)
        .expect("settle the stopped fence before disconnect");
    assert_applied(apply(vec![disconnect(&selection), play()]));
    assert_detector_callback_pcm::<BLOCK>(&mut output, &dry);
    assert_applied(apply(vec![stop()]));
    output.render(1).expect("settle the stopped fence");
    assert_refused(apply(vec![connect(&selection)]), "unique mono auxiliary");

    // Release only the connect batch's lease after activation. The previously
    // active silent key must be restored before the command returns refused.
    let transient =
        lifecycle_request(json!({ "action": "prepare", "owner": owner, "materials": [] }))["lease"]
            .as_str()
            .unwrap()
            .to_owned();
    let expire = AfterFirstUiVisit::new(&ui, || {
        lifecycle_request(json!({ "action": "release", "lease": transient }));
    });
    let rollback_trace_start = trace().len();
    let mut expired_setup = with_lease(vec![connect(&endpoint("Key A"))]);
    expired_setup["timelineLease"] = json!(transient);
    let expired = block_on_test(apply_live_batch(
        expired_setup,
        &state,
        &crumbs,
        Some(&expire),
    ))
    .unwrap();
    assert_refused(expired, "lease");
    let lifecycle = trace();
    let changed_buses: Vec<_> = lifecycle[rollback_trace_start..]
        .iter()
        .copied()
        .filter(|call| [LOG_DETECTOR_A_ACTIVATE, LOG_DETECTOR_B_ACTIVATE].contains(call))
        .collect();
    assert_eq!(
        changed_buses,
        [LOG_DETECTOR_A_ACTIVATE, LOG_DETECTOR_B_ACTIVATE]
    );
    let activated_port = hosted
        .with_control(Duration::from_secs(2), |plugin| {
            Ok::<_, String>(plugin.audio_ports().unwrap().iter().find_map(|port| {
                (port.connection == AudioPortConnection::Detector)
                    .then(|| port.name.clone())
                    .flatten()
            }))
        })
        .unwrap();
    assert_eq!(
        activated_port.as_deref(),
        Some("Key B"),
        "refusal restores the prior external key configuration"
    );

    let selection = endpoint("Key B");
    assert_applied(apply(vec![connect(&selection)]));
    output
        .render(1)
        .expect("settle detector before the plugin changes ports");
    write_controller(WIDEN_OUTPUT_PARAM_ID, 1.0);
    assert_applied(apply(vec![play()]));
    assert_detector_callback_pcm::<BLOCK>(&mut output, &dry);
    assert_applied(apply(vec![stop()]));
    output
        .render(1)
        .expect("settle stopped while the restart is pending");
    assert!(service_restart().expect("ambiguous layout keeps stereo programme"));
    assert_applied(apply(vec![play()]));
    assert_detector_callback_pcm::<BLOCK>(&mut output, &dry);
    assert_applied(apply(vec![stop()]));
    output
        .render(1)
        .expect("settle the stopped fence after restart");
    assert_applied(apply(vec![disconnect(&selection)]));
    output.render(1).expect("settle stale route removal");
    assert_refused(
        apply(vec![connect(&endpoint("Key A"))]),
        "unique mono auxiliary",
    );

    write_controller(SURROUND_OUTPUT_PARAM_ID, 1.0);
    assert!(
        service_restart().is_err(),
        "six-channel programme is refused"
    );
    hosted
        .with_control(Duration::from_secs(2), |plugin| {
            assert_eq!(
                plugin.audio_ports(),
                Err(daw_plugin_host::traits::AudioPortLayoutUnavailable::Inactive)
            );
            Ok::<_, String>(())
        })
        .unwrap();
    write_controller(SURROUND_OUTPUT_PARAM_ID, 0.0);
    write_controller(WIDEN_OUTPUT_PARAM_ID, 0.0);
    assert!(service_restart().expect("restore the distinct stereo layout"));
    assert_applied(apply(vec![connect(&endpoint("Key B"))]));
    output
        .render(1)
        .expect("settle the fresh detector selection");
    assert_applied(apply(vec![play()]));
    assert_detector_callback_pcm::<BLOCK>(&mut output, &wet);

    // Release the command producer, then the callback's owner. The fixture's
    // last reference takes component and module teardown back to its UI thread.
    drop(state);
    drop(output);
    assert_eq!(Arc::strong_count(&hosted), 1);
    let ui_thread = ui.thread_id;
    call_on_ui_thread(ui.as_ref(), move || {
        assert_eq!(thread::current().id(), ui_thread);
        drop(hosted);
    })
    .expect("release the VST3 fixture on its construction thread");
}

fn mixed_rack_device_output_matches_export(format: Format) {
    const BLOCK_FRAMES: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES;
    const WET_MARKER: usize = BLOCK_FRAMES + 23;
    const DRY_MARKER: usize = 2 * BLOCK_FRAMES + 17;
    const RENDER_FRAMES: usize = 8 * BLOCK_FRAMES;

    let fx = InstalledFx::create(&format!("mixed-rack-monitor-{format:?}"));
    let (mut engine, mut output) =
        daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback fixture");
    // Drop the command producer in AppState before the fixture reclaims its ring.
    let (state, hosted) = state_with_live_fx(&fx, format);
    engine
        .add_hosted_plugin(ENGINE_PLUGIN_ID, Box::new(HostedPluginSlot::new(hosted)))
        .expect("register the actual hosted effect");
    engine
        .set_effect_latency(ENGINE_PLUGIN_ID, LATENCY_FRAMES)
        .expect("declare the hosted effect's latency");
    *state.engine.lock().expect("engine") = Some(engine);
    state.timeline_samples.lock().expect("samples").insert(
        "stereo".into(),
        TimelineSample {
            left: vec![0.75_f32, 0.0].into(),
            right: vec![-0.25_f32, 0.0].into(),
            sample_rate: LIVE_RATE as f32,
        },
    );

    let schedule_impulse = |track: &str, frame: usize| {
        json!({ "kind": "schedule-clip", "playback": {
            "trackId": track, "source": { "sourceId": "stereo" },
            "startTime": frame as f64 / LIVE_RATE, "sourceOffsetSeconds": 0,
            "durationSeconds": 2.0 / LIVE_RATE, "playbackRate": 1, "gain": 1,
            "fade": { "microFadeSeconds": 0 } } })
    };
    let arrangement = batch(vec![
        strip(
            "wet",
            json!([
                { "id": "d-gain", "type": "builtin-gain", "bypassed": false,
                  "parameterValues": { "gain_db": -20 } },
                { "id": "d-filter", "type": "builtin-filter", "bypassed": false,
                  "parameterValues": { "cutoff_hz": 12000 } },
                fx_device(),
            ]),
        ),
        strip("dry", json!([])),
        schedule_impulse("wet", WET_MARKER),
        schedule_impulse("dry", DRY_MARKER),
        json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }),
    ]);
    let result = block_on_test(apply_graph_commands(
        arrangement.clone(),
        &state,
        &CrumbsState::default(),
    ))
    .expect("submit the mixed rack through the live graph command");
    assert_eq!(result["application"], "applied", "{result}");

    let mut monitor = Vec::with_capacity(2 * RENDER_FRAMES);
    for _ in 0..RENDER_FRAMES / BLOCK_FRAMES {
        output.service_owner_commands();
        monitor.extend_from_slice(
            output
                .render_pcm(BLOCK_FRAMES)
                .expect("read stereo PCM from the live device callback"),
        );
    }

    let print = block_on_test(render_graph_offline_with(
        arrangement,
        OfflineRenderRequest {
            frames: RENDER_FRAMES as u32,
            sample_rate: LIVE_RATE,
            head: OfflineRenderHead::EngineFrameZero,
        },
        None,
        Arc::new(RecordingUiThread::start()),
        &state,
        &fx.seams(),
    ))
    .expect("render the same graph through the offline command");
    let (samples, remainder) = print.as_chunks::<4>();
    assert!(remainder.is_empty(), "offline output is f32 PCM");
    let print: Vec<f32> = samples
        .iter()
        .map(|bytes| f32::from_le_bytes(*bytes))
        .collect();

    assert_eq!(monitor.len(), 2 * RENDER_FRAMES);
    // At one quarter of the sample rate the lowpass has zero one-sample
    // feedback. Its impulse response then decays on the even and odd frames
    // independently. Use that special case as an independent audible oracle.
    let alpha = 0.5 / 10.0_f64.powf(1.0 / 20.0);
    let feedforward = 0.5 / (1.0 + alpha);
    let feedback = (alpha - 1.0) / (1.0 + alpha);
    for (channel, pulse) in [0.75_f32, -0.25].into_iter().enumerate() {
        let gained = f64::from(pulse * 0.1);
        let mut filtered = vec![0.0; RENDER_FRAMES];
        let mut current = gained * feedforward;
        let mut next = 2.0 * current;
        filtered[WET_MARKER] = current as f32;
        filtered[WET_MARKER + 1] = next as f32;
        current += feedback * current;
        for frame in filtered.iter_mut().skip(WET_MARKER + 2) {
            *frame = current as f32;
            (current, next) = (next * feedback, current);
        }
        let mut expected = through_the_effect(&filtered, |_| LIVE_GAIN as f32);
        expected[DRY_MARKER + LATENCY_FRAMES] += pulse;
        for (frame, (actual, expected)) in monitor
            .iter()
            .skip(channel)
            .step_by(2)
            .zip(expected)
            .enumerate()
        {
            assert!(
                (*actual - expected).abs() <= 1e-7,
                "channel {channel}, frame {frame}: expected {expected}, got {actual}"
            );
        }
    }
    assert_frames_equal(&print, &monitor);
}

#[test]
fn mixed_rack_device_output_matches_export_with_clap_latency_and_tail() {
    mixed_rack_device_output_matches_export(Format::Clap);
}

#[test]
fn mixed_rack_device_output_matches_export_with_vst3_latency_and_tail() {
    mixed_rack_device_output_matches_export(Format::Vst3);
}

fn monitored_crusher_receives_stereo_input() {
    const BLOCK: usize = 512;
    const MARKER: usize = 128;
    let (engine, mut output) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
    let state = AppState::default();
    *state.engine.lock().unwrap() = Some(engine);
    let result = block_on_test(apply_graph_commands(
        batch(vec![
            strip(
                "wet",
                json!([
                    { "id": "crusher", "type": "builtin-bitcrusher", "bypassed": false,
                      "parameterValues": { "bits": 2, "rate": 1, "mix": 1 } },
                ]),
            ),
            json!({ "kind": "set-track-input-monitoring", "trackId": "wet", "enabled": true }),
            json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }),
        ]),
        &state,
        &CrumbsState::default(),
    ))
    .unwrap();
    assert_eq!(result["application"], "applied", "{result}");
    output.service_owner_commands();
    let mut input = vec![0.0; 2 * BLOCK];
    for _ in 0..4 {
        output.deliver_input(&input, 2).unwrap();
    }
    assert!(output
        .render_pcm(BLOCK)
        .unwrap()
        .iter()
        .all(|sample| *sample == 0.0));
    input[2 * MARKER..2 * MARKER + 2].copy_from_slice(&[0.23, -0.63]);
    output.deliver_input(&input, 2).unwrap();
    let mut expected = vec![0.0; 2 * BLOCK];
    expected[2 * MARKER..2 * MARKER + 2].copy_from_slice(&[0.25, -0.75]);
    assert_frames_equal(output.render_pcm(BLOCK).unwrap(), &expected);
}

fn monitored_mixed_rack_preserves_order_and_hosted_tail(format: Format) {
    const BLOCK: usize = 512;
    const MARKER: usize = 128;
    monitored_crusher_receives_stereo_input();
    let fx = InstalledFx::create(&format!("monitored-mixed-rack-{format:?}"));
    let (mut engine, mut output) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
    let (state, hosted) = state_with_live_fx(&fx, format);
    engine
        .add_hosted_plugin(ENGINE_PLUGIN_ID, Box::new(HostedPluginSlot::new(hosted)))
        .expect("register the hosted effect");
    engine
        .set_effect_latency(ENGINE_PLUGIN_ID, LATENCY_FRAMES)
        .expect("declare the hosted latency");
    *state.engine.lock().unwrap() = Some(engine);
    let crumbs = CrumbsState::default();
    let graph = batch(vec![
        strip(
            "wet",
            json!([
                { "id": "crusher", "type": "builtin-bitcrusher", "bypassed": false,
                  "parameterValues": { "bits": 2, "rate": 1, "mix": 1 } },
                fx_device(),
            ]),
        ),
        json!({ "kind": "set-track-input-monitoring", "trackId": "wet", "enabled": true }),
        json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }),
    ]);
    let result = block_on_test(apply_graph_commands(graph, &state, &crumbs)).unwrap();
    assert_eq!(result["application"], "applied", "{result}");
    output.service_owner_commands();
    let silence = vec![0.0; 2 * BLOCK];
    for _ in 0..4 {
        output.deliver_input(&silence, 2).unwrap();
    }
    assert!(output
        .render_pcm(BLOCK)
        .unwrap()
        .iter()
        .all(|sample| *sample == 0.0));
    let position =
        block_on_test(crate::commands::engine_transport::engine_transport_position(&state))
            .unwrap();
    assert_eq!(position.input_monitor_ready, Some(true));
    let mut input = vec![0.0; 2 * BLOCK];
    input[2 * MARKER..2 * MARKER + 2].copy_from_slice(&[0.23, -0.63]);
    let mut expected = vec![0.0; 4 * BLOCK];
    for (frame, scale) in [
        (MARKER + LATENCY_FRAMES, 1.0),
        (MARKER + LATENCY_FRAMES + ECHO_FRAMES, 0.5),
    ] {
        expected[2 * frame..2 * frame + 2].copy_from_slice(&[0.0625 * scale, -0.1875 * scale]);
    }
    for _ in 0..2 {
        output.deliver_input(&input, 2).unwrap();
        let mut pcm = output.render_pcm(BLOCK).unwrap().to_vec();
        output.deliver_input(&silence, 2).unwrap();
        pcm.extend_from_slice(output.render_pcm(BLOCK).unwrap());
        let markers: Vec<_> = pcm
            .iter()
            .enumerate()
            .filter(|(_, sample)| **sample != 0.0)
            .collect();
        assert!(
            pcm == expected,
            "observed nonzero interleaved samples {markers:?}"
        );
    }
    let position =
        block_on_test(crate::commands::engine_transport::engine_transport_position(&state))
            .unwrap();
    assert_eq!(position.input_monitor_ready, Some(true));
    assert_eq!(position.playhead_frame, (5 * BLOCK) as f64);
    let result = block_on_test(apply_graph_commands(
        batch(vec![
            json!({ "kind": "set-track-input-monitoring", "trackId": "wet", "enabled": false }),
        ]),
        &state,
        &crumbs,
    ))
    .unwrap();
    assert_eq!(result["application"], "applied", "{result}");
    output.service_owner_commands();
    assert!(matches!(
        output.deliver_input(&input, 2),
        Err(daw_engine::audio_thread::CaptureFixtureError::InputNotOpen)
    ));
    assert!(output
        .render_pcm(BLOCK)
        .unwrap()
        .iter()
        .all(|sample| *sample == 0.0));
}

#[test]
fn monitored_mixed_rack_preserves_clap_order_and_hosted_tail() {
    monitored_mixed_rack_preserves_order_and_hosted_tail(Format::Clap);
}

#[test]
fn monitored_mixed_rack_preserves_vst3_order_and_hosted_tail() {
    monitored_mixed_rack_preserves_order_and_hosted_tail(Format::Vst3);
}

fn delay_and_bitcrusher_mixed_rack_matches_export(format: Format) {
    const CALLBACK_FRAMES: usize = 128;
    // The 2.5x decimator grabs at frame 510 and holds through the 512 seam.
    const SOURCE_FRAME: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES - 2;
    const RENDER_FRAMES: usize = 3_072;
    const DELAY_FRAMES: usize = 600;
    const PULSE: [f32; 2] = [0.23, -0.63];

    let fx = InstalledFx::create(&format!("delay-crusher-monitor-{format:?}"));
    let (mut engine, mut output) =
        daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback fixture");
    let (state, hosted) = state_with_live_fx(&fx, format);
    engine
        .add_hosted_plugin(ENGINE_PLUGIN_ID, Box::new(HostedPluginSlot::new(hosted)))
        .expect("register the hosted effect");
    engine
        .set_effect_latency(ENGINE_PLUGIN_ID, LATENCY_FRAMES)
        .expect("declare the hosted latency");
    *state.engine.lock().expect("engine") = Some(engine);
    state.timeline_samples.lock().expect("samples").insert(
        "stereo-crush".into(),
        TimelineSample {
            left: vec![PULSE[0], 0.0].into(),
            right: vec![PULSE[1], 0.0].into(),
            sample_rate: LIVE_RATE as f32,
        },
    );

    let arrangement = batch(vec![
        strip(
            "wet",
            json!([
                { "id": "d-crusher", "type": "builtin-bitcrusher", "bypassed": false,
                  "parameterValues": { "bits": 2, "rate": 2.5, "mix": 0.75 } },
                { "id": "d-delay", "type": "builtin-delay", "bypassed": false,
                  "parameterValues": { "time_ms": 12.5, "feedback": 0.5, "lowcut_hz": 480,
                                       "highcut_hz": 8000, "mix": 1 } },
                fx_device(),
            ]),
        ),
        json!({ "kind": "schedule-clip", "playback": {
            "trackId": "wet", "source": { "sourceId": "stereo-crush" },
            "startTime": SOURCE_FRAME as f64 / LIVE_RATE, "sourceOffsetSeconds": 0,
            "durationSeconds": 2.0 / LIVE_RATE, "playbackRate": 1, "gain": 1,
            "fade": { "microFadeSeconds": 0 } } }),
        json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }),
    ]);
    let result = block_on_test(apply_graph_commands(
        arrangement.clone(),
        &state,
        &CrumbsState::default(),
    ))
    .expect("submit the mixed rack through the live graph command");
    assert_eq!(result["application"], "applied", "{result}");

    let mut monitor = Vec::with_capacity(2 * RENDER_FRAMES);
    for _ in 0..RENDER_FRAMES / CALLBACK_FRAMES {
        output.service_owner_commands();
        monitor.extend_from_slice(
            output
                .render_pcm(CALLBACK_FRAMES)
                .expect("read stereo PCM from the live device callback"),
        );
    }
    let print = block_on_test(render_graph_offline_with(
        arrangement,
        OfflineRenderRequest {
            frames: RENDER_FRAMES as u32,
            sample_rate: LIVE_RATE,
            head: OfflineRenderHead::EngineFrameZero,
        },
        None,
        Arc::new(RecordingUiThread::start()),
        &state,
        &fx.seams(),
    ))
    .expect("render the same graph through the offline command");
    let (samples, remainder) = print.as_chunks::<4>();
    assert!(remainder.is_empty(), "offline output is f32 PCM");
    let print: Vec<f32> = samples
        .iter()
        .map(|bytes| f32::from_le_bytes(*bytes))
        .collect();
    assert_eq!(monitor.len(), 2 * RENDER_FRAMES);

    // The pulse ends after two frames. At 2.5x the wet crusher holds the
    // first grab for three frames in both paths, across the render boundary.
    let first_echo = SOURCE_FRAME + DELAY_FRAMES;
    let feedback_echo = first_echo + DELAY_FRAMES + LATENCY_FRAMES;
    let assert_sample = |actual: f32, expected: f32, channel: usize, frame: usize| {
        assert!(
            (actual - expected).abs() < 1e-7,
            "channel {channel}, frame {frame}: expected {expected}, got {actual}"
        );
    };
    for (channel, (pulse, shaped)) in PULSE.into_iter().zip([0.25_f32, -0.75]).enumerate() {
        let held = shaped * 0.75;
        let mut first = vec![0.0; RENDER_FRAMES];
        first[first_echo..first_echo + 3].copy_from_slice(&[pulse * 0.25 + held, held, held]);
        let expected = through_the_effect(&first, |_| LIVE_GAIN as f32);
        let observed = monitor.iter().skip(channel).step_by(2);
        for (frame, (actual, expected)) in observed.zip(expected).take(feedback_echo).enumerate() {
            assert_sample(*actual, expected, channel, frame);
        }

        // The first feedback sample has no previous filtered terms. Its
        // amplitude is the first echo times the two filters' b0s and feedback.
        let lowcut = std::f64::consts::TAU * 480.0 / LIVE_RATE;
        let highcut = std::f64::consts::TAU * 8_000.0 / LIVE_RATE;
        let q = 10.0_f64.powf(0.7 / 20.0);
        let denominator = |w: f64| 2.0 * (1.0 + w.sin() / (2.0 * q));
        let highpass_b0 = (1.0 + lowcut.cos()) / denominator(lowcut);
        let lowpass_b0 = (1.0 - highcut.cos()) / denominator(highcut);
        let returned = f64::from(first[first_echo]) * highpass_b0 * lowpass_b0 * 0.5 * LIVE_GAIN;
        assert_sample(
            monitor[2 * feedback_echo + channel],
            returned as f32,
            channel,
            feedback_echo,
        );
    }
    assert_frames_equal(&print, &monitor);
}

#[test]
fn delay_and_bitcrusher_mixed_rack_matches_export_with_clap_latency_and_tail() {
    delay_and_bitcrusher_mixed_rack_matches_export(Format::Clap);
}

#[test]
fn delay_and_bitcrusher_mixed_rack_matches_export_with_vst3_latency_and_tail() {
    delay_and_bitcrusher_mixed_rack_matches_export(Format::Vst3);
}

fn assert_rolling_bus_edits_preserve_hosted_latency(format: Format) {
    const BLOCK: usize = 1_024;
    const MARKER: usize = 173;
    const PULSE: [f32; 2] = [0.25, -0.125];
    let fx = InstalledFx::create(&format!("rolling-mixed-rack-{format:?}"));
    let (mut engine, mut output) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
    let (state, hosted) = state_with_live_fx(&fx, format);
    let crumbs = CrumbsState::default();
    engine
        .add_hosted_plugin(ENGINE_PLUGIN_ID, Box::new(HostedPluginSlot::new(hosted)))
        .unwrap();
    engine
        .set_effect_latency(ENGINE_PLUGIN_ID, LATENCY_FRAMES)
        .unwrap();
    *state.engine.lock().unwrap() = Some(engine);
    state.timeline_samples.lock().unwrap().insert(
        "pulse".into(),
        TimelineSample {
            left: vec![PULSE[0], 0.0].into(),
            right: vec![PULSE[1], 0.0].into(),
            sample_rate: LIVE_RATE as f32,
        },
    );

    let bus = |id| {
        json!({
            "kind": "create-bus-strip", "busId": id, "name": id,
            "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 },
            "devices": [], "honorMuted": true, "contributesAudio": false
        })
    };
    let to_master = |id| {
        json!({
            "kind": "set-track-output", "trackId": id, "target": { "kind": "track", "trackId": "master" }
        })
    };
    let mut setup = vec![
        strip("wet", json!([fx_device()])),
        strip("dry", json!([])),
        strip("master", json!([])),
        bus("bus"),
        bus("return"),
        json!({ "kind": "set-track-output", "trackId": "wet", "target": { "kind": "bus", "busId": "bus" } }),
        json!({ "kind": "add-send", "trackId": "bus", "busId": "return", "tap": "post-fader", "level": 0.5 }),
        to_master("dry"),
        to_master("bus"),
        to_master("return"),
        json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }),
    ];
    let stages = std::iter::once((None, 1.5, 1.0)).chain(
        [("bus", 15.0, 1.0), ("return", 6.0, 1.0), ("master", 15.0, 10.0)]
            .into_iter()
            .flat_map(|(track, wet_gain, dry_gain)| [
                (Some(json!({
                    "kind": "insert-device", "trackId": track, "index": 0,
                    "device": { "id": "stock-gain", "type": "builtin-gain", "bypassed": false,
                                "parameterValues": { "gain_db": 20 } }
                })), wet_gain, dry_gain),
                (Some(json!({ "kind": "set-device-bypass", "trackId": track, "deviceId": "stock-gain",
                              "bypassed": true })), 1.5, 1.0),
                (Some(json!({ "kind": "remove-device", "trackId": track, "deviceId": "stock-gain" })), 1.5, 1.0),
            ]),
    ).collect::<Vec<_>>();
    for stage in 0..stages.len() {
        let position = (stage * BLOCK + MARKER) as f64 / LIVE_RATE;
        for track in ["wet", "dry"] {
            setup.push(json!({ "kind": "schedule-clip", "playback": {
                "trackId": track, "source": { "sourceId": "pulse" },
                "startTime": position, "sourceOffsetSeconds": 0, "durationSeconds": 2.0 / LIVE_RATE,
                "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
            } }));
        }
    }
    let apply = |commands| {
        let answer = block_on_test(apply_graph_commands(batch(commands), &state, &crumbs)).unwrap();
        assert_eq!(answer["application"], "applied", "{answer}");
    };
    apply(setup);
    for (index, (edit, wet, dry)) in stages.into_iter().enumerate() {
        if let Some(edit) = edit {
            apply(vec![edit]);
        }
        output.service_owner_commands();
        let pcm = output.render_pcm(BLOCK).unwrap();
        for (frame, sample) in pcm.as_chunks::<2>().0.iter().enumerate() {
            let gain = if frame == MARKER + LATENCY_FRAMES {
                dry + wet * LIVE_GAIN as f32
            } else if frame == MARKER + LATENCY_FRAMES + ECHO_FRAMES {
                0.5 * wet * LIVE_GAIN as f32
            } else {
                0.0
            };
            assert_eq!(
                *sample,
                PULSE.map(|value| value * gain),
                "{format:?} stage {index} frame {frame}"
            );
        }
        let position =
            block_on_test(crate::commands::engine_transport::engine_transport_position(&state))
                .unwrap();
        assert!(position.playing, "{format:?} stage {index}");
        assert_eq!(position.playhead_frame, ((index + 1) * BLOCK) as f64);
    }
}

#[test]
fn rolling_bus_edits_preserve_clap_latency_and_tail() {
    assert_rolling_bus_edits_preserve_hosted_latency(Format::Clap);
}

#[test]
fn rolling_bus_edits_preserve_vst3_latency_and_tail() {
    assert_rolling_bus_edits_preserve_hosted_latency(Format::Vst3);
}

fn assert_rolling_hosted_tail_splice(format: Format) {
    const BLOCK: usize = 1_024;
    const STAGES: usize = 12;
    const FRAMES: usize = (STAGES + 1) * BLOCK;
    const WET: [[f32; 2]; 2] = [[0.03125, -0.0625], [-0.125, 0.03125]];
    const DRY: [f32; 2] = [0.015625, 0.0625];

    let edits = ["bus", "return", "master"]
        .into_iter()
        .flat_map(|track| [
            json!({ "kind": "insert-device", "trackId": track, "index": 0,
                "device": { "id": "stock-gain", "type": "builtin-gain", "bypassed": false,
                            "parameterValues": { "gain_db": 20 } } }),
            json!({ "kind": "set-device-bypass", "trackId": track, "deviceId": "stock-gain", "bypassed": true }),
            json!({ "kind": "set-device-bypass", "trackId": track, "deviceId": "stock-gain", "bypassed": false }),
            json!({ "kind": "remove-device", "trackId": track, "deviceId": "stock-gain" }),
        ])
        .collect::<Vec<_>>();

    let render = |with_edits: bool| {
        let fx = InstalledFx::create(&format!("rolling-tail-splice-{format:?}-{with_edits}"));
        let (mut engine, mut output) = daw_engine::capture_lifecycle_fixture(128, false).unwrap();
        let (state, hosted) = state_with_live_fx(&fx, format);
        let crumbs = CrumbsState::default();
        engine
            .add_hosted_plugin(ENGINE_PLUGIN_ID, Box::new(HostedPluginSlot::new(hosted)))
            .unwrap();
        engine
            .set_effect_latency(ENGINE_PLUGIN_ID, LATENCY_FRAMES)
            .unwrap();
        *state.engine.lock().unwrap() = Some(engine);
        for (id, pulse) in [("wet-a", WET[0]), ("wet-b", WET[1]), ("dry-marker", DRY)] {
            state.timeline_samples.lock().unwrap().insert(
                id.into(),
                TimelineSample {
                    left: vec![pulse[0], 0.0].into(),
                    right: vec![pulse[1], 0.0].into(),
                    sample_rate: LIVE_RATE as f32,
                },
            );
        }
        let bus = |id| {
            json!({ "kind": "create-bus-strip", "busId": id, "name": id,
            "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 },
            "devices": [], "honorMuted": true, "contributesAudio": false })
        };
        let to_master = |id| {
            json!({ "kind": "set-track-output", "trackId": id,
            "target": { "kind": "track", "trackId": "master" } })
        };
        let mut setup = vec![
            strip("wet", json!([fx_device()])),
            strip("dry", json!([])),
            strip("master", json!([])),
            bus("bus"),
            bus("return"),
            json!({ "kind": "set-track-output", "trackId": "wet", "target": { "kind": "bus", "busId": "bus" } }),
            json!({ "kind": "add-send", "trackId": "bus", "busId": "return", "tap": "post-fader", "level": 0.5 }),
            to_master("dry"),
            to_master("bus"),
            to_master("return"),
            json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }),
        ];
        // Both wet markers enter before the edit; their delayed outputs straddle it.
        for stage in 0..STAGES {
            let boundary = (stage + 1) * BLOCK;
            for (track, source, at) in [
                ("wet", "wet-a", boundary - 300),
                ("wet", "wet-b", boundary - 32),
                ("dry", "dry-marker", boundary - 12),
            ] {
                setup.push(json!({ "kind": "schedule-clip", "playback": {
                    "trackId": track, "source": { "sourceId": source },
                    "startTime": at as f64 / LIVE_RATE, "sourceOffsetSeconds": 0,
                    "durationSeconds": 2.0 / LIVE_RATE, "playbackRate": 1, "gain": 1,
                    "fade": { "microFadeSeconds": 0 }
                } }));
            }
        }
        let apply = |commands| {
            let answer =
                block_on_test(apply_graph_commands(batch(commands), &state, &crumbs)).unwrap();
            assert_eq!(answer["application"], "applied", "{answer}");
        };
        apply(setup);
        let mut pcm = Vec::with_capacity(2 * FRAMES);
        for block in 0..=STAGES {
            if with_edits && block > 0 {
                apply(vec![edits[block - 1].clone()]);
            }
            output.service_owner_commands();
            pcm.extend_from_slice(output.render_pcm(BLOCK).unwrap());
            let position =
                block_on_test(crate::commands::engine_transport::engine_transport_position(&state))
                    .unwrap();
            assert!(position.playing, "{format:?} block {block}");
            assert_eq!(position.playhead_frame, ((block + 1) * BLOCK) as f64);
        }
        pcm
    };
    let expected = |with_edits: bool| {
        let mut pcm = vec![0.0_f32; 2 * FRAMES];
        for stage in 0..STAGES {
            let boundary = (stage + 1) * BLOCK;
            let active = with_edits && (stage % 4 == 0 || stage % 4 == 2);
            let previous_active = with_edits && (stage % 4 == 1 || stage % 4 == 3);
            let amplified = [15.0, 6.0, 15.0][stage / 4];
            let wet_gain = if active { amplified } else { 1.5 };
            let previous_gain = if previous_active { amplified } else { 1.5 };
            let dry_gain = if active && stage / 4 == 2 { 10.0 } else { 1.0 };
            for (pulse, at) in [(WET[0], boundary - 300), (WET[1], boundary - 32)] {
                let direct = at + LATENCY_FRAMES;
                let direct_gain = if direct < boundary {
                    previous_gain
                } else {
                    wet_gain
                };
                for (frame, gain) in [
                    (direct, direct_gain),
                    (direct + ECHO_FRAMES, wet_gain * 0.5),
                ] {
                    for channel in 0..2 {
                        pcm[2 * frame + channel] += pulse[channel] * LIVE_GAIN as f32 * gain;
                    }
                }
            }
            for channel in 0..2 {
                pcm[2 * (boundary - 12 + LATENCY_FRAMES) + channel] += DRY[channel] * dry_gain;
            }
        }
        pcm
    };
    for with_edits in [false, true] {
        let actual = render(with_edits);
        let expected = expected(with_edits);
        assert_eq!(actual.len(), expected.len());
        let (actual, actual_remainder) = actual.as_chunks::<2>();
        let (expected, expected_remainder) = expected.as_chunks::<2>();
        assert!(actual_remainder.is_empty());
        assert!(expected_remainder.is_empty());
        for (frame, (actual, expected)) in actual.iter().zip(expected).enumerate() {
            for channel in 0..2 {
                assert_eq!(
                    actual[channel], expected[channel],
                    "{format:?} edits={with_edits} frame={frame} channel={channel}"
                );
            }
        }
    }
}

#[test]
fn rolling_hosted_tail_splice_clap() {
    assert_rolling_hosted_tail_splice(Format::Clap);
}

#[test]
fn rolling_hosted_tail_splice_vst3() {
    assert_rolling_hosted_tail_splice(Format::Vst3);
}

/// The notes land on the one device the batch addresses: the same render with
/// no notes prints silence, so the level above is the notes' and not the
/// instrument's idle output.
#[test]
fn a_hosted_instrument_with_no_notes_prints_silence() {
    let fx = InstalledFx::create("instrument-idle");
    let (state, _live) = state_with_live_instrument(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());

    let print = render(
        batch(vec![strip("t1", json!([fx_device()]))]),
        &state,
        &ui,
        &fx.seams(),
        None,
    )
    .expect("the attached instrument renders offline");

    assert_frames_equal(&print, &vec![0.0; FRAMES]);
}

#[test]
fn the_probe_admits_the_attached_instrument_the_render_prints() {
    let fx = InstalledFx::create("instrument-probe");
    let (state, _live) = state_with_live_instrument(&fx, Format::Vst3);

    let probe = block_on_test(crate::commands::graph::map_graph_batch(
        json!([]),
        batch(held_note_commands()),
        EXPORT_RATE,
        None,
        &state,
    ))
    .expect("the probe answers");

    assert_eq!(probe["acceptance"], "accepted", "{probe}");
    assert_eq!(probe["reports"][0]["deviceIds"], json!(["d-fx"]));
}

/// A device on a strip that contributes nothing is omitted whatever it is, so
/// an instrument there builds no offline instance.
#[test]
fn a_hosted_instrument_on_a_silent_strip_builds_no_instance() {
    let fx = InstalledFx::create("instrument-silent");
    let (state, _live) = state_with_live_instrument(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut silent = strip("t1", json!([fx_device()]));
    silent["contributesAudio"] = json!(false);

    let print = render(batch(vec![silent]), &state, &ui, &fx.seams(), None)
        .expect("a silent strip renders");

    assert_frames_equal(&print, &vec![0.0; FRAMES]);
    assert_eq!(ui.tasks_run(), 0, "nothing was constructed");
}

/// Notes in the long part below: past the live store's reserve of events.
const LONG_PART_NOTES: usize = 3_000;
/// Frames between one note's on and the next's, and how long each is held.
/// Ten frames apart puts about fifty events in a 512-frame block, under the
/// block's event buffer, so only the store's size is under test.
const LONG_PART_SPACING: usize = 10;
const LONG_PART_HELD: usize = 4;
const LONG_PART_START: usize = 1_000;

fn long_part_velocity(index: usize) -> u8 {
    (1 + index % 127) as u8
}

fn long_part_on(index: usize) -> usize {
    LONG_PART_START + LONG_PART_SPACING * index
}

/// 3,000 notes is 6,000 events, three times what a live store holds.
fn a_hosted_instrument_prints_a_part_longer_than_the_live_store_holds(format: Format) {
    const {
        assert!(2 * LONG_PART_NOTES > daw_engine::midi::note_store::MIDI_NOTE_STORE_CAPACITY);
    }
    let fx = InstalledFx::create(&format!("instrument-long-{format:?}"));
    let (state, _live) = state_with_live_instrument(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let notes = (0..LONG_PART_NOTES)
        .flat_map(|index| {
            let velocity = long_part_velocity(index);
            [
                note(long_part_on(index), 60, velocity, true),
                note(long_part_on(index) + LONG_PART_HELD, 60, velocity, false),
            ]
        })
        .collect();
    let frames = long_part_on(LONG_PART_NOTES) + 2_048;
    let commands = vec![strip("t1", json!([fx_device()])), schedule_notes(notes)];

    let print = render_frames(
        batch(commands),
        frames as u32,
        &state,
        &ui,
        &fx.seams(),
        None,
    )
    .expect("a part longer than the live store holds prints whole");

    let level = |index: usize| instrument_level(format, long_part_velocity(index));
    for index in [0, LONG_PART_NOTES / 2, LONG_PART_NOTES - 1] {
        let on = long_part_on(index);
        assert_eq!(print[on - 1], 0.0, "silent before note {index}");
        assert_eq!(
            print[on..on + LONG_PART_HELD],
            [level(index); LONG_PART_HELD],
            "note {index} held"
        );
        assert_eq!(print[on + LONG_PART_HELD], 0.0, "silent after note {index}");
    }
    let sounding = print.iter().filter(|sample| **sample != 0.0).count();
    assert_eq!(sounding, LONG_PART_NOTES * LONG_PART_HELD);
}

#[test]
fn a_clap_instrument_prints_a_part_longer_than_the_live_store_holds() {
    a_hosted_instrument_prints_a_part_longer_than_the_live_store_holds(Format::Clap);
}

#[test]
fn a_vst3_instrument_prints_a_part_longer_than_the_live_store_holds() {
    a_hosted_instrument_prints_a_part_longer_than_the_live_store_holds(Format::Vst3);
}

/// Two batches at one device that together pass the offline ceiling are
/// refused by name before an instance is built: each fits the per-batch
/// ceiling, so only the per-device total can refuse them.
#[test]
fn notes_past_the_offline_ceiling_across_batches_refuse_the_render_by_name() {
    const CEILING: usize = super::OFFLINE_NOTE_EVENT_CEILING;
    let fx = InstalledFx::create("instrument-ceiling");
    let (state, _live) = state_with_live_instrument(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let half = (0..CEILING / 2 + 1)
        .map(|index| note(index, 60, 100, true))
        .collect::<Vec<_>>();
    let commands = vec![
        strip("t1", json!([fx_device()])),
        schedule_notes(half.clone()),
        schedule_notes(half),
    ];

    let refusal = render(batch(commands), &state, &ui, &fx.seams(), None)
        .expect_err("a store past the offline ceiling is refused");

    assert!(
        refusal.contains(&format!("past the store's ceiling of {CEILING}")),
        "{refusal}"
    );
    assert_eq!(ui.tasks_run(), 0, "nothing was constructed");
}

// ── (e) Cancellation ────────────────────────────────────────────────────

fn a_cancel_mid_render_stops_the_render_of(format: Format) {
    let fx = InstalledFx::create(&format!("cancel-{format:?}"));
    let (state, _live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));
    let long_render = |state: &AppState| {
        block_on_test(render_graph_offline_with(
            batch(impulse_track(json!([fx_device()]))),
            OfflineRenderRequest {
                frames: LONG_RENDER_FRAMES,
                sample_rate: EXPORT_RATE,
                head: OfflineRenderHead::EngineFrameZero,
            },
            Some("render-1".to_string()),
            Arc::clone(&ui) as Arc<dyn UiThread>,
            state,
            &seams,
        ))
        .map_err(|refusal| refusal.to_string())
    };

    let outcome = thread::scope(|scope| {
        let rendering = scope.spawn(|| long_render(&state));
        // The observable: the render is registered and has rendered a block.
        loop {
            let started = state
                .offline_renders
                .lock()
                .expect("renders")
                .in_flight("render-1")
                .is_some_and(|control| control.rendered_frames() > 0);
            if started {
                break;
            }
            assert!(
                !rendering.is_finished(),
                "the render ended before it was cancelled"
            );
            thread::yield_now();
        }
        cancel_graph_offline("render-1".to_string(), &state).expect("the cancel lands");
        rendering.join().expect("the render thread returns")
    });

    let refusal = outcome.expect_err("a cancelled render returns no print");
    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(
        ui.tasks_run(),
        2,
        "the construction and the release ran on the UI thread"
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
    assert!(
        state
            .offline_renders
            .lock()
            .expect("renders")
            .in_flight("render-1")
            .is_none(),
        "a finished render leaves the registry"
    );
}

const SECOND_INSTANCE: &str = "fx-live-second";

/// A second engine-attached instance of the processing class, under its own
/// instance and engine plugin ids, and the device that names it.
fn attach_second_live_fx(fx: &InstalledFx, state: &AppState) -> Value {
    let format = Format::Clap;
    let descriptor = processing_class(format);
    state.engine_plugins.lock().expect("engine plugins").insert(
        SECOND_INSTANCE.to_string(),
        EnginePluginInstanceData {
            engine_plugin_id: ENGINE_PLUGIN_ID + 7,
            runtime: Arc::new(SharedHostedPlugin::new(live_runtime(
                fx,
                format,
                &descriptor,
            ))),
            name: "Sourdaw Harness Fx".to_string(),
            parameters: Vec::new(),
            has_gui: false,
            chain_kind: DeviceKind::Effect,
            parameter_events: None,
            load_resolution: fx.load_resolution(format, &descriptor),
        },
    );
    json!({ "id": "d-fx-second", "name": "Harness Fx", "type": "plugin", "bypassed": false,
            "parameterValues": {}, "externalPluginId": "com.sourdaw.harness-fx",
            "externalInstanceId": SECOND_INSTANCE })
}

/// A cancel that lands after the mapping, before any instance is constructed,
/// stops the build there: nothing is constructed for a render nobody wants.
#[test]
fn a_cancel_after_the_mapping_constructs_no_instance() {
    let fx = InstalledFx::create("cancel-before-construct");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    seams.after_mapping = Some(Box::new(|state: &AppState| {
        cancel_graph_offline("render-mapped".to_string(), state).expect("the cancel lands");
    }));

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        Some("render-mapped"),
    )
    .expect_err("the render was cancelled before it built anything");

    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert_eq!(ui.tasks_run(), 0, "no instance was constructed");
}

/// A cancel that lands while the build is under way stops it before the next
/// restore and the next construction: the instance already built is released
/// on the UI thread and no further one is constructed.
#[test]
fn a_cancel_while_building_constructs_no_further_instance() {
    let fx = InstalledFx::create("cancel-while-building");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let second_fx_device = attach_second_live_fx(&fx, &state);
    let ui = Arc::new(RecordingUiThread::start());
    let (restoring, restore_reached) = mpsc::channel::<()>();
    let (release_restore, restore_released) = mpsc::channel::<()>();
    let first_restore = Mutex::new(Some((restoring, restore_released)));
    let mut seams = fx.seams();
    seams.before_restore = Some(Box::new(move || {
        let Some((restoring, restore_released)) = first_restore.lock().expect("first").take()
        else {
            return;
        };
        restoring.send(()).expect("the test is watching the build");
        restore_released
            .recv_timeout(Duration::from_secs(10))
            .expect("the test releases the restore");
    }));

    let outcome = thread::scope(|scope| {
        let building = scope.spawn(|| {
            render(
                batch(impulse_track(json!([fx_device(), second_fx_device]))),
                &state,
                &ui,
                &seams,
                Some("render-building"),
            )
        });
        restore_reached
            .recv_timeout(Duration::from_secs(10))
            .expect("the build constructs its first instance");
        cancel_graph_offline("render-building".to_string(), &state).expect("the cancel lands");
        release_restore.send(()).expect("the build is waiting");
        building.join().expect("the build thread returns")
    });

    let refusal = outcome.expect_err("a render cancelled while building returns no print");
    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert_eq!(
        ui.tasks_run(),
        2,
        "the first instance's construction and release ran; nothing further was built"
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
}

/// A cancel that lands while the build waits its turn on the runtime gate,
/// behind an exclusive holder, is read once the gate is taken: nothing is
/// constructed for it. The seam runs after the check ahead of the wait, so
/// only a read behind the gate can see this cancel.
#[test]
fn a_cancel_while_the_build_waits_on_the_runtime_gate_constructs_no_instance() {
    let fx = InstalledFx::create("cancel-at-gate");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let gate_hold = crate::commands::plugins::hold_plugin_runtime_gate_exclusively();
    let (waiting, wait_reached) = mpsc::channel::<()>();
    let waiting = Mutex::new(waiting);
    let mut seams = fx.seams();
    seams.before_runtime_gate = Some(Box::new(move || {
        waiting
            .lock()
            .expect("waiting")
            .send(())
            .expect("the test is watching the gate");
    }));

    let outcome = thread::scope(|scope| {
        let building = scope.spawn(|| {
            render(
                batch(impulse_track(json!([fx_device()]))),
                &state,
                &ui,
                &seams,
                Some("render-gated"),
            )
        });
        wait_reached
            .recv_timeout(Duration::from_secs(10))
            .expect("the build reaches the runtime gate");
        cancel_graph_offline("render-gated".to_string(), &state).expect("the cancel lands");
        drop(gate_hold);
        building.join().expect("the build thread returns")
    });

    let refusal = outcome.expect_err("a render cancelled at the gate returns no print");
    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert_eq!(ui.tasks_run(), 0, "no instance was constructed");
}

/// A UI thread whose queue the test pumps itself, as the shell's loop does:
/// a task posted from a worker waits there, unrun, until the test drains it.
struct PumpedUiThread {
    posted: crate::host::ui_thread::PostedUiThread,
    announce_post: Mutex<mpsc::Sender<()>>,
}

impl UiThread for PumpedUiThread {
    fn is_ui_thread(&self) -> bool {
        false
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<UiThreadTask>,
    ) -> Result<(), crate::host::ui_thread::UiThreadError> {
        self.posted.post_and_wait(task, || {
            self.announce_post
                .lock()
                .expect("announce")
                .send(())
                .expect("the test is watching the queue");
            Ok(())
        })
    }
}

/// Constructions the counting seam was asked for. A process static, because
/// the construct seam is a plain function; only one test reads it.
static COUNTED_CONSTRUCTIONS: AtomicUsize = AtomicUsize::new(0);

fn count_then_construct(
    backend: crate::commands::plugins::HostBackend,
    path: &str,
    descriptor_id: &str,
    sample_rate: f64,
    mode: ProcessMode,
) -> Result<HostedRuntime, daw_plugin_host::PluginError> {
    COUNTED_CONSTRUCTIONS.fetch_add(1, Ordering::SeqCst);
    create_hosted_runtime(backend, path, descriptor_id, sample_rate, mode)
}

/// A construction posted to the UI thread before quit cancels the render, and
/// run only after, opens no plugin: the hop reads the cancel itself, because
/// the hop's deadline bounds only the wait for the UI thread to start it.
#[test]
fn a_construction_posted_before_quit_and_run_after_it_opens_no_plugin() {
    let fx = InstalledFx::create("cancel-posted-construction");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let (announce_post, post_announced) = mpsc::channel();
    let ui = Arc::new(PumpedUiThread {
        posted: crate::host::ui_thread::PostedUiThread::new(Duration::from_secs(10)),
        announce_post: Mutex::new(announce_post),
    });
    COUNTED_CONSTRUCTIONS.store(0, Ordering::SeqCst);
    let mut seams = fx.seams();
    seams.construct = count_then_construct;

    let outcome = thread::scope(|scope| {
        let building = scope.spawn(|| {
            render(
                batch(impulse_track(json!([fx_device()]))),
                &state,
                &ui,
                &seams,
                Some("render-posted"),
            )
        });
        post_announced
            .recv_timeout(Duration::from_secs(10))
            .expect("the build posts its construction");
        cancel_every_offline_render(&state);
        ui.posted.drain();
        building.join().expect("the build thread returns")
    });

    let refusal = outcome.expect_err("a render cancelled at quit returns no print");
    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert_eq!(
        COUNTED_CONSTRUCTIONS.load(Ordering::SeqCst),
        0,
        "the plugin was not opened"
    );
}

/// A cancel that lands between the last live state read and the first
/// construction stops the build before it waits on the runtime gate: with the
/// gate held, only the read ahead of the wait can end the render.
#[test]
fn a_cancel_between_the_capture_and_the_first_construction_runs_no_ui_task() {
    let fx = InstalledFx::create("cancel-before-first-construction");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    seams.capture_state = capture_then_cancel_the_render;
    let gate_hold = crate::commands::plugins::hold_plugin_runtime_gate_exclusively();
    let (finished, outcome) = mpsc::channel();

    thread::scope(|scope| {
        scope.spawn(|| {
            let _ = finished.send(render(
                batch(impulse_track(json!([fx_device()]))),
                &state,
                &ui,
                &seams,
                Some(CAPTURE_CANCELLED_RENDER),
            ));
        });
        let answered = outcome.recv_timeout(Duration::from_secs(5));
        drop(gate_hold);
        let refusal = answered
            .expect("the render ended while the runtime gate was still held")
            .expect_err("a render cancelled before its first construction returns no print");
        assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    });

    assert_eq!(ui.tasks_run(), 0, "no UI-thread task ran");
}

thread_local! {
    /// Whether this thread's live-state capture reports its gate wait's cancel
    /// reads; set by [`watch_gate_wait_then_read_live_state`].
    static GATE_WAIT_WATCHED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Set once a watched capture's gate wait has read the cancel and found none.
static GATE_WAIT_READ_NO_CANCEL: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Called by [`read_live_state`]'s gate-wait closure with each cancel read.
/// The gate wait calls that closure only after a failed take of the held gate,
/// so a read that found no cancel proves the capture is waiting on the gate and
/// that only a later read can see a cancel sent after it.
pub(super) fn note_gate_wait_cancel_read(cancelled: bool) {
    if GATE_WAIT_WATCHED.get() && !cancelled {
        GATE_WAIT_READ_NO_CANCEL.store(true, Ordering::SeqCst);
    }
}

fn watch_gate_wait_then_read_live_state(
    runtime: &SharedHostedPlugin,
    state: &AppState,
    render_control: &OfflineRenderControl,
) -> Result<Vec<u8>, PluginCommandError> {
    GATE_WAIT_WATCHED.set(true);
    let read = read_live_state(runtime, state, render_control);
    GATE_WAIT_WATCHED.set(false);
    read
}

/// A capture waiting on the live instance's held control gate ends once the
/// render is cancelled, while the gate is still held.
///
/// The cancel is sent only once the gate wait has read it and found none, so
/// only a later read in that wait can end it. The hold then lets go on its own
/// `HELD_AFTER_CANCEL` after the cancel, inside the instance's gate deadline,
/// so a wait the cancel did not end takes the gate and the render returns only
/// after the gate is free. The observable is that ordering: the render has
/// returned and the gate is still held. A correct run still fails if the render
/// takes longer than `REACHES_GATE_WITHIN` to start waiting on the gate, or
/// longer than `HELD_AFTER_CANCEL` from the cancel to the gate probe.
#[test]
fn a_cancel_cuts_short_a_live_state_capture_waiting_on_a_held_control_gate() {
    const REACHES_GATE_WITHIN: Duration = Duration::from_secs(20);
    const HELD_AFTER_CANCEL: Duration = Duration::from_secs(20);
    const GATE_DEADLINE: Duration = Duration::from_secs(60);
    const _: () = assert!(
        REACHES_GATE_WITHIN.as_secs() + HELD_AFTER_CANCEL.as_secs() < GATE_DEADLINE.as_secs()
    );
    let fx = InstalledFx::create("cancel-held-gate");
    let state = AppState::default();
    let descriptor = processing_class(Format::Clap);
    let live = Arc::new(
        SharedHostedPlugin::new(live_runtime(&fx, Format::Clap, &descriptor))
            .with_control_gate_deadline(GATE_DEADLINE),
    );
    record_engine_instance(
        &state,
        Arc::clone(&live),
        fx.load_resolution(Format::Clap, &descriptor),
        DeviceKind::Effect,
        ENGINE_PLUGIN_ID,
    );
    register_material(&state);
    let ui = Arc::new(RecordingUiThread::start());
    GATE_WAIT_READ_NO_CANCEL.store(false, Ordering::SeqCst);
    let mut seams = fx.seams();
    seams.capture_state = watch_gate_wait_then_read_live_state;
    let (holding, hold_reached) = mpsc::channel::<()>();
    let (cancel_sent, cancel_reached) = mpsc::channel::<()>();
    let (release, released) = mpsc::channel::<()>();

    let (outcome, gate_after_render) = thread::scope(|scope| {
        let held = &live;
        scope.spawn(move || {
            let _ = held.with_control(OFFLINE_CONTROL_TIMEOUT, |_| {
                holding.send(()).expect("the test is watching the hold");
                if cancel_reached.recv_timeout(REACHES_GATE_WITHIN).is_ok() {
                    let _ = released.recv_timeout(HELD_AFTER_CANCEL);
                }
                Ok::<_, std::convert::Infallible>(())
            });
        });
        hold_reached
            .recv_timeout(Duration::from_secs(10))
            .expect("the live control gate is held");
        let rendering = scope.spawn(|| {
            render(
                batch(impulse_track(json!([fx_device()]))),
                &state,
                &ui,
                &seams,
                Some("render-held-gate"),
            )
        });
        while !GATE_WAIT_READ_NO_CANCEL.load(Ordering::SeqCst) {
            assert!(
                !rendering.is_finished(),
                "the render ended before its capture waited on the held gate"
            );
            thread::yield_now();
        }
        cancel_graph_offline("render-held-gate".to_string(), &state).expect("the cancel lands");
        let _ = cancel_sent.send(());
        let outcome = rendering.join().expect("the render thread returns");
        let gate_after_render = live.try_with_control(Duration::from_millis(10), |_| {
            Ok::<_, std::convert::Infallible>(())
        });
        let _ = release.send(());
        (outcome, gate_after_render)
    });

    let refusal = outcome.expect_err("a render cancelled while capturing returns no print");
    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert!(
        matches!(
            gate_after_render,
            Err(crate::host::native_bridge::PluginControlError::Refused(
                PluginControlRefusal::GateBusy { .. }
            ))
        ),
        "the render returned while the hold still had the gate: {gate_after_render:?}"
    );
    assert_eq!(ui.tasks_run(), 0, "no instance was constructed");
}

/// Hold `runtime`'s control gate on a thread of its own until `release` is
/// sent or `at_most` passes; returns once the gate is held.
fn hold_control_gate<'scope>(
    scope: &'scope thread::Scope<'scope, '_>,
    runtime: &'scope SharedHostedPlugin,
    at_most: Duration,
) -> mpsc::Sender<()> {
    let (holding, hold_reached) = mpsc::channel::<()>();
    let (release, released) = mpsc::channel::<()>();
    scope.spawn(move || {
        let _ = runtime.with_control(OFFLINE_CONTROL_TIMEOUT, |_| {
            holding.send(()).expect("the test is watching the hold");
            let _ = released.recv_timeout(at_most);
            Ok::<_, std::convert::Infallible>(())
        });
    });
    hold_reached
        .recv_timeout(Duration::from_secs(10))
        .expect("the live control gate is held");
    release
}

/// A capture nobody cancelled waits the live instance's own gate deadline, as
/// a state save does, so an export started behind a gate held for longer than
/// the offline control timeout still prints.
#[test]
fn an_uncancelled_capture_waits_out_a_gate_held_past_the_offline_control_timeout() {
    let fx = InstalledFx::create("held-gate-print");
    let (state, live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();

    let printed = thread::scope(|scope| {
        let release = hold_control_gate(scope, &live, Duration::from_secs(3));
        let printed = render(
            batch(impulse_track(json!([fx_device()]))),
            &state,
            &ui,
            &seams,
            Some("render-held-print"),
        );
        let _ = release.send(());
        printed
    });

    printed.expect("the render waited out the hold and printed");
}

/// A capture that outwaits the live instance's own gate deadline gives the
/// state save's verdict: the render is refused as unresponsive and the live
/// instance is marked, which a try-lock capture would never do.
#[test]
fn a_capture_behind_a_gate_held_past_its_deadline_marks_the_live_instance_unresponsive() {
    let fx = InstalledFx::create("held-gate-verdict");
    let (state, _first) = state_with_live_fx(&fx, Format::Clap);
    let descriptor = processing_class(Format::Clap);
    let live = Arc::new(
        SharedHostedPlugin::new(live_runtime(&fx, Format::Clap, &descriptor))
            .with_control_gate_deadline(Duration::from_millis(150)),
    );
    record_engine_instance(
        &state,
        Arc::clone(&live),
        fx.load_resolution(Format::Clap, &descriptor),
        DeviceKind::Effect,
        ENGINE_PLUGIN_ID,
    );
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();

    thread::scope(|scope| {
        let release = hold_control_gate(scope, &live, Duration::from_secs(10));
        let refusal = render(
            batch(impulse_track(json!([fx_device()]))),
            &state,
            &ui,
            &seams,
            Some("render-held-verdict"),
        )
        .expect_err("a gate held past its deadline refuses the render");
        let later = live.try_with_control(Duration::from_millis(10), |_| {
            Ok::<_, std::convert::Infallible>(())
        });
        let _ = release.send(());

        assert!(refusal.contains("plugin-unresponsive:"), "{refusal}");
        assert!(
            matches!(
                later,
                Err(crate::host::native_bridge::PluginControlError::Refused(
                    PluginControlRefusal::Unresponsive { .. }
                ))
            ),
            "the live instance is marked unresponsive"
        );
    });
}

const UNACTIVATED_RENDER: &str = "render-unactivated";

/// The state the construct seam below cancels the render through. A process
/// static, because the construct seam is a plain function.
static CANCELLING_CONSTRUCTION: Mutex<Option<Arc<AppState>>> = Mutex::new(None);

/// Cancel the render, then hand back a runtime whose activation failed.
fn cancel_then_construct_an_unactivated_runtime(
    _backend: crate::commands::plugins::HostBackend,
    _path: &str,
    _descriptor_id: &str,
    _sample_rate: f64,
    _mode: ProcessMode,
) -> Result<HostedRuntime, daw_plugin_host::PluginError> {
    let state = CANCELLING_CONSTRUCTION
        .lock()
        .expect("state")
        .take()
        .expect("the test names the state to cancel through");
    cancel_graph_offline(UNACTIVATED_RENDER.to_string(), &state).expect("the cancel lands");
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("unactivated", Vec::new(), false);
    wrapper.deactivate_engine_owned_command_fixture();
    Ok(wrapper.into())
}

/// A construction that finishes after the cancel, with a runtime that would
/// refuse the render as a failed activation, ends the render as cancelled:
/// a cancel is never reported as a plugin's failure.
#[test]
fn a_cancel_during_construction_wins_over_the_activation_refusal() {
    let fx = InstalledFx::create("cancel-then-unactivated");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let state = Arc::new(state);
    *CANCELLING_CONSTRUCTION.lock().expect("state") = Some(Arc::clone(&state));
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    seams.construct = cancel_then_construct_an_unactivated_runtime;

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        Some(UNACTIVATED_RENDER),
    )
    .expect_err("a render cancelled during its construction returns no print");

    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
}

const CAPTURE_CANCELLED_RENDER: &str = "render-capturing";

/// Live state reads by [`capture_then_cancel_the_render`]. A process static,
/// because the capture seam is a plain function; only one test reads it.
static CANCELLING_CAPTURES: AtomicUsize = AtomicUsize::new(0);

/// Read the live state, then cancel the render reading it.
fn capture_then_cancel_the_render(
    runtime: &SharedHostedPlugin,
    state: &AppState,
    render_control: &OfflineRenderControl,
) -> Result<Vec<u8>, PluginCommandError> {
    CANCELLING_CAPTURES.fetch_add(1, Ordering::SeqCst);
    let chunk = read_live_state(runtime, state, render_control)?;
    cancel_graph_offline(CAPTURE_CANCELLED_RENDER.to_string(), state).expect("the cancel lands");
    Ok(chunk)
}

/// A cancel that lands while the live states are read stops the reads there:
/// no further live state is read, every live runtime the render took is given
/// back, and nothing is constructed.
#[test]
fn a_cancel_during_the_live_state_capture_reads_no_further_state_and_returns_every_runtime() {
    let fx = InstalledFx::create("cancel-while-capturing");
    let (state, live) = state_with_live_fx(&fx, Format::Clap);
    let second_fx_device = attach_second_live_fx(&fx, &state);
    let ui = Arc::new(RecordingUiThread::start());
    CANCELLING_CAPTURES.store(0, Ordering::SeqCst);
    let mut seams = fx.seams();
    seams.capture_state = capture_then_cancel_the_render;

    let refusal = render(
        batch(impulse_track(json!([fx_device(), second_fx_device]))),
        &state,
        &ui,
        &seams,
        Some(CAPTURE_CANCELLED_RENDER),
    )
    .expect_err("a render cancelled while capturing returns no print");

    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert_eq!(
        CANCELLING_CAPTURES.load(Ordering::SeqCst),
        1,
        "the second instance's live state was not read"
    );
    assert_eq!(ui.tasks_run(), 0, "no instance was constructed");
    let engine_plugins = state.engine_plugins.lock().expect("engine plugins");
    assert_eq!(
        Arc::strong_count(&engine_plugins[INSTANCE].runtime),
        2,
        "the first runtime is held by its record and this test alone"
    );
    assert!(Arc::ptr_eq(&engine_plugins[INSTANCE].runtime, &live));
    assert_eq!(
        Arc::strong_count(&engine_plugins[SECOND_INSTANCE].runtime),
        1,
        "the second runtime is held by its record alone"
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
}

/// A cancel that lands once the final instance is constructed, before its
/// state is restored, refuses the build there: the restore does not run, so
/// the build never reaches the look every restored instance gets.
#[test]
fn a_cancel_before_the_final_instances_restore_refuses_the_build_without_restoring_it() {
    let fx = InstalledFx::create("cancel-before-final-restore");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let (restoring, restore_reached) = mpsc::channel::<()>();
    let (release_restore, restore_released) = mpsc::channel::<()>();
    let restore_handshake = Mutex::new((restoring, restore_released));
    let restored_builds = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&restored_builds);
    let mut seams = fx.seams();
    seams.before_restore = Some(Box::new(move || {
        let (restoring, restore_released) = &*restore_handshake.lock().expect("handshake");
        restoring.send(()).expect("the test is watching the build");
        restore_released
            .recv_timeout(Duration::from_secs(10))
            .expect("the test releases the restore");
    }));
    seams.after_build = Some(Box::new(move |_: &[Arc<SharedHostedPlugin>]| {
        counted.fetch_add(1, Ordering::SeqCst);
    }));

    let outcome = thread::scope(|scope| {
        let building = scope.spawn(|| {
            render(
                batch(impulse_track(json!([fx_device()]))),
                &state,
                &ui,
                &seams,
                Some("render-final-restore"),
            )
        });
        restore_reached
            .recv_timeout(Duration::from_secs(10))
            .expect("the build constructs its only instance");
        cancel_graph_offline("render-final-restore".to_string(), &state).expect("the cancel lands");
        release_restore.send(()).expect("the build is waiting");
        building.join().expect("the build thread returns")
    });

    let refusal =
        outcome.expect_err("a render cancelled before its final restore returns no print");
    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert_eq!(
        restored_builds.load(Ordering::SeqCst),
        0,
        "the build stopped before restoring its final instance"
    );
    assert_eq!(
        ui.tasks_run(),
        2,
        "the instance's construction and release ran"
    );
}

#[test]
fn a_cancel_that_arrives_before_its_render_still_cancels_it_and_builds_nothing() {
    let fx = InstalledFx::create("cancel-early");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());

    cancel_graph_offline("render-early".to_string(), &state).expect("an early cancel is kept");
    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &fx.seams(),
        Some("render-early"),
    )
    .expect_err("the render was cancelled before it began");

    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert_eq!(
        ui.tasks_run(),
        0,
        "no instance is built for a cancelled render"
    );
    assert_eq!(
        state
            .offline_renders
            .lock()
            .expect("renders")
            .pending_cancel_count(),
        0
    );
}

#[test]
fn the_pending_cancel_record_is_bounded_and_forgets_the_oldest() {
    let mut renders = OfflineRenders::default();
    for index in 0..=PENDING_CANCEL_LIMIT {
        renders.cancel(&format!("never-started-{index}"));
    }
    assert_eq!(renders.pending_cancel_count(), PENDING_CANCEL_LIMIT);

    let oldest = renders.begin("never-started-0").expect("the id is free");
    let newest = renders
        .begin(&format!("never-started-{PENDING_CANCEL_LIMIT}"))
        .expect("the id is free");
    assert!(!oldest.is_cancelled(), "the oldest cancel was forgotten");
    assert!(newest.is_cancelled(), "a remembered cancel still lands");
    renders.cancel("never-started-0");
    assert!(
        oldest.is_cancelled(),
        "an in-flight render is cancelled directly"
    );
    assert!(
        renders.begin("never-started-0").is_err(),
        "an id in flight is refused"
    );
}

#[test]
fn a_cancel_after_its_render_finished_does_not_cancel_the_next_render_under_its_id() {
    let fx = InstalledFx::create("cancel-late");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    let print = || {
        render(
            batch(impulse_track(json!([fx_device()]))),
            &state,
            &ui,
            &seams,
            Some("r"),
        )
    };

    print().expect("the first render under the id prints");
    cancel_graph_offline("r".to_string(), &state).expect("a late cancel is answered");
    assert_eq!(
        state
            .offline_renders
            .lock()
            .expect("renders")
            .pending_cancel_count(),
        0,
        "a cancel for a finished render is dropped, not queued"
    );
    print().expect("the id's next render is not cancelled by the late cancel");
}

#[test]
fn a_cancel_for_a_finished_id_still_cancels_once_a_render_begins_under_it_again() {
    let mut renders = OfflineRenders::default();
    renders.begin("r").expect("the id is free");
    renders.finish("r");
    let again = renders.begin("r").expect("a finished id is free");
    renders.finish("r");

    renders.cancel("r");
    assert_eq!(renders.pending_cancel_count(), 0, "the id just finished");
    let rebegun = renders.begin("r").expect("a finished id is free");
    renders.cancel("r");
    assert!(
        rebegun.is_cancelled(),
        "a render under a reused id is cancellable"
    );
    assert!(!again.is_cancelled());
    renders.finish("r");

    for index in 0..=FINISHED_RENDER_LIMIT {
        renders
            .begin(&format!("finished-{index}"))
            .expect("the id is free");
        renders.finish(&format!("finished-{index}"));
    }
    renders.cancel("finished-0");
    assert_eq!(
        renders.pending_cancel_count(),
        1,
        "the finished record is bounded: the oldest id is forgotten, and its cancel is kept"
    );
}

#[test]
fn a_render_id_is_bounded_on_the_render_and_the_cancel_alike() {
    let fx = InstalledFx::create("render-id-bound");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    let at_the_limit = "r".repeat(RENDER_ID_MAX_BYTES);
    let one_over = "r".repeat(RENDER_ID_MAX_BYTES + 1);
    let built_in_only = || batch(impulse_track(json!([])));

    render(built_in_only(), &state, &ui, &seams, Some(&at_the_limit))
        .expect("an id at the limit renders");
    cancel_graph_offline(at_the_limit, &state).expect("an id at the limit is cancellable");

    for (id, reason) in [
        (
            one_over.as_str(),
            "must be at most 128 bytes; this one is 129",
        ),
        ("", "must not be empty"),
    ] {
        let refusal = render(built_in_only(), &state, &ui, &seams, Some(id))
            .expect_err("the render refuses the id");
        assert!(
            refusal.starts_with(OFFLINE_RENDER_ID_INVALID) && refusal.contains(reason),
            "{refusal}"
        );
        let refusal =
            cancel_graph_offline(id.to_string(), &state).expect_err("the cancel refuses the id");
        assert!(
            refusal.starts_with(OFFLINE_RENDER_ID_INVALID) && refusal.contains(reason),
            "{refusal}"
        );
    }
    assert_eq!(
        state
            .offline_renders
            .lock()
            .expect("renders")
            .pending_cancel_count(),
        0,
        "a refused cancel is not queued"
    );
}

/// A rate outside the range is refused before the live state is read or an
/// instance is built; a built-in-only render is held to the same range.
#[test]
fn the_export_sample_rate_is_bounded_before_anything_is_built() {
    let fx = InstalledFx::create("rate-bound");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    seams.capture_state = |_, _, _| {
        Err(PluginCommandError::Control(
            PluginControlRefusal::TimedOut {
                plugin: "a refused rate reads no live state".to_string(),
            },
        ))
    };
    let render_at = |devices: Value, sample_rate: f64| {
        block_on_test(render_graph_offline_with(
            batch(impulse_track(devices)),
            OfflineRenderRequest {
                frames: 1_024,
                sample_rate,
                head: OfflineRenderHead::EngineFrameZero,
            },
            None,
            Arc::clone(&ui) as Arc<dyn UiThread>,
            &state,
            &seams,
        ))
        .map_err(|refusal| refusal.to_string())
    };

    for sample_rate in [7_999.0, 384_001.0, f64::NAN, f64::INFINITY] {
        for devices in [json!([fx_device()]), json!([])] {
            let refusal = render_at(devices, sample_rate).expect_err("the rate is refused");
            assert!(
                refusal
                    .contains("outside the offline render's supported range of 8000 to 384000 Hz"),
                "{refusal}"
            );
        }
    }
    assert_eq!(ui.tasks_run(), 0, "a refused rate builds nothing");

    for sample_rate in [8_000.0, 384_000.0] {
        render_at(json!([]), sample_rate).expect("a built-in-only render at the bound renders");
    }
}

/// The runtime gate covers an instance's vet and construction, not the rest
/// of the build: an unload of every plugin issued while an instance waits to
/// have its state restored completes before the export finishes building.
#[test]
fn an_unload_of_every_plugin_does_not_wait_out_an_exports_build() {
    let _hint_guard = crate::host::hint_test_support::guard();
    let _serial = crate::commands::plugins::serialize_against_exclusive_gate_holds();
    let fx = InstalledFx::create("gate-scope");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let (restoring, restore_reached) = mpsc::channel::<()>();
    let (release_restore, restore_released) = mpsc::channel::<()>();
    let restore_released = Mutex::new(restore_released);
    let mut seams = fx.seams();
    seams.before_restore = Some(Box::new(move || {
        let _ = restoring.send(());
        let _ = restore_released
            .lock()
            .expect("release")
            .recv_timeout(Duration::from_secs(30));
    }));

    let unloaded_while_building = thread::scope(|scope| {
        let building = scope.spawn(|| {
            render(
                batch(impulse_track(json!([fx_device()]))),
                &state,
                &ui,
                &seams,
                None,
            )
        });
        restore_reached
            .recv_timeout(Duration::from_secs(10))
            .expect("the build constructs its instance");
        let (unloaded, unload_done) = mpsc::channel();
        let state = &state;
        scope.spawn(move || {
            let reply = block_on_test(crate::commands::plugins::unload_plugin(
                None,
                &crate::host::plugin_window::NoWindowHost,
                state,
            ));
            let _ = unloaded.send(reply.map(|_| ()));
        });
        let outcome = unload_done.recv_timeout(Duration::from_secs(5));
        let still_building = !building.is_finished();
        let _ = release_restore.send(());
        let _ = building.join().expect("the build thread returns");
        (outcome, still_building)
    });

    let (outcome, still_building) = unloaded_while_building;
    // Unload-all takes the runtime gate exclusively before it reads which
    // instances exist, so its answering at all means the gate was free.
    outcome
        .expect("the unload completes while the export is still building")
        .expect("the unload answers");
    assert!(still_building, "the export had not finished building");
}

/// The live state read refuses while parameter writes wait for the live
/// engine, rather than draining them, so the render refuses by that reason and
/// builds nothing.
#[test]
fn a_live_instance_with_parameter_writes_pending_refuses_the_render_by_that_reason() {
    let fx = InstalledFx::create("pending-writes");
    let (state, live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    live.enqueue_parameter(GAIN_PARAM_ID, 0.7)
        .expect("the write is queued for the live engine");
    assert!(live.has_pending_parameter_writes());

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &fx.seams(),
        None,
    )
    .expect_err("a print past unprocessed parameter writes is refused");

    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("the plugin has parameter writes pending"),
        "{refusal}"
    );
    assert_eq!(ui.tasks_run(), 0, "nothing is built");
    assert!(
        live.has_pending_parameter_writes(),
        "the render leaves the live writes for the live engine"
    );
}

// ── (e2) Admission ──────────────────────────────────────────────────────

/// The seams of a render that holds its slot until `release` sends, after
/// announcing on `admitted` that it holds one.
fn holding_its_slot(
    fx: &InstalledFx,
    admitted: mpsc::Sender<()>,
    release: Arc<Mutex<mpsc::Receiver<()>>>,
) -> OfflinePluginSeams {
    let mut seams = fx.seams();
    let admitted = Mutex::new(admitted);
    seams.after_admission = Some(Box::new(move || {
        admitted
            .lock()
            .expect("admitted")
            .send(())
            .expect("the test is watching admission");
        release
            .lock()
            .expect("release")
            .recv_timeout(Duration::from_secs(10))
            .expect("the test releases the slot");
    }));
    seams
}

/// Renders in flight are bounded, the ones nobody can cancel included: past
/// the limit a render is refused by name before it maps or builds anything,
/// and a slot given back admits the next one.
#[test]
fn a_render_past_the_in_flight_limit_is_refused_by_name_until_a_slot_is_released() {
    let fx = InstalledFx::create("admission-limit");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let (admitted, admissions) = mpsc::channel();
    let (release_unnamed, unnamed_released) = mpsc::channel();
    let (release_named, named_released) = mpsc::channel();
    let holding_unnamed = holding_its_slot(
        &fx,
        admitted.clone(),
        Arc::new(Mutex::new(unnamed_released)),
    );
    let holding_named = holding_its_slot(&fx, admitted, Arc::new(Mutex::new(named_released)));
    let plain = fx.seams();
    let with_the_fx = || batch(impulse_track(json!([fx_device()])));
    let built_in_only = || batch(impulse_track(json!([])));

    thread::scope(|scope| {
        let unnamed = scope.spawn(|| render(built_in_only(), &state, &ui, &holding_unnamed, None));
        let named =
            scope.spawn(|| render(built_in_only(), &state, &ui, &holding_named, Some("held")));
        for _ in 0..MAX_OFFLINE_RENDERS_IN_FLIGHT {
            admissions
                .recv_timeout(Duration::from_secs(10))
                .expect("each held render is admitted");
        }

        let refusal = render(with_the_fx(), &state, &ui, &plain, Some("over"))
            .map(|print| print.len())
            .expect_err("a render past the limit is refused");
        assert!(
            refusal.starts_with(OFFLINE_RENDER_LIMIT_REACHED),
            "{refusal}"
        );
        assert_eq!(ui.tasks_run(), 0, "the refused render built nothing");
        assert!(
            state
                .offline_renders
                .lock()
                .expect("renders")
                .in_flight("over")
                .is_none(),
            "a refused render is not registered"
        );

        release_unnamed
            .send(())
            .expect("the unnamed render is waiting");
        unnamed
            .join()
            .expect("the unnamed render returns")
            .expect("the unnamed render prints");
        render(with_the_fx(), &state, &ui, &plain, Some("after"))
            .expect("a released slot admits the next render");

        release_named.send(()).expect("the named render is waiting");
        named
            .join()
            .expect("the named render returns")
            .expect("the named render prints");
    });
}

/// Quit's first step cancels a hosted-effect render mid-flight, whatever its
/// caller named it, and returns once the render has released its offline
/// instance on the UI thread — well inside the stop budget.
#[test]
fn the_quit_step_cancels_an_offline_render_in_flight_and_returns_within_its_budget() {
    let fx = InstalledFx::create("quit-cancel");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));

    let (outcome, left_running, stopped_in, charged) = thread::scope(|scope| {
        let rendering = scope.spawn(|| {
            block_on_test(render_graph_offline_with(
                batch(impulse_track(json!([fx_device()]))),
                OfflineRenderRequest {
                    frames: LONG_RENDER_FRAMES,
                    sample_rate: EXPORT_RATE,
                    head: OfflineRenderHead::EngineFrameZero,
                },
                Some("export-at-quit".to_string()),
                Arc::clone(&ui) as Arc<dyn UiThread>,
                &state,
                &seams,
            ))
        });
        // The observable: the render is registered and has rendered a block.
        loop {
            let started = state
                .offline_renders
                .lock()
                .expect("renders")
                .in_flight("export-at-quit")
                .is_some_and(|control| control.rendered_frames() > 0);
            if started {
                break;
            }
            assert!(
                !rendering.is_finished(),
                "the render ended before quit cancelled it"
            );
            thread::yield_now();
        }
        let mut charged = Duration::ZERO;
        let started = std::time::Instant::now();
        let left_running =
            crate::shutdown::stop_offline_renders(&state, ui.as_ref(), &mut |poll| {
                thread::sleep(poll);
                charged += poll;
                poll
            });
        let stopped_in = started.elapsed();
        let outcome = rendering.join().expect("the render thread returns");
        (outcome, left_running, stopped_in, charged)
    });

    let refusal = outcome
        .map(|bytes| bytes.len())
        .expect_err("a render cancelled at quit returns no print");
    assert!(
        refusal.to_string().starts_with(OFFLINE_RENDER_CANCELLED),
        "{refusal}"
    );
    assert_eq!(left_running, 0, "the render gave its slot back");
    assert!(
        charged < crate::shutdown::OFFLINE_RENDER_STOP_BUDGET,
        "the step stopped waiting before its budget ran out: {charged:?}"
    );
    assert!(
        stopped_in < crate::shutdown::SHELL_FORCE_EXIT_DEADLINE,
        "the step returned inside the shell's force-exit deadline: {stopped_in:?}"
    );
    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
}

#[test]
fn a_cancel_mid_render_stops_it_and_releases_its_clap_instance_on_the_ui_thread() {
    a_cancel_mid_render_stops_the_render_of(Format::Clap);
}

#[test]
fn a_cancel_mid_render_stops_it_and_releases_its_vst3_instance_on_the_ui_thread() {
    a_cancel_mid_render_stops_the_render_of(Format::Vst3);
}

// ── (f) A block the offline instance was not served ─────────────────────

#[test]
fn an_offline_instance_that_misses_a_block_refuses_the_render_by_name() {
    let fx = InstalledFx::create("unserved");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    // Closing the lifecycle is what an unload does; the slot then passes
    // every block through dry.
    seams.after_build = Some(Box::new(|runtimes: &[Arc<SharedHostedPlugin>]| {
        runtimes.iter().for_each(|runtime| runtime.begin_unload())
    }));

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .expect_err("a print with a dry hole in it is refused");

    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("which would pass through dry"),
        "{refusal}"
    );
    assert_eq!(
        ui.tasks_run(),
        2,
        "the refused render still releases its instance"
    );
}

// ── A block the offline instance failed to process ─────────────────────

/// A class that answers one process call with a failure, mid-render: the
/// wrapper latches it and passes that block through unprocessed, so the print
/// is refused by name, and the instance is still released on the UI thread.
fn an_offline_instance_that_fails_a_block_refuses_the_render_by_name(format: Format) {
    let fx = InstalledFx::create(&format!("process-error-{format:?}"));
    let (state, _live) = state_with_live_class(&fx, format, &failing_class(format));
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));
    let frames_before_the_failure =
        (FAILING_PROCESS_CALL as usize + 1) * daw_engine::offline::OFFLINE_BLOCK_FRAMES;
    assert!(
        FRAMES > frames_before_the_failure,
        "the render reaches the failing call"
    );

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .expect_err("a print a plugin failed to process is refused");

    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("it failed to process a block of the render"),
        "{refusal}"
    );
    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(
        ui.tasks_run(),
        2,
        "the refused render still releases its instance"
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
}

#[test]
fn an_offline_clap_instance_that_fails_a_block_refuses_the_render_by_name() {
    an_offline_instance_that_fails_a_block_refuses_the_render_by_name(Format::Clap);
}

#[test]
fn an_offline_vst3_instance_that_fails_a_block_refuses_the_render_by_name() {
    an_offline_instance_that_fails_a_block_refuses_the_render_by_name(Format::Vst3);
}

// ── An offline instance that never processes ───────────────────────────

/// A class that refuses to start processing has every block of the render
/// passed through untouched by its wrapper — the live path's behaviour, kept —
/// so the print is refused by name, and the instance is still released.
fn an_offline_instance_that_refuses_to_start_processing_refuses_the_render(format: Format) {
    let fx = InstalledFx::create(&format!("start-refused-{format:?}"));
    let (state, _live) = state_with_live_class(&fx, format, &start_refusing_class(format));
    let ui = Arc::new(RecordingUiThread::start());

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &fx.seams(),
        None,
    )
    .expect_err("a print a plugin never processed is refused");

    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("it refused to start processing"),
        "{refusal}"
    );
    assert_eq!(
        ui.tasks_run(),
        2,
        "the refused render still releases its instance"
    );
}

#[test]
fn an_offline_clap_instance_that_refuses_to_start_processing_refuses_the_render() {
    an_offline_instance_that_refuses_to_start_processing_refuses_the_render(Format::Clap);
}

#[test]
fn an_offline_vst3_instance_that_refuses_to_start_processing_refuses_the_render() {
    an_offline_instance_that_refuses_to_start_processing_refuses_the_render(Format::Vst3);
}

/// The renderer recognises a cancel by its `offline-render-cancelled` prefix
/// (`isNativeOfflineRenderCancelled.ts`), so the whole text is pinned, with
/// and without the caller's render id.
#[test]
fn a_cancelled_render_answers_in_the_text_the_renderer_matches() {
    assert_eq!(
        OfflineRenderError::Cancelled {
            render_id: Some("render-1".to_string()),
            frames: 512,
        }
        .to_string(),
        "offline-render-cancelled: render 'render-1' was cancelled after 512 frames; nothing was returned"
    );
    assert_eq!(
        OfflineRenderError::Cancelled {
            render_id: None,
            frames: 0,
        }
        .to_string(),
        "offline-render-cancelled: render was cancelled after 0 frames; nothing was returned"
    );
}

// ── A restore that changes what the controller answers ──────────────────

fn state_with_live_emitter(fx: &InstalledFx) -> (AppState, Arc<SharedHostedPlugin>) {
    let descriptor = format_class_id(&VST3_EMITTER_CLASS_ID);
    state_with_live_class(fx, Format::Vst3, &descriptor)
}

/// Write one of the emitter's controller switches, on the UI thread.
fn switch_emitter(live: &SharedHostedPlugin, ui: &RecordingUiThread, param_id: u32) {
    live.with_control_on_ui_thread(Duration::from_secs(2), ui, move |plugin| {
        plugin.set_parameter(param_id, 1.0);
    })
    .expect("the switch is written on the UI thread");
}

/// What the emitter reports for one block carrying the mod wheel at 64: half
/// that value for the modulated control while CC1 drives `Drive`, a quarter
/// once CC1 has moved.
fn mod_wheel_reports(runtime: &SharedHostedPlugin) -> Vec<PluginParameterEvent> {
    runtime
        .with_control(Duration::from_secs(2), |plugin| {
            let queue = plugin
                .parameter_event_queue()
                .expect("a VST3 instance reports parameter events");
            let mut events = Vec::new();
            queue.drain(&mut events);
            events.clear();
            let silence = [0.0f32; 64];
            let (mut left, mut right) = ([0.0f32; 64], [0.0f32; 64]);
            HostedPluginRuntime::process_with_midi_and_parameters(
                plugin,
                &[&silence, &silence],
                &mut [&mut left, &mut right],
                64,
                &[HostMidiEvent {
                    message: HostMidiMessage::ControlChange {
                        controller: 1,
                        value: 64,
                    },
                    ..HostMidiEvent::default()
                }],
                &[],
            );
            queue.drain(&mut events);
            Ok::<_, String>(events)
        })
        .expect("the instance processes a block")
}

fn modulated_at(share: f64) -> Vec<PluginParameterEvent> {
    vec![PluginParameterEvent::value(
        MODULATED_PARAM_ID,
        64.0 / 127.0 * share,
    )]
}

#[test]
fn an_export_reads_the_controller_again_after_a_restore_moves_a_mapping() {
    let fx = InstalledFx::create("restore-remap");
    let (state, live) = state_with_live_emitter(&fx);
    let ui = Arc::new(RecordingUiThread::start());
    switch_emitter(&live, &ui, REMAP_CC1_PARAM_ID);
    live.with_control_on_ui_thread(Duration::from_secs(2), ui.as_ref(), |plugin| {
        plugin.apply_component_restart().map(|_| ())
    })
    .expect("the live instance answers")
    .expect("the live re-read runs");
    let live_reports = mod_wheel_reports(&live);
    assert_eq!(live_reports, modulated_at(0.25), "the live mapping moved");

    let mut seams = fx.seams();
    let offline_reports = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&offline_reports);
    seams.after_build = Some(Box::new(move |runtimes: &[Arc<SharedHostedPlugin>]| {
        *recorded.lock().expect("reports") = mod_wheel_reports(&runtimes[0]);
    }));

    render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .expect("the emitter renders offline");

    assert_eq!(*offline_reports.lock().expect("reports"), live_reports);
}

#[test]
fn a_restore_that_changes_the_buses_and_a_mapping_is_re_read_with_no_reactivation() {
    let fx = InstalledFx::create("restore-io-changed");
    let (state, live) = state_with_live_emitter(&fx);
    let ui = Arc::new(RecordingUiThread::start());
    switch_emitter(&live, &ui, IO_CHANGED_ON_RESTORE_PARAM_ID);
    switch_emitter(&live, &ui, REMAP_CC1_PARAM_ID);

    let mut seams = fx.seams();
    let observed = Arc::new(Mutex::new(None));
    let recorded = Arc::clone(&observed);
    seams.after_build = Some(Box::new(move |runtimes: &[Arc<SharedHostedPlugin>]| {
        let chunk = runtimes[0]
            .get_state_after_pending_parameters_drain(Duration::from_secs(2))
            .expect("the offline instance gives its state");
        let activations = decode_vst3_container(&chunk).expect("a VST3 container").0[1];
        // Read first: the call below would read the controller again itself.
        let reports = mod_wheel_reports(&runtimes[0]);
        let was_waiting = runtimes[0]
            .with_control(Duration::from_secs(2), |plugin| {
                plugin.apply_component_restart()
            })
            .expect("the offline instance restarts when asked");
        *recorded.lock().expect("observed") = Some((activations, was_waiting, reports));
    }));

    render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .expect("a waiting bus change does not fail the export");

    assert_eq!(
        *observed.lock().expect("observed"),
        Some((1, true, modulated_at(0.25))),
        "activated once by construction, the mapping re-read and the bus change still waiting"
    );
}

/// A cancel that lands once a restore has left a re-read due posts nothing to
/// the UI thread, whose answer a quit does not wait for.
#[test]
fn a_cancel_before_the_re_read_ends_the_render_without_posting_it() {
    let fx = InstalledFx::create("cancel-before-re-read");
    let (state, live) = state_with_live_emitter(&fx);
    let ui = Arc::new(RecordingUiThread::start());
    switch_emitter(&live, &ui, REMAP_CC1_PARAM_ID);
    let queued = Arc::new(Mutex::new(Vec::<Arc<UiThreadTask>>::new()));
    let shell = Arc::new(StallingUiThread {
        ui: Arc::clone(&ui),
        stalled: Arc::new(AtomicBool::new(true)),
        queued: Arc::clone(&queued),
    });
    let (reading, re_read_reached) = mpsc::channel::<()>();
    let (release_re_read, re_read_released) = mpsc::channel::<()>();
    let re_read_handshake = Mutex::new((reading, re_read_released));
    let mut seams = fx.seams();
    seams.before_re_read = Some(Box::new(move || {
        let (reading, re_read_released) = &*re_read_handshake.lock().expect("handshake");
        reading.send(()).expect("the test is watching the build");
        re_read_released
            .recv_timeout(Duration::from_secs(10))
            .expect("the test releases the re-read");
    }));

    let outcome = thread::scope(|scope| {
        let building = scope.spawn(|| {
            render(
                batch(impulse_track(json!([fx_device()]))),
                &state,
                &shell,
                &seams,
                Some("render-re-read"),
            )
        });
        re_read_reached
            .recv_timeout(Duration::from_secs(10))
            .expect("the restore leaves a re-read due");
        cancel_graph_offline("render-re-read".to_string(), &state).expect("the cancel lands");
        release_re_read.send(()).expect("the build is waiting");
        building.join().expect("the build thread returns")
    });

    let refusal = outcome.expect_err("a render cancelled before its re-read returns no print");
    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert_eq!(
        queued.lock().expect("queued").len(),
        0,
        "no call with a deadline reached the UI thread"
    );
}

/// A shell that, once `stalled` is set, does not start the next call that
/// carries a deadline: the call is withdrawn unrun and stays in `queued` for
/// the queue's next turn.
struct StallingUiThread {
    ui: Arc<RecordingUiThread>,
    stalled: Arc<AtomicBool>,
    queued: Arc<Mutex<Vec<Arc<UiThreadTask>>>>,
}

impl UiThread for StallingUiThread {
    fn is_ui_thread(&self) -> bool {
        self.ui.is_ui_thread()
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<UiThreadTask>,
    ) -> Result<(), crate::host::ui_thread::UiThreadError> {
        self.ui.run_on_ui_thread(task)
    }

    fn run_on_ui_thread_within(
        &self,
        task: &Arc<UiThreadTask>,
        _deadline: Duration,
    ) -> Result<(), crate::host::ui_thread::UiThreadError> {
        if !self.stalled.swap(false, Ordering::SeqCst) {
            return self.run_on_ui_thread(task);
        }
        self.queued.lock().expect("queued").push(Arc::clone(task));
        assert!(task.withdraw(), "nothing has started the call");
        Err(crate::host::ui_thread::UiThreadError::NotRunInTime)
    }
}

#[test]
fn a_re_read_the_ui_thread_does_not_start_in_time_leaves_the_export_its_map() {
    let fx = InstalledFx::create("restore-stalled");
    let (state, live) = state_with_live_emitter(&fx);
    let ui = Arc::new(RecordingUiThread::start());
    switch_emitter(&live, &ui, REMAP_CC1_PARAM_ID);
    let stalled = Arc::new(AtomicBool::new(false));
    let queued = Arc::new(Mutex::new(Vec::<Arc<UiThreadTask>>::new()));
    let shell = Arc::new(StallingUiThread {
        ui: Arc::clone(&ui),
        stalled: Arc::clone(&stalled),
        queued: Arc::clone(&queued),
    });

    let mut seams = fx.seams();
    seams.before_restore = Some(Box::new(move || stalled.store(true, Ordering::SeqCst)));
    let observed = Arc::new(Mutex::new(None));
    let recorded = Arc::clone(&observed);
    seams.after_build = Some(Box::new(move |runtimes: &[Arc<SharedHostedPlugin>]| {
        let late = std::mem::take(&mut *queued.lock().expect("queued"));
        for task in &late {
            task.run();
        }
        *recorded.lock().expect("observed") = Some((late.len(), mod_wheel_reports(&runtimes[0])));
    }));

    render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &shell,
        &seams,
        None,
    )
    .expect("a re-read that did not run does not fail the export");

    assert_eq!(
        *observed.lock().expect("observed"),
        Some((1, modulated_at(0.5))),
        "one call was withdrawn, and the export keeps the map it was built with"
    );
}

#[cfg(test)]
mod cargo_json_artifact_tests {
    use super::*;

    const MANIFEST: &str = "/workspace/crates/sourdaw-harness-fx/Cargo.toml";
    const OTHER_MANIFEST: &str = "/workspace/crates/other-crate/Cargo.toml";

    #[test]
    fn cdylib_path_is_a_private_existing_snapshot() {
        let first = built_cdylib_path();
        let second = built_cdylib_path();
        assert_eq!(first, second, "the snapshot path should be cached once");

        assert!(first.exists(), "the snapshot should exist: {first:?}");
        let length = first
            .metadata()
            .expect("the snapshot metadata should resolve")
            .len();
        assert!(length > 0, "the snapshot should not be empty: {first:?}");

        let parent_name = first
            .parent()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            .expect("the snapshot parent directory should have a utf8 name");
        assert!(
            parent_name.starts_with("sourdaw-harness-fx-snapshot-"),
            "the snapshot should live in its own private directory, found {first:?}"
        );
        std::fs::read(first).expect("the snapshot bytes should be readable");
    }

    #[test]
    fn resolves_cdylib_from_dependency_and_rlib_stream() {
        let stdout = [
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/other-crate/Cargo.toml","target":{"kind":["lib"],"crate_types":["lib"],"name":"other"},"profile":{"test":false},"filenames":["/workspace/target/debug/deps/libother.rlib"]}"#,
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-fx/Cargo.toml","target":{"kind":["cdylib","rlib"],"crate_types":["cdylib","rlib"],"name":"sourdaw_harness_fx"},"profile":{"test":false},"filenames":["/workspace/target/debug/deps/libsourdaw_harness_fx.rlib","/workspace/target/debug/deps/libsourdaw_harness_fx.dylib"]}"#,
            r#"{"reason":"build-finished","success":true}"#,
        ]
        .join("\n");

        let resolved = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect("should resolve the cdylib artifact");
        assert_eq!(
            resolved,
            PathBuf::from("/workspace/target/debug/deps/libsourdaw_harness_fx.dylib")
        );
    }

    #[test]
    fn resolves_windows_cdylib_with_escaped_backslashes() {
        let stdout = [
            r#"{"reason":"compiler-artifact","manifest_path":"C:\\workspace\\crates\\sourdaw-harness-fx\\Cargo.toml","target":{"kind":["cdylib"],"crate_types":["cdylib"],"name":"sourdaw_harness_fx"},"profile":{"test":false},"filenames":["C:\\workspace\\target\\debug\\sourdaw_harness_fx.dll.lib","C:\\workspace\\target\\debug\\sourdaw_harness_fx.dll","C:\\workspace\\target\\debug\\libsourdaw_harness_fx.rlib"]}"#,
            r#"{"reason":"build-finished","success":true}"#,
        ]
        .join("\n");

        let resolved = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(r"C:\workspace\crates\sourdaw-harness-fx\Cargo.toml"),
            "sourdaw_harness_fx.dll",
        )
        .expect("should resolve the Windows DLL artifact");
        assert_eq!(
            resolved,
            PathBuf::from(r"C:\workspace\target\debug\sourdaw_harness_fx.dll")
        );
    }

    #[test]
    fn rejects_missing_cdylib_artifact() {
        let stdout = [
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-fx/Cargo.toml","target":{"kind":["rlib"],"crate_types":["rlib"],"name":"sourdaw_harness_fx"},"profile":{"test":false},"filenames":["/workspace/target/debug/libsourdaw_harness_fx.rlib"]}"#,
            r#"{"reason":"build-finished","success":true}"#,
        ]
        .join("\n");

        let error = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.so",
        )
        .expect_err("should reject missing cdylib");
        assert!(error.contains("found none"), "unexpected error: {error}");
    }

    #[test]
    fn rejects_ambiguous_cdylib_artifacts() {
        let stdout = [
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-fx/Cargo.toml","target":{"kind":["cdylib"],"crate_types":["cdylib"],"name":"sourdaw_harness_fx"},"profile":{"test":false},"filenames":["/workspace/target/debug/deps/libsourdaw_harness_fx.dylib"]}"#,
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-fx/Cargo.toml","target":{"kind":["cdylib"],"crate_types":["cdylib"],"name":"sourdaw_harness_fx"},"profile":{"test":false},"filenames":["/workspace/target/debug/libsourdaw_harness_fx.dylib"]}"#,
            r#"{"reason":"build-finished","success":true}"#,
        ]
        .join("\n");

        let error = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect_err("should reject ambiguous cdylib matches");
        assert!(error.contains("found 2"), "unexpected error: {error}");
    }

    #[test]
    fn rejects_test_profile_artifacts() {
        let stdout = [
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-fx/Cargo.toml","target":{"kind":["cdylib"],"crate_types":["cdylib"],"name":"sourdaw_harness_fx"},"profile":{"test":true},"filenames":["/workspace/target/debug/deps/libsourdaw_harness_fx.dylib"]}"#,
            r#"{"reason":"build-finished","success":true}"#,
        ]
        .join("\n");

        let error = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect_err("should reject profile.test=true artifacts");
        assert!(error.contains("found none"), "unexpected error: {error}");
    }

    #[test]
    fn rejects_cdylib_from_another_manifest() {
        let stdout = [
            format!(
                r#"{{"reason":"compiler-artifact","manifest_path":"{OTHER_MANIFEST}","target":{{"kind":["cdylib"],"crate_types":["cdylib"],"name":"sourdaw_harness_fx"}},"profile":{{"test":false}},"filenames":["/workspace/target/debug/libsourdaw_harness_fx.dylib"]}}"#
            ),
            r#"{"reason":"build-finished","success":true}"#.to_owned(),
        ]
        .join("\n");

        let error = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect_err("should reject artifact from another manifest");
        assert!(error.contains("found none"), "unexpected error: {error}");
    }

    #[test]
    fn rejects_failed_or_missing_build_finished() {
        let artifact = r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-fx/Cargo.toml","target":{"kind":["cdylib"],"crate_types":["cdylib"],"name":"sourdaw_harness_fx"},"profile":{"test":false},"filenames":["/workspace/target/debug/libsourdaw_harness_fx.dylib"]}"#;

        let failed_stdout =
            format!("{artifact}\n{{\"reason\":\"build-finished\",\"success\":false}}");
        let failed_error = parse_cdylib_artifact_from_cargo_json(
            &failed_stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect_err("should reject build-finished success=false");
        assert!(
            failed_error.contains("success=false"),
            "unexpected error: {failed_error}"
        );

        let missing_error = parse_cdylib_artifact_from_cargo_json(
            artifact,
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect_err("should reject missing build-finished");
        assert!(
            missing_error.contains("build-finished"),
            "unexpected error: {missing_error}"
        );
    }

    #[test]
    fn rejects_malformed_json() {
        let error = parse_cdylib_artifact_from_cargo_json(
            "{not valid json",
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect_err("should reject malformed JSON");
        assert!(
            error.contains("not valid JSON"),
            "unexpected error: {error}"
        );
    }

    #[test]
    fn rejects_cdylib_crate_type_when_target_kind_is_rlib() {
        let stdout = [
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-fx/Cargo.toml","target":{"kind":["rlib"],"crate_types":["cdylib"],"name":"sourdaw_harness_fx"},"profile":{"test":false},"filenames":["/workspace/target/debug/libsourdaw_harness_fx.dylib"]}"#,
            r#"{"reason":"build-finished","success":true}"#,
        ]
        .join("\n");

        let error = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect_err("should reject target kind rlib even if crate_types includes cdylib");
        assert!(error.contains("found none"), "unexpected error: {error}");
    }

    #[test]
    fn rejects_non_object_json_line() {
        let error = parse_cdylib_artifact_from_cargo_json(
            "[]",
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect_err("should reject non-object JSON line");
        assert!(
            error.contains("not a JSON object"),
            "unexpected error: {error}"
        );
    }

    #[test]
    fn rejects_trailing_garbage_after_json() {
        let error = parse_cdylib_artifact_from_cargo_json(
            r#"{"reason":"build-finished","success":true} trailing"#,
            Path::new(MANIFEST),
            "libsourdaw_harness_fx.dylib",
        )
        .expect_err("should reject trailing garbage after valid JSON");
        assert!(
            error.contains("not valid JSON"),
            "unexpected error: {error}"
        );
    }
}

mod hosted_reload;

// ── The retained sectioned render ───────────────────────────────────────

/// The impulse the sectioned tests put just before one section boundary, and
/// the programme length that carries the effect's echo into the next section.
const SECTIONED_IMPULSE_FRAME: usize = OFFLINE_SECTION_FRAMES - 128;
const SECTIONED_EFFECT_FRAMES: usize = OFFLINE_SECTION_FRAMES + 4_096;

/// A stateful hosted effect whose impulse lands late in the first section and
/// whose echo lands in the second prints sample-for-sample what the one-shot
/// render prints, for both the untrimmed and the compensation-trimmed head.
fn a_sectioned_hosted_effect_print_matches_the_one_shot_across_the_boundary_in(format: Format) {
    let fx = InstalledFx::create(&format!("section-effect-{format:?}"));
    let (state, _live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    // A stereo-distinct impulse, so the right channel cannot pass by copying
    // the left: the effect's per-channel law must print each independently.
    {
        let mut samples = state.timeline_samples.lock().expect("samples");
        samples.insert(
            "sectioned-stereo-impulse".to_string(),
            TimelineSample {
                left: vec![1.0, 0.0, 0.0, 0.0].into(),
                right: vec![-0.5, 0.0, 0.0, 0.0].into(),
                sample_rate: EXPORT_RATE as f32,
            },
        );
    }
    let batch_json = batch(vec![
        strip("t1", json!([fx_device()])),
        clip("t1", "sectioned-stereo-impulse", SECTIONED_IMPULSE_FRAME, 4),
    ]);

    // What the impulse track must print in each channel, before and after a
    // trimmed head. The fixture's effect is per-channel: y[n] = g*(x[n-L] +
    // 0.5*x[n-L-E]), so the right impulse's -0.5 is the analytic expectation.
    let mut dry_left = vec![0.0f32; SECTIONED_EFFECT_FRAMES + LATENCY_FRAMES];
    let mut dry_right = vec![0.0f32; SECTIONED_EFFECT_FRAMES + LATENCY_FRAMES];
    dry_left[SECTIONED_IMPULSE_FRAME] = 1.0;
    dry_right[SECTIONED_IMPULSE_FRAME] = -0.5;
    let raw_left = through_the_effect(&dry_left, |_| LIVE_GAIN as f32);
    let raw_right = through_the_effect(&dry_right, |_| LIVE_GAIN as f32);
    const {
        assert!(
            SECTIONED_IMPULSE_FRAME + LATENCY_FRAMES + ECHO_FRAMES > OFFLINE_SECTION_FRAMES,
            "the echo must land in the next section"
        );
    };

    for head in [
        OfflineRenderHead::EngineFrameZero,
        OfflineRenderHead::MasterCompensationTrimmed,
    ] {
        let label = match head {
            OfflineRenderHead::EngineFrameZero => "untrimmed",
            OfflineRenderHead::MasterCompensationTrimmed => "trimmed",
        };
        let (one_left, one_right) = render_frames_stereo_from(
            batch_json.clone(),
            SECTIONED_EFFECT_FRAMES as u32,
            head,
            &state,
            &ui,
            &seams,
            None,
        )
        .expect("the one-shot print renders");
        let (sectioned_left, sectioned_right) = render_sectioned_frames_stereo_from(
            batch_json.clone(),
            SECTIONED_EFFECT_FRAMES as u32,
            head,
            &state,
            &ui,
            &seams,
            &sectioned_render_id(label),
        )
        .expect("the sectioned print renders");

        assert_eq!(sectioned_left.len(), SECTIONED_EFFECT_FRAMES);
        assert_eq!(sectioned_right.len(), SECTIONED_EFFECT_FRAMES);
        assert_frames_equal(&sectioned_left, &one_left);
        assert_frames_equal(&sectioned_right, &one_right);
        let expected_left = match head {
            OfflineRenderHead::EngineFrameZero => &raw_left[..SECTIONED_EFFECT_FRAMES],
            OfflineRenderHead::MasterCompensationTrimmed => {
                &raw_left[LATENCY_FRAMES..LATENCY_FRAMES + SECTIONED_EFFECT_FRAMES]
            }
        };
        let expected_right = match head {
            OfflineRenderHead::EngineFrameZero => &raw_right[..SECTIONED_EFFECT_FRAMES],
            OfflineRenderHead::MasterCompensationTrimmed => {
                &raw_right[LATENCY_FRAMES..LATENCY_FRAMES + SECTIONED_EFFECT_FRAMES]
            }
        };
        assert_frames_equal(&sectioned_left, expected_left);
        assert_frames_equal(&sectioned_right, expected_right);
    }
}

#[test]
fn a_sectioned_clap_hosted_effect_print_matches_the_one_shot_across_the_boundary() {
    a_sectioned_hosted_effect_print_matches_the_one_shot_across_the_boundary_in(Format::Clap);
}

#[test]
fn a_sectioned_vst3_hosted_effect_print_matches_the_one_shot_across_the_boundary() {
    a_sectioned_hosted_effect_print_matches_the_one_shot_across_the_boundary_in(Format::Vst3);
}

/// A hosted instrument's held note sounds at its exact level through a section
/// boundary, prints what the one-shot prints, and stops at its note-off in the
/// second section.
fn a_sectioned_hosted_instrument_print_holds_a_note_across_the_boundary_in(format: Format) {
    let fx = InstalledFx::create(&format!("section-instrument-{format:?}"));
    let (state, _live) = state_with_live_instrument(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    const NOTE_ON: usize = 1_024;
    const NOTE_OFF: usize = OFFLINE_SECTION_FRAMES + 2_048;
    const FRAMES: usize = OFFLINE_SECTION_FRAMES + 4_096;
    let batch_json = batch(vec![
        strip("t1", json!([fx_device()])),
        schedule_notes(vec![
            note(NOTE_ON, 60, 127, true),
            note(NOTE_OFF, 60, 127, false),
        ]),
    ]);

    let (one_left, one_right) = render_frames_stereo_from(
        batch_json.clone(),
        FRAMES as u32,
        OfflineRenderHead::EngineFrameZero,
        &state,
        &ui,
        &seams,
        None,
    )
    .expect("the one-shot print renders");
    let (sectioned_left, sectioned_right) = render_sectioned_frames_stereo_from(
        batch_json,
        FRAMES as u32,
        OfflineRenderHead::EngineFrameZero,
        &state,
        &ui,
        &seams,
        &sectioned_render_id("instrument"),
    )
    .expect("the sectioned print renders");

    assert_frames_equal(&sectioned_left, &one_left);
    assert_frames_equal(&sectioned_right, &one_right);
    let mut expected = vec![0.0f32; FRAMES];
    expected[NOTE_ON..NOTE_OFF].fill(instrument_level(format, 127));
    assert_frames_equal(&sectioned_left, &expected);
    assert_frames_equal(&sectioned_right, &expected);
    assert_ne!(
        sectioned_left[OFFLINE_SECTION_FRAMES], 0.0,
        "the held note sounds across the section boundary"
    );
}

#[test]
fn a_sectioned_clap_hosted_instrument_print_holds_a_note_across_the_boundary() {
    a_sectioned_hosted_instrument_print_holds_a_note_across_the_boundary_in(Format::Clap);
}

#[test]
fn a_sectioned_vst3_hosted_instrument_print_holds_a_note_across_the_boundary() {
    a_sectioned_hosted_instrument_print_holds_a_note_across_the_boundary_in(Format::Vst3);
}

/// A hosted instrument holding one note across four full sections and into a
/// fifth: the note-on is inside the first section, the note-off inside the
/// fifth, so every pull continues the same held state and prints the same
/// level in both channels as one-shot.
fn a_sectioned_hosted_instrument_holds_a_note_across_four_sections_in(format: Format) {
    let fx = InstalledFx::create(&format!("section-instrument-four-{format:?}"));
    let (state, _live) = state_with_live_instrument(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    const NOTE_ON: usize = 1_024;
    const NOTE_OFF: usize = OFFLINE_SECTION_FRAMES * 4 + 2_048;
    const FRAMES: usize = OFFLINE_SECTION_FRAMES * 4 + 4_096;
    let batch_json = batch(vec![
        strip("t1", json!([fx_device()])),
        schedule_notes(vec![
            note(NOTE_ON, 60, 127, true),
            note(NOTE_OFF, 60, 127, false),
        ]),
    ]);

    let (one_left, one_right) = render_frames_stereo_from(
        batch_json.clone(),
        FRAMES as u32,
        OfflineRenderHead::EngineFrameZero,
        &state,
        &ui,
        &seams,
        None,
    )
    .expect("the one-shot print renders");
    let (sectioned_left, sectioned_right) = render_sectioned_frames_stereo_from(
        batch_json,
        FRAMES as u32,
        OfflineRenderHead::EngineFrameZero,
        &state,
        &ui,
        &seams,
        &sectioned_render_id("instrument-four"),
    )
    .expect("the four-section print renders");

    assert_frames_equal(&sectioned_left, &one_left);
    assert_frames_equal(&sectioned_right, &one_right);
    let mut expected = vec![0.0f32; FRAMES];
    expected[NOTE_ON..NOTE_OFF].fill(instrument_level(format, 127));
    assert_frames_equal(&sectioned_left, &expected);
    assert_frames_equal(&sectioned_right, &expected);
    for section in 1..=4 {
        assert_ne!(
            sectioned_left[OFFLINE_SECTION_FRAMES * section],
            0.0,
            "the held note sounds into section {}",
            section + 1
        );
    }
}

#[test]
fn a_sectioned_clap_instrument_holds_a_note_across_four_sections() {
    a_sectioned_hosted_instrument_holds_a_note_across_four_sections_in(Format::Clap);
}

/// A sectioned render that reaches its last frame leaves every instance in the
/// processing state on the worker that processed it, then releases the
/// instance on the UI thread and gives the admission slot back.
fn a_sectioned_render_that_finishes_releases_its_instance_on_the_ui_thread_in(format: Format) {
    let fx = InstalledFx::create(&format!("section-finish-{format:?}"));
    let (state, _live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));
    let render_id = sectioned_render_id("finish");
    const FRAMES: u32 = 4_096;

    let print = render_sectioned_frames_from(
        batch(impulse_track(json!([fx_device()]))),
        FRAMES,
        OfflineRenderHead::EngineFrameZero,
        &state,
        &ui,
        &seams,
        &render_id,
    )
    .expect("the sectioned print finishes");

    assert_eq!(print.len(), FRAMES as usize);
    wait_until_render_released(&state, &render_id);
    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(
        ui.tasks_run(),
        2,
        "one construction and one release, both on the UI thread"
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
}

#[test]
fn a_sectioned_clap_render_that_finishes_releases_its_instance_on_the_ui_thread() {
    a_sectioned_render_that_finishes_releases_its_instance_on_the_ui_thread_in(Format::Clap);
}

#[test]
fn a_sectioned_vst3_render_that_finishes_releases_its_instance_on_the_ui_thread() {
    a_sectioned_render_that_finishes_releases_its_instance_on_the_ui_thread_in(Format::Vst3);
}

/// A block the hosted instance fails makes the section pull refuse by device
/// and plugin name, drops the session and admission, and releases the
/// instance on the UI thread.
fn a_sectioned_render_whose_instance_fails_a_block_refuses_by_name_in(format: Format) {
    let fx = InstalledFx::create(&format!("section-process-error-{format:?}"));
    let (state, _live) = state_with_live_class(&fx, format, &failing_class(format));
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));
    let render_id = sectioned_render_id("failed-block");

    request_sectioned(
        batch(impulse_track(json!([fx_device()]))),
        4_096,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect("the session begins");

    let refusal = block_on_test(next_graph_offline_section(render_id.clone(), &state))
        .expect_err("the failed block refuses the section");
    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("it failed to process a block of the render"),
        "{refusal}"
    );

    wait_until_render_released(&state, &render_id);
    {
        let renders = state.offline_renders.lock().expect("renders");
        assert!(renders.session(&render_id).is_none());
        assert!(renders.in_flight(&render_id).is_none());
        assert!(
            renders.holds_no_sessions_or_in_flight(),
            "the error path retains no session or admission entry"
        );
        assert_eq!(
            renders.admitted_count(),
            0,
            "the error path gives its slot back"
        );
    }
    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(
        ui.tasks_run(),
        2,
        "the refused section still releases its instance"
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
}

#[test]
fn a_sectioned_clap_render_whose_instance_fails_a_block_refuses_by_name() {
    a_sectioned_render_whose_instance_fails_a_block_refuses_by_name_in(Format::Clap);
}

#[test]
fn a_sectioned_vst3_render_whose_instance_fails_a_block_refuses_by_name() {
    a_sectioned_render_whose_instance_fails_a_block_refuses_by_name_in(Format::Vst3);
}

/// A cancel that lands while the worker waits between two pulls wakes it with
/// no further pull, drops the session and admission, and releases the plugin
/// on the UI thread.
#[test]
fn a_cancel_between_sections_releases_the_section_and_its_plugin_without_another_pull() {
    let fx = InstalledFx::create("section-cancel-between");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));
    let render_id = sectioned_render_id("cancel-between");
    let frames = OFFLINE_SECTION_FRAMES + 1;

    request_sectioned(
        batch(impulse_track(json!([fx_device()]))),
        frames as u32,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect("the session begins");
    let first = block_on_test(next_graph_offline_section(render_id.clone(), &state))
        .expect("the first section arrives");
    assert_eq!(first.len(), OFFLINE_SECTION_FRAMES * 2 * 4);
    assert!(
        state
            .offline_renders
            .lock()
            .expect("renders")
            .session(&render_id)
            .is_some(),
        "the programme is not over after its first section"
    );

    cancel_graph_offline(render_id.clone(), &state).expect("the cancel lands");
    wait_until_render_released(&state, &render_id);
    {
        let renders = state.offline_renders.lock().expect("renders");
        assert!(renders.session(&render_id).is_none());
        assert!(renders.in_flight(&render_id).is_none());
        assert!(
            renders.holds_no_sessions_or_in_flight(),
            "the cancel retains no session or admission entry"
        );
        assert_eq!(
            renders.admitted_count(),
            0,
            "the cancel gives its slot back"
        );
    }
    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(
        ui.tasks_run(),
        2,
        "one construction and one release, both on the UI thread"
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());

    let refusal = block_on_test(next_graph_offline_section(render_id.clone(), &state))
        .expect_err("the cancelled session answers no more sections");
    assert!(
        refusal.starts_with("offline-render-session-unknown"),
        "{refusal}"
    );
}

/// A second pull while the first is still rendering is refused as busy before
/// it reaches the worker; the first pull then answers the cancel and the
/// render gives its instance and slot back.
#[test]
fn a_second_pull_while_one_is_rendering_is_refused_as_busy() {
    let fx = InstalledFx::create("section-busy");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));
    let render_id = sectioned_render_id("busy");
    let frames = OFFLINE_SECTION_FRAMES + 4_096;

    request_sectioned(
        batch(impulse_track(json!([fx_device()]))),
        frames as u32,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect("the session begins");

    thread::scope(|scope| {
        let first_pull =
            scope.spawn(|| block_on_test(next_graph_offline_section(render_id.clone(), &state)));
        loop {
            let rendering = state
                .offline_renders
                .lock()
                .expect("renders")
                .in_flight(&render_id)
                .is_some_and(|control| control.rendered_frames() > 0);
            if rendering {
                break;
            }
            assert!(
                !first_pull.is_finished(),
                "the first pull ended before it was observed rendering"
            );
            thread::yield_now();
        }

        let refusal = block_on_test(next_graph_offline_section(render_id.clone(), &state))
            .expect_err("a concurrent pull is refused");
        assert!(
            refusal.starts_with("offline-render-session-busy"),
            "{refusal}"
        );

        cancel_graph_offline(render_id.clone(), &state).expect("the cancel lands");
        let refusal = first_pull
            .join()
            .expect("the pull returns")
            .expect_err("the cancelled pull answers no section");
        assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    });

    wait_until_render_released(&state, &render_id);
    {
        let renders = state.offline_renders.lock().expect("renders");
        assert!(renders.session(&render_id).is_none());
        assert!(renders.in_flight(&render_id).is_none());
        assert!(renders.holds_no_sessions_or_in_flight());
        assert_eq!(renders.admitted_count(), 0);
    }
    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(ui.tasks_run(), 2);
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
}

/// Progress after two section pulls is the whole programme's rendered frames,
/// and a cancel that lands between sections keeps that cumulative figure.
#[test]
fn section_pulls_report_cumulative_progress_and_cancel_between_sections_keeps_it() {
    let ui = Arc::new(RecordingUiThread::start());
    let state = AppState::default();
    let seams = OfflinePluginSeams::production();
    let render_id = sectioned_render_id("cumulative-progress");
    let frames = OFFLINE_SECTION_FRAMES * 2 + 1;

    request_sectioned(
        batch(vec![]),
        frames as u32,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect("the session begins");
    let control = state
        .offline_renders
        .lock()
        .expect("renders")
        .in_flight(&render_id)
        .expect("the session holds an admission control");

    let first = block_on_test(next_graph_offline_section(render_id.clone(), &state))
        .expect("the first section arrives");
    assert_eq!(first.len(), OFFLINE_SECTION_FRAMES * 2 * 4);
    assert_eq!(control.rendered_frames(), OFFLINE_SECTION_FRAMES);

    let second = block_on_test(next_graph_offline_section(render_id.clone(), &state))
        .expect("the second section arrives");
    assert_eq!(second.len(), OFFLINE_SECTION_FRAMES * 2 * 4);
    assert_eq!(
        control.rendered_frames(),
        OFFLINE_SECTION_FRAMES * 2,
        "the second pull reports the frames the first section already rendered"
    );

    cancel_graph_offline(render_id.clone(), &state).expect("the cancel lands");
    wait_until_render_released(&state, &render_id);
    assert!(control.is_cancelled());
    assert_eq!(
        control.rendered_frames(),
        OFFLINE_SECTION_FRAMES * 2,
        "cancelling between sections keeps the cumulative progress"
    );
    let renders = state.offline_renders.lock().expect("renders");
    assert!(renders.holds_no_sessions_or_in_flight());
    assert_eq!(renders.admitted_count(), 0);
}

/// A cancel inside a later section reports the whole programme's rendered
/// frames: the prior section's frames plus the blocks of this one already
/// rendered, not just this pull's local count.
#[test]
fn a_cancel_in_a_later_section_reports_cumulative_programme_frames() {
    let fx = InstalledFx::create("section-progress-cancel");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    let render_id = sectioned_render_id("progress-cancel");
    let frames = OFFLINE_SECTION_FRAMES * 2 + 1;

    request_sectioned(
        batch(impulse_track(json!([fx_device()]))),
        frames as u32,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect("the session begins");
    let first = block_on_test(next_graph_offline_section(render_id.clone(), &state))
        .expect("the first section arrives");
    assert_eq!(first.len(), OFFLINE_SECTION_FRAMES * 2 * 4);

    thread::scope(|scope| {
        let second_pull =
            scope.spawn(|| block_on_test(next_graph_offline_section(render_id.clone(), &state)));
        loop {
            let rendered = state
                .offline_renders
                .lock()
                .expect("renders")
                .in_flight(&render_id)
                .is_some_and(|control| control.rendered_frames() > OFFLINE_SECTION_FRAMES);
            if rendered {
                break;
            }
            assert!(
                !second_pull.is_finished(),
                "the second pull ended before it was observed rendering"
            );
            thread::yield_now();
        }

        cancel_graph_offline(render_id.clone(), &state).expect("the cancel lands");
        let refusal = second_pull
            .join()
            .expect("the pull returns")
            .expect_err("the cancelled second section answers no section");
        assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
        let reported = refusal
            .split_once(" was cancelled after ")
            .and_then(|(_, rest)| rest.split_once(" frames"))
            .and_then(|(frames, _)| frames.parse::<usize>().ok())
            .expect("the cancellation names the frames rendered");
        assert!(
            reported > OFFLINE_SECTION_FRAMES,
            "the later section reports the prior section's frames too, got {reported}"
        );
    });

    wait_until_render_released(&state, &render_id);
    let renders = state.offline_renders.lock().expect("renders");
    assert!(renders.holds_no_sessions_or_in_flight());
    assert_eq!(renders.admitted_count(), 0);
}

/// The id of an idle sectioned render is still in use until its worker has
/// released it; a cancel frees the id for a later render.
#[test]
fn a_second_begin_under_a_live_section_id_is_refused_until_the_first_releases() {
    let ui = Arc::new(RecordingUiThread::start());
    let state = AppState::default();
    let seams = OfflinePluginSeams::production();
    let render_id = sectioned_render_id("duplicate");
    let batch_json = batch(vec![]);

    request_sectioned(
        batch_json.clone(),
        1_024,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect("the first session begins");

    let refusal = request_sectioned(
        batch_json,
        1_024,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect_err("the id is still in use");
    assert!(refusal.starts_with("offline-render-id-in-use"), "{refusal}");

    cancel_graph_offline(render_id.clone(), &state).expect("the cancel lands");
    wait_until_render_released(&state, &render_id);
    assert_eq!(ui.tasks_run(), 0, "an empty batch builds no instance");
}

/// A cancel that lands after the batch mapped ends the begin before any
/// plugin is constructed, and nothing of the session survives it.
#[test]
fn a_cancel_after_mapping_ends_the_section_begin_before_building_its_plugin() {
    let fx = InstalledFx::create("section-cancel-mapping");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let render_id = sectioned_render_id("cancel-mapping");
    let mut seams = fx.seams();
    let cancelling = render_id.clone();
    seams.after_mapping = Some(Box::new(move |state: &AppState| {
        cancel_graph_offline(cancelling.clone(), state).expect("the cancel lands");
    }));

    let refusal = request_sectioned(
        batch(impulse_track(json!([fx_device()]))),
        4_096,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect_err("the cancelled begin answers no session");

    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert_eq!(
        ui.tasks_run(),
        0,
        "no plugin is constructed after the cancel"
    );
    let renders = state.offline_renders.lock().expect("renders");
    assert!(renders.session(&render_id).is_none());
    assert!(renders.in_flight(&render_id).is_none());
}

/// A cancel that lands after the begin's last pre-session check, and so
/// immediately before the session is registered, must not leave an unspawned-
/// but-registered idle worker: the registration and the decision are one
/// critical section, and the begin answers cancelled with nothing retained.
#[test]
fn a_cancel_at_session_registration_removes_the_session_without_spawning_a_worker() {
    let ui = Arc::new(RecordingUiThread::start());
    let state = AppState::default();
    let render_id = sectioned_render_id("cancel-registration");
    let mut seams = OfflinePluginSeams::production();
    let cancelling = render_id.clone();
    seams.after_settle = Some(Box::new(move |state: &AppState| {
        cancel_graph_offline(cancelling.clone(), state).expect("the cancel lands");
    }));

    let refusal = request_sectioned(
        batch(vec![]),
        4_096,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect_err("the cancelled begin answers no session");

    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    let renders = state.offline_renders.lock().expect("renders");
    assert!(renders.session(&render_id).is_none());
    assert!(renders.in_flight(&render_id).is_none());
    assert_eq!(ui.tasks_run(), 0, "an empty batch builds no instance");
}

/// Quit's first step cancels an idle sectioned render and waits for its
/// worker to drop its renderer and release its plugin, with no pull pending.
#[test]
fn quit_cancels_an_idle_sectioned_render_and_waits_for_its_plugin_to_release() {
    let fx = InstalledFx::create("section-quit");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));
    let render_id = sectioned_render_id("quit");

    request_sectioned(
        batch(impulse_track(json!([fx_device()]))),
        (OFFLINE_SECTION_FRAMES + 1) as u32,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect("the session begins");

    let left_running = crate::shutdown::stop_offline_renders(&state, ui.as_ref(), &mut |poll| {
        thread::sleep(poll);
        poll
    });
    assert_eq!(left_running, 0, "the idle session gave its slot back");

    {
        let renders = state.offline_renders.lock().expect("renders");
        assert!(renders.session(&render_id).is_none());
        assert!(renders.in_flight(&render_id).is_none());
        assert!(
            renders.holds_no_sessions_or_in_flight(),
            "quit retains no session or admission entry"
        );
        assert_eq!(renders.admitted_count(), 0, "quit gives the slot back");
    }
    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(ui.tasks_run(), 2);
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
}

/// A renderer replacement that lands after a sectioned begin has mapped,
/// built and settled its hosted instance but before the session is registered
/// must abort that begin: no session is registered, no worker spawns, the
/// plugin is released on the UI thread and the admission slot is given back.
/// Two such replacements recover both slots, and a fresh begin succeeds.
fn a_renderer_replacement_before_registration_aborts_the_sectioned_begin_in(format: Format) {
    let fx = InstalledFx::create(&format!("section-pre-registration-{format:?}"));
    let (state, _live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));
    let generation_before = state.session_generation();

    for cycle in 0..2 {
        seams.after_settle = Some(Box::new(|state: &AppState| {
            state.begin_renderer_session();
        }));
        let render_id = sectioned_render_id(&format!("pre-registration-{cycle}"));
        let refusal = request_sectioned(
            batch(impulse_track(json!([fx_device()]))),
            (OFFLINE_SECTION_FRAMES + 1) as u32,
            OfflineRenderHead::EngineFrameZero,
            &render_id,
            &state,
            &ui,
            &seams,
        )
        .expect_err("a replacement before registration aborts the begin");
        assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");

        let renders = state.offline_renders.lock().expect("renders");
        assert!(renders.session(&render_id).is_none());
        assert!(renders.in_flight(&render_id).is_none());
        assert!(
            renders.holds_no_sessions_or_in_flight(),
            "the aborted begin retains no session or admission entry"
        );
        assert_eq!(
            renders.admitted_count(),
            0,
            "the aborted begin gives its slot back"
        );
    }
    assert_eq!(
        state.session_generation(),
        generation_before + 2,
        "two replacements advanced the generation"
    );

    seams.after_settle = None;
    let fresh_id = sectioned_render_id("pre-registration-fresh");
    request_sectioned(
        batch(impulse_track(json!([fx_device()]))),
        4_096,
        OfflineRenderHead::EngineFrameZero,
        &fresh_id,
        &state,
        &ui,
        &seams,
    )
    .expect("a fresh-id begin succeeds after both aborted begins");
    cancel_graph_offline(fresh_id.clone(), &state).expect("the fresh cancel lands");
    wait_until_render_released(&state, &fresh_id);

    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(
        ui.tasks_run(),
        6,
        "two aborted constructions and one fresh construction, each released on the UI thread"
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
}

#[test]
fn a_renderer_replacement_before_registration_aborts_a_clap_sectioned_begin() {
    a_renderer_replacement_before_registration_aborts_the_sectioned_begin_in(Format::Clap);
}

#[test]
fn a_renderer_replacement_before_registration_aborts_a_vst3_sectioned_begin() {
    a_renderer_replacement_before_registration_aborts_the_sectioned_begin_in(Format::Vst3);
}

/// A renderer replacement loses every render id the old renderer held. Each
/// retained sectioned session must be cancelled by the actual replacement
/// path, release its worker's renderer, plugin instance and admission slot,
/// and leave admission open: twice over, so both slots are recovered and a
/// fresh-id begin still succeeds.
fn a_renderer_replacement_cancels_retained_sectioned_sessions_in(format: Format) {
    let fx = InstalledFx::create(&format!("section-replacement-{format:?}"));
    let (state, _live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));
    let frames = (OFFLINE_SECTION_FRAMES + 1) as u32;

    for cycle in 0..2 {
        let render_id = sectioned_render_id(&format!("replacement-{cycle}"));
        request_sectioned(
            batch(impulse_track(json!([fx_device()]))),
            frames,
            OfflineRenderHead::EngineFrameZero,
            &render_id,
            &state,
            &ui,
            &seams,
        )
        .expect("the session begins under the old renderer");
        {
            let renders = state.offline_renders.lock().expect("renders");
            assert!(renders.session(&render_id).is_some());
            assert!(renders.in_flight(&render_id).is_some());
        }

        let generation = state.begin_renderer_session();
        assert!(
            generation > cycle as u64,
            "each replacement advances the generation"
        );
        wait_until_render_released(&state, &render_id);
        let renders = state.offline_renders.lock().expect("renders");
        assert!(renders.session(&render_id).is_none());
        assert!(renders.in_flight(&render_id).is_none());
        assert!(
            renders.holds_no_sessions_or_in_flight(),
            "a replacement retains no session or admission entry"
        );
        assert_eq!(
            renders.admitted_count(),
            0,
            "a replacement recovers its slot"
        );
    }

    let fresh_id = sectioned_render_id("replacement-fresh");
    request_sectioned(
        batch(impulse_track(json!([fx_device()]))),
        4_096,
        OfflineRenderHead::EngineFrameZero,
        &fresh_id,
        &state,
        &ui,
        &seams,
    )
    .expect("a fresh-id begin succeeds after both replacements recovered their slots");
    cancel_graph_offline(fresh_id.clone(), &state).expect("the fresh cancel lands");
    wait_until_render_released(&state, &fresh_id);
    {
        let renders = state.offline_renders.lock().expect("renders");
        assert!(renders.session(&fresh_id).is_none());
        assert!(renders.in_flight(&fresh_id).is_none());
        assert!(
            renders.holds_no_sessions_or_in_flight(),
            "the fresh cancel leaves no session or admission entry"
        );
        assert_eq!(
            renders.admitted_count(),
            0,
            "the fresh cancel gives its slot back"
        );
    }

    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(
        ui.tasks_run(),
        6,
        "three constructions and three releases, all on the UI thread"
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
}

#[test]
fn a_renderer_replacement_cancels_a_clap_sectioned_session_and_frees_its_slot() {
    a_renderer_replacement_cancels_retained_sectioned_sessions_in(Format::Clap);
}

#[test]
fn a_renderer_replacement_cancels_a_vst3_sectioned_session_and_frees_its_slot() {
    a_renderer_replacement_cancels_retained_sectioned_sessions_in(Format::Vst3);
}

/// A session past the one-shot reply ceiling begins under the sectioned path;
/// the frame count it carries is not refused before its first section.
#[test]
fn a_sectioned_session_admits_a_programme_past_the_one_shot_ceiling() {
    let ui = Arc::new(RecordingUiThread::start());
    let state = AppState::default();
    let seams = OfflinePluginSeams::production();
    let render_id = sectioned_render_id("over-one-shot");
    let frames = u32::try_from(MAX_OFFLINE_RENDER_FRAMES + 1).expect("the one-shot ceiling fits");

    request_sectioned(
        batch(vec![]),
        frames,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect("the sectioned session has no one-shot frame limit");

    cancel_graph_offline(render_id.clone(), &state).expect("the cancel lands");
    wait_until_render_released(&state, &render_id);
}

/// The session's retained render memory is the fixed planar section pair and
/// one section's reply, independent of how long the programme is.
#[test]
fn a_sectioned_session_retains_one_fixed_section_however_long_the_programme() {
    let ui = Arc::new(RecordingUiThread::start());
    let state = AppState::default();
    let seams = OfflinePluginSeams::production();
    let short_id = sectioned_render_id("memory-short");
    let long_id = sectioned_render_id("memory-long");
    let short_frames = OFFLINE_SECTION_FRAMES + 1;
    let long_frames = OFFLINE_SECTION_FRAMES * 4 + 1;

    for (render_id, frames) in [(&short_id, short_frames), (&long_id, long_frames)] {
        request_sectioned(
            batch(vec![]),
            frames as u32,
            OfflineRenderHead::EngineFrameZero,
            render_id,
            &state,
            &ui,
            &seams,
        )
        .expect("the session begins");
        let section = block_on_test(next_graph_offline_section(render_id.clone(), &state))
            .expect("the first section arrives");
        assert_eq!(section.len(), OFFLINE_SECTION_FRAMES * 2 * 4);

        let handle = state
            .offline_renders
            .lock()
            .expect("renders")
            .session(render_id)
            .expect("the session is still alive");
        let (reply, report) = mpsc::sync_channel(1);
        handle
            .request_retained_memory(reply)
            .expect("the worker takes the report request");
        let report = report
            .recv_timeout(Duration::from_secs(10))
            .expect("the worker answers its retained memory");

        assert_eq!(report.section_planar_frames, OFFLINE_SECTION_FRAMES);
        assert_eq!(
            report.section_planar_bytes,
            OFFLINE_SECTION_FRAMES * 2 * std::mem::size_of::<f32>()
        );
        assert_eq!(
            report.last_reply_capacity_bytes,
            OFFLINE_SECTION_FRAMES * 2 * std::mem::size_of::<f32>()
        );
        assert_eq!(report.programme_frames, frames);
        assert!(
            report.section_planar_bytes < frames * 2 * std::mem::size_of::<f32>(),
            "the fixed section is smaller than a whole-programme planar pair"
        );
    }

    cancel_graph_offline(short_id.clone(), &state).expect("the short cancel lands");
    cancel_graph_offline(long_id.clone(), &state).expect("the long cancel lands");
    wait_until_render_released(&state, &short_id);
    wait_until_render_released(&state, &long_id);
    assert_eq!(ui.tasks_run(), 0, "an empty batch builds no instance");
}
