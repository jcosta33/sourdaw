use super::main_thread_callback::service_pending_main_thread_callbacks;
use super::registered_ui::registered_ui_thread;
use super::rescan::rescan_parameters;
use super::{EnginePlugins, HostRequestError, CONTROL_TIMEOUT, MAIN_THREAD_CALLBACK_POLL};
use crate::events::{EventSink, EventSinkExt};
use crate::host::native_bridge::{PluginControlError, PluginControlRefusal, SharedHostedPlugin};
use crate::host::runtime_for_instance;
use crate::host::ui_thread::{UiThread, UiThreadError};
use daw_plugin_host::{
    signal_pending_editor_resize, signal_pending_latency_requery,
    signal_pending_main_thread_callback, signal_pending_parameter_flush,
    signal_pending_tail_change, take_pending_main_thread_callback_signal, AudioPlugin,
    HostedPluginRuntime, PluginHostRequest,
};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

/// Wire event name. The TS listener mirrors this string verbatim — never rename.
pub const PLUGIN_STATE_DIRTY_EVENT: &str = "plugin-state-dirty";

/// Payload of `plugin-state-dirty`. snake_case on the wire, matching the other
/// plugin DTOs.
///
/// It names the instance and nothing else on purpose: the plugin reports *that*
/// its state changed, never what changed, and describing the change here would
/// be a claim the plugin never made.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PluginStateDirty {
    pub instance_id: String,
}

/// How many times one ask may be carried out. Small on purpose: the retries
/// exist for a control path momentarily held by the audio thread, and each one
/// already waits [`CONTROL_TIMEOUT`] before it gives up.
pub(super) const MAX_FOLLOW_UP_ATTEMPTS: u8 = 3;

/// One queued ask: which instance made it, what it was, and how many times it
/// has already been carried to the plugin.
pub(super) type QueuedRequest = (String, PluginHostRequest, u8);

/// Set once, when the watcher thread starts. `None` until then.
static REQUEST_SENDER: OnceLock<Sender<QueuedRequest>> = OnceLock::new();

/// Wake the watcher for one ask by `instance_id`.
///
/// Called from the plugin's own callback thread. Never blocks (the channel is
/// unbounded) and is a no-op before the watcher starts, so a plugin loaded in a
/// headless or test build records its ask and nothing else happens.
///
/// It does allocate — the id is copied and the send takes a node. Every ask
/// routed here must therefore be one whose own CLAP annotation says the raising
/// thread may allocate. The flag is stored before the wake, so a wake that
/// could not be sent costs a follow-up, never the record behind it.
pub fn notify_plugin_host_request(instance_id: &str, request: PluginHostRequest) {
    queue_request((instance_id.to_string(), request, 0));
}

/// Carry every ask an instance may be holding, after an unload of it was
/// cancelled.
///
/// An unload makes the instance refuse public control, and both retry rules give
/// up on a refusing instance — rightly, since an unloading one is never coming
/// back. A cancelled unload brings it back, but the asks it recorded meanwhile
/// had their wakes spent on those refused visits, and a flag with no wake behind
/// it waits until the plugin asks again. So this raises every process-wide hint
/// and replays every channel ask for `instance_id`.
///
/// Replaying is safe because every ask is a recorded flag the visit reads and
/// clears: an instance that recorded nothing has a visit that finds nothing and
/// emits nothing. Call it only after the instance accepts public control again,
/// from a control path — it allocates, so never from the audio thread.
pub(crate) fn carry_standing_asks(instance_id: &str) {
    carry_standing_asks_through(instance_id, notify_plugin_host_request);
}

pub(super) fn carry_standing_asks_through(
    instance_id: &str,
    wake: impl Fn(&str, PluginHostRequest),
) {
    signal_pending_main_thread_callback();
    signal_pending_parameter_flush();
    signal_pending_editor_resize();
    signal_pending_tail_change();
    signal_pending_latency_requery();
    wake(instance_id, PluginHostRequest::StateDirty);
    wake(instance_id, PluginHostRequest::ParametersRescan);
    wake(instance_id, PluginHostRequest::ComponentRestart);
}

