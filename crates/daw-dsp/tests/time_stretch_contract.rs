#![allow(clippy::unwrap_used, reason = "tests assert by unwrapping")]

use daw_dsp::primitives::time_stretch::{
    BufferDirection, BypassPolicy, ChannelLayout, ChannelSupport, Discontinuity, DiscontinuityKind,
    DrainRequest, DrainStatus, PlanGeneration, PlaybackRateRatio, PreparationRequest,
    ProcessReport, ProcessRequest, ProcessingClass, RatioChange, StreamingTimeStretchProcessor,
    TimeStretchCapabilities, TimeStretchError, TimeStretchPreparer, TimeStretchTiming,
    WsolaPreparer, WsolaProcessor,
};
use std::fs;
use std::path::{Path, PathBuf};

#[cfg(debug_assertions)]
#[global_allocator]
static ALLOCATOR: assert_no_alloc::AllocDisabler = assert_no_alloc::AllocDisabler;

const SAMPLE_RATE_HZ: u32 = 48_000;
const MAX_BLOCK: usize = 2048;
const SENTINEL: f32 = 25.0;
const REGULAR: &[usize] = &[128];
const IRREGULAR: &[usize] = &[1, 3, 127, 19, 41, 2, 131, 503];

const CHARACTERIZATION_INPUT: &[u8] =
    include_bytes!("../testdata/time_stretch/characterization/crumbs_input_4096.f32le");
const CHARACTERIZATION_OUTPUT: &[u8] =
    include_bytes!("../testdata/time_stretch/characterization/wsola_duration_ratio_1_25.f32le");
const STEREO_TONES: &[u8] =
    include_bytes!("../testdata/time_stretch/canonical/stereo_440_880hz.f32le");
const PERCUSSIVE_ATTACKS: &[u8] =
    include_bytes!("../testdata/time_stretch/canonical/percussive_16_attacks.f32le");

fn generation() -> PlanGeneration {
    PlanGeneration::new(1).unwrap()
}

fn rate(value: f64) -> PlaybackRateRatio {
    PlaybackRateRatio::new(value).unwrap()
}

fn prepare<const CHANNELS: usize>(playback_rate: f64) -> WsolaProcessor {
    prepare_at::<CHANNELS>(playback_rate, SAMPLE_RATE_HZ)
}

fn prepare_at<const CHANNELS: usize>(playback_rate: f64, sample_rate_hz: u32) -> WsolaProcessor {
    let channel_layout = if CHANNELS == 1 {
        ChannelLayout::Mono
    } else {
        assert_eq!(CHANNELS, 2);
        ChannelLayout::Stereo
    };
    WsolaPreparer
        .prepare(PreparationRequest {
            sample_rate_hz,
            max_input_frames: MAX_BLOCK,
            max_output_frames: MAX_BLOCK,
            channel_layout,
            initial_playback_rate_ratio: rate(playback_rate),
            plan_generation: generation(),
        })
        .unwrap()
}

fn fixture<const CHANNELS: usize>(bytes: &[u8]) -> [Vec<f32>; CHANNELS] {
    let (words, partial_word) = bytes.as_chunks::<4>();
    let (frames, partial_frame) = words.as_chunks::<CHANNELS>();
    assert!(partial_word.is_empty() && partial_frame.is_empty());

    let mut channels = std::array::from_fn(|_| Vec::with_capacity(frames.len()));
    for frame in frames {
        for (channel, &word) in channels.iter_mut().zip(frame) {
            let sample = f32::from_le_bytes(word);
            assert!(sample.is_finite());
            channel.push(sample);
        }
    }
    channels
}

fn process<'output>(
    processor: &mut WsolaProcessor,
    input: &[&[f32]],
    output: &'output mut [&'output mut [f32]],
    block_start_frame: u64,
    ratio_changes: &[RatioChange],
) -> ProcessReport {
    processor
        .process(ProcessRequest {
            input,
            output,
            block_start_frame,
            plan_generation: generation(),
            ratio_changes,
        })
        .unwrap()
}

fn drain<'output>(
    processor: &mut WsolaProcessor,
    output: &'output mut [&'output mut [f32]],
) -> DrainStatus {
    processor
        .drain(DrainRequest {
            output,
            plan_generation: generation(),
        })
        .unwrap()
}

fn render<const CHANNELS: usize>(
    processor: &mut WsolaProcessor,
    input: [&[f32]; CHANNELS],
    blocks: &[usize],
    changes: &[RatioChange],
) -> [Vec<f32>; CHANNELS] {
    let mut rendered: [Vec<f32>; CHANNELS] = std::array::from_fn(|_| Vec::new());
    let mut consumed = 0;
    let mut block = 0;
    let mut output = [[SENTINEL; MAX_BLOCK]; CHANNELS];
    while consumed < input[0].len() {
        let input_end = (consumed + blocks[block % blocks.len()]).min(input[0].len());
        let available = blocks[(block + 2) % blocks.len()];
        let start = rendered[0].len();
        let events: Vec<_> = changes
            .iter()
            .filter(|event| (start..start + available).contains(&event.output_frame_offset))
            .map(|event| RatioChange {
                output_frame_offset: event.output_frame_offset - start,
                ..*event
            })
            .collect();
        output.fill([SENTINEL; MAX_BLOCK]);
        let report = process(
            processor,
            &input.map(|channel| &channel[consumed..input_end]),
            &mut output.each_mut().map(|channel| &mut channel[..available]),
            start as u64,
            &events,
        );
        assert!(report.consumed_frames <= input_end - consumed);
        assert!(report.produced_frames <= available);
        assert!(report.consumed_frames > 0 || report.produced_frames > 0);
        consumed += report.consumed_frames;
        append_output(&mut rendered, &output, report.produced_frames);
        block += 1;
    }

    let before_drain = rendered[0].len();
    let tail = processor.prepared().timing().tail_frames;
    loop {
        let available = blocks[block % blocks.len()];
        output.fill([SENTINEL; MAX_BLOCK]);
        let report = drain(
            processor,
            &mut output.each_mut().map(|channel| &mut channel[..available]),
        );
        assert!(report.produced_frames() <= available);
        append_output(&mut rendered, &output, report.produced_frames());
        assert!(rendered[0].len() - before_drain <= tail);
        if report.is_complete() {
            break;
        }
        assert!(report.produced_frames() > 0);
        block += 1;
    }
    rendered
}

fn append_output<const CHANNELS: usize>(
    rendered: &mut [Vec<f32>; CHANNELS],
    output: &[[f32; MAX_BLOCK]; CHANNELS],
    produced: usize,
) {
    for (rendered, output) in rendered.iter_mut().zip(output) {
        assert!(output[..produced].iter().all(|sample| sample.is_finite()));
        assert!(output[produced..].iter().all(|&sample| sample == SENTINEL));
        rendered.extend_from_slice(&output[..produced]);
    }
}

#[test]
fn time_stretch_crumbs_differential_wsola_matches_frozen_pcm() {
    let [input] = fixture::<1>(CHARACTERIZATION_INPUT);
    let [golden] = fixture::<1>(CHARACTERIZATION_OUTPUT);
    let [actual] = render(&mut prepare::<1>(0.8), [&input], REGULAR, &[]);
    assert_eq!(
        (input.len(), golden.len(), actual.len()),
        (4096, 5120, 5120)
    );
    let (position, delta) = actual
        .iter()
        .zip(golden)
        .map(|(actual, expected)| (actual - expected).abs())
        .enumerate()
        .max_by(|(_, left), (_, right)| left.total_cmp(right))
        .unwrap();
    println!("WSOLA characterization on 5120 frames, max abs delta {delta} at frame {position}");
    assert!(delta <= 0.00005);
}

