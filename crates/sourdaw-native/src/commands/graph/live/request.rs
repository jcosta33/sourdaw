use super::super::mapping::{
    grand_boule_preview_addresses, is_clap_aux_return_edit, parse_batch,
    project_clap_detector_target, project_vst3_detector_target, resolve_live_clap_return,
    result_json, validate_correlation,
};
use super::super::registry::GraphRegistry;
use super::super::wire::{
    GraphApplyResultPayload, GraphBatchPayload, GraphCommandPayload, Vst3AuxSourcePayload,
    Vst3DetectorTargetPayload,
};
use crate::commands::graph_refusals::GraphRefusal;
use crate::state::{AppState, TimelineSamplePool};
use daw_engine::timeline::ClapAuxReturnReadiness;
use serde_json::Value;

/// A live batch after shape validation: what it carries, which standalone rules
/// it satisfies, and the two single-command forms the apply stages read.
pub(in crate::commands::graph) struct LiveRequest {
    pub(in crate::commands::graph) batch: GraphBatchPayload,
    pub(in crate::commands::graph) has_aux_edit: bool,
    pub(in crate::commands::graph) rolling_aux: Option<(String, String, u64)>,
    pub(in crate::commands::graph) vst3_setup: Option<Vst3DetectorTargetPayload>,
    pub(in crate::commands::graph) vst3_aux_setup: Option<Vst3AuxSourcePayload>,
}

/// Parse and shape-check one live batch. The refusal is the reason text a
/// rejected result carries; serialization of that result is the caller's step.
pub(in crate::commands::graph) fn parse_request(batch: Value) -> Result<LiveRequest, String> {
    let batch = match parse_batch(batch) {
        Ok(batch) => batch,
        Err(reason) => return Err(reason.to_string()),
    };

    let project_clap_target = batch.commands.iter().find_map(project_clap_detector_target);
    if project_clap_target.is_some() && (batch.commands.len() != 1 || batch.replace_topology) {
        return Err(GraphRefusal::ProjectClapDetectorStandalone.to_string());
    }

    let project_vst3_target = batch.commands.iter().find_map(project_vst3_detector_target);
    if project_vst3_target.is_some() && (batch.commands.len() != 1 || batch.replace_topology) {
        return Err(GraphRefusal::DetectorVst3Standalone.to_string());
    }

    let has_aux_edit = batch.commands.iter().any(is_clap_aux_return_edit);
    if has_aux_edit && (batch.commands.len() != 1 || batch.replace_topology) {
        return Err(GraphRefusal::ClapAuxStandalone.to_string());
    }

    let rolling_aux = match batch.commands.first() {
        Some(
            GraphCommandPayload::DisconnectLiveClapAuxReturn {
                bus_id,
                engine_incarnation,
                connected_batch,
                extra,
            }
            | GraphCommandPayload::DisconnectLiveVst3AuxReturn {
                bus_id,
                engine_incarnation,
                connected_batch,
                extra,
            },
        ) => {
            if !extra.is_empty() {
                return Err(GraphRefusal::ClapAuxDisconnectScope.to_string());
            }
            Some((bus_id.clone(), engine_incarnation.clone(), *connected_batch))
        }
        _ => None,
    };

    let vst3_setup = batch.commands.iter().find_map(|command| match command {
        GraphCommandPayload::ConnectVst3Detector { target, .. } => Some(target.clone()),
        _ => None,
    });
    if vst3_setup.is_some() && (batch.commands.len() != 1 || batch.replace_topology) {
        return Err(GraphRefusal::DetectorVst3Standalone.to_string());
    }

    let vst3_aux_setup = batch.commands.iter().find_map(|command| match command {
        GraphCommandPayload::ConnectVst3AuxReturn { source, .. } => Some(source.clone()),
        _ => None,
    });

    Ok(LiveRequest {
        batch,
        has_aux_edit,
        rolling_aux,
        vst3_setup,
        vst3_aux_setup,
    })
}

