/// Core types and constants for the Unified Crumbs Suite.
use crate::params::{ATTACK, DECAY, RELEASE, TUNE};

// ── DSP Constants ──────────────────────────────────────────────────────

/// Pre-allocated voice pool size.
pub const MAX_VOICES: usize = 128;

/// Pre-allocated sample pool slot count.
///
/// The pool is sized once, at construction, because `CrumbsCommand::AddSample`
/// is drained inside the audio callback: growing the slot vector there would
/// allocate on the render thread. Sample ids are allocated monotonically by
/// the host and never reclaimed — every load and every committed recording
/// take consumes one — so this bounds a session's churn, not a kit's size: a
/// slot is one `Option<Arc>`, making headroom nearly free. Ids at or beyond
/// the bound are refused rather than stored, counted by
/// `SamplePool::dropped_write_count`.
pub const MAX_POOL_SAMPLES: usize = 4096;

/// RAM-cached attack per sample (bytes). ~68ms at 44.1kHz mono f32.
pub const PRELOAD_SIZE: usize = 12 * 1024;

/// Per-voice ring buffer capacity (bytes). ~186ms at 44.1kHz mono f32.
pub const STREAM_BUF_SIZE: usize = 64 * 1024;

/// Phase Vocoder STFT window size.
pub const FFT_SIZE_PV: usize = 2048;

/// WSOLA frame length.
pub const WSOLA_FRAME: usize = 1024;

/// WSOLA search window (delta_max).
pub const WSOLA_TOLERANCE: usize = 256;

/// AHDSR target ratio for exponential curve shape.
pub const ENV_TARGET_EXP: f32 = 0.0001;

/// Linear fade-out duration for stolen voices (in seconds).
pub const FADE_STOLEN_SECS: f32 = 0.003;

/// Inverse ramp length for buffer underrun (samples).
pub const FADE_UNDERRUN_SAMPLES: usize = 64;

/// Default crossfade length at loop boundaries (samples).
pub const LOOP_CROSSFADE_DEFAULT: u32 = 256;

/// Minimum crossfade length (samples).
pub const LOOP_CROSSFADE_MIN: u32 = 50;

/// Maximum crossfade length (samples).
pub const LOOP_CROSSFADE_MAX: u32 = 500;

/// Waveform mipmap base block size (samples per min/max pair at level 0).
pub const MIPMAP_BASE_BLOCK: usize = 64;

// ── Enumerations ───────────────────────────────────────────────────────

/// Top-level crumbs operating mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CrumbsMode {
    /// Chromatic playback across the keyboard.
    #[default]
    Quick,
    /// MPC-style pad grid with choke groups and one-shots.
    Drum,
    /// Marker-based slicing mapped to pads/keys.
    Slice,
    /// Granular / time-stretch / warp playback.
    Warp,
    /// SP-404 style threshold-triggered recording into pads.
    Record,
}

/// Voice-level playback mode (how a single voice behaves).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PlaybackMode {
    /// Play once, then stop.
    OneShot,
    /// Sustain while key held, release on note-off.
    #[default]
    Sustain,
}

/// Loop behavior within a voice.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum LoopMode {
    /// No looping — play through and stop.
    #[default]
    Off,
    /// Loop forward continuously.
    Forward,
    /// Bounce back and forth at loop boundaries.
    PingPong,
    /// Play in reverse.
    Reverse,
}

/// Filter mode selector.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum FilterType {
    #[default]
    Lowpass,
    Highpass,
    Bandpass,
    Notch,
}

/// Sample content classification for auto-mode detection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SampleCategory {
    /// Percussive / transient-heavy content.
    Percussive,
    /// Looped / rhythmic content.
    Loop,
    /// Tonal / melodic content.
    Tonal,
    /// Unknown — user must choose mode.
    #[default]
    Unknown,
}

// ── Data Structures ────────────────────────────────────────────────────

/// Unique identifier for a loaded sample in the pool.
pub type SampleId = u32;

/// Unique identifier for a voice in the pool.
pub type VoiceId = u8;

