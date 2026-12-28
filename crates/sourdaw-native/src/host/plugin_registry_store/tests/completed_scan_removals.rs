//! Completed-scan removal scopes, pending removals and stale-row adoption..

use super::support::*;
use super::*;

/// A completed scan here that removed a row outranks the file's copy: the
/// removal is this process's decision, and the file only lags it.
#[test]
fn a_row_a_completed_scan_here_removed_is_not_adopted_from_the_file() {
    let test_root = TestRegistryRoot::create("registry-adopt-removed");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));
    // Hydrated, never written here: the removal alone is this process's
    // decision about the key.
    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    session.apply_completed_scan_removals(removing_every_row_under(&test_root));

    session.adopt_entry_written_elsewhere(&session_registry, &test_root.scan_policy(), "aaaa1111");

    assert!(session.last_known_entry("aaaa1111").is_none());
    assert!(session_registry.lock().expect("registry lock").is_empty());
}

/// The removal reaches a row the scan process wrote after this one hydrated
/// when it persists, so a miss before that persist must not adopt the same
/// row back: it would put a plugin the scan found gone into the registry.
#[test]
fn a_row_the_scan_process_wrote_after_hydration_is_not_adopted_once_a_completed_scan_here_removed_it(
) {
    let test_root = TestRegistryRoot::create("registry-adopt-removed-unheld");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&session_registry, &test_root.scan_policy());
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));
    session.apply_completed_scan_removals(removing_every_row_under(&test_root));

    session.adopt_entry_written_elsewhere(&session_registry, &test_root.scan_policy(), "aaaa1111");

    assert!(session.last_known_entry("aaaa1111").is_none());
    assert!(session_registry.lock().expect("registry lock").is_empty());
}

/// A partial scan owns only the paths it scanned: a row under a root it did
/// not scan survives it, in memory, in the file and for adoption.
#[test]
fn a_partial_scan_here_keeps_every_row_at_a_path_it_did_not_scan() {
    let test_root = TestRegistryRoot::create("registry-partial-scan-keeps");
    let scanned_path = test_root.write_plugin_file("Scanned.clap", b"clap-bytes-scanned");
    let unscanned_path = test_root.write_plugin_file("Unscanned.clap", b"clap-bytes-unscanned");
    let other_process = test_root.store();
    other_process.persist(&one_row(&scanned_path, "aaaa1111"));
    other_process.persist(&one_row(&unscanned_path, "bbbb2222"));
    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&session_registry, &test_root.scan_policy());
    let late_path = test_root.write_plugin_file("Late.clap", b"clap-bytes-late");
    other_process.persist(&one_row(&late_path, "cccc3333"));

    session.apply_completed_scan_removals(CompletedScanScope::new(
        false,
        Vec::new(),
        vec![scanned_path.clone()],
    ));
    session.adopt_entry_written_elsewhere(&session_registry, &test_root.scan_policy(), "cccc3333");
    session.persist(&[]);

    assert!(session.last_known_entry("aaaa1111").is_none());
    assert!(session.last_known_entry("bbbb2222").is_some());
    assert!(
        session.last_known_entry("cccc3333").is_some(),
        "a row at a path the partial scan did not scan is still adopted"
    );
    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(next_launch.last_known_entry("aaaa1111").is_none());
    assert!(next_launch.last_known_entry("bbbb2222").is_some());
    assert!(next_launch.last_known_entry("cccc3333").is_some());
}

