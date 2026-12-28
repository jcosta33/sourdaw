//! Voice allocation and sample playback.
//!
//! Voices are pooled and recycled. Each voice renders one sample with
//! cubic Hermite interpolation, per-voice amplitude envelope, and
//! optional loop crossfading. Voice stealing prioritizes: release tails
//! past audibility → lowest energy → oldest.

use super::humanize::NoteHumanization;
use super::mic::MAX_MIC_POSITIONS;
use super::types::*;
use super::zone::SamplePool;
use crate::primitives::db_to_linear;

// ---------------------------------------------------------------------------
// Cubic Hermite interpolation (default realtime quality)
// ---------------------------------------------------------------------------

/// 4-point cubic Hermite interpolation.
/// Good HF response, stable — the default for levain sample playback.
#[inline]
fn cubic_hermite(y0: f32, y1: f32, y2: f32, y3: f32, t: f32) -> f32 {
    let c0 = y1;
    let c1 = 0.5 * (y2 - y0);
    let c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
    let c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    ((c3 * t + c2) * t + c1) * t + c0
}

/// Source frames consumed per output frame: the sample's decoded rate over the
/// engine's output rate. One source frame per output frame is correct only when
/// the two rates match; a 44.1 kHz recording answered one frame at a time by a
/// 48 kHz engine finishes in 0.91875x its authored time and plays ~8.8% sharp.
/// A missing or degenerate rate pair falls back to 1.0 — the identity that
/// keeps a voice silent-free rather than inventing a ratio nothing measured.
#[inline]
fn playback_rate_ratio(source_rate: f32, output_rate: f32) -> f64 {
    if source_rate > 0.0 && output_rate > 0.0 {
        f64::from(source_rate) / f64::from(output_rate)
    } else {
        1.0
    }
}

// ---------------------------------------------------------------------------
// One-pole smoother
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
pub struct OnePoleSmoother {
    pub current: f32,
    pub target: f32,
    alpha: f32,
    tau_seconds: f32,
    sample_rate: f32,
}

impl OnePoleSmoother {
    pub fn new(initial: f32, tau: f32, sample_rate: f32) -> Self {
        let mut smoother = Self {
            current: initial,
            target: initial,
            alpha: 1.0,
            tau_seconds: tau,
            sample_rate,
        };
        smoother.set_time_constant(tau);
        smoother
    }

    pub(super) fn set_time_constant(&mut self, tau: f32) {
        self.tau_seconds = tau;
        self.alpha = self.frame_alpha(1);
    }

    #[inline]
    pub fn set_target(&mut self, value: f32) {
        self.target = value;
    }

    #[inline]
    pub fn tick(&mut self) -> f32 {
        self.current += self.alpha * (self.target - self.current);
        self.current
    }

    #[inline]
    fn frame_alpha(&self, frames: usize) -> f32 {
        if self.tau_seconds > 0.0 {
            1.0 - (-(frames as f32) / (self.tau_seconds * self.sample_rate)).exp()
        } else {
            1.0
        }
    }

    /// Advance over `frames` rendered samples of a constant target and return
    /// the new value.
    ///
    /// `tick` is the one-sample step for a per-sample caller (the voice
    /// amplitude smoother). A control-rate caller that holds this smoother
    /// across a block advances by the frames that block renders: the exact
    /// one-pole step over `frames` samples is
    /// `1 - exp(-frames / (tau * sample_rate))`, so the state after the same
    /// elapsed time is the same however the span is split into blocks.
    #[inline]
    pub fn advance(&mut self, frames: usize) -> f32 {
        if frames == 0 {
            return self.current;
        }
        let alpha = self.frame_alpha(frames);
        self.current += alpha * (self.target - self.current);
        self.current
    }

    /// The value `frames` samples after `start` moving toward `target`,
    /// without changing this smoother's state.
    pub fn value_after(&self, start: f32, target: f32, frames: usize) -> f32 {
        if frames == 0 {
            return start;
        }
        start + self.frame_alpha(frames) * (target - start)
    }

    pub fn snap(&mut self, value: f32) {
        self.current = value;
        self.target = value;
    }
}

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
    stage: EnvelopeStage,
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
/// The floor is the whole point and mirrors [`crossfade_rate_for`] exactly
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

// ---------------------------------------------------------------------------
// Sample playback state
// ---------------------------------------------------------------------------

/// Playback state for a single sample stream within a voice.
#[derive(Debug, Clone)]
pub struct SamplePlayback {
    pub sample_id: SampleId,
    pub root_key: u8,
    pub tune_cents: i16,
    pub start: u32,
    pub end: u32,
    pub loop_mode: LoopMode,
    pub loop_start: u32,
    pub loop_end: u32,
    pub loop_crossfade: u32,
    /// Current fractional position in the sample.
    pub position: f64,
    /// Effective playback speed ratio used by `read_sample` — equal to
    /// `base_speed` multiplied by any active pitch modulation (vibrato).
    pub speed: f64,
    /// Un-modulated playback speed for the note's pitch correction. Held
    /// separately so vibrato can modulate `speed` per block without losing
    /// the original note-vs-root-key transposition.
    pub base_speed: f64,
    pub active: bool,
    pub gain: f32,
}

impl SamplePlayback {
    pub fn new() -> Self {
        Self {
            sample_id: 0,
            root_key: 60,
            tune_cents: 0,
            start: 0,
            end: 0,
            loop_mode: LoopMode::NoLoop,
            loop_start: 0,
            loop_end: 0,
            loop_crossfade: 0,
            position: 0.0,
            speed: 1.0,
            base_speed: 1.0,
            active: false,
            gain: 1.0,
        }
    }

    /// Apply a pitch modulation in semitones (typically vibrato). The
    /// effective `speed` is recomputed once per block by the engine; the
    /// hot-path `read_sample` is unchanged. `0` semitones is the no-op
    /// case and skips the `exp2`.
    #[inline]
    pub fn apply_pitch_mod(&mut self, semitones: f32) {
        if semitones.abs() < 1e-5 {
            self.speed = self.base_speed;
        } else {
            self.speed = self.base_speed * (semitones as f64 / 12.0).exp2();
        }
    }

    /// Configure playback from a zone's sample ref for a given MIDI note.
    /// If `pool` is provided, resolves end=0 to the actual sample frame count.
    /// `output_rate` is the engine's output rate; the speed folds in the
    /// sample's own decoded rate against it so pitch and duration survive a
    /// rate change (issue #3715).
    pub fn configure_with_pool(
        &mut self,
        sample: &SampleRef,
        midi_note: u8,
        gain: f32,
        pool: &SamplePool,
        output_rate: f32,
    ) {
        self.sample_id = sample.sample_id;
        self.root_key = sample.root_key;
        self.tune_cents = sample.tune_cents;
        self.start = sample.start;
        // Resolve end=0 to actual sample length.
        self.end = if sample.end == 0 {
            pool.get(sample.sample_id)
                .map(|e| e.frame_count)
                .unwrap_or(0)
        } else {
            sample.end
        };
        self.loop_mode = sample.loop_mode;
        self.loop_start = sample.loop_start;
        self.loop_end = sample.loop_end;
        self.loop_crossfade = sample.loop_crossfade;
        self.position = sample.start as f64;
        self.gain = gain;
        self.active = true;

        // Compute playback speed for pitch correction, times the rate
        // conversion. Every stream — primary, legato crossfade, dynamic
        // layer — configures through here, so the ratio cannot be routed
        // around.
        let source_rate = pool
            .get(sample.sample_id)
            .map(|e| e.sample_rate)
            .unwrap_or(output_rate);
        let semitone_diff =
            midi_note as f64 - sample.root_key as f64 + sample.tune_cents as f64 / 100.0;
        self.base_speed =
            (semitone_diff / 12.0).exp2() * playback_rate_ratio(source_rate, output_rate);
        self.speed = self.base_speed;
    }

    /// Leave a sustain loop and let whatever remains of the recording play
    /// out once.
    ///
    /// SFZ names the two loop behaviours separately, and this engine's forward
    /// loop is the second of them. Under `loop_continuous` "the loop repeats if
    /// the loop end is reached during the release phase"; under `loop_sustain`
    /// the player "plays the loop while the note is held" and "during the
    /// release phase, there's no looping" — playback runs on from wherever the
    /// playhead is to the end of the sample, and whichever of the release
    /// envelope or the sample data ends first ends the note. Every Levain bank
    /// in this repo loops the *whole* sustain recording (`loopStart` 0,
    /// `loopEnd` = frame count) with a zero-frame seam crossfade, so a release
    /// that kept looping wraps the playhead straight back onto that
    /// recording's own attack transient underneath the release fade.
    ///
    /// Audio-thread safe: field writes only.
    #[inline]
    pub fn exit_loop(&mut self) {
        if self.loop_mode == LoopMode::NoLoop {
            return;
        }
        self.loop_mode = LoopMode::NoLoop;
        // Defensive, and narrower than it looks. `NoLoop` only ever ends a
        // stream by reaching `end`, so a backwards playhead would never end.
        // A `PingPong` reflection is the only thing that makes `speed`
        // negative, and for `playback` and `crossfade_playback` this flip is
        // redundant: `update_vibrato_block` runs for every active voice at the
        // top of every block and calls `apply_pitch_mod`, which reassigns
        // `speed` from the always-positive `base_speed` before any tick reads
        // it. `layer_secondary` now rides the same modulation (#4843), so the
        // flip is redundant there too. No shipped bank uses
        // `pingpong` — the 18 banks here declare only `forward` and `none` —
        // but the manifest schema and the worklet both accept it.
        if self.speed < 0.0 {
            self.speed = -self.speed;
        }
    }

    /// Place the playhead at `position`, folded into this stream's own range.
    ///
    /// Used by crossfade legato to start the incoming zone where the outgoing
    /// voice already is, rather than at the zone's first frame. `position` is
    /// in frames of *this* stream:
    /// wherever the held note had got to, the slurred note is at least that
    /// far past its own recorded onset, so the transition adds no second
    /// attack. Positions past the end fold back into the loop when there is
    /// one; a target zone that does not loop is a short or percussive
    /// articulation, where re-articulating from the start is the correct
    /// reading of a slur into it.
    ///
    /// Known limit of the fold: sustain lengths vary widely inside one bank —
    /// flute runs 5.99 s against violin's 15-16 s — so an outgoing playhead
    /// past the incoming zone's length is routine, and `p % L` then lands
    /// somewhere unrelated to where the player was, including the recording's
    /// own frame 0. It never sounds *worse* than the retrigger this replaces
    /// and costs nothing to compute, but it is arbitrary rather than musical.
    /// Matching the elapsed *fraction* of each recording, or clamping into the
    /// last loop iteration, would both be defensible; neither is implemented
    /// here because no shipped bank has a recorded interval sample to compare
    /// either against.
    #[inline]
    pub fn seek_to(&mut self, position: f64) {
        let start = self.start as f64;
        let end = self.end as f64;
        if end <= start || position <= start {
            self.position = start;
            return;
        }
        if position < end {
            self.position = position;
            return;
        }

        let loop_start = self.loop_start as f64;
        let loop_end = self.loop_end as f64;
        let loop_span = loop_end - loop_start;
        if self.loop_mode != LoopMode::NoLoop && loop_span > 0.0 {
            self.position = loop_start + (position - loop_start) % loop_span;
            return;
        }
        self.position = start;
    }

    /// Read one sample with cubic Hermite interpolation.
    #[inline]
    pub fn read_sample(&mut self, pool: &SamplePool) -> f32 {
        if !self.active {
            return 0.0;
        }

        let entry = match pool.get(self.sample_id) {
            Some(e) => e,
            None => {
                self.active = false;
                return 0.0;
            }
        };

        let data = &entry.data;
        let channels = entry.channels as usize;
        let frame_count = entry.frame_count as usize;

        // Get integer and fractional parts of position.
        let pos_floor = self.position as usize;
        let frac = (self.position - pos_floor as f64) as f32;

        // Read 4 samples for cubic Hermite (mono, channel 0).
        let get = |frame: usize| -> f32 {
            if frame < frame_count {
                data[frame * channels]
            } else {
                0.0
            }
        };

        let y0 = if pos_floor == 0 {
            get(0)
        } else {
            get(pos_floor - 1)
        };
        let y1 = get(pos_floor);
        let y2 = get(pos_floor + 1);
        let y3 = get(pos_floor + 2);

        let mut sample = cubic_hermite(y0, y1, y2, y3, frac);

        // Linear loop-seam crossfade (audit F14): as playback approaches
        // `loop_end` inside the fade window of a forward loop, blend against
        // the material one loop length behind the playhead — the frames
        // leading into `loop_start`. The shadow ends exactly on `loop_start`
        // as the playhead reaches the seam, so the wrap lands on
        // already-matched audio. (Blending against `loop_start + offset`
        // instead ends the fade on an arbitrary interior frame and clicks
        // even on loops that were clean.) The fade consumes pre-roll — the
        // frames before `loop_start` — so its span shrinks to the pre-roll
        // available past the zone's start, and to the loop length; a loop
        // with no pre-roll plays unfaded rather than blending against
        // unrelated audio.
        if self.loop_mode == LoopMode::Forward
            && self.loop_crossfade > 0
            && self.loop_end > self.loop_start
        {
            let loop_length = self.loop_end - self.loop_start;
            let preroll = self.loop_start.saturating_sub(self.start);
            let span = self.loop_crossfade.min(loop_length).min(preroll);
            let crossfade_start = self.loop_end - span;
            if span > 0
                && pos_floor >= crossfade_start as usize
                && pos_floor < self.loop_end as usize
            {
                let progress =
                    ((pos_floor as u32 - crossfade_start) as f32 / span as f32).clamp(0.0, 1.0);
                let shadow_frame = pos_floor - loop_length as usize;
                let shadow = get(shadow_frame);
                // Linear, not equal-power: tail and shadow are the same
                // sustained material a loop length apart — highly correlated —
                // and an equal-power fade of correlated signals bulges +3 dB
                // mid-window on every pass. Linear sums identical streams back
                // to the original exactly.
                sample = sample * (1.0 - progress) + shadow * progress;
            }
        }

        // Advance position.
        self.position += self.speed;

        // Handle looping.
        match self.loop_mode {
            LoopMode::NoLoop => {
                if self.position >= self.end as f64 {
                    self.active = false;
                }
            }
            LoopMode::Forward => {
                if self.position >= self.loop_end as f64 {
                    let loop_len = (self.loop_end - self.loop_start) as f64;
                    if loop_len > 0.0 {
                        self.position = self.loop_start as f64
                            + (self.position - self.loop_end as f64) % loop_len;
                    }
                }
            }
            LoopMode::PingPong => {
                let loop_len = (self.loop_end - self.loop_start) as f64;
                if loop_len > 0.0 && self.position >= self.loop_end as f64 {
                    // Reflect: reverse direction conceptually.
                    self.position = self.loop_end as f64 - (self.position - self.loop_end as f64);
                    self.speed = -self.speed;
                } else if self.position < self.loop_start as f64 && self.speed < 0.0 {
                    self.position =
                        self.loop_start as f64 + (self.loop_start as f64 - self.position);
                    self.speed = -self.speed;
                }
            }
        }

        sample * self.gain
    }
}

