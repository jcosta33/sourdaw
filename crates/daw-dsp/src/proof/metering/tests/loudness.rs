//! Windowed loudness measures and the exact block store.

#[cfg(test)]
mod integrated_warmup_tests {
    //! BS.1770-4 §5.1 measures gating blocks over **complete** 400 ms windows,
    //! the first ending at t = 400 ms. Pushing a block at every 100 ms hop from
    //! sample zero instead averages in three windows that are mostly the zeroed
    //! ring buffer, and all three clear the −70 LUFS absolute gate, so the
    //! integrated reading climbs out of a hole for several seconds.
    //!
    //! That ramp is the whole subject here, so the oracle is the loudness of
    //! one *complete* window of the same tone — the value every gating block
    //! carries once none of them straddles the meter's start. A tolerance
    //! against a hard-coded LUFS figure would also pass for a meter that was
    //! uniformly mis-calibrated, and this file's history is exactly that.

    use crate::proof::metering::{IntegratedLufs, MomentaryLufs};

    const SR: f64 = 48_000.0;

    /// EBU Tech 3341's tolerance on integrated loudness.
    const TOLERANCE_LU: f32 = 0.1;

    /// Peak amplitude of a 1 kHz sine whose per-channel RMS is −23 dBFS.
    fn tone_amplitude() -> f64 {
        10.0_f64.powf(-23.0 / 20.0) * core::f64::consts::SQRT_2
    }

    fn tone_sample(n: usize) -> f32 {
        (tone_amplitude() * (2.0 * core::f64::consts::PI * 1_000.0 * n as f64 / SR).sin()) as f32
    }

    /// Loudness of a complete 400 ms window of the tone, read after five
    /// window-lengths so no part of it is the meter's own start-up.
    fn full_block_loudness() -> f32 {
        let mut settled = MomentaryLufs::new(SR);
        for n in 0..(SR as usize * 2) {
            let s = tone_sample(n);
            settled.process_sample(s, s);
        }
        settled.get_lufs()
    }

    fn integrated_after_one_second(meter: &mut IntegratedLufs) -> f32 {
        for n in 0..(SR as usize) {
            let s = tone_sample(n);
            meter.process_sample(s, s);
        }
        meter.get_lufs()
    }

    #[test]
    fn a_fresh_meter_is_inside_tolerance_after_one_second() {
        let expected = full_block_loudness();
        let mut meter = IntegratedLufs::new(SR);
        let measured = integrated_after_one_second(&mut meter);
        assert!(
            (measured - expected).abs() <= TOLERANCE_LU,
            "one second into a steady −23 dBFS 1 kHz tone the integrated reading is \
             {measured:.4} LUFS against a full-block {expected:.4} LUFS — \
             {:.4} LU out, past EBU Tech 3341's ±{TOLERANCE_LU} LU. Without the \
             warm-up gate this reads about 0.7 LU low, because the blocks at \
             100, 200 and 300 ms are three quarters, one half and one quarter \
             zeros and every one of them is gated in.",
            (measured - expected).abs()
        );
    }

    #[test]
    fn a_reset_meter_is_inside_tolerance_after_one_second() {
        // "Reset Integrated" is a panel action, so this is the path a mastering
        // engineer actually takes before reading the number. It must not be
        // special-cased against the fresh-construction path above: the window
        // is zeroed identically either way.
        let expected = full_block_loudness();
        let mut meter = IntegratedLufs::new(SR);
        // Run the meter for a while first, so `reset` has real state to clear
        // rather than clearing a meter that was already empty.
        for n in 0..(SR as usize * 2) {
            let s = tone_sample(n);
            meter.process_sample(s, s);
        }
        meter.reset();
        assert_eq!(
            meter.get_lufs(),
            -100.0,
            "reset must return the reading to the silence floor"
        );

        let measured = integrated_after_one_second(&mut meter);
        assert!(
            (measured - expected).abs() <= TOLERANCE_LU,
            "one second after a reset the integrated reading is {measured:.4} LUFS \
             against a full-block {expected:.4} LUFS — {:.4} LU out, past EBU Tech \
             3341's ±{TOLERANCE_LU} LU",
            (measured - expected).abs()
        );
    }

