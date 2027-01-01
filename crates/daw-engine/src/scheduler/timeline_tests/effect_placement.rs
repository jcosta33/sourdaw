//! Rendered-block tests for this timeline subject.

// @generated-imports-begin
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use crate::midi::note_store::MidiNoteStore;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::effects::effect::EffectPlacement;
use crate::scheduler::tests::support::*;
use crate::timeline::TimelineTrack;
// @generated-imports-end

#[test]
fn an_effect_one_track_holds_is_refused_by_a_second_track_rather_than_run_on_both() {
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 4);
    track_with_constant_clip(&mut harness, 2, 8, 1.0, 4);
    harness.send(GraphCommand::AddPlugin(
        7,
        Box::new(ScalingPlugin { factor: 0.5 }),
        None,
    ));
    harness.send(insert_track_device(1, effect(7), 0));
    harness.send(insert_track_device(2, effect(7), 0));

    // One instance spliced into two chains would run its state over two
    // unrelated streams interleaved, and its single-valued placement could
    // name only one of the two tracks holding it.
    assert_eq!(harness.diagnostics().id_collisions, 1);
    assert_eq!(
        harness
            .scheduler
            .timeline()
            .track(2)
            .map(|track| chain_ids(track.device_chain())),
        Some(Vec::new())
    );
    assert_eq!(
        harness.scheduler.effects[0].placement,
        EffectPlacement::Track(1)
    );

    // Track 1 halved, track 2 untouched. The device running on both would
    // have halved the second track too, giving 1.0.
    let (left, _) = harness.render(4);
    assert_eq!(left, vec![1.5; 4]);
}

/// The graph transport pushes its batch one command at a time on the
/// SPSC ring, so a callback can drain between an effect's registration
/// and the splice that places it — and a removal drains apart from
/// anything after it. Neither split may put a strip-owned effect on the
/// master chain, even for one block.
#[test]
fn a_graph_owned_effect_never_transits_the_master_chain_at_any_drain_split() {
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 9, 0.5, 64);

    // Split one: the registration drains alone. Registered onto the
    // master chain, the knead engine would run over the whole mix here
    // (its latency alone replaces the 0.5 constant); detached, it runs
    // nowhere.
    harness.send(GraphCommand::AddDetachedEffect(7, knead_instance(), None));
    assert_eq!(
        harness.scheduler.effects[0].placement,
        EffectPlacement::Detached
    );
    let (registered_only, _) = harness.render(4);
    assert_eq!(
        registered_only,
        vec![0.5; 4],
        "an effect whose splice has not landed must not touch the master output"
    );

    harness.send(insert_track_device(1, effect(7), 0));
    assert_eq!(
        harness.scheduler.effects[0].placement,
        EffectPlacement::Track(1)
    );
    harness.render(4);

    // Split two: the removal drains alone. The remove-then-retire pair
    // this variant replaces released the effect to the master chain in
    // exactly this window.
    harness.send(GraphCommand::RemoveTrackDeviceRetired {
        track_id: 1,
        effect_id: 7,
    });
    assert!(
        harness.scheduler.effects.is_empty(),
        "a retired graph device must leave the effect table in the same drain step"
    );
    let (after_remove, _) = harness.render(4);
    assert_eq!(after_remove, vec![0.5; 4]);

    // The final drop crossed the retirement channel rather than running
    // on this (stand-in audio) thread.
    let retired = harness
        .retired_rx
        .pop()
        .expect("the removed effect must be handed off for reclamation");
    assert!(retired.effect.is_some());
}

