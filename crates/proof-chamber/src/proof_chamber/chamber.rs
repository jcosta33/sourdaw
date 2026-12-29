//! ProofChamber state and its public parameter/constructor surface.

use crate::decay_eq::DecayRateEq;
use crate::early_reflections::EarlyReflections;
use crate::output_stage::OutputStage;
use crate::predelay_transition::PredelayTransition;

use super::primitives::{scale_delay, Allpass, DelayLine, OnePole};
use super::shimmer::{GranularShifter, SHIMMER_LEFT_SEED, SHIMMER_RIGHT_SEED};

// ---------------------------------------------------------------------------
// Reference delays at 29761 Hz (Dattorro Table 1)
// ---------------------------------------------------------------------------

pub(super) const REF_RATE: f32 = 29761.0;

// Input diffusers
const INPUT_DIFF_DELAYS: [usize; 4] = [142, 107, 379, 277];

// Left tank (nodes 23→39)
pub(super) const LEFT_MOD_AP_DELAY: usize = 672;
const LEFT_DELAY_1: usize = 4453;
const LEFT_AP_DELAY: usize = 1800;
const LEFT_DELAY_2: usize = 3720;

// Right tank (nodes 46→63)
pub(super) const RIGHT_MOD_AP_DELAY: usize = 908;
const RIGHT_DELAY_1: usize = 4217;
const RIGHT_AP_DELAY: usize = 2656;
const RIGHT_DELAY_2: usize = 3163;

// Modulation
const EXCURSION: f32 = 16.0; // peak excursion in samples at ref rate

/// How far `gravity` may tilt the tank allpass coefficient away from the
/// Dattorro-linked value, per unit of gravity.
///
/// Sized by its two hard constraints rather than by taste. The coefficient it
/// scales tops out at 0.50, so 0.30 puts the widest possible tank allpass gain
/// at `0.50 * 1.45 = 0.725` — comfortably inside the range a Schroeder allpass
/// is stable in, and in the same neighbourhood as the 0.70 the input diffusers
/// already run at. Shrinking it would make the control inaudible at the
/// extremes; growing it would push the tank towards unity gain, where it rings
/// rather than decays.
pub(super) const GRAVITY_TILT_SPAN: f32 = 0.30;

// Output taps (from the paper's Table 2)
// Left output taps: (delay_line_id, tap_position, sign)
// delay IDs: 0=left_delay1 (24→30), 1=left_ap (31→33), 2=left_delay2 (33→39)
//            3=right_delay1 (48→54), 4=right_ap (55→59), 5=right_delay2 (59→63)
const LEFT_TAPS: [(usize, usize, f32); 7] = [
    (3, 266, 0.6),   // +delay_48_54[266]
    (3, 2974, 0.6),  // +delay_48_54[2974]
    (4, 1913, -0.6), // -allpass_55_59[1913]
    (5, 1996, 0.6),  // +delay_59_63[1996]
    (0, 1990, -0.6), // -delay_24_30[1990]
    (1, 187, -0.6),  // -allpass_31_33[187]
    (2, 1066, -0.6), // -delay_33_39[1066]
];

const RIGHT_TAPS: [(usize, usize, f32); 7] = [
    (0, 353, 0.6),   // +delay_24_30[353]
    (0, 3627, 0.6),  // +delay_24_30[3627]
    (1, 1228, -0.6), // -allpass_31_33[1228]
    (2, 2673, 0.6),  // +delay_33_39[2673]
    (3, 2111, -0.6), // -delay_48_54[2111]
    (4, 335, -0.6),  // -allpass_55_59[335]
    (5, 121, -0.6),  // -delay_59_63[121]
];

// ---------------------------------------------------------------------------
// Dutch Oven — the main reverb engine
// ---------------------------------------------------------------------------

pub struct ProofChamber {
    pub(super) sample_rate: f32,

