use super::detector::DetectorEndpointPort;
use super::device::{
    native_grinder_inputs, AttachedCrumbs, HostedBindingLaw, HostedInstances,
    OfflineVst3DetectorRequest,
};
use super::mapping::{grand_boule_preview_addresses, map_batch, parse_batch};
use super::registry::GraphRegistry;
use super::wire::{GraphBatchPayload, GraphCommandPayload};
use crate::commands::graph_refusals::GraphRefusal;
use crate::commands::levain::LevainBankStore;
use crate::commands::offline_plugins::{
    build_offline_instances, offline_note_store, InFlightRender, OfflinePluginSeams,
    ScheduledNoteEvents, OFFLINE_NOTE_EVENT_CEILING,
};
use crate::host::ui_thread::UiThread;
use crate::state::{AppState, TimelineSamplePool};
use daw_engine::scheduler::GraphCommand;
use serde_json::Value;
use std::sync::Arc;

pub(super) mod renderer;
pub(super) mod session;
pub(super) mod session_worker;

pub(in crate::commands::graph) use self::renderer::render_offline_ops;

/// The largest frame count one *single-reply* offline render accepts: ten
/// minutes at 48 kHz. `render_graph_offline` allocates its whole output in one
/// reply, so this bounds that allocation. It is not a programme-length limit
/// on an export: the sectioned render sessions pull the same programme in
/// fixed-size sections with no ceiling but the frame-count type's own. The
/// sample pool applies the same single-reply ceiling per channel on
/// registration for the same reason: `register_timeline_sample` copies the
/// material it accepts, so an unbounded payload is an unbounded allocation
/// twice over.
pub(in crate::commands) const MAX_OFFLINE_RENDER_FRAMES: usize = 48_000 * 600;

/// The frames one sectioned render pulls at most per reply: 2048 offline
/// blocks of [`daw_engine::offline::OFFLINE_BLOCK_FRAMES`]. A whole multiple
/// keeps every block boundary, and therefore the rendered output, identical
/// to a one-shot render of the same programme.
pub(crate) const OFFLINE_SECTION_FRAMES: usize = 1_048_576;
const _: () = assert!(
    OFFLINE_SECTION_FRAMES.is_multiple_of(daw_engine::offline::OFFLINE_BLOCK_FRAMES),
    "a section must end on an offline block boundary"
);

/// The text a trimmed render starts with when its requested frames fit the
/// ceiling but the master's compensation head rendered ahead of them does not.
/// The caller cannot see that head, so it answers this one by rendering
/// elsewhere. A seam contract — never reword one side alone.
pub(in crate::commands) const OFFLINE_RENDER_HEAD_PAST_CEILING: &str =
    "offline-render-head-past-ceiling";

/// The sample rates an offline render accepts, in Hz. A plugin is activated at
/// the export rate, so a rate no plugin supports is refused before any state is
/// read or any instance is built, rather than handed to the plugin.
pub(crate) const OFFLINE_RENDER_SAMPLE_RATES: std::ops::RangeInclusive<f64> = 8_000.0..=384_000.0;

