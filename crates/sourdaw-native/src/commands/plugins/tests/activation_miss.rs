use super::super::*;
use super::support::scan::*;
use daw_plugin_host::scanner;
use daw_plugin_host::scanner::ScannedPlugin;
use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;

/// The defect this packet closes: a saved project reopened in a new session
/// resolved nothing, because the registry only ever lived in the process
/// that scanned. Activation must resolve from the persisted registry with
/// no scan and no rescan.
#[test]
fn an_activation_resolves_a_persisted_plugin_with_no_scan_this_session() {
    let fixture = PersistedRegistryFixture::create("activation-hydrate");
    let plugin_path = fixture.write_plugin_file("Reverb.clap", b"clap-bytes");
    fixture.persist("aaaa1111", &plugin_path);

    let next_launch_registry = Mutex::new(HashMap::new());
    let entry = resolve_registry_entry(
        &next_launch_registry,
        &fixture.store(),
        &fixture.scan_policy(),
        "aaaa1111",
        |_format, path, _plugin_id, _descriptor_id| {
            panic!("a hydrated registry must resolve without rescanning {path:?}")
        },
    )
    .expect("the persisted plugin must resolve in a new session")
    .entry;

    assert_eq!(entry.path, plugin_path.display().to_string());
    assert_eq!(entry.descriptor_id, "com.vendor.reverb");
}

/// The scan runs in its own process with its own store. A plugin it found
/// after this process hydrated loads in the same session, not only after a
/// relaunch.
#[test]
fn an_activation_resolves_a_plugin_the_scan_process_found_after_this_one_hydrated() {
    let fixture = PersistedRegistryFixture::create("activation-sibling-scan");
    let session_registry = Mutex::new(HashMap::new());
    let session_store = fixture.store();
    session_store.hydrate_into(&session_registry, &fixture.scan_policy());
    let plugin_path = fixture.write_plugin_file("Reverb.clap", b"clap-bytes");
    // `persist` writes through a store of its own: the scan process's.
    fixture.persist("aaaa1111", &plugin_path);

    let entry = resolve_registry_entry(
        &session_registry,
        &session_store,
        &fixture.scan_policy(),
        "aaaa1111",
        |_format, path, _plugin_id, _descriptor_id| {
            panic!("a row the scan process wrote must resolve without rescanning {path:?}")
        },
    )
    .expect("a plugin the scan just found must resolve in the same session")
    .entry;

    assert_eq!(entry.path, plugin_path.display().to_string());
    assert_eq!(entry.descriptor_id, "com.vendor.reverb");
}

/// A plugin updated in place fails hydration's staleness check, which is
/// correct — and would strand the user if it ended there. One bounded
/// rescan of the file the registry already knows about is the difference
/// between "your project opens" and "go and rescan".
#[test]
fn an_activation_miss_rescans_the_last_known_path_once() {
    let fixture = PersistedRegistryFixture::create("activation-rescan");
    let plugin_path = fixture.write_plugin_file("Reverb.clap", b"clap-bytes");
    fixture.persist("aaaa1111", &plugin_path);
    std::fs::write(&plugin_path, b"clap-bytes-version-2")
        .expect("the plugin should be updated in place");

    let rescans = std::cell::Cell::new(0);
    let registry = Mutex::new(HashMap::new());
    let store = fixture.store();
    let entry = resolve_registry_entry(
        &registry,
        &store,
        &fixture.scan_policy(),
        "aaaa1111",
        |format, path, _plugin_id, _descriptor_id| {
            rescans.set(rescans.get() + 1);
            // The rescan is told which format to read the file as, from the
            // row that recorded it. Deriving it from the extension here
            // instead would let a rename pick the extractor.
            assert_eq!(
                format, "clap",
                "the targeted rescan must be handed the persisted row's format"
            );
            Ok(ScannedPlugin {
                id: "aaaa1111".to_string(),
                name: "Vendor Reverb 2".to_string(),
                vendor: "Vendor".to_string(),
                format: "clap".to_string(),
                category: "effect".to_string(),
                path: path.display().to_string(),
                version: "2.0.0".to_string(),
                descriptor_id: "com.vendor.reverb".to_string(),
                // A targeted rescan reads the descriptor only, so it
                // reports no capabilities and no parameters, and says so.
                num_inputs: 0,
                num_outputs: 0,
                num_parameters: 0,
                has_custom_ui: false,
                parameters: None,
                parameter_metadata_reason: None,
                capability_metadata_reason: Some(
                    scanner::CAPABILITY_METADATA_UNAVAILABLE_REASON.to_string(),
                ),
            })
        },
    )
    .expect("a plugin still at its last known path must resolve")
    .entry;

    assert_eq!(entry.name, "Vendor Reverb 2");
    assert_eq!(rescans.get(), 1, "the miss gets one rescan, not a sweep");
    assert_eq!(
        registry
            .lock()
            .expect("registry lock")
            .get("aaaa1111")
            .expect("the rescan result must be in the registry")
            .name,
        "Vendor Reverb 2"
    );

    // And it is durable: the refreshed fingerprint means the next launch
    // hydrates it instead of rescanning again.
    let next_launch_registry = Mutex::new(HashMap::new());
    fixture
        .store()
        .hydrate_into(&next_launch_registry, &fixture.scan_policy());
    assert_eq!(
        next_launch_registry
            .lock()
            .expect("registry lock")
            .get("aaaa1111")
            .expect("the rescan result must have been saved")
            .name,
        "Vendor Reverb 2"
    );
}

