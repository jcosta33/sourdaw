use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::sync::Mutex;

use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::tests::support::*;
use crate::transport_map::LoopRegion;
use crate::transport_map::TempoSegment;

use super::tempo_maps::tempo_maps;

const LOOP_START: u64 = 48_000;
const LOOP_END: u64 = 96_000;
const START_FRAME: u64 = LOOP_END - 96;
const CALLBACK_FRAMES: usize = 256;

fn assert_hosted_callback_transport(loop_enabled: bool) {
    let mut harness = Harness::new(32);
    track_with_constant_clip(&mut harness, 1, 101, 1.0, 100_000);
    let transports = Arc::new(Mutex::new(Vec::new()));
    let audio_only_calls = Arc::new(AtomicUsize::new(0));
    harness.send(GraphCommand::AddPlugin(
        8,
        Box::new(TransportRecordingPlugin {
            transports: Arc::clone(&transports),
            audio_only_calls: Arc::clone(&audio_only_calls),
        }),
        None,
    ));
    harness.send(insert_track_device(1, effect(8), 0));

    let maps = tempo_maps(&[
        TempoSegment {
            start_frame: 0,
            beats_per_minute: 120.0,
        },
        TempoSegment {
            start_frame: 24_000,
            beats_per_minute: 60.0,
        },
    ]);
    let initial_beats = maps.tempo.beats_at(START_FRAME, maps.sample_rate);
    let wrapped_beats = maps.tempo.beats_at(LOOP_START, maps.sample_rate);
    assert!((initial_beats - 2.498).abs() < 1e-12);
    assert_eq!(wrapped_beats, 1.5);

    harness.send(GraphCommand::SetTransportMaps(maps));
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: loop_enabled,
        start_frame: LOOP_START,
        end_frame: LOOP_END,
    }));
    harness.playing();
    harness.send(GraphCommand::SeekFrames(START_FRAME));

    let (left, right) = harness.render(CALLBACK_FRAMES);
    assert_eq!(left, vec![1.0; CALLBACK_FRAMES]);
    assert_eq!(right, vec![1.0; CALLBACK_FRAMES]);
    assert_eq!(audio_only_calls.load(Ordering::Relaxed), 0);

    let recorded = transports.lock().expect("the transport log");
    let expected_spans = if loop_enabled {
        vec![
            (START_FRAME, 96, initial_beats),
            (LOOP_START, 160, wrapped_beats),
        ]
    } else {
        vec![(START_FRAME, CALLBACK_FRAMES, initial_beats)]
    };
    assert_eq!(recorded.len(), expected_spans.len());
    assert_eq!(
        recorded
            .iter()
            .map(|transport| transport.num_samples)
            .sum::<usize>(),
        CALLBACK_FRAMES
    );
    for (transport, (frame, num_samples, beats)) in recorded.iter().zip(expected_spans) {
        assert_eq!(transport.num_samples, num_samples);
        assert!(transport.is_playing);
        assert_eq!(transport.tempo, 60.0);
        assert_eq!(transport.song_pos_seconds, frame as f64 / 48_000.0);
        assert!((transport.song_pos_beats - beats).abs() < 1e-12);
    }

    let position = harness.scheduler.transport_position();
    let expected_end = if loop_enabled {
        LOOP_START + 160
    } else {
        START_FRAME + CALLBACK_FRAMES as u64
    };
    assert_eq!(position.playhead_frame, expected_end);
    assert_eq!(position.loop_wraps, u64::from(loop_enabled));
}

#[test]
fn a_hosted_track_receives_mapped_transport_at_both_spans_of_a_loop_callback() {
    assert_hosted_callback_transport(true);
}

#[test]
fn a_disabled_loop_keeps_the_hosted_transport_on_one_unwrapped_span() {
    assert_hosted_callback_transport(false);
}
