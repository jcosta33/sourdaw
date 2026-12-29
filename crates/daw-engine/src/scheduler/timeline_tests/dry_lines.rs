//! Rendered-block tests for this timeline subject.

// @generated-imports-begin
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use crate::audio_thread::MAX_CALLBACK_FRAMES;
use crate::midi::note_store::MidiNoteStore;
use crate::pdc::MAX_COMPENSATION_FRAMES;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::tests::support::*;
use crate::timeline::RouteTarget;
use crate::timeline::SendTap;
use crate::timeline::TimelineBus;
use crate::timeline::TimelineTrack;
// @generated-imports-end

/// A device goes on declaring while it waits detached, and a host's
/// latency watcher goes on addressing it: the strip lets a plugin go, and
/// the plugin then reports a deeper figure. Nothing feeds the line over
/// that span, so the slots between the old hold and the new one still
/// carry the strip's audio, and the first bypassed pass after some chain
/// takes the device again replays exactly that difference.
///
/// The line is run right round to its last slots first, because a ring
/// that has never been written that far holds its own zeroes there and
/// would answer this either way.
#[test]
fn a_line_deepened_while_detached_owes_silence_for_its_whole_new_hold() {
    const DETACHED_AT: usize = 7;
    const DEEPENED_TO: usize = 11;
    const FILL_BLOCKS: usize = MAX_COMPENSATION_FRAMES / MAX_CALLBACK_FRAMES;

    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, MAX_COMPENSATION_FRAMES + 128);

    let declared = Arc::new(AtomicUsize::new(DETACHED_AT));
    harness.send(GraphCommand::AddHostedPlugin(
        900,
        Box::new(LatentPlugin::new(declared, LATENT_PLUGIN_CAPACITY)),
        MidiNoteStore::new(),
    ));
    harness.send(insert_track_device(1, effect(900), 0));
    harness.send(set_latency(900, DETACHED_AT));

    // Feed the whole ring, so the region a deeper hold reads back holds
    // the strip's material rather than the ring's own initial silence.
    for _ in 0..FILL_BLOCKS {
        harness.render(MAX_CALLBACK_FRAMES);
    }

    harness.send(GraphCommand::RemoveTrackDevice {
        track_id: 1,
        effect_id: 900,
    });
    harness.render(16);

    // The watcher still addresses the registered instance, and the figure
    // it publishes is deeper than the one the detachment cleared.
    harness.send(set_latency(900, DEEPENED_TO));
    harness.send(insert_track_device(1, effect(900), 0));
    harness.send(GraphCommand::SetBypass(900, true));

    let (left, right) = harness.render(16);
    let mut expected = vec![1.0; 16];
    expected[..DEEPENED_TO].fill(0.0);
    assert_eq!(
        left, expected,
        "the deepened line owes silence for the hold it is now aimed at, not \
         only for the one it was detached with"
    );
    assert_eq!(right, left);
}

/// The same exposure, reached with the device already back on a strip: the
/// host's latency watcher reports the deeper figure a block after the
/// re-placement rather than a block before it, so the line is placed when
/// the figure lands but has been fed nothing since its detachment cleared
/// it. What it owes is decided by the history behind its write head, not
/// by where its device sits, so it owes the whole of the new hold here
/// exactly as it does while detached.
#[test]
fn a_line_deepened_right_after_re_placement_owes_silence_for_its_whole_new_hold() {
    const DETACHED_AT: usize = 7;
    const DEEPENED_TO: usize = 11;
    const FILL_BLOCKS: usize = MAX_COMPENSATION_FRAMES / MAX_CALLBACK_FRAMES;

    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, MAX_COMPENSATION_FRAMES + 128);

    let declared = Arc::new(AtomicUsize::new(DETACHED_AT));
    harness.send(GraphCommand::AddHostedPlugin(
        900,
        Box::new(LatentPlugin::new(declared, LATENT_PLUGIN_CAPACITY)),
        MidiNoteStore::new(),
    ));
    harness.send(insert_track_device(1, effect(900), 0));
    harness.send(set_latency(900, DETACHED_AT));

    // Feed the whole ring, so the region a deeper hold reads back holds
    // the strip's material rather than the ring's own initial silence.
    for _ in 0..FILL_BLOCKS {
        harness.render(MAX_CALLBACK_FRAMES);
    }

    harness.send(GraphCommand::RemoveTrackDevice {
        track_id: 1,
        effect_id: 900,
    });
    harness.render(16);

    // Placed first, deepened second: nothing has fed the line in between.
    harness.send(insert_track_device(1, effect(900), 0));
    harness.send(set_latency(900, DEEPENED_TO));
    harness.send(GraphCommand::SetBypass(900, true));

    let (left, right) = harness.render(16);
    let mut expected = vec![1.0; 16];
    expected[..DEEPENED_TO].fill(0.0);
    assert_eq!(
        left, expected,
        "a line deepened before its new chain has fed it that far owes silence \
         for the whole hold, not only for the one it was detached with"
    );
    assert_eq!(right, left);
}

