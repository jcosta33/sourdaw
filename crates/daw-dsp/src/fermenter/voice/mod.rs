/// Single synthesizer voice — owns oscillator, filter, envelopes, LFO.
use super::additive::AdditiveEngine;
use super::chaos::{LorenzMod, PerlinMod};
use super::envelope::{AdsrTimes, Envelope};
use super::filter::{
    formant_morph_from_cutoff, DiodeLadder, FilterMode, FormantFilter, MoogLadder, Ms20Filter,
    SemFilter, SvfFilter,
};
use super::fm::FmEngine;
use super::granular::GranularEngine;
use super::lfo::Lfo;
use super::modulation::ModMatrix;
use super::mseg::Mseg;
use super::noise::NoiseGen;
use super::oscillator::{PolyBlepOsc, UnisonOsc, Wavetable, WavetableOsc};
use super::physical::KarplusStrong;
use super::sampler::SamplerEngine;
use super::spectral::SpectralWarp;
use super::stepseq::StepSequencer;

mod render;

#[cfg(test)]
mod tests;

/// Per-channel bank of all six selectable filter models for one voice.
///
/// Stereo voices (`unison_voices > 1` or stereo granular) run independent left
/// and right banks so each channel's filter states stay uncorrupted; mono
/// voices run only the left bank.
#[derive(Clone)]
struct VoiceFilterBank {
    svf: SvfFilter,
    moog: MoogLadder,
    diode: DiodeLadder,
    formant: FormantFilter,
    ms20: Ms20Filter,
    sem: SemFilter,
}

impl VoiceFilterBank {
    fn new() -> Self {
        Self {
            svf: SvfFilter::new(),
            moog: MoogLadder::new(),
            diode: DiodeLadder::new(),
            formant: FormantFilter::new(),
            ms20: Ms20Filter::new(),
            sem: SemFilter::new(),
        }
    }

    pub(super) fn set_block_params(&mut self, drive: f32, mode: FilterMode) {
        self.svf.set_drive(drive);
        self.svf.set_mode(mode);
        self.moog.set_drive(drive);
        self.diode.set_drive(drive);
        self.formant.set_drive(drive);
        self.ms20.set_drive(drive);
        self.sem.set_drive(drive);
    }

    fn reset(&mut self) {
        self.svf.reset();
        self.moog.reset();
        self.diode.reset();
        self.formant.reset();
        self.ms20.reset();
        self.sem.reset();
    }

    #[inline]
    pub(super) fn process(
        &mut self,
        input: f32,
        filter_model: u8,
        filter_mode: FilterMode,
        cutoff: f32,
        resonance: f32,
        sample_rate: f32,
    ) -> f32 {
        match filter_model {
            1 => self.moog.process(input, cutoff, resonance, sample_rate),
            2 => self.diode.process(input, cutoff, resonance, sample_rate),
            3 => {
                let morph = formant_morph_from_cutoff(cutoff);
                self.formant.process(input, morph, resonance, sample_rate)
            }
            4 => self.ms20.process(input, cutoff, resonance, sample_rate),
            5 => {
                // Map filter_mode (0-3) to morph (0.0-1.0)
                let mode_val = match filter_mode {
                    FilterMode::Lowpass => 0.0,
                    FilterMode::Highpass => 1.0,
                    FilterMode::Bandpass => 2.0,
                    FilterMode::Notch => 3.0,
                };
                let morph = mode_val / 3.0;
                self.sem
                    .process(input, cutoff, resonance, morph, sample_rate)
            }
            _ => self.svf.process(input, cutoff, resonance, sample_rate),
        }
    }
}

// 12-TET anchor, restated per the TS↔Rust lockstep rule (no crate edge
// exists to the owners): every copy of these three constants must agree on
// the A4 anchor.

/// Concert-A reference frequency the 12-TET grid is anchored to.
const STANDARD_A4_HZ: f32 = 440.0;
/// MIDI note number of concert A on that grid.
const A4_MIDI_NOTE: f32 = 69.0;
/// Semitones per octave in twelve-tone equal temperament.
const SEMITONES_PER_OCTAVE: f32 = 12.0;

