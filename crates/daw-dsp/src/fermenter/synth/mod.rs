//! MasterSynth — top-level Fermenter engine.
//! Manages layers (each with their own voice pool), processes MIDI, renders audio blocks.
use super::effects::{
    Compressor, Distortion, FdnReverb, ParametricEq, PlateReverb, StereoChorus, StereoDelay,
    StereoPhaser,
};
use super::layer::Layer;
use super::oscillator::Wavetable;
use super::params::SmoothedParam;
use crate::primitives::{ProcessLifecycle, TailLength};

mod params;
mod render;
mod voices;

#[cfg(test)]
mod tests;

/// `MidiEvent::kind` — release voices at the pitch.
pub const MIDI_EVENT_NOTE_OFF: u8 = 0;
/// `MidiEvent::kind` — start a voice at the pitch.
pub const MIDI_EVENT_NOTE_ON: u8 = 1;
/// `MidiEvent::kind` — MPE per-note expression on an already-sounding voice.
pub const MIDI_EVENT_NOTE_EXPRESSION: u8 = 2;

/// MIDI event passed from JS to WASM, carrying the sample offset within the
/// block at which it takes effect. `process_block` splits its render there, so
/// a note lands on its own sample rather than on the block boundary.
#[derive(Clone, Copy, Default)]
pub struct MidiEvent {
    /// One of the `MIDI_EVENT_*` constants. Anything else is ignored.
    pub kind: u8,
    pub note: u8,
    pub velocity: u8,
    /// MPE member channel. `None` on a note-off releases *every* voice at the
    /// pitch — the channel-unaware behaviour `note_off` has always had — and on
    /// the other kinds means the non-MPE default channel 0.
    pub channel: Option<u8>,
    /// Expression payload; read only for `MIDI_EVENT_NOTE_EXPRESSION`.
    pub bend_semitones: f32,
    pub pressure: f32,
    pub slide: f32,
    /// Sample offset within the block.
    pub offset: u32,
}

const MAX_LAYERS: usize = 4;
const MAX_VOICE_CEILING: usize = 64;
const DEFAULT_SAMPLE_RATE: f32 = 48_000.0;
const MIN_SAMPLE_RATE: f32 = 8_000.0;
const MAX_SAMPLE_RATE: f32 = 384_000.0;
const OUTPUT_QUIET_THRESHOLD: f32 = 3.162_277_6e-8;
const RENDER_QUANTUM_FRAMES: u64 = 128;

fn bounded_sample_rate(sample_rate: f32) -> f32 {
    if !sample_rate.is_finite() || sample_rate <= 0.0 {
        return DEFAULT_SAMPLE_RATE;
    }

    sample_rate.clamp(MIN_SAMPLE_RATE, MAX_SAMPLE_RATE)
}

pub struct MasterSynth {
    layers: [Layer; MAX_LAYERS],
    num_active_layers: usize, // 1-4
    active_layer: usize,      // which layer receives MIDI and param changes (0-3)
    max_voices: usize,

    /// The pitch the next glide starts from: the frequency of the last note the
    /// **player** played, or `None` when none has been played.
    ///
    /// The synth holds this rather than the voice. `Layer::note_on_with_channel`
    /// allocates the first *inactive* slot, so an overlapping note would take a
    /// different slot and glide from whatever pitch that slot was last left
    /// holding. It is also above the playability filter: a per-layer record
    /// would mean "what was *this layer* last audible for", not "what did the
    /// player last play", because the layer fan-out skips muted layers,
    /// non-solo layers while any layer is soloed, layers outside
    /// `num_active_layers`, and layers beyond the shared `max_voices` fan-out limit.
    ///
    /// A layer brought into range inherits this history, so its first note
    /// *glides* rather than snapping. That is deliberate: the field means the
    /// last note the player played, and a layer switching on mid-phrase is not
    /// an instrument that has never sounded. `None` (true once per instance)
    /// substitutes the destination and makes the note snap.
    ///
    /// It is written at note-on only, so a note-off leaves it alone; whether a
    /// key is still down decides if a glide happens at all, while what was last
    /// played decides where a glide begins. Under polyphony each note-on reads
    /// it and then overwrites it. It stores the nominal note frequency, not the
    /// pitch that sounded: MPE bend does not change the next glide's origin.
    ///
    /// There is no reset path; if one is added it should clear this to
    /// `None` so a fresh instrument has no pitch to glide from.
    last_played_freq: Option<f32>,

    tables: Vec<Wavetable>,

    reverb: PlateReverb,
    fdn_reverb: FdnReverb,
    eq: ParametricEq,
    delay: StereoDelay,
    chorus: StereoChorus,
    phaser: StereoPhaser,
    distortion: Distortion,
    compressor: Compressor,

    // Reverb type: 0 = plate, 1 = FDN
    pub reverb_type: u8,

    pub reverb_mix: SmoothedParam,
    pub reverb_decay: SmoothedParam,

    pub eq_low_freq: f32,
    pub eq_low_gain: f32,
    pub eq_low_q: f32,
    pub eq_mid_freq: f32,
    pub eq_mid_gain: f32,
    pub eq_mid_q: f32,
    pub eq_high_freq: f32,
    pub eq_high_gain: f32,
    pub eq_high_q: f32,

    pub delay_time: f32,
    pub delay_feedback: SmoothedParam,
    pub delay_mix: SmoothedParam,

    pub chorus_rate: f32,
    pub chorus_depth: f32,
    pub chorus_mix: SmoothedParam,

    pub phaser_rate: f32,
    pub phaser_depth: f32,
    pub phaser_mix: SmoothedParam,

