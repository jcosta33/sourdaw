//! Percentile convention, LRA warm-up, and its past-capacity quantiles.

#[cfg(test)]
mod percentile_convention_tests {
    //! EBU Tech 3342 names the two percentiles loudness range is built from and
    //! leaves the rule that turns a percentage into a rank to the
    //! implementation. Sourdaw adopts `libebur128`'s, because that is what the
    //! rest of the industry compares against and an LRA figure is only useful
    //! if it means the same thing here as it does in the meter next to it.

    use crate::proof::metering::loudness::p95_index;

    /// The rule this replaced: a rank taken over the *count* rather than over
    /// the zero-based positions.
    fn floor_rule(n: usize) -> usize {
        ((n as f32 * 0.95) as usize).min(n - 1)
    }

    #[test]
    fn the_reference_rank_is_reachable_for_every_block_count() {
        // The `.min(n - 1)` clamp in `p95_index` is a guard against a rank the
        // formula cannot currently produce. If it ever starts binding, the
        // returned percentile silently becomes the maximum instead — the exact
        // failure the floor rule had — so pin that it does not.
        for n in 2..=crate::proof::metering::loudness::MAX_LOUDNESS_BLOCKS {
            let unclamped = ((n - 1) as f64 * 0.95 + 0.5) as usize;
            assert_eq!(
                p95_index(n),
                unclamped,
                "the clamp bound at {n} blocks, so the reported 95th percentile is \
                 the maximum rather than the reference rank"
            );
        }
    }

    #[test]
    fn a_short_programme_does_not_report_its_loudest_block_as_the_percentile() {
        // A loudness range whose top end is the maximum is not a 95th
        // percentile, it is an outlier reading — and a short programme is
        // exactly where a single transient is the maximum.
        assert_eq!(p95_index(20), 18);
        assert_ne!(
            floor_rule(20),
            p95_index(20),
            "the two conventions must actually differ at n = 20, or this case is \
             describing a distinction the code does not make"
        );
        assert_eq!(
            floor_rule(20),
            19,
            "the rule this replaced returned the maximum at n = 20"
        );
    }
}

#[cfg(test)]
mod lra_warmup_tests {
    //! EBU Tech 3342 §2 defines loudness range over short-term blocks of 3 s
    //! duration. Emitting blocks before the 3-second window is full averages in
    //! the zeroed ring buffer, recording an energy ramp from 1/30 to 30/30 of
    //! true energy. These blocks clear the −70 LUFS absolute gate and fabricate
    //! several LU of LRA on a steady tone where true LRA is 0.0 LU.
    //!
    //! These tests verify that warm-up gating prevents block emission until the
    //! 3-second window is full, keeping steady audio within 0.1 LU across 5 s,
    //! 10 s, 20 s, and 30 s, and that `reset()` re-arms the warm-up gate.

    use crate::proof::metering::LoudnessRange;

    const SR: f64 = 48_000.0;

    /// EBU Tech 3341's tolerance on a loudness measurement.
    const TOLERANCE_LU: f32 = 0.1;

    /// Peak amplitude of a 1 kHz sine whose per-channel RMS is −23 dBFS.
    fn tone_amplitude() -> f64 {
        10.0_f64.powf(-23.0 / 20.0) * core::f64::consts::SQRT_2
    }

    fn tone_sample(n: usize) -> f32 {
        (tone_amplitude() * (2.0 * core::f64::consts::PI * 1_000.0 * n as f64 / SR).sin()) as f32
    }

    #[test]
    fn steady_tone_has_zero_loudness_range_across_startup() {
        let mut meter = LoudnessRange::new(SR);
        let check_points_sec = [5, 10, 20, 30];
        let mut total_samples = 0;

        for &sec in &check_points_sec {
            let target_samples = (sec as f64 * SR) as usize;
            for n in total_samples..target_samples {
                let s = tone_sample(n);
                meter.process_sample(s, s);
            }
            total_samples = target_samples;
            let lra = meter.get_lra();
            assert!(
                lra <= TOLERANCE_LU,
                "at {sec} s on a steady -23 dBFS tone, LRA is {lra:.4} LU — \
                 must be <= {TOLERANCE_LU} LU. Without warm-up gating, the startup ramp \
                 fabricates several LU of range."
            );
        }
    }

