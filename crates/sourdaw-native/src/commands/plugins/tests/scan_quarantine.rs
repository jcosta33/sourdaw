use super::super::*;
use super::support::scan::*;
use crate::host::plugin_registry_store::scanned_file_fingerprint;
use crate::host::plugin_registry_store::scanned_file_path;
use crate::host::plugin_registry_store::PluginRegistryStore;
use crate::host::plugin_registry_store::ScanRow;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::host::plugin_scan_worker;
use crate::host::plugin_scan_worker::ScanFailure;
use crate::state::AppState;
use daw_plugin_host::scanner;
use daw_plugin_host::scanner::PluginFormat;
use daw_plugin_host::scanner::ScannedDescriptor;
use daw_plugin_host::scanner::ScannedPlugin;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

/// A descriptor backend for a bundle whose factory declares two plugins, in
/// a fixed order. Their identities differ, so both survive the scan's
/// per-identity retention and the order they came back in is observable.
fn recording_two_plugin_descriptor_scan(
    log: ScanCallLog,
) -> impl Fn(PluginFormat, &Path, Duration) -> Result<Vec<ScannedDescriptor>, ScanFailure> + Send + 'static
{
    move |_format, path, timeout| {
        record_scan_call(&log, path, timeout);
        Ok(vec![
            descriptor("com.vendor.first"),
            descriptor("com.vendor.second"),
        ])
    }
}

/// A bundle this build cannot resolve a module inside is still a plugin the
/// scan found and published, and dropping its row would mean the next
/// launch could not activate it — the exact failure this store exists to
/// prevent. It falls back to the weaker directory fingerprint the store
/// gave every plugin before modules were resolved at all.
///
/// Mutation this catches: removing the candidate-path fallback from
/// `scanned_file_path` persists nothing for this bundle, and the relaunch
/// resolves no row for it.
#[test]
fn a_bundle_with_no_resolvable_module_keeps_its_row() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("reuse-bundle-unresolvable");
    let bundle = root.join("Reverb.vst3");
    // A bundle directory and nothing this build recognises inside it.
    std::fs::create_dir_all(&bundle).expect("the bundle directory should be created");
    let state = state_with_registry_file(&root);

    let scan_with = |descriptors: &ScanCallLog, instances: &ScanCallLog| {
        crate::block_on_test(scan_plugins_with_backend(
            vec![root.display().to_string()],
            false,
            PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
            UNCONSTRAINED_SCAN_BUDGET,
            &state,
            recording_vst3_descriptor_scan(Arc::clone(descriptors), "Unresolvable Edition"),
            recording_instance_scan(Arc::clone(instances)),
        ))
        .expect("a scan over an authorized fixture root should succeed")
    };

    let first_scan = scan_with(&scan_call_log(), &scan_call_log());
    assert_eq!(
        first_scan.plugins.len(),
        1,
        "the scan must publish the bundle it found: {:?}",
        first_scan.plugins
    );
    assert!(
        scanned_file_path(&first_scan.plugins[0]).is_some(),
        "a bundle with no resolvable module still has a path to fingerprint"
    );

    scan_with(&scan_call_log(), &scan_call_log());
    let relaunched = registry_after_relaunch(&root);
    let _ = std::fs::remove_dir_all(&root);

    assert!(
        relaunched.contains_key(&scanner::stable_id(&bundle)),
        "the row must survive both scans and be there for the next launch: {:?}",
        relaunched.keys().collect::<Vec<_>>()
    );
}

