use super::super::device::{native_grinder_inputs, AttachedCrumbs, HostedInstances, MapEnv};
use super::super::registry::{strip_reports, GraphRegistry};
use super::super::wire::{
    GraphApplyResultPayload, GraphBatchPayload, GraphCommandPayload, MAX_BATCH_COMMANDS,
};
use super::detectors::is_detector_edit;
use super::{map_command, MapAccumulators};
use super::MappedBatch;
use crate::commands::engine_transport::TransportMapsApplied;
use crate::commands::graph_refusals::GraphRefusal;
use crate::commands::levain::LevainBankStore;
use crate::state::TimelineSamplePool;
use daw_engine::scheduler::GraphCommand;
use serde::Deserialize;
use serde_json::Value;

/// Map a whole batch. `registry` is the caller's working clone; on `Err`
/// nothing built here may be applied and the clone is discarded — including
/// the queue ledger, which is written back onto the clone only on success.
///
/// `hosted` is the hosted plugin instances a device may bind to, read once on
/// the control thread before the batch is mapped, under the law of the graph
/// the batch is for ([`HostedInstances`]): the live engine's own instances, or
/// the attached effects an offline render rebuilds. It comes back carrying the
/// instances an offline mapping bound.
///
/// `attached_crumbs` is the Crumbs instances the engine holds, and it comes
/// back carrying the ones this batch named ([`AttachedCrumbs`]). Kept apart
/// from `hosted` rather than merged into it: the two are
/// different id spaces — a hosted plugin's instance id against a Crumbs
/// device's own id — and a miss in each carries its own reason. It is empty for
/// every offline path: an offline render builds no Crumbs instance.
pub(in crate::commands::graph) fn map_batch(
    batch: &GraphBatchPayload,
    registry: &mut GraphRegistry,
    samples: &TimelineSamplePool,
    sample_rate: f32,
    hosted: &mut HostedInstances,
    attached_crumbs: &mut AttachedCrumbs,
    levain_banks: &mut LevainBankStore,
) -> Result<MappedBatch, GraphRefusal> {
    if batch.schema_version != 1 && batch.schema_version != 2 {
        return Err(GraphRefusal::UnsupportedSchemaVersion {
            schema_version: batch.schema_version,
        });
    }
    let has_touch = batch
        .commands
        .iter()
        .any(|command| matches!(command, GraphCommandPayload::HostedParameterTouch { .. }));
    if has_touch && registry.pending_hosted_touch_count() >= 128 {
        return Err(GraphRefusal::HostedTouchUnavailable(
            "The native Touch observation queue is full",
        ));
    }
    if has_touch && batch.commands.len() != 1 {
        return Err(GraphRefusal::HostedTouchUnavailable(
            "A hosted Touch transition requires its own callback batch",
        ));
    }
    let model_inputs = native_grinder_inputs(batch)?;
    if !model_inputs.is_empty() && batch.schema_version != 2 {
        return Err(GraphRefusal::NamRequiresSchemaVersion2);
    }
    if batch.commands.len() > MAX_BATCH_COMMANDS {
        return Err(GraphRefusal::BatchTooLarge {
            commands: batch.commands.len(),
        });
    }

    if let Some(lease) = &batch.timeline_lease {
        let owner = samples
            .timeline_lease_owner(lease)
            .map_err(GraphRefusal::TimelineMaterial)?;
        if !batch.replace_topology
            && registry
                .timeline_owner
                .as_deref()
                .is_some_and(|current| current != owner)
        {
            return Err(GraphRefusal::TimelineOwnedElsewhere);
        }
    } else if samples.residency.fenced() {
        return Err(GraphRefusal::TimelineLeaseRequired);
    }
    let mut ops = Vec::new();
    // A replacing batch tears the previous topology down inside its own fence,
    // so the swap is one step for the audio thread: no block renders the old
    // graph beside the new one, and none renders neither. The ledger is seeded
    // after the teardown because the teardown clears it.
    if batch.replace_topology {
        ops.extend(registry.take_topology_down());
    }
    if let Some(lease) = &batch.timeline_lease {
        registry.timeline_owner = Some(
            samples
                .timeline_lease_owner(lease)
                .map_err(GraphRefusal::TimelineMaterial)?
                .into(),
        );
    }
    let mut touched: Vec<String> = Vec::new();
    let mut refusals: Vec<(usize, GraphRefusal)> = Vec::new();
    let mut budgets = registry.seed_queue_budgets();

    struct CreatedStrip {
        op_index: usize,
        strip_id: String,
        initial_muted: bool,
        initial_solo_gated: bool,
        initial_solo_gate_authoritative: bool,
    }

    let mut playing = false;
    let mut transport_applied: Option<TransportMapsApplied> = None;
    let mut created_strips: Vec<CreatedStrip> = Vec::new();
    for (index, command) in batch.commands.iter().enumerate() {
        if let GraphCommandPayload::SetTransport { playing: next, .. } = command {
            playing = *next;
        }
        if playing && is_detector_edit(command) {
            refusals.push((index, GraphRefusal::DetectorRequiresStopped));
            continue;
        }
        let op_start = ops.len();
        if let Err(reason) = map_command(
            command,
            registry,
            samples,
            batch.timeline_lease.as_deref(),
            MapEnv {
                sample_rate,
                hosted: &mut *hosted,
                attached_crumbs: &mut *attached_crumbs,
                levain_banks: &mut *levain_banks,
                ops: &mut ops,
            },
            MapAccumulators {
                budgets: &mut budgets,
                touched: &mut touched,
                transport_applied: &mut transport_applied,
            },
        ) {
            refusals.push((index, reason));
        } else {
            match command {
                GraphCommandPayload::CreateTrackStrip {
                    track_id,
                    state,
                    honor_muted,
                    ..
                } => {
                    created_strips.push(CreatedStrip {
                        op_index: op_start,
                        strip_id: track_id.clone(),
                        initial_muted: *honor_muted && state.muted,
                        initial_solo_gated: state.solo_gated,
                        initial_solo_gate_authoritative: state.solo_gate_authoritative,
                    });
                }
                GraphCommandPayload::CreateBusStrip {
                    bus_id,
                    state,
                    honor_muted,
                    ..
                } => {
                    created_strips.push(CreatedStrip {
                        op_index: op_start,
                        strip_id: bus_id.clone(),
                        initial_muted: *honor_muted && state.muted,
                        initial_solo_gated: state.solo_gated,
                        initial_solo_gate_authoritative: state.solo_gate_authoritative,
                    });
                }
                _ => {}
            }
        }
    }

    if !refusals.is_empty() {
        return Err(GraphRefusal::Commands(refusals));
    }

    registry.validate_detector_arrival()?;

    if !created_strips.is_empty() {
        let any_solo = registry.any_soloed();
        for created in created_strips {
            let Some(strip) = registry.strip(&created.strip_id) else {
                continue;
            };
            let vca = strip.vca_id().and_then(|id| registry.vca(id));
            let settled_mute_closed = created.initial_muted || vca.is_some_and(|v| v.muted());
            let effectively_soloed = strip.soloed() || vca.is_some_and(|v| v.soloed());
            let settled_solo_closed = if created.initial_solo_gate_authoritative {
                created.initial_solo_gated
            } else if created.initial_solo_gated {
                true
            } else if strip.solo_safe() || !any_solo {
                false
            } else {
                !effectively_soloed && !registry.strip_routed_to_effectively_soloed(strip.output())
            };
            match ops.get_mut(created.op_index) {
                Some(GraphCommand::AddTrack(track)) => {
                    track.set_settled_gates(settled_mute_closed, settled_solo_closed);
                }
                Some(GraphCommand::AddBus(bus)) => {
                    bus.set_settled_gates(settled_mute_closed, settled_solo_closed);
                }
                _ => {}
            }
        }
    }

    // The fence horizon advances with the ledger it numbers. `registry` is
    // the caller's working clone: a batch that maps but is never sent (a
    // refused push, an offline mapping) discards the clone and the count
    // with it, so a committed registry's count is exactly the fences the
    // engine has been handed.
    registry.commit_queue_budgets(budgets);

    // The reports are a final pass over the post-batch registry: what each
    // touched strip's chain really holds after everything applied, never an
    // echo of any one command's request.
    let reports = strip_reports(registry, &touched)?;
    Ok(MappedBatch {
        ops,
        reports,
        loop_enabled: transport_applied.as_ref().map(|maps| maps.loop_enabled),
        authored_loop_frames_match: transport_applied
            .and_then(|maps| maps.authored_loop_frames_match),
    })
}

