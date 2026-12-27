//! Registry store test roots and scanned-plugin row fixtures.

use super::*;

pub(in crate::host::plugin_registry_store) struct TestRegistryRoot {
    pub(in crate::host::plugin_registry_store) root: PathBuf,
}

impl TestRegistryRoot {
    pub(in crate::host::plugin_registry_store) fn create(test_name: &str) -> Self {
        let unique_suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock should be after unix epoch")
            .as_nanos();
        // Canonical, because the scan policy refuses any path with a
        // symlink component and the platform temp directory reaches through
        // one on macOS. An uncanonicalized fixture makes every hydration
        // refuse for the wrong reason, which reads as a passing staleness
        // test that never checked staleness.
        let root = fs::canonicalize(std::env::temp_dir())
            .expect("the temp directory should resolve")
            .join(format!(
                "sourdaw-{test_name}-{}-{unique_suffix}",
                std::process::id()
            ));
        fs::create_dir_all(root.join("plugins")).expect("test plugin root should be created");
        Self { root }
    }

    /// A policy that authorizes this test's plugin directory and nothing
    /// else — the platform defaults are the user's real plugin folders, and
    /// no test may write into those.
    pub(in crate::host::plugin_registry_store) fn scan_policy(&self) -> PluginScanPolicy {
        PluginScanPolicy::with_allowed_roots(vec![self.root.join("plugins")])
    }

    pub(in crate::host::plugin_registry_store) fn store(&self) -> PluginRegistryStore {
        PluginRegistryStore::at(self.root.join(REGISTRY_FILE_NAME))
    }

    pub(in crate::host::plugin_registry_store) fn write_plugin_file(
        &self,
        file_name: &str,
        contents: &[u8],
    ) -> PathBuf {
        let path = self.root.join("plugins").join(file_name);
        fs::write(&path, contents).expect("test plugin file should be written");
        path
    }
}

impl Drop for TestRegistryRoot {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

/// A fully inspected scan result: an instance was created, so `parameters`
/// is an answer and there is no parameter reason.
pub(in crate::host::plugin_registry_store) fn scanned_plugin(
    path: &Path,
    stable_id: &str,
) -> ScannedPlugin {
    ScannedPlugin {
        id: stable_id.to_string(),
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
    }
}

/// One scan row per `(key, plugin)` pair, the shape `persist` takes.
pub(in crate::host::plugin_registry_store) fn rows_for(
    plugins: Vec<(&str, ScannedPlugin)>,
) -> Vec<ScanRow> {
    plugins
        .into_iter()
        .map(|(key, plugin)| ScanRow {
            keys: vec![key.to_string()],
            fingerprint: scanned_file_fingerprint(&plugin),
            plugin,
        })
        .collect()
}

pub(in crate::host::plugin_registry_store) fn one_row(
    path: &Path,
    stable_id: &str,
) -> Vec<ScanRow> {
    rows_for(vec![(stable_id, scanned_plugin(path, stable_id))])
}

/// The scope of a completed scan of the whole test plugin folder that
/// found nothing in it.
pub(in crate::host::plugin_registry_store) fn removing_every_row_under(
    test_root: &TestRegistryRoot,
) -> CompletedScanScope {
    CompletedScanScope::new(true, vec![test_root.root.join("plugins")], Vec::new())
}

/// The scope of a partial scan that scanned no path any row names.
pub(in crate::host::plugin_registry_store) fn removing_nothing() -> CompletedScanScope {
    CompletedScanScope::new(false, Vec::new(), Vec::new())
}
