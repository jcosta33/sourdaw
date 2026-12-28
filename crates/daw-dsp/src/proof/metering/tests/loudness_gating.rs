//! Two-pass gating, energy-domain gating and capacity sampling.

#[cfg(test)]
mod absolute_gate_conjunct_tests {
    //! BS.1770-4 §5.1's gated set is `J_g = {j : l_j > Γ_r AND l_j > Γ_a}` —
    //! both thresholds, in the second pass as well as the first.
    //!
    //! On any ordinary programme the absolute conjunct in that second pass
    //! decides nothing. Γ_r sits 10 LU (20 LU for loudness range) below a mean
    //! that is tens of LU above −70 LUFS, so Γ_r is the binding threshold and
    //! `energy > absolute_gate` is redundant with it. Deleting the conjunct
    //! from either second pass therefore leaves the rest of this file's suite
    //! entirely green, which is why these cases exist: without a programme
    //! quiet enough to invert the two thresholds, the clause this diff reworks
    //! is unobserved.
    //!
    //! The inversion needs an absolute-gated mean below −60 LUFS for integrated
    //! loudness, and below −50 LUFS for loudness range. Each case below asserts
    //! that inversion holds before asserting anything about the result, so a
    //! future edit that moves a level cannot quietly turn these back into
    //! ordinary programmes that prove nothing.

    use crate::proof::metering::loudness::{gated_integrated_lufs, gated_loudness_range};
    use crate::proof::metering::tests::loudness::loudness_block_store_tests::energy;

    /// Γ_a as a block loudness.
    const ABSOLUTE_GATE_LUFS: f64 = -70.0;

    /// Loudness of the mean energy of the blocks above Γ_a — the level both
    /// relative gates are referred to.
    fn absolute_gated_mean_lufs(blocks: &[f64]) -> f64 {
        let gate = energy(ABSOLUTE_GATE_LUFS);
        let above: Vec<f64> = blocks.iter().copied().filter(|&e| e > gate).collect();
        assert!(
            !above.is_empty(),
            "the programme has no block above the absolute gate at all"
        );
        let mean = above.iter().sum::<f64>() / above.len() as f64;
        -0.691 + 10.0 * mean.log10()
    }

    /// Assert the configuration actually inverts the two thresholds, so the
    /// absolute conjunct is what excludes the quiet blocks rather than the
    /// relative one doing it anyway.
    fn assert_relative_gate_falls_below_the_absolute_gate(
        blocks: &[f64],
        relative_offset_lu: f64,
        quiet_lufs: f64,
    ) {
        let relative_gate = absolute_gated_mean_lufs(blocks) - relative_offset_lu;
        assert!(
            relative_gate < ABSOLUTE_GATE_LUFS,
            "Γ_r is {relative_gate:.4} LUFS, at or above Γ_a — the relative gate is \
             still the binding one, so this case cannot observe the absolute conjunct"
        );
        assert!(
            quiet_lufs > relative_gate,
            "the quiet blocks at {quiet_lufs} LUFS sit below Γ_r ({relative_gate:.4} \
             LUFS), so the relative gate excludes them and the absolute conjunct is \
             still unobserved"
        );
        assert!(
            quiet_lufs < ABSOLUTE_GATE_LUFS,
            "the quiet blocks at {quiet_lufs} LUFS clear Γ_a, so nothing excludes them"
        );
    }

    /// The second pass with the `energy > absolute_gate` conjunct dropped —
    /// the mutation these tests exist to catch, so the gap they assert is
    /// measured here rather than described in a comment.
    fn integrated_without_the_absolute_conjunct(blocks: &[f64]) -> f32 {
        let absolute_gate = energy(ABSOLUTE_GATE_LUFS);
        let above: Vec<f64> = blocks
            .iter()
            .copied()
            .filter(|&e| e > absolute_gate)
            .collect();
        let relative_gate =
            (above.iter().sum::<f64>() / above.len() as f64) * 10.0_f64.powf(-10.0 / 10.0);
        let gated: Vec<f64> = blocks
            .iter()
            .copied()
            .filter(|&e| e > relative_gate)
            .collect();
        let mean = gated.iter().sum::<f64>() / gated.len() as f64;
        (-0.691 + 10.0 * mean.log10()) as f32
    }