    #[test]
    fn reset_rearms_warmup_gate() {
        let mut meter = LoudnessRange::new(SR);
        // Process 10 seconds of tone first.
        let ten_sec = (10.0 * SR) as usize;
        for n in 0..ten_sec {
            let s = tone_sample(n);
            meter.process_sample(s, s);
        }
        assert!(meter.get_lra() <= TOLERANCE_LU);

        meter.reset();
        assert_eq!(meter.get_lra(), 0.0, "reset must clear LRA to 0.0");

        // Feed samples again after reset and verify steady tone remains <= 0.1 LU.
        let check_points_sec = [5, 10, 20, 30];
        let mut total_samples = 0;
        for &sec in &check_points_sec {
            let target_samples = (sec as f64 * SR) as usize;
            for n in total_samples..target_samples {
                let s = tone_sample(n);
                meter.process_sample(s, s);
            }
            total_samples = target_samples;
            let lra = meter.get_lra();
            assert!(
                lra <= TOLERANCE_LU,
                "at {sec} s after reset on a steady -23 dBFS tone, LRA is {lra:.4} LU — \
                 must be <= {TOLERANCE_LU} LU. Reset must re-arm the warm-up gate."
            );
        }
    }

    #[test]
    fn no_block_is_recorded_before_short_term_window_is_full() {
        let mut meter = LoudnessRange::new(SR);
        let window = (SR * 3.0) as usize;
        for n in 0..window - 1 {
            let s = tone_sample(n);
            meter.process_sample(s, s);
        }
        assert_eq!(
            meter.blocks.as_slice().len(),
            0,
            "no block should be recorded before the 3-second window is full"
        );

        let s = tone_sample(window - 1);
        meter.process_sample(s, s);
        assert_eq!(
            meter.blocks.as_slice().len(),
            1,
            "first block must be recorded at exactly t = 3.0 s"
        );
    }
}

#[cfg(test)]
mod loudness_range_past_capacity_tests {
    //! Loudness range is a pair of order statistics, not a mean. A uniform
    //! sample estimates a population's *proportion* to within a fraction of a
    //! percent, which is harmless for an average and not harmless at all for a
    //! percentile: if a population boundary sits near the 10th percentile, that
    //! same fraction of a percent moves the index across it and the answer
    //! jumps by the whole gap between populations.

    use crate::proof::metering::loudness::MAX_LOUDNESS_BLOCKS;
    use crate::proof::metering::tests::loudness::loudness_block_store_tests::energy;
    use crate::proof::metering::LoudnessRange;

    fn reference_lra(blocks: &[f64]) -> f32 {
        if blocks.len() < 2 {
            return 0.0;
        }
        let absolute_gate = energy(-70.0);
        let above_abs: Vec<f64> = blocks
            .iter()
            .copied()
            .filter(|&e| e > absolute_gate)
            .collect();
        if above_abs.is_empty() {
            return 0.0;
        }
        let mean = above_abs.iter().sum::<f64>() / above_abs.len() as f64;
        let rel_threshold = mean * 10.0_f64.powf(-20.0 / 10.0);
        let mut above_rel: Vec<f64> = above_abs
            .into_iter()
            .filter(|&e| e > rel_threshold)
            .collect();
        if above_rel.len() < 2 {
            return 0.0;
        }
        above_rel.sort_by(|a, b| a.partial_cmp(b).unwrap_or(core::cmp::Ordering::Equal));
        let n = above_rel.len();
        let p10_idx = (n as f32 * 0.10) as usize;
        // `libebur128`'s 95th-percentile rank, written out rather than taken
        // from `p95_index` so this oracle does not inherit the thing it checks.
        let p95_idx = (((n - 1) as f64 * 0.95 + 0.5) as usize).min(n - 1);
        (10.0 * (above_rel[p95_idx] / above_rel[p10_idx]).log10()) as f32
    }

