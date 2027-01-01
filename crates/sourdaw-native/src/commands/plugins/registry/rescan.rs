use super::super::plugin_error::PluginCommandError;
use super::super::scan_run::remembering_scan_consumption;
use super::vetting::authorize_plugin_file;
use super::vetting::lock_registry;
use super::vetting::VettedRegistryEntry;
use crate::host::plugin_registry_store::plugin_file_fingerprint;
use crate::host::plugin_registry_store::FileFingerprint;
use crate::host::plugin_registry_store::InconclusiveOutcome;
use crate::host::plugin_registry_store::PluginRegistryStore;
use crate::host::plugin_registry_store::RescanAttempt;
use crate::host::plugin_registry_store::ScanRow;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::host::plugin_scan_worker;
use crate::host::plugin_scan_worker::ScanFailure;
use crate::state::PluginRegistryEntry;
use daw_plugin_host::scanner;
use daw_plugin_host::scanner::PluginFormat;
use daw_plugin_host::scanner::ScannedDescriptor;
use daw_plugin_host::scanner::ScannedPlugin;
use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

/// How long the one targeted rescan an activation miss or a changed registry
/// hit is allowed may run.
///
/// It is a single file through the same bounded child-process worker a full
/// scan uses, so this only has to cover one plugin's descriptor read — and it
/// is a user waiting on a plugin they asked for, not a background sweep.
pub(crate) const TARGETED_RESCAN_TIMEOUT: Duration = Duration::from_secs(10);

/// How long a load waits for another load's rescan of the same key.
///
/// The rescan it waits on is bounded by [`TARGETED_RESCAN_TIMEOUT`]; the
/// margin covers that rescan's fingerprinting and publish around the child
/// process, so a waiter never gives up on a rescan that is about to answer.
pub(crate) const RESCAN_WAIT_TIMEOUT: Duration =
    TARGETED_RESCAN_TIMEOUT.saturating_add(Duration::from_secs(2));

/// Why a targeted rescan did not produce a plugin.
///
/// Only a [`Self::Verdict`] is something the file said, and only a verdict may
/// be recorded against the plugin. [`Self::Inconclusive`] is the check not
/// finishing, which says nothing about the file.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RescanFailure {
    /// A descriptor refusal, no matching row, a crashed helper, a file that
    /// changed while it was read.
    Verdict(String),
    /// The check ran out of time before it could say.
    Inconclusive(String),
}

impl From<String> for RescanFailure {
    fn from(reason: String) -> Self {
        Self::Verdict(reason)
    }
}

impl From<ScanFailure> for RescanFailure {
    fn from(failure: ScanFailure) -> Self {
        match failure {
            ScanFailure::TimedOut => Self::Inconclusive(failure.to_string()),
            other => Self::Verdict(other.to_string()),
        }
    }
}

/// What one targeted rescan is asked to look at, and for whom.
pub(crate) struct TargetedRescan<'a> {
    /// The registry key the load asked for.
    pub(crate) plugin_id: &'a str,
    /// The file to rescan, before authorization.
    pub(crate) path: &'a Path,
    pub(crate) format: &'a str,
    /// The plugin's name as the last scan recorded it, for a refusal's text.
    pub(crate) name: &'a str,
    pub(crate) last_known_descriptor_id: &'a str,
    /// The path a vetted registry hit pointed at, whose rows the rescan
    /// replaces on success and removes on refusal. `None` for a miss, whose
    /// rescan only ever adds rows.
    pub(crate) replaces_rows_at: Option<&'a str>,
}