/// Map one self-contained batch for an offline render: fresh registry, no
/// live engine, and `hosted` carrying back the instances it bound.
///
/// The caller holds the sample-pool and bank-store locks only across this call
/// — mapping clones the material each clip plays into its command and builds
/// each sampler's instance here, so the render itself runs without either lock.
///
/// A bound hosted device keeps the live instance's engine plugin id, and the
/// render registers its offline instance under that id. Those ids come from
/// the engine's plugin allocator, which starts far below the graph's own
/// (`FIRST_GRAPH_EFFECT_ID`), so they cannot collide with the built-ins this
/// fresh registry allocates — the same disjointness the live table relies on.
pub(in crate::commands::graph) fn map_offline_batch(
    batch: &GraphBatchPayload,
    samples: &TimelineSamplePool,
    levain_banks: &mut LevainBankStore,
    sample_rate: f32,
    hosted: &mut HostedInstances,
) -> Result<Vec<GraphCommand>, GraphRefusal> {
    if grand_boule_preview_addresses(&batch.commands)
        .next()
        .is_some()
    {
        return Err(GraphRefusal::PreviewLiveOnly);
    }
    if batch.schema_version == 2 || !native_grinder_inputs(batch)?.is_empty() {
        return Err(GraphRefusal::NamOfflineGated);
    }
    // An offline mapping is offline whatever instances it was handed: the note
    // ceiling it maps under is the offline one.
    hosted.law = HostedBindingLaw::Offline;
    let mut registry = GraphRegistry::default();
    let mut ops = map_batch(
        batch,
        &mut registry,
        samples,
        sample_rate,
        hosted,
        &mut AttachedCrumbs::default(),
        levain_banks,
    )?
    .ops;
    size_offline_note_stores(&mut ops)?;
    match registry.detector_route() {
        None => {
            ops.retain(|op| !matches!(op, GraphCommand::SetDetectorRoute(_)));
            hosted.set_offline_vst3_detector(None);
        }
        Some(admitted) => {
            let final_route_index = ops
                .iter()
                .rposition(|op| matches!(op, GraphCommand::SetDetectorRoute(Some(_))));
            let mut index = 0usize;
            ops.retain(|op| {
                let keep = !matches!(op, GraphCommand::SetDetectorRoute(_))
                    || Some(index) == final_route_index;
                index += 1;
                keep
            });
            if let DetectorEndpointPort::Vst3Project(port_name) = &admitted.target().port {
                let descriptor_id = hosted
                    .instance_descriptor_id(&admitted.target().instance_id)
                    .map(str::to_owned);
                hosted.set_offline_vst3_detector(descriptor_id.map(|descriptor_id| {
                    OfflineVst3DetectorRequest {
                        effect_id: admitted.target().engine_plugin_id,
                        descriptor_id,
                        port_name: port_name.clone(),
                    }
                }));
            } else {
                hosted.set_offline_vst3_detector(None);
            }
        }
    }
    Ok(ops)
}

/// The note events a mapped batch schedules at each engine plugin id.
pub(in crate::commands::graph) fn scheduled_note_events(
    ops: &[GraphCommand],
) -> ScheduledNoteEvents {
    let mut scheduled = ScheduledNoteEvents::new();
    for op in ops {
        if let GraphCommand::ScheduleMidiNotes { plugin_id, notes } = op {
            *scheduled.entry(*plugin_id).or_default() += notes.len();
        }
    }
    scheduled
}

/// Add the note events one span of commands schedules to the running total.
pub(in crate::commands::graph) fn add_scheduled_note_events(
    total: &mut ScheduledNoteEvents,
    span: &ScheduledNoteEvents,
) {
    for (plugin_id, events) in span {
        *total.entry(*plugin_id).or_default() += events;
    }
}

/// Refuse a batch that schedules more note events at one device than an
/// offline store may reserve. Each batch passed the per-batch ceiling, but
/// several batches at one device add up in one store.
pub(in crate::commands::graph) fn check_offline_note_totals(
    scheduled: &ScheduledNoteEvents,
) -> Result<(), GraphRefusal> {
    match scheduled
        .values()
        .copied()
        .find(|&events| events > OFFLINE_NOTE_EVENT_CEILING)
    {
        Some(notes) => Err(GraphRefusal::MidiNoteCeiling {
            notes,
            ceiling: OFFLINE_NOTE_EVENT_CEILING,
        }),
        None => Ok(()),
    }
}

/// Replace the note store each built-in instrument is registered with by one
/// sized for the events the batch schedules at it, after refusing a batch
/// past the offline ceiling. Hosted instruments are sized at registration from
/// the same count.
pub(in crate::commands::graph) fn size_offline_note_stores(
    ops: &mut [GraphCommand],
) -> Result<(), GraphRefusal> {
    let scheduled = scheduled_note_events(ops);
    check_offline_note_totals(&scheduled)?;
    for op in ops {
        let (GraphCommand::AddEffect(id, _, Some(store))
        | GraphCommand::AddDetachedEffect(id, _, Some(store))) = op
        else {
            continue;
        };
        let events = scheduled.get(id).copied().unwrap_or(0);
        if events > store.capacity() {
            *store = offline_note_store(events);
        }
    }
    Ok(())
}

/// Which engine frame an offline render's first returned frame is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum OfflineRenderHead {
    /// The engine's own frame zero. The master prints timeline frame zero as
    /// late as the graph compensates its routes, so a caller measuring the
    /// graph as it runs reads it here.
    EngineFrameZero,
    /// The master's compensation depth is rendered ahead of the requested
    /// frames and dropped, so the first returned frame is the master's timeline
    /// frame zero and the last compensation window is printed rather than cut.
    /// The depth is the engine's own, hosted plugin latency included, which the
    /// caller cannot derive.
    MasterCompensationTrimmed,
}

