//! Quarantine persistence, clearing, sibling merges and removals..

use super::support::*;
use super::*;

/// AC-001: a quarantine recorded and persisted in one process must survive
/// into the next one, the same way a scanned entry does.
#[test]
fn a_persisted_quarantine_survives_reload() {
    let test_root = TestRegistryRoot::create("registry-quarantine-reload");
    let plugin_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
    let store = test_root.store();
    store.quarantine_failure(
        &plugin_path,
        "Plugin scan helper exited unsuccessfully for Hostile.clap".to_string(),
        1_700_000_000_000,
    );
    store.persist(&[]);

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());

    let quarantined = next_launch
        .is_quarantined(&plugin_path)
        .expect("the quarantine record must survive a reload");
    assert_eq!(quarantined.path, plugin_path.display().to_string());
    assert_eq!(
        quarantined.reason,
        "Plugin scan helper exited unsuccessfully for Hostile.clap"
    );
    assert_eq!(quarantined.quarantined_at_ms, 1_700_000_000_000);
}

/// A clean scan of a healthy set must not carry a stray quarantine record
/// through `persist`'s union: clearing it in memory and persisting must
/// remove it from the file, not just from this process's view.
#[test]
fn clearing_a_quarantine_and_persisting_removes_it_from_disk() {
    let test_root = TestRegistryRoot::create("registry-quarantine-clear");
    let plugin_path = test_root.write_plugin_file("Recovered.clap", b"clap-bytes");
    let store = test_root.store();
    store.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
    store.persist(&[]);

    store.clear_quarantine(&plugin_path);
    store.persist(&[]);

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(
        next_launch.is_quarantined(&plugin_path).is_none(),
        "a cleared quarantine must not survive its own persist"
    );
}

/// The scan runs in a separate process with its own store while the main
/// process persists on its own paths (a targeted rescan, another scan) —
/// two writers over the same file is the normal topology, not an edge
/// case. A store that never itself decided about a key must not erase a
/// sibling's quarantine of that key merely by persisting something else.
#[test]
fn a_sibling_processs_quarantine_survives_a_persist_that_never_touched_it() {
    let test_root = TestRegistryRoot::create("registry-quarantine-cross-process");
    let plugin_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");

    // Store A: the main process, hydrated before the scan process ever
    // quarantines anything.
    let store_a = test_root.store();
    store_a.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());

    // Store B: the separate scan process, with its own in-memory state,
    // quarantines the binary and persists.
    let store_b = test_root.store();
    store_b.quarantine_failure(
        &plugin_path,
        "Plugin scan helper exited unsuccessfully for Hostile.clap".to_string(),
        1_700_000_000_000,
    );
    store_b.persist(&[]);

    // Store A persists next, having never touched the quarantine column
    // at all. A straight replace with A's stale in-memory copy (empty)
    // would erase B's row here.
    store_a.persist(&[]);

    // Store C: a fresh launch, must still see the row B wrote.
    let store_c = test_root.store();
    store_c.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    let quarantined = store_c
        .is_quarantined(&plugin_path)
        .expect("a persist from a store that never touched the key must not erase it");
    assert_eq!(quarantined.path, plugin_path.display().to_string());
}

/// A sibling's quarantine record must not depend on this build's ability to
/// read the sibling's rows. The two columns fail independently — a row
/// shape from a newer build, or one file corruption — and reading the whole
/// document to reach one column ties them together: the parse fails, the
/// column reads as empty, and the persist writes that emptiness back,
/// un-quarantining a binary whose scan helper crashed.
///
/// Mutation this catches: reaching the quarantine column through
/// `read_registry_document` again.
#[test]
fn a_persist_keeps_a_siblings_quarantine_when_the_entries_column_is_unreadable() {
    let test_root = TestRegistryRoot::create("registry-quarantine-unreadable-entries");
    let plugin_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
    let quarantined_key = plugin_path.display().to_string();

    // A row of the wrong shape: `bundle_position` is a number in every
    // document this build writes, so the whole document fails to
    // deserialize while staying valid JSON.
    let unreadable = format!(
        r#"{{"schema_version":{SCAN_REGISTRY_SCHEMA_VERSION},
                "entries":{{"aaaa1111":{{"bundle_position":"first"}}}},
                "quarantine":{{{key}:{{"path":{key},
                    "reason":"Plugin scan helper exited unsuccessfully for Hostile.clap",
                    "quarantined_at_ms":1700000000000}}}}}}"#,
        key = serde_json::to_string(&quarantined_key)
            .expect("a path should serialize as a JSON string"),
    );
    let location = test_root.root.join(REGISTRY_FILE_NAME);
    fs::write(&location, unreadable).expect("the fixture document should be written");
    assert!(
        read_registry_document(&location).is_none(),
        "the fixture must be a document this build cannot read whole, or it \
             proves nothing about reading one column out of one it cannot"
    );

    // A store that has decided nothing about the quarantine column, doing
    // the one thing that rewrites the file.
    test_root.store().persist(&[]);

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    let quarantined = next_launch
        .is_quarantined(&plugin_path)
        .expect("a quarantine beside an unreadable entries column must survive the persist");
    assert_eq!(quarantined.path, quarantined_key);
}

