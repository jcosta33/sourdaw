//! Fingerprint, schema and policy validation of hydrated rows..

use super::support::*;
use super::*;

/// A live scan owns the registry; the file is the older view and may not
/// overwrite it.
#[test]
fn hydration_does_not_displace_an_entry_this_session_scanned() {
    let test_root = TestRegistryRoot::create("registry-hydrate-additive");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));

    let mut rescanned =
        PluginRegistryEntry::from_scanned(&scanned_plugin(&plugin_path, "aaaa1111"), None);
    rescanned.name = "Vendor Reverb 2".to_string();
    let session_registry = Mutex::new(HashMap::from([("aaaa1111".to_string(), rescanned)]));
    test_root
        .store()
        .hydrate_into(&session_registry, &test_root.scan_policy());

    assert_eq!(
        session_registry
            .lock()
            .expect("registry lock")
            .get("aaaa1111")
            .expect("the scanned entry should still be there")
            .name,
        "Vendor Reverb 2"
    );
}

/// A plugin updated in place keeps its path, so the path is not enough to
/// tell the scanned file from its replacement. Resolving the stale row
/// would hand activation a descriptor id the file on disk may no longer
/// carry.
#[test]
fn a_plugin_file_whose_size_changed_does_not_hydrate() {
    let test_root = TestRegistryRoot::create("registry-stale-size");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));

    let scanned_times = File::open(&plugin_path)
        .expect("plugin file should open")
        .metadata()
        .expect("plugin metadata should be readable");
    let scanned_modified = scanned_times
        .modified()
        .expect("plugin mtime should be readable");
    fs::write(&plugin_path, b"clap-bytes-version-2").expect("plugin file should be replaced");
    // Pin the mtime back to the scanned value so only the size differs:
    // the size check has to stand on its own.
    File::options()
        .write(true)
        .open(&plugin_path)
        .expect("plugin file should open for a time update")
        .set_times(FileTimes::new().set_modified(scanned_modified))
        .expect("plugin mtime should be restorable");

    let next_launch_registry = Mutex::new(HashMap::new());
    test_root
        .store()
        .hydrate_into(&next_launch_registry, &test_root.scan_policy());

    assert!(
        next_launch_registry
            .lock()
            .expect("registry lock")
            .is_empty(),
        "a plugin file whose size changed must not resolve from the stale entry"
    );
}

/// The other half of the same invalidation: a replacement of identical size
/// is still a different file, and its modification time says so.
#[test]
fn a_plugin_file_whose_modification_time_changed_does_not_hydrate() {
    let test_root = TestRegistryRoot::create("registry-stale-mtime");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));

    File::options()
        .write(true)
        .open(&plugin_path)
        .expect("plugin file should open for a time update")
        .set_times(FileTimes::new().set_modified(SystemTime::now() + Duration::from_secs(120)))
        .expect("plugin mtime should be settable");

    let next_launch_registry = Mutex::new(HashMap::new());
    test_root
        .store()
        .hydrate_into(&next_launch_registry, &test_root.scan_policy());

    assert!(
        next_launch_registry
            .lock()
            .expect("registry lock")
            .is_empty(),
        "a plugin file modified since the scan must not resolve from the stale entry"
    );
}

/// The third part of the same invalidation: a different file renamed over
/// the scanned one, with its size and modification time made to match.
/// Size and age alone read it as the scanned file; its identity does not.
///
/// Mutation this catches: comparing only size and modification time in
/// `entry_is_still_the_scanned_file`.
#[test]
fn a_different_file_with_the_scanned_size_and_age_does_not_hydrate() {
    let test_root = TestRegistryRoot::create("registry-stale-identity");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));
    let original = fs::metadata(&plugin_path).expect("the scanned file is there");
    let original_modified = original.modified().expect("its mtime is readable");

    let replacement = plugin_path.with_extension("replacement");
    fs::write(&replacement, vec![b'x'; original.len() as usize])
        .expect("the replacement is written");
    File::options()
        .write(true)
        .open(&replacement)
        .expect("the replacement opens for a time update")
        .set_times(FileTimes::new().set_modified(original_modified))
        .expect("the replacement's mtime is settable");
    fs::rename(&replacement, &plugin_path).expect("the replacement is renamed over");
    let replaced = fs::metadata(&plugin_path).expect("the replacement is there");
    assert_eq!(
        (replaced.len(), replaced.modified().expect("mtime")),
        (original.len(), original_modified),
        "the replacement must match on size and age, or this test proves nothing"
    );

    let next_launch_registry = Mutex::new(HashMap::new());
    test_root
        .store()
        .hydrate_into(&next_launch_registry, &test_root.scan_policy());

    assert!(
        next_launch_registry
            .lock()
            .expect("registry lock")
            .is_empty(),
        "a different file under the scanned name must not resolve from the stale entry"
    );
}

