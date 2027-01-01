use super::chain::{MidiFx, MidiFxParam};
use super::event_buffer::MidiEventBuffer;
use super::probability::{avalanche, mix_u32, FNV_OFFSET_BASIS, PROBABILITY_CUTOFF_RANGE};
use crate::midi::channel_message_shedding::shed_channel_messages_for_room;
use crate::midi::diagnostics::ActiveMidiRtDiagnostics;
use crate::plugin_slot::{MidiChannelMessage, MidiNoteEvent, TransportState};

/// The most events one arpeggiator step emits: the last step's note-off and
/// this step's note-on.
const ARP_STEP_EVENTS: usize = 2;

pub enum ArpMode {
    Up,
    Down,
    UpDown,
    Random,
}

pub(super) const ARPEGGIATOR_ACTIVE_NOTE_CAPACITY: usize = 16;
pub const ARPEGGIATOR_MIN_RATE_BEATS: f64 = 1.0 / 64.0;
pub const ARPEGGIATOR_MAX_RATE_BEATS: f64 = 16.0;
pub const ARPEGGIATOR_MAX_OCTAVE_RANGE: u8 = 4;

#[derive(Clone, Copy)]
struct ActiveNote {
    note: u8,
    velocity: u8,
    channel: i16,
    /// The articulation the key was struck with, carried so the steps this
    /// note is arpeggiated into sound the same way the note itself would.
    articulation_id: Option<u16>,
}

pub(super) struct ActiveNoteBuffer {
    notes: [ActiveNote; ARPEGGIATOR_ACTIVE_NOTE_CAPACITY],
    len: usize,
}

impl ActiveNoteBuffer {
    fn new() -> Self {
        Self {
            notes: [ActiveNote {
                note: 0,
                velocity: 0,
                channel: 0,
                articulation_id: None,
            }; ARPEGGIATOR_ACTIVE_NOTE_CAPACITY],
            len: 0,
        }
    }

    #[cfg(test)]
    pub(super) fn capacity(&self) -> usize {
        ARPEGGIATOR_ACTIVE_NOTE_CAPACITY
    }

    pub(super) fn len(&self) -> usize {
        self.len
    }

    fn is_empty(&self) -> bool {
        self.len == 0
    }

    pub(super) fn contains(&self, note: &u8) -> bool {
        self.notes[..self.len].iter().any(|held| held.note == *note)
    }

    fn get(&self, index: usize) -> Option<ActiveNote> {
        if index >= self.len {
            return None;
        }

        Some(self.notes[index])
    }

    fn try_insert_sorted(&mut self, entry: ActiveNote) -> bool {
        if self.contains(&entry.note) {
            return true;
        }

        if self.len >= ARPEGGIATOR_ACTIVE_NOTE_CAPACITY {
            return false;
        }

        let mut insert_index = 0;
        while insert_index < self.len && self.notes[insert_index].note < entry.note {
            insert_index += 1;
        }

        let mut shift_index = self.len;
        while shift_index > insert_index {
            self.notes[shift_index] = self.notes[shift_index - 1];
            shift_index -= 1;
        }

        self.notes[insert_index] = entry;
        self.len += 1;
        true
    }

    fn remove(&mut self, note: u8) {
        let mut remove_index = None;

        for index in 0..self.len {
            if self.notes[index].note == note {
                remove_index = Some(index);
                break;
            }
        }

        if let Some(start_index) = remove_index {
            for index in start_index..self.len.saturating_sub(1) {
                self.notes[index] = self.notes[index + 1];
            }
            self.len -= 1;
        }
    }
}

/// Where a frame-0 strike goes: after every event on frame 0.
fn first_index_past_frame_zero(events: &MidiEventBuffer) -> usize {
    events
        .iter()
        .position(|event| event.frame_offset > 0)
        .unwrap_or(events.len())
}

/// The pitch the arpeggiator most recently sounded and has not yet released.
#[derive(Clone, Copy)]
struct SoundingNote {
    note: u8,
    channel: i16,
}

pub struct Arpeggiator {
    pub mode: ArpMode,
    pub rate_beats: f64,
    pub octave_range: u8,
    pub(super) active_notes: ActiveNoteBuffer,
    sounding: Option<SoundingNote>,
    steps_emitted: u64,
    last_beat_step: f64,
}