impl Default for SamplePlayback {
    fn default() -> Self {
        Self::new()
    }
}

// ---------------------------------------------------------------------------
// Levain voice
// ---------------------------------------------------------------------------

/// Per-sample increment for a crossfade that must span `crossfade_time_secs`.
///
/// The lower bound is the whole point. `tick` advances the crossfade by
/// accumulating this into an `f32` in `[0, 1)`, and an `f32` add is a no-op
/// once the addend falls below half the accumulator's ULP — which near 1.0 is
/// 2.98e-8. A rate under that stalls the ramp *permanently*: the voice stays
/// `crossfading`, never reaches its own zone at full level, and never runs the
/// completion branch that frees `crossfade_playback`. Measured on this code:
/// 300 s completes, 1000 s stops dead at `crossfade_amount == 0.5`, 3000 s at
/// 0.125, 10000 s at 0.0625.
///
/// `f32::EPSILON` (1.19e-7) is the floor. It is deliberately one binade above
/// the tightest correct bound rather than at it: the largest ULP in `[0, 1)`
/// is 5.96e-8, so `2^-24` (EPSILON/2) is the smallest increment that still
/// advances the accumulator everywhere, and EPSILON is twice that. The factor
/// of two buys nothing musical and costs nothing — it caps a crossfade at
/// ~175 s at 48 kHz instead of ~350 s, and every legato time this engine
/// produces on its own is between 20 ms and 150 ms — so the rounder constant
/// wins over the tighter one.
///
/// That ceiling is a representability limit, not a musical opinion. Only a
/// value the arithmetic cannot express at all is bent, and it is bent to the
/// longest fade that still completes rather than rejected.
///
/// Reachable from bank data: `crossfadeOutMs` is validated only as a
/// non-negative finite `f32`, so a manifest may legitimately carry `1e9`.
///
/// Audio-thread safe: arithmetic only.
#[inline]
pub(super) fn crossfade_rate_for(crossfade_time_secs: f32, sample_rate: f32) -> f32 {
    let samples = (crossfade_time_secs * sample_rate).max(1.0);
    (1.0 / samples).max(f32::EPSILON)
}

/// The MIDI note-on a voice is triggered with.
#[derive(Debug, Clone, Copy)]
pub struct NoteOnEvent {
    pub note: u8,
    pub channel: u8,
    pub velocity: u8,
}

impl NoteOnEvent {
    pub const fn new(note: u8, channel: u8, velocity: u8) -> Self {
        Self {
            note,
            channel,
            velocity,
        }
    }
}

/// One note's zone on every loaded mic position.
///
/// Mic positions are phase-locked recordings of the same performance, so a
/// note plays every loaded position together. A position with no zone for the
/// note contributes silence. The lead zone — the first loaded position that
/// has one — supplies the note's envelope and identity. Construction refuses
/// a note no loaded position covers, so a voice is only ever triggered with
/// something to play.
#[derive(Debug, Clone, Copy)]
pub struct NoteZones {
    zones: [Option<Zone>; MAX_MIC_POSITIONS],
    mic_count: usize,
    lead_mic: usize,
    lead: Zone,
}

impl NoteZones {
    /// `zones[mic]` is that position's zone for the note; positions at or past
    /// `mic_count` are not loaded and are ignored. `None` when no loaded
    /// position has a zone.
    pub fn new(zones: [Option<Zone>; MAX_MIC_POSITIONS], mic_count: usize) -> Option<Self> {
        let mic_count = mic_count.min(MAX_MIC_POSITIONS);
        let (lead_mic, lead) = zones[..mic_count]
            .iter()
            .enumerate()
            .find_map(|(mic, zone)| zone.map(|zone| (mic, zone)))?;
        let mut loaded = [None; MAX_MIC_POSITIONS];
        loaded[..mic_count].copy_from_slice(&zones[..mic_count]);
        Some(Self {
            zones: loaded,
            mic_count,
            lead_mic,
            lead,
        })
    }

    /// A one-position note: `zone` alone, on mic 0.
    #[cfg(test)]
    pub(crate) fn single(zone: Zone) -> Self {
        let mut zones = [None; MAX_MIC_POSITIONS];
        zones[0] = Some(zone);
        Self {
            zones,
            mic_count: 1,
            lead_mic: 0,
            lead: zone,
        }
    }

    /// Number of loaded mic positions.
    #[inline]
    pub fn mic_count(&self) -> usize {
        self.mic_count
    }

    /// The zone position `mic` plays for this note, if it has one.
    #[inline]
    pub fn zone(&self, mic: usize) -> Option<&Zone> {
        self.zones.get(mic).and_then(Option::as_ref)
    }

    /// The zone that supplies the note's envelope and identity.
    #[inline]
    pub fn lead(&self) -> &Zone {
        &self.lead
    }
}

#[derive(Clone, Copy, Default, PartialEq)]
pub(super) struct VibratoSettings {
    pub depth_cents: f32,
    pub rate_hz: f32,
    pub onset_delay: f32,
}

#[derive(Default)]
struct VibratoProjection {
    start_phase: f32,
    frames: usize,
    rate: f32,
    semitones: f32,
}

fn advance_vibrato_phase(phase: f32, rate: f32, frames: usize, sample_rate: f32) -> f32 {
    let mut phase = phase + rate * (frames as f32) / sample_rate;
    if phase >= 1.0 {
        phase -= phase.floor();
    }
    phase
}

/// A single levain voice that renders one active note.
/// Heavier than a synth voice: reads one stream per loaded mic position,
/// crossfades dynamic layers, and runs a per-voice envelope. Every mic
/// position of a note shares that envelope, gain, pitch modulation and
/// lifetime, so the positions start, bend, release and are stolen together.
pub struct LevainVoice {
    pub active: bool,
    pub note: u8,
    /// MIDI channel this voice was triggered on — half of the per-note
    /// expression address (audit MD-2). Under MPE each note owns its own
    /// member channel, so two voices at one pitch are told apart by it.
    pub channel: u8,
    /// True from trigger until release. A voice whose release tail is still
    /// audible stays `active` but is no longer `held`, so a same-pitch
    /// retrigger cannot bend the note the player already let go.
    pub held: bool,
    pub velocity: u8,
    pub age: u32,
    /// Energy estimate (RMS over last N samples) for voice stealing.
    pub energy: f32,
    pub energy_decay: f32,

    /// Primary sample playback stream per mic position (current
    /// articulation). Only the first `mic_count` are in use.
    pub playback: [SamplePlayback; MAX_MIC_POSITIONS],
    /// Secondary stream per mic position for legato transitions (true-legato
    /// transition sample), a synthetic-glide outgoing zone, or a steal
    /// de-click fade.
    pub crossfade_playback: [SamplePlayback; MAX_MIC_POSITIONS],
    /// Crossfade progress (0.0 = fully primary, 1.0 = fully secondary).
    pub crossfade_amount: f32,
    pub crossfade_rate: f32,
    pub crossfading: bool,
    pub steal_crossfading: bool,
    /// True while `crossfading` hands a recorded legato transition over to
    /// the incoming sustain, as opposed to a synthetic glide or a voice-steal
    /// de-click. Only then do the per-position fades below drive the mix.
    legato_transition_crossfading: bool,
    /// Per-position progress out of its recorded transition (0.0 = the
    /// transition recording, 1.0 = its own sustain) and that ramp's increment.
    /// An authored hand-over time is per recording, so two positions can
    /// finish at different moments.
    legato_transition_amount: [f32; MAX_MIC_POSITIONS],
    legato_transition_rate: [f32; MAX_MIC_POSITIONS],
    /// Which positions are currently crossfading out of a recording. A
    /// position with no transition is false and sounds its sustain at full
    /// weight, rather than borrowing another position's recording or being
    /// muted by a shared fade.
    legato_transition_active: [bool; MAX_MIC_POSITIONS],

    /// Third stream per mic position for the CC1 mod-wheel dynamic-layer
    /// crossfade, distinct from `crossfade_playback` (owned by legato) so the
    /// two features never fight over one stream slot. Attached for the life
    /// of a note whenever its trigger velocity landed near the boundary
    /// between two authored dynamic layers.
    pub layer_secondary: [SamplePlayback; MAX_MIC_POSITIONS],
    /// Outgoing dynamic layer during a legato crossfade. It keeps the old
    /// primary's partner and old CC1 weights alive for the glide so a
    /// velocity-pair change fades the whole old output into the whole new
    /// output instead of dropping the outgoing layer on the first sample.
    layer_crossfade_playback: [SamplePlayback; MAX_MIC_POSITIONS],
    layer_crossfade_gain_primary: [f32; MAX_MIC_POSITIONS],
    layer_crossfade_gain_secondary: [f32; MAX_MIC_POSITIONS],
    /// Which positions have a dynamic layer attached. A position without one
    /// keeps its primary stream at full weight.
    layer_attached: [bool; MAX_MIC_POSITIONS],
    /// Whether any position has a dynamic layer attached.
    pub layer_active: bool,
    /// CC1 blend weights per mic position for the primary zone and the
    /// attached dynamic layer above.
    layer_gain_primary: [f32; MAX_MIC_POSITIONS],
    layer_gain_secondary: [f32; MAX_MIC_POSITIONS],
    /// Normalized velocity-range centre of each position's primary zone and
    /// attached dynamic layer; the centres order the two streams on the CC1
    /// axis.
    layer_primary_center: [f32; MAX_MIC_POSITIONS],
    layer_secondary_center: [f32; MAX_MIC_POSITIONS],

    /// Amplitude envelope.
    pub amp_env: AdsrEnvelope,
    /// The zone's own amplitude envelope, held unmodified so the Attack and
    /// Release macros re-derive from the patch every time rather than
    /// compounding their scaling onto an already-scaled envelope.
    amp_env_patch: AdsrParams,
    /// Current Attack/Release macro scaling. Kept per voice so a macro moved
    /// mid-note reaches the note that is sounding, not only the next one.
    envelope_scaling: EnvelopeScaling,

    /// Per-voice gain (from velocity, expression, humanization).
    pub gain: OnePoleSmoother,

    /// Articulation ID this voice was triggered with.
    pub articulation: ArticulationId,

    /// Zone ID of the lead mic position's zone.
    pub zone_id: ZoneId,

    /// Loaded mic positions this voice renders.
    mic_count: usize,
    /// The mic position whose zone supplied the envelope.
    lead_mic: usize,

    /// Time since note-on (in samples) for legato detection.
    pub samples_since_on: u32,

    /// Per-voice vibrato phase in [0, 1). Initialised from the per-note
    /// humanization at trigger time so each voice in a section has an
    /// independent vibrato cycle (spec §4.2 ensemble decorrelation).
    pub vibrato_phase: f32,
    /// Per-voice vibrato rate scale (around 1.0). Lets each voice's
    /// vibrato run at a slightly different rate, which prevents the
    /// "machine vibrato" lock-step a section of voices would otherwise
    /// produce.
    pub vibrato_rate_scale: f32,
    /// Per-voice vibrato depth scale (around 1.0), from the per-note
    /// humanization: players dig into vibrato differently.
    pub vibrato_depth_scale: f32,
    vibrato_projection: VibratoProjection,
    /// Per-note humanized tuning offset in semitones, applied through the
    /// same pitch-modulation slot as vibrato and MPE bend so the three sum
    /// instead of fighting over `speed`.
    humanize_tune_semitones: f32,
    /// Samples to hold this voice silent before its attack begins — the
    /// humanized timing offset. A stolen predecessor's de-click fade still
    /// runs while the count drains (see `tick`).
    pending_samples: u32,
    realism_attack_pending: bool,

    // MPE per-note expression (audit MD-2). Held for the note's lifetime and
    // read at block rate (bend, pressure) or per sample (slide tilt). Neutral
    // defaults are the identity, so an unexpressive note is bit-unchanged.
    /// Member-channel pitch bend in semitones, summed with vibrato.
    pub expr_bend_semitones: f32,
    /// Channel pressure 0..1, scaling the voice gain on top of velocity.
    pub expr_pressure: f32,
    /// Timbre / CC74 slide, bipolar -1..1 with 0 neutral, driving the tilt.
    pub expr_slide: f32,
    /// Voice gain before pressure is applied, so pressure is re-derivable.
    base_gain: f32,
    /// One-pole state of the timbre tilt filter per mic position (audit MD-2).
    tilt_lp: [f32; MAX_MIC_POSITIONS],
    /// Tilt one-pole coefficient for a ~1.2 kHz split, fixed at construction.
    tilt_coeff: f32,
    pub sample_rate: f32,
}

