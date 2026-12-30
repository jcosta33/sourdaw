use super::super::capture::capture_feed_channel;
use super::super::liveness::spawn_render_stall_watch;
use super::super::stream::stream_error_sink;
use super::*;
use crate::engine_events::{engine_event_channel, EngineEvent, StreamErrorKind, StreamSide};
use crate::midi::diagnostics::active_midi_rt_diagnostics_channel;
use crate::plugin_slot::TransportState;
use crate::scheduler::{
    graph_progress_channel, meter_channel, transport_position_channel, AudioScheduler, GraphCommand,
};
use crate::timeline::{
    timeline_rt_diagnostics_channel, ClipPlacement, ClipPlayback, TimelineClip, TimelineTrack,
};
use crate::EngineHandle;

fn assert_callback_pcm(
    engine: &mut EngineHandle,
    renderer: &mut DeviceRenderer,
    expected: &[(f32, f32)],
    playhead_frame: u64,
    playing: bool,
) {
    let mut output = vec![f32::NAN; expected.len() * 2];
    renderer.render(&mut output, 2, 0);

    let interleaved: Vec<_> = expected
        .iter()
        .flat_map(|&(left, right)| [left, right])
        .collect();
    assert_eq!(output, interleaved);
    let position = engine.transport_position_snapshot();
    assert_eq!(position.playhead_frame, playhead_frame);
    assert_eq!(position.playing, playing);

    let mut left = vec![f32::NAN; expected.len()];
    let mut right = vec![f32::NAN; expected.len()];
    assert_eq!(
        engine.read_master_pcm(&mut left, &mut right),
        expected.len()
    );
    for (index, &(expected_left, expected_right)) in expected.iter().enumerate() {
        assert_eq!(left[index], expected_left, "left frame {index}");
        assert_eq!(right[index], expected_right, "right frame {index}");
    }
    assert_eq!(engine.read_master_pcm(&mut left, &mut right), 0);
}

