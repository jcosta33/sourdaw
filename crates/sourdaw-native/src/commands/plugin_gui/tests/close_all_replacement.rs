use super::super::*;
use super::super::errors::PluginGuiError;
use super::support::*;
use crate::host::dormant_attach_wake::AttachHold;
use crate::host::plugin_window::testing::DedicatedUiWindowHost;
use crate::host::plugin_window::NoWindowHost;
use crate::host::plugin_window::PluginWindowHost;
use crate::state::AppState;
use daw_plugin_host::AudioPlugin;
use std::sync::Arc;

#[test]
fn close_all_spares_a_replacement_window_opened_while_waiting_for_another_instance_in_transit() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "reopened-during-wait", true);
    insert_engine_owned_fixture(&state, "in-transit-blocker", true);
    let windows = DedicatedUiWindowHost::start();
    crate::block_on_test(open_plugin_gui(
        "reopened-during-wait".to_string(),
        &windows,
        &state,
    ))
    .expect("reopened-during-wait should open");
    crate::block_on_test(open_plugin_gui(
        "in-transit-blocker".to_string(),
        &windows,
        &state,
    ))
    .expect("in-transit-blocker should open");
    let (label1, blocker_label) = {
        let records = state.plugin_windows.lock().expect("plugin_windows lock");
        (
            records
                .get("reopened-during-wait")
                .cloned()
                .expect("label1 recorded"),
            records
                .get("in-transit-blocker")
                .cloned()
                .expect("blocker_label recorded"),
        )
    };

    let attach_lease =
        super::super::super::plugins::try_lock_plugin_lifecycle("in-transit-blocker")
            .expect("nothing else holds the lifecycle lease");
    let in_transit = state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .remove("in-transit-blocker")
        .expect("blocker fixture should be engine-owned");
    let gate = super::super::super::plugins::plugin_lifecycle_gate("in-transit-blocker");
    let idle_holders = Arc::strong_count(&gate);

    let (label2, report) = std::thread::scope(|scope| {
        let closing = scope.spawn(|| crate::block_on_test(close_all_plugin_guis(&windows, &state)));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while Arc::strong_count(&gate) < idle_holders + 2 {
            assert!(
                !closing.is_finished(),
                "close_all_plugin_guis finished without waiting on the blocker's lease"
            );
            assert!(
                std::time::Instant::now() < deadline,
                "close_all_plugin_guis never reached the blocker's lifecycle lease"
            );
            std::thread::yield_now();
        }

        windows.os_closed(&label1);
        crate::block_on_test(open_plugin_gui(
            "reopened-during-wait".to_string(),
            &windows,
            &state,
        ))
        .expect("reopening while close-all waits on another instance should succeed");
        let label2 = state
            .plugin_windows
            .lock()
            .expect("plugin_windows lock")
            .get("reopened-during-wait")
            .cloned()
            .expect("label2 recorded");
        assert_ne!(label2, label1);

        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .insert("in-transit-blocker".to_string(), in_transit);
        drop(attach_lease);
        let report = closing
            .join()
            .expect("close-all thread should not panic")
            .expect("close_all_plugin_guis should succeed");
        (label2, report)
    });

    assert!(report.errors.is_empty(), "{:?}", report.errors);
    {
        let records = state.plugin_windows.lock().expect("plugin_windows lock");
        assert_eq!(
            records.get("reopened-during-wait").map(String::as_str),
            Some(label2.as_str()),
            "replacement window record must be preserved"
        );
        assert!(records.get("in-transit-blocker").is_none());
    }
    assert!(windows.window_exists(&label2));
    assert!(!windows.window_exists(&blocker_label));
}

#[test]
fn close_all_spares_an_unreached_instance_whose_window_was_replaced_during_transit() {
    let state = AppState::default();
    let gui_threads =
        insert_engine_owned_fixture_watching_gui_threads(&state, "replaced-in-transit", true);
    let runtime = engine_fixture_runtime(&state, "replaced-in-transit");
    let windows = DedicatedUiWindowHost::start();
    crate::block_on_test(open_plugin_gui(
        "replaced-in-transit".to_string(),
        &windows,
        &state,
    ))
    .expect("initial editor should open");
    let label1 = state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .get("replaced-in-transit")
        .cloned()
        .expect("label1 recorded");

    let attach_lease =
        super::super::super::plugins::try_lock_plugin_lifecycle("replaced-in-transit")
            .expect("nothing else holds the lifecycle lease");
    let in_transit = state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .remove("replaced-in-transit")
        .expect("fixture should be engine-owned");
    let gate = super::super::super::plugins::plugin_lifecycle_gate("replaced-in-transit");
    let idle_holders = Arc::strong_count(&gate);

    let (label2, report) = std::thread::scope(|scope| {
        let closing = scope.spawn(|| crate::block_on_test(close_all_plugin_guis(&windows, &state)));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while Arc::strong_count(&gate) < idle_holders + 2 {
            assert!(
                !closing.is_finished(),
                "close_all_plugin_guis finished inside the transit move instead of waiting"
            );
            assert!(
                std::time::Instant::now() < deadline,
                "close_all_plugin_guis never reached the lifecycle lease"
            );
            std::thread::yield_now();
        }

        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .insert("replaced-in-transit".to_string(), in_transit);
        runtime
            .with_control_on_ui_thread(EDITOR_CONTROL_TIMEOUT, &windows, |plugin| {
                plugin.close_gui()
            })
            .expect("ending the first editor should succeed");
        windows.os_closed(&label1);
        state
            .plugin_windows
            .lock()
            .expect("plugin_windows lock")
            .remove("replaced-in-transit");

        crate::block_on_test(open_plugin_gui(
            "replaced-in-transit".to_string(),
            &windows,
            &state,
        ))
        .expect("replacement editor should open during transit wait");
        let label2 = state
            .plugin_windows
            .lock()
            .expect("plugin_windows lock")
            .get("replaced-in-transit")
            .cloned()
            .expect("label2 recorded");
        assert_ne!(label2, label1);

        drop(attach_lease);
        let report = closing
            .join()
            .expect("close-all thread should not panic")
            .expect("close_all_plugin_guis should succeed");
        (label2, report)
    });

    assert!(report.closed_instance_ids.is_empty());
    assert!(report.errors.is_empty(), "{:?}", report.errors);
    assert_eq!(
        recorded_threads(&gui_threads).len(),
        3,
        "open, first close, and reopen — no close of the replacement editor"
    );
    assert_eq!(
        state
            .plugin_windows
            .lock()
            .expect("plugin_windows lock")
            .get("replaced-in-transit")
            .map(String::as_str),
        Some(label2.as_str())
    );
    assert!(windows.window_exists(&label2));
}

