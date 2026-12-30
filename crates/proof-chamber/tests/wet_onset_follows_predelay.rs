//! Prompt engines begin within their build-up tolerance after the requested
//! Pre-Delay at a rate-independent clock time, and continuous engines keep
//! sounding through their tails.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests assert by unwrapping and fail by panicking"
)]

use proof_chamber::ProofChamberInstance;

/// Both supported rates, compared in seconds so a buffer length tied to one
/// rate cannot agree at both.
const SAMPLE_RATES: [f32; 2] = [44_100.0, 48_000.0];
const BLOCK: usize = 128;

/// Length of the exciting burst, in samples.
const BURST_FRAMES: usize = 512;
const BURST_LEVEL: f32 = 0.8;

/// Blocks of silence before the burst so the mix-smoothing dry residue falls
/// far below the audibility floor.
const PREROLL_BLOCKS: usize = 400;

/// Fraction of a render's own peak that counts as sounding, so a quiet engine
/// is measured on its own terms.
const AUDIBILITY_FRACTION: f32 = 1e-3;

/// Silence an engine may add on top of its Pre-Delay before it must sound.
const MAX_BUILD_UP_MS: f32 = 20.0;

/// Window length of the RMS envelope the interior-hole test measures.
const ENVELOPE_WINDOW_MS: f32 = 5.0;

/// How far below its own peak a sounding tail's RMS envelope may dip before the
/// dip is a hole.
const HOLE_FLOOR_DB: f32 = -120.0;

/// How far apart the same onset may land on the clock at two sample rates.
const CROSS_RATE_TOLERANCE_MS: f32 = 0.1;

const PLATE: f32 = 0.0;
const FDN_8: f32 = 1.0;
const FDN_16: f32 = 2.0;
const SPRING: f32 = 3.0;

/// Algorithms expected to sound as soon as their Pre-Delay expires. Reverse
/// fills a buffer and plays it backwards, so it starts late by design.
const PROMPT_ENGINES: [(f32, &str); 4] = [
    (PLATE, "Plate"),
    (FDN_8, "FDN-8"),
    (FDN_16, "FDN-16"),
    (SPRING, "Spring"),
];

/// Algorithms whose tail must remain continuous once it starts. Spring's tail
/// repeats with gaps between the repeats, and Reverse's 25 ms output is shorter
/// than the dip window.
const CONTINUOUS_ENGINES: [(f32, &str); 3] = [
    (PLATE, "Plate"),
    (FDN_8, "FDN-8"),
    (FDN_16, "FDN-16"),
];

struct Render {
    left: Vec<f32>,
    right: Vec<f32>,
    sample_rate: f32,
}

impl Render {
    fn peak(&self) -> f32 {
        let l = self.left.iter().fold(0.0_f32, |a, b| a.max(b.abs()));
        self.right.iter().fold(l, |a, b| a.max(b.abs()))
    }

    fn floor(&self) -> f32 {
        self.peak() * AUDIBILITY_FRACTION
    }

