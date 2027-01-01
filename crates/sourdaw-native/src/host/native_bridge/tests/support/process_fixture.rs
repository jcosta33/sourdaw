//! Shared process-recording fixture for audio-thread parameter delivery tests.

use super::*;

/// The parameter updates each process call was handed, one entry per call.
/// Each update is `(parameter id, value, sample offset)`.
pub(crate) type ProcessedBlocks = Arc<Mutex<Vec<Vec<(u32, f64, u32)>>>>;

/// A backend that records the parameter updates every process call is
/// handed — the only place a queued write becomes observable to the plugin.
/// One entry per call, so a write that arrives on the wrong block or not at
/// all is visible rather than merely absent from a total.
pub(crate) struct ProcessRecordingPlugin {
    processing: Arc<ProcessingGate>,
    processed: ProcessedBlocks,
    touch_ready: bool,
}

impl ProcessRecordingPlugin {
    pub(crate) fn set_touch_ready(&mut self, ready: bool) {
        self.touch_ready = ready;
    }

    fn record(&self, updates: &[HostParameterUpdate]) {
        self.processed.lock().expect("the process log").push(
            updates
                .iter()
                .map(|update| (update.param_id, update.value, update.sample_offset))
                .collect(),
        );
    }
}

impl AudioPlugin for ProcessRecordingPlugin {
    fn process(&mut self, _inputs: &[&[f32]], _outputs: &mut [&mut [f32]], _num_samples: usize) {
        self.record(&[]);
    }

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
        "process-recording-fixture"
    }
}

impl HostedPluginRuntime for ProcessRecordingPlugin {
    fn is_activated(&self) -> bool {
        true
    }

    fn accepts_live_parameter_touch(&self) -> bool {
        self.touch_ready
    }

    fn processing_gate(&self) -> Arc<ProcessingGate> {
        Arc::clone(&self.processing)
    }

    fn sync_processing_state(&mut self) {}

    fn acquire_parameter_on_audio_thread(&mut self, _param_id: u32) -> bool {
        true
    }

    fn set_transport(&mut self, _transport: HostTransport) {}

    fn process_with_parameter_updates(
        &mut self,
        _inputs: &[&[f32]],
        _outputs: &mut [&mut [f32]],
        _num_samples: usize,
        parameter_updates: &[HostParameterUpdate],
    ) {
        self.record(parameter_updates);
    }

    fn process_with_midi_and_parameters(
        &mut self,
        _inputs: &[&[f32]],
        _outputs: &mut [&mut [f32]],
        _num_samples: usize,
        _midi_events: &[HostMidiEvent],
        parameter_updates: &[HostParameterUpdate],
    ) {
        self.record(parameter_updates);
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

pub(crate) fn process_recording_slot() -> (
    HostedPluginSlot<ProcessRecordingPlugin>,
    Arc<SharedHostedPlugin<ProcessRecordingPlugin>>,
    ProcessedBlocks,
) {
    let processed = Arc::new(Mutex::new(Vec::new()));
    let shared = Arc::new(SharedHostedPlugin::new(ProcessRecordingPlugin {
        processing: Arc::new(ProcessingGate::default()),
        processed: Arc::clone(&processed),
        touch_ready: true,
    }));
    (
        HostedPluginSlot::new(Arc::clone(&shared)),
        shared,
        processed,
    )
}

pub(crate) fn render_one_block(slot: &mut HostedPluginSlot<ProcessRecordingPlugin>) {
    let mut left = [0.0f32; 8];
    let mut right = [0.0f32; 8];
    slot.process_audio(&mut left, &mut right, 8);
}