/// A slice marker position within a sample.
#[derive(Debug, Clone, Copy)]
pub struct SliceMarker {
    /// Frame index where the slice begins.
    pub start_frame: u32,
    /// Frame index where the slice ends.
    pub end_frame: u32,
    /// MIDI note this slice is mapped to (for Slice mode).
    pub mapped_note: u8,
}

/// Per-pad configuration in Drum mode.
#[derive(Debug, Clone)]
pub struct PadConfig {
    /// Which sample this pad plays (`None` = unassigned).
    pub sample_id: Option<SampleId>,
    /// Playback mode for this pad.
    pub playback_mode: PlaybackMode,
    /// Choke group (0 = no choke group).
    pub choke_group: u8,
    /// Root note for pitch calculation.
    pub root_note: u8,
    /// Gain applied to this pad (0.0–1.0).
    pub gain: f32,
    /// Panning (-1.0 left, 0.0 center, 1.0 right).
    pub pan: f32,
    /// Envelope attack time in seconds.
    pub attack: f32,
    /// Envelope decay time in seconds.
    pub decay: f32,
    /// Envelope sustain level (0.0–1.0).
    pub sustain: f32,
    /// Envelope release time in seconds.
    pub release: f32,
    /// Filter cutoff frequency in Hz.
    pub filter_cutoff: f32,
    /// Filter resonance (0.0–1.0).
    pub filter_resonance: f32,
    /// Filter type.
    pub filter_type: FilterType,
    /// Sample start offset (frames).
    pub start_offset: u32,
    /// Sample end offset (frames, 0 = use full sample).
    pub end_offset: u32,
}

impl Default for PadConfig {
    fn default() -> Self {
        Self {
            sample_id: None,
            playback_mode: PlaybackMode::OneShot,
            choke_group: 0,
            root_note: 60,
            gain: 1.0,
            pan: 0.0,
            attack: 0.001,
            decay: 0.0,
            sustain: 1.0,
            release: 0.01,
            filter_cutoff: 20000.0,
            filter_resonance: 0.0,
            filter_type: FilterType::Lowpass,
            start_offset: 0,
            end_offset: 0,
        }
    }
}

/// Metadata about a loaded sample (analysis results).
#[derive(Debug, Clone)]
pub struct SampleMeta {
    /// Sample rate of the source file.
    pub sample_rate: u32,
    /// Number of channels (1 = mono, 2 = stereo).
    pub channels: u32,
    /// Total number of frames.
    pub frame_count: u32,
    /// Duration in seconds.
    pub duration_secs: f64,
    /// Detected root MIDI note (via pitch detection), if any.
    pub detected_root: Option<u8>,
    /// Detected BPM, if any.
    pub detected_bpm: Option<f32>,
    /// Content classification.
    pub category: SampleCategory,
}

/// Recording state for the Recorder mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum RecordState {
    /// Waiting for input signal to exceed threshold.
    Armed,
    /// Actively recording.
    Recording,
    /// Not recording.
    #[default]
    Idle,
}

/// Commands sent from the non-RT management thread to the RT audio thread.
#[derive(Debug)]
pub enum CrumbsCommand {
    NoteOn {
        note: u8,
        velocity: u8,
    },
    /// Trigger a note whose voices belong to one MIDI channel, so a later
    /// channel-scoped release can leave other channels' voices at that pitch.
    NoteOnWithChannel {
        note: u8,
        velocity: u8,
        channel: u8,
    },
    /// Trigger a note whose voices belong to one source-owned voice identity.
    NoteOnWithVoice {
        note: u8,
        velocity: u8,
        channel: u8,
        voice_id: u32,
    },
    NoteOff {
        note: u8,
    },
    /// Release only held voices belonging to `channel` at `note`; voices on
    /// another channel at the same pitch keep sounding.
    NoteOffWithChannel {
        note: u8,
        channel: u8,
    },
    /// Release only held voices belonging to `voice_id` at `note`.
    NoteOffWithVoice {
        note: u8,
        voice_id: u32,
    },
    PadAuditionOn {
        note: u8,
        velocity: u8,
        audition_id: u32,
    },
    PadAuditionOff {
        audition_id: u32,
    },
    SetMode(CrumbsMode),
    SetParam {
        param: CrumbsParam,
        value: f32,
    },
    /// Load a sample into the pool.
    AddSample {
        id: SampleId,
        data: std::sync::Arc<super::sample::SampleData>,
    },
    /// Load a sample into the pool (the data is already in SamplePool;
    /// this command tells the engine to update its active sample reference).
    SetActiveSample(SampleId),
    /// Assign a recorded sample to the armed drum pad and select it for
    /// active playback without overwriting pad 0's default sample.
    AssignRecordedSample {
        pad_index: u8,
        sample_id: SampleId,
    },
    AllNotesOff,
    AllSoundOff,
    /// Arm the recorder — start watching for threshold.
    ArmRecording {
        /// Amplitude threshold (0.0–1.0) to trigger recording.
        threshold: f32,
        /// Target pad index to record into.
        target_pad: u8,
        /// Maximum recording length in seconds (0 = unlimited until stop).
        max_duration_secs: f32,
    },
    /// Stop recording and commit buffer to sample pool.
    StopRecording,
}

