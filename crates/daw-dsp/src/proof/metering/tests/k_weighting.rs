//! K-weighting filter design and denormal-guard regression tests.

#[cfg(test)]
mod denormal_tests {
    use crate::proof::metering::k_weighting::{
        k_weighting_highpass, k_weighting_shelf, BiquadCoefficients, KWeightingFilter,
    };

    /// Unguarded twin of `KWeightingFilter::process` — what it was before
    /// DSP-2. Kept here so the failure mode is demonstrated, not asserted from
    /// memory.
    ///
    /// Its coefficients come from the same design functions the real filter
    /// uses, rather than from a copy of the 48 kHz table. This module is about
    /// the *denormal guard*, so the twin has to differ from production in the
    /// guard and in nothing else; a second copy of the coefficients would make
    /// `k_weighting_guard_is_bit_exact_in_normal_range` fail for a reason that
    /// has nothing to do with denormals the moment the design changes.
    struct UnguardedKWeighting {
        shelf: BiquadCoefficients,
        highpass: BiquadCoefficients,
        s1_x1: f64,
        s1_x2: f64,
        s1_y1: f64,
        s1_y2: f64,
        s2_x1: f64,
        s2_x2: f64,
        s2_y1: f64,
        s2_y2: f64,
    }

    impl UnguardedKWeighting {
        fn new(sr: f64) -> Self {
            Self {
                shelf: k_weighting_shelf(sr),
                highpass: k_weighting_highpass(sr),
                s1_x1: 0.0,
                s1_x2: 0.0,
                s1_y1: 0.0,
                s1_y2: 0.0,
                s2_x1: 0.0,
                s2_x2: 0.0,
                s2_y1: 0.0,
                s2_y2: 0.0,
            }
        }

        fn process(&mut self, x: f64) -> f64 {
            let s1 = self.shelf;
            let y1 = s1.b0 * x + s1.b1 * self.s1_x1 + s1.b2 * self.s1_x2
                - s1.a1 * self.s1_y1
                - s1.a2 * self.s1_y2;
            self.s1_x2 = self.s1_x1;
            self.s1_x1 = x;
            self.s1_y2 = self.s1_y1;
            self.s1_y1 = y1;

            let s2 = self.highpass;
            let y2 = s2.b0 * y1 + s2.b1 * self.s2_x1 + s2.b2 * self.s2_x2
                - s2.a1 * self.s2_y1
                - s2.a2 * self.s2_y2;
            self.s2_x2 = self.s2_x1;
            self.s2_x1 = y1;
            self.s2_y2 = self.s2_y1;
            self.s2_y1 = y2;

            y2
        }
    }

    /// The RLB highpass pole sits at ~0.995, so the tail is long. f64 has to
    /// fall ~308 decades to reach subnormal, which needs a big silent run.
    const SILENT_TAIL: usize = 400_000;

    #[test]
    fn unguarded_k_weighting_decays_into_the_subnormal_range() {
        let mut unguarded = UnguardedKWeighting::new(48_000.0);
        unguarded.process(1.0);

        let mut first_subnormal = None;
        for _ in 0..SILENT_TAIL {
            let out = unguarded.process(0.0);
            if out != 0.0 && !out.is_normal() && first_subnormal.is_none() {
                first_subnormal = Some(out);
            }
        }

        let value = first_subnormal.expect(
            "the unguarded K-weighting filter fed to silence must land in the \
             subnormal range — if it stops doing so the guard test below is vacuous",
        );
        assert!(
            value.abs() < f64::MIN_POSITIVE,
            "raw unguarded state {value:e} must be below the f64 normal boundary {:e}",
            f64::MIN_POSITIVE
        );
        assert!(
            value != 0.0,
            "raw unguarded state must be a nonzero subnormal"
        );
        assert!(
            !unguarded.s2_y1.is_normal() && unguarded.s2_y1 != 0.0,
            "the stored stage-2 state ends subnormal, not just one output sample"
        );
    }