/// A row hydration refused is still where the plugin was last seen, and an
/// activation miss has nothing else to name.
#[test]
fn a_stale_row_is_still_the_last_known_location() {
    let test_root = TestRegistryRoot::create("registry-last-known");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    let store = test_root.store();
    store.persist(&one_row(&plugin_path, "aaaa1111"));
    fs::remove_file(&plugin_path).expect("plugin file should be removable");

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());

    let last_known = next_launch
        .last_known_entry("aaaa1111")
        .expect("the removed plugin's last known location must survive");
    assert_eq!(last_known.plugin.path, plugin_path.display().to_string());
    assert_eq!(last_known.plugin.name, "Vendor Reverb");
}

#[test]
fn a_corrupt_registry_file_reads_as_an_absent_one() {
    let test_root = TestRegistryRoot::create("registry-corrupt");
    fs::write(test_root.root.join(REGISTRY_FILE_NAME), b"{not json at all")
        .expect("corrupt registry should be written");

    let next_launch_registry = Mutex::new(HashMap::new());
    test_root
        .store()
        .hydrate_into(&next_launch_registry, &test_root.scan_policy());

    assert!(next_launch_registry
        .lock()
        .expect("registry lock")
        .is_empty());
}

#[test]
fn a_registry_file_from_another_schema_reads_as_an_absent_one() {
    let test_root = TestRegistryRoot::create("registry-schema");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));

    let location = test_root.root.join(REGISTRY_FILE_NAME);
    let mut document: PersistedScanRegistry =
        serde_json::from_slice(&fs::read(&location).expect("registry should be readable"))
            .expect("registry should parse");
    document.schema_version = SCAN_REGISTRY_SCHEMA_VERSION + 1;
    fs::write(
        &location,
        serde_json::to_vec(&document).expect("registry should serialize"),
    )
    .expect("registry should be rewritten");

    let next_launch_registry = Mutex::new(HashMap::new());
    test_root
        .store()
        .hydrate_into(&next_launch_registry, &test_root.scan_policy());

    assert!(
        next_launch_registry
            .lock()
            .expect("registry lock")
            .is_empty(),
        "a document this build does not understand must be read as absent, not in part"
    );
}

