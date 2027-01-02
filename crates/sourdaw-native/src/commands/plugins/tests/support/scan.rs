use super::super::super::*;
use crate::host::plugin_registry_store::plugin_file_fingerprint;
use crate::host::plugin_registry_store::scanned_file_fingerprint;
use crate::host::plugin_registry_store::PluginRegistryStore;
use crate::host::plugin_registry_store::ScanRow;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::host::plugin_scan_worker::ScanFailure;
use crate::host::plugin_window::NoWindowHost;
use crate::host::plugin_window::PluginWindowHost;
use crate::state::AppState;
use crate::state::PluginRegistryEntry;
use daw_core::PluginId;
use daw_core::PluginInstanceId;
use daw_plugin_host::scanner;
use daw_plugin_host::scanner::PluginFormat;
use daw_plugin_host::scanner::ScanResult;
use daw_plugin_host::scanner::ScannedDescriptor;
use daw_plugin_host::scanner::ScannedInstance;
use daw_plugin_host::scanner::ScannedPlugin;
use daw_plugin_host::ClapWrapper;
use daw_plugin_host::HostedRuntime;
use daw_plugin_host::ProcessMode;
use std::collections::HashMap;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;

/// `PLUGIN_SCAN_PERMIT` is process-global and maps contention to the
/// in-band "Plugin scan already in progress" error, which a scan test
/// running beside another would misread as its own behaviour under the
/// parallel harness — so every test that reaches the permit serializes
/// through this lock for its full duration.
pub(crate) static SCAN_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(crate) fn unique_temp_scan_root(test_name: &str) -> PathBuf {
    let unique_suffix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock should be after unix epoch")
        .as_nanos();
    std::env::temp_dir().join(format!(
        "sourdaw-{test_name}-{}-{unique_suffix}",
        std::process::id()
    ))
}

/// A real temporary directory, resolved. The system temp directory reaches
/// these tests through `/var`, which is a symlink on macOS — and the scan
/// policy refuses any path with a symlink component, so an unresolved temp
/// root is refused before the ordering it is meant to exercise is reached.
pub(crate) fn created_temp_scan_root(test_name: &str) -> PathBuf {
    let root = unique_temp_scan_root(test_name);
    std::fs::create_dir_all(&root).expect("temp scan root should be created");
    std::fs::canonicalize(&root).expect("a directory that was just created resolves")
}

/// A real plugin folder for the load-path tests: every registry entry a
/// load resolves is vetted against the file it names, through a scan policy,
/// before anything is constructed. So the rows these tests publish name
/// real files under a canonical temp root, and the load is handed a policy
/// over exactly that root — the platform defaults are the developer's real
/// plugin folders, which no test may depend on or write into.
pub(crate) struct LoadFixtureRoot {
    pub(crate) root: PathBuf,
}

impl LoadFixtureRoot {
    pub(crate) fn create(test_name: &str) -> Self {
        Self {
            root: created_temp_scan_root(test_name),
        }
    }

    pub(crate) fn scan_policy(&self) -> PluginScanPolicy {
        PluginScanPolicy::with_allowed_roots(vec![self.root.clone()])
    }

    /// A file under the root named like `fake_path`'s last component,
    /// with contents of its own so no two fixtures share a fingerprint.
    pub(crate) fn plugin_file(&self, fake_path: &str) -> String {
        let file_name = Path::new(fake_path)
            .file_name()
            .expect("a fixture path names a file");
        let path = self.root.join(file_name);
        std::fs::write(&path, format!("plugin bytes for {}", path.display()))
            .expect("the fixture plugin file should be written");
        path.display().to_string()
    }

    /// Publish scanned rows the way a completed scan does, each moved onto
    /// a real file first so the scan's fingerprint is a real one.
    pub(crate) fn publish(
        &self,
        state: &AppState,
        plugins: &[ScannedPlugin],
    ) -> Vec<ScannedPlugin> {
        let plugins: Vec<ScannedPlugin> = plugins
            .iter()
            .map(|plugin| ScannedPlugin {
                path: self.plugin_file(&plugin.path),
                ..plugin.clone()
            })
            .collect();
        publish_scan_results_in_registry(
            &state.plugin_registry,
            &state.plugin_registry_store,
            &[],
            &[],
            true,
            &plugins,
            &fixture_fingerprints(&plugins),
        );
        plugins
    }

