//! The bridge's retention queue keeps the engine's one overflow rule: a
//! declined block arriving behind a full queue of channel messages sheds them,
//! never the key or the pedal lift it carries.

use super::support::*;
use super::*;

const KEY_CHANNEL: i16 = 0;
const LIFT_CHANNEL: i16 = 2;

/// A full engine block of standing controller values — no two on one
/// controller, so none is superseded — on channels the key and the lift do
/// not use, so each delivered event says by its channel what it was.
fn full_block_of_standing_values() -> Vec<MidiNoteEvent> {
    (0..MIDI_EVENT_BUFFER_CAPACITY)
        .map(|slot| {
            let channel = if slot < 100 { 1 } else { 4 };
            let message = MidiChannelMessage::ControlChange {
                controller: (slot % 100) as u8,
                value: 1,
            };
            MidiNoteEvent::channel_message(channel, message)
        })
        .collect()
}

#[test]
fn a_full_retention_queue_of_channel_messages_sheds_them_for_a_note_off_and_a_pedal_lift() {
    let _hint_guard = crate::host::hint_test_support::guard();
    let (mut slot, shared, notes) = seam_recording_slot();
    let lift = MidiNoteEvent::channel_message(
        LIFT_CHANNEL,
        MidiChannelMessage::ControlChange {
            controller: 64,
            value: 0,
        },
    );
    let owed = [engine_note(61, 0, KEY_CHANNEL, false, 3), lift];

    let control_guard = shared.try_claim_control().expect("a free seam");
    render_block_with_events(&mut slot, &full_block_of_standing_values());
    render_block_with_events(&mut slot, &owed);
    drop(control_guard);
    render_block_with_events(&mut slot, &[]);

    let delivered = notes.lock().expect("the note log");
    assert!(
        delivered.contains(&(61, 0, KEY_CHANNEL, false, 0)),
        "the note-off arrives, re-stamped to the delivering block's head"
    );
    assert_eq!(
        delivered
            .iter()
            .filter(|event| event.2 == LIFT_CHANNEL)
            .count(),
        1,
        "the pedal lift arrives"
    );
    assert_eq!(delivered.len(), MIDI_EVENT_BUFFER_CAPACITY);
    assert_eq!(
        shared.dropped_note_events(),
        owed.len() as u64,
        "the two oldest standing values shed for them are counted"
    );
}
