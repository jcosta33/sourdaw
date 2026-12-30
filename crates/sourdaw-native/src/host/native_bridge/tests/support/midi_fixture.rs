//! Shared MIDI recording fixture, note builder and slot helper.

use super::*;

/// A backend that records what each note the runtime is handed carries, so
/// a field the bridge drops on the way in is visible as a wrong figure
/// rather than as a missing note.
pub(crate) struct MidiRecordingPlugin {
    pub(super) processing: Arc<ProcessingGate>,
    pub(super) notes: Arc<Mutex<Vec<RecordedNote>>>,
}

/// Every field the bridge copies out of an engine event, in the order the
/// host type declares them: note, velocity, channel, note-on, frame
/// offset. A field the packing crossed with another is a wrong figure
/// here rather than a note that still arrives.
pub(crate) type RecordedNote = (u8, u8, i16, bool, u32);

pub(crate) type RecordedNotes = Arc<Mutex<Vec<RecordedNote>>>;

impl AudioPlugin for MidiRecordingPlugin {
    fn process(&mut self, _inputs: &[&[f32]], _outputs: &mut [&mut [f32]], _num_samples: usize) {}

    fn set_parameter(&mut self, _param_id: u32, _value: f64) {}

    fn get_parameters(&self) -> Vec<PluginParameter> {
        Vec::new()
    }

    fn get_state(&self) -> Result<Vec<u8>, PluginError> {
        Ok(Vec::new())
    }

    fn set_state(&mut self, _state: &[u8]) -> Result<(), PluginError> {
        Ok(())
    }

    fn get_name(&self) -> &str {
        "midi-recording-fixture"
    }
}

impl HostedPluginRuntime for MidiRecordingPlugin {
    fn is_activated(&self) -> bool {
        true
    }

    fn processing_gate(&self) -> Arc<ProcessingGate> {
        Arc::clone(&self.processing)
    }

    fn sync_processing_state(&mut self) {}

    fn set_transport(&mut self, _transport: HostTransport) {}

    fn process_with_parameter_updates(
        &mut self,
        _inputs: &[&[f32]],
        _outputs: &mut [&mut [f32]],
        _num_samples: usize,
        _parameter_updates: &[HostParameterUpdate],
    ) {
    }

    fn process_with_midi_and_parameters(
        &mut self,
        _inputs: &[&[f32]],
        _outputs: &mut [&mut [f32]],
        _num_samples: usize,
        midi_events: &[HostMidiEvent],
        _parameter_updates: &[HostParameterUpdate],
    ) {
        self.notes
            .lock()
            .expect("the note log")
            .extend(midi_events.iter().map(|event| {
                (
                    event.note,
                    event.velocity,
                    event.channel,
                    event.is_note_on,
                    event.frame_offset,
                )
            }));
    }

    fn apply_host_parameter_write_to_editor(&mut self, _param_id: u32, _value: f64) {}

    fn poll_latency_change(&mut self) -> Result<Option<u32>, PluginError> {
        Ok(None)
    }

    fn latency_ms(&self) -> f64 {
        0.0
    }

    fn latency_samples(&self) -> u32 {
        0
    }

    fn tail_samples(&self) -> u32 {
        0
    }
}

/// One note as the engine stamps it for a block. Every field the bridge
/// copies takes a value of its own, so a packing that read one field into
/// another shows up as a wrong figure rather than as a note that happens
/// to match.
pub(crate) fn engine_note(
    note: u8,
    velocity: u8,
    channel: i16,
    is_note_on: bool,
    frame_offset: u32,
) -> MidiNoteEvent {
    MidiNoteEvent {
        note,
        velocity,
        channel,
        is_note_on,
        frame_offset,
        probability_cutoff: u64::from(u32::MAX) + 1,
        project_probability_seed: 0,
        clip_id_hash: 0,
        event_id_hash: 0,
        absolute_occurrence_index: 0,
        articulation_id: None,
        message: MidiChannelMessage::Note,
        voice_id: None,
    }
}

/// A slot over a fixture that records what each note it is handed carries.
pub(crate) fn recording_slot() -> (
    HostedPluginSlot<MidiRecordingPlugin>,
    Arc<Mutex<Vec<RecordedNote>>>,
) {
    let notes = Arc::new(Mutex::new(Vec::new()));
    let shared = Arc::new(SharedHostedPlugin::new(MidiRecordingPlugin {
        processing: Arc::new(ProcessingGate::default()),
        notes: Arc::clone(&notes),
    }));
    (HostedPluginSlot::new(shared), notes)
}
