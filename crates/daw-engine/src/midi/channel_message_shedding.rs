//! Room in a full block for the keys a MIDI FX must emit.
//!
//! Channel messages ride the same fixed [`MidiEventBuffer`] as keys, so a
//! block dense with controller moves can leave no slot for a note-off a MIDI
//! FX owes — and a lost note-off is a hung key. Hardware and DAW MIDI thinning
//! sheds controller data, never a release: a superseded controller value is
//! redundant, because only the latest one per controller is heard once the
//! block lands. So room is made by shedding channel messages, oldest first,
//! superseded ones before any that still carry the latest value.
//!
//! Allocation-free: one fixed mark array on the stack and bounded loops over
//! at most [`MIDI_EVENT_BUFFER_CAPACITY`] events.

use crate::midi_fx::{MidiEventBuffer, MIDI_EVENT_BUFFER_CAPACITY};
use crate::plugin_slot::{MidiChannelMessage, MidiNoteEvent};

/// What one channel message sets: a later message with the same key replaces
/// its value. Keys are never shed, so they have none.
#[derive(Clone, Copy, PartialEq, Eq)]
enum SupersedeKey {
    Controller { channel: i16, controller: u8 },
    Pressure { channel: i16 },
    Bend { channel: i16 },
}

fn supersede_key(event: &MidiNoteEvent) -> Option<SupersedeKey> {
    let channel = event.channel;
    match event.message {
        MidiChannelMessage::Note => None,
        MidiChannelMessage::ControlChange { controller, .. } => Some(SupersedeKey::Controller {
            channel,
            controller,
        }),
        MidiChannelMessage::ChannelPressure { .. } => Some(SupersedeKey::Pressure { channel }),
        MidiChannelMessage::PitchBend { .. } => Some(SupersedeKey::Bend { channel }),
    }
}

fn is_superseded(events: &[MidiNoteEvent], index: usize, key: SupersedeKey) -> bool {
    events[index + 1..]
        .iter()
        .any(|later| supersede_key(later) == Some(key))
}

/// Mark channel messages for shedding, oldest first, until `wanted` are
/// marked or none `admits` remain. Returns how many it marked.
fn mark_oldest(
    events: &[MidiNoteEvent],
    marks: &mut [bool; MIDI_EVENT_BUFFER_CAPACITY],
    wanted: usize,
    admits: impl Fn(usize, SupersedeKey) -> bool,
) -> usize {
    let mut marked = 0;
    for (index, event) in events.iter().enumerate() {
        if marked == wanted {
            break;
        }
        let Some(key) = supersede_key(event) else {
            continue;
        };
        if !marks[index] && admits(index, key) {
            marks[index] = true;
            marked += 1;
        }
    }
    marked
}

/// Free at least `needed` slots by shedding channel messages, and answer how
/// many it shed. In order, each pass taking the oldest first and stopping as
/// soon as there is room:
///
/// 1. a value a later message on the same controller, pressure or wheel
///    replaces;
/// 2. a controller or pressure value still standing;
/// 3. a bend still standing.
///
/// Keys are never shed, so a buffer of keys alone may stay short of room.
pub(crate) fn shed_channel_messages_for_room(events: &mut MidiEventBuffer, needed: usize) -> usize {
    let free = events.capacity() - events.len();
    if free >= needed {
        return 0;
    }
    let wanted = needed - free;
    let mut marks = [false; MIDI_EVENT_BUFFER_CAPACITY];
    let slice = events.as_slice();
    let mut shed = mark_oldest(slice, &mut marks, wanted, |index, key| {
        is_superseded(slice, index, key)
    });
    shed += mark_oldest(slice, &mut marks, wanted - shed, |_, key| {
        !matches!(key, SupersedeKey::Bend { .. })
    });
    shed += mark_oldest(slice, &mut marks, wanted - shed, |_, _| true);

    let mut index = 0;
    events.retain_mut(|_| {
        let keep = !marks[index];
        index += 1;
        keep
    });
    shed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn control(controller: u8, value: u8) -> MidiNoteEvent {
        MidiNoteEvent::channel_message(0, MidiChannelMessage::ControlChange { controller, value })
    }

    fn bend(value: u16) -> MidiNoteEvent {
        MidiNoteEvent::channel_message(0, MidiChannelMessage::PitchBend { value })
    }

    fn messages(events: &MidiEventBuffer) -> Vec<MidiChannelMessage> {
        events.iter().map(|event| event.message).collect()
    }

    #[test]
    fn a_buffer_with_room_sheds_nothing() {
        let mut events = MidiEventBuffer::new();
        assert!(events.try_push(control(1, 10)));

        assert_eq!(shed_channel_messages_for_room(&mut events, 2), 0);
        assert_eq!(events.len(), 1);
    }

    /// The oldest superseded values go first; the latest value of every
    /// controller and the latest bend stay, in their order.
    #[test]
    fn superseded_values_are_shed_oldest_first_and_every_latest_value_stays() {
        let mut events = MidiEventBuffer::new();
        for value in 0..(MIDI_EVENT_BUFFER_CAPACITY - 4) as u8 {
            assert!(events.try_push(control(1 + value % 3, value)));
        }
        assert!(events.try_push(bend(100)));
        assert!(events.try_push(control(7, 90)));
        assert!(events.try_push(bend(200)));
        assert!(events.try_push(control(64, 127)));

        assert_eq!(shed_channel_messages_for_room(&mut events, 2), 2);

        let kept = messages(&events);
        assert_eq!(kept.len(), MIDI_EVENT_BUFFER_CAPACITY - 2);
        assert_eq!(
            kept[0],
            MidiChannelMessage::ControlChange {
                controller: 3,
                value: 2
            }
        );
        assert_eq!(
            kept[kept.len() - 4..],
            [
                MidiChannelMessage::PitchBend { value: 100 },
                MidiChannelMessage::ControlChange {
                    controller: 7,
                    value: 90
                },
                MidiChannelMessage::PitchBend { value: 200 },
                MidiChannelMessage::ControlChange {
                    controller: 64,
                    value: 127
                },
            ]
        );
    }

    /// With nothing superseded, a standing controller value goes before a
    /// standing bend, the oldest first.
    #[test]
    fn with_nothing_superseded_the_oldest_controller_goes_before_the_bend() {
        let mut events = MidiEventBuffer::new();
        assert!(events.try_push(bend(4000)));
        for controller in 0..(MIDI_EVENT_BUFFER_CAPACITY - 1) as u8 {
            assert!(events.try_push(control(controller, 1)));
        }

        assert_eq!(shed_channel_messages_for_room(&mut events, 1), 1);

        let kept = messages(&events);
        assert_eq!(kept[0], MidiChannelMessage::PitchBend { value: 4000 });
        assert_eq!(
            kept[1],
            MidiChannelMessage::ControlChange {
                controller: 1,
                value: 1
            }
        );
    }

    #[test]
    fn keys_are_never_shed() {
        let mut events = MidiEventBuffer::new();
        for note in 0..MIDI_EVENT_BUFFER_CAPACITY as u8 {
            assert!(events.try_push(MidiNoteEvent {
                note,
                ..MidiNoteEvent::channel_message(0, MidiChannelMessage::Note)
            }));
        }

        assert_eq!(shed_channel_messages_for_room(&mut events, 2), 0);
        assert_eq!(events.len(), MIDI_EVENT_BUFFER_CAPACITY);
    }
}
