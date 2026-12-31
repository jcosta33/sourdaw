//! Push path for the asks a hosted plugin makes from inside its own callbacks.
//!
//! A plugin reports that its own state changed by calling
//! `clap_host_state.mark_dirty()`, announces that its parameter contract
//! moved by calling `clap_host_params.rescan()`, and asks the host to call
//! `on_main_thread` on it via `clap_host.request_callback()`. Inside any of
//! them the host may touch neither the project nor re-enter the plugin, so
//! the backend records the ask and wakes this watcher.
//!
//! The watcher is a dedicated non-RT thread that waits on its channel and
//! carries each follow-up out through the `SharedHostedPlugin` control seam: a
//! recorded state change becomes a `plugin-state-dirty` event the project's
//! dirty tracking listens for, and a rescan re-enumerates the parameter
//! contract and becomes `plugin-parameters-rescanned`. Between channel wakes it
//! checks the main-thread callback hint on a short interval, and a raised hint
//! becomes the `on_main_thread` plugin call itself, made for every engine-owned
//! instance with an ask recorded, on the registered UI thread. The hint names
//! no instance, so the sweep asks each one.
//!
//! ## What may be routed through this wake
//!
//! The channel wake allocates: it copies the instance id and takes a channel
//! node. So an ask belongs on it only if the thread a plugin may raise it on is
//! one that may allocate — and CLAP does not supply that wholesale, it is a
//! check each ask must be made against by its own annotation. `mark_dirty` and
//! `params.rescan` are `[main-thread]` and pass it. `request_callback`,
//! `params.request_flush` and `gui.request_resize` are `[thread-safe]`, so a
//! plugin may raise any of them from inside `process()`; all three fail the
//! check and never touch the channel, being recorded as a flag or a size slot
//! plus a process-wide hint. This watcher's sweep answers `request_callback`'s
//! hint; the parameter-event drain answers the other two.
//! (`request_restart` is `[thread-safe]` the same way; its hint is serviced by
//! the latency watcher.)
//!
//! A VST3 `restartComponent` asking for a bus change or a reload is routed
//! here too: the plugin raises it on the UI thread, which may allocate, and
//! the restart it asks for is carried back to the UI thread from here, because
//! every lifecycle call in it is one the format makes there. A change of
//! parameter titles or MIDI controller assignments takes the same route with
//! no lifecycle call, because reading the controller again belongs to that
//! thread too.
//!
//! This watcher serves engine-owned instances only, which is where the wake is
//! installed. An instance the native engine never took records a state change
//! nothing reads. That mode processes no audio at all — it is what a session
//! runs in when the engine failed to start — so an edit made in it has no take
//! to be saved with. Its editor asks are another matter: the editor drain visits
//! the command-owned store too, so its resize, show and hide are answered.

use crate::events::{EventSink, EventSinkExt};
use crate::host::native_bridge::{
    merge_parameter_text, PluginControlError, PluginControlRefusal, SharedHostedPlugin,
    PARAMETER_TEXT_BUDGET,
};
use crate::host::plugin_editor_asks::{EditorWindowThread, EDITOR_DRAIN_HOP_DEADLINE};
use crate::host::ui_thread::{UiThread, UiThreadError};
use crate::host::{
    all_editor_runtimes, all_engine_runtimes, retry_unreached_instance, runtime_for_instance,
    CommandPlugins, EditorDrainRetry,
};
use crate::state::EnginePluginInstanceData;
use daw_plugin_host::{
    signal_pending_editor_resize, signal_pending_latency_requery,
    signal_pending_main_thread_callback, signal_pending_parameter_flush,
    signal_pending_tail_change, take_pending_main_thread_callback_signal, AudioPlugin,
    HostedPluginRuntime, PluginFormat, PluginHostRequest,
};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

/// Wire event name. The TS listener mirrors this string verbatim — never rename.
pub const PLUGIN_STATE_DIRTY_EVENT: &str = "plugin-state-dirty";

/// Wire event name. The TS listener mirrors this string verbatim — never rename.
pub const PLUGIN_PARAMETERS_RESCANNED_EVENT: &str = "plugin-parameters-rescanned";

/// How long a follow-up may wait for the RT path to release the plugin. Matches
/// the timeout every other control-path command uses.
const CONTROL_TIMEOUT: Duration = Duration::from_secs(2);

/// How long applying one editor resize may wait for the audio thread to release
/// an instance.
///
/// Sized for the audio thread holding the seam for the length of a block, not
/// for a plugin command of unbounded duration — the same reasoning, and the same
/// figure, as the flush and tail legs of the drain tick this runs on: that tick
/// also feeds every plugin's knob edits to the renderer, so one instance
/// mid-`open_gui` must not hold it. An instance this could not get into raises
/// the hint again for the next tick instead.
const DRAIN_CONTROL_TIMEOUT: Duration = Duration::from_millis(50);

/// How long the watcher waits on its channel before checking the main-thread
/// callback hint. The channel answers instantly whatever this is, so the
/// interval bounds only how long a plugin's `request_callback` waits for its
/// `on_main_thread` call. One display frame, the parameter drain's own tick: a
/// host's main loop is what CLAP has the plugin waiting on, and a plugin parks
/// editor updates on this ask, so a longer wait is a visibly late editor.
const MAIN_THREAD_CALLBACK_POLL: Duration = Duration::from_millis(16);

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

/// Payload of `plugin-parameters-rescanned`. snake_case on the wire, matching
/// the other plugin DTOs.
///
/// It names the instance and nothing else, for the same reason the re-read
/// happens through the existing command: the parameter list has exactly one wire
/// shape, and a second copy carried on this event could disagree with it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PluginParametersRescanned {
    pub instance_id: String,
}

/// How many times one ask may be carried out. Small on purpose: the retries
/// exist for a control path momentarily held by the audio thread, and each one
/// already waits [`CONTROL_TIMEOUT`] before it gives up.
const MAX_FOLLOW_UP_ATTEMPTS: u8 = 3;

/// One queued ask: which instance made it, what it was, and how many times it
/// has already been carried to the plugin.
type QueuedRequest = (String, PluginHostRequest, u8);

/// Set once, when the watcher thread starts. `None` until then.
static REQUEST_SENDER: OnceLock<Sender<QueuedRequest>> = OnceLock::new();

type EnginePlugins = Arc<Mutex<HashMap<String, EnginePluginInstanceData>>>;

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

