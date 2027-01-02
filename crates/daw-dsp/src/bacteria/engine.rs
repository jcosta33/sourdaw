//! BacteriaEngine — top-level creative multi-effects orchestrator.
//!
//! Routes audio through: crossover → per-band effect chains → summing.
//! Handles multi-band splitting, serial/parallel/mid-side routing,
//! oversampling, modulation routing, and macro mapping.

use self::alignment::ms_alignment_kernels;
use self::alignment::AlignmentDelay;
use self::alignment::MsAlignmentDelay;
use self::alignment::MsAlignmentKernels;
use self::alignment::DRY_ALIGNMENT_RING_LEN;
use self::band_chain::BandChain;
use self::modulation::MacroMapping;
use self::modulation::ModAssignment;
use self::modulation::StepSequencer;
use self::modulation::DEFAULT_MACRO;
use self::modulation::MACRO_COUNT;
use self::modulation::MAX_MACRO_MAPPINGS;
use self::modulation::MAX_MODULATED_TARGETS;
use self::modulation::MAX_MOD_ASSIGNMENTS;
use self::modulation::MOD_SOURCE_COUNT;
use self::modulation::MOD_VALUES_AT_REST;
use self::modulation::PARAM_OFFSET_COUNT;
use self::routing::RoutingMode;
use super::crossover::{CrossoverEngine, LinearCrossoverRevision};
use super::modulation::{EnvelopeFollower, Lfo, LorenzAttractor};
use super::params::{linear_to_db, SmoothedParam};

mod alignment;
mod band_chain;
mod modulation;
mod parameters;
mod routing;

#[cfg(test)]
mod test_support;
#[cfg(test)]
mod tests;

const MAX_BANDS: usize = 6;

#[allow(dead_code)]
pub struct BacteriaEngine {
    sample_rate: f32,

    // Crossover
    crossover: CrossoverEngine,
    band_count: usize,
    crossover_freqs: [f32; 5],

    // Per-band chains
    bands: Vec<BandChain>,

    // Global
    input_gain: SmoothedParam,
    output_gain: SmoothedParam,
    mix: SmoothedParam,
    bypassed: bool,
    routing: RoutingMode,

    // Modulation sources
    lfo1: Lfo,
    lfo2: Lfo,
    env_follower: EnvelopeFollower,
    lorenz: LorenzAttractor,
    step_seq: StepSequencer,

    // Modulation state (current values from sources)
    mod_values: [f32; MOD_SOURCE_COUNT],

    // Modulation assignments. Capacity is reserved in `new`; the setters never
    // push past it, so the audio thread never sees a reallocation.
    mod_assignments: Vec<ModAssignment>,

    // Macro mapping, on the same terms.
    macro_mappings: Vec<MacroMapping>,

    /// Distinct `param_offsets` slots the tables above target, rebuilt at
    /// control rate whenever either table changes.
    ///
    /// The per-sample pass used to clear the whole 4 kB offset array — 1024
    /// stores per sample, ~49 M/s at 48 kHz — to make room for at most a
    /// handful of live modulations, and did it even with no modulation
    /// configured at all, which is every shipped preset. Only the slots
    /// something writes need clearing, and this is that set.
    modulated_targets: [u16; MAX_MODULATED_TARGETS],
    modulated_target_count: usize,

    // Macros
    macros: [f32; MACRO_COUNT],

    // Metering
    input_peak: f32,
    output_peak: f32,
    meter_decay_global: f32,
    band_levels: [f32; MAX_BANDS],

    // Scratch buffers for band splitting
    bands_l: [f32; MAX_BANDS],
    bands_r: [f32; MAX_BANDS],

    /// Holds the dry mix tap back to the same delay the bands present.
    ///
    /// The wet path costs up to 11.375 samples through an oversampled band.
    /// Mixed against an undelayed dry signal that is the same comb this
    /// change removes between bands, just across the wet/dry blend instead —
    /// deepest at `mix` 0.5 and silent at the default `mix` 1.0, which is why
    /// it went unnoticed. Delaying dry alongside wet also makes the device
    /// present its reported latency at every mix value, not only fully wet.
    dry_alignment: AlignmentDelay,

    /// M/S bypasses the crossover and legacy band padding. Both actual sources
    /// receive their own exact-integer or bounded fractional compensation.
    mid_alignment: MsAlignmentDelay,
    side_alignment: MsAlignmentDelay,
    ms_kernels: MsAlignmentKernels,

