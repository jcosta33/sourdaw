//! Momentary, short-term and integrated LUFS measurement, gating helpers,
//! and the retained block store.

use super::k_weighting::KWeightingFilter;

/// The dB reading every meter in the crate reports for silence: the floor the
/// loudness, true-peak, and per-channel peak/RMS paths all return when there is
/// no signal to measure, so a silent path reads identically at every tap.
/// Below the [`crate::primitives::LINEAR_TO_DB_FLOOR`] amplitude, this is the answer.
pub const SILENCE_DB: f32 = -100.0;

/// The offset in BS.1770-4's block-loudness formula,
/// `L = −0.691 + 10·log10(z)`, where `z` is the K-weighted block energy.
///
/// It calibrates out the K-weighting filter's gain at 1 kHz, which is why every
/// conversion between loudness and energy in this file carries it.
const LOUDNESS_OFFSET_DB: f64 = -0.691;

/// Block loudness in LUFS from block energy (K-weighted mean square).
///
/// Energies at or below zero have no loudness; they report the same
/// [`SILENCE_DB`] floor the meters have always shown for silence.
#[inline]
pub(super) fn loudness_from_energy(energy: f64) -> f32 {
    if energy.is_nan() || energy <= 1e-20 {
        return SILENCE_DB;
    }
    (LOUDNESS_OFFSET_DB + 10.0 * energy.log10()) as f32
}

/// Block energy from block loudness — the inverse of [`loudness_from_energy`].
///
/// Not on the audio path: it exists so the absolute gate can be stated once, in
/// the decibel units the recommendation states it in, and compared in the energy
/// domain where the gating actually happens.
#[inline]
pub(super) fn energy_from_loudness(lufs: f64) -> f64 {
    10.0_f64.powf((lufs - LOUDNESS_OFFSET_DB) / 10.0)
}

/// BS.1770-4's absolute gate, Γ_a, in LUFS.
const ABSOLUTE_GATE_LUFS: f64 = -70.0;

/// Relative gate offset below the absolute-gated level, in LU — Γ_r = Γ_a-gated
/// loudness − 10 LU (BS.1770-4 §5.1).
const INTEGRATED_RELATIVE_GATE_LU: f64 = 10.0;

/// EBU Tech 3342's relative gate offset for loudness range, in LU.
pub(super) const LOUDNESS_RANGE_RELATIVE_GATE_LU: f64 = 20.0;

/// The absolute gate expressed as an energy, so a block can be gated without a
/// logarithm per block per pass.
///
/// Gating in the energy domain is not an optimisation, it is the definition:
/// `L_i > Γ` and `z_i > energy(Γ)` are the same predicate because
/// [`loudness_from_energy`] is strictly increasing, and doing it this way keeps
/// the whole gated computation in the domain BS.1770-4 averages in.
#[inline]
pub(super) fn absolute_gate_energy() -> f64 {
    energy_from_loudness(ABSOLUTE_GATE_LUFS)
}

/// The energy ratio corresponding to a relative gate `lu` below a mean.
///
/// `L_i > L_mean − lu` ⟺ `z_i > z_mean · 10^(−lu/10)`; the −0.691 offset appears
/// on both sides and cancels, so the relative gate is a pure ratio on energies.
#[inline]
fn relative_gate_factor(lu: f64) -> f64 {
    10.0_f64.powf(-lu / 10.0)
}

/// Zero-based rank of the 95th percentile among `n` sorted values.
///
/// EBU Tech 3342 fixes the two percentiles loudness range is built from but not
/// the rule that turns a percentage into a rank, so implementations legitimately
/// differ. This is the rule `libebur128` uses — `(size_t)((n - 1) * 0.95 + 0.5)`
/// — and it is the convention adopted here because that implementation is what
/// the EBU's own conformance material and the rest of the industry measure
/// against, so agreeing with it is what makes a Sourdaw LRA figure comparable
/// to one taken anywhere else.
///
/// The rule this replaced was `floor(n · 0.95)`, a rank taken over the *count*
/// rather than over the zero-based positions. The two differ by at most one
/// rank, which is under 0.01 LU on programme-length material, but on a short
/// programme the difference is not cosmetic: at `n = 20` the old rule returns
/// index 19 — the single loudest gated block — so the reported range became the
/// distance from the 10th percentile to the maximum, and one transient set it.
/// This rule returns 18 there.
///
/// The `.min` is a clamp against nothing this crate can currently reach: the
/// expression is already at or below `n - 1` for every `n ≥ 2`. It stays
/// because `n` is a runtime block count and an out-of-range rank is a panic.
#[inline]
pub(super) fn p95_index(n: usize) -> usize {
    ((((n - 1) as f64) * 0.95 + 0.5) as usize).min(n - 1)
}

