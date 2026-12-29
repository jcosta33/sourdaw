use super::super::registry::{GraphRegistry, RealizedClip, StripKind};
use super::super::wire::{
    ClipPlaybackPayload, ClipWindowPayload, FadeInPayload, FadeOutPayload, GraphBatchPayload,
    GraphCommandPayload,
};
use super::units::{finite, frames_u32, seconds_to_frames};
use super::MappedBatch;
use crate::commands::graph_refusals::GraphRefusal;
use crate::state::TimelineSamplePool;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::{
    ClipFade, ClipPassScope, ClipPlacement, ClipPlayback, ClipWindow, TimelineClip, MAX_TRACK_CLIPS,
};
use std::collections::HashSet;
use std::sync::Arc;

pub(in crate::commands::graph) fn map_schedule_clip(
    playback: &ClipPlaybackPayload,
    registry: &mut GraphRegistry,
    samples: &TimelineSamplePool,
    timeline_lease: Option<&str>,
    sample_rate: f32,
    ops: &mut Vec<GraphCommand>,
) -> Result<(), GraphRefusal> {
    let unknown_strip = || GraphRefusal::UnknownStrip {
        command: "schedule-clip",
        strip_id: playback.track_id.clone(),
    };
    let strip = registry
        .strips
        .get(&playback.track_id)
        .ok_or_else(unknown_strip)?;
    if strip.kind == StripKind::Bus {
        return Err(GraphRefusal::ClipOnBus {
            track_id: playback.track_id.clone(),
        });
    }
    if strip.clips.len() == MAX_TRACK_CLIPS {
        return Err(GraphRefusal::ClipCapacity {
            track_id: playback.track_id.clone(),
        });
    }
    let native_track_id = strip.native_id;
    let (sample, material_identity) = samples
        .resolve_timeline_sample(
            timeline_lease,
            &playback.source.source_id,
            playback.source.material_version.as_deref(),
        )
        .map_err(GraphRefusal::TimelineMaterial)?;

    let rate = finite(playback.playback_rate, "playbackRate")?;
    if rate <= 0.0 {
        return Err(GraphRefusal::ClipRateNotPositive { rate });
    }
    // `ClipPlayback::playback_rate` is varispeed, not pitch-preserving stretch
    // (crates/daw-engine/src/timeline.rs, `ClipPlayback` doc): rate and pitch
    // move together, exactly what an `AudioBufferSourceNode` does on the Web
    // Audio legs (`scheduleAudioClips.ts`, `scheduleOfflineClipSource.ts`).
    // The user's rate and the material's own sample-rate conversion both read
    // as "source frames per rendered frame", so they compose by
    // multiplication into one field the engine already knows how to play.
    let effective_rate = (rate * f64::from(sample.sample_rate / sample_rate)) as f32;
    if !effective_rate.is_finite() || effective_rate <= 0.0 {
        return Err(GraphRefusal::ClipRateUnrenderable);
    }

    let gain = finite(playback.gain, "clip gain")?;
    if gain < 0.0 {
        return Err(GraphRefusal::ClipGainNegative);
    }

    let start_frame = seconds_to_frames(playback.start_time, sample_rate, "clip startTime")?;
    let length_frames = seconds_to_frames(
        playback.duration_seconds,
        sample_rate,
        "clip durationSeconds",
    )?;
    let source_offset_frames = seconds_to_frames(
        playback.source_offset_seconds,
        sample.sample_rate,
        "clip sourceOffsetSeconds",
    )?;

    let micro_fade_frames = frames_u32(
        seconds_to_frames(
            playback.fade.micro_fade_seconds,
            sample_rate,
            "microFadeSeconds",
        )?,
        "microFadeSeconds",
    )?;
    let fade_in_frames = match &playback.fade.fade_in {
        None => None,
        Some(FadeInPayload {
            reaches_full_at: None,
        }) => Some(0),
        Some(FadeInPayload {
            reaches_full_at: Some(at),
        }) => {
            let at = seconds_to_frames(*at, sample_rate, "fadeIn reachesFullAt")?;
            if at < start_frame {
                return Err(GraphRefusal::FadeInBeforeStart);
            }
            Some(frames_u32(at - start_frame, "fadeIn span")?)
        }
    };
    let clip_end_frame = start_frame.saturating_add(length_frames);
    let fade_out_frames = match &playback.fade.fade_out {
        None => None,
        Some(FadeOutPayload { begins_at: None }) => Some(0),
        Some(FadeOutPayload {
            begins_at: Some(at),
        }) => {
            let at = seconds_to_frames(*at, sample_rate, "fadeOut beginsAt")?;
            // A producer states the clip's end as one quantity of seconds; this
            // arm reconstructs it as two roundings, `round(start) +
            // round(length)`. The two disagree by exactly one frame whenever
            // both fractional parts sit below a half and still sum past it, so
            // a fade-out pinned to the end of its own clip lands one frame past
            // that reconstruction through arithmetic alone. One frame is the
            // widest that split can be, so absorb it and keep refusing anything
            // farther out, which is a fade genuinely outside its sound.
            if at > clip_end_frame.saturating_add(1) {
                return Err(GraphRefusal::FadeOutAfterEnd);
            }
            Some(frames_u32(
                clip_end_frame.saturating_sub(at),
                "fadeOut span",
            )?)
        }
    };

    let parent = ClipPlacement {
        start_frame,
        source_offset_frames,
        length_frames,
    };
    let windowed = match &playback.window {
        None => None,
        Some(window) => Some(windowed_placement(
            window,
            parent,
            playback.envelope.is_some(),
            sample_rate,
        )?),
    };
    let (placement, window) = windowed.unwrap_or((
        parent,
        ClipWindow {
            parent_offset: 0,
            parent_length: length_frames,
            closing_fade_frames: 0,
        },
    ));

    let scope = ClipPassScope::from(playback.pass_scope);
    let fade = ClipFade {
        fade_in_frames,
        fade_out_frames,
        micro_fade_frames,
    };
    let actual_playback = ClipPlayback {
        gain: gain as f32,
        fade,
        playback_rate: effective_rate,
    };
    let clip_id = registry.allocate_node_id();
    let realized = RealizedClip {
        id: clip_id,
        material: material_identity.cloned(),
        placement,
        window,
        fade: actual_playback.fade,
        scope,
        rate: actual_playback.playback_rate.to_bits(),
        gain: actual_playback.gain.to_bits(),
    };
    let clip = TimelineClip::new(
        clip_id,
        // Shared, never copied: a take comped into forty regions, or looped
        // across an arrangement, is forty clips over one allocation.
        Arc::clone(&sample.left),
        Arc::clone(&sample.right),
        placement,
        actual_playback,
    )
    .with_pass_scope(scope)
    .with_window(window)
    .ok_or(GraphRefusal::ClipWindowPastParent {
        to_frame: window.parent_offset.saturating_add(placement.length_frames),
        parent_length: window.parent_length,
    })?;
    ops.push(GraphCommand::AddClip(native_track_id, clip));
    Arc::make_mut(
        &mut registry
            .strips
            .get_mut(&playback.track_id)
            .ok_or_else(unknown_strip)?
            .clips,
    )
    .push(realized);
    Ok(())
}