    /// What the device actually delays by, accumulated in `realign_bands` from
    /// each band's programmed delay.
    ///
    /// Cached rather than recomputed on demand because the two derivations have
    /// to agree exactly: the host reads this and the dry tap is set from it, and
    /// a second pass over the float targets would round differently from the
    /// per-band deficits that were actually programmed. `set_param` re-runs
    /// `realign_bands` unconditionally, so there is no path that moves a band's
    /// delay without moving this.
    reported_latency: u32,

    // Computed parameter offsets from modulations.
    // Convention: [0] = global mix; [1..=6] = per-band gain offsets (linear
    // scale, bands 0-5); [BAND_MODULE_BASE..] = per-band module parameters in
    // the layout documented on BAND_MODULE_BASE (drive, filter cutoff, ...).
    param_offsets: [f32; PARAM_OFFSET_COUNT],
}

impl BacteriaEngine {
    pub fn new(sample_rate: f32) -> Self {
        Self::with_linear_revision(sample_rate, LinearCrossoverRevision::Legacy)
    }

    pub fn with_linear_revision(sample_rate: f32, revision: LinearCrossoverRevision) -> Self {
        let bands: Vec<BandChain> = (0..MAX_BANDS)
            .map(|band_index| BandChain::new(sample_rate, band_index))
            .collect();

        let mut engine = Self {
            sample_rate,
            crossover: CrossoverEngine::with_linear_revision(sample_rate, revision),
            band_count: 1,
            crossover_freqs: [200.0, 800.0, 2500.0, 6000.0, 12000.0],
            bands,
            input_gain: SmoothedParam::new(1.0, 5.0, sample_rate),
            output_gain: SmoothedParam::new(1.0, 5.0, sample_rate),
            mix: SmoothedParam::new(1.0, 5.0, sample_rate),
            bypassed: false,
            routing: RoutingMode::Serial,
            lfo1: Lfo::new(sample_rate),
            lfo2: Lfo::new(sample_rate),
            env_follower: EnvelopeFollower::new(sample_rate),
            lorenz: LorenzAttractor::new(sample_rate),
            step_seq: StepSequencer::new(sample_rate),
            mod_values: MOD_VALUES_AT_REST,
            mod_assignments: Vec::with_capacity(MAX_MOD_ASSIGNMENTS),
            macro_mappings: Vec::with_capacity(MAX_MACRO_MAPPINGS),
            modulated_targets: [0; MAX_MODULATED_TARGETS],
            modulated_target_count: 0,
            macros: [DEFAULT_MACRO; MACRO_COUNT],
            input_peak: 0.0,
            output_peak: 0.0,
            meter_decay_global: (-1.0 / (0.1 * sample_rate)).exp(), // ~100ms decay
            band_levels: [0.0; MAX_BANDS],
            bands_l: [0.0; MAX_BANDS],
            bands_r: [0.0; MAX_BANDS],
            dry_alignment: AlignmentDelay::new(DRY_ALIGNMENT_RING_LEN),
            mid_alignment: MsAlignmentDelay::new(),
            side_alignment: MsAlignmentDelay::new(),
            ms_kernels: ms_alignment_kernels(),
            reported_latency: 0,
            param_offsets: [0.0; PARAM_OFFSET_COUNT],
        };

        // The report is only ever written by `realign_bands`, so a fresh
        // instance has to run one before anything can read it. A default
        // Bacteria delays nothing, but that is a fact about the defaults and
        // not one to hardcode here.
        engine.realign_bands();
        engine
    }

    pub fn set_param(&mut self, name: &str, value: f32) {
        let was_mid_side = self.routing == RoutingMode::MidSide;
        let side_was_raw = self.band_count == 1;
        self.apply_param(name, value);
        let is_mid_side = self.routing == RoutingMode::MidSide;
        if was_mid_side != is_mid_side {
            self.mid_alignment.invalidate();
            self.side_alignment.invalidate();
        } else if is_mid_side && side_was_raw != (self.band_count == 1) {
            // Raw side and band 1 output are different sources, even when
            // their current settings happen to have the same delay.
            self.side_alignment.reset();
        }
        // Any parameter can move a band's engaged latency: the factor itself,
        // `bandCount`, or the distortion flag that decides whether the
        // oversampler is in the path at all. Names reach bands two ways (bare
        // names broadcast, `bandN_` prefixes target one), so gating this on a
        // name list would be one missed case away from a silent comb filter.
        // `set_param` is a control-rate call and this pass is allocation-free
        // over at most six bands.
        self.realign_bands();
        self.clear_inactive_band_levels();
    }