    // Parameters
    pub(super) mix: f32,
    pub(super) decay: f32,
    pub(super) damping: f32,
    predelay_ms: f32,
    size: f32,
    pub(super) mod_rate: f32,
    pub(super) mod_depth: f32,
    diffusion: f32,
    pub(super) freeze: bool,
    pub(super) shimmer: bool,
    pub(super) gravity: f32, // -1 to +1: negative = reverse swell, positive = normal
    pub(super) saturation_type: u8, // 0=tanh, 1=chebyshev, 2=hard clip
    pub(super) saturation_enabled: bool,
    /// 0 = all early reflections, 1 = all tank. Same meaning and same blend as
    /// `FdnReverb::early_late_balance`, so the shipped default of 0.4 sounds
    /// like the same control on both engines.
    pub(super) early_late_balance: f32,

    // Input section
    pub(super) bandwidth_filter: OnePole,
    pub(super) input_diffusers: [Allpass; 4],

    /// Early reflections, tapped off the pre-delayed input ahead of the tank.
    ///
    /// One instance, not the FDN's pair. The plate sums its input to mono
    /// before the pre-delay, so a second instance fed the same signal with the
    /// same tap table would produce a bit-identical second copy — twice the
    /// buffer and twice the tap sum for nothing. The stereo image of this
    /// engine comes from the tank's 14 output taps, which the blend leaves
    /// untouched.
    pub(super) early_reflections: EarlyReflections,

    // Pre-delay
    pub(super) predelay: DelayLine,
    pub(super) predelay_transition: PredelayTransition,

    // Tank — left half
    pub(super) left_mod_ap: DelayLine, // modulated allpass delay
    pub(super) left_mod_ap_gain: f32,
    pub(super) left_delay_1: DelayLine,
    pub(super) left_damp: OnePole,
    pub(super) left_ap: Allpass,
    pub(super) left_delay_2: DelayLine,

    // Tank — right half
    pub(super) right_mod_ap: DelayLine,
    pub(super) right_mod_ap_gain: f32,
    pub(super) right_delay_1: DelayLine,
    pub(super) right_damp: OnePole,
    pub(super) right_ap: Allpass,
    pub(super) right_delay_2: DelayLine,

    /// Decay Rate EQ, one instance per tank half.
    ///
    /// Two rather than one because the halves are separate filter states on
    /// separate signals; sharing an instance would cross-couple them through
    /// the biquad memories and collapse the stereo tank into something closer
    /// to mono.
    ///
    /// The base loop gain these are told is `decay * decay`, not `decay`. A
    /// signal entering the left half is multiplied by `decay` once inside that
    /// half and once more as it crosses into the right, so `decay^2` is the
    /// gain per EQ application — which is the quantity Jot's formula wants,
    /// since the stage is applied once per half-traversal. Getting this wrong
    /// would not break the sign or the shape of the control, only its scale,
    /// which is exactly the kind of error a render-delta guard passes.
    pub(super) decay_eq_left: DecayRateEq,
    pub(super) decay_eq_right: DecayRateEq,
    /// The `(per-half-traversal scalar gain, tank damping coefficient)` the two
    /// stages above were last designed for, so a per-block redesign only
    /// happens when one of them actually moved.
    ///
    /// Both, not just the gain: the tank's damper is inside the same loop, so
    /// the loop's per-pass loss is a function of frequency and `damping` moves
    /// it as surely as `decay` does.
    pub(super) decay_eq_base_gain: f32,
    pub(super) decay_eq_damping: f32,

    // Tank state (cross-feedback)
    pub(super) left_tank_output: f32,
    pub(super) right_tank_output: f32,

    // Modulation LFOs
    pub(super) lfo_phase_l: f32,
    pub(super) lfo_phase_r: f32,
    pub(super) excursion: f32,

    /// Wet-path tone and width. Shared with the FDN, spring and reverse
    /// engines since #1495's gap table — the same two filters and the same
    /// mid/side matrix this engine used to own alone.
    pub(super) output: OutputStage,

