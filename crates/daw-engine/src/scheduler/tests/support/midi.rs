//! Shared test support.

// @generated-imports-begin
use std::any::Any;
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::sync::Mutex;

use super::graphs::insert_track_generator;
use super::graphs::track_with_constant_clip;
use super::harness::note_on;
use super::harness::Harness;
use super::recording_plugins::AddressedNote;
use super::recording_plugins::FrameRecordingInstrument;
use super::recording_plugins::RecordedNote;
use crate::midi::diagnostics::ActiveMidiRtDiagnosticsSnapshot;
use crate::midi::note_store::TimedMidiNote;
use crate::plugin_slot::MidiNoteEvent;
use crate::plugin_slot::NativePlugin;
use crate::plugin_slot::TransportState;
use crate::scheduler::commands::protocol::GraphCommand;
// @generated-imports-end

/// A note the control thread stamps for one timeline frame.
pub(in crate::scheduler) fn timed_note(at_frame: u64, note: u8) -> TimedMidiNote {
    TimedMidiNote {
        at_frame,
        event: note_on(note),
    }
}

/// The command a control thread ships for a run of notes: one note-on per
/// frame named, in the order they are named.
pub(in crate::scheduler) fn schedule_notes(plugin_id: usize, frames: &[u64]) -> GraphCommand {
    let notes: Vec<TimedMidiNote> = frames.iter().map(|frame| timed_note(*frame, 60)).collect();
    GraphCommand::ScheduleMidiNotes {
        plugin_id,
        notes: notes.into(),
    }
}

/// The same command for a phrase that names its own notes and releases:
/// `(frame, note, is_note_on)`, already in the frame order the store keeps.
pub(in crate::scheduler) fn schedule_phrase(
    plugin_id: usize,
    events: &[(u64, u8, bool)],
) -> GraphCommand {
    let notes: Vec<TimedMidiNote> = events
        .iter()
        .map(|(frame, note, is_note_on)| {
            let mut timed = timed_note(*frame, *note);
            timed.event.is_note_on = *is_note_on;
            timed
        })
        .collect();
    GraphCommand::ScheduleMidiNotes {
        plugin_id,
        notes: notes.into(),
    }
}

/// The batch as a producer authored it, put in order by the same
/// control-side step [`crate::EngineHandle::schedule_midi_notes`] takes —
/// which is what a scheduler test drives when the authoring order is the
/// thing under test.
pub(in crate::scheduler) fn schedule_authored(
    plugin_id: usize,
    events: &[(u64, u8)],
) -> GraphCommand {
    let mut notes: Vec<TimedMidiNote> = events
        .iter()
        .map(|(frame, note)| timed_note(*frame, *note))
        .collect();
    notes.sort_by_key(|note| note.at_frame);
    GraphCommand::ScheduleMidiNotes {
        plugin_id,
        notes: notes.into(),
    }
}

/// What an instrument received, without the channel each note was
/// addressed to — the reading nearly every assertion here wants.
pub(in crate::scheduler) fn received_notes(
    received: &Arc<Mutex<Vec<AddressedNote>>>,
) -> Vec<RecordedNote> {
    received_addressed_notes(received)
        .into_iter()
        .map(|(frame, note, _, is_note_on)| (frame, note, is_note_on))
        .collect()
}

/// The same log with the channel kept, for the assertions that turn on the
/// address a release names.
pub(in crate::scheduler) fn received_addressed_notes(
    received: &Arc<Mutex<Vec<AddressedNote>>>,
) -> Vec<AddressedNote> {
    received.lock().expect("the received note log").clone()
}

pub(in crate::scheduler) fn received_frames(received: &Arc<Mutex<Vec<AddressedNote>>>) -> Vec<u64> {
    received_notes(received)
        .iter()
        .map(|(frame, _, _)| *frame)
        .collect()
}