#[test]
fn time_stretch_wsola_irregular_partitions_match_active_128_frame_calls_and_wrap() {
    let [one_period] = fixture::<1>(CHARACTERIZATION_INPUT);
    let input = one_period.repeat(3);
    let [regular] = render(&mut prepare::<1>(0.8), [&input], REGULAR, &[]);
    let [irregular] = render(&mut prepare::<1>(0.8), [&input], IRREGULAR, &[]);
    assert_eq!(regular.len(), 15_360);
    assert_eq!(irregular, regular);
    assert!(regular[8192..].iter().any(|sample| sample.abs() > 0.1));
}

#[test]
fn time_stretch_wsola_claims_follow_rate_events_across_irregular_stereo_blocks() {
    let mut left = vec![0.0; 6000];
    left[511] = 0.5;
    left[3073] = 0.5;
    let right: Vec<_> = left.iter().map(|sample| -sample).collect();
    let change = RatioChange {
        output_frame_offset: 256,
        playback_rate_ratio: rate(2.0),
    };
    let regular = render(&mut prepare::<2>(1.0), [&left, &right], REGULAR, &[change]);
    let irregular = render(
        &mut prepare::<2>(1.0),
        [&left, &right],
        IRREGULAR,
        &[change],
    );
    assert_eq!(irregular, regular);
    assert_eq!(attacks(&regular[0], ATTACK_MIN_QUIET_FRAMES), [384, 1665]);
    assert_eq!(attacks(&regular[1], ATTACK_MIN_QUIET_FRAMES), [384, 1665]);
    assert!(regular[0]
        .iter()
        .zip(&regular[1])
        .all(|(left, right)| *left == -*right));
}

#[test]
fn time_stretch_wsola_close_attacks_keep_timing_at_multiple_gains() {
    for amplitude in [0.5, 0.05] {
        let mut input = vec![0.0; 4096];
        input[511] = amplitude;
        input[1023] = amplitude;
        let [output] = render(&mut prepare::<1>(0.5), [&input], REGULAR, &[]);
        let observed = attacks(&output, ATTACK_MIN_QUIET_FRAMES);
        println!("close attacks amplitude {amplitude}: {observed:?}");
        assert_eq!(observed, [1022, 2046]);
    }
}

#[test]
fn time_stretch_wsola_claims_drain_at_sample_rate_bounds() {
    for sample_rate_hz in [8_000, 192_000] {
        let mut input = vec![0.0; 4099];
        input[65] = 0.5;
        input[4095] = 0.5;
        let change = RatioChange {
            output_frame_offset: 128,
            playback_rate_ratio: rate(2.0),
        };
        let [regular] = render(
            &mut prepare_at::<1>(1.0, sample_rate_hz),
            [&input],
            REGULAR,
            &[change],
        );
        let [irregular] = render(
            &mut prepare_at::<1>(1.0, sample_rate_hz),
            [&input],
            IRREGULAR,
            &[change],
        );
        assert_eq!(regular, irregular);
        assert_eq!(attacks(&regular, ATTACK_MIN_QUIET_FRAMES), [65, 2112]);
        assert_eq!(regular.len(), 2112 + 1);
    }
}

#[test]
fn time_stretch_wsola_dense_claims_remain_isolated() {
    let mut input = vec![0.0; 8192];
    for onset in (64..8000).step_by(65) {
        input[onset] = 0.5;
    }
    for speed in [0.5, 2.0] {
        let [regular] = render(&mut prepare::<1>(speed), [&input], REGULAR, &[]);
        let [irregular] = render(&mut prepare::<1>(speed), [&input], IRREGULAR, &[]);
        assert_eq!(regular, irregular);
        let actual: Vec<_> = regular
            .iter()
            .enumerate()
            .filter_map(|(i, sample)| (sample.abs() > 0.1).then_some(i))
            .collect();
        let expected: Vec<_> = (64..8000)
            .step_by(65)
            .map(|onset| (onset as f64 / speed).ceil() as usize)
            .collect();
        assert_eq!(actual, expected);
    }
}

#[test]
fn time_stretch_wsola_ratio_events_belong_to_the_produced_prefix() {
    let [input] = fixture::<1>(CHARACTERIZATION_INPUT);
    let change = RatioChange {
        output_frame_offset: 129,
        playback_rate_ratio: rate(2.0),
    };
    let [large] = render(&mut prepare::<1>(0.5), [&input], &[2048], &[change]);
    let [partial] = render(&mut prepare::<1>(0.5), [&input], IRREGULAR, &[change]);
    assert_eq!(large.len(), 2144);
    assert_eq!(partial, large);

    let [one_sample_later] = render(
        &mut prepare::<1>(0.5),
        [&input],
        REGULAR,
        &[RatioChange {
            output_frame_offset: 130,
            ..change
        }],
    );
    assert_eq!(one_sample_later.len(), 2145);

    let mut processor = prepare::<1>(0.5);
    let mut output = [SENTINEL; 256];
    let report = process(
        &mut processor,
        &[&input[..63]],
        &mut [&mut output],
        0,
        &[change],
    );
    assert_eq!(
        report,
        ProcessReport {
            consumed_frames: 63,
            produced_frames: 0
        }
    );
    assert_eq!(output, [SENTINEL; 256]);
    assert_eq!(
        drain(&mut processor, &mut [&mut output]),
        DrainStatus::Complete {
            produced_frames: 126
        }
    );
    assert_eq!(&output[126..], &[SENTINEL; 130]);
}

#[test]
fn time_stretch_wsola_reset_discards_active_history_and_reopens_drain() {
    let [input] = fixture::<1>(CHARACTERIZATION_INPUT);
    let mut processor = prepare::<1>(2.0);
    let mut output = [SENTINEL; 128];
    let report = process(
        &mut processor,
        &[&input[..1657]],
        &mut [&mut output],
        0,
        &[],
    );
    assert_eq!(
        report,
        ProcessReport {
            consumed_frames: 1024,
            produced_frames: 128
        }
    );
    assert!(output.iter().any(|sample| sample.abs() > 0.005));
    assert_eq!(
        drain(&mut processor, &mut [&mut output]),
        DrainStatus::More {
            produced_frames: 128
        }
    );

    output.fill(SENTINEL);
    assert_eq!(
        process(
            &mut processor,
            &[&input[1024..1152]],
            &mut [&mut output],
            256,
            &[]
        ),
        ProcessReport {
            consumed_frames: 0,
            produced_frames: 0
        }
    );
    assert_eq!(output, [SENTINEL; 128]);
    processor
        .reset(Discontinuity {
            kind: DiscontinuityKind::Seek,
            next_source_frame: 10_123,
            playback_rate_ratio: rate(0.8),
            plan_generation: generation(),
        })
        .unwrap();

    let new_source = &input[211..];
    let reset_output = render(&mut processor, [new_source], IRREGULAR, &[]);
    let fresh_output = render(&mut prepare::<1>(0.8), [new_source], IRREGULAR, &[]);
    assert_eq!(reset_output, fresh_output);
    output.fill(SENTINEL);
    assert_eq!(
        drain(&mut processor, &mut [&mut output]),
        DrainStatus::Complete { produced_frames: 0 }
    );
    assert_eq!(output, [SENTINEL; 128]);
}

