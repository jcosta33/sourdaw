use super::super::*;
use super::support::*;
use crate::host::plugin_window::testing::DedicatedUiWindowHost;
use crate::state::AppState;
use daw_plugin_host::AudioPlugin;
use std::sync::Arc;

/// A presence check made before the lookup leaves a gap: an attach that
/// starts moving the instance in it makes the lookup miss, and a close that
/// took the check's "present" for an answer skipped the plugin's `close_gui`.
/// The wait belongs at the lookup's miss itself.
#[test]
fn an_attach_that_starts_as_the_close_looks_the_instance_up_is_waited_out() {
    let state = AppState::default();
    let gui_threads =
        insert_engine_owned_fixture_watching_gui_threads(&state, "attach-at-lookup", true);
    let windows = DedicatedUiWindowHost::start();
    crate::block_on_test(open_plugin_gui(
        "attach-at-lookup".to_string(),
        &windows,
        &state,
    ))
    .expect("the fixture editor should open");

    let (at_lookup, reached_lookup) = std::sync::mpsc::channel::<()>();
    let (moved, attach_moved) = std::sync::mpsc::channel::<()>();
    interleave_with_owner_lookup("attach-at-lookup", move || {
        at_lookup.send(()).expect("the test is listening");
        attach_moved.recv().expect("the test starts the attach");
    });
    let gate = super::super::super::plugins::plugin_lifecycle_gate("attach-at-lookup");

    let closed = std::thread::scope(|scope| {
        let closing = scope.spawn(|| {
            crate::block_on_test(close_plugin_gui(
                "attach-at-lookup".to_string(),
                &windows,
                &state,
            ))
        });
        reached_lookup
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("the close must reach its lookup");

        // The attach begins: the lease is taken and the instance leaves
        // the store, after anything the close checked before its lookup.
        let attach_lease =
            super::super::super::plugins::try_lock_plugin_lifecycle("attach-at-lookup")
                .expect("nothing else holds the instance");
        let in_transit = state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .remove("attach-at-lookup")
            .expect("the fixture is engine-owned");
        // The map, the attach's lease and its guard, and `gate` above.
        let idle_holders = Arc::strong_count(&gate);
        moved.send(()).expect("the close is parked at its lookup");

        // A close parked on the lease holds two more clones of its gate; one
        // that never waits finishes instead, and the assertion below says so.
        while Arc::strong_count(&gate) < idle_holders + 2 && !closing.is_finished() {
            std::thread::yield_now();
        }
        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .insert("attach-at-lookup".to_string(), in_transit);
        drop(attach_lease);
        closing.join().expect("the close thread should not panic")
    });

    closed.expect("the close should succeed once the move is done");
    assert_eq!(
        recorded_threads(&gui_threads),
        [windows.thread_id, windows.thread_id],
        "the plugin's editor must be closed, not skipped because the lookup missed"
    );
}

