//! An arpeggiator under a block already full of channel messages (#7297).
//!
//! Controller moves ride the arp's own event buffer, so a dense block could
//! leave no slot for the note-off a step owes; a lost note-off is a hung key.
//! The block gives up superseded controller values instead, and every
//! controller's latest value still reaches the instrument.

use super::tests::note_on;
use super::*;
use crate::midi::diagnostics::ActiveMidiRtDiagnostics;
use crate::plugin_slot::{MidiChannelMessage, MidiNoteEvent, TransportState};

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

/// What one emitted event is, by the field that tells events apart.
#[derive(Debug, PartialEq, Eq)]
enum Emitted {
    Key { note: u8, is_note_on: bool },
    Message(MidiChannelMessage),
}

fn control_at(frame_offset: u32, controller: u8, value: u8) -> MidiNoteEvent {
    MidiNoteEvent {
        frame_offset,
        voice_id: None,
        ..MidiNoteEvent::channel_message(0, MidiChannelMessage::ControlChange { controller, value })
    }
}

fn emitted(events: &MidiEventBuffer) -> Vec<(u32, Emitted)> {
    events
        .iter()
        .map(|event| {
            let kind = if event.is_note() {
                Emitted::Key {
                    note: event.note,
                    is_note_on: event.is_note_on,
                }
            } else {
                Emitted::Message(event.message)
            };
            (event.frame_offset, kind)
        })
        .collect()
}

fn controller(controller: u8, value: u8) -> Emitted {
    Emitted::Message(MidiChannelMessage::ControlChange { controller, value })
}

const STEP_RELEASE: Emitted = Emitted::Key {
    note: 60,
    is_note_on: false,
};
const STEP_STRIKE: Emitted = Emitted::Key {
    note: 64,
    is_note_on: true,
};

/// Channel messages passing an arp keep the frame they were written for. A
/// step sounds on frame 0 with its release at the very head and its strike
/// after every frame-0 message, so the block stays in non-decreasing time
/// and one sample reads release, controller, strike.
#[test]
fn channel_messages_under_an_arp_keep_their_written_frame() {
    struct Row {
        name: &'static str,
        beat: f64,
        input: Vec<MidiNoteEvent>,
        expected: Vec<(u32, Emitted)>,
    }
    let rows = [
        Row {
            name: "a step between a frame-0 lift and a frame-300 controller",
            beat: 0.25,
            input: vec![control_at(0, 64, 0), control_at(300, 1, 50)],
            expected: vec![
                (0, STEP_RELEASE),
                (0, controller(64, 0)),
                (0, STEP_STRIKE),
                (300, controller(1, 50)),
            ],
        },
        Row {
            name: "a step after two frame-0 messages",
            beat: 0.25,
            input: vec![
                control_at(0, 64, 0),
                control_at(0, 7, 10),
                control_at(300, 1, 50),
            ],
            expected: vec![
                (0, STEP_RELEASE),
                (0, controller(64, 0)),
                (0, controller(7, 10)),
                (0, STEP_STRIKE),
                (300, controller(1, 50)),
            ],
        },
        Row {
            name: "a step with every message past frame 0",
            beat: 0.25,
            input: vec![control_at(120, 64, 0), control_at(300, 1, 50)],
            expected: vec![
                (0, STEP_RELEASE),
                (0, STEP_STRIKE),
                (120, controller(64, 0)),
                (300, controller(1, 50)),
            ],
        },
        Row {
            name: "a block with no step",
            beat: 0.1,
            input: vec![control_at(0, 64, 0), control_at(300, 1, 50)],
            expected: vec![(0, controller(64, 0)), (300, controller(1, 50))],
        },
    ];

    let mut failures = Vec::new();
    for row in rows {
        let mut arpeggiator = sounding_arpeggiator();
        let mut events = MidiEventBuffer::new();
        for event in row.input {
            assert!(events.try_push(event));
        }

        arpeggiator.process_midi(&mut events, &playing_at(row.beat), 48_000.0, 512);

        let output = emitted(&events);
        if output != row.expected {
            failures.push(format!("{}: emitted {output:?}", row.name));
        }
        if !output.windows(2).all(|pair| pair[0].0 <= pair[1].0) {
            failures.push(format!("{}: frames decrease in {output:?}", row.name));
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}
