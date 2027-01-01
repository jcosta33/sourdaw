use super::super::*;
use super::support::scan::*;
use crate::host::plugin_registry_store::scanned_binary_location;
use crate::host::plugin_registry_store::PluginRegistryStore;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::host::plugin_scan_worker::ScanFailure;
use daw_plugin_host::scanner;
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::Mutex;

/// A candidate replaced after its helper read it, while the walk was still
/// running, must not be recorded at all. Fingerprinting after the walk would
/// take whatever sat at the path by then, recording the replacement as the
/// scanned file; every later load would vet it as unchanged and open in process
/// a file no helper ever read.
///
/// Mutation this catches: fingerprinting at publish or persist again, or
/// dropping the comparison of the before-and-after fingerprints, which
/// publishes and persists the swapped file's rows. Quarantining the change
/// fails the last assertion: nothing about the helper failed.
#[test]
fn a_candidate_swapped_after_its_helper_read_it_is_not_recorded() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("scan-swapped-candidate");
    let plugin_path = root.join("Swapped.clap");
    std::fs::write(&plugin_path, b"the plugin the helper reads").expect("fixture written");
    let state = state_with_registry_file(&root);

    let scan = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        move |_format, path, _timeout| {
            // The helper has read the file; now an in-place write changes
            // its bytes without changing its inode.
            std::fs::write(path, b"a file no helper ever read")
                .expect("replacement written in place");
            Ok(vec![descriptor("com.vendor.swapped")])
        },
        fake_successful_instance_scan,
    ))
    .expect("the scan itself succeeds");

    let path_text = plugin_path.display().to_string();
    assert!(
        scan.plugins.is_empty(),
        "the swapped file's rows must not be published"
    );
    assert!(
        scan.errors
            .iter()
            .any(|error| error.starts_with(&format!("{path_text}:"))
                && error.contains("changed while it was being scanned")),
        "the scan must say which file changed, got: {:?}",
        scan.errors
    );
    assert!(
        !state
            .plugin_registry
            .lock()
            .expect("registry lock")
            .values()
            .any(|entry| entry.path == path_text),
        "no registry entry may point at the swapped file"
    );
    let next_launch = PluginRegistryStore::at(root.join("plugin-registry.json"));
    next_launch.hydrate_into(
        &Mutex::new(HashMap::new()),
        &PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
    );
    let persisted = next_launch.last_known_entry(&scanner::stable_id(&plugin_path));
    let quarantined = state.plugin_registry_store.is_quarantined(&plugin_path);
    let _ = std::fs::remove_dir_all(&root);

    assert!(
        persisted.is_none(),
        "no row may be persisted for the swapped file"
    );
    assert!(
        quarantined.is_none() && scan.quarantined.is_empty(),
        "a file that changed is not a helper that failed, and is not quarantined"
    );
}

/// The after-fingerprint closes the window over the instance pass as well
/// as the descriptor read: a file replaced while its instance was being
/// inspected was read by the descriptor helper, but the capabilities
/// published beside it came from a different file.
///
/// Mutation this catches: taking the after-fingerprint before the
/// per-descriptor instance loop rather than after it.
#[test]
fn a_candidate_swapped_during_its_instance_pass_is_not_recorded() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("scan-swapped-in-instance-pass");
    let plugin_path = root.join("Swapped.clap");
    std::fs::write(&plugin_path, b"the plugin the helpers read").expect("fixture written");
    let state = state_with_registry_file(&root);

    let scan = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        fake_successful_descriptor_scan,
        |_format, path: &Path, _plugin_id, _timeout| {
            // The instance helper has inspected the file; now an in-place
            // write changes its bytes without changing its inode.
            std::fs::write(path, b"a file no helper ever read")
                .expect("replacement written in place");
            Ok(scanner::ScannedInstance::default())
        },
    ))
    .expect("the scan itself succeeds");

    let path_text = plugin_path.display().to_string();
    assert!(
        scan.plugins.is_empty(),
        "the swapped file's rows must not be published"
    );
    assert!(
        scan.errors
            .iter()
            .any(|error| error.starts_with(&format!("{path_text}:"))
                && error.contains("changed while it was being scanned")),
        "the scan must say which file changed, got: {:?}",
        scan.errors
    );
    assert!(
        !state
            .plugin_registry
            .lock()
            .expect("registry lock")
            .values()
            .any(|entry| entry.path == path_text),
        "no registry entry may point at the swapped file"
    );
    let next_launch = PluginRegistryStore::at(root.join("plugin-registry.json"));
    next_launch.hydrate_into(
        &Mutex::new(HashMap::new()),
        &PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
    );
    let persisted = next_launch.last_known_entry(&scanner::stable_id(&plugin_path));
    let quarantined = state.plugin_registry_store.is_quarantined(&plugin_path);
    let _ = std::fs::remove_dir_all(&root);

    assert!(
        persisted.is_none(),
        "no row may be persisted for the swapped file"
    );
    assert!(
        quarantined.is_none() && scan.quarantined.is_empty(),
        "a file that changed is not a helper that failed, and is not quarantined"
    );
}

