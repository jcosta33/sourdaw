//! Crust's look-ahead true-peak limiter core.
//!
//! ## Standard followed
//!
//! The ceiling is advertised in **dBTP**, so the gain computer is fed the
//! inter-sample (true) peak, not the sample magnitude. The reconstruction is
//! the one **ITU-R BS.1770-4, Annex 2** specifies for true-peak measurement —
//! 4x over-sampling through the recommendation's 48-tap polyphase FIR — reused
//! verbatim from [`crate::proof::true_peak::TruePeakUpsampler`] so the number
//! the meter reports and the number the limiter enforces come from one filter.
//! **EBU Tech 3341 §2** ("True Peak level meter") is the practical reading of
//! the same requirement, and **EBU R 128 §5** is where the −1 dBTP delivery
//! ceiling the panel's streaming targets use comes from.
//!
//! The detector takes `max(sample peak, reconstructed peak)` because the 4x
//! reconstruction can read marginally *below* the sample it was built from;
//! BS.1770-4 §2 defines true peak as the maximum of the reconstructed waveform,
//! and a sample is a point on that waveform.
//!
//! ## Why the ceiling actually holds
//!
//! This is the part that has to be argued rather than hoped for, because a
//! look-ahead limiter with a non-zero attack is very easy to build so that it
//! overshoots. Write `D` for the look-ahead in samples, `G` for the detector's
//! group delay (6 base-rate samples for the BS.1770 filter, 0 when true-peak
//! detection is off), and `W` for the peak-window length.
//!
//! At step `n` the detector output `tp[n]` describes the continuous waveform
//! around `n - G`, so a window of the last `W` detector outputs describes the
//! waveform over `[n - W + 1 - G, n - G]`. The sample leaving the delay line at
//! step `n` is `x[n - D]`. For the window to cover it:
//!
//! * `D >= G` — the detector must not lag the delay line, and
//! * `W >= D - G + 1`.
//!
//! [`TruePeakLimiter`] sets `W = D - G + 1` exactly (the smallest window that
//! covers the emerging sample; a longer one would only hold gain down after the
//! peak has passed) and clamps `D` up to `G`.
//!
//! A peak at waveform position `p` enters the window at step `p + G` and its
//! sample emerges at step `p + D`, so the gain has exactly `D - G` samples to
//! reach its target. The attack is therefore a **linear** ramp of
//! `1 / attack_samples` per sample with `attack_samples <= D - G`: after
//! `D - G` steps the gain has fallen by at least 1.0, which spans the entire
//! reachable gain range `[0, 1]`, so the target is reached *before* the peak
//! emerges — not merely approached, as a one-pole would. The release branch is
//! a convex combination of the current gain and the target, so it can never
//! exceed the target either. The applied gain therefore satisfies
//! `g[n] <= ceiling / peak(x[n - D])` at every step.

/// Group delay of the BS.1770-4 4x reconstruction, in base-rate samples.
pub const TRUE_PEAK_GROUP_DELAY: usize = 6;

/// Longest look-ahead the panel can ask for (10 ms) at the highest sample rate
/// the engine is built for (192 kHz), plus headroom for the ring's spare slot.
pub const MAX_LOOKAHEAD_SAMPLES: usize = 2_048;

mod gain;
mod true_peak;
mod window;

pub use true_peak::TruePeakLimiter;

#[cfg(test)]
mod tests;