    #[test]
    fn no_gating_block_is_recorded_before_the_window_is_full() {
        // The mechanism, stated directly: before t = 400 ms there is no
        // complete block to record, so the meter still reads the silence floor.
        // At 400 ms exactly the first block lands, which also pins that the hop
        // grid stays anchored to sample zero through warm-up rather than
        // restarting after it.
        let mut meter = IntegratedLufs::new(SR);
        let window = (SR * 0.4) as usize;
        for n in 0..window - 1 {
            let s = tone_sample(n);
            meter.process_sample(s, s);
        }
        assert_eq!(
            meter.get_lufs(),
            -100.0,
            "a block was recorded before the 400 ms window was full"
        );

        let s = tone_sample(window - 1);
        meter.process_sample(s, s);
        assert!(
            meter.get_lufs() > -100.0,
            "the first complete 400 ms block must be recorded at t = 400 ms, not later"
        );
    }
}

#[cfg(test)]
mod bs1770_channel_summation_tests {
    //! BS.1770-4 §2 computes block loudness as `−0.691 + 10·log10(Σ G_i·z_i)`:
    //! the K-weighted channel energies are **summed** (`G_i = 1` for L and R),
    //! not averaged. The offset is calibrated against that summed form — it
    //! cancels the K filter's +0.691 dB gain at 1 kHz, so the standard's own
    //! calibration identity holds: a full-scale 1 kHz sine on both channels
    //! reads exactly 0 LUFS.
    //!
    //! An earlier `energy()` divided by the channel count as well as the window
    //! length, which reads every stereo signal 10·log10(2) ≈ 3.01 LU low — a
    //! −23 dBFS reference tone reported −26.0 LUFS, and a master aimed at a
    //! −14 LUFS platform target landed at −11. These tests pin the summed form
    //! through absolute calibration identities, not relative comparisons,
    //! because a uniform 3 LU miscalibration is invisible to any test that
    //! compares one meter reading against another.

    use crate::proof::metering::{MomentaryLufs, ShortTermLufs};

    const SR: f64 = 48_000.0;

    /// EBU Tech 3341's tolerance on a loudness reading.
    const TOLERANCE_LU: f32 = 0.1;

    /// Peak amplitude of a 1 kHz sine at `dbfs` dBFS — full-scale is peak 1.0,
    /// so a per-channel mean square of 0.5 at 0 dBFS. The calibration identity
    /// below is stated in this convention.
    fn peak_amplitude(dbfs: f64) -> f64 {
        10.0_f64.powf(dbfs / 20.0)
    }

    fn tone_sample(n: usize, amplitude: f64) -> f32 {
        (amplitude * (2.0 * core::f64::consts::PI * 1_000.0 * n as f64 / SR).sin()) as f32
    }

    /// Momentary loudness of a steady tone placed by `place` on both call
    /// sites, read after two seconds so the 400 ms window holds nothing but
    /// the tone.
    fn momentary_of(amplitude: f64, place: impl Fn(f32) -> (f32, f32)) -> f32 {
        let mut meter = MomentaryLufs::new(SR);
        for n in 0..(SR as usize * 2) {
            let (l, r) = place(tone_sample(n, amplitude));
            meter.process_sample(l, r);
        }
        meter.get_lufs()
    }

    #[test]
    fn a_full_scale_stereo_tone_reads_zero_lufs() {
        // The standard's calibration identity: −0.691 + 10·log10(2 · 0.5 ·
        // 10^0.0691) = 0.000. It only holds with the channels summed — the
        // averaged form reads −3.01 LUFS and every displayed number inherits
        // that bias.
        let expected = 0.0_f32;
        for (label, measured) in [
            ("momentary", momentary_of(peak_amplitude(0.0), |s| (s, s))),
            ("short-term", {
                let mut meter = ShortTermLufs::new(SR);
                for n in 0..(SR as usize * 4) {
                    let s = tone_sample(n, peak_amplitude(0.0));
                    meter.process_sample(s, s);
                }
                meter.get_lufs()
            }),
        ] {
            assert!(
                (measured - expected).abs() <= TOLERANCE_LU,
                "a full-scale 1 kHz stereo tone reads {measured:.4} LUFS on the {label} \
                 meter against the {expected:.1} LUFS BS.1770-4's −0.691 offset is \
                 calibrated to produce — if the channel energies are being averaged \
                 rather than summed this reads about −3.01"
            );
        }
    }

    #[test]
    fn a_minus_23_dbfs_stereo_tone_reads_minus_23_lufs() {
        // The EBU R128 reference level and the issue's headline number: a
        // −23 dBFS stereo tone read −26.0 LUFS under channel averaging.
        let measured = momentary_of(peak_amplitude(-23.0), |s| (s, s));
        assert!(
            (measured - (-23.0)).abs() <= TOLERANCE_LU,
            "a −23 dBFS 1 kHz stereo tone reads {measured:.4} LUFS; EBU R128's reference \
             level must read −23.0 ±0.1, and the channel-averaged form this guards \
             against reads −26.0"
        );
    }