/// The row a targeted activation rescan leaves behind: a descriptor was
/// read and no instance was ever created, so there is neither a parameter
/// contract nor a reason for its absence. Nobody asked — which is not the
/// same as asked and refused, and it must not pin an un-inspected plugin
/// out of every future scan.
///
/// Mutation this catches: relaxing `instance_inspection_answered` from
/// `&&` to `||` makes this row reusable, leaving the instance call count at
/// zero and the plugin's parameters unknown forever.
#[test]
fn a_row_no_instance_inspection_ever_ran_for_is_rescanned() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("reuse-uninspected-row");
    let plugin_path = root.join("Reverb.clap");
    std::fs::write(&plugin_path, b"clap-bytes").expect("fixture plugin should be written");
    let state = state_with_registry_file(&root);

    let uninspected = ScannedPlugin {
        id: scanner::stable_id(&plugin_path),
        name: "Vendor Reverb".to_string(),
        vendor: "Vendor".to_string(),
        format: "clap".to_string(),
        category: "effect".to_string(),
        path: plugin_path.display().to_string(),
        version: "1.0.0".to_string(),
        descriptor_id: "com.vendor.reverb".to_string(),
        num_inputs: 2,
        num_outputs: 2,
        num_parameters: 0,
        has_custom_ui: true,
        parameters: None,
        parameter_metadata_reason: None,
        capability_metadata_reason: None,
    };
    state.plugin_registry_store.persist(&[ScanRow {
        keys: vec![uninspected.id.clone()],
        fingerprint: scanned_file_fingerprint(&uninspected),
        plugin: uninspected,
    }]);

    let instance_calls = scan_call_log();
    let scan = scan_fixture_root(&root, false, &state, &scan_call_log(), &instance_calls);
    let _ = std::fs::remove_dir_all(&root);

    assert_eq!(
        scan_calls_for(&instance_calls, &plugin_path),
        1,
        "a row nothing ever inspected an instance for must be inspected now"
    );
    assert!(
        scan.plugins
            .first()
            .expect("the rescan must produce a row")
            .parameters
            .is_some(),
        "the scan that finally inspects the plugin must record its parameters: {:?}",
        scan.plugins
    );
}

/// One file can declare several plugins, and their order is the factory's,
/// not the registry's. The rows are keyed by identity, so nothing in the
/// stored map recovers that order — only the recorded position does. A
/// browse list that reordered a multi-plugin bundle on the first scan that
/// reused it would move plugins under the user's cursor for no reason.
///
/// Mutation this catches: sorting `reusable_rows` by
/// `Reverse(bundle_position)`, or dropping the sort for the map's own key
/// order, reverses or scrambles the second scan's rows against the first's.
#[test]
fn a_reused_files_plugins_come_back_in_the_order_its_factory_declared() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("reuse-bundle-order");
    let bundle_path = root.join("Duo.clap");
    std::fs::write(&bundle_path, b"clap-bytes").expect("fixture plugin should be written");
    let state = state_with_registry_file(&root);

    let scan_with = |descriptors: &ScanCallLog, instances: &ScanCallLog| {
        crate::block_on_test(scan_plugins_with_backend(
            vec![root.display().to_string()],
            false,
            PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
            UNCONSTRAINED_SCAN_BUDGET,
            &state,
            recording_two_plugin_descriptor_scan(Arc::clone(descriptors)),
            recording_instance_scan(Arc::clone(instances)),
        ))
        .expect("a scan over an authorized fixture root should succeed")
    };

    let first_scan = scan_with(&scan_call_log(), &scan_call_log());
    assert_eq!(
        first_scan.plugins.len(),
        2,
        "the fixture bundle must declare two plugins: {:?}",
        first_scan.plugins
    );

    let descriptor_calls = scan_call_log();
    let second_scan = scan_with(&descriptor_calls, &scan_call_log());
    let _ = std::fs::remove_dir_all(&root);

    assert_eq!(
        scan_calls_for(&descriptor_calls, &bundle_path),
        0,
        "an unchanged multi-plugin bundle must not be read again"
    );
    assert_eq!(
        second_scan
            .plugins
            .iter()
            .map(|plugin| plugin.descriptor_id.as_str())
            .collect::<Vec<_>>(),
        first_scan
            .plugins
            .iter()
            .map(|plugin| plugin.descriptor_id.as_str())
            .collect::<Vec<_>>(),
        "a reused file's plugins keep the order its factory declared them in"
    );
}

