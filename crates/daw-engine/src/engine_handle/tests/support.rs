use super::*;

/// The pre-built instance a detached-effect batch carries, built here on
/// the control side exactly as [`crate::EngineHandle::add_effect`] builds
/// its own — the rate below is the one the capture handle reports.
pub(super) fn knead_instance() -> PluginCore {
    PluginCore::builtin(BuiltinEffectType::Knead, 48_000.0).unwrap()
}

/// Overwrites whatever it is handed, so a block it never touched is
/// distinguishable from one it processed.
pub(super) struct OverwritingPlugin;

impl NativePlugin for OverwritingPlugin {
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], num_samples: usize) {
        for index in 0..num_samples {
            left[index] = 0.25;
            right[index] = 0.25;
        }
    }

    fn name(&self) -> &str {
        "overwriting-plugin"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

/// Drain everything the handle has queued and report how much there was.
pub(super) fn drained(command_rx: &mut Consumer<GraphCommand>) -> usize {
    let mut count = 0;
    while command_rx.pop().is_ok() {
        count += 1;
    }
    count
}

/// Fill the ledger with `count` registrations the cheap way: hosted
/// plugin boxes, one small allocation each. A fill through `add_effect`
/// builds a real `KneadEngine` per slot — half a megabyte of buffers — so
/// a capacity-sized fill of those is gigabytes, and the ledger counts a
/// registration identically whichever population made it. None of the
/// tests that fill this way read the instances back.
pub(super) fn fill_with_cheap_registrations(engine: &mut EngineHandle, count: usize) {
    for id in 0..count {
        engine
            .add_plugin_with_id(900_000 + id, Box::new(OverwritingPlugin))
            .expect("a registration inside the table's capacity must land");
    }
}

/// A capture handle whose diagnostics input stays live beside it.
///
/// [`engine_handle_for_command_capture`] drops the publishing end of the
/// handle's diagnostics channel, so nothing a test does can ever make
/// that handle observe anything. Here the input is handed back instead —
/// to give the scheduler through [`AudioScheduler::with_midi_rt_diagnostics`]
/// or to write directly — pairing the handle's reader with a publishing
/// side exactly as a live callback is paired.
pub(super) fn handle_with_live_diagnostics_input(
    capacity: usize,
) -> (
    EngineHandle,
    Consumer<GraphCommand>,
    Input<ActiveMidiRtDiagnosticsSnapshot>,
) {
    let (command_tx, command_rx) = RingBuffer::new(capacity);
    let (diagnostics_tx, diagnostics_reader) = active_midi_rt_diagnostics_channel();
    let (_timeline_diagnostics_tx, timeline_diagnostics_reader) =
        timeline_rt_diagnostics_channel();
    let (_graph_progress_tx, graph_progress_reader) = graph_progress_channel();
    let (_transport_position_tx, transport_position_reader) = transport_position_channel();
    let (_meter_tx, meter_reader) = meter_channel();
    let (_engine_event_tx, engine_event_rx) = engine_event_channel();
    let (_capture_event_tx, capture_event_rx) = engine_event_channel();
    let (retired_adoption_tx, _retired_adoption_rx) = std::sync::mpsc::channel();

    (
        engine_handle_fixture(
            command_tx,
            retired_adoption_tx,
            diagnostics_reader,
            timeline_diagnostics_reader,
            graph_progress_reader,
            transport_position_reader,
            meter_reader,
            engine_event_rx,
            capture_event_rx,
            crate::audio_thread::new_capture_refusal_slot(),
            crate::audio_thread::new_render_liveness(),
            crate::audio_thread::new_output_stream_fault_slot(),
        )
        .unwrap(),
        command_rx,
        diagnostics_tx,
    )
}

/// A handle whose two event producers stay live, for a test that pushes
/// onto them directly rather than through a running audio thread.
///
/// Neither [`engine_handle_for_command_capture`] nor
/// `handle_with_live_diagnostics_input` hands its event producers back —
/// both drop them, because nothing else in this module writes to either
/// ring by hand. This exists for the one test that does.
pub(super) fn engine_handle_with_live_event_producers(
    capacity: usize,
) -> (EngineHandle, Producer<EngineEvent>, Producer<EngineEvent>) {
    let (command_tx, _command_rx) = RingBuffer::new(capacity);
    let (_diagnostics_tx, diagnostics_reader) = active_midi_rt_diagnostics_channel();
    let (_timeline_diagnostics_tx, timeline_diagnostics_reader) =
        timeline_rt_diagnostics_channel();
    let (_graph_progress_tx, graph_progress_reader) = graph_progress_channel();
    let (_transport_position_tx, transport_position_reader) = transport_position_channel();
    let (_meter_tx, meter_reader) = meter_channel();
    let (engine_event_tx, engine_event_rx) = engine_event_channel();
    let (capture_event_tx, capture_event_rx) = engine_event_channel();
    let (retired_adoption_tx, _retired_adoption_rx) = std::sync::mpsc::channel();

    (
        engine_handle_fixture(
            command_tx,
            retired_adoption_tx,
            diagnostics_reader,
            timeline_diagnostics_reader,
            graph_progress_reader,
            transport_position_reader,
            meter_reader,
            engine_event_rx,
            capture_event_rx,
            crate::audio_thread::new_capture_refusal_slot(),
            crate::audio_thread::new_render_liveness(),
            crate::audio_thread::new_output_stream_fault_slot(),
        )
        .unwrap(),
        engine_event_tx,
        capture_event_tx,
    )
}