    /// Insert a registry row directly, moved onto a real file and carrying
    /// that file's fingerprint, as a scan would have recorded it. Returns
    /// the row's path.
    pub(crate) fn insert_entry(
        &self,
        state: &AppState,
        key: impl Into<String>,
        entry: PluginRegistryEntry,
    ) -> String {
        let path = self.plugin_file(&entry.path);
        let scanned_fingerprint = plugin_file_fingerprint(Path::new(&path), &entry.format);
        assert!(
            scanned_fingerprint.is_some(),
            "a fixture file that was just written must fingerprint"
        );
        state
            .plugin_registry
            .lock()
            .expect("plugin registry lock should be available")
            .insert(
                key.into(),
                PluginRegistryEntry {
                    path: path.clone(),
                    scanned_fingerprint,
                    ..entry
                },
            );
        path
    }
}

/// The fingerprints a scan would have taken of these plugins' files while
/// reading them: for a fixture, the files as they stand now.
pub(crate) fn fixture_fingerprints(plugins: &[ScannedPlugin]) -> ScanFingerprints {
    plugins
        .iter()
        .filter_map(|plugin| {
            scanned_file_fingerprint(plugin).map(|fingerprint| (plugin.path.clone(), fingerprint))
        })
        .collect()
}

impl Drop for LoadFixtureRoot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// The rescan a load of an unchanged plugin file must never reach.
pub(crate) fn unexpected_rescan(
    _format: &str,
    path: &Path,
    _plugin_id: &str,
    _descriptor_id: &str,
) -> Result<ScannedPlugin, RescanFailure> {
    panic!(
        "an unchanged plugin file must load without a rescan, but {} was rescanned",
        path.display()
    )
}

// ── Vetting a registry entry before its file is opened ──