    #[test]
    fn guarded_k_weighting_flushes_to_exact_zero() {
        let mut guarded = KWeightingFilter::new(48_000.0);
        guarded.process(1.0);

        for _ in 0..SILENT_TAIL {
            let out = guarded.process(0.0);
            assert!(
                out == 0.0 || out.is_normal(),
                "guarded K-weighting output {out:e} must never be subnormal"
            );
        }

        assert_eq!(guarded.s1_y1, 0.0, "stage-1 state must reach exact zero");
        assert_eq!(guarded.s1_y2, 0.0);
        assert_eq!(guarded.s2_y1, 0.0, "stage-2 state must reach exact zero");
        assert_eq!(guarded.s2_y2, 0.0);
    }

    #[test]
    fn k_weighting_guard_is_bit_exact_in_normal_range() {
        let mut guarded = KWeightingFilter::new(48_000.0);
        let mut unguarded = UnguardedKWeighting::new(48_000.0);

        let mut compared = 0;
        for index in 0..SILENT_TAIL {
            let input = if index == 0 { 1.0 } else { 0.0 };
            let reference = unguarded.process(input);
            let actual = guarded.process(input);
            if reference == 0.0 || reference.is_normal() {
                assert_eq!(
                    actual.to_bits(),
                    reference.to_bits(),
                    "sample {index} diverged while still in normal range"
                );
                compared += 1;
            } else {
                break;
            }
        }

        assert!(
            compared > 1_000,
            "expected a long normal-range run to compare, got {compared} samples"
        );
    }
}

#[cfg(test)]
mod k_weighting_design_tests {
    //! The K-weighting stages are designed at the running sample rate from
    //! ITU-R BS.1770-4's analog prototypes.
    //!
    //! What this replaced multiplied the recommendation's 48 kHz coefficient
    //! table by powers of `48000/sr`. That is not a filter design: scaling a
    //! discrete-time biquad's coefficients by a frequency ratio preserves
    //! neither the magnitude response nor the pole radii, so it put every
    //! reading at 44.1 kHz off the K curve and, below about 24 kHz, moved a
    //! stage-1 pole outside the unit circle — an unstable filter, whose output
    //! is not a wrong loudness but an infinite one.

    use crate::proof::metering::k_weighting::{
        k_weighting_highpass, k_weighting_shelf, prewarped_tangent, BiquadCoefficients,
        KWeightingFilter,
    };
    use crate::proof::metering::{IntegratedLufs, LoudnessRange, MomentaryLufs};

    /// ITU-R BS.1770-4 Table 1 — stage 1 at 48 kHz.
    const PUBLISHED_SHELF_48K: BiquadCoefficients = BiquadCoefficients {
        b0: 1.535_124_859_586_97,
        b1: -2.691_696_189_406_38,
        b2: 1.198_392_810_852_85,
        a1: -1.690_659_293_182_41,
        a2: 0.732_480_774_215_85,
    };

    /// ITU-R BS.1770-4 Table 2 — stage 2 at 48 kHz.
    const PUBLISHED_HIGHPASS_48K: BiquadCoefficients = BiquadCoefficients {
        b0: 1.0,
        b1: -2.0,
        b2: 1.0,
        a1: -1.990_047_454_833_98,
        a2: 0.990_072_250_366_21,
    };

    /// Rates an `AudioContext` or an interface can actually present, plus two
    /// below the point where the old coefficient scaling went unstable.
    const RATES: [f64; 9] = [
        16_000.0, 22_050.0, 32_000.0, 44_100.0, 48_000.0, 88_200.0, 96_000.0, 176_400.0, 192_000.0,
    ];

    /// Radius of the larger pole of `z² + a1·z + a2`. Strictly below 1 is
    /// stability; at or above it the filter's impulse response grows without
    /// bound.
    fn pole_radius(c: BiquadCoefficients) -> f64 {
        let discriminant = c.a1 * c.a1 - 4.0 * c.a2;
        if discriminant < 0.0 {
            // Complex-conjugate pair: both roots have radius √a2.
            c.a2.abs().sqrt()
        } else {
            let root = discriminant.sqrt();
            let r1 = (-c.a1 + root) / 2.0;
            let r2 = (-c.a1 - root) / 2.0;
            r1.abs().max(r2.abs())
        }
    }

