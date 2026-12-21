//! Fermenter's global effect processors, grouped by domain.

mod eq;
mod nonlinear;
mod reverb;
mod time;

pub use eq::ParametricEq;
pub use nonlinear::{Compressor, CompressorSettings, Distortion};
pub use reverb::{FdnReverb, PlateReverb};
pub use time::{StereoChorus, StereoDelay, StereoPhaser, StereoWidth};

#[cfg(test)]
mod tests;
