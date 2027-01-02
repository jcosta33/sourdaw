use super::clips::ClipPlaybackPayload;
use super::envelope::locate_unless_told_otherwise;
use super::midi::{MidiChannelMessagePayload, ScheduledMidiPayload};
use super::parameters::{
    DeviceParameterTargetPayload, DeviceParameterWritePayload, ParameterWritePayload,
    RouteTargetPayload, SendTapPayload, StripParameterTargetPayload,
};
use super::preview::GrandBoulePreviewAddress;
use super::strips::{
    ClapAuxSourcePayload, ClapDetectorTargetPayload, DetectorChannelPayload, DevicePayload,
    ModAssignmentPayload, ReleaseLiveHoldsPayload, StripStatePayload, Vst3AuxSourcePayload,
    Vst3DetectorTargetPayload,
};
use crate::commands::engine_transport::TransportMapsPayload;
use crate::commands::hosted_parameter_touch::HostedTouchPayload;
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;
use std::num::NonZeroU32;

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum GraphCommandPayload {
    #[serde(rename_all = "camelCase")]
    CreateTrackStrip {
        track_id: String,
        name: String,
        state: StripStatePayload,
        devices: Vec<DevicePayload>,
        honor_muted: bool,
        contributes_audio: bool,
        #[serde(default)]
        bypass_pan_law: bool,
    },
    #[serde(rename_all = "camelCase")]
    CreateBusStrip {
        bus_id: String,
        name: String,
        state: StripStatePayload,
        devices: Vec<DevicePayload>,
        honor_muted: bool,
        contributes_audio: bool,
    },
    #[serde(rename_all = "camelCase")]
    SetTrackOutput {
        track_id: String,
        target: RouteTargetPayload,
    },
    #[serde(rename_all = "camelCase")]
    ConnectClapAuxReturn {
        source_track_id: String,
        bus_id: String,
        source: ClapAuxSourcePayload,
    },
    #[serde(rename_all = "camelCase")]
    DisconnectClapAuxReturn {
        bus_id: Option<String>,
        engine_incarnation: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    DisconnectLiveClapAuxReturn {
        bus_id: String,
        engine_incarnation: String,
        connected_batch: u64,
        #[serde(flatten)]
        extra: serde_json::Map<String, Value>,
    },
    #[serde(rename_all = "camelCase")]
    ConnectVst3AuxReturn {
        source_track_id: String,
        bus_id: String,
        source: Vst3AuxSourcePayload,
    },
    #[serde(rename_all = "camelCase")]
    DisconnectVst3AuxReturn {
        bus_id: Option<String>,
        engine_incarnation: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    DisconnectLiveVst3AuxReturn {
        bus_id: String,
        engine_incarnation: String,
        connected_batch: u64,
        #[serde(flatten)]
        extra: serde_json::Map<String, Value>,
    },
    #[serde(rename_all = "camelCase")]
    ConnectClapDetector {
        source_strip_id: String,
        source_channel: DetectorChannelPayload,
        target: ClapDetectorTargetPayload,
    },
    #[serde(rename_all = "camelCase")]
    DisconnectClapDetector { target: ClapDetectorTargetPayload },
    #[serde(rename_all = "camelCase")]
    ConnectVst3Detector {
        source_strip_id: String,
        source_channel: DetectorChannelPayload,
        target: Vst3DetectorTargetPayload,
    },
    #[serde(rename_all = "camelCase")]
    DisconnectVst3Detector { target: Vst3DetectorTargetPayload },
    #[serde(rename_all = "camelCase")]
    SetTrackInputMonitoring { track_id: String, enabled: bool },
    #[serde(rename_all = "camelCase")]
    ReleaseTrackInputCarrier { track_id: String },
    #[serde(rename_all = "camelCase")]
    AddSend {
        track_id: String,
        bus_id: String,
        tap: SendTapPayload,
        level: f64,
        #[serde(default)]
        solo_gated: bool,
    },
    #[serde(rename_all = "camelCase")]
    RemoveSend { track_id: String, bus_id: String },
    #[serde(rename_all = "camelCase")]
    InsertDevice {
        track_id: String,
        device: DevicePayload,
        index: u32,
    },
    #[serde(rename_all = "camelCase")]
    RemoveDevice { track_id: String, device_id: String },
    #[serde(rename_all = "camelCase")]
    SetStripVcaMultiplier { track_id: String, multiplier: f64 },
    #[serde(rename_all = "camelCase")]
    CreateVcaTrack {
        vca_id: String,
        #[serde(default)]
        name: String,
        #[serde(default)]
        gain: Option<f64>,
        #[serde(default)]
        muted: bool,
        #[serde(default)]
        soloed: bool,
    },
    #[serde(rename_all = "camelCase")]
    RemoveVcaTrack { vca_id: String },
    #[serde(rename_all = "camelCase")]
    SetVcaMultiplier { vca_id: String, multiplier: f64 },
    #[serde(rename_all = "camelCase")]
    SetVcaMute { vca_id: String, muted: bool },
    #[serde(rename_all = "camelCase")]
    SetVcaSolo { vca_id: String, soloed: bool },
    #[serde(rename_all = "camelCase")]
    SetStripVcaAssignment {
        track_id: String,
        #[serde(default)]
        vca_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    SetStripSolo { track_id: String, soloed: bool },
    #[serde(rename_all = "camelCase")]
    SetStripSoloSafe { track_id: String, solo_safe: bool },
    #[serde(rename_all = "camelCase")]
    WriteParameter {
        target: StripParameterTargetPayload,
        write: ParameterWritePayload,
    },
    #[serde(rename_all = "camelCase")]
    WriteDeviceParameter {
        target: DeviceParameterTargetPayload,
        write: DeviceParameterWritePayload,
    },
    #[serde(rename_all = "camelCase")]
    HostedParameterTouch {
        target: DeviceParameterTargetPayload,
        #[serde(flatten)]
        touch: HostedTouchPayload,
    },
    /// Swap the prepared Grinder model and write its parameters in the same
    /// callback command. The values share the immediate parameter budgets.
    #[serde(rename_all = "camelCase")]
    SetGrinderModel {
        track_id: String,
        device_id: String,
        request_id: String,
        model_json: Option<String>,
        values: HashMap<String, f64>,
        /// Presence selects the bounded preset vocabulary, including when empty.
        #[serde(default)]
        reset_parameter_ids: Option<Vec<String>>,
    },
    /// Land every named value on a built-in body at the next audio callback,
    /// replacing the value the body currently holds and leaving whatever the
    /// device's stamp queue is holding untouched.
    ///
    /// The immediate counterpart of [`GraphCommandPayload::WriteDeviceParameter`],
    /// and a whole record rather than one write, because what reaches here is a
    /// patch: a fermenter's is about a hundred keys, and a morph or a macro drag
    /// reloads the whole record at animation-frame rate. Stamped writes cannot
    /// carry that — a device's queue holds `DEVICE_PARAM_QUEUE_CAPACITY` pending
    /// stamps in total, so one patch overruns it several times over — while
    /// [`GraphCommand::SetParam`] is applied on the next drain and parks nothing.
    ///
    /// A native built-in only. An externally hosted plugin's parameters are the
    /// plugin's own, addressed over the plugin host's control path, so one aimed
    /// at a borrowed instance is refused rather than mapped through a built-in
    /// vocabulary that cannot address it.
    ///
    /// `values` is charged against [`MAX_IMMEDIATE_DEVICE_PARAMETERS`], and
    /// this record's count together with every earlier
    /// `SetDeviceParameters` record in the same batch is charged against
    /// [`MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH`], before any key is
    /// resolved — because each entry becomes one `SetParam` op, and a batch
    /// of records at the per-record ceiling would otherwise carry no bound
    /// of its own.
    #[serde(rename_all = "camelCase")]
    SetDeviceParameters {
        track_id: String,
        device_id: String,
        /// Keyed by the built-in's own native parameter names — for a
        /// fermenter, the instrument's snake_case vocabulary, spelled exactly
        /// as its own `set_param` takes it, rather than the camelCase
        /// descriptor ids a project panel authors and the renderer's own
        /// tables translate. A key shaped unlike any built-in's vocabulary
        /// refuses the whole batch, naming the device and the key, exactly as
        /// a stamped write does; a well-shaped key the instrument does not
        /// have is answered by the instrument doing nothing.
        values: HashMap<String, f64>,
    },
    /// Set a built-in's bypass on the engine's own chain, at the next audio
    /// callback.
    ///
    /// The immediate counterpart of the `bypassed` field a device's topology
    /// carries: the engine otherwise learns a mid-roll toggle only at the next
    /// strip rebuild, which is the next Play. The chain skips a bypassed body
    /// and runs its dry line in place of it
    /// ([`GraphCommand::SetBypass`]), so this is what takes a carried device
    /// out of — and back into — the audible path while rolling.
    ///
    /// A native built-in only. An externally hosted plugin's bypass is owned
    /// by the plugin host's own control path (`set_plugin_bypass`), whose
    /// sends are totally ordered per instance; a second live writer here would
    /// race that order, so one aimed at a borrowed instance is refused by
    /// device.
    #[serde(rename_all = "camelCase")]
    SetDeviceBypass {
        track_id: String,
        device_id: String,
        bypassed: bool,
    },
    /// Replace a bacteria device's whole modulation-assignment table on the
    /// engine's own instance, at the next audio callback.
    ///
    /// The immediate counterpart of the `modAssignments`
    /// [`DevicePayload`] carries at construction: a live edit — add, remove,
    /// or reorder a row — reaches an already-built strip through this,
    /// exactly as [`GraphCommandPayload::SetDeviceParameters`] is the
    /// immediate counterpart of `parameterValues`. The table has no
    /// per-entry removal at the wasm boundary or here, so it is always the
    /// engine's own clear-then-re-add ([`GraphCommand::ClearModAssignments`],
    /// [`GraphCommand::AddModAssignment`]); an empty `assignments` list
    /// clears the table and adds nothing back.
    ///
    /// A bacteria device only. `assignments` is charged against
    /// [`MAX_BACTERIA_MOD_ASSIGNMENTS`], and, together with the clear this
    /// always issues, against [`MAX_IMMEDIATE_DEVICE_PARAMETERS`] and
    /// [`MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH`] the same way a
    /// `SetDeviceParameters` record's keys are — before any row is resolved.
    #[serde(rename_all = "camelCase")]
    SetDeviceModAssignments {
        track_id: String,
        device_id: String,
        assignments: Vec<ModAssignmentPayload>,
    },
    /// Strike one key on an already-published live Grand Boule body.
    #[serde(rename_all = "camelCase")]
    StartGrandBoulePreview {
        #[serde(flatten)]
        target: GrandBoulePreviewAddress,
        strike_id: NonZeroU32,
        note: u8,
        velocity: f64,
    },
    /// Release the exact preview strike on the same live body.
    #[serde(rename_all = "camelCase")]
    ReleaseGrandBoulePreview {
        #[serde(flatten)]
        target: GrandBoulePreviewAddress,
        strike_id: NonZeroU32,
    },
    /// Write timeline-addressed notes into the note store a device holds.
    ///
    /// A batch variant rather than a command of its own, because a producer
    /// rewriting a bar sends the [`GraphCommandPayload::ClearMidi`] that empties
    /// it and the notes that replace it together. One batch is one visibility
    /// on the audio thread, so the clear settles against the store the whole
    /// drain left, and a note-off the clear stripped is read as *moved* rather
    /// than deleted ([`daw_engine::EngineHandle::schedule_midi_notes`]). As two
    /// commands they could land in different drains, and the clear would then
    /// release a note the rewrite only meant to lengthen.
    ///
    /// Visible together is not the same as succeeding together. This mapping
    /// refuses only what it can see control-side; the engine still refuses a
    /// batch past the store's free capacity, counting it in
    /// `midi_note_batches_refused`, and the clear stays applied regardless.
    #[serde(rename_all = "camelCase")]
    ScheduleMidi {
        track_id: String,
        device_id: String,
        /// The project's probability seed: the value every carrier rolls a
        /// chance note with, and the same one the Web Audio live and offline
        /// carriers read off the project (`midiStore`'s `probabilitySeed`).
        ///
        /// A project fact rather than a note's, so it travels once per command
        /// and is stamped onto every note the command maps. Required, because
        /// a default would itself be a seed:
        /// [`daw_engine::midi_fx::deterministic_probability_roll`] mixes it
        /// first, so a stand-in decides a chance note differently from every
        /// other carrier, and one arrangement would voice one way in the
        /// browser and another way through this wire.
        probability_seed: u32,
        /// Keys and channel messages, each at its own timeline position. A
        /// channel message shares the store, the frame stamp and the order a
        /// note has, so a pedal written on a note-on's frame reaches the
        /// instrument where its producer put it.
        notes: Vec<ScheduledMidiPayload>,
    },
    /// Play one note now at a device that sinks notes.
    ///
    /// The note is handed to the device at the head of the first block the
    /// engine renders after this batch is applied, and it sounds whether or
    /// not the transport is playing: a key struck on a keyboard names no
    /// timeline position, so there is no position for a stopped playhead to
    /// withhold it from. A note that *does* have one travels as
    /// [`GraphCommandPayload::ScheduleMidi`] instead.
    ///
    /// The engine releases it on a stop or a locate exactly as it releases a
    /// stored note ([`GraphCommand::SendMidiNote`]), so a note whose note-off
    /// never arrives cannot hold an instrument down for the rest of the
    /// session. A loop wrap does not: it lifts a stored key, whose note-off
    /// lies past the seam and will never render, and leaves a key the player is
    /// holding down — no DAW takes a musician's hands off the keyboard where a
    /// region starts again.
    #[serde(rename_all = "camelCase")]
    SendMidiNote {
        track_id: String,
        device_id: String,
        note: u8,
        velocity: u8,
        channel: i16,
        /// Source-owned voice identity for destinations that allocate beyond
        /// the MIDI channel/pitch pair. Absent for stored notes and hosts.
        #[serde(default)]
        voice_id: Option<u32>,
        is_note_on: bool,
    },
    /// One raw channel voice message the player sent, to a hosted instrument.
    ///
    /// MIDI thru: it reaches the plugin at the head of the first block the
    /// engine renders after this batch is applied, playing or stopped, and
    /// merges with stored playback rather than taking over from it. It is the
    /// player's hands: no stop, locate or loop wrap lifts a pedal it pressed.
    /// Reset All Controllers on a channel, and the player's own lift, hand its
    /// pedals back (All Notes Off ends the player's claim for the transport's
    /// edges but leaves the pedal down on the instrument). When input stops
    /// reaching the device nothing sends either on its own: the producer sends
    /// [`GraphCommandPayload::ReleaseLiveHolds`], which lets go the pedals and
    /// the wheel the player holds. No edge moves a bend, pressure or controller
    /// it set. A controller or pressure the device refuses, or a discard or a
    /// full buffer takes before the instrument reads it, is owed: the latest
    /// value is paid at the device's next block, except the pedals (which have
    /// their lift ledger), the channel mode messages and the parameter family
    /// (6, 38, 96 to 101), which are messages to a state machine and are never
    /// replayed as a latest value.
    /// Refused for any device that is not an engine-hosted plugin.
    #[serde(rename_all = "camelCase")]
    SendMidiChannel {
        track_id: String,
        device_id: String,
        // Wide enough that a channel outside 0..=15 decodes and is refused by
        // name, as `send-midi-control` refuses one.
        channel: i16,
        message: MidiChannelMessagePayload,
    },
    /// Controller, pedal and bend state in force at a transport edge, restored
    /// to a hosted instrument.
    ///
    /// Stored material, not the player's hands: it is banked by the drain and
    /// queued at the head of the next block behind everything the drain's
    /// edges owe, a pedal it presses is owed a lift by the next stop, locate or
    /// loop wrap, a later live message supersedes the chase it outdates, and a
    /// later edge in the drain drops it ([`GraphCommand::ChaseMidi`]).
    /// Refused for any device that is not an engine-hosted plugin.
    #[serde(rename_all = "camelCase")]
    ChaseMidiChannel {
        track_id: String,
        device_id: String,
        // Wide enough that a channel outside 0..=15 decodes and is refused by
        // name, as `send-midi-channel` refuses one.
        channel: i16,
        message: MidiChannelMessagePayload,
    },
    /// Let go the pedals and the wheel the player holds live, when input stops
    /// reaching the hosted instrument that took it.
    ///
    /// `channel` (0 to 15) names one MIDI channel, and absent means all sixteen;
    /// one outside 0 to 15 is refused by name, as `send-midi-channel` refuses
    /// it. `holds` names the holds to let go, any of `sustain`, `sostenuto`,
    /// `soft` and `wheel`, and absent means all four; an empty list is refused
    /// by name, and an unknown name fails to decode. A field this payload does
    /// not name fails to decode.
    ///
    /// The engine answers from its own record of what the player holds: a pedal
    /// the player claims, or has down on the instrument, is lifted as the
    /// player's own lift would be, unless stored playback holds it too, in which
    /// case only the claim ends; the wheel is recentred where the player left it
    /// off centre.
    ///
    /// It addresses no track or device. Live input reaches exactly one target at
    /// a time, and the only payload that sets a live claim is `send-midi-channel`,
    /// which has one producer in the app, that single input target. So every
    /// device's live claims are that input's, and a device address could only be
    /// stale after a sink move or a teardown.
    ReleaseLiveHolds(ReleaseLiveHoldsPayload),
    /// Apply one live controller message now at a device that sinks notes.
    ///
    /// The pedal wire. A MIDI clip carries no controller lanes, so a controller
    /// is always live: it reaches the device at the head of the first block the
    /// engine renders after this batch is applied, whether or not the transport
    /// is playing, because a pedal under the player's foot names no timeline
    /// position either.
    ///
    /// Nothing is queued and no budget is charged. A controller is a state
    /// write on the instance rather than a frame-stamped event, so it neither
    /// waits in the parameter queues a budget bounds nor occupies the
    /// block-local MIDI buffer a note does — it simply applies, ahead of the
    /// notes the same block renders.
    ///
    /// No transport edge moves a pedal. A stop or a locate silences the voices
    /// a pedal is holding, so a release message that never arrives cannot keep
    /// an instrument ringing across it, but the pedal itself stays down. A loop
    /// wrap leaves the foot where it is too, exactly as it leaves the key they
    /// are holding down. Only Reset All Controllers (CC121) lifts the pedals.
    #[serde(rename_all = "camelCase")]
    SendMidiControl {
        track_id: String,
        device_id: String,
        controller: u8,
        value: u8,
        channel: i16,
    },
    /// Drop a device's scheduled notes in the half-open seconds window
    /// `fromTime..toTime`; an absent or null `toTime` means the end of the
    /// store, so `0` with no end clears it.
    ///
    /// Half-open so a producer rewriting one bar clears exactly its span: the
    /// note starting the next bar borders the window without being inside it.
    ///
    /// A batch variant for the reason
    /// [`GraphCommandPayload::ScheduleMidi`] states — the pair is the rewrite,
    /// and only one batch makes both visible to the callback at once.
    ///
    /// A device holding no note store refuses this by name, on the same
    /// ownership fact `schedule-midi` reads. Left unrefused, the engine would
    /// simply find no store to clear and drop the request in silence; naming
    /// it here instead surfaces a producer's mistake rather than swallowing
    /// it.
    #[serde(rename_all = "camelCase")]
    ClearMidi {
        track_id: String,
        device_id: String,
        from_time: f64,
        #[serde(default)]
        to_time: Option<f64>,
    },
    #[serde(rename_all = "camelCase")]
    ScheduleClip { playback: ClipPlaybackPayload },
    /// Take every clip this registry scheduled off a track strip, so a
    /// producer can re-place a strip's programme in the same batch — the
    /// loop region moving under a running play re-cuts every compensated clip
    /// at its seam.
    #[serde(rename_all = "camelCase")]
    ClearClips { track_id: String },
    #[serde(rename_all = "camelCase")]
    SetTransport {
        playing: bool,
        position_seconds: f64,
        /// Whether this write is also a *locate*. Absent means it is, which is
        /// what every producer that moves the playhead wants and what the
        /// field's absence has always meant.
        ///
        /// A producer sets it `false` to say "roll from where you already
        /// stand". That is not a convenience: a locate cancels every queued
        /// mixer write stamped at or past its frame (see the mapping arm), so a
        /// second transport write that merely starts playback would erase the
        /// fader, pan and send levels an earlier batch queued at frame 0. The
        /// position still travels, because `SetTransportPlayback` carries it
        /// and it must stay truthful; only the seek is withheld.
        #[serde(default = "locate_unless_told_otherwise")]
        locate: bool,
    },
    /// The session-level shadow monitor gate
    /// ([`GraphCommand::SetMonitorShadow`]): the engine keeps rendering and
    /// contributes nothing to the OS output. It travels with the topology
    /// rather than as a start parameter because the engine has no start call
    /// to carry one — `apply_graph_commands` boots it lazily on the first
    /// batch — and because the cutover has to be expressible on a session
    /// that is already rolling.
    #[serde(rename_all = "camelCase")]
    SetMonitorShadow { shadowed: bool },
    /// The master fader, as a linear amplitude on the same scale a strip's
    /// `gain` uses (`1.0` is unity, and the ceiling is the fader's headroom
    /// rather than unity). Session-level like the monitor gate: it addresses
    /// no strip, appears in no report, and is never a `write-parameter`
    /// target. Where the hand left the fader is true at every position, so the
    /// engine takes it as a target to approach rather than as a change stamped
    /// at a frame.
    #[serde(rename_all = "camelCase")]
    SetMasterGain { gain: f64 },
    /// Project-level pan law (`0`, `-3`, `-4.5`, or `-6` dB), applied across
    /// tracks and buses. Session-level like `set-master-gain`; live switches
    /// pass `smoothed: true` for a 5 ms exponential glide, while initial
    /// topology builds and offline renders snap immediately (`smoothed: false`).
    #[serde(rename_all = "camelCase")]
    SetPanLaw {
        pan_law_db: f64,
        #[serde(default)]
        smoothed: bool,
    },
    /// Replace the engine's tempo map, meter map, and loop region inside the
    /// same fenced batch as clip and MIDI replacement (#7741). Live-only.
    #[serde(rename_all = "camelCase")]
    SetTransportMaps {
        maps: TransportMapsPayload,
        #[serde(default)]
        phase_continuity: Option<super::envelope::LoopContinuityPayload>,
    },
}
