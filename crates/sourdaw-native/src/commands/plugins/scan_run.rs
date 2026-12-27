use super::plugin_error::PluginCommandError;
use super::scan_budget::{
    covers_a_whole_candidate, retain_first_candidate_per_path, retain_first_plugin_per_identity,
    scanned_path_key, ScanBudget, ScanFingerprints, MAX_SCAN_CANDIDATES, MAX_SCAN_REQUEST_PATHS,
    MAX_SCAN_ROOTS, PLUGIN_SCAN_PERMIT, PRODUCTION_SCAN_BUDGET,
};
use super::scan_registry::{
    apply_instance_scan_result, bind_scan_candidate, hydrate_plugin_registry,
    persist_scanned_plugins, publish_scan_results_in_registry, quarantine_if_process_failure,
    quarantine_timestamp_ms, validated_bundle, validated_instance, CandidateErrors,
    SIBLING_INSPECTION_STOPPED_REASON,
};
use crate::host::plugin_registry_store::plugin_file_fingerprint;
use crate::host::plugin_registry_store::PersistedQuarantineEntry;
use crate::host::plugin_registry_store::PluginRegistryStore;
use crate::host::plugin_scan_policy::AuthorizedDirectory;
use crate::host::plugin_scan_policy::AuthorizedScanRoot;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::host::plugin_scan_policy::ScanRootOpenError;
use crate::host::plugin_scan_worker;
use crate::host::plugin_scan_worker::ScanAttempt;
use crate::host::plugin_scan_worker::ScanFailure;
use crate::state::AppState;
use daw_plugin_host::pinned_directory::PinRefusal;
use daw_plugin_host::pinned_directory::PinnedDirectory;
use daw_plugin_host::scanner;
use daw_plugin_host::scanner::PluginFormat;
use daw_plugin_host::scanner::QuarantinedPlugin;
use daw_plugin_host::scanner::ScanResult;
use daw_plugin_host::scanner::ScannedDescriptor;
use daw_plugin_host::scanner::ScannedInstance;
use std::collections::HashSet;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

/// `retry_quarantined` is the AC-002 escape hatch: `false` is every ordinary
/// scan, which skips a quarantined candidate without spawning its helper and
/// never clears the record. `true` — a user-initiated full rescan — clears
/// every quarantine record it encounters before that candidate's helper runs,
/// so a fresh crash re-quarantines from a clean slate and a clean run leaves
/// nothing behind.
///
/// A scan that runs out of its budget still answers `Ok`: it returns the
/// plugins it did reach and names the limit on the `errors` channel beside
/// them, rather than withholding the list behind a failure. Every candidate
/// the walk starts is handed the whole per-candidate budget or is not started
/// at all, so a helper timeout is always that candidate's own and never the
/// walk's clock running out on it.
pub async fn scan_plugins(
    paths: Vec<String>,
    retry_quarantined: bool,
    state: &AppState,
) -> Result<ScanResult, String> {
    scan_plugins_with_policy(
        paths,
        retry_quarantined,
        PluginScanPolicy::production(),
        state,
    )
    .await
    .map_err(|error| error.to_string())
}

/// `scan_policy` is a parameter so a test can scan a fixture directory without
/// touching the platform's real plugin folders. Production reaches this only
/// through [`scan_plugins`], which always supplies
/// [`PluginScanPolicy::production`].
pub(crate) async fn scan_plugins_with_policy(
    paths: Vec<String>,
    retry_quarantined: bool,
    scan_policy: PluginScanPolicy,
    state: &AppState,
) -> Result<ScanResult, PluginCommandError> {
    let descriptor_store = Arc::clone(&state.plugin_registry_store);
    let instance_store = Arc::clone(&state.plugin_registry_store);
    scan_plugins_with_backend(
        paths,
        retry_quarantined,
        scan_policy,
        PRODUCTION_SCAN_BUDGET,
        state,
        move |format, path, timeout| {
            remembering_scan_consumption(&descriptor_store, path, |recorded_consumption| {
                plugin_scan_worker::scan_descriptor_metadata(
                    format,
                    path,
                    timeout,
                    recorded_consumption,
                )
            })
        },
        move |format, path, plugin_id, timeout| {
            remembering_scan_consumption(&instance_store, path, |recorded_consumption| {
                plugin_scan_worker::scan_instance_metadata(
                    format,
                    path,
                    plugin_id,
                    timeout,
                    recorded_consumption,
                )
            })
        },
    )
    .await
}