/// A completed scan of one root keeps (and still adopts) rows under a
/// sibling root whose path shares the scanned root's string prefix.
#[test]
fn a_completed_scan_of_one_root_still_adopts_a_sibling_root_sharing_its_prefix() {
    let test_root = TestRegistryRoot::create("registry-adopt-sibling-prefix");
    let scanned_root = test_root.root.join("plugins");
    let sibling_root = test_root.root.join("plugins-other");
    fs::create_dir_all(&sibling_root).expect("sibling plugin root should be created");
    let gone_path = scanned_root.join("Gone.clap");
    let sibling_path = sibling_root.join("Sibling.clap");
    fs::write(&gone_path, b"clap-bytes-gone").expect("gone plugin file should be written");
    fs::write(&sibling_path, b"clap-bytes-sibling").expect("sibling plugin file should be written");
    let policy =
        PluginScanPolicy::with_allowed_roots(vec![scanned_root.clone(), sibling_root.clone()]);
    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&session_registry, &policy);
    let other_process = test_root.store();
    other_process.persist(&one_row(&gone_path, "gone1111"));
    other_process.persist(&one_row(&sibling_path, "sibl2222"));

    session.apply_completed_scan_removals(CompletedScanScope::new(
        true,
        vec![scanned_root],
        Vec::new(),
    ));
    session.adopt_entry_written_elsewhere(&session_registry, &policy, "gone1111");
    session.adopt_entry_written_elsewhere(&session_registry, &policy, "sibl2222");

    assert!(session.last_known_entry("gone1111").is_none());
    assert!(!session_registry
        .lock()
        .expect("registry lock")
        .contains_key("gone1111"));
    assert!(
        session.last_known_entry("sibl2222").is_some(),
        "a sibling root sharing the scanned root's string prefix must still be adopted"
    );
    assert!(session_registry
        .lock()
        .expect("registry lock")
        .contains_key("sibl2222"));

    session.persist(&[]);
    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &policy);
    assert!(next_launch.last_known_entry("gone1111").is_none());
    assert!(next_launch.last_known_entry("sibl2222").is_some());
}

/// A partial scan after a complete scan of a different root removes only
/// what each scan owns, leaving an uncovered row intact in memory and on
/// disk.
#[test]
fn a_partial_scan_after_a_complete_one_removes_only_what_each_owns() {
    let test_root = TestRegistryRoot::create("registry-partial-after-complete");
    let first_root = test_root.root.join("plugins");
    let complete_root = first_root.join("elsewhere");
    fs::create_dir_all(&complete_root).expect("complete scan root should be created");
    let complete_gone_path = complete_root.join("CompleteGone.clap");
    fs::write(&complete_gone_path, b"clap-bytes-complete")
        .expect("complete-gone plugin file should be written");
    let partial_gone_path = test_root.write_plugin_file("PartialGone.clap", b"clap-bytes-partial");
    let kept_path = test_root.write_plugin_file("Kept.clap", b"clap-bytes-kept");
    let other_process = test_root.store();
    other_process.persist(&one_row(&complete_gone_path, "comp1111"));
    other_process.persist(&one_row(&partial_gone_path, "part2222"));
    other_process.persist(&one_row(&kept_path, "kept3333"));
    let session = test_root.store();
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());

    session.apply_completed_scan_removals(CompletedScanScope::new(
        true,
        vec![complete_root],
        Vec::new(),
    ));
    session.apply_completed_scan_removals(CompletedScanScope::new(
        false,
        Vec::new(),
        vec![partial_gone_path.clone()],
    ));

    assert!(session.last_known_entry("comp1111").is_none());
    assert!(session.last_known_entry("part2222").is_none());
    assert!(
        session.last_known_entry("kept3333").is_some(),
        "neither scan covered this plugin's path"
    );

    session.persist(&[]);
    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(next_launch.last_known_entry("comp1111").is_none());
    assert!(next_launch.last_known_entry("part2222").is_none());
    assert!(
        next_launch.last_known_entry("kept3333").is_some(),
        "neither scan covered this plugin's path"
    );
}

