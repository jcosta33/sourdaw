//! Processor-facing host inputs: parameter updates, MIDI, transport and
//! processing mode.

/// The most note events one process call hands a plugin.
///
/// Lockstep restatement of `daw_engine::midi_fx::MIDI_EVENT_BUFFER_CAPACITY`,
/// the engine's per-block event buffer: this crate has no edge to the engine, so
/// the figure is restated here and the embedding host welds the pair with a
/// compile-time equality assert, where both are visible.
/// Every backend sizes its plugin-facing event list from this one number. A
/// list sized under it drops the tail of a full block — the latest notes, the
/// note-offs among them — after the slot has already counted them delivered.
pub const MAX_MIDI_EVENTS_PER_BLOCK: usize = 128;

/// How a hosted plugin's audio will be consumed: as it plays, or rendered
/// faster or slower than real time for an export.
///
/// Fixed when a wrapper is constructed and never changed on a live instance:
/// VST3 states the mode through `setupProcessing`, which may not be re-entered
/// under the audio thread, and an export builds an independent instance rather
/// than re-moding the one the engine plays through.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProcessMode {
    Realtime,
    Offline,
}

/// One host-side parameter write waiting to reach a plugin.
///
/// `sample_offset` is the sample inside the block the write applies at, as
/// [`HostMidiEvent::frame_offset`] is for a note: automation played from the
/// timeline carries the offset of the frame it was written for, and a write
/// with no timeline position — an edit from the UI or a control call — lands
/// at the head of the block, offset 0. A slice of updates handed to one
/// process call is non-decreasing in `sample_offset`, and several updates for
/// one parameter in that slice are points of one ramp, delivered in order.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct HostParameterUpdate {
    pub param_id: u32,
    pub value: f64,
    pub sample_offset: u32,
}

/// The producer of a parameter value, preserved while a processor defers it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum HostParameterOrigin {
    #[default]
    Live,
    Scheduled,
}

/// One MIDI note event handed to a plugin with a block.
///
/// Its own type rather than the engine's, for the reason [`HostTransport`]
/// gives: this crate stays loadable without the engine. `frame_offset` is the
/// sample inside the block the event applies at — every format this host
/// speaks carries such an offset, so delivering everything at the head of a
/// block threw away timing the plugin was built to honour.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct HostMidiEvent {
    pub note: u8,
    pub velocity: u8,
    pub channel: i16,
    pub is_note_on: bool,
    pub frame_offset: u32,
    /// A key, or a channel message. For anything but [`HostMidiMessage::Note`]
    /// the key fields are zero and unread.
    pub message: HostMidiMessage,
}

/// The MIDI 1.0 channel voice messages a [`HostMidiEvent`] carries to a
/// plugin, each translated into the format's own vocabulary by its backend:
/// VST3 maps every one but a key through the plugin's `IMidiMapping` onto a
/// parameter change at the event's sample offset; CLAP takes them as
/// `CLAP_EVENT_MIDI`. Fixed-size and `Copy`, because the audio thread stages
/// them without allocating.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum HostMidiMessage {
    /// A note-on or note-off, as the event's key fields say.
    #[default]
    Note,
    /// A control change: controller `0..=127`, value `0..=127`.
    ControlChange { controller: u8, value: u8 },
    /// The channel's pitch wheel, 14-bit `0..=16383`, centre 8192.
    PitchBend { value: u16 },
    /// Channel pressure (aftertouch), `0..=127`.
    ChannelPressure { value: u8 },
}

/// Host timeline handed to a plugin each block.
///
/// Deliberately its own type rather than the engine's transport struct: this
/// crate must stay loadable without the engine, and the engine must be free to
/// grow fields a hosted plugin has no slot for.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HostTransport {
    pub tempo: f64,
    pub time_sig_num: u16,
    pub time_sig_denom: u16,
    pub is_playing: bool,
    pub song_pos_beats: f64,
    pub song_pos_seconds: f64,
}
