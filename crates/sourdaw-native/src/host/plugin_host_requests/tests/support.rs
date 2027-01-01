use super::*;

/// A UI thread that is never the caller's, and runs what it is handed
/// inline while counting it.
#[derive(Default)]
pub(super) struct CountingUiThread {
    pub(super) lent: std::sync::atomic::AtomicUsize,
}

impl UiThread for CountingUiThread {
    fn is_ui_thread(&self) -> bool {
        false
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<crate::host::ui_thread::UiThreadTask>,
    ) -> Result<(), UiThreadError> {
        self.lent.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        task.run();
        Ok(())
    }
}

/// A UI thread that announces each task it is handed and holds it until
/// the test lets it run: a shell busy with something else.
pub(super) struct ParkingUiThread {
    pub(super) posted: Mutex<std::sync::mpsc::Sender<()>>,
    pub(super) release: Mutex<std::sync::mpsc::Receiver<()>>,
}

impl UiThread for ParkingUiThread {
    fn is_ui_thread(&self) -> bool {
        false
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<crate::host::ui_thread::UiThreadTask>,
    ) -> Result<(), UiThreadError> {
        let _ = self.posted.lock().expect("posted channel").send(());
        let _ = self.release.lock().expect("release channel").recv();
        task.run();
        Ok(())
    }
}

pub(super) struct UnpumpedUiThread {
    pub(super) queue: crate::host::ui_thread::PostedUiThread,
    pub(super) posted: Mutex<std::sync::mpsc::Sender<Duration>>,
}

impl UiThread for UnpumpedUiThread {
    fn is_ui_thread(&self) -> bool {
        false
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<crate::host::ui_thread::UiThreadTask>,
    ) -> Result<(), UiThreadError> {
        self.run_on_ui_thread_within(task, CONTROL_TIMEOUT)
    }

    fn run_on_ui_thread_within(
        &self,
        task: &Arc<crate::host::ui_thread::UiThreadTask>,
        deadline: Duration,
    ) -> Result<(), UiThreadError> {
        self.queue.post_and_wait_within(task, deadline, || {
            self.posted
                .lock()
                .expect("posted")
                .send(deadline)
                .expect("announce post");
            Ok(())
        })
    }
}

pub(super) struct WithdrawingUiThread;

impl UiThread for WithdrawingUiThread {
    fn is_ui_thread(&self) -> bool {
        false
    }

    fn run_on_ui_thread(
        &self,
        _task: &Arc<crate::host::ui_thread::UiThreadTask>,
    ) -> Result<(), UiThreadError> {
        Err(UiThreadError::NotRunInTime)
    }
}

#[derive(Default)]
pub(super) struct RecordingEventSink {
    pub(super) events: Mutex<Vec<(String, serde_json::Value)>>,
}

impl RecordingEventSink {
    pub(super) fn events(&self) -> Vec<(String, serde_json::Value)> {
        self.events.lock().expect("event log").clone()
    }
}

impl EventSink for RecordingEventSink {
    fn emit_json(&self, event: &str, payload: serde_json::Value) {
        self.events
            .lock()
            .expect("event log")
            .push((event.to_string(), payload));
    }
}

/// The harness's reconfiguring VST3 class, which has widened its output and
/// asked for a `kIoChanged` restart the host has not yet carried out.
pub(super) fn restart_asking_vst3(bundle: &InstalledVst3) -> SharedHostedPlugin {
    let descriptor_id = daw_plugin_host::vst3_class_id::format_class_id(
        &sourdaw_harness_fx::VST3_RECONFIGURING_CLASS_ID,
    );
    let mut wrapper = daw_plugin_host::Vst3Wrapper::new(&bundle.path, &descriptor_id, 48_000.0)
        .expect("the reconfiguring VST3 class loads");
    wrapper.set_parameter(sourdaw_harness_fx::WIDEN_OUTPUT_PARAM_ID, 1.0);
    SharedHostedPlugin::new(wrapper.into())
}

/// The harness cdylib this test binary's build produced, installed as a
/// `.vst3` bundle in a fresh temp directory torn down on drop.
pub(super) struct InstalledVst3 {
    root: std::path::PathBuf,
    path: std::path::PathBuf,
}