    #[test]
    fn derived_coefficients_reproduce_the_published_48k_table() {
        // The recommendation prints the 48 kHz table to 15 significant figures,
        // so agreement well inside its own last printed digit is the claim. The
        // derivation agrees with the published table to ~1e-16 (f64 epsilon);
        // 1e-14 is two orders of magnitude looser than that measured agreement,
        // not four, so the guard is no longer sized to a transcription typo.
        const TOLERANCE: f64 = 1e-14;

        let shelf = k_weighting_shelf(48_000.0);
        for (name, derived, published) in [
            ("b0", shelf.b0, PUBLISHED_SHELF_48K.b0),
            ("b1", shelf.b1, PUBLISHED_SHELF_48K.b1),
            ("b2", shelf.b2, PUBLISHED_SHELF_48K.b2),
            ("a1", shelf.a1, PUBLISHED_SHELF_48K.a1),
            ("a2", shelf.a2, PUBLISHED_SHELF_48K.a2),
        ] {
            assert!(
                (derived - published).abs() < TOLERANCE,
                "stage 1 {name}: derived {derived:.15} against the published \
                 {published:.15} (difference {:.3e}) — the analog prototype constants \
                 no longer discretise to BS.1770-4's own table, so the filter is not \
                 K-weighting any more",
                (derived - published).abs()
            );
        }

        let highpass = k_weighting_highpass(48_000.0);
        for (name, derived, published) in [
            ("b0", highpass.b0, PUBLISHED_HIGHPASS_48K.b0),
            ("b1", highpass.b1, PUBLISHED_HIGHPASS_48K.b1),
            ("b2", highpass.b2, PUBLISHED_HIGHPASS_48K.b2),
            ("a1", highpass.a1, PUBLISHED_HIGHPASS_48K.a1),
            ("a2", highpass.a2, PUBLISHED_HIGHPASS_48K.a2),
        ] {
            assert!(
                (derived - published).abs() < TOLERANCE,
                "stage 2 {name}: derived {derived:.15} against the published \
                 {published:.15} (difference {:.3e})",
                (derived - published).abs()
            );
        }
    }

    #[test]
    fn both_stages_are_stable_at_every_rate_the_engine_can_run_at() {
        for sr in RATES {
            for (stage, coefficients) in [
                ("shelf", k_weighting_shelf(sr)),
                ("highpass", k_weighting_highpass(sr)),
            ] {
                let radius = pole_radius(coefficients);
                assert!(
                    radius.is_finite() && radius < 1.0,
                    "{stage} at {sr} Hz has a pole of radius {radius} — a pole at or \
                     outside the unit circle makes the meter diverge instead of \
                     reading loudness (a1 {}, a2 {})",
                    coefficients.a1,
                    coefficients.a2
                );
            }
        }
    }

    /// Radius the degenerate-rate poles must stay under.
    ///
    /// `radius < 1.0` is not the property this test's name claims, because f64
    /// arithmetic reaches 1.0 from below without ever getting there. Raising
    /// `MAX_PREWARP_RATIO` from 0.49 to 0.5 makes `tan(π·0.5)` evaluate to
    /// 1.633e16 rather than an infinity, which puts the pole at a radius of
    /// about `1 − 6e-17` — strictly under one, and a filter whose DC transient
    /// never decays inside any run length a meter sees. At the shipped 0.49 the
    /// measured radius is ≈0.957, so this bound has three orders of magnitude
    /// of margin against the real design and none against that mutation.
    const MAX_DEGENERATE_POLE_RADIUS: f64 = 0.9999;

