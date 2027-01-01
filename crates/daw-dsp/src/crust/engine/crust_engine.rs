use super::super::bands::{MultibandSplitter, MAX_BANDS};
use super::super::limiter::TruePeakLimiter;
use super::super::params::{band_count_from_index, Algorithm, DitherKind, StereoMode};
use super::super::saturator::{SatAlgorithm, Saturator};
use super::dry_delay::DryDelay;
use super::sidechain::SidechainHighpass;
use crate::params::{ATTACK, RELEASE};
use crate::primitives::LINEAR_TO_DB_FLOOR;
use crate::proof::dither::Ditherer;
use crate::proof::metering::{
    IntegratedLufs, LoudnessRange, MomentaryLufs, ShortTermLufs, SILENCE_DB,
};
use crate::proof::true_peak::TruePeakUpsampler;

/// Largest block the engine buffers dry samples for. Matches the wasm
/// instance's own clamp, so `process_block` never needs to grow anything.
const MAX_BLOCK: usize = 4_096;

/// How much of the previous block's peak reading survives into the next one.
/// Without a decay the panel's level meters would latch at the loudest sample
/// of the session; without any hold they would flicker, since a render quantum
/// is 128 frames and the panel polls at frame rate.
const METER_DECAY: f32 = 0.85;

/// Look-ahead the final safety stage runs with, in samples.
///
/// Not the minimum the detector allows, and the difference matters. A gain
/// stage guarantees `|x[n] · g[n]| <= ceiling` in the *sample* domain, but the
/// BS.1770 reconstruction of the output mixes twelve consecutive `x · g`
/// products, and a gain that changes across those twelve taps reconstructs
/// slightly above what the detector sanctioned — measured at 0.06 dB on a
/// 5-band programme. Widening the window to span the filter's whole tap length
/// makes the applied gain bounded by the peak over every sample the
/// reconstruction can reach, which closes that gap without costing the ceiling
/// any headroom (a margin below the ceiling would have cost exactly the
/// loudness the user asked for).
fn safety_lookahead(true_peak: bool) -> usize {
    if true_peak {
        crate::proof::true_peak::TAPS + crate::crust::limiter::TRUE_PEAK_GROUP_DELAY
    } else {
        0
    }
}

/// Meter snapshot the worklet publishes into its telemetry slot.
#[derive(Clone, Copy)]
pub struct CrustMeters {
    pub gr_db: f32,
    pub input_db: f32,
    pub output_db: f32,
    pub lufs_integrated: f32,
    pub lufs_short_term: f32,
    pub lufs_momentary: f32,
    pub lra: f32,
    pub true_peak_max: f32,
    pub true_peak_exceeded: bool,
    pub latency: f32,
}

pub struct CrustEngine {
    sample_rate: f32,

    // Stages
    saturator: Saturator,
    splitter: MultibandSplitter,
    band_limiters: Vec<TruePeakLimiter>,
    safety: TruePeakLimiter,
    sidechain: [SidechainHighpass; MAX_BANDS],
    ditherer: Ditherer,
    dry: DryDelay,
    band_scratch: [(f32, f32); MAX_BANDS],
    dry_scratch_left: Vec<f32>,
    dry_scratch_right: Vec<f32>,

    // Output metering
    output_true_peak_left: TruePeakUpsampler,
    output_true_peak_right: TruePeakUpsampler,
    momentary: MomentaryLufs,
    short_term: ShortTermLufs,
    integrated: IntegratedLufs,
    loudness_range: LoudnessRange,

    // Parameters
    bypassed: bool,
    input_gain_db: f32,
    input_gain: f32,
    ceiling_db: f32,
    algorithm: Algorithm,
    lookahead_ms: f32,
    attack_ms: f32,
    release_ms: f32,
    attack_auto: bool,
    release_auto: bool,
    link_transient: f32,
    link_release: f32,
    true_peak: bool,
    oversampling: usize,
    delta_listen: bool,
    unity_gain: bool,
    stereo_mode: StereoMode,
    crossover_low: f32,
    crossover_high: f32,
    dither_index: u32,
    output_bit_depth: u32,

    // Meters
    meter_input_peak: f32,
    meter_output_peak: f32,
    meter_gr_db: f32,
    meter_true_peak: f32,
}

