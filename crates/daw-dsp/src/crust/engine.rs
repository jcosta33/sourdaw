//! Crust — Sourdaw's true-peak mastering limiter.
//!
//! ## Signal order, and why it is this order
//!
//! ```text
//! in ─ input gain ─ saturation ─ [M/S encode] ─ band split ─ per-band limiters ─ sum ─ [M/S decode]
//!    ─ dither ─ wideband true-peak safety stage ─ unity-gain trim ─ [delta listen] ─ out
//! ```
//!
//! * **Saturation before limiting.** A nonlinearity after the gain stage would
//!   push samples back over the ceiling the limiter had just enforced.
//! * **M/S limiting is decoded before the safety stage.** Mid and side each
//!   under the ceiling decode to `L = M + S` up to *twice* the ceiling, so the
//!   stage that carries the invariant has to run in L/R.
//! * **Multiband limiters are summed before the safety stage.** Independent
//!   bands each under the ceiling also sum above it.
//! * **Dither before the safety stage.** A dither LSB is far below any sane
//!   ceiling, but it is still added signal, and the stage that guarantees the
//!   ceiling should be the last thing that touches level.
//! * **Unity-gain trim last.** It only ever attenuates — it removes the input
//!   gain so a bypass A/B is level-fair — so it cannot breach anything.
//!
//! The ceiling invariant is carried by the final wideband stage in every mode.
//! See [`super::limiter`] for the standard followed (ITU-R BS.1770-4, Annex 2)
//! and for the argument that the gain reaches its target before the peak it is
//! reacting to leaves the delay line.

mod crust_engine;
mod dry_delay;
mod sidechain;

pub use crust_engine::{CrustEngine, CrustMeters};

#[cfg(test)]
mod tests;
