use super::super::*;
use super::support::scan::*;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::state::AppState;
use std::sync::Arc;

#[cfg(unix)]
#[test]
fn a_candidate_swapped_for_a_link_during_descriptor_scan_is_refused_before_instance_scan() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let temp_root = created_temp_scan_root("candidate-link-during-descriptor");
    let root = temp_root.join("root");
    let vendor = root.join("Vendor");
    let outside = temp_root.join("outside");
    std::fs::create_dir_all(&vendor).expect("vendor created");
    std::fs::create_dir_all(&outside).expect("outside created");
    let victim = vendor.join("Victim.clap");
    let planted = outside.join("Planted.clap");
    std::fs::write(&victim, b"victim").expect("victim written");
    std::fs::write(&planted, b"planted").expect("planted written");

    let state = AppState::default();
    let instance_calls = scan_call_log();
    let victim_path = victim.clone();
    let planted_path = planted.clone();
    let result = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        move |_format, path, _timeout| {
            if path == victim_path {
                std::fs::remove_file(&victim_path).expect("victim removed");
                std::os::unix::fs::symlink(&planted_path, &victim_path).expect("symlink planted");
            }
            Ok(vec![descriptor_for(path)])
        },
        recording_instance_scan(Arc::clone(&instance_calls)),
    ))
    .expect("scan should succeed");
    let _ = std::fs::remove_dir_all(&temp_root);

    assert_eq!(scan_calls_for(&instance_calls, &victim), 0);
    assert!(
        !result
            .plugins
            .iter()
            .any(|plugin| plugin.path == victim.display().to_string()),
        "{:?}",
        result.plugins
    );
    assert!(result.quarantined.is_empty(), "{:?}", result.quarantined);
    assert!(
        result
            .errors
            .iter()
            .any(|error| error.contains(&victim.display().to_string())
                && error.contains("Skipping symlinked plugin path: ")),
        "{:?}",
        result.errors
    );
}

#[cfg(unix)]
#[test]
fn a_candidate_swapped_for_a_link_during_instance_scan_is_refused_before_publish() {
    use daw_plugin_host::scanner::ScannedInstance;

    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let temp_root = created_temp_scan_root("candidate-link-during-instance");
    let root = temp_root.join("root");
    let vendor = root.join("Vendor");
    let outside = temp_root.join("outside");
    std::fs::create_dir_all(&vendor).expect("vendor created");
    std::fs::create_dir_all(&outside).expect("outside created");
    let victim = vendor.join("Victim.clap");
    let planted = outside.join("Planted.clap");
    std::fs::write(&victim, b"victim").expect("victim written");
    std::fs::write(&planted, b"planted").expect("planted written");

    let state = AppState::default();
    let victim_path = victim.clone();
    let planted_path = planted.clone();
    let result = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        move |_format, path, _timeout| Ok(vec![descriptor_for(path)]),
        move |_format, path, _plugin_id, _timeout| {
            if path == victim_path {
                std::fs::remove_file(&victim_path).expect("victim removed");
                std::os::unix::fs::symlink(&planted_path, &victim_path).expect("symlink planted");
            }
            Ok(ScannedInstance::default())
        },
    ))
    .expect("scan should succeed");
    let _ = std::fs::remove_dir_all(&temp_root);

    assert!(
        !result
            .plugins
            .iter()
            .any(|plugin| plugin.path == victim.display().to_string()),
        "{:?}",
        result.plugins
    );
    assert!(result.quarantined.is_empty(), "{:?}", result.quarantined);
    assert!(
        result
            .errors
            .iter()
            .any(|error| error.contains(&victim.display().to_string())
                && error.contains("Skipping symlinked plugin path: ")),
        "{:?}",
        result.errors
    );
}