    /// Drop every stage's in-flight audio and restart the modulation sources.
    ///
    /// For the engine-level events that must leave the device silent whatever
    /// it was doing — the engine being re-initialized, or a program change
    /// handing the bands to a different patch — a transport stop is
    /// deliberately *not* one of them: effect tails are supposed to survive
    /// the transport, and a stop therefore never calls this.
    ///
    /// Parameter state (gains, mixes, modes, enable flags) is configuration
    /// and survives; only signal memory and the modulation clocks are
    /// dropped. The macros are mirrored back into their resting
    /// [`MOD_VALUES_AT_REST`] slots by the same rule that orders them at
    /// construction, so the first block after a reset reads the same source
    /// table a fresh engine would.
    pub fn reset(&mut self) {
        self.crossover.reset();
        for band in &mut self.bands {
            band.reset();
        }
        self.lfo1.reset();
        self.lfo2.reset();
        self.env_follower.reset();
        self.lorenz.reset();
        self.step_seq.reset();
        self.mod_values = MOD_VALUES_AT_REST;
        self.input_peak = 0.0;
        self.output_peak = 0.0;
        self.band_levels = [0.0; MAX_BANDS];
        self.dry_alignment.reset();
        self.mid_alignment.reset();
        self.side_alignment.reset();
        self.param_offsets = [0.0; PARAM_OFFSET_COUNT];
    }

    /// Zero the meter of every band past `bandCount`.
    ///
    /// Those bands are never advanced, so nothing else would move their
    /// published level off whatever it held when the count shrank — and with
    /// the transport stopped no block runs to do it either.
    fn clear_inactive_band_levels(&mut self) {
        for level in self.band_levels.iter_mut().skip(self.band_count) {
            *level = 0.0;
        }
    }

    /// Copy every band's meter out to the array the UI reads.
    ///
    /// Every active band, on every path — including the bands a solo, a mute,
    /// mid/side routing or bypass skipped. Publishing only the bands that were
    /// processed is what left their bars standing: a skipped band kept the
    /// level it last produced, so soloing one band froze the others' meters at
    /// whatever they were playing at that instant instead of letting them fall.
    /// The meters themselves are released in `BandChain::decay_meter`.
    fn publish_band_levels(&mut self) {
        for (index, level) in self.band_levels.iter_mut().enumerate() {
            *level = if index < self.band_count {
                self.bands[index].peak_level
            } else {
                0.0
            };
        }
    }

    /// Process a stereo block in-place.
    pub fn process_block(&mut self, left: &mut [f32], right: &mut [f32]) {
        let len = left.len().min(right.len());

        if self.bypassed {
            // Pass through untouched, but keep every ring fed: the dry tap
            // with the real signal it would have carried, the bands with the
            // silence they produced. A frozen ring dumps pre-bypass audio the
            // moment bypass is released.
            for i in 0..len {
                self.dry_alignment.process(left[i], right[i]);
                self.mid_alignment.process(0.0, &self.ms_kernels);
                self.side_alignment.process(0.0, &self.ms_kernels);
                for band in self.bands.iter_mut().take(self.band_count) {
                    band.skip_sample();
                }
            }
            self.publish_band_levels();
            return;
        }

        for i in 0..len {
            // Input gain
            let ig = self.input_gain.next_value();
            let dry_l = left[i];
            let dry_r = right[i];
            let in_l = dry_l * ig;
            let in_r = dry_r * ig;

            // Update input peak
            let in_peak = in_l.abs().max(in_r.abs());
            if in_peak > self.input_peak {
                self.input_peak = in_peak;
            } else {
                self.input_peak *= self.meter_decay_global;
            }

            // Advance modulation sources
            self.mod_values[0] = self.lfo1.next_value();
            self.mod_values[1] = self.lfo2.next_value();
            self.mod_values[2] = self.env_follower.process((in_l + in_r) * 0.5);
            let (lx, lz) = self.lorenz.next_value();
            self.mod_values[3] = lx;
            self.mod_values[4] = lz;
            self.mod_values[5] = self.step_seq.next();
            // The macro source slots [6..14] are written by `set_macro`, which
            // is the only thing that can move them.

            self.evaluate_modulation();

            // Split through crossover
            self.crossover
                .process_sample(in_l, in_r, &mut self.bands_l, &mut self.bands_r);

            let (mut sum_l, mut sum_r) = self.process_bands(in_l, in_r);

            // Apply output gain
            let og = self.output_gain.next_value();
            sum_l *= og;
            sum_r *= og;

            // Wet/dry mix (Param ID 0 is conventionally assigned to mix in this mapping)
            let mix_offset = self.param_offsets[0];
            let m = (self.mix.next_value() + mix_offset).clamp(0.0, 1.0);
            // The dry tap waits for the bands rather than racing ahead of
            // them. `in_l`/`in_r` fed the crossover undelayed — only this
            // blend tap is held back.
            let (aligned_dry_l, aligned_dry_r) = self.dry_alignment.process(dry_l, dry_r);
            left[i] = aligned_dry_l * (1.0 - m) + sum_l * m;
            right[i] = aligned_dry_r * (1.0 - m) + sum_r * m;

            // Update output peak
            let out_peak = left[i].abs().max(right[i].abs());
            if out_peak > self.output_peak {
                self.output_peak = out_peak;
            } else {
                self.output_peak *= self.meter_decay_global;
            }
        }

        self.publish_band_levels();
    }

