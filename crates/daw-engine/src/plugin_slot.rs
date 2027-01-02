//! Plugin slot — trait for external plugins processed on the native audio thread.

use std::any::Any;

/// A MIDI note event to send to a plugin.
#[derive(Clone, Copy)]
pub struct MidiNoteEvent {
    pub note: u8,
    pub velocity: u8,
    pub channel: i16,
    pub is_note_on: bool,
    /// The sample, inside the buffer handed to
    /// [`NativePlugin::process_with_events`], at which this event applies.
    ///
    /// Zero for an event delivered at the head of a block, which is the
    /// immediate path's only answer: a note played live has no timeline
    /// position to stamp it against. A scheduled note carries the distance
    /// from the block's first frame to the timeline frame it was written on,
    /// so the instrument sounds it on that sample rather than on whichever
    /// block boundary happened to reach it first.
    pub frame_offset: u32,
    /// Fixed acceptance cutoff in the inclusive range 0..=2^32.
    pub probability_cutoff: u64,
    pub project_probability_seed: u32,
    pub clip_id_hash: u32,
    pub event_id_hash: u32,
    pub absolute_occurrence_index: u64,
    /// The instrument's articulation for this note, as the DSP engine numbers
    /// it, or `None` for the instrument's current articulation.
    ///
    /// Carried on a note-on alone: it selects the sound the key is struck with,
    /// and a release addresses the key rather than choosing between sounds. An
    /// instrument with no per-note articulation surface ignores it.
    pub articulation_id: Option<u16>,
    /// Source-owned voice identity for a live note whose destination allocates
    /// voices beyond the MIDI channel/pitch pair. `None` for stored events, a
    /// channel message, and any destination that addresses voices by MIDI
    /// channel alone. An explicit `Some(0)` asks a destination that reads this
    /// field to release every voice at the addressed key.
    pub voice_id: Option<u32>,
    /// What this event says to the instrument: a key, or a channel message.
    ///
    /// A channel message rides the note path so it shares the store, the
    /// frame stamp and the block order its notes have: a pedal written on the
    /// frame of a note-on reaches the instrument in the order its producer
    /// stored the two. For anything but [`MidiChannelMessage::Note`] the key
    /// fields — `note`, `velocity`, `is_note_on` — are zero and unread, and
    /// the event is no key: it never enters a sounding set and no stop owes
    /// it a release.
    pub message: MidiChannelMessage,
}

impl MidiNoteEvent {
    /// Whether this event is a key rather than a channel message.
    #[inline]
    pub fn is_note(&self) -> bool {
        self.message == MidiChannelMessage::Note
    }

    /// A channel message on `channel`, stamped at the head of its block until
    /// delivery stamps it. It passes the probability gate: a chance decides
    /// whether a note sounds, never whether a controller moves.
    pub fn channel_message(channel: i16, message: MidiChannelMessage) -> Self {
        Self {
            note: 0,
            velocity: 0,
            channel,
            is_note_on: false,
            frame_offset: 0,
            probability_cutoff: crate::midi_fx::PROBABILITY_CUTOFF_RANGE,
            project_probability_seed: 0,
            clip_id_hash: 0,
            event_id_hash: 0,
            absolute_occurrence_index: 0,
            articulation_id: None,
            voice_id: None,
            message,
        }
    }
}

/// The MIDI 1.0 channel voice messages a [`MidiNoteEvent`] can carry.
///
/// Fixed-size and `Copy`, because it lives in the note store and the
/// block-local buffer the audio thread fills without allocating.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum MidiChannelMessage {
    /// A note-on or note-off, as the event's key fields say.
    #[default]
    Note,
    /// A control change: controller `0..=127`, value `0..=127`. Sustain is
    /// controller 64.
    ControlChange { controller: u8, value: u8 },
    /// The channel's pitch wheel, 14-bit `0..=16383`, centre
    /// [`PITCH_BEND_CENTRE`].
    PitchBend { value: u16 },
    /// Channel pressure (aftertouch), `0..=127`.
    ChannelPressure { value: u8 },
}

/// The 14-bit pitch-bend value that bends nothing.
pub const PITCH_BEND_CENTRE: u16 = 8192;

/// The highest 14-bit pitch-bend value.
pub const PITCH_BEND_MAX: u16 = 16383;

/// A live MIDI controller message to send to a plugin.
///
/// No frame, deliberately: a controller is a state write rather than a sounded
/// event, and it lands at the head of the block that drains it — the same law a
/// live note is held to ([`MidiNoteEvent::frame_offset`] of zero), because a
/// pedal pressed under the player's foot has no timeline position to stamp it
/// against either. Nothing stamps a controller for a later frame, so it applies
/// before that block's notes render.
#[derive(Clone, Copy)]
pub struct MidiControlEvent {
    pub controller: u8,
    pub value: u8,
    pub channel: i16,
}