/// A bus is torn down under its inserts exactly as a track is, and the
/// devices it held stop processing rather than falling back onto the
/// master mix. Their lines owe the same silence.
#[test]
fn a_device_detached_by_a_removed_bus_restarts_its_dry_line_from_silence() {
    const LATENCY: usize = 7;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 256);
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    harness.send(GraphCommand::SetTrackOutput(1, RouteTarget::Bus(50)));

    let declared = Arc::new(AtomicUsize::new(LATENCY));
    harness.send(GraphCommand::AddPlugin(
        900,
        Box::new(LatentPlugin::new(declared, LATENT_PLUGIN_CAPACITY)),
        None,
    ));
    harness.send(insert_bus_device(50, effect(900), 0));
    harness.send(set_latency(900, LATENCY));

    // Runs, so the line fills with what the bus is carrying.
    harness.render(16);

    harness.send(GraphCommand::SetBypass(900, true));
    harness.send(GraphCommand::RemoveBus(50));
    harness.render(16);

    // A new bus under the same id, taking the same device back while it
    // is still bypassed.
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    harness.send(insert_bus_device(50, effect(900), 0));

    let (left, right) = harness.render(16);
    let mut expected = vec![1.0; 16];
    expected[..LATENCY].fill(0.0);
    assert_eq!(
        left, expected,
        "the re-placed device's line owes silence for its own hold rather than \
         replaying the audio it held when its bus was removed"
    );
    assert_eq!(right, left);
}

/// A latency change re-aims the line a bypassed device is running instead
/// of swapping a fresh one in. The ring has been written on every block
/// the chain visited the device, so the deeper hold reads further back
/// into audio that is already current — one bounded repeat of the
/// difference — where a fresh ring would hand back the whole new hold as
/// silence.
#[test]
fn a_latency_change_re_aims_the_dry_line_a_bypassed_device_is_running() {
    const FIRST: usize = 7;
    const SECOND: usize = 11;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_ramp_clip(&mut harness, 1, 101, 256);
    let declared = insert_latent_device(&mut harness, 1, 900, FIRST);

    assert_eq!(
        harness.render(16).0,
        delayed_ramp(0, 16, FIRST),
        "the running device answers a block late, and its line is fed what it was handed"
    );

    harness.send(GraphCommand::SetBypass(900, true));
    assert_eq!(
        harness.render(16).0,
        delayed_ramp(16, 16, FIRST),
        "the bypassed pass reads the material the running device was being fed"
    );

    declared.store(SECOND, Ordering::Relaxed);
    harness.send(set_latency(900, SECOND));
    let (deeper, _) = harness.render(16);
    assert_eq!(
        deeper,
        delayed_ramp(32, 16, SECOND),
        "the deeper hold reads four frames further back into the ring the device is \
         already running, never into a fresh one holding nothing"
    );
    assert!(
        !deeper.contains(&0.0),
        "no frame of silence appears at the change"
    );
}

