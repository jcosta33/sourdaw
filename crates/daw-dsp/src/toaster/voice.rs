//! Drum voice — renders one active drum hit.
//!
//! Voices are pooled and recycled. When a pad is triggered, a free voice
//! (or the oldest voice) is assigned. Each voice holds its own synth
//! engine instance and filter state. The engine owns its natural tail.
//! A choke can retire it earlier, without limiting long unchoked hits.

use std::f32::consts::TAU;

use super::{
    engines::{hihat_909::CYMBAL_SOURCE, DrumEngineResources, DrumEngineType, DrumSynthEngine},
    pad::{Pad, PadLockOverlay},
};
use crate::primitives::{flush_denormal, hz_from_normalized_cutoff, q_from_normalized_resonance};

/// Kit options applied when a voice snapshots a pad for a hit.
#[derive(Clone, Copy, Default)]
pub(super) struct KitVoiceOptions {
    pub(super) circuit_crunch: bool,
    pub(super) percussion_shaping: bool,
    pub(super) balanced_voices: bool,
}

/// The render-time reads a parameter-locked hit must carry on its own voice
/// (#4636).
///
/// Most pad parameters are baked into the voice at `trigger` from the
/// overlaid pad clone, but the block renderer reads a handful live from the
/// stored pad — pan gains, bus routing, the reverb/delay sends — and the
/// transient shaper is one stateful processor per pad. A hit that locked any
/// of those snapshots the overlaid value here; the render loop prefers the
/// snapshot over the pad's live value, so the lock sounds on its own hit and
/// nowhere else. `None` fields fall through to the pad, which keeps panel
/// edits live for a ringing unlocked voice exactly as before.
///
/// Plain numeric options: assigning them at `note_on` allocates nothing.
#[derive(Clone, Copy, Default)]
pub struct PadLockOverrides {
    /// Constant-power pan gains computed from the overlaid pan at `note_on`,
    /// matching the per-block pad precompute's formula.
    pub pan_gains: Option<(f32, f32)>,
    pub bus_route: Option<u8>,
    pub send_reverb: Option<f32>,
    pub send_delay: Option<f32>,
    pub transient_attack: Option<f32>,
    pub transient_sustain: Option<f32>,
}

impl PadLockOverrides {
    /// Snapshot the render-time parameters the staged overlay touched, read
    /// from the overlaid pad so the voice carries the same clamped values the
    /// persistent write would have installed before the hit (#4636).
    pub fn from_staged(staged: &PadLockOverlay, overlaid: &Pad) -> Self {
        // Id positions in TOASTER_PAD_PARAM_IDS order; the trigger-time
        // parameters have no entry because the voice already baked them from
        // the overlaid pad.
        const PAN: usize = 1;
        const SEND_REVERB: usize = 11;
        const SEND_DELAY: usize = 12;
        const TRANSIENT_ATTACK: usize = 13;
        const TRANSIENT_SUSTAIN: usize = 14;
        const BUS_ROUTE: usize = 15;
        Self {
            pan_gains: staged[PAN].map(|_| {
                let pan = overlaid.pan;
                (
                    ((1.0_f32 - pan) * 0.5).sqrt(),
                    ((1.0_f32 + pan) * 0.5).sqrt(),
                )
            }),
            bus_route: staged[BUS_ROUTE].map(|_| overlaid.bus_route),
            send_reverb: staged[SEND_REVERB].map(|_| overlaid.send_reverb),
            send_delay: staged[SEND_DELAY].map(|_| overlaid.send_delay),
            transient_attack: staged[TRANSIENT_ATTACK].map(|_| overlaid.transient_attack),
            transient_sustain: staged[TRANSIENT_SUSTAIN].map(|_| overlaid.transient_sustain),
        }
    }
}

/// Simple state-variable filter for per-voice filtering.
pub struct SvfFilter {
    ic1: f32,
    ic2: f32,
    cutoff: f32,    // normalized 0-1
    resonance: f32, // normalized 0-1
}

impl SvfFilter {
    pub fn new() -> Self {
        Self {
            ic1: 0.0,
            ic2: 0.0,
            cutoff: 1.0,
            resonance: 0.0,
        }
    }

    pub fn reset(&mut self) {
        self.ic1 = 0.0;
        self.ic2 = 0.0;
    }

