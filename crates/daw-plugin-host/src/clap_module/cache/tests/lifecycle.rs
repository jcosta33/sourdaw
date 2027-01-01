//! Module cache sharing, reopen, failed-init and concurrency lifecycle tests.

use super::support::*;
use super::*;

#[test]
fn a_second_instance_of_one_bundle_shares_the_module_the_first_loaded() {
    let cache = SharedModuleCache::<FakeModule<()>, ()>::new();
    let loads = Arc::new(AtomicUsize::new(0));
    let unloads = Arc::new(AtomicUsize::new(0));
    let make_load = || {
        let loads = Arc::clone(&loads);
        let unloads = Arc::clone(&unloads);
        move || {
            loads.fetch_add(1, Ordering::SeqCst);
            Ok(FakePayload::with_drop(move || {
                unloads.fetch_add(1, Ordering::SeqCst);
            }))
        }
    };

    let first = open_fake(
        &cache,
        PathBuf::from("/plugins/Fx.clap"),
        unchanged,
        make_load(),
    )
    .expect("first open succeeds");
    let second = open_fake(
        &cache,
        PathBuf::from("/plugins/Fx.clap"),
        unchanged,
        make_load(),
    )
    .expect("second open shares");

    assert_eq!(loads.load(Ordering::SeqCst), 1);
    assert!(Arc::ptr_eq(&first, &second));

    drop(first);
    assert_eq!(
        unloads.load(Ordering::SeqCst),
        0,
        "dropping one sibling must not deinit/unload the shared module"
    );

    drop(second);
    assert_eq!(
        unloads.load(Ordering::SeqCst),
        1,
        "dropping the final sibling must deinit/unload the module once"
    );
}

#[test]
fn reopening_after_the_last_holder_drops_loads_a_fresh_module() {
    let cache = SharedModuleCache::<FakeModule<()>, ()>::new();
    let loads = Arc::new(AtomicUsize::new(0));
    let unloads = Arc::new(AtomicUsize::new(0));
    let make_load = || {
        let loads = Arc::clone(&loads);
        let unloads = Arc::clone(&unloads);
        move || {
            loads.fetch_add(1, Ordering::SeqCst);
            Ok(FakePayload::with_drop(move || {
                unloads.fetch_add(1, Ordering::SeqCst);
            }))
        }
    };

    let first = open_fake(
        &cache,
        PathBuf::from("/plugins/Fx.clap"),
        unchanged,
        make_load(),
    )
    .expect("first open succeeds");
    drop(first);
    assert_eq!(unloads.load(Ordering::SeqCst), 1);

    let second = open_fake(
        &cache,
        PathBuf::from("/plugins/Fx.clap"),
        unchanged,
        make_load(),
    )
    .expect("reload after drop succeeds");
    assert_eq!(loads.load(Ordering::SeqCst), 2);
    assert_eq!(Arc::strong_count(&second), 1);
    drop(second);
    assert_eq!(unloads.load(Ordering::SeqCst), 2);
}

#[test]
fn two_different_bundles_are_two_distinct_modules() {
    let cache = SharedModuleCache::<FakeModule<()>, ()>::new();
    let make_load = || Ok(FakePayload::empty());

    let reverb = open_fake(
        &cache,
        PathBuf::from("/plugins/Reverb.clap"),
        unchanged,
        make_load,
    )
    .expect("reverb loads");
    let delay = open_fake(
        &cache,
        PathBuf::from("/plugins/Delay.clap"),
        unchanged,
        make_load,
    )
    .expect("delay loads");

    assert!(!Arc::ptr_eq(&reverb, &delay));
}