    #[test]
    fn integrated_loudness_excludes_quiet_blocks_the_relative_gate_admits() {
        // Ten blocks at −65 LUFS clear Γ_a; ninety at −72 LUFS do not. The
        // first pass therefore averages only the −65 blocks, putting
        // Γ_r = −75 LUFS, five LU *below* Γ_a. Every −72 block then sits above
        // Γ_r and below Γ_a, so `energy > absolute_gate` in the second pass is
        // the only thing keeping them out.
        const LOUD_LUFS: f64 = -65.0;
        const QUIET_LUFS: f64 = -72.0;
        let mut blocks = vec![energy(LOUD_LUFS); 10];
        blocks.resize(100, energy(QUIET_LUFS));
        assert_relative_gate_falls_below_the_absolute_gate(&blocks, 10.0, QUIET_LUFS);

        let measured = gated_integrated_lufs(&blocks);
        assert!(
            (f64::from(measured) - LOUD_LUFS).abs() < 1e-3,
            "the gated set must be the ten −65 LUFS blocks alone, integrating to \
             {LOUD_LUFS} LUFS; got {measured:.4}"
        );

        // Admitting the −72 LUFS blocks drags the averaged energy down, so the
        // mutation reads *low* — the direction that matters, because a
        // mastering engineer trusting a too-quiet integrated figure pushes the
        // master harder and overshoots the delivery target.
        let mutated = integrated_without_the_absolute_conjunct(&blocks);
        assert!(
            measured - mutated > 5.0,
            "dropping the absolute conjunct from the second pass must change the \
             answer here — it reads {mutated:.4} LUFS against {measured:.4} LUFS. If \
             this gap ever closes, the case has stopped observing the clause."
        );
    }

    /// The loudness-range twin of the helper above: the second pass with the
    /// absolute conjunct dropped.
    fn loudness_range_without_the_absolute_conjunct(blocks: &[f64]) -> f32 {
        let absolute_gate = energy(ABSOLUTE_GATE_LUFS);
        let above: Vec<f64> = blocks
            .iter()
            .copied()
            .filter(|&e| e > absolute_gate)
            .collect();
        let relative_gate =
            (above.iter().sum::<f64>() / above.len() as f64) * 10.0_f64.powf(-20.0 / 10.0);
        let mut gated: Vec<f64> = blocks
            .iter()
            .copied()
            .filter(|&e| e > relative_gate)
            .collect();
        gated.sort_by(|a, b| a.partial_cmp(b).unwrap_or(core::cmp::Ordering::Equal));
        let n = gated.len();
        let p10 = (n as f32 * 0.10) as usize;
        let p95 = (((n - 1) as f64 * 0.95 + 0.5) as usize).min(n - 1);
        (10.0 * (gated[p95] / gated[p10]).log10()) as f32
    }

    #[test]
    fn loudness_range_excludes_quiet_blocks_the_relative_gate_admits() {
        // EBU Tech 3342's relative gate is 20 LU down, so the inversion needs a
        // quieter programme: a hundred blocks at −60 LUFS and a hundred at −52
        // put the absolute-gated mean near −54.4 LUFS and Γ_r near −74.4 LUFS.
        // A hundred blocks at −72 LUFS then sit above Γ_r and below Γ_a. Admit
        // them and they become the whole bottom of the distribution, so the
        // 10th percentile moves onto them and the reported range roughly
        // trebles.
        const QUIET_LUFS: f64 = -72.0;
        let mut blocks = vec![energy(QUIET_LUFS); 100];
        blocks.extend(core::iter::repeat_n(energy(-60.0), 100));
        blocks.extend(core::iter::repeat_n(energy(-52.0), 100));
        assert_relative_gate_falls_below_the_absolute_gate(&blocks, 20.0, QUIET_LUFS);

        let mut scratch = Vec::with_capacity(blocks.len());
        let measured = gated_loudness_range(&blocks, &mut scratch);
        assert!(
            (measured - 8.0).abs() < 1e-3,
            "the gated set must be the −60 and −52 LUFS blocks alone, a range of \
             8 LU; got {measured:.4} LU"
        );

        let mutated = loudness_range_without_the_absolute_conjunct(&blocks);
        assert!(
            mutated - measured > 5.0,
            "dropping the absolute conjunct from the loudness-range second pass must \
             change the answer here — it reads {mutated:.4} LU against {measured:.4} \
             LU. If this gap ever closes, the case has stopped observing the clause."
        );
    }
}

