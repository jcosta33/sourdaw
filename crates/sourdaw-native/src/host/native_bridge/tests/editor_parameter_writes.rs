//! Host parameter writes reaching a separate plugin editor and state restore invalidation.

use super::*;

/// A backend that records what the runtime owner asked of its editor and
/// tracks controller-side parameter state across `set_state`,
/// `apply_host_parameter_write_to_editor`, and `get_parameters`.
///
/// A real VST3 controller is a separate COM object and cannot be built
/// without a plugin binary, so what is faked here is the backend — the seam
/// the owner drives is the production one.
struct EditorRecordingPlugin {
    name: String,
    processing: Arc<ProcessingGate>,
    editor_writes: Arc<Mutex<Vec<(u32, f64)>>>,
    editor_parameters: Vec<PluginParameter>,
    refuse_set_state: bool,
}

impl AudioPlugin for EditorRecordingPlugin {
    fn process(&mut self, _inputs: &[&[f32]], _outputs: &mut [&mut [f32]], _num_samples: usize) {}

    fn set_parameter(&mut self, _param_id: u32, _value: f64) {}

    fn get_parameters(&self) -> Vec<PluginParameter> {
        self.editor_parameters.clone()
    }

    fn get_state(&self) -> Result<Vec<u8>, PluginError> {
        Ok(Vec::new())
    }

    fn set_state(&mut self, state: &[u8]) -> Result<(), PluginError> {
        if self.refuse_set_state {
            return Err(PluginError::Vst3(
                daw_plugin_host::vst3_wrapper::Vst3Error::ProcessorStateRefused {
                    name: self.name.clone(),
                },
            ));
        }
        for entry in state.as_chunks::<12>().0 {
            let param_id = u32::from_le_bytes([entry[0], entry[1], entry[2], entry[3]]);
            let value = f64::from_le_bytes([
                entry[4], entry[5], entry[6], entry[7], entry[8], entry[9], entry[10], entry[11],
            ]);
            if let Some(parameter) = self
                .editor_parameters
                .iter_mut()
                .find(|parameter| parameter.id == param_id)
            {
                parameter.value = value;
            }
        }
        Ok(())
    }

    fn get_name(&self) -> &str {
        &self.name
    }
}

impl HostedPluginRuntime for EditorRecordingPlugin {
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
        _midi_events: &[HostMidiEvent],
        _parameter_updates: &[HostParameterUpdate],
    ) {
    }

    fn apply_host_parameter_write_to_editor(&mut self, param_id: u32, value: f64) {
        self.editor_writes
            .lock()
            .expect("editor write log")
            .push((param_id, value));
        if let Some(parameter) = self
            .editor_parameters
            .iter_mut()
            .find(|parameter| parameter.id == param_id)
        {
            parameter.value = value;
        }
    }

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

/// The `(parameter id, value)` writes a recording plugin has received.
type ParameterWrites = Arc<Mutex<Vec<(u32, f64)>>>;

fn encode_editor_state_chunk(values: &[(u32, f64)]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(values.len() * 12);
    for &(param_id, value) in values {
        bytes.extend_from_slice(&param_id.to_le_bytes());
        bytes.extend_from_slice(&value.to_le_bytes());
    }
    bytes
}

fn editor_recording_plugin_with_state(
    initial_params: &[(u32, f64)],
    refuse_set_state: bool,
) -> (SharedHostedPlugin<EditorRecordingPlugin>, ParameterWrites) {
    let editor_writes = Arc::new(Mutex::new(Vec::new()));
    let editor_parameters = initial_params
        .iter()
        .map(|&(id, value)| PluginParameter {
            id,
            name: format!("param-{id}"),
            value,
            default_value: 0.0,
            min_value: 0.0,
            max_value: 1.0,
            unit: None,
            is_automatable: true,
            display_text: None,
            step_count: 0,
            is_list: false,
            is_read_only: false,
        })
        .collect();
    let shared = SharedHostedPlugin::new(EditorRecordingPlugin {
        name: "fixture".to_string(),
        processing: Arc::new(ProcessingGate::default()),
        editor_writes: Arc::clone(&editor_writes),
        editor_parameters,
        refuse_set_state,
    });
    (shared, editor_writes)
}

fn editor_recording_plugin() -> (SharedHostedPlugin<EditorRecordingPlugin>, ParameterWrites) {
    editor_recording_plugin_with_state(&[], false)
}

/// A host-side parameter write reaches the processor through the audio
/// thread's own queue, which a format whose editor is a separate object
/// never sees. A write that stops at that queue leaves the plugin's own knob
/// showing the value the user moved away from.
#[test]
fn a_host_parameter_write_is_shown_to_the_plugins_editor() {
    let (shared, editor_writes) = editor_recording_plugin();

    shared
        .enqueue_parameter(7, 0.25)
        .expect("the pending queue has room");

    assert_eq!(
        *editor_writes.lock().expect("editor write log"),
        vec![(7, 0.25)]
    );
}