/// The version 4 document an upgrading user actually has on disk, written
/// out literally rather than derived from a current one.
///
/// A real version 4 row has no `plugin` object at all — no vendor, no
/// category, no version, no parameter contract — so serde discards the
/// document before the version gate is ever consulted, exactly as it does
/// for version 2. What this pins is the outcome an upgrading user gets: one
/// full rescan, never a row read in part. The version gate itself is pinned
/// by [`a_current_row_labelled_with_the_previous_schema_version_does_not_hydrate`].
///
/// Mutation this catches: giving `PersistedPluginEntry::plugin` a serde
/// default admits this row with an invented scan result, and hydration then
/// resolves a plugin whose vendor, version and parameters are fabrications.
#[test]
fn a_literal_version_four_document_reads_as_an_absent_one() {
    let test_root = TestRegistryRoot::create("registry-schema-v4");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    let metadata = fs::metadata(&plugin_path).expect("plugin metadata should be readable");
    let size = metadata.len();
    let modified = metadata
        .modified()
        .expect("plugin mtime should be readable")
        .duration_since(UNIX_EPOCH)
        .expect("plugin mtime should be after the unix epoch")
        .as_millis() as u64;
    // Fingerprinted so it would hydrate on every other ground: the file is
    // there, unmodified, inside an authorized root. Only the schema version
    // stops it.
    let document = format!(
        r#"{{"schema_version":4,"entries":{{"aaaa1111":{{"path":{},"stable_id":"aaaa1111","descriptor_id":"com.vendor.reverb","format":"clap","name":"Vendor Reverb","num_inputs":2,"num_outputs":2,"has_custom_ui":true,"file_size_bytes":{size},"file_modified_ms":{modified}}}}},"quarantine":{{}}}}"#,
        serde_json::to_string(&plugin_path.display().to_string())
            .expect("a path should serialize as a JSON string")
    );
    fs::write(test_root.root.join(REGISTRY_FILE_NAME), document)
        .expect("version 4 registry should be written");

    let next_launch_registry = Mutex::new(HashMap::new());
    let store = test_root.store();
    store.hydrate_into(&next_launch_registry, &test_root.scan_policy());

    assert!(
        next_launch_registry
            .lock()
            .expect("registry lock")
            .is_empty(),
        "a version 4 row carries no scanned plugin to stand in for a scan; it must read as absent"
    );
    assert!(
        store.last_known_entry("aaaa1111").is_none(),
        "the whole document must be absent, not admitted into the persisted view"
    );
}

/// The version gate on its own, with a body this build can parse: only the
/// declared version stops it. Version 5 is written literally rather than
/// derived from the constant, because a test that says
/// `SCAN_REGISTRY_SCHEMA_VERSION - 1` moves with the constant and can never
/// notice a bump that was not made.
///
/// Mutation this catches: leaving `SCAN_REGISTRY_SCHEMA_VERSION` at 5
/// admits this document, and the row hydrates.
#[test]
fn a_current_row_labelled_with_the_previous_schema_version_does_not_hydrate() {
    let test_root = TestRegistryRoot::create("registry-schema-previous");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));

    let location = test_root.root.join(REGISTRY_FILE_NAME);
    let mut document: PersistedScanRegistry =
        serde_json::from_slice(&fs::read(&location).expect("registry should be readable"))
            .expect("registry should parse");
    document.schema_version = 5;
    fs::write(
        &location,
        serde_json::to_vec(&document).expect("registry should serialize"),
    )
    .expect("registry should be rewritten");

    let next_launch_registry = Mutex::new(HashMap::new());
    test_root
        .store()
        .hydrate_into(&next_launch_registry, &test_root.scan_policy());

    assert!(
        next_launch_registry
            .lock()
            .expect("registry lock")
            .is_empty(),
        "the row shape changed under version 6; a document still claiming 5 must read as absent"
    );
}

/// The row has to carry the scan's whole answer, not the columns activation
/// happens to read: the walk republishes it in place of re-inspecting an
/// unchanged file, so anything it drops is a field the browse list loses on
/// every run that reuses the row.
///
/// Mutation this catches: persisting any projection of `ScannedPlugin`
/// instead of the value itself — dropping `vendor`, `category`, `version`,
/// `num_parameters` or `parameters` — fails the field it dropped.
#[test]
fn a_persisted_row_round_trips_the_whole_scanned_plugin() {
    let test_root = TestRegistryRoot::create("registry-round-trip");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    let mut plugin = scanned_plugin(&plugin_path, "aaaa1111");
    plugin.vendor = "Valhalla".to_string();
    plugin.category = "reverb".to_string();
    plugin.version = "3.2.1".to_string();
    plugin.num_parameters = 1;
    plugin.parameters = Some(vec![ScannedParameterDescriptor {
        id: 7,
        name: "Mix".to_string(),
        module: Some("Master".to_string()),
        min_value: 0.0,
        max_value: 1.0,
        default_value: 0.5,
        is_automatable: true,
        is_modulatable: false,
        is_stepped: false,
        is_enum: false,
    }]);
    test_root
        .store()
        .persist(&rows_for(vec![("aaaa1111", plugin.clone())]));

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    let persisted = next_launch
        .last_known_entry("aaaa1111")
        .expect("the persisted row must survive the file")
        .plugin;

    assert_eq!(persisted.vendor, "Valhalla");
    assert_eq!(persisted.category, "reverb");
    assert_eq!(persisted.version, "3.2.1");
    assert_eq!(persisted.num_parameters, 1);
    assert_eq!(persisted.parameters, plugin.parameters);
    assert_eq!(persisted.name, plugin.name);
    assert_eq!(persisted.descriptor_id, plugin.descriptor_id);
    assert_eq!(persisted.num_inputs, plugin.num_inputs);
    assert_eq!(persisted.num_outputs, plugin.num_outputs);
    assert_eq!(persisted.has_custom_ui, plugin.has_custom_ui);
}