/// Run a granted targeted rescan and publish its outcome: the one body a miss
/// and a changed registry hit both go through.
///
/// The rescan reads the path the policy resolved and authorized, which is the
/// only path the checks actually looked at.
///
/// On success the requested key is published first, so the saved project
/// resolves; the plugin's own keys follow by the same rule
/// `key_scanned_plugins` follows. A miss adds them only where nothing else
/// already resolves, so nothing that resolves today stops resolving. A changed
/// hit replaces the rows that pointed at the file it rescanned, which are the
/// stale answers the rescan exists to correct. The requested key is carried
/// into the persisted row too: it is what the saved project actually recorded,
/// and dropping it would send the next launch back through this rescan.
///
/// On refusal a changed hit's stale rows leave the registry, so the next load
/// of any of them reaches the recorded refusal rather than the file. An
/// inconclusive rescan is not a refusal: this load is refused, but nothing is
/// recorded and a changed hit's stale rows stay, so the next load rescans —
/// once: a retry that times out too is recorded as a refusal.
/// Either way the attempt is settled last, once what it decided is visible:
/// settling is what wakes the loads waiting on this key.
pub(crate) fn rescan_and_publish(
    plugin_registry: &Mutex<HashMap<String, PluginRegistryEntry>>,
    registry_store: &PluginRegistryStore,
    scan_policy: &PluginScanPolicy,
    attempt: RescanAttempt<'_>,
    target: TargetedRescan<'_>,
    describe_refusal: impl FnOnce(&str) -> PluginCommandError,
    rescan: impl FnOnce(&str, &Path, &str, &str) -> Result<ScannedPlugin, RescanFailure>,
) -> Result<VettedRegistryEntry, PluginCommandError> {
    let rescanned = authorize_plugin_file(scan_policy, target.path, target.format)
        .map_err(|refusal| RescanFailure::Verdict(refusal.to_string()))
        .and_then(|authorized| rescan_holding_still(&authorized, &target, rescan));
    let (rescanned, fingerprint) = match rescanned {
        Ok(rescanned) => rescanned,
        Err(RescanFailure::Inconclusive(reason)) => {
            let path = target.path.display().to_string();
            let repeated = PluginCommandError::RescanTimedOutTwice {
                name: target.name.to_string(),
                path: path.clone(),
                reason: reason.clone(),
            };
            return Err(match attempt.inconclusive(repeated.to_string()) {
                InconclusiveOutcome::RetryAllowed => PluginCommandError::RescanDidNotFinish {
                    name: target.name.to_string(),
                    path,
                    reason,
                },
                InconclusiveOutcome::GaveUp => repeated,
            });
        }
        Err(RescanFailure::Verdict(reason)) => {
            let refusal = describe_refusal(&reason);
            if let Some(stale_path) = target.replaces_rows_at {
                lock_registry(plugin_registry).retain(|_, entry| entry.path != stale_path);
            }
            attempt.refuse(refusal.to_string());
            return Err(refusal);
        }
    };

    let entry = PluginRegistryEntry::from_scanned(&rescanned, Some(fingerprint));
    let mut keys = vec![target.plugin_id.to_string()];
    {
        let mut registry = lock_registry(plugin_registry);
        registry.insert(target.plugin_id.to_string(), entry.clone());
        for own_key in [&rescanned.id, &rescanned.descriptor_id] {
            if own_key.is_empty() || keys.contains(own_key) {
                continue;
            }
            let replaces = |held: &PluginRegistryEntry| {
                target
                    .replaces_rows_at
                    .is_some_and(|stale_path| held.path == stale_path)
            };
            match registry.get(own_key) {
                Some(held) if !replaces(held) => {}
                _ => {
                    registry.insert(own_key.clone(), entry.clone());
                    keys.push(own_key.clone());
                }
            }
        }
    }
    // Settled only once the entry is in the registry and its lock released:
    // settling wakes every load waiting on this key, and each one resolves
    // again straight away, so a waiter woken before the insert would find no
    // entry and start a rescan of its own.
    attempt.resolved();
    registry_store.persist(&[ScanRow {
        keys,
        plugin: rescanned,
        fingerprint: Some(fingerprint),
    }]);

    Ok(VettedRegistryEntry { entry, fingerprint })
}

/// Rescan an authorized file and return the fingerprint it held throughout.
///
/// Fingerprinted before the rescan and again after it, and refused unless the
/// two agree: a file replaced while the scan worker read it would otherwise be
/// published with a descriptor read from one file and a fingerprint taken from
/// another, and every later load would vet the second file against the first
/// file's answer.
pub(crate) fn rescan_holding_still(
    authorized: &Path,
    target: &TargetedRescan<'_>,
    rescan: impl FnOnce(&str, &Path, &str, &str) -> Result<ScannedPlugin, RescanFailure>,
) -> Result<(ScannedPlugin, FileFingerprint), RescanFailure> {
    let before = plugin_file_fingerprint(authorized, target.format);
    let rescanned = rescan(
        target.format,
        authorized,
        target.plugin_id,
        target.last_known_descriptor_id,
    )?;
    let after = plugin_file_fingerprint(authorized, target.format);
    match (before, after) {
        (Some(before), Some(after)) if before == after => Ok((rescanned, after)),
        (_, None) => Err(RescanFailure::Verdict(format!(
            "the file at {} cannot be read",
            authorized.display()
        ))),
        _ => Err(RescanFailure::Verdict(format!(
            "the file at {} changed while it was being checked",
            authorized.display()
        ))),
    }
}

