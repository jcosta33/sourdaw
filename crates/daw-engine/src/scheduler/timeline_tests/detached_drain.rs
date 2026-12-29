//! Rendered-block tests for this timeline subject.

// @generated-imports-begin
use std::sync::atomic::Ordering;

use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::effects::effect::EffectPlacement;
use crate::scheduler::tests::support::*;
// @generated-imports-end

/// The same law on the instrument route, which is the one a sampler takes:
/// a Crumbs device joins its strip as a generator, so `run_generator`'s
/// bypass branch — not `run_device`'s — is what must leave this
/// population's queue for the discard pass to read.
///
/// The two branches are separate code with separate clears, so an effect
/// spec says nothing about the instrument one: a generator that cleared
/// unconditionally would drop the pads a musician played into a bypassed
/// sampler, and their note-ons would be spent without a sound.
#[test]
fn a_bypassed_generator_that_must_drain_still_reads_the_midi_queued_for_it() {
    let mut harness = Harness::new(32);
    harness.playing();
    let plugin = track_carrying_a_generator_that_must_drain(&mut harness, 1, 7, 0.5);
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(GraphCommand::SendMidiNote(7, note_on(60)));

    let (left, right) = harness.render(4);

    assert_eq!(
        plugin.calls.load(Ordering::Relaxed),
        1,
        "a bypassed instrument that must drain is handed exactly one block per callback"
    );
    assert_eq!(
        plugin.midi_events.load(Ordering::Relaxed),
        1,
        "the note queued under the bypass is read on that block, never dropped at the door"
    );
    assert!(
        harness.scheduler.effects[0].pending_midi.is_empty(),
        "and the queue is drained by the pass that read it"
    );
    assert_eq!(
        left,
        vec![1.0; 4],
        "a bypassed instrument contributes none of its own material; only the strip's clip sounds"
    );
    assert_eq!(right, vec![1.0; 4]);
}

/// And taking the bypass off hands it back to its chain, exactly once. The
/// membership the bypass edge maintains is what keeps the two passes
/// exclusive: stale, it would render the body twice on one block — two
/// draws from one command ring, two renders of one tap.
#[test]
fn un_bypassing_a_body_that_must_drain_moves_it_from_the_discard_pass_onto_its_chain() {
    let mut harness = Harness::new(32);
    harness.playing();
    let plugin = track_carrying_a_body_that_must_drain(&mut harness, 1, 7, 0.5);
    harness.send(GraphCommand::SetBypass(7, true));
    harness.render(4);
    assert_eq!(plugin.calls.load(Ordering::Relaxed), 1);

    harness.send(GraphCommand::SetBypass(7, false));
    harness.send(GraphCommand::SeekFrames(0));
    let (left, right) = harness.render(4);

    assert_eq!(
        plugin.calls.load(Ordering::Relaxed),
        2,
        "the chain runs it once; the discard pass must not run it again on the same block"
    );
    assert_eq!(
        left,
        vec![1.5; 4],
        "un-bypassed, what the body renders is what the strip hears"
    );
    assert_eq!(right, vec![1.5; 4]);
    assert!(
        harness.scheduler.discard_run_work.slots.is_empty(),
        "an un-bypassed device a chain runs is the chain's alone"
    );
}

/// A hosted plugin a strip holds is run by that strip's chain, and the
/// monitor shadow says nothing about it: the shadow decides only what the
/// device is handed, and a chain that skipped its device under it would
/// drop the plugin out of the strip's own signal.
#[test]
fn a_chain_bound_hosted_plugin_runs_inline_whether_or_not_the_monitor_is_shadowed() {
    let mut harness = Harness::new(32);
    harness.playing();
    harness.send(GraphCommand::SetMonitorShadow(true));
    let plugin = track_carrying_a_hosted_plugin(&mut harness, 1, 7, 0.5);

    let (shadowed, right) = harness.render(4);
    assert_eq!(
        shadowed,
        vec![1.5; 4],
        "a shadowed monitor must not take the plugin out of the strip's chain"
    );
    assert_eq!(right, shadowed);
    assert_eq!(plugin.calls.load(Ordering::Relaxed), 1);

    harness.send(GraphCommand::SetMonitorShadow(false));
    harness.send(GraphCommand::SeekFrames(0));
    let (audible, _) = harness.render(4);
    assert_eq!(
        audible,
        vec![1.5; 4],
        "the audible side renders the same chain, once"
    );
    assert_eq!(
        plugin.calls.load(Ordering::Relaxed),
        2,
        "exactly one process call per rendered block, on one path"
    );
}

