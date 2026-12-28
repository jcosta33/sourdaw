use super::super::*;
use super::support::scan::*;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;
use crate::state::PluginRegistryEntry;
use daw_core::PluginId;
use daw_core::PluginInstanceId;
use daw_engine::timeline::DeviceKind;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use std::time::Instant;

/// How long any step of a concurrent-load test may take before the test
/// fails rather than hangs.
const CONCURRENT_LOAD_DEADLINE: Duration = Duration::from_secs(30);

/// A rescan double that tells the test it has started, holds until the
/// test releases it, and then answers like [`recording_rescan`].
///
/// The hold is bounded: a release that never comes — the test panicked
/// before sending it — ends at the deadline, and a dropped release (see
/// [`ReleaseOnDrop`]) ends it at once, so the double never parks its
/// thread for the life of the test process.
fn held_rescan(
    log: &VettingLog,
    answer: Result<(), String>,
    started: std::sync::mpsc::Sender<()>,
    release: std::sync::mpsc::Receiver<()>,
) -> impl PluginRescan {
    let answer_with = recording_rescan(log, answer);
    move |format: &str, path: &Path, plugin_id: &str, descriptor_id: &str| {
        // The test may already have given up and dropped its receiver.
        let _ = started.send(());
        let _ = release.recv_timeout(CONCURRENT_LOAD_DEADLINE);
        answer_with(format, path, plugin_id, descriptor_id)
    }
}

/// Releases a [`held_rescan`] when dropped, so a test that panics before
/// its explicit release still lets the held thread finish.
struct ReleaseOnDrop(std::sync::mpsc::Sender<()>);

impl ReleaseOnDrop {
    fn release(&self) {
        let _ = self.0.send(());
    }
}

impl Drop for ReleaseOnDrop {
    fn drop(&mut self) {
        self.release();
    }
}

fn join_before<T>(handle: std::thread::JoinHandle<T>, deadline: Instant, what: &str) -> T {
    while !handle.is_finished() {
        assert!(Instant::now() < deadline, "{what} did not finish in time");
        std::thread::yield_now();
    }
    handle
        .join()
        .unwrap_or_else(|_| panic!("{what} should not panic"))
}

fn spawn_load(
    state: &Arc<AppState>,
    scan_policy: &PluginScanPolicy,
    log: &VettingLog,
    instance_id: &str,
    rescan: impl PluginRescan,
) -> std::thread::JoinHandle<Result<PluginInstance, String>> {
    let state = Arc::clone(state);
    let scan_policy = scan_policy.clone();
    let log = Arc::clone(log);
    let instance_id = instance_id.to_string();
    std::thread::spawn(move || {
        crate::block_on_test(load_plugin_with_backend(
            PluginId("aaaa1111".to_string()),
            PluginInstanceId(instance_id),
            &NoWindowHost,
            &state,
            scan_policy,
            rescan,
            recording_construction(&log),
        ))
        .map_err(|error| error.to_string())
    })
}

/// Two loads of "aaaa1111" on two threads: the first one's rescan is held
/// until the second load is parked waiting on it — observed on the store,
/// not timed — and only then released.
///
/// The second load is handed a rescan double of its own, so a second
/// rescan would show in the log rather than hide. Every wait is bounded
/// and the held rescan is released on every exit, panics included.
///
/// The second load must also finish within [`WAKE_ALLOWANCE`] of the
/// release. A waiter nobody wakes still loads — it re-resolves when its
/// own wait times out, `RESCAN_WAIT_TIMEOUT` later — so without this bound
/// a lost wake-up would pass as a slow test.
fn load_twice_while_the_first_rescan_runs(
    state: &Arc<AppState>,
    scan_policy: PluginScanPolicy,
    log: &VettingLog,
    answer: Result<(), String>,
) -> (
    Result<PluginInstance, String>,
    Result<PluginInstance, String>,
) {
    let deadline = Instant::now() + CONCURRENT_LOAD_DEADLINE;
    let (started_sender, started) = std::sync::mpsc::channel();
    let (release_sender, release_receiver) = std::sync::mpsc::channel();
    let release = ReleaseOnDrop(release_sender);

    let first = spawn_load(
        state,
        &scan_policy,
        log,
        "first-concurrent-instance",
        held_rescan(log, answer.clone(), started_sender, release_receiver),
    );
    started
        .recv_timeout(CONCURRENT_LOAD_DEADLINE)
        .expect("the first load's rescan should start");
    let second = spawn_load(
        state,
        &scan_policy,
        log,
        "second-concurrent-instance",
        recording_rescan(log, answer),
    );

    while state.plugin_registry_store.rescan_waiters("aaaa1111") == 0 && !second.is_finished() {
        assert!(
            Instant::now() < deadline,
            "the second load neither waited on the rescan nor finished"
        );
        std::thread::yield_now();
    }
    release.release();
    let released = Instant::now();
    while !second.is_finished() {
        assert!(
            Instant::now() < deadline,
            "the second load did not finish in time"
        );
        std::thread::yield_now();
    }
    let waited = released.elapsed();

    let loads = (
        join_before(first, deadline, "the first load"),
        join_before(second, deadline, "the second load"),
    );
    assert!(
            waited < WAKE_ALLOWANCE,
            "the waiting load finished {waited:?} after the rescan was released: it was not woken when the rescan settled"
        );
    loads
}

