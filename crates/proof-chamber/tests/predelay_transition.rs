#![allow(clippy::expect_used, reason = "tests explain missing expected onset")]

use proof_chamber::ProofChamberInstance;
use std::f64::consts::TAU;

const BLOCK: usize = 128;

#[derive(Clone, Copy, Debug)]
enum Schedule {
    Short,
    Long,
    Step,
    Ramp,
}

struct Highpass {
    b0: f64,
    b1: f64,
    a1: f64,
    a2: f64,
    x1: f64,
    x2: f64,
    y1: f64,
    y2: f64,
}
impl Highpass {
    fn new(rate: usize, q: f64) -> Self {
        let angle = TAU * 4000.0 / rate as f64;
        let c = angle.cos();
        let a = angle.sin() / (2.0 * q);
        let b0 = (1.0 + c) / (2.0 * (1.0 + a));
        Self {
            b0,
            b1: -2.0 * b0,
            a1: -2.0 * c / (1.0 + a),
            a2: (1.0 - a) / (1.0 + a),
            x1: 0.0,
            x2: 0.0,
            y1: 0.0,
            y2: 0.0,
        }
    }
    fn process(&mut self, x: f64) -> f64 {
        let y = self.b0 * (x + self.x2) + self.b1 * self.x1 - self.a1 * self.y1 - self.a2 * self.y2;
        self.x2 = self.x1;
        self.x1 = x;
        self.y2 = self.y1;
        self.y1 = y;
        y
    }
}

fn process_block(engine: &mut ProofChamberInstance, input: &[f32; BLOCK]) -> [[f32; 2]; BLOCK] {
    let left = engine.process(input, input, BLOCK as u32);
    let right = engine.get_right_ptr();
    // SAFETY: process and get_right_ptr return BLOCK initialized samples owned by
    // the engine; no further processing occurs while these slices are borrowed.
    let (left, right) = unsafe {
        (
            std::slice::from_raw_parts(left, BLOCK),
            std::slice::from_raw_parts(right, BLOCK),
        )
    };
    std::array::from_fn(|i| [left[i], right[i]])
}

fn render(rate: usize, algorithm: f32, schedule: Schedule, mix: f32) -> Vec<[f32; 2]> {
    let mut engine = ProofChamberInstance::new(rate as f32);
    engine.set_param("algorithm", algorithm);
    engine.set_param_by_id(0, mix);
    engine.set_param_by_id(
        3,
        if matches!(schedule, Schedule::Long) {
            100.0
        } else {
            15.0
        },
    );
    let silence = [0.0; BLOCK];
    for _ in 0..400 {
        engine.process(&silence, &silence, BLOCK as u32);
    }
    let change = 5 * rate / (2 * BLOCK);
    let ramp = (rate / 20).div_ceil(BLOCK);
    let mut output = Vec::new();
    for b in 0..4 * rate / BLOCK {
        if matches!(schedule, Schedule::Step) && b == change {
            engine.set_param_by_id(3, 100.0);
        }
        if matches!(schedule, Schedule::Ramp) && (change..=change + ramp).contains(&b) {
            engine.set_param_by_id(3, 15.0 + 85.0 * (b - change) as f32 / ramp as f32);
        }
        let input = std::array::from_fn::<_, BLOCK, _>(|i| {
            let t = (b * BLOCK + i) as f64 / rate as f64;
            (0.25 * (TAU * 197.0 * t).sin() + 0.125 * (TAU * 269.0 * t + 0.43).sin()) as f32
        });
        output.extend(process_block(&mut engine, &input));
    }
    output
}

fn high_peak(audio: &[[f32; 2]], rate: usize) -> f64 {
    let change = 5 * rate / (2 * BLOCK) * BLOCK;
    let window = rate / 5;
    let mut filters = [
        [Highpass::new(rate, 0.541196), Highpass::new(rate, 1.306563)],
        [Highpass::new(rate, 0.541196), Highpass::new(rate, 1.306563)],
    ];
    let mut peak = 0.0_f64;
    for (i, frame) in audio.iter().enumerate() {
        for c in 0..2 {
            let first = filters[c][0].process(frame[c] as f64);
            let value = filters[c][1].process(first);
            if (change..change + window).contains(&i) {
                peak = peak.max(value.abs());
            }
        }
    }
    peak
}

#[test]
fn transitions_limit_high_frequency_transients_against_both_baselines() {
    for rate in [44_100, 48_000] {
        for algorithm in [0.0, 1.0, 2.0, 3.0] {
            let short_audio = render(rate, algorithm, Schedule::Short, 1.0);
            assert!(short_audio.iter().flatten().all(|x| x.is_finite()));
            assert!(short_audio.iter().flatten().any(|x| x.abs() > 0.001));
            let short = high_peak(&short_audio, rate);
            let long_audio = render(rate, algorithm, Schedule::Long, 1.0);
            assert!(long_audio.iter().flatten().all(|x| x.is_finite()));
            assert!(long_audio.iter().flatten().any(|x| x.abs() > 0.001));
            let long = high_peak(&long_audio, rate);
            // A modest absolute floor admits the spring tank's own high frequencies.
            let limit = short.max(long) * 2.0 + 0.005;
            for schedule in [Schedule::Step, Schedule::Ramp] {
                let audio = render(rate, algorithm, schedule, 1.0);
                assert!(audio.iter().flatten().all(|x| x.is_finite()));
                let actual = high_peak(&audio, rate);
                assert!(
                    actual <= limit,
                    "rate={rate} algorithm={algorithm} actual={actual} limit={limit}"
                );
            }
        }
    }
}