#[test]
fn callback_recovery_resumes_exact_stereo_pcm_and_transport_after_a_watched_stall() {
    let (command_tx, command_rx) = RingBuffer::new(32);
    let (retired_tx, _retired_rx) = RingBuffer::new(33);
    let (retired_adoption_tx, _retired_adoption_rx) = mpsc::channel();
    let (midi_tx, midi_reader) = active_midi_rt_diagnostics_channel();
    let (timeline_tx, timeline_reader) = timeline_rt_diagnostics_channel();
    let (progress_tx, progress_reader) = graph_progress_channel();
    let (position_tx, position_reader) = transport_position_channel();
    let (meter_tx, meter_reader) = meter_channel();
    let (event_tx, event_rx) = engine_event_channel();
    let (_capture_event_tx, capture_event_rx) = engine_event_channel();
    let liveness = new_render_liveness();
    let fault = new_output_stream_fault_slot();
    let mut engine = crate::engine_handle_fixture(
        command_tx,
        retired_adoption_tx,
        midi_reader,
        timeline_reader,
        progress_reader,
        position_reader,
        meter_reader,
        event_rx,
        capture_event_rx,
        new_capture_refusal_slot(),
        liveness.clone(),
        Arc::clone(&fault),
    )
    .expect("the control handle should be constructed");
    let scheduler = AudioScheduler::with_rt_diagnostics(
        command_rx,
        retired_tx,
        48_000.0,
        midi_tx,
        timeline_tx,
        progress_tx,
        position_tx,
        meter_tx,
    );
    let (_capture_tx, capture_rx) = capture_feed_channel();
    let mut renderer = DeviceRenderer::new(
        scheduler,
        capture_rx,
        Arc::clone(&liveness.callbacks_rendered),
        new_output_buffer_frames_slot(),
        new_output_path_frames_slot(),
        crate::capture_clock::CaptureClock::new(),
        48_000.0,
    );
    let (left_tx, left_rx) = RingBuffer::new(64);
    let (right_tx, right_rx) = RingBuffer::new(64);
    renderer.master_pcm_left_tx = Some(left_tx);
    renderer.master_pcm_right_tx = Some(right_tx);
    engine.master_pcm_left_rx = left_rx;
    engine.master_pcm_right_rx = right_rx;
    let mut report_error = stream_error_sink(StreamSide::Output, event_tx, fault);

    let material: Vec<_> = (0..32)
        .map(|frame| {
            (
                (frame + 1) as f32 / 128.0,
                -((2 * frame + 3) as f32) / 128.0,
            )
        })
        .collect();
    engine
        .send_graph_batch(vec![
            GraphCommand::AddTrack(TimelineTrack::new(1)),
            GraphCommand::AddClip(
                1,
                TimelineClip::new(
                    7,
                    material
                        .iter()
                        .map(|&(left, _)| left)
                        .collect::<Vec<_>>()
                        .into(),
                    material
                        .iter()
                        .map(|&(_, right)| right)
                        .collect::<Vec<_>>()
                        .into(),
                    ClipPlacement {
                        start_frame: 0,
                        source_offset_frames: 0,
                        length_frames: 32,
                    },
                    ClipPlayback::at_gain(1.0),
                ),
            ),
            GraphCommand::SetTransport(TransportState {
                is_playing: true,
                ..TransportState::default()
            }),
        ])
        .expect("the complete playback batch should be admitted");

    assert_callback_pcm(&mut engine, &mut renderer, &material[..5], 5, true);
    assert_callback_pcm(&mut engine, &mut renderer, &material[5..12], 12, true);
    assert!(engine.is_rendering());
    assert_eq!(engine.output_stream_fault(), None);
    assert!(engine.drain_engine_events().is_empty());

    let (_watch_stop_tx, watch_stop_rx) = mpsc::channel();
    spawn_render_stall_watch(liveness.clone(), RENDER_LIVENESS_POLICY, watch_stop_rx)
        .expect("the production stall watchdog should start");
    assert!(wait_until(Duration::from_secs(5), || !engine.is_rendering()));
    let stalled_position = engine.transport_position_snapshot();
    assert_eq!(stalled_position.playhead_frame, 12);
    assert!(stalled_position.playing);
    assert_eq!(engine.output_stream_fault(), None);
    assert!(engine.drain_engine_events().is_empty());
    assert_eq!(engine.read_master_pcm(&mut [0.0; 16], &mut [0.0; 16]), 0);

    report_error(StreamErrorKind::DeviceNotAvailable);
    assert_eq!(
        engine.output_stream_fault(),
        Some(StreamErrorKind::DeviceNotAvailable)
    );
    assert_eq!(
        engine.drain_engine_events(),
        vec![EngineEvent::StreamError {
            side: StreamSide::Output,
            kind: StreamErrorKind::DeviceNotAvailable,
        }]
    );
    report_error(StreamErrorKind::DeviceChanged);
    assert_eq!(
        engine.output_stream_fault(),
        Some(StreamErrorKind::DeviceChanged)
    );
    assert_eq!(
        engine.drain_engine_events(),
        vec![EngineEvent::StreamError {
            side: StreamSide::Output,
            kind: StreamErrorKind::DeviceChanged,
        }]
    );
    assert!(
        !engine.is_rendering(),
        "a backend report cannot replace a callback"
    );
    assert_eq!(engine.transport_position_snapshot(), stalled_position);

    let (recovered_tx, recovered_rx) = mpsc::channel();
    assert!(!engine.observe_render_recovery(move || {
        let _ = recovered_tx.send(liveness.is_rendering());
    }));
    assert!(recovered_rx.try_recv().is_err());
    assert_callback_pcm(&mut engine, &mut renderer, &material[12..23], 23, true);
    assert!(recovered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("a real callback must notify recovery through the watchdog"));
    assert_eq!(
        engine.output_stream_fault(),
        Some(StreamErrorKind::DeviceChanged)
    );
    assert!(engine.drain_engine_events().is_empty());
    engine.clear_render_recovery_observer();

    engine
        .send_graph_batch(vec![GraphCommand::SetTransportPlayback {
            is_playing: false,
            song_pos_seconds: 23.0 / 48_000.0,
        }])
        .expect("the stop batch should be admitted");
    assert_callback_pcm(&mut engine, &mut renderer, &[(0.0, 0.0); 3], 23, false);
}