/// Run one scan helper for the binary at `path` with the most free space a
/// recent earlier run of it consumed, and remember what this run consumed
/// against it.
///
/// The helper attributes a full disk after an exit 3 to the plugin when a
/// recent run of the binary itself consumed a gibibyte (#6943), so a plugin
/// cannot fill most of the volume on one scan that exits 0 and the rest on the
/// next. The consumption is recorded before the next helper of the same scan
/// runs, so the descriptor pass's run covers the instance passes after it. A
/// process-lifetime cache would lose it on restart and let the plugin escape
/// on the first scan after every launch, so it lives in the registry file.
pub(crate) fn remembering_scan_consumption<T>(
    registry_store: &PluginRegistryStore,
    path: &Path,
    scan: impl FnOnce(Option<u64>) -> ScanAttempt<T>,
) -> Result<T, ScanFailure> {
    let now_ms = quarantine_timestamp_ms();
    let attempt = scan(registry_store.recent_scan_consumption(path, now_ms));
    if let Some(consumed) = attempt.consumed_bytes {
        registry_store.record_scan_consumption(path, consumed, now_ms);
    }
    attempt.result
}

/// `budget` and `scan_descriptor`/`scan_instance` are parameters so a test can
/// reach the deadline in milliseconds and inject a scan outcome — success, a
/// crash, a timeout — without spawning a real worker process, the same way
/// [`resolve_registry_entry`]'s rescan closure lets a targeted-rescan test
/// inject one without a real subprocess. Production reaches this only through
/// [`scan_plugins_with_policy`], which always supplies
/// [`PRODUCTION_SCAN_BUDGET`], [`plugin_scan_worker::scan_descriptor_metadata`]
/// and [`plugin_scan_worker::scan_instance_metadata`].
///
/// Two rules the budget carries. `budget.walk` bounds the enumeration and
/// nothing else: a walk cut short reports the limit through `errors` and still
/// returns everything it found, published into the registry, as a complete
/// scan does. `budget.candidate` is indivisible: a candidate reached with less
/// than that left is skipped rather than handed a truncated bound, because a
/// helper killed early is quarantined for a timeout the walk caused.
pub(crate) async fn scan_plugins_with_backend(
    paths: Vec<String>,
    retry_quarantined: bool,
    scan_policy: PluginScanPolicy,
    budget: ScanBudget,
    state: &AppState,
    scan_descriptor: impl Fn(PluginFormat, &Path, Duration) -> Result<Vec<ScannedDescriptor>, ScanFailure>
        + Send
        + 'static,
    scan_instance: impl Fn(PluginFormat, &Path, &str, Duration) -> Result<ScannedInstance, ScanFailure>
        + Send
        + 'static,
) -> Result<ScanResult, PluginCommandError> {
    if paths.len() > MAX_SCAN_REQUEST_PATHS {
        return Err(PluginCommandError::TooManyScanPaths { count: paths.len() });
    }
    let permit = PLUGIN_SCAN_PERMIT
        .try_acquire()
        .map_err(|_| PluginCommandError::ScanInProgress)?;
    // Before the scan, not after: the publisher below replaces the scanned
    // roots' share of the registry and leaves the rest standing, so a registry
    // that has not yet been hydrated would have the persisted entries for every
    // *other* root written out of the file by the save that follows.
    hydrate_plugin_registry(state).await;
    let start = std::time::Instant::now();
    let requested_paths: Vec<PathBuf> = paths.iter().map(PathBuf::from).collect();
    let registry_store = Arc::clone(&state.plugin_registry_store);

    let deadline = start + budget.walk;
    let (plugins, fingerprints, errors, notices, scanned_paths, scan_complete, authorized_paths) =
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let mut reported_errors = CandidateErrors::default();
            // Authorization is filesystem work — an existence check, a symlink
            // check per path component, and `canonicalize` — on paths a caller
            // supplied, so it belongs on the blocking pool beside the walk it
            // gates rather than on the async runtime's thread.
            let (scan_roots, mut scan_errors) =
                authorize_scan_roots(&scan_policy, requested_paths, &mut reported_errors);
            let authorized_paths: Vec<PathBuf> = scan_roots
                .iter()
                .map(|root| root.path().to_path_buf())
                .collect();
            let mut candidates = Vec::new();
            let mut notices = Vec::new();
            let mut scan_complete = true;
            for root in scan_roots {
                let root_begins_at = candidates.len();
                let root_completed = scanner::scan_directory_bounded(
                    &root,
                    &mut candidates,
                    reported_errors.walk_errors_mut(),
                    &mut notices,
                    (MAX_SCAN_CANDIDATES, deadline),
                );
                // Sorted within the root and never across roots. Directory order
                // is whatever the filesystem hands back, so a root has to be
                // sorted to scan the same way twice; the roots themselves are
                // ranked by priority, and a global sort would throw that ranking
                // away and let an alphabetically earlier folder shadow the
                // per-user one.
                candidates[root_begins_at..].sort();
                if !root_completed {
                    let message = if candidates.len() >= MAX_SCAN_CANDIDATES {
                        "Plugin scan candidate limit exceeded"
                    } else {
                        "Plugin scan time limit exceeded"
                    };
                    scan_errors.push(message.to_string());
                    scan_complete = false;
                    break;
                }
            }
            retain_first_candidate_per_path(&mut candidates);
            // Every path this walk actually found, regardless of whether its
            // helper ran — the removal predicate below needs the full set to
            // tell "gone from disk" from "skipped because quarantined".
            let still_present_candidate_paths: HashSet<PathBuf> = candidates
                .iter()
                .map(|candidate| candidate.path.clone())
                .collect();
            let mut plugins = Vec::new();
            let mut fingerprints = ScanFingerprints::new();
            let mut scanned_paths = Vec::new();
            for candidate in candidates {
                if !covers_a_whole_candidate(deadline, budget) {
                    scan_errors.push("Plugin scan time limit exceeded".to_string());
                    scan_complete = false;
                    break;
                }
                scanned_paths.push(candidate.path.clone());

                if !retry_quarantined && registry_store.is_quarantined(&candidate.path).is_some() {
                    // Skipped, not retried: a binary whose helper already
                    // crashed or timed out stays quarantined through every
                    // ordinary scan (AC-002). It is still named in the scan
                    // response below, via `quarantined_snapshot`.
                    continue;
                }

                let wire_name = candidate.format.wire_name();
                let _bound_parent = match bind_scan_candidate(&candidate, wire_name) {
                    Ok(parent) => parent,
                    Err(refusal) => {
                        reported_errors.record_binding_refusal(&candidate.path, &refusal);
                        continue;
                    }
                };

                let mut retried_from_quarantine = false;
                if retry_quarantined {
                    retried_from_quarantine =
                        registry_store.is_quarantined(&candidate.path).is_some();
                    registry_store.clear_quarantine(&candidate.path);
                }

                // A DAW rescans what is new or changed and takes the rest from
                // its database — a settled plugin folder is not re-inspected
                // every time the user asks for a scan. The rows the last scan
                // wrote for an unchanged file are that scan's whole answer, so
                // republishing them costs no helper process and no budget.
                //
                // A candidate the user is explicitly retrying is never reused:
                // asking for the retry is asking for the helper to run.
                if !retried_from_quarantine {
                    if let Some((rows, fingerprint)) =
                        registry_store.reusable_rows(&candidate.path, &scan_policy)
                    {
                        if let Err(refusal) = bind_scan_candidate(&candidate, wire_name) {
                            reported_errors.record_binding_refusal(&candidate.path, &refusal);
                            continue;
                        }
                        fingerprints.insert(scanned_path_key(&candidate.path), fingerprint);
                        plugins.extend(rows);
                        continue;
                    }
                }

                // Fingerprinted before the descriptor helper reads the file and
                // again once its last inspection has finished, so the
                // fingerprint recorded is one the file held for every read this
                // scan made of it. Taken at publish instead, after the walk, it
                // would describe whatever sits at the path by then — a
                // replacement no helper ever read, which every later load would
                // then vet as the scanned file.
                let before = plugin_file_fingerprint(&candidate.path, wire_name);
                match validated_bundle(
                    candidate.format,
                    scan_descriptor(candidate.format, &candidate.path, budget.candidate),
                ) {
                    // One bundle may declare several plugins — CLAP's factory is
                    // count/index shaped — and each gets its own inspection and
                    // its own row. A file that declares one keeps producing
                    // exactly the row it always did.
                    Ok(mut bundle) => {
                        let mut inspection_stopped = false;
                        let mut binding_broken = false;
                        for descriptor in &mut bundle {
                            // A process failure (a crash, a timeout or a tampered
                            // response) quarantines the file, and every
                            // further inspection of it would spend a whole
                            // candidate budget on a binary already known bad.
                            // The row stays, with the reason, so its missing
                            // capabilities never read as a measurement.
                            if inspection_stopped {
                                descriptor.parameter_metadata_reason =
                                    Some(SIBLING_INSPECTION_STOPPED_REASON.to_string());
                                continue;
                            }
                            // One inspection worker answers parameters and
                            // capabilities together, so they succeed and fail
                            // together. When it does not run, both stay `None`
                            // and `scanned_plugin` records why — a capability
                            // field this scan never asked for must never be
                            // published as a measured zero.
                            let instance = if covers_a_whole_candidate(deadline, budget) {
                                if let Err(refusal) = bind_scan_candidate(&candidate, wire_name) {
                                    reported_errors
                                        .record_binding_refusal(&candidate.path, &refusal);
                                    binding_broken = true;
                                    break;
                                }
                                validated_instance(
                                    candidate.format,
                                    scan_instance(
                                        candidate.format,
                                        &candidate.path,
                                        &descriptor.descriptor_id,
                                        budget.candidate,
                                    ),
                                )
                            } else {
                                // Not a truncated attempt: "deadline" is a
                                // data-level refusal, so the row keeps its
                                // reason and the binary is not blamed.
                                Err(ScanFailure::Refused("deadline".to_string()))
                            };
                            inspection_stopped = instance
                                .as_ref()
                                .err()
                                .is_some_and(ScanFailure::is_process_failure);
                            apply_instance_scan_result(
                                descriptor,
                                instance,
                                &registry_store,
                                &candidate.path,
                            );
                        }
                        if binding_broken {
                            continue;
                        }
                        if let Err(refusal) = bind_scan_candidate(&candidate, wire_name) {
                            reported_errors.record_binding_refusal(&candidate.path, &refusal);
                            continue;
                        }
                        let after = plugin_file_fingerprint(&candidate.path, wire_name);
                        match before.filter(|before| Some(*before) == after) {
                            Some(fingerprint) => {
                                fingerprints.insert(scanned_path_key(&candidate.path), fingerprint);
                                plugins.extend(scanner::scanned_bundle_plugins(
                                    &candidate.path,
                                    bundle,
                                ));
                            }
                            // Not quarantined: nothing about the helper
                            // failed, and the next scan reads the file afresh.
                            None => reported_errors.record_changed_file(&candidate.path),
                        }
                    }
                    Err(error) => {
                        quarantine_if_process_failure(&registry_store, &candidate.path, &error);
                        reported_errors.record(&candidate.path, &error);
                    }
                }
            }
            scan_errors.extend(reported_errors.into_entries());
            retain_first_plugin_per_identity(&mut plugins);
            // Deliberately not `publish_scan_results_in_registry`'s predicate:
            // that one drops every registry entry under a scanned root and
            // rebuilds from what this scan found, which for a *skipped*
            // quarantined candidate would clear its record on this very scan.
            // A quarantine record is only dropped once this walk proves the
            // file genuinely gone — its root fully scanned, and not among the
            // candidates found there.
            registry_store.apply_quarantine_removals(|path| {
                !(scan_complete
                    && authorized_paths.iter().any(|root| path.starts_with(root))
                    && !still_present_candidate_paths.contains(path))
            });
            (
                plugins,
                fingerprints,
                scan_errors,
                notices,
                scanned_paths,
                scan_complete,
                authorized_paths,
            )
        })
        .await
        .map_err(PluginCommandError::ScanTask)?;

    // Populate the plugin registry so load_plugin can find them. The scanner
    // already read every CLAP descriptor; this used to re-`dlopen` each one to
    // recover the id it had thrown away.
    publish_scan_results_in_registry(
        &state.plugin_registry,
        &state.plugin_registry_store,
        &authorized_paths,
        &scanned_paths,
        scan_complete,
        &plugins,
        &fingerprints,
    );
    persist_scanned_plugins(state, &plugins, &fingerprints).await;

    let quarantined: Vec<QuarantinedPlugin> = state
        .plugin_registry_store
        .quarantined_snapshot()
        .into_iter()
        .map(|entry: PersistedQuarantineEntry| QuarantinedPlugin {
            path: entry.path,
            reason: entry.reason,
            quarantined_at_ms: entry.quarantined_at_ms,
        })
        .collect();

    Ok(ScanResult {
        plugins,
        errors,
        notices,
        scan_duration_ms: start.elapsed().as_millis() as u64,
        quarantined,
        complete: scan_complete,
        // The same paths the registry retention above ran against, so a caller
        // merging this result into an older list applies the rule the registry
        // already applied to its own rows.
        scanned_paths: scanned_paths
            .iter()
            .map(|path| path.display().to_string())
            .collect(),
    })
}

