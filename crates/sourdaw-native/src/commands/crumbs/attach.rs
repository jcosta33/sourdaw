//! Engine-slot publication for Crumbs: registering the detached sampler,
//! replaying writes parked while dormant, and detaching a retired engine's
//! slots. This is the only module that transitions an engine slot; the take
//! handed off by a retired engine is transitioned by `recording`, which
//! attach calls without knowing its semantics.
//!
//! Lock order here is **registry -> instances -> engine**: attach_dormant_crumbs
//! is called with the graph registry guard already held and takes instances
//! then engine; detach_from_retired_engine is called with the registry guard
//! held and takes instances only. Fence numbering for a published slot batch
//! lives in register_crumbs_slot.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use crate::host::native_bridge::CrumbsPluginSlot;
use daw_dsp::crumbs::engine::{CrumbsEngine, CrumbsMetering};
use daw_dsp::crumbs::types::{CrumbsCommand, SampleId};
use daw_engine::midi::note_store::MidiNoteStore;
use daw_engine::scheduler::GraphCommand;
use daw_engine::{EngineHandle, GraphBatchError};

use super::errors::CrumbsRefusal;
use super::recording;
use super::state::{
    new_crumbs_rings, CrumbsEngineSlot, CrumbsInstanceData, CrumbsSlotEnds, CrumbsState,
    DormantCrumbsWrites, DrainedCrumbsWork, PendingSampleMirror,
};
use crate::commands::graph::GraphRegistry;

/// Publish one persistent detached sampler, without acquiring input.
/// A strip borrows this slot; detached callbacks still drain its controls.
/// Each accepted take separately registers capture after native preparation.
/// The accepted fenced batch is numbered on the graph registry, as every
/// graph batch must be, so later apply receipts observe the same horizon.
pub(super) fn register_crumbs_slot(
    registry: &mut GraphRegistry,
    engine_handle: &mut EngineHandle,
    metering: &Arc<CrumbsMetering>,
    slot_ends: CrumbsSlotEnds,
) -> Result<usize, CrumbsRefusal> {
    // A reserved id is an opaque handle, never a dense index, so a refused
    // batch below simply leaves this one unused.
    let id = engine_handle.reserve_plugin_id();
    // The device's rate, not the caller's: this engine renders on the strip
    // chain that borrows it and records the tap the same device feeds.
    let mut engine = CrumbsEngine::with_metering(engine_handle.sample_rate(), Arc::clone(metering));
    engine.enable_commit_handoff();
    let CrumbsSlotEnds {
        command_rx,
        commit_tx,
        recycle_rx,
        retired_take_tx,
        lifetime,
    } = slot_ends;
    let slot = CrumbsPluginSlot::new(
        engine,
        command_rx,
        commit_tx,
        recycle_rx,
        retired_take_tx,
        lifetime,
        Arc::clone(metering),
    );

    engine_handle
        .send_graph_batch(vec![
            // The sampler is an instrument, so its slot arrives holding the
            // note store a producer schedules against. Block-granular delivery
            // is the wrapper's own answer, not a reason to register it without
            // one. `AddHostedPlugin` carries that store unconditionally, which
            // is the same registration every engine-owned device takes.
            GraphCommand::AddHostedPlugin(id, Box::new(slot), MidiNoteStore::new()),
        ])
        .map_err(|error| match error {
            GraphBatchError::Refused(reason) => CrumbsRefusal::SlotRefused(reason),
            // Unreachable by construction, and deliberately not unwound:
            // the only route to the audio thread is the ring that just
            // failed, so a removal command would have nowhere to go.
            GraphBatchError::Partial {
                pushed,
                total,
                error,
            } => CrumbsRefusal::SlotPublishedInPart {
                pushed,
                total,
                error,
            },
        })?;

    registry.record_fenced_batch();

    Ok(id)
}

