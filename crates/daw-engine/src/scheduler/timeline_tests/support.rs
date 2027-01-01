//! Shared timeline helpers used by more than one subject module.

// @generated-imports-begin
use std::sync::Arc;

use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::tests::support::*;
use crate::timeline::ClipPlayback;
use crate::timeline::DeviceParamTarget;
use crate::timeline::RouteTarget;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineTrack;
// @generated-imports-end

pub(in crate::scheduler) fn automate_hosted(
    harness: &mut Harness,
    effect_id: usize,
    id: u32,
    value: f64,
    at_frame: u64,
) {
    harness.send(GraphCommand::AutomateDeviceParam {
        effect_id,
        param: DeviceParamTarget::Hosted { id },
        value,
        at_frame,
    });
}

/// A hosted plugin on a track chain, whose writes the returned log records
/// with their sample offsets.
pub(in crate::scheduler) fn hosted_on_a_track(
    harness: &mut Harness,
    effect_id: usize,
) -> QueuedOffsets {
    let (plugin, _queued, offsets) = offset_recording_plugin(true);
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddPlugin(effect_id, plugin, None));
    harness.send(insert_track_device(1, effect(effect_id), 0));
    offsets
}

/// A track carrying a clip whose every sample names its own timeline
/// frame, so a rendered buffer reads back as the sequence of frames the
/// engine actually played.
pub(in crate::scheduler) fn track_with_frame_stamped_clip(
    harness: &mut Harness,
    track_id: usize,
    frames: usize,
) {
    let material: Arc<[f32]> = (0..frames).map(|frame| (frame + 1) as f32).collect();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(track_id)));
    harness.send(GraphCommand::AddClip(
        track_id,
        TimelineClip::new(
            1,
            material,
            [].into(),
            placement(0, 0, frames as u64),
            ClipPlayback::at_gain(1.0),
        ),
    ));
}

/// The depth every generator fixture below waits on: the latency of the
/// device on the track routed into the strip under test, and so the depth
/// of that strip's input.
pub(in crate::scheduler) const INPUT_DEPTH: usize = 64;

/// A track carrying a constant behind a genuinely late device, routed into
/// `into` — the material an instrument on that strip has to meet.
pub(in crate::scheduler) fn latent_track_routed_into(harness: &mut Harness, into: RouteTarget) {
    track_with_constant_clip(harness, 1, 101, 1.0, 512);
    harness.send(GraphCommand::SetTrackOutput(1, into));
    insert_latent_device(harness, 1, 900, INPUT_DEPTH);
}
