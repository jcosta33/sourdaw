//! Watcher thread startup and the channel-wake and idle-hint loop.

use super::service::{serve_channel_wake, service_pending_restarts};
use super::signals::LATENCY_CHANGE_SENDER;
use super::{Engine, EnginePlugins};
use crate::events::EventSink;
use crate::host::plugin_host_requests::registered_ui_thread;
use crate::host::runtime_for_instance;
use daw_plugin_host::take_pending_latency_requery_signal;
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::time::Duration;

/// How long the watcher waits on its channel before checking the restart hint.
/// The channel wake answers instantly whatever this is, so the interval bounds
/// only how long a `[thread-safe]` restart may wait for its re-query — a
/// plugin that asked to restart is owed a latency correction, not a deadline.
const IDLE_HINT_POLL: Duration = Duration::from_millis(100);

/// Start the watcher thread. Idempotent: a second call is ignored, so the sender
/// installed by the first `start` stays the one the host callbacks reach.
pub fn start(events: Arc<dyn EventSink>, engine_plugins: EnginePlugins, engine: Engine) {
    let (sender, receiver) = channel::<String>();
    if LATENCY_CHANGE_SENDER.set(sender).is_err() {
        return;
    }

    let spawned = std::thread::Builder::new()
        .name("clap-latency-watcher".to_string())
        .spawn(move || {
            serve_wakes_and_hints(receiver, &engine_plugins, &engine, &*events);
        });

    if let Err(error) = spawned {
        eprintln!(
            "[Plugin] failed to start the CLAP latency watcher: {}",
            error
        );
    }
}

/// The watcher thread's whole loop, split out so the wake rule is testable
/// without a live watcher thread.
///
/// A channel wake names its instance and is served directly. An idle interval
/// is the one chance the `[thread-safe]` restart path gets to be heard: its
/// hint carries no id, so the sweep visits every engine-owned instance. The
/// static sender is never dropped, so the disconnected arm never runs and the
/// loop lives for the process.
fn serve_wakes_and_hints(
    receiver: Receiver<String>,
    engine_plugins: &EnginePlugins,
    engine: &Engine,
    events: &dyn EventSink,
) {
    loop {
        match receiver.recv_timeout(IDLE_HINT_POLL) {
            Ok(instance_id) => {
                let Some(runtime) = runtime_for_instance(engine_plugins, &instance_id, "latency")
                else {
                    // Unloaded between the plugin's callback and this wake.
                    continue;
                };
                let ui = registered_ui_thread();
                serve_channel_wake(
                    &instance_id,
                    &runtime,
                    ui.as_deref(),
                    engine_plugins,
                    engine,
                    events,
                );
            }
            Err(RecvTimeoutError::Timeout) => {
                if take_pending_latency_requery_signal() {
                    let ui = registered_ui_thread();
                    service_pending_restarts(ui.as_deref(), engine_plugins, engine, events);
                }
            }
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
}

#[cfg(test)]
pub(crate) fn sweep_registered_for_test(
    engine_plugins: &EnginePlugins,
    engine: &Engine,
    events: &dyn EventSink,
) {
    if take_pending_latency_requery_signal() {
        let ui = registered_ui_thread();
        service_pending_restarts(ui.as_deref(), engine_plugins, engine, events);
    }
}