#[test]
fn time_stretch_wsola_empty_and_short_drains_are_finite_and_chunk_bounded() {
    let mut processor = prepare::<1>(0.5);
    let mut output = [SENTINEL; 3];
    assert_eq!(
        drain(&mut processor, &mut [&mut output]),
        DrainStatus::Complete { produced_frames: 0 }
    );
    assert_eq!(output, [SENTINEL; 3]);

    let input = [0.25; 97];
    let [short] = render(&mut prepare::<1>(0.5), [&input], &[3, 2, 11, 1], &[]);
    assert_eq!(short.len(), 194);
    assert!(short.iter().any(|&sample| sample > 0.01));

    for playback_rate in [0.5, 0.6, 1.0, 1.5, 2.0] {
        let [rendered] = render(
            &mut prepare::<1>(playback_rate),
            [&input],
            &[3, 2, 11, 1],
            &[],
        );
        assert!(
            !rendered.is_empty(),
            "WSOLA {playback_rate}x short input produced no output"
        );
        assert!(
            rendered.iter().all(|sample| sample.is_finite()),
            "WSOLA {playback_rate}x short input produced non-finite output"
        );
        assert_eq!(
            *rendered.last().unwrap(),
            0.25,
            "WSOLA {playback_rate}x short input must hold its final source frame at EOF"
        );
    }
}

#[test]
fn time_stretch_wsola_claim_cursor_uses_the_new_rate_on_the_ratio_change_frame() {
    // The 0.5 onset opens one claim at source frame 0 whose window covers source
    // 0..2048. The 0.003 marker at source 1450 is below HARD_ONSET_AMPLITUDE
    // (0.0032), so it cannot open a second claim, but it is above the 0.001
    // observation threshold. Claim weight is still 1.0 at source 1450 (the fade
    // begins after source 1536), so the WSOLA main path is muted and the claim
    // overlay is the only reader of the marker. The extra tail keeps render's
    // process loop active through output frame 700; with only 2048 input frames
    // the 2.0x input lookahead consumes the input before then and the ratio
    // event would fall into drain, which carries no ratio events.
    let mut input = vec![0.0_f32; 4096];
    input[0] = 0.5;
    input[1450] = 0.003;
    let change = RatioChange {
        output_frame_offset: 700,
        playback_rate_ratio: rate(0.5),
    };
    let [output] = render(&mut prepare::<1>(2.0), [&input], REGULAR, &[change]);

    // The event frame is the frame whose source clock is 1400. Advancing the
    // claim cursor by the new 0.5 rate selects source 1450 by nearest read at
    // clock 1449.5 (frame 799) and exactly 1450 (frame 800). A stale 2.0
    // advance on the event frame moves those selections to frames 796 and 797.
    let clock = source_clock_positions(output.len(), 2.0, &[change]);
    let event_frame = clock
        .iter()
        .position(|&position| position >= 1400.0)
        .unwrap();
    assert_eq!(event_frame, 700);
    assert_eq!(clock[event_frame], 1400.0);
    let first_marker_frame = clock
        .iter()
        .position(|&position| position >= 1450.0)
        .unwrap();
    assert_eq!(first_marker_frame, 800);

    let positive: Vec<_> = output
        .iter()
        .enumerate()
        .filter_map(|(frame, sample)| (sample.abs() > 0.001).then_some(frame))
        .collect();
    println!(
        "WSOLA claim rate-event output frames {} positive marker frames: {positive:?}",
        output.len()
    );
    assert_eq!(positive, [0, 799, 800]);
}

#[test]
fn time_stretch_wsola_keeps_the_left_and_right_tones_in_their_own_channels() {
    let [left, right] = fixture::<2>(STEREO_TONES);
    for speed in [0.5, 1.0, 1.5, 2.0] {
        let [left, right] = render(&mut prepare::<2>(speed), [&left, &right], REGULAR, &[]);
        assert_eq!(left.len(), (192_000.0 / speed) as usize);
        let left_target = tone_amplitude(&left, 440.0);
        let left_leak = tone_amplitude(&left, 880.0);
        let right_target = tone_amplitude(&right, 880.0);
        let right_leak = tone_amplitude(&right, 440.0);
        println!("WSOLA {speed}x tone amplitude L440={left_target:.6} L880={left_leak:.6} R880={right_target:.6} R440={right_leak:.6}");
        assert!(left_target > 0.09 && left_target > 8.0 * left_leak);
        assert!(right_target > 0.09 && right_target > 8.0 * right_leak);
    }
}

fn tone_amplitude(samples: &[f32], frequency_hz: f64) -> f64 {
    // Compare fixed independent spectral windows across the body of the signal.
    let omega = std::f64::consts::TAU * frequency_hz / f64::from(SAMPLE_RATE_HZ);
    let count = 4800;
    let amplitude = |window: &[f32]| {
        let (mut real, mut imaginary) = (0.0, 0.0);
        for (frame, &sample) in window.iter().enumerate() {
            let (sine, cosine) = (omega * frame as f64).sin_cos();
            real += f64::from(sample) * cosine;
            imaginary += f64::from(sample) * sine;
        }
        2.0 * real.hypot(imaginary) / count as f64
    };
    [1, 2, 3]
        .into_iter()
        .map(|quarter| {
            let center = quarter * samples.len() / 4;
            amplitude(&samples[center - count / 2..center + count / 2])
        })
        .sum::<f64>()
        / 3.0
}

#[test]
fn time_stretch_wsola_stereo_correlation_does_not_cancel_opposite_polarities() {
    let [input] = fixture::<1>(CHARACTERIZATION_INPUT);
    let inverted: Vec<_> = input.iter().map(|&sample| -sample).collect();
    let [mono] = render(&mut prepare::<1>(0.8), [&input], REGULAR, &[]);
    let [left, right] = render(&mut prepare::<2>(0.8), [&input, &inverted], IRREGULAR, &[]);
    assert_eq!(left, mono);
    assert!(right.iter().zip(left).all(|(right, left)| *right == -left));
}

#[test]
fn time_stretch_wsola_validates_requests_before_mutating_the_stream() {
    let [input] = fixture::<1>(CHARACTERIZATION_INPUT);
    let mut processor = prepare::<1>(0.8);
    let mut output = [SENTINEL; 128];

    let invalid = processor.process(ProcessRequest {
        input: &[&[0.0, f32::INFINITY]],
        output: &mut [&mut output],
        block_start_frame: 0,
        plan_generation: generation(),
        ratio_changes: &[],
    });
    assert_eq!(
        invalid,
        Err(TimeStretchError::NonFiniteInput {
            channel: 0,
            frame: 1
        })
    );

    let invalid = processor.process(ProcessRequest {
        input: &[&input[..128]],
        output: &mut [&mut output],
        block_start_frame: 0,
        plan_generation: generation(),
        ratio_changes: &[RatioChange {
            output_frame_offset: 128,
            playback_rate_ratio: rate(1.0),
        }],
    });
    assert_eq!(
        invalid,
        Err(TimeStretchError::InvalidRatioBoundary {
            index: 0,
            output_frame_offset: 128,
            output_frame_count: 128,
        })
    );

    let invalid = processor.drain(DrainRequest {
        output: &mut [&mut output[..0]],
        plan_generation: generation(),
    });
    assert_eq!(invalid, Err(TimeStretchError::ZeroDrainCapacity));

    let invalid = processor.reset(Discontinuity {
        kind: DiscontinuityKind::LoopWrap,
        next_source_frame: 4,
        playback_rate_ratio: rate(2.5),
        plan_generation: generation(),
    });
    assert_eq!(
        invalid,
        Err(TimeStretchError::UnsupportedPlaybackRateRatio {
            requested: 2.5,
            min: 0.5,
            max: 2.0,
        })
    );

    let invalid = processor.process(ProcessRequest {
        input: &[&input],
        output: &mut [&mut output],
        block_start_frame: 0,
        plan_generation: generation(),
        ratio_changes: &[],
    });
    assert_eq!(
        invalid,
        Err(TimeStretchError::UnsupportedFrameCount {
            buffer: BufferDirection::Input,
            requested: 4096,
            min: 1,
            max: MAX_BLOCK,
        })
    );

    assert_eq!(output, [SENTINEL; 128]);
    assert_eq!(
        render(&mut processor, [&input], IRREGULAR, &[]),
        render(&mut prepare::<1>(0.8), [&input], REGULAR, &[])
    );
}

