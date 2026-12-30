use super::support::engine_handle_with_live_event_producers;

use super::*;

/// [`EngineHandle::drain_engine_events`] merges two rings — output and
/// input each run their error callback on a different backend thread, so
/// one `Producer<EngineEvent>` cannot serve both (see
/// `audio_thread::PendingCapture`). An output-side event pushed first
/// must still come back before an input-side one pushed after it: the
/// merge is output-then-input, not push order across the two rings.
#[test]
fn drain_engine_events_reports_output_before_input() {
    let (mut engine, mut engine_event_tx, mut capture_event_tx) =
        engine_handle_with_live_event_producers(16);

    engine_event_tx
        .push(EngineEvent::StreamError {
            side: StreamSide::Output,
            kind: StreamErrorKind::Xrun,
        })
        .expect("an empty ring should accept the output-side event");
    capture_event_tx
        .push(EngineEvent::StreamError {
            side: StreamSide::Input,
            kind: StreamErrorKind::DeviceNotAvailable,
        })
        .expect("an empty ring should accept the input-side event");

    assert_eq!(
        engine.drain_engine_events(),
        vec![
            EngineEvent::StreamError {
                side: StreamSide::Output,
                kind: StreamErrorKind::Xrun,
            },
            EngineEvent::StreamError {
                side: StreamSide::Input,
                kind: StreamErrorKind::DeviceNotAvailable,
            },
        ],
        "the output-side event must be reported before the input-side one"
    );
}

/// A capture refusal is not on either ring — `capture_side` cannot always
/// reach a producer to push into (see its doc) — so it crosses through
/// `capture_refusal` instead: [`EngineHandle::drain_engine_events`] swaps
/// the slot back to zero on read and turns a non-zero value into one
/// trailing `Input`-side `StreamError`, after whatever the two rings
/// held. A drain that finds the slot already zero reports nothing for
/// it, so a stored refusal surfaces exactly once. Mutation: replace the
/// `self.capture_refusal.swap(0, Ordering::Relaxed)` call in
/// `drain_engine_events` with a `load` — the first drain still reports
/// the refusal, but the second drain this test also checks then repeats
/// it instead of coming back empty, and this goes red.
#[test]
fn drain_engine_events_reports_a_capture_refusal_once() {
    let (command_tx, _command_rx) = RingBuffer::new(1);
    let (_diagnostics_tx, diagnostics_reader) = active_midi_rt_diagnostics_channel();
    let (_timeline_diagnostics_tx, timeline_diagnostics_reader) =
        timeline_rt_diagnostics_channel();
    let (_graph_progress_tx, graph_progress_reader) = graph_progress_channel();
    let (_transport_position_tx, transport_position_reader) = transport_position_channel();
    let (_meter_tx, meter_reader) = meter_channel();
    let (_engine_event_tx, engine_event_rx) = engine_event_channel();
    let (_capture_event_tx, capture_event_rx) = engine_event_channel();
    let (retired_adoption_tx, _retired_adoption_rx) = std::sync::mpsc::channel();
    let capture_refusal = crate::audio_thread::new_capture_refusal_slot();
    capture_refusal.store(
        StreamErrorKind::DeviceNotAvailable.to_slot(),
        std::sync::atomic::Ordering::Relaxed,
    );

    let mut engine = engine_handle_fixture(
        command_tx,
        retired_adoption_tx,
        diagnostics_reader,
        timeline_diagnostics_reader,
        graph_progress_reader,
        transport_position_reader,
        meter_reader,
        engine_event_rx,
        capture_event_rx,
        capture_refusal,
        crate::audio_thread::new_render_liveness(),
        crate::audio_thread::new_output_stream_fault_slot(),
    )
    .unwrap();

    assert_eq!(
        engine.drain_engine_events(),
        vec![EngineEvent::StreamError {
            side: StreamSide::Input,
            kind: StreamErrorKind::DeviceNotAvailable,
        }],
        "a stored refusal is the whole of the first drain when both rings are empty"
    );
    assert!(
        engine.drain_engine_events().is_empty(),
        "the slot swaps back to zero, so a second drain reports nothing further"
    );
}