/// How soon a waiting load must finish once the rescan it waits on is
/// released: far inside `RESCAN_WAIT_TIMEOUT`, which is what a waiter
/// nobody woke would take, and loose enough for a loaded CI runner.
const WAKE_ALLOWANCE: Duration = Duration::from_secs(3);

/// Settling a rescan wakes the loads waiting on it, and a woken load
/// resolves again at once — so the attempt must not settle until the
/// rescanned entry is in the registry. Holding the registry lock pins the
/// rescan between its answer and its publish; a waiter must still see the
/// rescan in progress there.
///
/// Mutation this catches: calling `RescanAttempt::resolved` before the
/// entry is inserted, which announces the rescan settled while a waiter
/// re-resolving would find no entry and start a rescan of its own.
#[test]
fn a_rescan_is_not_settled_before_its_entry_is_published() {
    let plugins = LoadFixtureRoot::create("vetting-settle-after-publish");
    let state = Arc::new(AppState::default());
    let published = plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);
    std::fs::write(
        &published[0].path,
        "a longer plugin binary than the one that was scanned",
    )
    .expect("the plugin should be updated in place");
    let log = vetting_log();
    let deadline = Instant::now() + CONCURRENT_LOAD_DEADLINE;
    let (started_sender, started) = std::sync::mpsc::channel();
    let (release_sender, release_receiver) = std::sync::mpsc::channel();
    let release = ReleaseOnDrop(release_sender);

    let load = spawn_load(
        &state,
        &plugins.scan_policy(),
        &log,
        "settle-after-publish-instance",
        held_rescan(&log, Ok(()), started_sender, release_receiver),
    );
    started
        .recv_timeout(CONCURRENT_LOAD_DEADLINE)
        .expect("the load's rescan should start");
    let registry = state
        .plugin_registry
        .lock()
        .expect("registry lock should be available");
    release.release();
    let settled_unpublished = state
        .plugin_registry_store
        .wait_for_rescan("aaaa1111", Instant::now() + Duration::from_secs(1));
    drop(registry);
    let loaded = join_before(load, deadline, "the load");

    assert!(
        !settled_unpublished,
        "the rescan was settled while its entry could not yet be in the registry"
    );
    loaded.expect("the rescanned plugin must load once its entry is published");
    assert_eq!(logged(&log, "rescan"), 1);
}

/// Two loads of one changed plugin at once — two devices of the same
/// plugin, a strip rebuilt while an activation is in flight — both load,
/// on the strength of one rescan: the second waits for the first's rescan
/// and then vets the entry it published.
///
/// Mutation this catches: answering a hit's `RescanClaim::InProgress`
/// with the busy refusal straight away, which fails the second load.
#[test]
fn a_second_load_of_a_changed_plugin_waits_for_the_first_ones_rescan() {
    let plugins = LoadFixtureRoot::create("vetting-concurrent-changed");
    let state = Arc::new(AppState::default());
    let published = plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);
    std::fs::write(
        &published[0].path,
        "a longer plugin binary than the one that was scanned",
    )
    .expect("the plugin should be updated in place");
    let log = vetting_log();

    let (first, second) =
        load_twice_while_the_first_rescan_runs(&state, plugins.scan_policy(), &log, Ok(()));

    first.expect("the load that rescanned must load");
    second.expect("the load that waited for that rescan must load too");
    assert_eq!(logged(&log, "rescan"), 1, "one rescan serves both loads");
    assert_eq!(logged(&log, "construct"), 2, "both loads construct");
}