/// The one bounded rescan an activation miss or a changed registry hit gets: a
/// single file, through the same child-process worker the full scan uses, so
/// the application process still never loads a plugin entry point during
/// discovery.
///
/// Parameter metadata is not re-read. Activation does not need it, and it is a
/// second child process for a user who is waiting.
///
/// The file may be a multi-plugin bundle, so the row the requested registry key
/// names is the row returned: a key that names a bundle sibling by its
/// descriptor id must not resolve to the bundle's first plugin. When the key
/// itself matches nothing — the path was re-spelled, the vendor renamed the
/// plugin — the persisted descriptor id says which plugin of the bundle the
/// user was actually using, and that row is returned; guessing the bundle's
/// first plugin would load a different plugin and hand it the sibling's state.
pub(crate) fn rescan_plugin_file(
    registry_store: &PluginRegistryStore,
    format: &str,
    path: &Path,
    plugin_id: &str,
    last_known_descriptor_id: &str,
) -> Result<ScannedPlugin, RescanFailure> {
    // The format comes off the persisted row rather than from the extension:
    // the row is what the scan that wrote it claimed, and re-deriving it here
    // would let a rename decide which extractor loads the file.
    let format = PluginFormat::from_wire_name(format)
        .ok_or_else(|| RescanFailure::Verdict(format!("Unknown plugin format: {format}")))?;
    // A targeted rescan never quarantines, but its helper runs the plugin like
    // any other, so its consumption joins the binary's history: a fill begun here
    // is still attributed on the next full scan.
    let bundle = remembering_scan_consumption(registry_store, path, |recorded_consumption| {
        plugin_scan_worker::scan_descriptor_metadata(
            format,
            path,
            TARGETED_RESCAN_TIMEOUT,
            recorded_consumption,
        )
    })?;
    rescanned_row(path, format, bundle, plugin_id, last_known_descriptor_id)
}

/// The row a targeted rescan resolves to, from the descriptor helper's
/// answer. The answer is held to the scan's caps first: this route runs no
/// instance pass and publishes the row as it stands.
pub(crate) fn rescanned_row(
    path: &Path,
    format: PluginFormat,
    bundle: Vec<ScannedDescriptor>,
    plugin_id: &str,
    last_known_descriptor_id: &str,
) -> Result<ScannedPlugin, RescanFailure> {
    scanner::validate_scanned_bundle(format, &bundle)
        .map_err(|error| RescanFailure::Verdict(error.to_string()))?;
    let scanned = scanner::scanned_bundle_plugins(path, bundle);
    let requested = pick_rescanned_bundle_row(&scanned, plugin_id, last_known_descriptor_id)
        .ok_or_else(|| {
            format!(
                "Plugin file at {} declared no plugin matching '{}' or the last known plugin '{}'. The bundle changed since it was scanned — rescan the folder it lives in now.",
                path.display(),
                plugin_id,
                last_known_descriptor_id
            )
        })?;
    Ok(requested.clone())
}

/// The one row of a rescanned bundle a registry miss resolves to.
///
/// The requested key is either a row's own registry id or its descriptor id —
/// the same two keys [`index_scanned_plugins`] publishes — and a bundle sibling
/// is addressed by its descriptor id. A key naming none of the rows is the
/// stale-key case, and the persisted descriptor id answers it: the row that
/// descriptor names is the plugin the user was using. When that names nothing
/// either, there is no honest row left to return — the bundle changed, and the
/// answer is the caller's error, not a guess at the first plugin.
pub(crate) fn pick_rescanned_bundle_row<'a>(
    scanned: &'a [ScannedPlugin],
    plugin_id: &str,
    last_known_descriptor_id: &str,
) -> Option<&'a ScannedPlugin> {
    scanned
        .iter()
        .find(|plugin| plugin.id == plugin_id || plugin.descriptor_id == plugin_id)
        .or_else(|| {
            if last_known_descriptor_id.is_empty() {
                return None;
            }
            scanned
                .iter()
                .find(|plugin| plugin.descriptor_id == last_known_descriptor_id)
        })
}

/// How a load's targeted rescan reads one file: [`rescan_plugin_file`] in
/// production, a double in a test. `Send + 'static` because it runs on the
/// blocking pool.
pub(crate) trait PluginRescan:
    FnOnce(&str, &Path, &str, &str) -> Result<ScannedPlugin, RescanFailure> + Send + 'static
{
}

impl<Rescan> PluginRescan for Rescan where
    Rescan:
        FnOnce(&str, &Path, &str, &str) -> Result<ScannedPlugin, RescanFailure> + Send + 'static
{
}
