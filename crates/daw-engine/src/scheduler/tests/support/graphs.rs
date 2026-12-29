//! Shared test support.

// @generated-imports-begin
use std::sync::atomic::AtomicUsize;
use std::sync::Arc;

use super::harness::Harness;
use super::model_plugins::LatentGenerator;
use super::model_plugins::LatentPlugin;
use crate::midi::note_store::MidiNoteStore;
use crate::pdc::CompensationDelay;
use crate::pdc::MAX_COMPENSATION_FRAMES;
use crate::plugin_slot::NativePlugin;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::timeline::ChainEntry;
use crate::timeline::ClipPlacement;
use crate::timeline::ClipPlayback;
use crate::timeline::DeviceKind;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineTrack;
// @generated-imports-end

pub(in crate::scheduler) fn placement(
    start_frame: u64,
    source_offset_frames: u64,
    length_frames: u64,
) -> ClipPlacement {
    ClipPlacement {
        start_frame,
        source_offset_frames,
        length_frames,
    }
}

pub(in crate::scheduler) fn effect(effect_id: usize) -> ChainEntry {
    ChainEntry {
        effect_id,
        kind: DeviceKind::Effect,
    }
}

/// An instrument's entry: it produces material of its own, so it is summed
/// into the chain rather than transforming what reached it.
pub(in crate::scheduler) fn generator(effect_id: usize) -> ChainEntry {
    ChainEntry {
        effect_id,
        kind: DeviceKind::Generator,
    }
}

/// The splice the control thread builds for a track chain: the entry and
/// the input hold a generator waits on travel together, so no test can
/// place an instrument on a group without the line that aligns it.
pub(in crate::scheduler) fn insert_track_device(
    track_id: usize,
    entry: ChainEntry,
    index: usize,
) -> GraphCommand {
    GraphCommand::InsertTrackDevice {
        track_id,
        entry,
        index,
        hold: entry.input_hold(),
    }
}

/// The same splice for a bus chain, on the same contract.
pub(in crate::scheduler) fn insert_bus_device(
    bus_id: usize,
    entry: ChainEntry,
    index: usize,
) -> GraphCommand {
    GraphCommand::InsertBusDevice {
        bus_id,
        entry,
        index,
        hold: entry.input_hold(),
    }
}

pub(in crate::scheduler) fn chain_ids(chain: &[ChainEntry]) -> Vec<usize> {
    chain.iter().map(|entry| entry.effect_id).collect()
}

/// The line every send is built with control-side, before any pass has
/// aimed it. At rest it holds nothing, so a send built with one taps its
/// source on the frame it is taken.
pub(in crate::scheduler) fn uncompensated() -> Box<CompensationDelay> {
    Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES))
}

/// The frames one callback renders to let a 5 ms mute glide finish. The
/// gate covers all but a millionth of the distance in ~3316 frames at
/// 48 kHz and then snaps exactly onto its target, so a test that mutes a
/// strip to take its direct arm out of the mix renders this much and
/// asserts on the settled tail — never on the glide itself.
pub(in crate::scheduler) const MUTE_SETTLE_FRAMES: usize = 4_096;

/// The command the control thread builds for a declared latency: the figure
/// and the dry line that holds a bypassed pass at it travel together, so no
/// caller can publish one without the other.
pub(in crate::scheduler) fn set_latency(effect_id: usize, latency_frames: usize) -> GraphCommand {
    GraphCommand::SetEffectLatency {
        effect_id,
        latency_frames,
        dry_delay: CompensationDelay::for_latency(latency_frames),
    }
}

/// The capacity every [`LatentPlugin`] in these tests carries — larger than
/// any latency they declare, so the plugin's own ring never clamps and an
/// assertion that fails is about compensation rather than about the fixture.
pub(in crate::scheduler) const LATENT_PLUGIN_CAPACITY: usize = 4096;

/// Put a genuinely late device at the head of a track's chain and declare
/// its latency, the way an activation does. Returns the declared figure so
/// a test can move it mid-session.
pub(in crate::scheduler) fn insert_latent_device(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
    latency: usize,
) -> Arc<AtomicUsize> {
    insert_latent_device_at(harness, track_id, effect_id, latency, 0)
}