/// A row persisted before file identity was recorded must not be trusted
/// on size and age alone, and must not be thrown away either: it is still
/// the plugin's last known location. It hydrates nothing, resolves through
/// the one targeted rescan, and is rewritten with the identity so the next
/// launch hydrates it.
///
/// Mutation this catches: treating an absent `file_identity` as a match,
/// which hydrates the old row and resolves with no rescan; or bumping the
/// schema version, which drops the row and refuses with "no scanned
/// location is recorded".
#[test]
fn a_row_persisted_without_file_identity_rescans_once_and_records_it() {
    let fixture = PersistedRegistryFixture::create("activation-row-without-identity");
    let plugin_path = fixture.write_plugin_file("Reverb.clap", b"clap-bytes");
    fixture.persist("aaaa1111", &plugin_path);
    let location = fixture.root.join("plugin-registry.json");
    let mut document: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&location).expect("the registry file was written"))
            .expect("the registry file is JSON");
    let entries = document["entries"]
        .as_object_mut()
        .expect("the document has entries");
    for row in entries.values_mut() {
        row.as_object_mut()
            .expect("a row is an object")
            .remove("file_identity")
            .expect("this build writes file_identity, so the fixture removes it");
    }
    std::fs::write(
        &location,
        serde_json::to_vec(&document).expect("JSON writes"),
    )
    .expect("the old-format document is written back");

    let store = fixture.store();
    let registry = Mutex::new(HashMap::new());
    store.hydrate_into(&registry, &fixture.scan_policy());
    assert!(
        registry.lock().expect("registry lock").is_empty(),
        "a row with no recorded identity must not hydrate"
    );
    assert!(
        store.last_known_entry("aaaa1111").is_some(),
        "the row must stay as the plugin's last known location"
    );

    let rescans = std::cell::Cell::new(0);
    let entry = resolve_registry_entry(
        &registry,
        &store,
        &fixture.scan_policy(),
        "aaaa1111",
        |format, path, plugin_id, descriptor_id| {
            rescans.set(rescans.get() + 1);
            Ok(ScannedPlugin {
                format: format.to_string(),
                path: path.display().to_string(),
                descriptor_id: descriptor_id.to_string(),
                ..scanned(plugin_id, descriptor_id, format)
            })
        },
    )
    .expect("the plugin is still at its last known location");
    assert_eq!(rescans.get(), 1, "the old row resolves through one rescan");
    assert_eq!(entry.entry.path, plugin_path.display().to_string());

    let next_launch = fixture.store();
    let next_launch_registry = Mutex::new(HashMap::new());
    next_launch.hydrate_into(&next_launch_registry, &fixture.scan_policy());
    assert!(
        next_launch
            .last_known_entry("aaaa1111")
            .expect("the rescanned row was persisted")
            .file_identity
            .is_some(),
        "the rescan must persist the identity the old row lacked"
    );
    assert!(
        next_launch_registry
            .lock()
            .expect("registry lock")
            .contains_key("aaaa1111"),
        "the rewritten row hydrates on the next launch"
    );
}

