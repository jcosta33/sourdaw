use super::super::*;
use super::support::scan::*;
use crate::host::plugin_registry_store::PluginRegistryStore;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::state::PluginRegistryEntry;
use daw_plugin_host::pinned_directory::PinnedDirectory;
use daw_plugin_host::scanner;
use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;
use std::time::Instant;

// ── Scan deduplication: one plugin, however many copies are installed ──

/// The rule the VST3 specification states for its own folders, applied to
/// the identity field every hosted format fills.
#[test]
fn a_plugin_found_in_two_roots_keeps_the_higher_priority_copy() {
    let mut plugins = vec![
        scanned("user-copy", "com.vendor.reverb", "vst3"),
        scanned("system-copy", "com.vendor.reverb", "vst3"),
    ];

    retain_first_plugin_per_identity(&mut plugins);

    assert_eq!(
        plugins.iter().map(|plugin| &plugin.id).collect::<Vec<_>>(),
        ["user-copy"],
        "the copy the earlier root offered is the one the host keeps"
    );
}

/// Two formats may legitimately reuse one vendor identifier, and a CLAP and
/// a VST3 build of the same plugin are two different plugins to load.
#[test]
fn one_identity_under_two_formats_is_two_plugins() {
    let mut plugins = vec![
        scanned("clap-build", "com.vendor.reverb", "clap"),
        scanned("vst3-build", "com.vendor.reverb", "vst3"),
    ];

    retain_first_plugin_per_identity(&mut plugins);

    assert_eq!(plugins.len(), 2);
}

/// An absent identity is not evidence that two files are the same plugin,
/// so a scan that could not read one must not collapse the rest onto it.
#[test]
fn plugins_with_no_identity_are_never_deduplicated() {
    let mut plugins = vec![
        scanned("first-unreadable", "", "vst3"),
        scanned("second-unreadable", "", "vst3"),
    ];

    retain_first_plugin_per_identity(&mut plugins);

    assert_eq!(plugins.len(), 2);
}

/// Two authorized roots can nest, so the same file can be walked twice. The
/// survivor is the first sighting, which is the higher-priority root's.
#[test]
fn a_path_walked_under_two_roots_is_scanned_once() {
    let temp_root = created_temp_scan_root("dedup-two-roots");
    let user_root = temp_root.join("user");
    let system_root = temp_root.join("system");
    let user_reverb = user_root.join("Reverb.vst3");
    let system_delay = system_root.join("Delay.vst3");
    std::fs::create_dir_all(&user_reverb).expect("user reverb bundle created");
    std::fs::create_dir_all(&system_delay).expect("system delay bundle created");

    let deadline = Instant::now() + Duration::from_secs(5);
    let mut user_candidates = Vec::new();
    let mut system_candidates = Vec::new();
    let mut errors = scanner::BoundedScanErrors::new(usize::MAX);
    let mut notices = Vec::new();
    let pinned_user = PinnedDirectory::open(&user_root).expect("user root opens");
    let pinned_system = PinnedDirectory::open(&system_root).expect("system root opens");
    assert!(scanner::scan_directory_bounded(
        &pinned_user,
        &mut user_candidates,
        &mut errors,
        &mut notices,
        (MAX_SCAN_CANDIDATES, deadline),
    ));
    assert!(scanner::scan_directory_bounded(
        &pinned_system,
        &mut system_candidates,
        &mut errors,
        &mut notices,
        (MAX_SCAN_CANDIDATES, deadline),
    ));
    let _ = std::fs::remove_dir_all(&temp_root);

    assert!(errors.is_empty(), "{errors:?}");
    assert_eq!(user_candidates.len(), 1, "{user_candidates:?}");
    assert_eq!(system_candidates.len(), 1, "{system_candidates:?}");
    let expected = vec![user_candidates[0].clone(), system_candidates[0].clone()];
    let mut candidates = vec![
        user_candidates[0].clone(),
        system_candidates[0].clone(),
        user_candidates[0].clone(),
    ];

    retain_first_candidate_per_path(&mut candidates);

    assert_eq!(
        candidates, expected,
        "deduplication must not reorder the roots it was given"
    );
}

