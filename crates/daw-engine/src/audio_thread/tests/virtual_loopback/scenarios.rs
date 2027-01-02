use super::{
    assert_zero_sample_alignment, click_and_sweep_signal, measure_sample_offset, playing_transport,
    stereo_reference, LatentDelayPlugin, LoopbackHarness, LoopbackSpec, SAMPLE_RATE,
};
use crate::pdc::CompensationDelay;
use crate::plugin_slot::TransportState;
use crate::scheduler::GraphCommand;
use crate::timeline::{ChainEntry, DeviceKind, TimelineTrack};
use crate::transport_map::LoopRegion;

#[test]
fn detector_reports_exact_nonzero_offset_when_cable_has_uncompensated_error() {
    const TAKE_LEN: usize = 2048;
    let ref_left = click_and_sweep_signal(TAKE_LEN, 64, 160, 1024, SAMPLE_RATE);
    let ref_right = stereo_reference(&ref_left);

    for err in [1_i64, 7_i64, -5_i64] {
        let reported_out = 60_usize;
        let reported_in = 40_usize;
        let actual_delay = (reported_out as i64 + reported_in as i64 + err) as usize;
        let mut harness = LoopbackHarness::new(LoopbackSpec {
            buffer_frames: 256,
            input_chunk_frames: 256,
            output_latency_frames: reported_out,
            input_latency_frames: reported_in,
            actual_cable_delay: Some(actual_delay),
        });
        harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
        harness.add_stereo_clip(1, 1, 0, &ref_left, &ref_right);
        let play_start = harness.warm_up_stopped();
        harness.send(GraphCommand::SetTransport(playing_transport()));
        harness.start_take(play_start, TAKE_LEN as u32);
        let take = harness.finish_take();

        let (offset, correlation) = measure_sample_offset(&take.channels[0], &ref_left, 32);
        assert_eq!(offset, err, "expected exact {err} sample error");
        assert!(correlation >= 0.9999);

        let mismatch = std::panic::catch_unwind(|| {
            assert_zero_sample_alignment("uncompensated-error", &take.channels[0], &ref_left, 32);
        });
        assert!(
            mismatch.is_err(),
            "zero-alignment check must fail loudly for {err}-sample error"
        );
    }
}

#[test]
fn recording_from_stop_lands_at_zero_sample_offset() {
    const TAKE_LEN: usize = 2048;
    let ref_left = click_and_sweep_signal(TAKE_LEN, 48, 128, 1200, SAMPLE_RATE);
    let ref_right = stereo_reference(&ref_left);

    let mut harness = LoopbackHarness::new(LoopbackSpec {
        buffer_frames: 256,
        input_chunk_frames: 256,
        output_latency_frames: 73,
        input_latency_frames: 64,
        actual_cable_delay: None,
    });
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.add_stereo_clip(1, 1, 0, &ref_left, &ref_right);
    harness.send(GraphCommand::SetTransport(TransportState::default()));

    for _ in 0..4 {
        harness.step_callback();
        let snap = harness.position_snapshot();
        assert!(!snap.playing);
        assert_eq!(snap.playhead_frame, 0);
    }

    let play_start = harness.engine_frame_cursor();
    harness.send(GraphCommand::SetTransport(playing_transport()));
    harness.start_take(play_start, TAKE_LEN as u32);
    let take = harness.finish_take();

    assert_eq!(take.first_frame, play_start);
    assert_zero_sample_alignment("from-stop L", &take.channels[0], &ref_left, 32);
    assert_zero_sample_alignment("from-stop R", &take.channels[1], &ref_right, 32);
}