/// An unchanged candidate whose row is reusable must not spawn a descriptor
/// helper or an instance helper: a settled plugin folder would otherwise pay
/// the whole per-candidate cost on every run, and a large one could not finish
/// inside the walk's budget at all. A DAW rescans what is new or changed, an
/// unanswered prior inspection, or a candidate the user explicitly retries.
///
/// Mutation this catches: removing the `reusable_rows` branch from the
/// candidate loop makes the second scan's call counts non-zero; publishing
/// anything but the persisted row verbatim, or publishing the rows of one
/// file out of their recorded order, fails the field-for-field equality.
#[test]
fn a_second_scan_of_unchanged_files_spawns_no_helper_and_republishes_the_same_rows() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("reuse-unchanged");
    let first_plugin = root.join("A-First.clap");
    let second_plugin = root.join("B-Second.clap");
    std::fs::write(&first_plugin, b"clap-bytes").expect("fixture plugin should be written");
    std::fs::write(&second_plugin, b"clap-bytes").expect("fixture plugin should be written");
    let state = state_with_registry_file(&root);

    let first_scan = scan_fixture_root(&root, false, &state, &scan_call_log(), &scan_call_log());

    let descriptor_calls = scan_call_log();
    let instance_calls = scan_call_log();
    let second_scan = scan_fixture_root(&root, false, &state, &descriptor_calls, &instance_calls);
    let _ = std::fs::remove_dir_all(&root);

    for path in [&first_plugin, &second_plugin] {
        assert_eq!(
            scan_calls_for(&descriptor_calls, path),
            0,
            "an unchanged candidate must not be handed to a descriptor helper again: {}",
            path.display()
        );
        assert_eq!(
            scan_calls_for(&instance_calls, path),
            0,
            "an unchanged candidate must not be handed to an instance helper again: {}",
            path.display()
        );
    }
    assert_eq!(
        first_scan.plugins.len(),
        2,
        "the fixture must produce a row for each of its two files: {:?}",
        first_scan.plugins
    );
    assert_eq!(
        serde_json::to_value(&second_scan.plugins).expect("scanned rows should serialize"),
        serde_json::to_value(&first_scan.plugins).expect("scanned rows should serialize"),
        "a reused row is the row the previous scan published, field for field and in order"
    );
}

/// The fingerprint is what separates "already scanned" from "unchanged": a
/// plugin updated in place keeps its path, so reuse keyed on the path alone
/// would pin the old version's metadata until the user reinstalled
/// elsewhere.
///
/// Mutation this catches: dropping the fingerprint check from
/// `reusable_rows` leaves the changed file's call count at zero and its
/// name at the first scan's.
#[test]
fn a_candidate_whose_file_changed_is_rescanned_and_its_row_replaced() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("reuse-changed-file");
    let unchanged = root.join("A-Unchanged.clap");
    let updated = root.join("B-Updated.clap");
    std::fs::write(&unchanged, b"clap-bytes").expect("fixture plugin should be written");
    std::fs::write(&updated, b"clap-bytes").expect("fixture plugin should be written");
    let state = state_with_registry_file(&root);

    scan_fixture_root(&root, false, &state, &scan_call_log(), &scan_call_log());
    std::fs::write(&updated, b"clap-bytes-version-2")
        .expect("the plugin should be updated in place");

    let descriptor_calls = scan_call_log();
    let updated_path = updated.clone();
    let descriptor_log = Arc::clone(&descriptor_calls);
    let second_scan = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        move |_format, path, timeout| {
            record_scan_call(&descriptor_log, path, timeout);
            let mut answered = descriptor_for(path);
            if path == updated_path {
                answered.name = Some("Second Edition".to_string());
            }
            Ok(vec![answered])
        },
        recording_instance_scan(scan_call_log()),
    ))
    .expect("a scan over an authorized fixture root should succeed");
    let _ = std::fs::remove_dir_all(&root);

    assert_eq!(
        scan_calls_for(&descriptor_calls, &updated),
        1,
        "a file whose bytes changed since the scan must be read again"
    );
    assert_eq!(
        scan_calls_for(&descriptor_calls, &unchanged),
        0,
        "the file that did not change must still be reused"
    );
    let updated_row = second_scan
        .plugins
        .iter()
        .find(|plugin| plugin.path == updated.display().to_string())
        .expect("the rescanned file must be in the result");
    assert_eq!(
        updated_row.name, "Second Edition",
        "the rescan's row replaces the stale one rather than standing beside it"
    );
}

