use crate::proof::biquad::{BiquadCoeffs, BiquadState};

/// Detector-side high-pass. One second-order section per channel — enough to
/// stop a kick from steering the whole gain computer without audibly changing
/// what the detector hears above it.
pub(super) struct SidechainHighpass {
    left: BiquadState,
    right: BiquadState,
    coefficients: BiquadCoeffs,
    pub(super) enabled: bool,
}

impl SidechainHighpass {
    pub(super) fn new(sample_rate: f64) -> Self {
        Self {
            left: BiquadState::new(),
            right: BiquadState::new(),
            coefficients: BiquadCoeffs::highpass(
                60.0,
                std::f64::consts::FRAC_1_SQRT_2,
                sample_rate,
            ),
            enabled: false,
        }
    }

    pub(super) fn set_frequency(&mut self, frequency: f32, sample_rate: f64) {
        self.coefficients = BiquadCoeffs::highpass(
            f64::from(frequency.clamp(20.0, 200.0)),
            std::f64::consts::FRAC_1_SQRT_2,
            sample_rate,
        );
    }

    #[inline]
    pub(super) fn process(&mut self, left: f32, right: f32) -> (f32, f32) {
        if !self.enabled {
            return (left, right);
        }
        (
            self.left.process(left, &self.coefficients),
            self.right.process(right, &self.coefficients),
        )
    }

    pub(super) fn reset(&mut self) {
        self.left = BiquadState::new();
        self.right = BiquadState::new();
    }
}
