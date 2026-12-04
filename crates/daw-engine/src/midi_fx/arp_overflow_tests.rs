//! An arpeggiator under a block already full of channel messages (#7297).
//!
//! Controller moves ride the arp's own event buffer, so a dense block could
//! leave no slot for the note-off a step owes; a lost note-off is a hung key.
//! The block gives up superseded controller values instead, and every
//! controller's latest value still reaches the instrument.

use super::*;
use crate::midi::diagnostics::ActiveMidiRtDiagnostics;

/// Controllers the full block rides, each moved many times, so the latest
/// value of each is a distinct, checkable number.
const RIDDEN_CONTROLLERS: [u8; 4] = [1, 7, 11, 64];

fn playing_at(beat: f64) -> TransportState {
    TransportState {
        is_playing: true,
        song_pos_beats: beat,
        ..TransportState::default()
    }
}

/// `MIDI_EVENT_BUFFER_CAPACITY` channel messages: the four controllers moved
/// in turn with a rising value, then one bend as the last message.
fn full_block_of_channel_messages() -> MidiEventBuffer {
    let mut events = MidiEventBuffer::new();
    for index in 0..MIDI_EVENT_BUFFER_CAPACITY - 1 {
        let controller = RIDDEN_CONTROLLERS[index % RIDDEN_CONTROLLERS.len()];
        assert!(events.try_push(MidiNoteEvent::channel_message(
            0,
            MidiChannelMessage::ControlChange {
                controller,
                value: index as u8,
            },
        )));
    }
    assert!(events.try_push(MidiNoteEvent::channel_message(
        0,
        MidiChannelMessage::PitchBend { value: 12_000 },
    )));
    events
}

/// The last value each ridden controller was given, and the bend.
fn latest_values() -> Vec<MidiChannelMessage> {
    let last = MIDI_EVENT_BUFFER_CAPACITY - 1;
    let mut latest: Vec<MidiChannelMessage> = RIDDEN_CONTROLLERS
        .iter()
        .enumerate()
        .map(|(slot, &controller)| {
            let index = (0..last)
                .rev()
                .find(|index| index % RIDDEN_CONTROLLERS.len() == slot)
                .expect("every controller is moved");
            MidiChannelMessage::ControlChange {
                controller,
                value: index as u8,
            }
        })
        .collect();
    latest.push(MidiChannelMessage::PitchBend { value: 12_000 });
    latest
}

/// An arp holding 60 and 64, sounding 60 after its first step at beat 0.
fn sounding_arpeggiator() -> Arpeggiator {
    let mut arpeggiator = Arpeggiator::default();
    let mut events = MidiEventBuffer::new();
    assert!(events.try_push(note_on(60)));
    assert!(events.try_push(note_on(64)));
    arpeggiator.process_midi(&mut events, &playing_at(0.0), 48_000.0, 128);
    assert_eq!(
        events
            .iter()
            .map(|event| (event.note, event.is_note_on))
            .collect::<Vec<_>>(),
        vec![(60, true)]
    );
    arpeggiator
}

fn keys(events: &MidiEventBuffer) -> Vec<(u8, bool)> {
    events
        .iter()
        .filter(|event| event.is_note())
        .map(|event| (event.note, event.is_note_on))
        .collect()
}

fn assert_latest_values_survive(events: &MidiEventBuffer) {
    let messages: Vec<MidiChannelMessage> = events
        .iter()
        .filter(|event| !event.is_note())
        .map(|event| event.message)
        .collect();
    for latest in latest_values() {
        assert!(
            messages.contains(&latest),
            "{latest:?} was shed from the block"
        );
    }
}

#[test]
fn a_step_over_a_full_block_of_controller_moves_still_releases_the_last_step() {
    let mut arpeggiator = sounding_arpeggiator();
    let mut events = full_block_of_channel_messages();
    let mut diagnostics = ActiveMidiRtDiagnostics::new();

    arpeggiator.process_midi_with_diagnostics(
        &mut events,
        &playing_at(0.25),
        48_000.0,
        128,
        &mut diagnostics,
    );

    assert_eq!(keys(&events), vec![(60, false), (64, true)]);
    assert_latest_values_survive(&events);
    assert_eq!(
        diagnostics.snapshot().scheduler_event_buffer_overflows,
        2,
        "the two superseded values shed for the step are counted"
    );
}

#[test]
fn a_stop_over_a_full_block_of_controller_moves_still_releases_the_sounding_step() {
    let mut arpeggiator = sounding_arpeggiator();
    let mut events = full_block_of_channel_messages();

    arpeggiator.process_midi(&mut events, &TransportState::default(), 48_000.0, 128);

    assert_eq!(keys(&events), vec![(60, false)]);
    assert_latest_values_survive(&events);

    let mut next = MidiEventBuffer::new();
    arpeggiator.process_midi(&mut next, &TransportState::default(), 48_000.0, 128);
    assert!(keys(&next).is_empty(), "the release is sent once");
}
