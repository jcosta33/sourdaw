//! Numeric stability guard for Fermenter's SEM filter at low and non-positive sample rates.
//!
//! Pins the Nyquist cutoff clamp (`sample_rate * 0.45`), the lower cutoff bound when
//! `max_cutoff < 20.0`, and the `sample_rate.max(1.0)` guard in `SemFilter::process`.

use daw_dsp::fermenter::filter::SemFilter;

const RESONANCES: [f32; 7] = [0.5, 0.707, 1.0, 2.0, 4.0, 10.0, 20.0];
const MORPHS: [f32; 3] = [0.0, 0.5, 1.0];

fn assert_sem_impulse_finite_and_bounded(sample_rate: f32, cutoff: f32) {
    for &res in &RESONANCES {
        for &morph in &MORPHS {
            let mut filter = SemFilter::new();
            let mut max_abs = 0.0_f32;

            for frame in 0..2_048 {
                let input = if frame == 0 { 1.0 } else { 0.0 };
                let output = filter.process(input, cutoff, res, morph, sample_rate);
                assert!(
                    output.is_finite() && output.abs() < 100.0,
                    "SemFilter diverged at frame {frame} (sr={sample_rate}, cutoff={cutoff}, res={res}, morph={morph}): {output}"
                );
                max_abs = max_abs.max(output.abs());
            }

            assert!(
                max_abs > 0.0,
                "SemFilter produced silence (sr={sample_rate}, cutoff={cutoff}, res={res}, morph={morph})"
            );
        }
    }
}

#[test]
fn sem_filter_clamps_cutoff_below_nyquist_at_low_sample_rates() {
    let cases = [
        (8_000.0_f32, 6_000.0_f32),
        (8_000.0_f32, 20_000.0_f32),
        (22_050.0_f32, 20_000.0_f32),
        (40_000.0_f32, 20_000.0_f32),
    ];

    for (sample_rate, cutoff) in cases {
        assert_sem_impulse_finite_and_bounded(sample_rate, cutoff);
    }
}

#[test]
fn sem_filter_guards_non_positive_and_sub_audio_sample_rates() {
    let cases = [
        (0.0_f32, 1_000.0_f32),
        (0.0_f32, 20_000.0_f32),
        (-1.0_f32, 1_000.0_f32),
        (-44_100.0_f32, 20_000.0_f32),
        (10.0_f32, 1_000.0_f32),
    ];

    for (sample_rate, cutoff) in cases {
        assert_sem_impulse_finite_and_bounded(sample_rate, cutoff);
    }
}
