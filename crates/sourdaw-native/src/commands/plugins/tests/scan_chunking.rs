use super::super::*;
use super::support::scan::*;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::state::AppState;
use daw_plugin_host::scanner;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

fn write_plugin_fixtures(folder: &std::path::Path, prefix: &str, count: usize) -> Vec<PathBuf> {
    (0..count)
        .map(|index| {
            let path = folder.join(format!("{prefix}-{index:03}.clap"));
            std::fs::write(&path, b"clap-bytes").expect("fixture plugin file should be written");
            path
        })
        .collect()
}

fn run_chunk(
    paths: &[String],
    start_offset: usize,
    policy: PluginScanPolicy,
    budget: ScanBudget,
    state: &AppState,
) -> daw_plugin_host::scanner::ScanResult {
    crate::block_on_test(scan_plugins_with_backend_from_offset(
        paths.to_vec(),
        false,
        start_offset,
        policy,
        budget,
        state,
        |_format, path, _timeout| Ok(vec![descriptor_for(path)]),
        fake_successful_instance_scan,
    ))
    .expect("chunked scan over authorized fixture roots should succeed")
}

#[test]
fn more_than_256_plugins_across_multiple_folders_are_all_discovered_across_chunks() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("chunked-300-plugins");
    let folders = [root.join("a"), root.join("b"), root.join("c")];
    for folder in &folders {
        std::fs::create_dir_all(folder).expect("fixture subfolder should be created");
    }
    write_plugin_fixtures(&folders[0], "Alpha", 100);
    write_plugin_fixtures(&folders[1], "Bravo", 100);
    write_plugin_fixtures(&folders[2], "Charlie", 100);

    let policy = PluginScanPolicy::with_allowed_roots(folders.to_vec());
    let paths: Vec<String> = folders
        .iter()
        .map(|folder| folder.display().to_string())
        .collect();
    let state = state_with_registry_file(&root);

    let mut offset = 0usize;
    let mut progress = Vec::new();
    let mut discovered_ids = HashSet::new();

    let (final_complete, final_next_offset) = loop {
        let result = run_chunk(
            &paths,
            offset,
            policy.clone(),
            PRODUCTION_SCAN_BUDGET,
            &state,
        );
        assert_eq!(result.total_candidates, 300);
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        progress.push(result.scanned_candidates);
        for plugin in &result.plugins {
            discovered_ids.insert(plugin.descriptor_id.clone());
        }
        match result.next_offset {
            Some(next) => {
                assert!(!result.complete);
                offset = next;
            }
            None => {
                break (result.complete, result.next_offset);
            }
        }
    };

    assert_eq!(progress, vec![64, 128, 192, 256, 300]);
    assert!(final_complete);
    assert_eq!(final_next_offset, None);
    assert_eq!(discovered_ids.len(), 300);

    {
        let registry = state.plugin_registry.lock().expect("registry lock");
        let unique_paths: HashSet<&str> =
            registry.values().map(|entry| entry.path.as_str()).collect();
        assert_eq!(unique_paths.len(), 300);
    }

    let relaunched = registry_after_relaunch(&root);
    let _ = std::fs::remove_dir_all(&root);
    let persisted_paths: HashSet<&str> = relaunched
        .values()
        .map(|entry| entry.path.as_str())
        .collect();
    assert_eq!(persisted_paths.len(), 300);
}

#[test]
fn an_unfinished_chunked_scan_never_removes_unreached_plugins_from_registry_or_store() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("unfinished-chunked-keeps-unreached");
    let folder_a = root.join("folder-a");
    let folder_b = root.join("folder-b");
    std::fs::create_dir_all(&folder_a).expect("folder a created");
    std::fs::create_dir_all(&folder_b).expect("folder b created");
    let _first_batch = write_plugin_fixtures(&folder_a, "First", 70);
    let second_batch = write_plugin_fixtures(&folder_b, "Second", 10);
    let policy = PluginScanPolicy::with_allowed_roots(vec![folder_a.clone(), folder_b.clone()]);
    let paths = vec![
        folder_a.display().to_string(),
        folder_b.display().to_string(),
    ];
    let state = state_with_registry_file(&root);

    let full = run_chunk(
        &paths,
        0,
        policy.clone(),
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
    );
    assert!(full.complete);
    assert_eq!(full.plugins.len(), 80);

    let chunk_budget = ScanBudget {
        walk: Duration::from_secs(30),
        candidate: Duration::from_millis(100),
        chunk_candidates: 64,
    };
    let partial = run_chunk(&paths, 0, policy.clone(), chunk_budget, &state);
    assert!(!partial.complete);
    assert_eq!(partial.next_offset, Some(64));

    let unreached_id = scanner::stable_id(&second_batch[9]);
    {
        let registry = state.plugin_registry.lock().expect("registry lock");
        assert!(registry.contains_key(&unreached_id));
    }
    assert!(state
        .plugin_registry_store
        .last_known_entry(&unreached_id)
        .is_some());

    let relaunched = registry_after_relaunch(&root);
    let _ = std::fs::remove_dir_all(&root);
    assert!(relaunched.contains_key(&unreached_id));
}