#[cfg(test)]
mod energy_domain_gating_tests {
    //! BS.1770-4 gates and integrates the mean of block **energies**. What this
    //! replaced summed the blocks' decibel values and divided by the count.
    //!
    //! The two agree exactly on a steady programme and nowhere else. The
    //! arithmetic mean of decibels is at or below the decibel of the mean by
    //! Jensen's inequality, always in the same direction, with a gap that grows
    //! with the programme's dynamic range — so a dynamic master read quieter
    //! than it is, which is the direction that makes an engineer push it harder
    //! and overshoot the delivery target.
    //!
    //! Two mechanisms, measured separately below, because they compound and a
    //! single number would hide one of them:
    //!
    //! 1. **The average itself is biased**, even when both domains gate the same
    //!    blocks in.
    //! 2. **The relative gate moves**, because it is derived from that same
    //!    average. A threshold that sits too low admits quiet blocks the
    //!    recommendation excludes, and those blocks then drag the answer down
    //!    again.

    use crate::proof::metering::loudness::{gated_integrated_lufs, gated_loudness_range};
    use crate::proof::metering::tests::loudness::loudness_block_store_tests::energy;

    /// The gated integrated loudness as it was computed before this repair:
    /// both gates and the final average taken on decibel values.
    fn decibel_average_integrated(lufs: &[f32]) -> f32 {
        let above_absolute: Vec<f64> = lufs
            .iter()
            .map(|&b| f64::from(b))
            .filter(|&b| b > -70.0)
            .collect();
        if above_absolute.is_empty() {
            return -100.0;
        }
        let mean = above_absolute.iter().sum::<f64>() / above_absolute.len() as f64;
        let above_relative: Vec<f64> = above_absolute
            .iter()
            .copied()
            .filter(|&b| b > mean - 10.0)
            .collect();
        (above_relative.iter().sum::<f64>() / above_relative.len() as f64) as f32
    }

    /// Loudness range as it was computed before this repair: relative gate 20 LU
    /// below the arithmetic mean of the blocks' decibel values.
    fn decibel_average_lra(lufs: &[f32]) -> f32 {
        let above_abs: Vec<f32> = lufs.iter().copied().filter(|&b| b > -70.0).collect();
        if above_abs.is_empty() {
            return 0.0;
        }
        let mean = above_abs.iter().sum::<f32>() / above_abs.len() as f32;
        let mut above_rel: Vec<f32> = above_abs
            .iter()
            .copied()
            .filter(|&b| b > mean - 20.0)
            .collect();
        if above_rel.len() < 2 {
            return 0.0;
        }
        above_rel.sort_by(|a, b| a.partial_cmp(b).unwrap_or(core::cmp::Ordering::Equal));
        let n = above_rel.len();
        let p10 = (n as f32 * 0.10) as usize;
        // Same percentile ranks as the energy-domain path, so the measured gap
        // below is the averaging domain and nothing else.
        let p95 = (((n - 1) as f64 * 0.95 + 0.5) as usize).min(n - 1);
        above_rel[p95] - above_rel[p10]
    }

    /// A programme alternating between two levels `separation` LU apart — the
    /// simplest thing with a dynamic range.
    fn alternating(loud_lufs: f32, separation: f32) -> Vec<f32> {
        (0..1_000)
            .map(|i| {
                if i % 2 == 0 {
                    loud_lufs
                } else {
                    loud_lufs - separation
                }
            })
            .collect()
    }

