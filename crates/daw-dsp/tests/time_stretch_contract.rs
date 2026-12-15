#![allow(clippy::unwrap_used, reason = "tests assert by unwrapping")]

use daw_dsp::primitives::time_stretch::{
    BufferDirection, ChannelLayout, Discontinuity, DiscontinuityKind, DrainRequest, DrainStatus,
    PlanGeneration, PlaybackRateRatio, PreparationRequest, ProcessReport, ProcessRequest,
    RatioChange, StreamingTimeStretchProcessor, TimeStretchError, TimeStretchPreparer,
    WsolaPreparer, WsolaProcessor,
};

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
    assert_eq!(attacks(&regular[0]), [384, 1665]);
    assert_eq!(attacks(&regular[1]), [384, 1665]);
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
        let observed = attacks(&output);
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
        assert_eq!(attacks(&regular), [65, 2112]);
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

fn attacks(pcm: &[f32]) -> Vec<usize> {
    let min_quiet_frames = 240;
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
    let [input] = fixture::<1>(PERCUSSIVE_ATTACKS);
    let dry = attacks(&input);
    assert_eq!(dry, (0..16).map(|n| n * 12_000).collect::<Vec<_>>());
    for speed in [0.5, 1.0, 1.5, 2.0] {
        let [actual] = render(&mut prepare::<1>(speed), [&input], REGULAR, &[]);
        assert_eq!(actual.len(), (input.len() as f64 / speed) as usize);
        let onsets = attacks(&actual);
        println!("WSOLA {speed}x detected {} at {onsets:?}", onsets.len());
        assert_eq!(onsets.len(), dry.len());
        let errors: Vec<_> = onsets
            .iter()
            .zip(&dry)
            .map(|(&output, &source)| output as isize - (source as f64 / speed).round() as isize)
            .collect();
        let max_error = errors.iter().map(|error| error.abs()).max().unwrap();
        println!("WSOLA {speed}x position errors {errors:?}, max abs error {max_error} frames");
        assert!(max_error <= 240);
    }
}