    fn channels(&self) -> [(&'static str, &[f32]); 2] {
        [("left", &self.left), ("right", &self.right)]
    }

    /// Seconds, so two rates can be compared against one another rather than
    /// each against its own sample count.
    fn seconds(&self, samples: usize) -> f32 {
        samples as f32 / self.sample_rate
    }

    fn ms(&self, samples: usize) -> f32 {
        self.seconds(samples) * 1000.0
    }

    fn samples_in_ms(&self, milliseconds: f32) -> usize {
        (milliseconds / 1000.0 * self.sample_rate) as usize
    }

    fn envelope(&self, channel: &[f32]) -> Vec<f32> {
        rms_envelope(channel, self.sample_rate)
    }
}

fn process_stereo_block(
    instance: &mut ProofChamberInstance,
    input: &[f32; BLOCK],
) -> ([f32; BLOCK], [f32; BLOCK]) {
    let left_ptr = instance.process(input, input, BLOCK as u32);
    assert!(!left_ptr.is_null(), "process returned a null buffer");
    let right_ptr = instance.get_right_ptr();

    let mut left = [0.0_f32; BLOCK];
    let mut right = [0.0_f32; BLOCK];
    for i in 0..BLOCK {
        // SAFETY: `left_ptr` and `right_ptr` point to the instance's `out_left`
        // and `out_right`, each an initialised `PROOF_CHAMBER_BLOCK_FRAMES`-sample
        // buffer allocated at construction and never resized; `i < BLOCK`, and
        // the instance is not touched before both reads.
        left[i] = unsafe { *left_ptr.add(i) };
        right[i] = unsafe { *right_ptr.add(i) };
    }
    (left, right)
}

fn render(sample_rate: f32, algorithm: f32, settings: &[(&str, f32)], frames: usize) -> Render {
    let mut instance = ProofChamberInstance::new(sample_rate);
    instance.set_param("algorithm", algorithm);
    instance.set_param("mix", 1.0);
    for (name, value) in settings {
        instance.set_param(name, *value);
    }

    let silence = [0.0_f32; BLOCK];
    for _ in 0..PREROLL_BLOCKS {
        instance.process(&silence, &silence, BLOCK as u32);
    }

    let mut left = Vec::with_capacity(frames);
    let mut right = Vec::with_capacity(frames);
    let mut index = 0;
    while index < frames {
        let block: [f32; BLOCK] = std::array::from_fn(|i| {
            if index + i < BURST_FRAMES {
                BURST_LEVEL
            } else {
                0.0
            }
        });
        let (left_block, right_block) = process_stereo_block(&mut instance, &block);
        left.extend_from_slice(&left_block);
        right.extend_from_slice(&right_block);
        index += BLOCK;
    }

    Render {
        left,
        right,
        sample_rate,
    }
}

fn first_sounding(channel: &[f32], floor: f32) -> Option<usize> {
    channel.iter().position(|s| s.abs() > floor)
}

fn last_sounding(channel: &[f32], floor: f32) -> Option<usize> {
    channel.iter().rposition(|s| s.abs() > floor)
}

/// RMS in fixed-length windows: a tail crosses zero every cycle, so sustained
/// window level shows whether it is still sounding. The window is a duration,
/// so it covers the same time span at every rate.
fn rms_envelope(channel: &[f32], sample_rate: f32) -> Vec<f32> {
    let window = (ENVELOPE_WINDOW_MS / 1000.0 * sample_rate) as usize;
    channel
        .chunks(window)
        .map(|chunk| (chunk.iter().map(|s| s * s).sum::<f32>() / chunk.len() as f32).sqrt())
        .collect()
}

fn db_below(value: f32, reference: f32) -> f32 {
    if value <= 0.0 {
        return f32::NEG_INFINITY;
    }
    20.0 * (value / reference).log10()
}

#[test]
fn every_prompt_engine_starts_within_its_build_up_after_the_predelay() {
    for sample_rate in SAMPLE_RATES {
        for (algorithm, name) in PROMPT_ENGINES {
            for predelay_ms in [0.0_f32, 5.0, 25.0, 100.0] {
                for size in [0.0_f32, 0.75, 1.0] {
                    let render = render(
                        sample_rate,
                        algorithm,
                        &[("predelay", predelay_ms), ("size", size)],
                        sample_rate as usize,
                    );
                    let floor = render.floor();
                    assert!(
                        render.peak() > 1e-3,
                        "{name} at {sample_rate} Hz, predelay {predelay_ms} ms, \
                         size {size} rendered peak {:e}; the onset measurement \
                         requires a peak above 1e-3",
                        render.peak()
                    );

                    let budget = render.samples_in_ms(MAX_BUILD_UP_MS);
                    let requested = render.samples_in_ms(predelay_ms);
                    let limit = requested + budget;

                    for (side, channel) in render.channels() {
                        let started = first_sounding(channel, floor).unwrap_or_else(|| {
                            panic!(
                                "{name} {side} at {sample_rate} Hz, predelay \
                                 {predelay_ms} ms, size {size} never rose above \
                                 {floor:e} in one second"
                            )
                        });
                        assert!(
                            started <= limit,
                            "{name} {side} at {sample_rate} Hz, predelay \
                             {predelay_ms} ms, size {size}: first sounding sample \
                             {started} ({:.1} ms) exceeds the limit {limit} \
                             samples ({:.1} ms) = {requested} samples of Pre-Delay \
                             plus {budget} samples ({MAX_BUILD_UP_MS:.1} ms) of \
                             build-up; late by {:.1} ms",
                            render.ms(started),
                            render.ms(limit),
                            render.ms(started.saturating_sub(limit))
                        );
                    }
                }
            }
        }
    }
}

/// The same onset must land within the cross-rate tolerance at both sample rates.
#[test]
fn onset_lands_at_the_same_time_on_the_clock_at_every_rate() {
    for (algorithm, name) in PROMPT_ENGINES {
        for predelay_ms in [0.0_f32, 5.0, 25.0, 100.0] {
            let mut measured: Vec<(f32, f32)> = Vec::new();
            for sample_rate in SAMPLE_RATES {
                let render = render(
                    sample_rate,
                    algorithm,
                    &[("predelay", predelay_ms)],
                    sample_rate as usize,
                );
                let floor = render.floor();
                let started = first_sounding(&render.left, floor).unwrap_or_else(|| {
                    panic!("{name} never sounded at {sample_rate} Hz, predelay {predelay_ms} ms")
                });
                measured.push((sample_rate, render.seconds(started)));
            }

            let (first_rate, first) = measured[0];
            for &(rate, seconds) in &measured[1..] {
                assert!(
                    (seconds - first).abs() * 1000.0 < CROSS_RATE_TOLERANCE_MS,
                    "{name} at Pre-Delay {predelay_ms} ms starts {first:.5} s after \
                     the burst at {first_rate} Hz and {seconds:.5} s at {rate} Hz; \
                     difference {:.4} ms must be below the {CROSS_RATE_TOLERANCE_MS} \
                     ms tolerance",
                    (seconds - first).abs() * 1000.0
                );
            }
        }
    }
}

#[test]
fn spring_onset_tracks_the_predelay_it_was_given() {
    for sample_rate in SAMPLE_RATES {
        let prompt = render(
            sample_rate,
            SPRING,
            &[("predelay", 0.0)],
            sample_rate as usize,
        );
        let delayed = render(
            sample_rate,
            SPRING,
            &[("predelay", 100.0)],
            sample_rate as usize,
        );

        let prompt_start = first_sounding(&prompt.left, prompt.floor()).unwrap_or_else(|| {
            panic!(
                "Spring left at {sample_rate} Hz, Pre-Delay 0 ms never rose above {:e}",
                prompt.floor()
            )
        });
        let delayed_start = first_sounding(&delayed.left, delayed.floor()).unwrap_or_else(|| {
            panic!(
                "Spring left at {sample_rate} Hz, Pre-Delay 100 ms never rose above {:e}",
                delayed.floor()
            )
        });

        let requested = delayed.samples_in_ms(100.0);
        let moved = delayed_start.saturating_sub(prompt_start);
        let tolerance = delayed.samples_in_ms(MAX_BUILD_UP_MS);
        assert!(
            moved.abs_diff(requested) <= tolerance,
            "Spring left at {sample_rate} Hz: moving Pre-Delay from 0 to 100 ms \
             moved onset by {moved} samples ({:.1} ms), expected {requested} \
             samples ({:.1} ms) within {tolerance} samples ({MAX_BUILD_UP_MS:.1} \
             ms); onsets were {prompt_start} and {delayed_start}",
            delayed.ms(moved),
            delayed.ms(requested)
        );
    }
}

#[test]
fn no_engine_goes_silent_in_the_middle_of_its_own_tail() {
    for sample_rate in SAMPLE_RATES {
        for (algorithm, name) in CONTINUOUS_ENGINES {
            for predelay_ms in [0.0_f32, 25.0] {
                let render = render(
                    sample_rate,
                    algorithm,
                    &[("predelay", predelay_ms)],
                    (sample_rate * 5.0) as usize,
                );
                assert!(
                    render.peak() > 1e-3,
                    "{name} at {sample_rate} Hz, predelay {predelay_ms} ms \
                     rendered peak {:e}; the envelope measurement requires a \
                     peak above 1e-3",
                    render.peak()
                );

                for (side, channel) in render.channels() {
                    let envelope = render.envelope(channel);
                    let envelope_peak = envelope.iter().fold(0.0_f32, |a, b| a.max(*b));
                    let sounding = envelope_peak * AUDIBILITY_FRACTION;

                    let Some(first) = envelope.iter().position(|w| *w > sounding) else {
                        panic!(
                            "{name} {side} at {sample_rate} Hz, predelay \
                             {predelay_ms} ms never rose above {sounding:e}"
                        );
                    };
                    let last = envelope
                        .iter()
                        .rposition(|w| *w > sounding)
                        .unwrap_or_else(|| {
                            panic!(
                                "{name} {side} at {sample_rate} Hz, predelay \
                                 {predelay_ms} ms has a first sounding window but \
                                 no last one above {sounding:e}"
                            )
                        });
                    assert!(
                        last > first + 4,
                        "{name} {side} at {sample_rate} Hz, predelay \
                         {predelay_ms} ms sounds for {} windows, which must \
                         exceed the 4-window interior between first ({first}) and \
                         last ({last}) so a dip can be measured inside the tail",
                        last - first
                    );

                    let (quietest, level) = envelope[first..=last].iter().enumerate().fold(
                        (first, f32::MAX),
                        |(qi, qv), (i, v)| {
                            if *v < qv {
                                (first + i, *v)
                            } else {
                                (qi, qv)
                            }
                        },
                    );
                    let dip = db_below(level, envelope_peak);
                    assert!(
                        dip > HOLE_FLOOR_DB,
                        "{name} {side} at {sample_rate} Hz, predelay \
                         {predelay_ms} ms: quietest window at {:.3} s is {dip:.1} \
                         dB below the envelope peak, above the {HOLE_FLOOR_DB:.1} \
                         dB hole floor; the tail's last sounding window is at \
                         {:.3} s",
                        quietest as f32 * ENVELOPE_WINDOW_MS / 1000.0,
                        last as f32 * ENVELOPE_WINDOW_MS / 1000.0
                    );
                }
            }
        }
    }
}

#[test]
fn measurements_detect_a_punched_tail_and_a_late_onset() {
    let intact: Vec<f32> = (0..48_000)
        .map(|i| (i as f32 * 0.31).sin() * (-(i as f32) / 12_000.0).exp())
        .collect();
    let reference = rms_envelope(&intact, 48_000.0);
    let reference_peak = reference.iter().fold(0.0_f32, |a, b| a.max(*b));
    let sounding = reference_peak * AUDIBILITY_FRACTION;
    let last = reference
        .iter()
        .rposition(|w| *w > sounding)
        .unwrap_or_else(|| panic!("the decaying 48 kHz sinusoid never rose above {sounding:e}"));
    let intact_dip = reference[..=last].iter().fold(f32::MAX, |a, b| a.min(*b));
    assert!(
        db_below(intact_dip, reference_peak) > HOLE_FLOOR_DB,
        "the smoothly decaying 48 kHz sinusoid falls {:.1} dB below its peak \
         inside its sounding span, which must stay above the {HOLE_FLOOR_DB:.1} \
         dB hole floor",
        db_below(intact_dip, reference_peak)
    );

    let mut punched = intact.clone();
    for sample in punched.iter_mut().take(24_000).skip(12_000) {
        *sample = 1e-18;
    }
    let holed = rms_envelope(&punched, 48_000.0);
    let holed_peak = holed.iter().fold(0.0_f32, |a, b| a.max(*b));
    let holed_last = holed
        .iter()
        .rposition(|w| *w > holed_peak * AUDIBILITY_FRACTION)
        .unwrap_or_else(|| {
            panic!(
                "the punched 48 kHz tail never rose above {:e} after the hole",
                holed_peak * AUDIBILITY_FRACTION
            )
        });
    assert!(
        holed_last * (ENVELOPE_WINDOW_MS / 1000.0 * 48_000.0) as usize > 24_000,
        "the punched 48 kHz tail's last sounding window is at {} samples, which \
         must be past the hole ending at 24_000 samples",
        holed_last * (ENVELOPE_WINDOW_MS / 1000.0 * 48_000.0) as usize
    );
    let holed_dip = holed[..=holed_last].iter().fold(f32::MAX, |a, b| a.min(*b));
    assert!(
        db_below(holed_dip, holed_peak) < HOLE_FLOOR_DB,
        "the quarter-second punch to 1e-18 in the 48 kHz tail measures {:.1} dB \
         below its peak, which must fall below the {HOLE_FLOOR_DB:.1} dB hole floor",
        db_below(holed_dip, holed_peak)
    );

    let mut late = vec![0.0_f32; 30_000];
    late[24_153] = 0.5;
    assert_eq!(
        first_sounding(&late, 1e-3),
        Some(24_153),
        "first_sounding must report the single 0.5 sample at index 24_153"
    );
    assert_eq!(
        last_sounding(&late, 1e-3),
        Some(24_153),
        "last_sounding must report the single 0.5 sample at index 24_153"
    );
}