/// Where a zone's velocity layer sits on the normalized CC1 dynamic axis: the
/// midpoint of its authored velocity range.
fn velocity_layer_center(vel: VelRange) -> f32 {
    (vel.lo as f32 + vel.hi as f32) * 0.5 / 127.0
}

impl LevainVoice {
    pub fn new(sample_rate: f32) -> Self {
        let energy_decay = (-1.0 / (0.022675 * sample_rate)).exp();
        Self {
            active: false,
            note: 0,
            channel: 0,
            held: false,
            velocity: 0,
            age: 0,
            energy: 0.0,
            energy_decay,
            playback: std::array::from_fn(|_| SamplePlayback::new()),
            crossfade_playback: std::array::from_fn(|_| SamplePlayback::new()),
            crossfade_amount: 0.0,
            crossfade_rate: 0.0,
            crossfading: false,
            steal_crossfading: false,
            legato_transition_crossfading: false,
            legato_transition_amount: [0.0; MAX_MIC_POSITIONS],
            legato_transition_rate: [0.0; MAX_MIC_POSITIONS],
            legato_transition_active: [false; MAX_MIC_POSITIONS],
            layer_secondary: std::array::from_fn(|_| SamplePlayback::new()),
            layer_crossfade_playback: std::array::from_fn(|_| SamplePlayback::new()),
            layer_crossfade_gain_primary: [1.0; MAX_MIC_POSITIONS],
            layer_crossfade_gain_secondary: [0.0; MAX_MIC_POSITIONS],
            layer_attached: [false; MAX_MIC_POSITIONS],
            layer_active: false,
            layer_gain_primary: [1.0; MAX_MIC_POSITIONS],
            layer_gain_secondary: [0.0; MAX_MIC_POSITIONS],
            layer_primary_center: [0.0; MAX_MIC_POSITIONS],
            layer_secondary_center: [0.0; MAX_MIC_POSITIONS],
            amp_env: AdsrEnvelope::new(sample_rate),
            amp_env_patch: AdsrParams::default(),
            envelope_scaling: EnvelopeScaling::IDENTITY,
            gain: OnePoleSmoother::new(1.0, 0.01, sample_rate),
            articulation: 0,
            zone_id: 0,
            mic_count: 0,
            lead_mic: 0,
            samples_since_on: 0,
            vibrato_phase: 0.0,
            vibrato_rate_scale: 1.0,
            vibrato_depth_scale: 1.0,
            vibrato_projection: VibratoProjection::default(),
            humanize_tune_semitones: 0.0,
            pending_samples: 0,
            realism_attack_pending: false,
            expr_bend_semitones: 0.0,
            expr_pressure: 0.0,
            expr_slide: 0.0,
            base_gain: 1.0,
            tilt_lp: [0.0; MAX_MIC_POSITIONS],
            tilt_coeff: 1.0 - (-std::f32::consts::TAU * 1200.0 / sample_rate.max(1.0)).exp(),
            sample_rate,
        }
    }

    /// Trigger this voice with a note's zone on every loaded mic position.
    /// Resolves end=0 to actual sample length.
    pub fn trigger(
        &mut self,
        event: NoteOnEvent,
        zones: &NoteZones,
        articulation: ArticulationId,
        gain: f32,
        pool: &SamplePool,
    ) {
        let NoteOnEvent {
            note,
            channel,
            velocity,
        } = event;
        // Replacing an unheard incoming attack must not cut the earlier
        // recording whose de-click fade still occupies the outgoing streams.
        let keep_stolen_tail = self.steal_crossfading && self.delayed_attack_is_pending();
        self.cancel_pending_attack();
        self.legato_transition_crossfading = false;
        self.legato_transition_amount = [0.0; MAX_MIC_POSITIONS];
        self.legato_transition_rate = [0.0; MAX_MIC_POSITIONS];
        self.legato_transition_active = [false; MAX_MIC_POSITIONS];
        let was_sounding = self.active
            && self.any_primary_active()
            && (self.amp_env.current_level() * self.gain.current > 1e-4);

        if was_sounding {
            // Declick fade when stealing a sounding voice:
            // Move previous playback streams to the crossfade slots with their
            // effective gain, and fade them out over 1 ms so the transition
            // does not click.
            let old_gain_factor = self.amp_env.current_level() * self.gain.current;
            for (outgoing, sounding) in self.crossfade_playback.iter_mut().zip(&self.playback) {
                *outgoing = sounding.clone();
                outgoing.gain = sounding.gain * old_gain_factor;
            }
            self.crossfade_amount = 0.0;
            self.crossfade_rate = crossfade_rate_for(0.001, self.sample_rate);
            self.crossfading = true;
            self.steal_crossfading = true;
        } else if !keep_stolen_tail {
            self.crossfading = false;
            self.steal_crossfading = false;
            self.crossfade_amount = 0.0;
            for outgoing in self.crossfade_playback.iter_mut() {
                outgoing.active = false;
            }
        }

        let lead = zones.lead();
        self.active = true;
        self.note = note;
        self.channel = channel;
        self.held = true;
        self.velocity = velocity;
        self.age = 0;
        self.energy = 0.0;
        self.articulation = articulation;
        self.zone_id = lead.id;
        self.mic_count = zones.mic_count();
        self.lead_mic = zones.lead_mic;
        self.samples_since_on = 0;

        for (mic, playback) in self.playback.iter_mut().enumerate() {
            match zones.zone(mic) {
                Some(zone) => playback.configure_with_pool(
                    &zone.sample,
                    note,
                    db_to_linear(zone.gain_db),
                    pool,
                    self.sample_rate,
                ),
                None => playback.active = false,
            }
        }
        self.clear_dynamic_layer();
        self.clear_layer_crossfade();

        self.amp_env_patch = lead.amp_env;
        self.amp_env
            .configure(&self.envelope_scaling.apply(&lead.amp_env));
        self.amp_env.trigger();
        // A fresh note starts from neutral expression; the controller's opening
        // bend/pressure/timbre arrives as its own expression message.
        self.expr_bend_semitones = 0.0;
        self.expr_pressure = 0.0;
        self.expr_slide = 0.0;
        self.tilt_lp = [0.0; MAX_MIC_POSITIONS];
        self.base_gain = gain;
        self.gain.snap(gain);
    }

    /// Apply the per-note humanization the engine generated for this
    /// trigger. Every field the `Humanize` knob scales is consumed here or at
    /// the engine's gain/vibrato-phase sites: the timing offset holds the
    /// voice silent, the tuning offset rides the pitch-modulation slot, the
    /// vibrato depth scale narrows or widens this player's vibrato, and the
    /// start offset skips a few frames into the lead recording so round-robin
    /// repeats don't re-attack on the identical waveform frame. Other mic
    /// positions skip the same recorded time at their own decoded rates.
    pub fn apply_note_humanization(
        &mut self,
        humanize: &NoteHumanization,
        sample_rate: f32,
        pool: &SamplePool,
    ) {
        self.pending_samples = if humanize.timing_offset > 0.0 && sample_rate > 0.0 {
            (humanize.timing_offset * sample_rate).round() as u32
        } else {
            0
        };
        self.humanize_tune_semitones = humanize.tuning_cents / 100.0;
        self.vibrato_depth_scale = humanize.vibrato_depth_scale;
        // The generated offset is in lead-source frames, preserving the
        // single-mic law. Convert that one elapsed time for each decoded mic
        // rate; pitch modulation must not affect a recording-time offset.
        let lead_rate = pool
            .get(self.playback[self.lead_mic].sample_id)
            .map_or(sample_rate, |sample| sample.sample_rate);
        for playback in self.playback.iter_mut() {
            if !playback.active {
                continue;
            }
            let source_rate = pool
                .get(playback.sample_id)
                .map_or(sample_rate, |sample| sample.sample_rate);
            playback.position +=
                f64::from(humanize.start_offset) * f64::from(source_rate) / f64::from(lead_rate);
        }
    }

    /// Hold this voice's attack a further `samples` past whatever delay its
    /// humanization already set, so an ensemble onset offset and a humanize
    /// offset add rather than replace one another.
    pub fn delay_onset(&mut self, samples: u32) {
        self.pending_samples = self.pending_samples.saturating_add(samples);
    }

    pub fn cancel_pending_attack(&mut self) {
        self.pending_samples = 0;
        self.realism_attack_pending = false;
    }

    pub fn defer_realism_attack(&mut self) {
        self.realism_attack_pending = true;
    }

    pub fn take_realism_attack(&mut self) -> bool {
        if !self.active || !self.held || self.pending_samples > 0 || !self.realism_attack_pending {
            return false;
        }
        self.realism_attack_pending = false;
        true
    }

    pub fn attack_is_pending(&self) -> bool {
        self.pending_samples > 0 || self.realism_attack_pending
    }

    /// A queued zero-delay realism callback can still join a queued slur.
    /// Once a delay has drained its last silent frame, the callback remains
    /// pending until the incoming sample actually starts on the next tick.
    pub fn delayed_attack_is_pending(&self) -> bool {
        self.pending_samples > 0 || (self.realism_attack_pending && self.samples_since_on > 0)
    }

    pub fn is_sounding(&self) -> bool {
        self.active && ((self.pending_samples == 0 && self.amp_env.is_active()) || self.crossfading)
    }

    /// Point this voice at a new Attack/Release macro scaling. A sounding voice
    /// re-derives its envelope from the zone's own ADSR immediately, so a
    /// player dragging Release over a held chord hears it on that chord rather
    /// than on the next one. Stage and level are untouched — only the rates.
    pub fn set_envelope_scaling(&mut self, scaling: EnvelopeScaling) {
        self.envelope_scaling = scaling;
        if self.active {
            self.amp_env.configure(&scaling.apply(&self.amp_env_patch));
        }
    }

    /// Apply MPE per-note expression to this sounding voice (audit MD-2).
    ///
    /// `bend_semitones` is summed into the per-block pitch modulation alongside
    /// vibrato, `pressure` (0..1) scales the voice gain above the trigger gain,
    /// and `slide` (-1..1, 0 neutral) tilts the voice's spectrum. Stores only —
    /// no allocation — so it is safe on the audio thread's message drain.
    pub fn set_expression(&mut self, bend_semitones: f32, pressure: f32, slide: f32) {
        self.expr_bend_semitones = bend_semitones.clamp(-96.0, 96.0);
        self.expr_pressure = pressure.clamp(0.0, 1.0);
        self.expr_slide = slide.clamp(-1.0, 1.0);
        self.gain
            .set_target(self.base_gain * (1.0 + self.expr_pressure));
    }

    /// Start releasing this voice. The tail keeps sounding, but the voice is no
    /// longer held, so per-note expression stops addressing it (audit MD-2).
    ///
    /// Every stream leaves its sustain loop here: with no recorded release
    /// sample to hand over to, the modelled release is the recording's own
    /// remaining tail under the release envelope, which is only reachable once
    /// the loop stops holding the playhead back. See `SamplePlayback::exit_loop`.
    pub fn release(&mut self) {
        let attack_is_pending = self.attack_is_pending();
        self.realism_attack_pending = false;
        self.held = false;
        self.amp_env.release();
        if attack_is_pending {
            self.pending_samples = 0;
            for stream in self
                .playback
                .iter_mut()
                .chain(self.layer_secondary.iter_mut())
                .chain(self.layer_crossfade_playback.iter_mut())
            {
                stream.active = false;
            }
            self.layer_active = false;
            self.active = self.steal_crossfading;
        }
        for stream in self
            .playback
            .iter_mut()
            .chain(self.crossfade_playback.iter_mut())
            .chain(self.layer_secondary.iter_mut())
            .chain(self.layer_crossfade_playback.iter_mut())
        {
            stream.exit_loop();
        }
    }

    /// Begin a crossfade from this voice's current streams into `new_zones` —
    /// the crossfade-legato fallback for a slur with no recorded interval
    /// sample. Each mic position crosses from its own outgoing stream into
    /// its own zone for the new note; a position with no zone for it fades
    /// out. Each incoming stream starts at its outgoing stream's elapsed
    /// sample time, converted to the incoming recording's frame rate. A mic
    /// with no outgoing zone uses the outgoing lead stream's time.
    pub fn start_crossfade(
        &mut self,
        new_zones: &NoteZones,
        note: u8,
        crossfade_time_secs: f32,
        sample_rate: f32,
        pool: &SamplePool,
    ) {
        self.realism_attack_pending = false;
        self.legato_transition_crossfading = false;
        self.legato_transition_amount = [0.0; MAX_MIC_POSITIONS];
        self.legato_transition_rate = [0.0; MAX_MIC_POSITIONS];
        self.legato_transition_active = [false; MAX_MIC_POSITIONS];
        // The incoming note's dynamic layer, if any, is re-derived by the
        // engine after this call. Drop the outgoing attachment so a missing
        // incoming adjacent zone cannot leave the old-pitch layer sounding.
        self.layer_crossfade_playback = self.layer_secondary.clone();
        self.layer_crossfade_gain_primary = self.layer_gain_primary;
        self.layer_crossfade_gain_secondary = self.layer_gain_secondary;
        self.clear_dynamic_layer();
        let lead = &self.playback[self.lead_mic];
        let lead_rate = pool
            .get(lead.sample_id)
            .map_or(self.sample_rate, |sample| sample.sample_rate);
        let lead_time = (lead.position - f64::from(lead.start)) / f64::from(lead_rate);
        for (mic, (playback, outgoing)) in self
            .playback
            .iter_mut()
            .zip(self.crossfade_playback.iter_mut())
            .enumerate()
        {
            // Move current playback to crossfade slot.
            *outgoing = playback.clone();
            match new_zones.zone(mic) {
                Some(zone) => {
                    let elapsed = if outgoing.active {
                        let outgoing_rate = pool
                            .get(outgoing.sample_id)
                            .map_or(self.sample_rate, |sample| sample.sample_rate);
                        (outgoing.position - f64::from(outgoing.start)) / f64::from(outgoing_rate)
                    } else {
                        lead_time
                    };
                    playback.configure_with_pool(
                        &zone.sample,
                        note,
                        db_to_linear(zone.gain_db),
                        pool,
                        self.sample_rate,
                    );
                    let incoming_rate = pool
                        .get(playback.sample_id)
                        .map_or(self.sample_rate, |sample| sample.sample_rate);
                    playback
                        .seek_to(f64::from(playback.start) + elapsed * f64::from(incoming_rate));
                }
                None => playback.active = false,
            }
        }

        self.crossfade_amount = 0.0;
        self.crossfade_rate = crossfade_rate_for(crossfade_time_secs, sample_rate);
        self.crossfading = true;
        self.steal_crossfading = false;
        self.zone_id = new_zones.lead().id;
        self.mic_count = new_zones.mic_count();
        self.lead_mic = new_zones.lead_mic;
    }