/// One window frame as the whole engine frame it must already be. A frame
/// that is not finite, negative, fractional or past the frame range is a
/// producer defect, never something to round.
pub(in crate::commands::graph) fn whole_window_frame(
    value: f64,
    field: &'static str,
) -> Result<u64, GraphRefusal> {
    // 2^64, the first value a `u64` frame cannot hold.
    const FRAME_RANGE_END: f64 = 18_446_744_073_709_551_616.0;
    if !value.is_finite() || value < 0.0 || value.fract() != 0.0 || value >= FRAME_RANGE_END {
        return Err(GraphRefusal::ClipWindowFrameInvalid { field, value });
    }
    Ok(value as u64)
}

/// Where a window of `parent` sounds and which stretch of it that is (#7610).
/// The parent keeps its own source entry, so the source, the fades and the
/// gain are all read at the window's position inside it.
pub(in crate::commands::graph) fn windowed_placement(
    window: &ClipWindowPayload,
    parent: ClipPlacement,
    carries_envelope: bool,
    sample_rate: f32,
) -> Result<(ClipPlacement, ClipWindow), GraphRefusal> {
    if carries_envelope {
        return Err(GraphRefusal::ClipWindowWithEnvelope);
    }
    if window.sample_rate != f64::from(sample_rate) {
        return Err(GraphRefusal::ClipWindowSampleRate {
            window_rate: window.sample_rate,
            engine_rate: sample_rate,
        });
    }
    let from_frame = whole_window_frame(window.from_frame, "fromFrame")?;
    let to_frame = whole_window_frame(window.to_frame, "toFrame")?;
    let at_frame = whole_window_frame(window.at_frame, "atFrame")?;
    let closing_fade_frames = window
        .closing_fade_frames
        .map(|frames| whole_window_frame(frames, "closingFadeFrames"))
        .transpose()?
        .unwrap_or(0);
    if from_frame >= to_frame {
        return Err(GraphRefusal::ClipWindowEmpty {
            from_frame,
            to_frame,
        });
    }
    if to_frame > parent.length_frames {
        return Err(GraphRefusal::ClipWindowPastParent {
            to_frame,
            parent_length: parent.length_frames,
        });
    }
    let length_frames = to_frame - from_frame;
    if at_frame.checked_add(length_frames).is_none() {
        return Err(GraphRefusal::ClipWindowFrameInvalid {
            field: "atFrame",
            value: window.at_frame,
        });
    }
    Ok((
        ClipPlacement {
            start_frame: at_frame,
            source_offset_frames: parent.source_offset_frames,
            length_frames,
        },
        ClipWindow {
            parent_offset: from_frame,
            parent_length: parent.length_frames,
            closing_fade_frames,
        },
    ))
}

