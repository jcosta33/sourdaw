use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::channel;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;

use super::super::{reattach_dormant_plugins, PLUGINS_ATTACHED_EVENT};
use super::support::*;
use crate::commands::plugins::{attach_command_headroom, serialize_against_exclusive_gate_holds};
use crate::host::dormant_attach_wake::{raise_reattach_wake, take_due_reattach_wake};
use crate::state::{locked_or_poisoned, AppState};
use daw_engine::scheduler::GraphCommand;

/// Every attach pushes two commands, so a pass over a ring with one free
/// slot per instance must still make room for all of them. Mutation:
/// reserve the instance count instead of `attach_command_headroom` of it,
/// and the second instance is refused as "queue full".
#[test]
fn a_pass_over_a_nearly_full_ring_attaches_every_dormant_instance() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = Arc::new(AppState::default());
    let (mut engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();
    for id in 0..6 {
        engine.remove_plugin(id).expect("the ring has room for six");
    }
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    park_dormant_plugin(&state, "headroom-a");
    park_dormant_plugin(&state, "headroom-b");
    let (sender, events) = channel();

    reattach_dormant_plugins(&state, &ChannelEventSink(Mutex::new(sender)));

    let (event, payload) = events
        .try_recv()
        .expect("the pass reports what it attached");
    assert_eq!(event, PLUGINS_ATTACHED_EVENT);
    assert_eq!(
        payload,
        json!({ "instance_ids": ["headroom-a", "headroom-b"] })
    );
    assert!(
        state.plugins.lock().expect("plugins lock").is_empty(),
        "no instance was left dormant by a ring with no room for it"
    );
}

/// #7655, the worker's pass: a latency push the watcher makes between the
/// reservation and the attach spends a reserved slot. Every instance still
/// attaches, and every attach's own latency still reaches the ring.
#[test]
fn a_latency_push_between_the_workers_reservation_and_attach_still_attaches_every_instance() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let ids = ["gap-worker-a", "gap-worker-b"];
    let (state, (command_rx, _adoptions)) =
        state_with_free_slots(8, 8 - attach_command_headroom(ids.len()));
    for instance_id in ids {
        park_dormant_plugin(&state, instance_id);
    }
    interleave_latency_pushes(&state, 1);
    take_due_reattach_wake();

    let (worker, events) = WorkerUnderTest::start(&state);
    raise_reattach_wake();
    let attached = attached_by_events(&events, Vec::new(), &ids);
    worker.stop();

    assert_eq!(attached, ids);
    assert!(locked_or_poisoned(&state.plugins).is_empty());
    assert_every_attach_published(&state, &drain_following_swaps(command_rx), &ids);
}

/// #7655, the graph batch's pass: the same interleaving between the room
/// the batch reserved behind itself and the attach after it.
#[test]
fn a_latency_push_between_the_batchs_reservation_and_attach_still_attaches_every_instance() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let ids = ["gap-batch-a", "gap-batch-b"];
    // A one-slot ring makes the batch provision a ring of exactly itself
    // plus the attach's room, so exactly that room is free behind it.
    let (state, (command_rx, _adoptions)) = state_with_free_slots(1, 0);
    for instance_id in ids {
        park_dormant_plugin(&state, instance_id);
    }
    interleave_latency_pushes(&state, 1);
    take_due_reattach_wake();

    let result = apply_a_batch(&state);
    let (worker, events) = WorkerUnderTest::start(&state);
    let by_batch = result["attachedPlugins"]
        .as_array()
        .expect("an applied batch reports its attach")
        .iter()
        .map(|plugin| {
            plugin["instanceId"]
                .as_str()
                .expect("an instance id")
                .to_string()
        })
        .collect();
    let attached = attached_by_events(&events, by_batch, &ids);
    worker.stop();

    assert_eq!(attached, ids);
    assert!(locked_or_poisoned(&state.plugins).is_empty());
    assert_every_attach_published(&state, &drain_following_swaps(command_rx), &ids);
}

/// Room spent between the reservation and the attach: the attach pushes
/// nothing into a ring that cannot take all of it, leaves both instances
/// dormant, and owes a re-attach rather than waiting for an unrelated batch.
#[test]
fn room_spent_before_the_attach_pushes_nothing_and_owes_a_reattach() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let ids = ["spent-a", "spent-b"];
    let (state, (command_rx, _adoptions)) =
        state_with_free_slots(8, 8 - attach_command_headroom(ids.len()));
    for instance_id in ids {
        park_dormant_plugin(&state, instance_id);
    }
    interleave_latency_pushes(&state, 1);
    take_due_reattach_wake();
    let (sender, events) = channel();

    reattach_dormant_plugins(&state, &ChannelEventSink(Mutex::new(sender)));

    assert!(events.try_recv().is_err(), "nothing was attached");
    assert_eq!(locked_or_poisoned(&state.plugins).len(), ids.len());
    assert!(no_attach_reached_the_ring(&drain_following_swaps(
        command_rx
    )));
    assert!(take_due_reattach_wake(), "a re-attach is owed");
}