impl CrustEngine {
    pub fn new(sample_rate: f32) -> Self {
        let rate = f64::from(sample_rate);
        let mut engine = Self {
            sample_rate,
            saturator: Saturator::new(),
            splitter: MultibandSplitter::new(rate),
            band_limiters: (0..MAX_BANDS)
                .map(|_| TruePeakLimiter::new(sample_rate))
                .collect(),
            safety: TruePeakLimiter::new(sample_rate),
            sidechain: std::array::from_fn(|_| SidechainHighpass::new(rate)),
            ditherer: Ditherer::new(24),
            dry: DryDelay::new(),
            band_scratch: [(0.0, 0.0); MAX_BANDS],
            dry_scratch_left: vec![0.0; MAX_BLOCK],
            dry_scratch_right: vec![0.0; MAX_BLOCK],
            output_true_peak_left: TruePeakUpsampler::new(),
            output_true_peak_right: TruePeakUpsampler::new(),
            momentary: MomentaryLufs::new(rate),
            short_term: ShortTermLufs::new(rate),
            integrated: IntegratedLufs::new(rate),
            loudness_range: LoudnessRange::new(rate),
            bypassed: false,
            input_gain_db: 0.0,
            input_gain: 1.0,
            ceiling_db: -0.3,
            algorithm: Algorithm::Transparent,
            lookahead_ms: 2.0,
            attack_ms: 0.0,
            release_ms: 0.0,
            attack_auto: true,
            release_auto: true,
            link_transient: 1.0,
            link_release: 1.0,
            true_peak: true,
            oversampling: 4,
            delta_listen: false,
            unity_gain: false,
            stereo_mode: StereoMode::LeftRight,
            crossover_low: 80.0,
            crossover_high: 2_000.0,
            dither_index: 0,
            output_bit_depth: 24,
            meter_input_peak: 0.0,
            meter_output_peak: 0.0,
            meter_gr_db: 0.0,
            meter_true_peak: 0.0,
        };
        engine.splitter.set_crossovers(80.0, 2_000.0);
        engine.apply_geometry();
        engine
    }

    /// Push attack, release and link onto every gain stage.
    fn apply_envelope(&mut self) {
        let profile = self.algorithm.profile();

        let attack_ms = if self.attack_auto {
            profile.attack_ms
        } else {
            self.attack_ms
        };
        // The panel documents 0 as "auto" for both time controls, so a zero
        // release means the program-dependent branch rather than a 0 ms one,
        // which would be a gain step per sample and audible as distortion.
        let release_auto = self.release_auto || self.release_ms <= 0.0;
        let release_ms = if release_auto {
            profile.release_ms
        } else {
            self.release_ms
        };
        let link_transient = (self.link_transient * profile.link_scale).clamp(0.0, 1.0);
        let link_release = (self.link_release * profile.link_scale).clamp(0.0, 1.0);

        for limiter in &mut self.band_limiters {
            limiter.set_attack_ms(attack_ms);
            limiter.set_release_ms(release_ms);
            limiter.set_release_auto(release_auto);
            limiter.set_link(link_transient, link_release);
        }

        // The safety stage is not a musical stage: it exists to catch what the
        // band sum, the M/S decode and the dither add, so it holds the ceiling
        // with no attack at all and recovers fast enough to stay inaudible on
        // the rare sample it engages.
        self.safety.set_attack_ms(0.0);
        self.safety.set_release_ms(20.0);
        self.safety.set_release_auto(false);
        self.safety.set_link(1.0, 1.0);
    }

    /// Push ceiling, look-ahead and detection mode onto every gain stage.
    fn apply_geometry(&mut self) {
        for limiter in &mut self.band_limiters {
            limiter.set_true_peak(self.true_peak);
            limiter.set_ceiling_db(self.ceiling_db);
            limiter.set_lookahead_ms(self.lookahead_ms);
        }
        self.safety.set_true_peak(self.true_peak);
        self.safety.set_ceiling_db(self.ceiling_db);
        self.safety
            .set_lookahead_samples(safety_lookahead(self.true_peak));
        // The attack clamp is derived from the look-ahead, so a geometry change
        // has to re-derive it or a shortened window leaves a stale ramp budget.
        self.apply_envelope();
    }