/// A hosted plugin taken off a strip goes back to running nowhere, not onto
/// the master insert chain: its lifetime belongs to the load that created
/// it, and the master chain is the whole mix.
#[test]
fn a_hosted_plugin_taken_off_a_chain_runs_nowhere_rather_than_on_the_master_mix() {
    let mut harness = Harness::new(32);
    harness.playing();
    let plugin = track_carrying_a_hosted_plugin(&mut harness, 1, 7, 0.5);

    // The strip runs it while it is spliced, so the silence below is a
    // released instance rather than one that never processed at all.
    harness.send(GraphCommand::SeekFrames(0));
    let (spliced, _) = harness.render(4);
    assert_eq!(spliced, vec![1.5; 4]);
    let calls_on_the_chain = plugin.calls.load(Ordering::Relaxed);

    harness.send(GraphCommand::RemoveTrackDevice {
        track_id: 1,
        effect_id: 7,
    });
    let slot = harness
        .scheduler
        .effect_index
        .lookup(7)
        .expect("the removal must not unload the plugin");
    assert_eq!(
        harness.scheduler.effects[slot].placement,
        EffectPlacement::Detached
    );

    harness.send(GraphCommand::SeekFrames(0));
    let (released, right) = harness.render(4);
    assert_eq!(
        released,
        vec![1.0; 4],
        "a released hosted plugin must not process the master mix"
    );
    assert_eq!(right, released);
    assert_eq!(
        plugin.calls.load(Ordering::Relaxed),
        calls_on_the_chain,
        "no path may hand a released hosted plugin a block"
    );
}

/// Bypass is the professional convention on the inline path too: the
/// instance keeps its state, passes the strip's signal through untouched,
/// and discards MIDI queued while it was bypassed rather than banking a
/// burst of stale note-ons for the moment it is enabled.
#[test]
fn a_bypassed_hosted_effect_discards_midi_queued_while_bypassed() {
    let mut harness = Harness::new(32);
    harness.playing();
    let plugin = track_carrying_a_hosted_plugin(&mut harness, 1, 7, 0.5);
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(GraphCommand::SendMidiNote(7, note_on(60)));

    let (left, _) = harness.render(4);
    assert_eq!(
        left,
        vec![1.0; 4],
        "a bypassed device passes the strip's signal through untouched"
    );
    assert_eq!(plugin.calls.load(Ordering::Relaxed), 0);
    assert_eq!(plugin.midi_events.load(Ordering::Relaxed), 0);

    // Un-bypassed, the note queued while bypassed must not arrive late.
    harness.send(GraphCommand::SetBypass(7, false));
    harness.send(GraphCommand::SeekFrames(0));
    let (enabled, _) = harness.render(4);
    assert_eq!(enabled, vec![1.5; 4]);
    assert_eq!(
        plugin.midi_events.load(Ordering::Relaxed),
        0,
        "MIDI queued while bypassed is discarded, never banked"
    );

    // A note sent while it is enabled still reaches it, so the silence
    // above is the discard and not a device nothing addresses. The locate
    // that rewinds the clip goes first: it releases a live note, so a note
    // sent ahead of it would be counted twice — once pressed, once lifted.
    harness.send(GraphCommand::SeekFrames(0));
    harness.send(GraphCommand::SendMidiNote(7, note_on(60)));
    harness.render(4);
    assert_eq!(plugin.midi_events.load(Ordering::Relaxed), 1);
}

/// `run_generator`'s bypass branch clears `pending_midi` on the same
/// contract as `run_device`'s: a bypassed instrument's own material is
/// withheld, but the strip's pass-through keeps sounding, and MIDI queued
/// while it was bypassed is discarded rather than banked for the note-on
/// burst that arriving un-bypassed would otherwise deliver.
#[test]
fn a_bypassed_generator_discards_midi_queued_while_bypassed() {
    let mut harness = Harness::new(32);
    harness.playing();
    let plugin = track_carrying_a_hosted_generator(&mut harness, 1, 7, 0.5);
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(GraphCommand::SendMidiNote(7, note_on(60)));

    let (left, _) = harness.render(4);
    assert_eq!(
        left,
        vec![1.0; 4],
        "a bypassed generator contributes none of its own material; only the strip's clip sounds"
    );
    assert_eq!(plugin.calls.load(Ordering::Relaxed), 0);
    assert_eq!(plugin.midi_events.load(Ordering::Relaxed), 0);

    // Un-bypassed, the note queued while bypassed must not arrive late.
    harness.send(GraphCommand::SetBypass(7, false));
    harness.send(GraphCommand::SeekFrames(0));
    let (enabled, _) = harness.render(4);
    assert_eq!(enabled, vec![1.5; 4]);
    assert_eq!(
        plugin.midi_events.load(Ordering::Relaxed),
        0,
        "MIDI queued while bypassed is discarded, never banked"
    );

    // A note sent while it is enabled still reaches it, so the silence
    // above is the discard and not a device nothing addresses. The locate
    // that rewinds the clip goes first: it releases a live note, so a note
    // sent ahead of it would be counted twice — once pressed, once lifted.
    harness.send(GraphCommand::SeekFrames(0));
    harness.send(GraphCommand::SendMidiNote(7, note_on(60)));
    harness.render(4);
    assert_eq!(plugin.midi_events.load(Ordering::Relaxed), 1);
}
