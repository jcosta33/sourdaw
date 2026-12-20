/// Audio preprocessing for pitch detection.
/// DC removal, adaptive bandpass, RMS gate.
use std::f32::consts::TAU;

use daw_dsp::primitives::flush_denormal;

/// First-order IIR highpass for DC removal (~20 Hz cutoff).
pub struct DcBlocker {
    prev_in: f32,
    prev_out: f32,
    coeff: f32,
}

impl DcBlocker {
    pub fn new(sample_rate: f32) -> Self {
        // Highpass at ~20 Hz
        let coeff = 1.0 - (TAU * 20.0 / sample_rate);
        Self {
            prev_in: 0.0,
            prev_out: 0.0,
            coeff,
        }
    }

    pub(crate) fn reset(&mut self) {
        self.prev_in = 0.0;
        self.prev_out = 0.0;
    }

    #[inline]
    pub fn process(&mut self, input: f32) -> f32 {
        let input = if input.is_finite() {
            flush_denormal(input)
        } else {
            0.0
        };
        let output = self.coeff * (self.prev_out + input - self.prev_in);
        if !output.is_finite() {
            self.prev_in = 0.0;
            self.prev_out = 0.0;
            return 0.0;
        }
        let output = flush_denormal(output);
        self.prev_in = input;
        self.prev_out = output;
        output
    }
}

/// SVF bandpass filter (adaptive, 40 Hz – 5 kHz).
pub struct Bandpass {
    ic1: f32,
    ic2: f32,
    g: f32,
    k: f32,
}

impl Bandpass {
    pub fn new(center_hz: f32, q: f32, sample_rate: f32) -> Self {
        let g = (TAU * center_hz / sample_rate * 0.5).tan();
        let k = 1.0 / q;
        Self {
            ic1: 0.0,
            ic2: 0.0,
            g,
            k,
        }
    }

    pub fn set_freq(&mut self, center_hz: f32, q: f32, sample_rate: f32) {
        self.g = (TAU * center_hz / sample_rate * 0.5).tan();
        self.k = 1.0 / q;
    }

    pub(crate) fn reset(&mut self) {
        self.ic1 = 0.0;
        self.ic2 = 0.0;
    }

    #[inline]
    pub fn process(&mut self, input: f32) -> f32 {
        let input = if input.is_finite() { input } else { 0.0 };
        let a1 = 1.0 / (1.0 + self.g * (self.g + self.k));
        let a2 = self.g * a1;
        let a3 = self.g * a2;

        let v3 = input - self.ic2;
        let v1 = a1 * self.ic1 + a2 * v3;
        let v2 = self.ic2 + a2 * self.ic1 + a3 * v3;
        let next_ic1 = 2.0 * v1 - self.ic1;
        let next_ic2 = 2.0 * v2 - self.ic2;
        let output = self.k * v1;

        if !next_ic1.is_finite() || !next_ic2.is_finite() || !output.is_finite() {
            self.ic1 = 0.0;
            self.ic2 = 0.0;
            return 0.0;
        }

        self.ic1 = flush_denormal(next_ic1);
        self.ic2 = flush_denormal(next_ic2);

        // Bandpass output
        flush_denormal(output)
    }
}

/// RMS level with exponential averaging.
pub struct RmsTracker {
    rms_sq: f32,
    coeff: f32,
}

impl RmsTracker {
    pub fn new(sample_rate: f32, time_constant: f32) -> Self {
        Self {
            rms_sq: 0.0,
            coeff: (-1.0 / (time_constant * sample_rate)).exp(),
        }
    }

    pub(crate) fn reset(&mut self) {
        self.rms_sq = 0.0;
    }

    #[inline]
    pub fn update(&mut self, sample: f32) -> f32 {
        let sample = if sample.is_finite() { sample } else { 0.0 };
        let next_sq = self.rms_sq * self.coeff + sample * sample * (1.0 - self.coeff);
        if !next_sq.is_finite() || next_sq < 0.0 {
            self.rms_sq = 0.0;
            return 0.0;
        }
        self.rms_sq = flush_denormal(next_sq);
        self.rms_sq.sqrt()
    }

    pub fn level(&self) -> f32 {
        self.rms_sq.sqrt()
    }
}