/// The version 1 document this build actually has to survive, written out
/// literally rather than derived from a current one.
///
/// Reading it as absent is the stated policy for the schema bump, and the
/// test above cannot pin it: that one takes a version 2 body and only
/// raises its version number, so every row still carries the capability
/// fields and it would keep passing even if the rejection were coming from
/// serde failing on missing fields rather than from the version check. A
/// real version 1 row has no `num_inputs`, no `num_outputs`, no
/// `has_custom_ui` — the fields whose absence is exactly why the document
/// may not be read in part.
#[test]
fn a_literal_version_one_document_reads_as_an_absent_one() {
    let test_root = TestRegistryRoot::create("registry-schema-v1");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    let metadata = fs::metadata(&plugin_path).expect("plugin metadata should be readable");
    let size = metadata.len();
    let modified = metadata
        .modified()
        .expect("plugin mtime should be readable")
        .duration_since(UNIX_EPOCH)
        .expect("plugin mtime should be after the unix epoch")
        .as_millis() as u64;
    // Fingerprinted so it would hydrate on every other ground: the file is
    // there, unmodified, inside an authorized root. Only the schema version
    // stops it.
    let document = format!(
        r#"{{"schema_version":1,"entries":{{"aaaa1111":{{"path":{},"stable_id":"aaaa1111","descriptor_id":"com.vendor.reverb","format":"clap","name":"Vendor Reverb","file_size_bytes":{size},"file_modified_ms":{modified}}}}}}}"#,
        serde_json::to_string(&plugin_path.display().to_string())
            .expect("a path should serialize as a JSON string")
    );
    fs::write(test_root.root.join(REGISTRY_FILE_NAME), document)
        .expect("version 1 registry should be written");

    let next_launch_registry = Mutex::new(HashMap::new());
    test_root
        .store()
        .hydrate_into(&next_launch_registry, &test_root.scan_policy());

    assert!(
            next_launch_registry
                .lock()
                .expect("registry lock")
                .is_empty(),
            "a version 1 document has no record of whether its zeros were queried; it must read as absent"
        );
}

/// The file is data, not a grant: a row naming a path outside the scan
/// policy's roots resolves to nothing.
#[test]
fn a_row_outside_the_scan_policy_roots_does_not_hydrate() {
    let test_root = TestRegistryRoot::create("registry-unauthorized");
    fs::create_dir_all(test_root.root.join("elsewhere"))
        .expect("outside directory should be created");
    let outside_path = test_root.root.join("elsewhere").join("Smuggled.clap");
    fs::write(&outside_path, b"clap-bytes").expect("outside plugin should be written");
    test_root
        .store()
        .persist(&one_row(&outside_path, "aaaa1111"));

    let next_launch_registry = Mutex::new(HashMap::new());
    test_root
        .store()
        .hydrate_into(&next_launch_registry, &test_root.scan_policy());

    assert!(
        next_launch_registry
            .lock()
            .expect("registry lock")
            .is_empty(),
        "the registry file must not authorize a path the scan policy refuses"
    );
}

