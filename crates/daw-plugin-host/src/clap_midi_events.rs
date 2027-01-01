//! The MIDI a block hands a CLAP plugin: keys as `clap_event_note`, channel
//! messages as `CLAP_EVENT_MIDI`.
//!
//! CLAP carries a key in its own dialect, and a control change, a pitch bend
//! and channel pressure as the three MIDI 1.0 bytes they are — the event every
//! CLAP host sends for them. Both shapes share one preallocated scratch, so a
//! block's keys and messages keep the order the engine stamped them in, which
//! is the non-decreasing time CLAP requires of a host's input list.

use crate::traits::{HostMidiEvent, HostMidiMessage, MAX_MIDI_EVENTS_PER_BLOCK};
use clap_sys::events::{
    clap_event_header, clap_event_midi, clap_event_note, CLAP_CORE_EVENT_SPACE_ID, CLAP_EVENT_MIDI,
    CLAP_EVENT_NOTE_OFF, CLAP_EVENT_NOTE_ON,
};
use std::mem;

/// MIDI 1.0 status nibbles.
const STATUS_CONTROL_CHANGE: u8 = 0xB0;
const STATUS_CHANNEL_PRESSURE: u8 = 0xD0;
const STATUS_PITCH_BEND: u8 = 0xE0;
/// The seven bits a MIDI data byte carries.
const DATA_BITS: u16 = 0x7F;

/// One input event slot: a key or a channel message, either way headed by the
/// `clap_event_header` a plugin reads first.
///
/// A `repr(C)` union puts both arms at offset 0, so a pointer to the slot is
/// a pointer to that header whichever arm was written.
#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) union ClapInputMidiEvent {
    note: clap_event_note,
    midi: clap_event_midi,
}

impl ClapInputMidiEvent {
    /// The header the plugin reads, whichever arm this slot holds.
    pub(crate) fn header(&self) -> *const clap_event_header {
        (self as *const Self).cast()
    }

    /// The sample offset in the block this event lands on.
    pub(crate) fn time(&self) -> u32 {
        // SAFETY: both arms are `repr(C)` structs that open with a
        // `clap_event_header`, so the header is initialised whichever arm
        // `fill_midi_scratch` wrote.
        unsafe { (*self.header()).time }
    }
}

/// The input note port the host addresses its events to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ClapNotePort {
    /// The port's index among the input note ports, which is what an event's
    /// `port_index` names.
    pub(crate) index: u16,
    /// Whether the port declares a MIDI dialect, so takes `CLAP_EVENT_MIDI`.
    pub(crate) takes_midi: bool,
}

impl Default for ClapNotePort {
    /// What an instance with no port to choose is addressed as.
    fn default() -> Self {
        Self {
            index: 0,
            takes_midi: true,
        }
    }
}

/// Refill the block's MIDI scratch from the host's events, and answer how many
/// channel messages `port` does not take and so were left out. The events kept
/// stay in their order.
///
/// Each event's `frame_offset` becomes the CLAP header's `time`, which is what
/// makes an instrument act on the sample the event was written on rather than
/// at the head of whichever block carried it. The scratch was reserved once at
/// [`MAX_MIDI_EVENTS_PER_BLOCK`], the most the seam hands over in one call, so
/// the `take` never cuts a caller's events: it only stops a caller breaking
/// that contract from growing the scratch on the audio thread. A channel
/// message on no MIDI channel has no status byte to carry it and is not sent.
pub(crate) fn fill_midi_scratch(
    scratch: &mut Vec<ClapInputMidiEvent>,
    midi_events: &[HostMidiEvent],
    port: ClapNotePort,
) -> u32 {
    scratch.clear();
    let mut withheld = 0;
    for event in midi_events.iter().take(MAX_MIDI_EVENTS_PER_BLOCK) {
        let slot = match event.message {
            HostMidiMessage::Note => Some(ClapInputMidiEvent {
                note: note_event(event, port),
            }),
            message => midi_bytes(message, event.channel).map(|data| ClapInputMidiEvent {
                midi: clap_event_midi {
                    header: header::<clap_event_midi>(CLAP_EVENT_MIDI, event.frame_offset),
                    port_index: port.index,
                    data,
                },
            }),
        };
        let Some(slot) = slot else {
            continue;
        };
        if event.message != HostMidiMessage::Note && !port.takes_midi {
            withheld += 1;
            continue;
        }
        scratch.push(slot);
    }
    withheld
}

fn header<T>(type_: u16, time: u32) -> clap_event_header {
    clap_event_header {
        size: mem::size_of::<T>() as u32,
        time,
        space_id: CLAP_CORE_EVENT_SPACE_ID,
        type_,
        flags: 0,
    }
}

