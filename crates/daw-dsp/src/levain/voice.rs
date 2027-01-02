//! Voice allocation and sample playback.
//!
//! Voices are pooled and recycled. Each voice renders one sample with
//! cubic Hermite interpolation, per-voice amplitude envelope, and
//! optional loop crossfading. Voice stealing prioritizes: release tails
//! past audibility → lowest energy → oldest.

mod envelope;
mod layers;
mod lifecycle;
mod playback;
mod render;
mod smoothing;
mod transitions;

use super::mic::MAX_MIC_POSITIONS;
use super::types::*;
pub use envelope::{AdsrEnvelope, EnvelopeStage};
pub use playback::SamplePlayback;
pub use smoothing::OnePoleSmoother;
pub(in crate::levain) use transitions::crossfade_rate_for;

// ---------------------------------------------------------------------------
// Levain voice
// ---------------------------------------------------------------------------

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
    /// Monotonic note-on generation identifying this specific sounding voice
    /// instance (0 for decorative release-trigger voices).
    pub generation: u64,
    /// `ReleaseTracker` sample counter recorded when this voice triggered.
    pub release_start_sample: u64,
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
    /// One-pole state of the timbre tilt filter per mic position, per channel (audit MD-2).
    tilt_lp: [(f32, f32); MAX_MIC_POSITIONS],
    /// Tilt one-pole coefficient for a ~1.2 kHz split, fixed at construction.
    tilt_coeff: f32,
    pub sample_rate: f32,
}

// ---------------------------------------------------------------------------
// Voice pool
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ReleaseMatch {
    pub released: bool,
    pub started: bool,
    pub start_sample: u64,
}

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

    /// Release every held voice matching `note`, `generation`, and optional
    /// `channel`. Returns whether any matched, whether any had started
    /// sounding, and the first started voice's release start timestamp.
    pub fn release_voice_generation(
        &mut self,
        note: u8,
        channel: Option<u8>,
        generation: u64,
    ) -> ReleaseMatch {
        let mut result = ReleaseMatch::default();
        for voice in self.voices.iter_mut() {
            if !voice.active
                || !voice.held
                || voice.note != note
                || voice.generation != generation
                || channel.is_some_and(|target| voice.channel != target)
            {
                continue;
            }
            let started = !voice.attack_is_pending();
            result.released = true;
            result.started |= started;
            if started && result.start_sample == 0 {
                result.start_sample = voice.release_start_sample;
            }
            voice.release();
        }
        result
    }

    /// Returns `true` if any active voice is currently holding `note`.
    pub fn has_held_note(&self, note: u8) -> bool {
        self.voices
            .iter()
            .any(|voice| voice.active && voice.held && voice.note == note)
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
mod tests;
