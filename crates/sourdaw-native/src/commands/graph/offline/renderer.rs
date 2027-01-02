use super::super::device::OfflineVst3DetectorRequest;
use super::{scheduled_note_events, OfflineRenderHead, MAX_OFFLINE_RENDER_FRAMES};
use crate::commands::graph_refusals::GraphRefusal;
use crate::commands::offline_plugins::{
    leaves_processing_on_drop, InFlightRender, OfflinePluginInstances,
};
use daw_engine::offline::OfflineRenderer;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::{DetectorPort, TimelineRtDiagnosticsSnapshot};

/// Drive one mapped batch through the offline scheduler, refusing a render
/// the engine did not take whole, one a hosted instance missed a block of, or
/// one cancelled before its last block.
///
/// The renderer is built and dropped inside this call, so it — and with it the
/// scheduler's clone of every hosted slot — is gone before the caller's
/// `plugins` releases the instances, on every path out, an unwinding panic
/// included.
///
/// A trimmed head settles the graph before the first block, reads the master's
/// compensation depth from it, renders that many frames more and drops them
/// from the front, so the answer is always `frames` long. This runs on the
/// calling worker, never on an audio callback.
pub(in crate::commands::graph) fn render_offline_ops(
    ops: Vec<GraphCommand>,
    frames: usize,
    head: OfflineRenderHead,
    sample_rate: f32,
    plugins: Option<&OfflinePluginInstances>,
    vst3_detectors: &[OfflineVst3DetectorRequest],
    render: &InFlightRender,
) -> Result<(Vec<f32>, Vec<f32>), GraphRefusal> {
    let mut renderer = build_offline_renderer(ops, sample_rate, plugins, vst3_detectors)?;
    let head_frames = settle_offline_head(&mut renderer, head);
    let rendered_frames = frames + head_frames;
    if rendered_frames > MAX_OFFLINE_RENDER_FRAMES {
        return Err(GraphRefusal::OfflineHeadPastCeiling {
            frames,
            head_frames,
        });
    }

    // This thread processes every block, so it is every instance's audio
    // thread, and the one that leaves their processing state — taken before
    // the first block so no way out of the loop can skip it.
    let leaving_processing = leaves_processing_on_drop(plugins);
    let rendered = renderer.render_controlled(rendered_frames, render.control());
    drop(leaving_processing);
    let Ok((mut left, mut right)) = rendered else {
        return Err(GraphRefusal::OfflineRender(render.cancelled()));
    };
    left.drain(..head_frames);
    right.drain(..head_frames);
    let rendered = (left, right);
    verify_offline_render(&renderer, plugins)?;
    Ok(rendered)
}

/// Build the offline renderer over one mapped batch: the transport preamble,
/// the offline instances the batch binds, and the batch's own commands. Shared
/// by the one-shot render and the retained sectioned session, so both render
/// the same graph with the same block-boundary behaviour.
pub(in crate::commands::graph) fn build_offline_renderer(
    ops: Vec<GraphCommand>,
    sample_rate: f32,
    plugins: Option<&OfflinePluginInstances>,
    vst3_detectors: &[OfflineVst3DetectorRequest],
) -> Result<OfflineRenderer, GraphRefusal> {
    let plugin_commands = plugins.map_or(0, OfflinePluginInstances::command_count);
    // A render is playback by construction: the transport rolls from frame 0
    // unless the batch itself says otherwise (its own set-transport commands
    // are mapped after this preamble and override it).
    let mut renderer = OfflineRenderer::new(sample_rate, ops.len() + 1 + plugin_commands);
    renderer
        .push(GraphCommand::SetTransportPlayback {
            is_playing: true,
            song_pos_seconds: 0.0,
        })
        .map_err(GraphRefusal::OfflineCommand)?;
    // Ahead of the batch: its splices name these ids, and the graph refuses an
    // id its table does not hold yet.
    if let Some(plugins) = plugins {
        plugins
            .register(&mut renderer, &scheduled_note_events(&ops))
            .map_err(GraphRefusal::OfflineRender)?;
    }
    let mut pending_vst3_detectors: Vec<&OfflineVst3DetectorRequest> =
        vst3_detectors.iter().collect();
    for mut op in ops {
        if let GraphCommand::SetDetectorRoute(Some(route)) = &mut op {
            match &mut route.port {
                DetectorPort::Clap {
                    port_id,
                    layout,
                    channel,
                } => {
                    let binding = plugins
                        .and_then(|plugins| plugins.resolve_clap_detector(route.effect_id, *port_id))
                        .ok_or(GraphRefusal::DetectorOfflinePort)?;
                    *layout = binding.layout;
                    *channel = binding.channel;
                }
                DetectorPort::Vst3 { token } => {
                    let index = pending_vst3_detectors
                        .iter()
                        .position(|request| request.effect_id == route.effect_id)
                        .ok_or(GraphRefusal::DetectorOfflineVst3)?;
                    let request = pending_vst3_detectors.remove(index);
                    let DetectorPort::Vst3 { token: prepared } = plugins
                        .ok_or(GraphRefusal::DetectorOfflinePort)?
                        .prepare_vst3_detector(
                            request.effect_id,
                            &request.descriptor_id,
                            &request.port_name,
                        )?
                    else {
                        return Err(GraphRefusal::DetectorOfflineVst3);
                    };
                    *token = prepared;
                }
            }
        }
        renderer.push(op).map_err(GraphRefusal::OfflineCommand)?;
    }
    Ok(renderer)
}

