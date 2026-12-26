//! Shared helpers and subject modules for MasterSynth tests.

use super::{MidiEvent, MIDI_EVENT_NOTE_OFF, MIDI_EVENT_NOTE_ON};

mod expression;
mod lifecycle;
mod rendering;
mod timing;
mod voices;

fn note_on_event(note: u8, offset: u32) -> MidiEvent {
    MidiEvent {
        kind: MIDI_EVENT_NOTE_ON,
        note,
        velocity: 100,
        offset,
        ..MidiEvent::default()
    }
}

fn note_off_event(note: u8, offset: u32) -> MidiEvent {
    MidiEvent {
        kind: MIDI_EVENT_NOTE_OFF,
        note,
        offset,
        ..MidiEvent::default()
    }
}

fn block_energy(left: &[f32], right: &[f32]) -> f32 {
    left.iter()
        .chain(right.iter())
        .map(|sample| sample.abs())
        .sum::<f32>()
}

fn sample_difference(left_a: &[f32], right_a: &[f32], left_b: &[f32], right_b: &[f32]) -> f32 {
    left_a
        .iter()
        .zip(left_b.iter())
        .chain(right_a.iter().zip(right_b.iter()))
        .map(|(a, b)| (a - b).abs())
        .sum::<f32>()
}
