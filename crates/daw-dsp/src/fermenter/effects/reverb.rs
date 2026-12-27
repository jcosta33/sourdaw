//! Feedback-delay-network and plate reverbs.

use crate::primitives::flush_denormal;

// ── FDN Reverb ─────────────────────────────────────────────────────────────

/// Feedback Delay Network reverb — 4 delay lines with Hadamard mixing matrix.
/// Produces denser, more diffuse reverb than the plate algorithm.
pub struct FdnReverb {
    delays: [Vec<f32>; 4],
    write_pos: [usize; 4],
    feedback: [f32; 4], // one-pole filter states for damping
    damping: f32,
    decay: f32,
    mix: f32,
}

// Prime-length delay times in samples at 44100Hz (avoid metallic modes)
const FDN_DELAY_LENGTHS_44K: [usize; 4] = [1087, 1283, 1531, 1811];

impl FdnReverb {
    pub fn new(sample_rate: f32) -> Self {
        let ratio = sample_rate / 44100.0;
        let delays = [
            vec![0.0f32; (FDN_DELAY_LENGTHS_44K[0] as f32 * ratio) as usize],
            vec![0.0f32; (FDN_DELAY_LENGTHS_44K[1] as f32 * ratio) as usize],
            vec![0.0f32; (FDN_DELAY_LENGTHS_44K[2] as f32 * ratio) as usize],
            vec![0.0f32; (FDN_DELAY_LENGTHS_44K[3] as f32 * ratio) as usize],
        ];
        Self {
            delays,
            write_pos: [0; 4],
            feedback: [0.0; 4],
            damping: 0.5,
            decay: 0.5,
            mix: 0.0,
        }
    }

    /// Conservative interval before energy can traverse the complete FDN topology.
    pub fn max_tail_gap_samples(&self) -> u64 {
        self.delays.iter().map(|delay| delay.len() as u64).sum()
    }

    pub fn set_params(&mut self, decay: f32, mix: f32, damping: f32) {
        self.decay = decay.clamp(0.0, 0.99);
        self.mix = mix.clamp(0.0, 1.0);
        self.damping = damping.clamp(0.0, 0.99);
    }

    pub fn process(&mut self, in_l: f32, in_r: f32) -> (f32, f32) {
        if self.mix < 0.001 {
            return (in_l, in_r);
        }

        // Read from delay lines
        let mut taps = [0.0f32; 4];
        for (i, tap) in taps.iter_mut().enumerate() {
            *tap = self.delays[i][self.write_pos[i]];
        }

        // Hadamard-like mixing matrix (orthogonal, unitary)
        // H = 0.5 * [[1,1,1,1],[1,-1,1,-1],[1,1,-1,-1],[1,-1,-1,1]]
        let mixed = [
            0.5 * (taps[0] + taps[1] + taps[2] + taps[3]),
            0.5 * (taps[0] - taps[1] + taps[2] - taps[3]),
            0.5 * (taps[0] + taps[1] - taps[2] - taps[3]),
            0.5 * (taps[0] - taps[1] - taps[2] + taps[3]),
        ];

        // Apply damping (one-pole lowpass) and decay, write back
        let input_l = in_l * 0.25;
        let input_r = in_r * 0.25;
        let inputs = [input_l, input_r, input_l, input_r];

        for i in 0..4 {
            // DSP-2: the tank feedback state decays toward zero once input stops.
            let damped = flush_denormal(
                self.feedback[i] + (1.0 - self.damping) * (mixed[i] - self.feedback[i]),
            );
            self.feedback[i] = damped;
            let len = self.delays[i].len();
            self.delays[i][self.write_pos[i]] = inputs[i] + damped * self.decay;
            self.write_pos[i] = (self.write_pos[i] + 1) % len;
        }

        // Output: mix wet (taps 0+2 for L, 1+3 for R)
        let wet_l = (taps[0] + taps[2]) * 0.5;
        let wet_r = (taps[1] + taps[3]) * 0.5;

        (
            in_l * (1.0 - self.mix) + wet_l * self.mix,
            in_r * (1.0 - self.mix) + wet_r * self.mix,
        )
    }
}

// ── Plate Reverb ───────────────────────────────────────────────────────────