    fn as_energies(lufs: &[f32]) -> Vec<f64> {
        lufs.iter().map(|&l| energy(f64::from(l))).collect()
    }

    #[test]
    fn a_steady_programme_reads_the_same_in_either_domain() {
        // Jensen's inequality is an equality when every block is identical, so
        // the two implementations must agree exactly here. Without this, the
        // measurements below could be explained by an unrelated offset rather
        // than by the averaging domain.
        let steady = vec![-14.0_f32; 1_000];
        let energy_domain = gated_integrated_lufs(&as_energies(&steady));
        let decibel_domain = decibel_average_integrated(&steady);
        assert!(
            (energy_domain - decibel_domain).abs() < 1e-3,
            "a steady −14 LUFS programme reads {energy_domain:.4} in the energy domain \
             and {decibel_domain:.4} in the decibel domain; they must agree exactly on \
             material with no dynamic range"
        );
    }

    #[test]
    fn averaging_decibels_biases_a_dynamic_programme_low() {
        // 12 LU apart: both domains admit all 1,000 blocks, so this isolates
        // mechanism 1 — the bias in the average itself, with gate membership
        // held fixed.
        let programme = alternating(-10.0, 12.0);
        let energy_domain = gated_integrated_lufs(&as_energies(&programme));
        let decibel_domain = decibel_average_integrated(&programme);

        // Measured: −12.7446 LUFS against −16.0000 LUFS.
        assert!(
            (energy_domain - (-12.7446)).abs() < 0.01,
            "energy-domain integrated loudness moved to {energy_domain:.4} LUFS"
        );
        assert!(
            (decibel_domain - (-16.0)).abs() < 0.01,
            "decibel-average integrated loudness moved to {decibel_domain:.4} LUFS"
        );
        assert!(
            energy_domain - decibel_domain > 3.0,
            "the decibel average reads {decibel_domain:.4} LUFS against the \
             recommendation's {energy_domain:.4} LUFS — only {:.4} LU apart, so this \
             case is no longer discriminating",
            energy_domain - decibel_domain
        );
    }

    #[test]
    fn the_biased_average_also_drags_the_relative_gate_down() {
        // 14 LU apart: the energy-domain threshold now sits above the quiet
        // population and excludes it, while the decibel threshold — pulled down
        // by its own biased mean — still admits it. Mechanism 2, on top of
        // mechanism 1.
        let programme = alternating(-10.0, 14.0);
        let energy_domain = gated_integrated_lufs(&as_energies(&programme));
        let decibel_domain = decibel_average_integrated(&programme);

        // Measured: −10.0000 LUFS against −17.0000 LUFS.
        assert!(
            (energy_domain - (-10.0)).abs() < 0.01,
            "energy-domain integrated loudness moved to {energy_domain:.4} LUFS"
        );
        assert!(
            (decibel_domain - (-17.0)).abs() < 0.01,
            "decibel-average integrated loudness moved to {decibel_domain:.4} LUFS"
        );
        assert!(
            energy_domain - decibel_domain > 6.0,
            "the two gates now select different blocks, so the gap should be several \
             LU; measured {:.4}",
            energy_domain - decibel_domain
        );
    }

    #[test]
    fn the_bias_grows_with_the_programmes_dynamic_range() {
        // The error is not a constant offset that a calibration could absorb —
        // it is a function of the material, which is why it has to be fixed in
        // the arithmetic rather than trimmed out afterwards.
        let mut previous = 0.0_f32;
        for separation in [2.0_f32, 4.0, 6.0, 8.0, 10.0, 12.0] {
            let programme = alternating(-10.0, separation);
            let gap = gated_integrated_lufs(&as_energies(&programme))
                - decibel_average_integrated(&programme);
            assert!(
                gap > previous,
                "the decibel-average error was {previous:.4} LU at the previous \
                 separation and {gap:.4} LU at {separation} LU — it must grow with \
                 dynamic range"
            );
            previous = gap;
        }
        // Measured at 12 LU separation: 3.2554 LU.
        assert!(
            previous > 3.0,
            "the error only reached {previous:.4} LU across the sweep"
        );
    }

