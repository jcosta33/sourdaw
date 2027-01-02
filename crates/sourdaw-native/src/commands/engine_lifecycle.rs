//! Emptying the engine slot when the output stream behind it is gone.
//!
//! An `EngineHandle` outlives its output stream. A renegotiated Bluetooth
//! headset or a device change leaves the slot holding a handle whose render
//! callback has stopped, and `apply_graph_commands` then refuses every batch
//! with `engine-not-rendering:` — correctly, because nothing pushed onto that
//! engine's ring will ever be heard. Without a path to empty the slot,
//! `start_into_empty_slot` fills it once and the session stays deaf until the
//! app is relaunched.
//!
//! ## Why the rebuild is not inside the engine
//!
//! The scheduler lives inside the render closure the stream owns, and the
//! whole graph — buffer sizes, delay lines, every plugin's activation — is
//! built for the rate the device opened at. A renegotiated headset commonly
//! comes back at another rate, so restarting the stream under a graph built
//! for the old one would desynchronise the tap, the render pass and every
//! take stamped against it. Retiring the handle and letting the next batch
//! boot a fresh engine on the current default device is the only route that
//! rebuilds all three together, and it is where every rate-dependent
//! decision is made from scratch anyway.
//!
//! ## What a retire costs
//!
//! Hosted plugin instances do not survive it. A record in `engine_plugins`
//! holds its runtime as an `Arc<SharedHostedPlugin>` shared with a scheduler
//! that is going away, activated at the dead device's rate, and the dormant
//! record `attach_dormant_plugins` re-attaches from (`PluginInstanceData`)
//! carries a runtime activated at load and nothing
//! naming the plugin binary. So there is no dormant record to write here: the
//! runtimes are retired for reclamation the way the exit cascade retires
//! them, and re-instantiating an instance is the load path's business, not
//! this command's. Crumbs instances do survive, because their engine side is
//! rebuilt from command-side state (`detach_from_retired_engine`).
//! What the reply carries instead is which engine-owned records were
//! drained — `retiredInstanceIds`, the UI instance ids, ascending — so the
//! renderer knows exactly which plugins it must reload itself.

use std::time::Duration;

use daw_engine::EngineHandle;
use daw_plugin_host::AudioPlugin;
use serde::{Deserialize, Serialize};

use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_window::PluginWindowHost;
use crate::state::{locked_or_poisoned, AppState, EnginePluginInstanceData};

use super::crumbs::{self, CrumbsState};
use super::plugins::{editor_thread, hold_plugin_runtime_gate, remove_plugin_window};

/// How long an editor close may hold the runtime's control seam, the same
/// budget the unload path gives its own close.
const EDITOR_CLOSE_TIMEOUT: Duration = Duration::from_secs(2);

/// What the retire found, and did.
///
/// Kebab-case on the wire because the renderer reads these as tokens; its mirror
/// is hand-maintained against this enum.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RetireOutcome {
    /// The slot held an engine that was not rendering. It is empty now, and
    /// the next `apply_graph_commands` boots a fresh one.
    Retired,
    /// The slot was already empty. Nothing to do — the next batch was going
    /// to boot an engine anyway.
    NoEngine,
    /// The engine is still rendering, so the slot is untouched. A caller that
    /// misread a transient fault as a lost stream gets its session back
    /// rather than a needless restart.
    Rendering,
}

/// The reply `retire_native_engine` answers with. Never an error: every state
/// the slot can be in has an outcome, and a caller deciding whether to re-arm
/// must not have to tell a refusal apart from a transport failure.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetireNativeEngineResult {
    pub outcome: RetireOutcome,
    /// UI instance ids of every engine-owned plugin record the retire
    /// drained, ascending for determinism. There is no dormant record left
    /// behind for these (see the module doc), so this is how the renderer
    /// knows which plugins it must reload itself. Empty for `no-engine` and
    /// `rendering`, since neither one drains anything.
    pub retired_instance_ids: Vec<String>,
}

impl RetireNativeEngineResult {
    fn of(outcome: RetireOutcome, retired_instance_ids: Vec<String>) -> Self {
        Self {
            outcome,
            retired_instance_ids,
        }
    }
}