impl OfflineRenderHead {
    pub(in crate::commands::graph) fn from_request(prints_compensation_head: Option<bool>) -> Self {
        if prints_compensation_head == Some(true) {
            Self::MasterCompensationTrimmed
        } else {
            Self::EngineFrameZero
        }
    }
}

/// One offline render: map, apply, render — with no live engine involved.
///
/// Split from the napi wrapper so refusal-before-application and determinism
/// are testable without a device. Returns interleaved stereo f32.
#[cfg(test)]
pub(in crate::commands::graph) fn render_offline_batch(
    batch: &GraphBatchPayload,
    samples: &TimelineSamplePool,
    levain_banks: &mut LevainBankStore,
    frames: usize,
    sample_rate: f32,
) -> Result<Vec<f32>, String> {
    let ops = map_offline_batch(
        batch,
        samples,
        levain_banks,
        sample_rate,
        &mut HostedInstances::default(),
    )
    .map_err(|refusal| refusal.to_string())?;
    let (left, right) = render_offline_ops(
        ops,
        frames,
        OfflineRenderHead::EngineFrameZero,
        sample_rate,
        None,
        None,
        &InFlightRender::uncancellable(),
    )
    .map_err(|refusal| refusal.to_string())?;
    let mut interleaved = Vec::with_capacity(frames * 2);
    for index in 0..frames {
        interleaved.push(left[index]);
        interleaved.push(right[index]);
    }
    Ok(interleaved)
}

/// Render a command batch deterministically, without any audio device.
///
/// A null-test oracle: the same scheduler the live engine runs, driven block by
/// block on the calling thread. Returns interleaved stereo f32 little-endian
/// bytes; a refused batch is an error carrying the same per-command reasons
/// `apply_graph_commands` reports, and nothing is rendered from it.
///
/// Every engine-attached hosted effect a sounding strip names renders through
/// an offline instance of its own, built on `ui` and released there however
/// the render ends.
///
/// `render_id` names the render so `cancel_graph_offline` can stop it between
/// blocks; a cancelled render answers an error starting
/// `offline-render-cancelled`. At most `MAX_OFFLINE_RENDERS_IN_FLIGHT` renders,
/// named or not, run at once: one past that is refused with
/// `offline-render-limit-reached` before anything is mapped or built for it.
/// It runs on the calling worker, never on `ui`, which is only ever asked to
/// build and tear down instances.
///
/// `prints_compensation_head` set renders the master's compensation depth
/// ahead of `frames` and drops it, so the answer's first frame is the
/// master's timeline frame zero ([`OfflineRenderHead::MasterCompensationTrimmed`]);
/// absent or false answers from the engine's own frame zero.
pub async fn render_graph_offline(
    batch: Value,
    frames: u32,
    sample_rate: f64,
    render_id: Option<String>,
    prints_compensation_head: Option<bool>,
    ui: Arc<dyn UiThread>,
    state: &AppState,
) -> Result<Vec<u8>, String> {
    render_graph_offline_with(
        batch,
        OfflineRenderRequest {
            frames,
            sample_rate,
            head: OfflineRenderHead::from_request(prints_compensation_head),
        },
        render_id,
        ui,
        state,
        &OfflinePluginSeams::production(),
    )
    .await
    .map_err(|refusal| refusal.to_string())
}

/// Parse and validate the parts of an offline request that are the same for a
/// one-shot render and a sectioned session: the batch's live-only refusals and
/// the export rate. The frame ceilings differ by entry point and stay there.
pub(in crate::commands::graph) fn validate_offline_batch(
    batch: &GraphBatchPayload,
    sample_rate: f64,
) -> Result<(), GraphRefusal> {
    if batch.commands.iter().any(|command| {
        matches!(
            command,
            GraphCommandPayload::SetTrackInputMonitoring { .. }
                | GraphCommandPayload::ReleaseTrackInputCarrier { .. }
        )
    }) {
        return Err(GraphRefusal::InputMonitorLiveOnly);
    }
    if batch
        .commands
        .iter()
        .any(|command| matches!(command, GraphCommandPayload::SetTransportMaps { .. }))
    {
        return Err(GraphRefusal::TransportMapsLiveOnly);
    }
    if !OFFLINE_RENDER_SAMPLE_RATES.contains(&sample_rate) {
        return Err(GraphRefusal::OfflineSampleRateOutOfRange { sample_rate });
    }
    Ok(())
}