#[test]
fn a_cached_candidate_whose_parent_was_replaced_after_the_walk_is_not_reused() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let temp_root = created_temp_scan_root("cached-candidate-parent-replaced");
    let root = temp_root.join("root");
    let vendor = root.join("Vendor");
    let outside = temp_root.join("outside");
    let moved = temp_root.join("moved");
    std::fs::create_dir_all(&vendor).expect("vendor created");
    std::fs::create_dir_all(&outside).expect("outside created");
    let trigger = vendor.join("A-Trigger.clap");
    let victim = vendor.join("B-Victim.clap");
    std::fs::write(&trigger, b"trigger-v1").expect("trigger written");
    std::fs::write(&victim, b"victim").expect("victim written");
    std::fs::hard_link(&victim, outside.join("B-Victim.clap")).expect("hard link created");

    let state = state_with_registry_file(&temp_root);
    let first_scan = scan_fixture_root(&root, false, &state, &scan_call_log(), &scan_call_log());
    assert_eq!(first_scan.plugins.len(), 2, "{:?}", first_scan.plugins);

    std::fs::write(&trigger, b"trigger-version-2").expect("trigger updated");

    let descriptor_calls = scan_call_log();
    let descriptor_log = Arc::clone(&descriptor_calls);
    let trigger_path = trigger.clone();
    let vendor_path = vendor.clone();
    let outside_path = outside.clone();
    let moved_path = moved.clone();
    let second_scan = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        move |_format, path, timeout| {
            record_scan_call(&descriptor_log, path, timeout);
            if path == trigger_path {
                std::fs::rename(&vendor_path, &moved_path).expect("vendor moved aside");
                std::fs::rename(&outside_path, &vendor_path).expect("outside moved into place");
            }
            Ok(vec![descriptor_for(path)])
        },
        recording_instance_scan(scan_call_log()),
    ))
    .expect("second scan should succeed");
    let _ = std::fs::remove_dir_all(&temp_root);

    assert_eq!(scan_calls_for(&descriptor_calls, &victim), 0);
    assert!(
        !second_scan
            .plugins
            .iter()
            .any(|plugin| plugin.path == victim.display().to_string()),
        "{:?}",
        second_scan.plugins
    );
    assert!(
        second_scan
            .errors
            .iter()
            .any(|error| error.contains(&victim.display().to_string())
                && error.contains("it no longer resolves to the authorized folder")),
        "{:?}",
        second_scan.errors
    );
}

#[cfg(target_os = "macos")]
#[test]
fn a_bundle_candidate_whose_module_becomes_a_symlink_after_the_walk_is_refused() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let temp_root = created_temp_scan_root("bundle-module-symlink");
    let root = temp_root.join("root");
    let vendor = root.join("Vendor");
    let outside = temp_root.join("outside");
    std::fs::create_dir_all(&vendor).expect("vendor created");
    std::fs::create_dir_all(&outside).expect("outside created");
    let trigger = vendor.join("A-Trigger.clap");
    let victim_bundle = vendor.join("B-Victim.clap");
    let victim_macos = victim_bundle.join("Contents").join("MacOS");
    let victim_module = victim_macos.join("B-Victim");
    let planted = outside.join("Planted");
    std::fs::create_dir_all(&victim_macos).expect("bundle created");
    std::fs::write(&trigger, b"trigger").expect("trigger written");
    std::fs::write(&victim_module, b"victim-module").expect("victim module written");
    std::fs::write(&planted, b"planted-module").expect("planted written");

    let state = AppState::default();
    let descriptor_calls = scan_call_log();
    let descriptor_log = Arc::clone(&descriptor_calls);
    let trigger_path = trigger.clone();
    let victim_module_path = victim_module.clone();
    let planted_path = planted.clone();
    let result = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        move |_format, path, timeout| {
            record_scan_call(&descriptor_log, path, timeout);
            if path == trigger_path {
                std::fs::remove_file(&victim_module_path).expect("module removed");
                std::os::unix::fs::symlink(&planted_path, &victim_module_path)
                    .expect("module symlinked");
            }
            Ok(vec![descriptor_for(path)])
        },
        recording_instance_scan(scan_call_log()),
    ))
    .expect("scan should succeed");
    let _ = std::fs::remove_dir_all(&temp_root);

    assert_eq!(scan_calls_for(&descriptor_calls, &victim_bundle), 0);
    assert!(
        !result
            .plugins
            .iter()
            .any(|plugin| plugin.path == victim_bundle.display().to_string()),
        "{:?}",
        result.plugins
    );
    assert!(
        result
            .errors
            .iter()
            .any(|error| error.contains(&victim_bundle.display().to_string())
                && error.contains("Skipping symlinked plugin path: ")),
        "{:?}",
        result.errors
    );
}