    /// Begin a true-legato hand-over. `playback` already holds the freshly
    /// triggered sustain zones (set by `trigger()` just before this call); each
    /// position that was given a recording puts it in its own secondary stream
    /// and eases into its own sustain over that recording's authored hand-over
    /// time. A position with no recording keeps sounding its sustain at full
    /// weight from the first sample — it never borrows another position's
    /// recording and is never attenuated by a shared fade.
    pub fn start_legato_transition(
        &mut self,
        transitions: &[Option<SampleRef>; MAX_MIC_POSITIONS],
        crossfade_out_secs: &[f32; MAX_MIC_POSITIONS],
        note: u8,
        sample_rate: f32,
        pool: &SamplePool,
    ) {
        self.realism_attack_pending = false;
        self.legato_transition_crossfading = false;
        self.legato_transition_amount = [0.0; MAX_MIC_POSITIONS];
        self.legato_transition_rate = [0.0; MAX_MIC_POSITIONS];
        self.legato_transition_active = [false; MAX_MIC_POSITIONS];
        let mut any_transition = false;
        for mic in 0..MAX_MIC_POSITIONS {
            let recording = transitions[mic].filter(|_| self.playback[mic].active);
            match recording {
                Some(transition_sample) => {
                    self.crossfade_playback[mic].configure_with_pool(
                        &transition_sample,
                        note,
                        1.0,
                        pool,
                        sample_rate,
                    );
                    self.legato_transition_rate[mic] =
                        crossfade_rate_for(crossfade_out_secs[mic], sample_rate);
                    self.legato_transition_active[mic] = true;
                    any_transition = true;
                }
                None => self.crossfade_playback[mic].active = false,
            }
        }
        self.crossfade_amount = 0.0;
        self.crossfade_rate = 0.0;
        self.crossfading = any_transition;
        self.legato_transition_crossfading = any_transition;
        self.steal_crossfading = false;
    }

    /// Attach a second, velocity-adjacent zone on mic position `mic` that CC1
    /// can blend towards (audit F6). Independent of `crossfade_playback`,
    /// which legato owns, so the two features never contend for one stream
    /// slot. Production attachments go through
    /// `set_dynamic_layer_following_primary` so the layer shares the primary's
    /// humanized or elapsed recording position.
    pub fn set_dynamic_layer(
        &mut self,
        mic: usize,
        zone: &Zone,
        primary: &Zone,
        note: u8,
        pool: &SamplePool,
    ) {
        let Some(layer) = self.layer_secondary.get_mut(mic) else {
            return;
        };
        layer.configure_with_pool(
            &zone.sample,
            note,
            db_to_linear(zone.gain_db),
            pool,
            self.sample_rate,
        );
        self.layer_primary_center[mic] = velocity_layer_center(primary.vel);
        self.layer_secondary_center[mic] = velocity_layer_center(zone.vel);
        self.layer_attached[mic] = true;
        self.layer_active = true;
    }

    /// Drop the CC1 dynamic-layer attachment, its playback streams and its
    /// blend weights/centres. A retargeted or cleared layer must not leave a
    /// stale stream active at the previous note's pitch.
    pub fn clear_dynamic_layer(&mut self) {
        self.layer_active = false;
        self.layer_attached = [false; MAX_MIC_POSITIONS];
        self.layer_gain_primary = [1.0; MAX_MIC_POSITIONS];
        self.layer_gain_secondary = [0.0; MAX_MIC_POSITIONS];
        self.layer_primary_center = [0.0; MAX_MIC_POSITIONS];
        self.layer_secondary_center = [0.0; MAX_MIC_POSITIONS];
        for layer in self.layer_secondary.iter_mut() {
            layer.active = false;
        }
    }

    fn clear_layer_crossfade(&mut self) {
        for layer in self.layer_crossfade_playback.iter_mut() {
            layer.active = false;
        }
        self.layer_crossfade_gain_primary = [1.0; MAX_MIC_POSITIONS];
        self.layer_crossfade_gain_secondary = [0.0; MAX_MIC_POSITIONS];
    }

    /// Attach an adjacent zone to a fresh note, including a humanized one, or
    /// re-attach it after a glide or true-legato transition, at the elapsed
    /// recording position the primary stream reached. The primary's position
    /// is in its own recording's frames; convert that time through the layer's
    /// decoded rate before seeking, exactly as the ready primary was sought. A
    /// layer started at frame zero would miss the primary's recorded start,
    /// whether that offset came from humanization or elapsed playback.
    pub fn set_dynamic_layer_following_primary(
        &mut self,
        mic: usize,
        zone: &Zone,
        primary: &Zone,
        note: u8,
        pool: &SamplePool,
    ) {
        let Some(playback) = self.playback.get(mic) else {
            return;
        };
        let primary_rate = pool
            .get(playback.sample_id)
            .map_or(self.sample_rate, |sample| sample.sample_rate);
        if primary_rate <= 0.0 {
            return;
        }
        let elapsed_secs =
            (playback.position - f64::from(playback.start)) / f64::from(primary_rate);
        let Some(layer) = self.layer_secondary.get_mut(mic) else {
            return;
        };
        layer.configure_with_pool(
            &zone.sample,
            note,
            db_to_linear(zone.gain_db),
            pool,
            self.sample_rate,
        );
        let layer_rate = pool
            .get(layer.sample_id)
            .map_or(self.sample_rate, |sample| sample.sample_rate);
        layer.seek_to(f64::from(layer.start) + elapsed_secs * f64::from(layer_rate));
        self.layer_primary_center[mic] = velocity_layer_center(primary.vel);
        self.layer_secondary_center[mic] = velocity_layer_center(zone.vel);
        self.layer_attached[mic] = true;
        self.layer_active = true;
    }

    /// Update this block's CC1-derived blend weights for the primary zone and
    /// the attached dynamic layer. `cc1` is the engine's smoothed 0..1 CC1
    /// position and spans the whole range across each attached position's
    /// pair, the higher velocity-range centre taking the higher CC1 side. A
    /// no-op on positions without an attached layer.
    pub fn update_dynamic_layer_gains(&mut self, cc1: f32) {
        for mic in 0..MAX_MIC_POSITIONS {
            if !self.layer_attached[mic] {
                continue;
            }
            let (primary, secondary) = super::expression::dynamic_layer_gains(
                cc1,
                self.layer_primary_center[mic],
                self.layer_secondary_center[mic],
            );
            self.layer_gain_primary[mic] = primary;
            self.layer_gain_secondary[mic] = secondary;
        }
    }

    pub fn update_vibrato_block(
        &mut self,
        depth_cents: f32,
        base_rate_hz: f32,
        onset_delay_secs: f32,
        sample_rate: f32,
        block_size: usize,
    ) {
        self.project_vibrato(
            VibratoSettings {
                depth_cents,
                rate_hz: base_rate_hz,
                onset_delay: onset_delay_secs,
            },
            block_size,
            sample_rate,
        );
    }

    /// Project the LFO to the end of the quantum and hold that modulation.
    pub(super) fn project_vibrato(
        &mut self,
        settings: VibratoSettings,
        frames: usize,
        sample_rate: f32,
    ) {
        if !self.active {
            return;
        }

        let start_phase = self.vibrato_phase;
        let mut projection = VibratoProjection {
            start_phase,
            frames,
            ..VibratoProjection::default()
        };
        if settings.depth_cents >= 0.1 && settings.rate_hz > 0.0 {
            projection.rate = (settings.rate_hz * self.vibrato_rate_scale).max(0.1);
            self.vibrato_phase =
                advance_vibrato_phase(start_phase, projection.rate, frames, sample_rate);
            let time_since_on = self.samples_since_on as f32 / sample_rate;
            let onset_gain = if settings.onset_delay > 0.0 {
                (time_since_on / settings.onset_delay).clamp(0.0, 1.0)
            } else {
                1.0
            };
            let lfo = (self.vibrato_phase * std::f32::consts::TAU).sin();
            let effective_depth = settings.depth_cents * self.vibrato_depth_scale;
            projection.semitones = (effective_depth / 100.0) * onset_gain * lfo;
        }
        self.vibrato_projection = projection;
        self.apply_render_pitch();
    }

    pub(super) fn reproject_vibrato(&mut self, settings: VibratoSettings, remaining: usize) {
        if !self.active {
            return;
        }

        // A vibrato-settings change — a CC2 or vibrato_depth move, or a range
        // edit whose re-derived depth/rate differs — replaces only the
        // unrendered part of the last projection. Splits with unchanged
        // settings never get here.
        let previous = &self.vibrato_projection;
        self.vibrato_phase = advance_vibrato_phase(
            previous.start_phase,
            previous.rate,
            previous.frames.saturating_sub(remaining),
            self.sample_rate,
        );
        self.project_vibrato(settings, remaining, self.sample_rate);
    }

    pub(super) fn apply_render_pitch(&mut self) {
        // Pitch bend, humanization and vibrato share one modulation slot.
        let humanized_bend = self.expr_bend_semitones + self.humanize_tune_semitones;
        let vibrato_enabled = self.vibrato_projection.rate > 0.0;
        let semitones = if vibrato_enabled {
            self.vibrato_projection.semitones + humanized_bend
        } else {
            humanized_bend
        };
        let mics = self.mic_count;

        for playback in &mut self.playback[..mics] {
            playback.apply_pitch_mod(semitones);
        }
        if !vibrato_enabled || self.crossfading {
            for outgoing in &mut self.crossfade_playback[..mics] {
                outgoing.apply_pitch_mod(semitones);
            }
        }
        // Each attached dynamic layer keeps its own base speed, but follows
        // the same relative pitch as its primary stream (#4843).
        for (layer, attached) in self.layer_secondary[..mics]
            .iter_mut()
            .zip(&self.layer_attached[..mics])
        {
            if *attached {
                layer.apply_pitch_mod(semitones);
            }
        }
        if self.crossfading && !self.steal_crossfading {
            for layer in &mut self.layer_crossfade_playback[..mics] {
                layer.apply_pitch_mod(semitones);
            }
        }
    }