    pub dist_drive: SmoothedParam,
    pub dist_tone: f32,
    pub dist_mix: SmoothedParam,

    pub comp_threshold: f32,
    pub comp_ratio: f32,
    pub comp_attack: f32,
    pub comp_release: f32,
    pub comp_mix: SmoothedParam,

    pub master_gain: SmoothedParam,
    pub stereo_width: SmoothedParam,

    sample_rate: f32,
    last_output_quiet: bool,
    tail_samples_remaining: u64,
    wake_requested: bool,
}

impl MasterSynth {
    /// Build a synth with an instance-wide playable note-voice ceiling.
    ///
    /// The ceiling is clamped to 1..=64 and shared by every layer. Each note
    /// voice can render up to 16 unison oscillators, so the sustained oscillator
    /// budget is at most `max_voices * 16`; bounded de-click tails may overlap
    /// briefly when a voice is stolen.
    pub fn new(sample_rate: f32, max_voices: usize) -> Self {
        let sample_rate = bounded_sample_rate(sample_rate);
        let max_voices = max_voices.clamp(1, MAX_VOICE_CEILING);
        let tables = vec![
            Wavetable::sine(),
            Wavetable::saw(),
            Wavetable::square(),
            Wavetable::triangle(),
        ];

        let layers = [
            Layer::new(sample_rate, max_voices),
            Layer::new(sample_rate, max_voices),
            Layer::new(sample_rate, max_voices),
            Layer::new(sample_rate, max_voices),
        ];

        Self {
            layers,
            num_active_layers: 1,
            active_layer: 0,
            max_voices,
            tables,
            reverb: PlateReverb::new(sample_rate),
            fdn_reverb: FdnReverb::new(sample_rate),
            eq: ParametricEq::new(),
            delay: StereoDelay::new(sample_rate),
            chorus: StereoChorus::new(sample_rate),
            phaser: StereoPhaser::new(sample_rate),
            distortion: Distortion::new(),
            compressor: Compressor::new(),
            reverb_type: 0,
            reverb_mix: SmoothedParam::new(0.2, 10.0, sample_rate),
            reverb_decay: SmoothedParam::new(0.5, 10.0, sample_rate),
            eq_low_freq: 200.0,
            eq_low_gain: 0.0,
            eq_low_q: 1.0,
            eq_mid_freq: 1000.0,
            eq_mid_gain: 0.0,
            eq_mid_q: 1.0,
            eq_high_freq: 5000.0,
            eq_high_gain: 0.0,
            eq_high_q: 1.0,
            delay_time: 300.0,
            delay_feedback: SmoothedParam::new(0.3, 5.0, sample_rate),
            delay_mix: SmoothedParam::new(0.0, 5.0, sample_rate),
            chorus_rate: 1.0,
            chorus_depth: 0.5,
            chorus_mix: SmoothedParam::new(0.0, 5.0, sample_rate),
            phaser_rate: 1.0,
            phaser_depth: 0.5,
            phaser_mix: SmoothedParam::new(0.0, 5.0, sample_rate),
            dist_drive: SmoothedParam::new(0.0, 5.0, sample_rate),
            dist_tone: 0.5,
            dist_mix: SmoothedParam::new(0.0, 5.0, sample_rate),
            comp_threshold: -10.0,
            comp_ratio: 4.0,
            comp_attack: 10.0,
            comp_release: 100.0,
            comp_mix: SmoothedParam::new(0.0, 5.0, sample_rate),
            master_gain: SmoothedParam::new(1.0, 5.0, sample_rate),
            stereo_width: SmoothedParam::new(1.0, 5.0, sample_rate),
            sample_rate,
            last_output_quiet: true,
            tail_samples_remaining: 0,
            wake_requested: false,
            last_played_freq: None,
        }
    }

    pub fn lifecycle(&self) -> ProcessLifecycle {
        if self.renderable_active_voice_count() > 0 {
            return ProcessLifecycle::Continue;
        }
        if self.wake_requested || !self.last_output_quiet {
            return ProcessLifecycle::ContinueIfNotQuiet;
        }
        if self.tail_samples_remaining > 0 {
            return ProcessLifecycle::Tail(TailLength::Finite(self.tail_samples_remaining));
        }
        ProcessLifecycle::Sleep
    }

    pub fn advance_silent_block(&mut self) {
        self.dist_drive.tick();
        self.dist_mix.tick();
        let comp_mix = self.comp_mix.tick();
        self.delay_feedback.tick();
        self.delay_mix.tick();
        let chorus_mix = self.chorus_mix.tick();
        let phaser_mix = self.phaser_mix.tick();
        self.master_gain.tick();
        self.stereo_width.tick();
        self.reverb_mix.tick();
        self.reverb_decay.tick();
        if comp_mix > 0.001 {
            self.compressor.advance_silence(
                RENDER_QUANTUM_FRAMES as usize,
                self.comp_release,
                self.sample_rate,
            );
        }
        if chorus_mix > 0.001 {
            self.chorus
                .advance_silence(RENDER_QUANTUM_FRAMES as usize, self.chorus_rate);
        }
        if phaser_mix > 0.001 {
            self.phaser.advance_silence(
                RENDER_QUANTUM_FRAMES as usize,
                self.phaser_rate,
                self.phaser_depth,
            );
        }
        let any_solo = self.layers[..self.num_active_layers]
            .iter()
            .any(|layer| layer.solo);
        for layer in &mut self.layers[..self.num_active_layers] {
            if layer.muted || (any_solo && !layer.solo) {
                continue;
            }
            layer.advance_silent_block();
        }
    }
}