/// The other half of AC-002: the default incremental path must never
/// clear a quarantine record on its own, whatever else the scan finds.
#[test]
fn a_default_scan_never_clears_a_quarantine_record() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("quarantine-default-no-retry");
    let plugin_path = root.join("StillHostile.clap");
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
        false,
        policy,
        &state,
    ))
    .expect("a default scan over an authorized root should succeed");
    let _ = std::fs::remove_dir_all(&root);

    // Not just "still quarantined": a record a helper attempt overwrote
    // and re-quarantined would also read `is_some()`, so the timestamp has
    // to be the untouched sentinel and the helper must never have been
    // reached at all.
    let quarantined = state
        .plugin_registry_store
        .is_quarantined(&plugin_path)
        .expect("a default scan must never silently clear a quarantine record");
    assert_eq!(
        quarantined.quarantined_at_ms, SEEDED_SENTINEL_TIMESTAMP,
        "the record must be the untouched original, not a fresh one from a re-attempt"
    );
    assert!(
        !result
            .errors
            .iter()
            .any(|error| error.contains("StillHostile.clap")),
        "a default scan must never spawn a helper for a quarantined candidate: {:?}",
        result.errors
    );
}

/// The instance pass gets the same quarantine escape hatch the descriptor
/// pass already has (#2911). Before this, an instance-pass process
/// failure was discarded into the `parameter_metadata_reason` fallback
/// and never reached `is_process_failure` at all — so a candidate whose
/// `create_plugin` call hangs would exhaust `MAX_SCAN_DURATION` on every
/// single scan, without ever quarantining, rather than being isolated
/// after its first failure.
#[test]
fn an_instance_pass_process_failure_quarantines_the_bundle() {
    let store = PluginRegistryStore::in_memory_only();
    let path = Path::new("/plugins/HangsOnActivate.clap");
    let mut row = descriptor("com.vendor.hangs-on-activate");

    apply_instance_scan_result(&mut row, Err(ScanFailure::TimedOut), &store, path);

    assert_eq!(
        row.parameter_metadata_reason.as_deref(),
        Some(scanner::PARAMETER_METADATA_UNAVAILABLE_REASON),
        "the fallback must still apply so the published row explains its missing fields"
    );
    assert!(
        store.is_quarantined(path).is_some(),
        "an instance helper timeout must quarantine the bundle, exactly like a descriptor \
             helper timeout does"
    );
}

/// The other half: a data-level instance-pass refusal — the descriptor
/// pass succeeded, the deadline ran out, or the response was malformed —
/// is never evidence the binary itself is dangerous, so it must not
/// quarantine.
#[test]
fn an_instance_pass_data_level_refusal_does_not_quarantine() {
    let store = PluginRegistryStore::in_memory_only();
    let path = Path::new("/plugins/RanOutOfTime.clap");
    let mut row = descriptor("com.vendor.ran-out-of-time");

    apply_instance_scan_result(
        &mut row,
        Err(ScanFailure::Refused("deadline".to_string())),
        &store,
        path,
    );

    assert_eq!(
        row.parameter_metadata_reason.as_deref(),
        Some(scanner::PARAMETER_METADATA_UNAVAILABLE_REASON)
    );
    assert!(
        store.is_quarantined(path).is_none(),
        "a deadline miss is not a process failure and must not quarantine the bundle"
    );
}

/// A response-write refusal is the helper's limit, not the plugin's
/// silence (#3866): the row must carry the helper-limit reason instead of
/// the generic inspection fallback, and must not quarantine. Mutation this
/// catches: dropping the `is_response_limit_refusal` branch in
/// `apply_instance_scan_result` leaves the generic reason in place.
#[test]
fn an_instance_pass_response_limit_refusal_names_the_helpers_limit() {
    let store = PluginRegistryStore::in_memory_only();
    let path = Path::new("/plugins/HugeParameterList.vst3");
    let mut row = descriptor("com.vendor.huge-parameter-list");
    let error = ScanFailure::ResponseWriteRefused {
        path: path.to_path_buf(),
    };

    apply_instance_scan_result(&mut row, Err(error), &store, path);

    assert_eq!(
        row.parameter_metadata_reason.as_deref(),
        Some(plugin_scan_worker::response_limit_metadata_reason().as_str()),
        "the row must blame the helper's limit rather than the plugin's silence"
    );
    assert!(
        store.is_quarantined(path).is_none(),
        "a helper write refusal is not evidence against the binary"
    );
}