pub async fn get_default_plugin_paths() -> Result<Vec<String>, String> {
    Ok(PluginScanPolicy::platform_defaults().allowed_roots_as_strings())
}

/// The scan roots this policy allows, in the platform's own priority order,
/// paired with the reasons the rest were refused.
///
/// The path kept is the canonical one the policy authorized, not the caller's
/// spelling of it: the checks are made against the canonical path, so walking
/// anything else walks a directory the policy never looked at.
///
/// The ranking is the point of the sort. Which copy of a plugin installed in two
/// folders wins is decided by the order the roots are walked in, and that
/// decision belongs to the platform's priority order — per-user, then
/// machine-wide, then network — not to the order a caller happened to list them.
/// The sort is stable, so roots the platform does not list keep the caller's
/// order among themselves and come last.
///
/// A platform default root that is not a directory is skipped in silence,
/// because every scan requests all of them and a machine that has never
/// installed a format has none of that format's folders. Reporting those would
/// make the ordinary state of a machine look like a failed scan. A root under
/// one — a folder the user added — is still refused by name: the user typed it,
/// so its absence is theirs to see and fix.
///
/// Two requested roots that authorize to the same canonical folder — a Linux
/// distribution's `/usr/lib64 -> /usr/lib` symlink hands out exactly this —
/// keep only the first: pushing both would walk that folder's bundles twice
/// before `retain_first_candidate_per_path` runs, and a large-enough folder
/// walked twice exhausts `MAX_SCAN_CANDIDATES` on its own duplicate and drops
/// every root behind it.
pub(crate) fn prepare_authorized_scan_roots(
    policy: &PluginScanPolicy,
    requested: Vec<PathBuf>,
    reported_errors: &mut CandidateErrors,
) -> (Vec<(PathBuf, AuthorizedScanRoot)>, Vec<String>) {
    let mut ranked = Vec::new();
    let mut already_authorized = HashSet::new();
    let mut limit_errors = Vec::new();

    if requested.len() > MAX_SCAN_REQUEST_PATHS {
        limit_errors.push(format!(
            "Plugin scan request path limit exceeded: only the first {MAX_SCAN_REQUEST_PATHS} requested paths are considered"
        ));
    }

    for path in requested.into_iter().take(MAX_SCAN_REQUEST_PATHS) {
        let authorized = match policy.authorize_scan_root_with_identity(&path) {
            Ok(authorized) => authorized,
            Err(ScanRootOpenError::Policy(error)) => {
                reported_errors.push(|| error.to_string());
                continue;
            }
            Err(ScanRootOpenError::Pin(refusal)) => {
                reported_errors
                    .push(|| format!("Cannot open plugin scan path {}: {refusal}", path.display()));
                continue;
            }
        };
        if already_authorized.insert(authorized.canonical.clone()) {
            ranked.push((path, authorized));
        }
    }
    // Ranked before the limit applies, so the folders dropped are the
    // lowest-ranked ones, never the platform's own ahead of a user's.
    ranked.sort_by_key(|(_, root)| policy.root_rank(&root.canonical).unwrap_or(usize::MAX));
    (ranked, limit_errors)
}