fn queue_request(queued: QueuedRequest) {
    if let Some(sender) = REQUEST_SENDER.get() {
        let _ = sender.send(queued);
    }
}

/// Decide whether a follow-up that could not reach the plugin should be queued
/// again.
///
/// A wake is spent whether or not the follow-up reached the plugin, and only a
/// wake drains a recorded flag — so a failure that simply returned would lose
/// the ask for good: an edit the project is never told about, or a resize the
/// plugin was already answered `true` for. Both flags are idempotent and
/// read-and-clear, so replaying one costs nothing and can only find what is
/// still there.
///
/// Retried only while the instance still accepts public control. That is the
/// difference between a control path busy right now — the audio thread is inside
/// a block, and the next attempt finds it free — and an instance that is
/// unloading or retired, which will refuse every attempt until the budget runs
/// out and is never coming back.
pub(super) fn should_retry_follow_up(attempt: u8, control_still_allowed: bool) -> bool {
    control_still_allowed && attempt + 1 < MAX_FOLLOW_UP_ATTEMPTS
}

/// Carry one queued ask out, and say what belongs back on the queue.
///
/// The whole body of the watcher loop, with the two things it needs from a live
/// instance passed in: `carry` runs the follow-up, `control_still_allowed` reads
/// the lifecycle. Split that way so the retry can be driven to its end — a
/// failure replayed and then succeeding, and a run of failures giving up — which
/// a test cannot do against a real control lock it has no way to hold.
pub(super) fn serve_queued_request<CarryError>(
    queued: QueuedRequest,
    carry: impl FnOnce(&str, PluginHostRequest) -> Result<(), CarryError>,
    control_still_allowed: impl FnOnce() -> bool,
) -> Option<QueuedRequest> {
    let (instance_id, request, attempt) = queued;

    if carry(&instance_id, request).is_ok() {
        return None;
    }

    should_retry_follow_up(attempt, control_still_allowed()).then_some((
        instance_id,
        request,
        attempt + 1,
    ))
}

/// Decide what one state-change wake should emit.
///
/// Split out from the thread body so the emit rule is testable without a live
/// plugin or an event sink. Only a signal the backend actually gave up emits: a
/// wake whose flag another control-path visit already consumed has nothing to
/// report, and a follow-up that never reached the plugin must not claim an edit
/// it could not confirm — a fabricated dirty mark makes the project ask to be
/// saved over work the user never did.
pub fn state_dirty_payload(
    instance_id: &str,
    taken: Result<bool, PluginControlRefusal>,
) -> Option<PluginStateDirty> {
    match taken {
        Ok(true) => Some(PluginStateDirty {
            instance_id: instance_id.to_string(),
        }),
        Ok(false) => None,
        Err(error) => {
            eprintln!(
                "[Plugin] state-change follow-up failed for instance {}: {}",
                instance_id, error
            );
            None
        }
    }
}

/// Take the plugin's state-change flag and emit it, reporting whether the
/// follow-up reached the plugin at all — which is what decides a retry, and is a
/// different question from whether there was a flag to take.
pub(super) fn report_state_change(
    runtime: &SharedHostedPlugin,
    instance_id: &str,
    events: &dyn EventSink,
) -> Result<(), PluginControlRefusal> {
    let taken = runtime
        .with_control(CONTROL_TIMEOUT, |plugin| {
            Ok::<_, std::convert::Infallible>(plugin.take_state_dirty())
        })
        .map_err(PluginControlError::into_refusal);
    let reached_plugin = taken.as_ref().map(|_| ()).map_err(Clone::clone);

    if let Some(payload) = state_dirty_payload(instance_id, taken) {
        events.emit(PLUGIN_STATE_DIRTY_EVENT, payload);
    }

    reached_plugin
}

