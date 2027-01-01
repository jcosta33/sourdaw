use super::band_chain::BandChain;
use super::routing::RoutingMode;
use super::BacteriaEngine;

#[cfg(test)]
mod tests;

/// Ring size for the per-band alignment delay.
///
/// It has to cover the largest deficit any band can be asked to make up, which
/// is the whole latency of the slowest band measured against a band with none.
/// The oversampler contributes at most 11.375 base-rate samples (8x); Smudge's
/// overlap-add window contributes 2048 more at 1x, and less as the factor
/// divides it; the lo-fi codec's frame adds 256, and the spectral blur/freeze
/// window another 2048. 4363 is the worst case; 8192 is the next power of two,
/// so the wrap still compiles to a mask.
///
/// Heap-backed rather than a `[f32; ALIGNMENT_RING_LEN]` inside `BandChain`:
/// at this length the inline arrays would put ~400 kB of `BacteriaEngine`
/// through a by-value return on the worklet thread's stack. Sized once in
/// `new`, never resized, so changing the compensation still never allocates.
pub(super) const ALIGNMENT_RING_LEN: usize = 8192;

/// Ring size for the dry mix tap.
///
/// The dry tap waits for the whole wet path, and under `Serial` routing that
/// path is every band's delay in succession rather than the longest one — up
/// to `MAX_BANDS` times a single band's worst case. 32768 is the next power of
/// two over 6 × 4363.
pub(super) const DRY_ALIGNMENT_RING_LEN: usize = 32_768;

const MS_ALIGNMENT_SUPPORT: usize = 32;
const MS_ALIGNMENT_TAPS: usize = 2 * MS_ALIGNMENT_SUPPORT + 1;
pub(super) type MsAlignmentKernels = [[f64; MS_ALIGNMENT_TAPS]; 8];

/// Fractional-centered Blackman sinc, built only at construction.
///
/// Each nonzero eighth phase approximates its ideal added delay with complex
/// error <= 0.00075 through omega = 40000*pi/44100, including the test's
/// derivative enclosure and numerical/output margins. The transition above
/// that normalized band is intentional; this is not an all-Nyquist identity.
pub(super) fn ms_alignment_kernels() -> MsAlignmentKernels {
    let mut kernels = [[0.0; MS_ALIGNMENT_TAPS]; 8];
    for (phase, kernel) in kernels.iter_mut().enumerate().skip(1) {
        let center = MS_ALIGNMENT_SUPPORT as f64 + phase as f64 / 8.0;
        for (tap, coefficient) in kernel.iter_mut().enumerate() {
            let distance = tap as f64 - center;
            if distance.abs() > MS_ALIGNMENT_SUPPORT as f64 {
                continue;
            }
            let angle = std::f64::consts::PI * distance;
            let window_angle = angle / MS_ALIGNMENT_SUPPORT as f64;
            let window = 0.42 + 0.5 * window_angle.cos() + 0.08 * (2.0 * window_angle).cos();
            *coefficient = window * angle.sin() / angle;
        }
        let sum: f64 = kernel.iter().sum();
        for coefficient in kernel.iter_mut() {
            *coefficient /= sum;
        }
        // Preserve DC while pinning the first moment to the desired center.
        let moment: f64 = kernel
            .iter()
            .enumerate()
            .map(|(tap, coefficient)| tap as f64 * coefficient)
            .sum();
        let correction = center - moment;
        kernel[MS_ALIGNMENT_SUPPORT] -= correction;
        kernel[MS_ALIGNMENT_SUPPORT + 1] += correction;
    }
    kernels
}

/// Private mono compensation for the two actual M/S sources.
///
/// Integer reads, including unity, return the stored f32 unchanged. Fractional
/// reads spend 32 samples of causal support. The worst configured deficit plus
/// the last FIR tap has age <= 4428, inside the existing 8192-sample bound.
pub(super) struct MsAlignmentDelay {
    history: Vec<f32>,
    write: usize,
    delay_eighths: usize,
    active: bool,
}