/// A document from another schema must not donate its quarantine rows
/// into this build's file, even though those rows deserialize cleanly on
/// their own shape. `read_registry_file` reads only the keyed columns, so
/// without its own schema gate a mismatched `schema_version` on the whole
/// document would still leave a readable `quarantine` map — and a persist
/// from a store that never touched the key would copy that map, verbatim,
/// into the schema-[`SCAN_REGISTRY_SCHEMA_VERSION`] document it writes,
/// resurrecting a row [`read_registry_document`]'s whole-document check
/// would otherwise have discarded.
///
/// Mutation this catches: dropping the `schema_version == SCAN_REGISTRY_SCHEMA_VERSION`
/// filter in `read_registry_file`.
#[test]
fn a_persist_reads_no_quarantine_out_of_a_document_from_another_schema() {
    let test_root = TestRegistryRoot::create("registry-quarantine-other-schema");
    let plugin_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");

    // A valid, current-schema document carrying one quarantine row.
    let writer = test_root.store();
    writer.quarantine_failure(
        &plugin_path,
        "Plugin scan helper exited unsuccessfully for Hostile.clap".to_string(),
        1_700_000_000_000,
    );
    writer.persist(&[]);

    // Rewritten to another schema, the way
    // `a_registry_file_from_another_schema_reads_as_an_absent_one` does.
    let location = test_root.root.join(REGISTRY_FILE_NAME);
    let mut document: PersistedScanRegistry =
        serde_json::from_slice(&fs::read(&location).expect("registry should be readable"))
            .expect("registry should parse");
    assert!(
        !document.quarantine.is_empty(),
        "the fixture must carry a quarantine row, or it proves nothing about reading one \
             out of a document from another schema"
    );
    document.schema_version = SCAN_REGISTRY_SCHEMA_VERSION + 1;
    fs::write(
        &location,
        serde_json::to_vec(&document).expect("registry should serialize"),
    )
    .expect("registry should be rewritten");

    // A store that has decided nothing about the quarantine column,
    // persisting nothing of its own — the one path that would resurrect
    // the other schema's row into a current-schema document if the
    // column's own gate were missing.
    test_root.store().persist(&[]);

    let rewritten: PersistedScanRegistry =
        serde_json::from_slice(&fs::read(&location).expect("registry should be readable"))
            .expect("registry should parse");
    assert_eq!(
        rewritten.schema_version, SCAN_REGISTRY_SCHEMA_VERSION,
        "the persist must have rewritten the file at this build's schema"
    );
    assert!(
        rewritten.quarantine.is_empty(),
        "the persist must have rewritten the file with an empty quarantine column"
    );

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(
        next_launch.is_quarantined(&plugin_path).is_none(),
        "a quarantine row from a document of another schema must not survive into this \
             build's registry"
    );
}

/// The inverse of the cross-process survival guarantee: a writer's own
/// clear of a key must still win even when another store's intervening,
/// untouched persist re-reads and re-writes the very file the clear will
/// later overlay.
#[test]
fn a_clear_by_the_writer_that_owns_it_stays_cleared_across_an_intervening_persist() {
    let test_root = TestRegistryRoot::create("registry-quarantine-cross-process-clear");
    let plugin_path = test_root.write_plugin_file("Recovered.clap", b"clap-bytes");

    // Store A quarantines and persists first, so there is a row on disk.
    let store_a = test_root.store();
    store_a.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
    store_a.persist(&[]);

    // Store B hydrates, sees the row, and decides to clear it — but has
    // not persisted that decision yet.
    let store_b = test_root.store();
    store_b.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    store_b.clear_quarantine(&plugin_path);

    // Store A persists again in between, having never touched the key
    // itself: this must be a no-op for the quarantine column, leaving the
    // row exactly as B is about to find it.
    store_a.persist(&[]);

    // Store B's persist must still remove the row, not resurrect it from
    // A's untouched re-write.
    store_b.persist(&[]);

    let store_c = test_root.store();
    store_c.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(
        store_c.is_quarantined(&plugin_path).is_none(),
        "the owning writer's clear must survive an intervening untouched persist"
    );
}