#[test]
fn count_in_recording_lands_at_zero_sample_offset() {
    const COUNT_IN_FRAMES: usize = 1024;
    const TAKE_LEN: usize = 2048;
    let preroll_left = vec![0.35_f32; COUNT_IN_FRAMES];
    let preroll_right = vec![-0.35_f32; COUNT_IN_FRAMES];
    let ref_left = click_and_sweep_signal(TAKE_LEN, 48, 128, 1200, SAMPLE_RATE);
    let ref_right = stereo_reference(&ref_left);

    let mut harness = LoopbackHarness::new(LoopbackSpec {
        buffer_frames: 256,
        input_chunk_frames: 256,
        output_latency_frames: 81,
        input_latency_frames: 56,
        actual_cable_delay: None,
    });
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.add_stereo_clip(1, 1, 0, &preroll_left, &preroll_right);
    harness.add_stereo_clip(1, 2, COUNT_IN_FRAMES as u64, &ref_left, &ref_right);
    let play_start = harness.warm_up_stopped();
    harness.send(GraphCommand::SetTransport(playing_transport()));
    harness.start_take(play_start + COUNT_IN_FRAMES as u64, TAKE_LEN as u32);

    let mut prev_seconds = None;
    let callbacks_needed = (COUNT_IN_FRAMES + TAKE_LEN) / 256;
    for _ in 0..callbacks_needed {
        harness.step_callback();
        let snap = harness.position_snapshot();
        let clock = snap.capture_clock.expect("capture clock snapshot present");
        if let Some(prev) = prev_seconds {
            assert!(
                clock.presentation_seconds > prev,
                "presentation_seconds must advance monotonically: prev={prev}, curr={}",
                clock.presentation_seconds
            );
        }
        prev_seconds = Some(clock.presentation_seconds);
    }

    let take = harness.finish_take();
    assert_eq!(take.first_frame, play_start + COUNT_IN_FRAMES as u64);
    assert_zero_sample_alignment("count-in L", &take.channels[0], &ref_left, 32);
    assert_zero_sample_alignment("count-in R", &take.channels[1], &ref_right, 32);
}

#[test]
fn punch_in_recording_lands_at_zero_sample_offset() {
    const PUNCH_IN: usize = 700;
    const PUNCH_LEN: usize = 2048;
    const PUNCH_OUT: usize = PUNCH_IN + PUNCH_LEN;
    const TAIL_LEN: usize = 1024;

    let pre_left = vec![0.25_f32; PUNCH_IN];
    let pre_right = vec![-0.25_f32; PUNCH_IN];
    let ref_left = click_and_sweep_signal(PUNCH_LEN, 64, 160, 1200, SAMPLE_RATE);
    let ref_right = stereo_reference(&ref_left);
    let post_left = vec![0.15_f32; TAIL_LEN];
    let post_right = vec![-0.15_f32; TAIL_LEN];

    let mut harness = LoopbackHarness::new(LoopbackSpec {
        buffer_frames: 256,
        input_chunk_frames: 256,
        output_latency_frames: 77,
        input_latency_frames: 60,
        actual_cable_delay: None,
    });
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.add_stereo_clip(1, 1, 0, &pre_left, &pre_right);
    harness.add_stereo_clip(1, 2, PUNCH_IN as u64, &ref_left, &ref_right);
    harness.add_stereo_clip(1, 3, PUNCH_OUT as u64, &post_left, &post_right);
    harness.send(GraphCommand::SetTransport(playing_transport()));

    // Roll playback through frames 0..512 before opening the punch-in take.
    harness.step_callback();
    harness.step_callback();
    harness.start_take(PUNCH_IN as u64, PUNCH_LEN as u32);
    let take = harness.finish_take();

    assert_eq!(take.first_frame, PUNCH_IN as u64);
    assert_eq!(take.channels[0].len(), PUNCH_LEN);
    assert_eq!(take.channels[1].len(), PUNCH_LEN);
    assert_zero_sample_alignment("punch-in L", &take.channels[0], &ref_left, 32);
    assert_zero_sample_alignment("punch-in R", &take.channels[1], &ref_right, 32);
}

