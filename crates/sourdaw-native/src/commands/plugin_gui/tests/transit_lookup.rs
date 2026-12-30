use super::super::*;
use super::support::*;
use crate::host::plugin_window::testing::DedicatedUiWindowHost;
use crate::state::AppState;
use crate::state::PluginInstanceData;
use daw_plugin_host::ClapWrapper;
use std::future::Future;
use std::sync::Arc;

/// A reopen retires the stale editor behind a window the shell no longer
/// has, and that retirement can meet an attach's move like any other close.
#[test]
fn a_reopen_retiring_an_editor_while_an_attach_moves_the_instance_closes_it() {
    let state = AppState::default();
    let gui_threads =
        insert_engine_owned_fixture_watching_gui_threads(&state, "in-transit-reopen", true);
    let windows = DedicatedUiWindowHost::start();
    crate::block_on_test(open_plugin_gui(
        "in-transit-reopen".to_string(),
        &windows,
        &state,
    ))
    .expect("the fixture editor should open");
    let stale_label = state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .get("in-transit-reopen")
        .cloned()
        .expect("the open must have recorded a window");
    windows.os_closed(&stale_label);

    closing_during_an_attach_move(&state, "in-transit-reopen", || {
        crate::block_on_test(retire_stale_editor_for_reopen(
            "in-transit-reopen",
            &stale_label,
            &windows,
            &state,
        ))
    })
    .expect("the retirement should succeed once the move is done");

    assert_eq!(
        recorded_threads(&gui_threads),
        [windows.thread_id, windows.thread_id],
        "the stale editor must be closed inside the plugin before the reopen opens"
    );
}

/// A lease another holder keeps while the instance is in a store says
/// nothing about a move: the close finds the plugin at once and never waits
/// for it, so a slow load or unload cannot stall an editor's close past the
/// shell's detach deadline.
#[test]
fn a_close_of_a_present_instance_does_not_wait_for_a_lease_another_holder_keeps() {
    let state = AppState::default();
    let gui_threads =
        insert_engine_owned_fixture_watching_gui_threads(&state, "lease-held-present", true);
    let windows = DedicatedUiWindowHost::start();
    crate::block_on_test(open_plugin_gui(
        "lease-held-present".to_string(),
        &windows,
        &state,
    ))
    .expect("the fixture editor should open");
    let other_holder =
        super::super::super::plugins::try_lock_plugin_lifecycle("lease-held-present")
            .expect("nothing else holds the instance");

    crate::block_on_test(close_plugin_gui(
        "lease-held-present".to_string(),
        &windows,
        &state,
    ))
    .expect("the close should succeed");

    assert_eq!(
        recorded_threads(&gui_threads),
        [windows.thread_id, windows.thread_id],
        "the close must reach the plugin"
    );
    assert!(
        super::super::super::plugins::try_lock_plugin_lifecycle("lease-held-present").is_none(),
        "the other holder must have kept the lease throughout"
    );
    drop(other_holder);
}

/// The wait itself, polled once so that no clock decides the outcome: an
/// instance in a store is not waited for even though another holder keeps
/// its lease.
#[test]
fn the_transit_wait_is_ready_at_once_for_an_instance_in_a_store() {
    let state = AppState::default();
    let _gui_threads =
        insert_engine_owned_fixture_watching_gui_threads(&state, "poll-present", true);
    let _other_holder = super::super::super::plugins::try_lock_plugin_lifecycle("poll-present")
        .expect("nothing else holds the instance");

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("test runtime should build");
    let _entered = runtime.enter();
    let mut wait = std::pin::pin!(owning_runtime_after_attach_transit("poll-present", &state));
    let mut context = std::task::Context::from_waker(std::task::Waker::noop());

    assert!(
        wait.as_mut().poll(&mut context).is_ready(),
        "an instance in a store must not be waited for"
    );
}