#[test]
fn a_completed_final_chunk_removes_uninstalled_plugins_while_keeping_earlier_chunks() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("final-chunk-removes-deleted");
    let folder_a = root.join("folder-a");
    let folder_b = root.join("folder-b");
    std::fs::create_dir_all(&folder_a).expect("folder a created");
    std::fs::create_dir_all(&folder_b).expect("folder b created");
    let batch_a = write_plugin_fixtures(&folder_a, "Alpha", 70);
    let _batch_b = write_plugin_fixtures(&folder_b, "Bravo", 30);
    let policy = PluginScanPolicy::with_allowed_roots(vec![folder_a.clone(), folder_b.clone()]);
    let paths = vec![
        folder_a.display().to_string(),
        folder_b.display().to_string(),
    ];
    let state = state_with_registry_file(&root);

    let chunk_budget = ScanBudget {
        walk: Duration::from_secs(30),
        candidate: Duration::from_millis(100),
        chunk_candidates: 64,
    };
    let c1 = run_chunk(&paths, 0, policy.clone(), chunk_budget, &state);
    assert_eq!(c1.next_offset, Some(64));
    let c2 = run_chunk(&paths, 64, policy.clone(), chunk_budget, &state);
    assert!(c2.complete);
    assert_eq!(c2.next_offset, None);

    let removed_path = &batch_a[5];
    let removed_id = scanner::stable_id(removed_path);
    let kept_chunk1_id = scanner::stable_id(&batch_a[0]);
    std::fs::remove_file(removed_path).expect("plugin file should be removed");

    let r1 = run_chunk(&paths, 0, policy.clone(), chunk_budget, &state);
    assert_eq!(r1.next_offset, Some(64));
    let r2 = run_chunk(&paths, 64, policy, chunk_budget, &state);
    assert!(r2.complete);
    assert_eq!(r2.next_offset, None);

    {
        let registry = state.plugin_registry.lock().expect("registry lock");
        assert!(!registry.contains_key(&removed_id));
        assert!(registry.contains_key(&kept_chunk1_id));
        let unique_paths: HashSet<&str> =
            registry.values().map(|entry| entry.path.as_str()).collect();
        assert_eq!(unique_paths.len(), 99);
    }

    let relaunched = registry_after_relaunch(&root);
    let _ = std::fs::remove_dir_all(&root);
    assert!(!relaunched.contains_key(&removed_id));
    assert!(relaunched.contains_key(&kept_chunk1_id));
    let persisted_paths: HashSet<&str> = relaunched
        .values()
        .map(|entry| entry.path.as_str())
        .collect();
    assert_eq!(persisted_paths.len(), 99);
}