/// Equal-tempered frequency of a MIDI note, A4 = 440 Hz.
///
/// Shared so that the pitch a note glides *to* and the pitch a later note glides
/// *from* are computed by one expression: `MasterSynth` records a played note's
/// frequency as the next glide's origin, and an origin that disagreed with the
/// destination formula by even a rounding step would put an audible sub-cent
/// ramp on a note that should have snapped.
pub(super) fn note_frequency(note: u8) -> f32 {
    STANDARD_A4_HZ * 2.0f32.powf((note as f32 - A4_MIDI_NOTE) / SEMITONES_PER_OCTAVE)
}

/// All per-block parameters passed from MasterSynth to Voice::render.
pub struct VoiceParams<'a> {
    pub tables: &'a [Wavetable],
    pub base_cutoff: f32,
    pub resonance: f32,
    pub filter_mode: FilterMode,
    pub filter_drive: f32,
    pub filter_keytrack: f32,
    pub lfo_rate: f32,
    pub lfo_shape: u8,
    pub lfo_filter_amount: f32,
    pub mod_matrix: &'a ModMatrix,
    pub sample_rate: f32,
    pub osc_level: f32,
    pub osc_coarse: f32,
    pub osc_fine: f32,
    pub filter_model: u8,
    pub mseg_to_filter: f32,
    pub seq_rate: f32,
    pub seq_to_pitch: f32,
    pub per_voice_drive: f32,
    pub warp_mode: u8,
    pub warp_amount: f32,
    pub audio_mod_rate: f32,  // 0-5000 Hz
    pub audio_mod_depth: f32, // 0-1
    pub audio_mod_target: u8, // 0=off, 1=pitch(FM), 2=amplitude(AM), 3=filter
    pub chaos_amount: f32,    // 0-1, how much Lorenz/Perlin modulates
    pub chaos_speed: f32,     // 0.01-10, speed of chaos modulators
}

pub struct Voice {
    pub active: bool,
    pub note: u8,
    /// MIDI channel this voice was triggered on. Together with `note` and
    /// `held` this is the voice's per-note expression address: under MPE each
    /// sounding note owns its own member channel, so two simultaneous voices at
    /// the same pitch are told apart by channel.
    pub channel: u8,
    /// True from note-on until note-off. A voice whose release tail is still
    /// ringing stays `active` but is no longer `held`, so a same-pitch
    /// retrigger cannot bend the note the player already let go.
    pub held: bool,
    pub velocity: f32,
    pub frequency: f32,

    osc: WavetableOsc,
    polyblep_osc: PolyBlepOsc,
    unison_osc: UnisonOsc,
    noise_gen: NoiseGen,
    filter_l: VoiceFilterBank,
    filter_r: VoiceFilterBank,
    was_stereo: bool,
    fm_engine: FmEngine,
    ks_engine: Option<Box<KarplusStrong>>,
    granular_engine: Option<Box<GranularEngine>>,
    additive: Option<Box<AdditiveEngine>>,
    sampler: Option<Box<SamplerEngine>>,
    amp_env: Envelope,
    filter_env: Envelope,
    lfo: Lfo,
    audio_lfo: Lfo, // Second LFO for audio-rate modulation (up to 5000 Hz)
    spectral_warp: SpectralWarp,
    /// Fundamental phase the time-domain warp reads on engines that render
    /// through no single oscillator of their own (FM, String, Granular,
    /// Additive, Sampler).
    warp_phase: f32,
    mseg: Mseg,
    step_seq: StepSequencer,
    lorenz: LorenzMod,
    perlin: PerlinMod,

    // Engine selection: 0=wavetable, 1=polyblep, 2=FM, 3=karplus-strong, 4=granular, 5=additive, 6=sampler
    pub engine: u8,

    target_freq: f32,
    current_freq: f32,
    glide_coeff: f32,

    noise_level: f32,

    unison_voices: usize,
    unison_detune: f32,
    unison_spread: f32,

    drift_phase: f32,
    drift_value: f32,
    drift_amount: f32, // 0-1, maps to 0-5 cents of random drift

    /// Member-channel pitch bend in semitones (MPE member default range ±48).
    expr_bend_semitones: f32,
    /// Channel pressure, 0..1. Adds gain on top of velocity.
    expr_pressure: f32,
    /// Timbre / CC74 slide, bipolar -1..1 with 0 neutral. Scales filter cutoff.
    expr_slide: f32,