/// Transport state for plugins that need tempo/position info.
///
/// Ownership is split by field, not by writer: tempo and time signature are
/// owned by `GraphCommand::SetTransport` (whose live producer arrives with
/// the live cutover), while `is_playing` and the song position are also
/// written by the graph path (`GraphCommand::SetTransportPlayback`),
/// which merges into the held state and re-derives `song_pos_beats` from the
/// tempo it does not own. A graph transport write can never move a
/// plugin-visible tempo or time signature.
#[derive(Clone, Copy)]
pub struct TransportState {
    pub tempo: f64,
    pub time_sig_num: u16,
    pub time_sig_denom: u16,
    pub is_playing: bool,
    pub song_pos_beats: f64,
    pub song_pos_seconds: f64,
}

impl Default for TransportState {
    fn default() -> Self {
        Self {
            tempo: 120.0,
            time_sig_num: 4,
            time_sig_denom: 4,
            is_playing: false,
            song_pos_beats: 0.0,
            song_pos_seconds: 0.0,
        }
    }
}

/// One render chunk of the engine's native input tap, deinterleaved from the
/// device's own capture stream.
///
/// Borrowed and `Copy`: it names scratch the render callback owns for the
/// length of one call, so a consumer that keeps the audio copies it out. There
/// is no owned form, because materialising one would be an allocation on the
/// audio thread.
#[derive(Clone, Copy)]
pub struct CaptureInputBlock<'a> {
    /// The device's first captured channel. Zeros when `served` is false.
    pub left: &'a [f32],
    /// The device's second captured channel, or a copy of the first when the
    /// device is mono. Zeros when `served` is false.
    pub right: &'a [f32],
    /// Frames in `left` and `right`, which are the same length.
    pub frames: usize,
    /// Whether the capture ring had this chunk's audio. False means the ring
    /// is filling or stalled, the counted shortfall is already recorded, and
    /// the two slices are silence rather than stale samples.
    pub served: bool,
    /// Frames of delay the capture path is currently adding, or zero while it
    /// publishes no figure. A recorder offsets its take by this.
    pub latency_frames: usize,
    /// Frames delivered on this stream before this block, counted whether or
    /// not they were served. It is a capture timeline, not the transport's:
    /// a re-settle after a device cadence change shows as a run of unserved
    /// blocks and then a changed `latency_frames`, which a recorder can splice
    /// on rather than concatenate across.
    pub position_frames: u64,
}

/// A format-owned address into a single activated input layout.
#[derive(Clone, Copy, Debug)]
pub enum DetectorBinding {
    Clap { layout: u64, channel: usize },
    Vst3 { token: u64 },
}

/// A mono detector buffer addressed to one activated plugin input.
#[derive(Clone, Copy)]
pub struct DetectorInput<'a> {
    pub binding: DetectorBinding,
    pub samples: &'a [f32],
}

/// A format-owned address into one activated auxiliary output.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuxOutputBinding {
    Clap { layout: u64, channels: [usize; 2] },
    Vst3 { token: u64, channels: usize },
}

/// An activated auxiliary output addressed by the control side. Only a process
/// claim on its exact runtime can report a stale activation, even if geometry
/// has silenced mixing into the Bus.
pub struct ClapAuxOutput<'a> {
    pub binding: AuxOutputBinding,
    pub mix_enabled: bool,
    pub activation_invalidated: &'a mut bool,
    pub left: &'a mut [f32],
    pub right: &'a mut [f32],
}

pub type ClapAuxOutputs<'a> = [Option<ClapAuxOutput<'a>>; 2];

#[derive(Default)]
pub struct PluginAudioPorts<'a> {
    pub detector: Option<DetectorInput<'a>>,
    pub auxiliary: ClapAuxOutputs<'a>,
}

