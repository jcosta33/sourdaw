use std::sync::mpsc::channel;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;

use super::super::{reattach_dormant_plugins, PLUGINS_ATTACHED_EVENT};
use super::support::*;
use crate::block_on_test;
use crate::commands::crumbs::CrumbsState;
use crate::commands::plugins::{
    attach_command_headroom, lock_plugin_lifecycle, plugin_lifecycle_gate,
    serialize_against_exclusive_gate_holds,
};
use crate::host::dormant_attach_wake::{
    note_hold_released, raise_reattach_wake, take_due_reattach_wake, AttachHold, RuntimeClone,
};
use crate::state::locked_or_poisoned;

/// The unload-all writer holds the plugin-runtime gate across a batch's
/// attach, so the attach is refused; the writer letting the gate go is
/// what attaches the instance, and nothing before it. Mutation: drop the
/// `RuntimeGateRelease` the writer declares in `unload_all_plugin_runtimes`,
/// and no event ever arrives.
#[test]
fn a_dormant_instance_the_unload_all_writer_refused_attaches_once_the_writer_lets_go() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let (state, _rings) = state_with_engine();
    // Sorts first, so the writer reaches it first and waits on its lease
    // while holding the gate.
    let blocker_id = "a-gate-writer-blocker";
    let instance_id = "z-gate-writer-refused";
    park_dormant_plugin(&state, blocker_id);
    let blocker_lease = block_on_test(lock_plugin_lifecycle(blocker_id));
    let holders_before_the_writer = Arc::strong_count(&plugin_lifecycle_gate(blocker_id));

    let writer_state = Arc::clone(&state);
    let writer = std::thread::spawn(move || {
        block_on_test(crate::commands::plugins::unload_plugin(
            None,
            &crate::host::plugin_window::NoWindowHost,
            &writer_state,
        ))
    });
    // The writer is waiting on the blocker's lease, past its own read of
    // the instance ids, once it holds a reference to that lease's gate.
    let deadline = std::time::Instant::now() + EVENT_DEADLINE;
    while Arc::strong_count(&plugin_lifecycle_gate(blocker_id)) <= holders_before_the_writer {
        assert!(
            std::time::Instant::now() < deadline,
            "the writer reaches the blocker"
        );
        std::thread::yield_now();
    }
    park_dormant_plugin(&state, instance_id);
    take_due_reattach_wake();

    let result = apply_a_batch(&state);
    assert_refused_by_the_batch(&state, &result, instance_id);
    let (worker, events) = WorkerUnderTest::start(&state);
    assert!(
        events.recv_timeout(Duration::from_millis(100)).is_err(),
        "nothing attaches while the writer holds the gate"
    );

    drop(blocker_lease);
    let unloaded = writer
        .join()
        .expect("the writer ends cleanly")
        .expect("the unload-all resolves");
    assert_eq!(unloaded.unloaded_instance_ids, [blocker_id]);
    assert_reattached(&state, &events, instance_id);
    worker.stop();
}

/// The defect itself: Play pressed while an editor close holds the
/// instance's lease, and no edit after it. The release alone attaches it.
#[test]
fn a_dormant_instance_a_held_lease_refused_attaches_once_the_lease_is_released() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let (state, _rings) = state_with_engine();
    let instance_id = "reattach-after-lease";
    park_dormant_plugin(&state, instance_id);
    let lease = block_on_test(lock_plugin_lifecycle(instance_id));

    let result = apply_a_batch(&state);
    assert_refused_by_the_batch(&state, &result, instance_id);

    let (worker, events) = WorkerUnderTest::start(&state);
    drop(lease);
    assert_reattached(&state, &events, instance_id);
    worker.stop();
}

/// The same for a dormant control call still inside the instance: here the
/// editor drain's own snapshot, which holds a clone of every dormant
/// runtime while it visits them.
#[test]
fn a_dormant_instance_a_call_in_flight_refused_attaches_once_the_call_lets_go() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let (state, _rings) = state_with_engine();
    let instance_id = "reattach-after-dormant-call";
    park_dormant_plugin(&state, instance_id);
    let snapshot = crate::host::all_editor_runtimes(
        &state.engine_plugins,
        &state.plugins,
        "re-attach test",
        || {},
    );

    let result = apply_a_batch(&state);
    assert_refused_by_the_batch(&state, &result, instance_id);

    let (worker, events) = WorkerUnderTest::start(&state);
    drop(snapshot);
    assert_reattached(&state, &events, instance_id);
    worker.stop();
}

/// An editor drain's snapshot covers every dormant instance, so letting go
/// of one says nothing about an instance another call is still inside. Only
/// the refused instance's own release may wake the re-attach, or a pass
/// that refuses it again re-raises the drain, whose snapshot wakes the
/// next pass, for as long as the call lasts. Mutation: have the release
/// wake on any watched runtime left with only the map's reference, and the
/// snapshots below make a wake due.
#[test]
fn letting_go_of_another_dormant_instance_does_not_wake_the_refused_ones_reattach() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let (state, _rings) = state_with_engine();
    let held_id = "reattach-held-by-a-call";
    let free_id = "reattach-free-beside-a-call";
    park_dormant_plugin(&state, held_id);
    let call =
        RuntimeClone::dormant(&state.plugins.lock().expect("plugins lock")[held_id].plugin);
    take_due_reattach_wake();

    let result = apply_a_batch(&state);
    assert_refused_by_the_batch(&state, &result, held_id);
    // Parked after the batch, so it is dormant and free when the drains
    // below snapshot it beside the held one.
    park_dormant_plugin(&state, free_id);
    for _ in 0..4 {
        drop(crate::host::all_editor_runtimes(
            &state.engine_plugins,
            &state.plugins,
            "re-attach test",
            || {},
        ));
    }
    assert!(
        !take_due_reattach_wake(),
        "a release of the free instance woke a pass the held one would refuse"
    );

    let (worker, events) = WorkerUnderTest::start(&state);
    drop(call);
    let (event, payload) = events
        .recv_timeout(EVENT_DEADLINE)
        .expect("the call's release re-attaches the instance it held");
    assert_eq!(event, PLUGINS_ATTACHED_EVENT);
    // The pass visits instances in id order.
    assert_eq!(payload, json!({ "instance_ids": [free_id, held_id] }));
    worker.stop();
}

