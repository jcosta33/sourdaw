//! The offline mapping seam with sessions.
pub(super) mod sessions;

pub(super) use sessions::*;

use super::device::{command_has_native_model, native_grinder_inputs, AttachedCrumbs};
use super::mapping::{grand_boule_preview_addresses, map_batch, parse_batch, result_json};
use super::offline::{
    add_scheduled_note_events, check_offline_note_totals, hosted_instances_offline,
    scheduled_note_events,
};
use super::registry::GraphRegistry;
use super::wire::{GraphApplyResultPayload, GraphCapabilitiesPayload, GraphCommandPayload};
use crate::commands::graph_refusals::{GraphRefusal, MappingFault};
use crate::commands::offline_plugins::ScheduledNoteEvents;
use crate::state::AppState;
use serde_json::Value;

pub(in crate::commands) const GRAND_BOULE_PREVIEW_LIVE_ONLY: &str =
    "Grand Boule preview is live-only";

pub(in crate::commands) const TRANSPORT_MAPS_LIVE_ONLY: &str = "set-transport-maps is live-only";

/// Map one batch against the graph a prior command sequence built — the
/// report wire of the offline seam, with nothing rendered.
///
/// This is how the native offline graph backend gets strip reports and
/// refusals from the mapping that owns them instead of restating them
/// TypeScript-side: `prior` is the backend's already-committed wire commands
/// (replayed in ceiling-sized chunks onto a fresh registry, exactly the graph
/// its next render would rebuild), `batch` is the incoming batch mapped
/// against that carried registry. The split is what scopes the result: the
/// reports cover only the strips the *incoming* batch touched, and a refusal
/// names its commands by the incoming batch's indices.
///
/// The result is the same `rejected`/`applied` vocabulary
/// `apply_graph_commands` speaks, minus a `runtimeRevision` — there is no
/// runtime here, and the TS backend owns its own revision counter
/// ([`GraphApplyResultPayload::mapped`]). A correlation is echoed, never
/// validated: a mapping has no live graph to race. A `prior` that fails to
/// replay is a transport error, not a refusal — those commands were already
/// accepted once, so a registry that no longer takes them is a broken seam
/// invariant, and reporting it as a refusal of the *incoming* batch would
/// blame the wrong commands. The wire has one error channel for both, so
/// [`MappingFault::PriorNoLongerMaps`] is what tells them apart on the far
/// side: it is a seam contract, not a message, and the native offline graph
/// backend matches on it to rethrow instead of shaping a batch refusal.
/// Change it on both sides or not at all.
/// With a `session`, the prior replay becomes resumable: the caller names
/// `{ sessionId, revision }` where `revision` is how many commands it has had
/// accepted, and this process keeps the post-batch registry under that name
/// so the next apply resumes it with an **empty** `prior` — one batch crosses
/// the wire per apply instead of the whole history. The kept registry
/// advances only on an accepted batch (a rejected batch commits nothing, the
/// same whole-or-nothing law as everywhere else). When the session is not
/// held at the stated revision, the call either
/// *re-establishes* it — `revision == prior.len()`, so the prior *is* the
/// history and replays exactly as the stateless path — or faults with
/// [`MappingFault::SessionUnknown`], which tells the caller to resend its full prior.
/// No `session` is the stateless behaviour, unchanged.
pub async fn map_graph_batch(
    prior: Value,
    batch: Value,
    sample_rate: f64,
    session: Option<Value>,
    state: &AppState,
) -> Result<Value, String> {
    if !(sample_rate.is_finite() && sample_rate > 0.0) {
        return Err("Sample rate must be a positive, finite number".to_string());
    }
    let session_key = match session {
        None => None,
        Some(value) if value.is_null() => None,
        Some(value) => Some(
            serde_json::from_value::<MappingSessionKeyPayload>(value)
                .map_err(|error| format!("Invalid mapping session key: {error}"))?,
        ),
    };
    let prior_commands: Vec<GraphCommandPayload> = serde_json::from_value(prior)
        .map_err(|error| format!("Invalid prior command sequence: {error}"))?;
    map_probe_batch(prior_commands, batch, sample_rate, session_key, state)
        .map_err(|refusal| refusal.to_string())
}