/// Upper bound on a derived window/hop sample count, safely above anything a
/// real audio rate produces (3 s at 768 kHz — an extreme professional rate —
/// is 2,304,000 samples) but far below what a corrupt or absurd host-reported
/// rate could otherwise request.
const MAX_DERIVED_SAMPLES: usize = 10_000_000;

/// `seconds * sample_rate` as a sample count, clamped to `[1,
/// MAX_DERIVED_SAMPLES]`.
///
/// The rate arrives from the host. Rust's float-to-int `as` cast saturates
/// rather than panicking, so a sample rate of zero, negative, or NaN all cast
/// to `0`, which then sizes a ring buffer to nothing — the first
/// `process_sample` indexes an empty `Vec` and computes `% 0`, a panic. A
/// sample rate of `+inf` casts the other way, to `usize::MAX`, which turns a
/// buffer allocation into an OOM abort. Both ends are host input, not an
/// invariant this crate controls, so both are clamped here rather than
/// asserted away.
#[inline]
pub(super) fn sanitized_sample_count(seconds: f64, sample_rate: f64) -> usize {
    let raw = seconds * sample_rate;
    if !raw.is_finite() || raw <= 0.0 {
        return 1;
    }
    (raw as usize).clamp(1, MAX_DERIVED_SAMPLES)
}

/// Momentary LUFS (400ms sliding window).
pub struct MomentaryLufs {
    k_l: KWeightingFilter,
    k_r: KWeightingFilter,
    buffer_l: Vec<f64>,
    buffer_r: Vec<f64>,
    write_pos: usize,
    window_size: usize,
    sum_sq_l: f64,
    sum_sq_r: f64,
}

impl MomentaryLufs {
    pub fn new(sr: f64) -> Self {
        let window_size = sanitized_sample_count(0.4, sr); // 400ms
        Self {
            k_l: KWeightingFilter::new(sr),
            k_r: KWeightingFilter::new(sr),
            buffer_l: vec![0.0; window_size],
            buffer_r: vec![0.0; window_size],
            write_pos: 0,
            window_size,
            sum_sq_l: 0.0,
            sum_sq_r: 0.0,
        }
    }

    #[inline]
    pub fn process_sample(&mut self, l: f32, r: f32) {
        self.push_sample(l, r, true);
    }

    #[inline]
    pub(super) fn push_sample(&mut self, l: f32, r: f32, remove_old: bool) {
        let wl = self.k_l.process(l as f64);
        let wr = self.k_r.process(r as f64);

        if remove_old {
            let old_l = self.buffer_l[self.write_pos];
            let old_r = self.buffer_r[self.write_pos];
            self.sum_sq_l -= old_l * old_l;
            self.sum_sq_r -= old_r * old_r;
        }

        self.buffer_l[self.write_pos] = wl;
        self.buffer_r[self.write_pos] = wr;
        self.sum_sq_l += wl * wl;
        self.sum_sq_r += wr * wr;

        self.write_pos = (self.write_pos + 1) % self.window_size;
    }

    /// K-weighted energy over the window — the `z` of BS.1770-4's block
    /// loudness formula, and the quantity the gated measures average.
    ///
    /// BS.1770-4 §2 defines block loudness as `L = −0.691 + 10·log10(Σ G_i·z_i)`
    /// — the channel energies are **summed**, with weight `G_i = 1` for L and R,
    /// never averaged. The −0.691 offset is calibrated against that summed form
    /// (it cancels the K filter's +0.691 dB gain at 1 kHz, so a full-scale
    /// 1 kHz stereo sine reads exactly 0 LUFS); dividing by the channel count
    /// would read every stereo signal 10·log10(2) ≈ 3.01 LU low. Only the window
    /// length is divided out.
    pub fn energy(&self) -> f64 {
        (self.sum_sq_l + self.sum_sq_r) / self.window_size as f64
    }