/// Crumbs-wide parameters that can be set from the UI thread.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CrumbsParam {
    MasterGain,
    Attack,
    Hold,
    Decay,
    Sustain,
    Release,
    FilterCutoff,
    FilterResonance,
    FilterType,
    LoopMode,
    LoopStart,
    LoopEnd,
    LoopCrossfade,
    PlaybackMode,
    RootNote,
    Tune,
    Pan,
    /// Number of stacked voices (1 = no stacking, 2-8 = unison).
    StackCount,
    /// Detune spread in cents across stacked voices.
    DetuneSpread,
    /// Stereo spread for stacked voices (0.0 = mono, 1.0 = full stereo).
    StackSpread,
}

/// Resolve a `CrumbsParam` from the parameter id the product uses.
///
/// The names are the `CrumbsDescriptor` parameter ids, so one spelling serves
/// the native `set_crumbs_param` command and the wasm `CrumbsInstance` binding.
/// Keeping the table here rather than beside each caller is deliberate: the
/// live (native) and offline (wasm) paths reading two hand-maintained name maps
/// is precisely how a device ends up honouring a parameter in playback and
/// ignoring it in a render.
pub fn parse_crumbs_param(name: &str) -> Option<CrumbsParam> {
    match name {
        "masterGain" => Some(CrumbsParam::MasterGain),
        ATTACK => Some(CrumbsParam::Attack),
        "hold" => Some(CrumbsParam::Hold),
        DECAY => Some(CrumbsParam::Decay),
        "sustain" => Some(CrumbsParam::Sustain),
        RELEASE => Some(CrumbsParam::Release),
        "filterCutoff" => Some(CrumbsParam::FilterCutoff),
        "filterResonance" => Some(CrumbsParam::FilterResonance),
        "filterType" => Some(CrumbsParam::FilterType),
        "loopMode" => Some(CrumbsParam::LoopMode),
        "loopStart" => Some(CrumbsParam::LoopStart),
        "loopEnd" => Some(CrumbsParam::LoopEnd),
        "loopCrossfade" => Some(CrumbsParam::LoopCrossfade),
        "playbackMode" => Some(CrumbsParam::PlaybackMode),
        "rootNote" => Some(CrumbsParam::RootNote),
        TUNE => Some(CrumbsParam::Tune),
        "pan" => Some(CrumbsParam::Pan),
        "stackCount" => Some(CrumbsParam::StackCount),
        "detuneSpread" => Some(CrumbsParam::DetuneSpread),
        "stackSpread" => Some(CrumbsParam::StackSpread),
        _ => None,
    }
}

/// Resolve a `CrumbsMode` from the mode name the product uses.
///
/// Shared with `set_crumbs_mode` for the same reason as `parse_crumbs_param`.
pub fn parse_crumbs_mode(name: &str) -> Option<CrumbsMode> {
    match name {
        "quick" => Some(CrumbsMode::Quick),
        "drum" => Some(CrumbsMode::Drum),
        "slice" => Some(CrumbsMode::Slice),
        "warp" => Some(CrumbsMode::Warp),
        "record" => Some(CrumbsMode::Record),
        _ => None,
    }
}

/// Maximum number of stacked unison voices.
pub const MAX_STACK_VOICES: u8 = 8;
