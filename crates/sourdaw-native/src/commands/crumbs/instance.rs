//! Crumbs instance lifecycle: create and destroy, and the capture-ceiling
//! admission they share. This is the only lifecycle edge that holds the graph
//! registry, the instances map and the engine mutex at once, in the order
//! **registry -> instances -> engine**. Engine slots register through
//! `attach`, and slot-registration fences are numbered there.

use std::collections::HashMap;
use std::sync::Arc;

use crate::commands::instance_id::check_instance_id;
use crate::state::AppState;
use daw_dsp::crumbs::engine::CrumbsMetering;
use daw_engine::scheduler::CRUMBS_CAPTURE_RESERVE;
use daw_engine::EngineHandle;
use serde::{Deserialize, Serialize};

use super::attach::register_crumbs_slot;
use super::errors::CrumbsRefusal;
use super::state::{
    new_crumbs_rings, CrumbsEngineSlot, CrumbsInstanceData, CrumbsState, DormantCrumbsWrites,
};
use crate::commands::graph::GraphRegistry;

// ── Commands ───────────────────────────────────────────────────────────

/// Refuse when the session already holds its ceiling of live crumbs
/// instances.
///
/// Each live instance holds one slot of the shared effect table and one seat
/// on the engine's captured-input bus — a dormant one takes both the moment it
/// attaches, so it is counted here exactly like an attached one and attaching
/// every instance the map holds cannot overrun the reserve. The app renders
/// exactly one Crumbs panel, and re-pointing it tears the old instance down
/// asynchronously while the new one is already being created, so two can be
/// live at once. The gate this enforces is the instance map itself: a destroy
/// removes its map entry
/// before the engine slot's retirement has drained, so re-points inside that
/// teardown window can admit a third engine slot past this check — at that
/// extreme the engine's own callback-time capacity check is the last line.
/// Inside the gate, the refusal reaches the panel instead of dying as a
/// counter on the audio callback that leaves armed recording capturing
/// silence with nothing saying why.
///
/// Takes the map `create_crumbs` already holds: the check and the insert stay
/// inside that one critical section, so a create that parked mid-registration
/// cannot let a concurrent create read the same live count and slip past the
/// ceiling.
pub(super) fn ensure_crumbs_capture_headroom(
    instances: &HashMap<String, CrumbsInstanceData>,
) -> Result<(), CrumbsRefusal> {
    if instances.len() >= CRUMBS_CAPTURE_RESERVE {
        return Err(CrumbsRefusal::CaptureHeadroomExhausted);
    }
    Ok(())
}

/// Create a new crumbs engine instance.
///
/// Takes no sample rate: the sampler records the engine's own input tap and
/// renders on the engine's own callback, so its only correct rate is the
/// device's, read from the engine handle. A rate supplied by a caller would
/// stamp every committed take — and clamp `record_max_samples` — against a
/// number the device never ran at.
///
/// Answers whether the instance took an engine slot. `attached` is false for
/// the dormant case below, and the next graph batch is what turns it true —
/// the caller has no other way to tell a sampler the engine is rendering from
/// one still waiting for its first batch.
///
/// A missing engine degrades rather than refuses (#2265). The engine starts
/// lazily on the first graph batch, which the app sends on play, so refusing
/// here left every panel opened before the first play dead. The instance is
/// created dormant instead: parameters, mode and the active sample are parked
/// command-side, and [`attach_dormant_crumbs`] registers it — and replays
/// them — on that first batch.
pub async fn create_crumbs(
    instance_id: String,
    state: &CrumbsState,
    app_state: &AppState,
) -> Result<CrumbsCreateResult, String> {
    check_instance_id(&instance_id).map_err(|refusal| refusal.to_string())?;

    // Three locks, taken registry -> instances -> engine. `apply_graph_commands`
    // already establishes that order — it holds the registry guard, then its
    // attach locks instances then engine — so a create cannot invert against a
    // concurrent batch. The registry guard is acquired here, ahead of
    // instances, purely to keep that ordering law; its record_fenced_batch()
    // call is only ever reached below, inside the registration block, so a
    // dormant create (no engine found) never touches the counter.
    let mut registry_guard = app_state
        .graph
        .lock()
        .map_err(|error| format!("Failed to lock graph registry: {error}"))?;

    // The instances lock is taken second and held through the engine
    // registration to the insert at the bottom, so the headroom decision and
    // the insert are one critical section — a count-then-act split here is
    // what let two concurrent creates both observe the same live count and
    // both register against a ceiling with one slot left. Every path holding
    // both of these locks takes them instances -> engine; `destroy_crumbs`
    // already held exactly that order, so this hold cannot invert against it
    // — including across the re-point's concurrent create/destroy pair.
    let mut instances = state
        .instances
        .lock()
        .map_err(|err| format!("Failed to lock crumbs state: {err}"))?;

    // The map is also the ownership ledger for each runtime. Reject an
    // existing id before allocating rings or registering anything engine-side;
    // otherwise the insert below replaces the first ledger entry and strands
    // its slot.
    if instances.contains_key(&instance_id) {
        return Err(CrumbsRefusal::AlreadyExists { instance_id }.to_string());
    }

    ensure_crumbs_capture_headroom(&instances).map_err(|refusal| refusal.to_string())?;

    let metering = Arc::new(CrumbsMetering::default());

    #[cfg(test)]
    state.notify_create_before_engine_lock();

    // The engine guard is scoped to the registration alone — it is the
    // engine-wide mutex, not this instance's — while the instances guard
    // above spans the whole create, per the ordering law stated there. The
    // registry guard is used here too, alongside the engine guard, because
    // this is the one branch that can actually publish a fence to number.
    let engine_slot = {
        let mut engine_guard = app_state
            .engine
            .lock()
            .map_err(|e| format!("Failed to lock engine: {e}"))?;

        match engine_guard.as_mut() {
            Some(engine_handle) => {
                let (ends, slot_ends) = new_crumbs_rings();
                let plugin_id =
                    register_crumbs_slot(&mut registry_guard, engine_handle, &metering, slot_ends)
                        .map_err(|refusal| refusal.to_string())?;
                CrumbsEngineSlot::Attached { plugin_id, ends }
            }
            None => CrumbsEngineSlot::Dormant(DormantCrumbsWrites::default()),
        }
    };

    let attached = matches!(engine_slot, CrumbsEngineSlot::Attached { .. });
    instances.insert(
        instance_id,
        CrumbsInstanceData {
            samples: HashMap::new(),
            metering,
            engine_slot,
            next_sample_id: 1,
            pending_mirror: Vec::new(),
        },
    );
    Ok(CrumbsCreateResult { attached })
}