#[test]
fn a_scanned_plugin_resolves_by_its_path_hash() {
    let registry = index_scanned_plugins(
        &[scanned("aaaa1111", "com.vendor.reverb", "clap")],
        &ScanFingerprints::new(),
    );

    let entry = registry.get("aaaa1111").expect("path hash resolves");
    assert_eq!(entry.path, "/plugins/aaaa1111.clap");
    assert_eq!(entry.descriptor_id, "com.vendor.reverb");
}

/// The persisted registry's row cap multiplies by
/// `SCANNED_PLUGIN_KEY_CAPACITY`, and this is the producer the number
/// describes. A cap above what the producer writes wastes nothing, but a
/// cap below it makes the reader refuse a document this build's own scan
/// wrote — at every launch, with no recovery but deleting the file.
///
/// Mutation this catches: moving the constant without moving the keying,
/// or keying a plugin an extra way without raising the constant.
#[test]
fn key_scanned_plugins_fills_the_capacity_the_registry_row_cap_multiplies_by() {
    let rows = key_scanned_plugins(
        &[scanned("aaaa1111", "com.vendor.reverb", "clap")],
        &ScanFingerprints::new(),
    );

    let [row] = rows.as_slice() else {
        panic!("one scanned plugin is one row, got {}", rows.len());
    };
    assert_eq!(
        row.keys.len(),
        SCANNED_PLUGIN_KEY_CAPACITY,
        "a plugin with its own descriptor id takes every key the row cap \
             budgets for it, got {:?}",
        row.keys
    );
}

#[test]
fn the_same_plugin_also_resolves_by_its_descriptor_id_after_it_moves() {
    let registry = index_scanned_plugins(
        &[scanned("aaaa1111", "com.vendor.reverb", "clap")],
        &ScanFingerprints::new(),
    );

    // A project that recorded the descriptor id survives the file moving,
    // because the descriptor id does not encode the path.
    let entry = registry
        .get("com.vendor.reverb")
        .expect("descriptor id resolves the same plugin");
    assert_eq!(entry.path, "/plugins/aaaa1111.clap");
}

#[test]
fn a_descriptor_id_never_displaces_a_path_hash_entry() {
    // Contrived collision: one plugin's descriptor id equals another's path
    // hash. The path hash is the primary key and must win, or an existing
    // project would silently start resolving to a different plugin.
    let registry = index_scanned_plugins(
        &[
            scanned("collides", "unrelated.id", "clap"),
            scanned("bbbb2222", "collides", "clap"),
        ],
        &ScanFingerprints::new(),
    );

    let entry = registry.get("collides").expect("primary key survives");
    assert_eq!(
        entry.path, "/plugins/collides.clap",
        "the path-hash owner keeps the key"
    );
}

/// A poisoned registry lock used to be swallowed, so the scan returned
/// plugins while the registry stayed empty and every later load blamed the
/// user for not scanning.
///
/// This exercises the publisher against a bare `Mutex`, not the `scan_plugins`
/// command: the command path is covered by reading plus the reader-side test
/// `load_plugin_reads_past_a_poisoned_registry_lock`, which drives the whole
/// publish-then-load sequence through the managed state.
#[test]
fn a_poisoned_registry_still_receives_the_scan_results() {
    let plugin_registry: Mutex<HashMap<String, PluginRegistryEntry>> = Mutex::new(HashMap::new());

    let poisoning = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = plugin_registry.lock().expect("first lock should succeed");
        panic!("poison the registry lock");
    }));
    assert!(poisoning.is_err());
    assert!(plugin_registry.is_poisoned());

    publish_scan_results_in_registry(
        &plugin_registry,
        &PluginRegistryStore::in_memory_only(),
        &[],
        &[],
        true,
        &[scanned("aaaa1111", "com.vendor.reverb", "clap")],
        &ScanFingerprints::new(),
    );

    let registry = plugin_registry
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    assert!(
        registry.contains_key("aaaa1111"),
        "a scan that reports plugins must leave them resolvable"
    );
}

#[test]
fn a_plugin_with_no_descriptor_id_is_indexed_once() {
    // VST3 and AU carry no CLAP descriptor, and an empty id must never
    // become a key that every such plugin fights over.
    let registry = index_scanned_plugins(
        &[
            scanned("cccc3333", "", "vst3"),
            scanned("dddd4444", "", "au"),
        ],
        &ScanFingerprints::new(),
    );

    assert_eq!(registry.len(), 2);
    assert!(!registry.contains_key(""));
}