#[cfg(target_os = "macos")]
#[test]
fn a_bundle_candidate_whose_module_becomes_a_dangling_symlink_after_the_walk_is_refused() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let temp_root = created_temp_scan_root("bundle-module-dangling-symlink");
    let root = temp_root.join("root");
    let vendor = root.join("Vendor");
    let outside = temp_root.join("outside");
    std::fs::create_dir_all(&vendor).expect("vendor created");
    std::fs::create_dir_all(&outside).expect("outside created");
    let trigger = vendor.join("A-Trigger.clap");
    let victim_bundle = vendor.join("B-Victim.clap");
    let victim_macos = victim_bundle.join("Contents").join("MacOS");
    let victim_module = victim_macos.join("B-Victim");
    let missing_target = outside.join("DoesNotExist");
    std::fs::create_dir_all(&victim_macos).expect("bundle created");
    std::fs::write(&trigger, b"trigger").expect("trigger written");
    std::fs::write(&victim_module, b"victim-module").expect("victim module written");

    let state = AppState::default();
    let descriptor_calls = scan_call_log();
    let descriptor_log = Arc::clone(&descriptor_calls);
    let trigger_path = trigger.clone();
    let victim_module_path = victim_module.clone();
    let result = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        move |_format, path, timeout| {
            record_scan_call(&descriptor_log, path, timeout);
            if path == trigger_path {
                std::fs::remove_file(&victim_module_path).expect("module removed");
                std::os::unix::fs::symlink(&missing_target, &victim_module_path)
                    .expect("dangling module symlinked");
            }
            Ok(vec![descriptor_for(path)])
        },
        recording_instance_scan(scan_call_log()),
    ))
    .expect("scan should succeed");
    let _ = std::fs::remove_dir_all(&temp_root);

    assert_eq!(scan_calls_for(&descriptor_calls, &victim_bundle), 0);
    assert!(
        !result
            .plugins
            .iter()
            .any(|plugin| plugin.path == victim_bundle.display().to_string()),
        "{:?}",
        result.plugins
    );
    assert!(
        result
            .errors
            .iter()
            .any(|error| error.contains(&victim_bundle.display().to_string())
                && error.contains("Skipping symlinked plugin path: ")),
        "{:?}",
        result.errors
    );
}