/// Take a lost engine out of its slot, leaving the control side ready for the
/// one the next batch boots.
///
/// The order matters and is stated rather than implied:
///
/// 1. the plugin-runtime gate in read mode, then the graph registry, and under
///    those two guards only the takes: the `is_rendering` verdict and the
///    handle's removal from the slot, the engine-owned plugin records out of
///    `engine_plugins` with each one's `begin_unload` under the same lock that
///    removed it, every attached crumbs instance back to dormant, and the
///    registry's own reset. [`drain_the_lost_engine`] is that whole section, so
///    returning from it is what releases both guards;
/// 2. the registry is what makes that section atomic against the batch path,
///    because `apply_graph_commands` holds it across `start_into_empty_slot`,
///    its crumbs attach and the batch itself. Without it a batch already past
///    its own admission would boot a replacement engine and register crumbs
///    slots on it while this retire was still draining, and the reset would
///    then throw away the *new* engine's ledger. The gate is what keeps a
///    concurrent load or unload out of a runtime this drain is about to take;
/// 3. outside both guards, on the records the drain took: each one's editor
///    close, `retire`, and its retention. Every one of those reaches
///    third-party code through `with_unload_control`, whose per-instance non-RT
///    control wait is unbounded — an `open_gui` in flight holds that lock for
///    however long the editor takes to build. Under the registry that wait
///    would park every `apply_graph_commands`, `create_crumbs` and
///    `set_transport_maps`, the batch booting the replacement engine among
///    them, and under the fair gate it would make a queued writer wait behind
///    it as well. What fences these records out here is the take *plus* the
///    lifecycle withdrawal it performs: no batch can map a device onto a
///    record `engine_plugins` no longer names, and the registry is reset, so a
///    batch that fills the empty slot boots an engine this pass never touches
///    — but a control path that cloned a runtime's `Arc` out of the map before
///    the take still holds it, and only the withdrawn lifecycle turns that
///    clone's next `with_control` into a refusal;
/// 4. the handle's drop, after that loop and with both guards long gone,
///    because the drop waits on the audio-owner thread and a lock held across
///    it would park every other claim for the shutdown timeout;
/// 5. one sweep, after that drop, because the scheduler releasing its `Arc` is
///    what makes a retired runtime free-able.
///
/// The lock order is gate -> registry -> (engine | engine_plugins |
/// instances), every leg of which the crate already establishes: graph mapping
/// takes registry then engine, `create_crumbs` takes registry then instances
/// then engine, and `release_then_retire_engine_plugin` takes registry
/// then engine under the same gate a keyed unload holds. One site takes the two
/// the other way round: `apply_graph_commands` holds the registry and then
/// calls `attach_dormant_plugins`, which takes the gate. That
/// inversion closes no cycle only because the acquisition there is `try_read`
/// — it refuses, and leaves the instance dormant for the next batch, rather
/// than waiting on a gate whose holder may be waiting for the registry.
/// Nothing here runs on the audio thread.
pub async fn retire_native_engine(
    state: &AppState,
    crumbs: &CrumbsState,
    windows_host: &dyn PluginWindowHost,
) -> RetireNativeEngineResult {
    let (retired_engine, engine_owned_plugins, crumbs_work) =
        match drain_the_lost_engine(state, crumbs).await {
            DrainedEngine::NothingToRetire(outcome) => {
                return RetireNativeEngineResult::of(outcome, Vec::new())
            }
            DrainedEngine::Drained {
                handle,
                engine_owned_plugins,
                crumbs_work,
            } => (handle, engine_owned_plugins, crumbs_work),
        };

    let retired_instance_ids = finish_retired_engine_drain(
        state,
        crumbs,
        windows_host,
        retired_engine,
        engine_owned_plugins,
        crumbs_work,
    );

    RetireNativeEngineResult::of(RetireOutcome::Retired, retired_instance_ids)
}

pub(super) fn finish_retired_engine_drain(
    state: &AppState,
    crumbs: &CrumbsState,
    windows_host: &dyn PluginWindowHost,
    retired_engine: Box<EngineHandle>,
    engine_owned_plugins: Vec<(String, EnginePluginInstanceData)>,
    crumbs_work: Vec<crumbs::DrainedCrumbsWork>,
) -> Vec<String> {
    let crumbs_work = crumbs::finish_detached_crumbs(crumbs_work, crumbs);
    let retired_instance_ids =
        retire_engine_owned_plugins(state, engine_owned_plugins, Some(windows_host));

    drop(retired_engine);
    drop(crumbs_work);

    // The dead scheduler releases its own `Arc` when the owner thread drops
    // it behind the handle above, which may or may not have happened by now.
    // A runtime still held simply survives this sweep and is freed by the
    // next one, exactly as `sweep_retired_engine_plugins` intends.
    state.sweep_retired_engine_plugins(windows_host);

    retired_instance_ids
}

