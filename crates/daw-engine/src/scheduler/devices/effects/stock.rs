//! The engine-owned stock Gain body.

use daw_dsp::primitives::db_to_linear;

/// The native stock Gain insert caches the amplitude for its `gain-level` dB control.
pub struct StockGainBody {
    pub(in crate::scheduler::devices) amplitude: f32,
}

impl StockGainBody {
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
        &self,
        left: &mut [f32],
        right: &mut [f32],
        frames: usize,
    ) {
        for sample in left[..frames].iter_mut().chain(&mut right[..frames]) {
            *sample *= self.amplitude;
        }
    }
}

#[cfg(test)]
mod tests;