/// Settle the mapped graph when the render trims the master's compensation
/// head, and answer the head frames the session/one-shot must drop. The head
/// is read once from the completely applied graph, before the first block.
pub(in crate::commands::graph) fn settle_offline_head(
    renderer: &mut OfflineRenderer,
    head: OfflineRenderHead,
) -> usize {
    match head {
        OfflineRenderHead::EngineFrameZero => 0,
        OfflineRenderHead::MasterCompensationTrimmed => {
            renderer.settle_graph();
            renderer.master_summing_depth()
        }
    }
}

/// Refuse a render the engine did not take whole, a plugin that missed or
/// failed a block, or a note batch the graph dropped. Shared by the one-shot
/// render and the sectioned session's finalisation.
pub(in crate::commands::graph) fn verify_offline_render(
    renderer: &OfflineRenderer,
    plugins: Option<&OfflinePluginInstances>,
) -> Result<(), GraphRefusal> {
    if let Some(plugins) = plugins {
        plugins
            .ensure_every_block_processed()
            .map_err(GraphRefusal::OfflineRender)?;
    }
    // Belt and braces under refuse-don't-drop: `map_batch` refuses anything
    // the graph's fixed capacities could not take, so these counters stay
    // zero — but a nonzero counter means the engine dropped part of the
    // admitted batch, and success here would launder that drop into a clean
    // render. `pdc_max_arrival_frames` is the one field that is no refusal:
    // it states the deepest latency the graph compensates, which a render
    // carrying a latent hosted effect has. A clamped route still refuses,
    // because that print would sound misaligned.
    let diagnostics = renderer.timeline_diagnostics();
    let refusals = TimelineRtDiagnosticsSnapshot {
        pdc_max_arrival_frames: 0,
        ..diagnostics
    };
    if refusals != TimelineRtDiagnosticsSnapshot::default() {
        return Err(GraphRefusal::OfflineDroppedCommands { diagnostics });
    }

    // Scheduled notes have their own refusal counters, and a refusal there is
    // a rest in the print where the project has a note: a batch the device's
    // store could not hold whole (two batches that each passed the per-batch
    // check can still exceed it together), or notes past the block's event
    // buffer. Late notes are no refusal: a render located past a note's frame
    // stores it behind the playhead on purpose.
    let midi = renderer.midi_diagnostics();
    if midi.midi_note_batches_refused != 0 || midi.scheduler_event_buffer_overflows != 0 {
        return Err(GraphRefusal::OfflineDroppedMidi {
            batches_refused: midi.midi_note_batches_refused,
            event_buffer_overflows: midi.scheduler_event_buffer_overflows,
        });
    }
    Ok(())
}