#[test]
fn loop_takes_land_at_zero_sample_offset_across_multiple_passes() {
    const LOOP_START: u64 = 256;
    const LOOP_LEN: usize = 1500;
    const LOOP_END: u64 = LOOP_START + LOOP_LEN as u64;
    const PASSES: usize = 3;

    let ref_left = click_and_sweep_signal(LOOP_LEN, 48, 128, 1000, SAMPLE_RATE);
    let ref_right = stereo_reference(&ref_left);

    let mut harness = LoopbackHarness::new(LoopbackSpec {
        buffer_frames: 256,
        input_chunk_frames: 256,
        output_latency_frames: 80,
        input_latency_frames: 57,
        actual_cable_delay: None,
    });
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.add_stereo_clip(1, 1, LOOP_START, &ref_left, &ref_right);
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: LOOP_START,
        end_frame: LOOP_END,
    }));
    harness.send(GraphCommand::SeekFrames(LOOP_START));
    let play_start = harness.warm_up_stopped();
    harness.send(GraphCommand::SetTransport(playing_transport()));
    harness.start_take(play_start, (PASSES * LOOP_LEN) as u32);

    let callbacks_for_three_passes = (PASSES * LOOP_LEN).div_ceil(256);
    for _ in 0..callbacks_for_three_passes {
        harness.step_callback();
    }
    let wraps = harness.position_snapshot().loop_wraps;
    assert_eq!(
        wraps, PASSES as u64,
        "expected 3 loop wraps across 3 passes"
    );

    let take = harness.finish_take();
    for pass in 0..PASSES {
        let start = pass * LOOP_LEN;
        let end = start + LOOP_LEN;
        let label_l = format!("loop pass {} L", pass + 1);
        let label_r = format!("loop pass {} R", pass + 1);
        assert_zero_sample_alignment(&label_l, &take.channels[0][start..end], &ref_left, 32);
        assert_zero_sample_alignment(&label_r, &take.channels[1][start..end], &ref_right, 32);
    }
}

fn run_pdc_case(
    latent_on_dry_sibling: bool,
    compensate_pdc: bool,
    ref_left: &[f32],
    ref_right: &[f32],
) -> (Vec<f32>, Vec<f32>, usize) {
    const LATENCY_FRAMES: usize = 288;
    let take_len = ref_left.len();
    let mut harness = LoopbackHarness::new(LoopbackSpec {
        buffer_frames: 256,
        input_chunk_frames: 256,
        output_latency_frames: 73,
        input_latency_frames: 64,
        actual_cable_delay: None,
    });
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.add_stereo_clip(1, 1, 0, ref_left, ref_right);
    let plugin_track = if latent_on_dry_sibling {
        harness.send(GraphCommand::AddTrack(TimelineTrack::new(2)));
        2
    } else {
        1
    };
    harness.send(GraphCommand::AddPlugin(
        100,
        Box::new(LatentDelayPlugin::new(LATENCY_FRAMES)),
        None,
    ));
    harness.send(GraphCommand::SetEffectLatency {
        effect_id: 100,
        latency_frames: LATENCY_FRAMES,
        dry_delay: CompensationDelay::for_latency(LATENCY_FRAMES),
    });
    harness.send(GraphCommand::InsertTrackDevice {
        track_id: plugin_track,
        entry: ChainEntry {
            effect_id: 100,
            kind: DeviceKind::Effect,
        },
        index: 0,
        hold: None,
    });
    harness.step_callback();

    let timeline = harness.renderer.scheduler.timeline();
    let pdc_depth = timeline.master_summing_depth();
    assert_eq!(pdc_depth, LATENCY_FRAMES);

    let play_start = harness.engine_frame_cursor();
    let first_frame = if compensate_pdc {
        play_start + pdc_depth as u64
    } else {
        play_start
    };
    harness.send(GraphCommand::SetTransport(playing_transport()));
    harness.start_take(first_frame, take_len as u32);
    let mut take = harness.finish_take();
    let right = take.channels.pop().expect("right channel");
    let left = take.channels.pop().expect("left channel");
    (left, right, pdc_depth)
}