/// An attach facing a ring with no room at all — the `QueueFull` its push
/// would meet — parks the instances and owes a re-attach.
#[test]
fn an_attach_onto_a_full_ring_parks_its_instances_and_owes_a_reattach() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let ids = ["full-a", "full-b"];
    let (state, _rings) = state_with_free_slots(8, 8 - attach_command_headroom(ids.len()));
    for instance_id in ids {
        park_dormant_plugin(&state, instance_id);
    }
    interleave_until_the_ring_is_full(&state);
    take_due_reattach_wake();
    let (sender, _events) = channel();

    reattach_dormant_plugins(&state, &ChannelEventSink(Mutex::new(sender)));

    assert_eq!(locked_or_poisoned(&state.plugins).len(), ids.len());
    assert!(locked_or_poisoned(&state.engine_plugins).is_empty());
    assert!(take_due_reattach_wake(), "a re-attach is owed");
}

/// How long the provision may wait for a callback that does not drain:
/// the wall-clock `SWAP_PUSH_WAIT` in `daw_engine`.
const PROVISION_BOUND: Duration = Duration::from_secs(1);

/// A stream whose callback does not drain: the reservation gives up with
/// `ChannelSwapStalled` within its bound, owes a re-attach, and another
/// engine-lock user waits no longer than that bound (plus scheduling
/// slack) — the attach adds no wait of its own behind it.
#[test]
fn a_stalled_stream_refuses_the_reservation_within_its_bound_and_owes_a_reattach() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let (state, _rings) = state_with_free_slots(2, 2);
    park_dormant_plugin(&state, "stalled-stream");
    take_due_reattach_wake();

    let attach_state = Arc::clone(&state);
    let attach = std::thread::spawn(move || {
        crate::commands::plugins::attach_dormant_plugins(&attach_state, 1)
            .map(|attached| attached.len())
            .map_err(|error| error.to_string())
    });
    std::thread::sleep(Duration::from_millis(50));
    let waited_from = std::time::Instant::now();
    drop(locked_or_poisoned(&state.engine));
    let other_user_waited = waited_from.elapsed();
    let attached = attach.join().expect("the attach ends cleanly");

    assert_eq!(
        attached,
        Err(daw_engine::CommandError::ChannelSwapStalled.to_string())
    );
    assert!(
        other_user_waited < PROVISION_BOUND + Duration::from_millis(1_500),
        "another engine-lock user waited {other_user_waited:?}"
    );
    assert!(locked_or_poisoned(&state.plugins).contains_key("stalled-stream"));
    assert!(take_due_reattach_wake(), "a re-attach is owed");
}

/// A reclaimer that is gone is an engine that is going: nothing is owed,
/// and the refusal is the pass's one report.
#[test]
fn a_gone_reclaimer_owes_nothing_and_is_reported_once() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let (state, (_command_rx, adoptions)) = state_with_free_slots(1, 1);
    drop(adoptions);
    park_dormant_plugin(&state, "reclaimer-gone");
    take_due_reattach_wake();

    let attached = crate::commands::plugins::attach_dormant_plugins(&state, 1)
        .map(|attached| attached.len())
        .map_err(|error| error.to_string());

    assert_eq!(
        attached,
        Err(daw_engine::CommandError::ReclaimerGone.to_string())
    );
    assert!(locked_or_poisoned(&state.plugins).contains_key("reclaimer-gone"));
    assert!(!take_due_reattach_wake(), "nothing is owed");
}

/// More dormant instances than one chunk: every one attaches, and no
/// reservation grows the ring past the capacity it started with. A drainer
/// stands in for the callback, adopting each ring a swap hands over.
#[test]
fn more_dormant_instances_than_one_chunk_attach_without_growing_the_ring() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    const CAPACITY: usize = 64;
    let count = crate::commands::plugins::DORMANT_ATTACH_CHUNK + 1;
    let (state, (command_rx, _adoptions)) = state_with_free_slots(CAPACITY, 0);
    let ids: Vec<String> = (0..count)
        .map(|index| format!("chunked-{index:03}"))
        .collect();
    for instance_id in &ids {
        park_dormant_plugin(&state, instance_id);
    }
    let stop = Arc::new(AtomicBool::new(false));
    let drainer_stop = Arc::clone(&stop);
    let drainer = std::thread::spawn(move || {
        let mut ring = command_rx;
        let mut capacities = vec![ring.buffer().capacity()];
        while !drainer_stop.load(Ordering::SeqCst) {
            match ring.pop() {
                Ok(GraphCommand::SwapCommandChannel { commands, .. }) => {
                    ring = commands;
                    capacities.push(ring.buffer().capacity());
                }
                Ok(_) => {}
                Err(_) => std::thread::yield_now(),
            }
        }
        capacities
    });
    let (sender, events) = channel();

    reattach_dormant_plugins(&state, &ChannelEventSink(Mutex::new(sender)));
    stop.store(true, Ordering::SeqCst);
    let capacities = drainer.join().expect("the drainer ends cleanly");

    let mut attached = Vec::new();
    while let Ok((_, payload)) = events.try_recv() {
        attached.extend(
            payload["instance_ids"]
                .as_array()
                .expect("the event names instances")
                .iter()
                .map(|id| id.as_str().expect("an instance id").to_string()),
        );
    }
    assert_eq!(attached, ids);
    assert!(locked_or_poisoned(&state.plugins).is_empty());
    assert!(
        capacities.iter().all(|capacity| *capacity <= CAPACITY),
        "a reservation grew the ring: {capacities:?}"
    );
}