/// The waiting load gets the refusal the first load's rescan recorded,
/// word for word, and starts no rescan of its own. The row is persisted,
/// as every scanned row is in production: a refused hit drops its stale
/// registry row, so the waiter re-resolves as a miss and reaches the
/// recorded refusal through the persisted last known location.
///
/// Mutation this catches: the immediate busy refusal on
/// `RescanClaim::InProgress`, which answers the second load with "already
/// being checked" rather than the reason the plugin was refused.
#[test]
fn a_second_load_of_a_changed_plugin_gets_the_first_ones_refusal() {
    let plugins = LoadFixtureRoot::create("vetting-concurrent-refused");
    let state = Arc::new(state_with_registry_file(&plugins.root));
    let published = plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);
    state.plugin_registry_store.persist(&key_scanned_plugins(
        &published,
        &fixture_fingerprints(&published),
    ));
    std::fs::write(
        &published[0].path,
        "a plugin that no longer declares itself",
    )
    .expect("the plugin should be updated in place");
    let log = vetting_log();

    let (first, second) = load_twice_while_the_first_rescan_runs(
        &state,
        plugins.scan_policy(),
        &log,
        Err("no plugin declared".to_string()),
    );

    let first = first.expect_err("a changed plugin whose rescan refuses must not load");
    let second = second.expect_err("the load that waited must not load either");
    assert_eq!(
        second, first,
        "the waiting load answers with the recorded refusal"
    );
    assert_eq!(
        logged(&log, "rescan"),
        1,
        "the refusal comes from one rescan"
    );
    assert_eq!(
        logged(&log, "construct"),
        0,
        "nothing refused is constructed"
    );
}

/// The same wait on the miss route: two loads of a plugin whose persisted
/// row hydration refused, so neither finds it in the registry, both load
/// from one rescan of its last known location.
///
/// Mutation this catches: answering a miss's `RescanClaim::InProgress`
/// with the busy refusal straight away.
#[test]
fn a_second_load_of_a_missing_plugin_waits_for_the_first_ones_rescan() {
    let fixture = PersistedRegistryFixture::create("activation-concurrent-miss");
    let plugin_path = fixture.write_plugin_file("Reverb.clap", b"clap-bytes");
    fixture.persist("aaaa1111", &plugin_path);
    std::fs::write(&plugin_path, b"clap-bytes-version-2")
        .expect("the plugin should be updated in place");
    let state = Arc::new(state_with_registry_file(&fixture.root));
    let log = vetting_log();

    let (first, second) =
        load_twice_while_the_first_rescan_runs(&state, fixture.scan_policy(), &log, Ok(()));

    first.expect("the load that rescanned must load");
    second.expect("the load that waited for that rescan must load too");
    assert!(
        state
            .plugin_registry
            .lock()
            .expect("registry lock")
            .get("aaaa1111")
            .is_some_and(|entry| entry.name == "Rescanned Reverb"),
        "the entry both loads used is the rescanned one, not a hydrated row"
    );
    assert_eq!(logged(&log, "rescan"), 1, "one rescan serves both loads");
    assert_eq!(logged(&log, "construct"), 2, "both loads construct");
}

/// The entry a changed hit's rescan publishes carries the fingerprint the
/// rescan took, so the next load of the same id vets it as unchanged.
///
/// Mutation this catches: publishing the rescanned entry with no
/// fingerprint, which sends every later load back through a rescan.
#[test]
fn a_rescanned_hit_loads_again_without_another_rescan() {
    let plugins = LoadFixtureRoot::create("vetting-rescanned-hit-keeps-fingerprint");
    let state = AppState::default();
    let published = plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);
    std::fs::write(&published[0].path, "an update the next load has to rescan")
        .expect("the plugin should be updated in place");
    let log = vetting_log();

    for _ in 0..2 {
        load_vetted(
            &plugins,
            &state,
            &NoWindowHost,
            &log,
            recording_rescan(&log, Ok(())),
        )
        .expect("a changed plugin that rescans cleanly must load");
    }

    assert_eq!(
        logged(&log, "rescan"),
        1,
        "the second load vets the rescanned entry"
    );
    assert_eq!(logged(&log, "construct"), 2, "both loads construct");
}

