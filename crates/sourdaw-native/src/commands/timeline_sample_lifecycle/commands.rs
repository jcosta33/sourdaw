use super::descriptor::{MaterialDescriptor, MaterialKey, MAX_ID_BYTES, MAX_OWNERS};
use super::errors::TimelineMaterialError;
use super::residency::RetiredMaterial;
use crate::commands::graph_refusals::EngineNotRendering;
use crate::state::{AppState, TimelineSample};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum LifecycleRequest {
    Open,
    Prepare {
        owner: String,
        materials: Vec<MaterialDescriptor>,
    },
    Release {
        lease: String,
    },
    Retire {
        owner: String,
    },
}

pub async fn timeline_sample_lifecycle(request: Value, state: &AppState) -> Result<Value, String> {
    run_lifecycle_request(request, state).map_err(|e| e.to_string())
}

fn run_lifecycle_request(request: Value, state: &AppState) -> Result<Value, TimelineMaterialError> {
    let request: LifecycleRequest =
        serde_json::from_value(request).map_err(TimelineMaterialError::InvalidRequest)?;
    match request {
        LifecycleRequest::Open => {
            let mut pool = state.timeline_samples.lock()?;
            pool.residency.retired.retain(RetiredMaterial::reading);
            if pool.residency.owners.len()
                + pool.residency.retirement_fences.len()
                + pool
                    .residency
                    .retired
                    .iter()
                    .filter_map(|row| row.owner.as_deref())
                    .collect::<HashSet<_>>()
                    .len()
                >= MAX_OWNERS
            {
                return Err(TimelineMaterialError::OwnerRetirementCapacityExceeded);
            }
            if !pool.residency.fenced {
                if pool.has_legacy_material_readers() {
                    return Err(TimelineMaterialError::LegacyReadersActive);
                }
                pool.clear();
                pool.residency.fenced = true;
            }
            let owner = pool.residency.token("owner")?;
            pool.residency.owners.insert(owner.clone());
            Ok(json!({"owner": owner}))
        }
        LifecycleRequest::Prepare { owner, materials } => state
            .timeline_samples
            .lock()?
            .prepare_timeline_materials(owner, materials),
        LifecycleRequest::Release { lease } => {
            state.timeline_samples.lock()?.residency.release(&lease);
            Ok(json!({"released": true}))
        }
        LifecycleRequest::Retire { owner } => retire_owner(&owner, state),
    }
}

fn retire_owner(owner: &str, state: &AppState) -> Result<Value, TimelineMaterialError> {
    if owner.is_empty() || owner.len() > MAX_ID_BYTES {
        return Err(TimelineMaterialError::InvalidOwner);
    }
    // Same order as graph apply: registry -> engine -> samples. Nothing here
    // boots or stops the process-wide engine, capture, or hosted instances.
    let mut registry = state.graph.lock()?;
    let mut engine = state.engine.lock()?;
    let mut pool = state.timeline_samples.lock()?;
    pool.residency.close(owner);
    if registry.timeline_owner.as_deref() == Some(owner) {
        let mut working = registry.clone();
        let ops = working.take_topology_down();
        if let Some(engine) = engine.as_mut() {
            if !engine.is_rendering() {
                return Err(TimelineMaterialError::EngineNotRendering(
                    EngineNotRendering::TimelineRetirement,
                ));
            }
            engine
                .send_graph_batch(ops)
                .map_err(TimelineMaterialError::GraphRetirementRefused)?;
            let fence = working.record_fenced_batch();
            pool.residency
                .retirement_fences
                .insert(owner.into(), (working.engine_epoch, fence));
        }
        working.timeline_owner = None;
        working.runtime_revision += 1;
        *registry = working;
    }
    if let Some((epoch, fence)) = pool.residency.retirement_fences.get(owner).copied() {
        let landed = epoch != registry.engine_epoch
            || engine
                .as_mut()
                .is_none_or(|engine| engine.graph_progress_snapshot().batches_applied >= fence);
        if landed {
            pool.residency.retirement_fences.remove(owner);
        }
    }
    let remaining_readers = pool
        .residency
        .retired
        .iter()
        .filter(|row| row.owner.as_deref() == Some(owner) && row.reading())
        .count();
    let pending_fence = pool.residency.retirement_fences.contains_key(owner);
    Ok(json!({"complete": remaining_readers == 0 && !pending_fence,
        "remainingReaders": remaining_readers, "pendingFence": pending_fence, "residentBytes": pool.total_bytes(), "residentEntries": pool.len()}))
}

/// Tagged raw bytes: a reservation is revalidated under its pool lock before
/// decoding and publication. Closing an owner and publishing a sample cannot race.
pub async fn register_timeline_material(
    lease: String,
    source_id: String,
    version: String,
    sample_rate: f64,
    channels: u32,
    pcm: Vec<u8>,
    state: &AppState,
) -> Result<Value, String> {
    publish_timeline_material(
        lease,
        source_id,
        version,
        sample_rate,
        channels,
        &pcm,
        state,
    )
    .map_err(|e| e.to_string())
}

fn publish_timeline_material(
    lease: String,
    source_id: String,
    version: String,
    sample_rate: f64,
    channels: u32,
    pcm: &[u8],
    state: &AppState,
) -> Result<Value, TimelineMaterialError> {
    let mut pool = state.timeline_samples.lock()?;
    let held = pool
        .residency
        .leases
        .get(&lease)
        .ok_or(TimelineMaterialError::LeaseClosed)?;
    if !pool.residency.owners.contains(&held.owner) {
        return Err(TimelineMaterialError::OwnerClosed);
    }
    let key = MaterialKey {
        owner: held.owner.clone(),
        source_id,
        version,
    };
    if !held.keys.contains(&key) {
        return Err(TimelineMaterialError::UploadOutsideLease);
    }
    let row = pool
        .residency
        .materials
        .get_mut(&key)
        .ok_or(TimelineMaterialError::ReservationDisappeared)?;
    if row.descriptor.sample_rate != sample_rate
        || row.descriptor.channels != channels as usize
        || row.descriptor.bytes()? != pcm.len()
    {
        return Err(TimelineMaterialError::UploadMismatch);
    }
    let stride = channels as usize * 4;
    if let Some(sample) = &row.sample {
        let equal = pcm.chunks_exact(stride).enumerate().all(|(i, frame)| {
            sample.left[i].to_bits() == u32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]])
                && (channels == 1
                    || sample.right[i].to_bits()
                        == u32::from_le_bytes([frame[4], frame[5], frame[6], frame[7]]))
        });
        if !equal {
            return Err(TimelineMaterialError::VersionImmutable);
        }
    } else {
        let left: Arc<[f32]> = pcm
            .chunks_exact(stride)
            .map(|frame| f32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]))
            .collect();
        let right: Arc<[f32]> = if channels == 2 {
            pcm.chunks_exact(stride)
                .map(|frame| f32::from_le_bytes([frame[4], frame[5], frame[6], frame[7]]))
                .collect()
        } else {
            Arc::from([])
        };
        row.sample = Some(TimelineSample {
            left,
            right,
            sample_rate: sample_rate as f32,
        });
    }
    Ok(json!({"frames": row.descriptor.frames}))
}