    /// A quiet tail under a body with its own internal spread — a fade-out, or
    /// room tone left on the end of a master.
    fn quiet_tail(tail_lufs: f32) -> Vec<f32> {
        let mut blocks = vec![tail_lufs; 200];
        for i in 0..800 {
            blocks.push(-12.0 + (i as f32 / 799.0) * 4.0);
        }
        blocks
    }

    #[test]
    fn the_loudness_range_relative_gate_is_taken_on_energies() {
        // EBU Tech 3342 puts the loudness-range gate 20 LU below the loudness of
        // the mean *energy*. The percentiles either side of it were never
        // wrong — energy is a strictly increasing function of loudness, so the
        // ranking is the same — but the gate deciding which blocks are ranked
        // was computed by averaging decibels, and sat too low.
        //
        // At a −34 LUFS tail the two thresholds fall either side of it: the
        // recommendation excludes the tail, the decibel average admits it, and
        // admitting it moves the 10th percentile onto the tail so the whole
        // reported range changes character.
        let programme = quiet_tail(-34.0);
        let mut scratch = Vec::with_capacity(programme.len());
        let energy_domain = gated_loudness_range(&as_energies(&programme), &mut scratch);
        let decibel_domain = decibel_average_lra(&programme);

        // Measured: 3.4043 LU against 25.7547 LU.
        assert!(
            (energy_domain - 3.4043).abs() < 0.01,
            "energy-domain loudness range moved to {energy_domain:.4} LU"
        );
        assert!(
            (decibel_domain - 25.7547).abs() < 0.01,
            "decibel-average loudness range moved to {decibel_domain:.4} LU"
        );
        assert!(
            decibel_domain - energy_domain > 20.0,
            "the decibel-average gate reports a range of {decibel_domain:.4} LU against \
             the recommendation's {energy_domain:.4} LU"
        );
    }

    #[test]
    fn the_absolute_gate_is_the_energy_at_minus_seventy_lufs() {
        // Both gated computations compare energies against this instead of
        // comparing decibels against −70, so the two have to name the same
        // point or every gate in the file is off by however far they differ.
        let gate = crate::proof::metering::loudness::absolute_gate_energy();
        assert!(
            (crate::proof::metering::loudness::loudness_from_energy(gate) - (-70.0)).abs() < 1e-4,
            "the absolute gate energy {gate:e} corresponds to {} LUFS, not −70",
            crate::proof::metering::loudness::loudness_from_energy(gate)
        );
        assert!(
            (energy(-70.0) - gate).abs() < gate * 1e-12,
            "the test helper and the production gate disagree about the energy at \
             −70 LUFS"
        );
    }

    #[test]
    fn loudness_and_energy_round_trip() {
        for lufs in [-70.0_f64, -40.0, -23.0, -14.0, -0.691, 0.0, 24.0, 200.0] {
            let round_tripped = crate::proof::metering::loudness::loudness_from_energy(
                crate::proof::metering::loudness::energy_from_loudness(lufs),
            );
            assert!(
                (f64::from(round_tripped) - lufs).abs() < 1e-3,
                "{lufs} LUFS round-tripped to {round_tripped}"
            );
        }
    }
}

#[cfg(test)]
mod reduction_aliasing_tests {
    //! Review round 2. Bounded memory means something is discarded past
    //! capacity, and *which* blocks are discarded decides which population
    //! survives the relative gate. A fixed-phase "keep every Nth" locks onto one
    //! parity of periodic material and deletes the rest — measured at 40 LU of
    //! bias on a period-2 sequence, in the wrong direction. Reservoir sampling
    //! selects independently of position, so no phase relationship can bias it.

    use crate::proof::metering::loudness::{
        gated_integrated_lufs, BlockStore, MAX_LOUDNESS_BLOCKS,
    };
    use crate::proof::metering::tests::loudness::loudness_block_store_tests::energy;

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

    fn loudness(energy: f64) -> f64 {
        -0.691 + 10.0 * energy.log10()
    }