/// A targeted rescan persists from the session process. Writing that
/// process's view back whole erased every row the scan process had
/// written since, so the next launch lost a plugin the user had scanned.
#[test]
fn a_persist_here_keeps_a_row_the_scan_process_wrote_after_hydration() {
    let test_root = TestRegistryRoot::create("registry-persist-keeps-sibling");
    let session = test_root.store();
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    let scanned_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    test_root
        .store()
        .persist(&one_row(&scanned_path, "aaaa1111"));
    let rescanned_path = test_root.write_plugin_file("Delay.clap", b"clap-bytes-2");

    session.persist(&one_row(&rescanned_path, "bbbb2222"));

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(
        next_launch.last_known_entry("aaaa1111").is_some(),
        "the scan process's row must survive a persist from the session"
    );
    assert!(next_launch.last_known_entry("bbbb2222").is_some());
}

/// The merge defers to the file only for keys this process never decided
/// about: a removal made here still reaches the file.
#[test]
fn a_persist_here_still_writes_out_a_row_a_completed_scan_here_removed() {
    let test_root = TestRegistryRoot::create("registry-persist-removal");
    let gone_path = test_root.write_plugin_file("Gone.clap", b"clap-bytes");
    let kept_path = test_root.write_plugin_file("Kept.clap", b"clap-bytes-2");
    test_root.store().persist(&one_row(&gone_path, "gone0001"));
    // Hydrated, never written here: the scan process removing a plugin the
    // user uninstalled, which it only ever read from the file.
    let session = test_root.store();
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    session.apply_completed_scan_removals(removing_every_row_under(&test_root));

    session.persist(&one_row(&kept_path, "kept0001"));

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(next_launch.last_known_entry("gone0001").is_none());
    assert!(next_launch.last_known_entry("kept0001").is_some());
}

/// A clear here is this process's own decision, but once it is written the
/// other process's later quarantine of the same path is the file's news:
/// either view quarantining the path keeps its row from being a hit.
#[test]
fn a_path_cleared_here_and_quarantined_again_there_is_not_adopted_as_a_hit() {
    let test_root = TestRegistryRoot::create("registry-adopt-requarantined");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&session_registry, &test_root.scan_policy());
    session.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
    session.clear_quarantine(&plugin_path);
    session.persist(&[]);
    let scan_process = test_root.store();
    scan_process.persist(&one_row(&plugin_path, "aaaa1111"));
    scan_process.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 2);
    scan_process.persist(&[]);

    session.adopt_entry_written_elsewhere(&session_registry, &test_root.scan_policy(), "aaaa1111");

    assert!(session.last_known_entry("aaaa1111").is_some());
    assert!(
        session_registry.lock().expect("registry lock").is_empty(),
        "a path the file quarantines must not load because this process once cleared it"
    );
}

/// Hydration keeps a refused row as the last-known location, and that row
/// is the file's record, not a decision: a fresh row the other process
/// writes for the moved or reinstalled plugin replaces it.
#[test]
fn a_row_hydration_refused_is_replaced_by_the_fresh_row_written_elsewhere() {
    let test_root = TestRegistryRoot::create("registry-adopt-over-stale");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));
    test_root.write_plugin_file("Reverb.clap", b"clap-bytes-of-another-length");
    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&session_registry, &test_root.scan_policy());
    assert!(session_registry.lock().expect("registry lock").is_empty());
    assert!(session.last_known_entry("aaaa1111").is_some());
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));

    session.adopt_entry_written_elsewhere(&session_registry, &test_root.scan_policy(), "aaaa1111");

    assert!(
        session_registry
            .lock()
            .expect("registry lock")
            .contains_key("aaaa1111"),
        "the fresh row for the rewritten plugin must be a registry hit"
    );
    assert_eq!(
        session
            .last_known_entry("aaaa1111")
            .expect("the key keeps a last-known row")
            .file_size_bytes,
        b"clap-bytes-of-another-length".len() as u64,
        "the last-known row must be the fresh one, not the refused stale one"
    );
}

