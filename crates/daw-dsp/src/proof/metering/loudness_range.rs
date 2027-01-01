//! Loudness Range (EBU R128) and its exact-rank quantile estimator.

use super::loudness::{
    absolute_gate_energy, gated_loudness_range, loudness_from_energy, sanitized_sample_count,
    BlockStore, ShortTermLufs, LOUDNESS_RANGE_RELATIVE_GATE_LU, MAX_LOUDNESS_BLOCKS,
};

/// Loudness Range (LRA) — EBU R128.
/// Computed from short-term LUFS blocks using percentile method.
/// Lowest loudness the quantile histogram resolves. Blocks at or under the
/// absolute gate never reach a percentile, so nothing below this matters.
pub(super) const QUANTILE_MIN_LUFS: f32 = -70.0;
/// Bin width, and therefore the whole of the error in a returned percentile.
pub(super) const QUANTILE_BIN_LU: f32 = 0.01;
/// Bins span −70 to +810 LUFS.
///
/// The top is chosen so that **no finite block loudness can reach it**: block
/// loudness is a decibel figure, and the largest a finite f32 signal can produce
/// is around +770. Covering the whole reachable range uniformly is deliberate —
/// an earlier version stopped at +60 and handled everything above it specially,
/// which produced a silent ceiling twice (first by clamping into the last bin,
/// then by collapsing a distribution into an interpolation between two
/// extremes). One mapping with no seam cannot do that. 352 KB, allocated once.
pub(super) const QUANTILE_BINS: usize = 88_000;

/// Exact-rank quantile estimator for loudness range.
///
/// Loudness range is `p95 − p10` of the gated blocks — two order statistics.
/// Order statistics cannot be estimated from a uniform sample the way a mean
/// can: a percentile is a discrete rank, so a sampled population count that is
/// a fraction of a percent heavy moves that rank, and where a population
/// boundary sits near it the result jumps by the entire gap between
/// populations. Measured at **20.0 LU** on a programme whose quiet intro is a
/// tenth of its length — not a wobble, the whole gap.
///
/// So this counts every block instead of sampling. Ranks are therefore exact
/// however long the programme runs, and the bin width is the whole of the
/// remaining error, in two places: a returned percentile is the centre of its
/// bin, so its value is within [`QUANTILE_BIN_LU`]; and the relative gate is
/// compared against that same centre, so it admits or excludes a whole bin at
/// once and can displace a rank into the neighbouring bin. Two bins in total —
/// see guarantee 3 on [`BlockStore`] for the measurement.
///
/// The relative gate's threshold is **not** derived from these bins. It comes
/// from `gate_energy_sum`/`gate_count`, an exact f64 running total of block
/// *energies* accumulated in arrival order — the same summation the unbounded
/// implementation performs, in the domain EBU Tech 3342 defines the threshold
/// in. Taking the threshold from binned values is what broke an earlier
/// histogram: a quantised mean shifted the threshold onto a cluster and flipped
/// all of it at once. Here the bins only ever answer "what loudness sits at
/// rank k".
///
/// **Nothing finite saturates**, and that has to hold past capacity, not just
/// under it. A runaway filter or a feedback blowup drives block loudness far
/// above anything music reaches, and surfacing that is the metering path's job;
/// a meter that quietly reports a plausible number instead has failed at
/// precisely the moment it mattered. The bins therefore span the entire range a
/// finite f32 signal can produce, so no reachable loudness lands on the edge.
///
/// Non-finite block loudness is discarded rather than binned, so one infinity
/// cannot poison the gate mean for every later reading.
#[derive(Clone)]
struct LoudnessQuantiles {
    counts: Vec<u32>,
    /// Exact sum of the **energies** of blocks above the absolute gate, and
    /// their count, for the relative-gate threshold.
    gate_energy_sum: f64,
    gate_count: usize,
    /// Every block offered, including those under the absolute gate — the
    /// unbounded implementation's `< 2` guard counted those too.
    total: u64,
    lowest: usize,
    highest: usize,
}

impl LoudnessQuantiles {
    fn new() -> Self {
        Self {
            counts: vec![0; QUANTILE_BINS],
            gate_energy_sum: 0.0,
            gate_count: 0,
            total: 0,
            lowest: QUANTILE_BINS - 1,
            highest: 0,
        }
    }

