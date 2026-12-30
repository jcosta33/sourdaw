use super::super::types::AdsrParams;

// ---------------------------------------------------------------------------
// ADSR envelope
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvelopeStage {
    Idle,
    Attack,
    Decay,
    Sustain,
    Release,
}

#[derive(Debug, Clone)]
pub struct AdsrEnvelope {
    pub(super) stage: EnvelopeStage,
    level: f32,
    attack_rate: f32,
    decay_rate: f32,
    /// Distance still to fall in the Decay stage, multiplied in isolation.
    ///
    /// Computing the decay as `sustain + (level - sustain) * rate` rounds the
    /// sum at the *sustain's* magnitude, so once the gap's own step
    /// `gap * (1 - rate)` drops under half an ULP of that sum — around gap
    /// 0.25 for a 0.5 sustain — the level freezes above sustain and the stage
    /// never reaches Sustain. Multiplying the gap alone rounds at the gap's
    /// own magnitude, where a sub-1.0 multiplier always progresses (the same
    /// property the capped Release multiplier relies on), so any finite
    /// authored decay falls the whole way to the settle threshold (#1891).
    decay_gap: f32,
    sustain_level: f32,
    release_rate: f32,
    sample_rate: f32,
}

/// Per-sample increment for the envelope's linear Attack ramp.
///
/// The floor is the whole point and mirrors [`crossfade_rate_for`](super::transitions::crossfade_rate_for) exactly
/// (#1891, same arithmetic fault #1863 fixed for the legato ramp): `tick`
/// accumulates this into an `f32` `level`, and an `f32` add is a no-op once
/// the addend falls below half the accumulator's ULP — 2.98e-8 near 1.0. The
/// raw `1 / (attack * sample_rate)` crosses that line past ~700 s at 48 kHz,
/// and the Attack macro multiplies the authored time by up to four, so a
/// 175 s authored attack can already produce a stalled ramp. A stalled Attack
/// never reaches 1.0, so the stage never advances, the voice is held, and the
/// note stays inaudible for as long as the stream plays. Nothing reclaims the
/// voice — the sample is still playing, unlike the stalled-Release case where
/// the stream runs dry.
///
/// `f32::EPSILON` caps the ramp at ~175 s at 48 kHz, the same deliberately
/// round tradeoff `crossfade_rate_for` records: only a value the arithmetic
/// cannot express at all is bent, and it is bent to the longest attack that
/// still completes rather than rejected.
///
/// Audio-thread safe: arithmetic only.
#[inline]
fn attack_rate_for(attack_secs: f32, sample_rate: f32) -> f32 {
    let samples = (attack_secs * sample_rate).max(1.0);
    (1.0 / samples).max(f32::EPSILON)
}

/// Per-sample multiplier for the exponential Decay and Release stages.
///
/// `(-1/(time*sample_rate)).exp()` rounds to exactly `1.0` in `f32` once the
/// exponent falls below half an ULP — past ~700 s — and `level *= 1.0` then
/// never moves: a Release stage that rings forever, or a Decay that never
/// reaches its sustain. Capping at one ULP below 1.0 keeps the stage falling
/// geometrically for any finite authored time, so both always terminate; the
/// cap only engages where the honest value is indistinguishable from 1.0.
///
/// Audio-thread safe: arithmetic only.
#[inline]
fn exponential_rate_for(time_secs: f32, sample_rate: f32) -> f32 {
    let exact = (-1.0 / (time_secs * sample_rate).max(1.0)).exp();
    exact.min(1.0 - f32::EPSILON)
}

impl AdsrEnvelope {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            stage: EnvelopeStage::Idle,
            level: 0.0,
            attack_rate: 0.0,
            decay_rate: 0.0,
            decay_gap: 0.0,
            sustain_level: 1.0,
            release_rate: 0.0,
            sample_rate,
        }
    }

    pub fn configure(&mut self, params: &AdsrParams) {
        self.attack_rate = if params.attack > 0.001 {
            attack_rate_for(params.attack, self.sample_rate)
        } else {
            1.0 // instant
        };
        self.decay_rate = if params.decay > 0.001 {
            exponential_rate_for(params.decay, self.sample_rate)
        } else {
            0.0
        };
        self.sustain_level = params.sustain;
        self.release_rate = if params.release > 0.001 {
            exponential_rate_for(params.release, self.sample_rate)
        } else {
            0.0
        };
        // A reconfiguration mid-Decay recomputes the gap from the falling
        // level against the new sustain, so the fall continues from where the
        // voice is; an unconditional `1 - sustain` reset here would snap a
        // falling voice back toward full scale. Before Decay is ever entered
        // the other branch holds the distance a fresh attack will fall, so
        // entering Decay needs no special first step.
        self.decay_gap = if self.stage == EnvelopeStage::Decay {
            (self.level - self.sustain_level).max(0.0)
        } else {
            (1.0 - self.sustain_level).max(0.0)
        };
    }

    pub fn trigger(&mut self) {
        self.stage = EnvelopeStage::Attack;
        self.level = 0.0;
    }

    pub fn release(&mut self) {
        if self.stage != EnvelopeStage::Idle {
            self.stage = EnvelopeStage::Release;
        }
    }

    #[inline]
    pub fn tick(&mut self) -> f32 {
        match self.stage {
            EnvelopeStage::Idle => 0.0,
            EnvelopeStage::Attack => {
                self.level += self.attack_rate;
                if self.level >= 1.0 {
                    self.level = 1.0;
                    self.stage = EnvelopeStage::Decay;
                }
                self.level
            }
            EnvelopeStage::Decay => {
                // The gap falls in isolation — see `decay_gap` for why the
                // gap must not be re-summed against the sustain per step.
                self.decay_gap *= self.decay_rate;
                if self.decay_gap.abs() < 0.001 {
                    self.decay_gap = 0.0;
                    self.level = self.sustain_level;
                    self.stage = EnvelopeStage::Sustain;
                } else {
                    self.level = self.sustain_level + self.decay_gap;
                }
                self.level
            }
            EnvelopeStage::Sustain => self.level,
            EnvelopeStage::Release => {
                self.level *= self.release_rate;
                if self.level < 1e-5 {
                    self.level = 0.0;
                    self.stage = EnvelopeStage::Idle;
                }
                self.level
            }
        }
    }

    pub fn is_active(&self) -> bool {
        self.stage != EnvelopeStage::Idle
    }

    pub fn is_releasing(&self) -> bool {
        self.stage == EnvelopeStage::Release
    }

    pub fn current_level(&self) -> f32 {
        self.level
    }
}