/// A removal written to the file is the file's news like any other: when
/// the other process writes the key again, the key is adoptable again.
#[test]
fn a_row_removed_and_written_here_is_adopted_when_written_again_elsewhere() {
    let test_root = TestRegistryRoot::create("registry-adopt-after-written-removal");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));
    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&session_registry, &test_root.scan_policy());
    assert!(session_registry
        .lock()
        .expect("registry lock")
        .contains_key("aaaa1111"));
    session.apply_completed_scan_removals(removing_every_row_under(&test_root));
    // What the scan publisher does to the live registry beside the store.
    session_registry.lock().expect("registry lock").clear();
    session.persist(&[]);
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));

    session.adopt_entry_written_elsewhere(&session_registry, &test_root.scan_policy(), "aaaa1111");

    assert!(
        session_registry
            .lock()
            .expect("registry lock")
            .contains_key("aaaa1111"),
        "a reinstalled plugin must resolve again once the removal is on disk"
    );
}

/// A row written here once stops outranking the file: when the other
/// process's completed scan removes it, a later persist here must not
/// write it back.
#[test]
fn a_row_written_here_and_removed_there_is_not_restored_by_a_later_persist() {
    let test_root = TestRegistryRoot::create("registry-persist-after-removal-elsewhere");
    let first_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    let second_path = test_root.write_plugin_file("Delay.clap", b"clap-bytes-2");
    let session = test_root.store();
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    session.persist(&one_row(&first_path, "xxxx0001"));
    let scan_process = test_root.store();
    scan_process.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    scan_process.apply_completed_scan_removals(removing_every_row_under(&test_root));
    scan_process.persist(&[]);

    session.persist(&one_row(&second_path, "yyyy0002"));

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(
        next_launch.last_known_entry("xxxx0001").is_none(),
        "a row the other process's completed scan removed must stay removed"
    );
    assert!(next_launch.last_known_entry("yyyy0002").is_some());
}

/// A completed scan here found the plugin gone, and the row for it was
/// written by the other process after this one hydrated: the removal must
/// reach the file's row, which this process never held.
#[test]
fn a_completed_scan_here_removes_a_row_the_scan_process_wrote_after_hydration() {
    let test_root = TestRegistryRoot::create("registry-removal-reaches-sibling-row");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    let session = test_root.store();
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));
    fs::remove_file(&plugin_path).expect("the plugin file should be removed");

    session.apply_completed_scan_removals(removing_every_row_under(&test_root));
    session.persist(&[]);

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(
        next_launch.last_known_entry("aaaa1111").is_none(),
        "a row for a plugin this scan found gone must not outlive the scan"
    );
}

/// A write that fails leaves the file as it was, so the decisions it would
/// have carried stay pending and the next persist writes them.
#[cfg(unix)]
#[test]
fn a_failed_persist_keeps_a_completed_scans_removals_for_the_next_one() {
    use std::os::unix::fs::PermissionsExt;

    let test_root = TestRegistryRoot::create("registry-failed-write-keeps-removals");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    let session = test_root.store();
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));
    fs::remove_file(&plugin_path).expect("the plugin file should be removed");
    session.apply_completed_scan_removals(removing_every_row_under(&test_root));

    // The temporary file cannot be created in a directory nobody may write.
    fs::set_permissions(&test_root.root, fs::Permissions::from_mode(0o555))
        .expect("the registry directory should become read-only");
    session.persist(&[]);
    fs::set_permissions(&test_root.root, fs::Permissions::from_mode(0o755))
        .expect("the registry directory should become writable again");
    let after_failed_write = test_root.store();
    after_failed_write.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(
        after_failed_write.last_known_entry("aaaa1111").is_some(),
        "the fixture's write must have failed, or it proves nothing about retaining the scope"
    );

    session.persist(&[]);

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(
        next_launch.last_known_entry("aaaa1111").is_none(),
        "the removal a failed write could not carry must reach the file on the next persist"
    );
}