/// Live audio buffer configuration, granted period, and device-supported bounds.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioBufferStatus {
    pub running: bool,
    pub requested_buffer_frames: Option<u64>,
    pub granted_buffer_frames: Option<u64>,
    pub supported_min_buffer_frames: Option<u64>,
    pub supported_max_buffer_frames: Option<u64>,
    pub supported_step_buffer_frames: Option<u64>,
    pub sample_rate: f32,
}

/// Read the current engine's negotiated buffer status and user preference.
pub fn get_audio_buffer_status(state: &AppState) -> AudioBufferStatus {
    let engine_guard = locked_or_poisoned(&state.engine);
    match engine_guard.as_ref() {
        Some(engine) => {
            let range = engine.supported_buffer_size_range();
            AudioBufferStatus {
                running: engine.is_rendering(),
                requested_buffer_frames: engine.requested_buffer_frames().map(|n| n as u64),
                granted_buffer_frames: engine.granted_buffer_frames().map(|n| n as u64),
                supported_min_buffer_frames: range.map(|r| r.min_frames as u64),
                supported_max_buffer_frames: range.map(|r| r.max_frames as u64),
                supported_step_buffer_frames: range.map(|r| r.step_frames as u64),
                sample_rate: engine.sample_rate(),
            }
        }
        None => {
            let preferred = *locked_or_poisoned(&state.preferred_buffer_frames);
            AudioBufferStatus {
                running: false,
                requested_buffer_frames: preferred.map(|n| n as u64),
                ..AudioBufferStatus::default()
            }
        }
    }
}

/// Outcome of requesting a preferred audio buffer size change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReconfigureBufferOutcome {
    Applied,
    Unchanged,
    RefusedWhileRecording,
    InvalidBufferSize,
}

/// Reply returned by `set_preferred_buffer_frames`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconfigureBufferResult {
    pub outcome: ReconfigureBufferOutcome,
    pub requested_buffer_frames: Option<u64>,
    pub retired_instance_ids: Vec<String>,
}

impl ReconfigureBufferResult {
    fn of(
        outcome: ReconfigureBufferOutcome,
        requested_buffer_frames: Option<usize>,
        retired_instance_ids: Vec<String>,
    ) -> Self {
        Self {
            outcome,
            requested_buffer_frames: requested_buffer_frames.map(|n| n as u64),
            retired_instance_ids,
        }
    }
}

pub(super) enum ReconfigureDrain {
    Drained {
        handle: Box<EngineHandle>,
        engine_owned_plugins: Vec<(String, EnginePluginInstanceData)>,
        crumbs_work: Vec<crumbs::DrainedCrumbsWork>,
    },
    AppliedStopped,
    Unchanged,
    RefusedWhileRecording,
}

pub(super) async fn drain_for_reconfigure(
    state: &AppState,
    crumbs: &CrumbsState,
    apply_preference: impl FnOnce(Option<&EngineHandle>) -> bool,
) -> ReconfigureDrain {
    let _runtime_guard = hold_plugin_runtime_gate().await;
    let mut registry = locked_or_poisoned(&state.graph);

    if crumbs::has_active_recording(crumbs) {
        return ReconfigureDrain::RefusedWhileRecording;
    }

    let handle = {
        let mut slot = locked_or_poisoned(&state.engine);
        if slot
            .as_ref()
            .is_some_and(|engine| engine.has_active_recording())
        {
            return ReconfigureDrain::RefusedWhileRecording;
        }
        if !apply_preference(slot.as_deref()) {
            return ReconfigureDrain::Unchanged;
        }
        let Some(handle) = slot.take() else {
            return ReconfigureDrain::AppliedStopped;
        };
        handle.clear_render_recovery_observer();
        handle
    };

    crate::host::dormant_attach_wake::clear_owed_hold(
        crate::host::dormant_attach_wake::AttachHold::RenderStall,
    );

    let engine_owned_plugins = take_engine_owned_plugins(state);
    let crumbs_work = crumbs::detach_from_retired_engine(crumbs);
    registry.reset_for_engine_restart();

    ReconfigureDrain::Drained {
        handle: Box::new(handle),
        engine_owned_plugins,
        crumbs_work,
    }
}