fn note_event(event: &HostMidiEvent, port: ClapNotePort) -> clap_event_note {
    let type_ = if event.is_note_on {
        CLAP_EVENT_NOTE_ON
    } else {
        CLAP_EVENT_NOTE_OFF
    };
    clap_event_note {
        header: header::<clap_event_note>(type_, event.frame_offset),
        note_id: -1,
        // A chosen index is below the port bound the load enforces.
        port_index: port.index as i16,
        channel: event.channel,
        key: i16::from(event.note),
        velocity: f64::from(event.velocity) / 127.0,
    }
}

/// The three MIDI 1.0 bytes of a channel message, or `None` for a key or a
/// channel MIDI cannot address.
fn midi_bytes(message: HostMidiMessage, channel: i16) -> Option<[u8; 3]> {
    let channel = u8::try_from(channel).ok().filter(|channel| *channel < 16)?;
    match message {
        HostMidiMessage::Note => None,
        HostMidiMessage::ControlChange { controller, value } => Some([
            STATUS_CONTROL_CHANGE | channel,
            controller & DATA_BITS as u8,
            value & DATA_BITS as u8,
        ]),
        HostMidiMessage::PitchBend { value } => Some([
            STATUS_PITCH_BEND | channel,
            (value & DATA_BITS) as u8,
            ((value >> 7) & DATA_BITS) as u8,
        ]),
        HostMidiMessage::ChannelPressure { value } => Some([
            STATUS_CHANNEL_PRESSURE | channel,
            value & DATA_BITS as u8,
            0,
        ]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(channel: i16, message: HostMidiMessage, frame_offset: u32) -> HostMidiEvent {
        HostMidiEvent {
            channel,
            frame_offset,
            message,
            ..HostMidiEvent::default()
        }
    }

    /// What a plugin reads from one slot: its header, and the MIDI bytes when
    /// the header names a MIDI event.
    fn read(slot: &ClapInputMidiEvent) -> (u16, u32, Option<[u8; 3]>) {
        // SAFETY: `header` points at the slot's own leading header.
        let header = unsafe { *slot.header() };
        let data = if header.type_ == CLAP_EVENT_MIDI {
            // SAFETY: a MIDI-typed header heads the slot's `midi` arm.
            Some(unsafe { slot.midi.data })
        } else {
            None
        };
        (header.type_, header.time, data)
    }

    #[test]
    fn channel_messages_become_their_midi_bytes_at_their_offsets_between_the_keys() {
        let note_on = HostMidiEvent {
            note: 60,
            velocity: 100,
            channel: 3,
            is_note_on: true,
            frame_offset: 4,
            message: HostMidiMessage::Note,
        };
        let events = [
            message(
                3,
                HostMidiMessage::ControlChange {
                    controller: 64,
                    value: 127,
                },
                4,
            ),
            note_on,
            message(3, HostMidiMessage::PitchBend { value: 8192 }, 17),
            message(3, HostMidiMessage::PitchBend { value: 16383 }, 18),
            message(3, HostMidiMessage::ChannelPressure { value: 90 }, 40),
            message(
                3,
                HostMidiMessage::ControlChange {
                    controller: 1,
                    value: 33,
                },
                63,
            ),
        ];
        let mut scratch = Vec::with_capacity(MAX_MIDI_EVENTS_PER_BLOCK);

        fill_midi_scratch(&mut scratch, &events, ClapNotePort::default());

        assert_eq!(
            scratch.iter().map(read).collect::<Vec<_>>(),
            vec![
                (CLAP_EVENT_MIDI, 4, Some([0xB3, 64, 127])),
                (CLAP_EVENT_NOTE_ON, 4, None),
                (CLAP_EVENT_MIDI, 17, Some([0xE3, 0x00, 0x40])),
                (CLAP_EVENT_MIDI, 18, Some([0xE3, 0x7F, 0x7F])),
                (CLAP_EVENT_MIDI, 40, Some([0xD3, 90, 0])),
                (CLAP_EVENT_MIDI, 63, Some([0xB3, 1, 33])),
            ]
        );
        // SAFETY: the second slot was written as a key.
        let key = unsafe { scratch[1].note };
        assert_eq!((key.key, key.channel), (60, 3));
    }

    #[test]
    fn a_channel_message_on_no_midi_channel_is_not_sent() {
        let mut scratch = Vec::with_capacity(MAX_MIDI_EVENTS_PER_BLOCK);
        fill_midi_scratch(
            &mut scratch,
            &[message(
                16,
                HostMidiMessage::ChannelPressure { value: 1 },
                0,
            )],
            ClapNotePort::default(),
        );
        assert!(scratch.is_empty());
    }
}
