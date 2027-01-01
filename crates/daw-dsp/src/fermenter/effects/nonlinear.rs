//! Distortion and feed-forward compression.

use crate::primitives::flush_denormal;

/// Distortion with 2x oversampling to reduce aliasing from nonlinear waveshaping.
pub struct Distortion {
    /// Previous sample for the simple 2x upsampling interpolation
    prev_l: f32,
    prev_r: f32,
    /// Downsampling filter state (simple one-pole lowpass)
    ds_l: f32,
    ds_r: f32,
}

impl Distortion {
    pub fn new() -> Self {
        Self {
            prev_l: 0.0,
            prev_r: 0.0,
            ds_l: 0.0,
            ds_r: 0.0,
        }
    }

    pub fn process_block(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        drive: f32, // 0-10
        tone: f32,  // 0-1 (low=dark, high=bright)
        mix: f32,   // 0-1
    ) {
        if mix < 0.001 {
            return;
        }

        let gain = 1.0 + drive * 3.0;
        // Simple one-pole for tone control (higher tone = less filtering)
        let lp_coeff = 0.2 + tone * 0.8; // 0.2 (dark) to 1.0 (bright)

        for i in 0..left.len() {
            let dry_l = left[i];
            let dry_r = right[i];

            // 2x oversample: process at double rate with interpolated samples
            // Sample 1: interpolated midpoint
            let mid_l = (self.prev_l + left[i]) * 0.5;
            let mid_r = (self.prev_r + right[i]) * 0.5;

            // Waveshape both oversampled points
            let ws1_l = Self::waveshape(mid_l * gain);
            let ws1_r = Self::waveshape(mid_r * gain);
            let ws2_l = Self::waveshape(left[i] * gain);
            let ws2_r = Self::waveshape(right[i] * gain);

            // Average (simple 2x decimation with box filter)
            let dist_l = (ws1_l + ws2_l) * 0.5;
            let dist_r = (ws1_r + ws2_r) * 0.5;

            // Tone filter (one-pole lowpass on the distorted signal)
            self.ds_l = flush_denormal(self.ds_l + lp_coeff * (dist_l - self.ds_l));
            self.ds_r = flush_denormal(self.ds_r + lp_coeff * (dist_r - self.ds_r));

            left[i] = dry_l * (1.0 - mix) + self.ds_l * mix;
            right[i] = dry_r * (1.0 - mix) + self.ds_r * mix;

            self.prev_l = dry_l;
            self.prev_r = dry_r;
        }
    }

    /// Soft-clip waveshaper: tanh-like curve with asymmetric harmonics
    #[inline]
    fn waveshape(x: f32) -> f32 {
        let x = x.clamp(-4.0, 4.0);
        let x2 = x * x;
        x * (27.0 + x2) / (27.0 + 9.0 * x2)
    }
}

impl Default for Distortion {
    fn default() -> Self {
        Self::new()
    }
}

/// Simple feed-forward compressor with auto-makeup gain.
pub struct Compressor {
    envelope: f32,
}

/// The user-facing settings of one [`Compressor::process_block`] call.
#[derive(Clone, Copy)]
pub struct CompressorSettings {
    /// dB (-60 to 0).
    pub threshold: f32,
    /// 1:1 to 20:1.
    pub ratio: f32,
    /// ms (0.1-100).
    pub attack: f32,
    /// ms (10-1000).
    pub release: f32,
    /// 0-1.
    pub mix: f32,
}

impl Compressor {
    pub fn new() -> Self {
        Self { envelope: 0.0 }
    }

    pub fn process_block(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        settings: CompressorSettings,
        sample_rate: f32,
    ) {
        let CompressorSettings {
            threshold,
            ratio,
            attack,
            release,
            mix,
        } = settings;
        if mix < 0.001 {
            return;
        }

        let threshold_lin = 10.0f32.powf(threshold / 20.0);
        let att_coeff = (-1.0 / (attack * 0.001 * sample_rate)).exp();
        let rel_coeff = (-1.0 / (release * 0.001 * sample_rate)).exp();
        // Auto makeup: half the gain reduction a 0 dBFS signal would receive
        // (`-threshold` dB over, scaled by `1 - 1/ratio`), applied as a boost.
        // Makeup never attenuates: below the threshold the gain is
        // `makeup_lin` ≥ 1, so untouched material leaves at unity or louder.
        let makeup_db = if ratio > 1.0 {
            (1.0 - 1.0 / ratio) * (-threshold) / 2.0
        } else {
            0.0
        };
        let makeup_lin = 10.0f32.powf(makeup_db / 20.0);

        for i in 0..left.len() {
            let input_level = (left[i].abs()).max(right[i].abs());

            // Envelope follower
            let coeff = if input_level > self.envelope {
                att_coeff
            } else {
                rel_coeff
            };
            self.envelope = coeff * self.envelope + (1.0 - coeff) * input_level;

            // Gain computation
            let gain = if self.envelope > threshold_lin {
                let db_over = 20.0 * (self.envelope / threshold_lin).log10();
                let db_reduction = db_over * (1.0 - 1.0 / ratio);
                10.0f32.powf(-db_reduction / 20.0) * makeup_lin
            } else {
                makeup_lin
            };

            left[i] = left[i] * (1.0 - mix) + left[i] * gain * mix;
            right[i] = right[i] * (1.0 - mix) + right[i] * gain * mix;
        }
    }

    /// Follow the zero-input release curve without running the full gain computer.
    pub fn advance_silence(&mut self, frames: usize, release: f32, sample_rate: f32) {
        let rel_coeff = (-1.0 / (release * 0.001 * sample_rate)).exp();
        for _ in 0..frames {
            self.envelope = flush_denormal(rel_coeff * self.envelope);
        }
    }
}

impl Default for Compressor {
    fn default() -> Self {
        Self::new()
    }
}