/// The editor's copy is a queue, not a direct call, so a write that arrives
/// while the audio thread holds the access seam is delivered by the next
/// control visit rather than dropped.
#[test]
fn a_write_made_while_the_audio_thread_holds_the_seam_reaches_the_editor_later() {
    let (shared, editor_writes) = editor_recording_plugin();

    shared
        .with_process(|_, _| {
            // Inside the audio-thread claim: the control path cannot enter
            // the wrapper, which is exactly the race the queue exists for.
            shared
                .enqueue_parameter(3, 0.5)
                .expect("the pending queue has room");
        })
        .expect("an activated instance is processed");

    assert!(
        editor_writes.lock().expect("editor write log").is_empty(),
        "the control path entered the wrapper while the audio thread held it"
    );

    shared
        .poll_parameters(Duration::from_millis(50))
        .expect("the control path visits the plugin");

    assert_eq!(
        *editor_writes.lock().expect("editor write log"),
        vec![(3, 0.5)]
    );
}

/// Restoring a plugin state chunk invalidates queued host writes for both
/// the processor and the editor. If `editor_parameter_writes` is left
/// behind, the next `poll_parameters` replays the stale pre-restore write
/// into the editor controller and immediately polls that stale value back,
/// reverting the editor UI and Sourdaw's parameter cache while DSP keeps
/// the restored state.
#[test]
fn state_restore_clears_queued_editor_parameter_writes_before_poll() {
    let (shared, editor_writes) = editor_recording_plugin_with_state(&[(3, 0.2), (7, 0.6)], false);

    shared
        .with_process(|_, _| {
            shared
                .enqueue_parameter(3, 0.9)
                .expect("the pending queue has room");
        })
        .expect("an activated instance is processed");

    assert!(
        editor_writes.lock().expect("editor write log").is_empty(),
        "the pre-restore write must remain queued while the audio thread holds the seam"
    );

    let restored_chunk = encode_editor_state_chunk(&[(3, 0.4), (7, 0.6)]);
    let restored_params = shared
        .set_state_invalidating_pending_parameters(
            Duration::from_millis(50),
            &restored_chunk,
            || true,
        )
        .expect("state restore succeeds")
        .expect("the restore is admitted");
    assert_eq!(
        restored_params
            .iter()
            .map(|parameter| (parameter.id, parameter.value))
            .collect::<Vec<_>>(),
        vec![(3, 0.4), (7, 0.6)]
    );
    assert!(
        !shared.has_pending_parameter_writes(),
        "state restore must clear pending processor writes"
    );

    let polled = shared
        .poll_parameters(Duration::from_millis(50))
        .expect("poll succeeds after state restore")
        .expect("no pending processor writes remain to suppress the poll");

    assert!(
        editor_writes.lock().expect("editor write log").is_empty(),
        "stale pre-restore write must never be replayed to the editor on poll"
    );
    assert_eq!(
        polled
            .iter()
            .map(|parameter| (parameter.id, parameter.value))
            .collect::<Vec<_>>(),
        vec![(3, 0.4), (7, 0.6)],
        "polled parameters must reflect the restored state rather than the stale pre-restore write"
    );
}

/// A subsequent `enqueue_parameter` for an unrelated parameter also drains
/// `editor_parameter_writes`; restoring state beforehand must ensure only
/// the new post-restore write reaches the editor, never the invalidated
/// pre-restore write.
#[test]
fn state_restore_prevents_stale_editor_write_replay_on_subsequent_enqueue() {
    let (shared, editor_writes) = editor_recording_plugin_with_state(&[(3, 0.2), (7, 0.6)], false);

    shared
        .with_process(|_, _| {
            shared
                .enqueue_parameter(3, 0.9)
                .expect("the pending queue has room");
        })
        .expect("an activated instance is processed");

    let restored_chunk = encode_editor_state_chunk(&[(3, 0.4), (7, 0.6)]);
    shared
        .set_state_invalidating_pending_parameters(
            Duration::from_millis(50),
            &restored_chunk,
            || true,
        )
        .expect("state restore succeeds")
        .expect("the restore is admitted");

    shared
        .enqueue_parameter(7, 0.15)
        .expect("subsequent parameter write succeeds");

    assert_eq!(
        *editor_writes.lock().expect("editor write log"),
        vec![(7, 0.15)],
        "only the post-restore write for param 7 may reach the editor"
    );

    // Drain the post-restore processor write so `poll_parameters` reports
    // the controller state and verify param 3 still holds the restored value.
    let mut scratch = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    shared
        .with_process(|_, pending| {
            let _ = drain_pending_parameters_for_process(pending, &mut scratch);
        })
        .expect("an activated instance is processed");

    let polled = shared
        .poll_parameters(Duration::from_millis(50))
        .expect("poll succeeds")
        .expect("processor queue drained");
    assert_eq!(
        polled
            .iter()
            .map(|parameter| (parameter.id, parameter.value))
            .collect::<Vec<_>>(),
        vec![(3, 0.4), (7, 0.15)]
    );
}