#[test]
fn reverse_is_identical_across_predelay_schedules() {
    for rate in [44_100, 48_000] {
        let baseline = render(rate, 6.0, Schedule::Short, 1.0);
        assert!(baseline.iter().flatten().all(|x| x.is_finite()));
        assert!(baseline.iter().flatten().any(|x| x.abs() > 0.001));
        for schedule in [Schedule::Long, Schedule::Step, Schedule::Ramp] {
            let actual = render(rate, 6.0, schedule, 1.0);
            for (frame, (a, b)) in baseline.iter().zip(&actual).enumerate() {
                for channel in 0..2 {
                    assert_eq!(a[channel].to_bits(), b[channel].to_bits(),
                        "rate={rate} algorithm=reverse schedule={schedule:?} frame={frame} channel={channel}");
                }
            }
        }
    }
}

#[test]
fn dry_output_is_unchanged_by_predelay_schedules() {
    for algorithm in [0.0, 1.0, 2.0, 3.0] {
        let baseline = render(48_000, algorithm, Schedule::Short, 0.0);
        assert!(
            baseline.iter().flatten().any(|x| x.abs() > 0.001),
            "dry control silent: algorithm={algorithm}"
        );
        for schedule in [Schedule::Long, Schedule::Step, Schedule::Ramp] {
            for (a, b) in baseline
                .iter()
                .zip(render(48_000, algorithm, schedule, 0.0))
            {
                assert!((a[0] - b[0]).abs() < 1e-6 && (a[1] - b[1]).abs() < 1e-6);
            }
        }
    }
}

#[test]
fn reset_and_recall_match_fresh_engine() {
    let signal = [0.25; BLOCK];
    for algorithm in [0.0, 1.0, 2.0, 3.0] {
        for delay in [0.0, 500.0] {
            let mut dirty = ProofChamberInstance::new(48_000.0);
            dirty.set_param("algorithm", algorithm);
            dirty.set_param_by_id(3, 100.0);
            dirty.process(&signal, &signal, BLOCK as u32);
            dirty.set_param_by_id(3, 15.0);
            dirty.process(&signal, &signal, BLOCK as u32);
            dirty.reset();
            let mut fresh = ProofChamberInstance::new(48_000.0);
            fresh.set_param("algorithm", algorithm);
            dirty.set_param_by_id(3, delay);
            fresh.set_param_by_id(3, delay);
            for block in 0..300 {
                let a = process_block(&mut dirty, &signal);
                let b = process_block(&mut fresh, &signal);
                for i in 0..BLOCK {
                    for channel in 0..2 {
                        assert_eq!(a[i][channel].to_bits(), b[i][channel].to_bits(),
                            "rate=48000 algorithm={algorithm} delay={delay} frame={} channel={channel}", block * BLOCK + i);
                    }
                }
            }
        }
    }
}

#[test]
fn settled_endpoints_match_equivalent_silent_histories() {
    let silence = [0.0; BLOCK];
    let burst = [0.8; BLOCK];
    for algorithm in [0.0, 1.0, 2.0, 3.0] {
        let mut onsets = [0_usize; 2];
        for (endpoint_index, endpoint) in [0.0, 500.0].into_iter().enumerate() {
            let mut fixed = ProofChamberInstance::new(48_000.0);
            let mut moved = ProofChamberInstance::new(48_000.0);
            for engine in [&mut fixed, &mut moved] {
                engine.set_param("algorithm", algorithm);
                engine.set_param_by_id(0, 1.0);
            }
            fixed.set_param_by_id(3, endpoint);
            moved.set_param_by_id(3, 500.0 - endpoint);
            for block in 0..400 {
                if block == 10 {
                    moved.set_param_by_id(3, endpoint);
                }
                fixed.process(&silence, &silence, BLOCK as u32);
                moved.process(&silence, &silence, BLOCK as u32);
            }
            let mut peak = 0.0_f32;
            let mut onset = None;
            for block in 0..300 {
                let input = if block < 4 { &burst } else { &silence };
                let a = process_block(&mut fixed, input);
                let b = process_block(&mut moved, input);
                for i in 0..BLOCK {
                    for channel in 0..2 {
                        assert_eq!(a[i][channel].to_bits(), b[i][channel].to_bits(),
                            "rate=48000 algorithm={algorithm} endpoint={endpoint} frame={} channel={channel}", block * BLOCK + i);
                    }
                    let level = a[i][0].abs().max(a[i][1].abs());
                    peak = peak.max(level);
                    if level >= 1e-3 && onset.is_none() {
                        onset = Some(block * BLOCK + i);
                    }
                }
            }
            assert!(peak >= 1e-3, "algorithm={algorithm} endpoint={endpoint}");
            onsets[endpoint_index] = onset.expect("wet output must reach the onset floor");
        }
        let shift = onsets[1] as isize - onsets[0] as isize;
        assert!(
            (shift - 24_000).abs() <= 128,
            "algorithm={algorithm} shift={shift}"
        );
    }
}