#[test]
fn time_stretch_wsola_large_finite_inputs_keep_finite_output() {
    let input = [f32::MAX; 4096];
    let inverted = [f32::MIN; 4096];
    let [left, right] = render(&mut prepare::<2>(1.0), [&input, &inverted], IRREGULAR, &[]);
    assert_eq!(left.len(), 4096);
    assert!(left[512..2048]
        .iter()
        .all(|&sample| sample > 0.9 * f32::MAX));
    assert!(right[512..2048]
        .iter()
        .all(|&sample| sample < 0.9 * f32::MIN));
}

#[cfg(debug_assertions)]
#[test]
fn time_stretch_wsola_active_processing_and_drain_allocate_nothing() {
    let [input] = fixture::<1>(CHARACTERIZATION_INPUT);
    let mut processor = prepare::<1>(0.8);
    let mut output = [0.0; 128];
    let mut consumed = 0;
    let mut produced = 0;
    let mut active_blocks = 0;

    assert_no_alloc::assert_no_alloc(|| {
        while consumed < input.len() {
            let start = consumed;
            let end = (consumed + 128).min(input.len());
            let report = process(
                &mut processor,
                &[&input[start..end]],
                &mut [&mut output],
                produced as u64,
                &[],
            );
            assert!(report.consumed_frames > 0 || report.produced_frames > 0);
            active_blocks += usize::from(
                output[..report.produced_frames]
                    .iter()
                    .any(|x| x.abs() > 0.1),
            );
            consumed += report.consumed_frames;
            produced += report.produced_frames;
        }

        loop {
            let report = drain(&mut processor, &mut [&mut output]);
            produced += report.produced_frames();
            assert!(produced <= 5120);
            if report.is_complete() {
                break;
            }
            assert!(report.produced_frames() > 0);
        }
    });
    assert_eq!(consumed, 4096);
    assert_eq!(produced, 5120);
    assert!(active_blocks >= 8);

    let mut abrupt = [0.0; 4096];
    abrupt[511] = 0.5;
    let mut processor = prepare::<1>(0.8);
    let mut consumed = 0;
    let mut produced = 0;
    let mut heard = false;
    assert_no_alloc::assert_no_alloc(|| {
        while consumed < abrupt.len() {
            let end = (consumed + 128).min(abrupt.len());
            let report = process(
                &mut processor,
                &[&abrupt[consumed..end]],
                &mut [&mut output],
                produced as u64,
                &[],
            );
            assert!(report.consumed_frames > 0 || report.produced_frames > 0);
            heard |= output[..report.produced_frames]
                .iter()
                .any(|sample| sample.abs() > 0.1);
            consumed += report.consumed_frames;
            produced += report.produced_frames;
        }
        loop {
            let report = drain(&mut processor, &mut [&mut output]);
            heard |= output[..report.produced_frames()]
                .iter()
                .any(|sample| sample.abs() > 0.1);
            if report.is_complete() {
                break;
            }
            assert!(report.produced_frames() > 0);
        }
    });
    assert!(heard);
}

const ATTACK_MIN_QUIET_FRAMES: usize = 240;

fn attacks(pcm: &[f32], min_quiet_frames: usize) -> Vec<usize> {
    let mut quiet = min_quiet_frames;
    let mut onsets = Vec::new();
    for (frame, sample) in pcm.iter().enumerate() {
        if sample.abs() >= 0.021 {
            if quiet >= min_quiet_frames {
                onsets.push(frame);
            }
            quiet = 0;
        } else {
            quiet += 1;
        }
    }
    onsets
}

#[test]
fn time_stretch_wsola_measure_canonical_attacks() {
    // Test-quality correction, not an AC-006 relaxation: the attack detector's
    // 5 ms quiet threshold (240 output frames at 48 kHz) used to be evaluated
    // in output time alone. That made the fixture's source-time intra-burst
    // gaps speed-dependent: its 129/130 quiet source frames stretch to ~258/260
    // output frames at 0.5x, so the low late tails were counted as extra
    // attacks (19 instead of 16). The old natural-rate claim replay masked
    // this. Evaluate the same 5 ms quiet criterion in source time at every
    // rate by scaling the output-frame threshold to (240 / speed).round()
    // (0.5x -> 480, 1.0x -> 240, 1.5x -> 160, 2.0x -> 120). The 0.021
    // amplitude threshold and expected count of 16 hold at every rate, and the
    // primary attack positions must match the source clock with zero error;
    // the dry-input 16-attack self-check at 1x (240 quiet frames) is unchanged.
    // The separate stereo channel-isolation and finite-output checks are
    // unchanged.
    let [input] = fixture::<1>(PERCUSSIVE_ATTACKS);
    let dry = attacks(&input, ATTACK_MIN_QUIET_FRAMES);
    assert_eq!(dry, (0..16).map(|n| n * 12_000).collect::<Vec<_>>());
    for speed in [0.5, 1.0, 1.5, 2.0] {
        let [actual] = render(&mut prepare::<1>(speed), [&input], REGULAR, &[]);
        assert_eq!(actual.len(), (input.len() as f64 / speed) as usize);
        let min_quiet_frames = (ATTACK_MIN_QUIET_FRAMES as f64 / speed).round() as usize;
        let onsets = attacks(&actual, min_quiet_frames);
        println!("WSOLA {speed}x detected {} at {onsets:?}", onsets.len());
        assert_eq!(onsets.len(), dry.len());
        let errors: Vec<_> = onsets
            .iter()
            .zip(&dry)
            .map(|(&output, &source)| output as isize - (source as f64 / speed).round() as isize)
            .collect();
        let max_error = errors.iter().map(|error| error.abs()).max().unwrap();
        println!("WSOLA {speed}x position errors {errors:?}, max abs error {max_error} frames");
        assert_eq!(
            max_error, 0,
            "WSOLA {speed}x primary attack positions must match the source clock exactly"
        );
    }
}

const CLAIM_ONSET_FRAMES: usize = 96;
const CLAIM_LENGTH_FRAMES: usize = 2048;
const CLAIM_DECAY_FRAMES: f64 = 4096.0;

fn source_clock_positions(
    total_frames: usize,
    initial_rate: f64,
    changes: &[RatioChange],
) -> Vec<f64> {
    let mut clock = Vec::with_capacity(total_frames);
    let mut position = 0.0_f64;
    let mut current_rate = initial_rate;
    let mut next_change = 0;
    for frame in 0..total_frames {
        if let Some(change) = changes.get(next_change) {
            if change.output_frame_offset == frame {
                current_rate = change.playback_rate_ratio.get();
                next_change += 1;
            }
        }
        clock.push(position);
        position += current_rate;
    }
    clock
}

