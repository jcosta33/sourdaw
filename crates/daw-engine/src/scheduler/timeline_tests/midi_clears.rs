//! Rendered-block tests for this timeline subject.

// @generated-imports-begin
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::tests::support::*;
// @generated-imports-end

/// Clearing the note-off of a sounding note releases it at the head of
/// whatever renders next. The clear takes that frame out of the
/// arrangement, so nothing is ever going to render the note-off, and the
/// instrument would hold the key until something unrelated lifted it.
#[test]
fn clearing_the_note_off_of_a_sounding_note_releases_it_at_the_next_block_head() {
    const BLOCK: usize = 128;
    const REST: usize = 384;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule_phrase(7, &[(100, 60, true), (300, 60, false)]));

    harness.render(BLOCK);
    harness.send(GraphCommand::ClearMidiNotes {
        plugin_id: 7,
        from_frame: 200,
        to_frame: 400,
    });
    harness.render(REST);

    assert_eq!(
        received_notes(&received),
        vec![(100, 60, true), (BLOCK as u64, 60, false)],
        "the release lands at the head of the block after the clear, and the frame the \
         note-off was written for renders nothing"
    );
}

/// Deleting a sounding note releases it even when the same pitch is
/// scheduled again later in the arrangement.
///
/// The later pair leaves a note-off for that key ahead of the playhead,
/// but a note-on stands in front of it, so it is the release of the later
/// note and nothing is going to end the one sounding now. Reading the tail
/// for any note-off of the key would find that one and hold the deleted
/// note down until the later note-on pressed the key again.
#[test]
fn deleting_a_sounding_note_releases_it_even_when_the_pitch_repeats_later() {
    const BLOCK: usize = 128;
    /// Half the run to the later pair: one callback renders at most
    /// [`crate::audio_thread::MAX_CALLBACK_FRAMES`], so reaching frame
    /// 5,200 from the head of the second block takes two of them.
    const TAIL: usize = 2_700;
    const LATER_ON: u64 = 5_000;
    const LATER_OFF: u64 = 5_200;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule_phrase(
        7,
        &[
            (100, 60, true),
            (300, 60, false),
            (LATER_ON, 60, true),
            (LATER_OFF, 60, false),
        ],
    ));

    harness.render(BLOCK);
    harness.send(GraphCommand::ClearMidiNotes {
        plugin_id: 7,
        from_frame: 200,
        to_frame: 400,
    });
    harness.render(TAIL);
    harness.render(TAIL);

    assert_eq!(
        received_notes(&received),
        vec![
            (100, 60, true),
            (BLOCK as u64, 60, false),
            (LATER_ON, 60, true),
            (LATER_OFF, 60, false),
        ],
        "the deleted note is released at the head of the block after the clear, and the \
         later note keeps both of its own events"
    );
}

/// A stored note-off reaches the instrument whatever probability its
/// producer wrote on it.
///
/// The gate decides whether a note sounds, and it decides that on the
/// note-on. A note-on the gate rolls away has already marked the note
/// sounding here, so the release it earns is a note-off an instrument that
/// never heard the note-on ignores — harmless. A release the gate rolls
/// away instead leaves a key that did go down held for good, which is why
/// delivery hands a stored note-off over on the same terms
/// `release_note` states for the ones a stop, a locate or a clear supplies.
#[test]
fn a_stored_note_off_reaches_the_instrument_whatever_its_probability_cutoff() {
    const NOTE_ON: u64 = 100;
    const NOTE_OFF: u64 = 1_000;
    const BLOCK: usize = 1_024;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();

    let mut phrase = [timed_note(NOTE_ON, 60), timed_note(NOTE_OFF, 60)];
    phrase[1].event.is_note_on = false;
    // The one cutoff the gate always rolls away.
    phrase[1].event.probability_cutoff = 0;
    harness.send(GraphCommand::ScheduleMidiNotes {
        plugin_id: 7,
        notes: phrase.into(),
    });

    harness.render(BLOCK);

    assert_eq!(
        received_notes(&received),
        vec![(NOTE_ON, 60, true), (NOTE_OFF, 60, false)],
        "the release reaches the instrument on the frame its producer wrote it for"
    );
}

/// A stored note-on keeps the probability its producer wrote on it, so a
/// cutoff of zero rolls the note away.
///
/// This is the other half of the rule above: delivery lifts the cutoff off
/// a stored note-off and must leave it on a stored note-on, because the
/// gate is what makes a probabilistic note probabilistic. Lifting it off
/// both would make every stored note certain and delete the feature.
#[test]
fn a_stored_note_on_with_a_zero_cutoff_is_rolled_away() {
    const NOTE_ON: u64 = 100;
    const NOTE_OFF: u64 = 1_000;
    const BLOCK: usize = 1_024;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();

    let mut phrase = [timed_note(NOTE_ON, 60), timed_note(NOTE_OFF, 60)];
    // The one cutoff the gate always rolls away.
    phrase[0].event.probability_cutoff = 0;
    phrase[1].event.is_note_on = false;
    harness.send(GraphCommand::ScheduleMidiNotes {
        plugin_id: 7,
        notes: phrase.into(),
    });

    harness.render(BLOCK);

    assert_eq!(
        received_notes(&received),
        vec![(NOTE_OFF, 60, false)],
        "the note-on never reaches the instrument, and the note-off it would have earned \
         is the harmless release of a key that never went down"
    );
}