    pub fn current_input_db(&self) -> f32 {
        linear_to_db(self.input_peak)
    }

    pub fn current_output_db(&self) -> f32 {
        linear_to_db(self.output_peak)
    }

    pub fn band_levels(&self) -> &[f32; MAX_BANDS] {
        &self.band_levels
    }

    /// Latency reported to the host for plugin delay compensation.
    ///
    /// M/S uses only its two actual sources, excluding the unread crossover.
    /// Its integer target is ceil(max configured fixed delay), plus 32 samples
    /// when either configured delay has an eighth-sample fraction. That support
    /// costs 0.667 ms at 48 kHz; the compensator's bounded normalized passband
    /// ends at 40000/44100 of Nyquist. DC/first-moment alignment does not make
    /// finite 4x/8x converters or creative filters constant-delay at every
    /// frequency. The remaining description concerns Serial/Parallel.
    ///
    /// The minimum-phase LR crossover is zero-latency; the linear-phase mode
    /// adds its `points × FIR_DELAY` term, picked up in `realign_bands` and
    /// delivered by the crossover's own band pads. The oversampled distortion
    /// path is not zero-latency:
    /// `OversamplingChain` costs 6.5 / 9.75 / 11.375 base samples at 2x / 4x /
    /// 8x, pinned against the impulse centroid in `oversample.rs`.
    ///
    /// Under a summing mode the device's delay is the longest **active** band;
    /// under `Serial` the bands are chained, so their delays add and the
    /// device's is their total. All six `BandChain`s are allocated up front
    /// while only `band_count` run, so a stale factor on an inactive band must
    /// not inflate the report either way.
    ///
    /// This is also the alignment target every band is padded out to (see
    /// `realign_bands`), and the dry mix tap with it, so every path through
    /// the device now presents this delay instead of the shorter ones
    /// undercutting it.
    ///
    /// Exact to the rounding below and no further. Host PDC is whole-sample
    /// while the underlying delays are not, so 8x delivers 11.375 against a
    /// reported 11 — 0.375 samples, 7.8 µs, in the under-reporting direction
    /// this file elsewhere calls the unsafe one. Correcting that means
    /// changing the reported number, which `reported_latency_tracks_the_
    /// oversampling_factor` pins deliberately; it wants its own change.
    ///
    /// The distortion stage now contributes too: Smudge is an overlap-add
    /// transform, a flat 2048 samples at 1x, divided by the factor when it runs
    /// inside the oversampled loop. `StftProcessor::latency_samples` is exact
    /// rather than estimated, so this is not the guessed number the omission
    /// note below used to be about.
    ///
    /// The `spectralEnabled` blur/freeze path contributes its own
    /// `StftProcessor` window on the same terms — see
    /// [`BandChain::spectral_latency_samples`] for why that one term reads an
    /// enable flag where the distortion window reads a configured mode.
    ///
    /// Read straight out of `realign_bands`'s accumulation rather than derived
    /// here a second time. Deriving it from the float targets was the same
    /// number only while nothing rounded: each band's compensation is programmed
    /// as a whole-sample deficit, so a six-link chain delivered up to three
    /// samples more than this said — under-reported to the host, and three
    /// samples of skew against a dry tap set from the other derivation.
    pub fn latency_samples(&self) -> u32 {
        self.reported_latency
    }

    /// Get current modulation source values (for UI visualization).
    pub fn mod_source_values(&self) -> &[f32; MOD_SOURCE_COUNT] {
        &self.mod_values
    }
}