    #[test]
    fn a_nonsensical_sample_rate_still_yields_a_stable_filter() {
        // The rate arrives from the host. Zero, negative and NaN must not be
        // able to produce a non-finite coefficient that then poisons every
        // reading taken through the filter.
        for sr in [0.0_f64, -48_000.0, f64::NAN, f64::INFINITY, 1.0] {
            for coefficients in [k_weighting_shelf(sr), k_weighting_highpass(sr)] {
                assert!(
                    coefficients.b0.is_finite()
                        && coefficients.b1.is_finite()
                        && coefficients.b2.is_finite()
                        && coefficients.a1.is_finite()
                        && coefficients.a2.is_finite(),
                    "a sample rate of {sr} produced a non-finite coefficient"
                );
                let radius = pole_radius(coefficients);
                assert!(
                    radius < MAX_DEGENERATE_POLE_RADIUS,
                    "a sample rate of {sr} produced a pole of radius {radius}, at or \
                     past the {MAX_DEGENERATE_POLE_RADIUS} bound — see \
                     MAX_DEGENERATE_POLE_RADIUS for why `< 1.0` does not observe \
                     stability here"
                );
            }

            // The property the bound stands in for, measured rather than
            // inferred: fed an impulse, the clamped filter's output has to die
            // away. A pole at radius 0.957 falls below a millionth of the early
            // peak within a few hundred samples, so 20,000 is generous; a pole
            // at 1 − 6e-17 is still ringing at full amplitude when it ends.
            let mut filter = KWeightingFilter::new(sr);
            let mut peak_early = 0.0_f64;
            let mut peak_late = 0.0_f64;
            for n in 0..20_000 {
                let x = if n == 0 { 1.0 } else { 0.0 };
                let y = filter.process(x);
                assert!(
                    y.is_finite(),
                    "the impulse response went non-finite at sample {n} for a sample \
                     rate of {sr}"
                );
                if n < 100 {
                    peak_early = peak_early.max(y.abs());
                } else if n >= 10_000 {
                    peak_late = peak_late.max(y.abs());
                }
            }
            assert!(
                peak_early > 0.1,
                "the clamped filter is not passing the impulse at all for a sample \
                 rate of {sr} (early peak {peak_early:e}) — a decay assertion over \
                 silence proves nothing"
            );
            assert!(
                peak_late < peak_early * 1e-6,
                "for a sample rate of {sr} the tail peak {peak_late:e} has not decayed \
                 away from the early peak {peak_early:e} — the clamped filter rings \
                 forever instead of settling"
            );
        }
    }

    #[test]
    fn the_invalid_rate_prewarp_uses_the_cross_host_rounded_constant() {
        // LLVM may fold a constant `tan` through the host libm. macOS and
        // Linux disagree by one ULP for this invalid-rate fallback, so the
        // filter design must not let the host pick the bit pattern.
        let expected = 0x403f_d20d_5563_4e11_u64;
        for sample_rate in [0.0_f64, -48_000.0, f64::NAN, f64::INFINITY] {
            assert_eq!(
                prewarped_tangent(1_681.974_450_955_533, sample_rate).to_bits(),
                expected,
                "invalid sample rate {sample_rate} did not use the pinned correctly rounded prewarp"
            );
        }
    }

    #[test]
    fn a_nonsensical_sample_rate_does_not_panic_the_gated_meters() {
        // The coefficient-level test above only exercises the two free design
        // functions. `IntegratedLufs::new` and `LoudnessRange::new` additionally
        // derive a ring-buffer window size (`MomentaryLufs`/`ShortTermLufs`) and
        // a block hop size from the same host-supplied rate. Before those sizes
        // were clamped to at least one sample, a rate of 0.0, a negative rate,
        // or NaN all cast `0.4 * sr` (or `0.1 * sr`) to `0usize` via Rust's
        // saturating float-to-int `as`, sizing the ring buffer to nothing: the
        // first `process_sample` indexed an empty `Vec` and computed `% 0`, a
        // panic. `+inf` cast the other way, to `usize::MAX`, turning the buffer
        // allocation into an OOM abort.
        for sr in [0.0_f64, -48_000.0, f64::NAN, f64::INFINITY, 1.0] {
            let mut integrated = IntegratedLufs::new(sr);
            integrated.process_sample(0.5, 0.5);
            assert!(
                integrated.get_lufs().is_finite(),
                "IntegratedLufs at sample rate {sr} produced a non-finite reading \
                 instead of degrading cleanly"
            );

            let mut lra = LoudnessRange::new(sr);
            lra.process_sample(0.5, 0.5);
            assert!(
                lra.get_lra().is_finite(),
                "LoudnessRange at sample rate {sr} produced a non-finite reading \
                 instead of degrading cleanly"
            );
        }
    }