#[test]
fn recording_behind_pdc_latent_chain_lands_at_zero_sample_offset() {
    const TAKE_LEN: usize = 2048;
    let ref_left = click_and_sweep_signal(TAKE_LEN, 64, 160, 1024, SAMPLE_RATE);
    let ref_right = stereo_reference(&ref_left);

    for sibling in [false, true] {
        let (uncomp_l, _uncomp_r, pdc_depth) = run_pdc_case(sibling, false, &ref_left, &ref_right);
        let (offset, corr) = measure_sample_offset(&uncomp_l, &ref_left, 512);
        assert_eq!(
            offset, pdc_depth as i64,
            "uncompensated PDC route (sibling={sibling}) must be late by +{pdc_depth}"
        );
        assert!(corr >= 0.9999);

        let (comp_l, comp_r, _) = run_pdc_case(sibling, true, &ref_left, &ref_right);
        let label = if sibling { "pdc-sibling" } else { "pdc-direct" };
        assert_zero_sample_alignment(&format!("{label} L"), &comp_l, &ref_left, 64);
        assert_zero_sample_alignment(&format!("{label} R"), &comp_r, &ref_right, 64);
    }
}

#[test]
fn multiple_buffer_sizes_land_at_zero_sample_offset() {
    const TAKE_LEN: usize = 2048;
    let ref_left = click_and_sweep_signal(TAKE_LEN, 48, 128, 1200, SAMPLE_RATE);
    let ref_right = stereo_reference(&ref_left);

    for buffer_frames in [64_usize, 128, 256, 512] {
        let chunks: &[usize] = if buffer_frames == 128 {
            &[128, 256]
        } else {
            &[buffer_frames, 128]
        };
        for &input_chunk_frames in chunks {
            for cable_delay in [137_usize, 503] {
                let output_latency_frames = cable_delay / 2 + 17;
                let input_latency_frames = cable_delay - output_latency_frames;
                let mut harness = LoopbackHarness::new(LoopbackSpec {
                    buffer_frames,
                    input_chunk_frames,
                    output_latency_frames,
                    input_latency_frames,
                    actual_cable_delay: None,
                });
                harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
                harness.add_stereo_clip(1, 1, 0, &ref_left, &ref_right);
                let play_start = harness.warm_up_stopped();
                harness.send(GraphCommand::SetTransport(playing_transport()));
                harness.start_take(play_start, TAKE_LEN as u32);
                let take = harness.finish_take();

                let tag = format!("b={buffer_frames}/i={input_chunk_frames}/d={cable_delay}");
                let label_l = format!("{tag} L");
                let label_r = format!("{tag} R");
                assert_zero_sample_alignment(&label_l, &take.channels[0], &ref_left, 32);
                assert_zero_sample_alignment(&label_r, &take.channels[1], &ref_right, 32);
            }
        }
    }
}

#[cfg(debug_assertions)]
#[test]
fn virtual_loopback_callback_path_does_not_allocate() {
    const TAKE_LEN: usize = 1024;
    const BUFFER_FRAMES: usize = 256;
    const CABLE_DELAY: usize = 137;
    let ref_left = click_and_sweep_signal(TAKE_LEN, 32, 96, 640, SAMPLE_RATE);
    let ref_right = stereo_reference(&ref_left);

    let mut harness = LoopbackHarness::new(LoopbackSpec {
        buffer_frames: BUFFER_FRAMES,
        input_chunk_frames: BUFFER_FRAMES,
        output_latency_frames: 80,
        input_latency_frames: CABLE_DELAY - 80,
        actual_cable_delay: None,
    });
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.add_stereo_clip(1, 1, 0, &ref_left, &ref_right);
    let play_start = harness.warm_up_stopped();
    harness.send(GraphCommand::SetTransport(playing_transport()));
    harness.start_take(play_start, TAKE_LEN as u32);

    let callbacks = (TAKE_LEN + CABLE_DELAY).div_ceil(BUFFER_FRAMES);
    harness.step_callbacks_rt_no_alloc(callbacks);
    let take = harness.finish_take();

    assert!(
        take.channels[0].iter().any(|&sample| sample != 0.0),
        "loopback capture inside assert_no_alloc must be non-silent"
    );
    assert_zero_sample_alignment("no-alloc L", &take.channels[0], &ref_left, 32);
    assert_zero_sample_alignment("no-alloc R", &take.channels[1], &ref_right, 32);
}