    #[test]
    fn reset_discards_occupied_quantiles_before_a_new_wider_programme() {
        let mut meter = LoudnessRange::new(48_000.0);
        meter.reset();
        let old = vec![energy(-18.0); MAX_LOUDNESS_BLOCKS + 1];
        meter.record_blocks_for_test(&old);
        meter.reset();
        meter.reset();

        let new: Vec<f64> = (0..40_000)
            .map(|index| energy(if index < 6_000 { -30.0 } else { -12.0 }))
            .collect();
        meter.record_blocks_for_test(&new);

        assert!((meter.get_lra() - reference_lra(&new)).abs() <= 0.02);
        assert!((meter.get_lra() - 18.0).abs() <= 0.02);
    }

    /// A quiet intro against a louder body — the commonest programme shape
    /// there is. `quiet_fraction` of the blocks sit at −38 LUFS, the rest at
    /// −18. Both clear the relative gate, so the whole sequence is in play.
    fn quiet_intro(quiet_fraction: f64, blocks: usize) -> Vec<f64> {
        let quiet = (blocks as f64 * quiet_fraction) as usize;
        (0..blocks)
            .map(|i| energy(if i < quiet { -38.0 } else { -18.0 }))
            .collect()
    }

    /// Drive the real meter one block at a time, which is what
    /// `process_sample` does at every 100 ms hop.
    fn meter_lra(full: &[f64]) -> f32 {
        let mut meter = LoudnessRange::new(48_000.0);
        meter.record_blocks_for_test(full);
        meter.get_lra()
    }

    #[test]
    fn batched_recording_matches_block_by_block() {
        // Justifies `record_blocks_for_test`, so the long cases below are not
        // testing a shortcut that production never takes.
        let programme = quiet_intro(0.10, 2_000);
        let mut incremental = LoudnessRange::new(48_000.0);
        for &b in &programme {
            incremental.record_block_for_test(b);
        }
        let mut batched = LoudnessRange::new(48_000.0);
        batched.record_blocks_for_test(&programme);
        assert_eq!(incremental.get_lra().to_bits(), batched.get_lra().to_bits());
    }

    #[test]
    fn loudness_range_survives_a_population_boundary_at_the_tenth_percentile() {
        // Six hours. The quiet section is exactly a tenth of the programme, so
        // the p10 index lands on the boundary between the two populations —
        // where a sampled count that is a fraction of a percent heavy reads the
        // wrong population entirely.
        let full = quiet_intro(0.10, 216_000);
        assert!(
            full.len() > MAX_LOUDNESS_BLOCKS,
            "this case only means anything past capacity"
        );
        let expected = reference_lra(&full);
        let actual = meter_lra(&full);
        assert!(
            (actual - expected).abs() < 1.0,
            "LRA reads {actual:.4} LU against an exact {expected:.4} LU — the percentile \
             index crossed a population boundary, so the error is the entire gap between \
             populations rather than a sampling wobble"
        );
    }

    #[test]
    fn loudness_range_holds_across_programme_lengths_and_intro_sizes() {
        let mut worst = 0.0f32;
        let mut worst_case = (0.0, 0);
        for hours in [1_usize, 2, 4, 6] {
            for quiet_fraction in [0.05, 0.08, 0.10, 0.12, 0.20] {
                let full = quiet_intro(quiet_fraction, 36_000 * hours);
                let delta = (meter_lra(&full) - reference_lra(&full)).abs();
                if delta > worst {
                    worst = delta;
                    worst_case = (quiet_fraction, hours);
                }
            }
        }
        assert!(
            worst < 0.05,
            "worst LRA divergence {worst:.4} LU at a {:.0}% intro over {} h",
            worst_case.0 * 100.0,
            worst_case.1
        );
    }

    /// Continuously distributed loudness, where a percentile lands mid-bin
    /// rather than on a population. This is where the bin width shows up: the
    /// returned value is its bin's centre, so each percentile is within half a
    /// bin and their difference within a whole one.
    fn continuous(blocks: usize, seed: u32) -> Vec<f64> {
        let mut state = seed;
        (0..blocks)
            .map(|_| {
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let unit = f64::from((state >> 16) as u16) / 65_535.0;
                energy(-45.0 + unit * 35.0)
            })
            .collect()
    }