#[test]
fn a_chunk_hitting_the_time_budget_after_progress_returns_next_offset_without_truncating_candidate_budget(
) {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("time-budget-next-offset");
    let first = root.join("A-First.clap");
    let second = root.join("B-Second.clap");
    std::fs::write(&first, b"clap-bytes").expect("fixture written");
    std::fs::write(&second, b"clap-bytes").expect("fixture written");
    let policy = PluginScanPolicy::with_allowed_roots(vec![root.clone()]);
    let budget = ScanBudget {
        walk: Duration::from_millis(300),
        candidate: Duration::from_millis(100),
        chunk_candidates: 64,
    };
    let descriptor_calls = scan_call_log();
    let descriptor_log = Arc::clone(&descriptor_calls);
    let state = AppState::default();

    let chunk1 = crate::block_on_test(scan_plugins_with_backend_from_offset(
        vec![root.display().to_string()],
        false,
        0,
        policy.clone(),
        budget,
        &state,
        move |_format, path, timeout| {
            record_scan_call(&descriptor_log, path, timeout);
            std::thread::sleep(Duration::from_millis(250));
            Ok(vec![descriptor_for(path)])
        },
        fake_successful_instance_scan,
    ))
    .expect("time-limited chunk must still return progress");

    assert!(!chunk1.complete);
    assert_eq!(chunk1.next_offset, Some(1));
    assert_eq!(chunk1.scanned_candidates, 1);
    assert_eq!(chunk1.total_candidates, 2);
    assert_eq!(chunk1.plugins.len(), 1);
    assert_eq!(
        descriptor_calls
            .lock()
            .expect("call log lock")
            .iter()
            .map(|(_, timeout)| *timeout)
            .collect::<Vec<_>>(),
        vec![budget.candidate]
    );

    let chunk2 = run_chunk(
        &[root.display().to_string()],
        1,
        policy,
        UNCONSTRAINED_SCAN_BUDGET,
        &state,
    );
    let _ = std::fs::remove_dir_all(&root);

    assert!(chunk2.complete);
    assert_eq!(chunk2.next_offset, None);
    assert_eq!(chunk2.plugins.len(), 1);
    assert_eq!(chunk2.plugins[0].descriptor_id, "com.vendor.B-Second");
}

#[test]
fn a_second_chunk_does_not_overwrite_an_identity_already_claimed_in_an_earlier_chunk() {
    let _scan_serial = SCAN_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let root = created_temp_scan_root("cross-chunk-identity-shadowing");
    let folder_a = root.join("folder-a");
    let folder_b = root.join("folder-b");
    std::fs::create_dir_all(&folder_a).expect("folder a created");
    std::fs::create_dir_all(&folder_b).expect("folder b created");
    let primary = folder_a.join("A-Shared.clap");
    let filler = folder_a.join("B-Filler.clap");
    let shadowed = folder_b.join("C-Shared.clap");
    std::fs::write(&primary, b"clap-a").expect("primary fixture written");
    std::fs::write(&filler, b"clap-filler").expect("filler fixture written");
    std::fs::write(&shadowed, b"clap-b").expect("shadowed fixture written");

    let policy = PluginScanPolicy::with_allowed_roots(vec![folder_a.clone(), folder_b.clone()]);
    let paths = vec![
        folder_a.display().to_string(),
        folder_b.display().to_string(),
    ];
    let state = state_with_registry_file(&root);
    let budget = ScanBudget {
        walk: Duration::from_secs(30),
        candidate: Duration::from_millis(100),
        chunk_candidates: 2,
    };

    let run_shadow_chunk = |start_offset: usize| {
        let primary_path = primary.clone();
        let shadowed_path = shadowed.clone();
        crate::block_on_test(scan_plugins_with_backend_from_offset(
            paths.clone(),
            false,
            start_offset,
            policy.clone(),
            budget,
            &state,
            move |_format, path, _timeout| {
                if path == primary_path || path == shadowed_path {
                    Ok(vec![descriptor("com.vendor.shared")])
                } else {
                    Ok(vec![descriptor("com.vendor.filler")])
                }
            },
            fake_successful_instance_scan,
        ))
        .expect("chunked scan should succeed")
    };

    let chunk1 = run_shadow_chunk(0);
    assert_eq!(chunk1.next_offset, Some(2));
    assert_eq!(chunk1.plugins.len(), 2);

    let chunk2 = run_shadow_chunk(2);
    assert!(chunk2.complete);
    assert_eq!(chunk2.next_offset, None);
    assert!(
        chunk2.plugins.is_empty(),
        "shadowed copy in chunk 2 must not be returned: {:?}",
        chunk2.plugins
    );

    let primary_str = primary.display().to_string();
    {
        let registry = state.plugin_registry.lock().expect("registry lock");
        let entry = registry
            .get("com.vendor.shared")
            .expect("shared descriptor id must stay registered");
        assert_eq!(entry.path, primary_str);
    }

    let relaunched = registry_after_relaunch(&root);
    let _ = std::fs::remove_dir_all(&root);
    let persisted = relaunched
        .get("com.vendor.shared")
        .expect("shared descriptor id must survive relaunch");
    assert_eq!(persisted.path, primary_str);
}
