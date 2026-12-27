//! Registry document limits, store with no file and scan-consumption records..

use super::support::*;
use super::*;

/// The largest parameter contract the scanner will emit, at its own caps:
/// 256 descriptors (`MAX_SCANNED_PARAMETER_DESCRIPTORS`) whose names and
/// modules are each 128 bytes (`MAX_SCANNED_PARAMETER_NAME_BYTES`). Both
/// are private to the scanner, so they are spelled out here; the assertion
/// they feed is an upper bound, and over-stating them only makes it safer.
fn maximal_scanned_plugin(path: &Path) -> ScannedPlugin {
    let filler = "p".repeat(128);
    let mut plugin = scanned_plugin(path, "aaaa1111");
    plugin.num_parameters = 256;
    plugin.parameters = Some(
        (0..256)
            .map(|id| ScannedParameterDescriptor {
                id,
                name: filler.clone(),
                module: Some(filler.clone()),
                min_value: f64::MIN,
                max_value: f64::MAX,
                default_value: 0.0,
                is_automatable: true,
                is_modulatable: true,
                is_stepped: true,
                is_enum: true,
            })
            .collect(),
    );
    plugin.capability_metadata_reason = Some(filler);
    plugin
}

/// The row now carries the scan's whole answer rather than the few columns
/// activation reads, so the byte bound is no longer a round number with
/// slack in it — it is a number the row size decides. A bound the largest
/// legal registry exceeds is not a limit but a permanent refusal: every
/// launch reads the file, rejects it, and the user's only recovery is
/// deleting it by hand.
///
/// Mutation this catches: shrinking `MAX_REGISTRY_FILE_BYTES`, or growing
/// the persisted row without revisiting the bound.
#[test]
fn the_byte_bound_admits_a_registry_full_of_maximal_rows() {
    let entry = PersistedPluginEntry {
        plugin: maximal_scanned_plugin(Path::new("/plugins/Reverb.clap")),
        bundle_position: 0,
        file_size_bytes: u64::MAX,
        file_modified_ms: u64::MAX,
        file_identity: Some(FileIdentity {
            device: u64::MAX,
            file: u64::MAX,
        }),
        written_generation: 0,
    };
    let row_bytes = serde_json::to_vec(&entry)
        .expect("a persisted row should serialize")
        .len() as u64;

    let largest_document = MAX_REGISTRY_ENTRIES as u64 * row_bytes;
    assert!(
        largest_document <= MAX_REGISTRY_FILE_BYTES,
        "the byte bound must admit the largest registry a scan can write: \
             {MAX_REGISTRY_ENTRIES} rows of {row_bytes} bytes is {largest_document}, \
             over a bound of {MAX_REGISTRY_FILE_BYTES}"
    );
}

#[test]
fn a_store_with_no_file_neither_reads_nor_writes() {
    let test_root = TestRegistryRoot::create("registry-in-memory");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");

    let store = PluginRegistryStore::in_memory_only();
    store.persist(&one_row(&plugin_path, "aaaa1111"));
    let registry = Mutex::new(HashMap::new());
    store.hydrate_into(&registry, &test_root.scan_policy());

    assert!(registry.lock().expect("registry lock").is_empty());
    assert!(store.last_known_entry("aaaa1111").is_none());
}

/// A moment well clear of the epoch, so a window measured back from it
/// never underflows.
const SCAN_CONSUMPTION_NOW_MS: u64 = 1_800_000_000_000;

/// #6943: the run consumption one launch records is the one the next
/// launch attributes against. Mutation this catches: dropping the
/// column from the persisted document or from hydration.
#[test]
fn a_recorded_scan_consumption_survives_a_persist_and_the_next_hydration() {
    let test_root = TestRegistryRoot::create("registry-scan-consumption-round-trip");
    let plugin_path = test_root.write_plugin_file("Filler.clap", b"clap-bytes");

    let writer = test_root.store();
    writer.record_scan_consumption(&plugin_path, 64 << 30, SCAN_CONSUMPTION_NOW_MS);
    writer.record_scan_consumption(&plugin_path, 1 << 20, SCAN_CONSUMPTION_NOW_MS + 1);
    writer.persist(&[]);

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());

    assert_eq!(
        next_launch.recent_scan_consumption(&plugin_path, SCAN_CONSUMPTION_NOW_MS + 2),
        Some(64 << 30),
        "the largest recent consumption, not the latest, is the one kept"
    );
}

/// A registry written before the column existed hydrates with no
/// measurements rather than reading as unreadable. Mutation this catches:
/// dropping the column's serde default, which discards the whole
/// document and every last known plugin location with it.
#[test]
fn a_registry_without_the_scan_consumption_column_hydrates_with_no_measurements() {
    let test_root = TestRegistryRoot::create("registry-scan-consumption-absent");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));
    let location = test_root.root.join(REGISTRY_FILE_NAME);
    let mut document: serde_json::Value =
        serde_json::from_slice(&fs::read(&location).expect("registry should be readable"))
            .expect("registry should parse");
    document
        .as_object_mut()
        .expect("the registry is an object")
        .remove("scan_consumption")
        .expect("the fixture must carry the column it removes");
    fs::write(
        &location,
        serde_json::to_vec(&document).expect("registry should serialize"),
    )
    .expect("registry should be rewritten");

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());

    assert!(next_launch.last_known_entry("aaaa1111").is_some());
    assert_eq!(
        next_launch.recent_scan_consumption(&plugin_path, SCAN_CONSUMPTION_NOW_MS),
        None
    );
}

/// A consumption older than the window no longer attributes, and the next
/// one replaces it however small. One stamped after now is not trusted
/// either.
/// Mutation this catches: dropping the window from either the lookup or
/// the replacement rule.
#[test]
fn a_scan_consumption_older_than_the_window_no_longer_attributes() {
    let store = PluginRegistryStore::in_memory_only();
    let plugin_path = Path::new("/plugins/Filler.clap");
    store.record_scan_consumption(plugin_path, 64 << 30, SCAN_CONSUMPTION_NOW_MS);

    let last_recent_ms = SCAN_CONSUMPTION_NOW_MS + SCAN_CONSUMPTION_WINDOW_MS;
    assert_eq!(
        store.recent_scan_consumption(plugin_path, last_recent_ms),
        Some(64 << 30)
    );
    assert_eq!(
        store.recent_scan_consumption(plugin_path, last_recent_ms + 1),
        None
    );
    assert_eq!(
        store.recent_scan_consumption(plugin_path, SCAN_CONSUMPTION_NOW_MS - 1),
        None
    );

    store.record_scan_consumption(plugin_path, 1 << 20, last_recent_ms + 1);
    assert_eq!(
        store.recent_scan_consumption(plugin_path, last_recent_ms + 2),
        Some(1 << 20)
    );
}
