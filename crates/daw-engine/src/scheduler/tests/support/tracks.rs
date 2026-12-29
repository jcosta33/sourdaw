//! Shared test support.

// @generated-imports-begin
use std::sync::atomic::AtomicUsize;
use std::sync::Arc;

use super::graphs::effect;
use super::graphs::insert_track_device;
use super::graphs::insert_track_generator;
use super::graphs::track_with_constant_clip;
use super::harness::Harness;
use super::model_plugins::CountingOffsetPlugin;
use super::model_plugins::DetachedDrainPlugin;
use crate::midi::note_store::MidiNoteStore;
use crate::scheduler::commands::protocol::GraphCommand;
// @generated-imports-end

/// A body registered exactly as `register_crumbs_slot` registers the
/// sampler's — `AddHostedPlugin`, no chain splice — that has to be run all
/// the same.
pub(in crate::scheduler) fn detached_body_that_must_drain(
    harness: &mut Harness,
    effect_id: usize,
    offset: f32,
) -> ChainBoundPlugin {
    let calls = Arc::new(AtomicUsize::new(0));
    let midi_events = Arc::new(AtomicUsize::new(0));
    harness.send(GraphCommand::AddHostedPlugin(
        effect_id,
        Box::new(DetachedDrainPlugin {
            inner: CountingOffsetPlugin {
                offset,
                calls: Arc::clone(&calls),
                midi_events: Arc::clone(&midi_events),
            },
        }),
        MidiNoteStore::new(),
    ));
    ChainBoundPlugin { calls, midi_events }
}

/// One engine-owned hosted plugin and its call counters, spliced onto a
/// track that plays a constant.
pub(in crate::scheduler) struct ChainBoundPlugin {
    pub(in crate::scheduler) calls: Arc<AtomicUsize>,
    pub(in crate::scheduler) midi_events: Arc<AtomicUsize>,
}

/// A track playing a constant `1.0`, carrying an engine-owned plugin
/// registered exactly as `register_runtime_with_engine` registers one:
/// `AddHostedPlugin`, then a chain splice.
pub(in crate::scheduler) fn track_carrying_a_hosted_plugin(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
    offset: f32,
) -> ChainBoundPlugin {
    let calls = Arc::new(AtomicUsize::new(0));
    let midi_events = Arc::new(AtomicUsize::new(0));

    track_with_constant_clip(harness, track_id, track_id + 100, 1.0, 4);
    harness.send(GraphCommand::AddHostedPlugin(
        effect_id,
        Box::new(CountingOffsetPlugin {
            offset,
            calls: Arc::clone(&calls),
            midi_events: Arc::clone(&midi_events),
        }),
        MidiNoteStore::new(),
    ));
    harness.send(insert_track_device(track_id, effect(effect_id), 0));

    ChainBoundPlugin { calls, midi_events }
}

/// The same fixture as [`track_carrying_a_hosted_plugin`], from a body
/// that has to be run every callback whether or not a chain will
/// (`NativePlugin::runs_while_detached`) — the sampler's answer.
pub(in crate::scheduler) fn track_carrying_a_body_that_must_drain(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
    offset: f32,
) -> ChainBoundPlugin {
    let calls = Arc::new(AtomicUsize::new(0));
    let midi_events = Arc::new(AtomicUsize::new(0));

    track_with_constant_clip(harness, track_id, track_id + 100, 1.0, 4);
    harness.send(GraphCommand::AddHostedPlugin(
        effect_id,
        Box::new(DetachedDrainPlugin {
            inner: CountingOffsetPlugin {
                offset,
                calls: Arc::clone(&calls),
                midi_events: Arc::clone(&midi_events),
            },
        }),
        MidiNoteStore::new(),
    ));
    harness.send(insert_track_device(track_id, effect(effect_id), 0));

    ChainBoundPlugin { calls, midi_events }
}

/// The same fixture as [`track_carrying_a_body_that_must_drain`], spliced
/// as a generator — the shape a Crumbs device actually takes on a strip,
/// and a different bypass branch (`run_generator`'s) from the effect one.
pub(in crate::scheduler) fn track_carrying_a_generator_that_must_drain(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
    offset: f32,
) -> ChainBoundPlugin {
    let calls = Arc::new(AtomicUsize::new(0));
    let midi_events = Arc::new(AtomicUsize::new(0));

    track_with_constant_clip(harness, track_id, track_id + 100, 1.0, 4);
    insert_track_generator(
        harness,
        track_id,
        effect_id,
        Box::new(DetachedDrainPlugin {
            inner: CountingOffsetPlugin {
                offset,
                calls: Arc::clone(&calls),
                midi_events: Arc::clone(&midi_events),
            },
        }),
        0,
    );

    ChainBoundPlugin { calls, midi_events }
}

/// The same fixture as [`track_carrying_a_hosted_plugin`], spliced as a
/// generator instead of an effect: `AddHostedPlugin`, then the chain
/// splice `insert_track_generator` ships, hold included.
pub(in crate::scheduler) fn track_carrying_a_hosted_generator(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
    offset: f32,
) -> ChainBoundPlugin {
    let calls = Arc::new(AtomicUsize::new(0));
    let midi_events = Arc::new(AtomicUsize::new(0));

    track_with_constant_clip(harness, track_id, track_id + 100, 1.0, 4);
    insert_track_generator(
        harness,
        track_id,
        effect_id,
        Box::new(CountingOffsetPlugin {
            offset,
            calls: Arc::clone(&calls),
            midi_events: Arc::clone(&midi_events),
        }),
        0,
    );

    ChainBoundPlugin { calls, midi_events }
}