/// A note-sink built-in released from a track chain must run nowhere,
/// never land back on the master chain: `add_builtin_effect` homes it
/// detached (`ActiveEffect::detached`), so `release_effect` returns it to
/// that home instead of to `EffectPlacement::MasterChain` — the same
/// defect `AddEffect` already refuses when a sink registers directly, now
/// closed at the release path too. An effect body released the same way
/// still returns to the master chain, so the second half proves the
/// branch is the note-sink and not every release.
#[test]
fn a_released_note_sink_built_in_runs_nowhere_rather_than_on_the_master_chain() {
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_fermenter(&mut harness, 1, 7);

    harness.send(GraphCommand::RemoveTrackDevice {
        track_id: 1,
        effect_id: 7,
    });

    let slot = harness
        .scheduler
        .effect_index
        .lookup(7)
        .expect("a released effect stays registered");
    assert_eq!(
        harness.scheduler.effects[slot].placement,
        EffectPlacement::Detached,
        "a released note-sink built-in must run nowhere, not on the master chain"
    );
    assert!(
        !harness.scheduler.master_work.links[slot].member,
        "the master insert chain must not walk a released instrument body"
    );

    // An ordinary effect body, released the same way, still returns home
    // to the master chain.
    harness.send(GraphCommand::AddDetachedEffect(8, knead_instance(), None));
    harness.send(insert_track_device(1, effect(8), 0));
    harness.send(GraphCommand::RemoveTrackDevice {
        track_id: 1,
        effect_id: 8,
    });
    let effect_slot = harness
        .scheduler
        .effect_index
        .lookup(8)
        .expect("a released effect stays registered");
    assert_eq!(
        harness.scheduler.effects[effect_slot].placement,
        EffectPlacement::MasterChain,
        "an effect body's release must be unaffected by the note-sink branch"
    );
}

#[test]
fn a_detached_effect_discards_midi_queued_while_it_is_detached() {
    let received = Arc::new(AtomicUsize::new(0));
    let mut harness = Harness::new(32);
    harness.playing();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddPlugin(
        7,
        Box::new(MidiCountingPlugin {
            received: Arc::clone(&received),
        }),
        None,
    ));
    harness.send(insert_track_device(1, effect(7), 0));
    harness.send(GraphCommand::RemoveTrack(1));
    assert_eq!(
        harness.scheduler.effects[0].placement,
        EffectPlacement::Detached
    );

    harness.send(GraphCommand::SendMidiNote(7, note_on(60)));
    harness.render(4);
    assert_eq!(received.load(Ordering::Relaxed), 0);
    assert!(
        harness.scheduler.effects[0].pending_midi.is_empty(),
        "an effect no chain runs must not bank the MIDI addressed to it"
    );

    // Placing it back on a chain must not fire the note queued while it
    // ran nowhere: a banked note-on has no note-off behind it.
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(2)));
    harness.send(insert_track_device(2, effect(7), 0));
    harness.render(4);
    assert_eq!(received.load(Ordering::Relaxed), 0);

    // A note sent once it is placed still reaches it, so the silence above
    // is the drain and not a device that never receives anything.
    harness.send(GraphCommand::SendMidiNote(7, note_on(60)));
    harness.render(4);
    assert_eq!(received.load(Ordering::Relaxed), 1);
}

/// A body whose own process call is the only drain of its command surface
/// is handed a block every callback while it runs nowhere, and what it
/// renders is thrown away.
///
/// Detached, the master loop skips it and no strip chain reaches it, so
/// without this pass nothing calls it at all — and everything its control
/// side pushed banks in its ring until the ring is full, with the first
/// splice replaying the whole stale backlog.
#[test]
fn a_detached_body_that_must_drain_runs_every_callback_over_scratch_the_mix_never_sees() {
    let mut harness = Harness::new(32);
    harness.playing();
    let plugin = detached_body_that_must_drain(&mut harness, 7, 1.0);
    assert_eq!(
        harness.scheduler.effects[0].placement,
        EffectPlacement::Detached,
        "the sampler's registration homes the slot detached"
    );

    // The offset the body adds to every buffer it is handed is the probe:
    // the pair the callback renders into must come back untouched.
    let (left, right) = harness.render(4);
    assert_eq!(plugin.calls.load(Ordering::Relaxed), 1);
    assert_eq!(left, vec![0.0; 4], "a detached body's block is discarded");
    assert_eq!(right, vec![0.0; 4], "a detached body's block is discarded");

    let (left, right) = harness.render(4);
    assert_eq!(
        plugin.calls.load(Ordering::Relaxed),
        2,
        "the block is owed once per callback, not once per placement"
    );
    assert_eq!(left, vec![0.0; 4]);
    assert_eq!(right, vec![0.0; 4]);
}

