use daw_dsp::proof::biquad::{BiquadCoeffs, BiquadState};

/// Native counterpart of the stock Web Audio BiquadFilterNode.
pub struct StockFilterBody {
    sample_rate: f64,
    cutoff_hz: f64,
    resonance: f64,
    mode: Mode,
    coefficients: BiquadCoeffs,
    left: BiquadState,
    right: BiquadState,
    resting: bool,
    quiet_frames: usize,
    #[cfg(test)]
    pub(crate) rested_blocks: u64,
}

#[derive(Clone, Copy)]
enum Mode {
    Lowpass,
    Highpass,
    Bandpass,
    Notch,
}

enum Control {
    Cutoff,
    Resonance,
    Type,
}

impl Control {
    fn from_name(name: &str) -> Option<Self> {
        match name {
            "cutoff_hz" => Some(Self::Cutoff),
            "resonance" => Some(Self::Resonance),
            "filter_type" => Some(Self::Type),
            _ => None,
        }
    }

    fn normalize(&self, value: f64) -> f64 {
        match self {
            Self::Cutoff => value.clamp(20.0, 20_000.0),
            Self::Resonance => value.clamp(0.1, 20.0),
            // The web applier rounds the choice index and defaults to lowpass
            // if that index has no mode. Negative ties also fall back there.
            Self::Type => match value.round() {
                rounded @ (1.0 | 2.0 | 3.0) => rounded,
                _ => 0.0,
            },
        }
    }
}

impl StockFilterBody {
    pub(crate) fn new(sample_rate: f32) -> Self {
        let sample_rate = f64::from(sample_rate);
        let cutoff_hz = 1_000.0;
        let resonance = 1.0;
        let mode = Mode::Lowpass;
        Self {
            sample_rate,
            cutoff_hz,
            resonance,
            mode,
            coefficients: mode.coefficients(cutoff_hz, resonance, sample_rate),
            left: BiquadState::new(),
            right: BiquadState::new(),
            resting: true,
            quiet_frames: 0,
            #[cfg(test)]
            rested_blocks: 0,
        }
    }

    pub fn addresses_parameter(name: &str) -> bool {
        Control::from_name(name).is_some()
    }

    /// Bound scalar writes and resolve the mode before narrowing the wire value.
    pub fn normalize_parameter(name: &str, value: f64) -> Option<f64> {
        let control = Control::from_name(name)?;
        value.is_finite().then(|| control.normalize(value))
    }