impl MsAlignmentDelay {
    pub(super) fn new() -> Self {
        Self {
            history: vec![0.0; ALIGNMENT_RING_LEN],
            write: 0,
            delay_eighths: 0,
            active: false,
        }
    }

    pub(super) fn reset(&mut self) {
        self.history.fill(0.0);
        self.write = 0;
    }

    pub(super) fn invalidate(&mut self) {
        self.reset();
        self.active = false;
    }

    /// Retarget a continuously clocked source without slewing/crossfading.
    /// An inactive source is explicitly empty, so it cannot resurrect a tail.
    fn configure(&mut self, delay_eighths: usize, active: bool) {
        let whole = delay_eighths / 8;
        let fractional = !delay_eighths.is_multiple_of(8);
        debug_assert!(!fractional || whole >= MS_ALIGNMENT_SUPPORT);
        debug_assert!(
            whole + if fractional { MS_ALIGNMENT_SUPPORT } else { 0 } < ALIGNMENT_RING_LEN
        );
        if self.active && !active {
            self.reset();
        }
        self.delay_eighths = delay_eighths;
        self.active = active;
    }

    #[inline]
    pub(super) fn process(&mut self, input: f32, kernels: &MsAlignmentKernels) -> f32 {
        if !self.active {
            return 0.0;
        }
        self.history[self.write] = input;
        let whole = self.delay_eighths / 8;
        let phase = self.delay_eighths % 8;
        let mask = ALIGNMENT_RING_LEN - 1;
        let output = if phase == 0 {
            self.history[self.write.wrapping_sub(whole) & mask]
        } else {
            let offset = whole - MS_ALIGNMENT_SUPPORT;
            let mut sum = 0.0_f64;
            for (tap, coefficient) in kernels[phase].iter().enumerate() {
                let sample = self.history[self.write.wrapping_sub(offset + tap) & mask];
                sum += coefficient * f64::from(sample);
            }
            sum as f32
        };
        self.write = (self.write + 1) & mask;
        output
    }
}

/// Whole-sample alignment for the existing Serial/Parallel paths.
///
/// A whole-sample delay cannot change a signal's fractional delay, and the
/// oversampler latencies do not share one: 0 / 6.5 / 9.75 / 11.375 have
/// fractional parts .0 / .5 / .75 / .375. Those fractions survive any
/// compensation, so some residual skew is unavoidable without a fractional
/// interpolator on every band.
///
/// Round-to-nearest against one shared target leaves 0.75 of it — the plain
/// spread of those fractions. It is not the floor: the integer part of each
/// band is free, and pushing the 1x band a whole sample past the others
/// closes the widest cyclic gap between the fractions instead of the widest
/// linear one, reaching 0.625. Not taken. It buys a notch at 38 kHz over one
/// at 32 kHz, both already past Nyquist at 48 kHz, and it does it by holding
/// one band a full sample beyond the latency the host was told to expect.
///
/// Either way the residual is not the win: against the 11.375 samples it
/// removes, 0.75 moves the first cancellation notch from ~2.1 kHz — squarely
/// audible — to ~32 kHz.
pub(super) struct AlignmentDelay {
    pub(super) left: Vec<f32>,
    pub(super) right: Vec<f32>,
    pub(super) write: usize,
    /// `len - 1`. The length is per-instance — bands and the dry tap need
    /// different reaches — so the wrap is a stored mask rather than a `%`
    /// against a constant, which would otherwise become a real division.
    mask: usize,
    pub(super) delay: usize,
}

impl AlignmentDelay {
    pub(super) fn new(len: usize) -> Self {
        debug_assert!(len.is_power_of_two(), "the wrap below is a mask");
        Self {
            left: vec![0.0; len],
            right: vec![0.0; len],
            write: 0,
            mask: len - 1,
            delay: 0,
        }
    }