    #[test]
    fn a_mono_signal_doubled_to_both_channels_is_three_decibels_louder() {
        // Doubling a mono signal onto both channels doubles the summed energy,
        // i.e. raises loudness by 10·log10(2) ≈ 3.01 LU — the quantity
        // BS.1770-4's per-channel weights exist to express. The averaged form
        // reports the two as equal, which is precisely the defect: it cannot
        // tell a mono file from the same material played on both channels of
        // a stereo bus.
        let mono = momentary_of(peak_amplitude(-20.0), |s| (s, 0.0));
        let doubled = momentary_of(peak_amplitude(-20.0), |s| (s, s));
        let expected_gap = 10.0 * 2.0_f64.log10();
        assert!(
            (f64::from(doubled - mono) - expected_gap).abs() <= f64::from(TOLERANCE_LU),
            "the same mono signal reads {mono:.4} LUFS on one channel and {doubled:.4} \
             LUFS on both — a gap of {:.4} LU against the 10·log10(2) = {expected_gap:.4} \
             LU BS.1770-4's summation requires. Equal readings mean the channel \
             energies are being averaged",
            f64::from(doubled - mono)
        );
    }
}

#[cfg(test)]
pub(super) mod loudness_block_store_tests {
    //! The store keeps block energies exactly, so the read path is the
    //! previous collect-and-average algorithm over a preallocated array. That
    //! makes equivalence checkable as **bit-identity**, not as a tolerance —
    //! which is the point: the histogram this replaced could only ever be
    //! argued for within some error bound, and review round 1 found ordinary
    //! programme material where that bound was 45.21 LU.

    use crate::proof::metering::loudness::{
        gated_integrated_lufs, gated_loudness_range, BlockStore, MAX_LOUDNESS_BLOCKS,
    };
    use crate::proof::metering::{IntegratedLufs, LoudnessRange};

    /// Block energy at a block loudness, written out rather than taken from the
    /// production helper so these oracles do not inherit the thing they check.
    pub(in crate::proof::metering::tests) fn energy(lufs: f64) -> f64 {
        10.0_f64.powf((lufs + 0.691) / 10.0)
    }

    pub(super) fn energies(lufs: &[f32]) -> Vec<f64> {
        lufs.iter().map(|&l| energy(f64::from(l))).collect()
    }

    /// BS.1770-4 §5.1's gated integrated loudness, written as the
    /// recommendation states it: gate on energies, average energies, take the
    /// logarithm once at the end.
    fn reference_integrated(blocks: &[f64]) -> f32 {
        if blocks.is_empty() {
            return -100.0;
        }
        let absolute_gate = energy(-70.0);
        let above_absolute: Vec<f64> = blocks
            .iter()
            .copied()
            .filter(|&e| e > absolute_gate)
            .collect();
        if above_absolute.is_empty() {
            return -100.0;
        }
        let mean_abs = above_absolute.iter().sum::<f64>() / above_absolute.len() as f64;
        let rel_threshold = mean_abs * 10.0_f64.powf(-10.0 / 10.0);
        let above_relative: Vec<f64> = above_absolute
            .iter()
            .copied()
            .filter(|&e| e > rel_threshold)
            .collect();
        if above_relative.is_empty() {
            return -100.0;
        }
        let mean = above_relative.iter().sum::<f64>() / above_relative.len() as f64;
        (-0.691 + 10.0 * mean.log10()) as f32
    }

    /// EBU Tech 3342's loudness range, same treatment: the relative gate is
    /// 20 LU below the loudness of the mean *energy*.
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

    fn actual_lra(blocks: &[f64]) -> f32 {
        let mut scratch = Vec::with_capacity(blocks.len());
        gated_loudness_range(blocks, &mut scratch)
    }

    /// Smoothly-spread material. This is the distribution the histogram handled
    /// fine, kept so a regression toward bucketing is still caught here too.
    fn synthetic_blocks(count: usize, seed: u32) -> Vec<f64> {
        let mut state = seed;
        (0..count)
            .map(|_| {
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let unit = f64::from((state >> 16) as u16) / 65_535.0;
                energy(-80.0 + unit * 76.0)
            })
            .collect()
    }