/// Update the preferred output buffer size, retiring any running non-recording
/// engine so the next graph batch boots with the new negotiation request.
pub async fn set_preferred_buffer_frames(
    requested_buffer_frames: Option<usize>,
    state: &AppState,
    crumbs: &CrumbsState,
    windows_host: &dyn PluginWindowHost,
) -> ReconfigureBufferResult {
    if requested_buffer_frames == Some(0) {
        return ReconfigureBufferResult::of(
            ReconfigureBufferOutcome::InvalidBufferSize,
            requested_buffer_frames,
            Vec::new(),
        );
    }

    match drain_for_reconfigure(state, crumbs, |_| {
        let mut preferred = locked_or_poisoned(&state.preferred_buffer_frames);
        if *preferred == requested_buffer_frames {
            return false;
        }
        *preferred = requested_buffer_frames;
        true
    })
    .await
    {
        ReconfigureDrain::RefusedWhileRecording => ReconfigureBufferResult::of(
            ReconfigureBufferOutcome::RefusedWhileRecording,
            requested_buffer_frames,
            Vec::new(),
        ),
        ReconfigureDrain::Unchanged => ReconfigureBufferResult::of(
            ReconfigureBufferOutcome::Unchanged,
            requested_buffer_frames,
            Vec::new(),
        ),
        ReconfigureDrain::AppliedStopped => ReconfigureBufferResult::of(
            ReconfigureBufferOutcome::Applied,
            requested_buffer_frames,
            Vec::new(),
        ),
        ReconfigureDrain::Drained {
            handle,
            engine_owned_plugins,
            crumbs_work,
        } => {
            let retired_instance_ids = finish_retired_engine_drain(
                state,
                crumbs,
                windows_host,
                handle,
                engine_owned_plugins,
                crumbs_work,
            );
            ReconfigureBufferResult::of(
                ReconfigureBufferOutcome::Applied,
                requested_buffer_frames,
                retired_instance_ids,
            )
        }
    }
}

/// What the guarded section handed back: the drained handle and the records it
/// took out of `engine_plugins`, both for the caller to finish with every lock
/// released, or the outcome that made the retire a no-op.
enum DrainedEngine {
    Drained {
        handle: Box<EngineHandle>,
        engine_owned_plugins: Vec<(String, EnginePluginInstanceData)>,
        crumbs_work: Vec<crumbs::DrainedCrumbsWork>,
    },
    NothingToRetire(RetireOutcome),
}

/// Everything the retire does while it holds the gate and the registry: the
/// verdict, and the takes that follow it.
///
/// A function of its own so that both guards are released by returning, which
/// is what keeps every plugin call, the handle's drop and the sweep out of them
/// — see [`retire_native_engine`]'s own doc for the order and the reasons.
async fn drain_the_lost_engine(state: &AppState, crumbs: &CrumbsState) -> DrainedEngine {
    let _runtime_guard = hold_plugin_runtime_gate().await;
    let mut registry = locked_or_poisoned(&state.graph);

    let handle = {
        let mut slot = locked_or_poisoned(&state.engine);
        let Some(engine) = slot.as_ref() else {
            return DrainedEngine::NothingToRetire(RetireOutcome::NoEngine);
        };
        // The watchdog's own verdict, the same one `apply_graph_commands`
        // admits a batch on: a `DeviceChanged` reroute the callback survived
        // leaves this true, and retiring on the *kind* of the last fault
        // would tear down a session that never stopped sounding.
        if engine.is_rendering() {
            return DrainedEngine::NothingToRetire(RetireOutcome::Rendering);
        }
        let Some(handle) = slot.take() else {
            return DrainedEngine::NothingToRetire(RetireOutcome::NoEngine);
        };
        handle.clear_render_recovery_observer();
        handle
    };

    crate::host::dormant_attach_wake::clear_owed_hold(
        crate::host::dormant_attach_wake::AttachHold::RenderStall,
    );

    let engine_owned_plugins = take_engine_owned_plugins(state);
    let crumbs_work = crumbs::detach_from_retired_engine(crumbs);
    registry.reset_for_engine_restart();

    DrainedEngine::Drained {
        handle: Box::new(handle),
        engine_owned_plugins,
        crumbs_work,
    }
}

