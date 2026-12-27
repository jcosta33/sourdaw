//! The re-attach a transient attach refusal owes (#7368).
//!
//! A plugin loaded before the engine ran is parked dormant and attached by the
//! first graph batch. When a lifecycle lease, a dormant control call or the
//! plugin-runtime gate held it at that moment, the batch could only leave it
//! dormant, and nothing else used to try again: a musician who pressed Play
//! while an editor close held the instance, and edited nothing after, never
//! heard that plugin. The refusal now owes a re-attach
//! (`host::dormant_attach_wake`), and the release of the hold that refused it
//! wakes the worker here, which runs the batch's own attach pass under the
//! batch's own guarantees and tells the renderer what it took.
//!
//! The pass holds the graph registry guard for its whole body, as a batch does,
//! so it can never interleave with one; and the attach reserves ring room for
//! every command it pushes and re-checks that room under the one engine-lock
//! hold that pushes, as it does inside a batch. A pass still refused owes
//! again and waits for the next release; an instance unloaded meanwhile is
//! simply not in the map. The quit
//! cascade closes the re-attach before it closes the editors, so no pass moves
//! an instance after the cascade has taken the live ones.

use crate::commands::plugins::{attach_dormant_plugins, AttachedPlugin};
use crate::events::{EventSink, EventSinkExt};
use crate::host::dormant_attach_wake::{
    note_hold_released, owe_reattach, release_counts, wait_for_owed_reattach, AttachHold,
};
use crate::host::plugin_host_requests::registered_ui_thread;
use crate::host::ui_thread::{release_on_ui_thread, UiThread};
use crate::state::{locked_or_poisoned, AppState};
use crate::NativeSingletons;
use serde::Serialize;
use std::ops::ControlFlow;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};

/// Wire event name. The TS listener mirrors this string verbatim — never rename.
pub const PLUGINS_ATTACHED_EVENT: &str = "plugins-attached";

/// Payload of `plugins-attached`: the instances a re-attach handed the engine.
/// snake_case on the wire, matching the other plugin events.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PluginsAttached {
    pub instance_ids: Vec<String>,
}

static WORKER_STARTED: AtomicBool = AtomicBool::new(false);

/// Start the re-attach worker. Idempotent: a second call is ignored.
///
/// The singletons are held weakly and upgraded for one pass at a time, so the
/// worker never keeps them alive, and it ends once they are gone.
pub fn start(singletons: Weak<NativeSingletons>) {
    if WORKER_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("dormant-plugin-reattach".to_string())
        .spawn(move || {
            serve_owed_reattaches(|| {
                pass_on_upgraded_owner(&singletons, registered_ui_thread().as_deref(), |owner| {
                    reattach_dormant_plugins(&owner.app_state, &*owner.events);
                })
            });
        });
    if let Err(error) = spawned {
        eprintln!("[Plugin] failed to start the dormant plugin re-attach worker: {error}");
    }
}

/// One turn of the worker: upgrade the owner, run `pass` against it, and let go
/// of the upgraded reference through [`let_go_off_this_thread`]. Ends the worker
/// once the owner is gone.
///
/// Named apart from [`start`] so a test drives the very hand-off the worker
/// runs, with an owner whose last reference this turn ends up holding.
fn pass_on_upgraded_owner<Owner: Send + Sync + 'static>(
    owner: &Weak<Owner>,
    ui: Option<&dyn UiThread>,
    pass: impl FnOnce(&Owner),
) -> ControlFlow<()> {
    let Some(owner) = owner.upgrade() else {
        return ControlFlow::Break(());
    };
    pass(&owner);
    let_go_off_this_thread(owner, ui);
    ControlFlow::Continue(())
}

/// Let go of the reference a pass upgraded, never as its last holder.
///
/// The owner may be finalized while a pass runs, and then this reference is the
/// singletons' last: dropping it here would run every hosted runtime's
/// teardown on this worker, which neither plugin format allows. That last
/// reference goes to the shell's UI thread instead. With no UI thread to take
/// it, it is leaked rather than dropped: the owner is gone, which is the
/// process ending, and a process ending does not run destructors either.
fn let_go_off_this_thread<Held: Send + Sync + 'static>(held: Arc<Held>, ui: Option<&dyn UiThread>) {
    let Some(last) = Arc::into_inner(held) else {
        return;
    };
    let unreleased = match ui {
        Some(ui) => match release_on_ui_thread(ui, last) {
            Ok(()) => return,
            Err((last, reason)) => {
                eprintln!("[Plugin] the re-attach worker could not hand back the host: {reason}");
                last
            }
        },
        None => last,
    };
    std::mem::forget(unreleased);
}