    pub fn get_lufs(&self) -> f32 {
        loudness_from_energy(self.energy())
    }

    /// Clear the K-weighting filter state, the ring buffers, and the running
    /// sums, so one non-finite input sample cannot poison every reading taken
    /// after a reset. The running sum is the part that does not heal on its
    /// own: the ring buffer overwrites the bad sample within one window, but
    /// `sum_sq -= old*old` keeps propagating the NaN forever.
    ///
    /// Clearing is O(window) and allocates nothing, so it is safe on the audio
    /// thread once per event — but not once per sample. A caller reacting to
    /// non-finite input must latch.
    pub fn reset(&mut self) {
        self.buffer_l.iter_mut().for_each(|s| *s = 0.0);
        self.buffer_r.iter_mut().for_each(|s| *s = 0.0);
        self.restart_window();
    }

    /// Gated callers overwrite every stale slot during warm-up before subtracting old samples.
    pub(super) fn restart_window(&mut self) {
        self.k_l.reset();
        self.k_r.reset();
        self.sum_sq_l = 0.0;
        self.sum_sq_r = 0.0;
        self.write_pos = 0;
    }
}

/// Short-term LUFS (3000ms sliding window).
pub struct ShortTermLufs {
    k_l: KWeightingFilter,
    k_r: KWeightingFilter,
    buffer_l: Vec<f64>,
    buffer_r: Vec<f64>,
    write_pos: usize,
    pub(super) window_size: usize,
    sum_sq_l: f64,
    sum_sq_r: f64,
}

impl ShortTermLufs {
    pub fn new(sr: f64) -> Self {
        let window_size = sanitized_sample_count(3.0, sr);
        Self {
            k_l: KWeightingFilter::new(sr),
            k_r: KWeightingFilter::new(sr),
            buffer_l: vec![0.0; window_size],
            buffer_r: vec![0.0; window_size],
            write_pos: 0,
            window_size,
            sum_sq_l: 0.0,
            sum_sq_r: 0.0,
        }
    }

    #[inline]
    pub fn process_sample(&mut self, l: f32, r: f32) {
        self.push_sample(l, r, true);
    }

    #[inline]
    pub(super) fn push_sample(&mut self, l: f32, r: f32, remove_old: bool) {
        let wl = self.k_l.process(l as f64);
        let wr = self.k_r.process(r as f64);

        if remove_old {
            let old_l = self.buffer_l[self.write_pos];
            let old_r = self.buffer_r[self.write_pos];
            self.sum_sq_l -= old_l * old_l;
            self.sum_sq_r -= old_r * old_r;
        }

        self.buffer_l[self.write_pos] = wl;
        self.buffer_r[self.write_pos] = wr;
        self.sum_sq_l += wl * wl;
        self.sum_sq_r += wr * wr;
        self.write_pos = (self.write_pos + 1) % self.window_size;
    }

    /// K-weighted energy over the window, summed across channels per
    /// BS.1770-4 §2 — see [`MomentaryLufs::energy`] for why the channel count
    /// must not be divided out.
    pub fn energy(&self) -> f64 {
        (self.sum_sq_l + self.sum_sq_r) / self.window_size as f64
    }

    pub fn get_lufs(&self) -> f32 {
        loudness_from_energy(self.energy())
    }

    /// Clear the K-weighting filter state, the ring buffers, and the running
    /// sums — the short-term twin of [`MomentaryLufs::reset`], and the more
    /// expensive one, since its window is three seconds rather than 400 ms.
    pub fn reset(&mut self) {
        self.buffer_l.iter_mut().for_each(|s| *s = 0.0);
        self.buffer_r.iter_mut().for_each(|s| *s = 0.0);
        self.restart_window();
    }

    /// Gated callers overwrite every stale slot during warm-up before subtracting old samples.
    pub(super) fn restart_window(&mut self) {
        self.k_l.reset();
        self.k_r.reset();
        self.sum_sq_l = 0.0;
        self.sum_sq_r = 0.0;
        self.write_pos = 0;
    }
}

