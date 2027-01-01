//! Dutch Oven — flagship reverb plugin.
//!
//! Implements Dattorro's 1997 plate reverb (JAES "Effect Design Part 1")
//! with exact delay lengths, tap positions, and coefficients from the paper.
//! Reference sample rate: 29761 Hz. All delays scale to target rate.
//!
//! Features: modulated tank with a two-tap fractional-delay blend, 14-tap stereo
//! output, freeze, shimmer (granular pitch shifter in feedback), and pre-delay.

mod chamber;
mod primitives;
mod process;
mod shimmer;

pub use chamber::ProofChamber;

#[cfg(test)]
mod tests;