// Simplified Dattorro plate reverb.
// Based on Jon Dattorro's "Effect Design Part 1" (JAES, 1997).
// Canonical base sample rate: 29761 Hz — all delay lengths scale proportionally.

const BASE_SR: f32 = 29761.0;

// Pre-delay lengths (samples at 29761 Hz)
const APF1_LEN: usize = 142;
const APF2_LEN: usize = 107;
const APF3_LEN: usize = 379;
const APF4_LEN: usize = 277;

// Tank delay lengths
const DELAY1_LEN: usize = 672;
const DELAY2_LEN: usize = 1800;
const DELAY3_LEN: usize = 908;
const DELAY4_LEN: usize = 2656;

// Allpass decay coefficients
const APF_COEFF: f32 = 0.7;
const DECAY: f32 = 0.5;

/// Ring buffer for the plate's allpasses and tank delays.
///
/// `read`/`write` are **not** an ordering-neutral pair, and every past bug in
/// this shape came from assuming they were. `write` post-increments, so
/// `write_pos` always sits one slot *past* the newest sample, and `read`
/// counts back from that cursor rather than from the newest sample. The same
/// `read(d)` therefore means two different things depending on when it runs:
///
/// - called **before** `write` in the same step it yields `x[n - d]` — a true
///   `d`-sample delay, where `x[n]` is the sample about to be stored;
/// - called **after** `write` it yields `x[n - d + 1]` — one sample short.
///
/// Issue #1574 was exactly that: four tank sites called `read` after `write`
/// while the four allpasses called it before, so the tanks circulated on
/// periods one sample shorter than the constants they were named for.
/// Rather than document the hazard and leave it reachable, the two orderings
/// callers actually need are sealed into `tick` and `allpass` below, both of
/// which read before they write. Keep it that way: `read` and `write` have no
/// production call sites outside this `impl` — only the test that pins the
/// cursor semantics calls them directly — and a new one would be free to pick
/// the wrong order again.
///
/// Note for anyone generalising from this: `bacteria/chorus.rs:12` declares a
/// second struct also named `DelayLine`, with the same post-incrementing
/// cursor, whose callers write *then* read. It is correct because its `read`
/// carries the compensating `- 1.0` that this one must not have. Two
/// same-named types wanting opposite orderings is exactly how this class of
/// bug travels; check which one you are holding before copying either.
pub(super) struct DelayLine {
    buffer: Vec<f32>,
    write_pos: usize,
}

impl DelayLine {
    pub(super) fn new(max_len: usize) -> Self {
        Self {
            buffer: vec![0.0; max_len.max(1)],
            write_pos: 0,
        }
    }

    /// Sample `delay` steps behind the write cursor. Read before `write`.
    #[inline]
    pub(super) fn read(&self, delay: usize) -> f32 {
        let len = self.buffer.len();
        let idx = (self.write_pos + len - delay.min(len - 1)) % len;
        self.buffer[idx]
    }

    #[inline]
    pub(super) fn write(&mut self, sample: f32) {
        self.buffer[self.write_pos] = sample;
        self.write_pos = (self.write_pos + 1) % self.buffer.len();
    }

    /// One step of a plain delay line: emit the sample stored `delay` steps
    /// ago, then store `input`. Buffers are allocated at `delay + 1`, so the
    /// slot being read is never the slot being written.
    #[inline]
    pub(super) fn tick(&mut self, input: f32, delay: usize) -> f32 {
        let delayed = self.read(delay);
        self.write(input);
        delayed
    }

    /// One step of a Schroeder allpass built on this line.
    #[inline]
    pub(super) fn allpass(&mut self, input: f32, delay: usize, coeff: f32) -> f32 {
        let delayed = self.read(delay);
        let output = -coeff * input + delayed;
        self.write(input + coeff * output);
        output
    }
}

pub struct PlateReverb {
    // Input diffusion allpasses
    apf1: DelayLine,
    apf2: DelayLine,
    apf3: DelayLine,
    apf4: DelayLine,
    // Tank delays
    del1: DelayLine,
    del2: DelayLine,
    del3: DelayLine,
    del4: DelayLine,
    // Scaled delay lengths for current sample rate
    pub(super) apf1_len: usize,
    pub(super) apf2_len: usize,
    pub(super) apf3_len: usize,
    pub(super) apf4_len: usize,
    pub(super) del1_len: usize,
    pub(super) del2_len: usize,
    pub(super) del3_len: usize,
    pub(super) del4_len: usize,
    // Tank state
    tank_l: f32,
    tank_r: f32,
    decay: f32,
    mix: f32,
    damping: f32,
    damp_state_l: f32,
    damp_state_r: f32,
}

