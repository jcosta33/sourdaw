use daw_engine::midi::note_store::{MidiNoteStore, MIDI_NOTE_STORE_CAPACITY};
use std::collections::BTreeMap;

/// The most note events one instrument may be scheduled across an offline
/// render, which bounds the memory its note store reserves.
///
/// An offline render holds the whole arrangement at once where live playback
/// streams a few seconds of it, so the live store's reserve
/// ([`MIDI_NOTE_STORE_CAPACITY`]) is no song-length limit there and the store
/// is sized from what the batch sends instead. A store reserves two buffers
/// (entries and the merge's scratch) of 64-byte `TimedMidiNote`s, so at this
/// ceiling one instrument costs 2 * 2^18 * 64 B = 32 MiB, reserved on the
/// control thread before the first block. 2^18 events is 131,072 notes, a
/// dense part many hours long.
pub(crate) const OFFLINE_NOTE_EVENT_CEILING: usize = 1 << 18;

/// Note events an offline render schedules, by the engine plugin id they are
/// scheduled at.
pub(crate) type ScheduledNoteEvents = BTreeMap<usize, usize>;

/// The note store an offline instrument is registered with for `events`
/// scheduled events: the live reserve, or more when the batch needs it.
///
/// Built on the control thread, ahead of the first block (ADR 0020).
pub(crate) fn offline_note_store(events: usize) -> Box<MidiNoteStore> {
    MidiNoteStore::with_capacity(events.max(MIDI_NOTE_STORE_CAPACITY))
}
