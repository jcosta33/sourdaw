use super::super::plugin_error::PluginCommandError;
use super::rescan::rescan_and_publish;
use super::rescan::PluginRescan;
use super::rescan::RescanFailure;
use super::rescan::TargetedRescan;
use super::rescan::RESCAN_WAIT_TIMEOUT;
use super::vetting::authorize_plugin_file;
use super::vetting::read_registry_entry;
use super::vetting::refuse_if_quarantined;
use super::vetting::VettedRegistryEntry;
use crate::host::plugin_registry_store::plugin_file_fingerprint;
use crate::host::plugin_registry_store::PersistedPluginEntry;
use crate::host::plugin_registry_store::PluginRegistryStore;
use crate::host::plugin_registry_store::RescanClaim;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::host::plugin_scan_policy::ScanPathRefusal;
use crate::state::AppState;
use crate::state::PluginRegistryEntry;
use daw_plugin_host::scanner::ScannedPlugin;
use std::collections::HashMap;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Instant;

pub(crate) fn plugin_gone_from_last_known_path(
    entry: &PersistedPluginEntry,
    reason: &str,
) -> PluginCommandError {
    PluginCommandError::GoneFromLastKnownPath {
        name: entry.plugin.name.clone(),
        path: entry.plugin.path.clone(),
        reason: reason.to_string(),
    }
}

/// What one pass of registry resolution produced.
pub(crate) enum Resolution<Rescan> {
    Settled(Box<Result<VettedRegistryEntry, PluginCommandError>>),
    /// Another caller holds this key's rescan. The rescan comes back unused,
    /// with the refusal to give if waiting for that caller does not settle it.
    RescanInProgress {
        rescan: Rescan,
        busy: PluginCommandError,
    },
}

impl<Rescan> Resolution<Rescan> {
    pub(crate) fn settled(result: Result<VettedRegistryEntry, PluginCommandError>) -> Self {
        Self::Settled(Box::new(result))
    }
}

/// Resolve the id a saved project recorded to the registry entry that activates
/// it, vetted against the file it will load.
///
/// Three steps, in order, and the order is the point:
///
/// 1. hydrate the persisted registry, so a relaunched app resolves a saved
///    project's plugins with no scan at all;
/// 2. read the registry, and vet a hit against the file on disk
///    ([`vet_registry_hit`]);
/// 3. on a miss, rescan the plugin's last known location — once, bounded, one
///    file — and take the result if the file is still a loadable plugin.
///
/// A miss that survives step 3 is a plugin that is no longer where it was, and
/// the refusal says so and names it. It used to say "run a scan first", which
/// was wrong in the case that produced it almost every time: the user *had*
/// scanned, in a previous session, and the message sent them to repeat work
/// that would not have helped.
///
/// The rescan is injected so the resolution order can be tested without a real
/// CLAP file and a child process; production passes [`rescan_plugin_file`].
///
/// Step 3 happens at most once per registry key per process, plus one retry
/// when its helper timed out, and the store holds that record — see
/// `PluginRegistryStore::claim_rescan`. Nothing above
/// this function bounds how often a miss is asked for: `activateExternalPlugin`
/// drops its in-flight guard when activation fails, and the frontend rebuilds a
/// project's live strip on every transport start, firing one activation per
/// external device. A per-attempt rescan turns "this project's plugins moved"
/// into one scan-worker child process per plugin per Play.
///
/// The rescan deliberately does not take `PLUGIN_SCAN_PERMIT`. That permit
/// serializes directory sweeps — hundreds of candidates, thirty seconds — and
/// this is one file, once per key per process, single-flighted. Running it
/// alongside a sweep is bounded and convergent: both writers mutate the
/// registry under its own mutex, `publish_scan_results_in_registry` drops a
/// rescanned row only when the sweep covered that root and did not find it (in
/// which case the row is wrong), and `persist` unions rather than replaces, so
/// neither save can erase the other's rows whichever order they land in.
/// Queueing behind the permit instead would park a blocking-pool thread for up
/// to the sweep's full duration; refusing on contention instead would record a
/// negative verdict that has nothing to do with the plugin.
///
/// A second load of the same key while the first one's rescan runs waits for
/// that rescan, bounded by [`RESCAN_WAIT_TIMEOUT`], and then resolves once more
/// — finding the entry the first load published, or the refusal it recorded.
/// It never starts a rescan of its own while the first is running, and it
/// waits only once: a key still in progress after that refuses as busy.
pub(crate) fn resolve_registry_entry<Rescan>(
    plugin_registry: &Mutex<HashMap<String, PluginRegistryEntry>>,
    registry_store: &PluginRegistryStore,
    scan_policy: &PluginScanPolicy,
    plugin_id: &str,
    rescan: Rescan,
) -> Result<VettedRegistryEntry, PluginCommandError>
where
    Rescan: FnOnce(&str, &Path, &str, &str) -> Result<ScannedPlugin, RescanFailure>,
{
    registry_store.hydrate_into(plugin_registry, scan_policy);

    let (rescan, busy) = match resolve_registry_entry_once(
        plugin_registry,
        registry_store,
        scan_policy,
        plugin_id,
        rescan,
    ) {
        Resolution::Settled(result) => return *result,
        Resolution::RescanInProgress { rescan, busy } => (rescan, busy),
    };
    if !registry_store.wait_for_rescan(plugin_id, Instant::now() + RESCAN_WAIT_TIMEOUT) {
        return Err(busy);
    }
    match resolve_registry_entry_once(
        plugin_registry,
        registry_store,
        scan_policy,
        plugin_id,
        rescan,
    ) {
        Resolution::Settled(result) => *result,
        Resolution::RescanInProgress { busy, .. } => Err(busy),
    }
}