pub(in crate::commands::graph) fn map_clear_clips(
    track_id: &str,
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
) -> Result<(), GraphRefusal> {
    let strip = registry
        .strips
        .get_mut(track_id)
        .ok_or_else(|| GraphRefusal::UnknownStrip {
            command: "clear-clips",
            strip_id: track_id.to_owned(),
        })?;
    // A bus holds no clips (`schedule-clip` refuses one), so clearing it
    // removes nothing.
    let native_track_id = strip.native_id;
    let clips = std::mem::take(&mut strip.clips);
    ops.extend(
        clips
            .iter()
            .map(|clip| GraphCommand::RemoveClip(native_track_id, clip.id)),
    );
    Ok(())
}

pub(in crate::commands::graph) fn canonical_clip_replacement(
    batch: &GraphBatchPayload,
) -> Option<HashSet<&str>> {
    if batch.schema_version != 1
        || batch.timeline_lease.is_none()
        || batch.replace_topology
        || batch.commands.is_empty()
    {
        return None;
    }
    let mut strips = HashSet::new();
    let mut current = None;
    for command in &batch.commands {
        match command {
            GraphCommandPayload::ClearClips { track_id } => {
                if !strips.insert(track_id.as_str()) {
                    return None;
                }
                current = Some(track_id.as_str());
            }
            GraphCommandPayload::ScheduleClip { playback }
                if current == Some(playback.track_id.as_str()) => {}
            _ => return None,
        }
    }
    Some(strips)
}

// Mapping validated the placements; generation, material and ring admission still follow.
// Keep the empty fence and revision so the ledger and engine observe the same sequence.

pub(in crate::commands::graph) fn elide_unchanged_clip_replacement(
    batch: &GraphBatchPayload,
    installed: &GraphRegistry,
    working: &mut GraphRegistry,
    mapped: &mut MappedBatch,
) {
    let Some(strips) = canonical_clip_replacement(batch) else {
        return;
    };
    let matches: Option<Vec<_>> = working
        .strips
        .iter_mut()
        .filter(|(id, _)| strips.contains(id.as_str()))
        .map(|(id, new)| {
            let old = installed.strips.get(id)?;
            if old.clips.len() != new.clips.len()
                || !old
                    .clips
                    .iter()
                    .zip(new.clips.iter())
                    .all(|(a, b)| a.identical(b))
            {
                return None;
            }
            Some((new, &old.clips))
        })
        .collect();
    let Some(matches) = matches else {
        return;
    };
    if matches.len() != strips.len() {
        return;
    }
    for (new, clips) in matches {
        new.clips = Arc::clone(clips);
    }
    working.next_node_id = installed.next_node_id;
    mapped.ops.clear();
}

// ── Command bodies ──────────────────────────────────────────────────────────