/// The stopped/playing rules a live batch's detector and aux edits obey, read
/// against the engine position and the still-live graph. `Err(answer)` is the
/// rejected result the caller returns unchanged.
pub(in crate::commands::graph) fn check_transport_rules(
    engine: &mut daw_engine::EngineHandle,
    registry: &GraphRegistry,
    rolling_aux: Option<(&str, &str, u64)>,
    has_detector_edit: bool,
    has_aux_edit: bool,
    project_detector_stopped_fence: Option<u64>,
    baseline_fence: u64,
) -> Result<(), Result<Value, GraphRefusal>> {
    // This snapshot pairs stopped state with the fence that published it.
    // An earlier queued Play is authoritative even before it reaches the callback.
    if has_detector_edit {
        let position = engine.transport_position_snapshot();
        if position.playing
            || position.batches_applied != baseline_fence
            || project_detector_stopped_fence.is_some_and(|fence| fence != baseline_fence)
        {
            return Err(result_json(&GraphApplyResultPayload::rejected(
                GraphRefusal::DetectorRequiresStopped.to_string(),
            )));
        }
    }
    if let Some((bus_id, engine_incarnation, connected_batch)) = rolling_aux {
        let position = engine.transport_position_snapshot();
        if !position.playing || position.batches_applied != baseline_fence {
            return Err(result_json(&GraphApplyResultPayload::rejected(
                GraphRefusal::ClapAuxRequiresPlaying.to_string(),
            )));
        }
        let bus =
            match resolve_live_clap_return(registry, bus_id, engine_incarnation, connected_batch) {
                Ok((_, bus)) => bus,
                Err(reason) => {
                    return Err(result_json(&GraphApplyResultPayload::rejected(
                        reason.to_string(),
                    )))
                }
            };
        if !position
            .clap_aux_return_readiness
            .contains(&Some((bus, ClapAuxReturnReadiness::Ready)))
        {
            return Err(result_json(&GraphApplyResultPayload::rejected(
                GraphRefusal::ClapAuxUnavailable.to_string(),
            )));
        }
    } else if has_aux_edit {
        let position = engine.transport_position_snapshot();
        if position.playing || position.batches_applied != baseline_fence {
            return Err(result_json(&GraphApplyResultPayload::rejected(
                GraphRefusal::ClapAuxRequiresStopped.to_string(),
            )));
        }
    }
    Ok(())
}

/// The correlation, preview-address and preview-only admission a live batch
/// runs against the live registry before the engine is started.
pub(in crate::commands::graph) fn check_registry_and_preview(
    registry: &GraphRegistry,
    batch: &GraphBatchPayload,
) -> Result<(usize, bool), Result<Value, GraphRefusal>> {
    // The race check runs before the lazy bootstrap: a batch that already
    // lost refuses before the graph changes, and a batch that cannot apply
    // must not be the one that starts an engine.
    if let Err(reason) = validate_correlation(batch.correlation.as_ref(), registry.runtime_revision)
    {
        return Err(result_json(&GraphApplyResultPayload::rejected(
            reason.to_string(),
        )));
    }

    let mut preview_count = 0;
    for target in grand_boule_preview_addresses(&batch.commands) {
        if let Err(reason) = target.resolve(registry) {
            return Err(result_json(&GraphApplyResultPayload::rejected(
                reason.to_string(),
            )));
        }
        preview_count += 1;
    }
    let preview_only = preview_count > 0 && preview_count == batch.commands.len();
    Ok((preview_count, preview_only))
}

/// The timeline-material lease check a live batch runs before the engine is
/// started. The pool lock is taken and released inside this check.
pub(in crate::commands::graph) fn check_material_lease(
    state: &AppState,
    batch: &GraphBatchPayload,
) -> Result<(), Result<Value, GraphRefusal>> {
    let samples = match state.timeline_samples.lock() {
        Ok(samples) => samples,
        Err(error) => {
            return Err(Err(GraphRefusal::Poisoned {
                cause: error.to_string(),
            }));
        }
    };
    if let Some(lease) = &batch.timeline_lease {
        if let Err(reason) = samples.timeline_lease_owner(lease) {
            return Err(result_json(&GraphApplyResultPayload::rejected(
                reason.to_string(),
            )));
        }
    } else if samples.residency.fenced() {
        return Err(result_json(&GraphApplyResultPayload::rejected(
            "Graph batch requires a timeline material lease".into(),
        )));
    }
    Ok(())
}

/// The preview addresses a mixed batch must still resolve against the working
/// registry after preparation.
pub(in crate::commands::graph) fn check_working_previews(
    working: &GraphRegistry,
    batch: &GraphBatchPayload,
) -> Result<(), GraphRefusal> {
    for target in grand_boule_preview_addresses(&batch.commands) {
        target.resolve(working)?;
    }
    Ok(())
}

/// The exact timeline-material lease recheck a batch runs at publication,
/// after any released-lock preparation stage.
pub(in crate::commands::graph) fn check_material_lease_after_preparation(
    samples: &TimelineSamplePool,
    timeline_lease: Option<&String>,
    working: &GraphRegistry,
) -> Result<(), GraphRefusal> {
    // An incoming owner can retire without moving the committed graph's
    // revision or fence. Keep this exact lease alive through publication and
    // residency recording, rather than trusting only the generation check.
    if let Some(lease) = timeline_lease {
        samples
            .timeline_lease_owner(lease)
            .map_err(GraphRefusal::TimelineMaterial)
            .and_then(|owner| {
                if working.timeline_owner.as_deref() == Some(owner) {
                    Ok(())
                } else {
                    Err(GraphRefusal::TimelineOwnedElsewhere)
                }
            })
    } else if samples.residency.fenced() {
        Err(GraphRefusal::TimelineLeaseRequired)
    } else {
        Ok(())
    }
}
