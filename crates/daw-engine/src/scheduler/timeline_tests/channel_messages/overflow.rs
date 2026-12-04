//! Every bounded buffer between the store and the instrument keeps one
//! overflow rule: a block dense with channel messages gives up superseded and
//! then the oldest standing controller values, never a note-off or a pedal
//! lift — each the one event that releases a key.

use super::*;

const BLOCK: usize = 64;
/// More moves of one controller than the block-local buffer holds.
const MOVES: u8 = 140;

fn overflows(harness: &Harness) -> u64 {
    harness
        .scheduler
        .midi_rt_diagnostics
        .snapshot()
        .scheduler_event_buffer_overflows
}

fn released(received: &Arc<Mutex<Vec<ReceivedMessage>>>, note: u8) -> bool {
    keys(received)
        .iter()
        .any(|(_, key, is_note_on)| *key == note && !is_note_on)
}

fn lifted(received: &Arc<Mutex<Vec<ReceivedMessage>>>) -> bool {
    messages(received)
        .iter()
        .any(|(_, _, message)| *message == control(64, 0))
}

fn last_modulation(received: &Arc<Mutex<Vec<ReceivedMessage>>>) -> Option<MidiChannelMessage> {
    messages(received)
        .into_iter()
        .map(|(_, _, message)| message)
        .rfind(|message| {
            matches!(
                message,
                MidiChannelMessage::ControlChange { controller: 1, .. }
            )
        })
}

/// Stored delivery: a sweep longer than the block-local buffer lands ahead of
/// a stored note-off and sustain lift in the same block.
#[test]
fn a_stored_sweep_past_the_block_buffer_still_delivers_the_note_off_and_the_lift() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    let mut entries = vec![
        timed_message(0, 0, control(64, 127)),
        timed_key(0, 60, true),
    ];
    entries.extend(
        (0..MOVES).map(|value| timed_message(1 + u64::from(value) / 4, 0, control(1, value))),
    );
    entries.push(timed_key(50, 60, false));
    entries.push(timed_message(51, 0, control(64, 0)));
    harness.send(schedule(7, entries));

    harness.render(BLOCK);

    assert!(released(&received, 60), "the stored note-off arrives");
    assert!(lifted(&received), "the stored sustain lift arrives");
    assert_eq!(
        last_modulation(&received),
        Some(control(1, MOVES - 1)),
        "the sweep's latest value survives"
    );
    assert!(overflows(&harness) > 0, "every shed value is counted");
}

/// Live delivery: a player's controller flood ahead of their key release and
/// pedal lift in one block.
#[test]
fn a_live_flood_past_the_block_buffer_still_delivers_the_note_off_and_the_lift() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(GraphCommand::SendMidiNote(7, note_on(60)));
    harness.send(GraphCommand::SendMidiNote(
        7,
        MidiNoteEvent::channel_message(0, control(64, 127)),
    ));
    for value in 0..MOVES {
        harness.send(GraphCommand::SendMidiNote(
            7,
            MidiNoteEvent::channel_message(0, control(1, value)),
        ));
    }
    let mut release = note_on(60);
    release.is_note_on = false;
    harness.send(GraphCommand::SendMidiNote(7, release));
    harness.send(GraphCommand::SendMidiNote(
        7,
        MidiNoteEvent::channel_message(0, control(64, 0)),
    ));

    harness.render(BLOCK);

    assert!(released(&received, 60), "the live note-off arrives");
    assert!(lifted(&received), "the live sustain lift arrives");
    assert_eq!(last_modulation(&received), Some(control(1, MOVES - 1)));
    assert!(overflows(&harness) > 0, "every shed value is counted");
}

/// A stop's releases and its stored-pedal lift land in a buffer the player's
/// flood already filled.
#[test]
fn a_stop_behind_a_full_block_of_live_messages_still_releases_and_lifts() {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    harness.playing();
    harness.send(schedule(
        7,
        vec![
            timed_message(0, 0, control(64, 127)),
            timed_key(1, 60, true),
        ],
    ));
    harness.render(BLOCK);
    for value in 0..MOVES {
        harness.send(GraphCommand::SendMidiNote(
            7,
            MidiNoteEvent::channel_message(0, control(1, value)),
        ));
    }

    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.render(BLOCK);

    assert!(released(&received, 60), "the stop's note-off arrives");
    assert!(lifted(&received), "the stop's sustain lift arrives");
    assert_eq!(last_modulation(&received), Some(control(1, MOVES - 1)));
}