/// The command-owned branch of the same poll: a dormant instance in its own
/// store is found at once, whoever holds its lease, and is the runtime the
/// close goes on to reach.
#[test]
fn the_transit_wait_is_ready_at_once_for_a_command_owned_instance_in_its_store() {
    let state = AppState::default();
    let dormant = PluginInstanceData::dormant_fixture(
        ClapWrapper::new_engine_owned_command_fixture("Dormant Fixture", vec![], true).into(),
    );
    let expected = Arc::clone(&dormant.plugin);
    state
        .plugins
        .lock()
        .expect("plugins lock")
        .insert("poll-command-owned".to_string(), dormant);
    let _other_holder =
        super::super::super::plugins::try_lock_plugin_lifecycle("poll-command-owned")
            .expect("nothing else holds the instance");

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("test runtime should build");
    let _entered = runtime.enter();
    let mut wait = std::pin::pin!(owning_runtime_after_attach_transit(
        "poll-command-owned",
        &state
    ));
    let mut context = std::task::Context::from_waker(std::task::Waker::noop());

    let std::task::Poll::Ready(found) = wait.as_mut().poll(&mut context) else {
        panic!("a command-owned instance in its store must not be waited for");
    };
    let found = found
        .expect("the stores are readable")
        .expect("the instance is found");
    assert!(
        Arc::ptr_eq(&found, &expected),
        "the lookup must answer the command-owned store's runtime"
    );
}

/// The other half of the same poll: an instance in neither store, with its
/// lease held, is waited for.
#[test]
fn the_transit_wait_is_pending_for_an_instance_in_neither_store_while_its_lease_is_held() {
    let state = AppState::default();
    let _gui_threads =
        insert_engine_owned_fixture_watching_gui_threads(&state, "poll-absent", true);
    let _other_holder = super::super::super::plugins::try_lock_plugin_lifecycle("poll-absent")
        .expect("nothing else holds the instance");
    let _unloading = state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .remove("poll-absent")
        .expect("the fixture is engine-owned");

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("test runtime should build");
    let _entered = runtime.enter();
    let mut wait = std::pin::pin!(owning_runtime_after_attach_transit("poll-absent", &state));
    let mut context = std::task::Context::from_waker(std::task::Waker::noop());

    assert!(
        wait.as_mut().poll(&mut context).is_pending(),
        "an instance in neither store must be waited for while its lease is held"
    );
}

/// An instance in neither store while another holder keeps its lease past
/// the bound is being loaded or unloaded, not attached. The close gives up
/// the wait and answers, so the shell's detach does not run out its deadline,
/// and it has no plugin to close.
#[test]
fn a_close_of_an_absent_instance_stops_waiting_for_a_lease_held_past_the_bound() {
    let state = AppState::default();
    let gui_threads =
        insert_engine_owned_fixture_watching_gui_threads(&state, "lease-held-absent", true);
    let windows = DedicatedUiWindowHost::start();
    crate::block_on_test(open_plugin_gui(
        "lease-held-absent".to_string(),
        &windows,
        &state,
    ))
    .expect("the fixture editor should open");
    let other_holder = super::super::super::plugins::try_lock_plugin_lifecycle("lease-held-absent")
        .expect("nothing else holds the instance");
    let unloading = state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .remove("lease-held-absent")
        .expect("the fixture is engine-owned");

    let waited = std::thread::scope(|scope| {
        let started = std::time::Instant::now();
        let close = scope.spawn(|| {
            crate::block_on_test(close_plugin_gui(
                "lease-held-absent".to_string(),
                &windows,
                &state,
            ))
        });
        // No upper time limit: a close that never gives up the lease hangs
        // here rather than passing or failing on a clock.
        while !close.is_finished() {
            std::thread::yield_now();
        }
        let waited = started.elapsed();
        // Released only after the close answered, so it answered with the
        // lease still held.
        drop(other_holder);
        close
            .join()
            .expect("the close thread should not panic")
            .expect("the close should succeed");
        waited
    });

    assert!(
        waited >= ATTACH_TRANSIT_WAIT,
        "the close must wait out the bound for a move before giving up: {waited:?}"
    );
    // Read before the instance is dropped, which closes its editor too.
    assert_eq!(
        recorded_threads(&gui_threads),
        [windows.thread_id],
        "an instance in neither store has no plugin to close"
    );
    drop(unloading);
}