    /// Total delay imposed on the audio path, in samples.
    ///
    /// Delay-line latency only, following the same contract as
    /// [`crate::proof::chain::ProofChain::latency_samples`]: the saturation
    /// stage's oversampling filters and the crossover biquads have group delay
    /// that this deliberately does not claim, because it is fractional and
    /// frequency-dependent and a host cannot compensate it with an integer
    /// delay.
    pub fn latency_samples(&self) -> usize {
        self.band_limiters[0].latency_samples() + self.safety.latency_samples()
    }

    pub fn set_param(&mut self, name: &str, value: f32) {
        match name {
            "bypass" => self.bypassed = value > 0.5,
            // Routed as a parameter rather than as its own message so the
            // panel's TP reset travels the same bridge every other Crust
            // control does. Clearing only the store would leave the engine's
            // held maximum in place, and the next meter tick would put the
            // indicator straight back.
            "reset_true_peak" if value > 0.5 => self.reset_true_peak(),
            "reset_loudness" if value > 0.5 => {
                self.integrated.reset();
                self.loudness_range.reset();
            }
            "gain" => {
                self.input_gain_db = value.clamp(0.0, 24.0);
                self.input_gain = 10.0_f32.powf(self.input_gain_db / 20.0);
            }
            "ceiling" => {
                self.ceiling_db = value.clamp(-24.0, 0.0);
                self.apply_geometry();
            }
            "style" => {
                self.algorithm = Algorithm::from_style_index(value.max(0.0) as u32);
                self.apply_envelope();
            }
            "algorithm" => {
                self.algorithm = Algorithm::from_index(value.max(0.0) as u32);
                self.apply_envelope();
            }
            "lookahead" => {
                self.lookahead_ms = value.clamp(0.0, 10.0);
                self.apply_geometry();
            }
            ATTACK => {
                self.attack_ms = value.clamp(0.0, 100.0);
                self.apply_envelope();
            }
            RELEASE => {
                self.release_ms = value.clamp(0.0, 1_000.0);
                self.apply_envelope();
            }
            "attack_auto" => {
                self.attack_auto = value > 0.5;
                self.apply_envelope();
            }
            "release_auto" => {
                self.release_auto = value > 0.5;
                self.apply_envelope();
            }
            "channel_link_transient" => {
                self.link_transient = (value * 0.01).clamp(0.0, 1.0);
                self.apply_envelope();
            }
            "channel_link_release" => {
                self.link_release = (value * 0.01).clamp(0.0, 1.0);
                self.apply_envelope();
            }
            "true_peak" => {
                self.true_peak = value > 0.5;
                self.apply_geometry();
            }
            "oversampling" => {
                self.oversampling = value.max(1.0) as usize;
                self.saturator.set_oversampling(self.oversampling);
            }
            "sat_enabled" => self.saturator.set_enabled(value > 0.5),
            "sat_algorithm" => self
                .saturator
                .set_algorithm(SatAlgorithm::from_index(value.max(0.0) as u32)),
            "sat_drive" => self.saturator.set_drive_db(value),
            "sat_mix" => self.saturator.set_mix(value * 0.01),
            "delta_listen" => self.delta_listen = value > 0.5,
            "unity_gain" => self.unity_gain = value > 0.5,
            "multi_band" => {
                self.splitter
                    .set_bands(band_count_from_index(value.max(0.0) as u32));
                for limiter in &mut self.band_limiters {
                    limiter.reset();
                }
            }
            "crossover1" => {
                self.crossover_low = value.clamp(20.0, 2_000.0);
                self.splitter
                    .set_crossovers(self.crossover_low, self.crossover_high);
            }
            "crossover2" => {
                self.crossover_high = value.clamp(200.0, 18_000.0);
                self.splitter
                    .set_crossovers(self.crossover_low, self.crossover_high);
            }
            "sc_hpf_enabled" => {
                for sc in &mut self.sidechain {
                    sc.enabled = value > 0.5;
                }
            }
            "sc_hpf_freq" => {
                let rate = f64::from(self.sample_rate);
                for sc in &mut self.sidechain {
                    sc.set_frequency(value, rate);
                }
            }
            "stereo_mode" => self.stereo_mode = StereoMode::from_index(value.max(0.0) as u32),
            "dither" => {
                self.dither_index = value.max(0.0) as u32;
                self.apply_dither();
            }
            "output_bit_depth" => {
                self.output_bit_depth = value.clamp(8.0, 32.0) as u32;
                self.apply_dither();
            }
            _ => {}
        }
    }