fn claim_output_range(clock: &[f64], onset: usize) -> std::ops::Range<usize> {
    let start = clock
        .iter()
        .position(|&position| position >= onset as f64)
        .unwrap_or(clock.len());
    assert!(
        start < clock.len(),
        "the source clock must reach the claim onset"
    );
    assert_eq!(
        clock[start], onset as f64,
        "this fixture must cross the onset at a whole source frame"
    );
    let end = clock[start..]
        .iter()
        .position(|&position| position - onset as f64 >= CLAIM_LENGTH_FRAMES as f64)
        .map_or(clock.len(), |offset| start + offset);
    start..end
}

fn abrupt_envelope_input(frames: usize, decaying: bool) -> Vec<f32> {
    let mut input = vec![0.0_f32; frames];
    for (frame, sample) in input.iter_mut().enumerate().skip(CLAIM_ONSET_FRAMES) {
        let elapsed = (frame - CLAIM_ONSET_FRAMES) as f64;
        *sample = if decaying {
            (0.5 * (-elapsed / CLAIM_DECAY_FRAMES).exp()) as f32
        } else {
            0.5
        };
    }
    input
}

fn expected_envelope_at_source(source_position: f64, decaying: bool) -> f64 {
    if source_position < CLAIM_ONSET_FRAMES as f64 {
        return 0.0;
    }
    if decaying {
        0.5 * (-(source_position - CLAIM_ONSET_FRAMES as f64) / CLAIM_DECAY_FRAMES).exp()
    } else {
        0.5
    }
}

fn rms(samples: &[f32]) -> f64 {
    (samples
        .iter()
        .map(|&sample| {
            let sample = f64::from(sample);
            sample * sample
        })
        .sum::<f64>()
        / samples.len() as f64)
        .sqrt()
}

fn expected_envelope_rms(clock: &[f64], start: usize, end: usize, decaying: bool) -> f64 {
    let energy: f64 = clock[start..end]
        .iter()
        .map(|&position| {
            let amplitude = expected_envelope_at_source(position, decaying);
            amplitude * amplitude
        })
        .sum();
    (energy / (end - start) as f64).sqrt()
}

fn assert_claim_window_energy(
    label: &str,
    output: &[f32],
    clock: &[f64],
    claim_start: usize,
    analysis_end: usize,
    decaying: bool,
) {
    const WINDOW: usize = 512;
    let mut ratios = Vec::new();
    let mut start = claim_start;
    while start + WINDOW <= analysis_end {
        let end = start + WINDOW;
        let expected = expected_envelope_rms(clock, start, end, decaying);
        let actual = rms(&output[start..end]);
        let ratio = actual / expected;
        ratios.push((start, ratio));
        assert!(
            (0.5..=1.5).contains(&ratio),
            "WSOLA {label} claim window {start}..{end} RMS ratio {ratio:.3} outside 0.5..1.5 (actual {actual:.6}, expected {expected:.6})"
        );
        start += WINDOW;
    }
    assert!(
        !ratios.is_empty(),
        "WSOLA {label} must observe at least one full claim window"
    );
    let minimum = ratios
        .iter()
        .map(|(_, ratio)| *ratio)
        .fold(f64::INFINITY, f64::min);
    let maximum = ratios
        .iter()
        .map(|(_, ratio)| *ratio)
        .fold(0.0_f64, f64::max);
    println!(
        "WSOLA {label} claim RMS ratios {minimum:.3}..{maximum:.3} over {} windows",
        ratios.len()
    );
}

#[test]
fn time_stretch_wsola_claims_keep_rate_scaled_energy_without_gap_or_doubling() {
    let frames = 8192;
    for (name, decaying) in [("plateau", false), ("decaying", true)] {
        for speed in [0.5_f64, 1.0, 1.5, 2.0] {
            let input = abrupt_envelope_input(frames, decaying);
            let [output] = render(&mut prepare::<1>(speed), [&input], REGULAR, &[]);
            let clock = source_clock_positions(output.len(), speed, &[]);
            let claim = claim_output_range(&clock, CLAIM_ONSET_FRAMES);
            let old_claim_end = claim.start + CLAIM_LENGTH_FRAMES;
            let analysis_end = claim.end.max(old_claim_end).min(output.len());
            assert_claim_window_energy(
                &format!("{name} {speed}x"),
                &output,
                &clock,
                claim.start,
                analysis_end,
                decaying,
            );
        }
    }

    for (name, decaying) in [("plateau", false), ("decaying", true)] {
        let input = abrupt_envelope_input(frames, decaying);
        let change = RatioChange {
            output_frame_offset: 256,
            playback_rate_ratio: rate(0.5),
        };
        let [output] = render(&mut prepare::<1>(2.0), [&input], REGULAR, &[change]);
        let clock = source_clock_positions(output.len(), 2.0, &[change]);
        let claim = claim_output_range(&clock, CLAIM_ONSET_FRAMES);
        let old_claim_end = claim.start + CLAIM_LENGTH_FRAMES;
        let analysis_end = claim.end.max(old_claim_end).min(output.len());
        assert_claim_window_energy(
            &format!("{name} 2x-to-0.5x ratio change"),
            &output,
            &clock,
            claim.start,
            analysis_end,
            decaying,
        );
    }
}

fn window_tone_amplitude(samples: &[f32], frequency_hz: f64) -> f64 {
    let omega = std::f64::consts::TAU * frequency_hz / f64::from(SAMPLE_RATE_HZ);
    let (mut real, mut imaginary) = (0.0, 0.0);
    for (frame, &sample) in samples.iter().enumerate() {
        let (sine, cosine) = (omega * frame as f64).sin_cos();
        real += f64::from(sample) * cosine;
        imaginary += f64::from(sample) * sine;
    }
    2.0 * real.hypot(imaginary) / samples.len() as f64
}

#[test]
fn time_stretch_wsola_long_tone_streams_keep_rms_and_pitch_after_history_wrap() {
    const SILENCE: usize = 64;
    const SEGMENT: usize = 4096;
    const WINDOW: usize = 1024;
    let frequencies = [440.0_f64, 880.0, 1320.0];
    let amplitudes = [0.2_f32, 0.3, 0.4];
    let frames = SILENCE + 3 * SEGMENT;
    let mut input = vec![0.0_f32; frames];
    for (segment, (frequency, amplitude)) in frequencies.iter().zip(amplitudes).enumerate() {
        let start = SILENCE + segment * SEGMENT;
        for offset in 0..SEGMENT {
            let time = offset as f64 / f64::from(SAMPLE_RATE_HZ);
            input[start + offset] =
                (f64::from(amplitude) * (std::f64::consts::TAU * frequency * time).sin()) as f32;
        }
    }

    for speed in [0.5_f64, 1.0, 1.5, 2.0] {
        let [regular] = render(&mut prepare::<1>(speed), [&input], REGULAR, &[]);
        let [irregular] = render(&mut prepare::<1>(speed), [&input], IRREGULAR, &[]);
        assert_eq!(irregular, regular);
        for segment in 1..3 {
            let center = (SILENCE + segment * SEGMENT + SEGMENT / 2) as f64 / speed;
            let start = center.round() as usize - WINDOW / 2;
            let end = start + WINDOW;
            assert!(
                end <= regular.len(),
                "WSOLA {speed}x rendered {} frames, too short for segment {segment} window {start}..{end}",
                regular.len()
            );
            let window = &regular[start..end];
            let expected_rms = f64::from(amplitudes[segment]) / 2.0_f64.sqrt();
            let actual_rms = rms(window);
            println!(
                "WSOLA {speed}x wrapped segment {segment} window {start}..{end} RMS {actual_rms:.4} expected {expected_rms:.4}"
            );
            assert!(
                (actual_rms - expected_rms).abs() <= expected_rms * 0.25,
                "WSOLA {speed}x wrapped segment {segment} RMS {actual_rms:.4} outside 25% of {expected_rms:.4}"
            );

            let target = window_tone_amplitude(window, frequencies[segment]);
            assert!(
                target > expected_rms * 1.2,
                "WSOLA {speed}x wrapped segment {segment} target amplitude {target:.4} too weak"
            );
            for (other, frequency) in frequencies.iter().enumerate() {
                if other == segment {
                    continue;
                }
                let leak = window_tone_amplitude(window, *frequency);
                assert!(
                    target > 4.0 * leak,
                    "WSOLA {speed}x wrapped segment {segment} target {target:.4} does not dominate {frequency} Hz leak {leak:.4}"
                );
            }
        }
    }
}