/// What a create left behind, as the caller reads it: whether the instance
/// holds a slot on a running engine, or is dormant until the next graph batch
/// attaches it.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrumbsCreateResult {
    pub attached: bool,
}

/// Destroy a crumbs engine instance.
///
/// The instance's chain entries go before its retirement, for the reason
/// `release_then_retire_engine_plugin` states for a hosted plugin: a chain
/// entry naming a retired effect is counted nowhere — the scheduler's
/// `run_device` and `run_generator` both return on a failed effect-table
/// lookup — so it stands as a silent passthrough until a topology replacement
/// clears it, and a rolling engine never gets one. Releasing first closes that
/// hole before it can exist.
///
/// Three locks, taken registry -> instances -> engine, the order
/// [`create_crumbs`] and `apply_graph_commands` already establish.
pub async fn destroy_crumbs(
    instance_id: String,
    state: &CrumbsState,
    app_state: &AppState,
) -> Result<(), String> {
    let mut registry_guard = app_state
        .graph
        .lock()
        .map_err(|error| format!("Failed to lock graph registry: {error}"))?;

    let mut instances = state
        .instances
        .lock()
        .map_err(|err| format!("Failed to lock crumbs state: {err}"))?;

    let Some(instance) = instances.get(&instance_id) else {
        return Ok(());
    };

    // A dormant instance owns nothing engine-side — its slot was never
    // published, so no chain can hold it — and the map entry is the whole of
    // it.
    let CrumbsEngineSlot::Attached { plugin_id, .. } = instance.engine_slot else {
        instances.remove(&instance_id);
        return Ok(());
    };

    // Keep the ownership ledger intact until every fallible lock and the
    // scheduler-removal admission succeed. A full command ring means the
    // runtime is still live, so its map entry must remain reachable for
    // retry.
    let mut engine_guard = app_state
        .engine
        .lock()
        .map_err(|e| format!("Failed to lock engine: {e}"))?;

    if let Some(ref mut engine_handle) = *engine_guard {
        release_chain_entries(&mut registry_guard, engine_handle, plugin_id);
        // No matching unregister: removal takes the id off the capture ledger
        // and off the callback's input bus with the slot it belongs to, so an
        // unregister here would be a second release of a consumer that is
        // already gone.
        engine_handle
            .remove_plugin(plugin_id)
            .map_err(|error| error.to_string())?;
    }

    // Once queued, scheduler retirement is inevitable. No fallible work may
    // follow before command-side ownership is erased.
    if let Some(take) = &instance.recording().take {
        take.invalidate();
    }
    instances.remove(&instance_id);
    Ok(())
}

/// Take every strip chain entry naming `plugin_id` out of the live graph,
/// ahead of the retirement that follows.
///
/// Computed on a working clone and committed only once the ring has taken the
/// batch, the law `map_batch` follows: a registry that had already forgotten a
/// chain entry the engine still holds could never name it again. A refused
/// release is logged and the retirement still goes — refusing here would
/// abandon a destroy the caller has already begun, and the entry the registry
/// keeps is what lets a later batch unlink it.
fn release_chain_entries(
    registry: &mut GraphRegistry,
    engine_handle: &mut EngineHandle,
    plugin_id: usize,
) {
    let mut working = registry.clone();
    let release = working.release_engine_plugin(plugin_id);
    if release.ops.is_empty() {
        return;
    }
    // The reserved slot is the `RemovePlugin` push the caller makes next: the
    // retirement must not find the ring full behind this release.
    match engine_handle.send_graph_batch_with_headroom(release.ops, 1) {
        Ok(()) => {
            working.record_fenced_batch();
            *registry = working;
        }
        Err(error) => eprintln!("[Crumbs] chain release before destroy was refused: {error:?}"),
    }
}