/// Carry a recorded bus or reload restart out on the UI thread.
///
/// A layout the host cannot route is not a failed follow-up: the instance
/// latches the refusal, reports it and passes its blocks dry, and asking again
/// would refuse the same layout. Only not reaching the plugin is retried.
///
/// With no UI thread registered the restart is refused and reported, and not
/// retried: no later attempt has a thread to run it on either. The plugin's flag
/// stays standing, so its next ask is carried once a thread is registered.
pub(super) fn restart_component(
    runtime: &SharedHostedPlugin,
    instance_id: &str,
    ui: Option<&dyn UiThread>,
) -> Result<(), HostRequestError> {
    let Some(ui) = ui else {
        eprintln!(
            "[Plugin] instance {instance_id} asked for a component restart, but no UI thread is \
             registered to run it on; it is not carried until the plugin asks again"
        );
        return Ok(());
    };
    // The restart reactivates the component, which must not run beside
    // `process`, so it runs under the audio access seam — but the seam is
    // claimed once the call has landed on the UI thread, not across the wait
    // for that thread to take it.
    runtime
        .with_control_on_ui_thread(CONTROL_TIMEOUT, ui, |plugin| {
            plugin.apply_component_restart()
        })
        .map(|_routed_or_refused| ())
        .map_err(HostRequestError::from)
}

/// Start the watcher thread. Idempotent: a second call is ignored, so the sender
/// installed by the first `start` stays the one the host callbacks reach.
pub fn start(events: Arc<dyn EventSink>, engine_plugins: EnginePlugins) {
    let (sender, receiver) = channel::<QueuedRequest>();
    if REQUEST_SENDER.set(sender).is_err() {
        return;
    }

    let spawned = std::thread::Builder::new()
        .name("plugin-host-requests".to_string())
        .spawn(move || serve_wakes_and_hints(&receiver, &engine_plugins, &*events));

    if let Err(error) = spawned {
        eprintln!(
            "[Plugin] failed to start the plugin host request watcher: {}",
            error
        );
    }
}

/// The watcher thread's whole loop.
///
/// The hint is checked after every pass, not only when the channel is idle: a
/// plugin marking its state dirty on every edit keeps the channel busy, and a
/// timeout-only check would starve every `on_main_thread` call behind it. A
/// disconnect ends the loop only after that pass's check, so an ask standing
/// when the channel closes is still served. The static sender is never
/// dropped, so in the process the loop never ends.
pub(super) fn serve_wakes_and_hints(
    receiver: &Receiver<QueuedRequest>,
    engine_plugins: &EnginePlugins,
    events: &dyn EventSink,
) {
    let mut pending_rescans = HashMap::new();
    loop {
        let disconnected = match receiver.recv_timeout(MAIN_THREAD_CALLBACK_POLL) {
            Ok(queued) => {
                let prior_owner = if queued.1 == PluginHostRequest::ParametersRescan {
                    runtime_for_instance(engine_plugins, &queued.0, "parameter rescan")
                } else {
                    None
                };
                let id = queued.0.clone();
                if let Some((id, runtime)) = serve_channel_wake(queued, engine_plugins, events) {
                    let pending = pending_rescans
                        .entry(id)
                        .or_insert_with(|| PendingRescan::new(Arc::clone(&runtime)));
                    if !pending.runtime.ptr_eq(&Arc::downgrade(&runtime)) {
                        *pending = PendingRescan::new(runtime);
                    }
                } else if let Some(owner) = prior_owner {
                    if pending_rescans
                        .get(&id)
                        .is_some_and(|pending| pending.runtime.ptr_eq(&Arc::downgrade(&owner)))
                    {
                        pending_rescans.remove(&id);
                    }
                }
                false
            }
            Err(RecvTimeoutError::Timeout) => false,
            Err(RecvTimeoutError::Disconnected) => true,
        };

        service_pending_rescans(&mut pending_rescans, engine_plugins, events, Instant::now());

        if take_pending_main_thread_callback_signal() {
            service_pending_main_thread_callbacks(engine_plugins);
        }

        if disconnected {
            break;
        }
    }
}

