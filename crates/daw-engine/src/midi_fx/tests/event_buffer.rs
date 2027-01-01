use super::super::*;
use super::note_on;
use crate::midi::channel_message_shedding::is_sheddable;
use crate::plugin_slot::{MidiChannelMessage, MidiNoteEvent};

/// The buffer is the one bound every downstream adapter sizes its delivery
/// from (the hosted bridge takes its scratch capacity from this constant),
/// so the accepted count and the overflow answer have to be exactly what
/// the constant states: everything up to it is consumed by a caller that
/// drains, and one past it is refused observably — `try_push` answers
/// `false` rather than silently overwriting or hiding the event.
#[test]
fn a_full_buffer_is_accepted_and_the_next_event_is_refused_observably() {
    let mut events = MidiEventBuffer::new();
    assert_eq!(events.capacity(), MIDI_EVENT_BUFFER_CAPACITY);

    for index in 0..MIDI_EVENT_BUFFER_CAPACITY {
        assert!(
            events.try_push(note_on(index as u8)),
            "event {index} is within capacity and must be accepted"
        );
    }
    assert_eq!(events.len(), MIDI_EVENT_BUFFER_CAPACITY);

    assert!(
        !events.try_push(note_on(0)),
        "the first event past capacity is refused, not dropped silently"
    );
    assert_eq!(
        events.len(),
        MIDI_EVENT_BUFFER_CAPACITY,
        "a refused event does not disturb the events already held"
    );
}

fn notes(events: &MidiEventBuffer) -> Vec<u8> {
    events.iter().map(|event| event.note).collect()
}

#[test]
fn an_insert_shifts_the_tail_and_a_full_buffer_or_a_gap_refuses_it() {
    struct Row {
        name: &'static str,
        queued: Vec<u8>,
        index: usize,
        expected: Option<Vec<u8>>,
    }
    let full: Vec<u8> = (0..MIDI_EVENT_BUFFER_CAPACITY as u8).collect();
    let rows = [
        Row {
            name: "at the head",
            queued: vec![1, 2, 3],
            index: 0,
            expected: Some(vec![9, 1, 2, 3]),
        },
        Row {
            name: "in the middle",
            queued: vec![1, 2, 3],
            index: 2,
            expected: Some(vec![1, 2, 9, 3]),
        },
        Row {
            name: "at the end",
            queued: vec![1, 2, 3],
            index: 3,
            expected: Some(vec![1, 2, 3, 9]),
        },
        Row {
            name: "into an empty buffer",
            queued: vec![],
            index: 0,
            expected: Some(vec![9]),
        },
        Row {
            name: "past the end",
            queued: vec![1, 2, 3],
            index: 4,
            expected: None,
        },
        Row {
            name: "into a full buffer",
            queued: full.clone(),
            index: 0,
            expected: None,
        },
    ];

    for row in rows {
        let mut events = MidiEventBuffer::new();
        for note in &row.queued {
            assert!(events.try_push(note_on(*note)));
        }

        let inserted = events.try_insert(row.index, note_on(9));

        assert_eq!(inserted, row.expected.is_some(), "{}", row.name);
        let expected = row.expected.unwrap_or(row.queued);
        assert_eq!(notes(&events), expected, "{}", row.name);
    }
}

fn control(controller: u8, value: u8) -> MidiNoteEvent {
    MidiNoteEvent::channel_message(0, MidiChannelMessage::ControlChange { controller, value })
}

fn message(message: MidiChannelMessage) -> MidiNoteEvent {
    MidiNoteEvent::channel_message(0, message)
}

enum Step {
    Push(MidiNoteEvent),
    Insert(usize, MidiNoteEvent),
    Clear,
    /// `retain_mut` keeping every event, with an in-place edit.
    Retain(fn(&mut MidiNoteEvent)),
    /// `retain_mut` keeping only channel messages.
    DropKeys,
    Edit(fn(&mut MidiNoteEvent)),
}

fn controller_into_key(event: &mut MidiNoteEvent) {
    if !event.is_note() {
        *event = note_on(60);
    }
}