pub(in crate::scheduler) fn midi_diagnostics(harness: &Harness) -> ActiveMidiRtDiagnosticsSnapshot {
    harness.scheduler.midi_rt_diagnostics.snapshot()
}

/// How many notes the graph is holding for one plugin, read from the
/// effect table itself.
///
/// A refusal that kept a prefix is invisible from outside the engine until
/// some later block renders the frames it kept, which may be never.
pub(in crate::scheduler) fn stored_note_count(harness: &Harness, plugin_id: usize) -> usize {
    harness
        .scheduler
        .effects
        .iter()
        .find(|effect| effect.id == plugin_id)
        .and_then(|effect| effect.midi_notes.as_ref())
        .map_or(0, |store| store.entries().len())
}

/// A playing track carrying a [`FrameRecordingInstrument`], spliced the
/// way a hosted instrument arrives.
pub(in crate::scheduler) fn track_with_recording_instrument(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
) -> Arc<Mutex<Vec<AddressedNote>>> {
    const CLIP_FRAMES: usize = 8_192;

    track_with_constant_clip(harness, track_id, track_id + 100, 1.0, CLIP_FRAMES);
    let (instrument, received) = FrameRecordingInstrument::with_log();
    insert_track_generator(harness, track_id, effect_id, instrument, 0);
    received
}

/// The channel the live notes below sound on. Not the default, so a
/// release that lost the address its note-on was held under is visible
/// rather than landing on channel zero by luck.
pub(in crate::scheduler) const LIVE_CHANNEL: i16 = 5;

/// One note as a keyboard hands it over: no timeline position, and a
/// channel of its own.
pub(in crate::scheduler) fn live_note_on(note: u8) -> MidiNoteEvent {
    MidiNoteEvent {
        channel: LIVE_CHANNEL,
        voice_id: None,
        ..note_on(note)
    }
}

/// The player letting that key go.
pub(in crate::scheduler) fn live_note_off(note: u8) -> MidiNoteEvent {
    MidiNoteEvent {
        is_note_on: false,
        voice_id: None,
        ..live_note_on(note)
    }
}

/// A hosted plugin that records the transport every process call carries,
/// and whether any block reached it through the audio-only path.
pub(in crate::scheduler) struct TransportRecordingPlugin {
    pub(in crate::scheduler) transports: Arc<Mutex<Vec<RecordedTransport>>>,
    pub(in crate::scheduler) audio_only_calls: Arc<AtomicUsize>,
}

pub(in crate::scheduler) type SharedTransports = Arc<Mutex<Vec<RecordedTransport>>>;

/// The transport facts the assertion reads, at a precision that compares.
#[derive(Clone, Copy, PartialEq, Debug)]
pub(in crate::scheduler) struct RecordedTransport {
    pub(in crate::scheduler) num_samples: usize,
    pub(in crate::scheduler) tempo: f64,
    pub(in crate::scheduler) is_playing: bool,
    pub(in crate::scheduler) song_pos_seconds: f64,
    pub(in crate::scheduler) song_pos_beats: f64,
}

impl RecordedTransport {
    pub(in crate::scheduler) fn of(state: &TransportState, num_samples: usize) -> Self {
        Self {
            num_samples,
            tempo: state.tempo,
            is_playing: state.is_playing,
            song_pos_seconds: state.song_pos_seconds,
            song_pos_beats: state.song_pos_beats,
        }
    }
}

impl NativePlugin for TransportRecordingPlugin {
    fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], _num_samples: usize) {
        self.audio_only_calls.fetch_add(1, Ordering::Relaxed);
    }

    fn process_with_events(
        &mut self,
        _left: &mut [f32],
        _right: &mut [f32],
        num_samples: usize,
        _midi_events: &[MidiNoteEvent],
        transport: &TransportState,
    ) {
        self.transports
            .lock()
            .expect("the transport log")
            .push(RecordedTransport::of(transport, num_samples));
    }

    fn name(&self) -> &str {
        "transport-recording-plugin"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}