    /// Change the compensation, splicing rather than crossfading.
    ///
    /// A length change duplicates (growing) or drops (shrinking) up to
    /// `delay` samples at the seam. That is deliberate: the only parameters
    /// that move a band's delay are its factor, `distortionEnabled` and
    /// `bandCount`, and each already discards more state on the same call —
    /// a factor change rebuilds `OversamplingChain` from scratch, and
    /// `bandCount` resets every crossover biquad. Slewing the read pointer
    /// instead would spread the very misalignment this delay exists to remove
    /// across the whole ramp.
    ///
    /// The one seam that is new here is a *sibling* band's factor moving this
    /// band's target.
    ///
    /// **That seam used to be bounded at 11 samples — 0.24 ms — and is not any
    /// more.** Smudge contributes up to 2048 samples of window latency, so
    /// toggling it on one band can move a sibling's target by that much in a
    /// single step, and this splices rather than crossfades: ~43 ms of replayed
    /// or skipped audio, on a deliberate parameter change, once. Audible.
    ///
    /// Kept as a splice rather than fixed here because a crossfade is the wrong
    /// shape for it — ramping the delay spreads the very misalignment this
    /// exists to remove across the whole ramp, as the paragraph above says. What
    /// it actually wants is a short equal-power crossfade between two reads of
    /// the same ring at the old and new offsets, which is real work and is not
    /// this branch's subject. Recorded honestly rather than left reading as
    /// sub-millisecond.
    pub(super) fn set_delay(&mut self, delay: usize) {
        self.delay = delay.min(self.mask);
    }

    /// Drop everything in flight.
    ///
    /// For a band leaving the sum: it stops being advanced at all, so without
    /// this its ring keeps whatever was in it and replays that audio if the
    /// band ever comes back.
    pub(super) fn reset(&mut self) {
        self.left.fill(0.0);
        self.right.fill(0.0);
        self.write = 0;
    }

    /// Write one stereo frame and read the one `delay` frames older.
    ///
    /// The ring is written on every call even at zero delay — a bypass that
    /// skipped the write would let the buffer go stale and replay whatever
    /// was in it the moment a preset raised the delay again.
    #[inline]
    pub(super) fn process(&mut self, left: f32, right: f32) -> (f32, f32) {
        self.left[self.write] = left;
        self.right[self.write] = right;
        let read = (self.write + self.left.len() - self.delay) & self.mask;
        let output = (self.left[read], self.right[read]);
        self.write = (self.write + 1) & self.mask;
        output
    }
}