/// What a vetting test observed, in the order it happened: each rescan
/// with the path it was handed, and each construction with the path the
/// runtime would have opened.
pub(crate) type VettingLog = Arc<Mutex<Vec<(&'static str, String)>>>;

pub(crate) fn vetting_log() -> VettingLog {
    Arc::new(Mutex::new(Vec::new()))
}

pub(crate) fn logged(log: &VettingLog, event: &str) -> usize {
    log.lock()
        .expect("vetting log")
        .iter()
        .filter(|(logged, _)| *logged == event)
        .count()
}

/// A rescan double that records its call and answers with the plugin the
/// file now declares, at the path it was handed — which is what
/// `rescan_plugin_file` returns.
pub(crate) fn recording_rescan(log: &VettingLog, answer: Result<(), String>) -> impl PluginRescan {
    recording_rescan_failing(log, answer.map_err(RescanFailure::Verdict))
}

/// [`recording_rescan`] with a failure of either kind, so a test can have
/// the helper time out rather than refuse.
pub(crate) fn recording_rescan_failing(
    log: &VettingLog,
    answer: Result<(), RescanFailure>,
) -> impl PluginRescan {
    let log = Arc::clone(log);
    move |format: &str, path: &Path, plugin_id: &str, descriptor_id: &str| {
        log.lock()
            .expect("vetting log")
            .push(("rescan", path.display().to_string()));
        answer.map(|()| ScannedPlugin {
            id: plugin_id.to_string(),
            name: "Rescanned Reverb".to_string(),
            format: format.to_string(),
            path: path.display().to_string(),
            descriptor_id: descriptor_id.to_string(),
            ..scanned(plugin_id, descriptor_id, format)
        })
    }
}

/// A construction double that records the path it was handed and returns
/// an activated fixture runtime.
pub(crate) fn recording_construction(log: &VettingLog) -> impl RuntimeConstructor {
    let log = Arc::clone(log);
    move |_backend: HostBackend,
          path: &str,
          _descriptor_id: &str,
          _sample_rate: f64,
          _mode: ProcessMode| {
        log.lock()
            .expect("vetting log")
            .push(("construct", path.to_string()));
        Ok(HostedRuntime::from(
            ClapWrapper::new_engine_owned_command_fixture("Vetted Fixture", Vec::new(), false),
        ))
    }
}

pub(crate) fn load_vetted(
    plugins: &LoadFixtureRoot,
    state: &AppState,
    windows_host: &dyn PluginWindowHost,
    log: &VettingLog,
    rescan: impl PluginRescan,
) -> Result<PluginInstance, String> {
    crate::block_on_test(load_plugin_with_backend(
        PluginId("aaaa1111".to_string()),
        PluginInstanceId(format!("vetted-instance-{}", logged(log, "construct"))),
        windows_host,
        state,
        plugins.scan_policy(),
        rescan,
        recording_construction(log),
    ))
    .map_err(|error| error.to_string())
}

pub(crate) fn a_helper_timeout() -> RescanFailure {
    RescanFailure::from(ScanFailure::TimedOut)
}

/// Load by an explicit registry key, for a test that addresses one plugin
/// under more than one of its keys.
pub(crate) fn load_vetted_by_key(
    plugins: &LoadFixtureRoot,
    state: &AppState,
    plugin_id: &str,
    log: &VettingLog,
    rescan: impl PluginRescan,
) -> Result<PluginInstance, String> {
    crate::block_on_test(load_plugin_with_backend(
        PluginId(plugin_id.to_string()),
        PluginInstanceId(format!("vetted-instance-{}", logged(log, "construct"))),
        &NoWindowHost,
        state,
        plugins.scan_policy(),
        rescan,
        recording_construction(log),
    ))
    .map_err(|error| error.to_string())
}

pub(crate) fn fake_successful_descriptor_scan(
    _format: PluginFormat,
    _path: &Path,
    _timeout: Duration,
) -> Result<Vec<ScannedDescriptor>, ScanFailure> {
    Ok(vec![descriptor("com.vendor.recovered")])
}

pub(crate) fn fake_successful_instance_scan(
    _format: PluginFormat,
    _path: &Path,
    _plugin_id: &str,
    _timeout: Duration,
) -> Result<ScannedInstance, ScanFailure> {
    Ok(scanner::ScannedInstance::default())
}

/// Every call one fake scan backend saw: the candidate it was asked
/// about, and the bound the walk handed it.
pub(crate) type ScanCallLog = Arc<Mutex<Vec<(PathBuf, Duration)>>>;

pub(crate) fn scan_call_log() -> ScanCallLog {
    Arc::new(Mutex::new(Vec::new()))
}

pub(crate) fn record_scan_call(log: &ScanCallLog, path: &Path, timeout: Duration) {
    log.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .push((path.to_path_buf(), timeout));
}

pub(crate) fn scan_calls_for(log: &ScanCallLog, path: &Path) -> usize {
    log.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .iter()
        .filter(|(called_path, _)| called_path == path)
        .count()
}

// ── Reuse of unchanged rows: a scan re-inspects what changed ────────────

/// A budget no fake backend can exhaust, so a reuse test observes reuse
/// rather than a walk running out of time.
pub(crate) const UNCONSTRAINED_SCAN_BUDGET: ScanBudget = ScanBudget {
    walk: Duration::from_secs(30),
    candidate: Duration::from_millis(100),
    chunk_candidates: MAX_SCAN_CANDIDATES,
};

/// App state whose registry store is a real file, so a second scan in one
/// test meets the rows the first scan persisted. `AppState::default` is
/// deliberately file-less and can carry nothing between scans.
pub(crate) fn state_with_registry_file(root: &Path) -> AppState {
    AppState {
        plugin_registry_store: Arc::new(PluginRegistryStore::at(root.join("plugin-registry.json"))),
        ..AppState::default()
    }
}

/// The row a scanned VST3 bundle produces, as far as the module resolver
/// reads it: the bundle path and the format. Nothing else about a row
/// decides where its binary lives.
pub(crate) fn vst3_bundle_row(bundle: &Path) -> ScannedPlugin {
    ScannedPlugin {
        id: scanner::stable_id(bundle),
        name: "Vendor Reverb".to_string(),
        vendor: "Vendor".to_string(),
        format: "vst3".to_string(),
        category: "effect".to_string(),
        path: bundle.display().to_string(),
        version: "1.0.0".to_string(),
        descriptor_id: "com.vendor.bundled".to_string(),
        num_inputs: 2,
        num_outputs: 2,
        num_parameters: 0,
        has_custom_ui: true,
        parameters: Some(Vec::new()),
        parameter_metadata_reason: None,
        capability_metadata_reason: None,
    }
}

/// A descriptor whose identity is the file's own stem, so two fixture
/// plugins are two identities and neither deduplicates the other away.
pub(crate) fn descriptor_for(path: &Path) -> scanner::ScannedDescriptor {
    let stem = path
        .file_stem()
        .expect("a fixture plugin file has a stem")
        .to_string_lossy();
    descriptor(&format!("com.vendor.{stem}"))
}

/// A descriptor backend that records every call and answers from the path.
pub(crate) fn recording_descriptor_scan(
    log: ScanCallLog,
) -> impl Fn(PluginFormat, &Path, Duration) -> Result<Vec<ScannedDescriptor>, ScanFailure> + Send + 'static
{
    move |_format, path, timeout| {
        record_scan_call(&log, path, timeout);
        Ok(vec![descriptor_for(path)])
    }
}

/// An instance backend that records every call and answers successfully,
/// which is what makes a row eligible for reuse.
pub(crate) fn recording_instance_scan(
    log: ScanCallLog,
) -> impl Fn(PluginFormat, &Path, &str, Duration) -> Result<ScannedInstance, ScanFailure> + Send + 'static
{
    move |_format, path, _plugin_id, timeout| {
        record_scan_call(&log, path, timeout);
        Ok(ScannedInstance::default())
    }
}

pub(crate) fn scan_fixture_root(
    root: &Path,
    retry_quarantined: bool,
    state: &AppState,
    descriptor_calls: &ScanCallLog,
    instance_calls: &ScanCallLog,
) -> ScanResult {
    crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        retry_quarantined,
        PluginScanPolicy::with_allowed_roots(vec![root.to_path_buf()]),
        UNCONSTRAINED_SCAN_BUDGET,
        state,
        recording_descriptor_scan(Arc::clone(descriptor_calls)),
        recording_instance_scan(Arc::clone(instance_calls)),
    ))
    .expect("a scan over an authorized fixture root should succeed")
}