/// Put everything parked while dormant onto the ring the slot now drains.
///
/// Order is the engine's own dependency order: parameters and mode first,
/// then the pool, then the selection, so the active sample names one the pool
/// already holds. The pool is replayed from the command-side sample map,
/// which is the authority on what the instance holds — a take recorded before
/// the engine ran cannot exist, but a loaded sample can.
fn replay_parked_writes(instance: &mut CrumbsInstanceData, parked: DormantCrumbsWrites) {
    for (param, value) in parked.params {
        let _ = instance.send(CrumbsCommand::SetParam { param, value });
    }
    if let Some(mode) = instance.recording().mode {
        let _ = instance.send(CrumbsCommand::SetMode(mode));
    }

    let mut sample_ids: Vec<SampleId> = instance.samples.keys().copied().collect();
    sample_ids.sort_unstable();
    let mut mirror_deferred = false;
    for id in sample_ids {
        let Some(data) = instance.samples.get(&id).map(Arc::clone) else {
            continue;
        };
        // A push the ring refuses parks in pending_mirror, which the next
        // drain retries — the same route a mirror from a commit takes.
        if instance
            .send(CrumbsCommand::AddSample {
                id,
                data: Arc::clone(&data),
            })
            .is_err()
        {
            instance.pending_mirror.push(PendingSampleMirror {
                id,
                data,
                target_pad: None,
            });
            mirror_deferred = true;
        }
    }

    let Some(active) = parked.active_sample else {
        return;
    };
    let selection_refused = instance
        .send(CrumbsCommand::SetActiveSample(active))
        .is_err();
    // The drain replays each parked entry as AddSample + SetActiveSample in
    // order, so the last entry is the one the engine ends on: whenever any of
    // the replay went to pending_mirror, the active sample has to be that
    // entry. AddSample is idempotent, as pending_mirror's own contract states.
    if mirror_deferred || selection_refused {
        if let Some(data) = instance.samples.get(&active).map(Arc::clone) {
            instance.pending_mirror.push(PendingSampleMirror {
                id: active,
                data,
                target_pad: None,
            });
        }
    }
}

/// Register every instance that was created before the engine ran.
///
/// Called from `commands::graph` on a batch that has just found or started an
/// engine, before that batch claims the engine for its own commands, with the
/// batch's own registry guard already held — `apply_graph_commands` locks
/// registry first, then this attach locks instances then engine, and passes
/// the same registry through so the attach's fence and the batch fence that
/// follows land on one counter in the order the two take on the ring.
///
/// A lock this cannot take is the `Err`: an empty list of refusals means
/// every dormant instance attached, and a caller cannot be left reading a
/// failure as that. Otherwise returns one `(instance_id, reason)` per
/// instance the engine refused — not the graph batch's business, because the
/// instance keeps its parked writes and the next batch tries again — beside
/// the ids that did take a slot, which the batch reports to the caller: a
/// `create_crumbs` that found no engine answered `attached: false`, and this
/// report is the only correction the caller gets.
pub fn attach_dormant_crumbs(
    state: &CrumbsState,
    registry: &mut GraphRegistry,
    engine: &Mutex<Option<EngineHandle>>,
) -> Result<CrumbsAttachReport, CrumbsRefusal> {
    let mut instances = state
        .instances
        .lock()
        .map_err(|err| CrumbsRefusal::lock_poisoned("crumbs state", &err))?;
    let mut engine_guard = engine
        .lock()
        .map_err(|e| CrumbsRefusal::lock_poisoned("engine", &e))?;
    let Some(engine_handle) = engine_guard.as_mut() else {
        return Ok(CrumbsAttachReport::default());
    };

    let mut report = CrumbsAttachReport::default();
    for (instance_id, instance) in instances.iter_mut() {
        let CrumbsEngineSlot::Dormant(parked) = &mut instance.engine_slot else {
            continue;
        };

        // The engine drops a refused batch whole, ring ends included, so the
        // ends are allocated here and adopted only once the batch is admitted.
        let (mut ends, slot_ends) = new_crumbs_rings();
        let plugin_id =
            match register_crumbs_slot(registry, engine_handle, &instance.metering, slot_ends) {
                Ok(plugin_id) => plugin_id,
                Err(reason) => {
                    // The parked writes are untouched: still dormant, still
                    // holding what the panel set, still attachable next batch.
                    report.refusals.push((instance_id.clone(), reason));
                    continue;
                }
            };

        let mut parked = std::mem::take(parked);
        std::mem::swap(&mut ends.recording, &mut parked.recording);
        instance.engine_slot = CrumbsEngineSlot::Attached { plugin_id, ends };
        replay_parked_writes(instance, parked);
        report.attached.push(instance_id.clone());
    }
    // Map iteration order is arbitrary and the report crosses to a caller, so
    // one batch's attach reads the same whichever order the map drew.
    report.attached.sort_unstable();
    Ok(report)
}

/// What one [`attach_dormant_crumbs`] pass did: the instances that took a slot
/// on the engine, and the ones it refused with the reason each carries.
#[derive(Debug, Default)]
pub struct CrumbsAttachReport {
    pub attached: Vec<String>,
    pub refusals: Vec<(String, CrumbsRefusal)>,
}