    steal_fade: f32,
    stealing: bool,
}

impl Voice {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            active: false,
            note: 0,
            channel: 0,
            held: false,
            velocity: 0.0,
            frequency: 440.0,
            osc: WavetableOsc::new(),
            polyblep_osc: PolyBlepOsc::new(),
            unison_osc: UnisonOsc::new(),
            noise_gen: NoiseGen::new(),
            filter_l: VoiceFilterBank::new(),
            filter_r: VoiceFilterBank::new(),
            was_stereo: false,
            fm_engine: FmEngine::new(),
            ks_engine: Some(Box::new(KarplusStrong::new(sample_rate))),
            granular_engine: Some(Box::new(GranularEngine::new())),
            additive: Some(Box::new(AdditiveEngine::new())),
            sampler: Some(Box::new(SamplerEngine::new())),
            amp_env: Envelope::new(sample_rate),
            filter_env: Envelope::new(sample_rate),
            lfo: Lfo::new(),
            audio_lfo: Lfo::new(),
            spectral_warp: SpectralWarp::new(),
            warp_phase: 0.0,
            mseg: Mseg::new(sample_rate),
            step_seq: StepSequencer::new(),
            lorenz: LorenzMod::new(),
            perlin: PerlinMod::new(),
            engine: 0,
            // Both are overwritten by `note_on` before the voice can render a
            // sample — it is the only thing that sets `active` — so neither
            // value is ever heard. They are not a starting pitch.
            target_freq: 440.0,
            current_freq: 440.0,
            glide_coeff: 1.0,
            noise_level: 0.0,
            drift_phase: 0.0,
            drift_value: 0.0,
            drift_amount: 0.0,
            expr_bend_semitones: 0.0,
            expr_pressure: 0.0,
            expr_slide: 0.0,
            unison_voices: 1,
            unison_detune: 0.0,
            unison_spread: 0.5,
            steal_fade: 1.0,
            stealing: false,
        }
    }

    /// Start a note.
    ///
    /// `glide_origin` is the pitch the note's glide starts from, and it is a
    /// parameter rather than a separate setter so that **there is no way to
    /// start a note without stating it**. A separate setter leaves the
    /// `current_freq` construction seed reachable by any call site that forgets
    /// the extra step — silently, only under glide, and only in the polyphonic
    /// cases nobody catches by ear.
    pub fn note_on(
        &mut self,
        note: u8,
        channel: u8,
        velocity: f32,
        glide_origin: f32,
        sample_rate: f32,
    ) {
        // Before the snap check below, which overrides it when there is no
        // glide to run.
        self.current_freq = glide_origin;
        self.active = true;
        self.note = note;
        self.channel = channel;
        self.held = true;
        self.velocity = velocity;
        // A fresh note starts from neutral expression; the controller's
        // opening bend/pressure/timbre arrives as its own expression message.
        self.expr_bend_semitones = 0.0;
        self.expr_pressure = 0.0;
        self.expr_slide = 0.0;
        let new_freq = note_frequency(note);
        self.target_freq = new_freq;
        self.frequency = new_freq;
        // If no portamento (glide_coeff == 1.0), snap immediately
        if self.glide_coeff >= 0.999 {
            self.current_freq = new_freq;
        }
        self.osc.reset_phase();
        self.polyblep_osc.reset_phase();
        self.unison_osc.reset_phase();
        self.warp_phase = 0.0;
        self.amp_env = Envelope::new(sample_rate);
        self.filter_env = Envelope::new(sample_rate);
        // Start the envelopes — they begin in Attack state
        self.amp_env.note_on();
        self.filter_env.note_on();
        self.lfo.reset();
        self.audio_lfo.reset();
        self.lorenz.reset();
        self.perlin.reset();
        self.mseg.note_on();
        self.step_seq.reset();
        self.steal_fade = 1.0;
        self.stealing = false;
        self.filter_l.reset();
        self.filter_r.reset();
        self.was_stereo = false;
        self.fm_engine.reset();
        if let Some(ks) = &mut self.ks_engine {
            ks.reset();
        }
        if let Some(gr) = &mut self.granular_engine {
            gr.reset();
        }
        if let Some(ad) = &mut self.additive {
            ad.reset();
        }

        let pitch_ratio = 2.0f32.powf((note as f32 - 60.0) / 12.0);
        if let Some(sp) = &mut self.sampler {
            sp.trigger(pitch_ratio);
        }
    }

    /// Set portamento time in seconds. 0 = no portamento.
    pub fn set_portamento(&mut self, time_s: f32, sample_rate: f32) {
        if !time_s.is_finite() || time_s <= 0.001 {
            self.glide_coeff = 1.0;
        } else {
            self.glide_coeff = 1.0 - (-std::f32::consts::TAU / (time_s * sample_rate)).exp();
        }
    }

    /// Set noise parameters.
    pub fn set_noise(&mut self, level: f32, color: u8) {
        self.noise_level = level.clamp(0.0, 1.0);
        self.noise_gen.color = color.min(2);
    }

    /// Set engine type: 0=wavetable, 1=polyblep, 2=FM, 3=karplus-strong, 4=granular, 5=additive, 6=sampler.
    pub fn set_engine(&mut self, engine: u8, _sample_rate: f32) {
        self.engine = engine.min(6);
    }

    /// Set sampler engine parameters.
    pub fn set_sampler_params(&mut self, mode: u8, start: f32, end: f32) {
        if let Some(sp) = &mut self.sampler {
            sp.set_mode(mode);
            sp.set_loop_points(start, end);
        }
    }

    /// Set analog drift amount (0-1).
    pub fn set_drift(&mut self, amount: f32) {
        self.drift_amount = amount.clamp(0.0, 1.0);
    }

    /// The drift amount this voice will play with. Drift is a few cents of
    /// slow pitch wander, too small for a short render to separate from zero,
    /// so layer tests read the state instead.
    #[cfg(test)]
    pub(super) fn drift_amount(&self) -> f32 {
        self.drift_amount
    }

    /// Set additive engine parameters.
    pub fn set_additive_partials(&mut self, n: usize) {
        if let Some(ad) = &mut self.additive {
            ad.set_num_partials(n);
        }
    }

    pub fn set_additive_tilt(&mut self, tilt: f32) {
        if let Some(ad) = &mut self.additive {
            ad.set_tilt(tilt);
        }
    }

    pub fn set_additive_odd(&mut self, emphasis: f32) {
        if let Some(ad) = &mut self.additive {
            ad.set_odd_emphasis(emphasis);
        }
    }

    pub fn set_additive_inharm(&mut self, inharm: f32) {
        if let Some(ad) = &mut self.additive {
            ad.set_inharmonicity(inharm);
        }
    }

    /// Excite the Karplus-Strong engine (call at note-on time).
    pub fn excite_ks(&mut self, sample_rate: f32, brightness: f32) {
        if let Some(ks) = &mut self.ks_engine {
            ks.excite(self.current_freq, self.target_freq, sample_rate, brightness);
        }
    }

    pub fn trigger_sampler(&mut self, pitch_ratio: f32) {
        if let Some(sp) = &mut self.sampler {
            sp.trigger(pitch_ratio);
        }
    }

    /// Set Karplus-Strong damping parameter.
    pub fn set_ks_damping(&mut self, damping: f32) {
        if let Some(ks) = &mut self.ks_engine {
            ks.set_damping(damping);
        }
    }

    /// Set granular engine parameters.
    pub fn set_granular_params(
        &mut self,
        density: f32,
        grain_size: f32,
        position: f32,
        spray: f32,
        pitch_var: f32,
        pan_spread: f32,
    ) {
        if let Some(gr) = &mut self.granular_engine {
            gr.density = density;
            gr.grain_size = grain_size;
            gr.position = position;
            gr.spray = spray;
            gr.pitch_var = pitch_var;
            gr.pan_spread = pan_spread;
        }
    }

    /// Set unison parameters.
    pub fn set_unison(&mut self, voices: usize, detune: f32, spread: f32) {
        self.unison_voices = voices.clamp(1, 16);
        self.unison_detune = detune.clamp(0.0, 100.0);
        self.unison_spread = spread.clamp(0.0, 1.0);
        self.unison_osc.set_voices(self.unison_voices);
        self.unison_osc.set_detune(self.unison_detune);
        self.unison_osc.set_spread(self.unison_spread);
    }

    /// Select the waveform every oscillator path reads: 0=sine, 1=saw,
    /// 2=square, 3=triangle, matching the order `MasterSynth` builds its
    /// wavetables in.
    ///
    /// All three oscillators are set unconditionally because `Voice::render`
    /// chooses between them per block — on the engine, and on
    /// `unison_voices > 1` — so whichever ones are idle now may be the one
    /// rendering next block.
    pub fn set_waveform(&mut self, index: u8) {
        let index = usize::from(index);
        self.osc.set_waveform(index);
        self.unison_osc.set_waveform(index);
        self.polyblep_osc.set_waveform(index);
    }

    /// Configure FM engine parameters.
    pub fn configure_fm(
        &mut self,
        algorithm: u8,
        ratios: &[f32; 4],
        levels: &[f32; 4],
        feedback: f32,
        mod_amount: f32,
    ) {
        if self.fm_engine.algorithm != algorithm {
            self.fm_engine.set_algorithm(algorithm);
        }
        for i in 0..4 {
            self.fm_engine.set_ratio(i, ratios[i]);
            self.fm_engine.set_level(i, levels[i]);
        }
        self.fm_engine.set_feedback(0, feedback);
        self.fm_engine.set_mod_amount(mod_amount);
    }

    /// Set the pulse width on the PolyBLEP oscillator.
    pub fn set_pulse_width(&mut self, pw: f32) {
        self.polyblep_osc.set_pulse_width(pw);
    }

    /// Apply MPE per-note expression to this sounding voice.
    ///
    /// `bend_semitones` is the member-channel pitch bend, `pressure` the
    /// channel pressure in 0..1 and `slide` the CC74 timbre in -1..1 with 0
    /// neutral. Values are held until the next expression message or note-on;
    /// the render loop reads them at block rate, so this allocates nothing and
    /// is safe to call from the audio thread's message drain.
    pub fn set_expression(&mut self, bend_semitones: f32, pressure: f32, slide: f32) {
        self.expr_bend_semitones = bend_semitones.clamp(-96.0, 96.0);
        self.expr_pressure = pressure.clamp(0.0, 1.0);
        self.expr_slide = slide.clamp(-1.0, 1.0);
    }

    /// Current per-note expression as (bend semitones, pressure, slide).
    pub fn expression(&self) -> (f32, f32, f32) {
        (
            self.expr_bend_semitones,
            self.expr_pressure,
            self.expr_slide,
        )
    }

    pub fn note_off(&mut self) {
        // The voice keeps rendering its release tail, so `active` stays true —
        // but it is no longer the note the player is holding, and per-note
        // expression must stop addressing it.
        self.held = false;
        self.amp_env.note_off();
        self.filter_env.note_off();
        self.mseg.note_off();
    }

    pub fn start_steal(&mut self) {
        self.stealing = true;
    }

    /// Remaining gain multiplier of the de-click fade, 1.0 before it starts and
    /// decaying towards zero once `start_steal` has been called.
    pub fn steal_fade(&self) -> f32 {
        self.steal_fade
    }

    /// Silence the voice at once and hand its slot back.
    ///
    /// This is the one path that does cut a waveform, so it exists only for
    /// cases where there is nothing left to fade into: a hard reset, or a
    /// crossfade slot that has to be recycled because every one of them is
    /// still sounding.
    pub fn kill(&mut self) {
        self.active = false;
        self.held = false;
        self.stealing = false;
        self.steal_fade = 1.0;
    }

    pub fn get_amp_level(&self) -> f32 {
        self.amp_env.get_level()
    }

    pub fn is_active(&self) -> bool {
        self.active && (self.amp_env.is_active() || self.stealing)
    }

    /// Update envelope time/level parameters without restarting them.
    pub fn set_envelopes(&mut self, amp: AdsrTimes, filter: AdsrTimes) {
        self.amp_env
            .set_params(amp.attack, amp.decay, amp.sustain, amp.release);
        self.filter_env
            .set_params(filter.attack, filter.decay, filter.sustain, filter.release);
    }
}