    // Shimmer. One shifter per tank half: a shifter holds a delay line of its
    // own history, so feeding one shifter both halves interleaves them a sample
    // at a time and every grain read lands on whichever half the jitter happens
    // to point at. What comes back from that is a scramble of two unrelated
    // signals, not either one of them transposed.
    pub(super) shimmer_left: GranularShifter,
    pub(super) shimmer_right: GranularShifter,

    // Parameter smoothing (30ms ramp to prevent clicks)
    pub(super) smooth_mix: f32,
    pub(super) smooth_decay: f32,
    pub(super) smooth_coeff: f32, // one-pole smoothing coefficient

    // Scaled delay lengths (for output tapping)
    pub(super) scaled_delays: [usize; 6], // [left_d1, left_ap, left_d2, right_d1, right_ap, right_d2]
    pub(super) scaled_taps_l: [(usize, usize, f32); 7],
    pub(super) scaled_taps_r: [(usize, usize, f32); 7],
}

impl ProofChamber {
    pub fn new(sample_rate: f32) -> Self {
        let s = |d: usize| scale_delay(d, sample_rate);

        let scaled_left_mod =
            s(LEFT_MOD_AP_DELAY) + (EXCURSION * sample_rate / REF_RATE) as usize + 2;
        let scaled_right_mod =
            s(RIGHT_MOD_AP_DELAY) + (EXCURSION * sample_rate / REF_RATE) as usize + 2;

        let left_d1_len = s(LEFT_DELAY_1);
        let left_ap_len = s(LEFT_AP_DELAY);
        let left_d2_len = s(LEFT_DELAY_2);
        let right_d1_len = s(RIGHT_DELAY_1);
        let right_ap_len = s(RIGHT_AP_DELAY);
        let right_d2_len = s(RIGHT_DELAY_2);

        let scaled_delays = [
            left_d1_len,
            left_ap_len,
            left_d2_len,
            right_d1_len,
            right_ap_len,
            right_d2_len,
        ];

        // Scale output taps
        let scale_taps = |taps: &[(usize, usize, f32); 7]| -> [(usize, usize, f32); 7] {
            let mut out = [(0usize, 0usize, 0.0f32); 7];
            for i in 0..7 {
                out[i] = (taps[i].0, s(taps[i].1), taps[i].2);
            }
            out
        };

        let excursion = EXCURSION * sample_rate / REF_RATE;
        let predelay_max = (sample_rate * 0.5) as usize; // 500ms max

        Self {
            sample_rate,
            mix: 0.3,
            decay: 0.5,
            // Dattorro's Table 1 gives 0.0005 here, and 0.0005 is what this
            // engine shipped. The transcription was not the error — the row is
            //
            //     damping = 0.0005    High-frequency damping; no damping = 0.0
            //
            // so 0.0005 is the paper's own recommended value, sitting just off
            // the neutral extreme its annotation names. What is wrong is
            // shipping the paper's value as a *product* default.
            //
            // Three reasons, none of them about the paper:
            //
            // * It contradicted its own reset target and the module default.
            //   Two declarations said 0.3 — `DEFAULT_PARAMS.damping` and the
            //   Damp knob's `defaultValue` — while `addDevice` pushed the
            //   descriptor's 0.0005 to the engine. The knob's *readout* is not
            //   part of that disagreement and an earlier revision of this
            //   comment said it was: it displays the stored value through
            //   `Math.round(v * 100)`, so an old device read "0%" and agreed
            //   with the engine. That agreement is what made this invisible —
            //   0.0005 and a true zero are the same three characters on screen.
            // * It is off the control's grid. The knob is `step={0.001}`, so
            //   the reset target above was the only way back to 0.0005 and it
            //   pointed somewhere else; once the user touched Damp, the value
            //   their device booted at was unreachable.
            // * It does not sound like a plate. In this file's `OnePole` that
            //   coefficient removes 0.0087 dB at Nyquist; measured on an
            //   impulse at mix 1, the 6-12 kHz band came out +0.21 dB *above*
            //   400-1200 Hz 1.5-3.0 s into the tail. A plate that gets brighter
            //   as it decays is a ringing tank. 0.3 puts the corner at 10.6 kHz
            //   and the same measurement at -8.45 dB.
            //
            // #1546 has the EMT 140 TS target; the rendered figures are pinned
            // in `tests/plate_default_damping.rs`, and the peer defaults — with
            // the layer named for each, because library and application
            // disagree in at least two of them — are in `fdn.rs` beside the
            // FDN's own damping literal. For this algorithm the nearest
            // reference point is Faust's `dm.dattorro_rev_demo`, which ships its
            // Damping slider at 0.625: the demo application built on the same
            // paper defaults to more than double 0.3. That cuts against 0.3
            // being too dark, not for it.
            damping: 0.3,
            predelay_ms: 15.0,
            size: 0.75,
            mod_rate: 1.0,
            mod_depth: 0.3,
            // 0.75, matching the diffusers below: they are seeded at exactly
            // the `set_param` formula's output at this value (`d1 = 0.750 *
            // diffusion`, `d2 = 0.625 * diffusion`), so an untouched engine
            // renders its documented default. That is the #4430 invariant,
            // restored by the render-preserving arm: the field, the descriptor
            // default and the seeded gains must all say the same thing, because
            // `addDevice` replays the descriptor's stored value into a new
            // engine, so a default that names different gains than the
            // constructor seeds would be a default the engine never boots into.
            diffusion: 0.75,
            freeze: false,
            shimmer: false,
            gravity: 0.5,
            saturation_type: 0,
            saturation_enabled: false,
            early_late_balance: 0.4,

            // Stays at Dattorro's `bandwidth = 0.9995`, and deliberately, even
            // though the coefficient below is numerically the same 0.0005 the
            // damping seed had before #1546 moved it. The two lines look like
            // one mistake and are not:
            //
            // * **Topology.** `left_damp`/`right_damp` sit inside the tank's
            //   recirculating path, so their coefficient compounds once per
            //   circulation — hundreds of times across a three-second tail.
            //   This filter sits on the input, ahead of the diffusers, with no
            //   feedback around it, and is applied exactly once per sample.
            //   Its entire authority is its response at Nyquist,
            //   20*log10(0.9995/1.0005) = -0.0087 dB. The same number in the
            //   two positions is not the same amount of filtering.
            // * **No contradicted claim.** `damping` contradicted its own reset
            //   target and the module default — the Damp knob's `defaultValue`
            //   and `DEFAULT_PARAMS.damping`, both 0.3 — and that contradiction
            //   is what made it a defect rather than a preference. `bandwidth`
            //   has no reset target, no module default, no descriptor entry, no
            //   `set_param` arm and no control, so there is nothing for it to
            //   contradict. The user-facing treble control on this path is the
            //   output stage's 12 kHz `high_cut`.
            //
            // The paper does **not** separate the two, and an earlier revision
            // of this comment claimed it did. Table 1 reads
            //
            //     bandwidth = 0.9995  High-frequency attenuation on input;
            //                         full bandwidth = 0.9999999
            //     damping   = 0.0005  High-frequency damping; no damping = 0.0
            //
            // — both rows list a near-neutral value and name their own neutral
            // extreme, and §1.3.5 gives both filters the same recommended range
            // 0.0 to 0.9999999. Neither literal is "the paper's bypass". The
            // split above rests on topology and on which of the two contradicts
            // something the product says, and it does not need the paper's help.
            //
            // The `tests` module at the foot of this file measures this
            // filter's coefficient on the *running* engine — after a render,
            // and after every advertised parameter has been driven across its
            // range — and reds if it ever acquires enough authority for the
            // reasoning above to stop holding.
            bandwidth_filter: OnePole::new(1.0 - 0.9995), // bandwidth=0.9995
            // Seeded at the `set_param` diffusion formula's output at the
            // declared default 0.75 (`0.750 * 0.75` and `0.625 * 0.75`), not
            // at the formula's raw coefficients, so the constructor's render
            // is the diffusion=0.75 render.
            input_diffusers: [
                Allpass::new(s(INPUT_DIFF_DELAYS[0]), 0.5625),
                Allpass::new(s(INPUT_DIFF_DELAYS[1]), 0.5625),
                Allpass::new(s(INPUT_DIFF_DELAYS[2]), 0.46875),
                Allpass::new(s(INPUT_DIFF_DELAYS[3]), 0.46875),
            ],

            predelay: DelayLine::new(predelay_max),
            predelay_transition: PredelayTransition::new(
                ((15.0 / 1000.0) * sample_rate) as usize,
                sample_rate,
            ),

            // Seeded at 0.75 to match `self.size = 0.75` and the Dutch Oven
            // plate default, so an untouched plate renders the room size it
            // reports.
            early_reflections: EarlyReflections::new(sample_rate, 0.75),

            left_mod_ap: DelayLine::new(scaled_left_mod),
            left_mod_ap_gain: -0.70,
            left_delay_1: DelayLine::new(left_d1_len),
            // Seeded to match `damping` above, though `process()` overwrites
            // both tank damp coefficients from `self.damping` at the top of
            // every block, so these two literals never survive the first
            // render. They are kept in step so that reading the constructor
            // does not suggest a different tank than the one that runs.
            left_damp: OnePole::new(0.3),
            left_ap: Allpass::new(left_ap_len, 0.50),
            left_delay_2: DelayLine::new(left_d2_len),

            right_mod_ap: DelayLine::new(scaled_right_mod),
            right_mod_ap_gain: -0.70,
            right_delay_1: DelayLine::new(right_d1_len),
            right_damp: OnePole::new(0.3),
            right_ap: Allpass::new(right_ap_len, 0.50),
            right_delay_2: DelayLine::new(right_d2_len),

            // Seeded flat; `process` hands both stages the tank's real
            // frequency-dependent per-pass magnitude before the first sample,
            // and the sentinels below force that on the first block.
            decay_eq_left: DecayRateEq::new(sample_rate, 1.0),
            decay_eq_right: DecayRateEq::new(sample_rate, 1.0),
            decay_eq_base_gain: f32::NAN,
            decay_eq_damping: f32::NAN,

            left_tank_output: 0.0,
            right_tank_output: 0.0,

            lfo_phase_l: 0.0,
            lfo_phase_r: 0.25, // quadrature

            excursion,

            output: OutputStage::new(sample_rate),

            shimmer_left: GranularShifter::new(sample_rate, SHIMMER_LEFT_SEED),
            shimmer_right: GranularShifter::new(sample_rate, SHIMMER_RIGHT_SEED),

            smooth_mix: 0.3,
            smooth_decay: 0.5,
            smooth_coeff: 1.0 - (-1.0 / (0.030 * sample_rate)).exp(), // 30ms ramp

            scaled_delays,
            scaled_taps_l: scale_taps(&LEFT_TAPS),
            scaled_taps_r: scale_taps(&RIGHT_TAPS),
        }
    }