pub(in crate::commands::graph) fn map_probe_batch(
    prior_commands: Vec<GraphCommandPayload>,
    batch: Value,
    sample_rate: f64,
    session_key: Option<MappingSessionKeyPayload>,
    state: &AppState,
) -> Result<Value, GraphRefusal> {
    let batch = match parse_batch(batch) {
        Ok(batch) => batch,
        Err(reason) => return result_json(&GraphApplyResultPayload::rejected(reason.to_string())),
    };
    if grand_boule_preview_addresses(&prior_commands)
        .chain(grand_boule_preview_addresses(&batch.commands))
        .next()
        .is_some()
    {
        return result_json(&GraphApplyResultPayload::rejected(
            GRAND_BOULE_PREVIEW_LIVE_ONLY.into(),
        ));
    }
    if batch.schema_version == 2
        || !native_grinder_inputs(&batch)?.is_empty()
        || prior_commands.iter().any(command_has_native_model)
    {
        return result_json(&GraphApplyResultPayload::rejected(
            "Imported native NAM is live-only; offline NAM remains gated".into(),
        ));
    }
    if prior_commands
        .iter()
        .chain(batch.commands.iter())
        .any(|command| matches!(command, GraphCommandPayload::SetTransportMaps { .. }))
    {
        return result_json(&GraphApplyResultPayload::rejected(
            TRANSPORT_MAPS_LIVE_ONLY.into(),
        ));
    }
    let probe_correlation = batch.correlation.as_ref().is_some_and(|correlation| {
        correlation.get("appRevision").and_then(Value::as_u64) == Some(0)
            && correlation
                .get("projectRevision")
                .and_then(Value::as_str)
                .is_some_and(|revision| !revision.is_empty())
    });
    if prior_commands.is_empty()
        && batch.commands.is_empty()
        && batch.schema_version == 1
        && probe_correlation
        && batch.timeline_lease.is_none()
        && !batch.replace_topology
        && session_key.is_none()
    {
        let engine_incarnation = state
            .graph
            .lock()
            .map_err(|error| GraphRefusal::lock_poisoned("graph registry", &error))?
            .engine_incarnation();
        let mut result = GraphApplyResultPayload::mapped(batch.correlation, Vec::new())
            .reporting_engine_incarnation(engine_incarnation);
        result.graph_capabilities = Some(GraphCapabilitiesPayload {
            fractional_clip_fade_intervals: true,
        });
        return result_json(&result);
    }
    let prior_len = prior_commands.len() as u64;

    // Resume before replay: a held session at the stated revision *is* the
    // prior graph, so the replay below runs only to establish one.
    let resumed: Option<(GraphRegistry, ScheduledNoteEvents)> = match &session_key {
        Some(key) => {
            let mut sessions = state
                .graph_mapping_sessions
                .lock()
                .map_err(|error| GraphRefusal::lock_poisoned("mapping sessions", &error))?;
            let resumed = sessions.resume(&key.session_id, key.revision);
            if resumed.is_none() && key.revision != prior_len {
                // Not held, and the prior cannot re-establish it: replaying
                // `prior` would build a different history than the one
                // `revision` names. The caller resends its full prior.
                return Err(MappingFault::SessionUnknown {
                    session_id: key.session_id.clone(),
                    revision: key.revision,
                }
                .into());
            }
            resumed
        }
        None => None,
    };

    // The same selection the render binds against, so the probe admits and
    // refuses exactly the hosted devices the render will. Its engine plugin
    // ids reach no engine: the ops this maps are discarded. Read before the
    // sample locks and released at once, the order the render takes them in.
    let mut hosted = hosted_instances_offline(state)?;

    // Lock order, here and in `apply_graph_commands` and
    // `render_graph_offline`: timeline samples first, then levain banks. All
    // three sites take both, and a site that took them the other way round
    // would deadlock against these.
    let samples = state
        .timeline_samples
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("timeline samples", &error))?;
    let mut levain_banks = state
        .levain_banks
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("levain banks", &error))?;

    let (mut registry, prior_scheduled) = match resumed {
        Some(resumed) => resumed,
        None => {
            let mut registry = GraphRegistry::default();
            let mut prior_scheduled = ScheduledNoteEvents::new();
            if !prior_commands.is_empty() {
                prior_scheduled = replay_prior_commands(
                    prior_commands,
                    batch.timeline_lease.as_deref(),
                    &mut registry,
                    &samples,
                    sample_rate as f32,
                    &mut hosted,
                    &mut levain_banks,
                )?;
            }
            (registry, prior_scheduled)
        }
    };

    // `map_batch` mutates the registry it maps onto, so the pre-batch state is
    // kept aside: a rejected batch must leave the session exactly where the
    // accepted history put it.
    let pre_batch = session_key
        .as_ref()
        .map(|_| (registry.clone(), prior_scheduled.clone()));
    let base_revision = session_key.as_ref().map(|key| key.revision).unwrap_or(0);
    let batch_len = batch.commands.len() as u64;

    let correlation = batch.correlation.clone();
    // The probe refuses what the render refuses, so the offline note total is
    // checked as the render checks it: the events at one device across the
    // replayed history and this batch together, which one render store holds.
    let mapped = map_batch(
        &batch,
        &mut registry,
        &samples,
        sample_rate as f32,
        &mut hosted,
        &mut AttachedCrumbs::default(),
        &mut levain_banks,
    )
    .and_then(|mapped| {
        let mut scheduled = prior_scheduled;
        add_scheduled_note_events(&mut scheduled, &scheduled_note_events(&mapped.ops));
        check_offline_note_totals(&scheduled)?;
        Ok((mapped, scheduled))
    });
    drop(levain_banks);
    drop(samples);

    if let Some(key) = &session_key {
        let mut sessions = state
            .graph_mapping_sessions
            .lock()
            .map_err(|error| GraphRefusal::lock_poisoned("mapping sessions", &error))?;
        match (&mapped, pre_batch) {
            (Ok((_, scheduled)), _) => sessions.store(
                &key.session_id,
                registry,
                scheduled.clone(),
                base_revision + batch_len,
            ),
            (Err(_), Some((pre_batch, scheduled))) => {
                sessions.store(&key.session_id, pre_batch, scheduled, base_revision)
            }
            (Err(_), None) => {}
        }
        return match mapped {
            Ok((mapped, _)) => result_json(&GraphApplyResultPayload::mapped(
                correlation,
                mapped.reports,
            )),
            Err(reason) => result_json(&GraphApplyResultPayload::rejected(reason.to_string())),
        };
    }

    match mapped {
        Ok((mapped, _)) => result_json(&GraphApplyResultPayload::mapped(
            correlation,
            mapped.reports,
        )),
        Err(reason) => result_json(&GraphApplyResultPayload::rejected(reason.to_string())),
    }
}