/// And only for a body that asks. Every other detached device — a hosted
/// plugin a strip released, a note sink at its home — is reached by its
/// host some other way and stays off the callback's clock.
#[test]
fn a_detached_body_that_needs_no_drain_is_handed_no_block_at_all() {
    let calls = Arc::new(AtomicUsize::new(0));
    let midi_events = Arc::new(AtomicUsize::new(0));
    let mut harness = Harness::new(32);
    harness.playing();
    harness.send(GraphCommand::AddHostedPlugin(
        7,
        Box::new(CountingOffsetPlugin {
            offset: 1.0,
            calls: Arc::clone(&calls),
            midi_events: Arc::clone(&midi_events),
        }),
        MidiNoteStore::new(),
    ));
    assert_eq!(
        harness.scheduler.effects[0].placement,
        EffectPlacement::Detached
    );

    let (left, right) = harness.render(4);
    harness.render(4);

    assert_eq!(
        calls.load(Ordering::Relaxed),
        0,
        "a body the host reaches without a block must not be run detached"
    );
    assert_eq!(left, vec![0.0; 4]);
    assert_eq!(right, vec![0.0; 4]);
}

/// The block reaches it, so its MIDI does too: `receives_no_block` answers
/// `false` for such a body, and the events queued for it are read on the
/// discarded block rather than discarded at the door.
///
/// And because it read them, the keys it holds are the keys it is really
/// holding — so the splice that finally carries it must not pay a release
/// for them. A body that banked its triggers unread is owed exactly that
/// payment ([`AudioScheduler::owe_releases_on_resume`]); one that read
/// them is owed none, and paying it would cut the note under a player's
/// finger the moment the device landed on a strip.
#[test]
fn a_detached_body_that_must_drain_reads_its_midi_and_keeps_its_keys_across_a_splice() {
    let mut harness = Harness::new(32);
    harness.playing();
    let plugin = detached_body_that_must_drain(&mut harness, 7, 1.0);

    harness.send(GraphCommand::SendMidiNote(7, note_on(60)));
    harness.render(4);

    assert_eq!(
        plugin.midi_events.load(Ordering::Relaxed),
        1,
        "a body the callback runs must be handed the note addressed to it"
    );
    assert!(
        harness.scheduler.effects[0].pending_midi.is_empty(),
        "the body's own pass is what drains its queue"
    );

    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(insert_track_device(1, effect(7), 0));
    harness.render(4);

    assert_eq!(
        plugin.midi_events.load(Ordering::Relaxed),
        1,
        "the splice must not pay a release for a key the body is still holding"
    );
}

/// The drain is owed on the other half of "no chain runs it" too, and it is
/// the commoner half: a musician bypassing a spliced sampler mid-roll takes
/// it out of its chain's pass exactly as a detachment takes it out of every
/// chain's. Left unrun, the taps, loads and parameters its panel pushes
/// under the bypass bank in its ring — a full ring refusing every later
/// gesture, and one block replaying the whole backlog when the bypass comes
/// off.
///
/// What the strip and the mix hear is the bypass contract, unchanged: the
/// clip's signal through the device's own latency, and none of the device.
#[test]
fn a_spliced_body_that_must_drain_is_run_over_discarded_scratch_while_it_is_bypassed() {
    let mut harness = Harness::new(32);
    harness.playing();
    let plugin = track_carrying_a_body_that_must_drain(&mut harness, 1, 7, 0.5);
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(GraphCommand::SendMidiNote(7, note_on(60)));

    let (left, right) = harness.render(4);
    assert_eq!(
        plugin.calls.load(Ordering::Relaxed),
        1,
        "a bypassed body that must drain is handed exactly one block per callback"
    );
    assert_eq!(
        left,
        vec![1.0; 4],
        "the strip passes its clip through the bypass; the discarded block reaches no mix"
    );
    assert_eq!(right, vec![1.0; 4]);
    assert_eq!(
        plugin.midi_events.load(Ordering::Relaxed),
        1,
        "the block reaches it, so the note queued under the bypass does too"
    );
    assert!(
        harness.scheduler.effects[0].pending_midi.is_empty(),
        "the discard pass drains the queue the chain's bypass branch leaves alone"
    );

    harness.send(GraphCommand::SeekFrames(0));
    let (left, right) = harness.render(4);
    assert_eq!(
        plugin.calls.load(Ordering::Relaxed),
        2,
        "the block is owed once per callback, not once per bypass edge"
    );
    assert_eq!(left, vec![1.0; 4]);
    assert_eq!(right, vec![1.0; 4]);
}
