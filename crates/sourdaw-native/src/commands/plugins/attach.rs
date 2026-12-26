use super::admission::ensure_hosted_plugin_session_headroom;
#[cfg(test)]
use super::gates::attach_reservation_gap;
use super::gates::{try_lock_plugin_lifecycle, PluginLifecycleLease, PLUGIN_RUNTIME_GATE};
use super::hosted_recovery::wrap_hosted_runtime;
use super::plugin_error::{AttachDebt, PluginCommandError};
use super::registration::{
    install_host_request_wake, register_runtime_with_engine, EngineRegistration, RegisteredPlugin,
    RegistrationRefusal,
};
use super::registry::VettedRegistryEntry;
use crate::host::dormant_attach_wake;
use crate::host::dormant_attach_wake::AttachHold;
use crate::host::hosted_reload::HostedReloadReceipt;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::state::locked_or_poisoned;
use crate::state::AppState;
use crate::state::PluginInstanceData;
use daw_engine::timeline::DeviceKind;
use daw_engine::CommandError;
use daw_plugin_host::signal_pending_editor_resize;
use daw_plugin_host::HostedPluginRuntime;
use daw_plugin_host::HostedRuntime;
use daw_plugin_host::PluginParameter;
use std::sync::Arc;
use std::sync::Mutex;

/// The engine commands one instance's attach pushes onto the ring:
/// `add_hosted_plugin`, then `set_effect_latency`
/// ([`register_runtime_with_engine`]).
pub(crate) const ENGINE_COMMANDS_PER_ATTACH: usize = 2;

/// The most dormant instances one reservation and one attach hold take, so
/// the room reserved stays bounded whatever the dormant count: a quarter of
/// the ring a started engine boots with. A reservation no larger than the ring
/// never makes a channel swap grow it (a swap keeps the larger size), and the
/// other three quarters stay free for the batch and the control pushes that
/// share the ring in the same device period. A pass works chunk by chunk until
/// every instance it counted has been tried.
pub(crate) const DORMANT_ATTACH_CHUNK: usize =
    daw_engine::COMMAND_RING_CAPACITY / 4 / ENGINE_COMMANDS_PER_ATTACH;

/// The ring room an attach of `instance_count` instances needs reserved.
pub(crate) fn attach_command_headroom(instance_count: usize) -> usize {
    instance_count.saturating_mul(ENGINE_COMMANDS_PER_ATTACH)
}

/// One instance the engine has just taken, for the batch that started it to
/// report back.
pub struct AttachedPlugin {
    pub instance_id: String,
    pub engine_plugin_id: usize,
}