/// Reuse has to converge on a complete answer, not freeze an incomplete
/// one. A row whose instance inspection was refused knows less about the
/// plugin than a scan can learn, so leaving the file alone must not stop
/// the next scan from asking again.
///
/// Mutation this catches: dropping the `instance_inspection_answered` test
/// from `reusable_rows` reuses the refused row, leaving the call count at
/// zero and the parameter reason in place forever.
#[test]
fn a_row_whose_instance_inspection_was_refused_is_rescanned_though_the_file_is_unchanged() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("reuse-refused-inspection");
    let plugin_path = root.join("Reverb.clap");
    std::fs::write(&plugin_path, b"clap-bytes").expect("fixture plugin should be written");
    let state = state_with_registry_file(&root);

    let first_scan = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        recording_descriptor_scan(scan_call_log()),
        // A data-level refusal, not a process failure: the candidate is not
        // quarantined, it just has no parameter contract recorded.
        |_format, _path, _plugin_id, _timeout| Err(ScanFailure::Refused("deadline".to_string())),
    ))
    .expect("a scan whose instance pass is refused still publishes the descriptor row");
    assert_eq!(
        first_scan
            .plugins
            .first()
            .expect("the fixture must produce a row")
            .parameter_metadata_reason
            .as_deref(),
        Some(scanner::PARAMETER_METADATA_UNAVAILABLE_REASON),
        "the fixture must record a refused inspection, or this test proves nothing"
    );

    let descriptor_calls = scan_call_log();
    let second_scan = scan_fixture_root(&root, false, &state, &descriptor_calls, &scan_call_log());
    let _ = std::fs::remove_dir_all(&root);

    assert_eq!(
        scan_calls_for(&descriptor_calls, &plugin_path),
        1,
        "a row that never learned the plugin's parameters must be asked again"
    );
    assert_eq!(
        second_scan
            .plugins
            .first()
            .expect("the rescan must produce a row")
            .parameter_metadata_reason,
        None,
        "the scan that finally answers must leave a complete row behind"
    );
}

/// Reuse must not become a way back in for a quarantined binary. The
/// candidate is skipped before the reuse branch is reached, so a row it
/// left behind from a healthier session stays out of the list.
///
/// Mutation this catches: moving the reuse branch above the quarantine
/// handling republishes the quarantined plugin into the result.
#[test]
fn a_quarantined_candidates_row_is_never_reused_into_an_ordinary_scan() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("reuse-quarantined-skip");
    let plugin_path = root.join("Hostile.clap");
    std::fs::write(&plugin_path, b"clap-bytes").expect("fixture plugin should be written");
    let state = state_with_registry_file(&root);

    let first_scan = scan_fixture_root(&root, false, &state, &scan_call_log(), &scan_call_log());
    assert_eq!(
        first_scan.plugins.len(),
        1,
        "the fixture must leave a reusable row behind: {:?}",
        first_scan.plugins
    );
    state.plugin_registry_store.quarantine_failure(
        &plugin_path,
        "Plugin scan helper timed out".to_string(),
        1,
    );

    let descriptor_calls = scan_call_log();
    let second_scan = scan_fixture_root(&root, false, &state, &descriptor_calls, &scan_call_log());
    let _ = std::fs::remove_dir_all(&root);

    assert!(
        second_scan.plugins.is_empty(),
        "a quarantined candidate must not reach the list, reused or scanned: {:?}",
        second_scan.plugins
    );
    assert_eq!(
        scan_calls_for(&descriptor_calls, &plugin_path),
        0,
        "a quarantined candidate must not be handed to a helper on an ordinary scan"
    );
}

