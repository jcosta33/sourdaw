use super::scan_budget::{
    ScanFingerprints, MAX_REPORTED_CANDIDATE_ERRORS, MAX_SCAN_ERROR_TEXT_BYTES,
    SCANNED_PLUGIN_KEY_CAPACITY, TRUNCATED_SCAN_ERROR_MARKER,
};
use crate::host::plugin_registry_store::plugin_file_path;
use crate::host::plugin_registry_store::CompletedScanScope;
use crate::host::plugin_registry_store::PluginRegistryStore;
use crate::host::plugin_registry_store::ScanRow;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::host::plugin_scan_worker;
use crate::host::plugin_scan_worker::ScanFailure;
use crate::state::AppState;
use crate::state::PluginRegistryEntry;
use daw_plugin_host::pinned_directory::EntryKind;
use daw_plugin_host::pinned_directory::PinRefusal;
use daw_plugin_host::pinned_directory::PinnedDirectory;
use daw_plugin_host::scanner;
use daw_plugin_host::scanner::PluginFormat;
use daw_plugin_host::scanner::ScannedDescriptor;
use daw_plugin_host::scanner::ScannedInstance;
use daw_plugin_host::scanner::ScannedPlugin;
use std::collections::HashMap;
use std::collections::HashSet;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;

/// The one keying rule, so the in-memory lookup table and the persisted
/// registry cannot come to disagree about which keys resolve a plugin — or
/// about which file's fingerprint stands beside them.
pub(crate) fn key_scanned_plugins(
    plugins: &[ScannedPlugin],
    fingerprints: &ScanFingerprints,
) -> Vec<ScanRow> {
    let claimed_primary_keys: HashSet<&str> =
        plugins.iter().map(|plugin| plugin.id.as_str()).collect();
    let mut claimed_descriptor_keys = HashSet::new();

    plugins
        .iter()
        .map(|plugin| {
            let mut keys = Vec::with_capacity(SCANNED_PLUGIN_KEY_CAPACITY);
            keys.push(plugin.id.clone());
            let takes_descriptor_key = !plugin.descriptor_id.is_empty()
                && !claimed_primary_keys.contains(plugin.descriptor_id.as_str())
                && claimed_descriptor_keys.insert(plugin.descriptor_id.clone());
            if takes_descriptor_key {
                keys.push(plugin.descriptor_id.clone());
            }
            debug_assert!(
                keys.len() <= SCANNED_PLUGIN_KEY_CAPACITY,
                "the registry row cap multiplies by SCANNED_PLUGIN_KEY_CAPACITY, so a plugin \
                 keyed more times than that writes rows the reader will refuse"
            );
            ScanRow {
                keys,
                plugin: plugin.clone(),
                fingerprint: fingerprints.get(&plugin.path).copied(),
            }
        })
        .collect()
}

/// Build the lookup table `load_plugin` resolves against, under
/// [`key_scanned_plugins`]'s keys.
///
/// Each entry carries the fingerprint the scan took of its file while reading
/// it — the same value `persist` writes — and a load compares the file against
/// it before it opens anything.
pub(crate) fn index_scanned_plugins(
    plugins: &[ScannedPlugin],
    fingerprints: &ScanFingerprints,
) -> HashMap<String, PluginRegistryEntry> {
    key_scanned_plugins(plugins, fingerprints)
        .into_iter()
        .flat_map(|row| {
            let entry = PluginRegistryEntry::from_scanned(&row.plugin, row.fingerprint);
            row.keys.into_iter().map(move |key| (key, entry.clone()))
        })
        .collect()
}

