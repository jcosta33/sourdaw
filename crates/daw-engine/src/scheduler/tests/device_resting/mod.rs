//! Tests for desktop audio engine device silence resting and export parity.

mod dynamics_parity;
mod instruments_and_tails;
mod parity_and_alloc_guards;
mod self_generating_and_latency;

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