/// One pass of [`resolve_registry_entry`]'s steps 2 and 3, over a hydrated
/// registry.
pub(crate) fn resolve_registry_entry_once<Rescan>(
    plugin_registry: &Mutex<HashMap<String, PluginRegistryEntry>>,
    registry_store: &PluginRegistryStore,
    scan_policy: &PluginScanPolicy,
    plugin_id: &str,
    rescan: Rescan,
) -> Resolution<Rescan>
where
    Rescan: FnOnce(&str, &Path, &str, &str) -> Result<ScannedPlugin, RescanFailure>,
{
    // The scan runs in another process, so a plugin it just found reaches
    // this one only through the file.
    if read_registry_entry(plugin_registry, plugin_id).is_none() {
        registry_store.adopt_entry_written_elsewhere(plugin_registry, scan_policy, plugin_id);
    }

    if let Some(entry) = read_registry_entry(plugin_registry, plugin_id) {
        return vet_registry_hit(
            plugin_registry,
            registry_store,
            scan_policy,
            plugin_id,
            entry,
            rescan,
        );
    }

    let Some(last_known) = registry_store.last_known_entry(plugin_id) else {
        return Resolution::settled(Err(PluginCommandError::NotInRegistry {
            plugin_id: plugin_id.to_string(),
        }));
    };

    // Before the claim: a targeted rescan reads the descriptor only, and the
    // crash that quarantined the binary can come from the instance pass it
    // never runs, so its success would disprove nothing.
    let last_known_path = Path::new(&last_known.plugin.path);
    let authorized =
        authorize_plugin_file(scan_policy, last_known_path, &last_known.plugin.format).ok();
    if let Err(quarantined) = refuse_if_quarantined(
        registry_store,
        &last_known.plugin.name,
        last_known_path,
        authorized.as_deref(),
    ) {
        return Resolution::settled(Err(quarantined));
    }

    let attempt = match registry_store.claim_rescan(plugin_id) {
        RescanClaim::Granted(attempt) => attempt,
        RescanClaim::Refused(reason) => {
            return Resolution::settled(Err(PluginCommandError::Recorded(reason)))
        }
        RescanClaim::InProgress => {
            return Resolution::RescanInProgress {
                rescan,
                busy: PluginCommandError::AlreadyBeingLookedFor {
                    name: last_known.plugin.name.clone(),
                    path: last_known.plugin.path.clone(),
                },
            };
        }
    };

    // The rescan carries the persisted descriptor id: a requested key that no
    // longer matches a row — the path re-spelled, the vendor renamed a plugin —
    // still names a plugin to the persisted row, and that is the one to load.
    Resolution::settled(rescan_and_publish(
        plugin_registry,
        registry_store,
        scan_policy,
        attempt,
        TargetedRescan {
            plugin_id,
            path: Path::new(&last_known.plugin.path),
            format: &last_known.plugin.format,
            name: &last_known.plugin.name,
            last_known_descriptor_id: &last_known.plugin.descriptor_id,
            replaces_rows_at: None,
        },
        |reason| plugin_gone_from_last_known_path(&last_known, reason),
        rescan,
    ))
}