/// A miss rescans its last known location, and that location is
/// re-authorized before the scan worker is pointed at it: a persisted row
/// whose file has become a symlink to somewhere outside the policy must
/// not send a helper to read it.
///
/// Mutation this catches: dropping the authorization from
/// `rescan_and_publish` on the miss route, which hands the symlink to the
/// rescan.
#[cfg(unix)]
#[test]
fn a_miss_whose_last_known_path_is_a_symlink_outside_the_policy_is_refused() {
    let fixture = PersistedRegistryFixture::create("activation-miss-symlink");
    let plugin_path = fixture.write_plugin_file("Reverb.clap", b"clap-bytes");
    fixture.persist("aaaa1111", &plugin_path);
    let outside = fixture.root.join("Outside.clap");
    std::fs::write(&outside, b"code outside the policy").expect("outside file written");
    std::fs::remove_file(&plugin_path).expect("the scanned file is removed");
    std::os::unix::fs::symlink(&outside, &plugin_path).expect("the symlink is created");

    let rescans = std::cell::Cell::new(0);
    let error = resolve_registry_entry(
        &Mutex::new(HashMap::new()),
        &fixture.store(),
        &fixture.scan_policy(),
        "aaaa1111",
        |_format, path, _plugin_id, _descriptor_id| {
            rescans.set(rescans.get() + 1);
            Err(RescanFailure::Verdict(format!(
                "unexpected rescan of {}",
                path.display()
            )))
        },
    )
    .expect_err("a last known path symlinked outside the policy must not resolve")
    .to_string();

    assert!(
            error.starts_with(&format!(
                "Plugin 'Vendor Reverb' could not be loaded from its last known location {}: Unauthorized plugin scan path",
                plugin_path.display()
            )),
            "the refusal must name the plugin, the path and the policy's reason, got: {error}"
        );
    assert_eq!(
        rescans.get(),
        0,
        "nothing outside the policy may be rescanned"
    );
}

/// The miss route's authorization covers the module inside a bundle as
/// well as the bundle: the module is the file the scan worker opens.
///
/// Mutation this catches: dropping the module's authorization from
/// `authorize_plugin_file`, or the whole authorization from the miss
/// route — either hands the bundle to the rescan.
#[cfg(unix)]
#[test]
fn a_miss_whose_bundle_module_is_a_symlink_outside_the_policy_is_refused() {
    use crate::host::plugin_registry_store::plugin_file_path;
    use crate::host::plugin_registry_store::scanned_binary_location;
    use crate::host::plugin_registry_store::scanned_file_fingerprint;
    use crate::host::plugin_registry_store::ScanRow;

    let fixture = PersistedRegistryFixture::create("activation-miss-bundle-module");
    let bundle = fixture.root.join("plugins").join("Bundled.vst3");
    // The bundle is a directory before its module is asked for: a path
    // that is not one is its own module, and the symlink would then be
    // the bundle path itself — refused by the first check, never the
    // module's.
    std::fs::create_dir_all(bundle.join("Contents")).expect("the bundle directory is created");
    let module = scanned_binary_location(&vst3_bundle_row(&bundle))
        .expect("this platform names where a VST3 bundle's module belongs");
    std::fs::create_dir_all(module.parent().expect("the module sits inside the bundle"))
        .expect("the bundle's module directory is created");
    std::fs::write(&module, b"the module the scan read").expect("the module is written");
    assert!(
        module.starts_with(&bundle) && module != bundle && bundle.is_dir(),
        "the module must sit inside a real bundle directory, or this test never reaches the \
             module check: {}",
        module.display()
    );
    assert_eq!(
        plugin_file_path(&bundle, "vst3"),
        Some(module.clone()),
        "the bundle must resolve to its module, or this test never reaches the module check"
    );
    let plugin = ScannedPlugin {
        path: bundle.display().to_string(),
        format: "vst3".to_string(),
        name: "Bundled".to_string(),
        ..scanned("aaaa1111", "0123456789ABCDEF0123456789ABCDEF", "vst3")
    };
    fixture.store().persist(&[ScanRow {
        keys: vec!["aaaa1111".to_string()],
        fingerprint: scanned_file_fingerprint(&plugin),
        plugin,
    }]);
    // Replaced after the scan recorded it, so hydration refuses the row
    // and the activation takes the miss route.
    let outside = fixture.root.join("Outside.module");
    std::fs::write(&outside, b"code outside the policy").expect("outside file written");
    std::fs::remove_file(&module).expect("the module is removed");
    std::os::unix::fs::symlink(&outside, &module).expect("the module symlink is created");

    let rescans = std::cell::Cell::new(0);
    let registry = Mutex::new(HashMap::new());
    let error = resolve_registry_entry(
        &registry,
        &fixture.store(),
        &fixture.scan_policy(),
        "aaaa1111",
        |_format, path, _plugin_id, _descriptor_id| {
            rescans.set(rescans.get() + 1);
            Err(RescanFailure::Verdict(format!(
                "unexpected rescan of {}",
                path.display()
            )))
        },
    )
    .expect_err("a bundle whose module is symlinked outside the policy must not resolve")
    .to_string();

    assert!(
        registry.lock().expect("registry lock").is_empty(),
        "the row must not have hydrated, or this test is not on the miss route"
    );
    assert!(
            error.starts_with(&format!(
                "Plugin 'Bundled' could not be loaded from its last known location {}: Unauthorized plugin scan path",
                bundle.display()
            )),
            "the refusal must name the plugin, the bundle and the policy's reason, got: {error}"
        );
    assert_eq!(
        rescans.get(),
        0,
        "nothing outside the policy may be rescanned"
    );
}