/// Trait for a plugin that can process audio on the real-time thread.
pub trait NativePlugin: Any + Send {
    /// Process a block of stereo audio in-place.
    ///
    /// The scheduler never dispatches straight to this for a block it renders:
    /// every block travels through [`Self::process_with_events`], which
    /// delegates here by default, so a body that wants the transport stages it
    /// there and one that does not care keeps this as its whole pass.
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], num_samples: usize);

    /// Process audio with MIDI events and transport info.
    ///
    /// This is the one dispatch the scheduler makes for a rendered block, and
    /// `midi_events` is the block's real set — empty on most blocks an audio
    /// effect renders. Every processed block therefore carries the current
    /// transport, whatever the MIDI density: a body that caches transport
    /// metadata stages it here rather than waiting for a note to arrive, and
    /// the default implementation ignores both and delegates to
    /// [`Self::process_audio`].
    fn process_with_events(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        num_samples: usize,
        _midi_events: &[MidiNoteEvent],
        _transport: &TransportState,
    ) {
        self.process_audio(left, right, num_samples);
    }

    /// The optional hosted ports travel with the one programme process call.
    fn process_with_ports(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        num_samples: usize,
        midi_events: &[MidiNoteEvent],
        transport: &TransportState,
        _ports: PluginAudioPorts<'_>,
    ) {
        self.process_with_events(left, right, num_samples, midi_events, transport);
    }

    /// Receive one chunk of the engine's native input tap — real audio from
    /// the input device, deinterleaved, delivered only to a plugin that
    /// registered for it.
    ///
    /// Distinct from [`Self::process_audio`], which renders the signal a chain
    /// carries: this is the device's own capture stream, and it is an input
    /// rather than an in-place process, so nothing a plugin does here reaches
    /// the output. A plugin that records overrides it; the default ignores the
    /// block, so a plugin registered by mistake is inert rather than wrong.
    fn process_capture_input(&mut self, _block: CaptureInputBlock<'_>) {}

    /// Queue one of this plugin's own parameters for its next process call.
    ///
    /// Audio-thread only, and bound by the audio thread's law: it must not
    /// allocate, lock, or block. The scheduler calls it from
    /// `apply_due_device_params`, which runs before the chain renders the span
    /// that reached the stamp, so the write is drained by the next process call
    /// this plugin actually receives — normally this same block's. A hosted
    /// plugin's process path takes the access seam it shares with the control
    /// path and skips the block outright rather than waiting when the control
    /// path holds it, so a control operation landing on this block pushes the
    /// drain to a later one.
    ///
    /// `sample_offset` is the sample inside the next process call the write
    /// applies at, measured in the frame of reference that call is handed —
    /// the span's first frame for a chain device, the callback's for a master
    /// insert — exactly as a scheduled note's `frame_offset` is. Writes for one
    /// plugin arrive in non-decreasing offset within that call, and several for
    /// one parameter are points of one ramp that must all reach the plugin.
    ///
    /// `true` means the write is queued. `false` refuses it, and the caller
    /// counts the refusal as an unmapped parameter call — the default, because
    /// a plugin body with no addressable parameters (a built-in wrapper, a
    /// fixture) has nothing to queue the write against.
    fn apply_parameter_on_audio_thread(
        &mut self,
        _id: u32,
        _value: f64,
        _sample_offset: u32,
    ) -> bool {
        false
    }

    fn write_live_parameter_on_audio_thread(&mut self, _id: u32, _value: f64) -> bool {
        false
    }

    fn parameter_event_generation(&self) -> Option<u64> {
        None
    }

    /// Atomically reserve the first Touch value and remove this parameter's
    /// deferred scheduled writes. A refusal leaves every pending value intact.
    fn acquire_parameter_on_audio_thread(&mut self, _id: u32, _value: f64) -> bool {
        false
    }

    /// Get the plugin's name (for logging).
    fn name(&self) -> &str;

    /// Whether this plugin accepts MIDI input (instruments).
    fn accepts_midi(&self) -> bool {
        false
    }

    /// Whether the scheduler must hand this plugin a block every callback even
    /// when no chain runs it, discarding what it renders.
    ///
    /// A plugin whose command surface is drained only by its own process call
    /// has no second route into its body: detached, nothing calls it, so every
    /// note, parameter and load its control side pushed banks in its ring until
    /// the ring is full — and the first placement then replays the whole stale
    /// backlog at once. Such a body answers `true` and the scheduler renders it
    /// every callback into scratch it discards, so the drain runs whether or not
    /// a strip is carrying its output.
    ///
    /// The default is `false`, which is the answer for every body the host can
    /// reach some other way: a hosted plugin takes its control operations
    /// through its own access seam, and a built-in is written by the command
    /// drain directly, so neither needs a block to stay current.
    fn runs_while_detached(&self) -> bool {
        false
    }

    /// Expose concrete plugin adapters to non-RT control code after transfer.
    fn as_any(&self) -> &dyn Any;

    /// Expose concrete plugin adapters to non-RT control code after transfer.
    fn as_any_mut(&mut self) -> &mut dyn Any;
}
