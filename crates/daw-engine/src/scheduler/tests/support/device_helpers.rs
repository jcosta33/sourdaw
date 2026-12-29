//! Shared test support.

// @generated-imports-begin
use super::graphs::generator;
use super::graphs::insert_track_device;
use super::graphs::placement;
use super::harness::Harness;
use crate::midi::note_store::MidiNoteStore;
use crate::plugin_slot::TransportState;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::registry::PluginCore;
use crate::timeline::BuiltinParamName;
use crate::timeline::ClipPlayback;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineTrack;
// @generated-imports-end

/// The rate every Fermenter spec here renders at, which is the rate
/// [`Harness::new`] builds its scheduler at. A reference instance built at
/// any other rate renders a different signal and the parity spec below
/// would be comparing two different synthesisers.
pub(in crate::scheduler) const FERMENTER_RATE: f32 = 48_000.0;

/// Send [`fermenter_strip_commands`] with no patch.
///
/// The track holds no clip, so every non-zero sample the master carries
/// came out of the instrument.
pub(in crate::scheduler) fn track_with_fermenter(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
) {
    track_with_patched_fermenter(harness, track_id, effect_id, &[]);
}

/// The commands that place a Fermenter generator on a track, the way
/// `commands/graph.rs` places a built-in instrument: registered detached
/// with its own note store, then spliced at the head of the chain.
pub(in crate::scheduler) fn fermenter_strip_commands(
    track_id: usize,
    effect_id: usize,
    patch: &[(BuiltinParamName, f32)],
) -> Vec<GraphCommand> {
    vec![
        GraphCommand::AddTrack(TimelineTrack::new(track_id)),
        GraphCommand::AddDetachedEffect(
            effect_id,
            PluginCore::fermenter_with_patch(FERMENTER_RATE, patch),
            Some(MidiNoteStore::new()),
        ),
        insert_track_device(track_id, generator(effect_id), 0),
    ]
}

/// The same strip, with `patch` written into the instrument before its
/// body crosses the command ring — the shape the mapper builds a fermenter
/// device in.
pub(in crate::scheduler) fn track_with_patched_fermenter(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
    patch: &[(BuiltinParamName, f32)],
) {
    for command in fermenter_strip_commands(track_id, effect_id, patch) {
        harness.send(command);
    }
}

/// Render `callbacks` blocks of `frames` and return the master pair
/// concatenated, so a spec can read across a block boundary.
pub(in crate::scheduler) fn render_master(
    harness: &mut Harness,
    frames: usize,
    callbacks: usize,
) -> (Vec<f32>, Vec<f32>) {
    let mut left = Vec::with_capacity(frames * callbacks);
    let mut right = Vec::with_capacity(frames * callbacks);
    for _ in 0..callbacks {
        let (block_left, block_right) = harness.render(frames);
        left.extend(block_left);
        right.extend(block_right);
    }
    (left, right)
}

pub(in crate::scheduler) fn rms(samples: &[f32]) -> f32 {
    let sum: f32 = samples.iter().map(|sample| sample * sample).sum();
    (sum / samples.len() as f32).sqrt()
}

/// Render `callbacks` blocks of `frames`, letting `at_head` push commands
/// before each one.
///
/// [`render_master`] cannot express this: a live message is drained between
/// callbacks, so a spec about *when* one reaches the instrument has to be
/// able to send it at a callback's head rather than before the whole run.
pub(in crate::scheduler) fn render_master_at_callback_heads(
    harness: &mut Harness,
    frames: usize,
    callbacks: usize,
    mut at_head: impl FnMut(usize, &mut Harness),
) -> (Vec<f32>, Vec<f32>) {
    let mut left = Vec::with_capacity(frames * callbacks);
    let mut right = Vec::with_capacity(frames * callbacks);
    for callback in 0..callbacks {
        at_head(callback, harness);
        let (block_left, block_right) = harness.render(frames);
        left.extend(block_left);
        right.extend(block_right);
    }
    (left, right)
}

/// The command that parks the transport, which is what silences a pedalled
/// body.
pub(in crate::scheduler) fn stop_transport() -> GraphCommand {
    GraphCommand::SetTransport(TransportState::default())
}

/// The material `track_with_ramp_clip` puts on the strip: the sample at
/// frame `t` is `t + 1`, and a mono clip at unity reaches both channels
/// unchanged. Named for the clip rather than for one device, because every
/// built-in body's specs below render this same strip.
pub(in crate::scheduler) fn ramp_clip_material(frames: usize) -> Vec<f32> {
    (0..frames).map(|frame| frame as f32 + 1.0).collect()
}

/// The largest absolute difference between two renders of the same length.
pub(in crate::scheduler) fn max_abs_difference(left: &[f32], right: &[f32]) -> f32 {
    assert_eq!(left.len(), right.len(), "two renders of different lengths");
    left.iter()
        .zip(right)
        .map(|(a, b)| (a - b).abs())
        .fold(0.0_f32, f32::max)
}

/// A track carrying one mono clip of `material` at unity, so a spec can
/// choose what the strip plays rather than take the ramp.
pub(in crate::scheduler) fn track_with_material_clip(
    harness: &mut Harness,
    track_id: usize,
    clip_id: usize,
    material: Vec<f32>,
) {
    let frames = material.len();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(track_id)));
    harness.send(GraphCommand::AddClip(
        track_id,
        TimelineClip::new(
            clip_id,
            material.into(),
            [].into(),
            placement(0, 0, frames as u64),
            ClipPlayback::at_gain(1.0),
        ),
    ));
}

/// The loudest absolute sample in a render.
pub(in crate::scheduler) fn peak(samples: &[f32]) -> f32 {
    samples
        .iter()
        .fold(0.0_f32, |loudest, sample| loudest.max(sample.abs()))
}