/// The defect a wholesale rewrite produced: `persist` rebuilt the document
/// from the live registry alone, so every row hydration had refused as
/// stale — deliberately kept as a last known location — was deleted from
/// disk by the next save. In the shape that matters, a vendor updates a
/// folder of plugins in place, the user relaunches, activating one of them
/// re-indexes just that one, and the save that follows takes every other
/// plugin's last known location with it.
#[test]
fn persisting_a_partial_registry_keeps_the_rows_hydration_refused() {
    let test_root = TestRegistryRoot::create("registry-persist-union");
    let fresh_path = test_root.write_plugin_file("Fresh.clap", b"clap-bytes");
    let stale_path = test_root.write_plugin_file("Stale.clap", b"clap-bytes");
    test_root.store().persist(&rows_for(vec![
        ("fresh0001", scanned_plugin(&fresh_path, "fresh0001")),
        ("stale0001", scanned_plugin(&stale_path, "stale0001")),
    ]));
    // Only the second plugin is updated in place, so only its row goes
    // stale: hydration admits one and refuses the other.
    fs::write(&stale_path, b"clap-bytes-version-2").expect("the plugin should be updated");

    let second_launch = test_root.store();
    let registry = Mutex::new(HashMap::new());
    second_launch.hydrate_into(&registry, &test_root.scan_policy());
    assert_eq!(
        registry.lock().expect("registry lock").len(),
        1,
        "the fixture must produce one admitted row and one refused one"
    );
    // The save any activation triggers: only the plugin that resolved is
    // written, and the refused row is not part of it.
    second_launch.persist(&one_row(&fresh_path, "fresh0001"));

    let third_launch = test_root.store();
    third_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    let last_known = third_launch
        .last_known_entry("stale0001")
        .expect("a row refused as stale must survive a save it was not part of");
    assert_eq!(last_known.plugin.path, stale_path.display().to_string());
}

/// The other half of the union: a plugin the user actually uninstalled must
/// not come back out of the file's own copy of it.
#[test]
fn persisting_does_not_resurrect_a_row_a_completed_scan_removed() {
    let test_root = TestRegistryRoot::create("registry-persist-removal");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    let store = test_root.store();
    store.persist(&one_row(&plugin_path, "aaaa1111"));

    // The scan publisher's retention predicate for a completed scan of the
    // plugin root, run when the scan found nothing there any more.
    let scanned_root = test_root.root.join("plugins");
    store.apply_completed_scan_removals(CompletedScanScope::new(
        true,
        vec![scanned_root],
        Vec::new(),
    ));
    store.persist(&[]);

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(
        next_launch.last_known_entry("aaaa1111").is_none(),
        "a row a completed scan removed must not be written back from the persisted view"
    );
}

#[test]
fn a_registry_file_with_more_rows_than_a_scan_can_produce_reads_as_absent() {
    assert_eq!(
        MAX_REGISTRY_ENTRIES,
        MAX_SCAN_CANDIDATES
            * scanner::MAX_SCANNED_BUNDLE_PLUGINS as usize
            * SCANNED_PLUGIN_KEY_CAPACITY
    );
    const {
        assert!(MAX_SCAN_CANDIDATES >= 4096);
    }

    let test_root = TestRegistryRoot::create("registry-row-cap");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    let row_bound = 4usize;
    let mut entries = BTreeMap::new();
    for index in 0..row_bound {
        entries.insert(
            format!("key-{index:05}"),
            PersistedPluginEntry {
                plugin: scanned_plugin(&plugin_path, &format!("key-{index:05}")),
                bundle_position: 0,
                file_size_bytes: 10,
                file_modified_ms: 0,
                file_identity: None,
                written_generation: 0,
            },
        );
    }
    let location = test_root.root.join(REGISTRY_FILE_NAME);
    fs::write(
        &location,
        serde_json::to_vec(&PersistedScanRegistry {
            schema_version: SCAN_REGISTRY_SCHEMA_VERSION,
            generation: 0,
            entries: entries.clone(),
            quarantine: BTreeMap::new(),
            scan_consumption: BTreeMap::new(),
        })
        .expect("the bounded registry should serialize"),
    )
    .expect("the bounded registry should be written");
    assert!(
        read_registry_document_within_row_bound(&location, row_bound).is_some(),
        "a document at the exact row bound must be accepted"
    );

    entries.insert(
        format!("key-{row_bound:05}"),
        PersistedPluginEntry {
            plugin: scanned_plugin(&plugin_path, &format!("key-{row_bound:05}")),
            bundle_position: 0,
            file_size_bytes: 10,
            file_modified_ms: 0,
            file_identity: None,
            written_generation: 0,
        },
    );
    fs::write(
        &location,
        serde_json::to_vec(&PersistedScanRegistry {
            schema_version: SCAN_REGISTRY_SCHEMA_VERSION,
            generation: 0,
            entries,
            quarantine: BTreeMap::new(),
            scan_consumption: BTreeMap::new(),
        })
        .expect("the oversized registry should serialize"),
    )
    .expect("the oversized registry should be written");

    assert!(
        read_registry_document_within_row_bound(&location, row_bound).is_none(),
        "a document past the row cap must be read as absent, not in part"
    );
}

