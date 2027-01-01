//! First-order DC-blocking high-pass.

use crate::primitives::flush_denormal;

const CORNER_HZ: f32 = 15.0;

/// First-order DC-blocking high-pass: `y[n] = x[n] - x[n-1] + r*y[n-1]`.
pub struct DcBlocker {
    coefficient: f32,
    previous_input: f32,
    previous_output: f32,
}

impl DcBlocker {
    pub fn new(sample_rate: f32) -> Self {
        let coefficient = (-2.0 * std::f32::consts::PI * CORNER_HZ / sample_rate).exp();
        Self {
            coefficient,
            previous_input: 0.0,
            previous_output: 0.0,
        }
    }

    pub fn process_sample(&mut self, input: f32) -> f32 {
        // Leave invalid samples for the output-boundary scrub without poisoning the
        // recursive state. A finite sample resumes from the last finite history.
        if !input.is_finite() {
            return input;
        }
        let output = input - self.previous_input + self.coefficient * self.previous_output;
        if !output.is_finite() {
            // A finite sample can still overflow the recurrence. Drop the poisoned
            // history and pass the finite input through instead of storing infinity.
            self.reset();
            return input;
        }
        self.previous_input = input;
        self.previous_output = flush_denormal(output);
        self.previous_output
    }

    pub fn reset(&mut self) {
        self.previous_input = 0.0;
        self.previous_output = 0.0;
    }
}

#[cfg(test)]
mod tests {
    use super::{DcBlocker, CORNER_HZ};

    const SAMPLE_RATE: f32 = 48_000.0;

    #[test]
    fn first_sample_passes_through_without_delay() {
        for input in [0.25_f32, -0.5, 1.0, -0.125] {
            let mut blocker = DcBlocker::new(SAMPLE_RATE);
            assert_eq!(
                blocker.process_sample(input).to_bits(),
                input.to_bits(),
                "the first sample must be the input with no added delay"
            );
        }
    }

    #[test]
    fn dc_is_removed_after_settling() {
        let mut blocker = DcBlocker::new(SAMPLE_RATE);
        let settle_samples = 48_000; // 1 s, about 94 time constants
        let window_samples = 4_800;
        let mut early_sum = 0.0_f64;
        let mut late_sum = 0.0_f64;

        for n in 0..settle_samples + window_samples {
            let output = blocker.process_sample(0.25);
            if n < 480 {
                early_sum += output as f64;
            }
            if n >= settle_samples {
                late_sum += output as f64;
            }
        }

        let early_mean = early_sum / 480.0;
        let late_mean = late_sum / window_samples as f64;
        eprintln!("DC blocker: early mean {early_mean}, late mean {late_mean}");
        assert!(
            early_mean > 0.1,
            "the assertion must observe a real DC offset before it decays, got {early_mean}"
        );
        assert!(
            late_mean.abs() < 1.0e-4,
            "a constant DC input must be removed after settling, got mean {late_mean}"
        );
    }

    #[test]
    fn finite_overload_resets_state_and_recovers_finite_output() {
        let mut blocker = DcBlocker::new(SAMPLE_RATE);
        for input in [f32::MAX, -f32::MAX, f32::MAX, -f32::MAX] {
            let output = blocker.process_sample(input);
            assert!(
                output.is_finite(),
                "finite overload must not produce a non-finite output, got {output}"
            );
            assert_eq!(
                output.to_bits(),
                input.to_bits(),
                "the overload sample must be returned unchanged"
            );
        }
        let mut fresh = DcBlocker::new(SAMPLE_RATE);
        for index in 0..1_024 {
            let input = 0.2 + 0.1 * ((index as f32) * 0.31).sin();
            let output = blocker.process_sample(input);
            assert_eq!(
                output.to_bits(),
                fresh.process_sample(input).to_bits(),
                "finite samples after the overload must match a fresh blocker at sample {index}"
            );
        }
    }

    #[test]
    fn reset_clears_the_recursive_state() {
        let mut blocker = DcBlocker::new(SAMPLE_RATE);
        let mut reference = DcBlocker::new(SAMPLE_RATE);
        for _ in 0..1_000 {
            blocker.process_sample(0.5);
        }
        blocker.reset();
        for (index, input) in [0.25_f32, -0.125, 0.0, 0.5, -0.3]
            .into_iter()
            .cycle()
            .take(1_024)
            .enumerate()
        {
            assert_eq!(
                blocker.process_sample(input).to_bits(),
                reference.process_sample(input).to_bits(),
                "sample {index} after reset must match a fresh blocker"
            );
        }
    }