/// Lengthening a sounding note is a clear and a fresh batch in one drain,
/// and it moves the note's release rather than deleting it.
///
/// The clear takes the note-off out of the store while the note is down,
/// which is exactly the shape of a deleted release; only the store the
/// whole drain leaves behind tells the two apart. Releasing at the clear
/// would cut the note short at the head of the next block — the one thing
/// a producer asking for a longer note cannot be handed.
#[test]
fn lengthening_a_sounding_note_in_one_drain_moves_its_release() {
    const BLOCK: usize = 128;
    const REST: usize = 512;
    const NOTE_ON: u64 = 100;
    const NOTE_OFF: u64 = 300;
    const MOVED_OFF: u64 = 500;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule_phrase(
        7,
        &[(NOTE_ON, 60, true), (NOTE_OFF, 60, false)],
    ));

    harness.render(BLOCK);
    harness.send_in_one_drain([
        GraphCommand::ClearMidiNotes {
            plugin_id: 7,
            from_frame: NOTE_OFF,
            to_frame: NOTE_OFF + 1,
        },
        schedule_phrase(7, &[(MOVED_OFF, 60, false)]),
    ]);
    harness.render(REST);

    assert_eq!(
        received_notes(&received),
        vec![(NOTE_ON, 60, true), (MOVED_OFF, 60, false)],
        "no release lands at the head of the block after the clear, and the note ends on \
         the frame the rewrite moved its note-off to"
    );
}

/// One drain makes a clear and its replacement visible to the callback
/// together, but visible together is not the same as succeeding
/// together: the clear cannot fail, and the schedule that follows it
/// still can. The clear leaves the window empty regardless of what
/// happens to the schedule that follows it, so the sounding note it
/// stripped a note-off from is released at the head of whatever renders
/// next, exactly as an unreplaced clear would release it.
#[test]
fn a_refused_replacement_in_one_batch_leaves_the_clear_applied() {
    const BLOCK: usize = 128;
    const NOTE_ON: u64 = 100;
    const NOTE_OFF: u64 = 300;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule_phrase(
        7,
        &[(NOTE_ON, 60, true), (NOTE_OFF, 60, false)],
    ));

    harness.render(BLOCK);

    let over_capacity: Vec<u64> = (0..crate::midi::note_store::MIDI_NOTE_STORE_CAPACITY as u64
        + 1)
        .map(|offset| 1_000 + offset)
        .collect();
    harness.send_in_one_drain([
        GraphCommand::ClearMidiNotes {
            plugin_id: 7,
            from_frame: 0,
            to_frame: u64::MAX,
        },
        schedule_notes(7, &over_capacity),
    ]);

    assert_eq!(
        stored_note_count(&harness, 7),
        0,
        "the clear applied even though the replacement that followed it was refused"
    );
    assert_eq!(
        midi_diagnostics(&harness).midi_note_batches_refused,
        1,
        "the over-capacity replacement is counted a refusal, not silently dropped"
    );

    harness.render(BLOCK);

    assert_eq!(
        received_notes(&received),
        vec![(NOTE_ON, 60, true), (BLOCK as u64, 60, false)],
        "the clear's release lands once at the head of the next block, and none of the \
         refused batch's note-ons ever sounds"
    );
}

/// Shortening a sounding note behind the playhead releases it now.
///
/// The rewrite puts the note-off on a frame the playhead has already
/// passed, so it is stored and counted late like any other note behind the
/// playhead and no frame ahead is going to render it. The note is down, so
/// it is owed a release at the head of whatever renders next — the same
/// answer a deleted note-off gets, reached by asking where the store's
/// remaining note-off stands rather than whether one exists.
#[test]
fn shortening_a_sounding_note_behind_the_playhead_releases_it_now() {
    const BLOCK: usize = 128;
    const NOTE_ON: u64 = 10;
    const NOTE_OFF: u64 = 300;
    const MOVED_OFF: u64 = 50;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule_phrase(
        7,
        &[(NOTE_ON, 60, true), (NOTE_OFF, 60, false)],
    ));

    harness.render(BLOCK);
    harness.send_in_one_drain([
        GraphCommand::ClearMidiNotes {
            plugin_id: 7,
            from_frame: NOTE_OFF,
            to_frame: NOTE_OFF + 1,
        },
        schedule_phrase(7, &[(MOVED_OFF, 60, false)]),
    ]);
    harness.render(BLOCK);

    assert_eq!(
        midi_diagnostics(&harness).late_midi_notes,
        1,
        "the moved note-off is behind the playhead, so it is stored and counted late"
    );
    assert_eq!(
        received_notes(&received),
        vec![(NOTE_ON, 60, true), (BLOCK as u64, 60, false)],
        "a release the rewrite left behind the playhead is owed at the head of what \
         renders next"
    );
}

/// A clear beside a sounding note leaves it sounding. The note-off the
/// producer wrote is still in the store, so the note ends where it was
/// written to end rather than at the clear.
#[test]
fn clearing_a_window_beside_a_sounding_note_leaves_it_sounding() {
    const BLOCK: usize = 128;
    const REST: usize = 384;
    const NOTE_OFF: u64 = 300;

    let mut harness = Harness::new(32);
    let received = track_with_recording_instrument(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule_phrase(
        7,
        &[(100, 60, true), (NOTE_OFF, 60, false)],
    ));

    harness.render(BLOCK);
    harness.send(GraphCommand::ClearMidiNotes {
        plugin_id: 7,
        from_frame: 400,
        to_frame: 600,
    });
    harness.render(REST);

    assert_eq!(
        received_notes(&received),
        vec![(100, 60, true), (NOTE_OFF, 60, false)],
        "the stored note-off still fires on its own frame, and the clear released nothing"
    );
}
