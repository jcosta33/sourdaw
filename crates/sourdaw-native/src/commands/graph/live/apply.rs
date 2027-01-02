use super::super::mapping::{
    elide_unchanged_clip_replacement, is_detector_edit, map_batch, project_clap_detector_target,
    project_vst3_detector_target, result_json,
};
use super::super::registry::populate_grand_boule_preview_targets;
#[cfg(test)]
use super::super::tests;
use super::super::wire::{AttachedPluginPayload, GraphApplyResultPayload, GraphCommandPayload};
use super::native::NativeRequest;
use super::phase_continuity::{
    phase_clip_capacity_refusal, phase_continuity_eligible, phase_continuity_request,
    phase_projection_matches, phase_ring_capacity_refusal,
};
use super::request::LiveRequest;
use super::{attach, bootstrap, detector, native, request, vst3_aux};
use crate::commands::crumbs::CrumbsState;
use crate::commands::graph_refusals::GraphRefusal;
use crate::commands::hosted_parameter_touch;
use crate::host::ui_thread::UiThread;
use crate::state::AppState;
use daw_engine::scheduler::GraphCommand;
use daw_engine::GraphBatchError;
use serde_json::Value;

/// Apply one `AudioGraphCommandBatch` to the live native engine.
///
/// Lazy bootstrap (#1984): the engine starts here, on the first batch, and a
/// machine where it cannot start gets a `rejected` result whose reason says
/// so — never a crash and never a silent no-op. The batch is validated whole
/// against the registry before anything is pushed.
///
/// The registry it is validated against outlives every batch, so a caller that
/// rebuilds a whole topology — every play does — sends a batch marked
/// `replaceTopology` and the previous one is torn down inside the same fence
/// ([`GraphRegistry::take_topology_down`]).
pub async fn apply_graph_commands(
    batch: Value,
    state: &AppState,
    crumbs: &CrumbsState,
) -> Result<Value, String> {
    let ui = crate::host::plugin_host_requests::registered_ui_thread();
    apply_live_batch(batch, state, crumbs, ui.as_deref())
        .await
        .map_err(|refusal| refusal.to_string())
}

enum LiveBatchAdmission {
    Completed(Value),
    AwaitingHostedTouch {
        applied: Box<GraphApplyResultPayload>,
        receipts: Vec<hosted_parameter_touch::PendingHostedTouch>,
    },
}

fn batch_reply(payload: &GraphApplyResultPayload) -> Result<LiveBatchAdmission, GraphRefusal> {
    result_json(payload).map(LiveBatchAdmission::Completed)
}

pub(in crate::commands) async fn apply_live_batch(
    batch: Value,
    state: &AppState,
    crumbs: &CrumbsState,
    detector_ui: Option<&dyn UiThread>,
) -> Result<Value, GraphRefusal> {
    let (mut applied, receipts) = match admit_live_batch(batch, state, crumbs, detector_ui)? {
        LiveBatchAdmission::Completed(result) => return Ok(result),
        LiveBatchAdmission::AwaitingHostedTouch { applied, receipts } => (applied, receipts),
    };
    let mut replies = hosted_parameter_touch::observe_receipts(receipts).await;
    state
        .graph
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("graph registry", &error))?
        .finish_hosted_touch_receipts(applied.engine_incarnation.as_deref(), &mut replies);
    applied.hosted_parameter_touches = Some(replies);
    result_json(&applied)
}