/// Control case: clearing `editor_parameter_writes` on state restore only
/// invalidates writes that predated the restore. A write enqueued while the
/// audio seam is held *after* state restore must still be delivered to the
/// editor on the next `poll_parameters`.
#[test]
fn a_write_enqueued_after_state_restore_reaches_the_editor_on_poll() {
    let (shared, editor_writes) = editor_recording_plugin_with_state(&[(3, 0.2)], false);

    shared
        .with_process(|_, _| {
            shared
                .enqueue_parameter(3, 0.9)
                .expect("pre-restore write queues");
        })
        .expect("an activated instance is processed");

    let restored_chunk = encode_editor_state_chunk(&[(3, 0.4)]);
    shared
        .set_state_invalidating_pending_parameters(
            Duration::from_millis(50),
            &restored_chunk,
            || true,
        )
        .expect("state restore succeeds")
        .expect("the restore is admitted");

    shared
        .with_process(|_, _| {
            shared
                .enqueue_parameter(3, 0.75)
                .expect("post-restore write queues");
        })
        .expect("an activated instance is processed");

    assert!(
        editor_writes.lock().expect("editor write log").is_empty(),
        "post-restore write stays queued while the audio seam is held"
    );

    let mut scratch = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    shared
        .with_process(|_, pending| {
            let count = drain_pending_parameters_for_process(pending, &mut scratch);
            assert_eq!(count, 1);
            assert_eq!(scratch[0].param_id, 3);
            assert_eq!(scratch[0].value, 0.75);
        })
        .expect("an activated instance is processed");

    let polled = shared
        .poll_parameters(Duration::from_millis(50))
        .expect("poll succeeds")
        .expect("processor queue drained");

    assert_eq!(
        *editor_writes.lock().expect("editor write log"),
        vec![(3, 0.75)],
        "post-restore write must be delivered to the editor on poll"
    );
    assert_eq!(
        polled
            .iter()
            .map(|parameter| (parameter.id, parameter.value))
            .collect::<Vec<_>>(),
        vec![(3, 0.75)]
    );
}

/// Error path: when `plugin.set_state` fails, the plugin is still running
/// the previous state, so neither `pending_parameters` nor
/// `editor_parameter_writes` may be dropped.
#[test]
fn failed_state_restore_preserves_pending_and_editor_parameter_writes() {
    let (shared, editor_writes) = editor_recording_plugin_with_state(&[(3, 0.2)], true);

    shared
        .with_process(|_, _| {
            shared
                .enqueue_parameter(3, 0.85)
                .expect("the pending queue has room");
        })
        .expect("an activated instance is processed");

    let rejected_chunk = encode_editor_state_chunk(&[(3, 0.4)]);
    let error = shared
        .set_state_invalidating_pending_parameters(
            Duration::from_millis(50),
            &rejected_chunk,
            || true,
        )
        .expect_err("refused state restore must return an error");
    assert!(
        matches!(
            error,
            PluginControlError::Operation(PluginError::Vst3(
                daw_plugin_host::vst3_wrapper::Vst3Error::ProcessorStateRefused { .. }
            ))
        ),
        "unexpected error variant: {error:?}"
    );

    assert!(
        shared.has_pending_parameter_writes(),
        "failed state restore must keep pending processor writes"
    );
    let mut scratch = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    shared
        .with_process(|_, pending| {
            let count = drain_pending_parameters_for_process(pending, &mut scratch);
            assert_eq!(count, 1);
            assert_eq!(scratch[0].param_id, 3);
            assert_eq!(scratch[0].value, 0.85);
        })
        .expect("an activated instance is processed");

    let polled = shared
        .poll_parameters(Duration::from_millis(50))
        .expect("poll succeeds after processor drain")
        .expect("processor queue drained");

    assert_eq!(
        *editor_writes.lock().expect("editor write log"),
        vec![(3, 0.85)],
        "failed state restore must keep queued editor writes"
    );
    assert_eq!(
        polled
            .iter()
            .map(|parameter| (parameter.id, parameter.value))
            .collect::<Vec<_>>(),
        vec![(3, 0.85)]
    );
}
