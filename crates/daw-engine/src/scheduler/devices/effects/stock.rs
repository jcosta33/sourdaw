//! The engine-owned stock Gain body.

use crate::scheduler::devices::resting::first_nonzero_frame;
use daw_dsp::primitives::db_to_linear;

/// The native stock Gain insert caches the amplitude for its `gain-level` dB control.
pub struct StockGainBody {
    pub(in crate::scheduler::devices) amplitude: f32,
    #[cfg(test)]
    pub(crate) rested_blocks: u64,
}

impl StockGainBody {
    pub(in crate::scheduler::devices) const fn new() -> Self {
        Self {
            amplitude: 1.0,
            #[cfg(test)]
            rested_blocks: 0,
        }
    }
    pub fn addresses_parameter(name: &str) -> bool {
        name == "gain_db"
    }

    /// Clamp to the descriptor range before the mapper narrows a wire value.
    pub fn clamp_parameter(name: &str, value: f64) -> Option<f64> {
        (Self::addresses_parameter(name) && value.is_finite()).then(|| value.clamp(-60.0, 24.0))
    }

    pub(in crate::scheduler::devices) fn set_param(&mut self, name: &str, value: f32) -> bool {
        let Some(db) = Self::clamp_parameter(name, f64::from(value)) else {
            return false;
        };
        self.amplitude = db_to_linear(db as f32);
        true
    }

    pub(in crate::scheduler::devices) fn process(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        frames: usize,
    ) {
        self.process_with_resting(left, right, frames, true);
    }

    pub(in crate::scheduler::devices) fn process_with_resting(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        frames: usize,
        resting_enabled: bool,
    ) {
        if frames == 0 {
            return;
        }
        let start = if resting_enabled {
            let Some(first) = first_nonzero_frame(left, right, frames) else {
                #[cfg(test)]
                {
                    self.rested_blocks += 1;
                }
                return;
            };
            first
        } else {
            0
        };
        for sample in left[start..frames].iter_mut().chain(&mut right[start..frames]) {
            *sample *= self.amplitude;
        }
    }
}

#[cfg(test)]
mod tests;