/// A document is refused for its byte count, and the count is the reader's
/// own rather than anything the filesystem declared. Both edges are pinned
/// because only the pair distinguishes a bound from an absence of one: a
/// reader with no count at all admits the oversized document, and a reader
/// that miscounts by one refuses the largest legal one at every launch.
///
/// Bounded here rather than at [`MAX_REGISTRY_FILE_BYTES`] because the real
/// bound is two gigabytes, and a spec that materialised two gigabytes to
/// watch them be refused would cost more than the defect.
/// `the_byte_bound_admits_a_registry_full_of_maximal_rows` pins the
/// production number itself.
///
/// Mutation this catches: dropping the byte count and letting the parse
/// decide, which reads the whole document and reports it as parsed. Also
/// pins that the size check runs ahead of the parse result rather than
/// alongside it: a source that is both oversized and not JSON at all must
/// still report `PastByteBound`, never `Malformed` — a reader that reads
/// `max_bytes + 1` before ever asking whether the bytes parsed would
/// report the ordinary, silent first-run state for a file that is not
/// this file at all.
#[test]
fn a_document_read_past_the_byte_bound_is_refused_rather_than_parsed() {
    let document = br#"{"schema_version":6,"entries":{},"quarantine":{}}"#;
    let document_bytes = document.len() as u64;

    assert!(
        matches!(
            read_within_byte_bound::<PersistedScanRegistry>(&document[..], document_bytes - 1),
            BoundedRead::PastByteBound
        ),
        "a document one byte past the bound must be refused for its size, \
             not accepted because it happened to parse"
    );
    assert!(
        matches!(
            read_within_byte_bound::<PersistedScanRegistry>(&document[..], document_bytes),
            BoundedRead::Parsed(_)
        ),
        "a document exactly at the bound is the largest legal one and must parse"
    );

    // An opening quote with no closing one: not a JSON document at all,
    // but a shape that keeps the parser reading for the terminator all
    // the way to EOF instead of rejecting the first byte outright — which
    // is what actually exercises the byte count, since a source refused
    // on its very first byte (`b'x'` alone, say) never reads far enough
    // to trip it.
    let max_bytes = 8u64;
    let mut not_json = vec![b'"'];
    not_json.extend(vec![b'x'; (max_bytes + 1) as usize]);
    assert_eq!(not_json.len() as u64, max_bytes + 2);
    assert!(
        matches!(
            read_within_byte_bound::<PersistedScanRegistry>(&not_json[..], max_bytes),
            BoundedRead::PastByteBound
        ),
        "a source that is both oversized and unparseable must be refused for its size, \
             not reported as merely malformed"
    );
}

/// The bound has to hold against a file whose declared length is a lie —
/// a registry replaced by a symlink to a character device declares zero and
/// then reads forever.
#[cfg(unix)]
#[test]
fn a_registry_symlinked_to_an_endless_device_does_not_read_endlessly() {
    let test_root = TestRegistryRoot::create("registry-endless");
    let location = test_root.root.join(REGISTRY_FILE_NAME);
    std::os::unix::fs::symlink("/dev/zero", &location)
        .expect("the endless-device symlink should be created");

    assert!(
        read_registry_document(&location).is_none(),
        "an endless read must be refused by the bound, not followed"
    );
}