/// `apply_quarantine_removals` only drops a row when the caller's
/// predicate says so — the caller decides what "gone" means, and this
/// store does not substitute its own opinion.
#[test]
fn apply_quarantine_removals_keeps_rows_the_predicate_keeps() {
    let store = PluginRegistryStore::in_memory_only();
    let quarantined_path = Path::new("/plugins/Broken.clap");
    store.quarantine_failure(
        quarantined_path,
        "Plugin scan helper timed out".to_string(),
        1,
    );

    store.apply_quarantine_removals(|_| true);
    assert!(
        store.is_quarantined(quarantined_path).is_some(),
        "a predicate that keeps every row must not lose one"
    );

    store.apply_quarantine_removals(|_| false);
    assert!(
        store.is_quarantined(quarantined_path).is_none(),
        "a predicate that keeps nothing must clear the row"
    );
}

/// A quarantine this process wrote is the file's once written: the other
/// process's later clear of it, a retry of quarantined plugins, stands
/// through every later persist here.
///
/// Mutation this catches: keeping `quarantine_touched` after a successful
/// write, which overlays the stale quarantine on every later persist.
#[test]
fn a_quarantine_written_here_and_cleared_there_is_not_restored_by_a_later_persist() {
    let test_root = TestRegistryRoot::create("registry-quarantine-cleared-elsewhere");
    let hostile_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
    let other_path = test_root.write_plugin_file("Delay.clap", b"clap-bytes-2");
    let session = test_root.store();
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    session.quarantine_failure(&hostile_path, "Plugin scan helper timed out".to_string(), 1);
    session.persist(&[]);
    let scan_process = test_root.store();
    scan_process.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    scan_process.clear_quarantine(&hostile_path);
    scan_process.persist(&[]);

    session.persist(&one_row(&other_path, "yyyy0002"));

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(
        next_launch.is_quarantined(&hostile_path).is_none(),
        "a quarantine the other process cleared must stay cleared"
    );
    assert!(next_launch.last_known_entry("yyyy0002").is_some());
}

/// The converse: a clear this process wrote does not erase the other
/// process's later re-quarantine of the same binary.
///
/// Mutation this catches: keeping `quarantine_touched` after a successful
/// write, which overlays the stale clear on every later persist.
#[test]
fn a_quarantine_cleared_here_and_set_again_there_is_not_erased_by_a_later_persist() {
    let test_root = TestRegistryRoot::create("registry-quarantine-set-again-elsewhere");
    let hostile_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
    let other_path = test_root.write_plugin_file("Delay.clap", b"clap-bytes-2");
    let session = test_root.store();
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    session.quarantine_failure(&hostile_path, "Plugin scan helper timed out".to_string(), 1);
    session.clear_quarantine(&hostile_path);
    session.persist(&[]);
    let scan_process = test_root.store();
    scan_process.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    scan_process.quarantine_failure(
        &hostile_path,
        "Plugin scan helper exited unsuccessfully".to_string(),
        2,
    );
    scan_process.persist(&[]);

    session.persist(&one_row(&other_path, "yyyy0002"));

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    let quarantined = next_launch
        .is_quarantined(&hostile_path)
        .expect("the other process's re-quarantine must survive a persist here");
    assert_eq!(
        quarantined.reason,
        "Plugin scan helper exited unsuccessfully"
    );
}

/// A consumption measurement this process wrote and the other process
/// later expired stays expired through a later persist here.
///
/// Mutation this catches: keeping `scan_consumption_touched` after a
/// successful write.
#[test]
fn a_scan_consumption_written_here_and_expired_there_is_not_restored_by_a_later_persist() {
    let test_root = TestRegistryRoot::create("registry-consumption-expired-elsewhere");
    let measured_path = test_root.write_plugin_file("Heavy.clap", b"clap-bytes");
    let later_path = test_root.write_plugin_file("Light.clap", b"clap-bytes-2");
    let measured_at_ms = 1_700_000_000_000;
    let session = test_root.store();
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    session.record_scan_consumption(&measured_path, 1 << 20, measured_at_ms);
    session.persist(&[]);
    let scan_process = test_root.store();
    scan_process.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    scan_process.record_scan_consumption(
        &later_path,
        1 << 10,
        measured_at_ms + SCAN_CONSUMPTION_WINDOW_MS + 1,
    );
    scan_process.persist(&[]);

    session.persist(&one_row(&later_path, "yyyy0002"));

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert_eq!(
        next_launch.recent_scan_consumption(&measured_path, measured_at_ms),
        None,
        "a measurement the other process expired must stay expired"
    );
}