fn admit_live_batch(
    batch: Value,
    state: &AppState,
    crumbs: &CrumbsState,
    detector_ui: Option<&dyn UiThread>,
) -> Result<LiveBatchAdmission, GraphRefusal> {
    // A batch that does not even deserialize is a refusal, not a transport
    // error: the contract's one failure vocabulary is the `rejected` result,
    // and a thrown error beside it would be a second vocabulary for the same
    // fact. The serde message is the reason.
    let parsed = match request::parse_request(batch) {
        Ok(parsed) => parsed,
        Err(reason) => return batch_reply(&GraphApplyResultPayload::rejected(reason)),
    };
    let LiveRequest {
        batch,
        has_aux_edit,
        rolling_aux,
        vst3_setup,
        vst3_aux_setup,
    } = parsed;
    let project_clap_target = batch.commands.iter().find_map(project_clap_detector_target);
    let project_vst3_target = batch.commands.iter().find_map(project_vst3_detector_target);

    // Ordinary batches can still prepare concurrently with each other. While
    // VST3 activation releases the graph locks for a UI-thread hop, a normal
    // graph writer (including Play) refuses promptly instead of racing it or
    // blocking the UI thread needed by the activation.
    let (_setup, _batch) = if vst3_setup.is_some() || vst3_aux_setup.is_some() {
        let Ok(setup) = state.detector_setup.try_write() else {
            return batch_reply(&GraphApplyResultPayload::rejected(
                GraphRefusal::DetectorVst3Busy.to_string(),
            ));
        };
        (Some(setup), None)
    } else {
        let Ok(batch) = state.detector_setup.try_read() else {
            return batch_reply(&GraphApplyResultPayload::rejected(
                GraphRefusal::DetectorVst3Busy.to_string(),
            ));
        };
        (None, Some(batch))
    };

    let NativeRequest {
        inputs: native_inputs,
        transaction: native_transaction,
        plans: native_plans,
    } = match native::prepare_request(&batch) {
        Ok(native) => native,
        Err(reason) => return batch_reply(&GraphApplyResultPayload::rejected(reason)),
    };

    // A rejected activation rolls back after the engine, registry and material
    // locks have dropped. The plugin control visit alone crosses the UI hop.
    let detector_runtime;
    let mut prepared_detector = None;
    let aux_runtime;
    let mut prepared_vst3_aux = None;
    let mut registry_guard = state
        .graph
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("graph registry", &error))?;

    let (preview_count, preview_only) =
        match request::check_registry_and_preview(&registry_guard, &batch) {
            Ok(preview) => preview,
            Err(answer) => return answer.map(LiveBatchAdmission::Completed),
        };
    if let Err(answer) = request::check_material_lease(state, &batch) {
        return answer.map(LiveBatchAdmission::Completed);
    }

    if let Err(answer) =
        bootstrap::start_engine_if_needed(state, preview_count, rolling_aux.is_some())
    {
        return answer.map(LiveBatchAdmission::Completed);
    }

    // An engine object existing is not the same as it rendering: a stalled
    // render callback leaves this slot filled with a handle nothing is
    // driving, and both the dormant-crumbs attach below and the batch that
    // follows would land on a ring nobody drains. Checked here, before the
    // attach takes the instance's fence and before anything is mapped or
    // pushed, so a stalled engine refuses cleanly with the instance still
    // `Dormant` rather than attaching it to a handle that will never render
    // it. `is_rendering` is the watchdog's own verdict (daw-engine issue
    // #3635) rather than an inference from the last error's *kind* — a
    // `DeviceChanged` reroute or a recovered WASAPI invalidation both leave
    // the callback running, so a batch against either must still be
    // admitted. Locked and dropped in its own scope so the attach below can
    // take its own lock on the engine.
    if let Err(answer) =
        bootstrap::check_engine_rendering(state, preview_count, rolling_aux.is_some())
    {
        return answer.map(LiveBatchAdmission::Completed);
    }

    // An engine exists from here on, so this is where a crumbs instance
    // created before it ran takes its slot (#2265). Instances then engine —
    // the order every path holding both takes them in — and both released
    // before this batch claims the engine below. A crumbs refusal is that
    // instance's to carry, never this batch's: it stays dormant for the next
    // one. What this pass *did* take is reported by every answer below,
    // refusals included — the attach is a fact about this call, and an
    // instance it moved out of the dormant set is named by no later batch.
    // The registry guard already held above is passed straight through
    // (#3807): the attach's own fence must be numbered on this same registry,
    // ahead of `working`'s clone below, so the batch fence that follows
    // inherits the count in the order the two fences take on the ring — the
    // registration first, then the batch it precedes.
    let attached_crumbs_this_batch =
        attach::attach_crumbs(crumbs, &mut registry_guard, state, rolling_aux.is_some());

    // Read outside the engine lock, in the load path's order, and spent as both
    // the batch's reservation and the attach's limit.
    let dormant_plugin_count = attach::dormant_plugin_count(state, rolling_aux.is_some())?;

    // The instances a device may bind to, read here because this is the last
    // point before the batch is mapped. `attach_dormant_plugins` runs after the
    // fence, for the reason stated there — only an `applied` payload can report
    // an attach — so an instance this batch's own admission takes is not in this
    // lookup and binds on the *next* batch instead. That one-batch lag is the
    // cost of never reporting an engine-owned plugin on a rejected result, and
    // the producer resends its topology on every play.
    let hosted_snapshot = attach::hosted_snapshot(
        state,
        &registry_guard,
        project_clap_target,
        project_vst3_target,
    );
    // A saved-route endpoint/class refusal is a rejected batch result; only the
    // engine-plugin lock failure stays an error here.
    let mut hosted = match hosted_snapshot {
        Ok(hosted) => hosted,
        Err(reason @ (GraphRefusal::DetectorEndpoint | GraphRefusal::DetectorStale)) => {
            return batch_reply(&GraphApplyResultPayload::rejected(reason.to_string()));
        }
        Err(reason) => return Err(reason),
    };

    // The Crumbs instances a device may be spliced onto, read here for the
    // same reason. Unlike hosted plugins, the attach that can add to this
    // lookup has already run above — so an instance this very batch took over
    // binds in this batch rather than waiting for the next one. A panel opened
    // before the first play therefore becomes audible on the batch that starts
    // the engine, with no silent block in between.
    let mut attached_crumbs = attach::attached_crumbs_view(crumbs);

    let mut engine_guard = state
        .engine
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("engine", &error))?;
    // The engine is installed above and only the quit cascade releases one, so
    // an empty slot here means the process is shutting down under this batch.
    let Some(engine) = engine_guard.as_mut() else {
        return batch_reply(
            &GraphApplyResultPayload::rejected(
                "engine-not-running: the engine was released while this batch was admitted"
                    .to_string(),
            )
            .reporting_attached_crumbs(attached_crumbs.named_with(&attached_crumbs_this_batch)),
        );
    };

    // Admission opens by subtracting what the engine has proven landed since
    // the last batch: the queue ledger releases exactly the stamps the
    // progress echo covers, so a slow writer never fills a queue forever.
    let progress = engine.graph_progress_snapshot();
    registry_guard.release_landed(progress);

    // Lock order, here and in `map_graph_batch` and `render_graph_offline`:
    // timeline samples first, then levain banks. All three sites take both, and
    // a site that took them the other way round would deadlock against these.
    let samples = state
        .timeline_samples
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("timeline samples", &error))?;
    let mut levain_banks = state
        .levain_banks
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("levain banks", &error))?;

    let engine_id = engine.instance_id();
    let sample_rate = engine.sample_rate();
    let baseline_revision = registry_guard.runtime_revision;
    let baseline_fence = registry_guard.batches_sent();
    let phase_request = match phase_continuity_request(&batch) {
        Ok(request) => request,
        Err(reason) => {
            return batch_reply(
                &GraphApplyResultPayload::rejected(reason).reporting_attached_crumbs(
                    attached_crumbs.named_with(&attached_crumbs_this_batch),
                ),
            )
        }
    };
    let phase_eligible = if let Some(request) = &phase_request {
        match phase_continuity_eligible(&batch, request, &registry_guard, engine, &samples) {
            Ok(eligible) => eligible,
            Err(reason) => {
                return batch_reply(
                    &GraphApplyResultPayload::rejected(reason).reporting_attached_crumbs(
                        attached_crumbs.named_with(&attached_crumbs_this_batch),
                    ),
                )
            }
        }
    } else {
        false
    };
    if !native_inputs.is_empty() && baseline_fence >= 9_007_199_254_740_991 {
        return batch_reply(&GraphApplyResultPayload::rejected(
            "Native NAM fence exceeds JSON safe integer range".into(),
        ));
    }
    let has_detector_edit = batch.commands.iter().any(is_detector_edit);
    if let Err(answer) = request::check_transport_rules(
        engine,
        &registry_guard,
        rolling_aux
            .as_ref()
            .map(|(bus_id, incarnation, connected)| {
                (bus_id.as_str(), incarnation.as_str(), *connected)
            }),
        has_detector_edit,
        has_aux_edit,
        project_clap_target
            .and_then(|target| target.project_endpoint.as_ref())
            .map(|endpoint| endpoint.stopped_fence)
            .or_else(|| {
                project_vst3_target
                    .and_then(|target| target.project_endpoint.as_ref())
                    .map(|endpoint| endpoint.stopped_fence)
            }),
        baseline_fence,
    ) {
        return answer.map(LiveBatchAdmission::Completed);
    }
    let correlation = batch.correlation.clone();
    let mut working = registry_guard.clone();
    let mut mapped = match map_batch(
        &batch,
        &mut working,
        &samples,
        engine.sample_rate(),
        &mut hosted,
        &mut attached_crumbs,
        &mut levain_banks,
    ) {
        Ok(mapped) => mapped,
        // Past the attach, so the refusal carries what the attach took: the
        // instance is engine-owned from here on whatever this batch answers.
        Err(reason) => {
            let mut refusal = GraphApplyResultPayload::rejected(reason.to_string());
            if phase_request
                .as_ref()
                .is_some_and(|(phase, _)| phase.recovery_fence.is_none())
                && phase_clip_capacity_refusal(&reason)
            {
                refusal.phase_fallback = Some("capacity");
                refusal.phase_fallback_fence = Some(baseline_fence);
            }
            return batch_reply(&refusal.reporting_attached_crumbs(
                attached_crumbs.named_with(&attached_crumbs_this_batch),
            ));
        }
    };

    elide_unchanged_clip_replacement(&batch, &registry_guard, &mut working, &mut mapped);

    working.prune_grinder_models();
    drop(levain_banks);
    drop(samples);
    // A preview-only batch has nothing to prepare, so its lookup and fence
    // share the same guards. An unrelated batch cannot invalidate an exact
    // release to a Grand Boule it leaves in place.
    let native_receipts = if preview_only
        || (has_aux_edit && vst3_aux_setup.is_none())
        || (has_detector_edit && native_transaction.is_none() && vst3_setup.is_none())
    {
        Vec::new()
    } else {
        drop(engine_guard);
        drop(registry_guard);
        if let Some(source) = vst3_aux_setup {
            let runtime = match vst3_aux::aux_runtime(&hosted, &source) {
                Ok(runtime) => runtime,
                Err(reason) => return batch_reply(&GraphApplyResultPayload::rejected(reason.to_string()).reporting_attached_crumbs(attached_crumbs.named_with(&attached_crumbs_this_batch))),
            };
            aux_runtime = runtime;
            prepared_vst3_aux = match vst3_aux::prepare_vst3_aux_output(&aux_runtime, detector_ui, &source, &working) {
                Ok(admission) => Some(admission),
                Err(reason) => return batch_reply(&GraphApplyResultPayload::rejected(reason.to_string()).reporting_attached_crumbs(attached_crumbs.named_with(&attached_crumbs_this_batch))),
            };
        }
        if let Some(target) = vst3_setup {
            let preparation_target = match working
                .detector_route()
                .map(|route| route.target().clone())
                .ok_or(GraphRefusal::DetectorStale)
                .and_then(|detector_target| hosted.detector_runtime(&detector_target))
            {
                Ok(runtime) => runtime,
                Err(reason) => {
                    return batch_reply(
                        &GraphApplyResultPayload::rejected(reason.to_string())
                            .reporting_attached_crumbs(
                                attached_crumbs.named_with(&attached_crumbs_this_batch),
                            ),
                    )
                }
            };
            detector_runtime = preparation_target;
            prepared_detector =
                match detector::prepare_detector(&detector_runtime, detector_ui, &target) {
                    Ok(admission) => Some(admission),
                    Err(reason) => {
                        return batch_reply(
                            &GraphApplyResultPayload::rejected(reason.to_string())
                                .reporting_attached_crumbs(
                                    attached_crumbs.named_with(&attached_crumbs_this_batch),
                                ),
                        )
                    }
                };
        }
        let receipts = match &native_transaction {
            None => Vec::new(),
            Some(transaction) => match native::prepare_models(
                &native_inputs,
                &native_plans,
                transaction,
                &mut mapped,
                &mut working,
                engine_id,
                sample_rate,
            ) {
                Ok(receipts) => receipts,
                Err(answer) => return answer.map(LiveBatchAdmission::Completed),
            },
        };
        #[cfg(test)]
        if !receipts.is_empty() {
            tests::pause_after_native_model_preparation(&receipts);
        }
        // A scalar batch, removal, engine restart or another producer can
        // advance while preparation runs. The check below guards publication.
        registry_guard = state
            .graph
            .lock()
            .map_err(|error| GraphRefusal::lock_poisoned("graph registry", &error))?;
        engine_guard = state
            .engine
            .lock()
            .map_err(|error| GraphRefusal::lock_poisoned("engine", &error))?;
        receipts
    };
    let Some(engine) = engine_guard.as_mut() else {
        return batch_reply(
            &GraphApplyResultPayload::rejected(
                "Native engine retired during model preparation".into(),
            )
            .reporting_attached_crumbs(attached_crumbs.named_with(&attached_crumbs_this_batch)),
        );
    };
    if engine.instance_id() != engine_id
        || engine.sample_rate() != sample_rate
        || registry_guard.runtime_revision != baseline_revision
        || registry_guard.batches_sent() != baseline_fence
    {
        return batch_reply(
            &GraphApplyResultPayload::rejected(
                "Native graph/engine generation changed during preparation".into(),
            )
            .reporting_attached_crumbs(attached_crumbs.named_with(&attached_crumbs_this_batch)),
        );
    }

    if let Err(reason) = request::check_working_previews(&working, &batch) {
        return batch_reply(
            &GraphApplyResultPayload::rejected(reason.to_string())
                .reporting_attached_crumbs(attached_crumbs.named_with(&attached_crumbs_this_batch)),
        );
    }

    if has_detector_edit {
        // If this batch prepared a model, the guards were temporarily released.
        // Revalidate the actual stopped callback and the still live binding.
        let position = engine.transport_position_snapshot();
        if position.playing || position.batches_applied != baseline_fence {
            return batch_reply(&GraphApplyResultPayload::rejected(
                GraphRefusal::DetectorRequiresStopped.to_string(),
            ));
        }
        if let Some(route) = working.detector_route() {
            let binding = match &prepared_detector {
                Some(admission) => admission.binding(),
                None => hosted.map_detector(route.target()),
            };
            let port = match binding {
                Ok(port) => port,
                Err(reason) => {
                    return batch_reply(&GraphApplyResultPayload::rejected(reason.to_string()))
                }
            };
            for op in mapped.ops.iter_mut().rev() {
                if let GraphCommand::SetDetectorRoute(Some(route)) = op {
                    route.port = port;
                    break;
                }
            }
        }
    }

    if let Some(admission) = prepared_vst3_aux.as_ref() {
        if let Err(reason) = vst3_aux::revalidate_and_patch(engine, baseline_fence, admission, &mut working, &mut mapped.ops) {
            return batch_reply(&GraphApplyResultPayload::rejected(reason.to_string()).reporting_attached_crumbs(attached_crumbs.named_with(&attached_crumbs_this_batch)));
        }
    }

    let mut samples = state
        .timeline_samples
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("timeline samples", &error))?;

    if let Err(reason) = request::check_material_lease_after_preparation(
        &samples,
        batch.timeline_lease.as_ref(),
        &working,
    ) {
        return batch_reply(
            &GraphApplyResultPayload::rejected(reason.to_string())
                .reporting_attached_crumbs(attached_crumbs.named_with(&attached_crumbs_this_batch)),
        );
    }

    let mut phase_qualified = None;
    if let Some(request) = &phase_request {
        let eligible_now =
            match phase_continuity_eligible(&batch, request, &registry_guard, engine, &samples) {
                Ok(eligible) => eligible,
                Err(reason) => {
                    return batch_reply(
                        &GraphApplyResultPayload::rejected(reason).reporting_attached_crumbs(
                            attached_crumbs.named_with(&attached_crumbs_this_batch),
                        ),
                    )
                }
            };
        let (phase, strips) = request;
        if working.populates_noncontributing_clip_strip(strips) {
            return batch_reply(
                &GraphApplyResultPayload::rejected(
                    "phase continuity populates a noncontributing clip strip".into(),
                )
                .reporting_attached_crumbs(attached_crumbs.named_with(&attached_crumbs_this_batch)),
            );
        }
        let qualified = phase.recovery_fence.is_none()
            && phase_eligible
            && eligible_now
            && phase_projection_matches(phase, sample_rate, &mapped.ops);
        if qualified {
            let Some(GraphCommand::InstallTransportMaps { mode, .. }) = mapped
                .ops
                .iter_mut()
                .find(|op| matches!(op, GraphCommand::InstallTransportMaps { .. }))
            else {
                return batch_reply(
                    &GraphApplyResultPayload::rejected(
                        "phase continuity map was not installed".into(),
                    )
                    .reporting_attached_crumbs(
                        attached_crumbs.named_with(&attached_crumbs_this_batch),
                    ),
                );
            };
            *mode = daw_engine::scheduler::LoopInstallMode::PreparedContinuity;
        }
        phase_qualified = Some(qualified);
    }

    // Whole-batch admission and visibility: `send_graph_batch` provisions a
    // command ring large enough for the batch when the current one is too
    // small, then publishes the batch behind a fence the audio callback
    // refuses to drain past until every command is visible — the engine
    // applies the batch whole or does not observe it at all. Only this
    // thread pushes onto the ring (the engine mutex is held).
    // The attach below pushes `ENGINE_COMMANDS_PER_ATTACH` commands per
    // instance it takes, onto a ring this batch sizes to exactly itself and
    // then fills, so the batch leaves room free for the attach's first chunk.
    // That is only a head start: the engine lock is let go before the attach,
    // so the attach reserves its own room again under a hold of its own and
    // re-checks it under the hold that pushes. The instance count is also the
    // attach's limit: an instance parked after the count is read is left
    // dormant for the next batch, and a batch with nothing parked stays as
    // small as it was before any of this existed.
    let hosted_touch_receipts = hosted_parameter_touch::collect_receipts(
        batch.commands.iter().filter_map(|command| match command {
            GraphCommandPayload::HostedParameterTouch { touch, .. } => Some(touch),
            _ => None,
        }),
        &mapped.ops,
        working.batches_sent(),
        working.engine_incarnation().as_deref(),
    )?;
    working.record_hosted_touch_receipts(&hosted_touch_receipts);
    match engine.send_graph_batch_with_headroom(
        mapped.ops,
        crate::commands::plugins::attach_command_headroom(
            dormant_plugin_count.min(crate::commands::plugins::DORMANT_ATTACH_CHUNK),
        ),
    ) {
        Ok(()) => {}
        Err(GraphBatchError::Refused(reason)) => {
            // Nothing of *this batch* was pushed: a refusal here is a clean
            // rejection. The attach's own registration went onto the ring
            // ahead of it, so the report still belongs to this answer.
            let mut refusal = GraphApplyResultPayload::rejected(reason.to_string());
            if phase_request
                .as_ref()
                .is_some_and(|(phase, _)| phase.recovery_fence.is_none())
                && phase_ring_capacity_refusal(&reason)
            {
                refusal.phase_fallback = Some("capacity");
                refusal.phase_fallback_fence = Some(baseline_fence);
            }
            return batch_reply(&refusal.reporting_attached_crumbs(
                attached_crumbs.named_with(&attached_crumbs_this_batch),
            ));
        }
        Err(GraphBatchError::Partial {
            pushed,
            total,
            error,
        }) => {
            // Defensive-only: `send_graph_batch` checks slots for the whole
            // batch before publishing the fence, and this thread is the only
            // producer (the engine mutex is held), so no other push can steal
            // a slot mid-batch. If this branch were ever reached, the
            // consequence under the fence is not a partial application but a
            // stall: the published `BeginBatch` tells the drain to wait for
            // commands that will never all arrive, so the engine drains
            // nothing further from this ring. A state that broken must never
            // report itself as whole.
            return batch_reply(
                &GraphApplyResultPayload::needs_reconcile(
                    format!(
                        "the engine refused command {pushed} of {total} after {pushed} were \
                         already queued: {error}"
                    ),
                    correlation,
                    registry_guard.runtime_revision,
                    mapped.reports,
                )
                .reporting_attached_crumbs(attached_crumbs.named_with(&attached_crumbs_this_batch)),
            );
        }
    }

    if let Some(admission) = prepared_detector.take() {
        admission.accept();
    }
    if let Some(admission) = prepared_vst3_aux.take() {
        admission.accept();
    }

    samples.residency.record_graph_replacement(
        registry_guard.timeline_owner.as_deref(),
        working.timeline_owner.as_deref(),
        registry_guard.engine_epoch,
        working.batches_sent(),
    );
    drop(samples);

    // The batch is on this engine's ring, so `working` names the strips the
    // engine now has: a punch arm recorded before this engine booted, before a
    // retire replaced the last one, or against a strip this batch registered
    // under a new native id resolves here. Registry, then engine, then the
    // recorded arm — the order the arm command takes them in too.
    crate::commands::engine_retrospective::apply_desired_retrospective_arm(state, &working, engine);
    engine.set_timeline_input_monitoring(working.has_input_monitoring());

    // The batch is fenced, so this call is `applied` and nothing below can turn
    // it into anything else. That is the whole reason a hosted plugin loaded
    // before the engine ran attaches *here* rather than beside the crumbs slot
    // above: only the applied payload carries `attachedPlugins`, so an attach
    // that ran before `map_batch` or `send_graph_batch` had decided could hand
    // the engine an instance and then report a `rejected` result that says
    // nothing about it — engine-owned and rendering on this side, still pending
    // and degraded on the caller's, and gone from `state.plugins` so no later
    // batch would ever mention it again.
    //
    // Same shape of answer as the crumbs slot: a refusal is that instance's to
    // carry and leaves it dormant for the next batch, never this batch's to
    // fail on. Unlike crumbs, the caller is told which instances were taken —
    // the load told it the plugin had no engine, and this result is the only
    // correction it will get.
    //
    // The engine lock goes first: `attach_dormant_plugins` takes it itself,
    // once to reserve and once to push, and this one is not reentrant. The
    // registry guard stays held, so no batch interleaves with the attach.
    let engine_incarnation = working.engine_incarnation();
    if !mapped.reports.is_empty() {
        populate_grand_boule_preview_targets(&working, &mut mapped.reports);
    }
    // `map_batch` advanced this count for the fence just published, so it is
    // the number the engine's `batches_applied` reaches when this batch drains
    // — the same number the ledger stamped every write in it with.
    let admitted_batch = working.batches_sent();
    drop(engine_guard);
    let attached_plugins = if rolling_aux.is_some() {
        Vec::new()
    } else {
        match crate::commands::plugins::attach_dormant_plugins(state, dormant_plugin_count) {
            Ok(attached) => attached,
            Err(error) => {
                eprintln!("[Plugin] dormant instances could not be attached: {error}");
                Vec::new()
            }
        }
    };
    let attached_plugins: Vec<AttachedPluginPayload> = attached_plugins
        .into_iter()
        .map(|attached| AttachedPluginPayload {
            instance_id: attached.instance_id,
        })
        .collect();
    working.runtime_revision = registry_guard.runtime_revision + 1;
    let revision = working.runtime_revision;
    registry_guard.retire_replaced_grinder_models(&working);
    *registry_guard = working;
    let mut applied = GraphApplyResultPayload::applied(
        correlation,
        revision,
        admitted_batch,
        mapped.reports,
        attached_plugins,
    )
    .reporting_engine_incarnation(engine_incarnation)
    // From the attach that ran ahead of the mapping, unlike the plugins
    // above: the crumbs attach has to precede `map_batch` for the
    // same-batch binding, so it is reported by whichever answer this call
    // reaches, this one included.
    .reporting_attached_crumbs(attached_crumbs.named_with(&attached_crumbs_this_batch));
    applied.engine_id = Some(engine_id.to_string());
    applied.loop_enabled = mapped.loop_enabled;
    applied.authored_loop_frames_match = mapped.authored_loop_frames_match;
    applied.phase_continuity_qualified = phase_qualified;
    if !native_receipts.is_empty() {
        applied.grinder_models = Some(native_receipts);
    }
    drop(registry_guard);
    drop(prepared_vst3_aux);
    drop(prepared_detector);
    drop(native_transaction);
    drop(_setup);
    drop(_batch);
    if hosted_touch_receipts.is_empty() {
        return batch_reply(&applied);
    }
    Ok(LiveBatchAdmission::AwaitingHostedTouch {
        applied: Box::new(applied),
        receipts: hosted_touch_receipts,
    })
}