impl PlateReverb {
    pub fn new(sample_rate: f32) -> Self {
        let scale = sample_rate / BASE_SR;
        let s = |base: usize| -> usize { (base as f32 * scale).round() as usize };

        Self {
            apf1: DelayLine::new(s(APF1_LEN) + 1),
            apf2: DelayLine::new(s(APF2_LEN) + 1),
            apf3: DelayLine::new(s(APF3_LEN) + 1),
            apf4: DelayLine::new(s(APF4_LEN) + 1),
            del1: DelayLine::new(s(DELAY1_LEN) + 1),
            del2: DelayLine::new(s(DELAY2_LEN) + 1),
            del3: DelayLine::new(s(DELAY3_LEN) + 1),
            del4: DelayLine::new(s(DELAY4_LEN) + 1),
            apf1_len: s(APF1_LEN),
            apf2_len: s(APF2_LEN),
            apf3_len: s(APF3_LEN),
            apf4_len: s(APF4_LEN),
            del1_len: s(DELAY1_LEN),
            del2_len: s(DELAY2_LEN),
            del3_len: s(DELAY3_LEN),
            del4_len: s(DELAY4_LEN),
            tank_l: 0.0,
            tank_r: 0.0,
            decay: DECAY,
            mix: 0.3,
            damping: 0.5,
            damp_state_l: 0.0,
            damp_state_r: 0.0,
        }
    }

    /// Conservative interval before energy can traverse the complete plate topology.
    pub fn max_tail_gap_samples(&self) -> u64 {
        [
            self.apf1_len,
            self.apf2_len,
            self.apf3_len,
            self.apf4_len,
            self.del1_len,
            self.del2_len,
            self.del3_len,
            self.del4_len,
        ]
        .into_iter()
        .map(|length| length as u64)
        .sum()
    }

    pub fn set_params(&mut self, decay: f32, mix: f32, damping: f32) {
        self.decay = decay.clamp(0.0, 0.99);
        self.mix = mix.clamp(0.0, 1.0);
        self.damping = damping.clamp(0.0, 0.99);
    }

    /// Process stereo input, return (left, right) with reverb mixed in.
    #[inline]
    pub fn process(&mut self, left: f32, right: f32) -> (f32, f32) {
        let input = (left + right) * 0.5;

        // Input diffusion
        let d1 = self.apf1.allpass(input, self.apf1_len, APF_COEFF);
        let d2 = self.apf2.allpass(d1, self.apf2_len, APF_COEFF);

        // Tank left
        let in_l = d2 + self.tank_r * self.decay;
        let t1 = self.apf3.allpass(in_l, self.apf3_len, -self.decay);
        let t2 = self.del1.tick(t1, self.del1_len);
        // Damping (one-pole lowpass)
        // DSP-2: the tank damping state decays toward zero once the tank empties.
        self.damp_state_l =
            flush_denormal(t2 * (1.0 - self.damping) + self.damp_state_l * self.damping);
        let feedback_l = self.damp_state_l * self.decay;
        self.tank_l = self.del2.tick(feedback_l, self.del2_len);

        // Tank right
        let in_r = d2 + self.tank_l * self.decay;
        let t3 = self.apf4.allpass(in_r, self.apf4_len, -self.decay);
        let t4 = self.del3.tick(t3, self.del3_len);
        // Damping (one-pole lowpass)
        // DSP-2: the tank damping state decays toward zero once the tank empties.
        self.damp_state_r =
            flush_denormal(t4 * (1.0 - self.damping) + self.damp_state_r * self.damping);
        let feedback_r = self.damp_state_r * self.decay;
        self.tank_r = self.del4.tick(feedback_r, self.del4_len);

        // Mix dry/wet
        let wet_l = self.tank_l;
        let wet_r = self.tank_r;
        let dry = 1.0 - self.mix;
        (
            left * dry + wet_l * self.mix,
            right * dry + wet_r * self.mix,
        )
    }
}