enum HitVetOutcome {
    Vetted(VettedRegistryEntry),
    NotAuthorized(ScanPathRefusal),
    Quarantined(PluginCommandError),
    FingerprintMismatch { authorized: PathBuf },
}

fn try_vet_registry_entry(
    registry_store: &PluginRegistryStore,
    scan_policy: &PluginScanPolicy,
    entry: &PluginRegistryEntry,
) -> HitVetOutcome {
    let authorized = match authorize_plugin_file(scan_policy, Path::new(&entry.path), &entry.format)
    {
        Ok(authorized) => authorized,
        Err(refusal) => return HitVetOutcome::NotAuthorized(refusal),
    };

    // A hit this process holds can predate the quarantine: the scan process
    // writes it to the file after this one hydrated.
    if let Err(quarantined) = refuse_if_quarantined(
        registry_store,
        &entry.name,
        Path::new(&entry.path),
        Some(&authorized),
    ) {
        return HitVetOutcome::Quarantined(quarantined);
    }

    let live = plugin_file_fingerprint(&authorized, &entry.format);
    if let Some(fingerprint) = live.filter(|live| Some(*live) == entry.scanned_fingerprint) {
        return HitVetOutcome::Vetted(VettedRegistryEntry {
            entry: PluginRegistryEntry {
                path: authorized.display().to_string(),
                ..entry.clone()
            },
            fingerprint,
        });
    }

    HitVetOutcome::FingerprintMismatch { authorized }
}