/// Register the instances that were loaded while no engine was running, at
/// most the `limit` the caller counted.
///
/// The engine starts lazily, on the first graph batch, so a plugin loaded
/// before the first Play is parked in `state.plugins` with no engine plugin id.
/// Nothing used to move it out again: it stayed dormant, rendering nothing, for
/// the rest of the session. This is what moves it, called by
/// `apply_graph_commands` once its batch is fenced, and by the re-attach worker.
///
/// Each attach pushes [`ENGINE_COMMANDS_PER_ATTACH`] commands, and every
/// holder of the engine handle may push onto the same ring (the latency
/// watcher, crumbs, a load), so room reserved under one acquisition of the
/// engine lock is not room still free under the next. The pass therefore
/// works in chunks of at most [`DORMANT_ATTACH_CHUNK`] instances, each in two
/// steps: [`reserve_attach_room`] provisions the chunk's room under a hold of
/// its own, which may wait, boundedly, for the callback to drain; then
/// [`attach_under_one_hold`] re-checks that room and makes every push of the
/// chunk under one further hold that waits on nothing. Room spent between
/// the two leaves the chunk dormant with a re-attach owed, never half pushed.
/// A batch with nothing parked stays as small as it was before any of this
/// existed, and an instance parked after the caller counted is left for the
/// next pass.
///
/// A reservation refused ends the pass. When nothing attached before it the
/// refusal is this call's `Err`, which the caller reports; after a chunk has
/// attached, the instances it took are still this call's to report, so the
/// refusal is reported here instead. Either way it is reported once.
///
/// Synchronous, unlike every other lifecycle path here, because its caller
/// holds the graph registry guard across its own body and so cannot await: the
/// two lifecycle gates are therefore *tried* rather than waited on, and a gate
/// held by a concurrent load or unload leaves the instance dormant for the next
/// batch — the same answer an engine refusal gets.
///
/// Those three holds are transient, so a refusal by one of them is not left to
/// whichever edit happens to send the next batch: the pass owes a re-attach
/// against the hold that refused it, and the hold's release wakes the
/// re-attach worker (`commands::dormant_reattach`), which runs this same pass.
///
/// Locks in the load path's order, `PLUGIN_RUNTIME_GATE` then the per-instance
/// lifecycle gate then `plugins` then `engine` then `engine_plugins`, and never
/// holds `plugins` across the engine lock — nor `engine` across anything else.
/// No path here nests those two at all, which is what leaves no order for a
/// cycle to close: a chunk leaves the map before its attach hold, and what the
/// hold refuses is parked again after it.
pub(crate) fn attach_dormant_plugins(
    state: &AppState,
    limit: usize,
) -> Result<Vec<AttachedPlugin>, PluginCommandError> {
    if limit == 0 {
        return Ok(Vec::new());
    }

    // Read before any hold is tried, so a release that lands while this pass
    // runs is counted against it rather than lost between the try and the debt.
    let releases_before = dormant_attach_wake::release_counts();
    let Ok(_runtime_guard) = PLUGIN_RUNTIME_GATE.try_read() else {
        dormant_attach_wake::owe_reattach([AttachHold::RuntimeGate], releases_before);
        return Err(PluginCommandError::RuntimeGateHeld);
    };

    // Sorted, because the map's own order is arbitrary and a short reservation
    // is exactly when the order decides who waits: the same session, played
    // twice, must not attach a different subset. Instance ids are stable, so
    // this is a total order the caller can predict.
    let dormant_instance_ids: Vec<String> = {
        let plugins = state
            .plugins
            .lock()
            .map_err(PluginCommandError::lock("plugins"))?;
        let mut ids: Vec<String> = plugins.keys().cloned().collect();
        ids.sort();
        ids
    };

    let attempted = !dormant_instance_ids.is_empty();
    let mut pass = AttachPass::default();
    let mut remaining = dormant_instance_ids.into_iter().peekable();
    let stopped = loop {
        // Refusals cost the caller nothing, so only an instance actually taken
        // counts against the limit.
        let room = (limit - pass.attached.len()).min(DORMANT_ATTACH_CHUNK);
        if room == 0 || remaining.peek().is_none() {
            break None;
        }
        if let Err(reason) = reserve_attach_room(state, room) {
            break Some(reason);
        }
        let taken = take_dormant_chunk(state, &mut remaining, room, &mut pass);
        #[cfg(test)]
        attach_reservation_gap::run(state);
        let attempts = attach_under_one_hold(state, taken);
        pass.settle(state, attempts);
    };
    if let Some(reason) = &stopped {
        pass.owe(reason);
    }
    pass.owe_debts(releases_before);

    // An instance in transit between the two stores is in neither snapshot an
    // editor visit takes, so an editor ask raised while it moved was taken by
    // a tick that could not see it. The next tick visits it in its new place.
    if attempted {
        signal_pending_editor_resize();
    }

    match stopped {
        None => Ok(pass.attached),
        Some(reason) if pass.attached.is_empty() => Err(reason),
        Some(reason) => {
            eprintln!(
                "[Plugin] dormant instances past the {} attached could not be attached: {reason}",
                pass.attached.len()
            );
            Ok(pass.attached)
        }
    }
}

/// What one attach pass has taken and what its refusals owe.
#[derive(Default)]
pub(crate) struct AttachPass {
    pub(crate) attached: Vec<AttachedPlugin>,
    pub(crate) holds: Vec<AttachHold>,
    pub(crate) ring_room_owed: bool,
}

impl AttachPass {
    pub(crate) fn owe(&mut self, reason: &PluginCommandError) {
        match reason.attach_debt() {
            Some(AttachDebt::Hold(hold)) => self.holds.push(hold),
            Some(AttachDebt::RingRoom) => self.ring_room_owed = true,
            None => {}
        }
    }