#[cfg(unix)]
#[test]
fn a_vst3_bundle_candidate_whose_moduleinfo_becomes_a_symlink_after_the_walk_is_refused() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let temp_root = created_temp_scan_root("vst3-moduleinfo-symlink");
    let root = temp_root.join("root");
    let vendor = root.join("Vendor");
    let outside = temp_root.join("outside");
    std::fs::create_dir_all(&vendor).expect("vendor created");
    std::fs::create_dir_all(&outside).expect("outside created");
    let trigger = vendor.join("A-Trigger.clap");
    let resources_victim = vendor.join("B-ResourcesVictim.vst3");
    let contents_victim = vendor.join("C-ContentsVictim.vst3");
    let resources_info = resources_victim
        .join("Contents")
        .join("Resources")
        .join("moduleinfo.json");
    let contents_info = contents_victim.join("Contents").join("moduleinfo.json");
    let outside_info = outside.join("moduleinfo.json");
    std::fs::create_dir_all(resources_info.parent().expect("resources parent"))
        .expect("resources bundle created");
    std::fs::create_dir_all(contents_info.parent().expect("contents parent"))
        .expect("contents bundle created");
    std::fs::write(&trigger, b"trigger").expect("trigger written");
    std::fs::write(&resources_info, b"{}").expect("resources moduleinfo written");
    std::fs::write(&contents_info, b"{}").expect("contents moduleinfo written");
    std::fs::write(&outside_info, b"{}").expect("outside moduleinfo written");

    let state = AppState::default();
    let descriptor_calls = scan_call_log();
    let descriptor_log = Arc::clone(&descriptor_calls);
    let trigger_path = trigger.clone();
    let resources_info_path = resources_info.clone();
    let contents_info_path = contents_info.clone();
    let outside_info_path = outside_info.clone();
    let result = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        move |_format, path, timeout| {
            record_scan_call(&descriptor_log, path, timeout);
            if path == trigger_path {
                std::fs::remove_file(&resources_info_path).expect("resources info removed");
                std::os::unix::fs::symlink(&outside_info_path, &resources_info_path)
                    .expect("resources info symlinked");
                std::fs::remove_file(&contents_info_path).expect("contents info removed");
                std::os::unix::fs::symlink(&outside_info_path, &contents_info_path)
                    .expect("contents info symlinked");
            }
            Ok(vec![descriptor_for(path)])
        },
        recording_instance_scan(scan_call_log()),
    ))
    .expect("scan should succeed");
    let _ = std::fs::remove_dir_all(&temp_root);

    assert_eq!(scan_calls_for(&descriptor_calls, &resources_victim), 0);
    assert_eq!(scan_calls_for(&descriptor_calls, &contents_victim), 0);
    assert!(
        !result.plugins.iter().any(
            |plugin| plugin.path == resources_victim.display().to_string()
                || plugin.path == contents_victim.display().to_string()
        ),
        "{:?}",
        result.plugins
    );
    assert!(
        result.errors.iter().any(
            |error| error.contains(&resources_victim.display().to_string())
                && error.contains("Skipping symlinked plugin path: ")
        ),
        "{:?}",
        result.errors
    );
    assert!(
        result.errors.iter().any(
            |error| error.contains(&contents_victim.display().to_string())
                && error.contains("Skipping symlinked plugin path: ")
        ),
        "{:?}",
        result.errors
    );
}

#[cfg(target_os = "macos")]
#[test]
fn a_vst3_bundle_candidate_whose_info_plist_becomes_a_symlink_after_the_walk_is_refused() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let temp_root = created_temp_scan_root("vst3-info-plist-symlink");
    let root = temp_root.join("root");
    let vendor = root.join("Vendor");
    let outside = temp_root.join("outside");
    std::fs::create_dir_all(&vendor).expect("vendor created");
    std::fs::create_dir_all(&outside).expect("outside created");
    let trigger = vendor.join("A-Trigger.clap");
    let victim_bundle = vendor.join("B-Victim.vst3");
    let victim_contents = victim_bundle.join("Contents");
    let victim_plist = victim_contents.join("Info.plist");
    let outside_plist = outside.join("Info.plist");
    std::fs::create_dir_all(&victim_contents).expect("bundle created");
    std::fs::write(&trigger, b"trigger").expect("trigger written");
    std::fs::write(&victim_plist, b"<plist/>").expect("victim plist written");
    std::fs::write(&outside_plist, b"<plist/>").expect("outside plist written");

    let state = AppState::default();
    let descriptor_calls = scan_call_log();
    let descriptor_log = Arc::clone(&descriptor_calls);
    let trigger_path = trigger.clone();
    let victim_plist_path = victim_plist.clone();
    let outside_plist_path = outside_plist.clone();
    let result = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        false,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        move |_format, path, timeout| {
            record_scan_call(&descriptor_log, path, timeout);
            if path == trigger_path {
                std::fs::remove_file(&victim_plist_path).expect("plist removed");
                std::os::unix::fs::symlink(&outside_plist_path, &victim_plist_path)
                    .expect("plist symlinked");
            }
            Ok(vec![descriptor_for(path)])
        },
        recording_instance_scan(scan_call_log()),
    ))
    .expect("scan should succeed");
    let _ = std::fs::remove_dir_all(&temp_root);

    assert_eq!(scan_calls_for(&descriptor_calls, &victim_bundle), 0);
    assert!(
        !result
            .plugins
            .iter()
            .any(|plugin| plugin.path == victim_bundle.display().to_string()),
        "{:?}",
        result.plugins
    );
    assert!(
        result
            .errors
            .iter()
            .any(|error| error.contains(&victim_bundle.display().to_string())
                && error.contains("Skipping symlinked plugin path: ")),
        "{:?}",
        result.errors
    );
}