    #[test]
    fn non_finite_input_passes_through_without_mutating_recursive_state() {
        let mut blocker = DcBlocker::new(SAMPLE_RATE);
        let mut reference = DcBlocker::new(SAMPLE_RATE);
        let finite_input = |index: usize| 0.2 + 0.1 * ((index as f32) * 0.31).sin();
        for index in 0..64 {
            let input = finite_input(index);
            assert_eq!(
                blocker.process_sample(input).to_bits(),
                reference.process_sample(input).to_bits()
            );
        }

        for invalid in [
            f32::NAN,
            f32::from_bits(0x7fc0_1234),
            f32::INFINITY,
            f32::NEG_INFINITY,
        ] {
            let output = blocker.process_sample(invalid);
            assert_eq!(
                output.to_bits(),
                invalid.to_bits(),
                "a non-finite input must pass through with its bits unchanged"
            );
            let input = finite_input(64);
            assert_eq!(
                blocker.process_sample(input).to_bits(),
                reference.process_sample(input).to_bits(),
                "a non-finite input must not move the recursive state"
            );
        }

        for index in 65..1_024 {
            let input = finite_input(index);
            assert_eq!(
                blocker.process_sample(input).to_bits(),
                reference.process_sample(input).to_bits(),
                "finite samples after the invalid input must match the never-poisoned blocker"
            );
        }
    }

    fn expected_gain(coefficient: f32, frequency_hz: f32) -> f64 {
        let omega = 2.0 * std::f64::consts::PI * frequency_hz as f64 / SAMPLE_RATE as f64;
        let r = coefficient as f64;
        let numerator = 2.0 * (omega / 2.0).sin();
        let denominator = (1.0 - 2.0 * r * omega.cos() + r * r).sqrt();
        numerator / denominator
    }

    fn steady_state_gain(blocker: &mut DcBlocker, frequency_hz: f32, cycles: usize) -> f64 {
        let period = SAMPLE_RATE / frequency_hz;
        assert_eq!(
            period.fract(),
            0.0,
            "fixture frequency must have an integer period at the sample rate"
        );
        let period = period as usize;
        let settle_samples = SAMPLE_RATE as usize * 2;
        let measured_samples = period * cycles;
        let input_at = |index: usize| {
            ((index as f64) * std::f64::consts::TAU * frequency_hz as f64 / SAMPLE_RATE as f64)
                .sin() as f32
                * 0.1
        };
        for index in 0..settle_samples {
            blocker.process_sample(input_at(index));
        }
        let mut input_energy = 0.0_f64;
        let mut output_energy = 0.0_f64;
        for index in settle_samples..settle_samples + measured_samples {
            let input = input_at(index);
            let output = blocker.process_sample(input);
            input_energy += (input as f64) * (input as f64);
            output_energy += (output as f64) * (output as f64);
        }
        (output_energy / input_energy).sqrt()
    }

    #[test]
    fn passband_is_near_unity_and_the_corner_is_three_db_down() {
        let mut passband_blocker = DcBlocker::new(SAMPLE_RATE);
        let coefficient = passband_blocker.coefficient;
        let expected_coefficient =
            (-2.0 * std::f64::consts::PI * CORNER_HZ as f64 / SAMPLE_RATE as f64).exp();
        assert!(
            (coefficient as f64 - expected_coefficient).abs() < 1.0e-7,
            "the pole must sit at the 15 Hz corner: got coefficient {coefficient}"
        );

        let passband = steady_state_gain(&mut passband_blocker, 1_000.0, 100);
        let mut corner_blocker = DcBlocker::new(SAMPLE_RATE);
        let corner = steady_state_gain(&mut corner_blocker, CORNER_HZ, 3);
        let expected_corner = expected_gain(coefficient, CORNER_HZ);
        eprintln!(
            "DC blocker gain at 1 kHz: {passband}; at 15 Hz: {corner} (expected {expected_corner})"
        );
        assert!(
            (passband - 1.0).abs() < 0.01,
            "1 kHz must pass near unity, got gain {passband}"
        );
        assert!(
            (corner - expected_corner).abs() < 0.01,
            "15 Hz must match the first-order corner, got gain {corner}, expected {expected_corner}"
        );
        assert!(
            (corner - std::f64::consts::FRAC_1_SQRT_2).abs() < 0.01,
            "the 15 Hz corner must be about -3 dB, got gain {corner}"
        );
    }
}