    pub(crate) fn set_param(&mut self, name: &str, value: f32) -> bool {
        let Some(control) = Control::from_name(name) else {
            return false;
        };
        if !value.is_finite() {
            return false;
        }
        let value = control.normalize(f64::from(value));
        match control {
            Control::Cutoff => self.cutoff_hz = value,
            Control::Resonance => self.resonance = value,
            Control::Type => {
                self.mode = match value {
                    1.0 => Mode::Highpass,
                    2.0 => Mode::Bandpass,
                    3.0 => Mode::Notch,
                    _ => Mode::Lowpass,
                };
            }
        }
        self.coefficients =
            self.mode
                .coefficients(self.cutoff_hz, self.resonance, self.sample_rate);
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
            // Keep an invalid sample from the previous insert out of the IIR history.
            *left = finite_sample(self.left.process(finite_sample(*left), &self.coefficients));
            *right = finite_sample(
                self.right
                    .process(finite_sample(*right), &self.coefficients),
            );
        }
        if resting_enabled {
            if input_silent && crate::scheduler::is_block_silent(left, right, frames) {
                self.quiet_frames = self.quiet_frames.saturating_add(frames);
                if self.quiet_frames >= 4 {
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

impl Mode {
    fn coefficients(self, cutoff_hz: f64, resonance: f64, sample_rate: f64) -> BiquadCoeffs {
        // Chromium reduces these filters to unity or silence at Nyquist.
        if cutoff_hz >= sample_rate / 2.0 {
            return match self {
                Self::Lowpass | Self::Notch => BiquadCoeffs::unity(),
                Self::Highpass | Self::Bandpass => BiquadCoeffs {
                    b0: 0.0,
                    ..BiquadCoeffs::unity()
                },
            };
        }

        // BiquadFilterNode interprets Q in dB for lowpass/highpass and as
        // linear Q for bandpass/notch.
        match self {
            Self::Lowpass => {
                BiquadCoeffs::lowpass(cutoff_hz, 10.0_f64.powf(resonance / 20.0), sample_rate)
            }
            Self::Highpass => {
                BiquadCoeffs::highpass(cutoff_hz, 10.0_f64.powf(resonance / 20.0), sample_rate)
            }
            Self::Bandpass => BiquadCoeffs::bandpass(cutoff_hz, resonance, sample_rate),
            Self::Notch => {
                let omega = std::f64::consts::TAU * cutoff_hz / sample_rate;
                let (sin, cos) = omega.sin_cos();
                let alpha = sin / (2.0 * resonance);
                let inv_a0 = 1.0 / (1.0 + alpha);
                let middle = -2.0 * cos * inv_a0;
                BiquadCoeffs {
                    b0: inv_a0,
                    b1: middle,
                    b2: inv_a0,
                    a1: middle,
                    a2: (1.0 - alpha) * inv_a0,
                }
            }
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
    fn stock_filter_matches_the_four_web_audio_impulse_responses_across_blocks() {
        // Reference impulses from the Web Audio coefficient formulas at
        // 6 kHz/48 kHz with Resonance 6. The pass filters use 6 dB, while
        // bandpass and notch use a linear Q of 6.
        let cases = [
            (
                0.0,
                [
                    0.062_201_433,
                    0.199_127_96,
                    0.257_946_07,
                    0.170_700_18,
                    0.024_777_142,
                    -0.089_545_414,
                    -0.124_892_55,
                    -0.087_450_53,
                ],
            ),
            (
                1.0,
                [
                    0.362_536_52,
                    -0.289_543_3,
                    -0.238_699_06,
                    -0.084_382_01,
                    0.065_467_626,
                    0.137_627_85,
                    0.119_579_18,
                    0.047_460_053,
                ],
            ),
            (
                2.0,
                [
                    0.027_823_28,
                    0.037_158_474,
                    -0.002_924_228,
                    -0.036_928_352,
                    -0.046_719_674,
                    -0.029_576_462,
                    0.002_020_216,
                    0.028_982_839,
                ],
            ),
            (
                3.0,
                [
                    0.472_176_73,
                    -0.037_158_474,
                    0.002_924_228,
                    0.036_928_352,
                    0.046_719_674,
                    0.029_576_462,
                    -0.002_020_216,
                    -0.028_982_839,
                ],
            ),
        ];
        for (mode, expected) in cases {
            let mut filter = StockFilterBody::new(48_000.0);
            assert!(filter.set_param("cutoff_hz", 6_000.0));
            assert!(filter.set_param("resonance", 6.0));
            assert!(filter.set_param("filter_type", mode));

            let mut left = [0.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0];
            let mut right = [0.0, 0.0, 0.0, -0.25, 0.0, 0.0, 0.0, 0.0];
            filter.process(&mut left[..4], &mut right[..4], 4);
            filter.process(&mut left[4..], &mut right[4..], 4);

            for (frame, (sample, expected)) in left.into_iter().zip(expected).enumerate() {
                assert!(
                    (sample - expected).abs() < 1e-6,
                    "mode {mode}, left frame {frame}"
                );
            }
            assert_eq!(
                right[..3],
                [0.0; 3],
                "mode {mode} leaked to the right channel"
            );
            for (frame, (sample, expected)) in right[3..].iter().zip(expected).enumerate() {
                assert!(
                    (sample + 0.5 * expected).abs() < 1e-6,
                    "mode {mode}, right impulse frame {frame}"
                );
            }
        }
    }

    #[test]
    fn stock_filter_defaults_to_a_1_khz_lowpass_and_resolves_modes_at_nyquist() {
        let mut filter = StockFilterBody::new(48_000.0);
        let mut left = [0.5, 0.0, 0.0, 0.0];
        filter.process(&mut left, &mut [0.0; 4], 4);
        for (sample, expected) in
            left.into_iter()
                .zip([0.002_021_219, 0.007_829_986, 0.014_894_765, 0.020_942_017])
        {
            assert!((sample - expected).abs() < 1e-7, "{sample} != {expected}");
        }

        for cutoff in [16_000.0, 20_000.0] {
            for (mode, endpoint_gain) in [(0.0, 1.0), (1.0, 0.0), (2.0, 0.0), (3.0, 1.0)] {
                let mut filter = StockFilterBody::new(32_000.0);
                assert!(filter.set_param("cutoff_hz", 2_000.0));
                assert!(filter.set_param("filter_type", mode));
                filter.process(&mut [0.5], &mut [-0.25], 1);
                assert!(filter.set_param("cutoff_hz", cutoff));
                let mut left = [0.0, 0.375];
                let mut right = [0.0, -0.125];
                filter.process(&mut left, &mut right, 2);
                assert_eq!(
                    left,
                    [0.0, 0.375 * endpoint_gain],
                    "mode {mode} at {cutoff} Hz"
                );
                assert_eq!(
                    right,
                    [0.0, -0.125 * endpoint_gain],
                    "mode {mode} at {cutoff} Hz"
                );
            }
        }
    }

    #[test]
    fn stock_filter_normalizes_wire_values_before_narrowing() {
        for (name, value, expected) in [
            ("cutoff_hz", f64::MAX, Some(20_000.0)),
            ("cutoff_hz", -f64::MAX, Some(20.0)),
            ("resonance", f64::MAX, Some(20.0)),
            ("resonance", -f64::MAX, Some(0.1)),
            ("filter_type", 0.499_999_999, Some(0.0)),
            ("filter_type", 0.5, Some(1.0)),
            ("filter_type", 1.5, Some(2.0)),
            ("filter_type", 2.5, Some(3.0)),
            ("filter_type", 3.499_999_999, Some(3.0)),
            ("filter_type", 3.5, Some(0.0)),
            ("filter_type", f64::MAX, Some(0.0)),
            ("cutoff_hz", f64::INFINITY, None),
            ("resonance", f64::NAN, None),
            ("filter_type", f64::NEG_INFINITY, None),
            ("unmapped", 0.0, None),
        ] {
            assert_eq!(
                StockFilterBody::normalize_parameter(name, value),
                expected,
                "{name} {value}"
            );
        }
    }

    #[cfg(debug_assertions)]
    #[test]
    fn stock_filter_control_writes_and_render_do_not_allocate() {
        let mut filter = StockFilterBody::new(48_000.0);
        let mut left = [0.5, 0.0, 0.0, 0.0];
        let mut right = [0.0; 4];

        assert_no_alloc::assert_no_alloc(|| {
            assert!(filter.set_param("cutoff_hz", 6_000.0));
            assert!(filter.set_param("resonance", 6.0));
            assert!(filter.set_param("filter_type", 3.0));
            filter.process(&mut left, &mut right, 4);
        });
        assert!((left[0] - 0.472_176_73).abs() < 1e-6);
        assert!(left[1].abs() > 0.03);
        assert_eq!(right, [0.0; 4]);
    }
}