    /// Return to the state `new` leaves behind, reusing every delay line, the
    /// pre-delay buffer, the early-reflection buffer and the two grain buffers
    /// already allocated.
    ///
    /// Selecting an algorithm is audio-thread work, so the engine that becomes
    /// active is reset here instead of being rebuilt (#3307). Every value below
    /// is the constructor's — read the reasoning for each one there, beside the
    /// literal it belongs to — and
    /// `tests/engine_reset_is_factory_fresh.rs` renders a driven-then-reset
    /// plate against a fresh one so the two cannot drift apart.
    ///
    /// `scaled_delays`, `scaled_taps_l`, `scaled_taps_r` and `excursion` are
    /// absent because they are functions of the sample rate alone and no
    /// `set_param` arm or render step writes them: they still hold what the
    /// constructor computed.
    pub fn reset(&mut self) {
        let sample_rate = self.sample_rate;

        self.mix = 0.3;
        self.decay = 0.5;
        self.damping = 0.3;
        self.predelay_ms = 15.0;
        self.size = 0.75;
        self.mod_rate = 1.0;
        self.mod_depth = 0.3;
        self.diffusion = 0.75;
        self.freeze = false;
        self.shimmer = false;
        self.gravity = 0.5;
        self.saturation_type = 0;
        self.saturation_enabled = false;
        self.early_late_balance = 0.4;

        self.bandwidth_filter = OnePole::new(1.0 - 0.9995);
        // The constructor's seeds: the diffusion formula's output at the
        // declared default 0.75. See the `input_diffusers` note there.
        self.input_diffusers[0].reset(0.5625);
        self.input_diffusers[1].reset(0.5625);
        self.input_diffusers[2].reset(0.46875);
        self.input_diffusers[3].reset(0.46875);

        self.early_reflections.reset(sample_rate, 0.75);

        self.predelay.reset();
        self.predelay_transition =
            PredelayTransition::new(((15.0 / 1000.0) * sample_rate) as usize, sample_rate);

        self.left_mod_ap.reset();
        self.left_mod_ap_gain = -0.70;
        self.left_delay_1.reset();
        self.left_damp = OnePole::new(0.3);
        self.left_ap.reset(0.50);
        self.left_delay_2.reset();

        self.right_mod_ap.reset();
        self.right_mod_ap_gain = -0.70;
        self.right_delay_1.reset();
        self.right_damp = OnePole::new(0.3);
        self.right_ap.reset(0.50);
        self.right_delay_2.reset();

        // Arrays and scalars only, so rebuilding the two stages frees nothing
        // and allocates nothing. The sentinels below force `process` to design
        // them against the real tank loss on the first block, exactly as they
        // do for a fresh engine.
        self.decay_eq_left = DecayRateEq::new(sample_rate, 1.0);
        self.decay_eq_right = DecayRateEq::new(sample_rate, 1.0);
        self.decay_eq_base_gain = f32::NAN;
        self.decay_eq_damping = f32::NAN;

        self.left_tank_output = 0.0;
        self.right_tank_output = 0.0;

        self.lfo_phase_l = 0.0;
        self.lfo_phase_r = 0.25;

        self.output.reset();

        self.shimmer_left.reset(sample_rate, SHIMMER_LEFT_SEED);
        self.shimmer_right.reset(sample_rate, SHIMMER_RIGHT_SEED);

        self.smooth_mix = 0.3;
        self.smooth_decay = 0.5;
        self.smooth_coeff = 1.0 - (-1.0 / (0.030 * sample_rate)).exp();
    }