impl BacteriaEngine {
    /// Give every band the group delay the routing needs it to present.
    ///
    /// Under `Parallel`, every band has to present the
    /// same delay or they comb at their shared crossover, so the target is the
    /// worst case over active bands derived from their configured factors.
    ///
    /// Under `Serial` nothing is summed, so there is nothing to equalize;
    /// each band is padded out to its *own* configured delay instead. That is
    /// not padding for its own sake: it holds the band's contribution steady
    /// across `distortionEnabled` and `lofiEnabled`, which is what lets the
    /// cascade's total — and so [`Self::latency_samples`] — stay put while
    /// stages are switched during a performance.
    ///
    /// A band the routing is currently skipping is padded to the full target
    /// rather than to a deficit, because none of its stages are in the path to
    /// make up the difference — see [`BandChain::set_alignment_target`].
    ///
    /// Either way the delay each band is left presenting is exactly the term it
    /// contributes to the reported figure, so the report is what the device
    /// delivers. That is why the figure is accumulated here from what each band
    /// answers rather than derived a second time from the float targets: the
    /// per-band deficit rounds to a whole sample, and six of those roundings in
    /// a chain diverge from the float sum by samples, which is a comb across
    /// the dry blend and an under-report to the host.
    pub(super) fn realign_bands(&mut self) {
        if self.routing == RoutingMode::MidSide {
            self.realign_mid_side();
            return;
        }
        let serial = self.routing == RoutingMode::Serial;
        let any_solo = self.bands[..self.band_count].iter().any(|b| b.solo);
        let summed_target = self
            .bands
            .iter()
            .take(self.band_count)
            .map(BandChain::latency_samples)
            .fold(0.0_f32, f32::max);

        let mut device_delay = 0.0_f32;
        for (index, band) in self.bands.iter_mut().enumerate() {
            // Bands past `bandCount` contribute nothing and must not hold a
            // stale delay into a later band-count change.
            if index >= self.band_count {
                band.set_alignment_target(0.0, false);
                // Nothing advances a band past `bandCount` — not even
                // `skip_sample` — so its ring has to be emptied here or it
                // replays pre-shrink audio when the count grows back.
                // Idempotent, and this only ever runs at control rate.
                band.clear_alignment();
                continue;
            }

            let target = if serial {
                band.latency_samples()
            } else {
                summed_target
            };
            let delivered = band.set_alignment_target(target, band.contributes(any_solo));

            // Chained delays add; summed ones do not.
            if serial {
                device_delay += delivered;
            } else {
                device_delay = device_delay.max(delivered);
            }
        }

        // Under a sum the crossover's own delay sits in every band's path
        // alike — zero in minimum-phase mode, the linear-phase pads' shared
        // total otherwise — so it adds to the device figure the same way the
        // dry tap below has to wait for it. Under `Serial` the crossover's
        // outputs are unread (the chain carries the raw signal), so its delay
        // is not in the path and must not be reported.
        if !serial {
            device_delay += self.crossover.latency_samples() as f32;
        }

        // The dry mix tap bypasses the bands entirely, so it needs the whole
        // device delay rather than a deficit against something it already
        // spent. Same figure the host is handed, from the same accumulation.
        self.reported_latency = device_delay.round() as u32;
        self.dry_alignment.set_delay(self.reported_latency as usize);
    }

    /// M/S consumes only raw mid through band 0 and raw/processed side. Its
    /// crossover still advances, but neither that delay nor unused bands enter
    /// the target. All fixed terms are exact eighths at the actual factor.
    fn realign_mid_side(&mut self) {
        for (index, band) in self.bands.iter_mut().enumerate() {
            if index < 2 {
                band.alignment.set_delay(0);
            }
            if index >= self.band_count {
                band.set_alignment_target(0.0, false);
                band.clear_alignment();
            }
        }

        let configured_mid = (self.bands[0].latency_samples() * 8.0) as usize;
        let configured_side = if self.band_count > 1 {
            (self.bands[1].latency_samples() * 8.0) as usize
        } else {
            0
        };
        let support = if !configured_mid.is_multiple_of(8) || configured_side % 8 != 0 {
            MS_ALIGNMENT_SUPPORT
        } else {
            0
        };
        let target = support + configured_mid.max(configured_side).div_ceil(8);
        self.reported_latency = target as u32;
        self.dry_alignment.set_delay(target);

        // M/S currently ignores solo; only enabled/mute decide whether these
        // actual processing paths run. The unprocessed single-band side is
        // independently active even when the mid band is muted.
        let mid_active = !self.bypassed && self.bands[0].enabled && !self.bands[0].mute;
        let side_active = !self.bypassed
            && (self.band_count == 1 || (self.bands[1].enabled && !self.bands[1].mute));
        let engaged_mid = if mid_active {
            (self.bands[0].engaged_latency_samples() * 8.0) as usize
        } else {
            0
        };
        let engaged_side = if side_active && self.band_count > 1 {
            (self.bands[1].engaged_latency_samples() * 8.0) as usize
        } else {
            0
        };
        self.mid_alignment
            .configure(target * 8 - engaged_mid, mid_active);
        self.side_alignment
            .configure(target * 8 - engaged_side, side_active);
    }
}