    pub fn set(&mut self, cutoff: f32, resonance: f32) {
        self.cutoff = cutoff;
        self.resonance = resonance;
    }

    /// Process one sample, returns lowpass output.
    pub fn tick(&mut self, input: f32, sample_rate: f32) -> f32 {
        // Map normalized cutoff back to frequency. `Pad::set_param` normalises
        // Hz against the span's true width; this used to re-expand with
        // `20.0 * (self.cutoff * 10.0).exp2()`, rounding `log2(1000) = 9.9658`
        // up to 10 and delivering every corner sharp by `2^(0.0342 * cutoff)` —
        // 2.06% at 7.5 kHz, 2.40% at the top. Its `.min(20_000.0)` bound to
        // `exp2()` rather than the product, so it compared a unitless 1024
        // against a frequency and the real ceiling was 20480 Hz. Both directions
        // live in `primitives::cutoff`, which also owns the saturation.
        let freq = hz_from_normalized_cutoff(self.cutoff);
        let g = (TAU * freq / sample_rate * 0.5).tan();
        // `k` is 1/Q in this topology, so re-expanding the normalised resonance
        // has to go through Q. It used to read `2.0 - 1.9 * self.resonance` —
        // linear in damping and capped at Q = 10, against a comment claiming
        // "Q from 0.5 to 20". `Pad::set_param` normalises Q linearly, so the two
        // stages composed into a knob that moved delivered Q 0.50 → 0.79 across
        // its entire useful travel.
        let k = 1.0 / q_from_normalized_resonance(self.resonance);
        let a1 = 1.0 / (1.0 + g * (g + k));
        let a2 = g * a1;
        let a3 = g * a2;

        let v3 = input - self.ic2;
        let v1 = a1 * self.ic1 + a2 * v3;
        let v2 = self.ic2 + a2 * self.ic1 + a3 * v3;
        self.ic1 = flush_denormal(2.0 * v1 - self.ic1);
        self.ic2 = flush_denormal(2.0 * v2 - self.ic2);

        v2 // lowpass output
    }
}

impl Default for SvfFilter {
    fn default() -> Self {
        Self::new()
    }
}

/// Exponential decay envelope used for amplitude shaping.
pub struct ExpDecayEnv {
    pub value: f32,
    pub coeff: f32,
}

impl ExpDecayEnv {
    pub fn new() -> Self {
        Self {
            value: 0.0,
            coeff: 0.999,
        }
    }

    pub fn trigger(&mut self, level: f32, decay_time: f32, sample_rate: f32) {
        self.value = level;
        if decay_time > 0.0 {
            self.coeff = (-1.0 / (decay_time * sample_rate)).exp();
        } else {
            self.coeff = 0.0;
        }
    }

    #[inline]
    pub fn tick(&mut self) -> f32 {
        self.value *= self.coeff;
        self.value
    }

    pub fn is_active(&self) -> bool {
        self.value > 1e-6
    }
}

impl Default for ExpDecayEnv {
    fn default() -> Self {
        Self::new()
    }
}

/// A single drum voice that renders one active hit.
pub struct DrumVoice {
    pub active: bool,
    pub pad_index: u8,
    /// MIDI channel of the hit, used by channel-scoped pad releases.
    pub channel: u8,
    /// Source-owned voice identity for releases that must survive same-channel
    /// overlaps between distinct sources.
    pub voice_id: Option<u32>,
    pub velocity: f32,
    pub age: u32,
    /// Render-time values this hit locked, or empty for an unlocked hit.
    /// Reassigned at every `note_on`, so a recycled voice never carries the
    /// previous hit's locks (#4636).
    pub lock_overrides: PadLockOverrides,
    engines: [DrumSynthEngine; DrumEngineType::COUNT],
    active_engine_index: usize,
    crunch_mix: f32,
    source_gain: f32,
    filter: SvfFilter,
    filter_active: bool,
    choke_multiplier: f32,
    choke_decay: f32,
}

impl DrumVoice {
    pub fn new(sample_rate: f32, resources: &DrumEngineResources) -> Self {
        Self {
            active: false,
            pad_index: 0,
            channel: 0,
            voice_id: None,
            velocity: 0.0,
            age: 0,
            lock_overrides: PadLockOverrides::default(),
            engines: DrumEngineType::ALL.map(|engine_type| {
                DrumSynthEngine::new_with_resources(engine_type, sample_rate, resources)
            }),
            active_engine_index: DrumEngineType::Kick.index(),
            crunch_mix: 0.0,
            source_gain: 1.0,
            filter: SvfFilter::new(),
            filter_active: false,
            choke_multiplier: 1.0,
            choke_decay: 1.0,
        }
    }