#[test]
fn a_reattach_owed_during_a_render_stall_attaches_once_the_stream_recovers() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let (state, _rings) = state_with_engine();
    let instance_id = "reattach-after-render-stall";
    park_dormant_plugin(&state, instance_id);
    let lease = block_on_test(lock_plugin_lifecycle(instance_id));

    let result = apply_a_batch(&state);
    assert_refused_by_the_batch(&state, &result, instance_id);
    take_due_reattach_wake();

    let (worker, events) = WorkerUnderTest::start(&state);
    locked_or_poisoned(&state.engine)
        .as_ref()
        .expect("the engine is running")
        .mark_render_stalled(Some(
            daw_engine::engine_events::StreamErrorKind::DeviceChanged,
        ));

    drop(lease);
    worker.wait_for_pass();
    assert!(events.try_recv().is_err(), "nothing attaches while stalled");
    assert!(
        locked_or_poisoned(&state.plugins).contains_key(instance_id),
        "the instance stays dormant while stalled"
    );
    assert!(locked_or_poisoned(&state.engine_plugins).is_empty());
    worker.assert_no_pass_within(Duration::from_millis(50));

    locked_or_poisoned(&state.engine)
        .as_ref()
        .expect("the engine is running")
        .mark_render_recovered();
    assert_reattached(&state, &events, instance_id);

    // Drain the pass that just attached before checking a later recovery
    // with nothing dormant does not wake the worker again.
    worker.wait_for_pass();
    locked_or_poisoned(&state.engine)
        .as_ref()
        .expect("the engine is running")
        .mark_render_stalled(None);
    locked_or_poisoned(&state.engine)
        .as_ref()
        .expect("the engine is running")
        .mark_render_recovered();
    worker.assert_no_pass_within(Duration::from_millis(50));
    worker.stop();
}

#[test]
fn retiring_a_stalled_engine_with_an_owed_reattach_attaches_nothing() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let (state, _rings) = state_with_engine();
    let instance_id = "reattach-retired-stalled-engine";
    park_dormant_plugin(&state, instance_id);
    let lease = block_on_test(lock_plugin_lifecycle(instance_id));

    let result = apply_a_batch(&state);
    assert_refused_by_the_batch(&state, &result, instance_id);
    take_due_reattach_wake();

    let (worker, events) = WorkerUnderTest::start(&state);
    locked_or_poisoned(&state.engine)
        .as_ref()
        .expect("the engine is running")
        .mark_render_stalled(Some(
            daw_engine::engine_events::StreamErrorKind::DeviceChanged,
        ));

    drop(lease);
    worker.wait_for_pass();

    let retired = block_on_test(crate::commands::engine_lifecycle::retire_native_engine(
        &state,
        &CrumbsState::default(),
        &crate::host::plugin_window::NoWindowHost,
    ));
    assert_eq!(
        retired.outcome,
        crate::commands::engine_lifecycle::RetireOutcome::Retired
    );
    assert!(locked_or_poisoned(&state.engine).is_none());
    assert!(locked_or_poisoned(&state.plugins).contains_key(instance_id));
    assert!(locked_or_poisoned(&state.engine_plugins).is_empty());
    assert!(events.try_recv().is_err());

    note_hold_released(AttachHold::RenderStall);
    worker.assert_no_pass_within(Duration::from_millis(50));

    raise_reattach_wake();
    worker.wait_for_pass();
    assert!(events.try_recv().is_err());
    assert!(locked_or_poisoned(&state.plugins).contains_key(instance_id));
    assert!(locked_or_poisoned(&state.engine_plugins).is_empty());
    worker.stop();
}

#[test]
fn a_ring_room_reattach_owed_across_a_render_stall_attaches_once_the_stream_recovers() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let instance_id = "reattach-ring-room-after-stall";
    let (state, (mut command_rx, _adoptions)) =
        state_with_free_slots(8, 8 - attach_command_headroom(1));
    park_dormant_plugin(&state, instance_id);
    interleave_until_the_ring_is_full(&state);
    take_due_reattach_wake();

    let (sender, initial_events) = channel();
    reattach_dormant_plugins(&state, &ChannelEventSink(Mutex::new(sender)));
    assert!(locked_or_poisoned(&state.plugins).contains_key(instance_id));
    assert!(initial_events.try_recv().is_err());

    locked_or_poisoned(&state.engine)
        .as_ref()
        .expect("the engine is running")
        .mark_render_stalled(None);
    let (worker, events) = WorkerUnderTest::start(&state);
    worker.wait_for_pass();
    worker.assert_no_pass_within(Duration::from_millis(50));

    while command_rx.pop().is_ok() {}
    locked_or_poisoned(&state.engine)
        .as_ref()
        .expect("the engine is running")
        .mark_render_recovered();
    assert_reattached(&state, &events, instance_id);
    worker.stop();
}