    /// Record one block, given as an energy.
    ///
    /// The energy is what the relative gate accumulates; the loudness derived
    /// from it is only used to pick a bin, i.e. to establish rank.
    fn push(&mut self, energy: f64) {
        self.total += 1;
        // Rejects NaN as well as anything at or under the absolute gate.
        if energy <= absolute_gate_energy() || !energy.is_finite() {
            return;
        }
        let lufs = loudness_from_energy(energy);
        if lufs <= QUANTILE_MIN_LUFS || !lufs.is_finite() {
            return;
        }
        self.gate_energy_sum += energy;
        self.gate_count += 1;

        let offset = (lufs - QUANTILE_MIN_LUFS) / QUANTILE_BIN_LU;
        let index = (offset as usize).min(QUANTILE_BINS - 1);
        self.counts[index] += 1;
        self.lowest = self.lowest.min(index);
        self.highest = self.highest.max(index);
    }

    fn bin_loudness(index: usize) -> f32 {
        QUANTILE_MIN_LUFS + (index as f32 + 0.5) * QUANTILE_BIN_LU
    }

    fn occupied(&self) -> core::ops::Range<usize> {
        if self.gate_count == 0 || self.lowest > self.highest {
            return 0..0;
        }
        self.lowest..self.highest + 1
    }

    /// Loudness range in LU. Allocation-free.
    fn loudness_range(&self) -> f32 {
        if self.total < 2 || self.gate_count == 0 {
            return 0.0;
        }
        // 20 LU below the loudness of the mean *energy* of the absolute-gated
        // blocks, which is where EBU Tech 3342 puts it.
        let mean_energy = self.gate_energy_sum / self.gate_count as f64;
        let threshold = loudness_from_energy(mean_energy) - LOUDNESS_RANGE_RELATIVE_GATE_LU as f32;

        let mut gated = 0_u64;
        for index in self.occupied() {
            if Self::bin_loudness(index) > threshold {
                gated += u64::from(self.counts[index]);
            }
        }
        if gated < 2 {
            return 0.0;
        }

        // The same percentile ranks the sorted implementation indexes — see
        // [`p95_index`] for the 95th's convention, which this restates over a
        // `u64` count because the quantile path is the one that runs past the
        // block store's capacity.
        let p10 = (gated as f32 * 0.10) as u64;
        let p95 = (((gated - 1) as f64 * 0.95 + 0.5) as u64).min(gated - 1);
        match (self.at_rank(threshold, p10), self.at_rank(threshold, p95)) {
            (Some(low), Some(high)) => high - low,
            _ => 0.0,
        }
    }

    /// Loudness at zero-based `rank` among gated blocks ordered quietest-first.
    /// Bins ascend in loudness, so this is the sorted index without the sort.
    fn at_rank(&self, threshold: f32, rank: u64) -> Option<f32> {
        let mut seen = 0_u64;
        for index in self.occupied() {
            let count = self.counts[index];
            if count == 0 {
                continue;
            }
            let loudness = Self::bin_loudness(index);
            if loudness <= threshold {
                continue;
            }
            seen += u64::from(count);
            if seen > rank {
                return Some(loudness);
            }
        }
        None
    }

    fn clear(&mut self) {
        let occupied = self.occupied();
        self.counts[occupied].fill(0);
        self.gate_energy_sum = 0.0;
        self.gate_count = 0;
        self.total = 0;
        self.lowest = QUANTILE_BINS - 1;
        self.highest = 0;
    }
}

pub struct LoudnessRange {
    pub(super) st_lufs: ShortTermLufs,
    /// Short-term block energies. These were held in an unbounded `Vec` that
    /// `get_lra` also sorted, both on the audio thread.
    pub(super) blocks: BlockStore,
    /// Preallocated working buffer for the gated subset, so the percentile
    /// selection never allocates.
    scratch: Vec<f64>,
    /// Exact-rank estimator, used once the block store stops being exact.
    quantiles: LoudnessQuantiles,
    cached_lra: f32,
    hop_counter: usize,
    hop_size: usize,
    /// Samples still to be processed before the short-term window holds nothing
    /// but real audio. See [`Self::process_sample`].
    warmup_remaining: usize,
    /// The short-term window length, kept so `reset` can restate the warm-up
    /// without re-deriving it from a sample rate this struct no longer holds.
    window_size: usize,
}