    /// Assign this voice to a pad and trigger it with legacy percussion voicing.
    pub fn trigger(
        &mut self,
        pad_index: u8,
        pad: &Pad,
        velocity: f32,
        midi_note: u8,
        sample_rate: f32,
        circuit_crunch: bool,
    ) {
        self.trigger_with_kit_options(
            pad_index,
            pad,
            velocity,
            midi_note,
            sample_rate,
            KitVoiceOptions {
                circuit_crunch,
                ..KitVoiceOptions::default()
            },
        );
    }

    pub(super) fn trigger_with_kit_options(
        &mut self,
        pad_index: u8,
        pad: &Pad,
        velocity: f32,
        midi_note: u8,
        sample_rate: f32,
        kit_options: KitVoiceOptions,
    ) {
        let level = velocity * pad.volume;
        self.active = true;
        self.pad_index = pad_index;
        self.velocity = level;
        self.age = 0;
        self.choke_multiplier = 1.0;
        self.choke_decay = 1.0;

        self.active_engine_index = pad.engine_type.index();
        self.source_gain =
            if kit_options.balanced_voices && pad.calibrated_tom_engine != Some(pad.engine_type) {
                pad.engine_type.balanced_source_gain()
            } else {
                1.0
            };
        self.crunch_mix = if kit_options.circuit_crunch && pad.engine_type.uses_circuit_crunch() {
            // Cap the wet share at 50% to keep loud transients and velocity contrast.
            pad.drive * 0.05
        } else {
            0.0
        };
        let engine = &mut self.engines[self.active_engine_index];

        // A voice snapshots the pad before it starts. Several engines derive their
        // oscillator frequency and envelope coefficients inside `trigger`, so
        // applying these values afterwards makes a fresh/recycled voice play the
        // previous sound for its entire hit.
        let pitch_offset = if !pad.resonator_tuning
            && matches!(
                pad.engine_type,
                DrumEngineType::Kick808
                    | DrumEngineType::Tom808Low
                    | DrumEngineType::Tom808Mid
                    | DrumEngineType::Tom808High
            ) {
            0.0
        } else {
            midi_note as f32 - 60.0 + pad.tune
        };
        engine.reset_engine_params(pad.modal_preset);
        engine.set_param("open", if pad.is_open { 1.0 } else { 0.0 });
        engine.set_param("tune", pitch_offset);
        engine.set_param("decay", pad.decay);
        engine.set_param("tone", pad.tone);
        engine.set_param("drive", pad.drive);
        engine.set_param("snappy", pad.snappy);
        engine.set_param("noise_color", pad.noise_color);
        if pad.base_freq > 1.0 {
            engine.set_param("base_freq", pad.base_freq);
        }
        engine.set_param("pitch_amount", pad.pitch_amount);
        engine.set_param("pitch_decay", pad.pitch_decay);
        engine.set_param("noise_level", pad.noise_level);
        // In shaped kits an explicit FM amount is Tone's neutral anchor.
        // Legacy kits always use the saved override as-is.
        let percussion_tone = kit_options.percussion_shaping.then_some(pad.tone);
        if let Some(value) = pad.mod_ratio {
            engine.set_param("mod_ratio", value);
        }
        if let Some(value) = pad.mod_amount {
            engine.set_authored_fm_amount(value, percussion_tone);
        }
        if let Some(value) = pad.feedback {
            engine.set_param("feedback", value);
        }
        if pad.use_cymbal_buffer {
            engine.set_param(CYMBAL_SOURCE, 1.0);
        }
        match engine {
            DrumSynthEngine::Cymbal(engine) => {
                engine.trigger_pad(pad.cymbal_articulation, velocity, level, sample_rate);
            }
            DrumSynthEngine::Shaker(engine) => {
                engine.trigger_pad(
                    pad.hand_percussion_articulation,
                    velocity,
                    level,
                    sample_rate,
                );
            }
            DrumSynthEngine::Brush(engine) => engine.trigger(velocity, level, sample_rate),
            DrumSynthEngine::CrossStick(engine) => engine.trigger(velocity, level, sample_rate),
            _ => engine.trigger(level, sample_rate, percussion_tone),
        }

        // Setup filter
        self.filter.reset();
        self.filter.set(pad.filter_cutoff, pad.filter_resonance);
        self.filter_active = pad.filter_cutoff < 0.99;
    }

