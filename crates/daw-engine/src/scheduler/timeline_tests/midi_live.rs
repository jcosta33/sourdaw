//! Rendered-block tests for this timeline subject.

// @generated-imports-begin
use crate::plugin_slot::TransportState;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::effects::effect::EffectPlacement;
use crate::scheduler::tests::support::*;
use crate::timeline::TimelineTrack;
use crate::transport_map::LoopRegion;
// @generated-imports-end

/// Stopping the transport releases a note played live, exactly as it
/// releases a stored one. A key struck on a keyboard carries no scheduled
/// note-off behind it, so nothing else would ever lift it: the instrument
/// would hold that key for the rest of the session.
#[test]
fn a_live_note_on_is_released_when_the_transport_stops() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();

    harness.send(GraphCommand::SendMidiNote(7, live_note_on(60)));
    harness.render(BLOCK);

    assert_eq!(
        received_addressed_notes(&received),
        vec![(0, 60, LIVE_CHANNEL, true)],
        "the live note sounds at the head of the next block and nothing releases it yet"
    );

    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        received_addressed_notes(&received),
        vec![
            (0, 60, LIVE_CHANNEL, true),
            (BLOCK as u64, 60, LIVE_CHANNEL, false),
        ],
        "the stop releases the live note on the channel it sounded on, at the head of what \
         renders next"
    );
}

/// A live note the player already released leaves the stop nothing to do.
/// The note-off lifted the key where the player lifted it, and a second one
/// is a message the instrument never asked for.
#[test]
fn a_live_note_off_leaves_nothing_for_the_stop_to_release() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();

    harness.send(GraphCommand::SendMidiNote(7, live_note_on(60)));
    harness.send(GraphCommand::SendMidiNote(7, live_note_off(60)));
    harness.render(BLOCK);

    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        received_addressed_notes(&received),
        vec![(0, 60, LIVE_CHANNEL, true), (0, 60, LIVE_CHANNEL, false),],
        "the player's own release is the only note-off the instrument receives"
    );
}

/// A locate while playing releases a live note on the same terms a stop
/// does. The playhead leaves the frames the player was sounding over, and
/// nothing behind it will ever lift the key.
#[test]
fn a_locate_while_playing_releases_a_live_note() {
    const BLOCK: usize = 64;
    const LOCATE_TO: u64 = 4_096;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();

    harness.send(GraphCommand::SendMidiNote(7, live_note_on(60)));
    harness.render(BLOCK);

    harness.send(GraphCommand::SeekFrames(LOCATE_TO));
    harness.render(BLOCK);

    assert_eq!(
        received_addressed_notes(&received),
        vec![
            (0, 60, LIVE_CHANNEL, true),
            (BLOCK as u64, 60, LIVE_CHANNEL, false),
        ],
        "the locate releases the live note at the head of what plays from the new position"
    );
}

/// A loop wrap leaves a key the player is holding down. The seam strands a
/// scheduled note-off, which is the whole reason a stored note is released
/// there; a live note never had one, and the player's hands are exactly
/// where they were. No established DAW interrupts live input at a loop
/// boundary, and the Web Audio carrier does not either.
#[test]
fn a_live_note_held_across_a_loop_wrap_is_not_released() {
    const LOOP_END: u64 = 512;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: LOOP_END,
    }));
    harness.playing();
    harness.send(GraphCommand::SendMidiNote(7, live_note_on(60)));

    // One callback holding both passes, so the seam falls inside it and a
    // release taken there would be recorded against this same stream.
    harness.render(2 * LOOP_END as usize);

    assert_eq!(
        received_addressed_notes(&received),
        vec![(0, 60, LIVE_CHANNEL, true)],
        "the wrap leaves the key down, because the player is still holding it"
    );
}