/// The entry a miss's rescan publishes carries the fingerprint the rescan
/// took, so the next activation of the same id hits and vets it with no
/// second rescan.
///
/// Mutation this catches: publishing the rescanned entry with no
/// fingerprint, which sends the next activation back through a rescan.
#[test]
fn a_rescanned_miss_resolves_again_without_another_rescan() {
    let fixture = PersistedRegistryFixture::create("activation-rescanned-miss");
    let plugin_path = fixture.write_plugin_file("Reverb.clap", b"clap-bytes");
    fixture.persist("aaaa1111", &plugin_path);
    std::fs::write(&plugin_path, b"clap-bytes-version-2")
        .expect("the plugin should be updated in place");

    let store = fixture.store();
    let registry = Mutex::new(HashMap::new());
    let rescans = std::cell::Cell::new(0);
    let rescan = |format: &str, path: &Path, plugin_id: &str, descriptor_id: &str| {
        rescans.set(rescans.get() + 1);
        Ok::<ScannedPlugin, RescanFailure>(ScannedPlugin {
            format: format.to_string(),
            path: path.display().to_string(),
            descriptor_id: descriptor_id.to_string(),
            ..scanned(plugin_id, descriptor_id, format)
        })
    };

    for _ in 0..2 {
        resolve_registry_entry(
            &registry,
            &store,
            &fixture.scan_policy(),
            "aaaa1111",
            rescan,
        )
        .expect("a plugin still at its last known path must resolve");
    }

    assert_eq!(
        rescans.get(),
        1,
        "the second activation vets the rescanned entry"
    );
}

/// The rescan is bounded per process, not per attempt. `activateExternalPlugin`
/// releases its in-flight guard when activation fails, and the frontend
/// rebuilds a project's live strip on every transport start, so a project
/// whose plugins have all moved asks again on every Play — once per plugin.
/// Each unbounded ask is a scan-worker child process that runs up to the
/// rescan timeout.
#[test]
fn a_miss_already_rescanned_this_process_does_not_rescan_again() {
    let fixture = PersistedRegistryFixture::create("activation-rescan-once");
    let plugin_path = fixture.write_plugin_file("Reverb.clap", b"clap-bytes");
    fixture.persist("aaaa1111", &plugin_path);
    std::fs::remove_file(&plugin_path).expect("the plugin should be removable");

    let store = fixture.store();
    let registry = Mutex::new(HashMap::new());
    let rescans = std::cell::Cell::new(0);
    // Borrows the counter rather than owning it, so the same closure can be
    // handed to both calls: the point of the test is that only one of them
    // reaches it.
    let rescan = |_format: &str, path: &Path, _plugin_id: &str, _descriptor_id: &str| {
        rescans.set(rescans.get() + 1);
        Err::<ScannedPlugin, RescanFailure>(RescanFailure::Verdict(format!(
            "no such file: {}",
            path.display()
        )))
    };

    let first = resolve_registry_entry(
        &registry,
        &store,
        &fixture.scan_policy(),
        "aaaa1111",
        rescan,
    )
    .expect_err("a removed plugin must not resolve")
    .to_string();
    let second = resolve_registry_entry(
        &registry,
        &store,
        &fixture.scan_policy(),
        "aaaa1111",
        rescan,
    )
    .expect_err("a removed plugin must not resolve")
    .to_string();

    assert_eq!(
        rescans.get(),
        1,
        "the second activation must answer from the recorded refusal, not spawn another scan"
    );
    assert_eq!(
        second, first,
        "the recorded refusal must be the one the user already saw"
    );
}