/// Map one offline batch against the state's material stores under the shared
/// lock order: timeline samples first, then levain banks.
pub(in crate::commands::graph) fn map_offline_batch_in_state(
    batch: &GraphBatchPayload,
    sample_rate: f32,
    state: &AppState,
    hosted: &mut HostedInstances,
) -> Result<Vec<GraphCommand>, GraphRefusal> {
    let samples = state
        .timeline_samples
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("timeline samples", &error))?;
    let mut levain_banks = state
        .levain_banks
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("levain banks", &error))?;
    map_offline_batch(batch, &samples, &mut levain_banks, sample_rate, hosted)
}

/// What one offline render prints: how many frames, at which rate, and from
/// which engine frame the answer starts.
#[derive(Clone, Copy, Debug)]
pub(crate) struct OfflineRenderRequest {
    pub(crate) frames: u32,
    pub(crate) sample_rate: f64,
    pub(crate) head: OfflineRenderHead,
}

/// [`render_graph_offline`] over chosen plugin seams.
pub(crate) async fn render_graph_offline_with(
    batch: Value,
    request: OfflineRenderRequest,
    render_id: Option<String>,
    ui: Arc<dyn UiThread>,
    state: &AppState,
    seams: &OfflinePluginSeams,
) -> Result<Vec<u8>, GraphRefusal> {
    let OfflineRenderRequest {
        frames,
        sample_rate,
        head,
    } = request;
    let batch = parse_batch(batch)?;
    validate_offline_batch(&batch, sample_rate)?;
    let frames = frames as usize;
    if frames == 0 {
        return Err(GraphRefusal::OfflineFrameCountZero);
    }
    if frames > MAX_OFFLINE_RENDER_FRAMES {
        return Err(GraphRefusal::OfflineFrameCountTooLarge { frames });
    }

    let render = InFlightRender::begin(state, render_id).map_err(GraphRefusal::OfflineRender)?;
    #[cfg(test)]
    if let Some(after_admission) = &seams.after_admission {
        after_admission();
    }
    let mut hosted = hosted_instances_offline(state)?;

    // Both locks span only the mapping: every source the batch plays is cloned
    // into its clip command there and every sampler's instance is built there,
    // so the render — the long part — runs with both free for concurrent
    // registrations.
    //
    // Lock order, here and in `apply_graph_commands` and `map_graph_batch`:
    // timeline samples first, then levain banks. All three sites take both, and
    // a site that took them the other way round would deadlock against these.
    let ops = map_offline_batch_in_state(&batch, sample_rate as f32, state, &mut hosted)?;
    // A render cancelled before it starts builds no plugin instance.
    if render.control().is_cancelled() {
        return Err(GraphRefusal::OfflineRender(render.cancelled()));
    }
    #[cfg(test)]
    if let Some(after_mapping) = &seams.after_mapping {
        after_mapping(state);
    }
    let plugins = build_offline_instances(&hosted.bound(), sample_rate, state, ui, seams, &render)
        .await
        .map_err(GraphRefusal::OfflineRender)?;
    let (left, right) = render_offline_ops(
        ops,
        frames,
        head,
        sample_rate as f32,
        Some(&plugins),
        hosted.offline_vst3_detector(),
        &render,
    )?;
    drop(plugins);

    // Interleave straight into the byte payload; the render's planar pair is
    // the only f32 copy of the output this function holds.
    let mut bytes = Vec::with_capacity(frames * 2 * 4);
    for index in 0..frames {
        bytes.extend_from_slice(&left[index].to_le_bytes());
        bytes.extend_from_slice(&right[index].to_le_bytes());
    }
    Ok(bytes)
}

pub(in crate::commands::graph) fn hosted_instances_offline(
    state: &AppState,
) -> Result<HostedInstances, GraphRefusal> {
    let registry = state
        .graph
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("graph registry", &error))?;
    let engine_plugins = state
        .engine_plugins
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("engine plugins", &error))?;
    Ok(HostedInstances::snapshot(
        HostedBindingLaw::Offline,
        registry.engine_incarnation(),
        &engine_plugins,
    ))
}