/// The running pass feeds the dry line exactly once per block
/// (`run_device`'s own `feed_dry_delay` call). A second feed from
/// anywhere else would advance the ring's write head twice as fast as
/// real time, so a later bypassed read — reaching back far enough to
/// span a block boundary — would land somewhere other than the content
/// that block actually carried.
#[test]
fn an_effects_dry_line_is_fed_exactly_once_per_running_block() {
    // Past one 32-frame block, so the bypassed read below reaches back
    // across the boundary between the two running blocks rather than
    // landing entirely inside the last one.
    const LATENCY: usize = 40;
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_ramp_clip(&mut harness, 1, 101, 256);
    insert_latent_device(&mut harness, 1, 900, LATENCY);

    // Two full blocks of running, each carrying ramp content distinct
    // from the other, so a doubled feed's repeated writes cannot pass
    // for the genuine signal.
    harness.render(32);
    harness.render(32);

    harness.send(GraphCommand::SetBypass(900, true));
    let (left, _) = harness.render(32);
    assert_eq!(
        left,
        delayed_ramp(64, 32, LATENCY),
        "the bypassed pass reads exactly the dry signal each running block fed, not \
         audio a doubled feed raced the write head ahead of"
    );
}

/// A group's source line holds nothing while the track feeding it is gone,
/// and is written all the same. Skipped, it would freeze with the group's
/// own clip as it stood at the removal and burst that back the moment
/// something is routed in again.
#[test]
fn a_source_line_at_zero_hold_is_written_so_a_later_hold_never_replays_it() {
    const FIRST: usize = 8;
    const SECOND: usize = 4;
    const THIRD: usize = 8;
    let mut harness = Harness::new(64);
    harness.playing();
    // The group carries the ramp; what is routed into it carries latency
    // and nothing else, so the master reads the group's own clip alone and
    // every assertion is about its source line.
    track_with_ramp_clip(&mut harness, 3, 103, 256);
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::SetTrackOutput(1, RouteTarget::Track(3)));
    insert_latent_device(&mut harness, 1, 900, FIRST);

    let (held, _) = harness.render(16);
    assert_eq!(
        held,
        delayed_ramp(0, 16, FIRST),
        "the group's own clip waits for the latent track routed into it"
    );

    harness.send(GraphCommand::RemoveTrack(1));
    let (unheld, _) = harness.render(32);
    assert_eq!(
        unheld,
        delayed_ramp(16, 32, 0),
        "with nothing feeding the group its clip plays where it stands"
    );

    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::SetTrackOutput(1, RouteTarget::Track(3)));
    let declared = insert_latent_device(&mut harness, 1, 901, SECOND);
    let (re_aimed, _) = harness.render(16);
    assert_eq!(
        re_aimed,
        delayed_ramp(48, 16, SECOND),
        "the re-aimed source line reads on from the passage it was just written with"
    );

    declared.store(THIRD, Ordering::Relaxed);
    harness.send(set_latency(901, THIRD));
    let (deeper, _) = harness.render(16);
    assert_eq!(
        deeper,
        delayed_ramp(64, 16, THIRD),
        "deepening the hold reads further back into current audio, never into the \
         era the line spent at zero"
    );
}

/// A bus's output line holds nothing while the latent strip beside it is
/// gone. Skipped, the next hold the graph aims it at bursts the passage it
/// froze in into the master.
#[test]
fn a_bus_output_line_at_zero_hold_is_written_so_a_later_hold_never_replays_it() {
    const FIRST: usize = 8;
    const SECOND: usize = 4;
    const THIRD: usize = 8;
    let mut harness = Harness::new(64);
    harness.playing();
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    track_with_ramp_clip(&mut harness, 1, 101, 256);
    harness.send(GraphCommand::SetTrackOutput(1, RouteTarget::Bus(50)));
    // The sibling at the master carries latency and nothing else, so the
    // bus's own output line is the only thing holding the ramp back.
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(3)));
    insert_latent_device(&mut harness, 3, 900, FIRST);

    let (held, _) = harness.render(16);
    assert_eq!(
        held,
        delayed_ramp(0, 16, FIRST),
        "the bus waits for the latent track it sums beside"
    );

    harness.send(GraphCommand::RemoveTrack(3));
    let (unheld, _) = harness.render(32);
    assert_eq!(
        unheld,
        delayed_ramp(16, 32, 0),
        "with nothing left to wait for the bus plays where it stands"
    );

    harness.send(GraphCommand::AddTrack(TimelineTrack::new(3)));
    let declared = insert_latent_device(&mut harness, 3, 901, SECOND);
    let (re_aimed, _) = harness.render(16);
    assert_eq!(
        re_aimed,
        delayed_ramp(48, 16, SECOND),
        "the re-aimed bus line reads on from the passage it was just written with"
    );

    declared.store(THIRD, Ordering::Relaxed);
    harness.send(set_latency(901, THIRD));
    let (deeper, _) = harness.render(16);
    assert_eq!(
        deeper,
        delayed_ramp(64, 16, THIRD),
        "deepening the hold reads further back into current audio, never into the \
         era the line spent at zero"
    );
}

