//! Registry lock, atomic write, concurrent persist and adoption ordering..

use super::support::*;
use super::*;

/// Every persist over one file takes the sidecar lock from its read to its
/// rename, so a persist that starts while another writer holds the lock
/// writes nothing until the holder lets go, and then writes.
///
/// Mutation this catches: dropping `lock_registry_file` from `persist`,
/// which writes while the lock is held.
#[test]
fn a_persist_waits_for_the_registry_lock_and_writes_once_it_is_released() {
    let test_root = TestRegistryRoot::create("registry-persist-lock");
    let first_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    let second_path = test_root.write_plugin_file("Delay.clap", b"clap-bytes-2");
    let location = test_root.root.join(REGISTRY_FILE_NAME);
    test_root.store().persist(&one_row(&first_path, "xxxx0001"));
    let before = fs::read(&location).expect("the registry was written");

    let held = lock_registry_file(&location).expect("the test takes the registry lock");
    let session = std::sync::Arc::new(test_root.store());
    let (finished, persisted) = std::sync::mpsc::channel();
    let writer = {
        let session = std::sync::Arc::clone(&session);
        let rows = one_row(&second_path, "yyyy0002");
        std::thread::spawn(move || {
            session.persist(&rows);
            let _ = finished.send(());
        })
    };
    // The rows are recorded before the lock is taken and stay unwritten
    // for as long as the lock is held.
    let deadline = Instant::now() + Duration::from_secs(10);
    while !session.has_unwritten_decision("yyyy0002") {
        assert!(
            Instant::now() < deadline,
            "the persist never recorded its rows"
        );
        std::thread::yield_now();
    }
    assert!(
        persisted.recv_timeout(Duration::from_millis(300)).is_err(),
        "a persist must not finish while another writer holds the lock"
    );
    assert_eq!(
        fs::read(&location).expect("the registry is still there"),
        before,
        "nothing is written while the lock is held"
    );

    drop(held);
    persisted
        .recv_timeout(Duration::from_secs(10))
        .expect("the persist finishes once the lock is released");
    writer.join().expect("the writer thread finishes");

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(next_launch.last_known_entry("xxxx0001").is_some());
    assert!(next_launch.last_known_entry("yyyy0002").is_some());
}

/// A registry file that is there and cannot be read says nothing about
/// the other process's rows, so a persist writes nothing over it and keeps
/// its own decisions for the next persist, which merges them over the
/// file's rows once it reads again.
///
/// Mutation this catches: treating an unreadable file as an absent or
/// malformed one, which renames this process's view alone over it.
#[cfg(unix)]
#[test]
fn a_persist_over_an_unreadable_registry_writes_nothing_and_keeps_its_rows_pending() {
    use std::os::unix::fs::PermissionsExt;

    let test_root = TestRegistryRoot::create("registry-persist-unreadable");
    let first_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    let second_path = test_root.write_plugin_file("Delay.clap", b"clap-bytes-2");
    let location = test_root.root.join(REGISTRY_FILE_NAME);
    let session = test_root.store();
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    // Written by the other process after this one hydrated, so this
    // process's own view has no row for it.
    test_root.store().persist(&one_row(&first_path, "xxxx0001"));
    let before = fs::read(&location).expect("the registry was written");

    fs::set_permissions(&location, fs::Permissions::from_mode(0o000))
        .expect("the registry is made unreadable");
    assert!(
        File::open(&location).is_err(),
        "the registry must be unreadable for this test to observe anything"
    );
    session.persist(&one_row(&second_path, "yyyy0002"));
    fs::set_permissions(&location, fs::Permissions::from_mode(0o644))
        .expect("the registry is made readable again");

    assert_eq!(
        fs::read(&location).expect("the registry is still there"),
        before,
        "nothing is written over a registry that could not be read"
    );
    assert!(session.has_unwritten_decision("yyyy0002"));

    session.persist(&[]);

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(
        next_launch.last_known_entry("xxxx0001").is_some(),
        "the other process's row survives"
    );
    assert!(
        next_launch.last_known_entry("yyyy0002").is_some(),
        "the decision kept pending is written by the next persist"
    );
}