impl InstalledVst3 {
    pub(super) fn create(test_name: &str) -> Self {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_nanos())
            .unwrap_or_default();
        let root = std::env::temp_dir().join(format!(
            "sourdaw-requests-{test_name}-{}-{unique}",
            std::process::id()
        ));
        let path = root.join("HarnessFx.vst3");
        let module = vst3_module_path(&path);
        std::fs::create_dir_all(module.parent().expect("the module path has a parent"))
            .expect("the bundle directories are created");
        std::fs::copy(built_harness_cdylib(), &module)
            .expect("the harness cdylib copies into the bundle");
        if cfg!(target_os = "macos") {
            std::fs::write(path.join("Contents").join("Info.plist"), HARNESS_INFO_PLIST)
                .expect("the bundle's Info.plist is written");
        }
        Self { root, path }
    }
}

impl Drop for InstalledVst3 {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

pub(super) fn built_harness_cdylib() -> std::path::PathBuf {
    let file_name = if cfg!(target_os = "macos") {
        "libsourdaw_harness_fx.dylib"
    } else if cfg!(target_os = "windows") {
        "sourdaw_harness_fx.dll"
    } else {
        "libsourdaw_harness_fx.so"
    };
    let test_binary = std::env::current_exe().expect("the test binary path resolves");
    let deps_dir = test_binary
        .parent()
        .expect("the test binary lives in a deps directory");
    let in_deps = deps_dir.join(file_name);
    if in_deps.exists() {
        return in_deps;
    }
    deps_dir
        .parent()
        .expect("the deps directory lives in a profile directory")
        .join(file_name)
}

#[cfg(target_os = "macos")]
fn vst3_module_path(bundle: &std::path::Path) -> std::path::PathBuf {
    daw_plugin_host::vst3_module::macos_executable_path(bundle).expect("a macOS bundle layout")
}

#[cfg(target_os = "windows")]
fn vst3_module_path(bundle: &std::path::Path) -> std::path::PathBuf {
    daw_plugin_host::vst3_module::windows_module_paths(bundle, std::env::consts::ARCH)
        .expect("a Windows bundle layout")
        .remove(0)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn vst3_module_path(bundle: &std::path::Path) -> std::path::PathBuf {
    daw_plugin_host::vst3_module::linux_module_path(bundle, std::env::consts::ARCH)
        .expect("a Linux bundle layout")
        .expect("the VST3 layout names this architecture")
}

const HARNESS_INFO_PLIST: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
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

pub(super) fn timed_out() -> PluginControlRefusal {
    PluginControlRefusal::TimedOut {
        plugin: "fixture".to_string(),
    }
}

pub(super) fn fixture_parameter(id: u32) -> daw_plugin_host::PluginParameter {
    daw_plugin_host::PluginParameter {
        id,
        name: "Cutoff".to_string(),
        value: 0.5,
        default_value: 0.5,
        min_value: 0.0,
        max_value: 1.0,
        unit: None,
        is_automatable: true,
        display_text: None,
        step_count: 0,
        is_list: false,
        is_read_only: false,
    }
}

/// `PluginParameter` carries no `PartialEq`, so the identity the caller
/// actually caches — the parameter ids, in order — is what these compare.
pub(super) fn published_ids(
    published: Option<Vec<daw_plugin_host::PluginParameter>>,
) -> Option<Vec<u32>> {
    published.map(|parameters| {
        parameters
            .into_iter()
            .map(|parameter| parameter.id)
            .collect()
    })
}

/// One engine-owned instance in a real map, holding a fixture that reports
/// `parameters` and has already raised `clap_host_params.rescan()` if
/// `asked_for_a_rescan`.
pub(super) fn rescan_fixture(
    parameters: Vec<daw_plugin_host::PluginParameter>,
    asked_for_a_rescan: bool,
) -> (EnginePlugins, Arc<SharedHostedPlugin>) {
    rescan_fixture_observing(parameters, asked_for_a_rescan, None)
}

pub(super) fn rescan_fixture_observing(
    parameters: Vec<daw_plugin_host::PluginParameter>,
    asked_for_a_rescan: bool,
    observe_vendor_calls: Option<Box<dyn Fn() + Send + Sync>>,
) -> (EnginePlugins, Arc<SharedHostedPlugin>) {
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Rescan Fixture", vec![], false);
    wrapper.set_engine_owned_command_fixture_parameters(parameters);
    if let Some(observe) = observe_vendor_calls {
        wrapper.observe_engine_owned_command_fixture_vendor_calls(observe);
    }
    if asked_for_a_rescan {
        wrapper
            .engine_owned_command_fixture_host_state()
            .mark_parameters_rescan();
    }

    let runtime = Arc::new(SharedHostedPlugin::new(wrapper.into()));
    let mut map = HashMap::new();
    map.insert(
        "inst-1".to_string(),
        EnginePluginInstanceData {
            engine_plugin_id: 11,
            runtime: Arc::clone(&runtime),
            name: "Rescan Fixture".to_string(),
            parameters: vec![fixture_parameter(1)],
            has_gui: false,
            chain_kind: DeviceKind::Effect,
            parameter_events: None,
            load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
        },
    );

    (Arc::new(Mutex::new(map)), runtime)
}

pub(super) fn cached_ids(engine_plugins: &EnginePlugins, instance_id: &str) -> Vec<u32> {
    engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .get(instance_id)
        .expect("the instance is in the map")
        .parameters
        .iter()
        .map(|parameter| parameter.id)
        .collect()
}

/// The hints are process-wide, so every test here that raises one, sweeps on
/// it or asserts it takes the shared guard first.
pub(super) fn main_thread_callback_hint_guard() -> std::sync::MutexGuard<'static, ()> {
    crate::host::hint_test_support::guard()
}

/// One engine-owned instance in a real map, whose fixture has already
/// raised `clap_host.request_callback` exactly as a plugin's own callback
/// would: flag recorded, process-wide hint raised.
pub(super) fn main_thread_callback_fixture() -> (EnginePlugins, Arc<SharedHostedPlugin>) {
    let wrapper = ClapWrapper::new_engine_owned_command_fixture("Callback Fixture", vec![], false);
    wrapper
        .engine_owned_command_fixture_host_state()
        .mark_main_thread_callback_requested();

    engine_plugins_for_callback_fixture(wrapper)
}

pub(super) fn engine_plugins_for_callback_fixture(
    wrapper: ClapWrapper,
) -> (EnginePlugins, Arc<SharedHostedPlugin>) {
    let entry = callback_fixture_entry(wrapper, 11);
    let runtime = Arc::clone(&entry.runtime);
    let map = HashMap::from([("inst-1".to_string(), entry)]);
    (Arc::new(Mutex::new(map)), runtime)
}

pub(super) fn callback_fixture_entry(
    wrapper: ClapWrapper,
    engine_plugin_id: usize,
) -> EnginePluginInstanceData {
    EnginePluginInstanceData {
        engine_plugin_id,
        runtime: Arc::new(SharedHostedPlugin::new(wrapper.into())),
        name: "Callback Fixture".to_string(),
        parameters: Vec::new(),
        has_gui: false,
        chain_kind: DeviceKind::Effect,
        parameter_events: None,
        load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
    }
}

/// Whether the fixture still holds an unserviced ask, read once every other
/// handle to it has gone.
pub(super) fn ask_still_pending(
    engine_plugins: EnginePlugins,
    runtime: Arc<SharedHostedPlugin>,
) -> bool {
    drop(engine_plugins);
    let runtime = Arc::try_unwrap(runtime)
        .unwrap_or_else(|_| panic!("the test holds the last handle to the fixture runtime"));
    match runtime.into_inner() {
        daw_plugin_host::HostedRuntime::Clap(wrapper) => wrapper
            .engine_owned_command_fixture_host_state()
            .take_main_thread_callback_requested(),
        daw_plugin_host::HostedRuntime::Vst3(_) => {
            panic!("the VST3 backend has no command fixture")
        }
    }
}