#[test]
fn a_quarantined_candidate_whose_parent_was_replaced_after_the_walk_stays_quarantined_on_retry() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let temp_root = created_temp_scan_root("quarantined-parent-replaced-retry");
    let root = temp_root.join("root");
    let vendor = root.join("Vendor");
    let outside = temp_root.join("outside");
    let moved = temp_root.join("moved");
    std::fs::create_dir_all(&vendor).expect("vendor created");
    std::fs::create_dir_all(&outside).expect("outside created");
    let trigger = vendor.join("A-Trigger.clap");
    let victim = vendor.join("B-Victim.clap");
    std::fs::write(&trigger, b"trigger").expect("trigger written");
    std::fs::write(&victim, b"victim").expect("victim written");
    std::fs::hard_link(&victim, outside.join("B-Victim.clap")).expect("hard link created");

    let state = AppState::default();
    state.plugin_registry_store.quarantine_failure(
        &victim,
        "Plugin scan helper timed out".to_string(),
        1,
    );

    let descriptor_calls = scan_call_log();
    let descriptor_log = Arc::clone(&descriptor_calls);
    let trigger_path = trigger.clone();
    let vendor_path = vendor.clone();
    let outside_path = outside.clone();
    let moved_path = moved.clone();
    let result = crate::block_on_test(scan_plugins_with_backend(
        vec![root.display().to_string()],
        true,
        PluginScanPolicy::with_allowed_roots(vec![root.clone()]),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
        move |_format, path, timeout| {
            record_scan_call(&descriptor_log, path, timeout);
            if path == trigger_path {
                std::fs::rename(&vendor_path, &moved_path).expect("vendor moved aside");
                std::fs::rename(&outside_path, &vendor_path).expect("outside moved into place");
            }
            Ok(vec![descriptor_for(path)])
        },
        recording_instance_scan(scan_call_log()),
    ))
    .expect("retry scan should succeed");
    let still_quarantined = state
        .plugin_registry_store
        .is_quarantined(&victim)
        .is_some();
    let _ = std::fs::remove_dir_all(&temp_root);

    assert_eq!(scan_calls_for(&descriptor_calls, &victim), 0);
    assert!(
        !result
            .plugins
            .iter()
            .any(|plugin| plugin.path == victim.display().to_string()),
        "{:?}",
        result.plugins
    );
    assert!(
        still_quarantined,
        "victim must stay quarantined on failed bind"
    );
    assert!(
        result
            .quarantined
            .iter()
            .any(|entry| entry.path == victim.display().to_string()),
        "{:?}",
        result.quarantined
    );
    assert!(
        result
            .errors
            .iter()
            .any(|error| error.contains(&victim.display().to_string())
                && error.contains("it no longer resolves to the authorized folder")),
        "{:?}",
        result.errors
    );
}
