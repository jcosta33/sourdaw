//! Pad configuration for a single drum pad in the Toaster drum machine.

use super::engines::{
    cymbal::CymbalArticulation, hand_percussion::HandPercussionArticulation,
    hihat_909::CYMBAL_SOURCE, modal::ModalPreset, DrumEngineType,
};
use crate::params::{DECAY, DRIVE, TONE, TUNE};
use crate::primitives::{normalized_cutoff_from_hz, normalized_resonance_from_q};

/// Engine selection on the wire, independent of the dense voice index.
pub const FM_KICK_WIRE_ID: u32 = 36;

/// Number of per-pad parameters the scheduled-hit path can lock — the
/// `TOASTER_PAD_PARAM_IDS` table (`src/modules/AudioEngine/models/
/// ToasterPadParamIds.ts`, ids 0..=16). Neither side compiles against the
/// other; both pin the mapping in tests.
pub const PAD_LOCK_PARAM_COUNT: usize = 17;

/// The stable name a numeric pad-parameter id dispatches to, or `None` for an
/// id the table does not declare. Single source for the id→name mapping:
/// `ToasterEngine::set_pad_param_by_id` writes through it, and the per-hit
/// lock overlay (`set_pad_param_lock_by_id` → `note_on`) consumes through it,
/// so a staged lock is the same write as its id and its name (#4633, #4636).
pub fn pad_param_name_for_id(param_id: u32) -> Option<&'static str> {
    let name = match param_id {
        0 => "volume",
        1 => "pan",
        2 => "muted",
        3 => "soloed",
        4 => "choke_group",
        5 => "tune",
        6 => "decay",
        7 => "tone",
        8 => "drive",
        9 => "filter_cutoff",
        10 => "filter_resonance",
        11 => "send_reverb",
        12 => "send_delay",
        13 => "transient_attack",
        14 => "transient_sustain",
        15 => "bus_route",
        16 => "engine_type",
        _ => return None,
    };
    Some(name)
}

/// A pad's staged parameter locks for its next hit. Fixed-size and `Copy`:
/// staging a lock is a numeric write, and consuming the overlay at `note_on`
/// is a value take — neither allocates on the render thread (#4636).
pub type PadLockOverlay = [Option<f32>; PAD_LOCK_PARAM_COUNT];

/// An untouched overlay.
pub const EMPTY_PAD_LOCK_OVERLAY: PadLockOverlay = [None; PAD_LOCK_PARAM_COUNT];

/// One drum pad's configuration. Does not contain DSP state —
/// that lives in the voice. This is purely parameter storage.
///
/// `Clone` serves the per-hit lock overlay: `note_on` clones the pad, applies
/// the staged locks to the clone, and voices the hit from it, so the locked
/// hit renders exactly as the persistent write rendered it while the stored
/// pad keeps its own settings (#4636). All fields are plain data — cloning
/// never touches the heap.
#[derive(Clone)]
pub struct Pad {
    pub engine_type: DrumEngineType,
    pub modal_preset: ModalPreset,
    pub choke_group: u8, // 0 = none, 1-16 = group
    pub volume: f32,
    pub pan: f32, // -1 (left) to +1 (right)
    pub muted: bool,
    /// Solo is stored per pad and resolved across the whole pad set by
    /// `ToasterEngine::note_on` — a lone flag says nothing on its own, because
    /// "solo" means "and every pad that is not soloed goes quiet".
    pub soloed: bool,
    /// Persisted pad choice, retained through an engine change or per-hit sound lock.
    pub resonator_tuning: bool,
    /// The tom whose saved pad volume was already calibrated. Sound locks keep
    /// the pad's provenance and the final played engine decides whether it applies.
    pub(super) calibrated_tom_engine: Option<DrumEngineType>,
    pub tune: f32,              // semitones
    pub decay: f32,             // 0-1 normalized
    pub tone: f32,              // 0-1 normalized
    pub drive: f32,             // 0-10
    pub filter_cutoff: f32,     // 0-1 normalized
    pub filter_resonance: f32,  // 0-1 normalized
    pub send_reverb: f32,       // 0-1
    pub send_delay: f32,        // 0-1
    pub transient_attack: f32,  // 0-2, 1 = unity
    pub transient_sustain: f32, // 0-2, 1 = unity
    pub bus_route: u8,          // 0 = master direct, 1-4 = bus 1-4