/// An entry nobody fingerprinted is a mismatch, never a pass: it gets the
/// one rescan before anything is constructed from it.
///
/// Mutation this catches: letting a missing recorded fingerprint match any
/// live one, which constructs the file unchecked.
#[test]
fn an_entry_with_no_recorded_fingerprint_is_rescanned_before_it_is_opened() {
    let plugins = LoadFixtureRoot::create("vetting-unfingerprinted-entry");
    let state = AppState::default();
    let path = plugins.insert_entry(
        &state,
        "aaaa1111",
        PluginRegistryEntry {
            path: "/plugins/Unfingerprinted.clap".to_string(),
            stable_id: "aaaa1111".to_string(),
            descriptor_id: "com.vendor.reverb".to_string(),
            format: "clap".to_string(),
            name: "Unfingerprinted".to_string(),
            num_inputs: 2,
            num_outputs: 2,
            has_custom_ui: false,
            capability_metadata_reason: None,
            chain_kind: DeviceKind::Effect,
            scanned_fingerprint: None,
        },
    );
    state
        .plugin_registry
        .lock()
        .expect("registry lock")
        .get_mut("aaaa1111")
        .expect("the entry was inserted")
        .scanned_fingerprint = None;
    let log = vetting_log();

    load_vetted(
        &plugins,
        &state,
        &NoWindowHost,
        &log,
        recording_rescan(&log, Ok(())),
    )
    .expect("an entry that rescans cleanly must load");

    assert_eq!(
        *log.lock().expect("vetting log"),
        [("rescan", path.clone()), ("construct", path)],
        "the unfingerprinted entry is rescanned once, and only then constructed"
    );
}

/// A refused changed-hit rescan takes every row that pointed at the stale
/// file out of the registry, not only the key that was asked for: the
/// plugin's other key would otherwise reach the file again through a
/// claim of its own and spawn a second rescan of a file already refused.
///
/// Mutation this catches: leaving the stale rows in the registry on
/// refusal.
#[test]
fn a_refused_hit_rescan_removes_the_stale_rows_under_every_key() {
    let plugins = LoadFixtureRoot::create("vetting-refusal-removes-every-key");
    let state = AppState::default();
    let published = plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);
    std::fs::write(
        &published[0].path,
        "a plugin that no longer declares itself",
    )
    .expect("the plugin should be updated in place");
    let log = vetting_log();

    load_vetted_by_key(
        &plugins,
        &state,
        "aaaa1111",
        &log,
        recording_rescan(&log, Err("no plugin declared".to_string())),
    )
    .expect_err("a changed plugin whose rescan refuses must not load");
    load_vetted_by_key(
        &plugins,
        &state,
        "com.vendor.reverb",
        &log,
        recording_rescan(&log, Err("no plugin declared".to_string())),
    )
    .expect_err("the same plugin by its other key must still refuse");

    assert_eq!(
        logged(&log, "rescan"),
        1,
        "the other key makes no second rescan"
    );
    assert_eq!(
        logged(&log, "construct"),
        0,
        "nothing refused is constructed"
    );
}

/// AC-001: a candidate already quarantined must not be handed to a scan
/// helper on an ordinary scan — proven here by the absence of any error
/// naming it, since a spawned helper reading this garbage file would
/// produce one — and the scan response must still name it, not drop it
/// silently.
#[test]
fn a_quarantined_candidate_is_skipped_and_still_named_in_the_response() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("quarantine-skip");
    let plugin_path = root.join("Hostile.clap");
    std::fs::write(&plugin_path, b"not a real clap bundle")
        .expect("fixture plugin file should be written");
    let policy = PluginScanPolicy::with_allowed_roots(vec![root.clone()]);

    let state = AppState::default();
    state.plugin_registry_store.quarantine_failure(
        &plugin_path,
        "Plugin scan helper exited unsuccessfully for Hostile.clap".to_string(),
        1_700_000_000_000,
    );

    let result = crate::block_on_test(scan_plugins_with_policy(
        vec![root.display().to_string()],
        false,
        policy,
        &state,
    ))
    .expect("a default scan over an authorized root should succeed");
    let _ = std::fs::remove_dir_all(&root);

    assert!(
        result.plugins.is_empty(),
        "a quarantined candidate must not be scanned: {:?}",
        result.plugins
    );
    assert!(
        !result
            .errors
            .iter()
            .any(|error| error.contains("Hostile.clap")),
        "a skipped candidate must not spawn a helper, which would have produced its own \
             error for this unparseable fixture: {:?}",
        result.errors
    );
    let quarantined = result
        .quarantined
        .iter()
        .find(|entry| entry.path == plugin_path.display().to_string())
        .expect("the scan response must name the quarantined binary, not drop it silently");
    assert_eq!(
        quarantined.reason,
        "Plugin scan helper exited unsuccessfully for Hostile.clap"
    );
}