/// Integrated LUFS with gating (ITU-R BS.1770-4).
/// Blocks retained for the gated loudness measures — one hour at one block per
/// 100 ms.
///
/// This is a *capacity*, not a measurement window: past it the store keeps a
/// uniform random sample rather than forgetting, so the whole programme stays
/// represented (see [`BlockStore::push`]).
pub(super) const MAX_LOUDNESS_BLOCKS: usize = 36_000;

/// Exact, fixed-capacity store of 100 ms block **energies**.
///
/// **Why energies and not decibels.** BS.1770-4 gates and integrates the mean of
/// block *energies*; the decibel figure is produced once, at the end. Storing
/// decibels and averaging those is not the same measurement — the arithmetic
/// mean of a set of dB values is at or below the dB of their mean by Jensen's
/// inequality, with equality only when every block is identical, so the error is
/// zero on a steady tone and grows with the programme's dynamic range. It is
/// always in the same direction: a dynamic master reads quieter than it is,
/// which is the number a mastering engineer trusts to hit a delivery target.
/// `energy_domain_gating_tests` measures the gap, and separates the bias in the
/// average itself from the way that bias then drags the relative gate down.
///
/// Energy also removes the store's only remaining logarithm from the read path:
/// both gates become comparisons on energies, and `log10` is evaluated once per
/// answer rather than once per block per pass.
///
/// **Why not a histogram.** The first shape of this fix binned block loudness
/// at 0.01 LU and answered both measures from counts. That cannot preserve gate
/// accuracy, and the reason is structural rather than a matter of bin width:
/// the relative gate's threshold is derived from the data, so a bucket the
/// threshold lands inside must be decided as a unit, while the reference
/// decides its members individually. Bin width bounds the *value* error; it
/// does not bound the *classification* error, whose size scales with how many
/// blocks share the straddling bucket. Uniformly-spread material hides this —
/// every bucket holds a handful of blocks. Ordinary programme material does
/// not: a quiet section and a loud section are two tight clusters, and when one
/// sits near the gate the histogram flips it wholesale. Measured on 800 blocks
/// near −30 LUFS against 200 near +20 LUFS, integrated loudness diverged by up
/// to **45.21 LU** and LRA by **10.04 LU** — a mastering meter reading a wrong
/// loudness by tens of LU.
///
/// Keeping the values exact removes the question entirely: the read path is the
/// reference algorithm over a preallocated array, so equivalence is by
/// construction rather than by tolerance.
///
/// # What this store guarantees
///
/// 1. **Up to [`MAX_LOUDNESS_BLOCKS`], every block is retained, in order.** Both
///    measures are then exactly what they would be computed over the whole
///    sequence — not approximately. *To check:* push any number of blocks up to
///    capacity and compare the stored slice against the input; they are equal.
///
/// 2. **Past capacity, the retained set is a uniform random sample of every
///    block offered, and selection does not depend on a block's position in the
///    stream.** *To check:* feed a periodic sequence — one loud block every `p`,
///    offset by any phase — for several times capacity, and count how many of
///    each population survive. Each should be retained in proportion to how
///    often it occurs, for every `p` and every phase.
///
///    This sample backs **integrated loudness only**. Loudness range does not
///    read it past capacity — see guarantee 3.
///
/// # What it does not guarantee
///
/// 3. **Exactness past capacity — and the two measures behave differently
///    here, so they are stated separately.**
///
///    *Integrated loudness* is estimated from the sample above. A mean
///    tolerates sampling: the error shrinks as 1/√n with no preferred
///    direction. **That bound is empirical, not proved.** It describes one
///    sweep — 34 periodic duty-cycle configurations at six hours, worst
///    observed 0.146 LU. A deliberately extreme population (a few blocks a
///    thousand LU above the rest) reaches 0.39 LU; held to physically
///    reachable block loudness the worst seen is 0.0245 LU. A distribution
///    outside that sweep could do worse.
///
///    *Loudness range* is **not** estimated from the sample, because it is a
///    pair of order statistics rather than a mean. A percentile is a discrete
///    rank, so a sampled population count heavy by a fraction of a percent
///    moves that rank; where a population boundary sits near it, the answer
///    jumps by the whole gap between populations rather than degrading — 20.0
///    LU, measured, on a programme whose quiet intro was a tenth of its length.
///    It therefore reads from [`super::loudness_range::LoudnessQuantiles`], which counts every block
///    so ranks stay exact at any programme length. Its error is bounded by two
///    bins: one for the two percentiles being reported as their bins' centres,
///    and one more because the relative gate is also compared against a bin
///    centre, so it admits or excludes a whole bin at once and can displace a
///    rank into its neighbour. *To check:* compare against the unbounded
///    implementation over material with a population boundary near the 10th
///    percentile; measured 0.0000 LU there, and worst 0.0116 LU on continuously
///    distributed material.
///
/// 4. **Stability where a whole population sits on the relative gate.** If a
///    large group of blocks lands within a hair of the gate threshold, an
///    arbitrarily small change decides all of them at once and the answer jumps.
///    That discontinuity belongs to the gated measure itself, not to this store:
///    perturbing the *input* by 0.01 LU moves the exact answer by more than
///    10 LU at such a point. No sampling scheme can be stable there. *To check:*
///    compare each block value against the relative threshold; if the nearest is
///    closer than the sampling error can resolve, the configuration is degenerate.
///
/// # Why selection must ignore position
///
/// Guarantee 2 is load-bearing and easy to lose. Any "keep every Nth block"
/// reduction — whether gating the incoming stream or halving the stored array —
/// selects by position, and against periodic material that phase-locks: it
/// retains one phase and can retain **none** of another. Concretely, six hours of
/// blocks alternating −40 and 0 LUFS under a keep-every-other reduction retained
/// 27,000 samples that were *all* −40, reporting −40.0000 LUFS where the true
/// value is 0.0000 — the louder phase, which is the population that actually
/// clears the relative gate, deleted outright. That is not lost resolution, it is
/// total bias, and periodic loudness at a small multiple of the 100 ms block rate
/// is ordinary material: sidechain pumping, rhythmic gating, tremolo, a looped
/// test tone.
///
/// Reservoir sampling (Vitter's Algorithm R) is used because its selection
/// probability depends only on how many blocks have been seen, never on where a
/// block sat, so no periodicity in the input can favour one phase over another.
///
/// **Allocation-free.** The backing store is sized once in [`Self::new`]; past
/// capacity `push` overwrites in place and never grows it.
#[derive(Clone)]
pub(super) struct BlockStore {
    blocks: Vec<f64>,
    /// Total blocks offered, which is the reservoir's sampling denominator.
    seen: u64,
    /// xorshift64 state. Seeded to a constant so a given block sequence always
    /// produces the same reading.
    rng: u64,
}