/// Refuse every later re-attach pass for `state`, and wait out one already
/// running.
///
/// The quit cascade calls this before it closes the editors, whose clones'
/// release is a wake: a pass that ran after the cascade took the live
/// instances would register into the engine store an instance it took out of
/// the dormant one, and nothing would ever terminate it. The flag is read
/// under the graph registry guard, which a pass holds for its whole body, so
/// taking that guard once after setting the flag is what waits a running pass
/// out. Holders of that guard wait on nothing the shell's UI thread must run
/// without a deadline of their own, so the wait is bounded by a pass's work.
pub(crate) fn close_dormant_reattach(state: &AppState) {
    state.dormant_reattach_closed.store(true, Ordering::SeqCst);
    drop(locked_or_poisoned(&state.graph));
}

/// The worker's whole loop: wait for an owed wake, then run one pass.
fn serve_owed_reattaches(mut pass: impl FnMut() -> ControlFlow<()>) {
    loop {
        wait_for_owed_reattach();
        if pass().is_break() {
            return;
        }
    }
}

/// Run the batch's attach pass outside a batch, and tell the renderer what it
/// took.
///
/// Emitted only once the registry guard is released and only when something
/// was taken: the renderer marks those instances attached and splices them into
/// the chains that name them, exactly as it does for a batch's report.
pub(crate) fn reattach_dormant_plugins(state: &AppState, events: &dyn EventSink) {
    let attached = match attach_under_batch_guarantees(state) {
        Ok(attached) => attached,
        Err(reason) => {
            eprintln!("[Plugin] dormant instances could not be re-attached: {reason}");
            return;
        }
    };
    if attached.is_empty() {
        return;
    }
    events.emit(
        PLUGINS_ATTACHED_EVENT,
        PluginsAttached {
            instance_ids: attached
                .into_iter()
                .map(|plugin| plugin.instance_id)
                .collect(),
        },
    );
}

fn notify_render_recovered() {
    note_hold_released(AttachHold::RenderStall);
}