/// Asking for a quarantine retry is asking for that binary's helper to run.
/// Everything else in the folder is still unchanged, and re-inspecting it
/// would make the retry cost a full sweep.
///
/// Mutation this catches: reusing the retried candidate's row leaves its
/// call count at zero; skipping reuse for the whole run whenever
/// `retry_quarantined` is set makes the healthy candidate's count non-zero.
#[test]
fn a_quarantine_retry_rescans_that_candidate_and_reuses_the_unchanged_ones() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("reuse-quarantine-retry");
    let quarantined = root.join("A-Recovered.clap");
    let healthy = root.join("B-Healthy.clap");
    std::fs::write(&quarantined, b"clap-bytes").expect("fixture plugin should be written");
    std::fs::write(&healthy, b"clap-bytes").expect("fixture plugin should be written");
    let state = state_with_registry_file(&root);

    scan_fixture_root(&root, false, &state, &scan_call_log(), &scan_call_log());
    state.plugin_registry_store.quarantine_failure(
        &quarantined,
        "Plugin scan helper timed out".to_string(),
        1,
    );

    let descriptor_calls = scan_call_log();
    let retry_scan = scan_fixture_root(&root, true, &state, &descriptor_calls, &scan_call_log());
    let _ = std::fs::remove_dir_all(&root);

    assert_eq!(
        scan_calls_for(&descriptor_calls, &quarantined),
        1,
        "the candidate the user asked to retry must actually be read again"
    );
    assert_eq!(
        scan_calls_for(&descriptor_calls, &healthy),
        0,
        "a retry is not a reason to re-inspect every other file in the folder"
    );
    assert_eq!(
        retry_scan.plugins.len(),
        2,
        "both files belong in the retry's result: {:?}",
        retry_scan.plugins
    );
}

/// The path a scan records is the candidate the walk found, and for a VST3
/// bundle that candidate is a directory. A directory's size and
/// modification time describe its own listing, so rewriting the module
/// inside it — which is what an in-place plugin update is — moves neither.
/// Fingerprinting the candidate would therefore call an updated plugin
/// unchanged and republish the old version's metadata for as long as the
/// bundle's entries stayed put.
///
/// Mutation this catches: fingerprinting `plugin.path` instead of
/// `scanned_file_path`'s answer leaves the second scan's call count at zero
/// and its row at the first scan's name.
#[test]
fn a_bundle_whose_module_changed_is_rescanned_though_its_directory_did_not() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("reuse-bundle-module");
    let bundle = root.join("Reverb.vst3");
    std::fs::create_dir_all(&bundle).expect("the bundle directory should be created");

    // Where this platform's loader expects the module. Asked rather than
    // spelled out, so the fixture is the layout the product resolves and
    // not a second copy of it that can drift.
    let module = scanned_binary_location(&vst3_bundle_row(&bundle))
        .expect("every supported platform names where a VST3 module belongs");
    std::fs::create_dir_all(module.parent().expect("a module path has a parent"))
        .expect("the module's directory should be created");
    std::fs::write(&module, b"vst3-bytes").expect("the fixture module should be written");
    let state = state_with_registry_file(&root);

    let scan_with = |name: &'static str, descriptors: &ScanCallLog, instances: &ScanCallLog| {
        crate::block_on_test(scan_plugins_with_backend(
            vec![root.display().to_string()],
            false,
            PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
            UNCONSTRAINED_SCAN_BUDGET,
            &state,
            recording_vst3_descriptor_scan(Arc::clone(descriptors), name),
            recording_instance_scan(Arc::clone(instances)),
        ))
        .expect("a scan over an authorized fixture root should succeed")
    };

    let first_scan = scan_with("First Edition", &scan_call_log(), &scan_call_log());
    assert_eq!(
        first_scan.plugins.len(),
        1,
        "the bundle fixture must leave a reusable row behind: {:?}",
        first_scan.plugins
    );

    // An in-place update: the module is rewritten at a different length,
    // and no entry of any directory in the bundle is created or removed.
    std::fs::write(&module, b"vst3-bytes-of-the-second-edition")
        .expect("the module should be updated in place");

    let descriptor_calls = scan_call_log();
    let instance_calls = scan_call_log();
    let second_scan = scan_with("Second Edition", &descriptor_calls, &instance_calls);
    let _ = std::fs::remove_dir_all(&root);

    assert_eq!(
        scan_calls_for(&descriptor_calls, &bundle),
        1,
        "a bundle whose module changed must be read again"
    );
    assert_eq!(
        scan_calls_for(&instance_calls, &bundle),
        1,
        "the rescan must inspect an instance of the updated module"
    );
    assert_eq!(
        second_scan
            .plugins
            .first()
            .expect("the rescan must produce a row")
            .name,
        "Second Edition",
        "the published row must be the updated module's, not the previous scan's"
    );
}