/// A send's line holds nothing while the latent strip feeding the same bus
/// is gone. Skipped, it freezes with the tap as it stood at the removal,
/// and the next hold bursts that era into the bus.
#[test]
fn a_send_line_at_zero_hold_is_written_so_a_later_hold_never_replays_it() {
    const FIRST: usize = 8;
    const SECOND: usize = 4;
    const THIRD: usize = 8;
    let mut harness = Harness::new(64);
    harness.playing();
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    track_with_ramp_clip(&mut harness, 1, 101, 2 * MUTE_SETTLE_FRAMES);
    harness.send(GraphCommand::AddSend {
        track_id: 1,
        bus_id: 50,
        tap: SendTap::PreFader,
        level: 1.0,
        delay: uncompensated(),
    });
    // Muted, so the master reads the bus alone and every assertion is
    // about the send's own line rather than the strip's output. The gate
    // declicks, so one callback settles it before any window the send
    // line is read on; every window below is shifted past it, and the
    // ramp clip is long enough to still be sounding through all of them.
    harness.send(GraphCommand::SetTrackMute(1, true));
    harness.render(MUTE_SETTLE_FRAMES);

    harness.send(GraphCommand::AddTrack(TimelineTrack::new(2)));
    insert_latent_device(&mut harness, 2, 900, FIRST);
    harness.send(GraphCommand::AddSend {
        track_id: 2,
        bus_id: 50,
        tap: SendTap::PreFader,
        level: 1.0,
        delay: uncompensated(),
    });
    harness.send(GraphCommand::SetTrackMute(2, true));

    let (held, _) = harness.render(16);
    assert_eq!(
        held,
        delayed_ramp(MUTE_SETTLE_FRAMES, 16, FIRST),
        "the send off the dry track waits for the send off the latent one"
    );

    harness.send(GraphCommand::RemoveTrack(2));
    let (unheld, _) = harness.render(32);
    assert_eq!(
        unheld,
        delayed_ramp(MUTE_SETTLE_FRAMES + 16, 32, 0),
        "with nothing left to wait for the send lands where it is taken"
    );

    harness.send(GraphCommand::AddTrack(TimelineTrack::new(2)));
    let declared = insert_latent_device(&mut harness, 2, 901, SECOND);
    harness.send(GraphCommand::AddSend {
        track_id: 2,
        bus_id: 50,
        tap: SendTap::PreFader,
        level: 1.0,
        delay: uncompensated(),
    });
    harness.send(GraphCommand::SetTrackMute(2, true));
    let (re_aimed, _) = harness.render(16);
    assert_eq!(
        re_aimed,
        delayed_ramp(MUTE_SETTLE_FRAMES + 48, 16, SECOND),
        "the re-aimed send line reads on from the passage it was just written with"
    );

    declared.store(THIRD, Ordering::Relaxed);
    harness.send(set_latency(901, THIRD));
    let (deeper, _) = harness.render(16);
    assert_eq!(
        deeper,
        delayed_ramp(MUTE_SETTLE_FRAMES + 64, 16, THIRD),
        "deepening the hold reads further back into current audio, never into the \
         era the line spent at zero"
    );
}