/// An OS-close report claims the record and waits out an attach; in the gap
/// a reopen publishes a newer editor — possible because the plugin had
/// already ended the editor the report was for. The report's late
/// `close_gui` would close the editor now on screen.
#[test]
fn an_os_close_that_waited_out_an_attach_spares_the_editor_a_reopen_opened_meanwhile() {
    let state = AppState::default();
    let gui_threads =
        insert_engine_owned_fixture_watching_gui_threads(&state, "reopen-in-gap", true);
    let runtime = engine_fixture_runtime(&state, "reopen-in-gap");
    let windows = DedicatedUiWindowHost::start();
    crate::block_on_test(open_plugin_gui(
        "reopen-in-gap".to_string(),
        &windows,
        &state,
    ))
    .expect("the fixture editor should open");
    let closed_label = state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .get("reopen-in-gap")
        .cloned()
        .expect("the open must have recorded a window");
    // The plugin ends its own editor; the report for its window follows.
    runtime
        .with_control_on_ui_thread(EDITOR_CONTROL_TIMEOUT, &windows, |plugin| {
            plugin.close_gui()
        })
        .expect("the fixture ends its editor");
    windows.os_closed(&closed_label);

    let attach_lease = super::super::super::plugins::try_lock_plugin_lifecycle("reopen-in-gap")
        .expect("nothing else holds the instance");
    let in_transit = state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .remove("reopen-in-gap")
        .expect("the fixture is engine-owned");
    let gate = super::super::super::plugins::plugin_lifecycle_gate("reopen-in-gap");
    let idle_holders = Arc::strong_count(&gate);
    let events = RecordingEventSink::default();

    std::thread::scope(|scope| {
        let reporting = scope.spawn(|| {
            crate::block_on_test(reset_plugin_gui_state_after_os_close(
                "reopen-in-gap",
                &closed_label,
                &windows,
                &state,
                &events,
            ))
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while Arc::strong_count(&gate) < idle_holders + 2 {
            assert!(
                std::time::Instant::now() < deadline,
                "the report never reached the lifecycle lease"
            );
            std::thread::yield_now();
        }

        // The attach finishes its move, and a reopen runs before the
        // report's wait wakes.
        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .insert("reopen-in-gap".to_string(), in_transit);
        crate::block_on_test(open_plugin_gui(
            "reopen-in-gap".to_string(),
            &windows,
            &state,
        ))
        .expect("the reopen opens the plugin's editor again");
        drop(attach_lease);
        reporting.join().expect("the report should not panic");
    });

    assert_eq!(
        recorded_threads(&gui_threads).len(),
        3,
        "open, the plugin's own end, and the reopen — and no close of the reopened editor"
    );
    assert_ne!(
        state
            .plugin_windows
            .lock()
            .expect("plugin_windows lock")
            .get("reopen-in-gap")
            .map(String::as_str),
        None,
        "the reopened editor keeps its record"
    );
}

/// An attach moves an instance between the two stores under its lifecycle
/// lease, and in between it is in neither. A close that ran there would find
/// no plugin, destroy the window and leave the plugin's editor open, so it
/// could never be reopened. The close waits for the move and then reaches
/// the plugin.
#[test]
fn a_close_made_while_an_attach_moves_the_instance_still_closes_the_plugins_editor() {
    let state = AppState::default();
    let gui_threads =
        insert_engine_owned_fixture_watching_gui_threads(&state, "in-transit-command", true);
    let windows = DedicatedUiWindowHost::start();
    crate::block_on_test(open_plugin_gui(
        "in-transit-command".to_string(),
        &windows,
        &state,
    ))
    .expect("the fixture editor should open");

    closing_during_an_attach_move(&state, "in-transit-command", || {
        crate::block_on_test(close_plugin_gui(
            "in-transit-command".to_string(),
            &windows,
            &state,
        ))
    })
    .expect("the close should succeed once the move is done");

    assert_eq!(
        recorded_threads(&gui_threads),
        [windows.thread_id, windows.thread_id],
        "the plugin's editor must be closed, not only its window destroyed"
    );
}

/// The title-bar close takes the same path as a command through an attach:
/// the report claims the window record, finds the instance in neither store
/// and, without the wait, skips the plugin's `close_gui` while still
/// telling the frontend the editor closed.
#[test]
fn an_os_close_made_while_an_attach_moves_the_instance_still_closes_the_plugins_editor() {
    let state = AppState::default();
    let gui_threads =
        insert_engine_owned_fixture_watching_gui_threads(&state, "in-transit-os-close", true);
    let windows = DedicatedUiWindowHost::start();
    crate::block_on_test(open_plugin_gui(
        "in-transit-os-close".to_string(),
        &windows,
        &state,
    ))
    .expect("the fixture editor should open");
    let label = state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .get("in-transit-os-close")
        .cloned()
        .expect("the open must have recorded a window");
    let events = RecordingEventSink::default();

    closing_during_an_attach_move(&state, "in-transit-os-close", || {
        crate::block_on_test(reset_plugin_gui_state_after_os_close(
            "in-transit-os-close",
            &label,
            &windows,
            &state,
            &events,
        ))
    });

    assert_eq!(
        recorded_threads(&gui_threads),
        [windows.thread_id, windows.thread_id],
        "the plugin's editor must be closed on the shell's thread, not only its window gone"
    );
    let emitted: Vec<String> = events
        .events()
        .into_iter()
        .map(|(event, _)| event)
        .collect();
    assert_eq!(
        emitted,
        [PLUGIN_GUI_CLOSED_EVENT.to_string()],
        "the frontend is told the editor closed exactly once"
    );
}