    /// How far, in LU, the nearest block population sits from the relative
    /// gate. When this approaches zero the measure is on a knife edge: an
    /// arbitrarily small change to the input moves a whole population across
    /// the gate and the answer jumps. That is a property of R128's gate, not of
    /// any implementation of it.
    fn gate_margin(blocks: &[f64]) -> f64 {
        let absolute_gate = energy(-70.0);
        let above: Vec<f64> = blocks
            .iter()
            .copied()
            .filter(|&e| e > absolute_gate)
            .collect();
        if above.is_empty() {
            return f64::INFINITY;
        }
        let threshold = loudness(above.iter().sum::<f64>() / above.len() as f64) - 10.0;
        above
            .iter()
            .map(|&e| (loudness(e) - threshold).abs())
            .fold(f64::INFINITY, f64::min)
    }

    /// Stationary periodic loudness: one loud block every `period`, offset by
    /// `phase`. Sidechain pumping, rhythmic gating, tremolo and a looped test
    /// tone all produce this at a small multiple of the 100 ms block rate.
    ///
    /// Phase is swept as well as period because *which* phase survives is the
    /// whole question. A period-2 sequence with the loud block at index 0
    /// happens to phase-lock a keep-every-other reduction onto the loud parity
    /// and looks fine; the same sequence offset by one loses the loud phase
    /// entirely. Testing one phase would reproduce the blind spot under test.
    fn periodic(period: usize, phase: usize, blocks: usize) -> Vec<f64> {
        periodic_at(period, phase, blocks, 0.0, -40.0)
    }

    fn periodic_at(
        period: usize,
        phase: usize,
        blocks: usize,
        loud_lufs: f64,
        quiet_lufs: f64,
    ) -> Vec<f64> {
        (0..blocks)
            .map(|i| {
                energy(if i % period == phase {
                    loud_lufs
                } else {
                    quiet_lufs
                })
            })
            .collect()
    }

    /// Six hours, so the store replaces its contents many times over.
    const LONG_PROGRAMME: usize = 216_000;

    #[test]
    fn periodic_material_survives_the_capacity_reduction() {
        let mut worst = 0.0f32;
        let mut worst_case = (0, 0);
        let mut compared = 0;
        let mut degenerate = 0;

        for period in [2_usize, 3, 4, 5, 8, 16] {
            for phase in 0..period {
                let full = periodic(period, phase, LONG_PROGRAMME);
                // Skip configurations sitting on the gate's own discontinuity;
                // `the_gate_is_discontinuous_where_a_population_sits_on_it`
                // proves those are unstable for the reference too, so agreement
                // there would be luck rather than correctness.
                if gate_margin(&full) < 0.5 {
                    degenerate += 1;
                    continue;
                }
                compared += 1;

                let mut store = BlockStore::new();
                for &b in &full {
                    store.push(b);
                }
                let delta =
                    (gated_integrated_lufs(store.as_slice()) - reference_integrated(&full)).abs();
                if delta > worst {
                    worst = delta;
                    worst_case = (period, phase);
                }
            }
        }

        assert!(
            compared >= 20,
            "only {compared} configurations were comparable ({degenerate} degenerate) — \
             the sweep is not exercising enough of the space"
        );
        assert!(
            worst < 1.0,
            "periodic loudness at period {} phase {} diverges by {worst:.4} LU after the \
             store reduces — a position-based reduction locks onto one phase and deletes \
             the others, which is bias, not lost resolution ({compared} configurations \
             compared, {degenerate} skipped as degenerate)",
            worst_case.0,
            worst_case.1
        );
    }