    pub(crate) fn refused(&mut self, instance_id: &str, reason: &PluginCommandError) {
        self.owe(reason);
        eprintln!("[Plugin] instance '{instance_id}' could not attach to the engine: {reason}");
    }

    /// Settle what one attach hold did, with the engine lock free.
    ///
    /// Phase 1 records each taken instance, parks each refused one again, and
    /// drops every lifecycle lease in the chunk so no lease is held across
    /// another instance's wake wait. Phase 2 installs each taken instance's
    /// host-request wake outside all lifecycle leases; a wake install racing a
    /// concurrent unload is refused cleanly by `SharedHostedPlugin`'s lifecycle
    /// gate.
    pub(crate) fn settle(&mut self, state: &AppState, attempts: Vec<AttachAttempt>) {
        let mut wakes_to_install = Vec::with_capacity(attempts.len());

        for AttachAttempt {
            instance_id,
            lease,
            record,
            outcome,
        } in attempts
        {
            match outcome {
                Ok(registration) => {
                    wakes_to_install.push((instance_id.clone(), registration.runtime));
                    self.attached.push(AttachedPlugin {
                        instance_id,
                        engine_plugin_id: registration.engine_plugin_id,
                    });
                }
                Err(refusal) => {
                    // A refusal hands the runtime back whether or not it had
                    // already moved into the shared owner; the one case that
                    // cannot is an owner some other holder is still inside,
                    // and there the instance really is gone.
                    if let Some(runtime) = refusal.runtime {
                        park_dormant_plugin(state, &instance_id, record.parked_with(runtime));
                    }
                    self.refused(&instance_id, &refusal.reason);
                }
            }
            drop(lease);
        }

        for (instance_id, runtime) in wakes_to_install {
            install_host_request_wake(&instance_id, &runtime);
        }
    }

    pub(crate) fn owe_debts(&mut self, releases_before: dormant_attach_wake::ReleaseCounts) {
        dormant_attach_wake::owe_reattach(std::mem::take(&mut self.holds), releases_before);
        if self.ring_room_owed {
            dormant_attach_wake::owe_reattach_now();
        }
    }
}

/// The provision step: make ring room for `instances` attaches under an
/// engine-lock hold of its own.
///
/// The one wait an attach pass has — a channel swap waiting for the callback
/// to drain the old ring, bounded inside the engine — happens here, never in
/// the hold that pushes. No engine, or a poisoned lock, provisions nothing:
/// the attach hold refuses each instance for it, as it always has.
pub(crate) fn reserve_attach_room(
    state: &AppState,
    instances: usize,
) -> Result<(), PluginCommandError> {
    let Ok(mut engine_guard) = state.engine.lock() else {
        return Ok(());
    };
    let Some(engine) = engine_guard.as_mut() else {
        return Ok(());
    };
    engine
        .ensure_command_headroom(attach_command_headroom(instances))
        .map_err(PluginCommandError::Engine)
}

/// Everything a dormant record holds besides its runtime: what the engine
/// record is written from, and what a refusal parks again.
pub(crate) struct DormantRecord {
    pub(crate) reload_receipt: Option<Arc<Mutex<HostedReloadReceipt>>>,
    pub(crate) name: String,
    pub(crate) parameters: Vec<PluginParameter>,
    pub(crate) has_gui: bool,
    pub(crate) chain_kind: DeviceKind,
    pub(crate) load_resolution: VettedRegistryEntry,
}

impl DormantRecord {
    pub(crate) fn split(dormant: PluginInstanceData) -> (Arc<SharedHostedPlugin>, Self) {
        let PluginInstanceData {
            plugin,
            name,
            parameters,
            has_gui,
            chain_kind,
            load_resolution,
        } = dormant;
        let reload_receipt = plugin.reload_receipt.clone();
        (
            plugin,
            Self {
                reload_receipt,
                name,
                parameters,
                has_gui,
                chain_kind,
                load_resolution,
            },
        )
    }

    pub(crate) fn parked_with(self, runtime: HostedRuntime) -> PluginInstanceData {
        let plugin = Arc::new(wrap_hosted_runtime(runtime, self.reload_receipt.clone()));
        self.parked_as(plugin)
    }