fn carry_standing_asks_through(instance_id: &str, wake: impl Fn(&str, PluginHostRequest)) {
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
/// Why a follow-up did not reach the plugin, which is what decides a retry.
#[derive(Debug, Clone, PartialEq, Eq)]
enum HostRequestError {
    /// The control path refused the visit.
    Refused(PluginControlRefusal),
    /// The UI thread hop for a component restart did not run.
    UiThread(UiThreadError),
}

impl std::fmt::Display for HostRequestError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(refusal) => refusal.fmt(formatter),
            Self::UiThread(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for HostRequestError {}

impl From<PluginControlRefusal> for HostRequestError {
    fn from(refusal: PluginControlRefusal) -> Self {
        Self::Refused(refusal)
    }
}

impl From<PluginControlError<UiThreadError>> for HostRequestError {
    fn from(error: PluginControlError<UiThreadError>) -> Self {
        match error {
            PluginControlError::Refused(refusal) => Self::Refused(refusal),
            PluginControlError::Operation(error) => Self::UiThread(error),
        }
    }
}

fn should_retry_follow_up(attempt: u8, control_still_allowed: bool) -> bool {
    control_still_allowed && attempt + 1 < MAX_FOLLOW_UP_ATTEMPTS
}

/// Carry one queued ask out, and say what belongs back on the queue.
///
/// The whole body of the watcher loop, with the two things it needs from a live
/// instance passed in: `carry` runs the follow-up, `control_still_allowed` reads
/// the lifecycle. Split that way so the retry can be driven to its end — a
/// failure replayed and then succeeding, and a run of failures giving up — which
/// a test cannot do against a real control lock it has no way to hold.
fn serve_queued_request<CarryError>(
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

/// Apply the editor sizes plugins asked for, at the window seams their editors
/// are drawn into.
///
/// Called from the parameter-event drain's tick, once it has taken the hint the
/// recording side raised. The hint names no instance — it cannot, because
/// `gui.request_resize` is `[thread-safe]` and may be raised from the audio
/// thread — so this visits every instance an editor can be open on, dormant
/// ones included, and lets each backend
/// answer for itself: [`AudioPlugin::apply_pending_editor_resize`] takes the
/// newest recorded size and moves the host window, and an instance with nothing
/// recorded applies nothing.
///
/// Nothing is emitted: the answer to a resize is the window changing size, and
/// the frontend neither asked for it nor owns that window.
///
/// Coalescing is newest-wins: the recorded slot holds one size, so a burst of
/// asks leaves the last one standing. The recorded ask survives a visit that
/// could not reach the plugin, and an instance still accepting public control
/// raises the hint again for the next tick; that retry is unbounded while the
/// instance lives, which is the flush and tail legs' rule, and costs nothing
/// once the ask is applied because taking the slot cleared it.
pub fn apply_pending_editor_resizes(
    engine_plugins: &EnginePlugins,
    command_plugins: &CommandPlugins,
) {
    let runtimes = all_editor_runtimes(
        engine_plugins,
        command_plugins,
        "editor resize",
        signal_pending_editor_resize,
    );
    RESIZE_RETRY.forget_absent(&runtimes);
    for (instance_id, runtime) in runtimes.iter() {
        if !RESIZE_RETRY.admits(instance_id, signal_pending_editor_resize) {
            continue;
        }
        match apply_instance_resize(runtime) {
            Ok(()) => RESIZE_RETRY.reached(instance_id),
            Err(error) => {
                RESIZE_RETRY.unreached(runtime, instance_id, &error, signal_pending_editor_resize)
            }
        }
    }
}

/// The resize drain's retry rule.
static RESIZE_RETRY: EditorDrainRetry = EditorDrainRetry::new("editor resize");

#[cfg(test)]
pub(crate) fn resize_retry() -> &'static EditorDrainRetry {
    &RESIZE_RETRY
}

/// Apply one instance's pending resize where its window lives.
///
/// Moving the window waits for the window server's answer on the shell's
/// thread, so the apply is carried there — bounded by the drain's hop budget,
/// with the audio access seam claimed only once it has landed. A resize the hop
/// never ran stays recorded for the retry. An instance with a resizer and no
/// window to carry it to applies it in place; only a test installs one.
fn apply_instance_resize(
    runtime: &SharedHostedPlugin,
) -> Result<(), PluginControlError<UiThreadError>> {
    let visit = runtime.try_control_visit()?;
    let window = visit.with_seam(DRAIN_CONTROL_TIMEOUT, |plugin| {
        Ok::<_, UiThreadError>(plugin.editor_window_with_pending_resize())
    })?;
    let Some(window) = window else {
        return visit
            .with_seam(DRAIN_CONTROL_TIMEOUT, |plugin| {
                Ok::<_, UiThreadError>(plugin.apply_pending_editor_resize())
            })
            .map(drop);
    };
    visit
        .on_ui_thread_within(
            &EditorWindowThread(window),
            EDITOR_DRAIN_HOP_DEADLINE,
            DRAIN_CONTROL_TIMEOUT,
            |plugin| plugin.apply_pending_editor_resize(),
        )
        .map(drop)
}

/// Re-enumerate the plugin's parameters and tell the frontend its metadata moved.
///
/// The plugin calls `clap_host_params.rescan()` after it renames, rescales or
/// re-declares a control — a preset load is the usual cause — and the host's
/// cached list is what the automation menu and lane range resolution read. The
/// re-enumeration happens here, on the control path, because reading a
/// parameter contract is `[main-thread]` in CLAP and this is the only thread
/// that may.
///
/// The event names the instance and nothing else: the frontend re-reads the
/// list through the command it already has, so one parameter DTO stays on the
/// wire rather than two that can disagree.
fn rescan_parameters(
    runtime: &Arc<SharedHostedPlugin>,
    instance_id: &str,
    engine_plugins: &EnginePlugins,
    events: &dyn EventSink,
    ui: &dyn UiThread,
) -> Result<(), HostRequestError> {
    let visit = runtime.control_visit()?;
    let owner = Arc::clone(runtime);
    let rescanned = visit
        .on_ui_thread_within(
            ui,
            EDITOR_DRAIN_HOP_DEADLINE,
            CONTROL_TIMEOUT,
            move |plugin| {
                if !plugin.take_parameters_rescan() {
                    return None;
                }
                let pending_ids = if plugin.format() == PluginFormat::Clap {
                    owner.pending_parameter_ids()
                } else {
                    HashSet::new()
                };
                Some((plugin.get_parameters(), pending_ids))
            },
        )
        .map_err(HostRequestError::from)?;

    if let Some((mut parameters, pending_ids)) = rescanned {
        // Audio may drain after enumeration; a newer host write must wait
        // until this snapshot's values have reached the cache.
        cache_parameters(
            engine_plugins,
            instance_id,
            runtime,
            &mut parameters,
            &pending_ids,
        );
        drop(visit);

        runtime.fill_parameter_text_on_ui_thread(&mut parameters, PARAMETER_TEXT_BUDGET, ui);
        cache_parameter_text(engine_plugins, instance_id, runtime, &parameters);
        let current = runtime_for_instance(engine_plugins, instance_id, "parameter rescan");
        if current
            .as_deref()
            .is_some_and(|current| std::ptr::eq(current, runtime.as_ref()))
        {
            events.emit(
                PLUGIN_PARAMETERS_RESCANNED_EVENT,
                PluginParametersRescanned {
                    instance_id: instance_id.to_string(),
                },
            );
        }
    }

    Ok(())
}

/// Decide what one rescan wake should publish and cache.
///
/// Split out from the follow-up so the rule is testable without a live plugin
/// or an event sink. Only a re-enumeration that actually happened publishes: a
/// wake whose flag another visit already consumed has nothing to report, and a
/// follow-up that never reached the plugin must not replace the cached contract
/// with one it could not read — the automation menu would then offer names and
/// ranges out of nowhere.
pub fn rescanned_parameters(
    instance_id: &str,
    rescanned: Result<Option<Vec<daw_plugin_host::PluginParameter>>, PluginControlRefusal>,
) -> Option<Vec<daw_plugin_host::PluginParameter>> {
    match rescanned {
        Ok(parameters) => parameters,
        Err(error) => {
            eprintln!(
                "[Plugin] parameter rescan failed for instance {}: {}",
                instance_id, error
            );
            None
        }
    }
}

/// Refresh the contract, retaining accepted writable values while CLAP still
/// owes their delivery to the processor.
///
/// A miss is ordinary — the instance unloaded between the re-enumeration and
/// this write — and a poisoned lock is reported once rather than panicking a
/// watcher every other instance still depends on.
fn cache_parameters(
    engine_plugins: &EnginePlugins,
    instance_id: &str,
    runtime: &SharedHostedPlugin,
    parameters: &mut [daw_plugin_host::PluginParameter],
    pending_ids: &HashSet<u32>,
) {
    let Ok(mut guard) = engine_plugins.lock() else {
        eprintln!(
            "[Plugin] parameter rescan failed to lock engine_plugins for instance {instance_id}"
        );
        return;
    };
    let Some(instance) = guard.get_mut(instance_id) else {
        return;
    };
    if !std::ptr::eq(&*instance.runtime, runtime) {
        return;
    }

    if !pending_ids.is_empty() {
        let writable_values: HashMap<_, _> = instance
            .parameters
            .iter()
            .filter(|parameter| !parameter.is_read_only && pending_ids.contains(&parameter.id))
            .map(|parameter| (parameter.id, parameter.value))
            .collect();

        for parameter in parameters.iter_mut() {
            if parameter.is_read_only {
                continue;
            }
            if let Some(value) = writable_values.get(&parameter.id) {
                parameter.value = *value;
                parameter.display_text = None;
            }
        }
    }

    instance.parameters = parameters.to_vec();
}

/// Merge the text a pass read into the cached list, where the cached value is
/// still the one the text was read for.
///
/// An unload+reload during the text pass leaves a different runtime under the
/// same id; text read from the runtime that is gone is not that record's text.
fn cache_parameter_text(
    engine_plugins: &EnginePlugins,
    instance_id: &str,
    runtime: &SharedHostedPlugin,
    texted: &[daw_plugin_host::PluginParameter],
) {
    let Ok(mut guard) = engine_plugins.lock() else {
        eprintln!(
            "[Plugin] parameter text failed to lock engine_plugins for instance {instance_id}"
        );
        return;
    };
    if let Some(instance) = guard.get_mut(instance_id) {
        if std::ptr::eq(&*instance.runtime, runtime) {
            merge_parameter_text(&mut instance.parameters, texted);
        }
    }
}

/// Carry pending CLAP callbacks to the registered UI thread. Requests share a
/// hint because they can arrive on the audio thread without allocating an id.
fn service_pending_main_thread_callbacks(engine_plugins: &EnginePlugins) {
    let Some(ui) = registered_ui_thread() else {
        signal_pending_main_thread_callback();
        return;
    };

    for (instance_id, runtime) in all_engine_runtimes(engine_plugins, "main-thread callback") {
        match visit_main_thread_callback(&runtime, instance_id.clone(), engine_plugins, &ui) {
            Ok(true) => signal_pending_main_thread_callback(),
            Ok(false) => {}
            Err(error) => retry_unreached_instance(
                &runtime,
                &instance_id,
                "main-thread callback",
                &error,
                signal_pending_main_thread_callback,
            ),
        }
    }
}

fn visit_main_thread_callback(
    runtime: &Arc<SharedHostedPlugin>,
    instance_id: String,
    engine_plugins: &EnginePlugins,
    ui: &Arc<dyn UiThread>,
) -> Result<bool, PluginControlError<UiThreadError>> {
    let deadline = Instant::now() + DRAIN_CONTROL_TIMEOUT;
    let visit = runtime.try_control_visit()?;
    let remaining = deadline.saturating_duration_since(Instant::now());
    let pending = visit.with_seam(remaining, |plugin| {
        Ok::<_, UiThreadError>(plugin.has_pending_main_thread_callback())
    })?;
    if !pending {
        return Ok(false);
    }

    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Ok(true);
    }

    let expected_ui = Arc::clone(ui);
    let owner = Arc::clone(runtime);
    let instances = Arc::clone(engine_plugins);
    visit.on_ui_thread_within(ui.as_ref(), remaining, remaining, move |plugin| {
        let callback = {
            let Ok(registered) = UI_THREAD.try_read() else {
                return true;
            };
            if !registered
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, &expected_ui))
            {
                return true;
            }
            let Ok(instances) = instances.try_lock() else {
                return true;
            };
            match instances.get(&instance_id) {
                Some(entry) if Arc::ptr_eq(&entry.runtime, &owner) => {}
                Some(_) => return true,
                None => return false,
            }
            if owner.ensure_public_control_allowed().is_err() {
                return false;
            }
            // Unload withdraws the owner under this same registry lock.
            plugin.claim_main_thread_callback()
        };
        if let Some(callback) = callback {
            callback();
        }
        false
    })
}