    // Engine-specific parameters that must survive voice recycling
    pub snappy: f32,
    pub noise_color: f32,
    pub base_freq: f32,
    pub pitch_amount: f32,
    pub pitch_decay: f32,
    pub noise_level: f32,
    pub mod_ratio: Option<f32>,
    pub mod_amount: Option<f32>,
    pub feedback: Option<f32>,
    pub cymbal_articulation: CymbalArticulation,
    pub hand_percussion_articulation: HandPercussionArticulation,
    pub is_open: bool,
    pub use_cymbal_buffer: bool,
}

impl Pad {
    pub fn new(engine_type: DrumEngineType) -> Self {
        Self {
            engine_type,
            modal_preset: ModalPreset::Tabla,
            choke_group: 0,
            volume: 0.8,
            pan: 0.0,
            muted: false,
            soloed: false,
            resonator_tuning: false,
            calibrated_tom_engine: None,
            tune: 0.0,
            decay: 0.5,
            tone: 0.5,
            drive: 0.0,
            filter_cutoff: 1.0,
            filter_resonance: 0.0,
            send_reverb: 0.0,
            send_delay: 0.0,
            transient_attack: 1.0,
            transient_sustain: 1.0,
            bus_route: 0,
            snappy: 0.5,
            noise_color: 0.5,
            base_freq: 0.0, // 0 means default
            pitch_amount: 0.5,
            pitch_decay: 0.05,
            noise_level: 0.2,
            mod_ratio: None,
            mod_amount: None,
            feedback: None,
            cymbal_articulation: CymbalArticulation::Legacy,
            hand_percussion_articulation: HandPercussionArticulation::Legacy,
            is_open: false,
            use_cymbal_buffer: false,
        }
    }

    fn reset_engine_params(&mut self) {
        self.snappy = 0.5;
        self.noise_color = 0.5;
        self.base_freq = 0.0;
        self.pitch_amount = 0.5;
        self.pitch_decay = 0.05;
        self.noise_level = 0.2;
        self.mod_ratio = None;
        self.mod_amount = None;
        self.feedback = None;
        self.cymbal_articulation = CymbalArticulation::Legacy;
        self.hand_percussion_articulation = HandPercussionArticulation::Legacy;
        self.use_cymbal_buffer = false;
    }