    pub(crate) fn parked_as(self, plugin: Arc<SharedHostedPlugin>) -> PluginInstanceData {
        PluginInstanceData {
            plugin,
            name: self.name,
            parameters: self.parameters,
            has_gui: self.has_gui,
            chain_kind: self.chain_kind,
            load_resolution: self.load_resolution,
        }
    }

    pub(crate) fn registered(&self, latency_frames: usize) -> RegisteredPlugin<'_> {
        RegisteredPlugin {
            name: &self.name,
            parameters: &self.parameters,
            has_gui: self.has_gui,
            chain_kind: self.chain_kind,
            latency_frames,
            load_resolution: &self.load_resolution,
            reload_receipt: self.reload_receipt.as_ref(),
            loading_document: None,
        }
    }
}

/// A dormant instance out of the map for one attach hold: under its own
/// lifecycle lease, with its runtime proven solely owned.
pub(crate) struct TakenDormant {
    pub(crate) instance_id: String,
    pub(crate) lease: PluginLifecycleLease,
    pub(crate) runtime: HostedRuntime,
    pub(crate) latency_frames: usize,
    pub(crate) record: DormantRecord,
}

impl TakenDormant {
    pub(crate) fn refused(self, reason: PluginCommandError) -> AttachAttempt {
        AttachAttempt {
            instance_id: self.instance_id,
            lease: self.lease,
            record: self.record,
            outcome: Err(RegistrationRefusal::parked(reason, self.runtime)),
        }
    }
}

/// What the attach hold did with one taken instance, carried out of the hold
/// to be settled with the engine lock free.
pub(crate) struct AttachAttempt {
    pub(crate) instance_id: String,
    pub(crate) lease: PluginLifecycleLease,
    pub(crate) record: DormantRecord,
    pub(crate) outcome: Result<EngineRegistration, Box<RegistrationRefusal>>,
}

/// Take up to `room` instances out of the map for one attach hold, recording
/// the refusal of each the pass cannot take now.
pub(crate) fn take_dormant_chunk(
    state: &AppState,
    remaining: &mut impl Iterator<Item = String>,
    room: usize,
    pass: &mut AttachPass,
) -> Vec<TakenDormant> {
    let mut taken = Vec::new();
    while taken.len() < room {
        let Some(instance_id) = remaining.next() else {
            break;
        };
        match take_dormant_for_attach(state, &instance_id) {
            Ok(Some(instance)) => taken.push(instance),
            Ok(None) => {}
            Err(reason) => pass.refused(&instance_id, &reason),
        }
    }
    taken
}

/// The attach step: every push of one chunk under a single engine-lock hold.
///
/// That hold re-checks the room the provision step made and, when another
/// holder spent it meanwhile, pushes nothing: the chunk is refused as a full
/// ring, parked, and owes a re-attach the next pass reserves for again. It
/// contains no wait of any kind — no channel swap, no sleep, no retry, no
/// lifecycle gate (every lease was taken before it), and no wait on the
/// instance (the host-request wake is installed in [`AttachPass::settle`]).
/// Its only work is the registration of runtimes already built and activated
/// (`register_runtime_with_engine`: the record insert under `engine_plugins`
/// and two pushes), with latency already read in [`take_dormant_for_attach`]
/// before taking `state.engine`, leaving this hold free of plugin vendor calls.
///
/// Everything else that takes this lock is control-side and pushes or reads
/// through the handle: the graph batch (`apply_live_batch`), this pass and
/// the re-attach worker's engine check, a plugin load, bypass, note send and
/// retire (`commands/plugins.rs`), the latency watcher's compensation
/// (`host/latency_watcher.rs`), crumbs create, destroy, attach, arm and take
/// service (`commands/crumbs.rs`), transport maps and position, retrospective
/// arm, RT diagnostics, timeline sample retire, the lost-engine drain, and the
/// quit cascade's scheduler removal (`shutdown.rs`). The render callback never
/// takes or waits on it: it reaches the engine only through the command ring's
/// consumer, and `daw-engine`, which owns the callback, cannot name this lock.
pub(crate) fn attach_under_one_hold(
    state: &AppState,
    taken: Vec<TakenDormant>,
) -> Vec<AttachAttempt> {
    if taken.is_empty() {
        return Vec::new();
    }
    let mut engine_guard = match state.engine.lock() {
        Ok(engine_guard) => engine_guard,
        // The poisoned guard rides inside the error, which ends with this
        // function: every refused runtime is parked after it, by the caller.
        Err(error) => {
            return taken
                .into_iter()
                .map(|instance| instance.refused(PluginCommandError::poisoned("engine", &error)))
                .collect();
        }
    };
    let Some(engine) = engine_guard.as_mut() else {
        return taken
            .into_iter()
            .map(|instance| instance.refused(PluginCommandError::NoEngineRunning))
            .collect();
    };
    if !engine.has_command_headroom(attach_command_headroom(taken.len())) {
        return taken
            .into_iter()
            .map(|instance| instance.refused(PluginCommandError::Engine(CommandError::QueueFull)))
            .collect();
    }
    let mut attempts = Vec::with_capacity(taken.len());
    for TakenDormant {
        instance_id,
        lease,
        runtime,
        latency_frames,
        record,
    } in taken
    {
        let outcome = register_runtime_with_engine(
            engine,
            state,
            &instance_id,
            runtime,
            record.registered(latency_frames),
        );
        attempts.push(AttachAttempt {
            instance_id,
            lease,
            record,
            outcome,
        });
    }
    attempts
}