impl Default for Arpeggiator {
    fn default() -> Self {
        Self {
            mode: ArpMode::Up,
            rate_beats: 0.25, // 1/16th note
            octave_range: 1,
            active_notes: ActiveNoteBuffer::new(),
            sounding: None,
            steps_emitted: 0,
            last_beat_step: -1.0,
        }
    }
}

impl Arpeggiator {
    /// Map the running step counter to an index into the octave-expanded
    /// pattern. Every mode starts at its natural endpoint (Up and UpDown at
    /// the lowest note, Down at the highest) on the first step after a reset.
    fn pattern_index(&self, pattern_len: usize) -> usize {
        let step = self.steps_emitted as usize;
        match self.mode {
            ArpMode::Up => step % pattern_len,
            ArpMode::Down => pattern_len - 1 - (step % pattern_len),
            ArpMode::UpDown => {
                if pattern_len == 1 {
                    return 0;
                }
                // Classic up-down without repeating the endpoints.
                let cycle = pattern_len * 2 - 2;
                let position = step % cycle;
                if position < pattern_len {
                    position
                } else {
                    cycle - position
                }
            }
            // Deterministic by design: renders and automation replay
            // identically, but the avalanche hash removes the audible
            // fixed-stride cycling of a plain modulo sequence.
            ArpMode::Random => {
                avalanche(mix_u32(FNV_OFFSET_BASIS, self.steps_emitted as u32)) as usize
                    % pattern_len
            }
        }
    }

    /// Release the step still sounding. The record is cleared only once its
    /// note-off has room: a refused release keeps the key owed, so the next
    /// block releases it rather than leaving it hung.
    fn release_sounding(
        &mut self,
        events: &mut MidiEventBuffer,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) {
        let Some(sounding) = self.sounding else {
            return;
        };
        let released = events.try_insert(
            0,
            MidiNoteEvent {
                note: sounding.note,
                velocity: 0,
                channel: sounding.channel,
                is_note_on: false,
                probability_cutoff: PROBABILITY_CUTOFF_RANGE,
                project_probability_seed: 0,
                clip_id_hash: 0,
                event_id_hash: 0,
                absolute_occurrence_index: 0,
                frame_offset: 0,
                // A release addresses the key the step sounded on; nothing
                // about it selects a sound.
                articulation_id: None,
                message: MidiChannelMessage::Note,
                voice_id: None,
            },
        );
        if released {
            self.sounding = None;
        } else {
            diagnostics.record_scheduler_event_buffer_overflow(1);
        }
    }
}

#[cfg(test)]
impl Arpeggiator {
    pub(crate) fn active_note_count(&self) -> usize {
        self.active_notes.len()
    }

    pub(crate) fn contains_active_note(&self, note: u8) -> bool {
        self.active_notes.contains(&note)
    }
}

impl MidiFx for Arpeggiator {
    fn process_midi(
        &mut self,
        events: &mut MidiEventBuffer,
        transport: &TransportState,
        sample_rate: f32,
        num_samples: usize,
    ) {
        let mut diagnostics = ActiveMidiRtDiagnostics::new();
        self.process_midi_with_diagnostics(
            events,
            transport,
            sample_rate,
            num_samples,
            &mut diagnostics,
        );
    }