    #[test]
    fn reset_recovers_from_a_poisoning_non_finite_sample() {
        // `MomentaryLufs`/`ShortTermLufs` hold K-weighting filter state, a ring
        // buffer, and a running sum-of-squares; a single non-finite sample
        // parks the running sum at NaN forever, because every later
        // `sum_sq -= old*old` / `sum_sq += new*new` propagates it. Neither
        // struct had a `reset()` at all, and `IntegratedLufs::reset` /
        // `LoudnessRange::reset` cleared only their own block store, leaving
        // the inner meter poisoned. This test goes red if either forwarding
        // call — `momentary.reset()` in `IntegratedLufs::reset`, or
        // `st_lufs.reset()` in `LoudnessRange::reset` — is removed: a poisoned
        // instance that was reset must read exactly what an instance that was
        // never poisoned reads, once both are fed the same tone.
        let sr = 48_000.0_f64;
        let amplitude = 0.5_f64;
        let one_second = sr as usize;

        fn feed_tone(mut process: impl FnMut(f32, f32), sr: f64, amplitude: f64, samples: usize) {
            for n in 0..samples {
                let s = amplitude * (2.0 * core::f64::consts::PI * 1_000.0 * n as f64 / sr).sin();
                process(s as f32, s as f32);
            }
        }

        // IntegratedLufs::reset must reset the inner MomentaryLufs.
        let mut poisoned_integrated = IntegratedLufs::new(sr);
        poisoned_integrated.process_sample(f32::NAN, f32::NAN);
        poisoned_integrated.reset();
        feed_tone(
            |l, r| poisoned_integrated.process_sample(l, r),
            sr,
            amplitude,
            one_second,
        );

        let mut clean_integrated = IntegratedLufs::new(sr);
        feed_tone(
            |l, r| clean_integrated.process_sample(l, r),
            sr,
            amplitude,
            one_second,
        );

        assert!(
            poisoned_integrated.get_lufs().is_finite(),
            "integrated LUFS must be finite after reset, got {}",
            poisoned_integrated.get_lufs()
        );
        assert_eq!(
            poisoned_integrated.get_lufs(),
            clean_integrated.get_lufs(),
            "a reset IntegratedLufs must read exactly like an instance that was never \
             poisoned — if IntegratedLufs::reset stops calling MomentaryLufs::reset the \
             poisoned instance's running sum stays NaN, every block is excluded by the \
             absolute gate, and it reads -100.0 forever instead"
        );

        // LoudnessRange::reset must reset the inner ShortTermLufs.
        let mut poisoned_lra = LoudnessRange::new(sr);
        poisoned_lra.process_sample(f32::NAN, f32::NAN);
        poisoned_lra.reset();
        feed_tone(
            |l, r| poisoned_lra.process_sample(l, r),
            sr,
            amplitude,
            one_second,
        );

        let mut clean_lra = LoudnessRange::new(sr);
        feed_tone(
            |l, r| clean_lra.process_sample(l, r),
            sr,
            amplitude,
            one_second,
        );

        assert!(
            poisoned_lra.st_lufs.get_lufs().is_finite(),
            "the loudness range meter's short-term LUFS must be finite after reset, got {}",
            poisoned_lra.st_lufs.get_lufs()
        );
        assert_eq!(
            poisoned_lra.st_lufs.get_lufs(),
            clean_lra.st_lufs.get_lufs(),
            "a reset LoudnessRange must read exactly like an instance that was never \
             poisoned — if LoudnessRange::reset stops calling ShortTermLufs::reset the \
             poisoned instance's K-weighting filter state and running sum stay NaN forever"
        );
    }

    /// The impulse-response half of stability, at the two rates the coefficient
    /// scaling this replaced actually blew up at.
    ///
    /// `ratio = 48000/22050 = 2.177`, so the old stage-1 `a2` was
    /// `0.73248 × 2.177² = 3.47` — a pole radius of 1.86, and an impulse
    /// response that multiplies itself by 1.86 forever.
    #[test]
    fn the_impulse_response_decays_and_stays_finite_below_48k() {
        for sr in [22_050.0_f64, 16_000.0] {
            let mut filter = KWeightingFilter::new(sr);
            let mut peak_early = 0.0_f64;
            let mut peak_late = 0.0_f64;

            for n in 0..200_000 {
                let x = if n == 0 { 1.0 } else { 0.0 };
                let y = filter.process(x);
                assert!(
                    y.is_finite(),
                    "the impulse response went non-finite at sample {n} at {sr} Hz"
                );
                if n < 1_000 {
                    peak_early = peak_early.max(y.abs());
                } else if n >= 100_000 {
                    peak_late = peak_late.max(y.abs());
                }
            }

            assert!(
                peak_early > 0.1,
                "the filter is not passing the impulse at all at {sr} Hz \
                 (early peak {peak_early:e}) — a decay assertion over silence is vacuous"
            );
            assert!(
                peak_late < peak_early * 1e-6,
                "at {sr} Hz the tail peak {peak_late:e} has not decayed away from the \
                 early peak {peak_early:e} — the filter is not stable"
            );
        }
    }