#[cfg(unix)]
#[test]
fn a_failed_persist_with_pending_removals_does_not_drop_rows_written_later_by_another_process() {
    use std::os::unix::fs::PermissionsExt;

    let test_root = TestRegistryRoot::create("registry-failed-persist-keeps-later-sibling");
    let gone_path = test_root.write_plugin_file("Gone.clap", b"clap-bytes");
    let other_process = test_root.store();
    other_process.persist(&one_row(&gone_path, "aaaa1111"));

    let session = test_root.store();
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    fs::remove_file(&gone_path).expect("gone plugin should be removed");
    session.apply_completed_scan_removals(removing_every_row_under(&test_root));

    let location = test_root.root.join(REGISTRY_FILE_NAME);
    let before_failed_persist =
        fs::read(&location).expect("registry should exist before failed persist");
    fs::set_permissions(&test_root.root, fs::Permissions::from_mode(0o555))
        .expect("the registry directory should become read-only");
    session.persist(&[]);
    fs::set_permissions(&test_root.root, fs::Permissions::from_mode(0o755))
        .expect("the registry directory should become writable again");
    assert_eq!(
        fs::read(&location).expect("registry should still exist"),
        before_failed_persist,
        "the fixture's persist must have failed so pending removals remain unwritten"
    );

    let late_path = test_root.write_plugin_file("Late.clap", b"clap-bytes-late");
    other_process.persist(&one_row(&late_path, "bbbb2222"));

    session.persist(&[]);

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(
        next_launch.last_known_entry("aaaa1111").is_none(),
        "pre-scan gone row must still be removed"
    );
    assert!(
        next_launch.last_known_entry("bbbb2222").is_some(),
        "row written by another process after scan completion must survive failed persist retry"
    );
}

#[cfg(unix)]
#[test]
fn a_failed_persist_does_not_drop_a_key_reinstalled_later_by_another_process() {
    use std::os::unix::fs::PermissionsExt;

    let test_root = TestRegistryRoot::create("registry-failed-persist-reinstalled-key");
    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"v1");
    let other_process = test_root.store();
    other_process.persist(&one_row(&plugin_path, "aaaa1111"));

    let session = test_root.store();
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    session.apply_completed_scan_removals(removing_every_row_under(&test_root));

    let location = test_root.root.join(REGISTRY_FILE_NAME);
    let before_failed_persist =
        fs::read(&location).expect("registry should exist before failed persist");
    fs::set_permissions(&test_root.root, fs::Permissions::from_mode(0o555))
        .expect("the registry directory should become read-only");
    session.persist(&[]);
    fs::set_permissions(&test_root.root, fs::Permissions::from_mode(0o755))
        .expect("the registry directory should become writable again");
    assert_eq!(
        fs::read(&location).expect("registry should still exist"),
        before_failed_persist,
        "the fixture's persist must have failed so pending removals remain unwritten"
    );

    test_root.write_plugin_file("Reverb.clap", b"v2-reinstalled");
    other_process.persist(&one_row(&plugin_path, "aaaa1111"));

    session.persist(&[]);

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    let entry = next_launch
        .last_known_entry("aaaa1111")
        .expect("reinstalled row written after scan completion must survive");
    assert_eq!(entry.file_size_bytes, b"v2-reinstalled".len() as u64);
}

#[test]
fn a_row_written_by_another_process_between_apply_removals_and_persist_survives() {
    let test_root = TestRegistryRoot::create("registry-concurrent-write-after-removals");
    let gone_path = test_root.write_plugin_file("Gone.clap", b"clap-bytes");
    let other_process = test_root.store();
    other_process.persist(&one_row(&gone_path, "aaaa1111"));

    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&session_registry, &test_root.scan_policy());
    fs::remove_file(&gone_path).expect("gone plugin should be removed");
    session.apply_completed_scan_removals(removing_every_row_under(&test_root));

    let late_path = test_root.write_plugin_file("Late.clap", b"clap-bytes-late");
    other_process.persist(&one_row(&late_path, "bbbb2222"));

    session.adopt_entry_written_elsewhere(&session_registry, &test_root.scan_policy(), "bbbb2222");
    assert!(
        session.last_known_entry("bbbb2222").is_some(),
        "row written after scan completion should be adoptable"
    );

    session.persist(&[]);

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(next_launch.last_known_entry("aaaa1111").is_none());
    assert!(
        next_launch.last_known_entry("bbbb2222").is_some(),
        "row written between apply_completed_scan_removals and persist must survive"
    );
}