    /// Process one sample, returning one mono output per mic position (only
    /// the first `mic_count` carry signal). Every position's streams advance
    /// whether or not the mixer is sounding that position, so switching a
    /// position on mid-note brings in the held note phase-aligned.
    #[inline]
    pub fn tick(&mut self, pool: &SamplePool) -> [f32; MAX_MIC_POSITIONS] {
        let mut output = [0.0_f32; MAX_MIC_POSITIONS];
        if !self.active {
            return output;
        }

        self.age = self.age.saturating_add(1);
        self.samples_since_on = self.samples_since_on.saturating_add(1);

        // The incoming clock drains even while a stolen predecessor fades.
        // A legato crossfade continues an existing line and keeps its clock.
        if self.pending_samples > 0 && (!self.crossfading || self.steal_crossfading) {
            self.pending_samples -= 1;
            return self.tick_pending_onset(pool);
        }

        let env = self.amp_env.tick();
        if !self.amp_env.is_active() && !self.steal_crossfading {
            self.active = false;
            return output;
        }

        let mics = self.mic_count;
        let mut incoming_primary = [0.0_f32; MAX_MIC_POSITIONS];
        for (mic_sample, playback) in incoming_primary[..mics]
            .iter_mut()
            .zip(self.playback.iter_mut())
        {
            *mic_sample = playback.read_sample(pool);
        }
        let mut sample = [0.0_f32; MAX_MIC_POSITIONS];
        let mut steal_fade_sample = [0.0_f32; MAX_MIC_POSITIONS];
        let mut outgoing_primary = [0.0_f32; MAX_MIC_POSITIONS];
        let mut outgoing_layer = [0.0_f32; MAX_MIC_POSITIONS];
        let mut gain_new = 1.0_f32;
        let mut gain_old = 0.0_f32;
        let mut legato_crossfade = false;
        let mut crossfade_ended = false;
        let mut recorded_transition_crossfade = false;
        let mut recorded_transition_gains = [(1.0_f32, 0.0_f32); MAX_MIC_POSITIONS];

        if self.crossfading {
            legato_crossfade = !self.steal_crossfading;
            recorded_transition_crossfade = self.legato_transition_crossfading;
            for (mic_secondary, outgoing) in outgoing_primary[..mics]
                .iter_mut()
                .zip(self.crossfade_playback.iter_mut())
            {
                *mic_secondary = outgoing.read_sample(pool);
            }
            if legato_crossfade {
                for (mic_layer, outgoing) in outgoing_layer[..mics]
                    .iter_mut()
                    .zip(self.layer_crossfade_playback.iter_mut())
                {
                    *mic_layer = outgoing.read_sample(pool);
                }
            }
            if recorded_transition_crossfade {
                let mut any_active = false;
                let mut farthest = 0.0_f32;
                for mic in 0..mics {
                    if self.legato_transition_active[mic] {
                        self.legato_transition_amount[mic] = (self.legato_transition_amount[mic]
                            + self.legato_transition_rate[mic])
                            .min(1.0);
                        let outgoing_finished = !self.crossfade_playback[mic].active;
                        if self.legato_transition_amount[mic] >= 1.0 || outgoing_finished {
                            self.legato_transition_amount[mic] = 1.0;
                            self.legato_transition_active[mic] = false;
                            self.crossfade_playback[mic].active = false;
                        } else {
                            any_active = true;
                        }
                    }
                    farthest = farthest.max(self.legato_transition_amount[mic]);
                }
                self.crossfade_amount = farthest;
                if !any_active {
                    self.crossfading = false;
                    self.steal_crossfading = false;
                    self.legato_transition_crossfading = false;
                    crossfade_ended = true;
                    for outgoing in self.crossfade_playback[..mics].iter_mut() {
                        outgoing.active = false;
                    }
                    for layer in self.layer_crossfade_playback[..mics].iter_mut() {
                        layer.active = false;
                    }
                }
                for (mic, gains) in recorded_transition_gains[..mics].iter_mut().enumerate() {
                    *gains = if self.legato_transition_active[mic] {
                        let angle =
                            self.legato_transition_amount[mic] * std::f32::consts::FRAC_PI_2;
                        let (new_gain, old_gain) = angle.sin_cos();
                        (new_gain, old_gain)
                    } else {
                        (1.0, 0.0)
                    };
                }
            } else {
                self.crossfade_amount += self.crossfade_rate;

                let outgoing_finished = self.crossfade_playback[..mics]
                    .iter()
                    .all(|outgoing| !outgoing.active)
                    && (!legato_crossfade
                        || self.layer_crossfade_playback[..mics]
                            .iter()
                            .all(|layer| !layer.active));
                if self.crossfade_amount >= 1.0 || outgoing_finished {
                    self.crossfade_amount = 1.0;
                    self.crossfading = false;
                    self.steal_crossfading = false;
                    crossfade_ended = true;
                    for outgoing in self.crossfade_playback[..mics].iter_mut() {
                        outgoing.active = false;
                    }
                    for layer in self.layer_crossfade_playback[..mics].iter_mut() {
                        layer.active = false;
                    }
                }

                // Equal-power crossfade. Use sin_cos() for single call.
                let angle = self.crossfade_amount * std::f32::consts::FRAC_PI_2;
                let gains = angle.sin_cos();
                gain_new = gains.0;
                gain_old = gains.1;
            }
        }

        if legato_crossfade {
            for mic in 0..mics {
                let (primary_gain, secondary_gain) = if self.layer_attached[mic] {
                    (self.layer_gain_primary[mic], self.layer_gain_secondary[mic])
                } else {
                    (1.0, 0.0)
                };
                let incoming_layer = if self.layer_attached[mic] {
                    self.layer_secondary[mic].read_sample(pool)
                } else {
                    0.0
                };
                let old_output = outgoing_primary[mic] * self.layer_crossfade_gain_primary[mic]
                    + outgoing_layer[mic] * self.layer_crossfade_gain_secondary[mic];
                let new_output =
                    incoming_primary[mic] * primary_gain + incoming_layer * secondary_gain;
                let (mic_gain_new, mic_gain_old) = if recorded_transition_crossfade {
                    recorded_transition_gains[mic]
                } else {
                    (gain_new, gain_old)
                };
                sample[mic] = mic_gain_old * old_output + mic_gain_new * new_output;
            }
        } else {
            sample[..mics].copy_from_slice(&incoming_primary[..mics]);
            if self.crossfading {
                // Voice-steal de-click: the incoming attack fades in while the
                // outgoing voice fades out separately (steal_fade_sample).
                for mic in 0..mics {
                    steal_fade_sample[mic] = outgoing_primary[mic] * gain_old;
                    sample[mic] *= gain_new;
                }
            }

            // CC1 mod-wheel dynamic-layer crossfade (audit F6): blend in the
            // velocity-adjacent zone attached by
            // `set_dynamic_layer_following_primary`, weighted by this block's
            // equal-power layer gains.
            if self.layer_active {
                for (mic, mic_sample) in sample.iter_mut().enumerate().take(mics) {
                    if self.layer_attached[mic] {
                        let layer_sample = self.layer_secondary[mic].read_sample(pool);
                        *mic_sample = *mic_sample * self.layer_gain_primary[mic]
                            + layer_sample * self.layer_gain_secondary[mic];
                    }
                }
            }
        }
        if crossfade_ended {
            self.clear_layer_crossfade();
        }

        // Check if sample playback is finished.
        if !self.any_primary_active() && !self.crossfading {
            self.amp_env.release();
            // ...and once no stream has anything left to read, free the slot
            // rather than sit out the rest of the release envelope. Every
            // `read_sample` above returns 0.0 from this point, so the voice can
            // only emit zeros and nothing audible is lost — but the envelope
            // does not reach the `1e-5` that idles it until 11.5 time
            // constants have passed, which on a struck one-shot with a long
            // modelled release is tens of seconds of pool held by silence.
            let layer_still_sounding =
                (0..mics).any(|mic| self.layer_attached[mic] && self.layer_secondary[mic].active);
            if !layer_still_sounding {
                self.active = false;
            }
        }

        // MPE timbre / CC74 (audit MD-2). A one-pole split gives the low band;
        // the residual is the high band, and adding a signed fraction of it
        // back tilts the voice bright (slide > 0) or dark (slide < 0). Neutral
        // slide skips the filter entirely, so the sample is untouched.
        let tilted = self.expr_slide.abs() > 0.001;
        let gain = self.gain.tick();
        let mut energy_input = 0.0_f32;
        for mic in 0..mics {
            let shaped = if tilted {
                self.tilt_lp[mic] += self.tilt_coeff * (sample[mic] - self.tilt_lp[mic]);
                let high = sample[mic] - self.tilt_lp[mic];
                sample[mic] + self.expr_slide * high
            } else {
                sample[mic]
            };
            output[mic] = shaped * env * gain + steal_fade_sample[mic];
            energy_input += output[mic].abs();
        }

        // Track energy for voice monitoring (simple exponential RMS).
        self.energy = self.energy * self.energy_decay + energy_input * (1.0 - self.energy_decay);

        output
    }

    /// Only the stolen predecessor advances while the incoming attack waits.
    fn tick_pending_onset(&mut self, pool: &SamplePool) -> [f32; MAX_MIC_POSITIONS] {
        let mut output = [0.0; MAX_MIC_POSITIONS];
        if !self.steal_crossfading {
            return output;
        }
        self.crossfade_amount = (self.crossfade_amount + self.crossfade_rate).min(1.0);
        let gain_old = if self.crossfade_amount < 1.0 {
            (self.crossfade_amount * std::f32::consts::FRAC_PI_2).cos()
        } else {
            0.0
        };
        let mut energy_input = 0.0;
        for (sample, outgoing) in output[..self.mic_count]
            .iter_mut()
            .zip(self.crossfade_playback.iter_mut())
        {
            *sample = outgoing.read_sample(pool) * gain_old;
            energy_input += sample.abs();
        }
        let outgoing_finished = self.crossfade_playback[..self.mic_count]
            .iter()
            .all(|outgoing| !outgoing.active);
        if self.crossfade_amount >= 1.0 || outgoing_finished {
            self.crossfading = false;
            self.steal_crossfading = false;
            for outgoing in self.crossfade_playback.iter_mut() {
                outgoing.active = false;
            }
        }
        self.energy = self.energy * self.energy_decay + energy_input * (1.0 - self.energy_decay);
        output
    }

    /// Whether any loaded mic position's primary stream still has material.
    #[inline]
    fn any_primary_active(&self) -> bool {
        self.playback[..self.mic_count]
            .iter()
            .any(|playback| playback.active)
    }

    /// How loud this voice is right now, as a linear amplitude.
    ///
    /// The three factors that scale every sample this voice writes:
    /// note velocity, the amp envelope's current level, and the smoothed voice
    /// gain. Deliberately not `energy`, which is a one-pole of the *rendered*
    /// signal: that starts at zero and takes time to build, so a freshly
    /// struck note reads as silent and stealable if energy is used.
    #[inline]
    pub fn audible_level(&self) -> f32 {
        (self.velocity as f32 / 127.0) * self.amp_env.current_level() * self.gain.current
    }

    /// Compare whether `self` is a better voice-stealing victim than `other`.
    ///
    /// Priority order:
    /// 1. Inactive voices are chosen before any active voice.
    /// 2. Releasing voices (`amp_env.is_releasing()`) are chosen before active held voices.
    /// 3. Within the same class (releasing or active held), the voice with the lowest
    ///    `audible_level()` is chosen.
    /// 4. Tie-break: the older voice (`age`) is chosen (no saturation cap).
    pub fn is_better_steal_victim(&self, other: &Self) -> bool {
        if !self.active {
            return other.active;
        }
        if !other.active {
            return false;
        }

        let self_releasing = self.amp_env.is_releasing();
        let other_releasing = other.amp_env.is_releasing();

        if self_releasing != other_releasing {
            return self_releasing;
        }

        let self_level = self.audible_level();
        let other_level = other.audible_level();

        if (self_level - other_level).abs() > 1e-6 {
            return self_level < other_level;
        }

        self.age > other.age
    }
}

// ---------------------------------------------------------------------------
// Voice pool
// ---------------------------------------------------------------------------

pub struct VoicePool {
    pub voices: Vec<LevainVoice>,
}

impl VoicePool {
    pub fn new(max_voices: usize, sample_rate: f32) -> Self {
        let voices = (0..max_voices)
            .map(|_| LevainVoice::new(sample_rate))
            .collect();
        Self { voices }
    }

    /// Find a free voice, or steal the best candidate.
    pub fn allocate(&mut self) -> usize {
        // First: find an inactive voice.
        for (i, voice) in self.voices.iter().enumerate() {
            if !voice.active {
                return i;
            }
        }

        // All busy: steal based on class, audible level, and age.
        let mut best_idx = 0;
        for (i, voice) in self.voices.iter().enumerate().skip(1) {
            if voice.is_better_steal_victim(&self.voices[best_idx]) {
                best_idx = i;
            }
        }
        best_idx
    }

    /// Count currently active voices.
    pub fn active_count(&self) -> usize {
        self.voices.iter().filter(|v| v.active).count()
    }

    /// Release all voices playing a specific note.
    pub fn release_note(&mut self, note: u8) {
        self.release_note_matching(note, None);
    }

    /// Release the voices playing `note`. `channel` narrows the release to one
    /// MPE member channel; `None` releases every voice at that pitch, which is
    /// the historical behaviour and what channel-unaware callers still get — so
    /// omitting the channel can never leave a voice hanging.
    pub fn release_note_matching(&mut self, note: u8, channel: Option<u8>) {
        for voice in self.voices.iter_mut() {
            if !voice.active || voice.note != note {
                continue;
            }
            if let Some(target) = channel {
                if voice.channel != target {
                    continue;
                }
            }
            voice.release();
        }
    }

    /// Push a new Attack/Release macro scaling to every voice — sounding ones
    /// so the change is audible now, idle ones so the next note they take is
    /// triggered with it.
    pub fn set_envelope_scaling(&mut self, scaling: EnvelopeScaling) {
        for voice in self.voices.iter_mut() {
            voice.set_envelope_scaling(scaling);
        }
    }

    /// Release all voices.
    pub fn release_all(&mut self) {
        for voice in self.voices.iter_mut() {
            if voice.active {
                voice.release();
            }
        }
    }