/// Empty `engine_plugins`, withdrawing each record's intent to process before
/// the map's lock goes, and hand the records to the caller.
///
/// Emptying the map alone does not fence these records, because a control path
/// clones a runtime's `Arc` out of the map and then works on the clone with the
/// lock released — `open_plugin_gui` does exactly that, and rechecks
/// only the lifecycle before it opens an editor. A take that left the lifecycle
/// `Active` would let such a clone open an editor *after* the drain's own
/// `close_gui` found nothing to close, leaving a window record naming an
/// instance whose final drop then runs `gui.destroy` on the napi worker. So the
/// withdrawal happens here, inside the section that removed the record, the way
/// a keyed unload and the quit cascade both do it. It costs one atomic store
/// and one compare-exchange, and calls no plugin code, so nothing unbounded
/// enters the guarded section.
///
/// `retire` and the retention stay with the caller: those follow the editor
/// close, which is a plugin call and belongs outside every guard.
/// [`close_editor_before_retiring`] still reaches the editor through
/// `with_unload_control`, which asks the lifecycle for nothing.
fn take_engine_owned_plugins(state: &AppState) -> Vec<(String, EnginePluginInstanceData)> {
    let mut engine_plugins = locked_or_poisoned(&state.engine_plugins);
    let drained: Vec<(String, EnginePluginInstanceData)> =
        std::mem::take(&mut *engine_plugins).into_iter().collect();
    for (_, instance) in &drained {
        instance.runtime.begin_unload();
    }
    drained
}

/// Close each drained instance's editor, then hand its runtime to the
/// retirement vec.
///
/// Runs on the records [`drain_the_lost_engine`] already took, with the gate,
/// the registry and every state lock released, because each call below reaches
/// third-party code behind a per-instance control wait that runs to its gate
/// deadline when a hung call holds the instance.
///
/// The editor close comes first, for the reason the process-exit cascade states
/// as its own step ordering: the final drop of a retired runtime runs the format's
/// teardown, and for an instance whose editor is still open that teardown
/// reaches CLAP `gui.destroy` and VST3 `removed` — thread-affine calls that
/// would then run on whichever worker happened to hold the last `Arc`, which
/// on this path is the napi worker rather than the shell's UI thread.
/// [`remove_plugin_window`] follows for the same reason it follows in
/// `unload_plugin_runtime`: a record left in `plugin_windows` names a window
/// for an instance the renderer has been told to reload.
///
/// Then `retire`, retain — the tail of the order the exit cascade keeps
/// (`take_live_plugin_instances`, `retire_for_reclamation`). Its head, the
/// withdrawal of the intent to process, already ran: `begin_unload` is part of
/// [`take_engine_owned_plugins`], under the lock that removed the record, so
/// that nothing reaching one of these runtimes through an `Arc` cloned before
/// the take can still be admitted as control while this loop makes its plugin
/// calls. The retention comes before this pass lets go of its own reference,
/// so a scheduler or watcher thread can never become the final owner and run
/// CLAP `destroy` on itself.
///
/// No `engine.remove_plugin`: the removal is a command onto a ring nothing
/// drains, so it would pop nothing. The scheduler's own `Arc` is released
/// when the owner thread drops the scheduler behind the handle instead.
///
/// Returns the drained records' UI instance ids, sorted ascending: the
/// renderer has no other way to learn which plugins it must reload.
fn retire_engine_owned_plugins(
    state: &AppState,
    instances: Vec<(String, EnginePluginInstanceData)>,
    windows_host: Option<&dyn PluginWindowHost>,
) -> Vec<String> {
    let mut retired_instance_ids = Vec::with_capacity(instances.len());
    for (instance_id, instance) in instances {
        close_editor_before_retiring(&instance_id, &instance.runtime, windows_host, state);
        instance.runtime.retire();
        state.retain_retired_engine_plugin(instance.runtime);
        retired_instance_ids.push(instance_id);
    }
    retired_instance_ids.sort();
    retired_instance_ids
}

/// Give one retiring instance's editor its close on the shell's UI thread, and
/// forget the window that held it.
///
/// The same pair `unload_plugin_runtime` performs, reached through the same
/// helper rather than re-derived: `with_unload_control_on_ui_thread` takes the
/// runtime's control gate without asking the lifecycle for permission — the
/// instance is on its way out — and carries the call to the thread the format
/// binds it to, claiming the access seam only once it has landed there. A
/// refusal is logged and the retire carries
/// on, because a third-party editor must not be able to keep a dead engine in
/// its slot.
fn close_editor_before_retiring(
    instance_id: &str,
    runtime: &SharedHostedPlugin,
    windows_host: Option<&dyn PluginWindowHost>,
    state: &AppState,
) {
    if let Err(error) = runtime.with_unload_control_on_ui_thread(
        EDITOR_CLOSE_TIMEOUT,
        editor_thread(windows_host),
        |plugin| plugin.close_gui(),
    ) {
        eprintln!("[Plugin] GUI cleanup failed during engine retire: {error}");
    }

    remove_plugin_window(instance_id, windows_host, state);
}

mod devices;
pub use devices::*;

#[cfg(test)]
mod tests;
