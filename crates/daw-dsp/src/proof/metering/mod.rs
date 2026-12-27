//! Mastering metering — LUFS (ITU-R BS.1770), LRA, true peak, crest factor.
//!
//! The measurements live in sibling modules by domain: the K-weighting
//! filter design, windowed and integrated loudness with gating, loudness
//! range, and true-peak / meter-tap measurement.

mod k_weighting;
mod loudness;
mod loudness_range;
mod peak;

pub use k_weighting::KWeightingFilter;
pub use loudness::{IntegratedLufs, MomentaryLufs, ShortTermLufs, SILENCE_DB};
pub use loudness_range::LoudnessRange;
pub use peak::{MeterTap, TruePeakDetector};

#[cfg(test)]
mod tests;