    #[test]
    fn a_two_block_cycle_keeps_both_phases() {
        // The sharpest case: alternating quiet and loud, quiet first, so a
        // keep-every-other reduction locks onto the quiet parity. The
        // gate-relative population is the loud half, so losing it inverts the
        // reading — measured at -40.0000 against an exact 0.0000.
        let full = periodic(2, 1, LONG_PROGRAMME);
        let mut store = BlockStore::new();
        for &b in &full {
            store.push(b);
        }
        let reduced = gated_integrated_lufs(store.as_slice());
        let exact = reference_integrated(&full);

        let loud_gate = energy(-20.0);
        let loud_retained = store.as_slice().iter().filter(|&&b| b > loud_gate).count();
        assert!(
            loud_retained > 0,
            "every loud block was discarded: stored {} blocks, all quiet; \
             reduced reads {reduced:.4} LUFS against an exact {exact:.4} LUFS",
            store.as_slice().len()
        );
        // Half the blocks are loud, so a uniform sample should retain about half.
        let fraction = loud_retained as f64 / store.as_slice().len() as f64;
        assert!(
            (fraction - 0.5).abs() < 0.02,
            "retained {fraction:.4} loud blocks against a true 0.5000"
        );
        assert!(
            (reduced - exact).abs() < 1.0,
            "alternating programme reads {reduced:.4} LUFS against an exact {exact:.4} LUFS"
        );
    }

    /// The quiet level that places the quiet population exactly on the relative
    /// gate, for a `period`-block cycle carrying one loud block.
    ///
    /// Solved by fixed point rather than written down, because the gate is
    /// derived from the data: moving the quiet population moves the mean energy,
    /// which moves the gate. Substituting the current guess back in converges in
    /// a handful of steps because the quiet blocks contribute only a small
    /// fraction of the mean energy.
    fn quiet_level_on_the_gate(period: usize, loud_lufs: f64) -> f64 {
        let mut quiet = loud_lufs - 20.0;
        for _ in 0..64 {
            let mean = (energy(loud_lufs) + (period - 1) as f64 * energy(quiet)) / period as f64;
            quiet = loudness(mean) - 10.0;
        }
        quiet
    }

    #[test]
    fn the_gate_is_discontinuous_where_a_population_sits_on_it() {
        // Justifies the skip above, rather than asserting it. Perturbing the
        // *input* by 0.01 LU — nothing to do with how blocks are stored — moves
        // the reference itself by tens of LU, because a whole population
        // crosses the gate.
        let quiet = quiet_level_on_the_gate(4, 0.0);
        let at_the_edge = periodic_at(4, 1, 4_000, 0.0, quiet);
        assert!(
            gate_margin(&at_the_edge) < 0.01,
            "expected this configuration to sit on the gate, margin was {:.4} LU",
            gate_margin(&at_the_edge)
        );

        // Downward, which is the direction that crosses: the gate is a stable
        // fixed point, so nudging the quiet population up carries the threshold
        // most of the way with it, while nudging it down drops it clear.
        let nudged = periodic_at(4, 1, 4_000, 0.0, quiet - 0.01);

        let before = reference_integrated(&at_the_edge);
        let after = reference_integrated(&nudged);
        assert!(
            (after - before).abs() > 1.0,
            "the reference moved only {:.4} LU for a 0.01 LU input change ({before:.4} -> \
             {after:.4}); if the gate is not discontinuous here, the skip above is not \
             justified and should be removed",
            (after - before).abs()
        );
    }

    #[test]
    fn a_long_programme_is_sampled_not_truncated() {
        // The store must keep representing the *whole* programme, not its first
        // hour. A quiet first half followed by a loud second half would read as
        // quiet-only if the store stopped accepting blocks at capacity.
        let mut full = vec![energy(-40.0); MAX_LOUDNESS_BLOCKS * 3];
        for block in full.iter_mut().skip(MAX_LOUDNESS_BLOCKS * 3 / 2) {
            *block = energy(0.0);
        }
        let mut store = BlockStore::new();
        for &b in &full {
            store.push(b);
        }
        let loud_gate = energy(-20.0);
        let loud = store.as_slice().iter().filter(|&&b| b > loud_gate).count();
        let fraction = loud as f64 / store.as_slice().len() as f64;
        assert!(
            (fraction - 0.5).abs() < 0.02,
            "retained {fraction:.4} of the second half against a true 0.5000 — the store \
             is favouring one part of the programme"
        );
    }
}
