use super::super::*;
use crate::plugin_slot::{MidiChannelMessage, MidiNoteEvent};

pub(in crate::midi_fx) fn note_on(note: u8) -> MidiNoteEvent {
    MidiNoteEvent {
        note,
        velocity: 100,
        channel: 0,
        is_note_on: true,
        probability_cutoff: PROBABILITY_CUTOFF_RANGE,
        project_probability_seed: 0,
        clip_id_hash: 0,
        event_id_hash: 0,
        absolute_occurrence_index: 0,
        frame_offset: 0,
        articulation_id: None,
        message: MidiChannelMessage::Note,
        voice_id: None,
    }
}
