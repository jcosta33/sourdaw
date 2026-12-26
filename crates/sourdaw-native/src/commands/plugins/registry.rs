use super::plugin_error::PluginCommandError;
use super::scan_run::remembering_scan_consumption;
use crate::host::plugin_registry_store::plugin_file_fingerprint;
use crate::host::plugin_registry_store::plugin_file_path;
use crate::host::plugin_registry_store::FileFingerprint;
use crate::host::plugin_registry_store::InconclusiveOutcome;
use crate::host::plugin_registry_store::PersistedPluginEntry;
use crate::host::plugin_registry_store::PluginRegistryStore;
use crate::host::plugin_registry_store::RescanAttempt;
use crate::host::plugin_registry_store::RescanClaim;
use crate::host::plugin_registry_store::ScanRow;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::host::plugin_scan_policy::ScanPathRefusal;
use crate::host::plugin_scan_worker;
use crate::host::plugin_scan_worker::ScanFailure;
use crate::state::AppState;
use crate::state::PluginRegistryEntry;
#[cfg(test)]
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::scanner;
use daw_plugin_host::scanner::PluginFormat;
use daw_plugin_host::scanner::ScannedDescriptor;
use daw_plugin_host::scanner::ScannedPlugin;
use std::collections::HashMap;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;
use std::time::Instant;

// ── Activation-time registry resolution ─────────────────────────────────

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

/// The registry, recovered rather than refused when poisoned — see
/// [`read_registry_entry`].
pub(crate) fn lock_registry(
    plugin_registry: &Mutex<HashMap<String, PluginRegistryEntry>>,
) -> std::sync::MutexGuard<'_, HashMap<String, PluginRegistryEntry>> {
    plugin_registry
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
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
