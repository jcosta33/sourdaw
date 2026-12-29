use serde::Deserialize;

/// MIDI channels a note can sound on.
///
/// Mirrors the engine's own address space, which is where the ceiling comes
/// from: it keeps one bit per note per channel for the notes a device has
/// sounded, so a note past either bound is one nothing could ever release.
pub(in crate::commands::graph) const MIDI_CHANNELS: u8 = 16;

/// Notes one MIDI channel can carry, for the reason above.
pub(in crate::commands::graph) const NOTES_PER_CHANNEL: u8 = 128;

/// The hardest a MIDI note can be struck.
pub(in crate::commands) const MAX_MIDI_VELOCITY: u8 = 127;

/// The highest controller number a 7-bit control-change message can name.
pub(in crate::commands) const MAX_MIDI_CONTROLLER: u8 = 127;

/// The highest position a 7-bit controller can report.
pub(in crate::commands) const MAX_MIDI_CONTROLLER_VALUE: u8 = 127;

// ── Wire payloads (hand-maintained mirror of AudioGraphBackend.ts) ─────────

/// One scheduled note, as the producer writes it.
///
/// There is no frame offset here on purpose: delivery stamps the event from its
/// timeline frame and the first frame of the span that renders it, so a value a
/// producer put there would be overwritten rather than honoured.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiNotePayload {
    /// Absolute timeline position, in seconds.
    pub time: f64,
    pub note: u8,
    pub velocity: u8,
    pub channel: u8,
    pub is_note_on: bool,
    /// The chance this note sounds, `0..=1`. Absent means it always plays,
    /// which is the answer the live `send_plugin_midi` path gives too.
    #[serde(default)]
    pub probability: Option<f64>,
    #[serde(default)]
    pub clip_id_hash: Option<u32>,
    #[serde(default)]
    pub event_id_hash: Option<u32>,
    #[serde(default)]
    pub absolute_occurrence_index: Option<u64>,
    /// The instrument's per-note articulation, as the DSP engine numbers it.
    ///
    /// Absent means the note sounds on whatever articulation the device already
    /// stands on, which is the answer every note gave before the wire carried
    /// one. Only an instrument with a per-note articulation surface reads it.
    #[serde(default)]
    pub articulation_id: Option<u16>,
}

/// One entry of a `schedule-midi` batch: a key, or a channel message.
///
/// Told apart by shape: a channel message carries a `message` and a key does
/// not, so every batch written before channel messages existed reads as it
/// always did.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum ScheduledMidiPayload {
    Channel(MidiChannelEventPayload),
    Note(MidiNotePayload),
}

/// One scheduled channel message, as the producer writes it. No frame offset,
/// for the reason [`MidiNotePayload`] gives.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MidiChannelEventPayload {
    /// Absolute timeline position, in seconds.
    pub time: f64,
    pub channel: u8,
    pub message: MidiChannelMessagePayload,
}

/// The channel voice messages a producer may schedule beside its notes.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum MidiChannelMessagePayload {
    /// Controller and value `0..=127`; sustain is controller 64.
    ControlChange { controller: u8, value: u8 },
    /// 14-bit `0..=16383`, centre 8192.
    PitchBend { value: u16 },
    /// `0..=127`.
    ChannelPressure { value: u8 },
}