/// "Run a scan first" was wrong nearly every time it was shown: the user
/// had scanned, in the session that recorded this plugin, and rescanning
/// would not have found it because it is not there any more. Say what
/// happened, and to which plugin.
#[test]
fn an_activation_miss_names_the_plugin_and_its_last_known_path() {
    let fixture = PersistedRegistryFixture::create("activation-moved");
    let plugin_path = fixture.write_plugin_file("Reverb.clap", b"clap-bytes");
    fixture.persist("aaaa1111", &plugin_path);
    std::fs::remove_file(&plugin_path).expect("the plugin should be removable");

    let error = resolve_registry_entry(
        &Mutex::new(HashMap::new()),
        &fixture.store(),
        &fixture.scan_policy(),
        "aaaa1111",
        |_format, path, _plugin_id, _descriptor_id| {
            Err(RescanFailure::Verdict(format!(
                "no such file: {}",
                path.display()
            )))
        },
    )
    .expect_err("a removed plugin must not resolve")
    .to_string();

    assert!(
        error.contains("Vendor Reverb") && error.contains(&plugin_path.display().to_string()),
        "the refusal must name the plugin and where it was last seen, got: {error}"
    );
    assert!(
        !error.contains("Run a scan first"),
        "a plugin that moved is not a plugin that was never scanned, got: {error}"
    );
}

/// A miss whose helper ran out of time decided nothing about the plugin:
/// this load is refused with a message that says so, nothing is recorded,
/// and the next activation rescans and resolves.
///
/// Mutation this catches: settling an inconclusive miss with
/// `attempt.refuse`, or describing it with the "moved, removed or
/// replaced" sentence.
#[test]
fn a_miss_whose_rescan_times_out_is_not_recorded_and_says_it_did_not_finish() {
    let fixture = PersistedRegistryFixture::create("activation-rescan-timeout");
    let plugin_path = fixture.write_plugin_file("Reverb.clap", b"clap-bytes");
    fixture.persist("aaaa1111", &plugin_path);
    std::fs::write(&plugin_path, b"clap-bytes-version-2")
        .expect("the plugin should be updated in place");
    let store = fixture.store();
    let registry = Mutex::new(HashMap::new());
    let rescans = std::cell::Cell::new(0);

    let first = resolve_registry_entry(
        &registry,
        &store,
        &fixture.scan_policy(),
        "aaaa1111",
        |_format, _path, _plugin_id, _descriptor_id| {
            rescans.set(rescans.get() + 1);
            Err(a_helper_timeout())
        },
    )
    .expect_err("a check that did not finish must refuse this load")
    .to_string();
    let second = resolve_registry_entry(
        &registry,
        &store,
        &fixture.scan_policy(),
        "aaaa1111",
        |format, path, plugin_id, descriptor_id| {
            rescans.set(rescans.get() + 1);
            Ok(ScannedPlugin {
                format: format.to_string(),
                path: path.display().to_string(),
                descriptor_id: descriptor_id.to_string(),
                ..scanned(plugin_id, descriptor_id, format)
            })
        },
    );

    assert!(
        first.contains("Vendor Reverb") && first.contains("try loading it again"),
        "the refusal must name the plugin and say to try again, got: {first}"
    );
    assert!(
        !first.contains("moved, removed or replaced"),
        "a timeout says nothing about the plugin having moved, got: {first}"
    );
    assert!(
        second.is_ok(),
        "the next activation must rescan and resolve"
    );
    assert_eq!(rescans.get(), 2);
}

/// A helper refusal still says what it always said, and is still recorded.
#[test]
fn a_miss_whose_rescan_refuses_still_says_the_plugin_moved() {
    let fixture = PersistedRegistryFixture::create("activation-rescan-verdict-text");
    let plugin_path = fixture.write_plugin_file("Reverb.clap", b"clap-bytes");
    fixture.persist("aaaa1111", &plugin_path);
    std::fs::remove_file(&plugin_path).expect("the plugin should be removable");

    let error = resolve_registry_entry(
        &Mutex::new(HashMap::new()),
        &fixture.store(),
        &fixture.scan_policy(),
        "aaaa1111",
        |_format, _path, _plugin_id, _descriptor_id| {
            Err(RescanFailure::Verdict("no plugin declared".to_string()))
        },
    )
    .expect_err("a refused rescan must not resolve")
    .to_string();

    assert!(
        error.contains("no plugin declared") && error.contains("moved, removed or replaced"),
        "a verdict keeps its message, got: {error}"
    );
}