#[test]
fn scan_path_authorization_query_round_trips_the_scan_policy_verdict() {
    // The verdict the settings UI gates a saved scan folder on must be
    // the verdict the scan itself enforces for the same path: `true` for
    // a platform root, `false` for a path outside them.
    let allowed_root = PluginScanPolicy::platform_defaults()
        .allowed_roots_as_strings()
        .first()
        .expect("platform default plugin roots should exist")
        .clone();
    let refused_path = std::env::temp_dir()
        .join("sourdaw-ungranted-query-root")
        .display()
        .to_string();

    let allowed =
        crate::block_on_test(is_scan_path_authorized(allowed_root)).expect("query should answer");
    let refused =
        crate::block_on_test(is_scan_path_authorized(refused_path)).expect("query should answer");

    assert!(allowed, "a platform default root must be authorized");
    assert!(
        !refused,
        "a path outside the platform roots must be refused"
    );
}

// ── Multi-plugin bundles ────────────────────────────────────────────────

/// A bundle rescanned at activation resolves the sibling the key names: a
/// saved project that recorded the second plugin's descriptor id must get
/// the second plugin back, not the bundle's first.
#[test]
fn a_rescanned_bundle_resolves_the_sibling_the_key_names() {
    let bundle = scanner::scanned_bundle_plugins(
        Path::new("/plugins/TwoPlugins.clap"),
        vec![
            descriptor("com.vendor.first"),
            descriptor("com.vendor.second"),
        ],
    );

    let picked = pick_rescanned_bundle_row(&bundle, "com.vendor.second", "irrelevant")
        .expect("a bundle sibling is addressed by its descriptor id");
    assert_eq!(picked.descriptor_id, "com.vendor.second");

    assert!(
        pick_rescanned_bundle_row(&[], "any", "com.vendor.first").is_none(),
        "an empty bundle is a refusal, not a guess"
    );
}

/// A stale key — the path re-spelled so its hash changed, or a vendor id
/// that no longer matches — must still load the plugin the user was using,
/// which the persisted descriptor id names. Guessing the bundle's first
/// plugin here would load a different plugin and hand it the sibling's
/// state blob.
#[test]
fn a_stale_key_resolves_through_the_last_known_descriptor_id() {
    let bundle = scanner::scanned_bundle_plugins(
        Path::new("/plugins/TwoPlugins.clap"),
        vec![
            descriptor("com.vendor.first"),
            descriptor("com.vendor.second"),
        ],
    );

    let picked = pick_rescanned_bundle_row(&bundle, "stale-key", "com.vendor.second")
        .expect("the persisted descriptor id still names a plugin in the bundle");
    assert_eq!(
        picked.descriptor_id, "com.vendor.second",
        "the sibling the user was using loads, not the bundle's first plugin"
    );

    // A single-plugin bundle recovers the same way: the requested key is
    // the old path hash and the descriptor id names the one row there is.
    let single = scanner::scanned_bundle_plugins(
        Path::new("/plugins/Moved.clap"),
        vec![descriptor("com.vendor.only")],
    );
    let recovered = pick_rescanned_bundle_row(&single, "old-path-hash", "com.vendor.only")
        .expect("a moved single-plugin bundle still resolves");
    assert_eq!(
        recovered.id,
        scanner::stable_id(Path::new("/plugins/Moved.clap"))
    );
}

/// When neither the key nor the persisted descriptor id names a row, the
/// bundle genuinely changed and there is no honest row to return.
#[test]
fn a_stale_key_with_no_matching_descriptor_id_is_an_error_not_a_guess() {
    let bundle = scanner::scanned_bundle_plugins(
        Path::new("/plugins/TwoPlugins.clap"),
        vec![
            descriptor("com.vendor.first"),
            descriptor("com.vendor.second"),
        ],
    );

    assert!(
        pick_rescanned_bundle_row(&bundle, "stale-key", "com.vendor.renamed-away").is_none(),
        "no matching key and no matching descriptor id must refuse, not load the first plugin"
    );

    assert!(
        pick_rescanned_bundle_row(&bundle, "stale-key", "").is_none(),
        "a format with no descriptor id has nothing to fall back on"
    );
}
