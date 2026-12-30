use crate::midi::channel_message_shedding::is_sheddable;
use crate::plugin_slot::{MidiChannelMessage, MidiNoteEvent};

pub const MIDI_EVENT_BUFFER_CAPACITY: usize = 128;

const EMPTY_MIDI_EVENT: MidiNoteEvent = MidiNoteEvent {
    note: 0,
    velocity: 0,
    channel: 0,
    is_note_on: false,
    probability_cutoff: 0,
    project_probability_seed: 0,
    clip_id_hash: 0,
    event_id_hash: 0,
    absolute_occurrence_index: 0,
    frame_offset: 0,
    articulation_id: None,
    message: MidiChannelMessage::Note,
    voice_id: None,
};

pub struct MidiEventBuffer {
    events: [MidiNoteEvent; MIDI_EVENT_BUFFER_CAPACITY],
    len: usize,
    /// How many queued events the shedding rule may drop, kept by every
    /// mutator so a full buffer of held events refuses without a scan.
    sheddable: usize,
}

impl MidiEventBuffer {
    pub fn new() -> Self {
        Self {
            events: [EMPTY_MIDI_EVENT; MIDI_EVENT_BUFFER_CAPACITY],
            len: 0,
            sheddable: 0,
        }
    }

    /// How many queued events are channel messages the shedding rule may drop.
    pub(crate) fn sheddable_count(&self) -> usize {
        self.sheddable
    }

    pub fn capacity(&self) -> usize {
        MIDI_EVENT_BUFFER_CAPACITY
    }

    pub fn len(&self) -> usize {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    pub fn as_slice(&self) -> &[MidiNoteEvent] {
        &self.events[..self.len]
    }

    pub fn iter(&self) -> impl Iterator<Item = &MidiNoteEvent> {
        self.as_slice().iter()
    }

    /// Edit every queued event in place.
    pub fn edit_each(&mut self, mut edit: impl FnMut(&mut MidiNoteEvent)) {
        self.retain_mut(|event| {
            edit(event);
            true
        });
    }

    pub fn try_push(&mut self, event: MidiNoteEvent) -> bool {
        self.try_insert(self.len, event)
    }

    /// Insert `event` at `index`, shifting the events from there one slot
    /// later. A full buffer refuses, as does an index past the end.
    pub fn try_insert(&mut self, index: usize, event: MidiNoteEvent) -> bool {
        if self.len >= MIDI_EVENT_BUFFER_CAPACITY || index > self.len {
            return false;
        }

        self.events.copy_within(index..self.len, index + 1);
        self.events[index] = event;
        self.len += 1;
        self.sheddable += usize::from(is_sheddable(&event));
        true
    }

    pub fn clear(&mut self) {
        self.len = 0;
        self.sheddable = 0;
    }

    /// Keep the events `keep_event` answers true for, in order. The closure
    /// may edit an event in place, so each kept event is counted as it
    /// leaves the closure.
    pub fn retain_mut<F>(&mut self, mut keep_event: F)
    where
        F: FnMut(&mut MidiNoteEvent) -> bool,
    {
        let mut write_index = 0;
        let mut sheddable = 0;

        for read_index in 0..self.len {
            let mut event = self.events[read_index];
            if keep_event(&mut event) {
                self.events[write_index] = event;
                write_index += 1;
                sheddable += usize::from(is_sheddable(&event));
            }
        }

        self.len = write_index;
        self.sheddable = sheddable;
    }
}

impl Default for MidiEventBuffer {
    fn default() -> Self {
        Self::new()
    }
}