#[test]
fn adopt_entry_written_elsewhere_does_not_reinstate_pre_removal_row_after_concurrent_persist() {
    let test_root = TestRegistryRoot::create("registry-adopt-toctou-removal");
    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&session_registry, &test_root.scan_policy());

    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));

    session.adopt_entry_written_elsewhere_after_disk_read(
        &session_registry,
        &test_root.scan_policy(),
        "aaaa1111",
        || {
            session.apply_completed_scan_removals(removing_every_row_under(&test_root));
            session.persist(&[]);
        },
    );

    assert!(
        session.last_known_entry("aaaa1111").is_none(),
        "stale pre-removal row must not be reinstated into stored.entries"
    );
    assert!(
        session_registry
            .lock()
            .expect("registry lock")
            .get("aaaa1111")
            .is_none(),
        "stale pre-removal row must not be reinstated into plugin_registry"
    );
}

#[test]
fn adopt_entry_written_elsewhere_does_not_overwrite_newer_row_after_concurrent_persist() {
    let test_root = TestRegistryRoot::create("registry-adopt-toctou-overwrite");
    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&session_registry, &test_root.scan_policy());

    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"v1");
    test_root
        .store()
        .persist(&one_row(&plugin_path, "aaaa1111"));

    session.adopt_entry_written_elsewhere_after_disk_read(
        &session_registry,
        &test_root.scan_policy(),
        "aaaa1111",
        || {
            test_root.write_plugin_file("Reverb.clap", b"v2-longer");
            session.persist(&one_row(&plugin_path, "aaaa1111"));
        },
    );

    let entry = session
        .last_known_entry("aaaa1111")
        .expect("the newer persisted row must remain");
    assert_eq!(entry.file_size_bytes, b"v2-longer".len() as u64);
}

#[test]
fn adopt_entry_written_elsewhere_retries_on_snapshot_epoch_change_and_adopts_fresh_row() {
    let test_root = TestRegistryRoot::create("registry-adopt-toctou-retry-fresh");
    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&session_registry, &test_root.scan_policy());

    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"v1");
    let other_process = test_root.store();
    other_process.persist(&one_row(&plugin_path, "aaaa1111"));

    session.adopt_entry_written_elsewhere_after_disk_read(
        &session_registry,
        &test_root.scan_policy(),
        "aaaa1111",
        || {
            session.apply_completed_scan_removals(removing_every_row_under(&test_root));
            session.persist(&[]);
            test_root.write_plugin_file("Reverb.clap", b"v2-reinstalled");
            other_process.persist(&one_row(&plugin_path, "aaaa1111"));
        },
    );

    let entry = session.last_known_entry("aaaa1111").expect(
        "retry after snapshot_epoch mismatch must adopt the fresh row written after persist",
    );
    assert_eq!(entry.file_size_bytes, b"v2-reinstalled".len() as u64);
    assert!(
        session_registry
            .lock()
            .expect("registry lock")
            .contains_key("aaaa1111"),
        "fresh row adopted after snapshot_epoch retry must join plugin_registry"
    );
}

#[test]
fn adopt_entry_written_elsewhere_does_not_let_stale_adoption_overwrite_newer_quarantined_adoption()
{
    let test_root = TestRegistryRoot::create("registry-adopt-stale-over-quarantined");
    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&session_registry, &test_root.scan_policy());

    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    let other_process = test_root.store();
    other_process.persist(&one_row(&plugin_path, "aaaa1111"));

    session.adopt_entry_written_elsewhere_after_disk_read(
        &session_registry,
        &test_root.scan_policy(),
        "aaaa1111",
        || {
            other_process.quarantine_failure(
                &plugin_path,
                "Plugin scan helper timed out".to_string(),
                1,
            );
            other_process.persist(&one_row(&plugin_path, "aaaa1111"));
            session.adopt_entry_written_elsewhere(
                &session_registry,
                &test_root.scan_policy(),
                "aaaa1111",
            );
        },
    );

    assert!(
        session_registry
            .lock()
            .expect("registry lock")
            .get("aaaa1111")
            .is_none(),
        "stale unquarantined adoption must not insert a quarantined plugin into plugin_registry"
    );
    assert_eq!(
        session
            .last_known_entry("aaaa1111")
            .expect("last-known entry should remain")
            .written_generation,
        2,
        "stale gen-1 adoption must not overwrite newer gen-2 adoption in stored.entries"
    );
}

