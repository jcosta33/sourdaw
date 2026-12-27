/// Reference tone generator — sine wave at the target note frequency.
use std::f32::consts::TAU;

use daw_dsp::primitives::flush_denormal;

pub struct ToneGenerator {
    phase: f32,
    freq: f32,
    amplitude: f32,
    target_amplitude: f32,
    enabled: bool,
    sample_rate: f32,
    smooth_coeff: f32,
}

impl ToneGenerator {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            phase: 0.0,
            freq: 440.0,
            amplitude: 0.0,
            target_amplitude: 0.0,
            enabled: false,
            sample_rate,
            smooth_coeff: 1.0 - (-1.0 / (0.01 * sample_rate)).exp(), // 10ms ramp
        }
    }

    pub fn set_freq(&mut self, freq: f32) {
        if !freq.is_finite() {
            return;
        }
        self.freq = freq.clamp(20.0, 20000.0);
    }

    pub fn set_enabled(&mut self, enabled: bool) {
        self.enabled = enabled;
        self.target_amplitude = if enabled { 0.15 } else { 0.0 };
    }

    #[inline]
    pub fn tick(&mut self) -> f32 {
        self.amplitude = flush_denormal(
            self.amplitude + self.smooth_coeff * (self.target_amplitude - self.amplitude),
        );

        if self.amplitude < 1e-6 {
            return 0.0;
        }

        self.phase += self.freq / self.sample_rate;
        if self.phase >= 1.0 {
            self.phase -= 1.0;
        }

        (self.phase * TAU).sin() * self.amplitude
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn set_freq_ignores_non_finite_values() {
        let mut tone = ToneGenerator::new(44_100.0);
        tone.set_freq(330.0);
        tone.set_enabled(true);

        for poison in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            tone.set_freq(poison);
            assert_eq!(
                tone.freq, 330.0,
                "ToneGenerator::set_freq overwrote freq on {poison:?}"
            );
        }

        let mut peak = 0.0_f32;
        for _ in 0..64 {
            let sample = tone.tick();
            assert!(
                sample.is_finite(),
                "ToneGenerator emitted non-finite {sample}"
            );
            peak = peak.max(sample.abs());
        }
        assert!(
            peak > 0.01,
            "ToneGenerator failed to emit audible sine after non-finite set_freq (peak={peak})"
        );
    }

    #[test]
    fn tick_flushes_subnormal_amplitude_to_zero() {
        for bits in [1_u32, 0x0000_1000_u32] {
            let mut tone = ToneGenerator::new(44_100.0);
            tone.set_enabled(false);
            tone.amplitude = f32::from_bits(bits);
            let out = tone.tick();
            assert_eq!(out, 0.0);
            assert_eq!(
                tone.amplitude, 0.0,
                "ToneGenerator::tick failed to flush subnormal amplitude (bits={bits:#x})"
            );
        }
    }
}