/// A write that fails leaves the file as it was, so a row scanned here
/// stays a decision not yet written and the next persist carries it.
///
/// Mutation this catches: clearing `entries_touched` before the write
/// result is checked, which lets the file's rows outrank the unwritten one.
#[cfg(unix)]
#[test]
fn a_failed_persist_keeps_a_row_scanned_here_for_the_next_one() {
    use std::os::unix::fs::PermissionsExt;

    let test_root = TestRegistryRoot::create("registry-failed-write-keeps-scanned-row");
    let other_path = test_root.write_plugin_file("Other.clap", b"clap-bytes");
    let scanned_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes-reverb");
    // The file must exist so a persist reads it rather than taking this
    // process's view whole.
    test_root.store().persist(&one_row(&other_path, "bbbb2222"));
    let session = test_root.store();
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());

    fs::set_permissions(&test_root.root, fs::Permissions::from_mode(0o555))
        .expect("the registry directory should become read-only");
    session.persist(&one_row(&scanned_path, "aaaa1111"));
    fs::set_permissions(&test_root.root, fs::Permissions::from_mode(0o755))
        .expect("the registry directory should become writable again");
    let after_failed_write = test_root.store();
    after_failed_write.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(
        after_failed_write.last_known_entry("aaaa1111").is_none(),
        "the fixture's write must have failed, or it proves nothing about retaining the row"
    );

    session.persist(&[]);

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(
        next_launch.last_known_entry("aaaa1111").is_some(),
        "the row a failed write could not carry must reach the file on the next persist"
    );
}

/// Completed scans of one root that never reach a write fold into one
/// pending root, however many there are.
#[test]
fn many_completed_scans_of_one_root_keep_bounded_pending_removals() {
    let test_root = TestRegistryRoot::create("registry-pending-removals-bounded");
    let session = test_root.store();
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());

    for _ in 0..100 {
        session.apply_completed_scan_removals(removing_every_row_under(&test_root));
    }

    assert_eq!(session.pending_removal_extent(), (1, 0));
}

/// Two completed scans of one root: the second finds a plugin the first
/// missed, and the row of a plugin neither found is still removed.
#[test]
fn a_later_scan_refinding_a_path_keeps_its_row_and_a_path_neither_found_is_removed() {
    let test_root = TestRegistryRoot::create("registry-two-scans-one-root");
    let refound_path = test_root.write_plugin_file("Refound.clap", b"clap-bytes-refound");
    let missed_path = test_root.write_plugin_file("Missed.clap", b"clap-bytes-missed");
    let other_process = test_root.store();
    other_process.persist(&one_row(&refound_path, "aaaa1111"));
    other_process.persist(&one_row(&missed_path, "bbbb2222"));
    let session = test_root.store();
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());

    session.apply_completed_scan_removals(removing_every_row_under(&test_root));
    session.apply_completed_scan_removals(removing_every_row_under(&test_root));
    session.persist(&one_row(&refound_path, "aaaa1111"));

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(
        next_launch.last_known_entry("aaaa1111").is_some(),
        "the second scan found this plugin, so its row must be in the file"
    );
    assert!(
        next_launch.last_known_entry("bbbb2222").is_none(),
        "no scan found this plugin, so its row must not outlive them"
    );
}

/// A path this process quarantined and has not written is quarantined for
/// adoption too: the file's row becomes the last-known location and no
/// registry hit.
///
/// Mutation this catches: dropping the `stored.quarantine` half of the
/// quarantine check in `adopt_entry_written_elsewhere`.
#[test]
fn a_path_quarantined_here_and_unwritten_is_not_adopted_as_a_hit() {
    let test_root = TestRegistryRoot::create("registry-adopt-unwritten-quarantine");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&session_registry, &test_root.scan_policy());
    session.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));

    session.adopt_entry_written_elsewhere(&session_registry, &test_root.scan_policy(), "aaaa1111");

    assert!(session.last_known_entry("aaaa1111").is_some());
    assert!(
        session_registry.lock().expect("registry lock").is_empty(),
        "a path quarantined in this process must not load from the file's row"
    );
}