/// Take one dormant instance out of the map, under its lifecycle lease.
///
/// `Ok(None)` when there was nothing left to do: the instance was unloaded
/// between the pass's scan and this acquisition of its lifecycle gate.
pub(crate) fn take_dormant_for_attach(
    state: &AppState,
    instance_id: &str,
) -> Result<Option<TakenDormant>, PluginCommandError> {
    let Some(lease) = try_lock_plugin_lifecycle(instance_id) else {
        return Err(PluginCommandError::LifecycleHeld);
    };

    // The same ergonomic check the load path makes for the same reason: refuse
    // a hopeless registration before the runtime leaves the dormant map, so a
    // session already at its ceiling parks the instance rather than spending
    // it. `insert_engine_plugin_record` is still the ceiling.
    {
        let engine_plugins = state
            .engine_plugins
            .lock()
            .map_err(PluginCommandError::lock("engine_plugins"))?;
        ensure_hosted_plugin_session_headroom(&engine_plugins)?;
    }

    let Some(dormant) = ({
        let mut plugins = state
            .plugins
            .lock()
            .map_err(PluginCommandError::lock("plugins"))?;
        plugins.remove(instance_id)
    }) else {
        return Ok(None);
    };
    // From here the runtime has left the map, so no exit may drop it: its
    // teardown belongs on the shell's UI thread, and this is the graph-batch
    // thread. Every refusal parks it again, leaving the instance dormant,
    // which is what the user still has loaded.
    let (plugin, record) = DormantRecord::split(dormant);
    // A dormant control call clones the owner out of the map and calls the
    // plugin with the map released, so the record leaving the map does not
    // mean nothing is inside it. Sole ownership is the proof: a clone still
    // held is a call still running, and registering under it would put the
    // audio thread or an engine-side control call into the plugin beside it.
    // The instance stays dormant for the next batch instead.
    match Arc::try_unwrap(plugin) {
        Ok(owner) => {
            let runtime = owner.into_inner();
            let latency_frames =
                <HostedRuntime as HostedPluginRuntime>::latency_samples(&runtime) as usize;
            Ok(Some(TakenDormant {
                instance_id: instance_id.to_string(),
                lease,
                runtime,
                latency_frames,
                record,
            }))
        }
        Err(plugin) => {
            let refused = Arc::downgrade(&plugin);
            park_dormant_plugin(state, instance_id, record.parked_as(plugin));
            // Owed once it is back in the map, whose reference is the one the
            // debt counts as free.
            dormant_attach_wake::owe_reattach_when_free(&refused);
            Err(PluginCommandError::DormantCallInFlight)
        }
    }
}

/// Put a dormant instance back in the map it was taken from.
///
/// Read through [`locked_or_poisoned`] because the alternative to a poisoned
/// store is dropping the instance here, on a graph-batch thread, which runs the
/// plugin's teardown off the UI thread.
pub(crate) fn park_dormant_plugin(
    state: &AppState,
    instance_id: &str,
    dormant: PluginInstanceData,
) {
    locked_or_poisoned(&state.plugins).insert(instance_id.to_string(), dormant);
}