/// Normalize amplitude to [-1, 1] range.
pub fn normalize(buffer: &mut [f32]) {
    let mut peak = 0.0_f32;
    for s in buffer.iter_mut() {
        if s.is_finite() {
            peak = peak.max(s.abs());
        } else {
            *s = 0.0;
        }
    }
    if peak > 1e-10 {
        let inv = 1.0 / peak;
        for s in buffer.iter_mut() {
            *s *= inv;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dc_blocker_recovers_from_non_finite_and_flushes_denormals() {
        for poison in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let mut dc = DcBlocker::new(44_100.0);
            let _ = dc.process(0.5);
            let bad = dc.process(poison);
            assert!(
                bad.is_finite(),
                "DcBlocker emitted non-finite for {poison:?}: {bad}"
            );
            let next = dc.process(0.4);
            assert!(
                next.is_finite() && next.abs() > 0.1,
                "DcBlocker failed to recover after {poison:?}: {next}"
            );
        }

        // Finite extreme inputs that overflow `prev_out + input - prev_in` must
        // reset both `prev_in` and `prev_out` cleanly and recover on subsequent
        // normal signal with exact clean-state response.
        let mut dc = DcBlocker::new(44_100.0);
        let _ = dc.process(f32::MAX);
        let overflowed = dc.process(f32::MAX);
        assert_eq!(
            overflowed, 0.0,
            "DcBlocker must return 0.0 on finite overflow"
        );
        assert_eq!(
            dc.prev_in, 0.0,
            "DcBlocker must reset prev_in to 0.0 on finite overflow"
        );
        assert_eq!(
            dc.prev_out, 0.0,
            "DcBlocker must reset prev_out to 0.0 on finite overflow"
        );
        let recovered = dc.process(0.4);
        assert!(
            (recovered - 0.4 * dc.coeff).abs() < 1e-5,
            "DcBlocker did not match clean-state response after overflow: {recovered}"
        );

        // Subnormal inputs must be flushed to exact 0.0 in output, prev_in, and prev_out.
        for bits in [1_u32, 0x0000_1000_u32] {
            let mut dc = DcBlocker::new(44_100.0);
            let out = dc.process(f32::from_bits(bits));
            assert_eq!(
                out, 0.0,
                "DcBlocker must flush subnormal input output to 0.0"
            );
            assert_eq!(
                dc.prev_in, 0.0,
                "DcBlocker must flush subnormal prev_in to 0.0 (bits={bits:#x})"
            );
            assert_eq!(
                dc.prev_out, 0.0,
                "DcBlocker must flush subnormal prev_out to 0.0 (bits={bits:#x})"
            );
        }

        // Subnormal state decays to exact 0.0 rather than lingering subnormal.
        let mut dc = DcBlocker::new(44_100.0);
        dc.prev_out = f32::from_bits(1);
        let out = dc.process(0.0);
        assert_eq!(out, 0.0, "DcBlocker must flush subnormal output to 0.0");
        assert_eq!(
            dc.prev_out, 0.0,
            "DcBlocker must flush subnormal prev_out to 0.0"
        );
    }

    #[test]
    fn bandpass_recovers_from_non_finite_and_flushes_denormals() {
        for poison in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let mut bp = Bandpass::new(500.0, 0.5, 44_100.0);
            let _ = bp.process(0.5);
            let bad = bp.process(poison);
            assert!(
                bad.is_finite(),
                "Bandpass emitted non-finite for {poison:?}: {bad}"
            );
            let mut recovered_peak = 0.0_f32;
            for n in 0..512 {
                let s = (TAU * 500.0 * n as f32 / 44_100.0).sin() * 0.8;
                let y = bp.process(s);
                assert!(
                    y.is_finite(),
                    "Bandpass stayed non-finite after {poison:?} at sample {n}"
                );
                recovered_peak = recovered_peak.max(y.abs());
            }
            assert!(
                recovered_peak > 0.2 && recovered_peak < 2.0,
                "Bandpass recovery peak out of bounds after {poison:?} (peak={recovered_peak})"
            );
        }

        // Seed finite integrator states so a single finite `-f32::MAX` step
        // overflows `v3 = input - ic2`, verifying both `ic1` and `ic2` reset
        // immediately on that call and the subsequent 0.8-amplitude sine stays
        // within clean bounds `(0.2, 2.0)`.
        let mut bp = Bandpass::new(500.0, 0.5, 44_100.0);
        bp.ic1 = 1e37_f32;
        bp.ic2 = f32::MAX * 0.5;
        let overflowed = bp.process(-f32::MAX);
        assert_eq!(
            overflowed, 0.0,
            "Bandpass must return 0.0 on finite overflow"
        );
        assert_eq!(
            bp.ic1, 0.0,
            "Bandpass must reset ic1 to 0.0 on finite overflow"
        );
        assert_eq!(
            bp.ic2, 0.0,
            "Bandpass must reset ic2 to 0.0 on finite overflow"
        );
        let mut reset_recovery_peak = 0.0_f32;
        for n in 0..512 {
            let s = (TAU * 500.0 * n as f32 / 44_100.0).sin() * 0.8;
            let y = bp.process(s);
            assert!(
                y.is_finite(),
                "Bandpass stayed non-finite after overflow reset at sample {n}"
            );
            reset_recovery_peak = reset_recovery_peak.max(y.abs());
        }
        assert!(
            reset_recovery_peak > 0.2 && reset_recovery_peak < 2.0,
            "Bandpass recovery peak out of bounds after overflow reset (peak={reset_recovery_peak})"
        );

        // Unseeded finite extreme sweep driving the integrator past f32::MAX
        // must also stay finite and settle back within normal sine bounds.
        let mut bp = Bandpass::new(500.0, 0.5, 44_100.0);
        for _ in 0..64 {
            let y = bp.process(f32::MAX);
            assert!(y.is_finite(), "Bandpass overflowed on +f32::MAX: {y}");
        }
        for _ in 0..64 {
            let y = bp.process(-f32::MAX);
            assert!(y.is_finite(), "Bandpass overflowed on -f32::MAX: {y}");
        }
        let mut recovered_peak = 0.0_f32;
        for n in 0..2560 {
            let s = (TAU * 500.0 * n as f32 / 44_100.0).sin() * 0.8;
            let y = bp.process(s);
            assert!(
                y.is_finite(),
                "Bandpass stayed non-finite after finite overflow sweep at sample {n}"
            );
            if n >= 2048 {
                recovered_peak = recovered_peak.max(y.abs());
            }
        }
        assert!(
            recovered_peak > 0.2 && recovered_peak < 2.0,
            "Bandpass steady-state peak out of bounds after finite overflow sweep (peak={recovered_peak})"
        );

        // Subnormal state decays to exact 0.0.
        let mut bp = Bandpass::new(500.0, 0.5, 44_100.0);
        bp.ic1 = f32::from_bits(1);
        bp.ic2 = f32::from_bits(1);
        let out = bp.process(0.0);
        assert_eq!(out, 0.0, "Bandpass must flush subnormal output to 0.0");
        assert_eq!(bp.ic1, 0.0, "Bandpass must flush subnormal ic1 to 0.0");
        assert_eq!(bp.ic2, 0.0, "Bandpass must flush subnormal ic2 to 0.0");
    }

    #[test]
    fn rms_tracker_recovers_from_non_finite_and_overflow_and_flushes_denormals() {
        for poison in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, 1e30_f32] {
            let mut rms = RmsTracker::new(44_100.0, 0.03);
            let _ = rms.update(0.5);
            let bad = rms.update(poison);
            assert!(
                bad.is_finite(),
                "RmsTracker emitted non-finite for {poison:?}: {bad}"
            );
            let mut level = 0.0_f32;
            for _ in 0..4096 {
                level = rms.update(0.5);
            }
            assert!(
                level.is_finite() && (level - 0.5).abs() < 0.05,
                "RmsTracker failed to recover after {poison:?}: level={level}"
            );
        }

        // Seed large finite energy before triggering square overflow so we
        // observe `rms_sq` and `level()` reset immediately to 0.0.
        let mut rms = RmsTracker::new(44_100.0, 0.03);
        let seeded = rms.update(1e19_f32);
        assert!(seeded.is_finite() && seeded > 0.0);
        let bad = rms.update(1e30_f32);
        assert_eq!(bad, 0.0, "RmsTracker must return 0.0 on overflow");
        assert_eq!(
            rms.rms_sq, 0.0,
            "RmsTracker must reset rms_sq to 0.0 on overflow"
        );
        assert_eq!(
            rms.level(),
            0.0,
            "RmsTracker::level() must be 0.0 immediately after overflow reset"
        );
        let mut level = 0.0_f32;
        for _ in 0..4096 {
            level = rms.update(0.5);
        }
        assert!(
            level.is_finite() && (level - 0.5).abs() < 0.05,
            "RmsTracker failed to recover after seeded overflow: level={level}"
        );

        let mut rms = RmsTracker::new(44_100.0, 0.03);
        rms.rms_sq = f32::from_bits(1);
        let out = rms.update(0.0);
        assert_eq!(out, 0.0, "RmsTracker must flush subnormal rms_sq to 0.0");
        assert_eq!(rms.rms_sq, 0.0);
    }

    #[test]
    fn normalize_scrubs_non_finite_samples() {
        let mut buf = [0.25_f32, f32::NAN, f32::INFINITY, f32::NEG_INFINITY, -0.5];
        normalize(&mut buf);
        assert!(
            buf.iter().all(|s| s.is_finite()),
            "normalize left non-finite sample in buffer: {buf:?}"
        );
        assert!((buf[0] - 0.5).abs() < 1e-6);
        assert_eq!(buf[1], 0.0);
        assert_eq!(buf[2], 0.0);
        assert_eq!(buf[3], 0.0);
        assert!((buf[4] + 1.0).abs() < 1e-6);
    }
}
