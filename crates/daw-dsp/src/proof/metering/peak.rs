//! True-peak detection and the inline meter tap.

use super::loudness::SILENCE_DB;
use crate::primitives::{flush_denormal, LINEAR_TO_DB_FLOOR};
use crate::proof::true_peak::TruePeakUpsampler;

/// True peak detector — 4x oversampled peak measurement per ITU-R BS.1770.
///
/// Runs the recommendation's own 4x polyphase interpolation filter
/// (`crate::proof::true_peak`), the same reconstruction the limiter's gain computer
/// detects with, so the dBTP the meter shows and the dBTP the limiter enforces
/// come from one filter.
pub struct TruePeakDetector {
    peak: f32,
    os_l: TruePeakUpsampler,
    os_r: TruePeakUpsampler,
}

impl TruePeakDetector {
    pub fn new() -> Self {
        Self {
            peak: 0.0,
            os_l: TruePeakUpsampler::new(),
            os_r: TruePeakUpsampler::new(),
        }
    }

    pub fn process_sample(&mut self, l: f32, r: f32) {
        // Reconstructed inter-sample peak, floored at the sample magnitude so
        // the reading is never optimistic where the 4x filter reads low.
        let reconstructed = self.os_l.push_max_abs(l).max(self.os_r.push_max_abs(r));
        let peak = reconstructed.max(l.abs()).max(r.abs());
        if peak > self.peak {
            self.peak = peak;
        }
    }

    pub fn get_true_peak_db(&self) -> f32 {
        if self.peak > LINEAR_TO_DB_FLOOR {
            20.0 * self.peak.log10()
        } else {
            SILENCE_DB
        }
    }

    pub fn reset(&mut self) {
        self.peak = 0.0;
        self.os_l.reset();
        self.os_r.reset();
    }
}

impl Default for TruePeakDetector {
    fn default() -> Self {
        Self::new()
    }
}

/// Inline metering tap between processing modules.
pub struct MeterTap {
    peak_l: f32,
    peak_r: f32,
    rms_sq_l: f32,
    rms_sq_r: f32,
    coeff: f32,
}

impl MeterTap {
    pub fn new(sr: f32) -> Self {
        Self {
            peak_l: 0.0,
            peak_r: 0.0,
            rms_sq_l: 0.0,
            rms_sq_r: 0.0,
            coeff: (-1.0 / (0.3 * sr)).exp(), // 300ms window
        }
    }

    #[inline]
    pub fn process(&mut self, l: f32, r: f32) {
        let al = l.abs();
        let ar = r.abs();
        if al > self.peak_l {
            self.peak_l = al;
        } else {
            self.peak_l = flush_denormal(self.peak_l * 0.9995);
        }
        if ar > self.peak_r {
            self.peak_r = ar;
        } else {
            self.peak_r = flush_denormal(self.peak_r * 0.9995);
        }
        // DSP-2: squared signal, so this underflows about twice as fast as a
        // linear follower. Runs per sample for every tap in the chain.
        self.rms_sq_l = flush_denormal(self.coeff * self.rms_sq_l + (1.0 - self.coeff) * l * l);
        self.rms_sq_r = flush_denormal(self.coeff * self.rms_sq_r + (1.0 - self.coeff) * r * r);
    }

    pub fn peak_db_l(&self) -> f32 {
        if self.peak_l > LINEAR_TO_DB_FLOOR {
            20.0 * self.peak_l.log10()
        } else {
            SILENCE_DB
        }
    }
    pub fn peak_db_r(&self) -> f32 {
        if self.peak_r > LINEAR_TO_DB_FLOOR {
            20.0 * self.peak_r.log10()
        } else {
            SILENCE_DB
        }
    }
    pub fn rms_db_l(&self) -> f32 {
        if self.rms_sq_l > 1e-20 {
            10.0 * self.rms_sq_l.log10()
        } else {
            SILENCE_DB
        }
    }
    pub fn rms_db_r(&self) -> f32 {
        if self.rms_sq_r > 1e-20 {
            10.0 * self.rms_sq_r.log10()
        } else {
            SILENCE_DB
        }
    }
}