pub(in crate::commands::graph) fn parse_batch(
    batch: Value,
) -> Result<GraphBatchPayload, GraphRefusal> {
    serde_json::from_value(batch).map_err(GraphRefusal::InvalidBatch)
}

/// What a live batch's correlation claims — the runtime revision it was
/// built against. `projectRevision` rides the same object but belongs to
/// project truth; the TS side owns comparing it, so it is not read here.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::commands::graph) struct CorrelationClaims {
    pub(in crate::commands::graph) app_revision: u64,
}

/// The batch law's race check (`AudioGraphBackend.ts`): a correlated batch
/// claims the live-engine revision it was built against, and a claim the
/// engine has moved past means the batch already lost — it refuses here,
/// before the graph changes. No correlation means "not correlated": the one
/// uncorrelated producer renders a snapshot no live document races, so there
/// is nothing to validate. A correlation that cannot be read is a refusal
/// too, never a silent skip — a claim this side cannot check must not pass
/// as checked.
pub(in crate::commands::graph) fn validate_correlation(
    correlation: Option<&Value>,
    runtime_revision: u64,
) -> Result<(), GraphRefusal> {
    let Some(correlation) = correlation else {
        return Ok(());
    };
    let claims: CorrelationClaims =
        serde_json::from_value(correlation.clone()).map_err(GraphRefusal::CorrelationMalformed)?;
    if claims.app_revision != runtime_revision {
        return Err(GraphRefusal::CorrelationStale {
            app_revision: claims.app_revision,
            runtime_revision,
        });
    }
    Ok(())
}

pub(in crate::commands::graph) fn result_json(
    payload: &GraphApplyResultPayload,
) -> Result<Value, GraphRefusal> {
    serde_json::to_value(payload).map_err(GraphRefusal::ResultNotSerialized)
}