    fn process_midi_with_diagnostics(
        &mut self,
        events: &mut MidiEventBuffer,
        transport: &TransportState,
        _sample_rate: f32,
        _num_samples: usize,
        diagnostics: &mut ActiveMidiRtDiagnostics,
    ) {
        // 1. Maintain active note list from incoming events
        for event in events.iter() {
            if !event.is_note() {
                continue;
            }
            if event.is_note_on {
                // Drop the newest active note when the fixed tracking buffer is full.
                if !self.active_notes.try_insert_sorted(ActiveNote {
                    note: event.note,
                    velocity: event.velocity,
                    channel: event.channel,
                    articulation_id: event.articulation_id,
                }) {
                    diagnostics.record_arpeggiator_active_note_exhaustion(1);
                }
            } else {
                self.active_notes.remove(event.note);
            }
        }

        // Suppress the input keys from the instrument; the arp's own steps
        // replace them. Channel messages pass through on the frame they were
        // written for — a pedal or a wheel under an arpeggio still reaches the
        // instrument on its own sample. A step sounds on frame 0: its release
        // goes at the very head and its strike after every frame-0 message, so
        // the block stays in non-decreasing time and one sample reads release,
        // controller, strike.
        events.retain_mut(|event| !event.is_note());
        // A step owes at most a note-off and a note-on; a block full of
        // controller moves gives up superseded values for them, never a key.
        let shed = shed_channel_messages_for_room(events, ARP_STEP_EVENTS);
        diagnostics.record_scheduler_event_buffer_overflow(shed as u64);

        if self.active_notes.is_empty() {
            // The chord was released: silence whatever the arp left sounding
            // before dropping back to idle.
            self.release_sounding(events, diagnostics);
            self.reset_stepping();
            return;
        }

        if !transport.is_playing {
            // The transport clock is the arp's only clock; while it is stopped
            // no new step can be timed, so hold nothing over.
            self.release_sounding(events, diagnostics);
            self.reset_stepping();
            return;
        }

        // 2. Determine if it's time for a new step
        let beat = transport.song_pos_beats;
        let step_beat = (beat / self.rate_beats).floor();

        // A backwards move is a loop wrap or relocate: retrigger immediately
        // instead of stalling until the playhead passes its old position.
        if step_beat != self.last_beat_step {
            self.last_beat_step = step_beat;

            // 3. Select the note for this step from the octave-expanded pattern
            let octave_count =
                usize::from(self.octave_range.clamp(1, ARPEGGIATOR_MAX_OCTAVE_RANGE));
            let pattern_len = self.active_notes.len() * octave_count;
            let index = self.pattern_index(pattern_len);
            let octave = (index / self.active_notes.len()) as u8;
            let Some(held) = self.active_notes.get(index % self.active_notes.len()) else {
                return;
            };
            let pitch = held.note.saturating_add(octave * 12).min(127);

            // 4. Replace the previous step's note with this one
            self.release_sounding(events, diagnostics);
            let struck = events.try_insert(
                first_index_past_frame_zero(events),
                MidiNoteEvent {
                    note: pitch,
                    velocity: held.velocity,
                    channel: held.channel,
                    is_note_on: true,
                    probability_cutoff: PROBABILITY_CUTOFF_RANGE,
                    project_probability_seed: 0,
                    clip_id_hash: 0,
                    event_id_hash: 0,
                    absolute_occurrence_index: 0,
                    frame_offset: 0,
                    // The held key's own, so a step sounds the articulation the
                    // musician played the chord with rather than falling back on
                    // whatever the instrument last stood on.
                    articulation_id: held.articulation_id,
                    message: MidiChannelMessage::Note,
                    voice_id: None,
                },
            );
            if !struck {
                diagnostics.record_scheduler_event_buffer_overflow(1);
                return;
            }
            self.sounding = Some(SoundingNote {
                note: pitch,
                channel: held.channel,
            });
            self.steps_emitted += 1;
        }
    }

    fn set_param(&mut self, param: MidiFxParam, value: f32) {
        match param {
            MidiFxParam::RateBeats => {
                // The step timer divides by this every block; zero, negative
                // and non-finite rates must never reach it.
                let rate = f64::from(value);
                self.rate_beats = if rate.is_finite() {
                    rate.clamp(ARPEGGIATOR_MIN_RATE_BEATS, ARPEGGIATOR_MAX_RATE_BEATS)
                } else {
                    self.rate_beats
                };
            }
            MidiFxParam::ArpMode => {
                self.mode = match value as i32 {
                    0 => ArpMode::Up,
                    1 => ArpMode::Down,
                    2 => ArpMode::UpDown,
                    _ => ArpMode::Random,
                };
            }
            MidiFxParam::OctaveRange => {
                self.octave_range = if value.is_finite() {
                    (value as i32).clamp(1, i32::from(ARPEGGIATOR_MAX_OCTAVE_RANGE)) as u8
                } else {
                    self.octave_range
                };
            }
            _ => {}
        }
    }

    fn reset(&mut self) {
        self.reset_stepping();
        self.sounding = None;
    }
}

impl Arpeggiator {
    fn reset_stepping(&mut self) {
        self.steps_emitted = 0;
        self.last_beat_step = -1.0;
    }
}
