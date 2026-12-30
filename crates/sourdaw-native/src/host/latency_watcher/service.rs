//! Latency re-query service: control visits, UI-thread hops, events, and compensation.

use super::signals::{
    latency_change_payload, latency_compensation, LatencyCompensation, PLUGIN_LATENCY_CHANGED_EVENT,
};
use super::{Engine, EnginePlugins};
use crate::events::{EventSink, EventSinkExt};
use crate::host::native_bridge::{
    ControlVisit, LatencyChange, PluginControlError, SharedHostedPlugin,
};
use crate::host::ui_thread::{UiThread, UiThreadError};
use crate::host::{all_engine_runtimes, retry_unreached_instance};
use daw_plugin_host::{HostedRuntime, PluginError};
use std::time::Duration;

/// How long a latency re-query may wait for the RT path to release the plugin.
/// The visit first waits up to the control gate deadline
/// (`CONTROL_GATE_DEADLINE`), then up to this long for the RT seam.
const CONTROL_TIMEOUT: Duration = Duration::from_secs(2);

/// How long a hint-driven sweep's visit may hold one instance. Sized for the
/// audio thread holding the seam for the length of a block, not for a plugin
/// command of unbounded duration — the same reasoning as the editor-resize and
/// flush legs of the drain tick: the sweep walks every instance, so one
/// instance mid-`open_gui` must not hold it. An instance this could not get
/// into raises the hint again for the next sweep instead.
const SWEEP_CONTROL_TIMEOUT: Duration = Duration::from_millis(50);

/// Why a latency restart lent to the UI thread did not answer with a latency.
#[derive(Debug)]
enum UiRequeryError {
    /// No UI thread is registered, so the restart was not run anywhere.
    NoUiThread,
    /// The UI thread hop did not run the restart or did not answer.
    UiThread(UiThreadError),
    /// The plugin's own restart or re-query failed.
    Plugin(PluginError),
}

impl std::fmt::Display for UiRequeryError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoUiThread => {
                formatter.write_str("no UI thread is registered to run its latency restart on")
            }
            Self::UiThread(error) => error.fmt(formatter),
            Self::Plugin(error) => error.fmt(formatter),
        }
    }
}

/// The instance's effect id, re-read after the poll rather than carried across
/// it: the control visit waits up to [`CONTROL_TIMEOUT`], and an instance
/// unloaded inside that window must not have a retired effect compensated.
fn engine_plugin_id(engine_plugins: &EnginePlugins, instance_id: &str) -> Option<usize> {
    let guard = engine_plugins.lock().ok()?;
    guard
        .get(instance_id)
        .map(|instance| instance.engine_plugin_id)
}

/// Aim the graph's dry-delay line for one effect at its new latency.
///
/// Failures are reported and not retried: the instance stays registered and
/// sounding, mixed at its old compensation until its next latency change. A
/// worse mix rather than a broken one.
pub(super) fn publish_compensation(
    engine: &Engine,
    instance_id: &str,
    compensation: LatencyCompensation,
) {
    let mut guard = match engine.lock() {
        Ok(guard) => guard,
        Err(error) => {
            eprintln!("[Plugin] latency watcher failed to lock the engine: {error}");
            return;
        }
    };
    // No engine yet means no graph holds this effect: the activation path
    // publishes the latency when one is built.
    let Some(engine) = guard.as_mut() else {
        return;
    };
    if let Err(error) =
        engine.set_effect_latency(compensation.effect_id, compensation.latency_frames)
    {
        eprintln!("[Plugin] failed to compensate instance {instance_id}: {error}");
    }
}

/// Run the latency restart and re-query of the visited instance on `ui`, and
/// report what it answered. The visit holds the instance's control gate on the
/// watcher, so the UI thread never waits on a gate; the audio access seam is
/// claimed only once the restart has landed there, for up to `timeout`, so the
/// audio thread keeps serving the plugin's blocks while the hop waits.
fn requery_on_ui_thread(
    visit: &ControlVisit<'_, HostedRuntime>,
    ui: &dyn UiThread,
    timeout: Duration,
) -> Result<Option<LatencyChange>, PluginControlError<UiRequeryError>> {
    match visit.on_ui_thread(ui, timeout, SharedHostedPlugin::refresh_latency_change) {
        Ok(Ok(change)) => Ok(change),
        Ok(Err(failed)) => Err(PluginControlError::Operation(UiRequeryError::Plugin(
            failed,
        ))),
        Err(PluginControlError::Operation(unreached)) => Err(PluginControlError::Operation(
            UiRequeryError::UiThread(unreached),
        )),
        Err(PluginControlError::Refused(refusal)) => Err(PluginControlError::Refused(refusal)),
    }
}