/// Every instance holding a slot on the live engine, as the graph mapper reads
/// it: instance id → engine plugin id.
///
/// The instance id is the device id. A Crumbs device carries no
/// `externalInstanceId` — the panel creates its runtime under the device's own
/// id — so this lookup is keyed by exactly what `map_device` reads off the
/// device, and the id it answers with is the effect the strip chain borrows.
///
/// A dormant instance is absent by construction: it owns no engine plugin id,
/// so there is nothing for a chain to splice and the mapper's own degradation
/// law is what answers for it.
///
/// Takes only the instances lock, so a caller already holding the registry
/// guard keeps the registry -> instances order every other path here follows.
/// A panic elsewhere does not withhold the lookup, on the same terms as every
/// other reader in this module ([`crate::state::locked_or_poisoned`]): the map
/// is a plain map that a panicked writer left readable, and refusing it would
/// degrade every Crumbs device in the batch that asked.
pub fn attached_crumbs_instances(state: &CrumbsState) -> HashMap<String, usize> {
    crate::state::locked_or_poisoned(&state.instances)
        .iter()
        .filter_map(|(instance_id, instance)| match instance.engine_slot {
            CrumbsEngineSlot::Attached { plugin_id, .. } => Some((instance_id.clone(), plugin_id)),
            CrumbsEngineSlot::Dormant(_) => None,
        })
        .collect()
}

/// Put every attached instance back to dormant, because the engine holding
/// their slots has been retired (`commands::engine_lifecycle`).
///
/// An `Attached` slot holds the command side of rings whose slot side went
/// with the retired engine's scheduler, so a write parked there reaches
/// nothing and the next [`attach_dormant_crumbs`] would skip the instance
/// entirely. Dormant is the state that instance was created in before any
/// engine existed, and it is the one the next graph batch re-registers from —
/// at the *new* device's sample rate, which is the whole reason the engine is
/// being replaced rather than restarted.
///
/// The parked-write table starts empty, because the params, the mode and the
/// active sample the panel set after the attach live only inside the engine's
/// own `CrumbsEngine` — [`CrumbsInstanceData`] mirrors none of them, so
/// there is nothing here to seed them from. The sample map is mirrored
/// command-side, so [`replay_parked_writes`] still refills the new engine's
/// pool from it; only the settings are lost, and the panel rewrites those on
/// its next write.
///
/// A take the audio thread had already handed off does survive, and only
/// because it is drained first: the commit ring's command side goes with the
/// slot being replaced, so a queued `PendingRecordingCommit` left there is a
/// recording the musician performed and the session then silently lost. The
/// drain lands it in `samples`, which is the command-side authority the next
/// attach refills the new engine's pool from. Its mirror pushes are lost with
/// the ring they land on, whichever way they go: the consumer is still alive
/// here — the scheduler owning `command_rx` goes with the handle the retire
/// drops after this drain — but a stalled engine has stopped draining, so the
/// command ring may hold anything from nothing to its full capacity. A push
/// lands while there is room and parks in `pending_mirror` once there is not.
/// Either outcome costs nothing: the ring and the pool it fed die with the
/// slot, but `pending_mirror` is a field of this instance rather than of the
/// slot, so it does not. Left alone it would carry a selection into the
/// replacement engine that the panel never asked this attach for, so the
/// detach below clears it once every id the mirror names is already in
/// `samples`, whether the drain above landed it there or a previous replay read
/// it from there — which sample is active afterward is the panel's to rewrite
/// once a retire has happened, not a stale mirror's. `samples` is what
/// [`replay_parked_writes`] rebuilds the *new* engine's pool from on the next
/// attach.
///
/// Takes the instances lock beneath the registry guard the retire's drain
/// holds, which is the registry -> instances order `apply_graph_commands` and
/// `create_crumbs` already establish.
/// Guarded phase: move ownership only. Materialization follows outside the registry.
pub(crate) fn detach_from_retired_engine(state: &CrumbsState) -> Vec<DrainedCrumbsWork> {
    let mut instances = crate::state::locked_or_poisoned(&state.instances);
    let mut work = Vec::new();
    for (instance_id, instance) in instances.iter_mut() {
        if matches!(instance.engine_slot, CrumbsEngineSlot::Dormant(_)) {
            continue;
        }
        let old = std::mem::replace(
            &mut instance.engine_slot,
            CrumbsEngineSlot::Dormant(DormantCrumbsWrites::default()),
        );
        if let CrumbsEngineSlot::Attached { mut ends, .. } = old {
            let mut parked = DormantCrumbsWrites::default();
            std::mem::swap(&mut ends.recording, &mut parked.recording);
            let take = recording::take_retired_from_engine(&parked.recording);
            work.push(DrainedCrumbsWork {
                instance_id: instance_id.clone(),
                incarnation: parked.recording.incarnation,
                take,
                _mirrors: std::mem::take(&mut instance.pending_mirror),
                _recycle: ends.pending_recycle.take(),
                ends,
            });
            instance.engine_slot = CrumbsEngineSlot::Dormant(parked);
        }
    }
    work
}
/// Whether `instance_id` holds a slot on the live engine. For tests outside
/// this module that drive an attach or a detach.
#[cfg(test)]
pub(crate) fn instance_is_attached(state: &CrumbsState, instance_id: &str) -> bool {
    let instances = crate::state::locked_or_poisoned(&state.instances);
    instances
        .get(instance_id)
        .is_some_and(|instance| matches!(instance.engine_slot, CrumbsEngineSlot::Attached { .. }))
}