    /// A quiet section and a loud section — dialogue plus music, or programme
    /// plus a calibration tone. Two tight clusters rather than a spread, which
    /// is what ordinary material actually looks like and what broke the
    /// histogram: when a cluster sits near the relative gate, a bucketed store
    /// decides all of it as a unit while the reference splits it.
    fn bimodal_blocks(quiet_lufs: f64) -> Vec<f64> {
        let mut blocks = Vec::with_capacity(1_000);
        for i in 0..800 {
            blocks.push(energy(quiet_lufs + f64::from(i % 7) * 0.003));
        }
        for i in 0..200 {
            blocks.push(energy(20.0 + f64::from(i % 5) * 0.01));
        }
        blocks
    }

    #[test]
    fn integrated_loudness_is_bit_identical_on_smooth_material() {
        for seed in [1_u32, 7, 99, 4_242] {
            for count in [12_usize, 300, 36_000] {
                let blocks = synthetic_blocks(count, seed);
                assert_eq!(
                    gated_integrated_lufs(&blocks).to_bits(),
                    reference_integrated(&blocks).to_bits(),
                    "seed {seed}, {count} blocks"
                );
            }
        }
    }

    #[test]
    fn loudness_range_is_bit_identical_on_smooth_material() {
        for seed in [1_u32, 7, 99, 4_242] {
            for count in [12_usize, 300, 36_000] {
                let blocks = synthetic_blocks(count, seed);
                assert_eq!(
                    actual_lra(&blocks).to_bits(),
                    reference_lra(&blocks).to_bits(),
                    "seed {seed}, {count} blocks"
                );
            }
        }
    }

    /// Review round 1's adversarial case. The sweep walks the quiet cluster
    /// across the relative-gate threshold, so at some offset the gate lands
    /// inside it. The histogram diverged by up to 45.21 LU here (LRA 10.04 LU)
    /// against a committed tolerance of 0.02 LU.
    #[test]
    fn integrated_loudness_is_bit_identical_across_a_gate_straddling_cluster() {
        for step in 0..11 {
            let quiet = -34.0 + f64::from(step);
            let blocks = bimodal_blocks(quiet);
            assert_eq!(
                gated_integrated_lufs(&blocks).to_bits(),
                reference_integrated(&blocks).to_bits(),
                "quiet section at {quiet:.1} LUFS"
            );
        }
    }

    #[test]
    fn loudness_range_is_bit_identical_across_a_gate_straddling_cluster() {
        for step in 0..11 {
            let quiet = -34.0 + f64::from(step);
            let blocks = bimodal_blocks(quiet);
            assert_eq!(
                actual_lra(&blocks).to_bits(),
                reference_lra(&blocks).to_bits(),
                "quiet section at {quiet:.1} LUFS"
            );
        }
    }

    /// An exact store has no ceiling to saturate against.
    ///
    /// This deliberately only covers the under-capacity path; the same property
    /// past capacity, where a fixed-size structure *can* impose a ceiling, is
    /// `extreme_loudness_tests`. Keeping this one narrow is the point — an
    /// earlier version asserted "not clamped" only here, where clamping is
    /// impossible by construction, and stayed green while the quantile path
    /// capped loudness range near 80 LU.
    #[test]
    fn very_loud_blocks_are_not_clamped_under_capacity() {
        for level in [60.0_f64, 200.0, 760.0] {
            let blocks = vec![energy(level); 4];
            assert_eq!(
                gated_integrated_lufs(&blocks).to_bits(),
                reference_integrated(&blocks).to_bits(),
                "level {level}"
            );
            assert!(
                (f64::from(gated_integrated_lufs(&blocks)) - level).abs() < 1e-3,
                "level {level} read back as {}",
                gated_integrated_lufs(&blocks)
            );
        }
    }

    #[test]
    fn blocks_under_the_absolute_gate_are_excluded_but_still_counted() {
        // The reference stored every block and gated at read time; `blocks.len()`
        // therefore included sub-gate blocks, and LRA's `< 2` guard saw them.
        let blocks = energies(&[-90.0_f32, -70.0, f32::NAN, -20.0, -21.0]);
        assert_eq!(
            gated_integrated_lufs(&blocks).to_bits(),
            reference_integrated(&blocks).to_bits()
        );
        assert_eq!(
            actual_lra(&blocks).to_bits(),
            reference_lra(&blocks).to_bits()
        );
    }

    #[test]
    fn every_block_is_retained_up_to_capacity() {
        let mut store = BlockStore::new();
        let offered: Vec<f64> = (0..MAX_LOUDNESS_BLOCKS)
            .map(|i| energy(i as f64 * 0.001 - 30.0))
            .collect();
        for &b in &offered {
            store.push(b);
        }
        assert_eq!(
            store.as_slice(),
            offered.as_slice(),
            "under capacity the store is the sequence itself, in order — which is what \
             makes the bit-identity assertions above meaningful"
        );
    }