/// Re-query the instance the channel woke, waiting for its control gate.
fn requery_woken_instance(
    runtime: &SharedHostedPlugin,
    ui: &dyn UiThread,
) -> Result<Option<LatencyChange>, PluginControlError<UiRequeryError>> {
    let visit = runtime
        .control_visit()
        .map_err(PluginControlError::Refused)?;
    requery_on_ui_thread(&visit, ui, CONTROL_TIMEOUT)
}

/// Re-query one swept instance if it is the one that flagged. The flag is read
/// here, without a hop; only a flagged instance crosses to the UI thread.
fn requery_if_flagged(
    runtime: &SharedHostedPlugin,
    ui: &dyn UiThread,
) -> Result<Option<LatencyChange>, PluginControlError<UiRequeryError>> {
    let visit = runtime
        .try_control_visit()
        .map_err(PluginControlError::Refused)?;
    let flagged = visit.with_seam(SWEEP_CONTROL_TIMEOUT, |plugin| {
        Ok::<_, UiRequeryError>(plugin.has_pending_latency_change())
    })?;
    if !flagged {
        return Ok(None);
    }
    requery_on_ui_thread(&visit, ui, SWEEP_CONTROL_TIMEOUT)
}

/// Re-query one woken instance, and report what it answered.
///
/// The channel wake's body: the poll deactivates and reactivates on the UI
/// thread under the watcher's control gate, a real change becomes the `plugin-latency-changed` event, and
/// the graph's compensation is aimed at the fresh figure. The event precedes
/// the compensation because the frontend's own latency read is what a user
/// waits on, and the graph command is a push onto a ring the audio thread
/// drains on its own schedule anyway.
///
/// With no UI thread the restart is refused rather than run on this thread: the
/// refusal is reported like any failed re-query, the instance's flag stays
/// standing, and nothing is queued to try again.
pub(super) fn serve_channel_wake(
    instance_id: &str,
    runtime: &SharedHostedPlugin,
    ui: Option<&dyn UiThread>,
    engine_plugins: &EnginePlugins,
    engine: &Engine,
    events: &dyn EventSink,
) {
    let refreshed = match ui {
        Some(ui) => requery_woken_instance(runtime, ui),
        None => Err(PluginControlError::Operation(UiRequeryError::NoUiThread)),
    };
    if let Some(payload) = latency_change_payload(instance_id, &refreshed) {
        events.emit(PLUGIN_LATENCY_CHANGED_EVENT, payload);
    }
    let compensation =
        latency_compensation(engine_plugin_id(engine_plugins, instance_id), &refreshed);
    if let Some(compensation) = compensation {
        publish_compensation(engine, instance_id, compensation);
    }
}

/// Sweep every engine-owned instance for a restart a `[thread-safe]` callback
/// recorded.
///
/// The hint names no instance — it cannot, because `request_restart` may be
/// raised from the audio thread where copying an id would allocate — so this
/// visits every engine-owned instance and lets each answer for itself: each
/// visit polls that instance through its bounded slice of the seam, the flag
/// is read-and-clear, and an instance with nothing flagged answers `None` and
/// costs one short try. A visit that could not get into raises the hint again
/// for the next sweep, only while the instance still accepts public control —
/// the same retry rule the drain tick's own hint legs follow. The event and
/// the compensation are the channel wake's own, through the same payload and
/// compensation rules, so one ask cannot be answered two ways.
///
/// With no UI thread the sweep is refused and reported once, and the hint is
/// not raised again: no later sweep could do better, and re-raising would spin
/// the watcher on an ask it can never carry.
pub(super) fn service_pending_restarts(
    ui: Option<&dyn UiThread>,
    engine_plugins: &EnginePlugins,
    engine: &Engine,
    events: &dyn EventSink,
) {
    let Some(ui) = ui else {
        eprintln!(
            "[Plugin] a plugin asked for a latency restart, but {}; \
             it is not carried until the plugin asks again",
            UiRequeryError::NoUiThread
        );
        return;
    };
    for (instance_id, runtime) in all_engine_runtimes(engine_plugins, "latency requery") {
        // The hint names no instance, so most visits find nothing flagged; only
        // a flagged one is worth a UI-thread hop.
        let refreshed = requery_if_flagged(&runtime, ui);

        match &refreshed {
            Ok(_) => {
                if let Some(payload) = latency_change_payload(&instance_id, &refreshed) {
                    events.emit(PLUGIN_LATENCY_CHANGED_EVENT, payload);
                }
                let compensation = latency_compensation(
                    engine_plugin_id(engine_plugins, &instance_id),
                    &refreshed,
                );
                if let Some(compensation) = compensation {
                    publish_compensation(engine, &instance_id, compensation);
                }
            }
            Err(error) => retry_unreached_instance(
                &runtime,
                &instance_id,
                "latency requery",
                error,
                daw_plugin_host::signal_pending_latency_requery,
            ),
        }
    }
}