/// Any nonzero constant; fixed so metering is reproducible run to run.
const BLOCK_SAMPLER_SEED: u64 = 0x2545_F491_4F6C_DD1D;

impl BlockStore {
    pub(super) fn new() -> Self {
        Self {
            blocks: Vec::with_capacity(MAX_LOUDNESS_BLOCKS),
            seen: 0,
            rng: BLOCK_SAMPLER_SEED,
        }
    }

    /// xorshift64. Cheap, allocation-free, and good enough for choosing a
    /// reservoir slot — this is not a security or audio-noise source.
    fn next_random(&mut self) -> u64 {
        let mut x = self.rng;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.rng = x;
        x
    }

    /// Record one block.
    ///
    /// Under capacity the block is appended. Past capacity it replaces a
    /// uniformly chosen slot with probability `capacity / seen`, which is what
    /// keeps the retained set a uniform sample of everything offered regardless
    /// of arrival order — see the guarantees on [`BlockStore`].
    pub(super) fn push(&mut self, energy: f64) {
        self.seen += 1;
        if self.blocks.len() < MAX_LOUDNESS_BLOCKS {
            self.blocks.push(energy);
            return;
        }
        let slot = self.next_random() % self.seen;
        if let Some(existing) = self.blocks.get_mut(slot as usize) {
            *existing = energy;
        }
    }

    pub(super) fn as_slice(&self) -> &[f64] {
        &self.blocks
    }