fn collect_rust_sources(directory: &Path, files: &mut Vec<PathBuf>) {
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(_) => return,
    };
    for entry in entries {
        let path = entry.unwrap().path();
        if path.is_dir() {
            collect_rust_sources(&path, files);
        } else if path.extension().and_then(|extension| extension.to_str()) == Some("rs") {
            files.push(path);
        }
    }
}

#[test]
fn time_stretch_private_callers_zero() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .unwrap();
    let mut files = Vec::new();
    for entry in fs::read_dir(root.join("crates")).unwrap() {
        let source = entry.unwrap().path().join("src");
        collect_rust_sources(&source, &mut files);
    }
    let source = root.join("src");
    if source.is_dir() {
        collect_rust_sources(&source, &mut files);
    }

    // Exclusions: the defining time-stretch module, its declaration in
    // primitives/mod.rs, and every test file/directory under the scanned roots.
    let defining_module = root.join("crates/daw-dsp/src/primitives/time_stretch");
    let module_declaration = root.join("crates/daw-dsp/src/primitives/mod.rs");
    files.retain(|path| {
        !path.starts_with(&defining_module)
            && path != &module_declaration
            && !path
                .components()
                .any(|component| component.as_os_str() == "tests")
            && !path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.ends_with("_test.rs") || name.ends_with("_tests.rs"))
    });

    // This scan is limited to the two removed private Crumbs warp entry
    // points, `crumbs::warp::phase_vocoder` and `crumbs::warp::wsola`. The
    // public time-stretch executor surface is intended, and `WsolaProcessor`
    // is a public name there, so it is not a forbidden private reference.
    let forbidden = [
        "crumbs::warp",
        "warp::phase_vocoder",
        "warp::wsola",
        "mod warp",
        "PhaseVocoder",
    ];
    let mut violations = Vec::new();
    for file in &files {
        let text = fs::read_to_string(file).unwrap();
        for pattern in forbidden {
            if text.contains(pattern) {
                violations.push(format!("{} matches {pattern:?}", file.display()));
            }
        }
    }
    assert!(
        files
            .iter()
            .any(|path| path.ends_with("crates/daw-dsp/src/lib.rs")),
        "the production Rust source scan must cover the daw-dsp crate"
    );
    assert!(
        violations.is_empty(),
        "production Rust must not reference the removed private Crumbs warp entry points: {violations:#?}"
    );
}

#[test]
fn time_stretch_wsola_publishes_preparation_capabilities_and_timing() {
    let processor = prepare::<1>(0.8);
    let prepared = processor.prepared();
    assert_eq!(
        prepared.capabilities(),
        TimeStretchCapabilities {
            min_sample_rate_hz: 8_000,
            max_sample_rate_hz: 192_000,
            min_input_frames: 1,
            max_input_frames: MAX_BLOCK,
            min_output_frames: 1,
            max_output_frames: MAX_BLOCK,
            channel_support: ChannelSupport::MonoAndStereo,
            min_playback_rate_ratio: rate(0.5),
            max_playback_rate_ratio: rate(2.0),
            processing_class: ProcessingClass::RealtimeStreaming,
            bypass_policy: BypassPolicy::Unsupported,
        }
    );
    assert_eq!(
        prepared.processing_class(),
        ProcessingClass::RealtimeStreaming
    );
    assert_eq!(prepared.bypass_policy(), BypassPolicy::Unsupported);
    assert_eq!(
        prepared.timing(),
        TimeStretchTiming {
            latency_frames: 1024,
            tail_frames: 3072,
        }
    );
    assert_eq!(prepared.channel_layout(), ChannelLayout::Mono);
    assert_eq!(prepared.sample_rate_hz(), SAMPLE_RATE_HZ);
    assert_eq!(prepared.initial_playback_rate_ratio(), rate(0.8));
    assert_eq!(prepared.plan_generation(), generation());
    assert_eq!(processor.prepared().capabilities(), prepared.capabilities());
    assert_eq!(
        prepare::<2>(1.0).prepared().channel_layout(),
        ChannelLayout::Stereo
    );
}