    /// Apply MPE per-note expression to the voices currently *held* on
    /// `channel` at `note` (audit MD-2). Addressing by note alone would also
    /// bend a still-ringing release tail at that pitch, or the other member
    /// channel of a genuine MPE same-pitch overlap.
    pub(super) fn set_note_expression(
        &mut self,
        note: u8,
        channel: u8,
        bend_semitones: f32,
        pressure: f32,
        slide: f32,
        refresh_pitch: bool,
    ) {
        for voice in self.voices.iter_mut() {
            if voice.active && voice.held && voice.note == note && voice.channel == channel {
                voice.set_expression(bend_semitones, pressure, slide);
                if refresh_pitch {
                    voice.apply_render_pitch();
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_RATE: f32 = 44100.0;

    /// Put a voice in Release with its envelope at roughly `level_target`,
    /// driving the real stage machine rather than writing `level` by hand, and
    /// leaving `energy` alone so the two readings can be varied independently.
    fn releasing_at(level_target: f32) -> LevainVoice {
        let mut voice = LevainVoice::new(SAMPLE_RATE);
        voice.active = true;
        voice.velocity = 100;
        voice.amp_env.configure(&AdsrParams {
            attack: 0.0,
            decay: 0.0,
            sustain: 1.0,
            release: 0.05,
        });
        voice.amp_env.trigger();
        while voice.amp_env.current_level() < 1.0 {
            voice.amp_env.tick();
        }
        voice.amp_env.release();
        while voice.amp_env.current_level() > level_target {
            voice.amp_env.tick();
        }
        assert!(
            voice.amp_env.is_releasing(),
            "helper must leave the voice in Release, not idled at {}",
            voice.amp_env.current_level()
        );
        voice
    }

    /// One-channel sample: `head_frames` of recorded silence, then a
    /// full-scale body. The shape of a struck instrument whose recording
    /// opens below the noise floor.
    fn silent_headed_sample(head_frames: u32, body_frames: u32) -> (SamplePool, Zone) {
        let frames = head_frames + body_frames;
        let data: Vec<f32> = (0..frames)
            .map(|frame| {
                if frame < head_frames {
                    0.0
                } else {
                    let seconds = (frame - head_frames) as f32 / SAMPLE_RATE;
                    (seconds * 220.0 * std::f32::consts::TAU).sin()
                }
            })
            .collect();
        let mut pool = SamplePool::new();
        let sample_id = pool
            .add(data, frames, 1, SAMPLE_RATE)
            .expect("test sample should fit the pool");
        let zone = Zone {
            id: 0,
            key: KeyRange { lo: 0, hi: 127 },
            vel: VelRange { lo: 0, hi: 127 },
            articulation: 0,
            rr_pos: 0,
            rr_len: 1,
            mic: 0,
            is_release: false,
            sample: SampleRef {
                sample_id,
                root_key: 60,
                tune_cents: 0,
                start: 0,
                end: frames,
                loop_mode: LoopMode::NoLoop,
                loop_start: 0,
                loop_end: frames,
                loop_crossfade: 0,
            },
            amp_env: AdsrParams {
                attack: 0.001,
                decay: 0.001,
                sustain: 1.0,
                release: 1.0,
            },
            gain_db: 0.0,
        };
        (pool, zone)
    }

    #[test]
    fn a_single_mic_keeps_its_humanized_source_frame_offset_at_each_output_rate() {
        let (pool, mut zone) = silent_headed_sample(64, 256);
        zone.sample.start = 17;
        let humanize = NoteHumanization {
            start_offset: 37,
            timing_offset: 0.002,
            ..NoteHumanization::default()
        };
        for output_rate in [44_100.0, 48_000.0, 96_000.0] {
            let mut voice = LevainVoice::new(output_rate);
            voice.trigger(
                NoteOnEvent::new(60, 0, 100),
                &NoteZones::single(zone),
                0,
                1.0,
                &pool,
            );
            voice.apply_note_humanization(&humanize, output_rate, &pool);
            assert_eq!(
                voice.playback[0].position,
                f64::from(zone.sample.start + 37)
            );
            assert_eq!(voice.pending_samples, (0.002 * output_rate).round() as u32);
            assert_eq!(voice.humanize_tune_semitones, 0.0);
            assert_eq!(voice.vibrato_depth_scale, 1.0);
        }
    }

    /// A release tail still at full envelope must be more protected than a spent one.
    #[test]
    fn a_release_tail_still_at_full_envelope_outranks_a_spent_one() {
        let mut still_open = releasing_at(0.2);
        still_open.energy = 0.0;
        still_open.age = 500;

        let mut spent = releasing_at(5e-4);
        spent.energy = 0.0;
        spent.age = 500;

        assert!(
            spent.is_better_steal_victim(&still_open),
            "a spent tail at envelope level {} must be chosen as steal victim over one still open at level {}",
            spent.amp_env.current_level(),
            still_open.amp_env.current_level()
        );
    }

    /// The shape an energy-only reading gets wrong: a zone whose recorded head is
    /// silent, struck and let go inside that head. The voice has emitted nothing,
    /// so energy is 0.0 — but the envelope is still open and the recording's body
    /// is still ahead of the playhead.
    #[test]
    fn a_zero_energy_release_tail_can_still_have_an_audible_body_to_render() {
        const HEAD_FRAMES: u32 = 22_050; // 0.5 s of recorded silence
        const BODY_FRAMES: u32 = 44_100; // 1.0 s of full-scale body
        const HELD_FRAMES: usize = 4_410; // 0.1 s: struck and let go
        const RELEASED_FRAMES: usize = 8_820; // 0.2 s more, still inside the head

        let (pool, zone) = silent_headed_sample(HEAD_FRAMES, BODY_FRAMES);
        let mut voice = LevainVoice::new(SAMPLE_RATE);
        voice.trigger(
            NoteOnEvent::new(60, 0, 100),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );

        let mut heard_while_held = 0.0_f32;
        for _ in 0..HELD_FRAMES {
            heard_while_held = heard_while_held.max(voice.tick(&pool)[0].abs());
        }
        voice.release();
        for _ in 0..RELEASED_FRAMES {
            heard_while_held = heard_while_held.max(voice.tick(&pool)[0].abs());
        }

        assert_eq!(
            heard_while_held, 0.0,
            "the note must be let go before the recording says anything, or this is not the shape under test"
        );
        assert!(voice.amp_env.is_releasing(), "the voice must be releasing");

        let mut spent = releasing_at(5e-4);
        spent.energy = 0.0;
        spent.age = voice.age;

        assert!(
            spent.is_better_steal_victim(&voice),
            "a voice with unheard body left to render must be protected over a spent tail"
        );

        // What stealing this slot would have thrown away.
        let mut discarded_peak = 0.0_f32;
        for _ in 0..(HEAD_FRAMES + BODY_FRAMES) as usize {
            discarded_peak = discarded_peak.max(voice.tick(&pool)[0].abs());
        }

        assert!(
            discarded_peak > 0.05,
            "the tail must still render something plainly audible for this test to mean anything: peak {discarded_peak}"
        );
    }

    /// A free voice is the top of the stealing order.
    #[test]
    fn a_free_voice_is_the_top_of_the_stealing_order() {
        let free = LevainVoice::new(SAMPLE_RATE);
        assert!(!free.active);

        let mut spent = releasing_at(5e-4);
        spent.energy = 0.0;
        spent.age = 10_000;

        assert!(
            free.is_better_steal_victim(&spent),
            "a free voice must be chosen before any active voice"
        );
    }

    /// Releasing tail is preferred for stealing over a sounding held voice.
    #[test]
    fn steal_priority_prefers_inaudible_release_tail_over_sounding_voice() {
        let mut sounding = LevainVoice::new(SAMPLE_RATE);
        sounding.active = true;
        sounding.energy = 0.05;
        sounding.age = 10_000;
        sounding.velocity = 100;
        sounding.amp_env.configure(&AdsrParams {
            attack: 0.0,
            decay: 0.0,
            sustain: 1.0,
            release: 0.05,
        });
        sounding.amp_env.trigger();
        sounding.amp_env.tick();

        let mut inaudible_releasing = releasing_at(5e-4);
        inaudible_releasing.energy = 0.0;
        inaudible_releasing.age = 0;

        assert!(
            inaudible_releasing.is_better_steal_victim(&sounding),
            "releasing tail must be preferred for stealing over a sounding voice"
        );

        let mut pool = VoicePool {
            voices: vec![sounding, inaudible_releasing],
        };
        assert_eq!(
            pool.allocate(),
            1,
            "`allocate` must take the releasing tail at index 1, not the sounding voice at index 0"
        );
    }

    #[test]
    fn newly_struck_note_is_not_stolen_over_quiet_sustaining_note() {
        let (pool, zone) = silent_headed_sample(0, 44100);

        // Voice 0: quiet sustaining note (velocity 20, sustain 1.0, rendered for 5000 samples)
        let mut quiet_sustaining = LevainVoice::new(SAMPLE_RATE);
        quiet_sustaining.trigger(
            NoteOnEvent::new(60, 0, 20),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );
        for _ in 0..5000 {
            quiet_sustaining.tick(&pool);
        }

        // Voice 1: loud newly-struck note (velocity 100, sustain 1.0, rendered for only 5 samples)
        // In the old energy-based score, its energy was 0.0 so it was chosen as victim.
        let mut loud_newly_struck = LevainVoice::new(SAMPLE_RATE);
        loud_newly_struck.trigger(
            NoteOnEvent::new(64, 0, 100),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );
        for _ in 0..5 {
            loud_newly_struck.tick(&pool);
        }

        assert!(
            quiet_sustaining.is_better_steal_victim(&loud_newly_struck),
            "quiet sustaining note (audible level {}) must be chosen as steal victim over loud newly struck note (audible level {})",
            quiet_sustaining.audible_level(),
            loud_newly_struck.audible_level()
        );

        let mut voice_pool = VoicePool {
            voices: vec![loud_newly_struck, quiet_sustaining],
        };
        // allocate should choose index 1 (quiet sustaining), not index 0 (loud newly struck)
        assert_eq!(voice_pool.allocate(), 1);
    }

    #[test]
    fn releasing_note_is_stolen_before_held_sustaining_note() {
        let (pool, zone) = silent_headed_sample(0, 44100);

        // Voice 0: loud held sustaining note (velocity 100, sustain 1.0)
        let mut held_voice = LevainVoice::new(SAMPLE_RATE);
        held_voice.trigger(
            NoteOnEvent::new(60, 0, 100),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );
        for _ in 0..1000 {
            held_voice.tick(&pool);
        }

        // Voice 1: loud releasing note (velocity 100, but released)
        let mut releasing_voice = LevainVoice::new(SAMPLE_RATE);
        releasing_voice.trigger(
            NoteOnEvent::new(64, 0, 100),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );
        for _ in 0..1000 {
            releasing_voice.tick(&pool);
        }
        releasing_voice.release();
        for _ in 0..100 {
            releasing_voice.tick(&pool);
        }

        assert!(releasing_voice.amp_env.is_releasing());
        assert!(!held_voice.amp_env.is_releasing());
        assert!(
            releasing_voice.is_better_steal_victim(&held_voice),
            "releasing note must be stolen before active held note"
        );

        let mut voice_pool = VoicePool {
            voices: vec![held_voice, releasing_voice],
        };
        assert_eq!(voice_pool.allocate(), 1);
    }

    #[test]
    fn oldest_note_discrimination_works_past_10000_samples() {
        let (pool, zone) = silent_headed_sample(0, 88200);

        // Both voices have identical velocity and envelope level (both sustaining at full level)
        // Voice 0 is older: age 30,000 samples (> 208 ms / 10,000 samples)
        let mut older_voice = LevainVoice::new(SAMPLE_RATE);
        older_voice.trigger(
            NoteOnEvent::new(60, 0, 100),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );
        for _ in 0..30000 {
            older_voice.tick(&pool);
        }

        // Voice 1 is younger: age 15,000 samples (also > 10,000 samples)
        let mut younger_voice = LevainVoice::new(SAMPLE_RATE);
        younger_voice.trigger(
            NoteOnEvent::new(64, 0, 100),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );
        for _ in 0..15000 {
            younger_voice.tick(&pool);
        }

        assert!(older_voice.age > 10000);
        assert!(younger_voice.age > 10000);
        assert_eq!(older_voice.audible_level(), younger_voice.audible_level());

        assert!(
            older_voice.is_better_steal_victim(&younger_voice),
            "older voice (age {}) must be chosen as victim over younger voice (age {}) past 10,000 samples",
            older_voice.age,
            younger_voice.age
        );

        let mut voice_pool = VoicePool {
            voices: vec![younger_voice, older_voice],
        };
        assert_eq!(voice_pool.allocate(), 1);
    }

    #[test]
    fn steal_transition_renders_smoothly_without_click_discontinuity() {
        // Create a constant tone
        let frames = 44100;
        let data: Vec<f32> = vec![0.8; frames as usize];
        let mut pool = SamplePool::new();
        let sample_id = pool.add(data, frames, 1, SAMPLE_RATE).unwrap();

        let zone = Zone {
            id: 0,
            key: KeyRange { lo: 0, hi: 127 },
            vel: VelRange { lo: 0, hi: 127 },
            articulation: 0,
            rr_pos: 0,
            rr_len: 1,
            mic: 0,
            is_release: false,
            sample: SampleRef {
                sample_id,
                root_key: 60,
                tune_cents: 0,
                start: 0,
                end: frames,
                loop_mode: LoopMode::Forward,
                loop_start: 0,
                loop_end: frames,
                loop_crossfade: 0,
            },
            amp_env: AdsrParams {
                attack: 0.001,
                decay: 0.001,
                sustain: 1.0,
                release: 0.1,
            },
            gain_db: 0.0,
        };

        let mut voice = LevainVoice::new(SAMPLE_RATE);
        voice.trigger(
            NoteOnEvent::new(60, 0, 127),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );

        // Render until voice is stably outputting ~0.8
        let mut last_sample = 0.0;
        for _ in 0..500 {
            last_sample = voice.tick(&pool)[0];
        }
        assert!(
            (last_sample - 0.8).abs() < 0.05,
            "voice should be sounding near full scale: {last_sample}"
        );

        // Now steal the sounding voice with another note (e.g. note 67)
        voice.trigger(
            NoteOnEvent::new(67, 0, 127),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );

        // Verify the very first sample rendered after the steal does NOT jump to 0.0 (no single-sample click)
        let first_sample_after_steal = voice.tick(&pool)[0];
        let initial_step = (first_sample_after_steal - last_sample).abs();
        assert!(
            initial_step < 0.05,
            "transition must be smooth at sample 0: last sample before steal was {last_sample}, first sample after was {first_sample_after_steal}, step was {initial_step}"
        );

        // Verify all samples during the 1 ms transition window have smooth sample-to-sample deltas
        let fade_samples = (0.001 * SAMPLE_RATE).round() as usize; // ~44 samples
        let mut prev = first_sample_after_steal;
        for _ in 1..fade_samples {
            let curr = voice.tick(&pool)[0];
            let delta = (curr - prev).abs();
            assert!(
                delta < 0.05,
                "transition samples must change smoothly: step was {delta} between {prev} and {curr}"
            );
            prev = curr;
        }
    }

    #[test]
    fn delayed_attack_detection_distinguishes_queued_realism_and_the_last_silent_frame() {
        let (pool, zone) = tonal_sample(SAMPLE_RATE, 1.0, 220.0, 60);
        for stolen_tail in [false, true] {
            let mut voice = LevainVoice::new(SAMPLE_RATE);
            if stolen_tail {
                voice.trigger(
                    NoteOnEvent::new(60, 2, 127),
                    &NoteZones::single(zone),
                    0,
                    1.0,
                    &pool,
                );
                for _ in 0..500 {
                    voice.tick(&pool);
                }
            }
            voice.trigger(
                NoteOnEvent::new(67, 3, 100),
                &NoteZones::single(zone),
                0,
                0.8,
                &pool,
            );
            voice.defer_realism_attack();
            assert!(voice.attack_is_pending());
            assert!(!voice.delayed_attack_is_pending());
            voice.delay_onset(2);
            assert!(voice.delayed_attack_is_pending());
            assert_eq!(voice.is_sounding(), stolen_tail);

            for _ in 0..2 {
                assert!(!voice.take_realism_attack());
                voice.tick(&pool);
                assert!(voice.delayed_attack_is_pending());
            }
            assert_eq!(voice.pending_samples, 0);
            assert_eq!(voice.amp_env.current_level(), 0.0);
            assert!(voice.take_realism_attack());
            assert!(!voice.delayed_attack_is_pending());
            voice.tick(&pool);
            assert!(voice.amp_env.current_level() > 0.0);
        }
    }

    #[test]
    fn replacing_an_unheard_attack_keeps_its_stolen_predecessors_fade() {
        fn prepared(pool: &SamplePool, zone: Zone) -> LevainVoice {
            let mut voice = LevainVoice::new(SAMPLE_RATE);
            voice.trigger(
                NoteOnEvent::new(60, 2, 127),
                &NoteZones::single(zone),
                0,
                1.0,
                pool,
            );
            for _ in 0..500 {
                voice.tick(pool);
            }
            voice.trigger(
                NoteOnEvent::new(67, 3, 100),
                &NoteZones::single(zone),
                0,
                0.8,
                pool,
            );
            voice.delay_onset(128);
            voice.defer_realism_attack();
            for _ in 0..8 {
                voice.tick(pool);
            }
            voice
        }

        let (pool, zone) = tonal_sample(SAMPLE_RATE, 1.0, 220.0, 60);
        let mut reference = prepared(&pool, zone);
        let mut replaced = prepared(&pool, zone);
        replaced.trigger(
            NoteOnEvent::new(69, 4, 100),
            &NoteZones::single(zone),
            0,
            0.8,
            &pool,
        );
        replaced.delay_onset(128);
        replaced.defer_realism_attack();
        let mut peak = 0.0_f32;
        for _ in 0..64 {
            let expected = reference.tick(&pool);
            let actual = replaced.tick(&pool);
            peak = peak.max(expected[0].abs());
            assert_eq!(actual, expected);
        }
        assert!(
            peak > 0.001,
            "the comparison must observe the outgoing fade"
        );
        assert_eq!((replaced.note, replaced.channel), (69, 4));
        assert!(replaced.delayed_attack_is_pending());
        assert!(!replaced.take_realism_attack());
    }

    #[test]
    fn a_delayed_stolen_attack_freezes_incoming_clocks_while_the_old_voice_fades() {
        let (pool, zone) = tonal_sample(SAMPLE_RATE, 1.0, 220.0, 60);
        let mut voice = LevainVoice::new(SAMPLE_RATE);
        voice.trigger(
            NoteOnEvent::new(60, 2, 127),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );
        for _ in 0..500 {
            voice.tick(&pool);
        }
        voice.trigger(
            NoteOnEvent::new(67, 3, 100),
            &NoteZones::single(zone),
            0,
            0.8,
            &pool,
        );
        voice.apply_note_humanization(
            &NoteHumanization {
                timing_offset: 0.002,
                ..NoteHumanization::default()
            },
            SAMPLE_RATE,
            &pool,
        );
        let humanized = voice.pending_samples;
        voice.delay_onset(476);
        voice.defer_realism_attack();
        let total_delay = humanized + 476;
        let incoming_position = voice.playback[0].position;
        let envelope_level = voice.amp_env.current_level();
        let mut outgoing_peak = 0.0_f32;
        for frame in 0..total_delay {
            assert!(!voice.take_realism_attack());
            let sample = voice.tick(&pool)[0];
            if frame < (0.001 * SAMPLE_RATE) as u32 {
                outgoing_peak = outgoing_peak.max(sample.abs());
            } else {
                assert_eq!(sample, 0.0);
            }
            assert_eq!(voice.playback[0].position, incoming_position);
            assert_eq!(voice.amp_env.current_level(), envelope_level);
        }
        assert!(outgoing_peak > 0.001);
        assert!(voice.take_realism_attack());
        assert!(!voice.take_realism_attack());
        voice.tick(&pool);
        assert!(voice.playback[0].position > incoming_position);
        assert!(voice.amp_env.current_level() > envelope_level);
        assert_eq!((voice.note, voice.channel), (67, 3));
    }

    #[test]
    fn cancelling_at_the_onset_boundary_keeps_the_outgoing_steal_fade() {
        let (pool, zone) = tonal_sample(SAMPLE_RATE, 1.0, 220.0, 60);
        let mut voice = LevainVoice::new(SAMPLE_RATE);
        voice.trigger(
            NoteOnEvent::new(60, 2, 127),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );
        for _ in 0..500 {
            voice.tick(&pool);
        }
        voice.trigger(
            NoteOnEvent::new(67, 3, 100),
            &NoteZones::single(zone),
            0,
            0.8,
            &pool,
        );
        voice.delay_onset(1);
        voice.defer_realism_attack();
        let incoming_position = voice.playback[0].position;
        voice.tick(&pool);
        assert_eq!(voice.pending_samples, 0);
        assert!(voice.attack_is_pending());
        assert_eq!(voice.amp_env.current_level(), 0.0);
        voice.release();
        assert!(voice.active && voice.steal_crossfading);
        assert!(!voice.playback[0].active);
        assert!(!voice.take_realism_attack());
        let mut outgoing_peak = 0.0_f32;
        for _ in 0..128 {
            outgoing_peak = outgoing_peak.max(voice.tick(&pool)[0].abs());
            assert_eq!(voice.playback[0].position, incoming_position);
        }
        assert!(outgoing_peak > 0.001);
        assert!(!voice.active);
        assert_eq!(voice.tick(&pool), [0.0; MAX_MIC_POSITIONS]);
    }

    #[test]
    fn pending_realism_markers_do_not_survive_release_reset_or_retrigger() {
        let (pool, zone) = tonal_sample(SAMPLE_RATE, 1.0, 220.0, 60);
        let mut voice = LevainVoice::new(SAMPLE_RATE);
        voice.trigger(
            NoteOnEvent::new(60, 0, 100),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );
        voice.delay_onset(88);
        voice.defer_realism_attack();
        voice.release();
        for _ in 0..128 {
            assert!(!voice.take_realism_attack());
            assert_eq!(voice.tick(&pool)[0], 0.0);
        }
        voice.trigger(
            NoteOnEvent::new(67, 1, 100),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );
        assert!(!voice.attack_is_pending());
        assert!(!voice.take_realism_attack());
        voice.defer_realism_attack();
        voice.start_crossfade(&NoteZones::single(zone), 69, 0.03, SAMPLE_RATE, &pool);
        assert!(!voice.take_realism_attack());
        voice.defer_realism_attack();
        voice.cancel_pending_attack();
        assert!(!voice.take_realism_attack());
    }

    // -----------------------------------------------------------------------
    // Source-rate vs output-rate playback (issue #3715)
    // -----------------------------------------------------------------------

    /// A one-shot sine sample decoded at `source_rate`, plus a zone whose root
    /// is `root_key`: the shape every rate-family probe below plays.
    fn tonal_sample(source_rate: f32, seconds: f32, freq: f32, root_key: u8) -> (SamplePool, Zone) {
        let frames = (seconds * source_rate).round() as u32;
        let data: Vec<f32> = (0..frames)
            .map(|frame| ((frame as f32 / source_rate) * freq * std::f32::consts::TAU).sin())
            .collect();
        let mut pool = SamplePool::new();
        let sample_id = pool
            .add(data, frames, 1, source_rate)
            .expect("test sample should fit the pool");
        let zone = Zone {
            id: 0,
            key: KeyRange { lo: 0, hi: 127 },
            vel: VelRange { lo: 0, hi: 127 },
            articulation: 0,
            rr_pos: 0,
            rr_len: 1,
            mic: 0,
            is_release: false,
            sample: SampleRef {
                sample_id,
                root_key,
                tune_cents: 0,
                start: 0,
                end: frames,
                loop_mode: LoopMode::NoLoop,
                loop_start: 0,
                loop_end: frames,
                loop_crossfade: 0,
            },
            amp_env: AdsrParams {
                attack: 0.001,
                decay: 0.001,
                sustain: 1.0,
                release: 0.001,
            },
            gain_db: 0.0,
        };
        (pool, zone)
    }

    /// Output frames a voice spends consuming its whole source — the issue's
    /// source-frame probe read backwards. Renders every frame and returns
    /// them, so the same pass measures the pitch a listener hears. The count
    /// stops when the playhead, not the release tail, is spent.
    fn render_until_playback_spent(
        voice: &mut LevainVoice,
        pool: &SamplePool,
        cap: usize,
    ) -> Vec<f32> {
        let mut out = Vec::with_capacity(cap);
        while voice.playback[0].active {
            out.push(voice.tick(pool)[0]);
            assert!(out.len() <= cap, "playback never ended within {cap} frames");
        }
        out
    }

    /// Rising crossings per output second over a rendered window — the pitch a
    /// listener measures, floored so interpolation ripple cannot count.
    fn rendered_hz(samples: &[f32], output_rate: f32) -> f32 {
        let peak = samples.iter().fold(0.0_f32, |acc, s| acc.max(s.abs()));
        assert!(
            peak > 1e-3,
            "render was silent (peak {peak}); nothing to measure"
        );
        let floor = peak * 0.25;
        let mut crossings = 0;
        let mut armed = false;
        for sample in samples {
            if *sample < -floor {
                armed = true;
            } else if *sample > floor && armed {
                crossings += 1;
                armed = false;
            }
        }
        crossings as f32 * output_rate / samples.len() as f32
    }

    /// The audit's own probe: a half-second 440 Hz recording decoded at
    /// 44.1 kHz must spend 22,050 output frames at a 44.1 kHz engine, 24,000
    /// at 48 kHz and 48,000 at 96 kHz — and measure 440 Hz at all three. The
    /// pre-fix voice advanced one source frame per output frame, so the 48 kHz
    /// render ended after 22,050 frames at ~479 Hz.
    #[test]
    fn half_second_source_spends_half_a_second_of_output_at_every_engine_rate() {
        for (output_rate, expected_frames) in [
            (44_100.0_f32, 22_050_usize),
            (48_000.0, 24_000),
            (96_000.0, 48_000),
        ] {
            let (pool, zone) = tonal_sample(44_100.0, 0.5, 440.0, 69);
            let mut voice = LevainVoice::new(output_rate);
            voice.trigger(
                NoteOnEvent::new(69, 0, 100),
                &NoteZones::single(zone),
                0,
                1.0,
                &pool,
            );

            let rendered = render_until_playback_spent(&mut voice, &pool, expected_frames * 2);
            // One frame of slack: the playhead crosses `end` mid-frame, and the
            // speed's f32 rounding can move that crossing by one tick. The
            // pre-fix bug misses by 1,950 or 26,000 frames, not by one.
            assert!(
                (rendered.len() as i64 - expected_frames as i64).abs() <= 1,
                "at {output_rate} Hz output the 22,050-frame source must take ~{expected_frames} output frames, took {}",
                rendered.len()
            );

            let hz = rendered_hz(&rendered, output_rate);
            assert!(
                (hz - 440.0).abs() < 440.0 * 0.05,
                "at {output_rate} Hz output the root-key render measured {hz:.1} Hz, not 440"
            );
        }
    }

    /// The rate ratio composes with the note-to-root transposition instead of
    /// being replaced by it: +3 semitones must render ~523.25 Hz and last
    /// source_frames / (2^(3/12) · 44100/48000) output frames at 48 kHz.
    #[test]
    fn transposition_composes_with_the_rate_ratio() {
        let (pool, zone) = tonal_sample(44_100.0, 0.5, 440.0, 69);
        let output_rate = 48_000.0;
        let mut voice = LevainVoice::new(output_rate);
        voice.trigger(
            NoteOnEvent::new(72, 0, 100),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );

        let expected_speed = 2.0_f64.powf(3.0 / 12.0) * (44_100.0 / 48_000.0);
        assert!(
            (voice.playback[0].base_speed - expected_speed).abs() < 1e-9,
            "base speed {} must be the transposition times the rate ratio {expected_speed}",
            voice.playback[0].base_speed
        );

        let expected_frames = 22_050.0 / expected_speed;
        let rendered = render_until_playback_spent(&mut voice, &pool, 100_000);
        // Half a frame of drift each way: the crossing tick rounds, the bug
        // does not. Pre-fix this render ran 22,050 frames — 8% short.
        assert!(
            (rendered.len() as f64 - expected_frames).abs() <= 1.0,
            "a +3-semitone note must shorten by the transposition alone: expected ~{expected_frames} output frames, took {}",
            rendered.len()
        );
    }

    /// A forward loop wraps once per source loop length divided by the total
    /// speed: with the ratio folded in, a 44.1 kHz loop on a 48 kHz engine
    /// takes 24,000 output frames per pass, not 22,050.
    #[test]
    fn loop_period_stretches_with_the_rate_ratio() {
        let (pool, mut zone) = tonal_sample(44_100.0, 0.5, 220.0, 69);
        zone.sample.loop_mode = LoopMode::Forward;
        zone.sample.loop_start = 0;
        zone.sample.loop_end = 22_050;
        let output_rate = 48_000.0;
        let mut voice = LevainVoice::new(output_rate);
        voice.trigger(
            NoteOnEvent::new(69, 0, 100),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );

        let ratio = 44_100.0 / 48_000.0;
        // Halfway through one loop pass: 12,000 output frames have consumed
        // exactly 11,025 source frames.
        for _ in 0..12_000 {
            voice.tick(&pool);
        }
        assert!(
            (voice.playback[0].position - 11_025.0).abs() < 0.01,
            "after 12,000 output frames the playhead must sit at source frame 11,025, got {}",
            voice.playback[0].position
        );
        // One full pass: 24,000 output frames wrap onto the loop start.
        for _ in 0..12_000 {
            voice.tick(&pool);
        }
        assert!(
            voice.playback[0].position < ratio * 2.0,
            "after 24,000 output frames the loop must have wrapped, playhead at {}",
            voice.playback[0].position
        );
    }

    /// Every secondary stream configures through the same route as the
    /// primary, so the legato crossfade, the true-legato transition and the
    /// CC1 dynamic layer all carry the ratio. Pre-fix, a legato slur at 48 kHz
    /// slurred sharp even when the primary note was correct.
    #[test]
    fn secondary_streams_inherit_the_rate_ratio() {
        let (pool, zone) = tonal_sample(44_100.0, 0.5, 440.0, 69);
        let (_pool_alt, zone_alt) = tonal_sample(44_100.0, 0.5, 440.0, 71);
        let output_rate = 48_000.0;
        let ratio = 44_100.0 / 48_000.0;

        // Crossfade legato: the incoming primary reconfigures against the pool.
        let mut voice = LevainVoice::new(output_rate);
        voice.trigger(
            NoteOnEvent::new(69, 0, 100),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );
        voice.start_crossfade(&NoteZones::single(zone_alt), 71, 0.05, output_rate, &pool);
        // zone_alt's root is 71 and the slur targets note 71: pitch-neutral, so
        // the ratio is the whole base speed.
        let expected = ratio;
        assert!(
            (voice.playback[0].base_speed - expected).abs() < 1e-9,
            "crossfade-legato primary base speed {} missing the ratio",
            voice.playback[0].base_speed
        );

        // True-legato transition sample in the secondary stream.
        let mut voice = LevainVoice::new(output_rate);
        voice.trigger(
            NoteOnEvent::new(69, 0, 100),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );
        let mut transitions = [None; MAX_MIC_POSITIONS];
        transitions[0] = Some(zone_alt.sample);
        let crossfade_out = [0.05; MAX_MIC_POSITIONS];
        voice.start_legato_transition(&transitions, &crossfade_out, 71, output_rate, &pool);
        assert!(
            (voice.crossfade_playback[0].base_speed - expected).abs() < 1e-9,
            "true-legato transition base speed {} missing the ratio",
            voice.crossfade_playback[0].base_speed
        );

        // CC1 dynamic layer stream.
        let mut voice = LevainVoice::new(output_rate);
        voice.trigger(
            NoteOnEvent::new(69, 0, 100),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );
        voice.set_dynamic_layer(0, &zone_alt, &zone, 71, &pool);
        assert!(
            (voice.layer_secondary[0].base_speed - expected).abs() < 1e-9,
            "dynamic-layer base speed {} missing the ratio",
            voice.layer_secondary[0].base_speed
        );
    }

    // -----------------------------------------------------------------------
    // Envelope stages must complete for any finite authored time (issue #1891)
    // -----------------------------------------------------------------------

    /// 1e9 s of attack is far past the point where the raw `1/(attack*sr)`
    /// increment falls under half an ULP of the accumulator near 1.0 — the
    /// ramp used to freeze a few hundred nanoseconds above zero and the held
    /// note never became audible. The floored increment must still carry the
    /// stage to full level, in `1/EPSILON` samples.
    #[test]
    fn an_absurd_authored_attack_still_reaches_full_level() {
        let mut env = AdsrEnvelope::new(SAMPLE_RATE);
        env.configure(&AdsrParams {
            attack: 1.0e9,
            decay: 0.0,
            sustain: 1.0,
            release: 0.2,
        });
        env.trigger();

        let bound = (1.0 / f32::EPSILON) as u64 + SAMPLE_RATE as u64;
        let mut ticks = 0_u64;
        while env.current_level() < 1.0 {
            assert!(
                ticks < bound,
                "attack never reached full level: stuck at {} after {ticks} ticks",
                env.current_level()
            );
            env.tick();
            ticks += 1;
        }
        assert!(
            ticks <= bound,
            "floored attack took {ticks} ticks, past the 1/EPSILON bound"
        );
    }

    /// The floor must only engage where the arithmetic cannot express the
    /// authored rate: a plain 1 s attack still completes in its own
    /// 44,100 samples, not at the 175 s floor.
    #[test]
    fn attacks_under_the_f32_limit_keep_their_authored_length() {
        let mut env = AdsrEnvelope::new(SAMPLE_RATE);
        let attack = 1.0_f32;
        env.configure(&AdsrParams {
            attack,
            decay: 0.0,
            sustain: 1.0,
            release: 0.2,
        });
        env.trigger();

        let expected = (attack * SAMPLE_RATE) as u64;
        // The f32 sum drifts, so "authored length" means within a percent —
        // the stall it must not be is eight million ticks away.
        let slack = (expected as f64 * 0.01) as i64;
        let mut ticks = 0_u64;
        while env.current_level() < 1.0 {
            ticks += 1;
            env.tick();
            assert!(
                ticks as i64 <= expected as i64 + slack,
                "1 s attack exceeded its authored {expected} samples"
            );
        }
        assert!(
            (ticks as i64 - expected as i64).abs() <= slack,
            "1 s attack completed in {ticks} ticks, expected ~{expected}"
        );
    }

    /// `exp(-1/(release*sr))` rounds to exactly `1.0` in f32 past ~700 s, so
    /// the old Release stage multiplied by 1.0 forever and the note rang
    /// until something else reclaimed the voice. The capped multiplier has to
    /// carry the stage down to its 1e-5 idle threshold in bounded time.
    #[test]
    fn an_absurd_authored_release_still_reaches_idle() {
        let mut env = AdsrEnvelope::new(SAMPLE_RATE);
        env.configure(&AdsrParams {
            attack: 0.0,
            decay: 0.0,
            sustain: 1.0,
            release: 1000.0,
        });
        env.trigger();
        while env.current_level() < 1.0 {
            env.tick();
        }
        env.release();

        // From 1.0 to the 1e-5 idle threshold at the capped rate is
        // ln(1e5)/EPSILON samples; the bound allows slack over that.
        let bound = (1.3 * (100_000.0_f32).ln() / f32::EPSILON) as u64;
        let mut ticks = 0_u64;
        while env.stage != EnvelopeStage::Idle {
            assert!(
                ticks < bound,
                "release never reached idle: stuck at {} after {ticks} ticks",
                env.current_level()
            );
            env.tick();
            ticks += 1;
        }
    }

    /// The Decay stage shares the Release arithmetic: past ~700 s its
    /// multiplier rounded to 1.0 and the level sat above sustain forever,
    /// never reaching Sustain. It must fall to the sustain in bounded time.
    #[test]
    fn an_absurd_authored_decay_still_reaches_sustain() {
        let mut env = AdsrEnvelope::new(SAMPLE_RATE);
        env.configure(&AdsrParams {
            attack: 0.0,
            decay: 1000.0,
            sustain: 0.5,
            release: 0.2,
        });
        env.trigger();
        while env.current_level() < 1.0 {
            env.tick();
        }

        // From 1.0 to within 0.001 of the 0.5 sustain is a 500:1 fall.
        let bound = (2.0 * (500.0_f32).ln() / f32::EPSILON) as u64;
        let mut ticks = 0_u64;
        while env.stage != EnvelopeStage::Sustain {
            assert!(
                ticks < bound,
                "decay never reached sustain: stuck at {} after {ticks} ticks",
                env.current_level()
            );
            env.tick();
            ticks += 1;
        }
    }

    // -----------------------------------------------------------------------
    // Reconfiguring mid-Decay must keep the fall continuous, not re-seed it
    // -----------------------------------------------------------------------

    /// An Attack/Release macro drag re-runs `configure` on every sounding
    /// voice through `set_envelope_scaling`. The macro never touches sustain,
    /// so nothing about the fall's targets changes — yet the old unconditional
    /// `decay_gap = 1 - sustain` reset sent a voice falling through 0.7
    /// straight back toward 1.0 on the next tick, an upward jump the player
    /// hears as a re-attack. The gap must be recomputed from the falling
    /// level, so the next tick continues from where the voice is.
    #[test]
    fn a_macro_reconfiguration_mid_decay_keeps_falling_from_the_current_level() {
        let (pool, mut zone) = silent_headed_sample(0, 44_100);
        zone.amp_env = AdsrParams {
            attack: 0.0,
            decay: 2.0,
            sustain: 0.5,
            release: 0.2,
        };
        let mut voice = LevainVoice::new(SAMPLE_RATE);
        voice.trigger(
            NoteOnEvent::new(60, 0, 100),
            &NoteZones::single(zone),
            0,
            1.0,
            &pool,
        );

        // Instant attack; drive the envelope alone into mid-Decay so the
        // reading is the envelope's own state, not the rendered gain.
        voice.amp_env.tick();
        while voice.amp_env.current_level() > 0.7 {
            voice.amp_env.tick();
        }
        let pre = voice.amp_env.current_level();
        assert!(
            (0.6..=0.7).contains(&pre),
            "helper must reach mid-Decay below the peak, got level {pre}"
        );
        assert_eq!(voice.amp_env.stage, EnvelopeStage::Decay);

        voice.set_envelope_scaling(EnvelopeScaling {
            attack: 1.0,
            release: 4.0,
        });

        let after = voice.amp_env.tick();
        assert!(
            (after - pre).abs() < 1e-3,
            "a reconfiguration mid-Decay must continue the fall from {pre}, next tick read {after}"
        );
        assert!(
            after < 0.9,
            "the envelope must not snap back toward full scale, tick read {after}"
        );
    }

    /// Raising the sustain above the level a Decay is already at clamps the
    /// recomputed gap to zero: the voice settles onto the new sustain and
    /// holds there, rather than restarting its fall from full scale.
    #[test]
    fn raising_sustain_above_a_falling_level_clamps_the_gap_and_holds() {
        let mut env = AdsrEnvelope::new(SAMPLE_RATE);
        env.configure(&AdsrParams {
            attack: 0.0,
            decay: 2.0,
            sustain: 0.5,
            release: 0.2,
        });
        env.trigger();
        env.tick(); // instant attack lands at 1.0 and enters Decay
        while env.current_level() > 0.7 {
            env.tick();
        }
        let pre = env.current_level();
        assert!(
            (0.6..=0.7).contains(&pre),
            "helper must reach mid-Decay below the peak, got level {pre}"
        );

        env.configure(&AdsrParams {
            attack: 0.0,
            decay: 2.0,
            sustain: 0.8,
            release: 0.2,
        });

        let after = env.tick();
        assert_eq!(
            env.stage,
            EnvelopeStage::Sustain,
            "a clamped-to-zero gap must settle the stage on the next tick"
        );
        assert!(
            (after - 0.8).abs() < 1e-4,
            "the voice must settle onto the raised sustain, tick read {after}"
        );
        for _ in 0..1000 {
            let held = env.tick();
            assert!(
                (held - 0.8).abs() < 1e-4,
                "the raised sustain must hold, tick read {held}"
            );
        }
    }

    #[test]
    fn one_pole_advance_steps_by_elapsed_frames_and_its_declared_tau() {
        let mut smoother = OnePoleSmoother::new(0.0, 0.1, 48_000.0);
        smoother.set_target(1.0);
        smoother.advance(4_800);
        assert!(
            (smoother.current - (1.0 - (-1.0_f32).exp())).abs() < 1e-5,
            "one 0.1 s tau must move 63.2 %, got {}",
            smoother.current
        );

        let mut split = OnePoleSmoother::new(0.0, 0.1, 48_000.0);
        split.set_target(1.0);
        for _ in 0..36 {
            split.advance(128);
        }
        let mut whole = OnePoleSmoother::new(0.0, 0.1, 48_000.0);
        whole.set_target(1.0);
        whole.advance(4_608);
        assert!(
            (split.current - whole.current).abs() < 1e-5,
            "36 × 128 frames ({}) must equal one 4608-frame span ({})",
            split.current,
            whole.current
        );

        let mut per_sample = OnePoleSmoother::new(0.0, 0.1, 48_000.0);
        per_sample.set_target(1.0);
        for _ in 0..128 {
            per_sample.tick();
        }
        let mut per_block = OnePoleSmoother::new(0.0, 0.1, 48_000.0);
        per_block.set_target(1.0);
        per_block.advance(128);
        assert!(
            (per_sample.current - per_block.current).abs() < 1e-5,
            "tick is advance(1): 128 ticks ({}) vs one 128-frame advance ({})",
            per_sample.current,
            per_block.current
        );

        let mut immediate = OnePoleSmoother::new(0.0, 0.0, 48_000.0);
        immediate.set_target(1.0);
        assert_eq!(immediate.advance(16), 1.0);
    }
}