    /// True while every block offered is still retained, i.e. before any
    /// replacement has happened. Measures read from the slice are exact only
    /// while this holds.
    pub(super) fn is_exact(&self) -> bool {
        self.seen <= MAX_LOUDNESS_BLOCKS as u64
    }

    pub(super) fn clear(&mut self) {
        self.blocks.clear();
        self.seen = 0;
        self.rng = BLOCK_SAMPLER_SEED;
    }
}

/// Gated integrated loudness over `blocks`, per BS.1770-4's two-pass gate.
///
/// `blocks` are **energies**, not decibels. Both gates are applied to energies
/// and both passes average energies; the single conversion to LUFS happens on
/// the way out. That is the recommendation's own order of operations, and the
/// reason it matters is that averaging is not preserved by the logarithm — see
/// [`BlockStore`].
///
/// Allocation-free: two passes over a borrowed slice, no scratch.
pub(super) fn gated_integrated_lufs(blocks: &[f64]) -> f32 {
    if blocks.is_empty() {
        return SILENCE_DB;
    }

    // Absolute gate, Γ_a = −70 LUFS, expressed as the energy at that loudness.
    let absolute_gate = absolute_gate_energy();
    let mut sum = 0.0_f64;
    let mut count = 0_usize;
    for &energy in blocks {
        if energy > absolute_gate {
            sum += energy;
            count += 1;
        }
    }
    if count == 0 {
        return SILENCE_DB;
    }

    // Relative gate, Γ_r = 10 LU below the loudness of the absolute-gated mean
    // energy. In the energy domain that is a plain ratio: the −0.691 offset sits
    // on both sides of the comparison and cancels.
    let relative_gate = (sum / count as f64) * relative_gate_factor(INTEGRATED_RELATIVE_GATE_LU);
    let mut gated_sum = 0.0_f64;
    let mut gated_count = 0_usize;
    for &energy in blocks {
        if energy > absolute_gate && energy > relative_gate {
            gated_sum += energy;
            gated_count += 1;
        }
    }
    if gated_count == 0 {
        return SILENCE_DB;
    }
    loudness_from_energy(gated_sum / gated_count as f64)
}

/// Loudness range over `blocks`, in LU. `blocks` are energies.
///
/// **The percentiles are order statistics, so they were never the defective
/// part** — energy is a strictly increasing function of loudness, so ranking
/// blocks by either gives the same two blocks. The gate that selects *which*
/// blocks are ranked is a mean, and that one was defective in exactly the way
/// [`gated_integrated_lufs`] was: EBU Tech 3342 puts its threshold 20 LU below
/// the loudness of the mean *energy* of the absolute-gated blocks, and this
/// averaged their decibel values instead. Averaging decibels sits at or below
/// the true level, so the threshold sat too low and admitted quiet blocks the
/// reference excludes — which widens the reported range, because the blocks it
/// wrongly admits are the ones at the bottom that p10 reads.
///
/// `scratch` is the caller's preallocated buffer for the gated subset; it is
/// cleared on entry and never grown, so this allocates nothing. Percentiles use
/// `select_nth_unstable_by` — two O(n) selections rather than the O(n log n)
/// full sort the previous implementation ran on every poll — which returns the
/// same order statistic the sorted vector was indexed at.
pub(super) fn gated_loudness_range(blocks: &[f64], scratch: &mut Vec<f64>) -> f32 {
    if blocks.len() < 2 {
        return 0.0;
    }

    let absolute_gate = absolute_gate_energy();
    let mut sum = 0.0_f64;
    let mut count = 0_usize;
    for &energy in blocks {
        if energy > absolute_gate {
            sum += energy;
            count += 1;
        }
    }
    if count == 0 {
        return 0.0;
    }
    let relative_gate =
        (sum / count as f64) * relative_gate_factor(LOUDNESS_RANGE_RELATIVE_GATE_LU);

    scratch.clear();
    for &energy in blocks {
        if energy > absolute_gate && energy > relative_gate {
            scratch.push(energy);
        }
    }
    if scratch.len() < 2 {
        return 0.0;
    }

    let n = scratch.len();
    let p10 = (n as f32 * 0.10) as usize;
    let p95 = p95_index(n);
    let order = |a: &f64, b: &f64| a.partial_cmp(b).unwrap_or(core::cmp::Ordering::Equal);

    // Read the low percentile before selecting the high one: the second
    // selection re-partitions and may move the first.
    let (_, low, _) = scratch.select_nth_unstable_by(p10, order);
    let low = *low;
    let (_, high, _) = scratch.select_nth_unstable_by(p95, order);
    let high = *high;

    // A range is a *difference* of loudnesses, so the −0.691 offset cancels and
    // this is the ratio of the two energies in decibels.
    if low.is_nan() || low <= 0.0 || high.is_nan() || high <= 0.0 {
        return 0.0;
    }
    (10.0 * (high / low).log10()) as f32
}