    #[test]
    fn capacity_is_never_exceeded_however_long_the_programme_runs() {
        let mut store = BlockStore::new();
        for i in 0..MAX_LOUDNESS_BLOCKS * 6 {
            store.push(energy(i as f64 * 0.001 - 30.0));
            assert!(
                store.as_slice().len() <= MAX_LOUDNESS_BLOCKS,
                "capacity exceeded at block {i}, so `push` would have reallocated"
            );
        }
        assert_eq!(store.as_slice().len(), MAX_LOUDNESS_BLOCKS);
    }

    #[test]
    fn the_retained_sample_tracks_the_true_proportions() {
        // Past capacity the store is a uniform sample, so the *proportion* of
        // each population it retains should match the programme's. Six hours at
        // a 1-in-5 duty cycle.
        let full: Vec<f64> = (0..MAX_LOUDNESS_BLOCKS * 6)
            .map(|i| energy(if i % 5 == 0 { -12.0 } else { -26.0 }))
            .collect();
        let mut store = BlockStore::new();
        for &b in &full {
            store.push(b);
        }
        let loud_gate = energy(-20.0);
        let loud = store.as_slice().iter().filter(|&&b| b > loud_gate).count();
        let fraction = loud as f64 / store.as_slice().len() as f64;
        assert!(
            (fraction - 0.2).abs() < 0.02,
            "retained {fraction:.4} loud against a true 0.2000 — the sample is not uniform"
        );
        assert!(
            (gated_integrated_lufs(store.as_slice()) - reference_integrated(&full)).abs() < 0.5,
            "sampled {:.3} LUFS vs exact {:.3} LUFS over six hours of audio",
            gated_integrated_lufs(store.as_slice()),
            reference_integrated(&full)
        );
    }

    #[test]
    fn sampling_past_capacity_does_not_allocate() {
        // Review round 2: the chain-level RT test renders 30 s, which is 300
        // blocks — it never reaches the 36,000-block capacity, so it asserted
        // allocation-freedom for a path it never executed. Force the store well
        // past capacity under the guard instead of waiting an hour of
        // wall-clock for it.
        use assert_no_alloc::assert_no_alloc;

        let mut store = BlockStore::new();
        let mut scratch: Vec<f64> = Vec::with_capacity(MAX_LOUDNESS_BLOCKS);
        // Fill to capacity outside the guard; that part is the ordinary path.
        for i in 0..MAX_LOUDNESS_BLOCKS {
            store.push(energy(i as f64 * 0.001 - 30.0));
        }

        assert_no_alloc(|| {
            // Three more hours: every one of these takes the replacement branch.
            for i in 0..MAX_LOUDNESS_BLOCKS / 8 {
                store.push(energy(i as f64 * 0.001 - 30.0));
            }
            let _ = gated_integrated_lufs(store.as_slice());
            let _ = gated_loudness_range(store.as_slice(), &mut scratch);
        });
        assert_eq!(store.as_slice().len(), MAX_LOUDNESS_BLOCKS);
    }

    #[test]
    fn a_steady_level_integrates_to_that_level() {
        let sr = 48_000.0;
        let mut meter = IntegratedLufs::new(sr);
        for n in 0..(sr as usize * 4) {
            let s = 0.5 * (2.0 * core::f64::consts::PI * 1_000.0 * n as f64 / sr).sin();
            meter.process_sample(s as f32, s as f32);
        }
        let integrated = meter.get_lufs();
        assert!(
            (-20.0..-6.0).contains(&integrated),
            "a steady -6 dBFS 1 kHz tone should integrate to a plausible LUFS, got {integrated}"
        );
        meter.reset();
        assert_eq!(meter.get_lufs(), -100.0);
    }

    #[test]
    fn alternating_levels_produce_a_loudness_range_near_their_separation() {
        let sr = 48_000.0;
        let mut meter = LoudnessRange::new(sr);
        for n in 0..(sr as usize * 32) {
            let loud = (n / (sr as usize * 8)).is_multiple_of(2);
            let amp = if loud { 0.5 } else { 0.05 };
            let s = amp * (2.0 * core::f64::consts::PI * 1_000.0 * n as f64 / sr).sin();
            meter.process_sample(s as f32, s as f32);
        }
        let lra = meter.get_lra();
        assert!(
            (10.0..30.0).contains(&lra),
            "alternating 20 dB apart should give an LRA near 20 LU, got {lra}"
        );
        meter.reset();
        assert_eq!(meter.get_lra(), 0.0);
    }
}
