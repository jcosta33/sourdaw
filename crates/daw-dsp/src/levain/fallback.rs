//! Fallback tone generator — a simple sine wave used after a direct `clear_zones`
//! reset arms it.
//!
//! Scope, precisely: `LevainEngine::clear_zones` is the only operation that arms
//! it, and `build_zone_map` disarms it. The sample loader's `begin_sample_bank`
//! path does not arm it; starting a load does not itself arm the fallback. It
//! is **not** a guarantee that the instrument always responds to MIDI: an
//! engine that has never begun a load and never called `clear_zones` renders
//! silence by design, because a sine standing in for missing content is audible
//! garbage that reads as working. The warm, gently enveloped sine confirms MIDI connectivity.

use std::f32::consts::TAU;

/// Maximum fallback voices.
pub(super) const MAX_FALLBACK_VOICES: usize = 16;

// 12-TET anchor, restated per the TS↔Rust lockstep rule (no crate edge
// exists to the owners): every copy of these three constants must agree on
// the A4 anchor.

/// Concert-A reference frequency the 12-TET grid is anchored to.
const STANDARD_A4_HZ: f32 = 440.0;
/// MIDI note number of concert A on that grid.
const A4_MIDI_NOTE: f32 = 69.0;
/// Semitones per octave in twelve-tone equal temperament.
const SEMITONES_PER_OCTAVE: f32 = 12.0;

#[derive(Clone, Copy)]
struct FallbackVoice {
    active: bool,
    note: u8,
    channel: u8,
    generation: u64,
    phase: f32,
    freq: f32,
    amp: f32,
    amp_target: f32,
    /// Exponential decay coefficient for release.
    release_coeff: f32,
    releasing: bool,
}

impl FallbackVoice {
    fn new() -> Self {
        Self {
            active: false,
            note: 0,
            channel: 0,
            generation: 0,
            phase: 0.0,
            freq: 440.0,
            amp: 0.0,
            amp_target: 0.0,
            release_coeff: 0.9995,
            releasing: false,
        }
    }

    fn trigger(&mut self, note: u8, channel: u8, generation: u64, velocity: f32, sample_rate: f32) {
        self.active = true;
        self.note = note;
        self.channel = channel;
        self.generation = generation;
        self.phase = 0.0;
        self.freq =
            STANDARD_A4_HZ * (2.0_f32).powf((note as f32 - A4_MIDI_NOTE) / SEMITONES_PER_OCTAVE);
        self.amp_target = velocity * 0.6; // audible through the gain chain
        self.amp = 0.0;
        self.releasing = false;
        // Release: ~300ms decay
        self.release_coeff = (-1.0 / (0.3 * sample_rate)).exp();
    }

    fn release(&mut self) {
        self.releasing = true;
    }

    #[inline]
    fn tick(&mut self, sample_rate: f32) -> f32 {
        if !self.active {
            return 0.0;
        }

        // Simple attack (~5ms)
        if !self.releasing {
            self.amp += (self.amp_target - self.amp) * 0.02;
        } else {
            self.amp *= self.release_coeff;
            if self.amp < 1e-5 {
                self.active = false;
                return 0.0;
            }
        }

        self.phase += self.freq / sample_rate;
        if self.phase >= 1.0 {
            self.phase -= 1.0;
        }

        let sine = (self.phase * TAU).sin();

        // Add a touch of second harmonic for warmth
        let harm2 = (self.phase * 2.0 * TAU).sin() * 0.15;

        (sine + harm2) * self.amp
    }
}

/// Fallback tone engine — used when no samples are loaded.
pub struct FallbackToneEngine {
    voices: [FallbackVoice; MAX_FALLBACK_VOICES],
    sample_rate: f32,
    pub enabled: bool,
}

impl FallbackToneEngine {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            voices: [FallbackVoice::new(); MAX_FALLBACK_VOICES],
            sample_rate,
            // Deliberately disarmed at construction. `LevainEngine::clear_zones`
            // is the only writer that arms it; the current sample loader path
            // through `begin_sample_bank` does not, so starting a load does not
            // arm it. The fallback only sounds after that direct reset, not
            // merely because a load has begun.
            //
            // Arming at construction would make an engine that never began a
            // load sing a sine instead of rendering silence, which substitutes a
            // test tone for the instrument's actual content. Silence is a symptom
            // a listener reports; a plausible tone is one they do not.
            enabled: false,
        }
    }

    pub fn note_on(&mut self, note: u8, velocity: f32) {
        self.note_on_with_identity(note, 0, 0, velocity);
    }

    pub fn note_on_with_identity(
        &mut self,
        note: u8,
        channel: u8,
        generation: u64,
        velocity: f32,
    ) {
        if !self.enabled {
            return;
        }

        let idx = self.find_free();
        self.voices[idx].trigger(note, channel, generation, velocity, self.sample_rate);
    }

    pub fn note_off(&mut self, note: u8) {
        self.note_off_matching(note, None);
    }

    pub fn note_off_matching(&mut self, note: u8, channel: Option<u8>) {
        for voice in self.voices.iter_mut() {
            if voice.active
                && voice.note == note
                && !voice.releasing
                && channel.is_none_or(|target| voice.channel == target)
            {
                voice.release();
            }
        }
    }

    pub fn release_generation(&mut self, note: u8, channel: Option<u8>, generation: u64) -> bool {
        let mut released = false;
        for voice in self.voices.iter_mut() {
            if voice.active
                && voice.note == note
                && !voice.releasing
                && voice.generation == generation
                && channel.is_none_or(|target| voice.channel == target)
            {
                voice.release();
                released = true;
            }
        }
        released
    }

    pub fn has_started_note(&self, note: u8) -> bool {
        self.has_started_note_matching(note, None)
    }

    pub fn has_started_note_matching(&self, note: u8, channel: Option<u8>) -> bool {
        self.voices.iter().any(|voice| {
            voice.active
                && voice.note == note
                && !voice.releasing
                && channel.is_none_or(|target| voice.channel == target)
        })
    }

    pub(super) fn collect_held_matching(
        &self,
        note: u8,
        channel: Option<u8>,
        out: &mut [(u8, u64); MAX_FALLBACK_VOICES],
    ) -> usize {
        let mut count = 0;
        for voice in self.voices.iter() {
            if voice.active
                && voice.note == note
                && !voice.releasing
                && channel.is_none_or(|target| voice.channel == target)
                && count < out.len()
            {
                out[count] = (voice.channel, voice.generation);
                count += 1;
            }
        }
        count
    }

    pub fn release_all(&mut self) {
        for voice in self.voices.iter_mut() {
            if voice.active && !voice.releasing {
                voice.release();
            }
        }
    }

    /// Render one sample (mono).
    #[inline]
    pub fn tick(&mut self) -> f32 {
        let mut sum = 0.0_f32;
        for voice in self.voices.iter_mut() {
            if voice.active {
                sum += voice.tick(self.sample_rate);
            }
        }
        sum
    }

    pub fn has_active_voices(&self) -> bool {
        self.voices.iter().any(|v| v.active)
    }

    pub fn active_count(&self) -> usize {
        self.voices.iter().filter(|v| v.active).count()
    }

    fn find_free(&self) -> usize {
        for (i, v) in self.voices.iter().enumerate() {
            if !v.active {
                return i;
            }
        }
        // Steal oldest releasing voice, or just voice 0
        for (i, v) in self.voices.iter().enumerate() {
            if v.releasing {
                return i;
            }
        }
        0
    }
}