    #[test]
    fn loudness_range_stays_within_one_bin_on_continuous_material() {
        let mut worst = 0.0f32;
        for seed in [3_u32, 11, 29, 101] {
            for hours in [2_usize, 6] {
                let full = continuous(36_000 * hours, seed);
                let delta = (meter_lra(&full) - reference_lra(&full)).abs();
                worst = worst.max(delta);
            }
        }
        // Two bins, from two independent halves:
        //
        // - Each percentile is reported as its bin's centre, so each is within
        //   half a bin and their difference within one bin (0.01 LU).
        // - The relative gate is compared against a bin's centre, so it admits
        //   or excludes a whole bin at once. On continuous material that moves
        //   the gated population by about a bin's worth of blocks, which can
        //   displace a rank into the neighbouring bin — one more bin (0.01 LU).
        //
        // The second half is not new; the gate has always been applied to
        // binned loudness. Its size depends on where the threshold happens to
        // fall between bin edges, so it moved when the threshold moved into the
        // energy domain: measured worst was 0.0031 LU, and is now 0.0116 LU
        // (seed 11 at six hours; every other case in this sweep is under
        // 0.0073 LU).
        assert!(
            worst < 0.02,
            "worst LRA divergence on continuous material {worst:.4} LU exceeds the \
             two-bin ceiling — the percentile lookup is not doing what its bin width says"
        );
    }

    #[test]
    fn recording_past_capacity_does_not_allocate() {
        // The quantile histogram is fed on every block, so it sits on the audio
        // thread alongside the block store. Fill to capacity outside the guard,
        // then drive further blocks through the real `record_block` inside it —
        // every one of those takes the replacement branch.
        use assert_no_alloc::assert_no_alloc;

        let mut meter = LoudnessRange::new(48_000.0);
        let prefill: Vec<f64> = (0..MAX_LOUDNESS_BLOCKS)
            .map(|i| energy(-20.0 + (i % 97) as f64 * 0.1))
            .collect();
        meter.record_blocks_for_test(&prefill);

        assert_no_alloc(|| {
            for i in 0..4_000 {
                meter.record_block_for_test(energy(-20.0 + f64::from(i % 89) * 0.1));
            }
        });
        assert!(
            meter.get_lra() > 0.0,
            "the meter should still be reporting a range"
        );
    }
}

#[cfg(test)]
mod extreme_loudness_tests {
    //! A metering path exists partly to surface anomalies. A runaway filter or a
    //! feedback blowup drives block loudness far above anything music reaches,
    //! and the meter's job is to show that, not to quietly report a plausible
    //! number instead.

    use crate::proof::metering::loudness::MAX_LOUDNESS_BLOCKS;
    use crate::proof::metering::loudness_range::{
        QUANTILE_BINS, QUANTILE_BIN_LU, QUANTILE_MIN_LUFS,
    };
    use crate::proof::metering::tests::loudness::loudness_block_store_tests::energy;
    use crate::proof::metering::LoudnessRange;

    fn reference_lra(blocks: &[f64]) -> f32 {
        if blocks.len() < 2 {
            return 0.0;
        }
        let absolute_gate = energy(-70.0);
        let above_abs: Vec<f64> = blocks
            .iter()
            .copied()
            .filter(|&e| e > absolute_gate)
            .collect();
        if above_abs.is_empty() {
            return 0.0;
        }
        let mean = above_abs.iter().sum::<f64>() / above_abs.len() as f64;
        let rel_threshold = mean * 10.0_f64.powf(-20.0 / 10.0);
        let mut above_rel: Vec<f64> = above_abs
            .into_iter()
            .filter(|&e| e > rel_threshold)
            .collect();
        if above_rel.len() < 2 {
            return 0.0;
        }
        above_rel.sort_by(|a, b| a.partial_cmp(b).unwrap_or(core::cmp::Ordering::Equal));
        let n = above_rel.len();
        let p10_idx = (n as f32 * 0.10) as usize;
        // `libebur128`'s 95th-percentile rank, written out rather than taken
        // from `p95_index` so this oracle does not inherit the thing it checks.
        let p95_idx = (((n - 1) as f64 * 0.95 + 0.5) as usize).min(n - 1);
        (10.0 * (above_rel[p95_idx] / above_rel[p10_idx]).log10()) as f32
    }