#[test]
fn a_failed_init_does_not_poison_the_cache_and_never_calls_deinit() {
    let cache = SharedModuleCache::<FakeModule<()>, ()>::new();
    let deinits = Arc::new(AtomicUsize::new(0));

    let refused = open_fake(
        &cache,
        PathBuf::from("/plugins/Broken.clap"),
        unchanged,
        || {
            Err(ClapModuleError::InitRefused {
                bundle: PathBuf::from("/plugins/Broken.clap"),
            })
        },
    );
    assert!(matches!(refused, Err(ClapModuleError::InitRefused { .. })));
    assert_eq!(deinits.load(Ordering::SeqCst), 0);
    assert!(
        cache.lock().entries.is_empty(),
        "failed init must leave no reservation or dead entry behind"
    );

    let deinits_for_drop = Arc::clone(&deinits);
    let recovered = open_fake(
        &cache,
        PathBuf::from("/plugins/Broken.clap"),
        unchanged,
        || {
            Ok(FakePayload::with_drop(move || {
                deinits_for_drop.fetch_add(1, Ordering::SeqCst);
            }))
        },
    )
    .expect("subsequent open after init refusal must succeed");
    drop(recovered);
    assert_eq!(deinits.load(Ordering::SeqCst), 1);
}

/// A concurrent `open` arriving while the last holder is mid-`deinit` must
/// wait until `deinit` and `Library` unload finish before running `init`.
#[test]
fn concurrent_open_waits_for_in_flight_deinit_before_calling_init() {
    let cache = SharedModuleCache::<FakeModule<()>, ()>::new();
    let events = Arc::new(Mutex::new(Vec::<&'static str>::new()));

    let (deinit_entered_tx, deinit_entered_rx) = mpsc::channel();
    let (allow_deinit_finish_tx, allow_deinit_finish_rx) = mpsc::channel();

    let events_first = Arc::clone(&events);
    let first = open_fake(
        &cache,
        PathBuf::from("/plugins/Race.clap"),
        unchanged,
        || {
            events_first.lock().unwrap().push("init:1");
            let events_drop = Arc::clone(&events_first);
            Ok(FakePayload::with_drop(move || {
                events_drop.lock().unwrap().push("deinit_start:1");
                deinit_entered_tx.send(()).unwrap();
                allow_deinit_finish_rx.recv().unwrap();
                events_drop.lock().unwrap().push("deinit_end:1");
            }))
        },
    )
    .expect("first open loads");

    let dropper = thread::spawn(move || drop(first));
    deinit_entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("first module should enter deinit");

    let cache_reopen = Arc::clone(&cache);
    let events_second = Arc::clone(&events);
    let (reopen_started_tx, reopen_started_rx) = mpsc::channel();
    let (reopen_done_tx, reopen_done_rx) = mpsc::channel();
    let opener = thread::spawn(move || {
        reopen_started_tx.send(()).unwrap();
        let events_load = Arc::clone(&events_second);
        let reopened = open_fake(
            &cache_reopen,
            PathBuf::from("/plugins/Race.clap"),
            unchanged,
            || {
                events_load.lock().unwrap().push("init:2");
                let events_drop = Arc::clone(&events_load);
                Ok(FakePayload::with_drop(move || {
                    events_drop.lock().unwrap().push("deinit:2");
                }))
            },
        )
        .expect("reopen succeeds after first deinit finishes");
        reopen_done_tx.send(()).unwrap();
        drop(reopened);
    });

    reopen_started_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("opener thread should start");
    // Verify opener is blocked waiting on `Deinitializing` and has NOT
    // entered `init:2` yet.
    assert!(
        reopen_done_rx
            .recv_timeout(Duration::from_millis(50))
            .is_err(),
        "open must block while the previous module is still deinitializing"
    );
    assert_eq!(
        *events.lock().unwrap(),
        ["init:1", "deinit_start:1"],
        "init:2 must never run before deinit_end:1"
    );

    allow_deinit_finish_tx.send(()).unwrap();
    dropper.join().expect("dropper finishes cleanly");
    opener.join().expect("opener finishes cleanly");

    assert_eq!(
        *events.lock().unwrap(),
        [
            "init:1",
            "deinit_start:1",
            "deinit_end:1",
            "init:2",
            "deinit:2"
        ]
    );
}

/// Two threads opening the same bundle concurrently serialize on
/// `Initializing`: only one runs `init`, and both receive the same `Arc`.
#[test]
fn concurrent_opens_of_the_same_bundle_run_init_once_and_share_the_module() {
    let cache = SharedModuleCache::<FakeModule<()>, ()>::new();
    let loads = Arc::new(AtomicUsize::new(0));
    let (init_entered_tx, init_entered_rx) = mpsc::channel();
    let (allow_init_finish_tx, allow_init_finish_rx) = mpsc::channel();

    let cache_a = Arc::clone(&cache);
    let loads_a = Arc::clone(&loads);
    let thread_a = thread::spawn(move || {
        open_fake(
            &cache_a,
            PathBuf::from("/plugins/Sync.clap"),
            unchanged,
            || {
                loads_a.fetch_add(1, Ordering::SeqCst);
                init_entered_tx.send(()).unwrap();
                allow_init_finish_rx.recv().unwrap();
                Ok(FakePayload::empty())
            },
        )
        .expect("thread A loads")
    });

    init_entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("thread A should enter init");

    let cache_b = Arc::clone(&cache);
    let loads_b = Arc::clone(&loads);
    let (b_done_tx, b_done_rx) = mpsc::channel();
    let thread_b = thread::spawn(move || {
        let module = open_fake(
            &cache_b,
            PathBuf::from("/plugins/Sync.clap"),
            unchanged,
            || {
                loads_b.fetch_add(1, Ordering::SeqCst);
                Ok(FakePayload::empty())
            },
        )
        .expect("thread B shares module from thread A");
        b_done_tx.send(()).unwrap();
        module
    });

    assert!(
        b_done_rx.recv_timeout(Duration::from_millis(50)).is_err(),
        "thread B must wait while thread A is initializing the same key"
    );
    allow_init_finish_tx.send(()).unwrap();

    let mod_a = thread_a.join().expect("thread A finishes");
    let mod_b = thread_b.join().expect("thread B finishes");

    assert_eq!(loads.load(Ordering::SeqCst), 1);
    assert!(Arc::ptr_eq(&mod_a, &mod_b));
}

/// If the initializing thread fails, a concurrent waiter wakes up and runs
/// its own load cleanly instead of hanging or observing a poisoned entry.
#[test]
fn waiter_on_failed_concurrent_init_wakes_and_loads_cleanly() {
    let cache = SharedModuleCache::<FakeModule<()>, ()>::new();
    let (init_entered_tx, init_entered_rx) = mpsc::channel();
    let (allow_fail_tx, allow_fail_rx) = mpsc::channel();

    let cache_a = Arc::clone(&cache);
    let thread_a = thread::spawn(move || {
        open_fake(
            &cache_a,
            PathBuf::from("/plugins/Flaky.clap"),
            unchanged,
            || {
                init_entered_tx.send(()).unwrap();
                allow_fail_rx.recv().unwrap();
                Err(ClapModuleError::InitRefused {
                    bundle: PathBuf::from("/plugins/Flaky.clap"),
                })
            },
        )
    });

    init_entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("thread A enters init");

    let cache_b = Arc::clone(&cache);
    let (b_started_tx, b_started_rx) = mpsc::channel();
    let (b_done_tx, b_done_rx) = mpsc::channel();
    let thread_b = thread::spawn(move || {
        b_started_tx.send(()).unwrap();
        let result = open_fake(
            &cache_b,
            PathBuf::from("/plugins/Flaky.clap"),
            unchanged,
            || Ok(FakePayload::empty()),
        );
        b_done_tx.send(()).unwrap();
        result
    });

    b_started_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("thread B starts");
    assert!(
        b_done_rx.recv_timeout(Duration::from_millis(50)).is_err(),
        "thread B must wait while thread A is initializing the same key"
    );

    allow_fail_tx.send(()).unwrap();
    assert!(matches!(
        thread_a.join().expect("thread A joins"),
        Err(ClapModuleError::InitRefused { .. })
    ));
    let mod_b = thread_b
        .join()
        .expect("thread B joins")
        .expect("thread B succeeds after thread A fails");
    drop(mod_b);
    assert!(cache.lock().entries.is_empty());
}

/// Stress concurrent open/drop cycles across multiple threads on one key:
/// active module count must stay strictly in {0, 1}, `init` and `deinit`
/// must never overlap, and total inits must equal total deinits at rest.
#[test]
fn concurrent_open_and_drop_stress_never_double_inits_or_prematurely_deinits() {
    let cache = SharedModuleCache::<FakeModule<()>, ()>::new();
    let active_modules = Arc::new(AtomicIsize::new(0));
    let in_transition = Arc::new(AtomicUsize::new(0));
    let total_inits = Arc::new(AtomicUsize::new(0));
    let total_deinits = Arc::new(AtomicUsize::new(0));

    let mut handles = Vec::new();
    for _ in 0..6 {
        let cache = Arc::clone(&cache);
        let active_modules = Arc::clone(&active_modules);
        let in_transition = Arc::clone(&in_transition);
        let total_inits = Arc::clone(&total_inits);
        let total_deinits = Arc::clone(&total_deinits);
        handles.push(thread::spawn(move || {
            for _ in 0..80 {
                let active_for_load = Arc::clone(&active_modules);
                let transition_for_load = Arc::clone(&in_transition);
                let inits_for_load = Arc::clone(&total_inits);
                let deinits_for_drop = Arc::clone(&total_deinits);

                let module = open_fake(
                    &cache,
                    PathBuf::from("/plugins/Stress.clap"),
                    unchanged,
                    || {
                        assert_eq!(
                            transition_for_load.fetch_add(1, Ordering::SeqCst),
                            0,
                            "init overlapped with another init or deinit"
                        );
                        let prior = active_for_load.fetch_add(1, Ordering::SeqCst);
                        assert_eq!(prior, 0, "double init while module was already active");
                        inits_for_load.fetch_add(1, Ordering::SeqCst);
                        transition_for_load.fetch_sub(1, Ordering::SeqCst);

                        let active_for_drop = Arc::clone(&active_for_load);
                        let transition_for_drop = Arc::clone(&transition_for_load);
                        Ok(FakePayload::with_drop(move || {
                            assert_eq!(
                                transition_for_drop.fetch_add(1, Ordering::SeqCst),
                                0,
                                "deinit overlapped with another init or deinit"
                            );
                            let prior = active_for_drop.fetch_sub(1, Ordering::SeqCst);
                            assert_eq!(prior, 1, "deinit ran without matching active init");
                            deinits_for_drop.fetch_add(1, Ordering::SeqCst);
                            transition_for_drop.fetch_sub(1, Ordering::SeqCst);
                        }))
                    },
                )
                .expect("stress open succeeds");

                // Hold the module briefly while sibling threads churn.
                assert_eq!(
                    active_modules.load(Ordering::SeqCst),
                    1,
                    "module must remain initialized while this holder is alive"
                );
                thread::yield_now();
                drop(module);
            }
        }));
    }

    for handle in handles {
        handle.join().expect("stress worker must not panic");
    }

    assert_eq!(active_modules.load(Ordering::SeqCst), 0);
    assert_eq!(
        total_inits.load(Ordering::SeqCst),
        total_deinits.load(Ordering::SeqCst)
    );
    assert!(total_inits.load(Ordering::SeqCst) > 0);
    assert!(cache.lock().entries.is_empty());
}

/// Dropping the original holder while a second caller is inside the
/// fingerprint-mismatch check must not deadlock when the second caller
/// drops the upgraded `Arc`.
#[test]
fn dropping_the_last_sibling_during_fingerprint_mismatch_does_not_deadlock() {
    let cache = SharedModuleCache::<FakeModule<u32>, u32>::new();
    let unloads = Arc::new(AtomicUsize::new(0));
    let unloads_drop = Arc::clone(&unloads);

    let old = open_fake(
        &cache,
        PathBuf::from("/plugins/DeadlockProbe.clap"),
        || Ok(1),
        || {
            Ok(FakePayload::with_drop(move || {
                unloads_drop.fetch_add(1, Ordering::SeqCst);
            }))
        },
    )
    .expect("old build loads");

    let mut old_slot = Some(old);
    let refusal = open_fake(
        &cache,
        PathBuf::from("/plugins/DeadlockProbe.clap"),
        || {
            // Drop the original holder right after `open` upgraded the Arc
            // and released the cache mutex — making `open`'s local `live`
            // the final Arc!
            drop(old_slot.take());
            Ok(2)
        },
        || Ok(FakePayload::empty()),
    );

    assert!(matches!(
        refusal,
        Err(ClapModuleError::SharedBuildOutdated { .. })
    ));
    assert_eq!(unloads.load(Ordering::SeqCst), 1);
    assert!(cache.lock().entries.is_empty());
}