/// macOS loads a bundle through `CFBundleCreate`, which takes the executable
/// the bundle's property list names and is under no obligation to name it after
/// the bundle. Resolving only the stem-named path would leave such a plugin
/// with no resolvable binary, and the module that actually changes on an update
/// would never be the one fingerprinted.
///
/// The directory holds more than the module, which is why the pick has to
/// be both filtered and ordered: a dot-prefixed sidecar is not an
/// executable, and among the ones that are, only a deterministic choice
/// makes two runs agree about which file the plugin's version is.
///
/// Mutations this catches: dropping the `Contents/MacOS` fallback from the
/// macOS VST3 branch falls back to the bundle directory, whose timestamps
/// do not move when the module is rewritten, so the final scan reuses and
/// its call counts stay at zero; taking the first `read_dir` entry instead
/// of the lowest name resolves the companion, and dropping the dot-prefix
/// filter resolves the sidecar — both fail the resolution assertion, and
/// both then track a file whose rewriting is not a plugin update.
#[test]
#[cfg(target_os = "macos")]
fn a_vst3_bundle_whose_executable_is_not_named_after_its_stem_is_fingerprinted_by_it() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("reuse-bundle-renamed-module");
    let bundle = root.join("Reverb.vst3");
    let executables = bundle.join("Contents").join("MacOS");
    std::fs::create_dir_all(&executables).expect("the bundle directory should be created");
    // What `CFBundleExecutable` points at is named for the product, not the
    // bundle. Beside it: a second executable, and the sidecar Finder leaves
    // in any directory a user has looked at. The module is the lowest real
    // name of the three, and `.DS_Store` sorts below all of them.
    let module = executables.join("Engine");
    let companion = executables.join("VendorEngine");
    let sidecar = executables.join(".DS_Store");
    for path in [&module, &companion, &sidecar] {
        std::fs::write(path, b"vst3-bytes").expect("the fixture file should be written");
    }
    assert_eq!(
        scanned_binary_location(&vst3_bundle_row(&bundle)).as_deref(),
        Some(module.as_path()),
        "the lowest real executable name decides, and a dot-prefixed sidecar is not one"
    );
    let state = state_with_registry_file(&root);

    let scan_with = |name: &'static str, descriptors: &ScanCallLog, instances: &ScanCallLog| {
        crate::block_on_test(scan_plugins_with_backend(
            vec![root.display().to_string()],
            false,
            PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
            UNCONSTRAINED_SCAN_BUDGET,
            &state,
            recording_vst3_descriptor_scan(Arc::clone(descriptors), name),
            recording_instance_scan(Arc::clone(instances)),
        ))
        .expect("a scan over an authorized fixture root should succeed")
    };

    scan_with("First Edition", &scan_call_log(), &scan_call_log());
    assert!(
        registry_after_relaunch(&root).contains_key(&scanner::stable_id(&bundle)),
        "a bundle whose module resolved must leave a row a relaunch can resolve"
    );

    // A file beside the module is not the module. Rewriting it is not a
    // plugin update, and must not cost the walk a helper.
    std::fs::write(&companion, b"a-companion-of-an-entirely-different-length")
        .expect("the companion should be rewritten in place");
    let bystander_calls = scan_call_log();
    scan_with("Never Published", &bystander_calls, &scan_call_log());
    assert_eq!(
        scan_calls_for(&bystander_calls, &bundle),
        0,
        "rewriting a file the bundle does not load must not invalidate its row"
    );

    std::fs::write(&module, b"vst3-bytes-of-the-second-edition")
        .expect("the module should be updated in place");

    let descriptor_calls = scan_call_log();
    let instance_calls = scan_call_log();
    let second_scan = scan_with("Second Edition", &descriptor_calls, &instance_calls);
    let _ = std::fs::remove_dir_all(&root);

    assert_eq!(
        scan_calls_for(&descriptor_calls, &bundle),
        1,
        "the executable the bundle actually loads is the one that decides staleness"
    );
    assert_eq!(
        scan_calls_for(&instance_calls, &bundle),
        1,
        "the rescan must inspect an instance of the updated module"
    );
    assert_eq!(
        second_scan
            .plugins
            .first()
            .expect("the rescan must produce a row")
            .name,
        "Second Edition",
        "the published row must be the updated module's, not the previous scan's"
    );
}