    pub fn release(&mut self) {
        self.engines[self.active_engine_index].release();
        // ~10ms fast fade out at typical sample rates to prevent choke clicks
        self.choke_decay = 0.99;
    }

    /// Process one sample, returns mono output.
    pub fn tick(&mut self, sample_rate: f32) -> f32 {
        if !self.active {
            return 0.0;
        }

        self.age += 1;

        let engine = &mut self.engines[self.active_engine_index];
        let mut sample = engine.tick(sample_rate);
        if self.crunch_mix > 0.0 {
            // The softsign has unity slope near silence and bends even quiet
            // circuit hits without increasing peak gain.
            let saturated = sample / (1.0 + 16.0 * sample.abs());
            sample += self.crunch_mix * (saturated - sample);
        }
        if self.source_gain != 1.0 {
            sample *= self.source_gain;
        }

        // Apply choke fade out if released
        sample *= self.choke_multiplier;
        if self.choke_decay < 1.0 {
            self.choke_multiplier *= self.choke_decay;
            if self.choke_multiplier < 1e-4 {
                self.active = false;
                self.choke_multiplier = 0.0;
            }
        }

        // Apply per-voice filter if cutoff is not fully open
        let filtered = if self.filter_active {
            self.filter.tick(sample, sample_rate)
        } else {
            sample
        };

        // Check if engine is done
        if !engine.is_active() {
            self.active = false;
        }

        filtered
    }
}

#[cfg(test)]
mod retirement {
    use super::{DrumEngineResources, DrumEngineType, DrumVoice, Pad};

    #[test]
    fn pooled_hits_retire_with_their_engine_and_preserve_long_tails() {
        for rate in [44_100, 48_000, 96_000] {
            let sr = rate as f32;
            let resources = DrumEngineResources::new();
            let mut voice = DrumVoice::new(sr, &resources);
            for kind in DrumEngineType::ALL {
                let mut pad = Pad::new(kind);
                pad.decay = 1.0;
                voice.trigger(0, &pad, 1.0, 36, sr, false);
                let mut tail_peak = 0.0_f32;
                let mut frames = 0;
                // The cymbal can decay for eight seconds per e-fold. At 1e-6
                // its natural retirement is near 111 seconds. This bound
                // limits the test loop only.
                while voice.active && frames < 150 * rate {
                    let sample = voice.tick(sr);
                    assert!(sample.is_finite());
                    if frames >= 2 * rate {
                        tail_peak = tail_peak.max(sample.abs());
                    }
                    frames += 1;
                }
                assert!(!voice.active, "{kind:?} did not retire at {rate} Hz");
                assert!(!voice.engines[voice.active_engine_index].is_active());
                assert_eq!(voice.tick(sr), 0.0);
                if kind == DrumEngineType::Kick808 {
                    assert!(tail_peak > 1e-5, "truncated kick at {rate} Hz");
                }
            }
        }
    }

    #[test]
    fn choke_retires_early_and_retrigger_clears_the_fade() {
        for sr in [44_100.0, 48_000.0, 96_000.0] {
            let resources = DrumEngineResources::new();
            let mut voice = DrumVoice::new(sr, &resources);
            let mut pad = Pad::new(DrumEngineType::Kick808);
            pad.decay = 1.0;
            voice.trigger(0, &pad, 1.0, 36, sr, false);
            for _ in 0..1024 {
                voice.tick(sr);
            }
            voice.release();
            for _ in 0..1024 {
                voice.tick(sr);
            }
            assert!(!voice.active);
            assert_eq!(voice.tick(sr), 0.0);
            voice.trigger(1, &pad, 1.0, 36, sr, false);
            voice.release();
            for _ in 0..128 {
                voice.tick(sr);
            }
            voice.trigger(2, &pad, 1.0, 36, sr, false);
            for _ in 0..1024 {
                voice.tick(sr);
            }
            let peak = (0..1024)
                .map(|_| voice.tick(sr).abs())
                .fold(0.0_f32, f32::max);
            assert!(voice.active && peak > 1e-3);
            assert_eq!(voice.pad_index, 2);
        }
    }
}