    fn apply_dither(&mut self) {
        let kind = DitherKind::from_index(self.dither_index);
        let bits =
            DitherKind::implied_bit_depth(self.dither_index).unwrap_or(self.output_bit_depth);
        self.ditherer.set_param("dither_bits", bits as f32);
        self.ditherer
            .set_param("dither_mode", kind.shared_mode_index());
    }

    pub fn reset(&mut self) {
        self.saturator.reset();
        for limiter in &mut self.band_limiters {
            limiter.reset();
        }
        self.safety.reset();
        for sc in &mut self.sidechain {
            sc.reset();
        }
        self.dry.reset();
        self.output_true_peak_left.reset();
        self.output_true_peak_right.reset();
        // The two windowed loudness meters carry no `reset`, so they are
        // rebuilt. `reset` runs from control-rate paths (construction and a
        // device reset), never from `process_block`, so the allocation is not
        // on the audio thread.
        let rate = f64::from(self.sample_rate);
        self.momentary = MomentaryLufs::new(rate);
        self.short_term = ShortTermLufs::new(rate);
        self.integrated.reset();
        self.loudness_range.reset();
        self.meter_input_peak = 0.0;
        self.meter_output_peak = 0.0;
        self.meter_gr_db = 0.0;
        self.meter_true_peak = 0.0;
    }

    /// Clear the held true-peak maximum. The panel's TP readout has a reset
    /// button, and a held maximum that could not be cleared would report a
    /// long-gone overshoot for the rest of the session.
    pub fn reset_true_peak(&mut self) {
        self.meter_true_peak = 0.0;
    }

    pub fn process_block(&mut self, left: &mut [f32], right: &mut [f32]) {
        self.process_block_with_mix(left, right, None, 0);
    }

