use super::super::plugin_error::PluginCommandError;
use crate::host::plugin_registry_store::plugin_file_path;
use crate::host::plugin_registry_store::FileFingerprint;
use crate::host::plugin_registry_store::PluginRegistryStore;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::host::plugin_scan_policy::ScanPathRefusal;
use crate::state::PluginRegistryEntry;
#[cfg(test)]
use daw_engine::timeline::DeviceKind;
use std::collections::HashMap;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Mutex;

pub(crate) fn read_registry_entry(
    plugin_registry: &Mutex<HashMap<String, PluginRegistryEntry>>,
    plugin_id: &str,
) -> Option<PluginRegistryEntry> {
    // Recovered, not refused, for the same reason the publisher recovers:
    // the registry is a lookup table rebuilt wholesale by every scan, so a
    // panic elsewhere leaves no state a reader must distrust. Refusing here
    // meant a poisoned lock let the scan publish while every later load
    // failed forever with a lock error the user could do nothing about.
    plugin_registry
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(plugin_id)
        .cloned()
}

/// A registry entry a load may open, and the fingerprint its file had when it
/// was vetted.
///
/// The fingerprint is not optional here, which is the point of the type: every
/// route out of [`resolve_registry_entry`] has just compared the file against a
/// fingerprint or taken a fresh one, and the load compares it once more
/// immediately before the plugin's code is opened
/// ([`construct_runtime_on_ui_thread`]).
///
/// A load records the one it opened on the instance it creates
/// (`EnginePluginInstanceData::load_resolution`), so an offline render that
/// rebuilds the instance opens the very file the load vetted, re-vetted against
/// the same fingerprint, rather than resolving the plugin by name again.
#[derive(Clone, Debug)]
pub(crate) struct VettedRegistryEntry {
    pub(crate) entry: PluginRegistryEntry,
    pub(crate) fingerprint: FileFingerprint,
}

#[cfg(test)]
impl VettedRegistryEntry {
    /// A resolution for a test record no load produced: a CLAP effect at a path
    /// nothing exists at, so any construction from it is refused by the vetting.
    pub(crate) fn fixture() -> Self {
        Self {
            entry: PluginRegistryEntry {
                path: "/nonexistent/Fixture.clap".to_string(),
                stable_id: "fixture".to_string(),
                descriptor_id: "com.sourdaw.fixture".to_string(),
                format: "clap".to_string(),
                name: "Fixture".to_string(),
                num_inputs: 2,
                num_outputs: 2,
                has_custom_ui: false,
                capability_metadata_reason: None,
                chain_kind: DeviceKind::Effect,
                scanned_fingerprint: None,
            },
            fingerprint: FileFingerprint {
                size_bytes: 0,
                modified_ms: 0,
                identity: crate::host::plugin_registry_store::FileIdentity { device: 0, file: 0 },
            },
        }
    }
}

/// The policy-authorized path of a plugin, after authorizing the file inside
/// it that a loader opens as well.
///
/// The second check is not redundant with the first. The policy refuses a path
/// with a symlink component, and a bundle directory with no symlink in its own
/// path can still hold a module that is one — and the module is the file that
/// is opened.
pub(crate) fn authorize_plugin_file(
    scan_policy: &PluginScanPolicy,
    path: &Path,
    format: &str,
) -> Result<PathBuf, ScanPathRefusal> {
    let authorized = scan_policy.authorize_scan_root(path)?;
    if let Some(module) = plugin_file_path(&authorized, format) {
        if module != authorized {
            scan_policy.authorize_scan_root(&module)?;
        }
    }
    Ok(authorized)
}

/// Refuse a load of a binary the registry quarantines, under the path the
/// registry names it by or the path the policy resolved it to.
///
/// Every load path asks, because quarantine is a safety control: a binary
/// whose scan helper crashed or hung is never opened in this process, and the
/// only route back is the scan that retries quarantined plugins, which clears
/// the record before its helper runs. Quarantine keys are the candidate path's
/// display string, the same string a row stores as its path.
pub(crate) fn refuse_if_quarantined(
    registry_store: &PluginRegistryStore,
    name: &str,
    registry_path: &Path,
    authorized: Option<&Path>,
) -> Result<(), PluginCommandError> {
    let quarantine = registry_store
        .quarantine_in_force(registry_path)
        .or_else(|| {
            authorized
                .filter(|authorized| *authorized != registry_path)
                .and_then(|authorized| registry_store.quarantine_in_force(authorized))
        });
    match quarantine {
        None => Ok(()),
        Some(quarantine) => Err(PluginCommandError::Quarantined {
            name: name.to_string(),
            path: quarantine.path,
            reason: quarantine.reason,
        }),
    }
}

/// The registry, recovered rather than refused when poisoned — see
/// [`read_registry_entry`].
pub(crate) fn lock_registry(
    plugin_registry: &Mutex<HashMap<String, PluginRegistryEntry>>,
) -> std::sync::MutexGuard<'_, HashMap<String, PluginRegistryEntry>> {
    plugin_registry
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}
