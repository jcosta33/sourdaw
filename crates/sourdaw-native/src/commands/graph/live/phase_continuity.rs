use super::super::mapping::canonical_clip_commands;
use super::super::registry::GraphRegistry;
use super::super::wire::{GraphBatchPayload, GraphCommandPayload, LoopContinuityPayload};
use crate::commands::engine_transport::loop_region;
use crate::commands::graph_refusals::GraphRefusal;
use crate::state::TimelineSamplePool;
use daw_engine::scheduler::{GraphCommand, TransportPositionSnapshot};
use daw_engine::transport_map::{AuthoredLoopBounds, LoopRegion};
use std::collections::HashSet;

pub(in crate::commands::graph) fn prepared_loop_position_matches(
    position: TransportPositionSnapshot,
    expected_fence: u64,
    previous: LoopRegion,
    authored: Option<AuthoredLoopBounds>,
) -> bool {
    position.batches_applied == expected_fence
        && position.loop_region == previous
        && position.authored_loop == authored
}

pub(in crate::commands::graph) fn phase_continuity_request(
    batch: &GraphBatchPayload,
) -> Result<Option<(&LoopContinuityPayload, HashSet<&str>)>, String> {
    let requests = batch
        .commands
        .iter()
        .filter(|command| {
            matches!(
                command,
                GraphCommandPayload::SetTransportMaps {
                    phase_continuity: Some(_),
                    ..
                }
            )
        })
        .count();
    if requests == 0 {
        return Ok(None);
    }
    let Some(GraphCommandPayload::SetTransportMaps {
        phase_continuity: Some(phase),
        ..
    }) = batch.commands.first()
    else {
        return Err("phase continuity requires maps first".into());
    };
    if requests != 1 || batch.replace_topology || batch.timeline_lease.is_none() {
        return Err("phase continuity requires one leased clip replacement".into());
    }
    if phase.recovery_fence.is_some() {
        if batch.commands.len() != 1 {
            return Err("phase recovery requires only transport maps".into());
        }
        return Ok(Some((phase, HashSet::new())));
    }
    let strips = canonical_clip_commands(&batch.commands[1..])
        .filter(|strips| !strips.is_empty())
        .ok_or_else(|| "phase continuity requires a canonical clip replacement".to_string())?;
    Ok(Some((phase, strips)))
}

pub(in crate::commands::graph) fn phase_continuity_eligible(
    batch: &GraphBatchPayload,
    request: &(&LoopContinuityPayload, HashSet<&str>),
    registry: &GraphRegistry,
    engine: &mut daw_engine::EngineHandle,
    samples: &TimelineSamplePool,
) -> Result<bool, String> {
    let (phase, strips) = request;
    if phase
        .recovery_fence
        .is_some_and(|fence| fence != registry.batches_sent())
    {
        return Err("phase recovery fence changed".into());
    }
    if registry.engine_incarnation().as_deref() != Some(phase.engine_incarnation.as_str())
        || !engine.is_rendering()
    {
        return Err("phase continuity engine changed or is not rendering".into());
    }
    let lease = batch
        .timeline_lease
        .as_ref()
        .ok_or_else(|| "phase continuity requires a material lease".to_string())?;
    let owner = samples
        .timeline_lease_owner(lease)
        .map_err(|reason| reason.to_string())?;
    if registry.timeline_owner.as_deref() != Some(owner) {
        return Err("phase continuity material owner changed".into());
    }
    let previous = loop_region(Some(phase.previous_loop_region), engine.sample_rate())
        .map_err(|reason| reason.to_string())?;
    let previous_bounds = phase
        .previous_loop_region
        .authored_bounds
        .and_then(|bounds| AuthoredLoopBounds::new(bounds.start_beat, bounds.end_beat));
    let position = engine.transport_position_snapshot();
    if previous_bounds.is_none()
        || !prepared_loop_position_matches(
            position,
            registry.batches_sent(),
            previous,
            previous_bounds,
        )
    {
        return Err("phase continuity loop or fence changed".into());
    }
    if phase.recovery_fence.is_none() && !registry.track_clip_coverage_matches(strips) {
        return Err("phase continuity clip coverage changed".into());
    }
    Ok(previous.active_end().is_some()
        && position.playing
        && !registry.has_input_monitoring()
        && !registry.has_note_sink()
        && engine.retrospective_capture_target().is_none()
        && !registry.has_admitted_ramp()
        && !registry.has_pending_automation()
        && !registry.has_pending_device_params())
}

pub(in crate::commands::graph) fn phase_projection_matches(
    phase: &LoopContinuityPayload,
    sample_rate: f32,
    ops: &[GraphCommand],
) -> bool {
    let Ok(previous) = loop_region(Some(phase.previous_loop_region), sample_rate) else {
        return false;
    };
    let previous_bounds = phase
        .previous_loop_region
        .authored_bounds
        .and_then(|bounds| AuthoredLoopBounds::new(bounds.start_beat, bounds.end_beat));
    let Some(GraphCommand::InstallTransportMaps {
        maps,
        region,
        authored_loop: Some(bounds),
        ..
    }) = ops.first()
    else {
        return false;
    };
    region.active_end().is_some()
        && region.end_frame < previous.end_frame
        && Some(*bounds) == previous_bounds
        && maps.supports_loop_projection(*region, *bounds)
}

pub(in crate::commands::graph) fn phase_clip_capacity_refusal(reason: &GraphRefusal) -> bool {
    match reason {
        GraphRefusal::Commands(refusals) => {
            !refusals.is_empty()
                && refusals
                    .iter()
                    .all(|(_, reason)| matches!(reason, GraphRefusal::ClipCapacity { .. }))
        }
        _ => false,
    }
}

pub(in crate::commands::graph) fn phase_ring_capacity_refusal(
    reason: &daw_engine::CommandError,
) -> bool {
    matches!(reason, daw_engine::CommandError::QueueFull)
}