    /// Process the entire block once; scheduled values take effect at the
    /// corresponding input frame starting at `first_active`.
    pub(in crate::crust) fn process_block_with_mix(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        mix: Option<&[f32]>,
        first_active: usize,
    ) {
        if self.bypassed {
            return;
        }

        let frames = left.len().min(right.len()).min(MAX_BLOCK);
        let latency = self.latency_samples();
        let bands = self.splitter.bands();
        let unity_trim = if self.unity_gain {
            1.0 / self.input_gain
        } else {
            1.0
        };

        let mut input_peak = 0.0_f32;
        let mut output_peak = 0.0_f32;

        for frame in 0..frames {
            // Trap a non-finite sample at the door.
            //
            // This is the last device in a mastering chain, so a NaN reaching it
            // from anywhere upstream is on the master bus from here to the
            // speakers. Nothing downstream removes one.
            //
            // The ceiling does not catch it on its own, in either direction. A
            // NaN is invisible to the detector — `f32::max` and `>` both discard
            // it, so the gain computer sees roughly zero, applies unity, and the
            // delay line emits the NaN verbatim. An infinity is worse for being
            // arithmetically reasonable: `required_gain` computes
            // `ceiling / inf == 0.0`, and IEEE-754 makes `inf * 0.0` a NaN, so
            // the limiter manufactures one out of a sample it was asked to pull
            // down.
            //
            // Silenced rather than clamped to the ceiling: a non-finite sample
            // is not signal, and emitting the ceiling would invent full-scale
            // content where the upstream device produced garbage.
            let dry_left = if left[frame].is_finite() {
                left[frame]
            } else {
                0.0
            };
            let dry_right = if right[frame].is_finite() {
                right[frame]
            } else {
                0.0
            };
            input_peak = input_peak.max(dry_left.abs()).max(dry_right.abs());

            let (delayed_dry_left, delayed_dry_right) =
                self.dry.push_read(dry_left, dry_right, latency);
            self.dry_scratch_left[frame] = delayed_dry_left;
            self.dry_scratch_right[frame] = delayed_dry_right;

            let driven_left = dry_left * self.input_gain;
            let driven_right = dry_right * self.input_gain;
            if frame >= first_active {
                if let Some(value) = mix.and_then(|values| values.get(frame)) {
                    if value.is_finite() {
                        self.saturator.set_mix(value.clamp(0.0, 100.0) * 0.01);
                    }
                }
            }
            let (saturated_left, saturated_right) =
                self.saturator.process_sample(driven_left, driven_right);

            let (stage_left, stage_right) = match self.stereo_mode {
                StereoMode::LeftRight => (saturated_left, saturated_right),
                StereoMode::MidSide => (
                    (saturated_left + saturated_right) * 0.5,
                    (saturated_left - saturated_right) * 0.5,
                ),
            };

            self.splitter
                .process(stage_left, stage_right, &mut self.band_scratch);

            let mut summed_left = 0.0_f32;
            let mut summed_right = 0.0_f32;
            // Each band has its own sidechain filter instance so filtering
            // applies cleanly in both wideband and multiband modes without
            // interleaving detector histories.
            for band in 0..bands {
                let (band_left, band_right) = self.band_scratch[band];
                let (detector_left, detector_right) =
                    self.sidechain[band].process(band_left, band_right);
                let (limited_left, limited_right) = self.band_limiters[band]
                    .process_sample_detected(band_left, band_right, detector_left, detector_right);
                summed_left += limited_left;
                summed_right += limited_right;
            }

            let (decoded_left, decoded_right) = match self.stereo_mode {
                StereoMode::LeftRight => (summed_left, summed_right),
                StereoMode::MidSide => (summed_left + summed_right, summed_left - summed_right),
            };

            left[frame] = decoded_left;
            right[frame] = decoded_right;
        }

        // The shared ditherer is a block stage; it still runs ahead of the
        // safety limiter in the chain.
        self.ditherer
            .process(&mut left[..frames], &mut right[..frames]);

        for frame in 0..frames {
            let (safe_left, safe_right) = self.safety.process_sample(left[frame], right[frame]);
            let mut out_left = safe_left * unity_trim;
            let mut out_right = safe_right * unity_trim;

            output_peak = output_peak.max(out_left.abs()).max(out_right.abs());

            let reconstructed = self
                .output_true_peak_left
                .push_max_abs(out_left)
                .max(self.output_true_peak_right.push_max_abs(out_right))
                .max(out_left.abs())
                .max(out_right.abs());
            if reconstructed > self.meter_true_peak {
                self.meter_true_peak = reconstructed;
            }

            self.momentary.process_sample(out_left, out_right);
            self.short_term.process_sample(out_left, out_right);
            self.integrated.process_sample(out_left, out_right);
            self.loudness_range.process_sample(out_left, out_right);

            // Delta listening is a monitoring mode, not a delivery mode: it
            // replaces the programme with exactly what the device removed, so
            // it deliberately does not respect the ceiling and is measured
            // after the meters above rather than before them.
            if self.delta_listen {
                out_left = self.dry_scratch_left[frame] - out_left;
                out_right = self.dry_scratch_right[frame] - out_right;
            }

            left[frame] = out_left;
            right[frame] = out_right;
        }

        let mut deepest_gain_reduction = 0.0_f32;
        for band in 0..bands {
            deepest_gain_reduction =
                deepest_gain_reduction.min(self.band_limiters[band].take_gr_db());
        }
        deepest_gain_reduction = deepest_gain_reduction.min(self.safety.take_gr_db());

        self.meter_gr_db = deepest_gain_reduction.min(self.meter_gr_db * METER_DECAY);
        self.meter_input_peak = input_peak.max(self.meter_input_peak * METER_DECAY);
        self.meter_output_peak = output_peak.max(self.meter_output_peak * METER_DECAY);
    }

    pub fn meters(&self) -> CrustMeters {
        let to_db = |linear: f32| {
            if linear > LINEAR_TO_DB_FLOOR {
                20.0 * linear.log10()
            } else {
                SILENCE_DB
            }
        };
        let true_peak_db = to_db(self.meter_true_peak);
        CrustMeters {
            gr_db: self.meter_gr_db,
            input_db: to_db(self.meter_input_peak),
            output_db: to_db(self.meter_output_peak),
            lufs_integrated: self.integrated.get_lufs(),
            lufs_short_term: self.short_term.get_lufs(),
            lufs_momentary: self.momentary.get_lufs(),
            lra: self.loudness_range.get_lra(),
            true_peak_max: true_peak_db,
            true_peak_exceeded: true_peak_db > self.ceiling_db,
            latency: self.latency_samples() as f32,
        }
    }
}