impl LoudnessRange {
    pub fn new(sr: f64) -> Self {
        let hop_size = sanitized_sample_count(0.1, sr); // 100ms hop
        let st_lufs = ShortTermLufs::new(sr);
        let window_size = st_lufs.window_size;
        Self {
            st_lufs,
            blocks: BlockStore::new(),
            scratch: Vec::with_capacity(MAX_LOUDNESS_BLOCKS),
            quantiles: LoudnessQuantiles::new(),
            cached_lra: 0.0,
            hop_counter: 0,
            hop_size,
            warmup_remaining: window_size,
            window_size,
        }
    }

    /// Feed one sample, and push a gating block at each 100 ms hop boundary
    /// **once the 3-second short-term window is full**.
    ///
    /// EBU Tech 3342 §2 defines loudness range over short-term blocks of 3 s
    /// duration, the first of which ends at t = 3.0 s. The short-term ring
    /// buffer starts zeroed, so a block taken before the window is full covers
    /// a window that is part audio and part silence. `ShortTermLufs::energy()`
    /// divides by the full 3 s window size, so the first 29 blocks record an
    /// energy ramp from 1/30 to 29/30 of true energy. Every one of them clears
    /// the −70 LUFS absolute gate and is recorded, fabricating several LU of
    /// Loudness Range (LRA) on steady audio where true LRA is 0.0 LU.
    ///
    /// Gating block emission until `warmup_remaining == 0` ensures only complete
    /// 3-second blocks enter the block store and quantile estimator, matching
    /// [`super::loudness::IntegratedLufs::process_sample`].
    ///
    /// The counter runs from construction *and* from `reset`, deliberately
    /// without a special case for either: the ramp is identical whichever way
    /// the window came to be zeroed.
    ///
    /// The hop counter keeps running through warm-up, so the hop grid stays
    /// anchored to sample zero and the first block lands on the 3.0 s boundary
    /// rather than 3.0 s after it.
    pub fn process_sample(&mut self, l: f32, r: f32) {
        self.st_lufs.push_sample(l, r, self.warmup_remaining == 0);
        self.hop_counter += 1;
        self.warmup_remaining = self.warmup_remaining.saturating_sub(1);
        if self.hop_counter >= self.hop_size {
            self.hop_counter = 0;
            if self.warmup_remaining > 0 {
                return;
            }
            let block = self.st_lufs.energy();
            self.record_block(block);
        }
    }

    /// Record one 100 ms block and refresh the cached measure.
    ///
    /// While every block is retained, read them directly: that path is
    /// bit-identical to computing the measure over the whole sequence. Once
    /// blocks start being replaced the stored set is a sample, and a sample
    /// cannot carry order statistics — see [`LoudnessQuantiles`].
    fn record_block(&mut self, energy: f64) {
        self.store_block(energy);
        self.refresh_cached();
    }

    /// Everything a block does to the stored state, without refreshing the
    /// cached measure. Shared so the batched test entry point cannot drift from
    /// what production records.
    fn store_block(&mut self, energy: f64) {
        self.blocks.push(energy);
        self.quantiles.push(energy);
    }

    /// Recompute the cached measure from the stored state. Pure in that state,
    /// which is why a test may record many blocks and refresh once.
    fn refresh_cached(&mut self) {
        self.cached_lra = if self.blocks.is_exact() {
            gated_loudness_range(self.blocks.as_slice(), &mut self.scratch)
        } else {
            self.quantiles.loudness_range()
        };
    }

    /// Feed a block straight in, skipping the 100 ms of audio that would
    /// normally produce it. Test-only: reaching the capacity behaviour through
    /// `process_sample` would need hours of rendered samples, and this drives
    /// the same `record_block` production uses rather than a copy of it.
    #[cfg(test)]
    pub(super) fn record_block_for_test(&mut self, energy: f64) {
        self.record_block(energy);
    }

    /// Record a whole programme and refresh once. Equivalent to recording each
    /// block in turn — [`Self::refresh_cached`] depends only on the stored
    /// state, and `batched_recording_matches_block_by_block` pins that — but
    /// without repeating an O(n) refresh n times in a debug build.
    #[cfg(test)]
    pub(super) fn record_blocks_for_test(&mut self, blocks: &[f64]) {
        for &energy in blocks {
            self.store_block(energy);
        }
        self.refresh_cached();
    }

    /// LRA in LU (loudness units).
    pub fn get_lra(&self) -> f32 {
        self.cached_lra
    }

    pub fn reset(&mut self) {
        self.st_lufs.restart_window();
        self.blocks.clear();
        self.scratch.clear();
        self.quantiles.clear();
        self.cached_lra = 0.0;
        self.hop_counter = 0;
        self.warmup_remaining = self.window_size;
    }
}
