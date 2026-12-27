//! Hydration, quarantine visibility and adoption of rows a scan process wrote..

use super::support::*;
use super::*;

/// A row persisted with no file identity, whose file is gone, must not
/// hydrate: a missing file and a missing identity both read as `None`, and
/// two `None`s are equal without being the same file.
///
/// Mutation this catches: dropping `recorded.is_some() &&` from
/// `entry_is_still_the_scanned_file`, which resolves the missing file.
#[test]
fn a_row_without_file_identity_whose_file_is_missing_does_not_hydrate() {
    let test_root = TestRegistryRoot::create("registry-hydrate-no-identity-missing");
    let missing_path = test_root.write_plugin_file("Gone.clap", b"clap-bytes");
    test_root
        .store()
        .persist(&one_row(&missing_path, "aaaa1111"));
    let location = test_root.root.join(REGISTRY_FILE_NAME);
    let mut document: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&location).expect("the registry file was written"))
            .expect("the registry file is JSON");
    for row in document["entries"]
        .as_object_mut()
        .expect("the document has entries")
        .values_mut()
    {
        row.as_object_mut()
            .expect("a row is an object")
            .remove("file_identity")
            .expect("this build writes file_identity, so the fixture removes it");
    }
    std::fs::write(
        &location,
        serde_json::to_vec(&document).expect("JSON writes"),
    )
    .expect("the identity-less document is written back");
    std::fs::remove_file(&missing_path).expect("the plugin file should be removable");

    let next_launch = test_root.store();
    let registry = Mutex::new(HashMap::new());
    next_launch.hydrate_into(&registry, &test_root.scan_policy());

    assert!(
        next_launch.last_known_entry("aaaa1111").is_some(),
        "the row must reach the file, or this test proves nothing about hydration"
    );
    assert!(
        registry
            .lock()
            .expect("registry lock should be available")
            .is_empty(),
        "a row with no recorded identity and no file must not become a registry hit"
    );
}

/// A quarantined candidate is scanned but publishes nothing, so the scan's
/// retention predicate reads it as gone. Its row is the last-known
/// location the activation miss path rescans, and an ordinary scan skips
/// the candidate, so a dropped row would never come back.
#[test]
fn a_completed_scan_keeps_the_row_of_a_quarantined_path() {
    let test_root = TestRegistryRoot::create("registry-removal-quarantined");
    let plugin_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
    let store = test_root.store();
    store.persist(&one_row(&plugin_path, "aaaa1111"));
    store.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);

    // Partial scan (nothing authorized by it) and complete scan (the root
    // is scanned and nothing was found) both read the row as gone.
    store.apply_completed_scan_removals(removing_every_row_under(&test_root));
    store.persist(&[]);

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    let last_known = next_launch
        .last_known_entry("aaaa1111")
        .expect("a quarantined path's row must survive a completed scan");
    assert_eq!(last_known.plugin.path, plugin_path.display().to_string());
    assert!(next_launch.is_quarantined(&plugin_path).is_some());
}

/// Only the quarantined path is spared: a sibling row the same scan reads
/// as gone still goes.
#[test]
fn a_completed_scan_still_removes_an_unquarantined_row_beside_a_quarantined_one() {
    let test_root = TestRegistryRoot::create("registry-removal-sibling");
    let hostile_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
    let gone_path = test_root.write_plugin_file("Gone.clap", b"clap-bytes-2");
    let store = test_root.store();
    let mut rows = one_row(&hostile_path, "hostile01");
    rows.extend(one_row(&gone_path, "gone0001"));
    store.persist(&rows);
    store.quarantine_failure(&hostile_path, "Plugin scan helper timed out".to_string(), 1);

    store.apply_completed_scan_removals(removing_every_row_under(&test_root));

    assert!(store.last_known_entry("hostile01").is_some());
    assert!(
        store.last_known_entry("gone0001").is_none(),
        "a scanned, unquarantined row that published nothing is gone from disk"
    );
}

/// A retry clears the quarantine before its helper runs; a row that then
/// publishes is replaced normally, and one that still publishes nothing
/// is removed like any other.
#[test]
fn a_cleared_quarantine_no_longer_spares_its_row() {
    let test_root = TestRegistryRoot::create("registry-removal-cleared");
    let plugin_path = test_root.write_plugin_file("Retried.clap", b"clap-bytes");
    let store = test_root.store();
    store.persist(&one_row(&plugin_path, "aaaa1111"));
    store.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
    store.clear_quarantine(&plugin_path);

    store.apply_completed_scan_removals(removing_every_row_under(&test_root));

    assert!(store.last_known_entry("aaaa1111").is_none());
}

/// A kept quarantined row is replaced by the retry's own publication.
#[test]
fn a_kept_quarantined_row_is_replaced_when_the_retry_publishes() {
    let test_root = TestRegistryRoot::create("registry-removal-retry-publishes");
    let plugin_path = test_root.write_plugin_file("Retried.clap", b"clap-bytes");
    let store = test_root.store();
    store.persist(&one_row(&plugin_path, "aaaa1111"));
    store.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
    store.apply_completed_scan_removals(removing_every_row_under(&test_root));

    store.clear_quarantine(&plugin_path);
    let mut republished = scanned_plugin(&plugin_path, "aaaa1111");
    republished.version = "2.0.0".to_string();
    store.persist(&rows_for(vec![("aaaa1111", republished)]));
    store.apply_completed_scan_removals(removing_nothing());

    let row = store
        .last_known_entry("aaaa1111")
        .expect("the republished row is kept");
    assert_eq!(row.plugin.version, "2.0.0");
}