/// AC-002: a retry clears the record before the helper runs, rather than
/// leaving the skip in place. Proven two ways: an error appears for the
/// path — a skipped candidate never reaches the helper, so never produces
/// one — and the seeded sentinel timestamp is gone, which only happens if
/// the old record was cleared before this run's own attempt (the fixture
/// is not a real CLAP bundle, so the helper fails again and the run's own
/// failure, dated to now rather than to the sentinel, replaces it).
#[test]
fn retrying_quarantined_clears_the_record_before_the_helper_runs() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("quarantine-retry");
    let plugin_path = root.join("Recovering.clap");
    std::fs::write(&plugin_path, b"not a real clap bundle")
        .expect("fixture plugin file should be written");
    let policy = PluginScanPolicy::with_allowed_roots(vec![root.clone()]);

    let state = AppState::default();
    const SEEDED_SENTINEL_TIMESTAMP: u64 = 1;
    state.plugin_registry_store.quarantine_failure(
        &plugin_path,
        "Plugin scan helper timed out".to_string(),
        SEEDED_SENTINEL_TIMESTAMP,
    );

    let result = crate::block_on_test(scan_plugins_with_policy(
        vec![root.display().to_string()],
        true,
        policy,
        &state,
    ))
    .expect("a retry scan over an authorized root should succeed");
    let _ = std::fs::remove_dir_all(&root);

    assert!(
        result
            .errors
            .iter()
            .any(|error| error.contains("Recovering.clap")),
        "a retried candidate must actually reach the helper, not stay skipped: {:?}",
        result.errors
    );
    if let Some(entry) = result
        .quarantined
        .iter()
        .find(|entry| entry.path == plugin_path.display().to_string())
    {
        assert_ne!(
            entry.quarantined_at_ms, SEEDED_SENTINEL_TIMESTAMP,
            "a record surviving the retry must be this run's own failure, not the \
                 pre-retry record left untouched"
        );
    }
}

/// The regression the existing retry test cannot see: it only proves the
/// helper *ran*, not that a *successful* retry actually leaves the
/// candidate un-quarantined. A retry whose helper fixes nothing and one
/// whose helper genuinely succeeds both need the pre-retry record gone —
/// this covers the success case by injecting a scan outcome instead of
/// spawning a real worker process, the way
/// `an_activation_miss_rescans_the_last_known_path_once` injects a rescan
/// outcome.
#[test]
fn retrying_quarantined_clears_the_record_when_the_helper_succeeds() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("quarantine-retry-success");
    let plugin_path = root.join("Recovered.clap");
    std::fs::write(&plugin_path, b"clap-bytes").expect("fixture plugin file should be written");
    let policy = PluginScanPolicy::with_allowed_roots(vec![root.clone()]);

    let state = AppState::default();
    state.plugin_registry_store.quarantine_failure(
        &plugin_path,
        "Plugin scan helper timed out".to_string(),
        1,
    );

    let result = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        true,
        policy,
        PRODUCTION_SCAN_BUDGET,
        &state,
        fake_successful_descriptor_scan,
        fake_successful_instance_scan,
    ))
    .expect("a retry scan whose helper succeeds should succeed");
    let _ = std::fs::remove_dir_all(&root);

    assert!(
        !result.plugins.is_empty(),
        "the injected success must actually publish a plugin: {:?}",
        result.plugins
    );
    assert!(
        result.complete,
        "a walk that reached every candidate is authoritative for the whole root"
    );
    assert_eq!(
        result.scanned_paths,
        vec![plugin_path.display().to_string()],
        "a complete walk names every candidate it reached"
    );
    assert!(
        state
            .plugin_registry_store
            .is_quarantined(&plugin_path)
            .is_none(),
        "a fixed plugin must not keep its quarantine badge after a successful retry"
    );
    assert!(
        result
            .quarantined
            .iter()
            .all(|entry| entry.path != plugin_path.display().to_string()),
        "the scan response must not still name a candidate the retry just cleared: {:?}",
        result.quarantined
    );
}
