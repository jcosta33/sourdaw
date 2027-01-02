//! Tests for desktop audio engine device silence resting and export parity.

mod instruments_and_tails;
mod parity_and_alloc_guards;
mod self_generating_and_latency;

use daw_dsp::levain::LevainInstance;

use crate::midi::note_store::MidiNoteStore;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::effects::effect::ActiveEffect;
use crate::scheduler::tests::support::*;
use crate::timeline::BuiltinParamName;
use crate::timeline::ClipPlayback;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineTrack;

pub(super) const RATE: f32 = 48_000.0;
pub(super) const BLOCK: usize = 512;

pub(super) fn param_name(name: &str) -> BuiltinParamName {
    BuiltinParamName::parse(name).expect("fixture parameter name should parse")
}

pub(super) fn patch(entries: &[(&str, f32)]) -> Vec<(BuiltinParamName, f32)> {
    entries
        .iter()
        .map(|(name, value)| (param_name(name), *value))
        .collect()
}

pub(super) fn effect_by_id(effects: &[ActiveEffect], id: usize) -> &ActiveEffect {
    effects
        .iter()
        .find(|effect| effect.id == id)
        .expect("registered effect should be present")
}

pub(super) fn build_levain_with_sine_zone() -> PluginCore {
    const SAMPLE_FRAMES: usize = 48_000;
    const FADE_FRAMES: f32 = 240.0;
    let sample: Vec<f32> = (0..SAMPLE_FRAMES)
        .map(|frame| {
            let phase = std::f32::consts::TAU * 440.0 * frame as f32 / RATE;
            let fade_in = (frame as f32 / FADE_FRAMES).min(1.0);
            let remaining = (SAMPLE_FRAMES - frame) as f32;
            let fade_out = (remaining / FADE_FRAMES).min(1.0);
            phase.sin() * fade_in * fade_out
        })
        .collect();

    let mut instance = LevainInstance::new(RATE, 16);
    instance.begin_sample_bank("resting-spec");
    let sample_id = instance
        .add_sample(sample, SAMPLE_FRAMES as u32, 1, RATE)
        .expect("sample should fit");
    instance.add_zone(
        0, sample_id, 0, 69, 0.0, 0, 127, 0, 127, 0, 1, 0, false, 0, 0, 0, 0, 0.0, 0.0, 0.0, 1.0,
        0.02,
    );
    assert!(instance.build_zone_map(1, 1));
    assert!(instance.commit_sample_bank());
    PluginCore::levain_with_patch(instance, &[])
}

pub(super) fn attach_generator(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
    core: PluginCore,
) {
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(track_id)));
    harness.send(GraphCommand::AddDetachedEffect(
        effect_id,
        core,
        Some(MidiNoteStore::new()),
    ));
    harness.send(insert_track_device(track_id, generator(effect_id), 0));
}

pub(super) fn attach_effect(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
    core: PluginCore,
    index: usize,
) {
    harness.send(GraphCommand::AddDetachedEffect(effect_id, core, None));
    harness.send(insert_track_device(track_id, effect(effect_id), index));
}

pub(super) fn add_impulse_clip(
    harness: &mut Harness,
    track_id: usize,
    clip_id: usize,
    at_frame: u64,
) {
    harness.send(GraphCommand::AddClip(
        track_id,
        TimelineClip::new(
            clip_id,
            vec![1.0].into(),
            [].into(),
            placement(at_frame, 0, 1),
            ClipPlayback::at_gain(1.0),
        ),
    ));
}