    pub fn set_param(&mut self, name: &str, value: f32) {
        match name {
            "volume" => self.volume = value.clamp(0.0, 1.0),
            "pan" => self.pan = value.clamp(-1.0, 1.0),
            "muted" => self.muted = value > 0.5,
            "soloed" => self.soloed = value > 0.5,
            "resonator_tuning" => self.resonator_tuning = value == 1.0,
            "calibrated_tom_engine" => {
                self.calibrated_tom_engine = match value {
                    20.0 => Some(DrumEngineType::Tom808Low),
                    21.0 => Some(DrumEngineType::Tom808Mid),
                    22.0 => Some(DrumEngineType::Tom808High),
                    _ => None,
                };
            }
            TUNE => self.tune = value.clamp(-24.0, 24.0),
            DECAY => self.decay = value.clamp(0.0, 1.0),
            TONE => self.tone = value.clamp(0.0, 1.0),
            DRIVE => self.drive = value.clamp(0.0, 10.0),
            "filter_cutoff" => {
                // Accept the 20-20000 Hz range `ToasterKit.filterCutoff` carries,
                // normalize to 0-1. `SvfFilter::tick` re-expands with the exact
                // inverse; both directions live in `primitives::cutoff`.
                self.filter_cutoff = normalized_cutoff_from_hz(value);
            }
            "filter_resonance" => {
                // Accept the 0.5-20 Q range `ToasterKit.filterResonance` carries,
                // normalize to 0-1. `SvfFilter::tick` re-expands with the exact
                // inverse; both directions live in `primitives::resonance`.
                self.filter_resonance = normalized_resonance_from_q(value);
            }
            "send_reverb" => self.send_reverb = value.clamp(0.0, 1.0),
            "send_delay" => self.send_delay = value.clamp(0.0, 1.0),
            "choke_group" => self.choke_group = (value as u8).min(16),
            "transient_attack" => self.transient_attack = value.clamp(0.0, 2.0),
            "transient_sustain" => self.transient_sustain = value.clamp(0.0, 2.0),
            "bus_route" => self.bus_route = (value as u8).min(4),
            "engine_type" => {
                let engine_id = value as u32;
                self.engine_type = match engine_id {
                    // Generic engines (legacy / non-808 voices)
                    0 => DrumEngineType::Kick,
                    1 => DrumEngineType::Snare,
                    2 => DrumEngineType::HiHat,
                    3 => DrumEngineType::Clap,
                    4 => DrumEngineType::Perc,
                    5 => DrumEngineType::Tom,
                    6 => DrumEngineType::Cymbal,
                    7 | 29..=31 => DrumEngineType::Modal,
                    8 => DrumEngineType::FmPerc,
                    9 => DrumEngineType::Cowbell,
                    10 => DrumEngineType::Clave,
                    11 => DrumEngineType::Shaker,
                    12 => DrumEngineType::Rim,
                    // Circuit-faithful engines
                    13 => DrumEngineType::Kick808,
                    14 => DrumEngineType::Kick909,
                    15 => DrumEngineType::Snare808,
                    16 => DrumEngineType::HiHat808,
                    17 => DrumEngineType::HiHat909,
                    18 => DrumEngineType::Clap808,
                    19 => DrumEngineType::Clap909,
                    20 => DrumEngineType::Tom808Low,
                    21 => DrumEngineType::Tom808Mid,
                    22 => DrumEngineType::Tom808High,
                    23 => DrumEngineType::Cowbell808,
                    24 => DrumEngineType::Clave808,
                    25 => DrumEngineType::Rimshot808,
                    26 => DrumEngineType::Maracas808,
                    27 => DrumEngineType::Cr78Drum,
                    28 => DrumEngineType::Cr78Metallic,
                    32 => DrumEngineType::Conga808Low,
                    33 => DrumEngineType::Conga808High,
                    // These new IDs leave fractional inputs on their previous fallback.
                    34 if value == 34.0 => DrumEngineType::Brush,
                    35 if value == 35.0 => DrumEngineType::CrossStick,
                    FM_KICK_WIRE_ID if value == FM_KICK_WIRE_ID as f32 => DrumEngineType::FmKick,
                    _ => DrumEngineType::Kick,
                };
                // 7 is the original modal route. Every selection replaces
                // the preset, including a switch from a named model to 7.
                self.modal_preset = match engine_id {
                    29 => ModalPreset::Bongo,
                    30 => ModalPreset::Woodblock,
                    31 => ModalPreset::Metal,
                    _ => ModalPreset::Tabla,
                };
                self.reset_engine_params();
            }
            "snappy" => self.snappy = value.clamp(0.0, 1.0),
            "noise_color" => self.noise_color = value.clamp(0.0, 1.0),
            "base_freq" => {
                self.base_freq = if value > 1.0 {
                    value.clamp(20.0, 8000.0)
                } else {
                    0.0
                };
            }
            "pitch_amount" => self.pitch_amount = value.clamp(0.0, 2.0),
            "pitch_decay" => self.pitch_decay = value.clamp(0.0, 1.0),
            "noise_level" => self.noise_level = value.clamp(0.0, 2.0),
            "mod_ratio" => self.mod_ratio = Some(value.clamp(0.5, 16.0)),
            "mod_amount" => self.mod_amount = Some(value.clamp(0.0, 8.0)),
            "feedback" => self.feedback = Some(value.clamp(0.0, 1.0)),
            "cymbal_articulation" => {
                self.cymbal_articulation = CymbalArticulation::from_pad_value(value)
            }
            "hand_percussion_articulation" => {
                self.hand_percussion_articulation =
                    HandPercussionArticulation::from_pad_value(value)
            }
            "open" => self.is_open = value > 0.5,
            CYMBAL_SOURCE => self.use_cymbal_buffer = value == 1.0,
            _ => {}
        }
    }
}