#[test]
fn adopt_entry_written_elsewhere_does_not_reinstate_unquarantined_row_after_quarantine_only_adoption(
) {
    let test_root = TestRegistryRoot::create("registry-adopt-stale-after-quarantine-only");
    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&session_registry, &test_root.scan_policy());

    let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
    let other_process = test_root.store();
    other_process.persist(&one_row(&plugin_path, "aaaa1111"));

    session.adopt_entry_written_elsewhere_after_disk_read(
        &session_registry,
        &test_root.scan_policy(),
        "aaaa1111",
        || {
            other_process.quarantine_failure(
                &plugin_path,
                "Plugin scan helper timed out".to_string(),
                1,
            );
            other_process.persist(&[]);
            session.adopt_entry_written_elsewhere(
                &session_registry,
                &test_root.scan_policy(),
                "aaaa1111",
            );
        },
    );

    assert!(
            session_registry
                .lock()
                .expect("registry lock")
                .get("aaaa1111")
                .is_none(),
            "stale unquarantined adoption must not insert a quarantined plugin into plugin_registry after quarantine-only adoption"
        );
}

#[test]
fn adopt_entry_written_elsewhere_replaces_stale_in_memory_row_when_file_has_newer_valid_row() {
    let test_root = TestRegistryRoot::create("registry-adopt-replaces-stale-row");
    let old_path = test_root.write_plugin_file("OldReverb.clap", b"clap-bytes");
    let other_process = test_root.store();
    other_process.persist(&one_row(&old_path, "aaaa1111"));

    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&session_registry, &test_root.scan_policy());
    assert_eq!(
        session_registry
            .lock()
            .expect("registry lock")
            .get("aaaa1111")
            .expect("hydrated row should be in session_registry")
            .path,
        old_path.display().to_string()
    );

    let new_path = test_root.root.join("plugins").join("NewReverb.clap");
    fs::rename(&old_path, &new_path).expect("bundle should move within scan root");
    other_process.persist(&one_row(&new_path, "aaaa1111"));

    session.adopt_entry_written_elsewhere(&session_registry, &test_root.scan_policy(), "aaaa1111");

    let expected_path = new_path.display().to_string();
    assert_eq!(
        session_registry
            .lock()
            .expect("registry lock")
            .get("aaaa1111")
            .expect("adopted row should remain in session_registry")
            .path,
        expected_path,
        "adoption must replace the stale in-memory path P with the newer valid path Q"
    );
    assert_eq!(
        session
            .last_known_entry("aaaa1111")
            .expect("last-known entry should be updated")
            .plugin
            .path,
        expected_path
    );
}

#[test]
fn adopt_entry_written_elsewhere_does_not_overwrite_in_memory_row_at_equal_generation() {
    let test_root = TestRegistryRoot::create("registry-adopt-equal-gen-no-overwrite");
    let old_path = test_root.write_plugin_file("OldReverb.clap", b"clap-bytes");
    test_root.store().persist(&one_row(&old_path, "aaaa1111"));

    let session = test_root.store();
    let session_registry = Mutex::new(HashMap::new());
    session.hydrate_into(&session_registry, &test_root.scan_policy());

    let fresh_path = test_root.write_plugin_file("FreshRescan.clap", b"clap-bytes-fresh");
    let fresh_entry =
        PluginRegistryEntry::from_scanned(&scanned_plugin(&fresh_path, "aaaa1111"), None);
    session_registry
        .lock()
        .expect("registry lock")
        .insert("aaaa1111".to_string(), fresh_entry);

    session.adopt_entry_written_elsewhere(&session_registry, &test_root.scan_policy(), "aaaa1111");

    assert_eq!(
        session_registry
            .lock()
            .expect("registry lock")
            .get("aaaa1111")
            .expect("fresh in-memory row should remain")
            .path,
        fresh_path.display().to_string(),
        "equal-generation disk read must not clobber a freshly published in-memory row"
    );
}