/// A VST3 descriptor backend that records every call and answers with the
/// name the caller chose, so a replaced row is visible in the result.
pub(crate) fn recording_vst3_descriptor_scan(
    log: ScanCallLog,
    name: &'static str,
) -> impl Fn(PluginFormat, &Path, Duration) -> Result<Vec<ScannedDescriptor>, ScanFailure> + Send + 'static
{
    move |_format, path, timeout| {
        record_scan_call(&log, path, timeout);
        let mut answered = descriptor("com.vendor.bundled");
        answered.format = "vst3".to_string();
        answered.name = Some(name.to_string());
        Ok(vec![answered])
    }
}

/// What the persisted registry still resolves on the next launch: a fresh
/// store over the same file, hydrated through the same policy. Nothing
/// carries over but what reached the disk, which is the property a row has
/// to have for a saved project to reopen.
pub(crate) fn registry_after_relaunch(root: &Path) -> HashMap<String, PluginRegistryEntry> {
    let registry = Mutex::new(HashMap::new());
    PluginRegistryStore::at(root.join("plugin-registry.json")).hydrate_into(
        &registry,
        &PluginScanPolicy::with_allowed_roots(vec![root.to_path_buf()]),
    );
    registry
        .into_inner()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

// ── Registry indexing: path hash primary, descriptor id secondary ───
//
// A plugin's persisted id is a hash of its file path, so moving or
// upgrading the plugin changes the id and a saved project stops resolving.
// The CLAP descriptor carries a path-independent id, which the scanner now
// keeps. Indexing under both means a project that recorded either one
// resolves — strictly additive: the path hash is inserted first and is never
// displaced, so nothing that resolves today stops resolving.

pub(crate) fn scanned(id: &str, descriptor_id: &str, format: &str) -> ScannedPlugin {
    ScannedPlugin {
        id: id.to_string(),
        name: format!("Plugin {id}"),
        vendor: "Vendor".to_string(),
        format: format.to_string(),
        category: "effect".to_string(),
        path: format!("/plugins/{id}.clap"),
        version: "1.0.0".to_string(),
        descriptor_id: descriptor_id.to_string(),
        num_inputs: 2,
        num_outputs: 2,
        num_parameters: 0,
        has_custom_ui: true,
        parameters: Some(vec![]),
        parameter_metadata_reason: None,
        capability_metadata_reason: None,
    }
}

/// A temp plugin folder, a registry file next to it, and a policy that
/// authorizes only that folder — the platform defaults are the developer's
/// real plugin directories and no test may write into those.
pub(crate) struct PersistedRegistryFixture {
    pub(crate) root: PathBuf,
}

impl PersistedRegistryFixture {
    pub(crate) fn create(test_name: &str) -> Self {
        // Canonical: the scan policy refuses any path with a symlink
        // component, and the platform temp directory reaches through one on
        // macOS. Left uncanonicalized, every hydration here would refuse for
        // that reason instead of the one under test.
        let root = std::fs::canonicalize(std::env::temp_dir())
            .expect("the temp directory should resolve")
            .join(
                unique_temp_scan_root(test_name)
                    .file_name()
                    .expect("the unique root should have a name"),
            );
        std::fs::create_dir_all(root.join("plugins"))
            .expect("test plugin folder should be created");
        Self { root }
    }

    pub(crate) fn scan_policy(&self) -> PluginScanPolicy {
        PluginScanPolicy::with_allowed_roots(vec![self.root.join("plugins")])
    }

    /// A store over the fixture's registry file. Called again for the next
    /// launch: nothing carries over but what reached the file.
    pub(crate) fn store(&self) -> PluginRegistryStore {
        PluginRegistryStore::at(self.root.join("plugin-registry.json"))
    }

    pub(crate) fn write_plugin_file(&self, file_name: &str, contents: &[u8]) -> PathBuf {
        let path = self.root.join("plugins").join(file_name);
        std::fs::write(&path, contents).expect("test plugin file should be written");
        path
    }

    pub(crate) fn persist(&self, plugin_id: &str, path: &Path) {
        let plugin = ScannedPlugin {
            id: plugin_id.to_string(),
            name: "Vendor Reverb".to_string(),
            vendor: "Vendor".to_string(),
            format: "clap".to_string(),
            category: "effect".to_string(),
            path: path.display().to_string(),
            version: "1.0.0".to_string(),
            descriptor_id: "com.vendor.reverb".to_string(),
            num_inputs: 2,
            num_outputs: 2,
            num_parameters: 0,
            has_custom_ui: true,
            parameters: Some(Vec::new()),
            parameter_metadata_reason: None,
            capability_metadata_reason: None,
        };
        self.store().persist(&[ScanRow {
            keys: vec![plugin_id.to_string()],
            fingerprint: scanned_file_fingerprint(&plugin),
            plugin,
        }]);
    }
}

impl Drop for PersistedRegistryFixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// The refusal a load of a quarantined `plugin_path` gives.
pub(crate) fn quarantined_refusal(name: &str, plugin_path: &Path, reason: &str) -> String {
    format!(
            "Plugin '{name}' at {} will not be loaded: a plugin scan quarantined it ({reason}). Retry quarantined plugins from the plugin scan settings once it has been fixed or updated.",
            plugin_path.display()
        )
}

pub(crate) fn descriptor(descriptor_id: &str) -> scanner::ScannedDescriptor {
    scanner::ScannedDescriptor {
        format: "clap".to_string(),
        name: Some(format!("Plugin {descriptor_id}")),
        vendor: "Vendor".to_string(),
        descriptor_id: descriptor_id.to_string(),
        version: "1.0.0".to_string(),
        category: "effect".to_string(),
        parameters: None,
        parameter_metadata_reason: None,
        capabilities: None,
    }
}