/// Vet a registry hit against the file it names before anything opens it.
///
/// A registry entry is a claim a scan made about a file, possibly in another
/// session, and a load opens the plugin's code in this process — so the claim
/// is checked at the moment it is acted on, not only when it was made:
///
/// 1. the path, and the module inside a bundle that the loader actually opens,
///    are re-authorized through the scan policy's own check, so a plugin
///    replaced by a symlink to somewhere the policy does not cover is refused;
/// 2. a binary quarantined now, in this process's decision or the file's, is
///    refused ([`refuse_if_quarantined`]);
/// 3. the file is fingerprinted, and a fingerprint equal to the one the entry
///    recorded loads with no further work;
/// 4. when authorization or fingerprinting fails (not quarantine), the store
///    gets one chance to adopt a newer row written by another process for the
///    same key and re-vet that row once before giving up or rescanning;
/// 5. anything else — a different file, a rewritten one, an entry nobody
///    fingerprinted — gets the same one bounded rescan a miss gets, through the
///    same per-key claim, so a refusal is recorded and the next load of the
///    same id answers from it instead of spawning again.
pub(crate) fn vet_registry_hit<Rescan>(
    plugin_registry: &Mutex<HashMap<String, PluginRegistryEntry>>,
    registry_store: &PluginRegistryStore,
    scan_policy: &PluginScanPolicy,
    plugin_id: &str,
    mut entry: PluginRegistryEntry,
    rescan: Rescan,
) -> Resolution<Rescan>
where
    Rescan: FnOnce(&str, &Path, &str, &str) -> Result<ScannedPlugin, RescanFailure>,
{
    let stale_path = entry.path.clone();
    let mut adopted_in_registry = false;
    let mut outcome = try_vet_registry_entry(registry_store, scan_policy, &entry);
    if matches!(
        outcome,
        HitVetOutcome::NotAuthorized(_) | HitVetOutcome::FingerprintMismatch { .. }
    ) {
        registry_store.adopt_entry_written_elsewhere(plugin_registry, scan_policy, plugin_id);
        let candidate_changed = |candidate: &PluginRegistryEntry| {
            candidate.path != entry.path
                || candidate.scanned_fingerprint != entry.scanned_fingerprint
        };
        let adopted =
            match read_registry_entry(plugin_registry, plugin_id).filter(candidate_changed) {
                Some(adopted) => {
                    adopted_in_registry = true;
                    Some(adopted)
                }
                None => registry_store
                    .last_known_entry(plugin_id)
                    .map(|last_known| last_known.as_registry_entry())
                    .filter(candidate_changed),
            };
        if let Some(adopted) = adopted {
            entry = adopted;
            outcome = try_vet_registry_entry(registry_store, scan_policy, &entry);
        }
    }

    let authorized = match outcome {
        HitVetOutcome::Vetted(vetted) => return Resolution::settled(Ok(vetted)),
        HitVetOutcome::NotAuthorized(refusal) => {
            return Resolution::settled(Err(PluginCommandError::NotAuthorized {
                name: entry.name,
                path: entry.path,
                refusal,
            }));
        }
        HitVetOutcome::Quarantined(quarantined) => return Resolution::settled(Err(quarantined)),
        HitVetOutcome::FingerprintMismatch { authorized } => authorized,
    };

    let attempt = match registry_store.claim_rescan(plugin_id) {
        RescanClaim::Granted(attempt) => attempt,
        RescanClaim::Refused(reason) => {
            return Resolution::settled(Err(PluginCommandError::Recorded(reason)))
        }
        RescanClaim::InProgress => {
            return Resolution::RescanInProgress {
                rescan,
                busy: PluginCommandError::AlreadyBeingChecked {
                    name: entry.name,
                    path: entry.path,
                },
            };
        }
    };

    Resolution::settled(rescan_and_publish(
        plugin_registry,
        registry_store,
        scan_policy,
        attempt,
        TargetedRescan {
            plugin_id,
            path: &authorized,
            format: &entry.format,
            name: &entry.name,
            last_known_descriptor_id: &entry.descriptor_id,
            replaces_rows_at: Some(if adopted_in_registry {
                entry.path.as_str()
            } else {
                stale_path.as_str()
            }),
        },
        |reason| PluginCommandError::ChangedSinceScanned {
            name: entry.name.clone(),
            path: entry.path.clone(),
            reason: reason.to_string(),
        },
        rescan,
    ))
}

/// Resolve on the blocking pool: hydration reads the registry file and the
/// targeted rescan waits on a child process, and neither belongs on an async
/// runtime worker.
pub(crate) async fn resolve_plugin_registry_entry(
    plugin_id: &str,
    state: &AppState,
    scan_policy: PluginScanPolicy,
    rescan: impl PluginRescan,
) -> Result<VettedRegistryEntry, PluginCommandError> {
    let plugin_registry = Arc::clone(&state.plugin_registry);
    let registry_store = Arc::clone(&state.plugin_registry_store);
    let plugin_id = plugin_id.to_string();
    tokio::task::spawn_blocking(move || {
        resolve_registry_entry(
            &plugin_registry,
            &registry_store,
            &scan_policy,
            &plugin_id,
            rescan,
        )
    })
    .await
    .map_err(PluginCommandError::RegistryLookupTask)?
}