/// Take the plugin's state-change flag and emit it, reporting whether the
/// follow-up reached the plugin at all — which is what decides a retry, and is a
/// different question from whether there was a flag to take.
fn report_state_change(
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

/// The shell's UI thread, once it has registered its window host.
///
/// A VST3 component restart is a sequence of host-to-plugin lifecycle calls —
/// `setActive`, `getBusInfo`, `setBusArrangements`, `setupProcessing` — and the
/// format makes every one of them on the UI thread. This watcher is not that
/// thread, so it carries the restart there through the same lending seam the
/// editor commands use.
static UI_THREAD: RwLock<Option<Arc<dyn UiThread>>> = RwLock::new(None);

/// Name the thread a plugin's restarts are carried to — bus, reload and
/// latency alike. The shell's window host is that thread; registering a later
/// one replaces the first.
pub fn use_ui_thread(ui: Arc<dyn UiThread>) {
    *UI_THREAD
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(ui);
}

pub(crate) fn registered_ui_thread() -> Option<Arc<dyn UiThread>> {
    UI_THREAD
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// Check a UI registration without parking the shell thread.
pub(crate) fn is_registered_ui_thread(ui: &Arc<dyn UiThread>) -> Result<bool, ()> {
    let registered = UI_THREAD.try_read().map_err(|_| ())?;
    Ok(registered
        .as_ref()
        .is_some_and(|current| Arc::ptr_eq(current, ui)))
}

#[cfg(test)]
static UI_THREAD_TEST_LOCK: Mutex<()> = Mutex::new(());

#[cfg(test)]
pub(crate) struct RegisteredUiGuard {
    previous: Option<Arc<dyn UiThread>>,
    _guard: std::sync::MutexGuard<'static, ()>,
}

#[cfg(test)]
impl Drop for RegisteredUiGuard {
    fn drop(&mut self) {
        *UI_THREAD
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = self.previous.take();
    }
}

#[cfg(test)]
pub(crate) fn registered_ui_thread_guard(ui: Option<Arc<dyn UiThread>>) -> RegisteredUiGuard {
    let guard = UI_THREAD_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let previous = std::mem::replace(
        &mut *UI_THREAD
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()),
        ui,
    );
    RegisteredUiGuard {
        previous,
        _guard: guard,
    }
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
fn restart_component(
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
fn serve_wakes_and_hints(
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
struct PendingRescan {
    runtime: std::sync::Weak<SharedHostedPlugin>,
    next_attempt: Instant,
    delay: Duration,
}

impl PendingRescan {
    fn new(runtime: Arc<SharedHostedPlugin>) -> Self {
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

fn service_pending_rescans(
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
fn serve_channel_wake(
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
fn carry_request(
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

#[cfg(test)]
mod tests {
    use super::*;
    use daw_engine::timeline::DeviceKind;
    use daw_plugin_host::ClapWrapper;

    mod rescan_enumeration_replacement;
    mod rescan_pending_values;

    /// A UI thread that is never the caller's, and runs what it is handed
    /// inline while counting it.
    #[derive(Default)]
    struct CountingUiThread {
        lent: std::sync::atomic::AtomicUsize,
    }

    impl UiThread for CountingUiThread {
        fn is_ui_thread(&self) -> bool {
            false
        }

        fn run_on_ui_thread(
            &self,
            task: &Arc<crate::host::ui_thread::UiThreadTask>,
        ) -> Result<(), UiThreadError> {
            self.lent.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            task.run();
            Ok(())
        }
    }

    #[test]
    fn a_component_restart_is_carried_to_the_ui_thread() {
        let wrapper =
            ClapWrapper::new_engine_owned_command_fixture("Restart Fixture", vec![], false);
        let runtime = SharedHostedPlugin::new(wrapper.into());
        let ui = CountingUiThread::default();

        assert_eq!(restart_component(&runtime, "inst-1", Some(&ui)), Ok(()));

        assert_eq!(
            ui.lent.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "the restart runs on the UI thread, never on the watcher"
        );
    }

    #[test]
    fn a_component_restart_wake_reaches_the_registered_ui_thread() {
        let ui = Arc::new(CountingUiThread::default());
        let _registered = registered_ui_thread_guard(None);
        use_ui_thread(Arc::clone(&ui) as Arc<dyn UiThread>);
        let (engine_plugins, runtime) = rescan_fixture(vec![], false);
        let events = RecordingEventSink::default();

        assert_eq!(
            carry_request(
                &runtime,
                "inst-1",
                PluginHostRequest::ComponentRestart,
                &engine_plugins,
                &events,
            ),
            Ok(())
        );
        assert_eq!(
            ui.lent.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "the wake carries the restart to the thread the shell registered"
        );
    }

    /// The refused wake runs nothing, so the plugin's ask is still standing for
    /// the next one; a restart run on the calling thread would have consumed it.
    #[test]
    fn a_component_restart_wake_with_no_ui_thread_registered_is_refused_not_parked() {
        let _registered = registered_ui_thread_guard(None);
        let bundle = InstalledVst3::create("component-restart-no-ui");
        let runtime = Arc::new(restart_asking_vst3(&bundle));
        let engine_plugins: EnginePlugins = Arc::new(Mutex::new(HashMap::new()));
        let events = RecordingEventSink::default();

        let again = serve_queued_request(
            ("inst-1".to_string(), PluginHostRequest::ComponentRestart, 0),
            |instance_id, request| {
                carry_request(&runtime, instance_id, request, &engine_plugins, &events)
            },
            || runtime.ensure_public_control_allowed().is_ok(),
        );
        assert_eq!(
            again, None,
            "an ask no thread can carry is reported once, not queued to spin"
        );
        assert_eq!(
            runtime.with_control(CONTROL_TIMEOUT, |plugin| plugin
                .apply_component_restart()
                .map_err(|error| error.to_string())),
            Ok(true),
            "the refused wake ran nothing, so the plugin's ask is still standing"
        );
    }

    /// A UI thread that announces each task it is handed and holds it until
    /// the test lets it run: a shell busy with something else.
    struct ParkingUiThread {
        posted: Mutex<std::sync::mpsc::Sender<()>>,
        release: Mutex<std::sync::mpsc::Receiver<()>>,
    }

    impl UiThread for ParkingUiThread {
        fn is_ui_thread(&self) -> bool {
            false
        }

        fn run_on_ui_thread(
            &self,
            task: &Arc<crate::host::ui_thread::UiThreadTask>,
        ) -> Result<(), UiThreadError> {
            let _ = self.posted.lock().expect("posted channel").send(());
            let _ = self.release.lock().expect("release channel").recv();
            task.run();
            Ok(())
        }
    }

    /// On the VST3 restart path, the restart reactivates the component, so it
    /// runs excluding `process` — but only once it has landed on the UI
    /// thread. While the shell has not taken it, the plugin's blocks are served.
    #[test]
    fn a_component_restart_waiting_for_the_ui_thread_leaves_the_audio_seam_free() {
        let bundle = InstalledVst3::create("component-restart-parked");
        let runtime = restart_asking_vst3(&bundle);
        let (posted, was_posted) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel();
        let ui = ParkingUiThread {
            posted: Mutex::new(posted),
            release: Mutex::new(released),
        };

        let (free, restarted) = std::thread::scope(|scope| {
            let restarting = scope.spawn(|| restart_component(&runtime, "inst-1", Some(&ui)));
            was_posted
                .recv_timeout(Duration::from_secs(10))
                .expect("the restart must be handed to the UI thread");
            let free = runtime.try_claim_control().is_some();
            release.send(()).expect("the UI thread is parked");
            (
                free,
                restarting.join().expect("the restart should not panic"),
            )
        });

        assert!(
            free,
            "the audio thread must be able to claim the plugin while its restart waits for the \
             UI thread"
        );
        assert_eq!(restarted, Ok(()));
        assert_eq!(
            runtime.with_control(CONTROL_TIMEOUT, |plugin| plugin
                .apply_component_restart()
                .map_err(|error| error.to_string())),
            Ok(false),
            "the restart ran once the UI thread took it, so no ask is left standing"
        );
    }

    /// The harness's reconfiguring VST3 class, which has widened its output and
    /// asked for a `kIoChanged` restart the host has not yet carried out.
    fn restart_asking_vst3(bundle: &InstalledVst3) -> SharedHostedPlugin {
        let descriptor_id = daw_plugin_host::vst3_class_id::format_class_id(
            &sourdaw_harness_fx::VST3_RECONFIGURING_CLASS_ID,
        );
        let mut wrapper = daw_plugin_host::Vst3Wrapper::new(&bundle.path, &descriptor_id, 48_000.0)
            .expect("the reconfiguring VST3 class loads");
        wrapper.set_parameter(sourdaw_harness_fx::WIDEN_OUTPUT_PARAM_ID, 1.0);
        SharedHostedPlugin::new(wrapper.into())
    }

    /// The harness cdylib this test binary's build produced, installed as a
    /// `.vst3` bundle in a fresh temp directory torn down on drop.
    struct InstalledVst3 {
        root: std::path::PathBuf,
        path: std::path::PathBuf,
    }

    impl InstalledVst3 {
        fn create(test_name: &str) -> Self {
            let unique = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|elapsed| elapsed.as_nanos())
                .unwrap_or_default();
            let root = std::env::temp_dir().join(format!(
                "sourdaw-requests-{test_name}-{}-{unique}",
                std::process::id()
            ));
            let path = root.join("HarnessFx.vst3");
            let module = vst3_module_path(&path);
            std::fs::create_dir_all(module.parent().expect("the module path has a parent"))
                .expect("the bundle directories are created");
            std::fs::copy(built_harness_cdylib(), &module)
                .expect("the harness cdylib copies into the bundle");
            if cfg!(target_os = "macos") {
                std::fs::write(path.join("Contents").join("Info.plist"), HARNESS_INFO_PLIST)
                    .expect("the bundle's Info.plist is written");
            }
            Self { root, path }
        }
    }

    impl Drop for InstalledVst3 {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn built_harness_cdylib() -> std::path::PathBuf {
        let file_name = if cfg!(target_os = "macos") {
            "libsourdaw_harness_fx.dylib"
        } else if cfg!(target_os = "windows") {
            "sourdaw_harness_fx.dll"
        } else {
            "libsourdaw_harness_fx.so"
        };
        let test_binary = std::env::current_exe().expect("the test binary path resolves");
        let deps_dir = test_binary
            .parent()
            .expect("the test binary lives in a deps directory");
        let in_deps = deps_dir.join(file_name);
        if in_deps.exists() {
            return in_deps;
        }
        deps_dir
            .parent()
            .expect("the deps directory lives in a profile directory")
            .join(file_name)
    }

    #[cfg(target_os = "macos")]
    fn vst3_module_path(bundle: &std::path::Path) -> std::path::PathBuf {
        daw_plugin_host::vst3_module::macos_executable_path(bundle).expect("a macOS bundle layout")
    }

    #[cfg(target_os = "windows")]
    fn vst3_module_path(bundle: &std::path::Path) -> std::path::PathBuf {
        daw_plugin_host::vst3_module::windows_module_paths(bundle, std::env::consts::ARCH)
            .expect("a Windows bundle layout")
            .remove(0)
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    fn vst3_module_path(bundle: &std::path::Path) -> std::path::PathBuf {
        daw_plugin_host::vst3_module::linux_module_path(bundle, std::env::consts::ARCH)
            .expect("a Linux bundle layout")
            .expect("the VST3 layout names this architecture")
    }

    const HARNESS_INFO_PLIST: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key>
    <string>HarnessFx</string>
    <key>CFBundleIdentifier</key>
    <string>com.sourdaw.harness-fx</string>
    <key>CFBundlePackageType</key>
    <string>BNDL</string>
</dict>
</plist>
"#;

    fn timed_out() -> PluginControlRefusal {
        PluginControlRefusal::TimedOut {
            plugin: "fixture".to_string(),
        }
    }

    #[test]
    fn a_recorded_state_change_becomes_an_event_naming_the_instance() {
        assert_eq!(
            state_dirty_payload("inst-1", Ok(true)),
            Some(PluginStateDirty {
                instance_id: "inst-1".to_string(),
            })
        );
    }

    /// The wake and the flag are separate by construction, so a duplicate wake —
    /// or one whose flag another control-path visit already consumed — arrives
    /// with nothing behind it.
    #[test]
    fn a_wake_with_no_recorded_signal_emits_nothing() {
        assert_eq!(state_dirty_payload("inst-1", Ok(false)), None);
    }

    #[test]
    fn a_failed_follow_up_emits_nothing_rather_than_a_dirty_mark_it_cannot_confirm() {
        assert_eq!(
            state_dirty_payload("inst-1", Err(timed_out())),
            None,
            "a failed follow-up must not ask the user to save work the plugin never reported"
        );
    }

    #[test]
    fn the_payload_serialises_with_the_snake_case_wire_name_the_frontend_reads() {
        let json = serde_json::to_string(&PluginStateDirty {
            instance_id: "inst-7".to_string(),
        })
        .expect("payload serialises");

        assert_eq!(json, r#"{"instance_id":"inst-7"}"#);
    }

    /// The wake is spent by the attempt that failed, and only a wake drains the
    /// flag — so without the replay the signal behind it is gone for good.
    #[test]
    fn a_follow_up_that_could_not_reach_a_live_plugin_is_carried_back_to_the_queue() {
        assert!(should_retry_follow_up(0, true));
    }

    /// The retries are for a control path held right now. A refusal is a
    /// lifecycle state, identical on every attempt, so replaying against it only
    /// spends the budget.
    #[test]
    fn a_follow_up_for_an_instance_that_refuses_control_is_not_retried() {
        let wrapper =
            ClapWrapper::new_engine_owned_command_fixture("Request Fixture", vec![], true);
        let runtime: SharedHostedPlugin = SharedHostedPlugin::new(wrapper.into());
        runtime.begin_unload();

        assert!(!should_retry_follow_up(
            0,
            runtime.ensure_public_control_allowed().is_ok()
        ));
    }

    /// Drive the watcher's own loop over a local queue, with a follow-up that
    /// fails `failures` times before it succeeds. Returns how many times the
    /// follow-up actually ran — one per pass, so it counts the replays too.
    fn drive_queue_until_settled(failures: usize) -> usize {
        let mut queue = vec![("inst-1".to_string(), PluginHostRequest::StateDirty, 0u8)];
        let mut carried = 0usize;

        while let Some(queued) = queue.pop() {
            let again = serve_queued_request(
                queued,
                |_, _| {
                    carried += 1;
                    if carried <= failures {
                        return Err("Timed out waiting for plugin control access".to_string());
                    }
                    Ok(())
                },
                || true,
            );

            if let Some(queued) = again {
                queue.push(queued);
            }
        }

        carried
    }

    /// The signal behind a failed follow-up is still recorded, so the ask has to
    /// run again — and actually reach the plugin when it does.
    #[test]
    fn a_replayed_ask_runs_again_and_settles_once_it_reaches_the_plugin() {
        assert_eq!(
            drive_queue_until_settled(1),
            2,
            "one failure must be followed by exactly one more run, which succeeds"
        );
    }

    /// The replays are bounded, or an instance whose control path never frees up
    /// would spin the watcher for the life of the process and starve every other
    /// instance's asks behind it.
    #[test]
    fn a_follow_up_that_keeps_failing_stops_at_the_attempt_budget() {
        assert_eq!(
            drive_queue_until_settled(usize::MAX),
            usize::from(MAX_FOLLOW_UP_ATTEMPTS),
            "a never-succeeding ask runs exactly the budget and then stops"
        );
    }

    /// A follow-up that reached the plugin is finished, whatever it found there:
    /// re-queueing a success would replay it forever.
    #[test]
    fn a_follow_up_that_reached_the_plugin_is_not_queued_again() {
        assert_eq!(drive_queue_until_settled(0), 1);
    }

    #[test]
    fn replaying_one_ask_stops_at_the_attempt_budget() {
        assert!(
            should_retry_follow_up(MAX_FOLLOW_UP_ATTEMPTS - 2, true),
            "the budget must allow more than the first attempt"
        );
        assert!(!should_retry_follow_up(MAX_FOLLOW_UP_ATTEMPTS - 1, true));
    }

    fn fixture_parameter(id: u32) -> daw_plugin_host::PluginParameter {
        daw_plugin_host::PluginParameter {
            id,
            name: "Cutoff".to_string(),
            value: 0.5,
            default_value: 0.5,
            min_value: 0.0,
            max_value: 1.0,
            unit: None,
            is_automatable: true,
            display_text: None,
            step_count: 0,
            is_list: false,
            is_read_only: false,
        }
    }

    /// `PluginParameter` carries no `PartialEq`, so the identity the caller
    /// actually caches — the parameter ids, in order — is what these compare.
    fn published_ids(published: Option<Vec<daw_plugin_host::PluginParameter>>) -> Option<Vec<u32>> {
        published.map(|parameters| {
            parameters
                .into_iter()
                .map(|parameter| parameter.id)
                .collect()
        })
    }

    #[test]
    fn a_rescan_that_read_the_plugin_publishes_the_list_it_read() {
        assert_eq!(
            published_ids(rescanned_parameters(
                "inst-1",
                Ok(Some(vec![fixture_parameter(3)]))
            )),
            Some(vec![3])
        );
    }

    /// The wake and the flag are separate by construction, so a duplicate wake —
    /// or one whose flag another control-path visit already consumed — arrives
    /// with nothing behind it.
    #[test]
    fn a_rescan_wake_with_no_recorded_flag_publishes_nothing() {
        assert_eq!(
            published_ids(rescanned_parameters("inst-1", Ok(None))),
            None
        );
    }

    /// Caching a list the host could not read would have the automation menu
    /// offer names and ranges no plugin ever reported.
    #[test]
    fn a_failed_rescan_leaves_the_cached_contract_standing() {
        assert_eq!(
            published_ids(rescanned_parameters("inst-1", Err(timed_out()))),
            None,
            "a failed re-enumeration must not replace a contract it could not read"
        );
    }

    #[derive(Default)]
    struct RecordingEventSink {
        events: Mutex<Vec<(String, serde_json::Value)>>,
    }

    impl RecordingEventSink {
        fn events(&self) -> Vec<(String, serde_json::Value)> {
            self.events.lock().expect("event log").clone()
        }
    }

    impl EventSink for RecordingEventSink {
        fn emit_json(&self, event: &str, payload: serde_json::Value) {
            self.events
                .lock()
                .expect("event log")
                .push((event.to_string(), payload));
        }
    }

    /// One engine-owned instance in a real map, holding a fixture that reports
    /// `parameters` and has already raised `clap_host_params.rescan()` if
    /// `asked_for_a_rescan`.
    fn rescan_fixture(
        parameters: Vec<daw_plugin_host::PluginParameter>,
        asked_for_a_rescan: bool,
    ) -> (EnginePlugins, Arc<SharedHostedPlugin>) {
        rescan_fixture_observing(parameters, asked_for_a_rescan, None)
    }

    fn rescan_fixture_observing(
        parameters: Vec<daw_plugin_host::PluginParameter>,
        asked_for_a_rescan: bool,
        observe_vendor_calls: Option<Box<dyn Fn() + Send + Sync>>,
    ) -> (EnginePlugins, Arc<SharedHostedPlugin>) {
        let mut wrapper =
            ClapWrapper::new_engine_owned_command_fixture("Rescan Fixture", vec![], false);
        wrapper.set_engine_owned_command_fixture_parameters(parameters);
        if let Some(observe) = observe_vendor_calls {
            wrapper.observe_engine_owned_command_fixture_vendor_calls(observe);
        }
        if asked_for_a_rescan {
            wrapper
                .engine_owned_command_fixture_host_state()
                .mark_parameters_rescan();
        }

        let runtime = Arc::new(SharedHostedPlugin::new(wrapper.into()));
        let mut map = HashMap::new();
        map.insert(
            "inst-1".to_string(),
            EnginePluginInstanceData {
                engine_plugin_id: 11,
                runtime: Arc::clone(&runtime),
                name: "Rescan Fixture".to_string(),
                parameters: vec![fixture_parameter(1)],
                has_gui: false,
                chain_kind: DeviceKind::Effect,
                parameter_events: None,
                load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
            },
        );

        (Arc::new(Mutex::new(map)), runtime)
    }

    fn cached_ids(engine_plugins: &EnginePlugins, instance_id: &str) -> Vec<u32> {
        engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .get(instance_id)
            .expect("the instance is in the map")
            .parameters
            .iter()
            .map(|parameter| parameter.id)
            .collect()
    }

    #[test]
    fn a_rescan_wake_calls_the_vendor_on_the_registered_ui_thread() {
        use crate::host::plugin_window::testing::DedicatedUiWindowHost;
        let ui = Arc::new(DedicatedUiWindowHost::start());
        let _registered = registered_ui_thread_guard(Some(Arc::clone(&ui) as Arc<dyn UiThread>));
        let calls = Arc::new(Mutex::new(Vec::new()));
        let observed = Arc::clone(&calls);
        let mut parameter = fixture_parameter(3);
        parameter.display_text = Some("2.50 kHz".to_string());
        let (plugins, _) = rescan_fixture_observing(
            vec![parameter],
            true,
            Some(Box::new(move || {
                observed
                    .lock()
                    .expect("vendor calls")
                    .push(std::thread::current().id());
            })),
        );
        let events = Arc::new(RecordingEventSink::default());
        let worker_plugins = Arc::clone(&plugins);
        let worker_events = Arc::clone(&events);
        let worker = std::thread::spawn(move || {
            serve_channel_wake(
                ("inst-1".to_string(), PluginHostRequest::ParametersRescan, 0),
                &worker_plugins,
                worker_events.as_ref(),
            );
            std::thread::current().id()
        });
        let worker_id = worker.join().expect("watcher completes");
        assert_eq!(cached_ids(&plugins, "inst-1"), vec![3]);
        let guard = plugins.lock().expect("plugins");
        assert_eq!(
            guard["inst-1"].parameters[0].display_text.as_deref(),
            Some("2.50 kHz")
        );
        drop(guard);
        assert_eq!(events.events().len(), 1);
        let calls = calls.lock().expect("vendor calls");
        assert_eq!(calls.len(), 2);
        assert_ne!(worker_id, ui.thread_id);
        assert_eq!(
            calls.as_slice(),
            &[ui.thread_id, ui.thread_id],
            "enumeration and text must run on the UI thread"
        );
    }

    #[test]
    fn a_pending_rescan_resumes_when_the_ui_returns() {
        use crate::host::plugin_window::testing::DedicatedUiWindowHost;
        let _registered = registered_ui_thread_guard(None);
        let (plugins, runtime) = rescan_fixture(vec![fixture_parameter(3)], true);
        let events = RecordingEventSink::default();
        let (id, owner) = serve_channel_wake(
            ("inst-1".to_string(), PluginHostRequest::ParametersRescan, 0),
            &plugins,
            &events,
        )
        .expect("the unavailable UI leaves a retry");
        let mut pending = HashMap::from([(id, PendingRescan::new(owner))]);
        let due = pending["inst-1"].next_attempt;
        service_pending_rescans(&mut pending, &plugins, &events, due);
        assert!(pending["inst-1"].next_attempt > due);
        assert!(events.events().is_empty());

        let ui = Arc::new(DedicatedUiWindowHost::start());
        use_ui_thread(ui as Arc<dyn UiThread>);
        let due = pending["inst-1"].next_attempt;
        service_pending_rescans(&mut pending, &plugins, &events, due);
        assert!(pending.is_empty());
        assert_eq!(cached_ids(&plugins, "inst-1"), vec![3]);
        assert_eq!(events.events().len(), 1);
        assert!(runtime
            .with_control(CONTROL_TIMEOUT, |plugin| {
                Ok::<_, std::convert::Infallible>(!plugin.take_parameters_rescan())
            })
            .expect("control is available"));
    }

    struct UnpumpedUiThread {
        queue: crate::host::ui_thread::PostedUiThread,
        posted: Mutex<std::sync::mpsc::Sender<Duration>>,
    }

    impl UiThread for UnpumpedUiThread {
        fn is_ui_thread(&self) -> bool {
            false
        }

        fn run_on_ui_thread(
            &self,
            task: &Arc<crate::host::ui_thread::UiThreadTask>,
        ) -> Result<(), UiThreadError> {
            self.run_on_ui_thread_within(task, CONTROL_TIMEOUT)
        }

        fn run_on_ui_thread_within(
            &self,
            task: &Arc<crate::host::ui_thread::UiThreadTask>,
            deadline: Duration,
        ) -> Result<(), UiThreadError> {
            self.queue.post_and_wait_within(task, deadline, || {
                self.posted
                    .lock()
                    .expect("posted")
                    .send(deadline)
                    .expect("announce post");
                Ok(())
            })
        }
    }

    #[test]
    fn an_unpumped_rescan_withdraws_before_other_watcher_work_and_resumes() {
        use crate::host::plugin_window::testing::DedicatedUiWindowHost;
        let (posted, received) = std::sync::mpsc::channel();
        let ui = Arc::new(UnpumpedUiThread {
            queue: crate::host::ui_thread::PostedUiThread::new(CONTROL_TIMEOUT),
            posted: Mutex::new(posted),
        });
        let _registered = registered_ui_thread_guard(Some(Arc::clone(&ui) as Arc<dyn UiThread>));
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observed = Arc::clone(&calls);
        let (plugins, _) = rescan_fixture_observing(
            vec![fixture_parameter(3)],
            true,
            Some(Box::new(move || {
                observed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            })),
        );
        let events = RecordingEventSink::default();
        let (id, runtime) = serve_channel_wake(
            ("inst-1".to_string(), PluginHostRequest::ParametersRescan, 0),
            &plugins,
            &events,
        )
        .expect("un*pumped UI withdraws the request");
        assert_eq!(
            received.try_recv().expect("the UI accepted the task"),
            EDITOR_DRAIN_HOP_DEADLINE
        );
        let mut pending = HashMap::from([(id, PendingRescan::new(runtime))]);
        let wrapper = ClapWrapper::new_engine_owned_command_fixture("Dirty Fixture", vec![], false);
        wrapper
            .engine_owned_command_fixture_host_state()
            .mark_state_dirty();
        let (other, _) = rescan_fixture(vec![], false);
        let mut record = other
            .lock()
            .expect("other")
            .remove("inst-1")
            .expect("record");
        record.runtime = Arc::new(SharedHostedPlugin::new(wrapper.into()));
        plugins
            .lock()
            .expect("plugins")
            .insert("inst-2".to_string(), record);
        serve_channel_wake(
            ("inst-2".to_string(), PluginHostRequest::StateDirty, 0),
            &plugins,
            &events,
        );
        let dirty = vec![(
            PLUGIN_STATE_DIRTY_EVENT.to_string(),
            serde_json::json!({"instance_id": "inst-2"}),
        )];
        assert_eq!(events.events(), dirty);
        ui.queue.drain();
        let stale_start = Instant::now() - Duration::from_secs(1);
        pending.get_mut("inst-1").expect("pending").next_attempt = stale_start;
        let before_retry = Instant::now();
        service_pending_rescans(&mut pending, &plugins, &events, stale_start);
        let request = &pending["inst-1"];
        assert!(request.next_attempt >= before_retry + request.delay);
        ui.queue.drain();
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert_eq!(cached_ids(&plugins, "inst-1"), vec![1]);
        assert_eq!(events.events(), dirty);

        use_ui_thread(Arc::new(DedicatedUiWindowHost::start()));
        let due = pending["inst-1"].next_attempt;
        service_pending_rescans(&mut pending, &plugins, &events, due);
        assert!(pending.is_empty());
        assert_eq!(cached_ids(&plugins, "inst-1"), vec![3]);
        assert_eq!(
            events.events(),
            vec![
                dirty[0].clone(),
                (
                    PLUGIN_PARAMETERS_RESCANNED_EVENT.to_string(),
                    serde_json::json!({"instance_id": "inst-1"})
                ),
            ]
        );
    }

    struct WithdrawingUiThread;

    impl UiThread for WithdrawingUiThread {
        fn is_ui_thread(&self) -> bool {
            false
        }

        fn run_on_ui_thread(
            &self,
            _task: &Arc<crate::host::ui_thread::UiThreadTask>,
        ) -> Result<(), UiThreadError> {
            Err(UiThreadError::NotRunInTime)
        }
    }

    #[test]
    fn a_withdrawn_rescan_resumes_on_the_next_ui_visit() {
        use crate::host::plugin_window::testing::DedicatedUiWindowHost;
        let _registered = registered_ui_thread_guard(Some(Arc::new(WithdrawingUiThread)));
        let (plugins, _) = rescan_fixture(vec![fixture_parameter(3)], true);
        let events = RecordingEventSink::default();
        let (id, owner) = serve_channel_wake(
            ("inst-1".to_string(), PluginHostRequest::ParametersRescan, 0),
            &plugins,
            &events,
        )
        .expect("withdrawn UI leaves a retry");
        let mut pending = HashMap::from([(id, PendingRescan::new(owner))]);
        assert!(events.events().is_empty());
        use_ui_thread(Arc::new(DedicatedUiWindowHost::start()));
        let due = pending["inst-1"].next_attempt;
        service_pending_rescans(&mut pending, &plugins, &events, due);
        assert!(pending.is_empty());
        assert_eq!(cached_ids(&plugins, "inst-1"), vec![3]);
        assert_eq!(events.events().len(), 1);
    }

    #[test]
    fn a_pending_rescan_does_not_visit_a_replacement_runtime() {
        let (plugins, runtime) = rescan_fixture(vec![fixture_parameter(3)], true);
        let (replacement, replacement_runtime) = rescan_fixture(vec![fixture_parameter(4)], true);
        let replacement = replacement
            .lock()
            .expect("replacement")
            .remove("inst-1")
            .expect("record");
        plugins
            .lock()
            .expect("plugins")
            .insert("inst-1".to_string(), replacement);
        runtime.retire();
        let mut pending = HashMap::from([("inst-1".to_string(), PendingRescan::new(runtime))]);
        let events = RecordingEventSink::default();
        let due = pending["inst-1"].next_attempt;
        service_pending_rescans(&mut pending, &plugins, &events, due);
        assert!(pending.is_empty());
        assert!(events.events().is_empty());
        assert!(replacement_runtime
            .with_control(CONTROL_TIMEOUT, |plugin| {
                Ok::<_, std::convert::Infallible>(plugin.take_parameters_rescan())
            })
            .expect("replacement remains live"));
    }

    #[test]
    fn a_rescan_without_a_ui_thread_leaves_the_request_pending() {
        let _registered = registered_ui_thread_guard(None);
        let (plugins, runtime) = rescan_fixture(vec![fixture_parameter(3)], true);
        let events = RecordingEventSink::default();

        assert!(carry_request(
            &runtime,
            "inst-1",
            PluginHostRequest::ParametersRescan,
            &plugins,
            &events
        )
        .is_err());
        assert!(runtime
            .with_control(CONTROL_TIMEOUT, |plugin| {
                Ok::<_, std::convert::Infallible>(plugin.take_parameters_rescan())
            })
            .expect("control is available"));
        assert_eq!(cached_ids(&plugins, "inst-1"), vec![1]);
        assert!(events.events().is_empty());
    }

    #[test]
    fn a_rescan_wake_without_a_request_does_not_call_the_vendor() {
        use crate::host::plugin_window::testing::DedicatedUiWindowHost;
        let ui = Arc::new(DedicatedUiWindowHost::start());
        let _registered = registered_ui_thread_guard(Some(ui as Arc<dyn UiThread>));
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observed = Arc::clone(&calls);
        let (plugins, _) = rescan_fixture_observing(
            vec![fixture_parameter(3)],
            false,
            Some(Box::new(move || {
                observed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            })),
        );
        let events = RecordingEventSink::default();
        serve_channel_wake(
            ("inst-1".to_string(), PluginHostRequest::ParametersRescan, 0),
            &plugins,
            &events,
        );
        assert_eq!(cached_ids(&plugins, "inst-1"), vec![1]);
        assert!(events.events().is_empty());
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    /// The cached list is what the automation menu and lane range resolution
    /// read, so a rescan that published its event without replacing the cache
    /// would leave every caller on the contract the plugin just abandoned.
    #[test]
    fn a_rescan_replaces_the_cached_contract_and_tells_the_frontend_to_re_read_it() {
        let (engine_plugins, runtime) = rescan_fixture(vec![fixture_parameter(3)], true);
        let sink = RecordingEventSink::default();

        assert!(rescan_parameters(
            &runtime,
            "inst-1",
            &engine_plugins,
            &sink,
            &CountingUiThread::default()
        )
        .is_ok());

        assert_eq!(cached_ids(&engine_plugins, "inst-1"), vec![3]);
        assert_eq!(
            sink.events(),
            vec![(
                PLUGIN_PARAMETERS_RESCANNED_EVENT.to_string(),
                serde_json::json!({ "instance_id": "inst-1" }),
            )]
        );
    }

    /// The cached list is what the frontend re-reads after the rescan event, and
    /// an enumeration never carries text, so the rescan has to ask the plugin
    /// for it before caching.
    #[test]
    fn a_rescan_caches_the_contract_with_the_plugins_text() {
        let mut shaped = fixture_parameter(3);
        shaped.display_text = Some("2.50 kHz".to_string());
        let (engine_plugins, runtime) = rescan_fixture(vec![shaped], true);
        let sink = RecordingEventSink::default();

        assert!(rescan_parameters(
            &runtime,
            "inst-1",
            &engine_plugins,
            &sink,
            &CountingUiThread::default()
        )
        .is_ok());

        let cached_text: Vec<Option<String>> = engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .get("inst-1")
            .expect("the instance is in the map")
            .parameters
            .iter()
            .map(|parameter| parameter.display_text.clone())
            .collect();
        assert_eq!(cached_text, vec![Some("2.50 kHz".to_string())]);
    }

    /// The rescan's text pass blocks inside its first text read, a parameter
    /// write lands in the cache, and the pass is released. The write is newer
    /// than the contract the pass was reading, and its text is not the new
    /// value's.
    #[test]
    fn a_rescan_keeps_a_parameter_write_that_lands_during_its_text_pass() {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counting = Arc::clone(&calls);
        let (started, text_read_started) = std::sync::mpsc::channel::<()>();
        let (go, text_read_may_finish) = std::sync::mpsc::channel::<()>();
        let started = Mutex::new(started);
        let text_read_may_finish = Mutex::new(text_read_may_finish);
        let mut shaped = fixture_parameter(3);
        shaped.display_text = Some("2.50 kHz".to_string());
        let (engine_plugins, runtime) = rescan_fixture_observing(
            vec![shaped],
            true,
            Some(Box::new(move || {
                // Call 0 is the enumeration, 1 the first text read.
                if counting.fetch_add(1, std::sync::atomic::Ordering::SeqCst) != 1 {
                    return;
                }
                started
                    .lock()
                    .expect("the started channel is free")
                    .send(())
                    .expect("the test thread awaits the text read");
                text_read_may_finish
                    .lock()
                    .expect("the go channel is free")
                    .recv()
                    .expect("the test thread releases the text read");
            })),
        );
        let sink = Arc::new(RecordingEventSink::default());

        let rescanning = (
            Arc::clone(&runtime),
            Arc::clone(&engine_plugins),
            Arc::clone(&sink),
        );
        let rescan = std::thread::spawn(move || {
            let (runtime, engine_plugins, sink) = rescanning;
            rescan_parameters(
                &runtime,
                "inst-1",
                &engine_plugins,
                sink.as_ref(),
                &CountingUiThread::default(),
            )
        });
        text_read_started
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("the rescan reaches its text pass");
        {
            let mut guard = engine_plugins.lock().expect("engine_plugins lock");
            go.send(()).expect("the text read awaits its release");
            let instance = guard.get_mut("inst-1").expect("the instance is in the map");
            instance.parameters[0].value = 0.9;
            instance.parameters[0].display_text = None;
        }
        assert!(rescan.join().expect("the rescan must not panic").is_ok());

        let cached: Vec<(f64, Option<String>)> = engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .get("inst-1")
            .expect("the instance is in the map")
            .parameters
            .iter()
            .map(|parameter| (parameter.value, parameter.display_text.clone()))
            .collect();
        assert_eq!(
            cached,
            vec![(0.9, None)],
            "a write during the text pass keeps its value and takes no text read for the old one"
        );
    }

    /// The frontend re-reads the list when the rescan event arrives, so the
    /// event must not go out while the text pass is still reading: that first
    /// re-read would find no text. The pass is parked at its first text read,
    /// no event may have been emitted, and releasing it emits exactly one.
    #[test]
    fn a_rescan_emits_its_event_only_after_its_text_pass() {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counting = Arc::clone(&calls);
        let (started, text_read_started) = std::sync::mpsc::channel::<()>();
        let (go, text_read_may_finish) = std::sync::mpsc::channel::<()>();
        let started = Mutex::new(started);
        let text_read_may_finish = Mutex::new(text_read_may_finish);
        let mut shaped = fixture_parameter(3);
        shaped.display_text = Some("2.50 kHz".to_string());
        let (engine_plugins, runtime) = rescan_fixture_observing(
            vec![shaped],
            true,
            Some(Box::new(move || {
                // Call 0 is the enumeration, 1 the first text read.
                if counting.fetch_add(1, std::sync::atomic::Ordering::SeqCst) != 1 {
                    return;
                }
                started
                    .lock()
                    .expect("the started channel is free")
                    .send(())
                    .expect("the test thread awaits the text read");
                text_read_may_finish
                    .lock()
                    .expect("the go channel is free")
                    .recv()
                    .expect("the test thread releases the text read");
            })),
        );
        let sink = Arc::new(RecordingEventSink::default());

        let rescanning = (
            Arc::clone(&runtime),
            Arc::clone(&engine_plugins),
            Arc::clone(&sink),
        );
        let rescan = std::thread::spawn(move || {
            let (runtime, engine_plugins, sink) = rescanning;
            rescan_parameters(
                &runtime,
                "inst-1",
                &engine_plugins,
                sink.as_ref(),
                &CountingUiThread::default(),
            )
        });
        text_read_started
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("the rescan reaches its text pass");
        let events_during_the_pass = sink.events();
        go.send(()).expect("the text read awaits its release");
        assert!(rescan.join().expect("the rescan must not panic").is_ok());

        assert_eq!(
            events_during_the_pass,
            Vec::new(),
            "no event goes out while the text pass is still reading"
        );
        assert_eq!(sink.events().len(), 1, "the event follows the text pass");
    }

    /// The rescan's text pass blocks inside its first text read. A rescan means
    /// the plugin may have renamed or rescaled its controls, so the text cached
    /// for an entry whose value is unchanged is suspect and is not carried
    /// into the cache while the pass runs.
    #[test]
    fn a_rescan_does_not_carry_the_cached_text_of_an_unchanged_value_during_its_text_pass() {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counting = Arc::clone(&calls);
        let (started, text_read_started) = std::sync::mpsc::channel::<()>();
        let (go, text_read_may_finish) = std::sync::mpsc::channel::<()>();
        let started = Mutex::new(started);
        let text_read_may_finish = Mutex::new(text_read_may_finish);
        let mut shaped = fixture_parameter(3);
        shaped.display_text = Some("2.50 kHz".to_string());
        let (engine_plugins, runtime) = rescan_fixture_observing(
            vec![shaped],
            true,
            Some(Box::new(move || {
                // Call 0 is the enumeration, 1 the first text read.
                if counting.fetch_add(1, std::sync::atomic::Ordering::SeqCst) != 1 {
                    return;
                }
                started
                    .lock()
                    .expect("the started channel is free")
                    .send(())
                    .expect("the test thread awaits the text read");
                text_read_may_finish
                    .lock()
                    .expect("the go channel is free")
                    .recv()
                    .expect("the test thread releases the text read");
            })),
        );
        {
            let mut guard = engine_plugins.lock().expect("engine_plugins lock");
            let instance = guard.get_mut("inst-1").expect("the instance is in the map");
            let mut seeded = fixture_parameter(3);
            seeded.display_text = Some("old text".to_string());
            instance.parameters = vec![seeded];
        }
        let sink = Arc::new(RecordingEventSink::default());

        let rescanning = (
            Arc::clone(&runtime),
            Arc::clone(&engine_plugins),
            Arc::clone(&sink),
        );
        let rescan = std::thread::spawn(move || {
            let (runtime, engine_plugins, sink) = rescanning;
            rescan_parameters(
                &runtime,
                "inst-1",
                &engine_plugins,
                sink.as_ref(),
                &CountingUiThread::default(),
            )
        });
        text_read_started
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("the rescan reaches its text pass");
        let during_the_pass: Vec<Option<String>> = engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .get("inst-1")
            .expect("the instance is in the map")
            .parameters
            .iter()
            .map(|parameter| parameter.display_text.clone())
            .collect();
        go.send(()).expect("the text read awaits its release");
        assert!(rescan.join().expect("the rescan must not panic").is_ok());

        assert_eq!(
            during_the_pass,
            vec![None],
            "a rescanned contract is cached without the text of the one it replaced"
        );
    }

    /// The rescan's text pass blocks inside its first text read, the instance
    /// is unloaded and reloaded under the same id, and the pass is released.
    /// The new record holds a different runtime, so text read from the old one
    /// must not land on it even though the parameter id and value match.
    #[test]
    fn a_rescan_text_pass_does_not_text_a_record_reloaded_under_the_same_id() {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counting = Arc::clone(&calls);
        let (started, text_read_started) = std::sync::mpsc::channel::<()>();
        let (go, text_read_may_finish) = std::sync::mpsc::channel::<()>();
        let started = Mutex::new(started);
        let text_read_may_finish = Mutex::new(text_read_may_finish);
        let mut shaped = fixture_parameter(3);
        shaped.display_text = Some("2.50 kHz".to_string());
        let (engine_plugins, runtime) = rescan_fixture_observing(
            vec![shaped],
            true,
            Some(Box::new(move || {
                // Call 0 is the enumeration, 1 the first text read.
                if counting.fetch_add(1, std::sync::atomic::Ordering::SeqCst) != 1 {
                    return;
                }
                started
                    .lock()
                    .expect("the started channel is free")
                    .send(())
                    .expect("the test thread awaits the text read");
                text_read_may_finish
                    .lock()
                    .expect("the go channel is free")
                    .recv()
                    .expect("the test thread releases the text read");
            })),
        );
        let sink = Arc::new(RecordingEventSink::default());

        let rescanning = (
            Arc::clone(&runtime),
            Arc::clone(&engine_plugins),
            Arc::clone(&sink),
        );
        let rescan = std::thread::spawn(move || {
            let (runtime, engine_plugins, sink) = rescanning;
            rescan_parameters(
                &runtime,
                "inst-1",
                &engine_plugins,
                sink.as_ref(),
                &CountingUiThread::default(),
            )
        });
        text_read_started
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("the rescan reaches its text pass");
        let mut reloaded_wrapper =
            ClapWrapper::new_engine_owned_command_fixture("Reloaded Fixture", vec![], false);
        reloaded_wrapper.set_engine_owned_command_fixture_parameters(vec![fixture_parameter(3)]);
        let reloaded_parameters = reloaded_wrapper.get_parameters();
        let reloaded_runtime = Arc::new(SharedHostedPlugin::new(reloaded_wrapper.into()));
        {
            let mut guard = engine_plugins.lock().expect("engine_plugins lock");
            go.send(()).expect("the text read awaits its release");
            guard.remove("inst-1");
            guard.insert(
                "inst-1".to_string(),
                EnginePluginInstanceData {
                    engine_plugin_id: 12,
                    runtime: Arc::clone(&reloaded_runtime),
                    name: "Reloaded Fixture".to_string(),
                    parameters: reloaded_parameters,
                    has_gui: false,
                    chain_kind: DeviceKind::Effect,
                    parameter_events: None,
                    load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
                },
            );
        }
        assert!(rescan.join().expect("the rescan must not panic").is_ok());

        let guard = engine_plugins.lock().expect("engine_plugins lock");
        let record = guard.get("inst-1").expect("the instance is in the map");
        assert!(Arc::ptr_eq(&record.runtime, &reloaded_runtime));
        let cached_text: Vec<Option<String>> = record
            .parameters
            .iter()
            .map(|parameter| parameter.display_text.clone())
            .collect();
        assert_eq!(
            cached_text,
            vec![None],
            "text read from the unloaded runtime must not land on the reloaded record"
        );
    }

    /// A wake whose flag another visit already consumed must leave both alone: a
    /// re-read nobody asked for would replace the cache on every duplicate wake
    /// and have the frontend re-fetch for no change.
    #[test]
    fn a_rescan_wake_with_no_flag_behind_it_leaves_the_cache_and_the_frontend_alone() {
        let (engine_plugins, runtime) = rescan_fixture(vec![fixture_parameter(3)], false);
        let sink = RecordingEventSink::default();

        assert!(rescan_parameters(
            &runtime,
            "inst-1",
            &engine_plugins,
            &sink,
            &CountingUiThread::default()
        )
        .is_ok());

        assert_eq!(cached_ids(&engine_plugins, "inst-1"), vec![1]);
        assert_eq!(sink.events(), Vec::new());
    }

    #[test]
    fn the_rescan_payload_serialises_with_the_snake_case_wire_name_the_frontend_reads() {
        let json = serde_json::to_string(&PluginParametersRescanned {
            instance_id: "inst-7".to_string(),
        })
        .expect("payload serialises");

        assert_eq!(json, r#"{"instance_id":"inst-7"}"#);
    }

    /// The hints are process-wide, so every test here that raises one, sweeps on
    /// it or asserts it takes the shared guard first.
    fn main_thread_callback_hint_guard() -> std::sync::MutexGuard<'static, ()> {
        crate::host::hint_test_support::guard()
    }

    /// One engine-owned instance in a real map, whose fixture has already
    /// raised `clap_host.request_callback` exactly as a plugin's own callback
    /// would: flag recorded, process-wide hint raised.
    fn main_thread_callback_fixture() -> (EnginePlugins, Arc<SharedHostedPlugin>) {
        let wrapper =
            ClapWrapper::new_engine_owned_command_fixture("Callback Fixture", vec![], false);
        wrapper
            .engine_owned_command_fixture_host_state()
            .mark_main_thread_callback_requested();

        engine_plugins_for_callback_fixture(wrapper)
    }

    fn engine_plugins_for_callback_fixture(
        wrapper: ClapWrapper,
    ) -> (EnginePlugins, Arc<SharedHostedPlugin>) {
        let entry = callback_fixture_entry(wrapper, 11);
        let runtime = Arc::clone(&entry.runtime);
        let map = HashMap::from([("inst-1".to_string(), entry)]);
        (Arc::new(Mutex::new(map)), runtime)
    }

    fn callback_fixture_entry(
        wrapper: ClapWrapper,
        engine_plugin_id: usize,
    ) -> EnginePluginInstanceData {
        EnginePluginInstanceData {
            engine_plugin_id,
            runtime: Arc::new(SharedHostedPlugin::new(wrapper.into())),
            name: "Callback Fixture".to_string(),
            parameters: Vec::new(),
            has_gui: false,
            chain_kind: DeviceKind::Effect,
            parameter_events: None,
            load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
        }
    }

    /// Whether the fixture still holds an unserviced ask, read once every other
    /// handle to it has gone.
    fn ask_still_pending(engine_plugins: EnginePlugins, runtime: Arc<SharedHostedPlugin>) -> bool {
        drop(engine_plugins);
        let runtime = Arc::try_unwrap(runtime)
            .unwrap_or_else(|_| panic!("the test holds the last handle to the fixture runtime"));
        match runtime.into_inner() {
            daw_plugin_host::HostedRuntime::Clap(wrapper) => wrapper
                .engine_owned_command_fixture_host_state()
                .take_main_thread_callback_requested(),
            daw_plugin_host::HostedRuntime::Vst3(_) => {
                panic!("the VST3 backend has no command fixture")
            }
        }
    }

    /// A recorded `request_callback` ask must reach the plugin as an
    /// `on_main_thread` service through the control seam. The ask was raised
    /// before any watcher ran, so the hint it left is the only thing that can
    /// bring the sweep to it. The fixture has no plugin body to call, so the
    /// observable is the ask itself: the service visit consumes it, where a
    /// sweep that skipped the instance would leave it standing.
    #[test]
    fn a_hinted_main_thread_callback_ask_is_serviced_by_the_watcher_loop() {
        let _guard = main_thread_callback_hint_guard();
        let _registered = registered_ui_thread_guard(Some(Arc::new(
            crate::host::plugin_window::testing::DedicatedUiWindowHost::start(),
        )));
        let (engine_plugins, runtime) = main_thread_callback_fixture();
        let (sender, receiver) = channel::<QueuedRequest>();
        let sink = RecordingEventSink::default();

        // Exactly one pass of the real loop: the closed channel reports the
        // disconnect at once, the pass still services the hint the fixture's
        // ask raised, and only then does the loop end.
        drop(sender);
        serve_wakes_and_hints(&receiver, &engine_plugins, &sink);

        assert!(
            !take_pending_main_thread_callback_signal(),
            "a serviced ask raises no retry"
        );
        assert!(
            !ask_still_pending(engine_plugins, runtime),
            "the hinted ask was serviced, not left pending"
        );
    }

    #[test]
    fn coalesced_clap_callback_requests_reach_the_registered_ui_thread() {
        use crate::host::plugin_window::testing::DedicatedUiWindowHost;
        use std::thread;

        let _hint_guard = main_thread_callback_hint_guard();
        let ui = Arc::new(DedicatedUiWindowHost::start());
        let _registered = registered_ui_thread_guard(Some(Arc::clone(&ui) as Arc<dyn UiThread>));
        let mut wrapper =
            ClapWrapper::new_engine_owned_command_fixture("Callback Fixture", vec![], false);
        let calls = wrapper.install_engine_owned_command_fixture_callback_witness();
        let (engine_plugins, runtime) = engine_plugins_for_callback_fixture(wrapper);

        let mut sibling =
            ClapWrapper::new_engine_owned_command_fixture("Callback Fixture", vec![], false);
        let sibling_calls = sibling.install_engine_owned_command_fixture_callback_witness();
        engine_plugins
            .lock()
            .expect("engine plugins")
            .insert("inst-2".to_string(), callback_fixture_entry(sibling, 12));

        let sink = RecordingEventSink::default();

        let (watcher_id, requester_id) = thread::scope(|scope| {
            let (sender, receiver) = channel::<QueuedRequest>();
            drop(sender);

            let (control_done, control_observed) = channel();
            let (requests_done, requests_raised) = channel();
            let engine_plugins = &engine_plugins;
            let sink = &sink;
            let watcher = thread::Builder::new()
                .name("clap-callback-watcher".to_string())
                .spawn_scoped(scope, move || {
                    serve_wakes_and_hints(&receiver, engine_plugins, sink);
                    control_done.send(()).expect("control pass observer");
                    if requests_raised.recv().is_ok() {
                        serve_wakes_and_hints(&receiver, engine_plugins, sink);
                    }
                    thread::current().id()
                })
                .expect("spawn callback watcher");

            control_observed.recv().expect("no-request watcher pass");
            assert!(calls.lock().expect("callback calls").is_empty());
            assert!(sibling_calls.lock().expect("sibling calls").is_empty());

            let requester = thread::Builder::new()
                .name("clap-callback-requester".to_string())
                .spawn_scoped(scope, || {
                    runtime
                        .with_control(CONTROL_TIMEOUT, |plugin| {
                            let daw_plugin_host::HostedRuntime::Clap(wrapper) = plugin else {
                                panic!("expected the CLAP callback fixture");
                            };
                            assert!(wrapper.request_engine_owned_command_fixture_callback());
                            assert!(wrapper.request_engine_owned_command_fixture_callback());
                            Ok::<_, std::convert::Infallible>(())
                        })
                        .expect("request callbacks through the CLAP host ABI");
                    thread::current().id()
                })
                .expect("spawn callback requester");
            let requester_id = requester.join().expect("callback requester completed");
            requests_done.send(()).expect("request pass starts");
            let watcher_id = watcher.join().expect("callback watcher completed");
            (watcher_id, requester_id)
        });

        assert_ne!(requester_id, watcher_id);
        assert_ne!(requester_id, ui.thread_id);
        assert_ne!(watcher_id, ui.thread_id);
        assert_eq!(
            calls.lock().expect("callback calls").as_slice(),
            &[ui.thread_id],
            "the coalesced asks must make one CLAP on_main_thread call on the registered UI thread"
        );
        assert!(sibling_calls.lock().expect("sibling calls").is_empty());
    }

    #[test]
    fn a_main_thread_callback_waits_until_a_ui_visit_can_run() {
        use crate::host::plugin_window::testing::DedicatedUiWindowHost;

        let _hint_guard = main_thread_callback_hint_guard();
        let _registered = registered_ui_thread_guard(None);
        let mut wrapper =
            ClapWrapper::new_engine_owned_command_fixture("Callback Fixture", vec![], false);
        let calls = wrapper.install_engine_owned_command_fixture_callback_witness();
        assert!(wrapper.request_engine_owned_command_fixture_callback());
        let (engine_plugins, _) = engine_plugins_for_callback_fixture(wrapper);

        assert!(take_pending_main_thread_callback_signal());
        service_pending_main_thread_callbacks(&engine_plugins);
        assert!(calls.lock().expect("callback calls").is_empty());
        assert!(take_pending_main_thread_callback_signal());

        use_ui_thread(Arc::new(WithdrawingUiThread));
        service_pending_main_thread_callbacks(&engine_plugins);
        assert!(calls.lock().expect("callback calls").is_empty());
        assert!(take_pending_main_thread_callback_signal());

        let ui = Arc::new(DedicatedUiWindowHost::start());
        use_ui_thread(Arc::clone(&ui) as Arc<dyn UiThread>);
        service_pending_main_thread_callbacks(&engine_plugins);
        assert_eq!(
            calls.lock().expect("callback calls").as_slice(),
            &[ui.thread_id]
        );
        assert!(!take_pending_main_thread_callback_signal());
    }

    #[test]
    fn an_old_callback_visit_cannot_call_a_replaced_instance() {
        use crate::host::plugin_window::testing::DedicatedUiWindowHost;

        let _hint_guard = main_thread_callback_hint_guard();
        let ui = Arc::new(DedicatedUiWindowHost::start());
        let registered_ui = Arc::clone(&ui) as Arc<dyn UiThread>;
        let _registered = registered_ui_thread_guard(Some(Arc::clone(&registered_ui)));
        let mut old_wrapper =
            ClapWrapper::new_engine_owned_command_fixture("Callback Fixture", vec![], false);
        let old_calls = old_wrapper.install_engine_owned_command_fixture_callback_witness();
        assert!(old_wrapper.request_engine_owned_command_fixture_callback());
        let (_, old_runtime) = engine_plugins_for_callback_fixture(old_wrapper);

        let mut replacement =
            ClapWrapper::new_engine_owned_command_fixture("Callback Fixture", vec![], false);
        let replacement_calls = replacement.install_engine_owned_command_fixture_callback_witness();
        assert!(replacement.request_engine_owned_command_fixture_callback());
        let (engine_plugins, _) = engine_plugins_for_callback_fixture(replacement);

        assert!(take_pending_main_thread_callback_signal());
        let retry = visit_main_thread_callback(
            &old_runtime,
            "inst-1".to_string(),
            &engine_plugins,
            &registered_ui,
        )
        .expect("the old visit reaches the UI owner check");
        assert!(retry);
        assert!(old_calls.lock().expect("old callback calls").is_empty());
        assert!(replacement_calls
            .lock()
            .expect("replacement callback calls")
            .is_empty());

        service_pending_main_thread_callbacks(&engine_plugins);
        assert!(old_calls.lock().expect("old callback calls").is_empty());
        assert_eq!(
            replacement_calls
                .lock()
                .expect("replacement callback calls")
                .as_slice(),
            &[ui.thread_id]
        );
    }

    #[test]
    fn a_callback_landing_on_a_replaced_ui_waits_for_the_new_ui() {
        use crate::host::plugin_window::testing::DedicatedUiWindowHost;

        struct ReplaceUiBeforeLanding {
            old: DedicatedUiWindowHost,
            replacement: Arc<DedicatedUiWindowHost>,
        }

        impl UiThread for ReplaceUiBeforeLanding {
            fn is_ui_thread(&self) -> bool {
                self.old.is_ui_thread()
            }

            fn run_on_ui_thread(
                &self,
                task: &Arc<crate::host::ui_thread::UiThreadTask>,
            ) -> Result<(), UiThreadError> {
                use_ui_thread(Arc::clone(&self.replacement) as Arc<dyn UiThread>);
                self.old.run_on_ui_thread(task)
            }
        }

        let _hint_guard = main_thread_callback_hint_guard();
        let old = DedicatedUiWindowHost::start();
        let replacement = Arc::new(DedicatedUiWindowHost::start());
        assert_ne!(old.thread_id, replacement.thread_id);
        let ui: Arc<dyn UiThread> = Arc::new(ReplaceUiBeforeLanding {
            old,
            replacement: Arc::clone(&replacement),
        });
        let _registered = registered_ui_thread_guard(Some(Arc::clone(&ui)));
        let mut wrapper =
            ClapWrapper::new_engine_owned_command_fixture("Callback Fixture", vec![], false);
        let calls = wrapper.install_engine_owned_command_fixture_callback_witness();
        assert!(wrapper.request_engine_owned_command_fixture_callback());
        let (engine_plugins, runtime) = engine_plugins_for_callback_fixture(wrapper);

        assert!(take_pending_main_thread_callback_signal());
        let retry =
            visit_main_thread_callback(&runtime, "inst-1".to_string(), &engine_plugins, &ui)
                .expect("the posted visit landed on the old UI");
        assert!(retry);
        assert!(calls.lock().expect("callback calls").is_empty());

        service_pending_main_thread_callbacks(&engine_plugins);
        assert_eq!(
            calls.lock().expect("callback calls").as_slice(),
            &[replacement.thread_id]
        );
    }

    #[test]
    fn withdrawal_after_posting_keeps_the_clap_callback_pending() {
        struct UnloadBeforeLanding {
            instances: EnginePlugins,
        }

        impl UiThread for UnloadBeforeLanding {
            fn is_ui_thread(&self) -> bool {
                false
            }

            fn run_on_ui_thread(
                &self,
                task: &Arc<crate::host::ui_thread::UiThreadTask>,
            ) -> Result<(), UiThreadError> {
                {
                    let instances = self.instances.lock().expect("engine plugins");
                    instances["inst-1"].runtime.begin_unload();
                }
                task.run();
                Ok(())
            }
        }

        let _hint_guard = main_thread_callback_hint_guard();
        let mut wrapper =
            ClapWrapper::new_engine_owned_command_fixture("Callback Fixture", vec![], false);
        let calls = wrapper.install_engine_owned_command_fixture_callback_witness();
        assert!(wrapper.request_engine_owned_command_fixture_callback());
        let (engine_plugins, runtime) = engine_plugins_for_callback_fixture(wrapper);
        let ui: Arc<dyn UiThread> = Arc::new(UnloadBeforeLanding {
            instances: Arc::clone(&engine_plugins),
        });
        let registered = registered_ui_thread_guard(Some(Arc::clone(&ui)));

        assert!(take_pending_main_thread_callback_signal());
        let retry =
            visit_main_thread_callback(&runtime, "inst-1".to_string(), &engine_plugins, &ui)
                .expect("the posted visit landed after withdrawal");
        assert!(!retry);
        assert!(calls.lock().expect("callback calls").is_empty());

        drop(registered);
        drop(ui);
        assert!(ask_still_pending(engine_plugins, runtime));
    }

    /// A visit refused because another control operation holds the instance —
    /// an editor opening, a state load — must keep the ask and raise the hint
    /// again, or the ask waits until the plugin happens to ask a second time.
    #[test]
    fn a_main_thread_callback_ask_behind_a_busy_control_seam_is_kept_and_hinted_again() {
        let _guard = main_thread_callback_hint_guard();
        let _registered = registered_ui_thread_guard(Some(Arc::new(
            crate::host::plugin_window::testing::DedicatedUiWindowHost::start(),
        )));
        let (engine_plugins, runtime) = main_thread_callback_fixture();
        take_pending_main_thread_callback_signal();

        let (entered_sender, entered) = channel::<()>();
        let (release, release_receiver) = channel::<()>();
        let holder_runtime = Arc::clone(&runtime);
        let holder = std::thread::spawn(move || {
            holder_runtime
                .with_control(CONTROL_TIMEOUT, |_| {
                    entered_sender.send(()).expect("signal entry");
                    release_receiver.recv().expect("wait for release");
                    Ok::<_, String>(())
                })
                .expect("the holder reaches the control seam");
        });
        entered
            .recv()
            .expect("the holder is inside the control seam");

        service_pending_main_thread_callbacks(&engine_plugins);
        let hinted_again = take_pending_main_thread_callback_signal();

        release.send(()).expect("release the holder");
        holder.join().expect("holder thread");

        assert!(
            hinted_again,
            "a refused visit raises the hint again for the next pass"
        );
        assert!(
            ask_still_pending(engine_plugins, runtime),
            "the refused visit left the ask standing"
        );
    }

    /// An instance retired between its ask and the sweep refuses the control
    /// seam, so its plugin is never called, and the hint is not raised again for
    /// an instance that is never coming back.
    #[test]
    fn a_main_thread_callback_ask_from_a_retired_instance_is_dropped_without_a_call() {
        let _guard = main_thread_callback_hint_guard();
        let _registered = registered_ui_thread_guard(Some(Arc::new(
            crate::host::plugin_window::testing::DedicatedUiWindowHost::start(),
        )));
        let (engine_plugins, runtime) = main_thread_callback_fixture();
        runtime.begin_unload();
        take_pending_main_thread_callback_signal();

        service_pending_main_thread_callbacks(&engine_plugins);

        assert!(
            !take_pending_main_thread_callback_signal(),
            "a retired instance does not re-arm the sweep"
        );
        assert!(
            ask_still_pending(engine_plugins, runtime),
            "the retired instance's plugin was never reached"
        );
    }

    #[test]
    fn notifying_before_the_watcher_starts_is_a_no_op() {
        // The sender is only installed by `start`, which no unit test runs; this
        // asserts a plugin loaded in a headless build cannot panic on its wake.
        notify_plugin_host_request("never-started", PluginHostRequest::StateDirty);
    }

    /// An ask recorded before an unload began, whose visit the unload
    /// refused and the retry rule dropped, is carried once the unload is
    /// cancelled: the cancel replays both channel asks, and serving them reaches
    /// the plugin's recorded flag.
    #[test]
    fn a_state_change_asked_during_a_cancelled_unload_is_carried_afterwards() {
        let _guard = main_thread_callback_hint_guard();
        let wrapper = ClapWrapper::new_engine_owned_command_fixture("Dirty Fixture", vec![], false);
        wrapper
            .engine_owned_command_fixture_host_state()
            .mark_state_dirty();
        let runtime = SharedHostedPlugin::new(wrapper.into());
        let sink = RecordingEventSink::default();

        // The visit the plugin's wake bought, refused by the unload and dropped
        // by the retry rule: no event, no replay.
        runtime.begin_unload();
        let dropped = serve_queued_request(
            ("inst-1".to_string(), PluginHostRequest::StateDirty, 0),
            |instance_id, _| report_state_change(&runtime, instance_id, &sink),
            || runtime.ensure_public_control_allowed().is_ok(),
        );
        assert!(
            dropped.is_none(),
            "the retry rule gives up on an unloading instance"
        );
        assert!(sink.events.lock().expect("event log").is_empty());

        runtime.cancel_unload();
        let queued = std::cell::RefCell::new(Vec::new());
        carry_standing_asks_through("inst-1", |instance_id, request| {
            queued
                .borrow_mut()
                .push((instance_id.to_string(), request, 0u8));
        });

        for ask in queued.into_inner() {
            serve_queued_request(
                ask,
                |instance_id, request| match request {
                    PluginHostRequest::StateDirty => {
                        report_state_change(&runtime, instance_id, &sink)
                    }
                    PluginHostRequest::ParametersRescan | PluginHostRequest::ComponentRestart => {
                        Ok(())
                    }
                },
                || true,
            );
        }

        assert_eq!(
            sink.events.lock().expect("event log").len(),
            1,
            "the standing state-change ask must reach the project after the cancel"
        );
    }

    /// The replay is every channel ask, and it is every hint: an instance may be
    /// holding any of them, and a hint the cancel left down is an ask nothing
    /// carries.
    #[test]
    fn carrying_standing_asks_replays_every_channel_ask_and_raises_every_hint() {
        let _guard = main_thread_callback_hint_guard();
        let replayed = std::cell::RefCell::new(Vec::new());

        carry_standing_asks_through("inst-1", |instance_id, request| {
            replayed
                .borrow_mut()
                .push((instance_id.to_string(), request));
        });

        assert_eq!(
            replayed.into_inner(),
            [
                ("inst-1".to_string(), PluginHostRequest::StateDirty),
                ("inst-1".to_string(), PluginHostRequest::ParametersRescan),
                ("inst-1".to_string(), PluginHostRequest::ComponentRestart),
            ]
        );
        assert!(take_pending_main_thread_callback_signal());
        assert!(daw_plugin_host::take_pending_parameter_flush_signal());
        assert!(daw_plugin_host::take_pending_editor_resize_signal());
        assert!(daw_plugin_host::take_pending_tail_change_signal());
        assert!(daw_plugin_host::take_pending_latency_requery_signal());
    }
}