/// A kept quarantined row must not become a registry hit on the next
/// launch: that would load in process a plugin whose helper just crashed.
#[test]
fn hydration_keeps_a_quarantined_row_as_last_known_but_not_loadable() {
    let test_root = TestRegistryRoot::create("registry-hydrate-quarantined");
    let plugin_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
    let store = test_root.store();
    store.persist(&one_row(&plugin_path, "aaaa1111"));
    store.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
    store.persist(&[]);

    let next_launch = test_root.store();
    let registry = Mutex::new(HashMap::new());
    next_launch.hydrate_into(&registry, &test_root.scan_policy());

    assert!(registry.lock().expect("registry lock").is_empty());
    assert!(next_launch.last_known_entry("aaaa1111").is_some());
}

/// The defect: nothing survived the process, so a saved project reopened
/// against an empty registry and failed every plugin in it.
#[test]
fn a_persisted_entry_resolves_again_in_a_new_process() {
    let test_root = TestRegistryRoot::create("registry-hydrate");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));

    // A second store over the same file is the next launch: nothing carries
    // over but what was written.
    let next_launch_registry = Mutex::new(HashMap::new());
    test_root
        .store()
        .hydrate_into(&next_launch_registry, &test_root.scan_policy());

    let registry = next_launch_registry.lock().expect("registry lock");
    let entry = registry
        .get("aaaa1111")
        .expect("the persisted entry must resolve without a new scan");
    assert_eq!(entry.path, plugin_path.display().to_string());
    assert_eq!(entry.descriptor_id, "com.vendor.reverb");
    assert_eq!(entry.name, "Vendor Reverb");
    assert_eq!(entry.format, "clap");
    assert_eq!(entry.stable_id, "aaaa1111");
}

/// The scan runs in its own process with its own store, so the file gains
/// a row after the session hydrated. A miss takes it from the file.
#[test]
fn a_row_the_scan_process_wrote_after_hydration_is_adopted_on_a_miss() {
    let test_root = TestRegistryRoot::create("registry-adopt-sibling");
    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&session_registry, &test_root.scan_policy());
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));

    session.adopt_entry_written_elsewhere(&session_registry, &test_root.scan_policy(), "aaaa1111");

    assert!(session.last_known_entry("aaaa1111").is_some());
    assert_eq!(
        session_registry
            .lock()
            .expect("registry lock")
            .get("aaaa1111")
            .expect("the scan process's row must be loadable here")
            .path,
        plugin_path.display().to_string()
    );
}

/// A row the file quarantines is still the plugin's last-known location,
/// so a load can rescan it, but it is never a registry hit.
#[test]
fn an_adopted_row_whose_path_the_file_quarantines_is_last_known_only() {
    let test_root = TestRegistryRoot::create("registry-adopt-quarantined");
    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&session_registry, &test_root.scan_policy());
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    let scan_process = test_root.store();
    scan_process.persist(&one_row(&plugin_path, "aaaa1111"));
    scan_process.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
    scan_process.persist(&[]);

    session.adopt_entry_written_elsewhere(&session_registry, &test_root.scan_policy(), "aaaa1111");

    assert!(session.last_known_entry("aaaa1111").is_some());
    assert!(session_registry.lock().expect("registry lock").is_empty());
}

/// A row whose plugin file was rewritten after the row was written
/// describes a file that is gone, so it is a last-known location and never
/// a registry hit. The rewrite changes the size, which the fingerprint
/// compares.
#[test]
fn an_adopted_row_whose_plugin_file_was_rewritten_is_last_known_only() {
    let test_root = TestRegistryRoot::create("registry-adopt-rewritten");
    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&session_registry, &test_root.scan_policy());
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));
    test_root.write_plugin_file("Reverb.clap", b"clap-bytes-of-another-length");

    session.adopt_entry_written_elsewhere(&session_registry, &test_root.scan_policy(), "aaaa1111");

    assert!(session.last_known_entry("aaaa1111").is_some());
    assert!(session_registry.lock().expect("registry lock").is_empty());
}

/// A row whose plugin file was removed after the row was written is a
/// last-known location and never a registry hit.
#[test]
fn an_adopted_row_whose_plugin_file_was_removed_is_last_known_only() {
    let test_root = TestRegistryRoot::create("registry-adopt-file-removed");
    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&session_registry, &test_root.scan_policy());
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));
    fs::remove_file(&plugin_path).expect("the plugin file should be removed");

    session.adopt_entry_written_elsewhere(&session_registry, &test_root.scan_policy(), "aaaa1111");

    assert!(session.last_known_entry("aaaa1111").is_some());
    assert!(session_registry.lock().expect("registry lock").is_empty());
}