fn key_into_controller(event: &mut MidiNoteEvent) {
    if event.is_note() {
        event.message = MidiChannelMessage::ControlChange {
            controller: 1,
            value: 5,
        };
    }
}

fn press_into_lift(event: &mut MidiNoteEvent) {
    if let MidiChannelMessage::ControlChange { controller: 64, .. } = event.message {
        event.message = MidiChannelMessage::ControlChange {
            controller: 64,
            value: 0,
        };
    }
}

fn lift_into_press(event: &mut MidiNoteEvent) {
    if let MidiChannelMessage::ControlChange { controller: 64, .. } = event.message {
        event.message = MidiChannelMessage::ControlChange {
            controller: 64,
            value: 127,
        };
    }
}

fn apply(events: &mut MidiEventBuffer, step: &Step) {
    match step {
        Step::Push(event) => {
            events.try_push(*event);
        }
        Step::Insert(index, event) => {
            events.try_insert(*index, *event);
        }
        Step::Clear => events.clear(),
        Step::Retain(edit) => events.retain_mut(|event| {
            edit(event);
            true
        }),
        Step::DropKeys => events.retain_mut(|event| !event.is_note()),
        Step::Edit(edit) => events.edit_each(edit),
    }
}

fn recount(events: &MidiEventBuffer) -> usize {
    events.iter().filter(|event| is_sheddable(event)).count()
}

/// The kept count is what a fresh recount of the queued events finds
/// after every step, whichever mutator changed them.
#[test]
fn the_sheddable_count_matches_a_recount_after_every_mutation() {
    let key = note_on(60);
    let lift = control(64, 0);
    let press = control(64, 127);
    let modulation = control(1, 40);
    let bend = message(MidiChannelMessage::PitchBend { value: 9000 });
    let pressure = message(MidiChannelMessage::ChannelPressure { value: 30 });
    let mode = control(123, 0);
    let rows: [(&str, Vec<Step>); 7] = [
        (
            "pushes of every kind",
            vec![
                Step::Push(key),
                Step::Push(lift),
                Step::Push(press),
                Step::Push(modulation),
                Step::Push(bend),
                Step::Push(pressure),
                Step::Push(mode),
            ],
        ),
        (
            "inserts at the head and the middle",
            vec![
                Step::Push(key),
                Step::Insert(0, modulation),
                Step::Insert(1, lift),
                Step::Insert(1, bend),
            ],
        ),
        (
            "a retain that turns controllers into keys",
            vec![
                Step::Push(modulation),
                Step::Push(key),
                Step::Push(bend),
                Step::Retain(controller_into_key),
            ],
        ),
        (
            "a retain that turns keys into controllers",
            vec![
                Step::Push(key),
                Step::Push(lift),
                Step::Push(key),
                Step::Retain(key_into_controller),
            ],
        ),
        (
            "a retain that drops keys",
            vec![
                Step::Push(key),
                Step::Push(modulation),
                Step::Push(key),
                Step::Push(mode),
                Step::DropKeys,
            ],
        ),
        (
            "edits that lift and press a pedal",
            vec![
                Step::Push(press),
                Step::Push(key),
                Step::Edit(press_into_lift),
                Step::Edit(lift_into_press),
                Step::Edit(key_into_controller),
            ],
        ),
        (
            "a clear, then a refill",
            vec![
                Step::Push(modulation),
                Step::Push(bend),
                Step::Clear,
                Step::Push(pressure),
            ],
        ),
    ];

    for (name, steps) in rows {
        let mut events = MidiEventBuffer::new();
        for (index, step) in steps.iter().enumerate() {
            apply(&mut events, step);
            assert_eq!(
                events.sheddable_count(),
                recount(&events),
                "{name}: step {index}"
            );
        }
    }
}

#[test]
fn a_refused_push_or_insert_leaves_the_count_alone() {
    let mut events = MidiEventBuffer::new();
    for _ in 0..MIDI_EVENT_BUFFER_CAPACITY {
        assert!(events.try_push(note_on(60)));
    }

    assert!(!events.try_push(control(1, 1)));
    assert!(!events.try_insert(0, control(1, 1)));

    assert_eq!(events.sheddable_count(), 0);
    assert_eq!(recount(&events), 0);
}
