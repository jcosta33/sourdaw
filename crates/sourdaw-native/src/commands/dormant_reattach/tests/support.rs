use std::ops::ControlFlow;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use serde_json::{json, Value};

use super::super::{reattach_dormant_plugins, serve_owed_reattaches, PLUGINS_ATTACHED_EVENT};
use crate::block_on_test;
use crate::commands::crumbs::CrumbsState;
use crate::commands::graph::apply_graph_commands;
use crate::commands::plugins::attach_reservation_gap;
use crate::events::EventSink;
use crate::host::dormant_attach_wake::raise_reattach_wake;
use crate::state::{locked_or_poisoned, AppState, PluginInstanceData};
use daw_engine::scheduler::GraphCommand;

/// Long enough for a loaded runner, and only ever spent on a failure: the
/// wait ends the moment the event arrives.
pub(super) const EVENT_DEADLINE: Duration = Duration::from_secs(10);

pub(super) struct ChannelEventSink(pub(super) Mutex<Sender<(String, Value)>>);

impl EventSink for ChannelEventSink {
    fn emit_json(&self, event: &str, payload: Value) {
        let _ = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .send((event.to_string(), payload));
    }
}

/// The production loop, run against one test's state until stopped.
pub(super) struct WorkerUnderTest {
    stop: Arc<AtomicBool>,
    passes: Receiver<()>,
    thread: JoinHandle<()>,
}

impl WorkerUnderTest {
    pub(super) fn start(state: &Arc<AppState>) -> (Self, Receiver<(String, Value)>) {
        let (sender, receiver) = channel();
        let (passes_tx, passes_rx) = channel();
        let sink = ChannelEventSink(Mutex::new(sender));
        let stop = Arc::new(AtomicBool::new(false));
        let worker_state = Arc::clone(state);
        let worker_stop = Arc::clone(&stop);
        let thread = std::thread::spawn(move || {
            serve_owed_reattaches(|| {
                if worker_stop.load(Ordering::SeqCst) {
                    return ControlFlow::Break(());
                }
                reattach_dormant_plugins(&worker_state, &sink);
                let _ = passes_tx.send(());
                ControlFlow::Continue(())
            });
        });
        (
            Self {
                stop,
                passes: passes_rx,
                thread,
            },
            receiver,
        )
    }

    pub(super) fn wait_for_pass(&self) {
        self.passes
            .recv_timeout(EVENT_DEADLINE)
            .expect("the worker runs a re-attach pass");
    }

    pub(super) fn assert_no_pass_within(&self, window: Duration) {
        assert!(
            self.passes.recv_timeout(window).is_err(),
            "the worker must not run a spurious re-attach pass within {window:?}"
        );
    }

    pub(super) fn stop(self) {
        self.stop.store(true, Ordering::SeqCst);
        raise_reattach_wake();
        self.thread.join().expect("the worker thread ends cleanly");
    }
}

/// Instance ids are process-global lifecycle-gate keys, so every test here
/// names its own.
pub(super) fn park_dormant_plugin(state: &AppState, instance_id: &str) {
    let wrapper = daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(
        "Dormant Fixture",
        vec![],
        false,
    );
    state.plugins.lock().expect("plugins lock").insert(
        instance_id.to_string(),
        PluginInstanceData::dormant_fixture(wrapper.into()),
    );
}

/// The capture fixture's consumer ends, kept alive for the test's whole
/// run beside the state whose engine pushes onto them.
pub(super) type CapturedRings = (
    rtrb::Consumer<daw_engine::scheduler::GraphCommand>,
    Receiver<rtrb::Consumer<daw_engine::scheduler::RetiredGraphObjects>>,
);

pub(super) fn state_with_engine() -> (Arc<AppState>, CapturedRings) {
    let state = Arc::new(AppState::default());
    let (engine, command_rx, retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    (state, (command_rx, retired_adoption_rx))
}

pub(super) fn apply_a_batch(state: &AppState) -> Value {
    let result = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": [{
            "kind": "create-track-strip", "trackId": "t1", "name": "T",
            "state": { "gain": 1.0, "pan": 0, "muted": false, "soloGated": false,
                       "vcaMultiplier": 1 },
            "devices": [], "honorMuted": true, "contributesAudio": true
        }] }),
        state,
        &CrumbsState::default(),
    ))
    .expect("the batch resolves to a result");
    assert_eq!(result["application"], "applied");
    result
}

pub(super) fn assert_refused_by_the_batch(state: &AppState, result: &Value, instance_id: &str) {
    assert_eq!(
        result["attachedPlugins"],
        json!([]),
        "the hold refused the batch's own attach"
    );
    assert!(
        state
            .plugins
            .lock()
            .expect("plugins lock")
            .contains_key(instance_id),
        "a refused instance stays dormant"
    );
}