#[test]
fn close_all_on_ui_thread_reports_no_store_busy_error_when_only_engine_editors_exist() {
    let state = Arc::new(AppState::default());
    insert_engine_owned_fixture(&state, "engine-only", true);
    state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .insert(
            "engine-only".to_string(),
            "plugin-engine-only:1".to_string(),
        );
    let host = Arc::new(DestroyTrackingUiHost::default());

    let held = state.plugins.lock().expect("plugins lock");
    let (answer, answered) = std::sync::mpsc::channel();
    let worker = {
        let state = Arc::clone(&state);
        let host = Arc::clone(&host);
        std::thread::spawn(move || {
            let _ = answer.send(close_every_plugin_gui(Some(host.as_ref()), &state));
        })
    };
    let report = answered
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("close_every_plugin_gui must not block on plugins lock")
        .expect("close_every_plugin_gui should succeed");
    drop(held);
    worker
        .join()
        .expect("the close-every worker should not panic");

    assert_eq!(report.closed_instance_ids, ["engine-only"]);
    assert!(report.errors.is_empty(), "{:?}", report.errors);
    assert_eq!(host.destroyed_labels(), ["plugin-engine-only:1"]);
    assert!(state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .is_empty());
}

#[test]
fn resolve_unreached_without_waiting_pays_an_owed_lifecycle_lease_reattach_wake() {
    let _gate_serial = crate::commands::plugins::serialize_against_exclusive_gate_holds();
    let _ = crate::host::dormant_attach_wake::take_due_reattach_wake();
    let before = crate::host::dormant_attach_wake::release_counts();
    crate::host::dormant_attach_wake::owe_reattach([AttachHold::LifecycleLease], before);
    assert!(!crate::host::dormant_attach_wake::take_due_reattach_wake());

    let state = AppState::default();
    let outcome =
        resolve_unreached_without_waiting("waking-lease-check", &state, &NoWindowHost, false)
            .expect("lookup should succeed");
    assert!(matches!(outcome, UnreachedOutcome::Absent));
    assert!(
        crate::host::dormant_attach_wake::take_due_reattach_wake(),
        "dropping WakingLifecycleLease must wake an owed lifecycle-lease re-attach"
    );
}

#[test]
fn resolve_unreached_without_waiting_distinguishes_found_absent_and_held_lease() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "landed-free", true);
    insert_engine_owned_fixture(&state, "landed-settling", true);

    let landed_free =
        resolve_unreached_without_waiting("landed-free", &state, &NoWindowHost, false)
            .expect("lookup should succeed");
    assert!(matches!(landed_free, UnreachedOutcome::Found(_)));

    let settling_lease = super::super::super::plugins::try_lock_plugin_lifecycle("landed-settling")
        .expect("nothing else holds the lifecycle lease");
    let landed_settling =
        resolve_unreached_without_waiting("landed-settling", &state, &NoWindowHost, false)
            .expect("lookup should succeed while lease is held");
    assert!(matches!(landed_settling, UnreachedOutcome::Found(_)));
    drop(settling_lease);

    let absent = resolve_unreached_without_waiting("truly-gone", &state, &NoWindowHost, false)
        .expect("lookup should succeed");
    assert!(matches!(absent, UnreachedOutcome::Absent));

    let held_lease = super::super::super::plugins::try_lock_plugin_lifecycle("in-flight-absent")
        .expect("nothing else holds the lifecycle lease");
    let held = resolve_unreached_without_waiting("in-flight-absent", &state, &NoWindowHost, false)
        .expect("lookup should succeed while lease is held");
    assert!(matches!(
        held,
        UnreachedOutcome::Unreachable(PluginGuiError::LifecycleHeld)
    ));
    drop(held_lease);

    let held_plugins = state.plugins.lock().expect("plugins lock");
    let busy_free_lease =
        resolve_unreached_without_waiting("missing-while-busy", &state, &NoWindowHost, false)
            .expect("lookup should succeed without blocking");
    match busy_free_lease {
        UnreachedOutcome::Unreachable(error @ PluginGuiError::CommandStoreBusy) => {
            assert_eq!(
                error.to_string(),
                "Command-owned plugin store is busy; editor was not closed"
            );
        }
        _ => panic!("expected Unreachable(CommandStoreBusy) with free lease"),
    }

    let busy_lease = super::super::super::plugins::try_lock_plugin_lifecycle("missing-while-busy")
        .expect("nothing else holds the lifecycle lease");
    let busy_held_lease =
        resolve_unreached_without_waiting("missing-while-busy", &state, &NoWindowHost, false)
            .expect("lookup should succeed without blocking");
    assert!(matches!(
        busy_held_lease,
        UnreachedOutcome::Unreachable(PluginGuiError::LifecycleHeld)
    ));
    drop(busy_lease);
    drop(held_plugins);
}