pub(crate) fn open_authorized_scan_roots(
    policy: &PluginScanPolicy,
    ranked: Vec<(PathBuf, AuthorizedScanRoot)>,
    limit_errors: &mut Vec<String>,
    reported_errors: &mut CandidateErrors,
) -> Vec<PinnedDirectory> {
    let mut authorized = Vec::new();
    for (path, root) in ranked {
        if authorized.len() == MAX_SCAN_ROOTS {
            limit_errors.push(format!(
                "Plugin scan path limit exceeded: only the first {MAX_SCAN_ROOTS} folders are scanned"
            ));
            break;
        }
        // Re-open the directory and verify it carries the exact platform
        // identity recorded when the policy authorized it.
        let open_result = match root.directory {
            AuthorizedDirectory::Present(expected) => {
                PinnedDirectory::open_with_identity(&root.canonical, expected)
            }
            AuthorizedDirectory::Absent => match PinnedDirectory::open(&root.canonical) {
                Ok(_) => Err(PinRefusal::Moved),
                Err(error) => Err(error),
            },
        };
        let pinned = match open_result {
            Ok(pinned) => pinned,
            Err(PinRefusal::NotFound | PinRefusal::NotADirectory) => {
                if !policy.is_platform_default_root(&root.canonical) {
                    reported_errors.push(|| format!("Not a directory: {}", path.display()));
                }
                continue;
            }
            Err(refusal) => {
                reported_errors
                    .push(|| format!("Cannot open plugin scan path {}: {refusal}", path.display()));
                continue;
            }
        };
        authorized.push(pinned);
    }
    authorized
}

pub(crate) fn authorize_scan_roots(
    policy: &PluginScanPolicy,
    requested: Vec<PathBuf>,
    reported_errors: &mut CandidateErrors,
) -> (Vec<PinnedDirectory>, Vec<String>) {
    let (ranked, mut limit_errors) =
        prepare_authorized_scan_roots(policy, requested, reported_errors);
    let authorized = open_authorized_scan_roots(policy, ranked, &mut limit_errors, reported_errors);
    (authorized, limit_errors)
}

/// Whether the production scan policy would authorize `path` as a scan root.
///
/// The settings UI's add-a-folder action runs on this verdict, so it can only
/// offer what a scan can honor — the same authority `scan_plugins` enforces,
/// asked before the path is saved instead of being rejected on every scan
/// after. Every refusal reason (empty, relative, symlinked, outside the
/// platform roots and the granted folders) collapses to `false`: the caller
/// needs the verdict, and the user-facing wording is the renderer's, which
/// names the roots.
pub async fn is_scan_path_authorized(path: String) -> Result<bool, String> {
    Ok(PluginScanPolicy::production()
        .authorize_scan_root(Path::new(&path))
        .is_ok())
}