/// Replace the scanned roots' share of the registry with this scan's results.
///
/// Recovers a poisoned lock instead of skipping the write. Skipping it let the
/// scan report success with a full plugin list while the registry stayed as it
/// was, so every later `load_plugin` refused with "not found in registry. Run a
/// scan first" — for a scan the user had just run, with no way to tell the two
/// apart. The registry is a lookup table derived entirely from this scan's own
/// results, so no panic elsewhere can leave it in a state this rebuild does not
/// correct.
///
/// The same retention runs against the registry store's persisted view.
/// `persist` unions the live registry over that view rather than replacing it,
/// so a plugin this scan found gone would otherwise be written back out of the
/// view's own copy and survive its own uninstall forever.
pub(crate) fn publish_scan_results_in_registry(
    plugin_registry: &Mutex<HashMap<String, PluginRegistryEntry>>,
    registry_store: &PluginRegistryStore,
    authorized_paths: &[PathBuf],
    scanned_paths: &[PathBuf],
    scan_complete: bool,
    plugins: &[ScannedPlugin],
    fingerprints: &ScanFingerprints,
) {
    publish_scan_results_in_registry_with_present_paths(
        plugin_registry,
        registry_store,
        authorized_paths,
        scanned_paths,
        &[],
        scan_complete,
        plugins,
        fingerprints,
    );
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn publish_scan_results_in_registry_with_present_paths(
    plugin_registry: &Mutex<HashMap<String, PluginRegistryEntry>>,
    registry_store: &PluginRegistryStore,
    authorized_paths: &[PathBuf],
    scanned_paths: &[PathBuf],
    present_paths: &[PathBuf],
    scan_complete: bool,
    plugins: &[ScannedPlugin],
    fingerprints: &ScanFingerprints,
) {
    let scope = CompletedScanScope::with_present_paths(
        scan_complete,
        authorized_paths.to_vec(),
        scanned_paths.to_vec(),
        present_paths.to_vec(),
    );

    registry_store.apply_completed_scan_removals(scope.clone());

    let indexed = index_scanned_plugins(plugins, fingerprints);
    let mut registry = plugin_registry
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    registry.retain(|_, entry| scope.keeps(Path::new(&entry.path)));
    registry.extend(indexed);
}

/// Read the registry file into the in-memory registry, once per process.
///
/// On the blocking pool: hydration stats every persisted plugin file and
/// canonicalizes its path, and the async runtime's worker threads are not the
/// place to do that.
pub(crate) async fn hydrate_plugin_registry(state: &AppState) {
    let plugin_registry = Arc::clone(&state.plugin_registry);
    let registry_store = Arc::clone(&state.plugin_registry_store);
    if let Err(error) = tokio::task::spawn_blocking(move || {
        registry_store.hydrate_into(&plugin_registry, &PluginScanPolicy::production());
    })
    .await
    {
        eprintln!("[Plugin] Could not load the plugin scan registry: {error}");
    }
}

/// Write a completed scan's rows back to the registry file.
///
/// The scan's own results, not a snapshot of the in-memory registry: the row a
/// later scan reuses has to be the whole of what this scan learned, and the
/// registry holds only the columns activation reads. Rows this scan did not
/// produce — another root's, hydrated earlier — are already in the store's
/// persisted view and survive the union `persist` performs.
pub(crate) async fn persist_scanned_plugins(
    state: &AppState,
    plugins: &[ScannedPlugin],
    fingerprints: &ScanFingerprints,
) {
    let rows = key_scanned_plugins(plugins, fingerprints);
    let registry_store = Arc::clone(&state.plugin_registry_store);
    if let Err(error) = tokio::task::spawn_blocking(move || registry_store.persist(&rows)).await {
        eprintln!("[Plugin] Could not save the plugin scan registry: {error}");
    }
}

/// Milliseconds since the unix epoch, for a quarantine record's timestamp.
pub(crate) fn quarantine_timestamp_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// Quarantine `path` if `error` is a scan helper process failure — a crash or
/// a timeout, never a data-level refusal. Shared by the descriptor and
/// instance passes: a hung or crashed instance helper poisons a scan exactly
/// like a hung or crashed descriptor helper does, and both need the same
/// escape hatch or a single bad candidate can exhaust the whole scan's
/// deadline on every run.
pub(crate) fn quarantine_if_process_failure(
    registry_store: &PluginRegistryStore,
    path: &Path,
    error: &ScanFailure,
) {
    if error.is_process_failure() {
        registry_store.quarantine_failure(path, error.to_string(), quarantine_timestamp_ms());
    }
}

/// `text` cut to [`MAX_SCAN_ERROR_TEXT_BYTES`] on a character boundary, with
/// the marker appended when anything was cut.
pub(crate) fn bounded_scan_error_text(text: &str) -> String {
    if text.len() <= MAX_SCAN_ERROR_TEXT_BYTES {
        return text.to_string();
    }
    let kept = &text[..text.floor_char_boundary(MAX_SCAN_ERROR_TEXT_BYTES)];
    format!("{kept}{TRUNCATED_SCAN_ERROR_MARKER}")
}

/// The folder-walk, authorization, and candidate failures one scan reports:
/// each candidate's text bounded, the first [`MAX_REPORTED_CANDIDATE_ERRORS`]
/// by name and the rest counted.
pub(crate) struct CandidateErrors {
    pub(crate) errors: scanner::BoundedScanErrors,
}

impl Default for CandidateErrors {
    fn default() -> Self {
        Self {
            errors: scanner::BoundedScanErrors::new(MAX_REPORTED_CANDIDATE_ERRORS),
        }
    }
}

impl CandidateErrors {
    /// A candidate whose helper failed, its failure text bounded.
    pub(crate) fn record(&mut self, path: &Path, error: &ScanFailure) {
        self.push(|| {
            format!(
                "{}: {}",
                path.display(),
                bounded_scan_error_text(&error.to_string())
            )
        });
    }

    /// A candidate that changed while the helper read it.
    pub(crate) fn record_changed_file(&mut self, path: &Path) {
        self.push(|| {
            format!(
                "{}: the file changed while it was being scanned, so none of its plugins were recorded. Scan again once it has finished changing.",
                path.display()
            )
        });
    }

    /// Shared walk error sink so walk rows stop allocating and formatting at
    /// [`MAX_REPORTED_CANDIDATE_ERRORS`].
    pub(crate) fn walk_errors_mut(&mut self) -> &mut scanner::BoundedScanErrors {
        &mut self.errors
    }

    /// A candidate whose parent directory, entry identity, or bundle module
    /// failed verification between the walk and the helper/reuse step.
    pub(crate) fn record_binding_refusal(&mut self, path: &Path, refusal: &PinRefusal) {
        self.push(|| scanner::open_refusal_row(path, refusal));
    }

    /// The row is built only when it will be reported.
    pub(crate) fn push(&mut self, row: impl FnOnce() -> String) {
        self.errors.push(row);
    }

    /// The entries in report order, the omitted count last.
    pub(crate) fn into_entries(self) -> impl Iterator<Item = String> {
        let (reported, omitted) = self.errors.into_parts();
        let summary = match omitted {
            0 => None,
            1 => Some("1 more plugin scan error was not listed".to_string()),
            omitted => Some(format!("{omitted} more plugin scan errors were not listed")),
        };
        reported.into_iter().chain(summary)
    }
}

pub(crate) fn verify_optional_bundle_member(
    pinned_bundle: &PinnedDirectory,
    bundle_root: &Path,
    member: &Path,
) -> Result<(), PinRefusal> {
    let rel = member
        .strip_prefix(bundle_root)
        .map_err(|_| PinRefusal::Moved)?;
    pinned_bundle.verify_optional_relative_non_link_path(rel)
}

/// Re-bind a walked candidate to its authorized parent directory, entry
/// identity, and (for bundle directories) non-link metadata/module paths before
/// reading, reusing, or publishing it.
pub(crate) fn bind_scan_candidate(
    candidate: &scanner::ScanCandidate,
    wire_name: &str,
) -> Result<PinnedDirectory, PinRefusal> {
    let pinned_parent = candidate.bind()?;
    if candidate.entry_kind == EntryKind::Directory {
        let name = candidate.path.file_name().ok_or(PinRefusal::NotCanonical)?;
        let pinned_bundle = pinned_parent.open_child_named(name)?;

        match candidate.format {
            PluginFormat::Vst3 => {
                for info_path in daw_plugin_host::vst3_module::module_info_paths(&candidate.path) {
                    verify_optional_bundle_member(&pinned_bundle, &candidate.path, &info_path)?;
                }
                #[cfg(target_os = "macos")]
                {
                    pinned_bundle
                        .verify_optional_relative_non_link_path(Path::new("Contents/Info.plist"))?;
                    if let Ok(exe) =
                        daw_plugin_host::vst3_module::macos_executable_path(&candidate.path)
                    {
                        verify_optional_bundle_member(&pinned_bundle, &candidate.path, &exe)?;
                    }
                }
                #[cfg(windows)]
                {
                    if let Ok(paths) = daw_plugin_host::vst3_module::windows_module_paths(
                        &candidate.path,
                        std::env::consts::ARCH,
                    ) {
                        for module_path in paths {
                            verify_optional_bundle_member(
                                &pinned_bundle,
                                &candidate.path,
                                &module_path,
                            )?;
                        }
                    }
                }
                #[cfg(target_os = "linux")]
                {
                    if let Ok(Some(module_path)) = daw_plugin_host::vst3_module::linux_module_path(
                        &candidate.path,
                        std::env::consts::ARCH,
                    ) {
                        verify_optional_bundle_member(
                            &pinned_bundle,
                            &candidate.path,
                            &module_path,
                        )?;
                    }
                }
            }
            PluginFormat::Clap => {
                #[cfg(target_os = "macos")]
                if let Ok(exe) = scanner::clap_bundle_executable_path(&candidate.path) {
                    verify_optional_bundle_member(&pinned_bundle, &candidate.path, &exe)?;
                }
            }
            PluginFormat::Vst2 | PluginFormat::AudioUnit => {}
        }

        if let Some(module) = plugin_file_path(&candidate.path, wire_name) {
            if module != candidate.path {
                let rel = module
                    .strip_prefix(&candidate.path)
                    .map_err(|_| PinRefusal::Moved)?;
                pinned_bundle.verify_relative_non_link_path(rel)?;
            }
        }
    }
    Ok(pinned_parent)
}

/// Apply one instance-pass outcome to its descriptor row.
///
/// Success fills in parameters and capabilities. Failure always leaves the
/// `parameter_metadata_reason` fallback — the candidate's descriptor has
/// already been published into `plugins` for this scan regardless of how the
/// instance pass went, so that row still needs a reason for its missing
/// capability fields — and additionally quarantines `path` when the failure
/// is a process failure (a crash or a timeout), the same escape hatch the
/// descriptor pass already has: an instance helper that hangs or crashes is
/// exactly as capable of poisoning every future scan of this candidate as a
/// descriptor helper that does.
///
/// A response-write refusal gets its own reason rather than the generic
/// fallback: there the plugin answered and the helper failed writing the
/// answer down, so the generic text would read as the plugin's silence
/// (#3866).
pub(crate) fn apply_instance_scan_result(
    descriptor: &mut ScannedDescriptor,
    instance: Result<ScannedInstance, ScanFailure>,
    registry_store: &PluginRegistryStore,
    path: &Path,
) {
    match instance {
        Ok(instance) => {
            descriptor.parameters = Some(instance.parameters);
            descriptor.capabilities = Some(instance.capabilities);
        }
        Err(error) => {
            quarantine_if_process_failure(registry_store, path, &error);
            descriptor.parameter_metadata_reason = Some(if error.is_response_limit_refusal() {
                plugin_scan_worker::response_limit_metadata_reason()
            } else {
                scanner::PARAMETER_METADATA_UNAVAILABLE_REASON.to_string()
            });
        }
    }
}

/// Why a bundle's remaining plugins were not inspected once one of them took
/// the scan helper down.
pub(crate) const SIBLING_INSPECTION_STOPPED_REASON: &str = "Inspection stopped because another plugin in the same file crashed, timed out or broke the scan helper, so the file is quarantined.";

/// The descriptor helper's answer, held to the caps the helper itself
/// enforces. The helper runs the untrusted binary, so its own checks are not
/// evidence about what it sent. A violation is a data refusal, never a
/// quarantine.
pub(crate) fn validated_bundle(
    format: PluginFormat,
    answer: Result<Vec<ScannedDescriptor>, ScanFailure>,
) -> Result<Vec<ScannedDescriptor>, ScanFailure> {
    let bundle = answer?;
    scanner::validate_scanned_bundle(format, &bundle)
        .map_err(|error| ScanFailure::Refused(error.to_string()))?;
    Ok(bundle)
}

/// [`validated_bundle`] for the instance helper's answer.
pub(crate) fn validated_instance(
    format: PluginFormat,
    answer: Result<ScannedInstance, ScanFailure>,
) -> Result<ScannedInstance, ScanFailure> {
    let instance = answer?;
    scanner::validate_scanned_instance(format, &instance)
        .map_err(|error| ScanFailure::Refused(error.to_string()))?;
    Ok(instance)
}