/// The pass, holding what `apply_graph_commands` holds around its own.
///
/// With no engine, nothing is taken and nothing is owed: the next batch boots
/// an engine and attaches the dormant instances itself. When an engine exists
/// but has stopped rendering, an attach onto a ring nobody drains would hand
/// the engine a plugin it never renders, so this pass installs a recovery
/// observer and owes [`AttachHold::RenderStall`] to wake once callbacks
/// resume.
///
/// Read under the registry guard, a closed re-attach takes nothing: see
/// [`close_dormant_reattach`].
fn attach_under_batch_guarantees(state: &AppState) -> Result<Vec<AttachedPlugin>, String> {
    let _registry_guard = state
        .graph
        .lock()
        .map_err(|error| format!("the graph registry lock is poisoned: {error}"))?;
    if state.dormant_reattach_closed.load(Ordering::SeqCst) {
        return Ok(Vec::new());
    }
    let dormant_plugin_count = state
        .plugins
        .lock()
        .map_err(|error| format!("the plugins lock is poisoned: {error}"))?
        .len();
    if dormant_plugin_count == 0 {
        return Ok(Vec::new());
    }
    let releases_before = release_counts();
    let stalled = match locked_or_poisoned(&state.engine).as_ref() {
        None => return Ok(Vec::new()),
        Some(engine) if engine.is_rendering() => false,
        Some(engine) => !engine.observe_render_recovery(notify_render_recovered),
    };
    if stalled {
        owe_reattach([AttachHold::RenderStall], releases_before);
        return Ok(Vec::new());
    }
    // The count is the limit, as in the batch: an instance parked after this
    // read is left for a later pass. The pass reserves the ring room its
    // attaches push itself, chunk by chunk, and re-checks it under the hold
    // that pushes.
    attach_dormant_plugins(state, dormant_plugin_count).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::block_on_test;
    use crate::commands::crumbs::CrumbsState;
    use crate::commands::graph::apply_graph_commands;
    use crate::commands::plugins::{
        attach_command_headroom, attach_reservation_gap, lock_plugin_lifecycle,
        plugin_lifecycle_gate, serialize_against_exclusive_gate_holds,
    };
    use crate::host::dormant_attach_wake::{
        raise_reattach_wake, take_due_reattach_wake, RuntimeClone,
    };
    use crate::state::PluginInstanceData;
    use daw_engine::scheduler::GraphCommand;
    use serde_json::{json, Value};
    use std::sync::mpsc::{channel, Receiver, Sender};
    use std::sync::Mutex;
    use std::thread::JoinHandle;
    use std::time::Duration;

    /// Long enough for a loaded runner, and only ever spent on a failure: the
    /// wait ends the moment the event arrives.
    const EVENT_DEADLINE: Duration = Duration::from_secs(10);

    struct ChannelEventSink(Mutex<Sender<(String, Value)>>);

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
    struct WorkerUnderTest {
        stop: Arc<AtomicBool>,
        passes: Receiver<()>,
        thread: JoinHandle<()>,
    }

    impl WorkerUnderTest {
        fn start(state: &Arc<AppState>) -> (Self, Receiver<(String, Value)>) {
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

        fn wait_for_pass(&self) {
            self.passes
                .recv_timeout(EVENT_DEADLINE)
                .expect("the worker runs a re-attach pass");
        }

        fn assert_no_pass_within(&self, window: Duration) {
            assert!(
                self.passes.recv_timeout(window).is_err(),
                "the worker must not run a spurious re-attach pass within {window:?}"
            );
        }

        fn stop(self) {
            self.stop.store(true, Ordering::SeqCst);
            raise_reattach_wake();
            self.thread.join().expect("the worker thread ends cleanly");
        }
    }

    /// Instance ids are process-global lifecycle-gate keys, so every test here
    /// names its own.
    fn park_dormant_plugin(state: &AppState, instance_id: &str) {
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
    type CapturedRings = (
        rtrb::Consumer<daw_engine::scheduler::GraphCommand>,
        Receiver<rtrb::Consumer<daw_engine::scheduler::RetiredGraphObjects>>,
    );

    fn state_with_engine() -> (Arc<AppState>, CapturedRings) {
        let state = Arc::new(AppState::default());
        let (engine, command_rx, retired_adoption_rx) =
            daw_engine::engine_handle_for_command_capture(64).unwrap();
        *state.engine.lock().expect("the engine slot is free") = Some(engine);
        (state, (command_rx, retired_adoption_rx))
    }

    fn apply_a_batch(state: &AppState) -> Value {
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

    fn assert_refused_by_the_batch(state: &AppState, result: &Value, instance_id: &str) {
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

    fn assert_reattached(state: &AppState, events: &Receiver<(String, Value)>, instance_id: &str) {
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

    /// The effect id the interleaved latency push names: no attach in these
    /// tests is handed it, so it is never mistaken for an attach's own push.
    const INTERLEAVED_EFFECT: usize = 9_999;

    /// A capture engine on a ring of `capacity` with `used` slots already
    /// spent, so exactly `capacity - used` are free.
    fn state_with_free_slots(capacity: usize, used: usize) -> (Arc<AppState>, CapturedRings) {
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
    fn interleave_latency_pushes(state: &Arc<AppState>, pushes: usize) {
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
    fn interleave_until_the_ring_is_full(state: &Arc<AppState>) {
        let pusher = Arc::clone(state);
        attach_reservation_gap::install(state, move || {
            let mut engine = locked_or_poisoned(&pusher.engine);
            let engine = engine.as_mut().expect("the engine is running");
            while engine.set_effect_latency(INTERLEAVED_EFFECT, 0).is_ok() {}
        });
    }

    /// Everything pushed onto the capture ring, following each channel swap
    /// onto the ring it hands over: the fence is the old ring's last element.
    fn drain_following_swaps(mut ring: rtrb::Consumer<GraphCommand>) -> Vec<GraphCommand> {
        let mut drained = Vec::new();
        while let Ok(command) = ring.pop() {
            match command {
                GraphCommand::SwapCommandChannel { commands, .. } => ring = commands,
                other => drained.push(other),
            }
        }
        drained
    }

    fn engine_plugin_id(state: &AppState, instance_id: &str) -> usize {
        locked_or_poisoned(&state.engine_plugins)
            .get(instance_id)
            .unwrap_or_else(|| panic!("the engine holds {instance_id}"))
            .engine_plugin_id
    }

    /// Each attached instance reached the ring whole: its registration and the
    /// latency its attach publishes right after it.
    fn assert_every_attach_published(state: &AppState, drained: &[GraphCommand], ids: &[&str]) {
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

    fn no_attach_reached_the_ring(drained: &[GraphCommand]) -> bool {
        !drained
            .iter()
            .any(|command| matches!(command, GraphCommand::AddHostedPlugin(..)))
    }

    /// Wait for `plugins-attached` events until every id in `wanted` is named.
    fn attached_by_events(
        events: &Receiver<(String, Value)>,
        mut attached: Vec<String>,
        wanted: &[&str],
    ) -> Vec<String> {
        while !wanted
            .iter()
            .all(|id| attached.iter().any(|seen| seen == id))
        {
            let (event, payload) = events.recv_timeout(EVENT_DEADLINE).unwrap_or_else(|_| {
                panic!("every instance attaches; attached so far: {attached:?}")
            });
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

    /// A value whose drop records the thread that ran it, standing in for the
    /// singletons whose last drop tears every hosted runtime down.
    struct DropRecorder(Arc<Mutex<Vec<std::thread::ThreadId>>>);

    impl Drop for DropRecorder {
        fn drop(&mut self) {
            self.0
                .lock()
                .expect("drop log")
                .push(std::thread::current().id());
        }
    }

    /// Runs each task on a thread of its own, so a drop it carries is
    /// distinguishable from one on the caller's thread.
    struct SpawningUiThread;

    impl UiThread for SpawningUiThread {
        fn is_ui_thread(&self) -> bool {
            false
        }

        fn run_on_ui_thread(
            &self,
            task: &Arc<crate::host::ui_thread::UiThreadTask>,
        ) -> Result<(), crate::host::ui_thread::UiThreadError> {
            let task = Arc::clone(task);
            std::thread::spawn(move || task.run())
                .join()
                .expect("the UI thread's task ends cleanly");
            Ok(())
        }
    }

    /// The owner finalized during a pass leaves the worker holding the last
    /// reference, and its drop is every hosted runtime's teardown: it must
    /// never run on the worker. Mutation: drop `held` in place, and the drop
    /// log names this thread.
    #[test]
    fn the_worker_hands_a_last_reference_to_the_ui_thread_rather_than_dropping_it() {
        let dropped_on = Arc::new(Mutex::new(Vec::new()));

        let_go_off_this_thread(
            Arc::new(DropRecorder(Arc::clone(&dropped_on))),
            Some(&SpawningUiThread),
        );

        let dropped_on = dropped_on.lock().expect("drop log");
        assert_eq!(dropped_on.len(), 1, "the last reference was released");
        assert_ne!(
            dropped_on[0],
            std::thread::current().id(),
            "and not on the worker"
        );
    }

    /// A reference the owner still shares is simply let go: the owner's drop
    /// stays the last one, on its own thread. With no UI thread at all the
    /// last reference is never dropped here.
    #[test]
    fn the_worker_lets_go_of_a_shared_reference_and_never_drops_a_last_one_itself() {
        let dropped_on = Arc::new(Mutex::new(Vec::new()));
        let owner = Arc::new(DropRecorder(Arc::clone(&dropped_on)));

        let_go_off_this_thread(Arc::clone(&owner), Some(&SpawningUiThread));
        assert!(dropped_on.lock().expect("drop log").is_empty());
        assert_eq!(Arc::strong_count(&owner), 1, "only the owner's is left");

        let_go_off_this_thread(owner, None);
        assert!(
            dropped_on.lock().expect("drop log").is_empty(),
            "a last reference with no UI thread to take it is not dropped here"
        );
    }

    /// The turn the worker runs hands the last reference to the UI thread: the
    /// owner finalizes while the pass runs, so the upgraded reference is the
    /// last. Mutation: replace the let-go in `pass_on_upgraded_owner` with a
    /// plain `drop`, and the drop log names this thread.
    #[test]
    fn a_worker_turn_that_ends_holding_the_last_reference_hands_it_to_the_ui_thread() {
        let dropped_on = Arc::new(Mutex::new(Vec::new()));
        let owner = Arc::new(DropRecorder(Arc::clone(&dropped_on)));
        let weak = Arc::downgrade(&owner);
        let owners_reference = Mutex::new(Some(owner));

        let flow = pass_on_upgraded_owner(&weak, Some(&SpawningUiThread), |_| {
            drop(owners_reference.lock().expect("owner slot").take());
            assert!(
                dropped_on.lock().expect("drop log").is_empty(),
                "the pass's own reference keeps the owner alive"
            );
        });

        assert!(flow.is_continue());
        let dropped_on = dropped_on.lock().expect("drop log");
        assert_eq!(dropped_on.len(), 1, "the last reference was released");
        assert_ne!(
            dropped_on[0],
            std::thread::current().id(),
            "and not on the worker"
        );
    }

    #[test]
    fn a_worker_turn_with_no_owner_left_ends_the_worker_without_a_pass() {
        let weak = Arc::downgrade(&Arc::new(DropRecorder(Arc::default())));

        let flow = pass_on_upgraded_owner(&weak, None, |_| panic!("no owner, no pass"));

        assert!(flow.is_break());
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
}