/// A rescan that could not reach its UI thread. The runtime identity fences
/// retries against an unload and replacement under the same instance id.
pub(super) struct PendingRescan {
    runtime: std::sync::Weak<SharedHostedPlugin>,
    pub(super) next_attempt: Instant,
    pub(super) delay: Duration,
}

impl PendingRescan {
    pub(super) fn new(runtime: Arc<SharedHostedPlugin>) -> Self {
        Self {
            runtime: Arc::downgrade(&runtime),
            next_attempt: Instant::now() + MAIN_THREAD_CALLBACK_POLL,
            delay: MAIN_THREAD_CALLBACK_POLL,
        }
    }

    fn defer(&mut self, now: Instant) {
        self.delay = (self.delay * 2).min(Duration::from_millis(512));
        self.next_attempt = now + self.delay;
    }
}

pub(super) fn service_pending_rescans(
    pending: &mut HashMap<String, PendingRescan>,
    engine_plugins: &EnginePlugins,
    events: &dyn EventSink,
    now: Instant,
) {
    pending.retain(|id, request| {
        let Some(current) = runtime_for_instance(engine_plugins, id, "parameter rescan retry")
        else {
            return false;
        };
        if !request.runtime.ptr_eq(&Arc::downgrade(&current))
            || current.ensure_public_control_allowed().is_err()
        {
            return false;
        }
        if now < request.next_attempt {
            return true;
        }
        if carry_request(
            &current,
            id,
            PluginHostRequest::ParametersRescan,
            engine_plugins,
            events,
        )
        .is_ok()
        {
            return false;
        }
        request.defer(now.max(Instant::now()));
        true
    });
}

/// Carry one channel wake out. A refused rescan is returned for timed retry.
pub(super) fn serve_channel_wake(
    queued: QueuedRequest,
    engine_plugins: &EnginePlugins,
    events: &dyn EventSink,
) -> Option<(String, Arc<SharedHostedPlugin>)> {
    let runtime = runtime_for_instance(engine_plugins, &queued.0, "plugin host request")?;

    if queued.1 == PluginHostRequest::ParametersRescan {
        if carry_request(&runtime, &queued.0, queued.1, engine_plugins, events).is_err()
            && runtime.ensure_public_control_allowed().is_ok()
        {
            return Some((queued.0, runtime));
        }
        return None;
    }

    let again = serve_queued_request(
        queued,
        |instance_id, request| {
            carry_request(&runtime, instance_id, request, engine_plugins, events)
        },
        || runtime.ensure_public_control_allowed().is_ok(),
    );

    if let Some(queued) = again {
        queue_request(queued);
    }
    None
}

/// Carry one ask out to the follow-up that answers it.
pub(super) fn carry_request(
    runtime: &Arc<SharedHostedPlugin>,
    instance_id: &str,
    request: PluginHostRequest,
    engine_plugins: &EnginePlugins,
    events: &dyn EventSink,
) -> Result<(), HostRequestError> {
    match request {
        PluginHostRequest::StateDirty => {
            report_state_change(runtime, instance_id, events).map_err(HostRequestError::from)
        }
        PluginHostRequest::ParametersRescan => {
            let Some(ui) = registered_ui_thread() else {
                return Err(HostRequestError::UiThread(UiThreadError::Shell(
                    "No UI thread registered for parameter rescan".to_string(),
                )));
            };
            rescan_parameters(runtime, instance_id, engine_plugins, events, ui.as_ref())
        }
        PluginHostRequest::ComponentRestart => {
            restart_component(runtime, instance_id, registered_ui_thread().as_deref())
        }
    }
}
