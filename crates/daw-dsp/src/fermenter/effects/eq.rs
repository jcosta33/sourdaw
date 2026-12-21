//! Parametric EQ and its biquad sections.

use crate::primitives::flush_denormal;

// ── Parametric EQ ──────────────────────────────────────────────────────────

/// 3-band parametric EQ using RBJ Audio EQ Cookbook biquad filters.
pub struct ParametricEq {
    bands_l: [BiquadState; 3],
    bands_r: [BiquadState; 3],
    coeffs: [BiquadCoeffs; 3],
    /// Whether each band is enabled
    enabled: [bool; 3],
}

#[derive(Clone, Copy, Default)]
struct BiquadState {
    x1: f32,
    x2: f32,
    y1: f32,
    y2: f32,
}

#[derive(Clone, Copy)]
struct BiquadCoeffs {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
}

impl Default for BiquadCoeffs {
    fn default() -> Self {
        Self {
            b0: 1.0,
            b1: 0.0,
            b2: 0.0,
            a1: 0.0,
            a2: 0.0,
        }
    }
}

impl BiquadCoeffs {
    /// Peaking EQ filter (RBJ cookbook)
    fn peaking(freq: f32, gain_db: f32, q: f32, sample_rate: f32) -> Self {
        let a = 10.0f32.powf(gain_db / 40.0);
        let w0 = core::f32::consts::TAU * freq / sample_rate;
        let cos_w0 = w0.cos();
        let sin_w0 = w0.sin();
        let alpha = sin_w0 / (2.0 * q);

        let b0 = 1.0 + alpha * a;
        let b1 = -2.0 * cos_w0;
        let b2 = 1.0 - alpha * a;
        let a0 = 1.0 + alpha / a;
        let a1 = -2.0 * cos_w0;
        let a2 = 1.0 - alpha / a;

        Self {
            b0: b0 / a0,
            b1: b1 / a0,
            b2: b2 / a0,
            a1: a1 / a0,
            a2: a2 / a0,
        }
    }
}

impl BiquadState {
    #[inline]
    fn process(&mut self, x: f32, c: &BiquadCoeffs) -> f32 {
        let raw = c.b0 * x + c.b1 * self.x1 + c.b2 * self.x2 - c.a1 * self.y1 - c.a2 * self.y2;
        // DSP-2: Direct-Form-I copy of proof::biquad — the recursive y-state decays
        // into the subnormal range on silence. Flushing once keeps both the stored
        // state and the returned sample clean.
        let y = flush_denormal(raw);
        self.x2 = self.x1;
        self.x1 = x;
        self.y2 = self.y1;
        self.y1 = y;
        y
    }
}

impl ParametricEq {
    pub fn new() -> Self {
        Self {
            bands_l: [BiquadState::default(); 3],
            bands_r: [BiquadState::default(); 3],
            coeffs: [BiquadCoeffs::default(); 3],
            enabled: [false; 3],
        }
    }

    /// Set band parameters. band_idx 0-2.
    pub fn set_band(&mut self, idx: usize, freq: f32, gain_db: f32, q: f32, sample_rate: f32) {
        if idx >= 3 {
            return;
        }
        self.coeffs[idx] = BiquadCoeffs::peaking(
            freq.clamp(20.0, 20000.0),
            gain_db.clamp(-24.0, 24.0),
            q.clamp(0.1, 20.0),
            sample_rate,
        );
        self.enabled[idx] = gain_db.abs() > 0.1;
    }

    pub fn process_block(&mut self, left: &mut [f32], right: &mut [f32]) {
        for band_idx in 0..3 {
            if !self.enabled[band_idx] {
                continue;
            }
            let c = self.coeffs[band_idx];
            for i in 0..left.len() {
                left[i] = self.bands_l[band_idx].process(left[i], &c);
                right[i] = self.bands_r[band_idx].process(right[i], &c);
            }
        }
    }
}

impl Default for ParametricEq {
    fn default() -> Self {
        Self::new()
    }
}