/// A device nothing hands a block to keeps the release it owes until it
/// runs again. Bypassed, its queued MIDI is discarded unread, so a release
/// drained into that buffer is spent on nobody — and a live note has no
/// written note-off anywhere, so that would be the only release the key
/// ever got. Un-bypassing is where the device starts reading again, and
/// where the note-off is finally handed over.
#[test]
fn a_bypassed_device_keeps_the_live_note_release_it_owes_until_it_runs_again() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();

    harness.send(GraphCommand::SendMidiNote(7, live_note_on(60)));
    harness.render(BLOCK);

    // The key goes down while the device runs and is let go while nothing
    // hands it a block, which is the sequence that strands the release.
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(GraphCommand::SendMidiNote(7, live_note_off(60)));
    harness.render(BLOCK);

    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        received_addressed_notes(&received),
        vec![(0, 60, LIVE_CHANNEL, true)],
        "nothing reaches a device no chain hands a block to, the stop's release included"
    );

    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);

    assert_eq!(
        received_addressed_notes(&received),
        vec![
            (0, 60, LIVE_CHANNEL, true),
            (BLOCK as u64, 60, LIVE_CHANNEL, false),
        ],
        "the release owed since the player let go lands at the head of the first block the \
         device is handed again, exactly once"
    );
}

/// A device placed back on a chain releases the live keys it was holding
/// when it left one. While it ran nowhere its queued MIDI was discarded
/// unread, so the release could not be spent there; the splice that puts
/// it back on a strip is where it starts reading again.
#[test]
fn a_device_placed_back_on_a_chain_releases_the_live_notes_it_held() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();

    harness.send(GraphCommand::SendMidiNote(7, live_note_on(60)));
    harness.render(BLOCK);

    harness.send(GraphCommand::RemoveTrack(1));
    assert_eq!(
        harness.scheduler.effects[0].placement,
        EffectPlacement::Detached
    );
    harness.render(BLOCK);

    assert_eq!(
        received_addressed_notes(&received),
        vec![(0, 60, LIVE_CHANNEL, true)],
        "a device no chain runs is handed nothing, so the key stays down and owed"
    );

    harness.send(GraphCommand::AddTrack(TimelineTrack::new(2)));
    harness.send(insert_track_device(2, generator(7), 0));
    harness.render(BLOCK);

    assert_eq!(
        received_addressed_notes(&received),
        vec![
            (0, 60, LIVE_CHANNEL, true),
            (BLOCK as u64, 60, LIVE_CHANNEL, false),
        ],
        "the splice hands over the release the key has been owed since the strip went"
    );
}

/// A note struck while bypassed is dropped at the door: `enqueue_midi`
/// gates on [`ActiveEffect::receives_no_block`] before it pushes, so
/// nothing is queued and nothing is held in `live_sounding`. Banking the
/// event first and gating only the tracking would leave a queued note-on
/// with no bit behind it, so the render the un-bypass exposes it to would
/// still hand the instrument a key nothing was ever holding down, and no
/// release would ever be owed to lift it.
#[test]
fn a_live_note_struck_while_bypassed_is_dropped_at_the_door() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();

    // All three land in the same drain, ahead of any render: the window
    // a push-before-gate order would have let the queued note-on cross.
    harness.send(GraphCommand::SetBypass(7, true));
    harness.send(GraphCommand::SendMidiNote(7, live_note_on(60)));
    harness.send(GraphCommand::SetBypass(7, false));
    harness.render(BLOCK);

    assert_eq!(
        received_addressed_notes(&received),
        Vec::new(),
        "the note-on struck behind the bypass is dropped at the door, not delivered once the \
         device un-bypasses"
    );

    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert_eq!(
        received_addressed_notes(&received),
        Vec::new(),
        "nothing was ever tracked for the dropped note-on, so the stop owes no phantom release"
    );
}

/// The same discard law holds for the detached path. This differs from
/// [`a_device_placed_back_on_a_chain_releases_the_live_notes_it_held`],
/// where the note-on is struck while the device still runs a chain and
/// only then detaches: here the strike happens after the device is
/// already detached, and nothing renders in between to drain the queue
/// before the splice re-places it — the exact window a push-before-gate
/// order would have let a banked note-on cross into the instrument.
#[test]
fn a_live_note_struck_while_detached_is_dropped_at_the_door() {
    const BLOCK: usize = 64;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();

    harness.send(GraphCommand::RemoveTrack(1));
    assert_eq!(
        harness.scheduler.effects[0].placement,
        EffectPlacement::Detached
    );
    harness.send(GraphCommand::SendMidiNote(7, live_note_on(60)));
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(2)));
    harness.send(insert_track_device(2, generator(7), 0));
    harness.render(BLOCK);

    assert_eq!(
        received_addressed_notes(&received),
        Vec::new(),
        "the note-on struck while detached is dropped at the door, not delivered once the \
         splice re-places the device"
    );
}