/// The same device at a named splice point, for a chain whose order is
/// what the assertion is about.
pub(in crate::scheduler) fn insert_latent_device_at(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
    latency: usize,
    index: usize,
) -> Arc<AtomicUsize> {
    let declared = Arc::new(AtomicUsize::new(latency));
    harness.send(GraphCommand::AddPlugin(
        effect_id,
        Box::new(LatentPlugin::new(
            Arc::clone(&declared),
            LATENT_PLUGIN_CAPACITY,
        )),
        None,
    ));
    harness.send(insert_track_device(track_id, effect(effect_id), index));
    harness.send(set_latency(effect_id, latency));
    declared
}

/// Register an instrument and splice it onto a track, the way a hosted
/// instrument arrives: homed detached, so releasing it from the chain
/// returns it to a placement that runs nowhere rather than putting an
/// instrument the user took off one strip onto the whole mix.
pub(in crate::scheduler) fn insert_track_generator(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
    instrument: Box<dyn NativePlugin>,
    index: usize,
) {
    harness.send(GraphCommand::AddHostedPlugin(
        effect_id,
        instrument,
        MidiNoteStore::new(),
    ));
    harness.send(insert_track_device(track_id, generator(effect_id), index));
}

/// Splice an instrument that declares latency onto a track, the way an
/// activation does: the figure and the dry line that holds a pass at it
/// travel together, exactly as they do for a latent effect.
pub(in crate::scheduler) fn insert_latent_track_generator(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
    latency: usize,
    index: usize,
) {
    insert_track_generator(
        harness,
        track_id,
        effect_id,
        Box::new(LatentGenerator::new(latency)),
        index,
    );
    harness.send(set_latency(effect_id, latency));
}

/// The same instrument on a bus, which hosts one on the same terms.
pub(in crate::scheduler) fn insert_bus_generator(
    harness: &mut Harness,
    bus_id: usize,
    effect_id: usize,
    instrument: Box<dyn NativePlugin>,
    index: usize,
) {
    harness.send(GraphCommand::AddHostedPlugin(
        effect_id,
        instrument,
        MidiNoteStore::new(),
    ));
    harness.send(insert_bus_device(bus_id, generator(effect_id), index));
}

/// A track carrying one mono clip whose sample at frame `t` is `t + 1`.
///
/// A constant clip cannot show a delay past its own onset — every frame of
/// it looks like every other — so any assertion about an alignment that
/// changes mid-render needs material that names its own frame.
pub(in crate::scheduler) fn track_with_ramp_clip(
    harness: &mut Harness,
    track_id: usize,
    clip_id: usize,
    frames: usize,
) {
    let ramp: Vec<f32> = (0..frames).map(|frame| frame as f32 + 1.0).collect();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(track_id)));
    harness.send(GraphCommand::AddClip(
        track_id,
        TimelineClip::new(
            clip_id,
            ramp.into(),
            [].into(),
            placement(0, 0, frames as u64),
            ClipPlayback::at_gain(1.0),
        ),
    ));
}

/// What a ramp track delayed by `latency` frames reads over `frames` frames
/// starting at `start`, silent until the delay has filled.
pub(in crate::scheduler) fn delayed_ramp(start: usize, frames: usize, latency: usize) -> Vec<f32> {
    (start..start + frames)
        .map(|frame| match frame.checked_sub(latency) {
            Some(source) => source as f32 + 1.0,
            None => 0.0,
        })
        .collect()
}

/// A track carrying one mono clip of a constant value, routed to the
/// master.
pub(in crate::scheduler) fn track_with_constant_clip(
    harness: &mut Harness,
    track_id: usize,
    clip_id: usize,
    value: f32,
    frames: usize,
) {
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(track_id)));
    harness.send(GraphCommand::AddClip(
        track_id,
        TimelineClip::new(
            clip_id,
            vec![value; frames].into(),
            [].into(),
            placement(0, 0, frames as u64),
            ClipPlayback::at_gain(1.0),
        ),
    ));
}

/// A track carrying one mono clip of `1.0` that starts at `onset`.
///
/// The silence ahead of the onset and the material after it are different
/// numbers, so a line replaying what it held during an earlier passage
/// shows up in the mix instead of hiding inside a constant.
pub(in crate::scheduler) fn track_with_onset_clip(
    harness: &mut Harness,
    track_id: usize,
    clip_id: usize,
    onset: u64,
    frames: u64,
) {
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(track_id)));
    harness.send(GraphCommand::AddClip(
        track_id,
        TimelineClip::new(
            clip_id,
            vec![1.0; frames as usize].into(),
            [].into(),
            placement(onset, 0, frames),
            ClipPlayback::at_gain(1.0),
        ),
    ));
}
