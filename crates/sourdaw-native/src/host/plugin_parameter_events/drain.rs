//! The parameter-event drain: queue draining, tick orchestration and the watcher thread.

use super::dto::{parameter_events_payload, PLUGIN_PARAMETER_EVENTS_EVENT};
use super::flush::flush_pending_parameters;
use super::EnginePlugins;
use crate::events::{EventSink, EventSinkExt};
use crate::host::plugin_editor_asks::answer_pending_editor_window_asks;
use crate::host::plugin_host_requests::apply_pending_editor_resizes;
use crate::host::process_refusal_reporter::report_pending_process_refusals;
use crate::host::service_watcher::publish_pending_service_changes;
use crate::host::tail_watcher::publish_pending_tail_changes;
use crate::host::CommandPlugins;
use daw_plugin_host::{
    pair_gestures, take_pending_editor_resize_signal, take_pending_parameter_events_signal,
    take_pending_parameter_flush_signal, take_pending_process_refusal_signal,
    take_pending_service_change_signal, take_pending_tail_change_signal, PairedParameterEvents,
    PluginParameterEventQueue,
};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// How long the drain sleeps between ticks.
///
/// One frame. A plugin edit drives a control the user is watching and, once
/// automation recording consumes it, the resolution of the lane it writes — so
/// coarser than a frame is visibly laggy, and finer buys nothing a 60 Hz
/// renderer can show.
const DRAIN_INTERVAL: Duration = Duration::from_millis(16);

/// Set once, when the drain thread starts, so a second `start` is ignored.
static DRAIN_STARTED: AtomicBool = AtomicBool::new(false);

/// The gestures each instance currently has open, carried between ticks.
///
/// A gesture opens in one block and closes in another, so the pairing rule needs
/// memory across drains: without it every tick would see an unbalanced fragment
/// and either drop the close or invent an open.
pub(super) type OpenGestures = HashMap<String, (u64, HashSet<u32>)>;

/// Drain one instance's queue and pair the gestures it holds open.
///
/// Reports the drop count separately from the events so the caller can say so
/// once, rather than the renderer inferring loss from a gesture that closed
/// without the user letting go.
pub(super) fn drain_instance(
    queue: &PluginParameterEventQueue,
    open: &mut HashSet<u32>,
) -> PairedParameterEvents {
    let mut drained = Vec::new();
    queue.drain(&mut drained);
    pair_gestures(open, drained, queue.take_dropped())
}

/// Every engine-owned instance that has a parameter queue, and its queue.
///
/// Cloned out under the map lock and answered as owned handles, so the drain
/// itself — and the emit after it — runs with no lock held. A drain that kept
/// the map locked would block every plugin command for as long as it ran.
fn queues_to_drain(
    engine_plugins: &EnginePlugins,
) -> Vec<(String, u64, Arc<PluginParameterEventQueue>)> {
    let Ok(guard) = engine_plugins.lock() else {
        eprintln!("[Plugin] parameter-event drain failed to lock engine_plugins");
        return Vec::new();
    };

    guard
        .iter()
        .filter_map(|(instance_id, instance)| {
            instance.parameter_events.as_ref().map(|queue| {
                (
                    instance_id.clone(),
                    instance.runtime.parameter_event_generation(),
                    Arc::clone(queue),
                )
            })
        })
        .collect()
}

/// One drain pass over every instance. Returns nothing; emits what it found.
fn drain_once(
    engine_plugins: &EnginePlugins,
    open_gestures: &mut OpenGestures,
    events: &dyn EventSink,
) {
    let queues = queues_to_drain(engine_plugins);
    open_gestures.retain(|instance_id, _| queues.iter().any(|(id, _, _)| id == instance_id));

    for (instance_id, generation, queue) in queues {
        let entry = open_gestures.entry(instance_id.clone()).or_default();
        if entry.0 != generation {
            *entry = (generation, HashSet::new());
        }
        let batch = drain_instance(&queue, &mut entry.1);

        if batch.dropped > 0 {
            eprintln!(
                "[Plugin] dropped {} parameter events from instance {}: the drain fell behind the plugin",
                batch.dropped, instance_id
            );
        }

        if let Some(mut payload) = parameter_events_payload(&instance_id, batch) {
            payload.generation = Some(generation);
            events.emit(PLUGIN_PARAMETER_EVENTS_EVENT, payload);
        }
    }
}

/// One pass of the drain thread, once its sleep is over.
///
/// Every hint is read independently, because no ask implies another: a plugin
/// that emitted an edit took no lock to say so, one asking for a flush or a new
/// editor size needs one, and one announcing a new tail or a failed block is
/// saying something about neither.
pub(super) fn run_tick(
    engine_plugins: &EnginePlugins,
    command_plugins: &CommandPlugins,
    open_gestures: &mut OpenGestures,
    events: &dyn EventSink,
) {
    if take_pending_parameter_events_signal() {
        drain_once(engine_plugins, open_gestures, events);
    }

    if take_pending_parameter_flush_signal() && flush_pending_parameters(engine_plugins) {
        // A flush exists to make the plugin hand its parameter changes over, and
        // they land in the same queues this thread drains. Publishing them on
        // this pass rather than the next halves the delay on the one path that
        // asked the host for help.
        take_pending_parameter_events_signal();
        drain_once(engine_plugins, open_gestures, events);
    }

    if take_pending_tail_change_signal() {
        publish_pending_tail_changes(engine_plugins, events);
    }

    if take_pending_service_change_signal() {
        publish_pending_service_changes(engine_plugins, events);
    }

    if take_pending_process_refusal_signal() {
        report_pending_process_refusals(engine_plugins);
    }

    if take_pending_editor_resize_signal() {
        apply_pending_editor_resizes(engine_plugins, command_plugins);
        answer_pending_editor_window_asks(engine_plugins, command_plugins);
    }
}

/// Start the drain thread. Idempotent: a second call is ignored.
///
/// Takes the command-owned store beside the engine's, because an editor opens
/// on a dormant instance too and the editor legs of the tick serve both.
pub fn start(
    events: Arc<dyn EventSink>,
    engine_plugins: EnginePlugins,
    command_plugins: CommandPlugins,
) {
    if DRAIN_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }

    let spawned = std::thread::Builder::new()
        .name("plugin-parameter-events".to_string())
        .spawn(move || {
            let mut open_gestures = OpenGestures::new();
            loop {
                std::thread::sleep(DRAIN_INTERVAL);
                run_tick(
                    &engine_plugins,
                    &command_plugins,
                    &mut open_gestures,
                    &*events,
                );
            }
        });

    if let Err(error) = spawned {
        eprintln!(
            "[Plugin] failed to start the plugin parameter event drain: {}",
            error
        );
    }
}