#[test]
fn time_stretch_wsola_rejects_every_invalid_request_variant_before_mutation() {
    let [input] = fixture::<1>(CHARACTERIZATION_INPUT);
    let mut processor = prepare::<1>(0.8);
    let mut output = [SENTINEL; 128];
    let stale = PlanGeneration::new(2).unwrap();

    let invalid = processor.process(ProcessRequest {
        input: &[&input[..128]],
        output: &mut [&mut output],
        block_start_frame: 0,
        plan_generation: stale,
        ratio_changes: &[],
    });
    assert_eq!(
        invalid,
        Err(TimeStretchError::StalePlan {
            prepared: generation(),
            requested: stale,
        })
    );
    let invalid = processor.drain(DrainRequest {
        output: &mut [&mut output],
        plan_generation: stale,
    });
    assert_eq!(
        invalid,
        Err(TimeStretchError::StalePlan {
            prepared: generation(),
            requested: stale,
        })
    );
    let invalid = processor.reset(Discontinuity {
        kind: DiscontinuityKind::Seek,
        next_source_frame: 0,
        playback_rate_ratio: rate(1.0),
        plan_generation: stale,
    });
    assert_eq!(
        invalid,
        Err(TimeStretchError::StalePlan {
            prepared: generation(),
            requested: stale,
        })
    );

    let invalid = processor.process(ProcessRequest {
        input: &[&input[..128], &input[..128]],
        output: &mut [&mut output],
        block_start_frame: 0,
        plan_generation: generation(),
        ratio_changes: &[],
    });
    assert_eq!(
        invalid,
        Err(TimeStretchError::UnsupportedChannelCount {
            requested: 2,
            supported: ChannelSupport::MonoAndStereo,
        })
    );
    let mut second_output = [SENTINEL; 128];
    let invalid = processor.process(ProcessRequest {
        input: &[&input[..128]],
        output: &mut [&mut output, &mut second_output],
        block_start_frame: 0,
        plan_generation: generation(),
        ratio_changes: &[],
    });
    assert_eq!(
        invalid,
        Err(TimeStretchError::UnsupportedChannelCount {
            requested: 2,
            supported: ChannelSupport::MonoAndStereo,
        })
    );
    let invalid = processor.drain(DrainRequest {
        output: &mut [&mut output, &mut second_output],
        plan_generation: generation(),
    });
    assert_eq!(
        invalid,
        Err(TimeStretchError::UnsupportedChannelCount {
            requested: 2,
            supported: ChannelSupport::MonoAndStereo,
        })
    );

    let mut stereo = prepare::<2>(0.8);
    let mut stereo_left = [SENTINEL; 128];
    let mut stereo_right = [SENTINEL; 128];
    let short = &input[..127];
    let invalid = stereo.process(ProcessRequest {
        input: &[&input[..128], short],
        output: &mut [&mut stereo_left, &mut stereo_right],
        block_start_frame: 0,
        plan_generation: generation(),
        ratio_changes: &[],
    });
    assert_eq!(
        invalid,
        Err(TimeStretchError::MismatchedChannelFrames {
            channel: 1,
            expected: 128,
            actual: 127,
        })
    );
    let invalid = stereo.process(ProcessRequest {
        input: &[&input[..128], &input[..128]],
        output: &mut [&mut stereo_left[..127], &mut stereo_right],
        block_start_frame: 0,
        plan_generation: generation(),
        ratio_changes: &[],
    });
    assert_eq!(
        invalid,
        Err(TimeStretchError::MismatchedChannelFrames {
            channel: 1,
            expected: 127,
            actual: 128,
        })
    );

    let invalid = processor.process(ProcessRequest {
        input: &[&input[..128]],
        output: &mut [&mut output[..0]],
        block_start_frame: 0,
        plan_generation: generation(),
        ratio_changes: &[],
    });
    assert_eq!(
        invalid,
        Err(TimeStretchError::UnsupportedFrameCount {
            buffer: BufferDirection::Output,
            requested: 0,
            min: 1,
            max: MAX_BLOCK,
        })
    );
    let mut oversized = [SENTINEL; MAX_BLOCK + 1];
    let invalid = processor.process(ProcessRequest {
        input: &[&input[..128]],
        output: &mut [&mut oversized],
        block_start_frame: 0,
        plan_generation: generation(),
        ratio_changes: &[],
    });
    assert_eq!(
        invalid,
        Err(TimeStretchError::UnsupportedFrameCount {
            buffer: BufferDirection::Output,
            requested: MAX_BLOCK + 1,
            min: 1,
            max: MAX_BLOCK,
        })
    );
    assert_eq!(oversized, [SENTINEL; MAX_BLOCK + 1]);

    let empty: &[f32] = &[];
    let invalid = processor.process(ProcessRequest {
        input: &[empty],
        output: &mut [&mut output],
        block_start_frame: 0,
        plan_generation: generation(),
        ratio_changes: &[],
    });
    assert_eq!(
        invalid,
        Err(TimeStretchError::UnsupportedFrameCount {
            buffer: BufferDirection::Input,
            requested: 0,
            min: 1,
            max: MAX_BLOCK,
        })
    );

    let invalid = processor.process(ProcessRequest {
        input: &[&input[..128]],
        output: &mut [&mut output],
        block_start_frame: 0,
        plan_generation: generation(),
        ratio_changes: &[RatioChange {
            output_frame_offset: 64,
            playback_rate_ratio: rate(0.4),
        }],
    });
    assert_eq!(
        invalid,
        Err(TimeStretchError::UnsupportedPlaybackRateRatio {
            requested: 0.4,
            min: 0.5,
            max: 2.0,
        })
    );
    let invalid = processor.process(ProcessRequest {
        input: &[&input[..128]],
        output: &mut [&mut output],
        block_start_frame: 0,
        plan_generation: generation(),
        ratio_changes: &[RatioChange {
            output_frame_offset: 64,
            playback_rate_ratio: rate(2.5),
        }],
    });
    assert_eq!(
        invalid,
        Err(TimeStretchError::UnsupportedPlaybackRateRatio {
            requested: 2.5,
            min: 0.5,
            max: 2.0,
        })
    );

    let invalid = processor.process(ProcessRequest {
        input: &[&input[..128]],
        output: &mut [&mut output],
        block_start_frame: 0,
        plan_generation: generation(),
        ratio_changes: &[
            RatioChange {
                output_frame_offset: 64,
                playback_rate_ratio: rate(1.0),
            },
            RatioChange {
                output_frame_offset: 64,
                playback_rate_ratio: rate(1.5),
            },
        ],
    });
    assert_eq!(
        invalid,
        Err(TimeStretchError::InvalidRatioBoundary {
            index: 1,
            output_frame_offset: 64,
            output_frame_count: 128,
        })
    );
    let invalid = processor.process(ProcessRequest {
        input: &[&input[..128]],
        output: &mut [&mut output],
        block_start_frame: 0,
        plan_generation: generation(),
        ratio_changes: &[
            RatioChange {
                output_frame_offset: 64,
                playback_rate_ratio: rate(1.0),
            },
            RatioChange {
                output_frame_offset: 32,
                playback_rate_ratio: rate(1.5),
            },
        ],
    });
    assert_eq!(
        invalid,
        Err(TimeStretchError::InvalidRatioBoundary {
            index: 1,
            output_frame_offset: 32,
            output_frame_count: 128,
        })
    );

    assert_eq!(output, [SENTINEL; 128]);
    assert_eq!(second_output, [SENTINEL; 128]);
    assert_eq!(stereo_left, [SENTINEL; 128]);
    assert_eq!(stereo_right, [SENTINEL; 128]);
    assert_eq!(
        render(&mut processor, [&input], IRREGULAR, &[]),
        render(&mut prepare::<1>(0.8), [&input], REGULAR, &[])
    );
    assert_eq!(
        render(&mut stereo, [&input, &input], IRREGULAR, &[]),
        render(&mut prepare::<2>(0.8), [&input, &input], REGULAR, &[])
    );
}

#[test]
fn time_stretch_wsola_prepare_rejects_out_of_range_sample_rates_and_rates() {
    let request = |sample_rate_hz: u32, playback_rate: f64| PreparationRequest {
        sample_rate_hz,
        max_input_frames: MAX_BLOCK,
        max_output_frames: MAX_BLOCK,
        channel_layout: ChannelLayout::Mono,
        initial_playback_rate_ratio: rate(playback_rate),
        plan_generation: generation(),
    };
    for sample_rate_hz in [7_999, 192_001] {
        assert_eq!(
            WsolaPreparer.prepare(request(sample_rate_hz, 0.8)).err(),
            Some(TimeStretchError::UnsupportedSampleRate {
                requested: sample_rate_hz,
                min: 8_000,
                max: 192_000,
            })
        );
    }
    for playback_rate in [0.4, 2.5] {
        assert_eq!(
            WsolaPreparer
                .prepare(request(SAMPLE_RATE_HZ, playback_rate))
                .err(),
            Some(TimeStretchError::UnsupportedPlaybackRateRatio {
                requested: playback_rate,
                min: 0.5,
                max: 2.0,
            })
        );
    }
}