#[test]
fn adopt_entry_written_elsewhere_allows_six_concurrent_disjoint_adoptions_at_same_generation() {
    use std::sync::Arc;

    struct WaveGateState {
        remaining: usize,
        wave: usize,
        arrived: usize,
    }

    struct WaveGate {
        state: Mutex<WaveGateState>,
        cvar: Condvar,
    }

    impl WaveGate {
        fn new(participants: usize) -> Self {
            Self {
                state: Mutex::new(WaveGateState {
                    remaining: participants,
                    wave: 0,
                    arrived: 0,
                }),
                cvar: Condvar::new(),
            }
        }

        fn wait_for_wave(&self) {
            let mut state = self.state.lock().expect("wave gate lock");
            let my_wave = state.wave;
            state.arrived += 1;
            if state.arrived >= state.remaining {
                state.wave += 1;
                state.arrived = 0;
                self.cvar.notify_all();
            } else {
                while state.wave == my_wave {
                    state = self.cvar.wait(state).expect("wave gate lock");
                }
            }
        }

        fn leave(&self) {
            let mut state = self.state.lock().expect("wave gate lock");
            state.remaining = state.remaining.saturating_sub(1);
            if state.remaining > 0 && state.arrived >= state.remaining {
                state.wave += 1;
                state.arrived = 0;
                self.cvar.notify_all();
            }
        }
    }

    struct LeaveWaveOnDrop<'a>(&'a WaveGate);

    impl Drop for LeaveWaveOnDrop<'_> {
        fn drop(&mut self) {
            self.0.leave();
        }
    }

    let test_root = TestRegistryRoot::create("registry-adopt-six-concurrent-disjoint");
    let session = Arc::new(test_root.store());
    let session_registry = Arc::new(Mutex::new(HashMap::new()));
    let scan_policy = Arc::new(test_root.scan_policy());
    session.hydrate_into(&session_registry, &scan_policy);

    let keys = [
        "aaaa0001", "aaaa0002", "aaaa0003", "aaaa0004", "aaaa0005", "aaaa0006",
    ];
    let mut plugins = Vec::with_capacity(keys.len());
    for (index, key) in keys.iter().enumerate() {
        let path = test_root.write_plugin_file(
            &format!("p{}.clap", index + 1),
            format!("clap-bytes-{index}").as_bytes(),
        );
        plugins.push((*key, scanned_plugin(&path, key)));
    }
    test_root.store().persist(&rows_for(plugins));

    let gate = Arc::new(WaveGate::new(keys.len()));
    let handles: Vec<_> = keys
        .iter()
        .map(|&key| {
            let session = Arc::clone(&session);
            let session_registry = Arc::clone(&session_registry);
            let scan_policy = Arc::clone(&scan_policy);
            let gate = Arc::clone(&gate);
            std::thread::spawn(move || {
                let _leave = LeaveWaveOnDrop(&gate);
                session.adopt_entry_written_elsewhere_on_every_disk_read(
                    &session_registry,
                    &scan_policy,
                    key,
                    || gate.wait_for_wave(),
                );
            })
        })
        .collect();

    for handle in handles {
        handle.join().expect("adoption thread should not panic");
    }

    let registry = session_registry.lock().expect("registry lock");
    for key in keys {
        assert!(
            session.last_known_entry(key).is_some(),
            "concurrent disjoint adoption must succeed for {key}"
        );
        assert!(
            registry.contains_key(key),
            "concurrent disjoint adoption must populate plugin_registry for {key}"
        );
    }
}

#[test]
fn apply_completed_scan_removals_falls_back_to_last_known_generation_when_file_corrupt_or_missing()
{
    let test_root = TestRegistryRoot::create("registry-removals-fallback-generation");
    let gone1_path = test_root.write_plugin_file("Gone1.clap", b"clap-bytes-1");
    let gone2_path = test_root.write_plugin_file("Gone2.clap", b"clap-bytes-2");
    let other_process = test_root.store();
    other_process.persist(&one_row(&gone1_path, "aaaa1111"));
    other_process.persist(&one_row(&gone2_path, "bbbb2222"));

    let session = test_root.store();
    session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    let location = test_root.root.join(REGISTRY_FILE_NAME);
    let saved_bytes = fs::read(&location).expect("registry file should exist");

    fs::write(&location, b"{corrupt").expect("corrupt registry should write");
    session.apply_completed_scan_removals(removing_every_row_under(&test_root));

    fs::write(&location, &saved_bytes).expect("saved registry bytes should restore");
    session.persist(&[]);

    let next_launch = test_root.store();
    next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
    assert!(
        next_launch.last_known_entry("aaaa1111").is_none(),
        "gen-1 row must be removed when cutoff_generation falls back to last_known_generation"
    );
    assert!(
        next_launch.last_known_entry("bbbb2222").is_none(),
        "gen-2 row must be removed when cutoff_generation falls back to last_known_generation"
    );
}