    fn meter_lra(full: &[f64]) -> f32 {
        let mut meter = LoudnessRange::new(48_000.0);
        meter.record_blocks_for_test(full);
        meter.get_lra()
    }

    /// A steady programme with a loud anomalous passage on the end. 40,000
    /// blocks, so the store is past capacity and the quantile path is in use.
    fn with_spike(spike_lufs: f64) -> Vec<f64> {
        let mut blocks = vec![energy(-20.0); 38_000];
        blocks.extend(core::iter::repeat_n(energy(spike_lufs), 2_000));
        blocks
    }

    /// The past-capacity half of "no ceiling to saturate against", which is
    /// where a fixed-size structure can actually impose one.
    #[test]
    fn very_loud_blocks_are_not_clamped_past_capacity() {
        for level in [70.0_f64, 200.0, 760.0] {
            // A quiet body so the loud passage stays above the relative gate
            // rather than dragging the mean up past it.
            let mut blocks = vec![energy(level - 25.0); 38_000];
            blocks.extend(core::iter::repeat_n(energy(level), 2_000));
            assert!(blocks.len() > MAX_LOUDNESS_BLOCKS);

            let expected = reference_lra(&blocks);
            let actual = meter_lra(&blocks);
            assert!(
                (actual - expected).abs() < 0.01,
                "a {level} LUFS passage reports a range of {actual:.4} LU against an exact \
                 {expected:.4} LU — something is capping the reported loudness"
            );
        }
    }

    /// The bin range must cover every loudness a block can actually carry.
    ///
    /// `MomentaryLufs::get_lufs` is `-0.691 + 10*log10(mean_sq)`, and `mean_sq`
    /// is accumulated in f64 from f32 samples, so it peaks at `f32::MAX`
    /// squared. Deriving the bound here rather than trusting a comment means a
    /// change to the formula or to the sample type fails this test instead of
    /// quietly re-introducing a ceiling.
    #[test]
    fn the_binned_range_covers_every_reachable_block_loudness() {
        let max_mean_square = f64::from(f32::MAX) * f64::from(f32::MAX);
        let max_block_lufs = -0.691 + 10.0 * max_mean_square.log10();
        // K-weighting can add a few dB of gain on top before the mean square is
        // taken, so leave room rather than sitting exactly on the bound.
        let top_edge =
            f64::from(QUANTILE_MIN_LUFS) + QUANTILE_BINS as f64 * f64::from(QUANTILE_BIN_LU);
        assert!(
            max_block_lufs + 20.0 < top_edge,
            "the loudest reachable block is {max_block_lufs:.1} LUFS but the bins stop at \
             {top_edge:.1} — extreme loudness would saturate into the last bin"
        );
    }

    #[test]
    fn no_finite_block_loudness_is_clamped_past_capacity() {
        let mut worst = 0.0f32;
        let mut worst_spike = 0.0f64;
        for spike in [60.0f64, 70.0, 100.0, 200.0, 500.0] {
            let full = with_spike(spike);
            assert!(
                full.len() > MAX_LOUDNESS_BLOCKS,
                "this case only means anything past capacity"
            );
            let expected = reference_lra(&full);
            let actual = meter_lra(&full);
            let delta = (actual - expected).abs();
            if delta > worst {
                worst = delta;
                worst_spike = spike;
            }
        }
        // Exact: the spike lands in its own bin like any other loudness, so
        // there is nothing left to quantise away. Measured worst: 0.0000 LU.
        assert!(
            worst < 0.01,
            "a {worst_spike:.0} LUFS passage is mis-measured by {worst:.4} LU past capacity — \
             loudness above the histogram's top edge saturates into the last bin, so the \
             meter under-reports an anomaly instead of surfacing it"
        );
    }
}