pub(super) fn assert_reattached(
    state: &AppState,
    events: &Receiver<(String, Value)>,
    instance_id: &str,
) {
    let (event, payload) = events
        .recv_timeout(EVENT_DEADLINE)
        .expect("the hold's release re-attaches the instance and says so");
    assert_eq!(event, PLUGINS_ATTACHED_EVENT);
    assert_eq!(payload, json!({ "instance_ids": [instance_id] }));
    assert!(
        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .contains_key(instance_id),
        "the engine holds the instance the event names"
    );
    assert!(
        state.plugins.lock().expect("plugins lock").is_empty(),
        "and it left the command-owned store"
    );
}

/// The effect id the interleaved latency push names: no attach in these
/// tests is handed it, so it is never mistaken for an attach's own push.
pub(super) const INTERLEAVED_EFFECT: usize = 9_999;

/// A capture engine on a ring of `capacity` with `used` slots already
/// spent, so exactly `capacity - used` are free.
pub(super) fn state_with_free_slots(
    capacity: usize,
    used: usize,
) -> (Arc<AppState>, CapturedRings) {
    let state = Arc::new(AppState::default());
    let (mut engine, command_rx, retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(capacity).unwrap();
    for id in 0..used {
        engine
            .remove_plugin(id)
            .expect("the ring has room for the filler");
    }
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    (state, (command_rx, retired_adoption_rx))
}

/// Spend `pushes` ring slots between the reservation and the attach, as
/// the latency watcher does, under the engine lock and without the graph
/// registry guard.
pub(super) fn interleave_latency_pushes(state: &Arc<AppState>, pushes: usize) {
    let pusher = Arc::clone(state);
    attach_reservation_gap::install(state, move || {
        let mut engine = locked_or_poisoned(&pusher.engine);
        let engine = engine.as_mut().expect("the engine is running");
        for _ in 0..pushes {
            engine
                .set_effect_latency(INTERLEAVED_EFFECT, 0)
                .expect("the interleaved push has a slot");
        }
    });
}

/// Fill every slot left between the reservation and the attach.
pub(super) fn interleave_until_the_ring_is_full(state: &Arc<AppState>) {
    let pusher = Arc::clone(state);
    attach_reservation_gap::install(state, move || {
        let mut engine = locked_or_poisoned(&pusher.engine);
        let engine = engine.as_mut().expect("the engine is running");
        while engine.set_effect_latency(INTERLEAVED_EFFECT, 0).is_ok() {}
    });
}

/// Everything pushed onto the capture ring, following each channel swap
/// onto the ring it hands over: the fence is the old ring's last element.
pub(super) fn drain_following_swaps(mut ring: rtrb::Consumer<GraphCommand>) -> Vec<GraphCommand> {
    let mut drained = Vec::new();
    while let Ok(command) = ring.pop() {
        match command {
            GraphCommand::SwapCommandChannel { commands, .. } => ring = commands,
            other => drained.push(other),
        }
    }
    drained
}

pub(super) fn engine_plugin_id(state: &AppState, instance_id: &str) -> usize {
    locked_or_poisoned(&state.engine_plugins)
        .get(instance_id)
        .unwrap_or_else(|| panic!("the engine holds {instance_id}"))
        .engine_plugin_id
}

/// Each attached instance reached the ring whole: its registration and the
/// latency its attach publishes right after it.
pub(super) fn assert_every_attach_published(
    state: &AppState,
    drained: &[GraphCommand],
    ids: &[&str],
) {
    for instance_id in ids {
        let id = engine_plugin_id(state, instance_id);
        assert_ne!(id, INTERLEAVED_EFFECT);
        assert!(
            drained
                .iter()
                .any(|command| matches!(command, GraphCommand::AddHostedPlugin(added, ..) if *added == id)),
            "{instance_id} was registered on the ring"
        );
        assert!(
            drained.iter().any(|command| matches!(
                command,
                GraphCommand::SetEffectLatency { effect_id, .. } if *effect_id == id
            )),
            "{instance_id}'s latency reached the ring: an interleaved push spent its slot"
        );
    }
}

pub(super) fn no_attach_reached_the_ring(drained: &[GraphCommand]) -> bool {
    !drained
        .iter()
        .any(|command| matches!(command, GraphCommand::AddHostedPlugin(..)))
}

/// Wait for `plugins-attached` events until every id in `wanted` is named.
pub(super) fn attached_by_events(
    events: &Receiver<(String, Value)>,
    mut attached: Vec<String>,
    wanted: &[&str],
) -> Vec<String> {
    while !wanted
        .iter()
        .all(|id| attached.iter().any(|seen| seen == id))
    {
        let (event, payload) = events
            .recv_timeout(EVENT_DEADLINE)
            .unwrap_or_else(|_| panic!("every instance attaches; attached so far: {attached:?}"));
        assert_eq!(event, PLUGINS_ATTACHED_EVENT);
        attached.extend(
            payload["instance_ids"]
                .as_array()
                .expect("the event names instances")
                .iter()
                .map(|id| id.as_str().expect("an instance id").to_string()),
        );
    }
    attached.sort();
    attached
}