    /// Momentary loudness of a steady 1 kHz sine at `amplitude` on both
    /// channels, measured after the meter's 400 ms window has filled.
    fn tone_loudness(sr: f64, amplitude: f64) -> f32 {
        let mut meter = MomentaryLufs::new(sr);
        // Two seconds: five window-lengths, so start-up transients are long gone.
        for n in 0..(sr as usize * 2) {
            let s = amplitude * (2.0 * core::f64::consts::PI * 1_000.0 * n as f64 / sr).sin();
            meter.process_sample(s as f32, s as f32);
        }
        meter.get_lufs()
    }

    #[test]
    fn a_tone_reads_the_same_loudness_at_every_sample_rate() {
        // Loudness is a property of the signal, not of how densely it was
        // sampled. This is the falsifying measurement for the coefficient
        // scaling: with it, 44.1 kHz and 48 kHz disagreed even though the tone
        // did not change, and rates below 24 kHz produced no number at all.
        let reference = tone_loudness(48_000.0, 0.5);
        for sr in RATES {
            let measured = tone_loudness(sr, 0.5);
            assert!(
                measured.is_finite(),
                "a 1 kHz tone reads {measured} at {sr} Hz"
            );
            assert!(
                (measured - reference).abs() < 0.1,
                "a 1 kHz tone at −6 dBFS reads {measured:.4} LUFS at {sr} Hz against \
                 {reference:.4} LUFS at 48 kHz — the K-weighting curve is not the same \
                 curve at both rates"
            );
        }
    }

    #[test]
    fn integrated_loudness_agrees_across_sample_rates() {
        // The same invariance through the whole gated path, not just the
        // momentary window.
        fn integrated(sr: f64) -> f32 {
            let mut meter = IntegratedLufs::new(sr);
            for n in 0..(sr as usize * 4) {
                let s = 0.5 * (2.0 * core::f64::consts::PI * 1_000.0 * n as f64 / sr).sin();
                meter.process_sample(s as f32, s as f32);
            }
            meter.get_lufs()
        }

        let at_48k = integrated(48_000.0);
        for sr in [44_100.0_f64, 22_050.0, 96_000.0] {
            let measured = integrated(sr);
            assert!(
                (measured - at_48k).abs() < 0.1,
                "integrated loudness reads {measured:.4} LUFS at {sr} Hz against \
                 {at_48k:.4} LUFS at 48 kHz"
            );
        }
    }

    /// The K filter's gain at 1 kHz is what BS.1770-4's −0.691 offset cancels,
    /// so the two have to be measured together or neither is pinned.
    #[test]
    fn the_k_weighting_gain_at_1khz_matches_the_loudness_offset() {
        let sr = 48_000.0;
        let mut filter = KWeightingFilter::new(sr);
        let mut sum_sq = 0.0_f64;
        let total = sr as usize * 2;
        let settle = sr as usize;
        for n in 0..total {
            let s = (2.0 * core::f64::consts::PI * 1_000.0 * n as f64 / sr).sin();
            let y = filter.process(s);
            if n >= settle {
                sum_sq += y * y;
            }
        }
        // Input is a unit sine, mean square 0.5; the gain is the ratio of the
        // output's mean square to that.
        let gain_db = 10.0 * ((sum_sq / (total - settle) as f64) / 0.5).log10();
        assert!(
            (gain_db - 0.691).abs() < 0.01,
            "K-weighting gain at 1 kHz measured {gain_db:.4} dB; BS.1770-4's −0.691 \
             offset exists to cancel exactly this, so if they disagree the meter is \
             mis-calibrated at the reference frequency"
        );
    }
}
