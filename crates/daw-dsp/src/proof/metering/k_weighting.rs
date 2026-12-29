//! K-weighting filter design and the two-stage BS.1770 pre-filter.

use crate::primitives::flush_denormal_f64;

/// One direct-form-I biquad section, normalised so `a0 == 1`.
///
/// `a1` and `a2` carry the sign the recommendation's published tables use, i.e.
/// `y[n] = b0·x[n] + b1·x[n−1] + b2·x[n−2] − a1·y[n−1] − a2·y[n−2]`.
#[derive(Clone, Copy)]
pub(super) struct BiquadCoefficients {
    pub(super) b0: f64,
    pub(super) b1: f64,
    pub(super) b2: f64,
    pub(super) a1: f64,
    pub(super) a2: f64,
}

/// ITU-R BS.1770-4 stage 1 — the high-frequency shelving filter — as the analog
/// prototype it is specified as.
///
/// The recommendation publishes stage 1 as a **coefficient table at 48 kHz
/// only**, and is explicit that the filter is an analog prototype of which that
/// table is one discretisation; any other sample rate has to be discretised from
/// the prototype at that rate. These are the prototype's parameters — corner
/// frequency, shelf gain, and Q — recovered to full double precision by Brecht
/// De Man, *Evaluation of implementations of the EBU R128 loudness measurement*
/// (AES 145th Convention, 2018), and carried by the public EBU/ITU reference
/// implementations that followed it (`libebur128`, `pyloudnorm`).
///
/// Discretising them with a pre-warped bilinear transform at 48 kHz reproduces
/// the published table; `derived_coefficients_reproduce_the_published_48k_table`
/// pins that to 1e-12, so neither these constants nor the design below can drift
/// off the recommendation unnoticed.
const SHELF_FREQUENCY_HZ: f64 = 1681.974450955533;
const SHELF_GAIN_DB: f64 = 3.999843853973347;
const SHELF_Q: f64 = 0.7071752369554196;
/// Exponent taking the shelf's high-frequency gain to its band gain.
const SHELF_BAND_GAIN_EXPONENT: f64 = 0.4996667741545416;

/// ITU-R BS.1770-4 stage 2 — the RLB high-pass — as an analog prototype. Same
/// provenance as the stage-1 constants above.
const HIGHPASS_FREQUENCY_HZ: f64 = 38.13547087602444;
const HIGHPASS_Q: f64 = 0.5003270373238773;

/// Largest `f0 / sample_rate` the pre-warp is evaluated at.
///
/// `tan(π·f0/sr)` diverges as `f0` approaches Nyquist. No rate an engine runs at
/// puts either stage near Nyquist — the shelf sits at 1682 Hz, so even 8 kHz
/// leaves it at a fifth of the band — but the meter is constructed from a sample
/// rate the host hands us, and a nonsensical one has to yield a finite, stable
/// filter rather than an infinity that then poisons every reading taken through
/// it.
const MAX_PREWARP_RATIO: f64 = 0.49;

/// The correctly rounded value of `tan(π * MAX_PREWARP_RATIO)` for the f64
/// product, pinned bit-for-bit.
///
/// The invalid-rate fallback used to compute this during compilation. Host
/// libm implementations disagree by one ULP there (macOS emits bit pattern
/// `…4e12`, Linux `…4e11`), which made otherwise identical WASM builds differ.
/// Runtime `tan` is compiled into the wasm for both hosts; this fallback is the
/// one constant argument, so it supplies the correctly rounded value directly.
const MAX_PREWARP_TANGENT: f64 = f64::from_bits(0x403f_d20d_5563_4e11);

/// Bilinear-transform frequency parameter with frequency pre-warping,
/// `tan(π·f0/sr)`, so the discrete corner lands on the analog one.
pub(super) fn prewarped_tangent(frequency_hz: f64, sample_rate: f64) -> f64 {
    if !(sample_rate.is_finite() && sample_rate > 0.0) {
        return MAX_PREWARP_TANGENT;
    }
    let ratio = (frequency_hz / sample_rate).min(MAX_PREWARP_RATIO);
    (core::f64::consts::PI * ratio).tan()
}

/// K-weighting stage 1 (high-frequency shelf), designed at `sample_rate`.
pub(super) fn k_weighting_shelf(sample_rate: f64) -> BiquadCoefficients {
    let k = prewarped_tangent(SHELF_FREQUENCY_HZ, sample_rate);
    let k2 = k * k;
    let high_gain = 10.0_f64.powf(SHELF_GAIN_DB / 20.0);
    let band_gain = high_gain.powf(SHELF_BAND_GAIN_EXPONENT);
    let scaled_q = k / SHELF_Q;
    let a0 = 1.0 + scaled_q + k2;
    BiquadCoefficients {
        b0: (high_gain + band_gain * scaled_q + k2) / a0,
        b1: 2.0 * (k2 - high_gain) / a0,
        b2: (high_gain - band_gain * scaled_q + k2) / a0,
        a1: 2.0 * (k2 - 1.0) / a0,
        a2: (1.0 - scaled_q + k2) / a0,
    }
}