    // Param-name arms here restate the wire vocabulary daw-dsp owns in
    // `crates/daw-dsp/src/params.rs` (this crate cannot depend on that one);
    // keep the names in step with it.
    pub fn set_param(&mut self, name: &str, value: f32) {
        // The shared wet-path stage owns the two tone ids, and reports whether
        // it took the write rather than swallowing everything.
        if self.output.set_param(name, value) {
            return;
        }

        match name {
            // `width` stays an engine-level arm: the matrix only means
            // something on an engine whose wet path has two different channels.
            "width" => self.output.set_width(value),
            "mix" => self.mix = value.clamp(0.0, 1.0),
            "decay" => self.decay = value.clamp(0.0, 0.9999),
            "damping" => self.damping = value.clamp(0.0, 0.9999),
            "predelay" => {
                self.predelay_ms = value.clamp(0.0, 500.0);
                let delay =
                    (((value / 1000.0) * self.sample_rate) as usize).min(self.predelay.len - 1);
                self.predelay_transition.set(delay);
            }
            "size" => {
                let clamped = value.clamp(0.0, 1.0);
                self.size = clamped;
                // Reflection spacing follows room size, exactly as it does on
                // the FDN (`fdn.rs`, the same arm). The plate's *tank* delays
                // still do not scale with Size — they are fixed at Dattorro's
                // Table 1 lengths — so Size remains partly inert on this
                // engine. That is a separate defect from this one and needs
                // the tank rebuilt against a maximum length, not a wire.
                self.early_reflections
                    .update_room_size(self.sample_rate, clamped);
            }
            "mod_rate" => self.mod_rate = value.clamp(0.1, 5.0),
            "mod_depth" => self.mod_depth = value.clamp(0.0, 1.0),
            "diffusion" => {
                // The clamped value, not the raw one. Out-of-range writes used to
                // derive the diffuser gains from the raw argument while the stored
                // field claimed the clamp held, pushing the allpass gains past the
                // declared 0..1 range, the same defect class the output stage's
                // cutoffs already fixed.
                let clamped = value.clamp(0.0, 1.0);
                self.diffusion = clamped;
                let d1 = 0.750 * clamped;
                let d2 = 0.625 * clamped;
                self.input_diffusers[0].gain = d1;
                self.input_diffusers[1].gain = d1;
                self.input_diffusers[2].gain = d2;
                self.input_diffusers[3].gain = d2;
            }
            "freeze" => {
                self.freeze = value > 0.5;
            }
            "shimmer" => {
                self.shimmer = value > 0.5;
            }
            "shimmer_amount" => {
                self.shimmer_left.amount = value.clamp(0.0, 1.0);
                self.shimmer_right.amount = value.clamp(0.0, 1.0);
            }
            "shimmer_pitch" => {
                let ratio = if value < 0.5 { 1.5 } else { 2.0 }; // fifth or octave
                self.shimmer_left.pitch_ratio = ratio;
                self.shimmer_right.pitch_ratio = ratio;
            }
            "gravity" => self.gravity = value.clamp(-1.0, 1.0),
            // Same name, same range and the same blend as `FdnReverb`. The
            // panel has always sent this and the plate has always dropped it,
            // which mattered more here than anywhere else: plate is the
            // default algorithm.
            "early_late" => self.early_late_balance = value.clamp(0.0, 1.0),
            "saturation" => self.saturation_enabled = value > 0.5,
            "saturation_type" => self.saturation_type = (value as u8).min(2),
            // Decay Rate EQ. Applied to both tank halves, because a curve that
            // shaped only one half would also be a stereo image control.
            //
            // The six literals are spelled out rather than matched by prefix
            // because `descriptorEngineParamWeld.spec.ts` reads the arm names
            // out of this file to decide which engines answer to which id, and
            // a prefix match is invisible to it.
            "decay_eq_0" | "decay_eq_1" | "decay_eq_2" | "decay_eq_3" | "decay_eq_4"
            | "decay_eq_5" => {
                let clamped = value.clamp(0.25, 4.0);
                if let Some(band) = crate::decay_eq::band_index_for_name(name) {
                    self.decay_eq_left.set_band_multiplier(band, clamped);
                    self.decay_eq_right.set_band_multiplier(band, clamped);
                }
            }
            "density" => {
                // Density controls inter-delay mixing (diffusion in the tank).
                // Higher density = more cross-coupling between tank halves.
                let d = value.clamp(0.0, 1.0);
                self.left_mod_ap_gain = -0.70 * d;
                self.right_mod_ap_gain = -0.70 * d;
            }
            _ => {}
        }
    }

    pub fn param_names(&self) -> Vec<&str> {
        vec![
            "mix",
            "decay",
            "damping",
            "predelay",
            "size",
            "mod_rate",
            "mod_depth",
            "diffusion",
            "high_cut",
            "low_cut",
            "width",
            "freeze",
            "shimmer",
            "shimmer_amount",
            "shimmer_pitch",
            "gravity",
            "saturation",
            "saturation_type",
            "density",
            "early_late",
        ]
        .into_iter()
        .chain(crate::decay_eq::PARAM_NAMES)
        .collect()
    }
}