pub struct IntegratedLufs {
    momentary: MomentaryLufs,
    /// 400 ms block energies. These were held in an unbounded `Vec` pushed
    /// to from the audio thread.
    blocks: BlockStore,
    /// Recomputed when a block lands, not when the value is read. The worklet
    /// polls this from inside `process()` roughly every 2.7 ms while blocks
    /// arrive at 10 Hz, so recomputing on read did ~37x redundant work.
    cached_lufs: f32,
    hop_counter: usize,
    hop_size: usize, // 100ms hop
    /// Samples still to be processed before the momentary window holds nothing
    /// but real audio. See [`Self::process_sample`].
    warmup_remaining: usize,
    /// The momentary window length, kept so `reset` can restate the warm-up
    /// without re-deriving it from a sample rate this struct no longer holds.
    window_size: usize,
}

impl IntegratedLufs {
    pub fn new(sr: f64) -> Self {
        let hop_size = sanitized_sample_count(0.1, sr);
        let momentary = MomentaryLufs::new(sr);
        let window_size = momentary.window_size;
        Self {
            momentary,
            blocks: BlockStore::new(),
            cached_lufs: SILENCE_DB,
            hop_counter: 0,
            hop_size,
            warmup_remaining: window_size,
            window_size,
        }
    }

    /// Feed one sample, and push a gating block at each 100 ms hop boundary
    /// **once the 400 ms momentary window is full**.
    ///
    /// BS.1770-4 §5.1 measures gating blocks over complete 400 ms windows, the
    /// first of which ends at t = 400 ms. The momentary ring buffer starts
    /// zeroed, so a block taken at an earlier hop boundary covers a window that
    /// is part audio and part silence — three quarters, one half and one
    /// quarter zeros at the first three boundaries — and every one of them
    /// clears the −70 LUFS absolute gate and is averaged in. That is a
    /// start-up ramp on the integrated reading, and it is long: measured on a
    /// 1 kHz tone at −23 dBFS the reading was −23.699 at 1 s, −23.332 at 2 s
    /// and −23.126 at 5 s against a full-blocks-only −22.993, i.e. outside
    /// EBU Tech 3341's ±0.1 LU tolerance until roughly 7 seconds in.
    ///
    /// The counter runs from construction *and* from `reset`, deliberately
    /// without a special case for either: the ramp is identical whichever way
    /// the window came to be zeroed, and "Reset Integrated" is the button a
    /// mastering engineer presses precisely when they are about to read the
    /// number.
    ///
    /// The hop counter keeps running through warm-up, so the hop grid stays
    /// anchored to sample zero and the first block lands on the 400 ms
    /// boundary rather than 400 ms after it.
    pub fn process_sample(&mut self, l: f32, r: f32) {
        self.momentary.push_sample(l, r, self.warmup_remaining == 0);
        self.hop_counter += 1;
        self.warmup_remaining = self.warmup_remaining.saturating_sub(1);
        if self.hop_counter >= self.hop_size {
            self.hop_counter = 0;
            if self.warmup_remaining > 0 {
                return;
            }
            self.blocks.push(self.momentary.energy());
            self.cached_lufs = gated_integrated_lufs(self.blocks.as_slice());
        }
    }

    pub fn get_lufs(&self) -> f32 {
        self.cached_lufs
    }

    pub fn reset(&mut self) {
        self.momentary.restart_window();
        self.blocks.clear();
        self.cached_lufs = SILENCE_DB;
        self.hop_counter = 0;
        self.warmup_remaining = self.window_size;
    }
}
