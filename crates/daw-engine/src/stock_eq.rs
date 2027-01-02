use daw_dsp::proof::biquad::{BiquadCoeffs, BiquadState};

/// Native insert corresponding to the browser's three serial peaking filters.
/// Each channel owns its own recursive state.
pub struct StockEqBody {
    sample_rate: f64,
    bands: [Band; 3],
    resting: bool,
    quiet_frames: usize,
    #[cfg(test)]
    pub(crate) rested_blocks: u64,
}

struct Band {
    frequency_hz: f64,
    gain_db: f64,
    q: f64,
    coefficients: BiquadCoeffs,
    left: BiquadState,
    right: BiquadState,
}

impl Band {
    fn new(frequency_hz: f64) -> Self {
        Self {
            frequency_hz,
            gain_db: 0.0,
            q: 1.0,
            coefficients: BiquadCoeffs::unity(),
            left: BiquadState::new(),
            right: BiquadState::new(),
        }
    }

    fn update_coefficients(&mut self, sample_rate: f64) {
        // Web Audio clamps the frequency to Nyquist. A peaking filter
        // at that boundary is unity, including at lower render rates.
        self.coefficients = if self.frequency_hz < sample_rate / 2.0 {
            BiquadCoeffs::peak(self.frequency_hz, self.gain_db, self.q, sample_rate)
        } else {
            BiquadCoeffs::unity()
        };
    }
}

enum Control {
    Gain,
    Frequency,
    Q,
}

impl Control {
    fn clamp(&self, band: usize, value: f64) -> f64 {
        const FREQUENCY_RANGES_HZ: [(f64, f64); 3] =
            [(20.0, 500.0), (200.0, 8_000.0), (2_000.0, 20_000.0)];
        match self {
            Self::Gain => value.clamp(-24.0, 24.0),
            Self::Frequency => {
                let (min, max) = FREQUENCY_RANGES_HZ[band];
                value.clamp(min, max)
            }
            Self::Q => value.clamp(0.1, 10.0),
        }
    }
}

fn parameter(name: &str) -> Option<(usize, Control)> {
    Some(match name {
        "low_gain" => (0, Control::Gain),
        "low_freq" => (0, Control::Frequency),
        "low_q" => (0, Control::Q),
        "mid_gain" => (1, Control::Gain),
        "mid_freq" => (1, Control::Frequency),
        "mid_q" => (1, Control::Q),
        "high_gain" => (2, Control::Gain),
        "high_freq" => (2, Control::Frequency),
        "high_q" => (2, Control::Q),
        _ => return None,
    })
}

impl StockEqBody {
    pub(crate) fn new(sample_rate: f32) -> Self {
        // Default center frequencies from the stock EQ descriptor.
        Self {
            sample_rate: f64::from(sample_rate),
            bands: [100.0, 1_000.0, 8_000.0].map(Band::new),
            resting: true,
            quiet_frames: 0,
            #[cfg(test)]
            rested_blocks: 0,
        }
    }

    pub fn addresses_parameter(name: &str) -> bool {
        parameter(name).is_some()
    }

    /// Apply the stock EQ descriptor bounds while a wire value is still
    /// wide enough to represent even an out-of-range finite write.
    pub fn clamp_parameter(name: &str, value: f64) -> Option<f64> {
        let (band, control) = parameter(name)?;
        value.is_finite().then(|| control.clamp(band, value))
    }

    pub(crate) fn set_param(&mut self, name: &str, value: f32) -> bool {
        let Some((index, control)) = parameter(name) else {
            return false;
        };
        if !value.is_finite() {
            return false;
        }
        let value = control.clamp(index, f64::from(value));
        let band = &mut self.bands[index];
        match control {
            Control::Gain => band.gain_db = value,
            Control::Frequency => band.frequency_hz = value,
            Control::Q => band.q = value,
        }
        band.update_coefficients(self.sample_rate);
        true
    }

    #[cfg(test)]
    pub(crate) fn process(&mut self, left: &mut [f32], right: &mut [f32], frames: usize) {
        self.process_with_resting(left, right, frames, true);
    }

    pub(crate) fn process_with_resting(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        frames: usize,
        resting_enabled: bool,
    ) {
        if frames == 0 {
            return;
        }
        let start = if resting_enabled && self.resting {
            let Some(k) = crate::scheduler::first_nonzero_frame(left, right, frames) else {
                #[cfg(test)]
                {
                    self.rested_blocks += 1;
                }
                return;
            };
            self.resting = false;
            self.quiet_frames = 0;
            k
        } else {
            0
        };
        let input_silent =
            resting_enabled && start == 0 && crate::scheduler::is_block_silent(left, right, frames);
        for (left, right) in left[start..frames]
            .iter_mut()
            .zip(&mut right[start..frames])
        {
            // An invalid sample from a preceding plugin must not poison
            // the filter histories on every subsequent callback.
            let mut left_sample = finite_sample(*left);
            let mut right_sample = finite_sample(*right);
            for band in &mut self.bands {
                left_sample = finite_sample(band.left.process(left_sample, &band.coefficients));
                right_sample = finite_sample(band.right.process(right_sample, &band.coefficients));
            }
            *left = left_sample;
            *right = right_sample;
        }
        if resting_enabled {
            if input_silent && crate::scheduler::is_block_silent(left, right, frames) {
                self.quiet_frames = self.quiet_frames.saturating_add(frames);
                if self.quiet_frames >= 8 {
                    self.resting = true;
                }
            } else {
                self.quiet_frames = 0;
            }
        } else {
            self.resting = false;
            self.quiet_frames = 0;
        }
    }
}

#[inline]
fn finite_sample(sample: f32) -> f32 {
    if sample.is_finite() {
        sample
    } else {
        0.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stock_eq_matches_the_web_audio_three_band_response() {
        // Independently evaluated Chromium peaking coefficients and DF-I
        // recurrence. At 32 kHz, the high band is above Nyquist and is unity.
        let cases = [
            (
                32_000.0,
                [
                    0.489_513_13,
                    -0.139_037_73,
                    -0.003_011_28,
                    0.250_041_04,
                    0.005_151_77,
                    0.017_404_08,
                    0.029_120_05,
                    0.039_516_97,
                ],
            ),
            (
                48_000.0,
                [
                    0.540_445_74,
                    -0.212_711_68,
                    0.005_240_90,
                    0.332_615_02,
                    -0.132_597_97,
                    0.067_526_18,
                    0.028_956_97,
                    -0.076_033_38,
                ],
            ),
        ];
        for (rate, expected) in cases {
            let mut eq = StockEqBody::new(rate);
            for (name, value) in [
                ("low_gain", 12.0),
                ("low_freq", 72.0),
                ("low_q", 0.3),
                ("mid_gain", -9.0),
                ("mid_freq", 1_400.0),
                ("mid_q", 2.5),
                ("high_gain", 8.0),
                ("high_freq", 18_000.0),
                ("high_q", 3.25),
            ] {
                assert!(eq.set_param(name, value), "{name}");
            }
            let mut left = [0.5, -0.125, 0.0, 0.25, 0.0, 0.0, 0.0, 0.0];
            let mut right = [0.0; 8];
            eq.process(&mut left, &mut right, 8);
            for (frame, (sample, expected)) in left.into_iter().zip(expected).enumerate() {
                assert!((sample - expected).abs() < 1e-6, "{rate} Hz, frame {frame}");
            }
            assert_eq!(right, [0.0; 8]);
        }
    }
}