#[test]
fn time_stretch_wsola_reset_clears_live_claims_and_a_complete_drain_blocks_process() {
    let mut input = vec![0.0_f32; 2048];
    for sample in input.iter_mut().skip(CLAIM_ONSET_FRAMES) {
        *sample = 0.5;
    }
    let mut processor = prepare::<1>(1.0);
    let mut output = [SENTINEL; 128];
    let report = process(&mut processor, &[&input], &mut [&mut output], 0, &[]);
    assert_eq!(
        report,
        ProcessReport {
            consumed_frames: 1024,
            produced_frames: 128,
        }
    );
    assert!(output.iter().any(|sample| sample.abs() > 0.01));

    let mut produced = 128;
    loop {
        output.fill(SENTINEL);
        let status = drain(&mut processor, &mut [&mut output]);
        assert!(status.produced_frames() <= 128);
        produced += status.produced_frames();
        assert!(produced <= 128 + 3072);
        if status.is_complete() {
            break;
        }
        assert!(status.produced_frames() > 0);
    }
    assert_eq!(produced, 1024);

    output.fill(SENTINEL);
    assert_eq!(
        process(
            &mut processor,
            &[&input[1024..1152]],
            &mut [&mut output],
            1024,
            &[],
        ),
        ProcessReport {
            consumed_frames: 0,
            produced_frames: 0,
        }
    );
    assert_eq!(output, [SENTINEL; 128]);

    processor
        .reset(Discontinuity {
            kind: DiscontinuityKind::Seek,
            next_source_frame: 10_123,
            playback_rate_ratio: rate(0.8),
            plan_generation: generation(),
        })
        .unwrap();
    let new_source = &input[211..];
    assert_eq!(
        render(&mut processor, [new_source], IRREGULAR, &[]),
        render(&mut prepare::<1>(0.8), [new_source], REGULAR, &[])
    );
}

#[test]
fn time_stretch_wsola_stereo_hard_attacks_stay_in_their_own_channel() {
    let frames = 4096;
    let mut left = vec![0.0_f32; frames];
    let mut right = vec![0.0_f32; frames];
    for sample in &mut left[CLAIM_ONSET_FRAMES..608] {
        *sample = 0.5;
    }
    for sample in &mut right[2048..3072] {
        *sample = 0.25;
    }
    for speed in [0.5_f64, 1.0, 2.0] {
        let [rendered_left, rendered_right] =
            render(&mut prepare::<2>(speed), [&left, &right], IRREGULAR, &[]);
        let clock = source_clock_positions(rendered_left.len(), speed, &[]);
        let output_range = |source_start: usize, source_end: usize| {
            let start = clock
                .iter()
                .position(|&position| position >= source_start as f64)
                .unwrap();
            let end = clock
                .iter()
                .position(|&position| position >= source_end as f64)
                .unwrap_or(clock.len());
            start..end
        };
        let left_active = output_range(CLAIM_ONSET_FRAMES + 32, 608 - 32);
        let right_active = output_range(2048 + 32, 3072 - 32);
        assert!(
            rms(&rendered_left[left_active.clone()]) > 0.1,
            "WSOLA {speed}x left attack lost"
        );
        assert!(
            rendered_right[left_active]
                .iter()
                .all(|&sample| sample == 0.0),
            "WSOLA {speed}x left attack leaked into right channel"
        );
        assert!(
            rms(&rendered_right[right_active.clone()]) > 0.05,
            "WSOLA {speed}x right attack lost"
        );
        assert!(
            rendered_left[right_active]
                .iter()
                .all(|&sample| sample == 0.0),
            "WSOLA {speed}x right attack leaked into left channel"
        );
    }
}

#[cfg(debug_assertions)]
fn drive_without_alloc<const CHANNELS: usize>(
    processor: &mut WsolaProcessor,
    input: [&[f32]; CHANNELS],
    changes: &[RatioChange],
) -> bool {
    let mut output = [[0.0_f32; 128]; CHANNELS];
    let mut consumed = 0usize;
    let mut produced = 0usize;
    let mut heard = false;
    while consumed < input[0].len() {
        let input_end = (consumed + 128).min(input[0].len());
        let output_end = produced + 128;
        let fallback = RatioChange {
            output_frame_offset: 0,
            playback_rate_ratio: rate(1.0),
        };
        let mut events = [fallback; 2];
        let mut event_count = 0;
        for change in changes {
            if change.output_frame_offset >= produced && change.output_frame_offset < output_end {
                assert!(event_count < events.len());
                events[event_count] = RatioChange {
                    output_frame_offset: change.output_frame_offset - produced,
                    ..*change
                };
                event_count += 1;
            }
        }
        let input_slices = input.map(|channel| &channel[consumed..input_end]);
        let mut output_slices: [&mut [f32]; CHANNELS] =
            output.each_mut().map(|channel| &mut channel[..]);
        let report = processor
            .process(ProcessRequest {
                input: &input_slices,
                output: &mut output_slices,
                block_start_frame: produced as u64,
                plan_generation: generation(),
                ratio_changes: &events[..event_count],
            })
            .unwrap();
        assert!(report.consumed_frames <= input_end - consumed);
        assert!(report.produced_frames <= 128);
        assert!(report.consumed_frames > 0 || report.produced_frames > 0);
        heard |= output.iter().any(|channel| {
            channel[..report.produced_frames]
                .iter()
                .any(|sample| sample.abs() > 0.01)
        });
        consumed += report.consumed_frames;
        produced += report.produced_frames;
    }

    let before_drain = produced;
    let tail = processor.prepared().timing().tail_frames;
    loop {
        let mut output_slices: [&mut [f32]; CHANNELS] =
            output.each_mut().map(|channel| &mut channel[..]);
        let status = processor
            .drain(DrainRequest {
                output: &mut output_slices,
                plan_generation: generation(),
            })
            .unwrap();
        assert!(status.produced_frames() <= 128);
        heard |= output.iter().any(|channel| {
            channel[..status.produced_frames()]
                .iter()
                .any(|sample| sample.abs() > 0.01)
        });
        produced += status.produced_frames();
        assert!(produced - before_drain <= tail);
        if status.is_complete() {
            break;
        }
        assert!(status.produced_frames() > 0);
    }
    heard
}

#[cfg(debug_assertions)]
#[test]
fn time_stretch_wsola_dense_stereo_and_ratio_events_allocate_nothing() {
    let mut dense = vec![0.0_f32; 4096];
    for onset in (64..dense.len()).step_by(65) {
        dense[onset] = 0.5;
    }
    for speed in [0.5_f64, 1.5, 2.0] {
        let mut processor = prepare::<1>(speed);
        let heard =
            assert_no_alloc::assert_no_alloc(|| drive_without_alloc(&mut processor, [&dense], &[]));
        assert!(heard, "WSOLA {speed}x dense claims must produce audio");
    }

    let mut left = vec![0.0_f32; 2048];
    for (frame, sample) in left.iter_mut().enumerate().skip(CLAIM_ONSET_FRAMES) {
        *sample =
            (0.5 * (-((frame - CLAIM_ONSET_FRAMES) as f64) / CLAIM_DECAY_FRAMES).exp()) as f32;
    }
    let right: Vec<f32> = left.iter().map(|sample| -sample).collect();
    for speed in [0.5_f64, 1.5, 2.0] {
        let mut processor = prepare::<2>(speed);
        let heard = assert_no_alloc::assert_no_alloc(|| {
            drive_without_alloc(&mut processor, [&left, &right], &[])
        });
        assert!(heard, "WSOLA {speed}x stereo claims must produce audio");
    }

    let change = RatioChange {
        output_frame_offset: 256,
        playback_rate_ratio: rate(2.0),
    };
    let mut processor = prepare::<1>(1.0);
    let heard = assert_no_alloc::assert_no_alloc(|| {
        drive_without_alloc(&mut processor, [&dense], &[change])
    });
    assert!(heard, "WSOLA ratio event must produce audio");
}