/// K-weighting stage 2 (RLB high-pass), designed at `sample_rate`.
pub(super) fn k_weighting_highpass(sample_rate: f64) -> BiquadCoefficients {
    let k = prewarped_tangent(HIGHPASS_FREQUENCY_HZ, sample_rate);
    let k2 = k * k;
    let scaled_q = k / HIGHPASS_Q;
    let a0 = 1.0 + scaled_q + k2;
    BiquadCoefficients {
        b0: 1.0,
        b1: -2.0,
        b2: 1.0,
        a1: 2.0 * (k2 - 1.0) / a0,
        a2: (1.0 - scaled_q + k2) / a0,
    }
}

/// K-weighting pre-filter for LUFS measurement.
/// Two cascaded biquads: high-frequency shelf + highpass (RLB weighting).
pub struct KWeightingFilter {
    // Stage 1: shelf
    s1_x1: f64,
    s1_x2: f64,
    pub(super) s1_y1: f64,
    pub(super) s1_y2: f64,
    s1_b0: f64,
    s1_b1: f64,
    s1_b2: f64,
    s1_a1: f64,
    s1_a2: f64,
    // Stage 2: highpass
    s2_x1: f64,
    s2_x2: f64,
    pub(super) s2_y1: f64,
    pub(super) s2_y2: f64,
    s2_b0: f64,
    s2_b1: f64,
    s2_b2: f64,
    s2_a1: f64,
    s2_a2: f64,
}

impl KWeightingFilter {
    /// Create the K-weighting filter for `sr`, designing both stages at that
    /// rate from the BS.1770-4 analog prototypes.
    ///
    /// There is deliberately no special case for 48 kHz. The recommendation's
    /// published 48 kHz table falls out of this same derivation — that is what
    /// makes the derivation checkable, and a hardcoded branch beside it would be
    /// a second source of truth that nothing forces to agree.
    ///
    /// **What this replaced, and why it was not a design at all.** The previous
    /// constructor kept the 48 kHz table and, at every other rate, multiplied it
    /// by powers of `48000/sr`. Scaling a discrete-time biquad's coefficients by
    /// a frequency ratio is not a re-discretisation of anything: it preserves
    /// neither the magnitude response nor the pole locations, so the filter it
    /// produces is not K-weighting and need not even be stable.
    ///
    /// It was not stable at the rate that matters most. At 44.1 kHz — the
    /// commonest browser `AudioContext` rate — `ratio = 1.0884` put the stage-2
    /// RLB pole at radius 1.099, growing by ten percent per sample; the meter
    /// ran to infinity within a fraction of a second and then reported the
    /// silence floor forever. Measured against this implementation, a −6 dBFS
    /// 1 kHz tone at 44.1 kHz integrated to −100.0 LUFS where 48 kHz read
    /// −9.19. Lower rates fail harder: at 16 kHz the stage-1 pole reached
    /// radius 2.57.
    pub fn new(sr: f64) -> Self {
        let shelf = k_weighting_shelf(sr);
        let highpass = k_weighting_highpass(sr);
        Self {
            s1_x1: 0.0,
            s1_x2: 0.0,
            s1_y1: 0.0,
            s1_y2: 0.0,
            s1_b0: shelf.b0,
            s1_b1: shelf.b1,
            s1_b2: shelf.b2,
            s1_a1: shelf.a1,
            s1_a2: shelf.a2,

            s2_x1: 0.0,
            s2_x2: 0.0,
            s2_y1: 0.0,
            s2_y2: 0.0,
            s2_b0: highpass.b0,
            s2_b1: highpass.b1,
            s2_b2: highpass.b2,
            s2_a1: highpass.a1,
            s2_a2: highpass.a2,
        }
    }

    #[inline]
    pub fn process(&mut self, x: f64) -> f64 {
        // Stage 1. DSP-2: both stages are recursive and this filter runs on the
        // audio thread for every Proof instance (four per chain), so a silent
        // passage drives all four y-state words into the subnormal range.
        let y1 = flush_denormal_f64(
            self.s1_b0 * x + self.s1_b1 * self.s1_x1 + self.s1_b2 * self.s1_x2
                - self.s1_a1 * self.s1_y1
                - self.s1_a2 * self.s1_y2,
        );
        self.s1_x2 = self.s1_x1;
        self.s1_x1 = x;
        self.s1_y2 = self.s1_y1;
        self.s1_y1 = y1;

        // Stage 2 — the RLB highpass, whose pole sits at ~0.995, so it decays
        // slowest of anything in the metering path.
        let y2 = flush_denormal_f64(
            self.s2_b0 * y1 + self.s2_b1 * self.s2_x1 + self.s2_b2 * self.s2_x2
                - self.s2_a1 * self.s2_y1
                - self.s2_a2 * self.s2_y2,
        );
        self.s2_x2 = self.s2_x1;
        self.s2_x1 = y1;
        self.s2_y2 = self.s2_y1;
        self.s2_y1 = y2;

        y2
    }

    pub fn reset(&mut self) {
        self.s1_x1 = 0.0;
        self.s1_x2 = 0.0;
        self.s1_y1 = 0.0;
        self.s1_y2 = 0.0;
        self.s2_x1 = 0.0;
        self.s2_x2 = 0.0;
        self.s2_y1 = 0.0;
        self.s2_y2 = 0.0;
    }
}
