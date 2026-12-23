//! The native transport of the `AudioGraphBackend` seam.
//!
//! `src/modules/AudioEngine/models/AudioGraphBackend.ts` is the law this file
//! serves: one strip id space for tracks and buses, a command batch applied
//! whole or refused whole **before** any application, project-unit values with
//! the level law applied here, and a result that mirrors
//! `AudioGraphApplyResult` (`rejected` / `applied` / `needs-reconcile`) with
//! per-command refusal reasons. The wire payloads below are the hand-maintained
//! serde mirror of that contract's batch types (crates/sourdaw-native/AGENTS.md
//! — no binding generator runs).
//!
//! This file is where the native chain stopped rendering only silence plus
//! hosted plugins: a batch applied here builds timeline tracks, clips, buses,
//! sends and device chains that `daw-engine` renders. Web Audio remains the
//! live product path until the D3.c cutover; the commands stay denied in the
//! shipped shell, and the offline render below is the parity oracle for that
//! cutover.
//!
//! ## Mapping
//!
//! Every batch is validated and mapped control-side into a vector of
//! [`GraphCommand`]s against a working clone of the [`GraphRegistry`] — the
//! registry that resolves the app's string strip/device ids onto the engine's
//! `usize` node ids. Only a batch that maps completely is pushed, and it
//! crosses the ring behind a batch fence the audio callback refuses to drain
//! past until every command behind it is visible
//! (`EngineHandle::send_graph_batch`), so the engine never *observes* half a
//! topology — a block boundary between two of a batch's commands renders the
//! pre-batch graph, never a partial one. A batch larger than the ring
//! provisions a bigger ring first, control-side, handed over through a
//! lock-free swap; ring capacity never bounds an admitted batch. Anything
//! this backend cannot honour
//! — a route it cannot carry, a device it cannot build on a contributing
//! strip, a write shape it has no primitive for — refuses the batch with a
//! reason naming the command, never drops the command silently.
//!
//! ## Clip source binding
//!
//! `schedule-clip` resolves `source.sourceId` against the sample pool
//! `register_timeline_sample` fills: raw PCM as **interleaved f32
//! little-endian** (`L0,R0,L1,R1,…`; mono is just `L0,L1,…`) plus the
//! material's own sample rate, keyed by the app's stable source id. A clip
//! whose material was decoded at a different rate than the engine runs at is
//! rate-converted through `ClipPlayback::playback_rate`
//! (`material_rate / engine_rate` — a sample-rate conversion, which preserves
//! pitch-at-speed semantics). The contract's own `playbackRate` is varispeed —
//! rate and pitch move together, exactly what `ClipPlayback::playback_rate`
//! already documents and what an `AudioBufferSourceNode` does on the Web
//! Audio legs — so the user's rate is folded into the same conversion:
//! `effective_rate = playbackRate * (material_rate / engine_rate)`. Only a
//! non-positive or non-finite rate is refused; nothing here claims
//! pitch-preserving stretch, which does not exist on any clip-playback leg.
//!
//! ## Engine bootstrap (#1984)
//!
//! The recorded activation point is **lazy start on the first
//! `apply_graph_commands`**: the engine spawns its audio stream when the first
//! batch arrives, and a machine with no output device degrades observably —
//! the batch is rejected with an `engine-not-running:` reason and
//! `engine_rt_diagnostics` keeps reporting `running: false`. The old
//! `start_native_engine` command was deleted in favour of this path: it had no
//! caller in any shipped build, and a second, unconditioned start entry point
//! beside a lazy one is two bootstraps to keep honest instead of one.
//! `render_graph_offline` never starts the live engine at all.
//!
//! ## The loop seam
//!
//! A loop region breaks the playhead's monotonicity, and the progress echo
//! carries the seam beside it for that reason: `loop_wraps` counts the seams
//! the engine has closed, and `last_wrap_frame` is the frame the pass that
//! closed the newest one walked to.
//!
//! Two consumers read that pair, and only one of them is here. This module's
//! queue ledger uses it to prove a write left the engine's queue when the
//! pinned playhead never can ([`proven_popped`]). The other is the per-pass
//! automation re-arm: the engine's automation queue is a window rather than a
//! curve, so a pass consumes what it walks past and the seam does not put it
//! back, and something has to re-send it. That belongs to the automation owner
//! above this layer, which holds the three things re-arming needs and this
//! layer has none of — it owns the curve, it learns the loop region, and it
//! already polls the position feed on a cadence it can send from. This module
//! sees single commands from an arbitrary caller, is never told the region,
//! and has no clock of its own.
//!
//! ## Strip reports
//!
//! The result's `reports` are observations of the post-batch registry, never
//! echoes of the request: every strip a batch creates or whose chain it
//! touches (`insert-device`, `remove-device`) reports its realized
//! `deviceIds` after the whole batch — the touched-strip law
//! `AudioGraphBackend.ts` states for `AudioGraphStripReport`. A device that
//! degraded on a non-contributing strip is therefore visibly absent, and no
//! chain edit through this backend is silent — a degraded `insert-device`
//! still produces a report whose ids reflect reality. The offline render wire
//! (`render_graph_offline`) answers PCM bytes only; reports reach the TS
//! offline backend over their own wire, [`map_graph_batch`] — the same
//! mapping this file applies, run against the backend's already-committed
//! commands plus the incoming batch, with nothing rendered. The TS side never
//! restates reports from its own commands.
//!
//! ## Correlation
//!
//! A live batch that carries a `correlation` claims the runtime revision it
//! was built against (`RuntimeGraphCorrelation.appRevision`);
//! [`apply_graph_commands`] validates that claim against the registry's
//! `runtime_revision` **before** the lazy engine bootstrap, so a batch that
//! lost its race is `rejected` before the graph changes — and before a batch
//! that will not apply can start an engine. A batch without a correlation is
//! simply not correlated (the offline bounce renders a snapshot no live
//! document races) and skips validation. `projectRevision` is project-truth's
//! coordinate; the TS side owns comparing it (`acceptCorrelation` in the web
//! backend), so this side neither stores nor checks it. The offline paths
//! (`render_graph_offline`, `map_graph_batch`) echo a correlation verbatim
//! and never validate: a mapping has no live graph to race.
//!
//! ## The transport ownership law
//!
//! Two paths write transport state into one live engine. The split is by
//! field, not by path: the graph's `set-transport` owns `is_playing` and the
//! song position (`GraphCommand::SetTransportPlayback`), while tempo and time
//! signature are owned by `GraphCommand::SetTransport`, whose live producer
//! arrives with the live cutover. A graph
//! transport write leaves plugin-visible tempo and time signature untouched;
//! the engine re-derives the beat position from the tempo it already holds.
//!
//! A `set-transport` is also a **locate** unless it says otherwise, and a
//! locate is destructive by design: it seeks, and a seek cancels every queued
//! mixer write stamped at or past the frame it lands on
//! (`RampedParam::cancel_from`). Strip creation states a fader, a pan and each
//! send level as writes stamped at frame 0, so a transport write that locates
//! to the session head after those strips were built erases the mix they
//! declared. A producer that only needs to start or stop playback from where
//! the engine already stands therefore sends `locate: false`.
//!
//! ## Known deviations, recorded rather than silent
//!
//! - `smoothed` writes (Web Audio `setTargetAtTime`) have no native
//!   primitive; they refuse. `ramp-to` maps onto `AutomationWrite::Replace`
//!   (cancel-and-replace, re-anchored — the semantics the contract requires),
//!   `step` onto `Append`, `hold` onto `Hold`.
//! - Gate writes (`track-mute-gate` / `track-solo-gate`) accept only `step`,
//!   and the stamp is not honoured at all: the native gates are strip flags,
//!   not ramped parameters, so the write applies at the block boundary that
//!   drains the command — even when its stamp names a future time.
//!
//! ## Sends
//!
//! `add-send`, `remove-send` and a `track-send-level` write name their source
//! by strip id, and the source may be a track or a bus: a bus sends into a bus
//! exactly as a track does, on the same taps. The destination is always a bus.
//! A send that would close a routing cycle — through outputs or sends, from
//! either kind of strip — refuses the batch here, ahead of the engine's own
//! counted drop.

use crate::commands::crumbs::{self, CrumbsState};
use crate::commands::graph_refusals::{
    EngineNotRendering, GraphRefusal, MappingFault, QueueCapacityRefusal, ValueRefusal,
};
use crate::commands::levain::LevainBankStore;
use crate::commands::offline_plugins::{
    build_offline_instances, leaves_processing_on_drop, offline_note_store, InFlightRender,
    OfflinePluginInstances, OfflinePluginSeams, ScheduledNoteEvents, OFFLINE_NOTE_EVENT_CEILING,
};
use crate::host::native_bridge::{ControlVisit, SharedHostedPlugin};
use crate::host::ui_thread::UiThread;
use crate::state::{AppState, EnginePluginInstanceData, TimelineSample, TimelineSamplePool};
use daw_dsp::grand_boule::parameters::midi_to_key;
use daw_dsp::grinder::nam::native_admission::{
    next_native_nam_request, NativeGrinderModelRequest, NativeNamLease, NativeNamPlan,
    NativeNamReservation, NativeNamTarget, NativeNamTransaction, NativePreparedNam,
};
use daw_dsp::proof::parameter_registry::{
    self as proof_parameters, NativeAdmission, ParameterKind, ParameterRoute,
};
use daw_engine::midi::note_store::{MidiNoteStore, TimedMidiNote, MIDI_NOTE_STORE_CAPACITY};
use daw_engine::midi::stored_pedals::LiveHolds;
use daw_engine::midi_fx::{probability_percent_to_cutoff, PROBABILITY_CUTOFF_RANGE};
use daw_engine::offline::OfflineRenderer;
use daw_engine::plugin_slot::{
    MidiChannelMessage, MidiControlEvent, MidiNoteEvent, PITCH_BEND_MAX,
};
use daw_engine::scheduler::{
    precedence_first, BuiltinEffectType, GrandBoulePreviewEvent, GraphCommand,
    GraphProgressSnapshot, GrinderModelUpdate, PluginCore, ScoringReading, ScoringTelemetry,
    StockBitcrusherBody, StockDelayBody, StockEqBody, StockFilterBody, StockGainBody,
    TIMELINE_CHAIN_SLOT_BUDGET,
};
use daw_engine::timeline::{
    AutomationEvent, AutomationTarget, AutomationWrite, BuiltinParamName, ChainEntry,
    ClapAuxReturnRoute, ClapAuxReturnRoutes, ClipFade, ClipPassScope, ClipPlacement, ClipPlayback,
    ClipWindow, DetectorPort, DetectorRoute, DetectorSourceChannel, DeviceKind, DeviceParam,
    DeviceParamTarget, InitialStripGates, RampShape, RouteTarget, TimelineBus, TimelineClip,
    TimelineRtDiagnosticsSnapshot, TimelineTrack, AUTOMATION_QUEUE_CAPACITY,
    DEVICE_PARAM_QUEUE_CAPACITY, MAX_BUS_DEVICES, MAX_TIMELINE_BUSES, MAX_TIMELINE_TRACKS,
    MAX_TRACK_CLIPS, MAX_TRACK_DEVICES, MAX_TRACK_SENDS,
};
use daw_engine::GraphBatchError;
use daw_plugin_host::traits::Vst3LiveAudioPortId;
use daw_plugin_host::vst3_wrapper::PreparedVst3Detector;
use daw_plugin_host::HostedRuntime;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::num::NonZeroU32;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Weak;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Headroom the fader allows above unity, in decibels — the mirror of
/// `FADER_HEADROOM_DB` in `src/utils/audioLevelLaw.ts`, the definition of
/// record. Ableton Live and Logic stop at +6 dB; change this only in
/// lockstep with that constant.
const FADER_HEADROOM_DB: f32 = 6.0;

/// The fader ceiling, as a linear amplitude — the same product invariant as
/// `FADER_MAX_GAIN` in `src/utils/audioLevelLaw.ts`: `10^(FADER_HEADROOM_DB /
/// 20)` ≈ 1.9953, `+6 dB` of headroom above unity, not unity itself — a
/// track fader can produce make-up gain, the same as the reference DAWs
/// above. A stored gain in that headroom band must render the same live and
/// offline, or an export drifts quieter than what the fader played back
/// (#789's class of bug, and the reason this native path exists at all).
/// `f32::powf` is not a `const fn` on stable Rust, so this is a function
/// rather than a `const`.
fn fader_max_gain() -> f32 {
    10f32.powf(FADER_HEADROOM_DB / 20.0)
}

/// The time constant the master fader approaches a new level on.
///
/// The law is the Web Audio fader's own: `setMasterGain` in
/// `src/modules/AudioEngine/repositories/createWebAudioEngine.ts` smooths with
/// `setTargetAtTime(value, now, 0.01)`, a one-pole approach that covers the
/// same fraction of the distance left every sample. Both carriers of one mix
/// answer one gesture by one law, so a strip the native engine carries arrives
/// at the new level together with the strips beside it. Ten milliseconds is
/// also slow enough to make the loudest move a fader can make — unity to
/// silence — click-free.
const MASTER_GAIN_TIME_CONSTANT_SECONDS: f64 = 0.010;

/// The per-sample coefficient of that approach: `1 - exp(-1 / (T * fs))`, the
/// fraction of the distance left one sample covers.
fn master_gain_smoothing(sample_rate: f32) -> f32 {
    (1.0 - (-1.0 / (MASTER_GAIN_TIME_CONSTANT_SECONDS * f64::from(sample_rate))).exp()) as f32
}

/// This app's pan scale is −50…+50; the engine's pan law takes −1…+1.
const PROJECT_PAN_SCALE: f32 = 50.0;

/// Graph-owned effect ids start far above the plugin range (`EngineHandle`
/// reserves plugin ids from 1000 upward) so the two allocators can never
/// collide in the scheduler's shared effect table.
const FIRST_GRAPH_EFFECT_ID: usize = 2_000_000;

/// The one refusal-free ceiling on an offline render: ten minutes at 48 kHz.
/// A null test renders windows, not albums, and an unbounded frame count is an
/// unbounded allocation. The sample pool applies the same ceiling per channel
/// on registration for the same reason: `register_timeline_sample` copies the
/// material it accepts, so an unbounded payload is an unbounded allocation
/// twice over.
pub(super) const MAX_OFFLINE_RENDER_FRAMES: usize = 48_000 * 600;

/// The text a trimmed render starts with when its requested frames fit the
/// ceiling but the master's compensation head rendered ahead of them does not.
/// The caller cannot see that head, so it answers this one by rendering
/// elsewhere (`isNativeOfflineRenderHeadPastCeiling.ts`). A seam contract —
/// never reword one side alone.
pub(super) const OFFLINE_RENDER_HEAD_PAST_CEILING: &str = "offline-render-head-past-ceiling";

/// The sample rates an offline render accepts, in Hz. A plugin is activated at
/// the export rate, so a rate no plugin supports is refused before any state is
/// read or any instance is built, rather than handed to the plugin.
pub(crate) const OFFLINE_RENDER_SAMPLE_RATES: std::ops::RangeInclusive<f64> = 8_000.0..=384_000.0;

/// Create-*-strip plus set-track-output, then the per-strip send, device, and
/// clip slots a maximal topology batch fills.
const MAX_STRIP_TOPOLOGY_COMMANDS: usize =
    2 + MAX_TRACK_SENDS + MAX_TRACK_DEVICES + MAX_TRACK_CLIPS;

/// One queue fill of `write-parameter` (fader, pan, mute, solo, and each send
/// level) plus one `write-device-parameter` fill per device slot.
const MAX_STRIP_AUTOMATION_COMMANDS: usize = (4 + MAX_TRACK_SENDS) * AUTOMATION_QUEUE_CAPACITY
    + MAX_TRACK_DEVICES * DEVICE_PARAM_QUEUE_CAPACITY;

/// The most commands one batch may carry.
///
/// The batch arrives from the renderer and sizes two rings that live as long
/// as the process: `EngineHandle::send_graph_batch` provisions the command
/// ring from the batch it is handed, and the retirement ring with it. Neither
/// shrinks again, so an unbounded array is an unbounded resident allocation
/// bought by one message. The ceiling is what a maximal project genuinely
/// needs — every strip created, routed, sent, filled with devices and clips,
/// plus a full `write-parameter` and `write-device-parameter` queue fill per
/// mixer and device target — so it can refuse a hostile batch without ever
/// meeting an honest one.
///
/// The op count that sizes the two rings is not one op per command. A
/// replacing batch tears every existing strip and device down before the
/// first command runs ([`GraphRegistry::take_topology_down`]), and a device
/// command ([`map_device`]) always expands into several ops of its own —
/// `AddDetachedEffect`, one `SetParam` per resolved parameter, an optional
/// `SetBypass`, and the caller's own insert op.
/// [`GraphCommandPayload::SetDeviceParameters`] is the one command whose own
/// expansion is data-driven rather than fixed, and `map_batch` bounds that
/// expansion across the whole batch by charging every record's key count
/// against [`MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH`] before any of that
/// record's keys are parsed. The op count is therefore a bounded multiple of
/// `MAX_BATCH_COMMANDS`, plus that ceiling — not an exact sum of the two.
pub(super) const MAX_BATCH_COMMANDS: usize = (MAX_TIMELINE_TRACKS + MAX_TIMELINE_BUSES)
    * (MAX_STRIP_TOPOLOGY_COMMANDS + MAX_STRIP_AUTOMATION_COMMANDS);

/// The most parameters one `set-device-parameters` record may carry.
///
/// Sized from the wire producer, not any claimed instrument vocabulary:
/// `mapFermenterPatchToDspPatch` (`src/modules/Fermenter/useCases/
/// fermenterParamBridge/`) emits one key per patch field plus one per
/// `macros` slot, and 128 holds one full patch with headroom; the
/// TypeScript mirror of this ceiling is what pins that fit. Whether the
/// instrument honours a key is its own affair; a well-shaped name it does
/// not recognize is simply a silent no-op there. The ceiling is charged
/// against the record's length before any key is resolved, so a hostile
/// record is refused without ever parsing a single name.
pub(super) const MAX_IMMEDIATE_DEVICE_PARAMETERS: usize = 128;

/// Includes the maximum thirty capture weights and every fixed Grinder control.
pub(super) const MAX_GRINDER_PRESET_PARAMETERS: usize = 148;

/// The most immediate device parameters one whole batch may carry, summed
/// across every immediate parameter record, including a grouped Grinder update.
///
/// This ceiling bounds the sum of every record's key count in one batch.
/// The honest maximum is one full patch written to every device slot of
/// one strip in one animation frame, since the producer batches one frame
/// of gestures at a time.
/// `map_batch` charges each record's key count against a running total
/// before that record's keys are parsed, refusing the batch whole — naming
/// the running count and this ceiling — the moment it would be crossed.
pub(super) const MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH: usize =
    MAX_TRACK_DEVICES * MAX_IMMEDIATE_DEVICE_PARAMETERS;

/// The most modulation-assignment rows one bacteria device's table may carry,
/// at construction ([`DevicePayload::mod_assignments`]) or on the immediate
/// door ([`GraphCommandPayload::SetDeviceModAssignments`]).
///
/// Mirrors `daw_dsp::bacteria::engine::MAX_MOD_ASSIGNMENTS`, restated here
/// rather than made `pub` on that crate for this alone: `daw-dsp` also builds
/// to wasm, and widening its public surface for a constant this crate can
/// otherwise just restate would cost a wasm rebuild and manifest restamp for
/// no behavioural change. The mirror could still drift from the real ceiling
/// unnoticed; `a_bacteria_mod_assignment_table_past_the_mirrored_ceiling_is_refused_by_the_engine_too`
/// proves against the real engine that it does not.
pub(super) const MAX_BACTERIA_MOD_ASSIGNMENTS: usize = 64;

/// Modulation sources the bacteria engine's per-sample table addresses.
///
/// Mirrors `daw_dsp::bacteria::engine::MOD_SOURCE_COUNT`, restated here for
/// the same reason [`MAX_BACTERIA_MOD_ASSIGNMENTS`] is: `daw-dsp` also builds
/// to wasm, and widening its public surface for a constant this crate can
/// otherwise just restate would cost a wasm rebuild and manifest restamp for
/// no behavioural change. `BacteriaEngine::add_mod_assignment` drops a row
/// naming a source at or past this ceiling with a bare `return` rather than
/// refusing it, so a door that let one through would admit a batch the engine
/// only partly honours;
/// `a_bacteria_mod_assignment_source_id_past_the_mirrored_ceiling_is_refused_by_the_engine_too`
/// proves this mirror does not drift from the real ceiling unnoticed.
pub(super) const BACTERIA_MOD_SOURCE_COUNT: usize = 16;

/// Modulation targets the bacteria engine's per-sample table addresses.
///
/// Mirrors `daw_dsp::bacteria::engine::PARAM_TARGET_COUNT`, restated here for
/// the same reason [`BACTERIA_MOD_SOURCE_COUNT`] is. That constant is itself
/// `BAND_MODULE_BASE + MAX_BANDS * BAND_MODULE_STRIDE` on the engine side —
/// 16 globals plus 6 bands of 16 per-band slots each, 112 in total — an
/// arithmetic this crate has no reason to reproduce beyond the flat count.
/// `a_bacteria_mod_assignment_target_param_past_the_mirrored_ceiling_is_refused_by_the_engine_too`
/// proves this mirror does not drift from the real ceiling unnoticed.
pub(super) const BACTERIA_MOD_TARGET_COUNT: usize = 112;

/// Refuses one modulation-assignment row whose `source_id` or `target_param`
/// names no engine source or target, so a validating door catches exactly
/// what `BacteriaEngine::add_mod_assignment`
/// (`crates/daw-dsp/src/bacteria/engine.rs`) would otherwise drop with a bare
/// `return` — the module contract (module docs above, `graph.rs:32-35`)
/// requires the batch refuse rather than let the engine play a partial table.
fn bacteria_mod_assignment_route_refusal(source_id: u8, target_param: u16) -> Option<GraphRefusal> {
    if source_id as usize >= BACTERIA_MOD_SOURCE_COUNT {
        return Some(GraphRefusal::ModSourceUnknown { source_id });
    }
    if target_param as usize >= BACTERIA_MOD_TARGET_COUNT {
        return Some(GraphRefusal::ModTargetUnknown { target_param });
    }
    None
}

/// MIDI channels a note can sound on.
///
/// Mirrors the engine's own address space, which is where the ceiling comes
/// from: it keeps one bit per note per channel for the notes a device has
/// sounded, so a note past either bound is one nothing could ever release.
const MIDI_CHANNELS: u8 = 16;

/// Notes one MIDI channel can carry, for the reason above.
const NOTES_PER_CHANNEL: u8 = 128;

/// The hardest a MIDI note can be struck.
pub(super) const MAX_MIDI_VELOCITY: u8 = 127;

/// The highest controller number a 7-bit control-change message can name.
pub(super) const MAX_MIDI_CONTROLLER: u8 = 127;

/// The highest position a 7-bit controller can report.
pub(super) const MAX_MIDI_CONTROLLER_VALUE: u8 = 127;

// ── Wire payloads (hand-maintained mirror of AudioGraphBackend.ts) ─────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphBatchPayload {
    pub schema_version: u32,
    #[serde(default)]
    pub timeline_lease: Option<String>,
    #[serde(default)]
    pub correlation: Option<Value>,
    /// Whether this batch **replaces** the graph rather than adding to it.
    ///
    /// The live registry lives as long as the process and this surface has no
    /// remove-strip vocabulary, so a second batch naming the strip ids the
    /// first one built refuses on every one of them. A producer that rebuilds
    /// a session's topology per play — the live one does, because topology
    /// drifts between plays — marks the batch instead: the mapper tears the
    /// previous topology down inside the same fence, and the batch's own
    /// commands build against an empty graph.
    #[serde(default)]
    pub replace_topology: bool,
    pub commands: Vec<GraphCommandPayload>,
}

/// A `set-transport` that does not say otherwise is a locate — the meaning the
/// field's absence carried before it existed, so every producer written against
/// the older shape keeps behaving exactly as it did.
fn locate_unless_told_otherwise() -> bool {
    true
}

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
    WriteParameter {
        target: StripParameterTargetPayload,
        write: ParameterWritePayload,
    },
    #[serde(rename_all = "camelCase")]
    WriteDeviceParameter {
        target: DeviceParameterTargetPayload,
        write: DeviceParameterWritePayload,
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
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrandBoulePreviewAddress {
    track_id: String,
    device_id: String,
    generation: String,
}

impl GrandBoulePreviewAddress {
    fn resolve(&self, registry: &GraphRegistry) -> Result<usize, GraphRefusal> {
        let device = registry
            .devices
            .get(&self.device_id)
            .filter(|device| {
                device.strip_id == self.track_id
                    && registry
                        .strips
                        .get(&self.track_id)
                        .is_some_and(|strip| strip.device_ids.contains(&self.device_id))
            })
            .ok_or(GraphRefusal::PreviewTargetOffStrip)?;
        if device.builtin() != Some(BuiltinEffectType::GrandBoule) {
            return Err(GraphRefusal::PreviewTargetNotGrandBoule);
        }
        let incarnation = registry
            .engine_incarnation()
            .ok_or(GraphRefusal::PreviewIncarnationUnavailable)?;
        if self.generation != grand_boule_preview_generation(&incarnation, device.native_effect_id)
        {
            return Err(GraphRefusal::PreviewGenerationStale);
        }
        Ok(device.native_effect_id)
    }
}

fn grand_boule_preview_addresses(
    commands: &[GraphCommandPayload],
) -> impl Iterator<Item = &GrandBoulePreviewAddress> {
    commands.iter().filter_map(|command| match command {
        GraphCommandPayload::StartGrandBoulePreview { target, .. }
        | GraphCommandPayload::ReleaseGrandBoulePreview { target, .. } => Some(target),
        _ => None,
    })
}

pub(super) const GRAND_BOULE_PREVIEW_LIVE_ONLY: &str = "Grand Boule preview is live-only";

fn grand_boule_preview_generation(incarnation: &str, effect_id: usize) -> String {
    let mut hash = Sha256::new();
    hash.update(incarnation.as_bytes());
    hash.update(effect_id.to_le_bytes());
    hash.finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StripStatePayload {
    pub gain: f64,
    pub pan: f64,
    pub muted: bool,
    pub solo_gated: bool,
    pub vca_multiplier: f64,
}

/// Project truth's `Device`, mirrored. `deviceState` is opaque to this
/// backend and ignored. A device naming an `externalInstanceId` the engine
/// already owns is spliced onto the strip by that instance's own effect id
/// ([`map_device`]); one naming a plugin the engine does not hold has no
/// native body and follows the degradation law in [`native_body`].
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevicePayload {
    #[serde(default)]
    pub grinder_model: Option<GrinderModelPayload>,
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(rename = "type")]
    pub device_type: String,
    #[serde(default)]
    pub bypassed: bool,
    #[serde(default)]
    pub parameter_values: HashMap<String, f64>,
    #[serde(default)]
    pub external_plugin_id: Option<String>,
    #[serde(default)]
    pub external_instance_id: Option<String>,
    /// The Levain sample bank this device sounds, as `commands::levain` keys
    /// it. Absent for every other device type, and absent on a Levain whose
    /// producer registered no bank — which refuses the device rather than
    /// splicing a bankless, and therefore mute, sampler onto the strip.
    #[serde(default)]
    pub sample_bank_key: Option<String>,
    /// This device's whole modulation-assignment table, present only for a
    /// bacteria device (#4685 slice 2). Absent means the project has
    /// committed no `deviceState` chunk yet for this device — the same
    /// absence [`Self::sample_bank_key`] carries for the same reason — and
    /// is read as an empty table, not as "leave whatever the engine already
    /// holds": construction always builds a fresh instance, so there is
    /// nothing to leave. `map_device` refuses the whole batch when this is
    /// present on any device that is not a plain built-in bacteria device —
    /// one naming no `external_instance_id` or `external_plugin_id`, whose
    /// type resolves to `BuiltinEffectType::Bacteria` — checked ahead of
    /// every arm that could otherwise admit the device with the field
    /// silently dropped.
    #[serde(default)]
    pub mod_assignments: Option<Vec<ModAssignmentPayload>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GrinderModelPayload {
    request_id: String,
    model_json: String,
}

/// One row of a bacteria device's modulation-assignment table, mirrored from
/// `NumericBacteriaModAssignment`
/// (`src/modules/Bacteria/models/BacteriaModulationIds.ts`) — the shape the
/// wire already carries once the UI table has been mapped onto the engine's
/// own source/target grammar and amount scale.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModAssignmentPayload {
    pub source_id: u8,
    pub target_param: u16,
    pub amount: f32,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DetectorChannelPayload {
    Left,
    Right,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClapAuxSourcePayload {
    device_id: String,
    instance_id: String,
    port_id: u32,
    layout_witness: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClapDetectorTargetPayload {
    device_id: String,
    instance_id: String,
    engine_plugin_id: usize,
    engine_incarnation: String,
    port_id: u32,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Vst3DetectorTargetPayload {
    device_id: String,
    instance_id: String,
    engine_plugin_id: usize,
    engine_incarnation: String,
    port_identity: Vst3LiveAudioPortId,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DetectorEndpointPort {
    Clap(u32),
    Vst3(Vst3LiveAudioPortId),
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct DetectorTarget {
    device_id: String,
    instance_id: String,
    engine_plugin_id: usize,
    engine_incarnation: String,
    port: DetectorEndpointPort,
}

impl From<&ClapDetectorTargetPayload> for DetectorTarget {
    fn from(target: &ClapDetectorTargetPayload) -> Self {
        Self {
            device_id: target.device_id.clone(),
            instance_id: target.instance_id.clone(),
            engine_plugin_id: target.engine_plugin_id,
            engine_incarnation: target.engine_incarnation.clone(),
            port: DetectorEndpointPort::Clap(target.port_id),
        }
    }
}

impl From<&Vst3DetectorTargetPayload> for DetectorTarget {
    fn from(target: &Vst3DetectorTargetPayload) -> Self {
        Self {
            device_id: target.device_id.clone(),
            instance_id: target.instance_id.clone(),
            engine_plugin_id: target.engine_plugin_id,
            engine_incarnation: target.engine_incarnation.clone(),
            port: DetectorEndpointPort::Vst3(target.port_identity),
        }
    }
}

/// The fields of [`GraphCommandPayload::ReleaseLiveHolds`], a type of its own so
/// that a field it does not name fails to decode.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReleaseLiveHoldsPayload {
    // Wide enough that a channel outside 0..=15 decodes and is refused by name.
    channel: Option<i16>,
    holds: Option<Vec<LiveHoldPayload>>,
}

/// One live hold a release can let go.
#[derive(Debug, Deserialize, Clone, Copy)]
#[serde(rename_all = "kebab-case")]
pub enum LiveHoldPayload {
    Sustain,
    Sostenuto,
    Soft,
    Wheel,
}

/// The channel mask and holds a release names, refused by name where it names
/// nothing or a channel the wire has no room for.
fn map_release_live_holds(
    payload: &ReleaseLiveHoldsPayload,
) -> Result<(u16, LiveHolds), GraphRefusal> {
    let channels = match payload.channel {
        None => u16::MAX,
        Some(channel) => {
            check_channel_address(channel, "release-live-holds")?;
            1u16 << channel
        }
    };
    let holds = match &payload.holds {
        None => LiveHolds::ALL,
        Some(named) if named.is_empty() => return Err(GraphRefusal::NoLiveHoldNamed),
        Some(named) => named
            .iter()
            .fold(LiveHolds::default(), |holds, hold| match hold {
                LiveHoldPayload::Sustain => LiveHolds {
                    sustain: true,
                    ..holds
                },
                LiveHoldPayload::Sostenuto => LiveHolds {
                    sostenuto: true,
                    ..holds
                },
                LiveHoldPayload::Soft => LiveHolds {
                    soft: true,
                    ..holds
                },
                LiveHoldPayload::Wheel => LiveHolds {
                    wheel: true,
                    ..holds
                },
            }),
    };
    Ok((channels, holds))
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum RouteTargetPayload {
    Master,
    #[serde(rename_all = "camelCase")]
    Bus {
        bus_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Track {
        track_id: String,
    },
}

#[derive(Debug, Deserialize, Clone, Copy)]
#[serde(rename_all = "kebab-case")]
pub enum SendTapPayload {
    PreFader,
    PostFader,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum StripParameterTargetPayload {
    #[serde(rename_all = "camelCase")]
    TrackFader { track_id: String },
    #[serde(rename_all = "camelCase")]
    TrackPan { track_id: String },
    #[serde(rename_all = "camelCase")]
    TrackMuteGate { track_id: String },
    #[serde(rename_all = "camelCase")]
    TrackSoloGate { track_id: String },
    #[serde(rename_all = "camelCase")]
    TrackSendLevel { track_id: String, bus_id: String },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum DeviceParameterTargetPayload {
    #[serde(rename_all = "camelCase")]
    DeviceParameter {
        track_id: String,
        device_id: String,
        parameter_id: String,
    },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "shape", rename_all = "kebab-case")]
pub enum ParameterWritePayload {
    #[serde(rename_all = "camelCase")]
    RampTo {
        value: f64,
        start_time: f64,
        land_time: f64,
    },
    #[serde(rename_all = "camelCase")]
    Smoothed {
        value: f64,
        time: f64,
        time_constant_seconds: f64,
    },
    #[serde(rename_all = "camelCase")]
    Step { value: f64, time: f64 },
    #[serde(rename_all = "camelCase")]
    Hold { time: f64 },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "shape", rename_all = "kebab-case")]
pub enum DeviceParameterWritePayload {
    #[serde(rename_all = "camelCase")]
    Step { value: f64, time: f64 },
    #[serde(rename_all = "camelCase")]
    Hold { time: f64 },
}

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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipPlaybackPayload {
    pub track_id: String,
    pub source: ClipSourcePayload,
    pub start_time: f64,
    pub source_offset_seconds: f64,
    pub duration_seconds: f64,
    pub playback_rate: f64,
    pub gain: f64,
    pub fade: ClipFadePayload,
    /// The loop passes this playback sounds on. Absent means every pass,
    /// which is what an offline render and every playback that does not meet
    /// a loop seam ask for.
    #[serde(default, deserialize_with = "deserialize_pass_scope")]
    pub pass_scope: ClipPassScopePayload,
    /// The stretch of this playback that sounds, and where: a part a loop
    /// seam or an export's region end cuts from it. Absent means the whole
    /// playback.
    #[serde(default)]
    pub window: Option<ClipWindowPayload>,
    /// The contract's gain envelope. The native wire has no envelope
    /// vocabulary; it is read only so a windowed playback carrying one is
    /// refused rather than played flat.
    #[serde(default)]
    pub envelope: Option<serde::de::IgnoredAny>,
}

/// Mirror of the contract's `AudioGraphClipWindow`: frames counted at
/// `sample_rate`, checked whole before they place anything.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipWindowPayload {
    pub from_frame: f64,
    pub to_frame: f64,
    pub at_frame: f64,
    pub sample_rate: f64,
    /// Frames at the window's end that also ramp to zero; absent means none.
    #[serde(default)]
    pub closing_fade_frames: Option<f64>,
}

/// Mirror of the contract's `AudioGraphClipPassScope`; any other value fails
/// the batch's decode rather than playing on a pass nobody asked for.
#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ClipPassScopePayload {
    #[default]
    EveryPass,
    EntryPass,
    AfterWrap,
}

fn deserialize_pass_scope<'de, D>(deserializer: D) -> Result<ClipPassScopePayload, D::Error>
where
    D: serde::Deserializer<'de>,
{
    ClipPassScopePayload::deserialize(deserializer)
        .map_err(|err| serde::de::Error::custom(format!("passScope: {err}")))
}

impl From<ClipPassScopePayload> for ClipPassScope {
    fn from(scope: ClipPassScopePayload) -> Self {
        match scope {
            ClipPassScopePayload::EveryPass => Self::EveryPass,
            ClipPassScopePayload::EntryPass => Self::EntryPass,
            ClipPassScopePayload::AfterWrap => Self::AfterWrap,
        }
    }
}

/// The contract's `buffer` field is the *web* realisation of the source and
/// cannot cross this wire; only the identity does.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipSourcePayload {
    pub source_id: String,
    #[serde(default)]
    pub material_version: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipFadePayload {
    #[serde(default)]
    pub fade_in: Option<FadeInPayload>,
    #[serde(default)]
    pub fade_out: Option<FadeOutPayload>,
    pub micro_fade_seconds: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FadeInPayload {
    #[serde(default)]
    pub reaches_full_at: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FadeOutPayload {
    #[serde(default)]
    pub begins_at: Option<f64>,
}

// ── Result payload (mirror of AudioGraphApplyResult) ───────────────────────

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StripReportPayload {
    pub kind: &'static str,
    pub id: String,
    pub device_ids: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub grand_boule_preview_targets: Vec<GrandBoulePreviewTargetPayload>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrandBoulePreviewTargetPayload {
    device_id: String,
    generation: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphApplyResultPayload {
    pub acceptance: &'static str,
    pub application: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compensation: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub correlation: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_revision: Option<u64>,
    /// The fence number the engine's `batches_applied` reaches once this batch
    /// has drained — present only when a batch actually reached the live
    /// engine's ring. A caller holds it against
    /// `EngineTransportPosition::batchesApplied` to tell a transport reading
    /// taken after this batch from one taken before it, which no position or
    /// wrap count can say: `apply` resolves when the batch is fenced, not when
    /// it is drained.
    ///
    /// Absent for a mapping (no runtime, so no fence), for a refusal (nothing
    /// was pushed) and for a partial push (the fence stalls the drain, so the
    /// count never reaches it) — a number in any of those cases would promise
    /// a drain that is not coming.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub admitted_batch: Option<u64>,
    /// Lossless identity of the live engine whose ring admitted this fence.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine_incarnation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grinder_models: Option<Vec<GrinderModelReceipt>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reports: Option<Vec<StripReportPayload>>,
    /// Instances that were loaded before any engine was running and that this
    /// batch took over — see
    /// [`crate::commands::plugins::attach_dormant_plugins`].
    ///
    /// Present on an applied batch and empty when it attached nothing. Absent
    /// everywhere else, and that absence is a rule about when the attach runs,
    /// not just about what is serialized: the attach happens only once the
    /// batch is fenced and `applied` is the answer, so no other outcome ever has
    /// an instance to report. A rejected batch leaves every dormant instance
    /// dormant, which is what lets the next batch report it.
    ///
    /// The caller needs it because nothing else tells it a plugin it loaded into
    /// silence is now processing audio — its own load reported no engine plugin
    /// id at all, and there is no later event.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attached_plugins: Option<Vec<AttachedPluginPayload>>,
    /// The Crumbs instances the engine holds that this batch named: the ones
    /// this call's own attach pass took over
    /// ([`crate::commands::crumbs::attach_dormant_crumbs`]) and the ones its
    /// mapping found already attached, deduplicated.
    ///
    /// Unlike `attachedPlugins`, this is a fact about the *call*, not about the
    /// batch, and the presence rule follows the attach pass rather than the
    /// outcome: present on every payload a call produces after that pass has
    /// run — applied, `rejected` or `needs-reconcile` — and empty when the pass
    /// took nothing and the mapping named nothing. Absent when the call
    /// answered before the pass could run (the admission refusals) and on a
    /// mapping, which has no engine to attach to.
    ///
    /// Two reasons it reads that way. The attach precedes `map_batch` for the
    /// same-batch binding, so an instance is already engine-owned and out of
    /// the dormant set by the time a mapping or push refusal is decided: a
    /// `rejected` payload silent about it would strand the caller forever —
    /// `create_crumbs` already answered `attached: false`, no later batch
    /// attaches an instance that is no longer dormant, and there is no event.
    /// And a caller that empties its mirror without releasing the engine — the
    /// graph repair does exactly that
    /// (`src/modules/Transport/useCases/repairRuntimeGraphFromProject.ts`) —
    /// has no attach left to hear about: every slot is already `Attached`, so
    /// only what the rebuild *found* can refill the mirror.
    ///
    /// Reported separately from `attachedPlugins` because the two name
    /// different populations — a hosted plugin's instance id and a Crumbs
    /// device's own id — and a caller acts on them differently.
    ///
    /// The caller needs it because nothing else says which instances the
    /// engine is holding: `create_crumbs` answered `attached: false` for one
    /// loaded before the engine ran, a repair empties the mirror without
    /// releasing the engine, and no event follows either. A caller mirrors it
    /// on every variant that carries it, refusal included.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attached_crumbs: Option<Vec<AttachedCrumbsPayload>>,
}

/// One instance an engine start took over, as the caller reads it.
///
/// The instance id is the whole payload. The engine's own plugin id is
/// deliberately not here: it names a slot in the scheduler, and no caller
/// outside this crate addresses one. A hosted plugin runs inline on the engine
/// clock, so it adds no round trip of its own to the device's latency and the
/// caller has nothing to compensate beyond the plugin's own declaration.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachedPluginPayload {
    pub instance_id: String,
}

/// The Crumbs instances the engine holds, and the ones a mapping named.
///
/// Device id → engine plugin id, which is the whole lookup a splice needs: the
/// instance id *is* the device id. It records every hit because the result
/// payload owes the caller more than the instances this call's own attach pass
/// took — a repair rebuilds the strips over instances that were attached long
/// before the call began, and its `retractEveryCrumbsEngineAttachment` empties
/// the caller's mirror on the way (`repairRuntimeGraphFromProject.ts`). Nothing
/// re-attaches those: the repair does not release the engine, so the slots stay
/// `Attached` and no attach pass will ever mention them again. Reporting what
/// the batch *found* is what refills the mirror.
///
/// A hit is recorded even when the strip then omits the device: a non-carried
/// strip still names the instance, and the caller's mirror is about what the
/// engine holds, not about what this topology splices.
#[derive(Default)]
struct AttachedCrumbs {
    instances: HashMap<String, usize>,
    found: BTreeSet<String>,
}

impl AttachedCrumbs {
    fn new(instances: HashMap<String, usize>) -> Self {
        Self {
            instances,
            found: BTreeSet::new(),
        }
    }

    /// The engine plugin id this device's instance holds, recorded as named.
    fn find(&mut self, device_id: &str) -> Option<usize> {
        let plugin_id = *self.instances.get(device_id)?;
        self.found.insert(device_id.to_string());
        Some(plugin_id)
    }

    /// Every instance this call can honestly say the engine holds and this
    /// batch named: what the mapping found already attached, unioned with what
    /// the caller's own attach pass took, deduplicated and in a stable order.
    fn named_with(&self, attached_by_this_call: &[String]) -> Vec<String> {
        let mut named = self.found.clone();
        named.extend(attached_by_this_call.iter().cloned());
        named.into_iter().collect()
    }
}

/// One Crumbs instance the engine holds that a batch named, as the caller
/// reads it.
///
/// The instance id is the whole payload, and it is the device id too: the
/// panel creates a Crumbs runtime under the id of the device it belongs to, so
/// the caller needs nothing else to know which device the engine is holding —
/// whether this batch attached it or found it attached.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachedCrumbsPayload {
    pub instance_id: String,
}

impl GraphApplyResultPayload {
    fn rejected(reason: String) -> Self {
        Self {
            acceptance: "rejected",
            application: "not-applied",
            reason: Some(reason),
            compensation: None,
            correlation: None,
            runtime_revision: None,
            admitted_batch: None,
            engine_incarnation: None,
            engine_id: None,
            grinder_models: None,
            reports: None,
            attached_plugins: None,
            attached_crumbs: None,
        }
    }

    /// Record the crumbs instances this call found the engine holding, on
    /// whatever answer the call went on to give
    /// ([`AttachedCrumbs::named_with`]).
    ///
    /// Every exit past the attach pass calls it, which is what makes the empty
    /// vector meaningful: `[]` says the call looked and named nothing, and an
    /// absent field says it never reached the pass. One writer, so the two
    /// cannot drift apart.
    fn reporting_attached_crumbs(mut self, instance_ids: Vec<String>) -> Self {
        self.attached_crumbs = Some(
            instance_ids
                .into_iter()
                .map(|instance_id| AttachedCrumbsPayload { instance_id })
                .collect(),
        );
        self
    }

    fn reporting_engine_incarnation(mut self, incarnation: Option<String>) -> Self {
        self.engine_incarnation = incarnation;
        self
    }

    fn applied(
        correlation: Option<Value>,
        runtime_revision: u64,
        admitted_batch: u64,
        reports: Vec<StripReportPayload>,
        attached_plugins: Vec<AttachedPluginPayload>,
    ) -> Self {
        Self {
            acceptance: "accepted",
            application: "applied",
            reason: None,
            compensation: None,
            correlation,
            runtime_revision: Some(runtime_revision),
            admitted_batch: Some(admitted_batch),
            engine_incarnation: None,
            engine_id: None,
            grinder_models: None,
            reports: Some(reports),
            attached_plugins: Some(attached_plugins),
            attached_crumbs: None,
        }
    }

    /// The result of a mapping that applied to no live engine
    /// ([`map_graph_batch`]): accepted and applied — to the carried
    /// registry — with the touched-strip reports, but with no
    /// `runtimeRevision`, because there is no runtime; the TS offline
    /// backend owns its own revision counter and must not adopt one from a
    /// mapping.
    fn mapped(correlation: Option<Value>, reports: Vec<StripReportPayload>) -> Self {
        Self {
            acceptance: "accepted",
            application: "applied",
            reason: None,
            compensation: None,
            correlation,
            runtime_revision: None,
            admitted_batch: None,
            engine_incarnation: None,
            engine_id: None,
            grinder_models: None,
            reports: Some(reports),
            attached_plugins: None,
            attached_crumbs: None,
        }
    }

    fn needs_reconcile(
        reason: String,
        correlation: Option<Value>,
        runtime_revision: u64,
        reports: Vec<StripReportPayload>,
    ) -> Self {
        Self {
            acceptance: "accepted",
            application: "needs-reconcile",
            reason: Some(reason),
            compensation: Some("not-attempted"),
            correlation,
            runtime_revision: Some(runtime_revision),
            admitted_batch: None,
            engine_incarnation: None,
            engine_id: None,
            grinder_models: None,
            reports: Some(reports),
            attached_plugins: None,
            attached_crumbs: None,
        }
    }
}

// ── The id registry ─────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum StripKind {
    Track,
    Bus,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum StripOutput {
    Master,
    /// The *native* id of the destination, with the kind it had when routed.
    Track(usize),
    Bus(usize),
}

#[derive(Clone, Debug)]
struct RealizedClip {
    id: usize,
    material: Option<Arc<()>>,
    placement: ClipPlacement,
    window: ClipWindow,
    fade: ClipFade,
    scope: ClipPassScope,
    rate: u32,
    gain: u32,
}

impl RealizedClip {
    fn identical(&self, other: &Self) -> bool {
        self.material
            .as_ref()
            .zip(other.material.as_ref())
            .is_some_and(|(a, b)| Arc::ptr_eq(a, b))
            && self.placement == other.placement
            && self.window == other.window
            && self.fade == other.fade
            && self.scope == other.scope
            && self.rate == other.rate
            && self.gain == other.gain
    }
}

#[derive(Clone, Debug)]
struct StripEntry {
    native_id: usize,
    kind: StripKind,
    vca_multiplier: f32,
    contributes_audio: bool,
    /// The realized insert chain, in chain order — what the strip report
    /// observes. A degraded device never enters it.
    device_ids: Vec<String>,
    /// The engine clip ids scheduled on this strip, so a later batch can take
    /// them off again; the strip's clip capacity is counted against them.
    clips: Arc<Vec<RealizedClip>>,
    send_bus_ids: Vec<String>,
    output: StripOutput,
}

impl StripEntry {
    const fn route_target(&self) -> StripOutput {
        match self.kind {
            StripKind::Track => StripOutput::Track(self.native_id),
            StripKind::Bus => StripOutput::Bus(self.native_id),
        }
    }
}

#[derive(Clone, Debug)]
struct AdmittedDetectorRoute {
    source_strip_id: String,
    target: DetectorTarget,
}

/// Where a chain device's effect came from.
///
/// Written at registration from what [`map_device`] actually built, and it is
/// the only such fact the entry keeps: ownership, note-store presence,
/// parameter vocabulary and bypass authority all follow from it, so none can
/// drift out of step with the others or with the body the engine holds.
///
/// The two borrowed origins are deliberately separate even though almost every
/// law reads them alike through [`Self::builtin`]. They part on exactly one
/// question — who writes the device's bypass — and a single "not a built-in"
/// flag could not answer it.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum DeviceOrigin {
    /// An effect this registry allocated and the engine built, for a type it
    /// has a body for.
    Builtin(BuiltinEffectType),
    /// A plugin instance the plugin host loaded, which the chain borrows under
    /// the instance's own engine plugin id.
    Hosted,
    /// A Crumbs sampler runtime `commands::crumbs` created, which the chain
    /// borrows the same way.
    Crumbs,
}

impl DeviceOrigin {
    /// The built-in body this device is, or `None` for an instance the chain
    /// borrows.
    ///
    /// Every law that read `builtin: None` before the sampler had an origin of
    /// its own still reads exactly this, so adding the origin moved no device
    /// between populations.
    fn builtin(self) -> Option<BuiltinEffectType> {
        match self {
            Self::Builtin(builtin) => Some(builtin),
            Self::Hosted | Self::Crumbs => None,
        }
    }
}

#[derive(Clone, Debug)]
struct DeviceEntry {
    native_effect_id: usize,
    strip_id: String,
    origin: DeviceOrigin,
    /// The reading handle of the scoring body this device is, and `None` for
    /// every other device.
    ///
    /// A tuner's detection is a value the audio thread computes and the panel
    /// displays, so it travels as atomics the body writes and the control
    /// thread reads, rather than as a message the callback would have to send.
    /// The handle is cloned off the core at registration, because the command
    /// that registers the body moves it onto the ring and that is the last
    /// moment this thread holds it.
    scoring_telemetry: Option<Arc<ScoringTelemetry>>,
}

impl DeviceEntry {
    fn builtin(&self) -> Option<BuiltinEffectType> {
        self.origin.builtin()
    }

    /// Whether the effect id is an instance the engine already owns — a hosted
    /// plugin or a Crumbs sampler — rather than one this registry allocated.
    ///
    /// It decides how the device leaves a chain: an effect this registry built
    /// is retired with its removal, while a borrowed one is only released,
    /// because its lifetime belongs to the load or create that registered it
    /// and `unload_plugin` or `destroy_crumbs` is what frees it. Retiring one
    /// here would take a live instance's effect out from under the panel still
    /// driving it.
    fn engine_owned(&self) -> bool {
        self.builtin().is_none()
    }

    /// Whether this device holds a note store, and so can be scheduled at.
    ///
    /// Store presence is decided at registration, by the command that built
    /// the device, so this reads what was registered rather than guessing from
    /// what the device might do with what lands in it. Every engine-owned
    /// device is registered by an `AddHostedPlugin`, which attaches a store
    /// unconditionally — whether that registration came from
    /// `EngineHandle::add_hosted_plugin` for a hosted plugin or from
    /// `commands::crumbs::register_crumbs_slot` for a sampler; a built-in is
    /// registered with one exactly when its type sounds notes.
    fn note_sink(&self) -> bool {
        match self.builtin() {
            None => true,
            Some(builtin) => builtin.sounds_notes(),
        }
    }
}

/// Resolves the app's string ids onto engine node ids and holds the strip
/// facts batch validation reads. One registry per live engine (on
/// [`AppState`]); an offline render builds a fresh one per call, because its
/// batch must be self-contained.
///
/// The registry also carries the cross-batch queue ledger (see
/// [`QueueBudgets`]): what earlier accepted batches left queued on the
/// engine's fixed per-parameter queues, so a later batch cannot overflow a
/// queue an earlier one filled. Stamps leave the ledger by exactly three
/// laws, each a mirror of an engine law, never a guess: a replace/hold's
/// stale-cancellation and a backward locate mirror the queues' own
/// cancellation ([`QueueBudgets`]); and [`Self::release_landed`] subtracts
/// what the engine's progress echo **proves** has left its queue
/// ([`proven_popped`]). The echo lags
/// the engine, so the ledger may over-refuse for a batch or two; it never
/// under-refuses, because nothing is released ahead of proof. An offline
/// render's fresh registry keeps the ledger exact for its one
/// self-contained batch.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrinderModelReceipt {
    pub track_id: String,
    pub device_id: String,
    pub engine_id: String,
    pub target_generation: String,
    pub request_id: String,
    pub content_hash: String,
}

#[derive(Clone, Debug)]
struct NativeGrinderEntry {
    effect: usize,
    authority: Arc<AtomicU64>,
    request: u64,
    lease: Option<Weak<NativeNamLease>>,
    applied: Option<Arc<AtomicBool>>,
    receipt: GrinderModelReceipt,
}

struct NativeGrinderInput<'a> {
    strip: &'a str,
    device: &'a str,
    request: &'a str,
    text: Option<&'a str>,
    initial: bool,
}
fn command_has_native_model(command: &GraphCommandPayload) -> bool {
    match command {
        GraphCommandPayload::SetGrinderModel { .. } => true,
        GraphCommandPayload::CreateTrackStrip { devices, .. }
        | GraphCommandPayload::CreateBusStrip { devices, .. } => {
            devices.iter().any(|d| d.grinder_model.is_some())
        }
        GraphCommandPayload::InsertDevice { device, .. } => device.grinder_model.is_some(),
        _ => false,
    }
}
fn push_native_grinder_input<'a>(
    inputs: &mut Vec<NativeGrinderInput<'a>>,
    input: NativeGrinderInput<'a>,
) -> Result<(), GraphRefusal> {
    if input.request.is_empty()
        || input.request.len() > 128
        || input.device.is_empty()
        || input.device.len() > 128
        || input.strip.is_empty()
        || input.strip.len() > 128
        || input.text.is_some_and(|text| text.len() > 1_048_576)
    {
        return Err(GraphRefusal::NamPayloadLimit);
    }
    if inputs.len() >= 16 || inputs.iter().any(|old| old.device == input.device) {
        return Err(GraphRefusal::NamTooManyRequests);
    }
    inputs.push(input);
    Ok(())
}
fn push_initial_grinder_input<'a>(
    inputs: &mut Vec<NativeGrinderInput<'a>>,
    strip: &'a str,
    device: &'a DevicePayload,
) -> Result<(), GraphRefusal> {
    let Some(model) = &device.grinder_model else {
        return Ok(());
    };
    if device.device_type != "grinder"
        || device.external_instance_id.is_some()
        || device.external_plugin_id.is_some()
    {
        return Err(GraphRefusal::NamRequiresPlainGrinder);
    }
    push_native_grinder_input(
        inputs,
        NativeGrinderInput {
            strip,
            device: &device.id,
            request: &model.request_id,
            text: Some(&model.model_json),
            initial: true,
        },
    )
}
fn native_grinder_inputs(
    batch: &GraphBatchPayload,
) -> Result<Vec<NativeGrinderInput<'_>>, GraphRefusal> {
    if batch.commands.len() > MAX_BATCH_COMMANDS {
        return Err(GraphRefusal::BatchTooLarge {
            commands: batch.commands.len(),
        });
    }
    let mut inputs = Vec::with_capacity(16);
    for command in &batch.commands {
        match command {
            GraphCommandPayload::CreateTrackStrip {
                track_id: strip,
                devices,
                ..
            }
            | GraphCommandPayload::CreateBusStrip {
                bus_id: strip,
                devices,
                ..
            } => {
                for device in devices {
                    push_initial_grinder_input(&mut inputs, strip, device)?;
                }
            }
            GraphCommandPayload::InsertDevice {
                track_id, device, ..
            } => push_initial_grinder_input(&mut inputs, track_id, device)?,
            GraphCommandPayload::SetGrinderModel {
                track_id,
                device_id,
                request_id,
                model_json,
                ..
            } => push_native_grinder_input(
                &mut inputs,
                NativeGrinderInput {
                    strip: track_id,
                    device: device_id,
                    request: request_id,
                    text: model_json.as_deref(),
                    initial: false,
                },
            )?,
            _ => (),
        }
    }
    let bytes = inputs
        .iter()
        .try_fold(0usize, |sum, input| {
            sum.checked_add(input.text.map_or(0, str::len))
        })
        .ok_or(GraphRefusal::NamByteSumOverflow)?;
    if bytes > 8 * 1_048_576 {
        return Err(GraphRefusal::NamTransactionByteLimit);
    }
    Ok(inputs)
}

/// All network constructors and prewarm run here, after releasing every
/// registry/engine/sample/bank guard. The caller revalidates before any send.
fn prepare_native_grinders(
    inputs: &[NativeGrinderInput<'_>],
    plans: &[Option<NativeNamPlan>],
    transaction: &NativeNamTransaction,
    mapped: &mut MappedBatch,
    working: &mut GraphRegistry,
    engine_id: u64,
    sample_rate: f32,
) -> Result<Vec<GrinderModelReceipt>, GraphRefusal> {
    let mut reservations = Vec::with_capacity(inputs.len());
    let mut metadata = Vec::with_capacity(inputs.len());
    for (input, plan) in inputs.iter().zip(plans) {
        let device = working
            .devices
            .get(input.device)
            .ok_or(GraphRefusal::NamTargetMissing)?;
        if device.strip_id != input.strip || device.builtin() != Some(BuiltinEffectType::Grinder) {
            return Err(GraphRefusal::NamTargetGenerationMismatch);
        }
        let (authority, request, applied) = if input.initial {
            let request = next_native_nam_request()?;
            (Arc::new(AtomicU64::new(request)), request, None)
        } else {
            let command = mapped
                .ops
                .iter()
                .find_map(|op| match op {
                    GraphCommand::SetGrinderModel { effect_id, update }
                        if *effect_id == device.native_effect_id =>
                    {
                        Some(&update.admission)
                    }
                    _ => None,
                })
                .ok_or(GraphRefusal::NamRequestCommandAbsent)?;
            (
                Arc::clone(&command.authority),
                command.request,
                Some(Arc::clone(&command.applied)),
            )
        };
        if let Some(plan) = plan {
            if plan.sample_rate() != sample_rate as u64 {
                return Err(GraphRefusal::NamSampleRateMismatch);
            }
            reservations.push(NativeNamReservation {
                plan: plan.clone(),
                target: NativeNamTarget {
                    engine: engine_id,
                    effect: device.native_effect_id,
                },
                authority: Arc::clone(&authority),
                request,
            });
        }
        metadata.push((device.native_effect_id, authority, request, applied));
    }
    // Reserve the whole atomic transaction before the first parser/constructor.
    let mut leases = transaction.reserve(&reservations)?.into_iter();
    let mut receipts = Vec::with_capacity(inputs.len());
    for ((input, plan), (effect, authority, request, applied)) in
        inputs.iter().zip(plans).zip(metadata)
    {
        let mut hash = [0u8; 32];
        let mut witness = None;
        let prepared = match (input.text, plan) {
            (Some(text), Some(plan)) => {
                hash.copy_from_slice(&Sha256::digest(text.as_bytes()));
                let lease = leases.next().ok_or(GraphRefusal::NamReservationAbsent)?;
                witness = Some(Arc::downgrade(&lease));
                Some(NativePreparedNam::build(text, plan, lease, hash)?)
            }
            (None, None) => None,
            _ => return Err(GraphRefusal::NamPlanAbsent),
        };
        if input.initial {
            let body = mapped
                .ops
                .iter_mut()
                .find_map(|op| match op {
                    GraphCommand::AddDetachedEffect(id, PluginCore::Grinder(body), _)
                        if *id == effect =>
                    {
                        Some(body)
                    }
                    _ => None,
                })
                .ok_or(GraphRefusal::NamInitialBodyAbsent)?;
            drop(body.swap_native_model(prepared));
        } else {
            let command = mapped
                .ops
                .iter_mut()
                .find_map(|op| match op {
                    GraphCommand::SetGrinderModel { effect_id, update } if *effect_id == effect => {
                        Some(&mut update.admission)
                    }
                    _ => None,
                })
                .ok_or(GraphRefusal::NamReplacementCommandAbsent)?;
            command.model = prepared;
        }
        let receipt = GrinderModelReceipt {
            track_id: input.strip.into(),
            device_id: input.device.into(),
            engine_id: engine_id.to_string(),
            target_generation: effect.to_string(),
            request_id: input.request.into(),
            content_hash: hash.iter().map(|byte| format!("{byte:02x}")).collect(),
        };
        working.grinder_models.insert(
            input.device.into(),
            NativeGrinderEntry {
                effect,
                authority,
                request,
                lease: witness,
                applied,
                receipt: receipt.clone(),
            },
        );
        receipts.push(receipt);
    }
    if working.grinder_models.len() > 64 {
        return Err(GraphRefusal::NamReceiptMetadataLimit);
    }
    Ok(receipts)
}

#[derive(Clone, Debug)]
pub struct GraphRegistry {
    pub(crate) timeline_owner: Option<String>,
    strips: HashMap<String, StripEntry>,
    input_monitor_tracks: HashSet<usize>,
    devices: HashMap<String, DeviceEntry>,
    detector_route: Option<AdmittedDetectorRoute>,
    clap_aux_returns: ClapAuxReturnRoutes,
    track_count: usize,
    bus_count: usize,
    next_node_id: usize,
    next_effect_id: usize,
    pub(crate) runtime_revision: u64,
    pub(crate) engine_epoch: u64,
    engine_lifetime: uuid::Uuid,
    /// Fenced batches this registry has committed onto the live engine's
    /// ring — the control-side twin of the drain's `batches_applied` count.
    /// Every send is one fence ([`daw_engine::EngineHandle::send_graph_batch`])
    /// and this module is that fence's only producer, so batch `n` here is
    /// batch `n` in the engine's echo. That identity is an assumption, not a
    /// guarantee: this counter and the ledger stamps numbered from it are only
    /// comparable to `batches_applied` while both count the same stream, so an
    /// engine-restart path must reset the registry's ledger and this counter
    /// together with the engine's — a counter left ahead of a restarted echo
    /// only over-refuses, but the invariant belongs where the counter lives.
    /// [`GraphRegistry::reset_for_engine_restart`] is where a restart
    /// discharges it.
    batches_sent: u64,
    automation_pending: HashMap<AutomationTarget, Vec<PendingStamp>>,
    device_param_pending: HashMap<usize, Vec<DeviceParamStamp>>,
    grinder_models: HashMap<String, NativeGrinderEntry>,
}

impl Default for GraphRegistry {
    fn default() -> Self {
        Self {
            timeline_owner: None,
            strips: HashMap::new(),
            input_monitor_tracks: HashSet::new(),
            devices: HashMap::new(),
            detector_route: None,
            clap_aux_returns: [None; 2],
            track_count: 0,
            bus_count: 0,
            next_node_id: 1,
            next_effect_id: FIRST_GRAPH_EFFECT_ID,
            runtime_revision: 0,
            engine_epoch: 0,
            engine_lifetime: uuid::Uuid::new_v4(),
            batches_sent: 0,
            automation_pending: HashMap::new(),
            device_param_pending: HashMap::new(),
            grinder_models: HashMap::new(),
        }
    }
}

/// [`GraphRegistry::release_engine_plugin`]'s answer: the ops the release
/// produced, and which strips they touched.
pub(crate) struct EngineReleaseResult {
    pub(crate) ops: Vec<GraphCommand>,
    pub(crate) touched_strip_ids: Vec<String>,
}

impl GraphRegistry {
    pub(crate) fn bus_native_id(&self, id: &str) -> Option<usize> {
        self.strips
            .get(id)
            .and_then(|strip| (strip.kind == StripKind::Bus).then_some(strip.native_id))
    }

    pub(crate) fn bus_id_for_native_id(&self, native_id: usize) -> Option<&str> {
        self.strips.iter().find_map(|(id, strip)| {
            (strip.kind == StripKind::Bus && strip.native_id == native_id).then_some(id.as_str())
        })
    }

    /// Control-side only. Clones and topology replacements keep this namespace;
    /// retirement advances the epoch, and a new NativeHost gets a new namespace.
    pub(crate) fn engine_incarnation(&self) -> Option<String> {
        if self.engine_epoch == u64::MAX {
            // The saturating retirement epoch can no longer witness uniqueness.
            return None;
        }
        Some(format!("{}:{}", self.engine_lifetime, self.engine_epoch))
    }

    pub(crate) fn native_grinder_readback(&self, engine_id: u64) -> Vec<GrinderModelReceipt> {
        self.grinder_models
            .iter()
            .filter_map(|(id, entry)| {
                let device = self.devices.get(id)?;
                if device.native_effect_id != entry.effect
                    || entry.receipt.engine_id != engine_id.to_string()
                    || entry.authority.load(Ordering::Acquire) != entry.request
                {
                    return None;
                }
                let applied = match &entry.lease {
                    Some(lease) => lease.upgrade().is_some_and(|lease| lease.is_live()),
                    None => entry
                        .applied
                        .as_ref()
                        .is_some_and(|applied| applied.load(Ordering::Acquire)),
                };
                if applied {
                    Some(entry.receipt.clone())
                } else {
                    None
                }
            })
            .collect()
    }

    /// Number a fence this process published outside [`map_batch`] — the
    /// transport maps install, which sends its own batch
    /// (`commands::engine_transport`).
    ///
    /// The engine numbers every fence it drains without caring which command
    /// sent it, so [`Self::batches_sent`] is only comparable to
    /// `batches_applied` while it counts them all. A fence left unnumbered
    /// here would leave every later batch's [`PendingStamp::admitted_batch`]
    /// below the count it is held against, and the ledger would release a
    /// stamp on a batch horizon it had not actually cleared.
    ///
    /// Called after the push succeeds, for the same reason `map_batch`'s own
    /// increment lives on a clone the caller only commits on success: a batch
    /// the ring refused is not a fence.
    pub(crate) fn record_fenced_batch(&mut self) -> u64 {
        self.batches_sent += 1;
        self.batches_sent
    }

    /// How many fences this registry has committed onto the engine's ring.
    ///
    /// Only a send the ring took advances it, so it is what separates a batch
    /// the engine was handed from one it refused.
    #[cfg(test)]
    pub(crate) fn fenced_batches(&self) -> u64 {
        self.batches_sent
    }

    /// Every track strip this registry holds, keyed by the *native* track id
    /// the engine knows it by.
    ///
    /// Buses are not metered by this map: a bus strip has no engine-side
    /// meter to key, so naming one here would promise a reading nothing
    /// publishes.
    pub(crate) fn track_strip_ids(&self) -> HashMap<usize, &str> {
        self.strips
            .iter()
            .filter(|(_, entry)| entry.kind == StripKind::Track)
            .map(|(strip_id, entry)| (entry.native_id, strip_id.as_str()))
            .collect()
    }

    /// What every scoring body this registry holds last detected, keyed by the
    /// device id the app knows it by.
    ///
    /// Keyed for every such device the registry knows, on whatever strip and
    /// carried or not — the same law the meters take: the renderer decides
    /// which readings it may trust from its own carried set, and a map that
    /// dropped the uncarried ones would leave a missing entry meaning either
    /// "no such device" or "not yours to read".
    pub(crate) fn scoring_readings(&self) -> BTreeMap<String, ScoringReading> {
        self.devices
            .iter()
            .filter_map(|(device_id, entry)| {
                entry
                    .scoring_telemetry
                    .as_ref()
                    .map(|telemetry| (device_id.clone(), telemetry.snapshot()))
            })
            .collect()
    }

    fn allocate_node_id(&mut self) -> usize {
        let id = self.next_node_id;
        self.next_node_id += 1;
        id
    }

    fn allocate_effect_id(&mut self) -> usize {
        let id = self.next_effect_id;
        self.next_effect_id += 1;
        id
    }

    /// Whether routing `from` at `target` closes a cycle, walking outputs,
    /// sends and the detector edge. The engine refuses cycles too,
    /// but its refusal is a counted drop on the audio thread; the contract
    /// demands the *batch* refuse instead, so the walk happens here first.
    fn would_cycle(&self, from: &StripEntry, target: StripOutput) -> bool {
        let mut stack = vec![target];
        let mut seen = HashSet::new();
        let limit = MAX_TIMELINE_TRACKS + MAX_TIMELINE_BUSES;
        while let Some(current) = stack.pop() {
            let next_native = match current {
                StripOutput::Master => continue,
                StripOutput::Track(native_id) | StripOutput::Bus(native_id) => native_id,
            };
            if next_native == from.native_id {
                return true;
            }
            if !seen.insert(next_native) {
                continue;
            }
            if seen.len() > limit {
                return true;
            }
            let Some(next) = self
                .strips
                .values()
                .find(|entry| entry.native_id == next_native)
            else {
                continue;
            };
            stack.push(next.output);
            if let Some(route) = &self.detector_route {
                if self
                    .strips
                    .get(&route.source_strip_id)
                    .is_some_and(|source| source.native_id == next_native)
                {
                    if let Some(target) = self
                        .devices
                        .get(&route.target.device_id)
                        .and_then(|device| self.strips.get(&device.strip_id))
                    {
                        stack.push(target.route_target());
                    }
                }
            }
            for route in self
                .clap_aux_returns
                .iter()
                .flatten()
                .filter(|route| route.source_track_id == next_native)
            {
                stack.push(StripOutput::Bus(route.bus_id));
            }
            // A bus's sends are edges exactly as a track's are.
            for bus_id in &next.send_bus_ids {
                let Some(bus) = self.strips.get(bus_id) else {
                    continue;
                };
                stack.push(StripOutput::Bus(bus.native_id));
            }
        }
        false
    }

    /// Prove zero arrival independently on both sides of the detector. A
    /// device anywhere upstream could start declaring latency after admission.
    /// Check both programme fan-ins and the source strip's own chain.
    fn validate_detector_arrival(&self) -> Result<(), GraphRefusal> {
        let Some(route) = &self.detector_route else {
            return Ok(());
        };
        let source = self
            .strips
            .get(&route.source_strip_id)
            .ok_or(GraphRefusal::DetectorEndpoint)?;
        let device = self
            .devices
            .get(&route.target.device_id)
            .ok_or(GraphRefusal::DetectorEndpoint)?;
        let target = self
            .strips
            .get(&device.strip_id)
            .ok_or(GraphRefusal::DetectorEndpoint)?;
        if target.device_ids.first() != Some(&route.target.device_id) {
            return Err(GraphRefusal::DetectorArrival);
        }

        let mut pending = vec![source, target];
        let mut visited = HashSet::new();
        while let Some(strip) = pending.pop() {
            if !visited.insert(strip.native_id) {
                continue;
            }
            if self.input_monitor_tracks.contains(&strip.native_id) {
                return Err(GraphRefusal::DetectorScheduledOnly);
            }
            if strip.native_id != target.native_id && !strip.device_ids.is_empty() {
                return Err(GraphRefusal::DetectorArrival);
            }
            for upstream in self.strips.values() {
                let sends_here = upstream
                    .send_bus_ids
                    .iter()
                    .filter_map(|id| self.strips.get(id))
                    .any(|bus| bus.native_id == strip.native_id);
                if upstream.output == strip.route_target() || sends_here {
                    pending.push(upstream);
                }
            }
        }
        Ok(())
    }

    pub(crate) fn clear_clap_aux_return_for_effect(&mut self, effect_id: usize) {
        for route in &mut self.clap_aux_returns {
            if route.is_some_and(|route| route.source_effect_id == effect_id) {
                *route = None;
            }
        }
    }

    pub(crate) fn clear_detector_for_effect(&mut self, effect_id: usize) {
        if self
            .detector_route
            .as_ref()
            .is_some_and(|route| route.target.engine_plugin_id == effect_id)
        {
            self.detector_route = None;
        }
    }

    /// Retire everything this registry built, returning the engine ops that do
    /// it and leaving the registry holding no strip and no device.
    ///
    /// A strip's chain devices are retired before the strip itself:
    /// [`GraphCommand::RemoveTrack`] leaves a track's effects registered but
    /// detached, so a topology replaced without this would strand one entry of
    /// the scheduler's shared effect table per device per play until the table
    /// is full.
    ///
    /// Three things deliberately survive the teardown. The node and effect id
    /// allocators keep counting, so a rebuilt strip never reuses an id the
    /// engine has not finished with — `AddTrack` answers a colliding id by
    /// silently retiring the track it was handed, which would lose a strip with
    /// no refusal anywhere. `runtime_revision` keeps counting because the
    /// correlation law is about this registry's history, not its contents. And
    /// `batches_sent` keeps counting because it numbers fences against the
    /// engine's own applied count: that stream is not restarting here, only the
    /// graph it carries. The restart that *does* replace the engine goes
    /// through [`Self::reset_for_engine_restart`], which zeroes the counter
    /// alongside this teardown.
    ///
    /// The queue ledgers do go, with the strips they describe: every stamp
    /// addresses a node or an effect this teardown removes, and a removed
    /// node's queue is removed with it.
    pub(crate) fn take_topology_down(&mut self) -> Vec<GraphCommand> {
        let mut strips: Vec<&StripEntry> = self.strips.values().collect();
        // Registry order is a `HashMap`'s, which is not an order at all. Native
        // id is creation order, so the teardown reads the way the build did.
        strips.sort_by_key(|entry| entry.native_id);

        let mut ops = Vec::new();
        for strip in strips {
            for device_id in &strip.device_ids {
                let Some(device) = self.devices.get(device_id) else {
                    continue;
                };
                ops.push(remove_device_op(strip.kind, strip.native_id, device));
            }
            ops.push(match strip.kind {
                StripKind::Track => GraphCommand::RemoveTrack(strip.native_id),
                StripKind::Bus => GraphCommand::RemoveBus(strip.native_id),
            });
        }

        self.timeline_owner = None;
        self.strips.clear();
        self.input_monitor_tracks.clear();
        self.devices.clear();
        self.detector_route = None;
        self.clap_aux_returns = [None; 2];
        self.track_count = 0;
        self.bus_count = 0;
        self.automation_pending.clear();
        self.device_param_pending.clear();
        ops
    }

    /// Drop everything this registry holds against one engine's ring, for a
    /// restart that replaces the engine itself.
    ///
    /// [`Self::take_topology_down`] is exactly the contents half — it clears
    /// the strips, the devices, their counts and both queue ledgers — and its
    /// three deliberate survivors are still right here: the node and effect
    /// allocators keep counting so no id is reused, and `runtime_revision`
    /// keeps counting because the correlation law is about this registry's
    /// history. Its ops are dropped rather than sent, because the nodes they
    /// address belong to an engine that no longer exists.
    ///
    /// `batches_sent` is the one field a restart treats differently, and it is
    /// why this is not just a teardown: the counter numbers fences against the
    /// engine's own `batches_applied`, and the replacing engine starts that
    /// count at zero. A counter left ahead of it holds every later batch's
    /// stamps against a horizon the new echo never reaches, so the ledger
    /// would over-refuse for the rest of the session.
    pub(crate) fn reset_for_engine_restart(&mut self) {
        for entry in self.grinder_models.values() {
            entry.authority.store(0, Ordering::Release);
        }
        self.grinder_models.clear();
        let _ops_for_an_engine_that_is_gone = self.take_topology_down();
        self.batches_sent = 0;
        self.engine_epoch = self.engine_epoch.saturating_add(1);
    }

    /// Take every chain entry naming `engine_plugin_id` out of the graph,
    /// returning the engine ops that do it.
    ///
    /// The step an unload owes before it retires an instance. A chain entry
    /// left naming a retired effect is not counted anywhere — the scheduler's
    /// `run_device` returns on a failed effect-table lookup — so it is a
    /// silent passthrough for as long as the entry stands, and only a topology
    /// replacement would clear it. A rolling engine gets no topology
    /// replacement, so the release has to be its own batch.
    ///
    /// Released, never retired, exactly as [`remove_device_op`] decides for any
    /// engine-owned device: the instance's lifetime belongs to the load that
    /// registered it, and the retirement this release precedes is
    /// `RemovePlugin`'s.
    ///
    /// The mutation is unconditional and knows nothing about whether the ops
    /// it returns ever reach the ring, so a caller whose send may be refused
    /// runs this on a working clone and commits the clone only once the engine
    /// has taken the batch — the law `map_batch` already follows.
    ///
    /// Usually one entry, possibly none when no strip holds the instance. The
    /// loop over several is defensive — `map_device` refuses a device id that
    /// is already in a chain, so one instance cannot be bound twice — and the
    /// ids are ordered so the ops a `HashMap` produced do not depend on its
    /// iteration order.
    ///
    /// `touched_strip_ids` names every strip a released device left, in
    /// first-touch order, for a caller building the strip reports an unload
    /// owes the same way `map_batch` builds its own — from the registry as it
    /// stands once the release actually commits.
    pub(crate) fn release_engine_plugin(&mut self, engine_plugin_id: usize) -> EngineReleaseResult {
        self.clear_detector_for_effect(engine_plugin_id);
        self.clear_clap_aux_return_for_effect(engine_plugin_id);
        let mut released: Vec<String> = self
            .devices
            .iter()
            .filter(|(_, device)| {
                device.engine_owned() && device.native_effect_id == engine_plugin_id
            })
            .map(|(device_id, _)| device_id.clone())
            .collect();
        released.sort();

        let mut ops = Vec::new();
        let mut touched_strip_ids: Vec<String> = Vec::new();
        for device_id in released {
            let Some(device) = self.devices.remove(&device_id) else {
                continue;
            };
            let Some(strip) = self.strips.get_mut(&device.strip_id) else {
                continue;
            };
            ops.push(remove_device_op(strip.kind, strip.native_id, &device));
            strip.device_ids.retain(|id| id != &device_id);
            touch(&mut touched_strip_ids, &device.strip_id);
        }
        EngineReleaseResult {
            ops,
            touched_strip_ids,
        }
    }

    /// Whether this registry still maps `device_id` onto an engine effect.
    #[cfg(test)]
    pub(crate) fn holds_device(&self, device_id: &str) -> bool {
        self.devices.contains_key(device_id)
    }

    /// Whether this registry still holds `strip_id`.
    #[cfg(test)]
    pub(crate) fn holds_strip(&self, strip_id: &str) -> bool {
        self.strips.contains_key(strip_id)
    }

    /// The engine-native track id for a project strip, when that strip is a track.
    ///
    /// Buses and unknown ids return `None`. This is the one mapping from the
    /// project's strip identity onto the `usize` [`daw_engine::EngineHandle`]
    /// already uses — callers must not invent a parallel space.
    pub(crate) fn track_native_id(&self, strip_id: &str) -> Option<usize> {
        self.strips
            .get(strip_id)
            .and_then(|entry| (entry.kind == StripKind::Track).then_some(entry.native_id))
    }

    /// The allocators and the revision, for a test pinning what an engine
    /// restart deliberately leaves alone.
    #[cfg(test)]
    pub(crate) fn allocator_state(&self) -> (usize, usize, u64) {
        (
            self.next_node_id,
            self.next_effect_id,
            self.runtime_revision,
        )
    }

    /// A strip's realized insert chain, in chain order. Empty for a strip this
    /// registry does not hold.
    #[cfg(test)]
    pub(crate) fn strip_chain(&self, strip_id: &str) -> &[String] {
        self.strips
            .get(strip_id)
            .map(|strip| strip.device_ids.as_slice())
            .unwrap_or_default()
    }

    /// Subtract from the ledger exactly what the engine's progress echo
    /// proves has left its fixed queue — never a count, always a per-stamp
    /// proof, because a stamp the ledger's own mirrored cancellations already
    /// removed must not release a second slot.
    ///
    /// The proof is [`proven_popped`], and a stamp it does not prove stays
    /// charged: a stale echo, an engine restart, or a stamp the engine dropped
    /// by a law with no mirror here (a foreign seek, a stop-edge hold) all
    /// degrade the same direction — the ledger over-refuses until a later echo,
    /// never under-refuses.
    fn release_landed(&mut self, progress: GraphProgressSnapshot) {
        self.automation_pending.retain(|_, queued| {
            queued.retain_mut(|stamp| {
                !proven_popped(
                    progress,
                    stamp.admitted_batch,
                    stamp.at_frame,
                    &mut stamp.landed_wraps,
                )
            });
            !queued.is_empty()
        });
        self.device_param_pending.retain(|_, queued| {
            queued.retain_mut(|stamp| {
                !proven_popped(
                    progress,
                    stamp.admitted_batch,
                    stamp.at_frame,
                    &mut stamp.landed_wraps,
                )
            });
            !queued.is_empty()
        });
    }
}

/// How many seams must close after a stamp is known queued before a *whole*
/// pass is proven to have run with it there.
///
/// One is not enough: the seam that closes first ends the pass the stamp was
/// admitted into, and the playhead may already have been past the stamp when
/// the batch drained, so that pass proves nothing about it. The pass between
/// the first and second seam is the earliest one that ran from the region's
/// start with the stamp already queued.
const SEAMS_PROVING_A_WHOLE_PASS: u64 = 2;

/// Whether the engine's progress echo proves one queued write has left its
/// fixed engine queue.
///
/// Nothing is released on a count, always on a per-stamp proof, because a stamp
/// the ledger's own mirrored cancellations already removed must not release a
/// second slot. Two proofs exist, and both first require the write's admitting
/// fenced batch to be at or behind the echoed batch horizon — until then the
/// engine has not even been handed it.
///
/// **The playhead.** A stamp strictly before the echoed playhead is popped
/// ([`GraphProgressSnapshot`]'s happens-before). Strictly — a stamp at the
/// playhead itself is due in the block that has not run. Both queue kinds pop
/// by that law every rendered block, playing or stopped: `RampedParam` frees a
/// slot when the walk reaches a write's start frame, `DeviceParamQueue` pops
/// everything due within the block.
///
/// **The seam.** A loop pins the playhead below the region's end forever, so
/// the first proof alone would leave every stamp in the region charged for the
/// life of the session and a looping musician's parameter edits would exhaust
/// the admission budget. The seam proof replaces the playhead's monotonicity
/// with the wrap counter's: `last_wrap_frame` is the frame the pass ending at
/// seam `loop_wraps` walked to, so every write queued *before that pass began*
/// and stamped below it was consumed by it. `landed_wraps` anchors "before":
/// it is the wrap count on the first echo that proved the batch drained, which
/// is an echo at which the write was certainly on the queue, and
/// [`SEAMS_PROVING_A_WHOLE_PASS`] seams after it is the earliest point a whole
/// pass has run since.
///
/// Neither proof can release a stamp the audio thread might still consume, and
/// neither depends on how often the echo is sampled: sampling less often only
/// delays a release.
fn proven_popped(
    progress: GraphProgressSnapshot,
    admitted_batch: u64,
    at_frame: u64,
    landed_wraps: &mut Option<u64>,
) -> bool {
    if admitted_batch > progress.batches_applied {
        return false;
    }
    if at_frame < progress.playhead_frame {
        return true;
    }
    let anchor = *landed_wraps.get_or_insert(progress.loop_wraps);
    progress.loop_wraps.saturating_sub(anchor) >= SEAMS_PROVING_A_WHOLE_PASS
        && at_frame < progress.last_wrap_frame
}

// ── Validation and mapping ─────────────────────────────────────────────────

struct MappedBatch {
    ops: Vec<GraphCommand>,
    reports: Vec<StripReportPayload>,
}

// `GraphCommand` carries whole clips and has no `Debug`; tests only need
// enough shape to satisfy `expect_err`.
impl std::fmt::Debug for MappedBatch {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("MappedBatch")
            .field("ops", &self.ops.len())
            .field("reports", &self.reports)
            .finish()
    }
}

/// One write the ledger believes a queue still holds: the stamp it starts at
/// (what a locate's `cancel_from` filters on and what the progress echo's
/// landed proof compares against), the frame it lands at (what a replace's
/// `cancel_stale` filters on), and the fenced batch that admitted it (what
/// the echo's batch horizon compares against). A step lands at its own stamp.
#[derive(Clone, Copy, Debug)]
struct PendingStamp {
    at_frame: u64,
    lands_at: u64,
    admitted_batch: u64,
    /// The wrap count on the first echo that proved this stamp's batch drained
    /// — the anchor the loop half of the release proof counts passes from. See
    /// [`proven_popped`].
    landed_wraps: Option<u64>,
}

/// One device-parameter change the ledger believes a device's pending window
/// still holds. A parameter Hold cancels its own old tail; locate still leaves
/// device queues alone. Other stamps leave only on proven progress.
#[derive(Clone, Copy, Debug)]
struct DeviceParamStamp {
    param: DeviceParamTarget,
    at_frame: u64,
    admitted_batch: u64,
    /// As [`PendingStamp::landed_wraps`].
    landed_wraps: Option<u64>,
}

/// Control-side ledger of what accepted batches queue on the engine's fixed
/// per-parameter queues.
///
/// `RampedParam` holds [`AUTOMATION_QUEUE_CAPACITY`] pending writes and a
/// [`DeviceParamQueue`] holds [`DEVICE_PARAM_QUEUE_CAPACITY`]; a write past
/// either is dropped render-side with only a diagnostics counter, because the
/// audio thread cannot grow a queue. This module's law is refuse-don't-drop,
/// so the batch that would overflow a queue refuses here, whole, before
/// anything is pushed. The ledger follows the queue's own semantics: an
/// `Append` occupies a slot; a `Replace` or `Hold` first drops what the
/// queue's stamp law calls stale — every queued change whose event time (a
/// ramp's landing frame, a step's own frame) sits at or after the new
/// change's start (`RampedParam::cancel_stale`) — and then occupies one; a
/// locate drops every queued change stamped at or past the target
/// (`RampedParam::cancel_from`, mirrored by [`Self::apply_seek`]).
///
/// The ledger is seeded from the registry's carried state and written back
/// on success, so it models the queues *across* batches, not one batch
/// against an empty engine. Landed writes leave it through
/// [`GraphRegistry::release_landed`] — the engine's progress echo, applied
/// at admission before the seed — so between echoes it is deliberately
/// conservative: over-refusal is possible, silent render-side drops are not.
///
/// [`DeviceParamQueue`]: daw_engine::timeline::DeviceParamQueue
#[derive(Default)]
struct QueueBudgets {
    /// Per target, the stamps of every write the ledger believes is queued.
    automation: HashMap<AutomationTarget, Vec<PendingStamp>>,
    /// Per native effect id, the stamps of every pending device change.
    device_params: HashMap<usize, Vec<DeviceParamStamp>>,
    /// The fence number the batch being charged will carry when the engine
    /// drains it — what [`GraphRegistry::release_landed`] later holds each
    /// stamp's proof against.
    charging_batch: u64,
    /// Immediate device-parameter keys charged so far by every
    /// `SetDeviceParameters` record this batch has mapped. Unlike the two
    /// queue ledgers above, this counts only within one batch — it starts at
    /// zero on every [`Self::seeded_from`] rather than carrying state across
    /// batches, because the cost it bounds (ring size for the batch being
    /// built) resets with the batch, not with the engine's queues.
    immediate_device_parameters: usize,
}

impl QueueBudgets {
    fn seeded_from(registry: &GraphRegistry) -> Self {
        Self {
            automation: registry.automation_pending.clone(),
            device_params: registry.device_param_pending.clone(),
            charging_batch: registry.batches_sent + 1,
            immediate_device_parameters: 0,
        }
    }

    /// Charges one immediate parameter record's key count against both the
    /// per-record ceiling and the running total for the whole batch, before
    /// any of the record's keys are resolved. A refusal here leaves this
    /// record's ops unpushed — the caller (`map_command`) returns before
    /// building any — and `map_batch` refuses the whole batch on any
    /// record's refusal, so nothing built for an earlier record in the same
    /// batch is ever applied either.
    fn charge_immediate_device_parameters(
        &mut self,
        record_len: usize,
    ) -> Result<(), GraphRefusal> {
        if record_len > MAX_IMMEDIATE_DEVICE_PARAMETERS {
            return Err(GraphRefusal::RecordParameterCeiling {
                parameters: record_len,
            });
        }
        self.charge_immediate_device_parameter_batch(record_len)
    }

    fn charge_immediate_device_parameter_batch(
        &mut self,
        record_len: usize,
    ) -> Result<(), GraphRefusal> {
        let running_total = self.immediate_device_parameters + record_len;
        if running_total > MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH {
            return Err(GraphRefusal::BatchParameterCeiling {
                parameters: running_total,
            });
        }
        self.immediate_device_parameters = running_total;
        Ok(())
    }

    fn charge_automation(
        &mut self,
        target: AutomationTarget,
        write: &AutomationWrite,
    ) -> Result<(), QueueCapacityRefusal> {
        let queued = self.automation.entry(target).or_default();
        let (start, lands_at) = write_frames(write);
        if !matches!(write, AutomationWrite::Append(_)) {
            queued.retain(|pending| pending.lands_at < start);
        }
        if queued.len() == AUTOMATION_QUEUE_CAPACITY {
            return Err(QueueCapacityRefusal::Automation);
        }
        queued.push(PendingStamp {
            at_frame: start,
            lands_at,
            admitted_batch: self.charging_batch,
            landed_wraps: None,
        });
        Ok(())
    }

    fn hold_device_param(&mut self, effect_id: usize, param: DeviceParamTarget, at_frame: u64) {
        if let Some(queued) = self.device_params.get_mut(&effect_id) {
            queued.retain(|stamp| stamp.param != param || stamp.at_frame < at_frame);
        }
    }

    fn charge_device_param(
        &mut self,
        effect_id: usize,
        param: DeviceParamTarget,
        at_frame: u64,
    ) -> Result<(), QueueCapacityRefusal> {
        let queued = self.device_params.entry(effect_id).or_default();
        if queued.len() == DEVICE_PARAM_QUEUE_CAPACITY {
            return Err(QueueCapacityRefusal::DeviceParam);
        }
        queued.push(DeviceParamStamp {
            param,
            at_frame,
            admitted_batch: self.charging_batch,
            landed_wraps: None,
        });
        Ok(())
    }

    /// Mirror of the engine's locate law: a seek drops every queued write
    /// stamped at or past the target frame, so the ledger releases the same
    /// slots. A device-param Hold is separate from locate, so those depths
    /// deliberately stay until explicit Hold or proven playback progress.
    fn apply_seek(&mut self, frame: u64) {
        for queued in self.automation.values_mut() {
            queued.retain(|pending| pending.at_frame < frame);
        }
    }
}

/// The frame a write starts at and the frame it lands on — a ramp's start and
/// its landing, a step's or a hold's own stamp for both, because both land
/// instantly.
fn write_frames(write: &AutomationWrite) -> (u64, u64) {
    match write {
        AutomationWrite::Append(event) | AutomationWrite::Replace(event) => (
            event.at_frame,
            event
                .at_frame
                .saturating_add(u64::from(event.duration_frames)),
        ),
        AutomationWrite::Hold { at_frame } => (*at_frame, *at_frame),
    }
}

pub(crate) fn finite(value: f64, what: &str) -> Result<f64, ValueRefusal> {
    if value.is_finite() {
        Ok(value)
    } else {
        Err(ValueRefusal::NotFinite {
            what: what.to_string(),
        })
    }
}

pub(crate) fn seconds_to_frames(
    seconds: f64,
    sample_rate: f32,
    what: &str,
) -> Result<u64, ValueRefusal> {
    let seconds = finite(seconds, what)?;
    if seconds < 0.0 {
        return Err(ValueRefusal::Negative {
            what: what.to_string(),
        });
    }
    // `as u64` saturates, so anything at or past 2^64 would arrive as
    // u64::MAX — a real frame at the end of time — instead of a refusal.
    // Every f64 below 2^64 converts faithfully, so the comparison is exact.
    let frames = (seconds * f64::from(sample_rate)).round();
    if frames >= 18_446_744_073_709_551_616.0 {
        return Err(ValueRefusal::ExceedsFrameRange {
            what: what.to_string(),
        });
    }
    Ok(frames as u64)
}

/// Read a hosted plugin's own parameter id off the wire.
///
/// The producer carries the plugin's `u32` id as a string, because a lane id is
/// a string everywhere above this boundary. Nothing here can check that the
/// plugin actually exposes that id — only the plugin resolves its own
/// parameters — so this refuses exactly what is not an id at all: a built-in's
/// name, or a number past `u32`. A stamp built from either would reach the
/// audio thread only to be counted as an unmapped call, and refusing whole is
/// this module's law.
fn hosted_parameter_id(parameter_id: &str) -> Result<u32, GraphRefusal> {
    parameter_id
        .parse()
        .map_err(|_| GraphRefusal::NotHostedParameterId {
            parameter_id: parameter_id.to_string(),
        })
}

/// Resolve the engine plugin id a device's MIDI addresses, or refuse by name.
///
/// The same lookup and the same two refusals `write-device-parameter` makes,
/// under whichever command name is asking: a device the registry does not hold,
/// and one held on a different strip than the command claims. Then a third that
/// command has no need of: a device holding no note store.
///
/// That third one reads [`DeviceEntry::note_sink`], because *store presence is
/// decided at registration* rather than by what the device does with what
/// lands in it. Every engine-owned device is registered by an
/// `AddHostedPlugin`, which attaches a note store unconditionally — a hosted
/// reverb or a CLAP note effect gets one exactly as an instrument does, and so
/// does a Crumbs slot, which `commands::crumbs::register_crumbs_slot`
/// registers the same way. The drain reaches every hosted slot, and
/// the wrapper decides from there: CLAP hands every plugin the events, so a
/// reverb ignores them and a note effect reads them while its note output
/// has no route in this host; VST3 withholds them from a plugin with no
/// event input bus (`stage_midi`). Neither is a refusal the mapping makes.
/// A built-in is an `AddDetachedEffect`, which carries a store exactly when
/// the type sounds notes.
///
/// So ownership no longer stands in for store presence: a built-in instrument
/// holds one while a built-in effect does not, and the registered type is what
/// parts them. Scheduling at a device with no store spends a whole batch the
/// store side can answer only as a count on the audio thread, which is why the
/// refusal is taken here.
fn midi_device_plugin_id(
    registry: &GraphRegistry,
    track_id: &str,
    device_id: &str,
    command: &'static str,
) -> Result<usize, GraphRefusal> {
    let device = registry
        .devices
        .get(device_id)
        .ok_or_else(|| GraphRefusal::UnknownDevice {
            command,
            device_id: device_id.to_string(),
        })?;
    if device.strip_id != track_id {
        return Err(GraphRefusal::DeviceNotOnStrip {
            command,
            device_id: device_id.to_string(),
            strip_id: track_id.to_string(),
        });
    }
    if !device.note_sink() {
        return Err(GraphRefusal::NoNoteStore {
            command,
            device_id: device_id.to_string(),
        });
    }
    Ok(device.native_effect_id)
}

/// The fixed acceptance cutoff a scheduled note carries.
///
/// Absent probability is the always-plays cutoff, which is exactly what the
/// live `send_plugin_midi` path writes; a stated one goes through the shared
/// converter, so this wire and a MIDI FX chain agree on what a chance means.
fn scheduled_probability_cutoff(probability: Option<f64>) -> Result<u64, GraphRefusal> {
    let Some(probability) = probability else {
        return Ok(PROBABILITY_CUTOFF_RANGE);
    };
    let probability = finite(probability, "schedule-midi probability")?;
    if !(0.0..=1.0).contains(&probability) {
        return Err(GraphRefusal::ProbabilityOutOfRange { probability });
    }
    Ok(probability_percent_to_cutoff(probability * 100.0))
}

/// Refuse a note address the engine's sounding set cannot hold, naming the
/// field, the value and the command that carried it.
///
/// Checked here rather than left to the engine, which answers on the audio
/// thread and can only report a refusal as a count. A note the set cannot
/// address is never tracked as sounding, so nothing would ever release it —
/// which is the same reason a stored note and a live one both come through
/// here.
fn check_note_address(note: u8, channel: i16, command: &'static str) -> Result<(), GraphRefusal> {
    check_channel_address(channel, command)?;
    if note >= NOTES_PER_CHANNEL {
        return Err(GraphRefusal::NoteUnaddressable { command, note });
    }
    Ok(())
}

/// The channel half of [`check_note_address`], on its own.
///
/// A controller carries a channel and no note, so it needs this half and not
/// the other. Factored rather than restated so one wire cannot start admitting
/// a channel the other refuses.
fn check_channel_address(channel: i16, command: &'static str) -> Result<(), GraphRefusal> {
    if !(0..i16::from(MIDI_CHANNELS)).contains(&channel) {
        return Err(GraphRefusal::ChannelUnaddressable { command, channel });
    }
    Ok(())
}

/// Map one wire note onto the event the store holds.
fn map_midi_note(
    note: &MidiNotePayload,
    probability_seed: u32,
    sample_rate: f32,
) -> Result<TimedMidiNote, GraphRefusal> {
    check_note_address(note.note, i16::from(note.channel), "schedule-midi")?;
    Ok(TimedMidiNote {
        at_frame: seconds_to_frames(note.time, sample_rate, "schedule-midi time")?,
        event: MidiNoteEvent {
            note: note.note,
            velocity: note.velocity,
            channel: i16::from(note.channel),
            is_note_on: note.is_note_on,
            // Written by delivery, from the note's frame and the first frame of
            // the span that renders it.
            frame_offset: 0,
            probability_cutoff: scheduled_probability_cutoff(note.probability)?,
            project_probability_seed: probability_seed,
            clip_id_hash: note.clip_id_hash.unwrap_or(0),
            event_id_hash: note.event_id_hash.unwrap_or(0),
            absolute_occurrence_index: note.absolute_occurrence_index.unwrap_or(0),
            articulation_id: note.articulation_id,
            message: MidiChannelMessage::Note,
        },
    })
}

/// Map one wire channel message onto the event the store holds.
///
/// A number MIDI has no room for is refused by name rather than masked, for
/// the reason a note on no channel is: the instrument would read a different
/// message from the one the producer wrote.
fn map_midi_channel_message(
    payload: &MidiChannelEventPayload,
    sample_rate: f32,
) -> Result<TimedMidiNote, GraphRefusal> {
    let event = build_channel_event(i16::from(payload.channel), payload.message, "schedule-midi")?;
    Ok(TimedMidiNote {
        at_frame: seconds_to_frames(payload.time, sample_rate, "schedule-midi time")?,
        event,
    })
}

/// The event one wire channel message is, with no frame of its own: stamped at
/// the head of the block that renders it.
fn build_channel_event(
    channel: i16,
    message: MidiChannelMessagePayload,
    command: &'static str,
) -> Result<MidiNoteEvent, GraphRefusal> {
    check_channel_address(channel, command)?;
    let message = match message {
        MidiChannelMessagePayload::ControlChange { controller, value } => {
            check_seven_bit(command, "controller", controller)?;
            check_seven_bit(command, "controller value", value)?;
            MidiChannelMessage::ControlChange { controller, value }
        }
        MidiChannelMessagePayload::PitchBend { value } => {
            if value > PITCH_BEND_MAX {
                return Err(GraphRefusal::ChannelMessageOutOfRange {
                    command,
                    what: "pitch bend",
                    value,
                    max: PITCH_BEND_MAX,
                });
            }
            MidiChannelMessage::PitchBend { value }
        }
        MidiChannelMessagePayload::ChannelPressure { value } => {
            check_seven_bit(command, "channel pressure", value)?;
            MidiChannelMessage::ChannelPressure { value }
        }
    };
    Ok(MidiNoteEvent::channel_message(channel, message))
}

/// Controllers 120 through 127 are channel mode messages; they act on the
/// instrument rather than describe state, so a chase refuses them.
fn refuse_chased_channel_mode(
    event: &MidiNoteEvent,
    command: &'static str,
) -> Result<(), GraphRefusal> {
    match event.message {
        MidiChannelMessage::ControlChange { controller, .. }
            if (120..=127).contains(&controller) =>
        {
            Err(GraphRefusal::ChasedChannelMode {
                command,
                controller: u16::from(controller),
            })
        }
        _ => Ok(()),
    }
}

/// The engine plugin id of a device the engine hosts as a plugin, refused by
/// name for a built-in body or a sampler: raw channel messages are for the
/// instruments that read them.
fn hosted_device_plugin_id(
    registry: &GraphRegistry,
    track_id: &str,
    device_id: &str,
    command: &'static str,
) -> Result<usize, GraphRefusal> {
    let plugin_id = midi_device_plugin_id(registry, track_id, device_id, command)?;
    let hosted = registry
        .devices
        .get(device_id)
        .is_some_and(|device| device.origin == DeviceOrigin::Hosted);
    if !hosted {
        return Err(GraphRefusal::NotHostedDevice {
            command,
            device_id: device_id.to_string(),
        });
    }
    Ok(plugin_id)
}

fn check_seven_bit(
    command: &'static str,
    what: &'static str,
    value: u8,
) -> Result<(), GraphRefusal> {
    if value > MAX_MIDI_CONTROLLER_VALUE {
        return Err(GraphRefusal::ChannelMessageOutOfRange {
            command,
            what,
            value: u16::from(value),
            max: u16::from(MAX_MIDI_CONTROLLER_VALUE),
        });
    }
    Ok(())
}

fn frames_u32(frames: u64, what: &str) -> Result<u32, ValueRefusal> {
    u32::try_from(frames).map_err(|_| ValueRefusal::ExceedsRampSpan {
        what: what.to_string(),
    })
}

/// The fader law: VCA folds in *before* the clamp (the composition order the
/// live strip uses), the ceiling is `fader_max_gain()` (+6 dB headroom, not
/// unity), the floor a hard zero.
fn fader_gain(stored_gain: f64, vca_multiplier: f32) -> Result<f32, ValueRefusal> {
    let stored = finite(stored_gain, "gain")?;
    if stored < 0.0 {
        return Err(ValueRefusal::Negative {
            what: "gain".to_string(),
        });
    }
    let folded = stored as f32 * vca_multiplier;
    if folded.is_nan() || folded <= 0.0 {
        return Ok(0.0);
    }
    Ok(folded.min(fader_max_gain()))
}

/// −50…+50 project pan onto the engine's −1…+1.
fn pan_position(project_pan: f64) -> Result<f32, ValueRefusal> {
    let pan = finite(project_pan, "pan")?;
    Ok((pan as f32 / PROJECT_PAN_SCALE).clamp(-1.0, 1.0))
}

fn send_level(level: f64) -> Result<f32, ValueRefusal> {
    let level = finite(level, "send level")?;
    Ok((level as f32).clamp(0.0, 1.0))
}

/// An immediate, replace-everything write — how a strip's creation state
/// reaches a parameter. Stamped at frame 0, which the playhead has always
/// reached, so it lands on the next block wherever the transport stands.
fn immediate_write(value: f32) -> AutomationWrite {
    AutomationWrite::Replace(AutomationEvent {
        at_frame: 0,
        duration_frames: 0,
        value,
        shape: RampShape::Step,
    })
}

/// The one gate every mixer-parameter write passes: the batch's queue ledger
/// is charged first, so a write the engine's fixed queue could not take
/// refuses the batch here instead of being dropped render-side.
fn push_automation(
    target: AutomationTarget,
    write: AutomationWrite,
    budgets: &mut QueueBudgets,
    ops: &mut Vec<GraphCommand>,
) -> Result<(), QueueCapacityRefusal> {
    budgets.charge_automation(target, &write)?;
    ops.push(GraphCommand::AutomateParam { target, write });
    Ok(())
}

/// The built-in body the scheduler can build for this device, or why it has
/// none.
///
/// Both answers are the same fact — nothing native to install — and they are
/// stated together so they reach the one degradation law that governs it. An
/// externally hosted plugin with no engine-owned instance belongs here rather
/// than in a refusal of its own: it sounds where it already sounds, on the web
/// path, and a strip mirroring the session's routing has no more to add for it
/// than it does for a WASM device. Refusing it instead would refuse the whole
/// batch, which in practice means every project that holds a plugin — most of
/// them.
///
/// A device whose `externalInstanceId` the engine *does* own never reaches here:
/// [`map_device`] splices it by that instance's effect id, and a lookup miss
/// there carries its own reason naming the instance. A Crumbs device never
/// reaches here either, for the same shape of reason: the sampler is an
/// engine-owned instance the mapper splices rather than a body it builds, so
/// [`map_device`] answers it ahead of this.
fn native_body(device: &DevicePayload) -> Result<BuiltinEffectType, GraphRefusal> {
    if device.external_instance_id.is_some() || device.external_plugin_id.is_some() {
        return Err(GraphRefusal::ExternalPluginUnbound {
            device_id: device.id.clone(),
        });
    }
    builtin_device_type(&device.device_type).ok_or_else(|| GraphRefusal::NoNativeRealisation {
        device_id: device.id.clone(),
        device_type: device.device_type.clone(),
    })
}

/// The built-in body a project device type names, or `None` when the scheduler
/// has none under that name.
///
/// Resolved through [`BuiltinEffectType::from_name`] rather than a list here,
/// so the vocabulary the engine can build and the vocabulary the mapper admits
/// are one fact. Case-folded because a project's device type is authored on
/// the web side, where the same body is spelled as a display name as often as
/// a key.
fn builtin_device_type(device_type: &str) -> Option<BuiltinEffectType> {
    BuiltinEffectType::from_name(&device_type.to_ascii_lowercase())
}

/// Resolve one built-in instrument's parameter key onto the name that
/// instrument answers to.
///
/// The key *is* the name: such a body's patch is a flat record of the
/// instrument's own snake_case names, and the engine keeps no copy of that
/// vocabulary to check one against. So the refusal here is by shape alone — a
/// key shaped unlike one of those names was never one of them, while a
/// well-shaped name the instrument happens not to have is answered by the
/// instrument doing nothing, exactly as it is under the web worklet.
///
/// One function for every such body rather than one per instrument: the shape
/// rule is the whole of the check and it belongs to the carrier
/// ([`BuiltinParamName`]) rather than to any one vocabulary, so the refusal
/// names the device and the key it read and never the instrument, which it has
/// nothing instrument-specific to say about.
fn builtin_named_parameter(key: &str, device_id: &str) -> Result<BuiltinParamName, GraphRefusal> {
    BuiltinParamName::parse(key).ok_or_else(|| GraphRefusal::NotInstrumentParameterName {
        device_id: device_id.to_string(),
        key: key.to_string(),
    })
}

fn stock_eq_parameter(key: &str, device_id: &str) -> Result<BuiltinParamName, GraphRefusal> {
    if !StockEqBody::addresses_parameter(key) {
        return Err(GraphRefusal::NoStockEqParameter {
            device_id: device_id.to_string(),
            key: key.to_string(),
        });
    }
    builtin_named_parameter(key, device_id)
}

fn stock_filter_parameter(key: &str, device_id: &str) -> Result<BuiltinParamName, GraphRefusal> {
    if !StockFilterBody::addresses_parameter(key) {
        return Err(GraphRefusal::NoStockFilterParameter {
            device_id: device_id.to_string(),
            key: key.to_string(),
        });
    }
    builtin_named_parameter(key, device_id)
}

fn stock_gain_parameter(key: &str, device_id: &str) -> Result<BuiltinParamName, GraphRefusal> {
    if !StockGainBody::addresses_parameter(key) {
        return Err(GraphRefusal::NoStockGainParameter {
            device_id: device_id.to_string(),
            key: key.to_string(),
        });
    }
    builtin_named_parameter(key, device_id)
}

fn stock_modulation_parameter(
    key: &str,
    device_id: &str,
) -> Result<BuiltinParamName, GraphRefusal> {
    if !matches!(key, "rate_hz" | "depth" | "shape") {
        return Err(GraphRefusal::NoStockModulationParameter {
            device_id: device_id.to_string(),
            key: key.to_string(),
        });
    }
    builtin_named_parameter(key, device_id)
}

fn stock_scalar_refusal(device_id: &str, key: &str) -> GraphRefusal {
    GraphRefusal::NoStockScalarParameter {
        device_id: device_id.to_string(),
        key: key.to_string(),
    }
}

fn stock_scalar_parameter(
    normalize: fn(&str, f64) -> Option<f64>,
    key: &str,
    device_id: &str,
) -> Result<BuiltinParamName, GraphRefusal> {
    if normalize(key, 0.0).is_none() {
        return Err(stock_scalar_refusal(device_id, key));
    }
    builtin_named_parameter(key, device_id)
}

fn normalized_builtin_parameter_value(
    builtin: Option<BuiltinEffectType>,
    key: &str,
    device_id: &str,
    value: f64,
) -> Result<f64, GraphRefusal> {
    match builtin {
        Some(BuiltinEffectType::StockEq) => {
            StockEqBody::clamp_parameter(key, value).ok_or_else(|| {
                GraphRefusal::NoStockEqParameter {
                    device_id: device_id.to_string(),
                    key: key.to_string(),
                }
            })
        }
        Some(BuiltinEffectType::StockFilter) => StockFilterBody::normalize_parameter(key, value)
            .ok_or_else(|| GraphRefusal::NoStockFilterParameter {
                device_id: device_id.to_string(),
                key: key.to_string(),
            }),
        Some(BuiltinEffectType::StockGain) => StockGainBody::clamp_parameter(key, value)
            .ok_or_else(|| GraphRefusal::NoStockGainParameter {
                device_id: device_id.to_string(),
                key: key.to_string(),
            }),
        Some(BuiltinEffectType::StockModulation(kind)) => kind
            .normalize_parameter(key, value)
            .ok_or_else(|| GraphRefusal::NoStockModulationParameter {
                device_id: device_id.to_string(),
                key: key.to_string(),
            }),
        Some(BuiltinEffectType::StockDelay) => StockDelayBody::normalize_parameter(key, value)
            .ok_or_else(|| stock_scalar_refusal(device_id, key)),
        Some(BuiltinEffectType::StockBitcrusher) => {
            StockBitcrusherBody::normalize_parameter(key, value)
                .ok_or_else(|| stock_scalar_refusal(device_id, key))
        }
        Some(BuiltinEffectType::TransientShaper) => Ok(value.clamp(0.0, 2.0)),
        _ => Ok(value),
    }
}

/// The keys of one wire record, in name order.
///
/// A record off the wire is a `HashMap`, and name order is the one order
/// both patch routes share, so one record maps onto one write sequence
/// whichever order the map draws its keys in. The body's own precedence law
/// (`BuiltinEffectType::patch_precedence`) is what leads what it names, over
/// whichever order this returns.
fn name_ordered_keys(values: &HashMap<String, f64>) -> Vec<&str> {
    let mut keys: Vec<&str> = values.keys().map(String::as_str).collect();
    keys.sort_unstable();
    keys
}

/// One device's whole `parameterValues` record, each key resolved through
/// `resolve` and each value narrowed to the `f32` the engine applies.
///
/// A body's patch is either written into the instance control-side or sent as
/// addressed commands, so what a key resolves to differs; the record is read
/// and the values are checked the same way either side, and one collector is
/// what keeps that one fact. Keys are read in name order
/// ([`name_ordered_keys`]) rather than the `HashMap`'s own draw: gluten's
/// `vca_character` and `vca_type` both write the VCA's own `vca_k2`
/// (`vca.rs:159-169`), and neither is named by
/// `BuiltinEffectType::patch_precedence`, so this route has no law to bring
/// one ahead of the other. Name order is also the descriptor's order for
/// that pair (`GlutenDescriptor.ts` lists `vcaCharacter` before `vcaType`),
/// so reading keys this way makes `vca_type`'s preset win here exactly as it
/// does on the web host, which applies a device's record in descriptor
/// order.
fn resolved_param_writes<T>(
    device: &DevicePayload,
    resolve: impl Fn(&str) -> Result<T, GraphRefusal>,
) -> Result<Vec<(T, f32)>, GraphRefusal> {
    let builtin = builtin_device_type(&device.device_type);
    name_ordered_keys(&device.parameter_values)
        .into_iter()
        .map(|key| {
            let param = resolve(key)?;
            let value = device.parameter_values[key];
            let value = finite(value, "device parameter value")?;
            let value = normalized_builtin_parameter_value(builtin, key, &device.id, value)?;
            Ok((param, value as f32))
        })
        .collect()
}

/// Validate a Proof record before publishing any graph or queue command.
/// Known project/graph metadata is admitted without claiming DSP application.
fn proof_parameter_writes(
    values: &HashMap<String, f64>,
    record: bool,
    device_id: &str,
) -> Result<Vec<(BuiltinParamName, f32)>, GraphRefusal> {
    let mut resolved = Vec::new();
    let mut order = [None; 5];
    for key in name_ordered_keys(values) {
        let value = finite(values[key], "Proof parameter value")?;
        if proof_parameters::by_name(key).is_some_and(|parameter| {
            parameter.kind != ParameterKind::Continuous && value.fract() != 0.0
        }) {
            return Err(GraphRefusal::FractionalProofParameter {
                device_id: device_id.to_string(),
                key: key.to_string(),
            });
        }
        match proof_parameters::admit_native(key, value as f32, record) {
            Some(NativeAdmission::Apply { parameter, value }) => {
                // Saved records and live writes share product bounds; auxiliary
                // controls retain the bare DSP range.
                let value = if parameter.live
                    && (parameter.kind == ParameterKind::Continuous || parameter.clamp)
                {
                    value.clamp(parameter.live_minimum, parameter.live_maximum)
                } else {
                    value
                };
                if parameter.live
                    && (value < parameter.live_minimum || value > parameter.live_maximum)
                {
                    return Err(GraphRefusal::ProofParameterRefused {
                        device_id: device_id.to_string(),
                        key: key.to_string(),
                    });
                }
                if parameter.route == ParameterRoute::Order {
                    let Some(slot) = key
                        .strip_prefix("chain_order_")
                        .and_then(|slot| slot.parse::<usize>().ok())
                        .and_then(|slot| order.get_mut(slot))
                    else {
                        return Err(GraphRefusal::ProofParameterRefused {
                            device_id: device_id.to_string(),
                            key: key.to_string(),
                        });
                    };
                    *slot = Some(value as u8);
                }
                resolved.push((builtin_named_parameter(key, device_id)?, value));
            }
            Some(_) => {}
            None => {
                return Err(GraphRefusal::ProofParameterRefused {
                    device_id: device_id.to_string(),
                    key: key.to_string(),
                })
            }
        }
    }
    if order.iter().all(Option::is_some) {
        let mut seen = [false; 5];
        for &module in order.iter().flatten() {
            let module = module as usize;
            if seen[module] {
                return Err(GraphRefusal::DuplicateProofModuleOrder {
                    device_id: device_id.to_string(),
                });
            }
            seen[module] = true;
        }
    }
    Ok(resolved)
}

/// Resolve one built-in device's parameter key onto the address the engine
/// routes it by, or refuse by name.
///
/// Which vocabulary applies is decided by the body, not by the name the key
/// was written under: knead answers a closed set of names the engine owns, and
/// the fermenter answers its own. Sounding notes is not what decides it —
/// gluten and crust are inserts and still answer their own names, and so is
/// grinder, spelled in its own camelCase rather than the others' snake_case,
/// and so is bacteria, which spells camelCase too and prefixes most of it with
/// the band a name aims at (`band0_filterCutoff`), and so is proof, whose
/// snake_case names carry the stage they route to as a prefix (`lim_ceiling`)
/// and spell the module order as five indexed keys, and so is dutch-oven,
/// whose snake_case names are a union across the engines an `algorithm` write
/// selects between, and so is levain, which folds a mic position's index into
/// its snake_case names (`mic_0_volume`) and leaves the engine to parse it back
/// out — because the vocabulary belongs to the DSP the body hosts
/// rather than to the kind of device it is, the case it spells its names in,
/// or the addressing it folds into them.
fn builtin_parameter(
    builtin: BuiltinEffectType,
    key: &str,
    device_id: &str,
) -> Result<DeviceParam, GraphRefusal> {
    match builtin {
        BuiltinEffectType::Proof => {
            if proof_parameters::by_name(key).is_none() {
                return Err(GraphRefusal::NoProofParameter {
                    device_id: device_id.to_string(),
                    key: key.to_string(),
                });
            }
            builtin_named_parameter(key, device_id).map(DeviceParam::BuiltinNamed)
        }
        BuiltinEffectType::TransientShaper => {
            if !matches!(key, "attackGain" | "sustainGain") {
                return Err(GraphRefusal::NoTransientShaperParameter {
                    device_id: device_id.to_string(),
                    key: key.to_string(),
                });
            }
            builtin_named_parameter(key, device_id).map(DeviceParam::BuiltinNamed)
        }
        BuiltinEffectType::StockEq => {
            stock_eq_parameter(key, device_id).map(DeviceParam::BuiltinNamed)
        }
        BuiltinEffectType::StockFilter => {
            stock_filter_parameter(key, device_id).map(DeviceParam::BuiltinNamed)
        }
        BuiltinEffectType::StockGain => {
            stock_gain_parameter(key, device_id).map(DeviceParam::BuiltinNamed)
        }
        BuiltinEffectType::StockModulation(_) => {
            stock_modulation_parameter(key, device_id).map(DeviceParam::BuiltinNamed)
        }
        BuiltinEffectType::StockDelay => {
            stock_scalar_parameter(StockDelayBody::normalize_parameter, key, device_id)
                .map(DeviceParam::BuiltinNamed)
        }
        BuiltinEffectType::StockBitcrusher => {
            stock_scalar_parameter(StockBitcrusherBody::normalize_parameter, key, device_id)
                .map(DeviceParam::BuiltinNamed)
        }
        BuiltinEffectType::Knead => {
            DeviceParam::from_name(key).ok_or_else(|| GraphRefusal::KneadUnmapped {
                device_id: device_id.to_string(),
                key: key.to_string(),
            })
        }
        BuiltinEffectType::Fermenter
        | BuiltinEffectType::GrandBoule
        | BuiltinEffectType::Gluten
        | BuiltinEffectType::Crust
        | BuiltinEffectType::Grinder
        | BuiltinEffectType::Bacteria
        | BuiltinEffectType::DutchOven
        | BuiltinEffectType::Toaster
        | BuiltinEffectType::Levain
        | BuiltinEffectType::Scoring => {
            builtin_named_parameter(key, device_id).map(DeviceParam::BuiltinNamed)
        }
    }
}

/// The instrument-vocabulary spelling of a resolved address, for the one
/// comparison the layer-routing law makes.
///
/// An address the engine names itself belongs to no instrument's vocabulary,
/// so it spells no name and can never be read as a routing key.
fn addressed_parameter_name(param: &DeviceParam) -> Option<&str> {
    match param {
        DeviceParam::BuiltinNamed(name) => name.as_str(),
        _ => None,
    }
}

/// One device's immediate parameter record, resolved onto engine addresses and
/// ordered as the body has to apply them.
///
/// The record arrives unordered — a `HashMap` off the wire — and two things
/// have to hold of what leaves here. The body's own precedence law
/// (`BuiltinEffectType::patch_precedence`) — a fermenter's layer-routing
/// entry, or a gluten's macro keys — is brought to the front, in the law's
/// own order; that law belongs to the body's `load_patch`, and this reuses
/// the engine's own [`precedence_first`] rather than restating it. Everything
/// else follows in name order, so one record maps onto one command sequence
/// whichever order the map happens to draw.
fn immediate_device_parameters(
    builtin: BuiltinEffectType,
    values: &HashMap<String, f64>,
    device_id: &str,
) -> Result<Vec<(DeviceParam, f32)>, GraphRefusal> {
    if builtin == BuiltinEffectType::Proof {
        return proof_parameter_writes(values, false, device_id).map(|writes| {
            writes
                .into_iter()
                .map(|(name, value)| (DeviceParam::BuiltinNamed(name), value))
                .collect()
        });
    }
    let resolved = name_ordered_keys(values)
        .into_iter()
        .map(|key| {
            let param = builtin_parameter(builtin, key, device_id)
                .map_err(|reason| GraphRefusal::with_command("set-device-parameters", reason))?;
            let value = finite(values[key], &format!("set-device-parameters value '{key}'"))?;
            let value = normalized_builtin_parameter_value(Some(builtin), key, device_id, value)?;
            Ok((param, value as f32))
        })
        .collect::<Result<Vec<_>, GraphRefusal>>()?;

    Ok(precedence_first(
        &resolved,
        addressed_parameter_name,
        builtin.patch_precedence(),
    )
    .collect())
}

const GRINDER_PRESET_PARAMETERS: &[&str] = &[
    "gain",
    "bass",
    "mid",
    "treble",
    "presence",
    "resonance",
    "master",
    "inputGain",
    "outputGain",
    "transformerDrive",
    "negFeedback",
    "inputImpedance",
    "inputMode",
    "gateEnabled",
    "gateThreshold",
    "gateAttack",
    "gateRelease",
    "channel",
    "bright",
    "fat",
    "tubeBias",
    "tubeAge",
    "millerCapacitance",
    "gridConduction",
    "couplingCapCharge",
    "ampModel",
    "toneStackType",
    "brightCap",
    "powerTubeType",
    "rectifierType",
    "sagAmount",
    "sagRecovery",
    "powerAmpBias",
    "transformerHysteresis",
    "transformerLfSaturation",
    "cabType",
    "routingMode",
    "cabIrSlot",
    "cabEnabled",
    "micBlend",
    "roomAmount",
    "cabResonanceFreq",
    "cabResonanceQ",
    "cabDamping",
    "cabOpenBack",
    "coneBreakup",
    "backEmf",
    "outputMix",
    "cleanBlend",
    "limiterEnabled",
    "limiterThreshold",
    "bypass",
    "engineMode",
    "neuralEnabled",
    "neuralPlacement",
    "neuralMix",
    "neuralTier",
    "neuralCpuBudget",
    "neuralModelMode",
    "neuralModelSlot",
    "neuralCustomTier",
    "neuralCustomInputDrive",
    "neuralCustomAsymmetry",
    "neuralCustomOutputTrim",
    "neuralCustomContourMix",
    "neuralCustomLstmBias",
];

const GRINDER_PRESET_DEFAULTS: &[&str] = &[
    "gateAttack",
    "gateRelease",
    "transformerDrive",
    "transformerHysteresis",
    "transformerLfSaturation",
    "couplingCapCharge",
];

fn is_grinder_preset_parameter(name: &str) -> bool {
    if let Some(weight) = name.strip_prefix("neuralCustomConvWeight") {
        return matches!(weight.as_bytes(), [b'0'..=b'9', b'_', b'0'..=b'2']);
    }
    if let Some(mic) = name
        .strip_prefix("mic1")
        .or_else(|| name.strip_prefix("mic2"))
    {
        return matches!(
            mic,
            "Enabled" | "PositionX" | "PositionY" | "Distance" | "Gain"
        );
    }
    if let Some(pedal) = name
        .strip_prefix("pre")
        .or_else(|| name.strip_prefix("post"))
    {
        if let Some(rest) = pedal.strip_prefix("Compressor") {
            return matches!(
                rest,
                "Enabled" | "Threshold" | "Ratio" | "Attack" | "Release" | "Order"
            );
        }
        if let Some(rest) = pedal
            .strip_prefix("Overdrive")
            .or_else(|| pedal.strip_prefix("Distortion"))
        {
            return matches!(rest, "Enabled" | "Drive" | "Tone" | "Level" | "Order");
        }
        if let Some(rest) = pedal.strip_prefix("Fuzz") {
            return matches!(rest, "Enabled" | "Fuzz" | "Tone" | "Level" | "Order");
        }
    }
    GRINDER_PRESET_PARAMETERS.contains(&name)
}

fn admit_grinder_preset_parameters(
    values: &HashMap<String, f64>,
    reset_parameter_ids: &[String],
    device_id: &str,
    budgets: &mut QueueBudgets,
) -> Result<Box<[BuiltinParamName]>, GraphRefusal> {
    if values.len() > MAX_GRINDER_PRESET_PARAMETERS {
        return Err(GraphRefusal::GrinderPresetParameterCeiling {
            parameters: values.len(),
        });
    }
    if reset_parameter_ids.len() > GRINDER_PRESET_DEFAULTS.len() {
        return Err(GraphRefusal::GrinderPresetInvalidDefaults);
    }
    let mut resets = Vec::with_capacity(reset_parameter_ids.len());
    for (index, name) in reset_parameter_ids.iter().enumerate() {
        if !GRINDER_PRESET_DEFAULTS.contains(&name.as_str())
            || reset_parameter_ids[..index].contains(name)
        {
            return Err(GraphRefusal::GrinderPresetInvalidDefaults);
        }
        if !values.contains_key(name) {
            resets.push(builtin_named_parameter(name, device_id)?);
        }
    }

    let parameters = values.len() + resets.len();
    if parameters > MAX_GRINDER_PRESET_PARAMETERS {
        return Err(GraphRefusal::GrinderPresetParameterCeiling { parameters });
    }
    budgets
        .charge_immediate_device_parameter_batch(parameters)
        .map_err(|reason| GraphRefusal::with_command("set-grinder-model", reason))?;
    for name in name_ordered_keys(values) {
        if !is_grinder_preset_parameter(name) {
            return Err(GraphRefusal::GrinderPresetUnknownParameter {
                parameter_id: name.into(),
            });
        }
        if !(values[name] as f32).is_finite() {
            return Err(ValueRefusal::NotFinite {
                what: format!("set-grinder-model preset parameter '{name}' at engine precision"),
            }
            .into());
        }
    }
    Ok(resets.into_boxed_slice())
}

fn grinder_preset_parameter_phase(param: &DeviceParam) -> u8 {
    match addressed_parameter_name(param) {
        Some("neuralModelMode") => 2,
        Some("neuralModelSlot") => 3,
        Some(name) if name.starts_with("neuralCustom") => 1,
        _ => 0,
    }
}

/// One instance the engine already owns, as a device may bind to it: the
/// effect-table id the load reserved, and how it splices into a strip chain.
///
/// `Copy` because the map holding these is read once per batch and every
/// lookup only ever needs a snapshot of the two numbers, never the instance
/// itself.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct EngineOwnedDevice {
    pub(crate) engine_plugin_id: usize,
    pub(crate) chain_kind: DeviceKind,
}

/// Which graph a batch's hosted devices are bound into, which decides what a
/// device naming an attached instance becomes.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
enum HostedBindingLaw {
    /// The live engine's graph: a device splices the very instance the engine
    /// holds, wherever it sits, because that instance runs whether or not a
    /// strip sounds.
    #[default]
    Engine,
    /// An offline render's graph: a device on a sounding strip gets an
    /// independent offline instance of the effect or instrument the live one
    /// is, built for this render alone, under the live instance's own engine
    /// plugin id (`commands::offline_plugins`). A device on a strip that
    /// contributes nothing is omitted, so no instance is built for silence.
    Offline,
}

/// The hosted plugin instances a batch's devices may bind to, under one
/// [`HostedBindingLaw`], and — offline — the ones the batch bound.
///
/// The one decision for both offline seams: `render_graph_offline` builds
/// instances for exactly what [`Self::bound`] answers after mapping, and
/// `map_graph_batch` maps against the same selection and discards the ops, so
/// the probe admits and refuses exactly what the render does.
#[derive(Debug, Default)]
pub(crate) struct HostedInstances {
    law: HostedBindingLaw,
    instances: HashMap<String, HostedInstance>,
    engine_incarnation: Option<String>,
    /// Instance id → the first device that bound it. Offline only.
    bound: BTreeMap<String, String>,
}

/// One instance a device may bind to: where it splices, the plugin's name for
/// the refusals that are about it, and — offline — the live runtime the
/// snapshot saw.
#[derive(Clone, Debug)]
struct HostedInstance {
    device: EngineOwnedDevice,
    plugin_name: String,
    /// Weak, so the snapshot never keeps a runtime alive or becomes the one
    /// whose drop tears a plugin down. The engine law binds no snapshot and
    /// holds an empty one.
    live_runtime: Weak<SharedHostedPlugin>,
}

/// One instance an offline render bound, as the render builds it, with the
/// identity it was mapped under: the build refuses a live record that no longer
/// holds the very runtime the mapping saw.
#[derive(Clone, Debug)]
pub(crate) struct BoundHostedInstance {
    pub(crate) instance_id: String,
    /// The first device that named it, for refusals.
    pub(crate) device_id: String,
    pub(crate) plugin_name: String,
    /// The id the render's own graph registers the offline instance under —
    /// the one the batch was mapped with, whatever the live engine calls the
    /// instance by the time it is built.
    pub(crate) engine_plugin_id: usize,
    pub(crate) chain_kind: DeviceKind,
    /// The live runtime the mapping saw: its load is the identity, because an
    /// engine plugin id restarts with the engine and a reload can reuse a name.
    pub(crate) live_runtime: Weak<SharedHostedPlugin>,
}

impl PartialEq for BoundHostedInstance {
    fn eq(&self, other: &Self) -> bool {
        self.instance_id == other.instance_id
            && self.device_id == other.device_id
            && self.plugin_name == other.plugin_name
            && self.engine_plugin_id == other.engine_plugin_id
            && self.chain_kind == other.chain_kind
            && Weak::ptr_eq(&self.live_runtime, &other.live_runtime)
    }
}

impl Eq for BoundHostedInstance {}

impl HostedInstances {
    /// The live engine's own instances.
    #[cfg(test)]
    fn engine(instances: HashMap<String, EngineOwnedDevice>) -> Self {
        Self {
            law: HostedBindingLaw::Engine,
            instances: instances
                .into_iter()
                .map(|(instance_id, device)| {
                    (
                        instance_id,
                        HostedInstance {
                            device,
                            plugin_name: String::new(),
                            live_runtime: Weak::new(),
                        },
                    )
                })
                .collect(),
            engine_incarnation: None,
            bound: BTreeMap::new(),
        }
    }

    fn snapshot(
        law: HostedBindingLaw,
        engine_incarnation: Option<String>,
        engine_plugins: &HashMap<String, EnginePluginInstanceData>,
    ) -> Self {
        Self {
            law,
            engine_incarnation,
            instances: engine_plugins
                .iter()
                .map(|(instance_id, instance)| {
                    (
                        instance_id.clone(),
                        HostedInstance {
                            device: EngineOwnedDevice {
                                engine_plugin_id: instance.engine_plugin_id,
                                chain_kind: instance.chain_kind,
                            },
                            plugin_name: instance.name.clone(),
                            live_runtime: Arc::downgrade(&instance.runtime),
                        },
                    )
                })
                .collect(),
            bound: BTreeMap::new(),
        }
    }

    /// The instances attached to the engine, as an offline render rebinds them.
    pub(crate) fn offline(state: &AppState) -> Result<Self, GraphRefusal> {
        let registry = state
            .graph
            .lock()
            .map_err(|error| GraphRefusal::lock_poisoned("graph registry", &error))?;
        let engine_plugins = state
            .engine_plugins
            .lock()
            .map_err(|error| GraphRefusal::lock_poisoned("engine plugins", &error))?;
        Ok(Self::snapshot(
            HostedBindingLaw::Offline,
            registry.engine_incarnation(),
            &engine_plugins,
        ))
    }

    fn detector_runtime(
        &self,
        target: &DetectorTarget,
    ) -> Result<Arc<SharedHostedPlugin>, GraphRefusal> {
        if self.engine_incarnation.as_deref() != Some(target.engine_incarnation.as_str()) {
            return Err(GraphRefusal::DetectorStale);
        }
        let instance = self
            .instances
            .get(&target.instance_id)
            .ok_or(GraphRefusal::DetectorEndpoint)?;
        if instance.device.engine_plugin_id != target.engine_plugin_id {
            return Err(GraphRefusal::DetectorStale);
        }
        if instance.device.chain_kind != DeviceKind::Effect {
            return Err(GraphRefusal::DetectorPort);
        }
        instance
            .live_runtime
            .upgrade()
            .ok_or(GraphRefusal::DetectorStale)
    }

    fn map_detector(&self, target: &DetectorTarget) -> Result<DetectorPort, GraphRefusal> {
        let runtime = self.detector_runtime(target)?;
        match target.port {
            DetectorEndpointPort::Clap(port_id) => runtime
                .try_with_control(Duration::from_millis(20), |plugin| {
                    let binding = plugin
                        .resolve_clap_detector_input(port_id)
                        .ok_or(GraphRefusal::DetectorPort)?;
                    Ok(DetectorPort::Clap {
                        port_id,
                        layout: binding.layout,
                        channel: binding.channel,
                    })
                })
                .map_err(detector_control_refusal),
            // Mapping remains read-only. The live admission replaces this
            // token with the activated identity after its stopped UI visit.
            DetectorEndpointPort::Vst3(identity) => Ok(DetectorPort::Vst3 {
                token: identity.token(),
            }),
        }
    }

    /// What a device naming `instance_id` splices as, or `None` when it is
    /// omitted from its chain.
    ///
    /// A miss refuses a sounding strip and omits the device from a silent one
    /// under either law: a strip built only to keep the routing graph faithful
    /// contributes silence, and the device's absence is what its report says.
    fn bind(
        &mut self,
        device_id: &str,
        instance_id: &str,
        contributes_audio: bool,
    ) -> Result<Option<EngineOwnedDevice>, GraphRefusal> {
        let Some(instance) = self.instances.get(instance_id) else {
            if contributes_audio {
                return Err(GraphRefusal::HostedInstanceNotAttached {
                    device_id: device_id.to_string(),
                    instance_id: instance_id.to_string(),
                });
            }
            return Ok(None);
        };
        match self.law {
            HostedBindingLaw::Engine => Ok(Some(instance.device)),
            HostedBindingLaw::Offline => {
                if !contributes_audio {
                    return Ok(None);
                }
                self.bound
                    .entry(instance_id.to_string())
                    .or_insert_with(|| device_id.to_string());
                Ok(Some(instance.device))
            }
        }
    }

    /// The most note events one `schedule-midi` batch may carry under this law.
    fn note_batch_ceiling(&self) -> usize {
        match self.law {
            HostedBindingLaw::Engine => MIDI_NOTE_STORE_CAPACITY,
            HostedBindingLaw::Offline => OFFLINE_NOTE_EVENT_CEILING,
        }
    }

    /// Every instance an offline mapping bound, in instance-id order.
    pub(crate) fn bound(&self) -> Vec<BoundHostedInstance> {
        self.bound
            .iter()
            .filter_map(|(instance_id, device_id)| {
                let instance = self.instances.get(instance_id)?;
                Some(BoundHostedInstance {
                    instance_id: instance_id.clone(),
                    device_id: device_id.clone(),
                    plugin_name: instance.plugin_name.clone(),
                    engine_plugin_id: instance.device.engine_plugin_id,
                    chain_kind: instance.device.chain_kind,
                    live_runtime: instance.live_runtime.clone(),
                })
            })
            .collect()
    }
}

/// The project's device type for the Crumbs sampler.
///
/// Mirrors `src/modules/Arrangement/models/PluginDescriptors/CrumbsDescriptor.ts`'s
/// `id`, which is the value the renderer writes into every Crumbs device it
/// creates. Not a `BuiltinEffectType` arm: the engine builds no Crumbs body,
/// because `commands::crumbs` already owns one instance per device and the
/// mapper borrows it.
const CRUMBS_DEVICE_TYPE: &str = "builtin-crumbs";

/// What one device maps onto natively, and who owns the effect it names.
///
/// Two populations reach a strip chain. A built-in device is *built* here, on
/// the mapping (control) thread, against the stream's `sample_rate`: the audio
/// thread that applies the command installs or retires it and never constructs
/// one (ADR 0020). A hosted plugin the engine already owns is *borrowed*:
/// `load_plugin` registered it and reserved its effect-table slot at that
/// moment, so this maps the device onto that instance's existing engine plugin
/// id and allocates nothing. Everything else in the project's native-DSP
/// vocabulary is a WASM device the web runtime realises, with no `daw-engine`
/// body yet.
///
/// `builtin` names which of the two this is, and is the one fact every later
/// question about the device reads: `None` is the borrowed instance, so it
/// answers ownership; and which of them holds a note store, and which
/// parameter vocabulary a stamp at the device resolves through, follow from
/// the built-in type rather than from a second flag that could disagree with
/// it.
///
/// An engine-owned device carries no `SetParam`: an external plugin's
/// parameters are its own, addressed over the plugin's control path rather than
/// through the engine's fixed built-in vocabulary, so its `parameterValues` are
/// carried by the panel and never validated against a built-in vocabulary here.
///
/// `chain_kind` is what the three `ChainEntry` insert sites splice with: an
/// engine-owned device carries the instance's own scanned category
/// (`PluginRegistryEntry::chain_kind`), and a built-in carries the kind its
/// body is — an instrument is a `Generator`, whose output the chain sums in,
/// and everything else an `Effect` that processes the signal in place.
///
/// `scoring_telemetry` is a tuner body's reading handle, carried out to the
/// registry entry because the core it was cloned from is moved onto the
/// command ring in this same function. Every other device carries `None`.
#[derive(Clone, Debug)]
struct MappedDevice {
    effect_id: usize,
    origin: DeviceOrigin,
    chain_kind: DeviceKind,
    scoring_telemetry: Option<Arc<ScoringTelemetry>>,
}

/// What mapping a device reads from the batch around it and what it extends:
/// the stream's rate, the ids the engine already owns, the Crumbs and Levain
/// banks the batch attaches, and the ops the batch is building.
struct MapEnv<'a> {
    sample_rate: f32,
    hosted: &'a mut HostedInstances,
    attached_crumbs: &'a mut AttachedCrumbs,
    levain_banks: &'a mut LevainBankStore,
    ops: &'a mut Vec<GraphCommand>,
}

fn map_device(
    device: &DevicePayload,
    registry: &mut GraphRegistry,
    contributes_audio: bool,
    env: MapEnv<'_>,
) -> Result<Option<MappedDevice>, GraphRefusal> {
    let MapEnv {
        sample_rate,
        hosted,
        attached_crumbs,
        levain_banks,
        ops,
    } = env;
    if registry.devices.contains_key(&device.id) {
        return Err(GraphRefusal::DeviceAlreadyInChain {
            device_id: device.id.clone(),
        });
    }

    // A modulation-assignment table only ever means something to a plain
    // built-in bacteria device: every other device has no engine vocabulary
    // to apply it against, whether it is hosted, a spliced Crumbs sampler, or
    // a built-in of some other type. Checked here, ahead of every arm below
    // that can return `Ok` on its own, so none of them admits the device with
    // the field silently dropped — a producer that names one on a device it
    // does not belong to has authored a batch this mapper cannot honestly
    // build rather than one it should silently drop the field from. Refused
    // unconditionally, the same as the bacteria-only row checks below:
    // `modAssignments` on the wrong device is an authoring error the batch
    // cannot honestly build, not a body a silent strip merely lacks, so
    // `contributes_audio` plays no part in it.
    if device.mod_assignments.is_some() {
        let is_plain_builtin_bacteria = device.external_instance_id.is_none()
            && device.external_plugin_id.is_none()
            && builtin_device_type(&device.device_type) == Some(BuiltinEffectType::Bacteria);
        if !is_plain_builtin_bacteria {
            return Err(GraphRefusal::ModAssignmentsNotBacteria {
                device_id: device.id.clone(),
                device_type: device.device_type.clone(),
            });
        }
    }

    if let Some(instance_id) = device.external_instance_id.as_deref() {
        let Some(EngineOwnedDevice {
            engine_plugin_id: effect_id,
            chain_kind,
        }) = hosted.bind(&device.id, instance_id, contributes_audio)?
        else {
            return Ok(None);
        };
        // The scheduler owns one placement per native effect. Reject aliases
        // at each splice so removing the first claimant later in this batch
        // cannot leave a registry row the audio graph refused to install.
        if registry.devices.values().any(|placed| {
            placed.origin == DeviceOrigin::Hosted && placed.native_effect_id == effect_id
        }) {
            return Err(GraphRefusal::HostedInstanceAlreadyInChain {
                instance_id: instance_id.to_owned(),
            });
        }
        charge_chain_slot(registry, &device.id)?;
        if device.bypassed {
            ops.push(GraphCommand::SetBypass(effect_id, true));
        }
        return Ok(Some(MappedDevice {
            effect_id,
            origin: DeviceOrigin::Hosted,
            chain_kind,
            scoring_telemetry: None,
        }));
    }

    // Crumbs is spliced, never built. `commands::crumbs` owns one engine
    // instance per device — created by the panel under the device's own id and
    // registered detached — so the chain borrows that instance exactly as it
    // borrows a hosted plugin, under the same engine-owned ownership: it is
    // released from a chain rather than retired, its parameters travel on
    // `set_crumbs_param` rather than through the engine's built-in vocabulary,
    // and its note store came with `AddHostedPlugin`.
    //
    // A device carrying external ids is not this one whichever type it names:
    // those belong to the plugin host, and the arm above has already answered
    // an `externalInstanceId`.
    if device.device_type == CRUMBS_DEVICE_TYPE
        && device.external_instance_id.is_none()
        && device.external_plugin_id.is_none()
    {
        let Some(plugin_id) = attached_crumbs.find(&device.id) else {
            if contributes_audio {
                return Err(GraphRefusal::CrumbsNotAttached {
                    device_id: device.id.clone(),
                });
            }
            // The same degradation law every unbindable device takes: a strip
            // built only to keep the routing graph faithful contributes
            // silence, so the device is omitted and its absence is what the
            // strip report says.
            return Ok(None);
        };
        if !contributes_audio {
            // Found, recorded as found, and left off the chain. A strip the
            // renderer kept on Web Audio lists its devices all the same, and
            // splicing the sampler here would sound it in both engines at once
            // — the pad IPC is unconditional and the web twin is ungated for a
            // strip the native side does not carry. The same omission the miss
            // above takes, for the same reason: a strip built only to keep the
            // routing graph faithful contributes silence, so its absence from
            // the report is what the caller reads.
            return Ok(None);
        }
        charge_chain_slot(registry, &device.id)?;
        // Written both ways, unlike a built-in body's. The instance outlives
        // every strip that carries it — the engine slot is the same slot it
        // was, still holding the flag the last splice set — whereas a built-in
        // is constructed fresh by the batch that splices it, where an omitted
        // write honestly means "not bypassed". Rebuilt un-bypassed over a slot
        // the engine still holds bypassed, a splice that wrote nothing would
        // leave the sampler silent with its panel showing it live, and nothing
        // else would correct it: the bypass send is a chain-level write, so a
        // toggle performed while the strip is not carried never reaches the
        // engine at all.
        ops.push(GraphCommand::SetBypass(plugin_id, device.bypassed));
        return Ok(Some(MappedDevice {
            effect_id: plugin_id,
            origin: DeviceOrigin::Crumbs,
            // A sampler sounds material of its own, so the chain sums it in at
            // the device's place rather than running it over the signal: the
            // strip hands it zeroed generator scratch and sums the result
            // (`run_device_chain`, `crates/daw-engine/src/timeline.rs:2954-2982`).
            chain_kind: DeviceKind::Generator,
            scoring_telemetry: None,
        }));
    }

    let builtin = match native_body(device) {
        Ok(builtin) => builtin,
        Err(reason) if contributes_audio => return Err(reason),
        // A strip built only to keep the routing graph faithful contributes
        // silence by construction, so a device it cannot build degrades:
        // omitted from the chain, and therefore absent from the strip report —
        // the observation the contract says a caller must read.
        Err(_) => return Ok(None),
    };

    // Only a plain built-in bacteria device reaches here still carrying a
    // modulation-assignment table: every other device type already refused at
    // the top of this function, ahead of every arm that could otherwise
    // return first. What is left to check is each row's own shape — the
    // table's size, whether the row names a route the engine has, and whether
    // its amount is finite.
    if let Some(rows) = device.mod_assignments.as_ref() {
        if rows.len() > MAX_BACTERIA_MOD_ASSIGNMENTS {
            return Err(GraphRefusal::TooManyModAssignments {
                device_id: device.id.clone(),
                rows: rows.len(),
            });
        }
        for row in rows {
            if let Some(reason) =
                bacteria_mod_assignment_route_refusal(row.source_id, row.target_param)
            {
                return Err(GraphRefusal::for_device(&device.id, reason));
            }
            finite(row.amount as f64, "modAssignments amount")
                .map_err(|reason| GraphRefusal::for_device(&device.id, reason))?;
        }
    }

    // The built-in's parameters resolve control-side, through the same single
    // mapping the engine's addressed `SetParam` applies, and before the batch
    // charges a chain slot for the device. A key the body's own vocabulary
    // does not map is answered here rather than counted as an unmapped call on
    // the audio thread after the fact — under the same law as a device with no
    // body at all, because to a strip a device that cannot be built and one
    // that cannot be written are the same missing device.
    //
    // Which side of the ring a patch is applied on is a property of the body,
    // not of whether it sounds notes. A built-in instrument's patch is dozens
    // of the instrument's own parameters per strip, a gluten's is some
    // forty-five and a crust's some thirty — a grinder's own vocabulary is
    // wider still, its neural convolution weights dynamically named, and a
    // bacteria's is its globals plus six bands' worth of band-prefixed names —
    // and the command ring is finite, so all of them are written into the
    // instance on this thread; knead's handful travel as commands behind the
    // registration.
    //
    // For bacteria the thread is not only a budget: one of its names allocates
    // when it lands (`BACTERIA_CONTROL_THREAD_ONLY`,
    // `crates/daw-engine/src/scheduler.rs`), and `BacteriaBody::load_patch`
    // here is the only door that applies it — its audio-thread `set_param`
    // drops it.
    //
    // For proof the record carries something no `SetParam` behind it could
    // stand in for either: the five `chain_order_{n}` keys spelling the module
    // order. `ProofChain` has no `set_param` arm for them at all —
    // `ProofBody::set_param` is what turns them into the chain's own `reorder`
    // — so a saved order reaches the device through this patch or not at all.
    //
    // A dutch-oven's record is the engine selection, the vintage stage, six
    // decay-rate EQ bands and some twenty of the selected engine's own
    // parameters, and it carries one name a panel never shows —
    // `fdn_damping_version`, merged into `parameterValues` at creation from the
    // descriptor's `internalParameterValues` — which decides which damping
    // curve every saved FDN patch opens on.
    let resolved = match builtin {
        BuiltinEffectType::Fermenter => {
            resolved_param_writes(device, |key| builtin_named_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::fermenter_with_patch(sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::GrandBoule => {
            resolved_param_writes(device, |key| builtin_named_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::grand_boule_with_patch(sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::Gluten => {
            resolved_param_writes(device, |key| builtin_named_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::gluten_with_patch(sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::Crust => {
            resolved_param_writes(device, |key| builtin_named_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::crust_with_patch(sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::Grinder => {
            resolved_param_writes(device, |key| builtin_named_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::grinder_with_patch(sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::Bacteria => {
            // Validated above: at most `MAX_BACTERIA_MOD_ASSIGNMENTS` rows,
            // every amount finite. Absent reads as empty, the same "nothing
            // committed yet" reading `device.parameter_values` gets from a
            // bare `HashMap::new()`.
            let assignments: Vec<(u8, u16, f32)> = device
                .mod_assignments
                .as_ref()
                .map(|rows| {
                    rows.iter()
                        .map(|row| (row.source_id, row.target_param, row.amount))
                        .collect()
                })
                .unwrap_or_default();
            resolved_param_writes(device, |key| builtin_named_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::bacteria_with_patch(sample_rate, &patch, &assignments),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::Proof => {
            proof_parameter_writes(&device.parameter_values, true, &device.id).map(|patch| {
                (
                    PluginCore::proof_with_patch(sample_rate, &patch),
                    Vec::new(),
                )
            })
        }
        BuiltinEffectType::DutchOven => {
            resolved_param_writes(device, |key| builtin_named_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::dutch_oven_with_patch(sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::Toaster => {
            resolved_param_writes(device, |key| builtin_named_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::toaster_with_patch(sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::TransientShaper => resolved_param_writes(device, |key| {
            builtin_parameter(builtin, key, &device.id)?;
            builtin_named_parameter(key, &device.id)
        })
        .and_then(|patch| {
            Ok((
                PluginCore::transient_shaper_with_patch(sample_rate, &patch)
                    .map_err(GraphRefusal::TransientShaper)?,
                Vec::new(),
            ))
        }),
        BuiltinEffectType::StockEq => {
            resolved_param_writes(device, |key| stock_eq_parameter(key, &device.id)).map(|patch| {
                (
                    PluginCore::stock_eq_with_patch(sample_rate, &patch),
                    Vec::new(),
                )
            })
        }
        BuiltinEffectType::StockFilter => {
            resolved_param_writes(device, |key| stock_filter_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::stock_filter_with_patch(sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::StockGain => {
            resolved_param_writes(device, |key| stock_gain_parameter(key, &device.id))
                .map(|patch| (PluginCore::stock_gain_with_patch(&patch), Vec::new()))
        }
        BuiltinEffectType::StockModulation(kind) => {
            resolved_param_writes(device, |key| stock_modulation_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::stock_modulation_with_patch(kind, sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        BuiltinEffectType::StockDelay => resolved_param_writes(device, |key| {
            stock_scalar_parameter(StockDelayBody::normalize_parameter, key, &device.id)
        })
        .map(|patch| {
            (
                PluginCore::stock_delay_with_patch(sample_rate, &patch),
                Vec::new(),
            )
        }),
        BuiltinEffectType::StockBitcrusher => resolved_param_writes(device, |key| {
            stock_scalar_parameter(StockBitcrusherBody::normalize_parameter, key, &device.id)
        })
        .map(|patch| (PluginCore::stock_bitcrusher_with_patch(&patch), Vec::new())),
        BuiltinEffectType::Scoring => {
            resolved_param_writes(device, |key| builtin_named_parameter(key, &device.id)).map(
                |patch| {
                    (
                        PluginCore::scoring_with_patch(sample_rate, &patch),
                        Vec::new(),
                    )
                },
            )
        }
        // The one type whose body is not built from its parameters alone. A
        // sampler sounds the bank loaded into its instance and nothing else,
        // and loading one is a sequence of allocations the audio thread may
        // not perform, so the instance is loaded here, on the mapping thread,
        // from the bank the renderer staged through `commands::levain`.
        //
        // A device that names no bank, or names one this process does not hold
        // committed, is refused rather than built: a body with no bank renders
        // digital silence (`PluginCore::builtin`,
        // `crates/daw-engine/src/scheduler.rs`), so splicing one in would put a
        // mute device on the strip and leave the player looking for the fault
        // in their own project. The refusal travels the same door every other
        // unbuildable device takes — audible strips carry the reason back and
        // silent ones drop the device ([`refuse_or_degrade`]) — so a muted or
        // unrouted Levain whose bank never arrived still loads its project.
        BuiltinEffectType::Levain => match device.sample_bank_key.as_deref() {
            None => Err(GraphRefusal::LevainNoBank {
                device_id: device.id.clone(),
            }),
            Some(key) if !levain_banks.is_committed(key) => {
                Err(GraphRefusal::LevainBankUnregistered {
                    device_id: device.id.clone(),
                    bank_key: key.to_string(),
                })
            }
            Some(key) => {
                resolved_param_writes(device, |name| builtin_named_parameter(name, &device.id))
                    .and_then(|patch| {
                        Ok((
                            PluginCore::levain_with_patch(
                                levain_banks
                                    .build_instance(key, sample_rate)
                                    .map_err(GraphRefusal::LevainBank)?,
                                &patch,
                            ),
                            Vec::new(),
                        ))
                    })
            }
        },
        BuiltinEffectType::Knead => {
            resolved_param_writes(device, |key| builtin_parameter(builtin, key, &device.id))
                .and_then(|writes| {
                    let core = PluginCore::builtin(builtin, sample_rate)
                        .map_err(GraphRefusal::TransientShaper)?;
                    Ok((core, writes))
                })
        }
    };
    let Some((core, param_writes)) = refuse_or_degrade(resolved, contributes_audio)? else {
        return Ok(None);
    };

    charge_chain_slot(registry, &device.id)?;
    let effect_id = registry.allocate_effect_id();
    // Detached, never `AddEffect`: commands cross the ring one at a time, so
    // a callback can drain between this registration and the chain splice
    // that follows it. An effect registered onto the master chain in that
    // window would render one block of the entire mix through a device the
    // batch put on one strip.
    //
    // A built-in that sounds notes is registered holding its note store, built
    // here because the audio thread may not build one — without it the device
    // exists but nothing could ever be scheduled at it.
    let declared_latency = core.declared_latency_frames();
    // A tuner's reading handle, cloned off the core while this thread still
    // holds it: the registration below moves the body onto the ring, and
    // nothing control-side can reach into it afterwards.
    let scoring_telemetry = core.scoring_telemetry();
    ops.push(GraphCommand::AddDetachedEffect(
        effect_id,
        core,
        builtin.sounds_notes().then(MidiNoteStore::new),
    ));
    // A body that reports its own group delay declares it here, so the graph
    // holds every route meeting this strip back by that figure from the
    // device's first block rather than from whatever the browser's own
    // measurement later reports. It follows the registration because the graph
    // refuses a latency for an id its effect table does not yet hold, and the
    // ring applies commands in the order they are pushed.
    //
    // No dry line goes with it. A dry line is read on the bypassed pass alone
    // (`run_dry_delay`, `crates/daw-engine/src/scheduler.rs`), and that is the
    // pass on which this body declares 0: the pass hands the block on
    // untouched, which is exactly the identity a line aimed at 0 would be. So
    // there is no pass on which a line here could hold anything, and shipping
    // one would only feed a ring the mix never reads.
    //
    // The figure follows the record's bypass, and the declaration still
    // precedes the `SetBypass` below: the graph refuses a latency for an id it
    // does not hold, so registration, declaration, bypass is the only order
    // that lands all three. The figure sent is already the bypassed one, so
    // the bypass that follows finds the graph aimed where it wants it.
    if let Some(reported_latency) = declared_latency {
        ops.push(GraphCommand::SetEffectLatency {
            effect_id,
            latency_frames: if device.bypassed { 0 } else { reported_latency },
            dry_delay: None,
        });
    }
    for (param, value) in param_writes {
        ops.push(GraphCommand::SetParam(effect_id, param, value));
    }
    if device.bypassed {
        ops.push(GraphCommand::SetBypass(effect_id, true));
    }
    Ok(Some(MappedDevice {
        effect_id,
        origin: DeviceOrigin::Builtin(builtin),
        chain_kind: builtin_chain_kind(builtin),
        scoring_telemetry,
    }))
}

/// A device the mapper could not resolve, answered under the one law
/// [`native_body`] already sets: refused by name where the strip
/// contributes audio, and omitted where it contributes silence by
/// construction.
///
/// A strip that contributes audio is one the mix is short of if a device goes
/// missing from it, so the batch refuses whole. A strip built only to keep the
/// routing graph faithful contributes nothing to hear, so the device is left
/// out and its absence is what the strip report says.
fn refuse_or_degrade<T>(
    resolved: Result<T, GraphRefusal>,
    contributes_audio: bool,
) -> Result<Option<T>, GraphRefusal> {
    match resolved {
        Ok(resolved) => Ok(Some(resolved)),
        Err(reason) if contributes_audio => Err(reason),
        Err(_) => Ok(None),
    }
}

/// How a built-in body splices into a strip chain.
///
/// An instrument produces material of its own, which the chain sums in at the
/// device's place ([`DeviceKind::Generator`]); everything else processes the
/// signal it is handed in place.
fn builtin_chain_kind(builtin: BuiltinEffectType) -> DeviceKind {
    if builtin.sounds_notes() {
        DeviceKind::Generator
    } else {
        DeviceKind::Effect
    }
}

/// Take one of the project's chain slots for `device_id`, or refuse by name.
///
/// The scheduler's effect table is shared by every population that registers
/// into it — the project's chain devices, engine-owned plugins, the crumbs
/// capture slot — and its timeline term is the chain-slot budget the strip
/// admission rules themselves enforce: tracks and buses are counted, and each
/// chain is capped per strip. This bound is the project-wide belt over those
/// per-strip caps: while they hold it is unreachable, and a device that slips
/// past them must still refuse here — refusing at map time is what turns a
/// device that would silently vanish into one that reports it could not be
/// added: the batch fails, its working registry clone is discarded, and no
/// chain entry is written.
///
/// An engine-owned plugin is charged here too, because it occupies a chain slot
/// exactly like any other device. Its *effect-table* headroom is not taken
/// here: `register_runtime_with_engine` took that at load
/// (`EngineHandle::ensure_effect_table_headroom`), which is why the splice
/// allocates nothing.
///
/// This bound covers the project's *devices* only, and it names the device that
/// hit it. The table is shared with the crumbs capture slot too, so the complete
/// ceiling is the engine's own ledger — `EngineHandle::send_graph_batch` admits
/// the whole batch against the whole population before it publishes anything,
/// and refuses it whole otherwise. Whichever bound is tighter fires first;
/// neither is the only one, and neither may be widened into a second partial
/// count.
fn charge_chain_slot(registry: &GraphRegistry, device_id: &str) -> Result<(), GraphRefusal> {
    if registry.devices.len() >= TIMELINE_CHAIN_SLOT_BUDGET {
        return Err(GraphRefusal::ChainSlotBudget {
            device_id: device_id.to_string(),
        });
    }
    Ok(())
}

/// How one device leaves its chain.
///
/// A device this registry built is removed and retired in one engine command:
/// a separate removal followed by a retirement would return the effect to the
/// master insert chain for any block a callback rendered between the two,
/// running a deleted device over the whole mix.
///
/// An engine-owned plugin is removed without being retired, because retiring it
/// would free an instance the plugin panel, its editor and its parameter path
/// are all still holding — `unload_plugin` owns that, through
/// `RemovePlugin`. The window the retiring form exists to close is
/// already shut for it from the other end: the engine homes a hosted plugin
/// detached, so releasing one puts it nowhere rather than on the master mix.
fn remove_device_op(kind: StripKind, native_id: usize, device: &DeviceEntry) -> GraphCommand {
    match (kind, device.engine_owned()) {
        (StripKind::Track, false) => GraphCommand::RemoveTrackDeviceRetired {
            track_id: native_id,
            effect_id: device.native_effect_id,
        },
        (StripKind::Track, true) => GraphCommand::RemoveTrackDevice {
            track_id: native_id,
            effect_id: device.native_effect_id,
        },
        (StripKind::Bus, false) => GraphCommand::RemoveBusDeviceRetired {
            bus_id: native_id,
            effect_id: device.native_effect_id,
        },
        (StripKind::Bus, true) => GraphCommand::RemoveBusDevice {
            bus_id: native_id,
            effect_id: device.native_effect_id,
        },
    }
}

fn strip_device_capacity(kind: StripKind) -> usize {
    match kind {
        StripKind::Track => MAX_TRACK_DEVICES,
        StripKind::Bus => MAX_BUS_DEVICES,
    }
}

fn insert_device_op(
    kind: StripKind,
    native_id: usize,
    entry: ChainEntry,
    index: usize,
) -> GraphCommand {
    // The generator's input hold is built here, mapping-side, for the reason
    // every other line the graph runs is: the audio thread may not allocate.
    let hold = entry.input_hold();
    match kind {
        StripKind::Track => GraphCommand::InsertTrackDevice {
            track_id: native_id,
            entry,
            index,
            hold,
        },
        StripKind::Bus => GraphCommand::InsertBusDevice {
            bus_id: native_id,
            entry,
            index,
            hold,
        },
    }
}

/// Record a strip whose report the batch owes, once, in first-touch order.
fn touch(touched: &mut Vec<String>, strip_id: &str) {
    if !touched.iter().any(|id| id == strip_id) {
        touched.push(strip_id.to_string());
    }
}

/// A final pass over `registry`, reporting what each named strip's chain
/// really holds — never an echo of any one command's request.
fn strip_reports(
    registry: &GraphRegistry,
    strip_ids: &[String],
) -> Result<Vec<StripReportPayload>, GraphRefusal> {
    strip_ids
        .iter()
        .map(|strip_id| {
            let entry =
                registry
                    .strips
                    .get(strip_id)
                    .ok_or_else(|| GraphRefusal::UnknownStrip {
                        command: "strip report",
                        strip_id: strip_id.clone(),
                    })?;
            Ok(StripReportPayload {
                kind: match entry.kind {
                    StripKind::Track => "track",
                    StripKind::Bus => "bus",
                },
                id: strip_id.clone(),
                device_ids: entry.device_ids.clone(),
                grand_boule_preview_targets: Vec::new(),
            })
        })
        .collect()
}

fn populate_grand_boule_preview_targets(
    registry: &GraphRegistry,
    reports: &mut [StripReportPayload],
) {
    let Some(incarnation) = registry.engine_incarnation() else {
        return;
    };
    for report in reports {
        report.grand_boule_preview_targets = report
            .device_ids
            .iter()
            .filter_map(|device_id| {
                let device = registry.devices.get(device_id)?;
                if device.strip_id != report.id
                    || device.builtin() != Some(BuiltinEffectType::GrandBoule)
                {
                    return None;
                }
                Some(GrandBoulePreviewTargetPayload {
                    device_id: device_id.clone(),
                    generation: grand_boule_preview_generation(
                        &incarnation,
                        device.native_effect_id,
                    ),
                })
            })
            .collect();
    }
}

/// The live report a plugin unload publishes only when its strip release was fenced.
pub(crate) fn live_strip_reports(
    registry: &GraphRegistry,
    strip_ids: &[String],
) -> Result<Vec<StripReportPayload>, GraphRefusal> {
    let mut reports = strip_reports(registry, strip_ids)?;
    populate_grand_boule_preview_targets(registry, &mut reports);
    Ok(reports)
}

fn detector_control_refusal(
    error: crate::host::native_bridge::PluginControlError<GraphRefusal>,
) -> GraphRefusal {
    match error {
        crate::host::native_bridge::PluginControlError::Operation(reason) => reason,
        _ => GraphRefusal::DetectorUnavailable,
    }
}

/// A VST3 activation is provisional until its detector graph fence can be queued.
struct Vst3DetectorAdmission<'a> {
    runtime: &'a SharedHostedPlugin,
    visit: ControlVisit<'a, HostedRuntime>,
    ui: &'a dyn UiThread,
    preparation: Option<PreparedVst3Detector>,
}

impl<'a> Vst3DetectorAdmission<'a> {
    fn begin(
        runtime: &'a SharedHostedPlugin,
        ui: &'a dyn UiThread,
        identity: Vst3LiveAudioPortId,
    ) -> Result<Self, GraphRefusal> {
        let visit = runtime
            .try_control_visit()
            .map_err(|_| GraphRefusal::DetectorUnavailable)?;
        let preparation = visit
            .on_ui_thread_within(
                ui,
                Duration::from_secs(2),
                Duration::from_secs(2),
                move |plugin| plugin.prepare_vst3_detector_input(identity),
            )
            .map_err(|_| GraphRefusal::DetectorUnavailable)?
            .map_err(|error| GraphRefusal::DetectorVst3Setup(error.to_string()))?
            .ok_or(GraphRefusal::DetectorPort)?;
        Ok(Self {
            runtime,
            visit,
            ui,
            preparation: Some(preparation),
        })
    }

    fn binding(&self) -> Result<DetectorPort, GraphRefusal> {
        self.runtime
            .ensure_public_control_allowed()
            .map_err(|_| GraphRefusal::DetectorStale)?;
        let identity = self
            .preparation
            .as_ref()
            .ok_or(GraphRefusal::DetectorStale)?
            .identity();
        self.visit
            .with_seam(Duration::from_millis(20), |plugin| {
                if !plugin.has_vst3_detector_input(identity) {
                    return Err(GraphRefusal::DetectorStale);
                }
                Ok(DetectorPort::Vst3 {
                    token: identity.token(),
                })
            })
            .map_err(detector_control_refusal)
    }

    fn accept(mut self) {
        self.preparation = None;
    }
}

impl Drop for Vst3DetectorAdmission<'_> {
    fn drop(&mut self) {
        let Some(preparation) = self.preparation.take() else {
            return;
        };
        let result = self.visit.on_ui_thread_within(
            self.ui,
            Duration::from_secs(2),
            Duration::from_secs(2),
            move |plugin| plugin.discard_vst3_detector_input(preparation),
        );
        match result {
            Ok(Ok(())) => {}
            Ok(Err(reason)) => eprintln!("[VST3] Could not restore programme after rejected detector setup: {reason}"),
            Err(reason) => eprintln!("[VST3] Could not reach the plugin to restore programme after rejected detector setup: {reason}"),
        }
    }
}

fn is_clap_aux_return_edit(command: &GraphCommandPayload) -> bool {
    matches!(
        command,
        GraphCommandPayload::ConnectClapAuxReturn { .. }
            | GraphCommandPayload::DisconnectClapAuxReturn { .. }
    )
}

fn is_detector_edit(command: &GraphCommandPayload) -> bool {
    matches!(
        command,
        GraphCommandPayload::ConnectClapDetector { .. }
            | GraphCommandPayload::DisconnectClapDetector { .. }
            | GraphCommandPayload::ConnectVst3Detector { .. }
            | GraphCommandPayload::DisconnectVst3Detector { .. }
    )
}

/// Map a whole batch. `registry` is the caller's working clone; on `Err`
/// nothing built here may be applied and the clone is discarded — including
/// the queue ledger, which is written back onto the clone only on success.
///
/// `hosted` is the hosted plugin instances a device may bind to, read once on
/// the control thread before the batch is mapped, under the law of the graph
/// the batch is for ([`HostedInstances`]): the live engine's own instances, or
/// the attached effects an offline render rebuilds. It comes back carrying the
/// instances an offline mapping bound.
///
/// `attached_crumbs` is the Crumbs instances the engine holds, and it comes
/// back carrying the ones this batch named ([`AttachedCrumbs`]). Kept apart
/// from `hosted` rather than merged into it: the two are
/// different id spaces — a hosted plugin's instance id against a Crumbs
/// device's own id — and a miss in each carries its own reason. It is empty for
/// every offline path: an offline render builds no Crumbs instance.
fn map_batch(
    batch: &GraphBatchPayload,
    registry: &mut GraphRegistry,
    samples: &TimelineSamplePool,
    sample_rate: f32,
    hosted: &mut HostedInstances,
    attached_crumbs: &mut AttachedCrumbs,
    levain_banks: &mut LevainBankStore,
) -> Result<MappedBatch, GraphRefusal> {
    if batch.schema_version != 1 && batch.schema_version != 2 {
        return Err(GraphRefusal::UnsupportedSchemaVersion {
            schema_version: batch.schema_version,
        });
    }
    let model_inputs = native_grinder_inputs(batch)?;
    if !model_inputs.is_empty() && batch.schema_version != 2 {
        return Err(GraphRefusal::NamRequiresSchemaVersion2);
    }
    if batch.commands.len() > MAX_BATCH_COMMANDS {
        return Err(GraphRefusal::BatchTooLarge {
            commands: batch.commands.len(),
        });
    }

    if let Some(lease) = &batch.timeline_lease {
        let owner = samples
            .timeline_lease_owner(lease)
            .map_err(GraphRefusal::TimelineMaterial)?;
        if !batch.replace_topology
            && registry
                .timeline_owner
                .as_deref()
                .is_some_and(|current| current != owner)
        {
            return Err(GraphRefusal::TimelineOwnedElsewhere);
        }
    } else if samples.residency.fenced() {
        return Err(GraphRefusal::TimelineLeaseRequired);
    }
    let mut ops = Vec::new();
    // A replacing batch tears the previous topology down inside its own fence,
    // so the swap is one step for the audio thread: no block renders the old
    // graph beside the new one, and none renders neither. The ledger is seeded
    // after the teardown because the teardown clears it.
    if batch.replace_topology {
        ops.extend(registry.take_topology_down());
    }
    if let Some(lease) = &batch.timeline_lease {
        registry.timeline_owner = Some(
            samples
                .timeline_lease_owner(lease)
                .map_err(GraphRefusal::TimelineMaterial)?
                .into(),
        );
    }
    let mut touched: Vec<String> = Vec::new();
    let mut refusals: Vec<(usize, GraphRefusal)> = Vec::new();
    let mut budgets = QueueBudgets::seeded_from(registry);

    let mut playing = false;
    for (index, command) in batch.commands.iter().enumerate() {
        if let GraphCommandPayload::SetTransport { playing: next, .. } = command {
            playing = *next;
        }
        if playing && is_detector_edit(command) {
            refusals.push((index, GraphRefusal::DetectorRequiresStopped));
            continue;
        }
        if let Err(reason) = map_command(
            command,
            registry,
            samples,
            batch.timeline_lease.as_deref(),
            MapEnv {
                sample_rate,
                hosted: &mut *hosted,
                attached_crumbs: &mut *attached_crumbs,
                levain_banks: &mut *levain_banks,
                ops: &mut ops,
            },
            &mut budgets,
            &mut touched,
        ) {
            refusals.push((index, reason));
        }
    }

    if !refusals.is_empty() {
        return Err(GraphRefusal::Commands(refusals));
    }

    registry.validate_detector_arrival()?;

    registry.automation_pending = budgets.automation;
    registry.device_param_pending = budgets.device_params;
    // The fence horizon advances with the ledger it numbers. `registry` is
    // the caller's working clone: a batch that maps but is never sent (a
    // refused push, an offline mapping) discards the clone and the count
    // with it, so a committed registry's count is exactly the fences the
    // engine has been handed.
    registry.batches_sent += 1;

    // The reports are a final pass over the post-batch registry: what each
    // touched strip's chain really holds after everything applied, never an
    // echo of any one command's request.
    let reports = strip_reports(registry, &touched)?;
    Ok(MappedBatch { ops, reports })
}

fn resolve_route_target(
    registry: &GraphRegistry,
    target: &RouteTargetPayload,
) -> Result<StripOutput, GraphRefusal> {
    let strip_id = match target {
        RouteTargetPayload::Master => return Ok(StripOutput::Master),
        RouteTargetPayload::Bus { bus_id } => bus_id,
        RouteTargetPayload::Track { track_id } => track_id,
    };
    // One strip id space: what matters is which registry entry holds the id,
    // not which kind the caller believed it was.
    let entry = registry
        .strips
        .get(strip_id)
        .ok_or_else(|| GraphRefusal::RouteTargetUnknown {
            strip_id: strip_id.clone(),
        })?;
    Ok(match entry.kind {
        StripKind::Track => StripOutput::Track(entry.native_id),
        StripKind::Bus => StripOutput::Bus(entry.native_id),
    })
}

const fn route_target_for(output: StripOutput) -> RouteTarget {
    match output {
        StripOutput::Master => RouteTarget::Master,
        StripOutput::Track(native_id) => RouteTarget::Track(native_id),
        StripOutput::Bus(native_id) => RouteTarget::Bus(native_id),
    }
}

fn connect_clap_aux_return(
    source_track_id: &str,
    bus_id: &str,
    source: &ClapAuxSourcePayload,
    registry: &GraphRegistry,
    hosted: &HostedInstances,
) -> Result<ClapAuxReturnRoutes, GraphRefusal> {
    let track = registry
        .strips
        .get(source_track_id)
        .filter(|track| track.kind == StripKind::Track && track.contributes_audio)
        .ok_or(GraphRefusal::ClapAuxEndpoint)?;
    let bus = registry
        .strips
        .get(bus_id)
        .filter(|bus| bus.kind == StripKind::Bus)
        .ok_or(GraphRefusal::ClapAuxEndpoint)?;
    let device = registry
        .devices
        .get(&source.device_id)
        .filter(|device| {
            device.strip_id == source_track_id && device.origin == DeviceOrigin::Hosted
        })
        .ok_or(GraphRefusal::ClapAuxEndpoint)?;
    let instance = hosted
        .instances
        .get(&source.instance_id)
        .filter(|instance| {
            instance.device.engine_plugin_id == device.native_effect_id
                && instance.device.chain_kind == DeviceKind::Generator
        })
        .ok_or(GraphRefusal::ClapAuxUnavailable)?;
    let runtime = instance
        .live_runtime
        .upgrade()
        .ok_or(GraphRefusal::ClapAuxUnavailable)?;
    let binding = runtime
        .try_with_control(Duration::from_millis(20), |plugin| {
            plugin
                .resolve_clap_aux_output(source.port_id)
                .filter(|binding| binding.layout.to_string() == source.layout_witness)
                .ok_or(GraphRefusal::ClapAuxUnavailable)
        })
        .map_err(|_| GraphRefusal::ClapAuxUnavailable)?;

    let candidate = ClapAuxReturnRoute {
        source_track_id: track.native_id,
        source_effect_id: device.native_effect_id,
        bus_id: bus.native_id,
        port_id: source.port_id,
        layout: binding.layout,
        channels: binding.channels,
    };
    let mut routes = registry.clap_aux_returns;
    let destination = routes
        .iter()
        .position(|route| route.is_some_and(|route| route.bus_id == candidate.bus_id))
        .or_else(|| routes.iter().position(Option::is_none))
        .ok_or(GraphRefusal::ClapAuxCapacity)?;
    for route in routes
        .iter()
        .flatten()
        .filter(|route| route.bus_id != candidate.bus_id)
    {
        if !candidate.shares_instrument_with(*route) {
            return Err(GraphRefusal::ClapAuxCommonInstrument);
        }
        if !candidate.has_distinct_destination_and_port(*route) {
            return Err(GraphRefusal::ClapAuxDuplicatePort);
        }
    }
    if registry.would_cycle(track, bus.route_target()) {
        return Err(GraphRefusal::ClosesCycle {
            command: "connect-clap-aux-return",
            strip_id: source_track_id.to_owned(),
        });
    }
    routes[destination] = Some(candidate);
    Ok(routes)
}

fn connect_detector(
    source_strip_id: &str,
    source_channel: DetectorChannelPayload,
    target: DetectorTarget,
    registry: &mut GraphRegistry,
    hosted: &HostedInstances,
    ops: &mut Vec<GraphCommand>,
) -> Result<(), GraphRefusal> {
    if registry.detector_route.is_some() {
        return Err(GraphRefusal::DetectorDuplicate);
    }
    let source = registry
        .strips
        .get(source_strip_id)
        .ok_or(GraphRefusal::DetectorEndpoint)?;
    let device = registry
        .devices
        .get(&target.device_id)
        .ok_or(GraphRefusal::DetectorEndpoint)?;
    if device.origin != DeviceOrigin::Hosted || device.native_effect_id != target.engine_plugin_id {
        return Err(GraphRefusal::DetectorStale);
    }
    let destination = registry
        .strips
        .get(&device.strip_id)
        .ok_or(GraphRefusal::DetectorEndpoint)?;
    let destination_route = destination.route_target();
    if registry.would_cycle(source, destination_route) {
        return Err(GraphRefusal::ClosesCycle {
            command: match target.port {
                DetectorEndpointPort::Clap(_) => "connect-clap-detector",
                DetectorEndpointPort::Vst3(_) => "connect-vst3-detector",
            },
            strip_id: source_strip_id.to_owned(),
        });
    }
    let port = hosted.map_detector(&target)?;
    let source_route = source.route_target();
    registry.detector_route = Some(AdmittedDetectorRoute {
        source_strip_id: source_strip_id.to_owned(),
        target: target.clone(),
    });
    if let Err(reason) = registry.validate_detector_arrival() {
        registry.detector_route = None;
        return Err(reason);
    }
    ops.push(GraphCommand::SetDetectorRoute(Some(DetectorRoute {
        source: route_target_for(source_route),
        source_channel: match source_channel {
            DetectorChannelPayload::Left => DetectorSourceChannel::Left,
            DetectorChannelPayload::Right => DetectorSourceChannel::Right,
        },
        target: route_target_for(destination_route),
        effect_id: target.engine_plugin_id,
        port,
    })));
    Ok(())
}

fn disconnect_detector(
    target: DetectorTarget,
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
) -> Result<(), GraphRefusal> {
    if !registry
        .detector_route
        .as_ref()
        .is_some_and(|route| route.target == target)
    {
        return Err(GraphRefusal::DetectorStale);
    }
    registry.detector_route = None;
    ops.push(GraphCommand::SetDetectorRoute(None));
    Ok(())
}

#[allow(clippy::too_many_lines)]
fn map_command(
    command: &GraphCommandPayload,
    registry: &mut GraphRegistry,
    samples: &TimelineSamplePool,
    timeline_lease: Option<&str>,
    env: MapEnv<'_>,
    budgets: &mut QueueBudgets,
    touched: &mut Vec<String>,
) -> Result<(), GraphRefusal> {
    let MapEnv {
        sample_rate,
        hosted,
        attached_crumbs,
        levain_banks,
        ops,
    } = env;
    match command {
        GraphCommandPayload::CreateTrackStrip {
            track_id,
            name: _,
            state,
            devices,
            honor_muted,
            contributes_audio,
        } => {
            if registry.strips.contains_key(track_id) {
                return Err(GraphRefusal::StripExists {
                    command: "create-track-strip",
                    strip_id: track_id.clone(),
                });
            }
            if registry.track_count == MAX_TIMELINE_TRACKS {
                return Err(GraphRefusal::TrackCapacity);
            }
            let vca = finite(state.vca_multiplier, "vcaMultiplier")? as f32;
            if vca < 0.0 {
                return Err(GraphRefusal::NegativeVcaMultiplier {
                    command: "create-track-strip",
                });
            }
            let gain = fader_gain(state.gain, vca)?;
            let pan = pan_position(state.pan)?;
            let native_id = registry.allocate_node_id();

            ops.push(GraphCommand::AddTrack(
                TimelineTrack::new_with_initial_gates(
                    native_id,
                    InitialStripGates {
                        muted: *honor_muted && state.muted,
                        solo_gated: state.solo_gated,
                    },
                ),
            ));
            push_automation(
                AutomationTarget::TrackGain(native_id),
                immediate_write(gain),
                budgets,
                ops,
            )?;
            if pan != 0.0 {
                push_automation(
                    AutomationTarget::TrackPan(native_id),
                    immediate_write(pan),
                    budgets,
                    ops,
                )?;
            }

            let mut built_device_ids = Vec::new();
            let mut chain_index = 0usize;
            for device in devices {
                let Some(mapped) = map_device(
                    device,
                    registry,
                    *contributes_audio,
                    MapEnv {
                        sample_rate,
                        hosted: &mut *hosted,
                        attached_crumbs: &mut *attached_crumbs,
                        levain_banks: &mut *levain_banks,
                        ops: &mut *ops,
                    },
                )?
                else {
                    continue;
                };
                ops.push(insert_device_op(
                    StripKind::Track,
                    native_id,
                    ChainEntry {
                        effect_id: mapped.effect_id,
                        kind: mapped.chain_kind,
                    },
                    chain_index,
                ));
                registry.devices.insert(
                    device.id.clone(),
                    DeviceEntry {
                        native_effect_id: mapped.effect_id,
                        strip_id: track_id.clone(),
                        origin: mapped.origin,
                        scoring_telemetry: mapped.scoring_telemetry,
                    },
                );
                built_device_ids.push(device.id.clone());
                chain_index += 1;
            }
            if chain_index > MAX_TRACK_DEVICES {
                return Err(GraphRefusal::ChainExceeds {
                    command: "create-track-strip",
                    max: MAX_TRACK_DEVICES,
                });
            }

            registry.strips.insert(
                track_id.clone(),
                StripEntry {
                    native_id,
                    kind: StripKind::Track,
                    vca_multiplier: vca,
                    contributes_audio: *contributes_audio,
                    device_ids: built_device_ids,
                    clips: Arc::new(Vec::new()),
                    send_bus_ids: Vec::new(),
                    output: StripOutput::Master,
                },
            );
            registry.track_count += 1;
            touch(touched, track_id);
            Ok(())
        }

        GraphCommandPayload::CreateBusStrip {
            bus_id,
            name: _,
            state,
            devices,
            honor_muted,
            contributes_audio,
        } => {
            if registry.strips.contains_key(bus_id) {
                return Err(GraphRefusal::StripExists {
                    command: "create-bus-strip",
                    strip_id: bus_id.clone(),
                });
            }
            if registry.bus_count == MAX_TIMELINE_BUSES {
                return Err(GraphRefusal::BusCapacity);
            }
            let vca = finite(state.vca_multiplier, "vcaMultiplier")? as f32;
            if vca < 0.0 {
                return Err(GraphRefusal::NegativeVcaMultiplier {
                    command: "create-bus-strip",
                });
            }
            let gain = fader_gain(state.gain, vca)?;
            let pan = pan_position(state.pan)?;
            let native_id = registry.allocate_node_id();

            ops.push(GraphCommand::AddBus(TimelineBus::new_with_initial_gates(
                native_id,
                InitialStripGates {
                    muted: *honor_muted && state.muted,
                    solo_gated: state.solo_gated,
                },
            )));
            push_automation(
                AutomationTarget::BusGain(native_id),
                immediate_write(gain),
                budgets,
                ops,
            )?;
            if pan != 0.0 {
                push_automation(
                    AutomationTarget::BusPan(native_id),
                    immediate_write(pan),
                    budgets,
                    ops,
                )?;
            }

            let mut built_device_ids = Vec::new();
            let mut chain_index = 0usize;
            for device in devices {
                let Some(mapped) = map_device(
                    device,
                    registry,
                    *contributes_audio,
                    MapEnv {
                        sample_rate,
                        hosted: &mut *hosted,
                        attached_crumbs: &mut *attached_crumbs,
                        levain_banks: &mut *levain_banks,
                        ops: &mut *ops,
                    },
                )?
                else {
                    continue;
                };
                ops.push(insert_device_op(
                    StripKind::Bus,
                    native_id,
                    ChainEntry {
                        effect_id: mapped.effect_id,
                        kind: mapped.chain_kind,
                    },
                    chain_index,
                ));
                registry.devices.insert(
                    device.id.clone(),
                    DeviceEntry {
                        native_effect_id: mapped.effect_id,
                        strip_id: bus_id.clone(),
                        origin: mapped.origin,
                        scoring_telemetry: mapped.scoring_telemetry,
                    },
                );
                built_device_ids.push(device.id.clone());
                chain_index += 1;
            }
            if chain_index > MAX_BUS_DEVICES {
                return Err(GraphRefusal::ChainExceeds {
                    command: "create-bus-strip",
                    max: MAX_BUS_DEVICES,
                });
            }

            registry.strips.insert(
                bus_id.clone(),
                StripEntry {
                    native_id,
                    kind: StripKind::Bus,
                    vca_multiplier: vca,
                    contributes_audio: *contributes_audio,
                    device_ids: built_device_ids,
                    clips: Arc::new(Vec::new()),
                    send_bus_ids: Vec::new(),
                    output: StripOutput::Master,
                },
            );
            registry.bus_count += 1;
            touch(touched, bus_id);
            Ok(())
        }

        GraphCommandPayload::ConnectClapAuxReturn {
            source_track_id,
            bus_id,
            source,
        } => {
            if hosted.law == HostedBindingLaw::Offline {
                return Err(GraphRefusal::ClapAuxOffline);
            }
            let routes =
                connect_clap_aux_return(source_track_id, bus_id, source, registry, hosted)?;
            registry.clap_aux_returns = routes;
            ops.push(GraphCommand::SetClapAuxReturns(routes));
            Ok(())
        }

        GraphCommandPayload::DisconnectClapAuxReturn {
            bus_id,
            engine_incarnation,
        } => {
            if hosted.law == HostedBindingLaw::Offline {
                return Err(GraphRefusal::ClapAuxOffline);
            }
            let mut routes = registry.clap_aux_returns;
            match (bus_id, engine_incarnation) {
                (Some(bus_id), Some(expected)) => {
                    if registry.engine_incarnation().as_ref() != Some(expected) {
                        return Err(GraphRefusal::ClapAuxUnavailable);
                    }
                    let Some(native_id) = registry.bus_native_id(bus_id) else {
                        return Ok(());
                    };
                    for route in &mut routes {
                        if route.is_some_and(|route| route.bus_id == native_id) {
                            *route = None;
                        }
                    }
                }
                (None, None) if routes.iter().flatten().count() <= 1 => routes = [None; 2],
                _ => return Err(GraphRefusal::ClapAuxDisconnectScope),
            }
            registry.clap_aux_returns = routes;
            ops.push(GraphCommand::SetClapAuxReturns(routes));
            Ok(())
        }

        GraphCommandPayload::ConnectClapDetector {
            source_strip_id,
            source_channel,
            target,
        } => connect_detector(
            source_strip_id,
            *source_channel,
            target.into(),
            registry,
            hosted,
            ops,
        ),

        GraphCommandPayload::ConnectVst3Detector {
            source_strip_id,
            source_channel,
            target,
        } => {
            if hosted.law == HostedBindingLaw::Offline {
                return Err(GraphRefusal::DetectorOfflineVst3);
            }
            connect_detector(
                source_strip_id,
                *source_channel,
                target.into(),
                registry,
                hosted,
                ops,
            )
        }

        GraphCommandPayload::DisconnectClapDetector { target } => {
            disconnect_detector(target.into(), registry, ops)
        }

        GraphCommandPayload::DisconnectVst3Detector { target } => {
            if hosted.law == HostedBindingLaw::Offline {
                return Err(GraphRefusal::DetectorOfflineVst3);
            }
            disconnect_detector(target.into(), registry, ops)
        }

        GraphCommandPayload::SetTrackOutput { track_id, target } => {
            let output = resolve_route_target(registry, target)?;
            let strip = registry
                .strips
                .get(track_id)
                .ok_or_else(|| GraphRefusal::UnknownStrip {
                    command: "set-track-output",
                    strip_id: track_id.clone(),
                })?
                .clone();
            if registry.would_cycle(&strip, output) {
                return Err(GraphRefusal::ClosesCycle {
                    command: "set-track-output",
                    strip_id: track_id.clone(),
                });
            }
            let route = route_target_for(output);
            ops.push(match strip.kind {
                StripKind::Track => GraphCommand::SetTrackOutput(strip.native_id, route),
                StripKind::Bus => GraphCommand::SetBusOutput(strip.native_id, route),
            });
            registry
                .strips
                .get_mut(track_id)
                .ok_or_else(|| GraphRefusal::UnknownStrip {
                    command: "set-track-output",
                    strip_id: track_id.clone(),
                })?
                .output = output;
            Ok(())
        }

        GraphCommandPayload::SetTrackInputMonitoring { track_id, enabled } => {
            if !enabled && !registry.strips.contains_key(track_id) {
                return Ok(());
            }
            let strip = registry
                .strips
                .get(track_id)
                .filter(|strip| {
                    strip.kind == StripKind::Track && (!enabled || strip.contributes_audio)
                })
                .ok_or_else(|| GraphRefusal::InputMonitorNeedsCarriedTrack {
                    track_id: track_id.clone(),
                })?;
            let id = strip.native_id;
            if *enabled {
                registry.input_monitor_tracks.insert(id);
            } else {
                registry.input_monitor_tracks.remove(&id);
            }
            ops.push(GraphCommand::SetTrackInputMonitoring(id, *enabled));
            Ok(())
        }

        GraphCommandPayload::ReleaseTrackInputCarrier { track_id } => {
            if let Some(strip) = registry
                .strips
                .get_mut(track_id)
                .filter(|strip| strip.kind == StripKind::Track)
            {
                registry.input_monitor_tracks.remove(&strip.native_id);
                ops.push(GraphCommand::ReleaseTrackInputCarrier(strip.native_id));
                strip.contributes_audio = false;
            }
            Ok(())
        }

        GraphCommandPayload::AddSend {
            track_id,
            bus_id,
            tap,
            level,
        } => {
            let source =
                registry
                    .strips
                    .get(track_id)
                    .ok_or_else(|| GraphRefusal::UnknownStrip {
                        command: "add-send",
                        strip_id: track_id.clone(),
                    })?;
            if source.send_bus_ids.iter().any(|id| id == bus_id) {
                return Err(GraphRefusal::AlreadySends {
                    track_id: track_id.clone(),
                    bus_id: bus_id.clone(),
                });
            }
            if source.send_bus_ids.len() == MAX_TRACK_SENDS {
                return Err(GraphRefusal::SendCapacity {
                    track_id: track_id.clone(),
                });
            }
            let destination =
                registry
                    .strips
                    .get(bus_id)
                    .ok_or_else(|| GraphRefusal::UnknownBus {
                        command: "add-send",
                        bus_id: bus_id.clone(),
                    })?;
            if destination.kind != StripKind::Bus {
                return Err(GraphRefusal::SendTargetIsTrack {
                    bus_id: bus_id.clone(),
                });
            }
            if registry.would_cycle(source, StripOutput::Bus(destination.native_id)) {
                return Err(GraphRefusal::ClosesCycle {
                    command: "add-send",
                    strip_id: track_id.clone(),
                });
            }
            let source_kind = source.kind;
            let source_native = source.native_id;
            let bus_native = destination.native_id;
            let tap = match tap {
                SendTapPayload::PreFader => daw_engine::timeline::SendTap::PreFader,
                SendTapPayload::PostFader => daw_engine::timeline::SendTap::PostFader,
            };
            let level = send_level(*level)?;
            // Built here, on the control thread: the send's compensation ring
            // is heap, and the audio thread may not allocate it.
            let delay = Box::new(daw_engine::pdc::CompensationDelay::new(
                daw_engine::pdc::MAX_COMPENSATION_FRAMES,
            ));
            ops.push(match source_kind {
                StripKind::Track => GraphCommand::AddSend {
                    track_id: source_native,
                    bus_id: bus_native,
                    tap,
                    level,
                    delay,
                },
                StripKind::Bus => GraphCommand::AddBusSend {
                    source_bus_id: source_native,
                    bus_id: bus_native,
                    tap,
                    level,
                    delay,
                },
            });
            registry
                .strips
                .get_mut(track_id)
                .ok_or_else(|| GraphRefusal::UnknownStrip {
                    command: "add-send",
                    strip_id: track_id.clone(),
                })?
                .send_bus_ids
                .push(bus_id.clone());
            Ok(())
        }

        GraphCommandPayload::RemoveSend { track_id, bus_id } => {
            let source =
                registry
                    .strips
                    .get(track_id)
                    .ok_or_else(|| GraphRefusal::UnknownStrip {
                        command: "remove-send",
                        strip_id: track_id.clone(),
                    })?;
            if !source.send_bus_ids.iter().any(|id| id == bus_id) {
                return Err(GraphRefusal::NoSend {
                    command: "remove-send",
                    track_id: track_id.clone(),
                    bus_id: bus_id.clone(),
                });
            }
            let destination =
                registry
                    .strips
                    .get(bus_id)
                    .ok_or_else(|| GraphRefusal::UnknownBus {
                        command: "remove-send",
                        bus_id: bus_id.clone(),
                    })?;
            ops.push(match source.kind {
                StripKind::Track => GraphCommand::RemoveSend {
                    track_id: source.native_id,
                    bus_id: destination.native_id,
                },
                StripKind::Bus => GraphCommand::RemoveBusSend {
                    source_bus_id: source.native_id,
                    bus_id: destination.native_id,
                },
            });
            let source =
                registry
                    .strips
                    .get_mut(track_id)
                    .ok_or_else(|| GraphRefusal::UnknownStrip {
                        command: "remove-send",
                        strip_id: track_id.clone(),
                    })?;
            source.send_bus_ids.retain(|id| id != bus_id);
            Ok(())
        }

        GraphCommandPayload::InsertDevice {
            track_id,
            device,
            index,
        } => {
            let strip = registry
                .strips
                .get(track_id)
                .ok_or_else(|| GraphRefusal::UnknownStrip {
                    command: "insert-device",
                    strip_id: track_id.clone(),
                })?
                .clone();
            if strip.device_ids.len() == strip_device_capacity(strip.kind) {
                return Err(GraphRefusal::ChainAtCapacity {
                    track_id: track_id.clone(),
                });
            }
            // Touched before the degradation branch: a device that cannot
            // build on a non-contributing strip is omitted from the chain,
            // and the strip's report is exactly how that omission is
            // observable — the command never succeeds silently.
            touch(touched, track_id);
            let Some(mapped) = map_device(
                device,
                registry,
                strip.contributes_audio,
                MapEnv {
                    sample_rate,
                    hosted: &mut *hosted,
                    attached_crumbs: &mut *attached_crumbs,
                    levain_banks: &mut *levain_banks,
                    ops: &mut *ops,
                },
            )?
            else {
                return Ok(());
            };
            let insert_at = (*index as usize).min(strip.device_ids.len());
            ops.push(insert_device_op(
                strip.kind,
                strip.native_id,
                ChainEntry {
                    effect_id: mapped.effect_id,
                    kind: mapped.chain_kind,
                },
                insert_at,
            ));
            registry.devices.insert(
                device.id.clone(),
                DeviceEntry {
                    native_effect_id: mapped.effect_id,
                    strip_id: track_id.clone(),
                    origin: mapped.origin,
                    scoring_telemetry: mapped.scoring_telemetry,
                },
            );
            registry
                .strips
                .get_mut(track_id)
                .ok_or_else(|| GraphRefusal::UnknownStrip {
                    command: "insert-device",
                    strip_id: track_id.clone(),
                })?
                .device_ids
                .insert(insert_at, device.id.clone());
            Ok(())
        }

        GraphCommandPayload::RemoveDevice {
            track_id,
            device_id,
        } => {
            let strip = registry
                .strips
                .get(track_id)
                .ok_or_else(|| GraphRefusal::UnknownStrip {
                    command: "remove-device",
                    strip_id: track_id.clone(),
                })?
                .clone();
            // Touched before the device is even looked up, because the strip
            // report is what the caller resyncs its chain from and it is owed
            // whether or not an entry leaves here.
            touch(touched, track_id);
            let Some(device) = registry.devices.get(device_id).cloned() else {
                // Already absent, which is this command's desired state rather
                // than a fault. Two producers race for the same entry — the
                // live mirror's `remove-device` and the release
                // `unload_plugin` performs before it retires an instance — and
                // whichever arrives second must find the entry gone and still
                // succeed, or an ordinary plugin delete refuses a whole batch.
                return Ok(());
            };
            if device.strip_id != *track_id {
                // A wrong-strip command, not an already-satisfied one: the
                // device exists and this batch is addressing it on a chain it
                // is not on.
                return Err(GraphRefusal::DeviceNotOnStrip {
                    command: "remove-device",
                    device_id: device_id.clone(),
                    strip_id: track_id.clone(),
                });
            }
            ops.push(remove_device_op(strip.kind, strip.native_id, &device));
            registry.devices.remove(device_id);
            registry.clear_detector_for_effect(device.native_effect_id);
            registry.clear_clap_aux_return_for_effect(device.native_effect_id);
            // A retirement takes the device's `DeviceParamQueue` with it,
            // pending changes and all, and graph effect ids are never reused
            // (the allocator is monotonic) — so the ledger's window for this
            // effect is exactly gone, not guessed gone. That holds whichever
            // kind of body the device was: a hosted plugin's stamps are charged
            // against the same per-effect window and leave with the same
            // retirement.
            budgets.device_params.remove(&device.native_effect_id);
            registry
                .strips
                .get_mut(track_id)
                .ok_or_else(|| GraphRefusal::UnknownStrip {
                    command: "remove-device",
                    strip_id: track_id.clone(),
                })?
                .device_ids
                .retain(|id| id != device_id);
            Ok(())
        }

        GraphCommandPayload::WriteParameter { target, write } => {
            map_parameter_write(target, write, registry, sample_rate, budgets, ops)
        }

        GraphCommandPayload::SetStripVcaMultiplier {
            track_id,
            multiplier,
        } => {
            let value = finite(*multiplier, "set-strip-vca-multiplier multiplier")?;
            if value < 0.0 || value > f32::MAX as f64 {
                return Err(GraphRefusal::VcaMultiplierRange);
            }
            let strip =
                registry
                    .strips
                    .get_mut(track_id)
                    .ok_or_else(|| GraphRefusal::UnknownStrip {
                        command: "set-strip-vca-multiplier",
                        strip_id: track_id.clone(),
                    })?;
            // The following raw fader replay maps through this working value.
            // No callback operation is needed until that replay is admitted.
            strip.vca_multiplier = value as f32;
            Ok(())
        }

        GraphCommandPayload::WriteDeviceParameter { target, write } => {
            let DeviceParameterTargetPayload::DeviceParameter {
                track_id,
                device_id,
                parameter_id,
            } = target;
            let device =
                registry
                    .devices
                    .get(device_id)
                    .ok_or_else(|| GraphRefusal::UnknownDevice {
                        command: "write-device-parameter",
                        device_id: device_id.clone(),
                    })?;
            if device.strip_id != *track_id {
                return Err(GraphRefusal::DeviceNotOnStrip {
                    command: "write-device-parameter",
                    device_id: device_id.clone(),
                    strip_id: track_id.clone(),
                });
            }
            let normalized_proof_step = if device.builtin() == Some(BuiltinEffectType::Proof) {
                let time = match write {
                    DeviceParameterWritePayload::Step { time, .. }
                    | DeviceParameterWritePayload::Hold { time } => time,
                };
                seconds_to_frames(*time, sample_rate, "write-device-parameter time")?;
                match write {
                    DeviceParameterWritePayload::Step { value, time } => {
                        let values = HashMap::from([(parameter_id.clone(), *value)]);
                        let writes = proof_parameter_writes(&values, false, device_id)?;
                        let Some((_, value)) = writes.first() else {
                            return Ok(());
                        };
                        Some(DeviceParameterWritePayload::Step {
                            value: f64::from(*value),
                            time: *time,
                        })
                    }
                    DeviceParameterWritePayload::Hold { .. } => {
                        // Hold has no value to normalize. Metadata and graph bypass
                        // have no DSP queue; every other canonical name shares the
                        // typed target and cancellation route below.
                        if proof_parameters::is_project_metadata(parameter_id)
                            || parameter_id == "bypass"
                        {
                            return Ok(());
                        }
                        None
                    }
                }
            } else {
                None
            };
            let write = normalized_proof_step.as_ref().unwrap_or(write);
            // The address a stamp carries is decided by what the device is, not
            // by the name it was written under: a built-in's parameters are the
            // vocabulary its own body answers to, and a hosted plugin's are the
            // plugin's own numeric ids, which only the plugin can resolve.
            let param = match device.builtin() {
                None => DeviceParamTarget::Hosted {
                    id: hosted_parameter_id(parameter_id)?,
                },
                Some(BuiltinEffectType::StockFilter) if parameter_id == "filter_type" => {
                    return Err(GraphRefusal::NoNativeAddress {
                        parameter_id: parameter_id.clone(),
                    });
                }
                Some(builtin) => DeviceParamTarget::Builtin(
                    builtin_parameter(builtin, parameter_id, device_id).map_err(|_| {
                        GraphRefusal::NoNativeAddress {
                            parameter_id: parameter_id.clone(),
                        }
                    })?,
                ),
            };
            let effect_id = device.native_effect_id;
            match write {
                DeviceParameterWritePayload::Hold { time } => {
                    let at_frame =
                        seconds_to_frames(*time, sample_rate, "write-device-parameter time")?;
                    budgets.hold_device_param(effect_id, param, at_frame);
                    ops.push(GraphCommand::HoldDeviceParam {
                        effect_id,
                        param,
                        at_frame,
                    });
                }
                DeviceParameterWritePayload::Step { value, time } => {
                    let at_frame =
                        seconds_to_frames(*time, sample_rate, "write-device-parameter time")?;
                    let value = finite(*value, "write-device-parameter value")?;
                    let value = normalized_builtin_parameter_value(
                        device.builtin(),
                        parameter_id,
                        device_id,
                        value,
                    )?;
                    budgets
                        .charge_device_param(effect_id, param, at_frame)
                        .map_err(|reason| {
                            GraphRefusal::with_command("write-device-parameter", reason)
                        })?;
                    ops.push(GraphCommand::AutomateDeviceParam {
                        effect_id,
                        param,
                        value,
                        at_frame,
                    });
                }
            }
            Ok(())
        }

        GraphCommandPayload::SetGrinderModel {
            track_id,
            device_id,
            request_id: _,
            model_json: _,
            values,
            reset_parameter_ids,
        } => {
            let device = registry
                .devices
                .get(device_id)
                .ok_or(GraphRefusal::GrinderModelUnknownDevice)?;
            if device.strip_id != *track_id || device.builtin() != Some(BuiltinEffectType::Grinder)
            {
                return Err(GraphRefusal::GrinderModelTargetMismatch);
            }
            let effect_id = device.native_effect_id;
            let resets = match reset_parameter_ids {
                Some(ids) => admit_grinder_preset_parameters(values, ids, device_id, budgets)?,
                None => {
                    budgets
                        .charge_immediate_device_parameters(values.len())
                        .map_err(|reason| {
                            GraphRefusal::with_command("set-device-parameters", reason)
                        })?;
                    Box::default()
                }
            };
            let mut parameters =
                immediate_device_parameters(BuiltinEffectType::Grinder, values, device_id)?;
            if reset_parameter_ids.is_some() {
                // Profile controls follow the base neural tier and precede the source selector.
                parameters.sort_by_key(|(param, _)| grinder_preset_parameter_phase(param));
            }
            let request = next_native_nam_request()?;
            ops.push(GraphCommand::SetGrinderModel {
                effect_id,
                update: Box::new(GrinderModelUpdate {
                    admission: NativeGrinderModelRequest {
                        model: None,
                        authority: Arc::new(AtomicU64::new(request)),
                        request,
                        applied: Arc::new(AtomicBool::new(false)),
                    },
                    parameters: parameters.into_boxed_slice(),
                    reset_parameter_ids: resets,
                }),
            });
            Ok(())
        }

        GraphCommandPayload::SetDeviceParameters {
            track_id,
            device_id,
            values,
        } => {
            let device =
                registry
                    .devices
                    .get(device_id)
                    .ok_or_else(|| GraphRefusal::UnknownDevice {
                        command: "set-device-parameters",
                        device_id: device_id.clone(),
                    })?;
            if device.strip_id != *track_id {
                return Err(GraphRefusal::DeviceNotOnStrip {
                    command: "set-device-parameters",
                    device_id: device_id.clone(),
                    strip_id: track_id.clone(),
                });
            }
            let Some(builtin) = device.builtin() else {
                return Err(GraphRefusal::HostedParametersElsewhere {
                    device_id: device_id.clone(),
                });
            };
            // Charged against both the per-record ceiling and the running
            // batch total before any key is resolved: a batch admits many
            // such records, and the per-record ceiling alone does not bound
            // how many of them one batch may carry (see
            // `MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH`).
            budgets
                .charge_immediate_device_parameters(values.len())
                .map_err(|reason| GraphRefusal::with_command("set-device-parameters", reason))?;
            let effect_id = device.native_effect_id;
            // No queue charge, unlike the stamped write above: these land on
            // the next drain rather than waiting in the device's
            // `DeviceParamQueue`, so there is no pending window for the ledger
            // to hold open and nothing for the progress echo to release. The
            // command ring is the only capacity they spend, and
            // `EngineHandle::send_graph_batch_with_headroom` sizes it to the
            // batch it is handed, one `SetParam` op per entry up to the
            // ceilings charged above.
            for (param, value) in immediate_device_parameters(builtin, values, device_id)? {
                ops.push(GraphCommand::SetParam(effect_id, param, value));
            }
            Ok(())
        }

        GraphCommandPayload::SetDeviceBypass {
            track_id,
            device_id,
            bypassed,
        } => {
            let device =
                registry
                    .devices
                    .get(device_id)
                    .ok_or_else(|| GraphRefusal::UnknownDevice {
                        command: "set-device-bypass",
                        device_id: device_id.clone(),
                    })?;
            if device.strip_id != *track_id {
                return Err(GraphRefusal::DeviceNotOnStrip {
                    command: "set-device-bypass",
                    device_id: device_id.clone(),
                    strip_id: track_id.clone(),
                });
            }
            // The chain-level bypass belongs to the graph for every device
            // whose bypass no other writer owns: the built-ins this registry
            // built, and the Crumbs samplers it splices — `set_crumbs_param`
            // carries a sampler's parameters and nothing else, so the chain is
            // the only writer of its bypass. A hosted plugin's own bypass state
            // is written by the plugin host's ordered control path, and a
            // second live writer here would race that order.
            if device.origin == DeviceOrigin::Hosted {
                return Err(GraphRefusal::HostedBypassElsewhere {
                    device_id: device_id.clone(),
                });
            }
            // No budget charge, unlike the stamped write above: a bypass lands
            // on the next drain and waits in no queue, so there is no pending
            // window for the ledger to hold open. Its only capacity is the
            // command ring, which `EngineHandle::send_graph_batch_with_headroom`
            // sizes to the batch it is handed, this arm's one op included.
            ops.push(GraphCommand::SetBypass(device.native_effect_id, *bypassed));
            Ok(())
        }

        GraphCommandPayload::SetDeviceModAssignments {
            track_id,
            device_id,
            assignments,
        } => {
            let device =
                registry
                    .devices
                    .get(device_id)
                    .ok_or_else(|| GraphRefusal::UnknownDevice {
                        command: "set-device-mod-assignments",
                        device_id: device_id.clone(),
                    })?;
            if device.strip_id != *track_id {
                return Err(GraphRefusal::DeviceNotOnStrip {
                    command: "set-device-mod-assignments",
                    device_id: device_id.clone(),
                    strip_id: track_id.clone(),
                });
            }
            if device.builtin() != Some(BuiltinEffectType::Bacteria) {
                return Err(GraphRefusal::NotBacteria {
                    device_id: device_id.clone(),
                });
            }
            if assignments.len() > MAX_BACTERIA_MOD_ASSIGNMENTS {
                return Err(GraphRefusal::ModAssignmentRowCeiling {
                    rows: assignments.len(),
                });
            }
            // Validated whole before any op is pushed, the same law
            // `map_device`'s construction-time check enforces: an out-of-range
            // row here would otherwise reach `BacteriaEngine::add_mod_assignment`
            // (`crates/daw-dsp/src/bacteria/engine.rs`), which drops it with a
            // bare `return`, leaving the engine holding a partial table under
            // an admitted batch.
            for row in assignments {
                if let Some(reason) =
                    bacteria_mod_assignment_route_refusal(row.source_id, row.target_param)
                {
                    return Err(GraphRefusal::with_command(
                        "set-device-mod-assignments",
                        GraphRefusal::for_device(device_id, reason),
                    ));
                }
            }
            // Charged the same way a `SetDeviceParameters` record's keys are:
            // one unit per row plus one for the clear this always issues,
            // before any row is resolved.
            budgets
                .charge_immediate_device_parameters(assignments.len() + 1)
                .map_err(|reason| {
                    GraphRefusal::with_command("set-device-mod-assignments", reason)
                })?;
            let effect_id = device.native_effect_id;
            ops.push(GraphCommand::ClearModAssignments(effect_id));
            for row in assignments {
                let amount = finite(row.amount as f64, "set-device-mod-assignments amount")? as f32;
                ops.push(GraphCommand::AddModAssignment {
                    effect_id,
                    source_id: row.source_id,
                    target_param: row.target_param,
                    amount,
                });
            }
            Ok(())
        }

        GraphCommandPayload::StartGrandBoulePreview {
            target,
            strike_id,
            note,
            velocity,
        } => {
            if midi_to_key(*note).is_none() {
                return Err(GraphRefusal::PreviewNoteOutOfRange);
            }
            let normalized_velocity = *velocity as f32;
            if !(0.0..=1.0).contains(velocity) || normalized_velocity == 0.0 {
                return Err(GraphRefusal::PreviewVelocityOutOfRange);
            }
            ops.push(GraphCommand::SendGrandBoulePreview(
                target.resolve(registry)?,
                GrandBoulePreviewEvent::Attack {
                    strike_id: *strike_id,
                    note: *note,
                    velocity: normalized_velocity,
                },
            ));
            Ok(())
        }
        GraphCommandPayload::ReleaseGrandBoulePreview { target, strike_id } => {
            ops.push(GraphCommand::SendGrandBoulePreview(
                target.resolve(registry)?,
                GrandBoulePreviewEvent::Release {
                    strike_id: *strike_id,
                },
            ));
            Ok(())
        }
        GraphCommandPayload::ScheduleMidi {
            track_id,
            device_id,
            probability_seed,
            notes,
        } => {
            let plugin_id = midi_device_plugin_id(registry, track_id, device_id, "schedule-midi")?;
            // The store's ceiling, checked here because the store can only
            // answer a batch past it with a refusal counted on the audio
            // thread. Exactly the ceiling fits; one more does not. The live
            // engine's store is the fixed live reserve; an offline render
            // sizes its stores from the batch, up to the offline ceiling.
            let ceiling = hosted.note_batch_ceiling();
            if notes.len() > ceiling {
                return Err(GraphRefusal::MidiNoteCeiling {
                    notes: notes.len(),
                    ceiling,
                });
            }
            let mut mapped = notes
                .iter()
                .map(|entry| match entry {
                    ScheduledMidiPayload::Note(note) => {
                        map_midi_note(note, *probability_seed, sample_rate)
                    }
                    ScheduledMidiPayload::Channel(message) => {
                        map_midi_channel_message(message, sample_rate)
                    }
                })
                .collect::<Result<Vec<_>, _>>()?;
            // The store refuses an unordered batch: sorting runs on the audio
            // thread only by allocating, so it belongs on this side of the ring
            // exactly as it does in `EngineHandle::schedule_midi_notes`. Stable,
            // so two notes written for one sample keep the order the producer
            // wrote them in — the only order it can express for that pair.
            mapped.sort_by_key(|note| note.at_frame);
            // No budget charge: budgets bound the parameter stamps a queue
            // holds, and scheduled MIDI is bounded by the store's own capacity
            // instead.
            ops.push(GraphCommand::ScheduleMidiNotes {
                plugin_id,
                notes: mapped.into_boxed_slice(),
            });
            Ok(())
        }

        GraphCommandPayload::SendMidiNote {
            track_id,
            device_id,
            note,
            velocity,
            channel,
            is_note_on,
        } => {
            let plugin_id = midi_device_plugin_id(registry, track_id, device_id, "send-midi-note")?;
            if *velocity > MAX_MIDI_VELOCITY {
                return Err(GraphRefusal::VelocityOutOfRange {
                    velocity: *velocity,
                });
            }
            check_note_address(*note, *channel, "send-midi-note")?;
            // No budget charge: budgets bound the parameter stamps a queue
            // holds, and a live note waits in no queue. Its only capacity is
            // the block-local MIDI buffer the engine drains every callback,
            // whose overflow the engine counts itself.
            ops.push(GraphCommand::SendMidiNote(
                plugin_id,
                MidiNoteEvent {
                    note: *note,
                    velocity: *velocity,
                    channel: *channel,
                    is_note_on: *is_note_on,
                    // The head of the next block: a live note names no frame to
                    // be stamped against.
                    frame_offset: 0,
                    // A live note always plays. Chance is arrangement material,
                    // and belongs to the notes a producer wrote.
                    probability_cutoff: PROBABILITY_CUTOFF_RANGE,
                    project_probability_seed: 0,
                    clip_id_hash: 0,
                    event_id_hash: 0,
                    absolute_occurrence_index: 0,
                    articulation_id: None,
                    message: MidiChannelMessage::Note,
                },
            ));
            Ok(())
        }

        GraphCommandPayload::SendMidiChannel {
            track_id,
            device_id,
            channel,
            message,
        } => {
            let plugin_id =
                hosted_device_plugin_id(registry, track_id, device_id, "send-midi-channel")?;
            let event = build_channel_event(*channel, *message, "send-midi-channel")?;
            // No budget charge, for the reason `send-midi-note` states.
            ops.push(GraphCommand::SendMidiNote(plugin_id, event));
            Ok(())
        }

        GraphCommandPayload::ChaseMidiChannel {
            track_id,
            device_id,
            channel,
            message,
        } => {
            let plugin_id =
                hosted_device_plugin_id(registry, track_id, device_id, "chase-midi-channel")?;
            let event = build_channel_event(*channel, *message, "chase-midi-channel")?;
            refuse_chased_channel_mode(&event, "chase-midi-channel")?;
            ops.push(GraphCommand::ChaseMidi(plugin_id, event));
            Ok(())
        }

        GraphCommandPayload::ReleaseLiveHolds(payload) => {
            let (channels, holds) = map_release_live_holds(payload)?;
            // No budget charge, for the reason `send-midi-note` states. It
            // names no strip or device either: live input reaches exactly one
            // target at a time and `send-midi-channel`, the only payload that
            // sets a live claim, has one producer, so every device's claims
            // are that input's.
            ops.push(GraphCommand::ReleaseLiveHolds { channels, holds });
            Ok(())
        }

        GraphCommandPayload::SendMidiControl {
            track_id,
            device_id,
            controller,
            value,
            channel,
        } => {
            let plugin_id =
                midi_device_plugin_id(registry, track_id, device_id, "send-midi-control")?;
            if *controller > MAX_MIDI_CONTROLLER {
                return Err(GraphRefusal::ControllerOutOfRange {
                    controller: *controller,
                });
            }
            if *value > MAX_MIDI_CONTROLLER_VALUE {
                return Err(GraphRefusal::ControllerValueOutOfRange { value: *value });
            }
            check_channel_address(*channel, "send-midi-control")?;
            // No budget charge, for the reason `send-midi-note` states and one
            // more: a controller waits in no queue at all. The engine applies
            // it to the instance on the drain rather than pushing it into the
            // block-local MIDI buffer, so it has no capacity to overflow.
            ops.push(GraphCommand::SendMidiControl(
                plugin_id,
                MidiControlEvent {
                    controller: *controller,
                    value: *value,
                    channel: *channel,
                },
            ));
            Ok(())
        }

        GraphCommandPayload::ClearMidi {
            track_id,
            device_id,
            from_time,
            to_time,
        } => {
            let plugin_id = midi_device_plugin_id(registry, track_id, device_id, "clear-midi")?;
            let from_frame = seconds_to_frames(*from_time, sample_rate, "clear-midi from time")?;
            let to_frame = match to_time {
                Some(to_time) => seconds_to_frames(*to_time, sample_rate, "clear-midi to time")?,
                // An absent end is the end of the store, so `0` with no end
                // clears it whole.
                None => u64::MAX,
            };
            if from_frame > to_frame {
                return Err(GraphRefusal::ClearWindowInverted {
                    from_frame,
                    to_frame,
                });
            }
            ops.push(GraphCommand::ClearMidiNotes {
                plugin_id,
                from_frame,
                to_frame,
            });
            Ok(())
        }

        GraphCommandPayload::ScheduleClip { playback } => map_schedule_clip(
            playback,
            registry,
            samples,
            timeline_lease,
            sample_rate,
            ops,
        ),

        GraphCommandPayload::ClearClips { track_id } => map_clear_clips(track_id, registry, ops),

        GraphCommandPayload::SetTransport {
            playing,
            position_seconds,
            locate,
        } => {
            // Validated whether or not it is used: a position this side cannot
            // put on the frame grid is malformed however the producer means it
            // to be read, and refusing only when the seek is wanted would let
            // one shape of the command carry a number the other refuses.
            let frame =
                seconds_to_frames(*position_seconds, sample_rate, "set-transport position")?;
            // Playback state lands before the locate: a play→stop edge holds
            // every parameter where the last rendered frame left it, and the
            // seek that follows then drops whatever the move made stale — the
            // same order the engine's own laws compose in. The write carries
            // only what the graph owns (the transport ownership law in the
            // module header): `is_playing` and the song position. Tempo and
            // time signature stay with `GraphCommand::SetTransport`, untouched.
            ops.push(GraphCommand::SetTransportPlayback {
                is_playing: *playing,
                song_pos_seconds: *position_seconds,
            });
            if *locate {
                ops.push(GraphCommand::SeekFrames(frame));
                // The ledger mirrors the locate it just queued: the engine's
                // seek drops every queued write stamped at or past the target.
                budgets.apply_seek(frame);
            }
            Ok(())
        }

        GraphCommandPayload::SetMonitorShadow { shadowed } => {
            // Nothing to validate and nothing to charge: the gate addresses no
            // strip, holds no stamp and queues no write. It is a mode the
            // callback reads at the device boundary.
            ops.push(GraphCommand::SetMonitorShadow(*shadowed));
            Ok(())
        }

        GraphCommandPayload::SetMasterGain { gain } => {
            // The fader law, minus the VCA the master has none of: the ceiling
            // is `fader_max_gain()` rather than unity, because the master
            // fader carries the same +6 dB of make-up gain a strip's does.
            let stored = finite(*gain, "set-master-gain gain")?;
            if stored < 0.0 {
                return Err(GraphRefusal::MasterGainNegative);
            }
            let value = (stored as f32).min(fader_max_gain());
            // No `touch`: the command names no strip, so there is no realized
            // chain for a report to observe. No `push_automation` either, and
            // not because the budget is being dodged — this is not an
            // automation write at all. It carries no frame and takes no slot in
            // any parameter's queue: the engine re-aims one smoother, which
            // holds a target rather than a schedule. Charging the automation
            // ledger for it would refuse batches the engine has room for.
            ops.push(GraphCommand::SetMasterGain {
                value,
                smoothing: master_gain_smoothing(sample_rate),
            });
            Ok(())
        }
    }
}

fn map_parameter_write(
    target: &StripParameterTargetPayload,
    write: &ParameterWritePayload,
    registry: &GraphRegistry,
    sample_rate: f32,
    budgets: &mut QueueBudgets,
    ops: &mut Vec<GraphCommand>,
) -> Result<(), GraphRefusal> {
    let strip_for = |strip_id: &String| {
        registry
            .strips
            .get(strip_id)
            .ok_or_else(|| GraphRefusal::UnknownStrip {
                command: "write-parameter",
                strip_id: strip_id.clone(),
            })
    };

    // The two gates are strip flags natively, not ramped parameters: only a
    // step is representable, and it lands at the block boundary the command
    // reaches. Anything else must refuse rather than glide a gate.
    let gate_step = |gate: &'static str| -> Result<bool, GraphRefusal> {
        match write {
            ParameterWritePayload::Step { value, .. } => Ok(finite(*value, gate)? < 0.5),
            _ => Err(GraphRefusal::GateWriteShapeUnsupported { gate }),
        }
    };

    type ValueLaw = fn(f64, &StripEntry) -> Result<f32, ValueRefusal>;
    let (strip, automation_target, value_law): (&StripEntry, AutomationTarget, ValueLaw) =
        match target {
            StripParameterTargetPayload::TrackMuteGate { track_id } => {
                let strip = strip_for(track_id)?;
                let closed = gate_step("track-mute-gate")?;
                match strip.kind {
                    StripKind::Track => {
                        ops.push(GraphCommand::SetTrackMute(strip.native_id, closed))
                    }
                    StripKind::Bus => ops.push(GraphCommand::SetBusMute(strip.native_id, closed)),
                }
                return Ok(());
            }
            StripParameterTargetPayload::TrackSoloGate { track_id } => {
                let strip = strip_for(track_id)?;
                let closed = gate_step("track-solo-gate")?;
                match strip.kind {
                    StripKind::Track => {
                        ops.push(GraphCommand::SetTrackSoloGate(strip.native_id, closed))
                    }
                    StripKind::Bus => {
                        ops.push(GraphCommand::SetBusSoloGate(strip.native_id, closed))
                    }
                }
                return Ok(());
            }
            StripParameterTargetPayload::TrackFader { track_id } => {
                let strip = strip_for(track_id)?;
                let target = match strip.kind {
                    StripKind::Track => AutomationTarget::TrackGain(strip.native_id),
                    StripKind::Bus => AutomationTarget::BusGain(strip.native_id),
                };
                (strip, target, |value, strip| {
                    fader_gain(value, strip.vca_multiplier)
                })
            }
            StripParameterTargetPayload::TrackPan { track_id } => {
                let strip = strip_for(track_id)?;
                let target = match strip.kind {
                    StripKind::Track => AutomationTarget::TrackPan(strip.native_id),
                    StripKind::Bus => AutomationTarget::BusPan(strip.native_id),
                };
                (strip, target, |value, _| pan_position(value))
            }
            StripParameterTargetPayload::TrackSendLevel { track_id, bus_id } => {
                let strip = strip_for(track_id)?;
                if !strip.send_bus_ids.iter().any(|id| id == bus_id) {
                    return Err(GraphRefusal::NoSend {
                        command: "write-parameter",
                        track_id: track_id.clone(),
                        bus_id: bus_id.clone(),
                    });
                }
                let destination =
                    registry
                        .strips
                        .get(bus_id)
                        .ok_or_else(|| GraphRefusal::UnknownBus {
                            command: "write-parameter",
                            bus_id: bus_id.clone(),
                        })?;
                let target = match strip.kind {
                    StripKind::Track => AutomationTarget::TrackSendLevel {
                        track_id: strip.native_id,
                        bus_id: destination.native_id,
                    },
                    StripKind::Bus => AutomationTarget::BusSendLevel {
                        source_bus_id: strip.native_id,
                        bus_id: destination.native_id,
                    },
                };
                (strip, target, |value, _| send_level(value))
            }
        };

    let automation_write = match write {
        ParameterWritePayload::RampTo {
            value,
            start_time,
            land_time,
        } => {
            let start = seconds_to_frames(*start_time, sample_rate, "ramp-to startTime")?;
            let land = seconds_to_frames(*land_time, sample_rate, "ramp-to landTime")?;
            if land < start {
                return Err(GraphRefusal::RampLandsBeforeStart);
            }
            AutomationWrite::Replace(AutomationEvent {
                at_frame: start,
                duration_frames: frames_u32(land - start, "ramp-to span")?,
                value: value_law(*value, strip)?,
                shape: RampShape::Linear,
            })
        }
        ParameterWritePayload::Smoothed { .. } => {
            return Err(GraphRefusal::SmoothedWriteUnsupported)
        }
        ParameterWritePayload::Step { value, time } => AutomationWrite::Append(AutomationEvent {
            at_frame: seconds_to_frames(*time, sample_rate, "step time")?,
            duration_frames: 0,
            value: value_law(*value, strip)?,
            shape: RampShape::Step,
        }),
        ParameterWritePayload::Hold { time } => AutomationWrite::Hold {
            at_frame: seconds_to_frames(*time, sample_rate, "hold time")?,
        },
    };

    push_automation(automation_target, automation_write, budgets, ops)
        .map_err(|reason| GraphRefusal::with_command("write-parameter", reason))
}

fn map_schedule_clip(
    playback: &ClipPlaybackPayload,
    registry: &mut GraphRegistry,
    samples: &TimelineSamplePool,
    timeline_lease: Option<&str>,
    sample_rate: f32,
    ops: &mut Vec<GraphCommand>,
) -> Result<(), GraphRefusal> {
    let unknown_strip = || GraphRefusal::UnknownStrip {
        command: "schedule-clip",
        strip_id: playback.track_id.clone(),
    };
    let strip = registry
        .strips
        .get(&playback.track_id)
        .ok_or_else(unknown_strip)?;
    if strip.kind == StripKind::Bus {
        return Err(GraphRefusal::ClipOnBus {
            track_id: playback.track_id.clone(),
        });
    }
    if strip.clips.len() == MAX_TRACK_CLIPS {
        return Err(GraphRefusal::ClipCapacity {
            track_id: playback.track_id.clone(),
        });
    }
    let native_track_id = strip.native_id;
    let (sample, material_identity) = samples
        .resolve_timeline_sample(
            timeline_lease,
            &playback.source.source_id,
            playback.source.material_version.as_deref(),
        )
        .map_err(GraphRefusal::TimelineMaterial)?;

    let rate = finite(playback.playback_rate, "playbackRate")?;
    if rate <= 0.0 {
        return Err(GraphRefusal::ClipRateNotPositive { rate });
    }
    // `ClipPlayback::playback_rate` is varispeed, not pitch-preserving stretch
    // (crates/daw-engine/src/timeline.rs, `ClipPlayback` doc): rate and pitch
    // move together, exactly what an `AudioBufferSourceNode` does on the Web
    // Audio legs (`scheduleAudioClips.ts`, `scheduleOfflineClipSource.ts`).
    // The user's rate and the material's own sample-rate conversion both read
    // as "source frames per rendered frame", so they compose by
    // multiplication into one field the engine already knows how to play.
    let effective_rate = (rate * f64::from(sample.sample_rate / sample_rate)) as f32;
    if !effective_rate.is_finite() || effective_rate <= 0.0 {
        return Err(GraphRefusal::ClipRateUnrenderable);
    }

    let gain = finite(playback.gain, "clip gain")?;
    if gain < 0.0 {
        return Err(GraphRefusal::ClipGainNegative);
    }

    let start_frame = seconds_to_frames(playback.start_time, sample_rate, "clip startTime")?;
    let length_frames = seconds_to_frames(
        playback.duration_seconds,
        sample_rate,
        "clip durationSeconds",
    )?;
    let source_offset_frames = seconds_to_frames(
        playback.source_offset_seconds,
        sample.sample_rate,
        "clip sourceOffsetSeconds",
    )?;

    let micro_fade_frames = frames_u32(
        seconds_to_frames(
            playback.fade.micro_fade_seconds,
            sample_rate,
            "microFadeSeconds",
        )?,
        "microFadeSeconds",
    )?;
    let fade_in_frames = match &playback.fade.fade_in {
        None => None,
        Some(FadeInPayload {
            reaches_full_at: None,
        }) => Some(0),
        Some(FadeInPayload {
            reaches_full_at: Some(at),
        }) => {
            let at = seconds_to_frames(*at, sample_rate, "fadeIn reachesFullAt")?;
            if at < start_frame {
                return Err(GraphRefusal::FadeInBeforeStart);
            }
            Some(frames_u32(at - start_frame, "fadeIn span")?)
        }
    };
    let clip_end_frame = start_frame.saturating_add(length_frames);
    let fade_out_frames = match &playback.fade.fade_out {
        None => None,
        Some(FadeOutPayload { begins_at: None }) => Some(0),
        Some(FadeOutPayload {
            begins_at: Some(at),
        }) => {
            let at = seconds_to_frames(*at, sample_rate, "fadeOut beginsAt")?;
            // A producer states the clip's end as one quantity of seconds; this
            // arm reconstructs it as two roundings, `round(start) +
            // round(length)`. The two disagree by exactly one frame whenever
            // both fractional parts sit below a half and still sum past it, so
            // a fade-out pinned to the end of its own clip lands one frame past
            // that reconstruction through arithmetic alone. One frame is the
            // widest that split can be, so absorb it and keep refusing anything
            // farther out, which is a fade genuinely outside its sound.
            if at > clip_end_frame.saturating_add(1) {
                return Err(GraphRefusal::FadeOutAfterEnd);
            }
            Some(frames_u32(
                clip_end_frame.saturating_sub(at),
                "fadeOut span",
            )?)
        }
    };

    let parent = ClipPlacement {
        start_frame,
        source_offset_frames,
        length_frames,
    };
    let windowed = match &playback.window {
        None => None,
        Some(window) => Some(windowed_placement(
            window,
            parent,
            playback.envelope.is_some(),
            sample_rate,
        )?),
    };
    let (placement, window) = windowed.unwrap_or((
        parent,
        ClipWindow {
            parent_offset: 0,
            parent_length: length_frames,
            closing_fade_frames: 0,
        },
    ));

    let scope = ClipPassScope::from(playback.pass_scope);
    let fade = ClipFade {
        fade_in_frames,
        fade_out_frames,
        micro_fade_frames,
    };
    let actual_playback = ClipPlayback {
        gain: gain as f32,
        fade,
        playback_rate: effective_rate,
    };
    let clip_id = registry.allocate_node_id();
    let realized = RealizedClip {
        id: clip_id,
        material: material_identity.cloned(),
        placement,
        window,
        fade: actual_playback.fade,
        scope,
        rate: actual_playback.playback_rate.to_bits(),
        gain: actual_playback.gain.to_bits(),
    };
    let clip = TimelineClip::new(
        clip_id,
        // Shared, never copied: a take comped into forty regions, or looped
        // across an arrangement, is forty clips over one allocation.
        Arc::clone(&sample.left),
        Arc::clone(&sample.right),
        placement,
        actual_playback,
    )
    .with_pass_scope(scope)
    .with_window(window)
    .ok_or(GraphRefusal::ClipWindowPastParent {
        to_frame: window.parent_offset.saturating_add(placement.length_frames),
        parent_length: window.parent_length,
    })?;
    ops.push(GraphCommand::AddClip(native_track_id, clip));
    Arc::make_mut(
        &mut registry
            .strips
            .get_mut(&playback.track_id)
            .ok_or_else(unknown_strip)?
            .clips,
    )
    .push(realized);
    Ok(())
}

/// One window frame as the whole engine frame it must already be. A frame
/// that is not finite, negative, fractional or past the frame range is a
/// producer defect, never something to round.
fn whole_window_frame(value: f64, field: &'static str) -> Result<u64, GraphRefusal> {
    // 2^64, the first value a `u64` frame cannot hold.
    const FRAME_RANGE_END: f64 = 18_446_744_073_709_551_616.0;
    if !value.is_finite() || value < 0.0 || value.fract() != 0.0 || value >= FRAME_RANGE_END {
        return Err(GraphRefusal::ClipWindowFrameInvalid { field, value });
    }
    Ok(value as u64)
}

/// Where a window of `parent` sounds and which stretch of it that is (#7610).
/// The parent keeps its own source entry, so the source, the fades and the
/// gain are all read at the window's position inside it.
fn windowed_placement(
    window: &ClipWindowPayload,
    parent: ClipPlacement,
    carries_envelope: bool,
    sample_rate: f32,
) -> Result<(ClipPlacement, ClipWindow), GraphRefusal> {
    if carries_envelope {
        return Err(GraphRefusal::ClipWindowWithEnvelope);
    }
    if window.sample_rate != f64::from(sample_rate) {
        return Err(GraphRefusal::ClipWindowSampleRate {
            window_rate: window.sample_rate,
            engine_rate: sample_rate,
        });
    }
    let from_frame = whole_window_frame(window.from_frame, "fromFrame")?;
    let to_frame = whole_window_frame(window.to_frame, "toFrame")?;
    let at_frame = whole_window_frame(window.at_frame, "atFrame")?;
    let closing_fade_frames = window
        .closing_fade_frames
        .map(|frames| whole_window_frame(frames, "closingFadeFrames"))
        .transpose()?
        .unwrap_or(0);
    if from_frame >= to_frame {
        return Err(GraphRefusal::ClipWindowEmpty {
            from_frame,
            to_frame,
        });
    }
    if to_frame > parent.length_frames {
        return Err(GraphRefusal::ClipWindowPastParent {
            to_frame,
            parent_length: parent.length_frames,
        });
    }
    let length_frames = to_frame - from_frame;
    if at_frame.checked_add(length_frames).is_none() {
        return Err(GraphRefusal::ClipWindowFrameInvalid {
            field: "atFrame",
            value: window.at_frame,
        });
    }
    Ok((
        ClipPlacement {
            start_frame: at_frame,
            source_offset_frames: parent.source_offset_frames,
            length_frames,
        },
        ClipWindow {
            parent_offset: from_frame,
            parent_length: parent.length_frames,
            closing_fade_frames,
        },
    ))
}

fn map_clear_clips(
    track_id: &str,
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
) -> Result<(), GraphRefusal> {
    let strip = registry
        .strips
        .get_mut(track_id)
        .ok_or_else(|| GraphRefusal::UnknownStrip {
            command: "clear-clips",
            strip_id: track_id.to_owned(),
        })?;
    // A bus holds no clips (`schedule-clip` refuses one), so clearing it
    // removes nothing.
    let native_track_id = strip.native_id;
    let clips = std::mem::take(&mut strip.clips);
    ops.extend(
        clips
            .iter()
            .map(|clip| GraphCommand::RemoveClip(native_track_id, clip.id)),
    );
    Ok(())
}

fn canonical_clip_replacement(batch: &GraphBatchPayload) -> Option<HashSet<&str>> {
    if batch.schema_version != 1
        || batch.timeline_lease.is_none()
        || batch.replace_topology
        || batch.commands.is_empty()
    {
        return None;
    }
    let mut strips = HashSet::new();
    let mut current = None;
    for command in &batch.commands {
        match command {
            GraphCommandPayload::ClearClips { track_id } => {
                if !strips.insert(track_id.as_str()) {
                    return None;
                }
                current = Some(track_id.as_str());
            }
            GraphCommandPayload::ScheduleClip { playback }
                if current == Some(playback.track_id.as_str()) => {}
            _ => return None,
        }
    }
    Some(strips)
}

// Mapping validated the placements; generation, material and ring admission still follow.
// Keep the empty fence and revision so the ledger and engine observe the same sequence.
fn elide_unchanged_clip_replacement(
    batch: &GraphBatchPayload,
    installed: &GraphRegistry,
    working: &mut GraphRegistry,
    mapped: &mut MappedBatch,
) {
    let Some(strips) = canonical_clip_replacement(batch) else {
        return;
    };
    let matches: Option<Vec<_>> = working
        .strips
        .iter_mut()
        .filter(|(id, _)| strips.contains(id.as_str()))
        .map(|(id, new)| {
            let old = installed.strips.get(id)?;
            if old.clips.len() != new.clips.len()
                || !old
                    .clips
                    .iter()
                    .zip(new.clips.iter())
                    .all(|(a, b)| a.identical(b))
            {
                return None;
            }
            Some((new, &old.clips))
        })
        .collect();
    let Some(matches) = matches else {
        return;
    };
    if matches.len() != strips.len() {
        return;
    }
    for (new, clips) in matches {
        new.clips = Arc::clone(clips);
    }
    working.next_node_id = installed.next_node_id;
    mapped.ops.clear();
}

// ── Command bodies ──────────────────────────────────────────────────────────

/// Frames per channel in a raw PCM payload, refusing shapes no schedule could
/// honour.
///
/// Shared with `commands::levain`, which takes bank material in exactly this
/// shape: the two populations of decoded PCM differ in what plays them, not in
/// what a well-formed payload is.
///
/// Ragged bytes are not frames. Zero frames refuse because the contract
/// (`AudioGraphClipSource`) forbids playing silence for a real source — a
/// 0-frame sample registered here would render a later `schedule-clip` as
/// exactly that. And a payload above the offline render ceiling refuses
/// because registration copies the material, so the ceiling on allocation is
/// the same one the renderer holds, applied per channel.
pub(crate) fn pcm_frame_count(pcm_len: usize, channels: usize) -> Result<usize, GraphRefusal> {
    let bytes_per_frame = 4 * channels;
    if !pcm_len.is_multiple_of(bytes_per_frame) {
        return Err(GraphRefusal::PcmNotWholeFrames { pcm_len, channels });
    }
    let frames = pcm_len / bytes_per_frame;
    if frames == 0 {
        return Err(GraphRefusal::PcmEmpty);
    }
    if frames > MAX_OFFLINE_RENDER_FRAMES {
        return Err(GraphRefusal::PcmTooLong { frames });
    }
    Ok(frames)
}

fn parse_batch(batch: Value) -> Result<GraphBatchPayload, GraphRefusal> {
    serde_json::from_value(batch).map_err(GraphRefusal::InvalidBatch)
}

/// What a live batch's correlation claims — the runtime revision it was
/// built against. `projectRevision` rides the same object but belongs to
/// project truth; the TS side owns comparing it, so it is not read here.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CorrelationClaims {
    app_revision: u64,
}

/// The batch law's race check (`AudioGraphBackend.ts`): a correlated batch
/// claims the live-engine revision it was built against, and a claim the
/// engine has moved past means the batch already lost — it refuses here,
/// before the graph changes. No correlation means "not correlated": the one
/// uncorrelated producer renders a snapshot no live document races, so there
/// is nothing to validate. A correlation that cannot be read is a refusal
/// too, never a silent skip — a claim this side cannot check must not pass
/// as checked.
fn validate_correlation(
    correlation: Option<&Value>,
    runtime_revision: u64,
) -> Result<(), GraphRefusal> {
    let Some(correlation) = correlation else {
        return Ok(());
    };
    let claims: CorrelationClaims =
        serde_json::from_value(correlation.clone()).map_err(GraphRefusal::CorrelationMalformed)?;
    if claims.app_revision != runtime_revision {
        return Err(GraphRefusal::CorrelationStale {
            app_revision: claims.app_revision,
            runtime_revision,
        });
    }
    Ok(())
}

fn result_json(payload: &GraphApplyResultPayload) -> Result<Value, GraphRefusal> {
    serde_json::to_value(payload).map_err(GraphRefusal::ResultNotSerialized)
}

/// Register decoded timeline material under the app's stable source id.
///
/// `pcm` is interleaved f32 little-endian; `channels` is 1 or 2. Registering
/// an id again replaces the material — the id names the decoded identity, and
/// project truth owns when that identity changes. Returns `{ "frames": n }`.
pub async fn register_timeline_sample(
    sample_id: String,
    sample_rate: f64,
    channels: u32,
    pcm: Vec<u8>,
    state: &AppState,
) -> Result<Value, String> {
    if state
        .timeline_samples
        .lock()
        .map_err(|e| e.to_string())?
        .residency
        .fenced()
    {
        return Err("register_timeline_sample requires a fenced material lease; use register_timeline_material".into());
    }
    if sample_id.is_empty() {
        return Err("Sample id must not be empty".to_string());
    }
    if !(sample_rate.is_finite() && sample_rate > 0.0) {
        return Err("Sample rate must be a positive, finite number".to_string());
    }
    let channels = match channels {
        1 | 2 => channels as usize,
        other => {
            return Err(format!(
                "Unsupported channel count {other} (mono or stereo)"
            ))
        }
    };
    let frames = pcm_frame_count(pcm.len(), channels).map_err(|refusal| refusal.to_string())?;
    let mut samples = state.timeline_samples.lock().map_err(|e| e.to_string())?;
    samples
        .admit_legacy_material(&sample_id, pcm.len())
        .map_err(|refusal| refusal.to_string())?;
    let bytes_per_frame = 4 * channels;
    // Collected straight into the shared channels every clip over this material
    // will hold, so registration allocates each one exactly once.
    let left: Arc<[f32]> = pcm
        .chunks_exact(bytes_per_frame)
        .map(|frame| f32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]))
        .collect();
    let right: Arc<[f32]> = if channels == 2 {
        pcm.chunks_exact(bytes_per_frame)
            .map(|frame| f32::from_le_bytes([frame[4], frame[5], frame[6], frame[7]]))
            .collect()
    } else {
        Arc::from([])
    };

    samples.insert(
        sample_id,
        TimelineSample {
            left,
            right,
            sample_rate: sample_rate as f32,
        },
    );
    Ok(serde_json::json!({ "frames": frames }))
}

/// Why a slot could not be filled: the mutex guarding it failed (a transport
/// fault the caller reports as an error), or the constructor refused (a result
/// the caller reports in its own vocabulary).
enum SlotStartFailure<E> {
    Lock(String),
    Start(E),
}

/// Fill `slot` if it is empty, running `start` with **no lock held**.
///
/// `start` here is `EngineHandle::new`, which spawns a device output stream
/// and waits on it — up to two five-second startup timeouts on a wedged
/// device. A mutex held across that wait parks every other claim on the engine
/// behind it, and the quit cascade claims the engine on the JS thread
/// (`shutdown.rs`), where parking also stops the shell's force-exit timer from
/// ever firing: a quit landing inside a slow bootstrap would hang the app for
/// as long as the bootstrap takes. So the lock is taken twice and briefly —
/// once to see whether anything is needed, once to install — and never across
/// the construction.
///
/// The window between the two is why the install re-checks rather than
/// assigning: single-boot is the property that matters, and it must not depend
/// on a caller's own serialization. A value that lost the race is dropped only
/// after the guard is released, because releasing a stream blocks exactly like
/// starting one.
fn start_into_empty_slot<T, E>(
    slot: &Mutex<Option<T>>,
    start: impl FnOnce() -> Result<T, E>,
) -> Result<(), SlotStartFailure<E>> {
    let lock_failure = |error: std::sync::PoisonError<_>| {
        SlotStartFailure::Lock(format!("Failed to lock: {error}"))
    };

    if slot.lock().map_err(lock_failure)?.is_some() {
        return Ok(());
    }
    let started = start().map_err(SlotStartFailure::Start)?;

    let mut guard = slot.lock().map_err(lock_failure)?;
    if guard.is_some() {
        drop(guard);
        return Ok(());
    }
    *guard = Some(started);
    Ok(())
}

/// Apply one `AudioGraphCommandBatch` to the live native engine.
///
/// Lazy bootstrap (#1984): the engine starts here, on the first batch, and a
/// machine where it cannot start gets a `rejected` result whose reason says
/// so — never a crash and never a silent no-op. The batch is validated whole
/// against the registry before anything is pushed.
///
/// The registry it is validated against outlives every batch, so a caller that
/// rebuilds a whole topology — every play does — sends a batch marked
/// `replaceTopology` and the previous one is torn down inside the same fence
/// ([`GraphRegistry::take_topology_down`]).
pub async fn apply_graph_commands(
    batch: Value,
    state: &AppState,
    crumbs: &CrumbsState,
) -> Result<Value, String> {
    let ui = crate::host::plugin_host_requests::registered_ui_thread();
    apply_live_batch(batch, state, crumbs, ui.as_deref())
        .await
        .map_err(|refusal| refusal.to_string())
}

pub(super) async fn apply_live_batch(
    batch: Value,
    state: &AppState,
    crumbs: &CrumbsState,
    detector_ui: Option<&dyn UiThread>,
) -> Result<Value, GraphRefusal> {
    // A batch that does not even deserialize is a refusal, not a transport
    // error: the contract's one failure vocabulary is the `rejected` result,
    // and a thrown error beside it would be a second vocabulary for the same
    // fact. The serde message is the reason.
    let batch = match parse_batch(batch) {
        Ok(batch) => batch,
        Err(reason) => return result_json(&GraphApplyResultPayload::rejected(reason.to_string())),
    };

    let has_aux_edit = batch.commands.iter().any(is_clap_aux_return_edit);
    if has_aux_edit && (batch.commands.len() != 1 || batch.replace_topology) {
        return result_json(&GraphApplyResultPayload::rejected(
            GraphRefusal::ClapAuxStandalone.to_string(),
        ));
    }

    let vst3_setup = batch.commands.iter().find_map(|command| match command {
        GraphCommandPayload::ConnectVst3Detector { target, .. } => Some(target),
        _ => None,
    });
    if vst3_setup.is_some() && (batch.commands.len() != 1 || batch.replace_topology) {
        return result_json(&GraphApplyResultPayload::rejected(
            GraphRefusal::DetectorVst3Standalone.to_string(),
        ));
    }
    // Ordinary batches can still prepare concurrently with each other. While
    // VST3 activation releases the graph locks for a UI-thread hop, a normal
    // graph writer (including Play) refuses promptly instead of racing it or
    // blocking the UI thread needed by the activation.
    let (_setup, _batch) = if vst3_setup.is_some() {
        let Ok(setup) = state.detector_setup.try_write() else {
            return result_json(&GraphApplyResultPayload::rejected(
                GraphRefusal::DetectorVst3Busy.to_string(),
            ));
        };
        (Some(setup), None)
    } else {
        let Ok(batch) = state.detector_setup.try_read() else {
            return result_json(&GraphApplyResultPayload::rejected(
                GraphRefusal::DetectorVst3Busy.to_string(),
            ));
        };
        (None, Some(batch))
    };

    let native_inputs = match native_grinder_inputs(&batch) {
        Ok(inputs) => inputs,
        Err(reason) => return result_json(&GraphApplyResultPayload::rejected(reason.to_string())),
    };
    if !native_inputs.is_empty() && batch.schema_version != 2 {
        return result_json(&GraphApplyResultPayload::rejected(
            "Native NAM payload requires schemaVersion 2".into(),
        ));
    }
    let native_transaction = if native_inputs.is_empty() {
        None
    } else {
        let bytes = native_inputs
            .iter()
            .map(|input| input.text.map_or(0, str::len))
            .sum();
        match NativeNamTransaction::begin(bytes, native_inputs.len()) {
            Ok(transaction) => Some(transaction),
            Err(reason) => {
                return result_json(&GraphApplyResultPayload::rejected(reason.to_string()))
            }
        }
    };
    // Bounded semantic preflight precedes every graph/engine critical section
    // and the full NAM parser. Bind the declared rate to the actual handle
    // again after lazy bootstrap, rather than resampling or substituting.
    let mut native_plans = Vec::with_capacity(native_inputs.len());
    for input in &native_inputs {
        let plan = match input.text {
            None => None,
            Some(text) => match NativeNamPlan::capture_rate(text)
                .and_then(|rate| NativeNamPlan::inspect(text, rate))
            {
                Ok(plan) => Some(plan),
                Err(reason) => {
                    return result_json(&GraphApplyResultPayload::rejected(reason.to_string()))
                }
            },
        };
        native_plans.push(plan);
    }

    // A rejected activation rolls back after the engine, registry and material
    // locks have dropped. The plugin control visit alone crosses the UI hop.
    let detector_runtime;
    let mut prepared_detector = None;
    let mut registry_guard = state
        .graph
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("graph registry", &error))?;

    // The race check runs before the lazy bootstrap: a batch that already
    // lost refuses before the graph changes, and a batch that cannot apply
    // must not be the one that starts an engine.
    if let Err(reason) =
        validate_correlation(batch.correlation.as_ref(), registry_guard.runtime_revision)
    {
        return result_json(&GraphApplyResultPayload::rejected(reason.to_string()));
    }

    let mut preview_count = 0;
    for target in grand_boule_preview_addresses(&batch.commands) {
        if let Err(reason) = target.resolve(&registry_guard) {
            return result_json(&GraphApplyResultPayload::rejected(reason.to_string()));
        }
        preview_count += 1;
    }
    let preview_only = preview_count > 0 && preview_count == batch.commands.len();

    {
        let samples = state
            .timeline_samples
            .lock()
            .map_err(|error| GraphRefusal::Poisoned {
                cause: error.to_string(),
            })?;
        if let Some(lease) = &batch.timeline_lease {
            if let Err(reason) = samples.timeline_lease_owner(lease) {
                return result_json(&GraphApplyResultPayload::rejected(reason.to_string()));
            }
        } else if samples.residency.fenced() {
            return result_json(&GraphApplyResultPayload::rejected(
                "Graph batch requires a timeline material lease".into(),
            ));
        }
    }

    if preview_count == 0 {
        if let Err(failure) = start_into_empty_slot(&state.engine, daw_engine::EngineHandle::new) {
            return match failure {
                SlotStartFailure::Lock(cause) => Err(GraphRefusal::LockPoisoned {
                    lock: "engine",
                    cause,
                }),
                SlotStartFailure::Start(error) => result_json(&GraphApplyResultPayload::rejected(
                    format!("engine-not-running: {error}"),
                )),
            };
        }
    }

    // An engine object existing is not the same as it rendering: a stalled
    // render callback leaves this slot filled with a handle nothing is
    // driving, and both the dormant-crumbs attach below and the batch that
    // follows would land on a ring nobody drains. Checked here, before the
    // attach takes the instance's fence and before anything is mapped or
    // pushed, so a stalled engine refuses cleanly with the instance still
    // `Dormant` rather than attaching it to a handle that will never render
    // it. `is_rendering` is the watchdog's own verdict (daw-engine issue
    // #3635) rather than an inference from the last error's *kind* — a
    // `DeviceChanged` reroute or a recovered WASAPI invalidation both leave
    // the callback running, so a batch against either must still be
    // admitted. Locked and dropped in its own scope so the attach below can
    // take its own lock on the engine.
    {
        let engine_guard = state
            .engine
            .lock()
            .map_err(|error| GraphRefusal::lock_poisoned("engine", &error))?;
        if let Some(engine) = engine_guard.as_ref() {
            if !engine.is_rendering() {
                let fault = match engine.output_stream_fault() {
                    Some(kind) => format!(" after reporting {kind:?}"),
                    None => String::new(),
                };
                return result_json(&GraphApplyResultPayload::rejected(
                    EngineNotRendering::StreamStalled { fault }.to_string(),
                ));
            }
        } else if preview_count > 0 {
            return result_json(&GraphApplyResultPayload::rejected(
                "engine-not-running: Grand Boule preview needs its live engine".into(),
            ));
        }
        // `None` here falls through to the later `engine_guard` below, whose
        // "engine was released while this batch was admitted" refusal
        // already covers the process shutting down between locks.
    }

    // An engine exists from here on, so this is where a crumbs instance
    // created before it ran takes its slot (#2265). Instances then engine —
    // the order every path holding both takes them in — and both released
    // before this batch claims the engine below. A crumbs refusal is that
    // instance's to carry, never this batch's: it stays dormant for the next
    // one. What this pass *did* take is reported by every answer below,
    // refusals included — the attach is a fact about this call, and an
    // instance it moved out of the dormant set is named by no later batch.
    // The registry guard already held above is passed straight through
    // (#3807): the attach's own fence must be numbered on this same registry,
    // ahead of `working`'s clone below, so the batch fence that follows
    // inherits the count in the order the two fences take on the ring — the
    // registration first, then the batch it precedes.
    let attached_crumbs_this_batch =
        match crumbs::attach_dormant_crumbs(crumbs, &mut registry_guard, &state.engine) {
            Ok(report) => {
                for (instance_id, reason) in report.refusals {
                    eprintln!(
                    "[Crumbs] instance '{instance_id}' could not attach to the engine: {reason}"
                );
                }
                report.attached
            }
            Err(error) => {
                eprintln!("[Crumbs] dormant instances could not be attached: {error}");
                Vec::new()
            }
        };

    // Read outside the engine lock, in the load path's order, and spent as both
    // the batch's reservation and the attach's limit.
    let dormant_plugin_count = state
        .plugins
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("plugins", &error))?
        .len();

    // The instances a device may bind to, read here because this is the last
    // point before the batch is mapped. `attach_dormant_plugins` runs after the
    // fence, for the reason stated there — only an `applied` payload can report
    // an attach — so an instance this batch's own admission takes is not in this
    // lookup and binds on the *next* batch instead. That one-batch lag is the
    // cost of never reporting an engine-owned plugin on a rejected result, and
    // the producer resends its topology on every play.
    let mut hosted = {
        let instances = state
            .engine_plugins
            .lock()
            .map_err(|error| GraphRefusal::lock_poisoned("engine plugins", &error))?;
        HostedInstances::snapshot(
            HostedBindingLaw::Engine,
            registry_guard.engine_incarnation(),
            &instances,
        )
    };

    // The Crumbs instances a device may be spliced onto, read here for the
    // same reason. Unlike hosted plugins, the attach that can add to this
    // lookup has already run above — so an instance this very batch took over
    // binds in this batch rather than waiting for the next one. A panel opened
    // before the first play therefore becomes audible on the batch that starts
    // the engine, with no silent block in between.
    let mut attached_crumbs = AttachedCrumbs::new(crumbs::attached_crumbs_instances(crumbs));

    let mut engine_guard = state
        .engine
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("engine", &error))?;
    // The engine is installed above and only the quit cascade releases one, so
    // an empty slot here means the process is shutting down under this batch.
    let Some(engine) = engine_guard.as_mut() else {
        return result_json(
            &GraphApplyResultPayload::rejected(
                "engine-not-running: the engine was released while this batch was admitted"
                    .to_string(),
            )
            .reporting_attached_crumbs(attached_crumbs.named_with(&attached_crumbs_this_batch)),
        );
    };

    // Admission opens by subtracting what the engine has proven landed since
    // the last batch: the queue ledger releases exactly the stamps the
    // progress echo covers, so a slow writer never fills a queue forever.
    let progress = engine.graph_progress_snapshot();
    registry_guard.release_landed(progress);

    // Lock order, here and in `map_graph_batch` and `render_graph_offline`:
    // timeline samples first, then levain banks. All three sites take both, and
    // a site that took them the other way round would deadlock against these.
    let samples = state
        .timeline_samples
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("timeline samples", &error))?;
    let mut levain_banks = state
        .levain_banks
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("levain banks", &error))?;

    let engine_id = engine.instance_id();
    let sample_rate = engine.sample_rate();
    let baseline_revision = registry_guard.runtime_revision;
    let baseline_fence = registry_guard.batches_sent;
    if !native_inputs.is_empty() && baseline_fence >= 9_007_199_254_740_991 {
        return result_json(&GraphApplyResultPayload::rejected(
            "Native NAM fence exceeds JSON safe integer range".into(),
        ));
    }
    // This snapshot pairs stopped state with the fence that published it.
    // An earlier queued Play is authoritative even before it reaches the callback.
    let has_detector_edit = batch.commands.iter().any(is_detector_edit);
    if has_detector_edit {
        let position = engine.transport_position_snapshot();
        if position.playing || position.batches_applied != baseline_fence {
            return result_json(&GraphApplyResultPayload::rejected(
                GraphRefusal::DetectorRequiresStopped.to_string(),
            ));
        }
    }
    if has_aux_edit {
        let position = engine.transport_position_snapshot();
        if position.playing || position.batches_applied != baseline_fence {
            return result_json(&GraphApplyResultPayload::rejected(
                GraphRefusal::ClapAuxRequiresStopped.to_string(),
            ));
        }
    }
    let correlation = batch.correlation.clone();
    let mut working = registry_guard.clone();
    let mut mapped = match map_batch(
        &batch,
        &mut working,
        &samples,
        engine.sample_rate(),
        &mut hosted,
        &mut attached_crumbs,
        &mut levain_banks,
    ) {
        Ok(mapped) => mapped,
        // Past the attach, so the refusal carries what the attach took: the
        // instance is engine-owned from here on whatever this batch answers.
        Err(reason) => {
            return result_json(
                &GraphApplyResultPayload::rejected(reason.to_string()).reporting_attached_crumbs(
                    attached_crumbs.named_with(&attached_crumbs_this_batch),
                ),
            )
        }
    };

    elide_unchanged_clip_replacement(&batch, &registry_guard, &mut working, &mut mapped);

    working.grinder_models.retain(|id, entry| {
        working
            .devices
            .get(id)
            .is_some_and(|device| device.native_effect_id == entry.effect)
    });
    drop(levain_banks);
    drop(samples);
    // A preview-only batch has nothing to prepare, so its lookup and fence
    // share the same guards. An unrelated batch cannot invalidate an exact
    // release to a Grand Boule it leaves in place.
    let native_receipts = if preview_only
        || has_aux_edit
        || (has_detector_edit && native_transaction.is_none() && vst3_setup.is_none())
    {
        Vec::new()
    } else {
        drop(engine_guard);
        drop(registry_guard);
        if let Some(target) = vst3_setup {
            let preparation_target = match hosted.detector_runtime(&target.into()) {
                Ok(runtime) => runtime,
                Err(reason) => {
                    return result_json(
                        &GraphApplyResultPayload::rejected(reason.to_string())
                            .reporting_attached_crumbs(
                                attached_crumbs.named_with(&attached_crumbs_this_batch),
                            ),
                    )
                }
            };
            detector_runtime = preparation_target;
            let preparation = detector_ui
                .ok_or(GraphRefusal::DetectorUnavailable)
                .and_then(|ui| {
                    Vst3DetectorAdmission::begin(&detector_runtime, ui, target.port_identity)
                });
            prepared_detector = match preparation {
                Ok(admission) => Some(admission),
                Err(reason) => {
                    return result_json(
                        &GraphApplyResultPayload::rejected(reason.to_string())
                            .reporting_attached_crumbs(
                                attached_crumbs.named_with(&attached_crumbs_this_batch),
                            ),
                    )
                }
            };
        }
        let receipts = match &native_transaction {
            None => Vec::new(),
            Some(transaction) => match prepare_native_grinders(
                &native_inputs,
                &native_plans,
                transaction,
                &mut mapped,
                &mut working,
                engine_id,
                sample_rate,
            ) {
                Ok(receipts) => receipts,
                Err(reason) => {
                    return result_json(&GraphApplyResultPayload::rejected(reason.to_string()))
                }
            },
        };
        #[cfg(test)]
        if !receipts.is_empty() {
            tests::pause_after_native_model_preparation(&receipts);
        }
        // A scalar batch, removal, engine restart or another producer can
        // advance while preparation runs. The check below guards publication.
        registry_guard = state
            .graph
            .lock()
            .map_err(|error| GraphRefusal::lock_poisoned("graph registry", &error))?;
        engine_guard = state
            .engine
            .lock()
            .map_err(|error| GraphRefusal::lock_poisoned("engine", &error))?;
        receipts
    };
    let Some(engine) = engine_guard.as_mut() else {
        return result_json(&GraphApplyResultPayload::rejected(
            "Native engine retired during model preparation".into(),
        ));
    };
    if engine.instance_id() != engine_id
        || engine.sample_rate() != sample_rate
        || registry_guard.runtime_revision != baseline_revision
        || registry_guard.batches_sent != baseline_fence
    {
        return result_json(&GraphApplyResultPayload::rejected(
            "Native graph/engine generation changed during preparation".into(),
        ));
    }

    // Prefix mapping resolves the event where it occurs in command order.
    // A mixed batch also has to keep that exact body in its committed graph.
    for target in grand_boule_preview_addresses(&batch.commands) {
        if let Err(reason) = target.resolve(&working) {
            return result_json(
                &GraphApplyResultPayload::rejected(reason.to_string()).reporting_attached_crumbs(
                    attached_crumbs.named_with(&attached_crumbs_this_batch),
                ),
            );
        }
    }

    if has_detector_edit {
        // If this batch prepared a model, the guards were temporarily released.
        // Revalidate the actual stopped callback and the still live binding.
        let position = engine.transport_position_snapshot();
        if position.playing || position.batches_applied != baseline_fence {
            return result_json(&GraphApplyResultPayload::rejected(
                GraphRefusal::DetectorRequiresStopped.to_string(),
            ));
        }
        if let Some(route) = &working.detector_route {
            let binding = match &prepared_detector {
                Some(admission) => admission.binding(),
                None => hosted.map_detector(&route.target),
            };
            let port = match binding {
                Ok(port) => port,
                Err(reason) => {
                    return result_json(&GraphApplyResultPayload::rejected(reason.to_string()))
                }
            };
            for op in mapped.ops.iter_mut().rev() {
                if let GraphCommand::SetDetectorRoute(Some(route)) = op {
                    route.port = port;
                    break;
                }
            }
        }
    }

    let mut samples = state
        .timeline_samples
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("timeline samples", &error))?;

    // An incoming owner can retire without moving the committed graph's
    // revision or fence. Keep this exact lease alive through publication and
    // residency recording, rather than trusting only the generation check.
    let material_admission = if let Some(lease) = &batch.timeline_lease {
        samples
            .timeline_lease_owner(lease)
            .map_err(GraphRefusal::TimelineMaterial)
            .and_then(|owner| {
                if working.timeline_owner.as_deref() == Some(owner) {
                    Ok(())
                } else {
                    Err(GraphRefusal::TimelineOwnedElsewhere)
                }
            })
    } else if samples.residency.fenced() {
        Err(GraphRefusal::TimelineLeaseRequired)
    } else {
        Ok(())
    };
    if let Err(reason) = material_admission {
        return result_json(
            &GraphApplyResultPayload::rejected(reason.to_string())
                .reporting_attached_crumbs(attached_crumbs.named_with(&attached_crumbs_this_batch)),
        );
    }

    // Whole-batch admission and visibility: `send_graph_batch` provisions a
    // command ring large enough for the batch when the current one is too
    // small, then publishes the batch behind a fence the audio callback
    // refuses to drain past until every command is visible — the engine
    // applies the batch whole or does not observe it at all. Only this
    // thread pushes onto the ring (the engine mutex is held).
    // The attach below pushes `ENGINE_COMMANDS_PER_ATTACH` commands per
    // instance it takes, onto a ring this batch sizes to exactly itself and
    // then fills, so the batch leaves room free for the attach's first chunk.
    // That is only a head start: the engine lock is let go before the attach,
    // so the attach reserves its own room again under a hold of its own and
    // re-checks it under the hold that pushes. The instance count is also the
    // attach's limit: an instance parked after the count is read is left
    // dormant for the next batch, and a batch with nothing parked stays as
    // small as it was before any of this existed.
    match engine.send_graph_batch_with_headroom(
        mapped.ops,
        crate::commands::plugins::attach_command_headroom(
            dormant_plugin_count.min(crate::commands::plugins::DORMANT_ATTACH_CHUNK),
        ),
    ) {
        Ok(()) => {}
        Err(GraphBatchError::Refused(reason)) => {
            // Nothing of *this batch* was pushed: a refusal here is a clean
            // rejection. The attach's own registration went onto the ring
            // ahead of it, so the report still belongs to this answer.
            return result_json(
                &GraphApplyResultPayload::rejected(reason.to_string()).reporting_attached_crumbs(
                    attached_crumbs.named_with(&attached_crumbs_this_batch),
                ),
            );
        }
        Err(GraphBatchError::Partial {
            pushed,
            total,
            error,
        }) => {
            // Defensive-only: `send_graph_batch` checks slots for the whole
            // batch before publishing the fence, and this thread is the only
            // producer (the engine mutex is held), so no other push can steal
            // a slot mid-batch. If this branch were ever reached, the
            // consequence under the fence is not a partial application but a
            // stall: the published `BeginBatch` tells the drain to wait for
            // commands that will never all arrive, so the engine drains
            // nothing further from this ring. A state that broken must never
            // report itself as whole.
            return result_json(
                &GraphApplyResultPayload::needs_reconcile(
                    format!(
                        "the engine refused command {pushed} of {total} after {pushed} were \
                         already queued: {error}"
                    ),
                    correlation,
                    registry_guard.runtime_revision,
                    mapped.reports,
                )
                .reporting_attached_crumbs(attached_crumbs.named_with(&attached_crumbs_this_batch)),
            );
        }
    }

    if let Some(admission) = prepared_detector.take() {
        admission.accept();
    }

    samples.residency.record_graph_replacement(
        registry_guard.timeline_owner.as_deref(),
        working.timeline_owner.as_deref(),
        registry_guard.engine_epoch,
        working.batches_sent,
    );
    drop(samples);

    // The batch is on this engine's ring, so `working` names the strips the
    // engine now has: a punch arm recorded before this engine booted, before a
    // retire replaced the last one, or against a strip this batch registered
    // under a new native id resolves here. Registry, then engine, then the
    // recorded arm — the order the arm command takes them in too.
    crate::commands::engine_retrospective::apply_desired_retrospective_arm(state, &working, engine);
    engine.set_timeline_input_monitoring(!working.input_monitor_tracks.is_empty());

    // The batch is fenced, so this call is `applied` and nothing below can turn
    // it into anything else. That is the whole reason a hosted plugin loaded
    // before the engine ran attaches *here* rather than beside the crumbs slot
    // above: only the applied payload carries `attachedPlugins`, so an attach
    // that ran before `map_batch` or `send_graph_batch` had decided could hand
    // the engine an instance and then report a `rejected` result that says
    // nothing about it — engine-owned and rendering on this side, still pending
    // and degraded on the caller's, and gone from `state.plugins` so no later
    // batch would ever mention it again.
    //
    // Same shape of answer as the crumbs slot: a refusal is that instance's to
    // carry and leaves it dormant for the next batch, never this batch's to
    // fail on. Unlike crumbs, the caller is told which instances were taken —
    // the load told it the plugin had no engine, and this result is the only
    // correction it will get.
    //
    // The engine lock goes first: `attach_dormant_plugins` takes it itself,
    // once to reserve and once to push, and this one is not reentrant. The
    // registry guard stays held, so no batch interleaves with the attach.
    let engine_incarnation = working.engine_incarnation();
    if !mapped.reports.is_empty() {
        populate_grand_boule_preview_targets(&working, &mut mapped.reports);
    }
    // `map_batch` advanced this count for the fence just published, so it is
    // the number the engine's `batches_applied` reaches when this batch drains
    // — the same number the ledger stamped every write in it with.
    let admitted_batch = working.batches_sent;
    drop(engine_guard);
    let attached_plugins =
        match crate::commands::plugins::attach_dormant_plugins(state, dormant_plugin_count) {
            Ok(attached) => attached,
            Err(error) => {
                eprintln!("[Plugin] dormant instances could not be attached: {error}");
                Vec::new()
            }
        };
    let attached_plugins: Vec<AttachedPluginPayload> = attached_plugins
        .into_iter()
        .map(|attached| AttachedPluginPayload {
            instance_id: attached.instance_id,
        })
        .collect();
    working.runtime_revision = registry_guard.runtime_revision + 1;
    let revision = working.runtime_revision;
    for (id, old) in &registry_guard.grinder_models {
        if !working
            .grinder_models
            .get(id)
            .is_some_and(|new| Arc::ptr_eq(&new.authority, &old.authority))
        {
            old.authority.store(0, Ordering::Release);
        }
    }
    *registry_guard = working;
    let mut applied = GraphApplyResultPayload::applied(
        correlation,
        revision,
        admitted_batch,
        mapped.reports,
        attached_plugins,
    )
    .reporting_engine_incarnation(engine_incarnation)
    // From the attach that ran ahead of the mapping, unlike the plugins
    // above: the crumbs attach has to precede `map_batch` for the
    // same-batch binding, so it is reported by whichever answer this call
    // reaches, this one included.
    .reporting_attached_crumbs(attached_crumbs.named_with(&attached_crumbs_this_batch));
    applied.engine_id = Some(engine_id.to_string());
    if !native_receipts.is_empty() {
        applied.grinder_models = Some(native_receipts);
    }
    result_json(&applied)
}

/// How many offline mapping sessions this process keeps alive at once.
///
/// A session is one backend's probe registry kept across applies so `prior`
/// does not have to re-cross the wire every batch (the O(N²) accumulation the
/// stateless path pays). Renders are serialized behind the app's render lock,
/// so one is the working set; the headroom covers a disposed backend whose
/// session has not been evicted yet. Eviction is least-recently-used and is
/// never a fault by itself: an evicted caller gets [`MappingFault::SessionUnknown`]
/// and re-establishes with its full prior, landing exactly where the
/// stateless path always was.
const MAX_MAPPING_SESSIONS: usize = 4;

/// One kept probe registry: the graph a session's accepted commands built,
/// and the count of those commands (`revision`) that names which history it
/// represents. `scheduled` is the note events that history already schedules
/// at each device, so a resume counts them against the offline ceiling as a
/// replay would.
struct GraphMappingSession {
    registry: GraphRegistry,
    scheduled: ScheduledNoteEvents,
    revision: u64,
    touched: u64,
}

/// The process-wide store of offline mapping sessions (`AppState`'s
/// `graph_mapping_sessions`). Control-side only: nothing here is reachable
/// from the audio thread, and a session holds registries — ids and strip
/// facts — never PCM.
#[derive(Default)]
pub struct GraphMappingSessions {
    sessions: HashMap<String, GraphMappingSession>,
    touch_counter: u64,
}

impl GraphMappingSessions {
    /// The kept registry for `session_id` at exactly `revision`, cloned so the
    /// caller can map onto it without committing, or `None` when this process
    /// does not hold that history.
    fn resume(
        &mut self,
        session_id: &str,
        revision: u64,
    ) -> Option<(GraphRegistry, ScheduledNoteEvents)> {
        self.touch_counter += 1;
        let touch = self.touch_counter;
        let session = self.sessions.get_mut(session_id)?;
        if session.revision != revision {
            return None;
        }
        session.touched = touch;
        Some((session.registry.clone(), session.scheduled.clone()))
    }

    /// Keep `registry` as `session_id`'s state at `revision`, evicting the
    /// least-recently-touched session past [`MAX_MAPPING_SESSIONS`].
    fn store(
        &mut self,
        session_id: &str,
        registry: GraphRegistry,
        scheduled: ScheduledNoteEvents,
        revision: u64,
    ) {
        self.touch_counter += 1;
        let touched = self.touch_counter;
        self.sessions.insert(
            session_id.to_string(),
            GraphMappingSession {
                registry,
                scheduled,
                revision,
                touched,
            },
        );
        while self.sessions.len() > MAX_MAPPING_SESSIONS {
            let Some(oldest) = self
                .sessions
                .iter()
                .min_by_key(|(_, session)| session.touched)
                .map(|(id, _)| id.clone())
            else {
                break;
            };
            self.sessions.remove(&oldest);
        }
    }
}

/// The wire shape of [`map_graph_batch`]'s optional `session` argument —
/// hand-mirrored in `nativeGraphTransport.ts` like every other payload here.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MappingSessionKeyPayload {
    session_id: String,
    /// How many commands the caller has had accepted so far — the history the
    /// kept registry must represent for a resume to be sound.
    revision: u64,
}

/// Replay already-accepted history onto a fresh registry, one ceiling-sized
/// chunk at a time, answering the note events that history schedules. Concatenated session history can exceed what a single
/// honest batch may carry; packing it into one `GraphBatchPayload` would
/// refuse commands this process already took. Each chunk is at most
/// [`MAX_BATCH_COMMANDS`] so the incoming batch still meets the same ceiling.
fn replay_prior_commands(
    mut commands: Vec<GraphCommandPayload>,
    timeline_lease: Option<&str>,
    registry: &mut GraphRegistry,
    samples: &TimelineSamplePool,
    sample_rate: f32,
    hosted: &mut HostedInstances,
    levain_banks: &mut LevainBankStore,
) -> Result<ScheduledNoteEvents, MappingFault> {
    let mut scheduled = ScheduledNoteEvents::new();
    while !commands.is_empty() {
        let rest = if commands.len() > MAX_BATCH_COMMANDS {
            commands.split_off(MAX_BATCH_COMMANDS)
        } else {
            Vec::new()
        };
        let replay = GraphBatchPayload {
            schema_version: 1,
            timeline_lease: timeline_lease.map(str::to_string),
            correlation: None,
            replace_topology: false,
            commands,
        };
        let mapped = map_batch(
            &replay,
            registry,
            samples,
            sample_rate,
            &mut *hosted,
            &mut AttachedCrumbs::default(),
            levain_banks,
        )
        .map_err(|reason| MappingFault::PriorNoLongerMaps {
            reason: Box::new(reason),
        })?;
        add_scheduled_note_events(&mut scheduled, &scheduled_note_events(&mapped.ops));
        commands = rest;
    }
    Ok(scheduled)
}

/// Map one batch against the graph a prior command sequence built — the
/// report wire of the offline seam, with nothing rendered.
///
/// This is how `createNativeOfflineGraphBackend.ts` gets strip reports and
/// refusals from the mapping that owns them instead of restating them
/// TS-side: `prior` is the backend's already-committed wire commands
/// (replayed in ceiling-sized chunks onto a fresh registry, exactly the graph
/// its next render would rebuild), `batch` is the incoming batch mapped
/// against that carried registry. The split is what scopes the result: the
/// reports cover only the strips the *incoming* batch touched, and a refusal
/// names its commands by the incoming batch's indices.
///
/// The result is the same `rejected`/`applied` vocabulary
/// `apply_graph_commands` speaks, minus a `runtimeRevision` — there is no
/// runtime here, and the TS backend owns its own revision counter
/// ([`GraphApplyResultPayload::mapped`]). A correlation is echoed, never
/// validated: a mapping has no live graph to race. A `prior` that fails to
/// replay is a transport error, not a refusal — those commands were already
/// accepted once, so a registry that no longer takes them is a broken seam
/// invariant, and reporting it as a refusal of the *incoming* batch would
/// blame the wrong commands. The wire has one error channel for both, so
/// [`MappingFault::PriorNoLongerMaps`] is what tells them apart on the far side: it is a
/// seam contract, not a message, and the TS consumer
/// (`createNativeOfflineGraphBackend.ts`) matches on it to rethrow instead of
/// shaping a batch refusal. Change it on both sides or not at all.
/// With a `session`, the prior replay becomes resumable (#2225): the caller
/// names `{ sessionId, revision }` where `revision` is how many commands it
/// has had accepted, and this process keeps the post-batch registry under
/// that name so the next apply resumes it with an **empty** `prior` — one
/// batch crosses the wire per apply instead of the whole history. The kept
/// registry advances only on an accepted batch (a rejected batch commits
/// nothing, the same whole-or-nothing law as everywhere else). When the
/// session is not held at the stated revision, the call either
/// *re-establishes* it — `revision == prior.len()`, so the prior *is* the
/// history and replays exactly as the stateless path — or faults with
/// [`MappingFault::SessionUnknown`], which tells the caller to resend its full prior.
/// No `session` is the stateless behaviour, unchanged.
pub async fn map_graph_batch(
    prior: Value,
    batch: Value,
    sample_rate: f64,
    session: Option<Value>,
    state: &AppState,
) -> Result<Value, String> {
    if !(sample_rate.is_finite() && sample_rate > 0.0) {
        return Err("Sample rate must be a positive, finite number".to_string());
    }
    let session_key = match session {
        None => None,
        Some(value) if value.is_null() => None,
        Some(value) => Some(
            serde_json::from_value::<MappingSessionKeyPayload>(value)
                .map_err(|error| format!("Invalid mapping session key: {error}"))?,
        ),
    };
    let prior_commands: Vec<GraphCommandPayload> = serde_json::from_value(prior)
        .map_err(|error| format!("Invalid prior command sequence: {error}"))?;
    map_probe_batch(prior_commands, batch, sample_rate, session_key, state)
        .map_err(|refusal| refusal.to_string())
}

fn map_probe_batch(
    prior_commands: Vec<GraphCommandPayload>,
    batch: Value,
    sample_rate: f64,
    session_key: Option<MappingSessionKeyPayload>,
    state: &AppState,
) -> Result<Value, GraphRefusal> {
    let batch = match parse_batch(batch) {
        Ok(batch) => batch,
        Err(reason) => return result_json(&GraphApplyResultPayload::rejected(reason.to_string())),
    };
    if grand_boule_preview_addresses(&prior_commands)
        .chain(grand_boule_preview_addresses(&batch.commands))
        .next()
        .is_some()
    {
        return result_json(&GraphApplyResultPayload::rejected(
            GRAND_BOULE_PREVIEW_LIVE_ONLY.into(),
        ));
    }
    if batch.schema_version == 2
        || !native_grinder_inputs(&batch)?.is_empty()
        || prior_commands.iter().any(command_has_native_model)
    {
        return result_json(&GraphApplyResultPayload::rejected(
            "Imported native NAM is live-only; offline NAM remains gated".into(),
        ));
    }
    let prior_len = prior_commands.len() as u64;

    // Resume before replay: a held session at the stated revision *is* the
    // prior graph, so the replay below runs only to establish one.
    let resumed: Option<(GraphRegistry, ScheduledNoteEvents)> = match &session_key {
        Some(key) => {
            let mut sessions = state
                .graph_mapping_sessions
                .lock()
                .map_err(|error| GraphRefusal::lock_poisoned("mapping sessions", &error))?;
            let resumed = sessions.resume(&key.session_id, key.revision);
            if resumed.is_none() && key.revision != prior_len {
                // Not held, and the prior cannot re-establish it: replaying
                // `prior` would build a different history than the one
                // `revision` names. The caller resends its full prior.
                return Err(MappingFault::SessionUnknown {
                    session_id: key.session_id.clone(),
                    revision: key.revision,
                }
                .into());
            }
            resumed
        }
        None => None,
    };

    // The same selection the render binds against, so the probe admits and
    // refuses exactly the hosted devices the render will. Its engine plugin
    // ids reach no engine: the ops this maps are discarded. Read before the
    // sample locks and released at once, the order the render takes them in.
    let mut hosted = HostedInstances::offline(state)?;

    // Lock order, here and in `apply_graph_commands` and
    // `render_graph_offline`: timeline samples first, then levain banks. All
    // three sites take both, and a site that took them the other way round
    // would deadlock against these.
    let samples = state
        .timeline_samples
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("timeline samples", &error))?;
    let mut levain_banks = state
        .levain_banks
        .lock()
        .map_err(|error| GraphRefusal::lock_poisoned("levain banks", &error))?;

    let (mut registry, prior_scheduled) = match resumed {
        Some(resumed) => resumed,
        None => {
            let mut registry = GraphRegistry::default();
            let mut prior_scheduled = ScheduledNoteEvents::new();
            if !prior_commands.is_empty() {
                prior_scheduled = replay_prior_commands(
                    prior_commands,
                    batch.timeline_lease.as_deref(),
                    &mut registry,
                    &samples,
                    sample_rate as f32,
                    &mut hosted,
                    &mut levain_banks,
                )?;
            }
            (registry, prior_scheduled)
        }
    };

    // `map_batch` mutates the registry it maps onto, so the pre-batch state is
    // kept aside: a rejected batch must leave the session exactly where the
    // accepted history put it.
    let pre_batch = session_key
        .as_ref()
        .map(|_| (registry.clone(), prior_scheduled.clone()));
    let base_revision = session_key.as_ref().map(|key| key.revision).unwrap_or(0);
    let batch_len = batch.commands.len() as u64;

    let correlation = batch.correlation.clone();
    // The probe refuses what the render refuses, so the offline note total is
    // checked as the render checks it: the events at one device across the
    // replayed history and this batch together, which one render store holds.
    let mapped = map_batch(
        &batch,
        &mut registry,
        &samples,
        sample_rate as f32,
        &mut hosted,
        &mut AttachedCrumbs::default(),
        &mut levain_banks,
    )
    .and_then(|mapped| {
        let mut scheduled = prior_scheduled;
        add_scheduled_note_events(&mut scheduled, &scheduled_note_events(&mapped.ops));
        check_offline_note_totals(&scheduled)?;
        Ok((mapped, scheduled))
    });
    drop(levain_banks);
    drop(samples);

    if let Some(key) = &session_key {
        let mut sessions = state
            .graph_mapping_sessions
            .lock()
            .map_err(|error| GraphRefusal::lock_poisoned("mapping sessions", &error))?;
        match (&mapped, pre_batch) {
            (Ok((_, scheduled)), _) => sessions.store(
                &key.session_id,
                registry,
                scheduled.clone(),
                base_revision + batch_len,
            ),
            (Err(_), Some((pre_batch, scheduled))) => {
                sessions.store(&key.session_id, pre_batch, scheduled, base_revision)
            }
            (Err(_), None) => {}
        }
        return match mapped {
            Ok((mapped, _)) => result_json(&GraphApplyResultPayload::mapped(
                correlation,
                mapped.reports,
            )),
            Err(reason) => result_json(&GraphApplyResultPayload::rejected(reason.to_string())),
        };
    }

    match mapped {
        Ok((mapped, _)) => result_json(&GraphApplyResultPayload::mapped(
            correlation,
            mapped.reports,
        )),
        Err(reason) => result_json(&GraphApplyResultPayload::rejected(reason.to_string())),
    }
}

/// Map one self-contained batch for an offline render: fresh registry, no
/// live engine, and `hosted` carrying back the instances it bound.
///
/// The caller holds the sample-pool and bank-store locks only across this call
/// — mapping clones the material each clip plays into its command and builds
/// each sampler's instance here, so the render itself runs without either lock.
///
/// A bound hosted device keeps the live instance's engine plugin id, and the
/// render registers its offline instance under that id. Those ids come from
/// the engine's plugin allocator, which starts far below the graph's own
/// (`FIRST_GRAPH_EFFECT_ID`), so they cannot collide with the built-ins this
/// fresh registry allocates — the same disjointness the live table relies on.
fn map_offline_batch(
    batch: &GraphBatchPayload,
    samples: &TimelineSamplePool,
    levain_banks: &mut LevainBankStore,
    sample_rate: f32,
    hosted: &mut HostedInstances,
) -> Result<Vec<GraphCommand>, GraphRefusal> {
    if grand_boule_preview_addresses(&batch.commands)
        .next()
        .is_some()
    {
        return Err(GraphRefusal::PreviewLiveOnly);
    }
    if batch.schema_version == 2 || !native_grinder_inputs(batch)?.is_empty() {
        return Err(GraphRefusal::NamOfflineGated);
    }
    // An offline mapping is offline whatever instances it was handed: the note
    // ceiling it maps under is the offline one.
    hosted.law = HostedBindingLaw::Offline;
    let mut registry = GraphRegistry::default();
    let mut ops = map_batch(
        batch,
        &mut registry,
        samples,
        sample_rate,
        hosted,
        &mut AttachedCrumbs::default(),
        levain_banks,
    )?
    .ops;
    size_offline_note_stores(&mut ops)?;
    Ok(ops)
}

/// The note events a mapped batch schedules at each engine plugin id.
fn scheduled_note_events(ops: &[GraphCommand]) -> ScheduledNoteEvents {
    let mut scheduled = ScheduledNoteEvents::new();
    for op in ops {
        if let GraphCommand::ScheduleMidiNotes { plugin_id, notes } = op {
            *scheduled.entry(*plugin_id).or_default() += notes.len();
        }
    }
    scheduled
}

/// Add the note events one span of commands schedules to the running total.
fn add_scheduled_note_events(total: &mut ScheduledNoteEvents, span: &ScheduledNoteEvents) {
    for (plugin_id, events) in span {
        *total.entry(*plugin_id).or_default() += events;
    }
}

/// Refuse a batch that schedules more note events at one device than an
/// offline store may reserve. Each batch passed the per-batch ceiling, but
/// several batches at one device add up in one store.
fn check_offline_note_totals(scheduled: &ScheduledNoteEvents) -> Result<(), GraphRefusal> {
    match scheduled
        .values()
        .copied()
        .find(|&events| events > OFFLINE_NOTE_EVENT_CEILING)
    {
        Some(notes) => Err(GraphRefusal::MidiNoteCeiling {
            notes,
            ceiling: OFFLINE_NOTE_EVENT_CEILING,
        }),
        None => Ok(()),
    }
}

/// Replace the note store each built-in instrument is registered with by one
/// sized for the events the batch schedules at it, after refusing a batch
/// past the offline ceiling. Hosted instruments are sized at registration
/// ([`OfflinePluginInstances::register`]) from the same count.
fn size_offline_note_stores(ops: &mut [GraphCommand]) -> Result<(), GraphRefusal> {
    let scheduled = scheduled_note_events(ops);
    check_offline_note_totals(&scheduled)?;
    for op in ops {
        let (GraphCommand::AddEffect(id, _, Some(store))
        | GraphCommand::AddDetachedEffect(id, _, Some(store))) = op
        else {
            continue;
        };
        let events = scheduled.get(id).copied().unwrap_or(0);
        if events > store.capacity() {
            *store = offline_note_store(events);
        }
    }
    Ok(())
}

/// Which engine frame an offline render's first returned frame is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum OfflineRenderHead {
    /// The engine's own frame zero. The master prints timeline frame zero as
    /// late as the graph compensates its routes, so a caller measuring the
    /// graph as it runs reads it here.
    EngineFrameZero,
    /// The master's compensation depth is rendered ahead of the requested
    /// frames and dropped, so the first returned frame is the master's timeline
    /// frame zero and the last compensation window is printed rather than cut.
    /// The depth is the engine's own, hosted plugin latency included, which the
    /// caller cannot derive.
    MasterCompensationTrimmed,
}

impl OfflineRenderHead {
    fn from_request(prints_compensation_head: Option<bool>) -> Self {
        if prints_compensation_head == Some(true) {
            Self::MasterCompensationTrimmed
        } else {
            Self::EngineFrameZero
        }
    }
}

/// Drive one mapped batch through the offline scheduler, refusing a render
/// the engine did not take whole, one a hosted instance missed a block of, or
/// one cancelled before its last block.
///
/// The renderer is built and dropped inside this call, so it — and with it the
/// scheduler's clone of every hosted slot — is gone before the caller's
/// `plugins` releases the instances, on every path out, an unwinding panic
/// included.
///
/// A trimmed head settles the graph before the first block, reads the master's
/// compensation depth from it, renders that many frames more and drops them
/// from the front, so the answer is always `frames` long. This runs on the
/// calling worker, never on an audio callback.
fn render_offline_ops(
    ops: Vec<GraphCommand>,
    frames: usize,
    head: OfflineRenderHead,
    sample_rate: f32,
    plugins: Option<&OfflinePluginInstances<'_>>,
    render: &InFlightRender<'_>,
) -> Result<(Vec<f32>, Vec<f32>), GraphRefusal> {
    let plugin_commands = plugins.map_or(0, OfflinePluginInstances::command_count);
    // A render is playback by construction: the transport rolls from frame 0
    // unless the batch itself says otherwise (its own set-transport commands
    // are mapped after this preamble and override it).
    let mut renderer = OfflineRenderer::new(sample_rate, ops.len() + 1 + plugin_commands);
    renderer
        .push(GraphCommand::SetTransportPlayback {
            is_playing: true,
            song_pos_seconds: 0.0,
        })
        .map_err(GraphRefusal::OfflineCommand)?;
    // Ahead of the batch: its splices name these ids, and the graph refuses an
    // id its table does not hold yet.
    if let Some(plugins) = plugins {
        plugins
            .register(&mut renderer, &scheduled_note_events(&ops))
            .map_err(GraphRefusal::OfflineRender)?;
    }
    for mut op in ops {
        if let GraphCommand::SetDetectorRoute(Some(route)) = &mut op {
            let DetectorPort::Clap {
                port_id,
                layout,
                channel,
            } = &mut route.port
            else {
                return Err(GraphRefusal::DetectorOfflineVst3);
            };
            let binding = plugins
                .and_then(|plugins| plugins.resolve_clap_detector(route.effect_id, *port_id))
                .ok_or(GraphRefusal::DetectorOfflinePort)?;
            *layout = binding.layout;
            *channel = binding.channel;
        }
        renderer.push(op).map_err(GraphRefusal::OfflineCommand)?;
    }
    let head_frames = match head {
        OfflineRenderHead::EngineFrameZero => 0,
        OfflineRenderHead::MasterCompensationTrimmed => {
            renderer.settle_graph();
            renderer.master_summing_depth()
        }
    };
    let rendered_frames = frames + head_frames;
    if rendered_frames > MAX_OFFLINE_RENDER_FRAMES {
        return Err(GraphRefusal::OfflineHeadPastCeiling {
            frames,
            head_frames,
        });
    }

    // This thread processes every block, so it is every instance's audio
    // thread, and the one that leaves their processing state — taken before
    // the first block so no way out of the loop can skip it.
    let leaving_processing = leaves_processing_on_drop(plugins);
    let rendered = renderer.render_controlled(rendered_frames, render.control());
    drop(leaving_processing);
    let Ok((mut left, mut right)) = rendered else {
        return Err(GraphRefusal::OfflineRender(render.cancelled()));
    };
    left.drain(..head_frames);
    right.drain(..head_frames);
    let rendered = (left, right);
    if let Some(plugins) = plugins {
        plugins
            .ensure_every_block_processed()
            .map_err(GraphRefusal::OfflineRender)?;
    }

    // Belt and braces under refuse-don't-drop: `map_batch` refuses anything
    // the graph's fixed capacities could not take, so these counters stay
    // zero — but a nonzero counter means the engine dropped part of the
    // admitted batch, and success here would launder that drop into a clean
    // render. `pdc_max_arrival_frames` is the one field that is no refusal:
    // it states the deepest latency the graph compensates, which a render
    // carrying a latent hosted effect has. A clamped route still refuses,
    // because that print would sound misaligned.
    let diagnostics = renderer.timeline_diagnostics();
    let refusals = TimelineRtDiagnosticsSnapshot {
        pdc_max_arrival_frames: 0,
        ..diagnostics
    };
    if refusals != TimelineRtDiagnosticsSnapshot::default() {
        return Err(GraphRefusal::OfflineDroppedCommands { diagnostics });
    }

    // Scheduled notes have their own refusal counters, and a refusal there is
    // a rest in the print where the project has a note: a batch the device's
    // store could not hold whole (two batches that each passed the per-batch
    // check can still exceed it together), or notes past the block's event
    // buffer. Late notes are no refusal: a render located past a note's frame
    // stores it behind the playhead on purpose.
    let midi = renderer.midi_diagnostics();
    if midi.midi_note_batches_refused != 0 || midi.scheduler_event_buffer_overflows != 0 {
        return Err(GraphRefusal::OfflineDroppedMidi {
            batches_refused: midi.midi_note_batches_refused,
            event_buffer_overflows: midi.scheduler_event_buffer_overflows,
        });
    }
    Ok(rendered)
}

/// One offline render: map, apply, render — with no live engine involved.
///
/// Split from the napi wrapper so refusal-before-application and determinism
/// are testable without a device. Returns interleaved stereo f32.
#[cfg(test)]
fn render_offline_batch(
    batch: &GraphBatchPayload,
    samples: &TimelineSamplePool,
    levain_banks: &mut LevainBankStore,
    frames: usize,
    sample_rate: f32,
) -> Result<Vec<f32>, String> {
    let ops = map_offline_batch(
        batch,
        samples,
        levain_banks,
        sample_rate,
        &mut HostedInstances::default(),
    )
    .map_err(|refusal| refusal.to_string())?;
    let (left, right) = render_offline_ops(
        ops,
        frames,
        OfflineRenderHead::EngineFrameZero,
        sample_rate,
        None,
        &InFlightRender::uncancellable(),
    )
    .map_err(|refusal| refusal.to_string())?;
    let mut interleaved = Vec::with_capacity(frames * 2);
    for index in 0..frames {
        interleaved.push(left[index]);
        interleaved.push(right[index]);
    }
    Ok(interleaved)
}

/// Render a command batch deterministically, without any audio device.
///
/// The D3.b null-test oracle: the same scheduler the live engine runs, driven
/// block by block on the calling thread. Returns interleaved stereo f32
/// little-endian bytes; a refused batch is an error carrying the same
/// per-command reasons `apply_graph_commands` reports, and nothing is
/// rendered from it.
///
/// Every engine-attached hosted effect a sounding strip names renders through
/// an offline instance of its own (`commands::offline_plugins`), built on
/// `ui` and released there however the render ends.
///
/// `render_id` names the render so `cancel_graph_offline` can stop it between
/// blocks; a cancelled render answers an error starting
/// `offline-render-cancelled`. At most `MAX_OFFLINE_RENDERS_IN_FLIGHT` renders,
/// named or not, run at once: one past that is refused with
/// `offline-render-limit-reached` before anything is mapped or built for it.
/// It runs on the calling worker, never on `ui`, which is only ever asked to
/// build and tear down instances.
///
/// `prints_compensation_head` set renders the master's compensation depth
/// ahead of `frames` and drops it, so the answer's first frame is the
/// master's timeline frame zero ([`OfflineRenderHead::MasterCompensationTrimmed`]);
/// absent or false answers from the engine's own frame zero.
pub async fn render_graph_offline(
    batch: Value,
    frames: u32,
    sample_rate: f64,
    render_id: Option<String>,
    prints_compensation_head: Option<bool>,
    ui: &dyn UiThread,
    state: &AppState,
) -> Result<Vec<u8>, String> {
    render_graph_offline_with(
        batch,
        OfflineRenderRequest {
            frames,
            sample_rate,
            head: OfflineRenderHead::from_request(prints_compensation_head),
        },
        render_id,
        ui,
        state,
        &OfflinePluginSeams::production(),
    )
    .await
    .map_err(|refusal| refusal.to_string())
}

/// What one offline render prints: how many frames, at which rate, and from
/// which engine frame the answer starts.
#[derive(Clone, Copy, Debug)]
pub(crate) struct OfflineRenderRequest {
    pub(crate) frames: u32,
    pub(crate) sample_rate: f64,
    pub(crate) head: OfflineRenderHead,
}

/// [`render_graph_offline`] over chosen plugin seams.
pub(crate) async fn render_graph_offline_with(
    batch: Value,
    request: OfflineRenderRequest,
    render_id: Option<String>,
    ui: &dyn UiThread,
    state: &AppState,
    seams: &OfflinePluginSeams,
) -> Result<Vec<u8>, GraphRefusal> {
    let OfflineRenderRequest {
        frames,
        sample_rate,
        head,
    } = request;
    let batch = parse_batch(batch)?;
    if batch.commands.iter().any(|command| {
        matches!(
            command,
            GraphCommandPayload::SetTrackInputMonitoring { .. }
                | GraphCommandPayload::ReleaseTrackInputCarrier { .. }
        )
    }) {
        return Err(GraphRefusal::InputMonitorLiveOnly);
    }
    if !OFFLINE_RENDER_SAMPLE_RATES.contains(&sample_rate) {
        return Err(GraphRefusal::OfflineSampleRateOutOfRange { sample_rate });
    }
    let frames = frames as usize;
    if frames == 0 {
        return Err(GraphRefusal::OfflineFrameCountZero);
    }
    if frames > MAX_OFFLINE_RENDER_FRAMES {
        return Err(GraphRefusal::OfflineFrameCountTooLarge { frames });
    }

    let render = InFlightRender::begin(state, render_id).map_err(GraphRefusal::OfflineRender)?;
    #[cfg(test)]
    if let Some(after_admission) = &seams.after_admission {
        after_admission();
    }
    let mut hosted = HostedInstances::offline(state)?;

    // Both locks span only the mapping: every source the batch plays is cloned
    // into its clip command there and every sampler's instance is built there,
    // so the render — the long part — runs with both free for concurrent
    // registrations.
    //
    // Lock order, here and in `apply_graph_commands` and `map_graph_batch`:
    // timeline samples first, then levain banks. All three sites take both, and
    // a site that took them the other way round would deadlock against these.
    let ops = {
        let samples = state
            .timeline_samples
            .lock()
            .map_err(|error| GraphRefusal::lock_poisoned("timeline samples", &error))?;
        let mut levain_banks = state
            .levain_banks
            .lock()
            .map_err(|error| GraphRefusal::lock_poisoned("levain banks", &error))?;
        map_offline_batch(
            &batch,
            &samples,
            &mut levain_banks,
            sample_rate as f32,
            &mut hosted,
        )?
    };
    // A render cancelled before it starts builds no plugin instance.
    if render.control().is_cancelled() {
        return Err(GraphRefusal::OfflineRender(render.cancelled()));
    }
    #[cfg(test)]
    if let Some(after_mapping) = &seams.after_mapping {
        after_mapping(state);
    }
    let plugins = build_offline_instances(&hosted.bound(), sample_rate, state, ui, seams, &render)
        .await
        .map_err(GraphRefusal::OfflineRender)?;
    let (left, right) = render_offline_ops(
        ops,
        frames,
        head,
        sample_rate as f32,
        Some(&plugins),
        &render,
    )?;
    drop(plugins);

    // Interleave straight into the byte payload; the render's planar pair is
    // the only f32 copy of the output this function holds.
    let mut bytes = Vec::with_capacity(frames * 2 * 4);
    for index in 0..frames {
        bytes.extend_from_slice(&left[index].to_le_bytes());
        bytes.extend_from_slice(&right[index].to_le_bytes());
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    mod channel_messages;
    mod fader_parity;
    mod render_invariance;

    use super::*;
    use crate::block_on_test;
    use crate::commands::plugins::serialize_against_exclusive_gate_holds;
    use crate::host::plugin_window::NoWindowHost;
    use serde_json::json;

    const UNREGISTERED_DEVICE_TYPE: &str = "test-unregistered-device";

    #[test]
    fn audition_incarnation_keeps_its_namespace_until_engine_retirement() {
        let mut registry = GraphRegistry::default();
        let initial = registry
            .engine_incarnation()
            .expect("epoch zero is witnessed");
        assert!(initial.ends_with(":0"));
        assert_eq!(
            registry.clone().engine_incarnation().as_deref(),
            Some(initial.as_str())
        );
        assert_ne!(
            GraphRegistry::default().engine_incarnation().as_deref(),
            Some(initial.as_str())
        );
        registry.reset_for_engine_restart();
        let replacement = registry.engine_incarnation().expect("restart is witnessed");
        assert_ne!(replacement, initial);
        assert_eq!(replacement.split(':').next(), initial.split(':').next());
        assert!(replacement.ends_with(":1"));
        registry.engine_epoch = u64::MAX;
        assert_eq!(registry.engine_incarnation(), None);
    }

    struct NativePreparationPause {
        request_id: String,
        prepared: std::sync::mpsc::SyncSender<GrinderModelReceipt>,
        resume: std::sync::mpsc::Receiver<()>,
    }

    std::thread_local! {
        static NATIVE_PREPARATION_PAUSE: std::cell::RefCell<Option<NativePreparationPause>> =
            const { std::cell::RefCell::new(None) };
    }

    pub(super) fn pause_after_native_model_preparation(receipts: &[GrinderModelReceipt]) {
        NATIVE_PREPARATION_PAUSE.with(|slot| {
            let receipt = {
                let armed = slot.borrow();
                let Some(pause) = armed.as_ref() else {
                    return;
                };
                let Some(receipt) = receipts
                    .iter()
                    .find(|receipt| receipt.request_id == pause.request_id)
                else {
                    return;
                };
                receipt.clone()
            };
            let pause = slot
                .borrow_mut()
                .take()
                .expect("the matching pause is armed");
            pause
                .prepared
                .send(receipt)
                .expect("the test is observing preparation");
            pause
                .resume
                .recv_timeout(std::time::Duration::from_secs(10))
                .expect("the test must release the prepared admission");
        });
    }

    struct ResumeNativePreparation(Option<std::sync::mpsc::SyncSender<()>>);

    impl ResumeNativePreparation {
        fn release(&mut self) {
            self.0
                .take()
                .expect("preparation is released once")
                .send(())
                .expect("the prepared admission is waiting");
        }
    }

    impl Drop for ResumeNativePreparation {
        fn drop(&mut self) {
            // An assertion must release the scoped worker before its join.
            if let Some(resume) = self.0.take() {
                let _ = resume.send(());
            }
        }
    }

    fn prepare_versioned_native_test_sample(state: &AppState, owner: &str, value: f32) -> String {
        use crate::commands::timeline_sample_lifecycle::{
            register_timeline_material, timeline_sample_lifecycle,
        };
        let prepared = block_on_test(timeline_sample_lifecycle(
            json!({"action": "prepare", "owner": owner, "materials": [{
                "sourceId": "take", "version": "v1", "frames": 4,
                "channels": 1, "sampleRate": 48000
            }]}),
            state,
        ))
        .unwrap();
        let lease = prepared["lease"].as_str().unwrap().to_string();
        block_on_test(register_timeline_material(
            lease.clone(),
            "take".into(),
            "v1".into(),
            48000.0,
            1,
            [value; 4]
                .iter()
                .flat_map(|sample| sample.to_le_bytes())
                .collect(),
            state,
        ))
        .unwrap();
        lease
    }

    // Called by the existing NAM parity test so both use the process-wide
    // single-preparation permit sequentially, rather than racing two tests.
    fn native_preparation_revalidates_exact_timeline_lease() {
        use crate::commands::timeline_sample_lifecycle::timeline_sample_lifecycle;
        let mut failures = Vec::new();
        for change in ["retired-incoming", "released-incoming", "retired-unrelated"] {
            let state = Arc::new(AppState::default());
            let (engine, mut commands_rx, _adoption) =
                daw_engine::engine_handle_for_command_capture(128).unwrap();
            let engine_id = engine.instance_id();
            *state.engine.lock().unwrap() = Some(engine);
            let standing =
                block_on_test(timeline_sample_lifecycle(json!({"action": "open"}), &state))
                    .unwrap()["owner"]
                    .as_str()
                    .unwrap()
                    .to_string();
            let incoming =
                block_on_test(timeline_sample_lifecycle(json!({"action": "open"}), &state))
                    .unwrap()["owner"]
                    .as_str()
                    .unwrap()
                    .to_string();
            let unrelated =
                block_on_test(timeline_sample_lifecycle(json!({"action": "open"}), &state))
                    .unwrap()["owner"]
                    .as_str()
                    .unwrap()
                    .to_string();
            let standing_lease = prepare_versioned_native_test_sample(&state, &standing, 0.25);
            let incoming_lease = prepare_versioned_native_test_sample(&state, &incoming, 0.5);
            let unrelated_lease = prepare_versioned_native_test_sample(&state, &unrelated, -0.25);
            let initial = block_on_test(apply_graph_commands(
                json!({"schemaVersion": 1, "timelineLease": standing_lease,
                    "commands": [track_strip("standing")]}),
                &state,
                &CrumbsState::default(),
            ))
            .unwrap();
            assert_eq!(initial["application"], "applied");
            assert_eq!(drain_counting_fences(&mut commands_rx), 1);
            let baseline = {
                let registry = state.graph.lock().unwrap();
                (
                    registry.runtime_revision,
                    registry.batches_sent,
                    registry.timeline_owner.clone(),
                )
            };
            assert_eq!(baseline.2.as_deref(), Some(standing.as_str()));
            let request = format!("lease-window-{change}");
            let mut commands =
                strip_with_device("incoming-nam", "grinder", json!({"engineMode": 1}));
            commands[0]["devices"][0]["grinderModel"] = json!({
                "requestId": request,
                "modelJson": "{\"architecture\":\"Linear\",\"config\":{\"receptive_field\":1,\"bias\":false},\"weights\":[0.5]}"
            });
            commands.as_array_mut().unwrap().push(json!({
                "kind": "schedule-clip", "playback": {
                    "trackId": "t1", "source": {"sourceId": "take", "materialVersion": "v1"},
                    "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 4.0 / 48000.0,
                    "playbackRate": 1, "gain": 1, "fade": {"microFadeSeconds": 0}
                }
            }));
            let batch = json!({"schemaVersion": 2, "replaceTopology": true,
                "timelineLease": incoming_lease, "commands": commands});
            let (prepared_tx, prepared_rx) = std::sync::mpsc::sync_channel(1);
            let (resume_tx, resume_rx) = std::sync::mpsc::sync_channel(1);
            let worker_state = Arc::clone(&state);
            let worker_request = request.clone();
            let result = std::thread::scope(|scope| {
                let mut resume = ResumeNativePreparation(Some(resume_tx));
                let worker = scope.spawn(move || {
                    NATIVE_PREPARATION_PAUSE.with(|slot| {
                        assert!(slot
                            .borrow_mut()
                            .replace(NativePreparationPause {
                                request_id: worker_request,
                                prepared: prepared_tx,
                                resume: resume_rx,
                            })
                            .is_none());
                    });
                    block_on_test(apply_graph_commands(
                        batch,
                        &worker_state,
                        &CrumbsState::default(),
                    ))
                });
                let prepared = prepared_rx
                    .recv_timeout(std::time::Duration::from_secs(10))
                    .expect("the real NAM builder must reach its prepared receipt");
                assert_eq!(prepared.request_id, request);
                assert_eq!(prepared.engine_id, engine_id.to_string());
                assert_eq!(prepared.content_hash.len(), 64);
                drop(
                    state
                        .graph
                        .try_lock()
                        .expect("NAM preparation released graph"),
                );
                drop(
                    state
                        .engine
                        .try_lock()
                        .expect("NAM preparation released engine"),
                );
                drop(
                    state
                        .timeline_samples
                        .try_lock()
                        .expect("NAM preparation released samples"),
                );
                drop(
                    state
                        .levain_banks
                        .try_lock()
                        .expect("NAM preparation released banks"),
                );
                assert!(
                    commands_rx.pop().is_err(),
                    "no incoming command may precede admission"
                );
                if change == "released-incoming" {
                    block_on_test(timeline_sample_lifecycle(
                        json!({"action": "release", "lease": incoming_lease}),
                        &state,
                    ))
                    .unwrap();
                } else {
                    let owner = if change == "retired-incoming" {
                        &incoming
                    } else {
                        &unrelated
                    };
                    let retired = block_on_test(timeline_sample_lifecycle(
                        json!({"action": "retire", "owner": owner}),
                        &state,
                    ))
                    .unwrap();
                    if change == "retired-incoming" {
                        assert_eq!(retired["complete"], false);
                        assert_eq!(retired["remainingReaders"], 1);
                    }
                }
                {
                    let registry = state.graph.lock().unwrap();
                    assert_eq!(
                        (registry.runtime_revision, registry.batches_sent, registry.timeline_owner.clone()),
                        baseline,
                        "incoming/unrelated retirement must not trigger the existing generation guard"
                    );
                    let pool = state.timeline_samples.lock().unwrap();
                    assert_eq!(
                        pool.timeline_lease_owner(&standing_lease).unwrap(),
                        standing
                    );
                    let standing_pcm = pool
                        .resolve_timeline_sample(Some(&standing_lease), "take", Some("v1"))
                        .unwrap();
                    assert_eq!(standing_pcm.0.left.as_ref(), &[0.25f32; 4]);
                    if change != "retired-unrelated" {
                        assert!(pool.timeline_lease_owner(&incoming_lease).is_err());
                        assert_eq!(
                            pool.timeline_lease_owner(&unrelated_lease).unwrap(),
                            unrelated
                        );
                    }
                }
                resume.release();
                worker
                    .join()
                    .expect("the prepared command worker completes")
                    .unwrap()
            });
            let fences = drain_counting_fences(&mut commands_rx);
            {
                let pool = state.timeline_samples.lock().unwrap();
                let standing_pcm = pool
                    .resolve_timeline_sample(Some(&standing_lease), "take", Some("v1"))
                    .unwrap();
                assert_eq!(standing_pcm.0.left.as_ref(), &[0.25f32; 4]);
            }
            if change == "retired-unrelated" {
                assert_eq!(result["application"], "applied");
                assert_eq!(fences, 1);
                assert_eq!(result["grinderModels"][0]["requestId"], request);
                assert_eq!(
                    state.graph.lock().unwrap().timeline_owner.as_deref(),
                    Some(incoming.as_str())
                );
            } else {
                let registry = state.graph.lock().unwrap();
                if result["acceptance"] != "rejected"
                    || fences != 0
                    || (
                        registry.runtime_revision,
                        registry.batches_sent,
                        registry.timeline_owner.clone(),
                    ) != baseline
                {
                    failures.push(format!("{change}: expected rejected with zero fences and unchanged standing graph; result={result}, fences={fences}"));
                }
                drop(registry);
                if result["acceptance"] == "rejected" {
                    let retired = block_on_test(timeline_sample_lifecycle(
                        json!({"action": "retire", "owner": incoming}),
                        &state,
                    ))
                    .unwrap();
                    assert_eq!(retired["complete"], true);
                    assert_eq!(retired["remainingReaders"], 0);
                }
            }
        }
        assert!(
            failures.is_empty(),
            "prepared native lease admission: {}",
            failures.join("; ")
        );
    }

    /// Map a batch against an engine holding no hosted plugin instances and a
    /// process holding no Levain bank — the state every case below is about
    /// unless it says otherwise. A case about binding calls
    /// [`map_bound_batch`] with the lookup it wants; a case about a Levain
    /// bank calls [`map_batch`] itself with the store it wants.
    fn map_unbound_batch(
        batch: &GraphBatchPayload,
        registry: &mut GraphRegistry,
        samples: &TimelineSamplePool,
        sample_rate: f32,
    ) -> Result<MappedBatch, String> {
        map_bound_batch(batch, registry, samples, sample_rate, &HashMap::new())
    }

    /// Map a batch against a given hosted-plugin lookup, and a process holding
    /// no Levain bank.
    fn map_bound_batch(
        batch: &GraphBatchPayload,
        registry: &mut GraphRegistry,
        samples: &TimelineSamplePool,
        sample_rate: f32,
        engine_owned_devices: &HashMap<String, EngineOwnedDevice>,
    ) -> Result<MappedBatch, String> {
        map_batch(
            batch,
            registry,
            samples,
            sample_rate,
            &mut HostedInstances::engine(engine_owned_devices.clone()),
            &mut AttachedCrumbs::default(),
            &mut LevainBankStore::default(),
        )
        .map_err(|refusal| refusal.to_string())
    }

    /// Map a batch against a given Crumbs lookup — device id → the engine
    /// plugin id `commands::crumbs` registered for that device's instance —
    /// and against an engine holding no hosted plugin.
    fn map_crumbs_batch(
        batch: &GraphBatchPayload,
        registry: &mut GraphRegistry,
        samples: &TimelineSamplePool,
        sample_rate: f32,
        attached_crumbs: &HashMap<String, usize>,
    ) -> Result<MappedBatch, String> {
        map_batch(
            batch,
            registry,
            samples,
            sample_rate,
            &mut HostedInstances::default(),
            &mut AttachedCrumbs::new(attached_crumbs.clone()),
            &mut LevainBankStore::default(),
        )
        .map_err(|refusal| refusal.to_string())
    }

    fn sample_pool() -> TimelineSamplePool {
        let mut samples = TimelineSamplePool::default();
        samples.insert(
            "source-a".to_string(),
            TimelineSample {
                left: vec![0.5; 48_000].into(),
                right: vec![0.5; 48_000].into(),
                sample_rate: 48_000.0,
            },
        );
        samples
    }

    fn strip_state(gain: f64) -> Value {
        json!({ "gain": gain, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 })
    }

    fn batch(commands: Value) -> GraphBatchPayload {
        serde_json::from_value(json!({ "schemaVersion": 1, "commands": commands }))
            .expect("the test batch should deserialize")
    }

    /// How many locates a mapping queued. `GraphCommand` carries no `Debug`, so
    /// the shape is counted rather than printed.
    fn seek_count(ops: &[GraphCommand]) -> usize {
        ops.iter()
            .filter(|op| matches!(op, GraphCommand::SeekFrames(_)))
            .count()
    }

    /// The shape every producer written before the field existed still sends.
    #[test]
    fn a_transport_write_locates_unless_it_says_otherwise() {
        let mut registry = GraphRegistry::default();
        let mapped = map_unbound_batch(
            &batch(json!([
                { "kind": "set-transport", "playing": true, "positionSeconds": 2.0 }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("an ordinary transport write should map");

        assert!(
            matches!(
                mapped.ops.as_slice(),
                [
                    GraphCommand::SetTransportPlayback {
                        is_playing: true,
                        ..
                    },
                    GraphCommand::SeekFrames(96_000)
                ]
            ),
            "an unqualified set-transport is a locate at its own position"
        );
    }

    /// The live session's roll (`rollNativeTransport`), which follows a topology
    /// batch that already parked the engine where playback is to start. The
    /// locate it does not need is one that would cancel every fader, pan and
    /// send level that topology queued at frame 0.
    #[test]
    fn a_transport_write_that_does_not_locate_queues_no_seek() {
        let mut registry = GraphRegistry::default();
        let mapped = map_unbound_batch(
            &batch(json!([
                { "kind": "set-transport", "playing": true, "positionSeconds": 2.0, "locate": false }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("a non-locating transport write should map");

        assert_eq!(seek_count(&mapped.ops), 0, "no locate was asked for");
        assert!(
            matches!(
                mapped.ops.as_slice(),
                [GraphCommand::SetTransportPlayback {
                    is_playing: true,
                    song_pos_seconds
                }] if (*song_pos_seconds - 2.0).abs() < f64::EPSILON
            ),
            "the playback state and its position still travel; only the seek is withheld"
        );
    }

    /// Withholding the seek must not withhold the validation: a position that
    /// cannot be put on the frame grid is malformed either way.
    #[test]
    fn a_non_locating_transport_write_still_refuses_an_unmappable_position() {
        let mut registry = GraphRegistry::default();
        let refused = map_unbound_batch(
            &batch(json!([
                { "kind": "set-transport", "playing": true, "positionSeconds": -1.0, "locate": false }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        );

        assert!(
            refused.is_err(),
            "a position the grid cannot hold is refused whether or not it is used"
        );
    }

    /// A payload past the representable frame range must be refused, not
    /// saturated: the `u64` cast clamps at `u64::MAX`, so a malformed `1e30` s
    /// would otherwise arrive as a real frame at the end of time.
    #[test]
    fn seconds_past_the_frame_range_refuse() {
        let error = seconds_to_frames(1e30, 48_000.0, "x")
            .expect_err("seconds whose frame count cannot be held must refuse");

        assert_eq!(
            error,
            ValueRefusal::ExceedsFrameRange {
                what: "x".to_string()
            }
        );
        assert_eq!(error.to_string(), "x exceeds the frame range");
    }

    /// The refusal starts exactly where the cast stops being faithful — 2^64 —
    /// and not one frame earlier: a value whose frame count is representable,
    /// even one this close under the limit, still converts. Both numbers here
    /// are exact in `f64`, so the product needs no rounding to be asserted.
    #[test]
    fn seconds_just_under_the_frame_limit_still_convert() {
        let frames = seconds_to_frames(384_000_000_000_000.0, 48_000.0, "x")
            .expect("1.8432e19 frames is representable in u64");

        assert_eq!(frames, 18_432_000_000_000_000_000);
    }

    /// The boundary itself, at rate 1.0 where both products are exact in
    /// `f64`: exactly 2^64 refuses, and the largest f64 below it — one f64
    /// step of 2048 at this magnitude — still converts. The Err case is what
    /// makes `>=` load-bearing: under `>` the cast saturates 2^64 to
    /// `u64::MAX` and hands back an Ok instead.
    #[test]
    fn seconds_at_the_exact_frame_range_boundary_refuse_and_just_below_still_convert() {
        let refused = seconds_to_frames(18_446_744_073_709_551_616.0, 1.0, "x")
            .expect_err("2^64 frames is one past the representable range");

        assert_eq!(refused.to_string(), "x exceeds the frame range");

        let frames = seconds_to_frames(18_446_744_073_709_549_568.0, 1.0, "x")
            .expect("the largest f64 below 2^64 is representable in u64");

        assert_eq!(frames, 18_446_744_073_709_549_568);
    }

    fn clip_and_gain_batch() -> GraphBatchPayload {
        batch(json!([
            {
                "kind": "create-track-strip",
                "trackId": "track-1",
                "name": "Vox",
                "state": strip_state(0.5),
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "schedule-clip",
                "playback": {
                    "trackId": "track-1",
                    "source": { "sourceId": "source-a" },
                    "startTime": 0,
                    "sourceOffsetSeconds": 0,
                    "durationSeconds": 0.1,
                    "playbackRate": 1,
                    "gain": 1,
                    "fade": { "microFadeSeconds": 0 }
                }
            }
        ]))
    }

    /// The fader ceiling is +6 dB of headroom above unity, not unity itself:
    /// a stored gain between 1.0 and the ceiling is real make-up gain and
    /// must reach the engine unchanged, exactly like the live/web-offline
    /// clamp in `clampFaderGain` (`src/utils/audioLevelLaw.ts`). Only a
    /// value past the ceiling clamps.
    #[test]
    fn fader_gain_passes_make_up_gain_through_and_clamps_only_past_the_ceiling() {
        let ceiling = fader_max_gain();
        assert!(
            (ceiling - 1.995_262_3).abs() < 0.000_01,
            "the ceiling should be +6 dB (10^0.3 ≈ 1.9953), got {ceiling}"
        );

        let below_ceiling = fader_gain(1.5, 1.0).expect("1.5 is finite and non-negative");
        assert_eq!(
            below_ceiling, 1.5,
            "a gain above unity but below the ceiling must pass through unchanged"
        );

        let above_ceiling = fader_gain(2.5, 1.0).expect("2.5 is finite and non-negative");
        assert_eq!(
            above_ceiling, ceiling,
            "a gain past the ceiling must clamp to it, not to unity"
        );
    }

    /// The wire vocabulary is 1:1 with the contract: every command kind the
    /// TS `AudioGraphCommand` union names deserializes and maps.
    #[test]
    fn the_full_contract_vocabulary_maps_onto_engine_commands() {
        let batch = batch(json!([
            {
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Track",
                "state": { "gain": 0.8, "pan": -25, "muted": true, "soloGated": true, "vcaMultiplier": 0.5 },
                "devices": [
                    { "id": "d-knead", "name": "Knead", "type": "knead", "bypassed": false,
                      "parameterValues": { "shift_semitones": 3.0 } },
                    { "id": "d-ferm", "name": "Fermenter", "type": "fermenter", "bypassed": false,
                      "parameterValues": {} }
                ],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "create-bus-strip",
                "busId": "b1",
                "name": "Reverb bus",
                "state": strip_state(1.0),
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            { "kind": "set-track-output", "trackId": "t1", "target": { "kind": "bus", "busId": "b1" } },
            { "kind": "add-send", "trackId": "t1", "busId": "b1", "tap": "pre-fader", "level": 0.7 },
            { "kind": "write-parameter",
              "target": { "kind": "track-fader", "trackId": "t1" },
              "write": { "shape": "ramp-to", "value": 0.25, "startTime": 0.5, "landTime": 1.0 } },
            { "kind": "write-parameter",
              "target": { "kind": "track-send-level", "trackId": "t1", "busId": "b1" },
              "write": { "shape": "step", "value": 0.4, "time": 2.0 } },
            { "kind": "write-parameter",
              "target": { "kind": "track-pan", "trackId": "t1" },
              "write": { "shape": "hold", "time": 3.0 } },
            { "kind": "write-parameter",
              "target": { "kind": "track-mute-gate", "trackId": "t1" },
              "write": { "shape": "step", "value": 1, "time": 0 } },
            { "kind": "write-parameter",
              "target": { "kind": "track-solo-gate", "trackId": "t1" },
              "write": { "shape": "step", "value": 0, "time": 0 } },
            { "kind": "write-device-parameter",
              "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d-knead",
                          "parameterId": "retune_speed_ms" },
              "write": { "shape": "step", "value": 20, "time": 1.5 } },
            { "kind": "set-device-parameters", "trackId": "t1", "deviceId": "d-knead",
              "values": { "formant_preserve": 1 } },
            { "kind": "schedule-clip",
              "playback": {
                  "trackId": "t1",
                  "source": { "sourceId": "source-a" },
                  "startTime": 1.0,
                  "sourceOffsetSeconds": 0.25,
                  "durationSeconds": 0.5,
                  "playbackRate": 1,
                  "gain": 0.9,
                  "fade": {
                      "fadeIn": { "reachesFullAt": 1.1 },
                      "fadeOut": { "beginsAt": 1.4 },
                      "microFadeSeconds": 0.005
                  }
              } },
            { "kind": "send-midi-note", "trackId": "t1", "deviceId": "d-ferm",
              "note": 60, "velocity": 100, "channel": 0, "isNoteOn": true },
            { "kind": "remove-device", "trackId": "t1", "deviceId": "d-knead" },
            { "kind": "remove-device", "trackId": "t1", "deviceId": "d-ferm" },
            { "kind": "remove-send", "trackId": "t1", "busId": "b1" },
            { "kind": "set-transport", "playing": true, "positionSeconds": 4.0 }
        ]));

        let mut registry = GraphRegistry::default();
        let mapped = map_unbound_batch(&batch, &mut registry, &sample_pool(), 48_000.0)
            .expect("the full vocabulary should map");

        assert!(!mapped.ops.is_empty());
        // Reports observe the post-batch registry: `d-knead` arrives with
        // `t1`'s creation and the same batch then removes it, so `t1`'s
        // realized chain is empty.
        assert_eq!(
            mapped.reports,
            vec![
                StripReportPayload {
                    kind: "track",
                    id: "t1".to_string(),
                    device_ids: Vec::new(),
                    grand_boule_preview_targets: Vec::new(),
                },
                StripReportPayload {
                    kind: "bus",
                    id: "b1".to_string(),
                    device_ids: Vec::new(),
                    grand_boule_preview_targets: Vec::new(),
                },
            ]
        );
        // The transport write is playback-only: the graph does not own tempo
        // or time signature, so no whole-state assignment may cross the ring.
        assert!(mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::SetTransportPlayback {
                is_playing: true,
                song_pos_seconds,
            } if *song_pos_seconds == 4.0
        )));
        assert!(!mapped
            .ops
            .iter()
            .any(|op| matches!(op, GraphCommand::SetTransport(_))));
        // The strip state reached the ops with the level law applied: the
        // VCA folds in before the clamp, so 0.8 * 0.5 = 0.4.
        assert!(mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AutomateParam {
                target: AutomationTarget::TrackGain(_),
                write: AutomationWrite::Replace(event),
            } if event.value == 0.4
        )));
        // Knead's handful of parameters travel as addressed commands behind
        // the registration: the body is built without them, so the command is
        // the only thing that carries `d-knead`'s patch to the engine.
        assert!(
            mapped.ops.iter().any(|op| matches!(
                op,
                GraphCommand::SetParam(_, DeviceParam::ShiftSemitones, value) if *value == 3.0
            )),
            "the knead device's parameter never crossed the ring as a command"
        );
        // The immediate write is the same primitive under a different command:
        // no stamp, no frame, applied on the next drain.
        assert!(
            mapped.ops.iter().any(|op| matches!(
                op,
                GraphCommand::SetParam(_, DeviceParam::FormantPreserve, value) if *value == 1.0
            )),
            "the immediate parameter batch never crossed the ring as a command"
        );
        // A live note is its own op, addressed at the device that sinks notes.
        assert!(
            mapped.ops.iter().any(|op| matches!(
                op,
                GraphCommand::SendMidiNote(_, event)
                    if event.note == 60 && event.is_note_on && event.frame_offset == 0
            )),
            "the live note never crossed the ring as a command"
        );
    }

    /// The shadow monitor gate crosses the wire as itself: a session mode the
    /// engine reads at the device boundary, carrying no strip and no stamp. It
    /// must not be mapped onto the master fader — that is project truth a
    /// bounce and a save both read, and a monitor mode is neither.
    #[test]
    fn the_monitor_shadow_gate_maps_onto_the_engine_command_and_nothing_else() {
        for shadowed in [true, false] {
            let batch = batch(json!([
                { "kind": "set-monitor-shadow", "shadowed": shadowed }
            ]));

            let mut registry = GraphRegistry::default();
            let mapped = map_unbound_batch(&batch, &mut registry, &sample_pool(), 48_000.0)
                .expect("the monitor gate should map without a strip");

            assert!(mapped.ops.iter().any(
                |op| matches!(op, GraphCommand::SetMonitorShadow(value) if *value == shadowed)
            ));
            assert!(!mapped.ops.iter().any(|op| matches!(
                op,
                GraphCommand::AutomateParam {
                    target: AutomationTarget::MasterGain,
                    ..
                }
            )));
        }
    }

    /// The master fader crosses as a target and the coefficient to approach it
    /// by, with no frame anywhere in it. It names no strip, so it observes
    /// none, and it charges no automation slot, because it queues no write.
    #[test]
    fn set_master_gain_maps_onto_a_smoother_target_that_charges_no_queue() {
        let batch = batch(json!([
            { "kind": "set-master-gain", "gain": 0.5 }
        ]));

        let mut registry = GraphRegistry::default();
        let mapped = map_unbound_batch(&batch, &mut registry, &sample_pool(), 48_000.0)
            .expect("the master fader should map without a strip");

        // What the coefficient means: over one time constant — 480 frames at
        // 48 kHz — the approach leaves `1/e` of the distance, which is the
        // definition `setTargetAtTime(value, now, 0.01)` answers to.
        let master_writes = mapped
            .ops
            .iter()
            .filter(|op| {
                matches!(
                    op,
                    GraphCommand::SetMasterGain { value, smoothing }
                        if *value == 0.5
                            && ((1.0 - smoothing).powi(480) - 1.0 / std::f32::consts::E).abs()
                                < 1e-4
                )
            })
            .count();
        assert_eq!(
            master_writes, 1,
            "one aim at the requested level, on the Web Audio fader's own law"
        );
        assert_eq!(mapped.ops.len(), 1, "the command carries nothing else");
        assert!(mapped.reports.is_empty(), "no strip was addressed");
        assert!(
            registry.automation_pending.is_empty(),
            "a target the engine approaches occupies no parameter queue to charge"
        );
    }

    /// The approach is stated per sample, so its coefficient has to be derived
    /// from the rate the session actually runs at: one rate's coefficient at
    /// another rate is a different time constant, and the two carriers would
    /// stop agreeing.
    #[test]
    fn set_master_gain_scales_its_smoothing_with_the_sample_rate() {
        let batch = batch(json!([
            { "kind": "set-master-gain", "gain": 0.5 }
        ]));

        let mut registry = GraphRegistry::default();
        let mapped = map_unbound_batch(&batch, &mut registry, &sample_pool(), 96_000.0)
            .expect("the master fader should map at any rate");

        // The same 10 ms, which is 960 frames at this rate rather than 480.
        assert!(mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::SetMasterGain { smoothing, .. }
                if ((1.0 - smoothing).powi(960) - 1.0 / std::f32::consts::E).abs() < 1e-4
        )));
    }

    /// The master fader has the same +6 dB of headroom a strip fader has, and
    /// the same hard floor. A stored value past the ceiling clamps to it
    /// rather than reaching the engine as raw make-up gain.
    #[test]
    fn set_master_gain_clamps_at_the_fader_ceiling() {
        let batch = batch(json!([
            { "kind": "set-master-gain", "gain": 3.0 }
        ]));

        let mut registry = GraphRegistry::default();
        let mapped = map_unbound_batch(&batch, &mut registry, &sample_pool(), 48_000.0)
            .expect("a gain past the ceiling clamps rather than refusing");

        let ceiling = fader_max_gain();
        assert!(mapped.ops.iter().any(
            |op| matches!(op, GraphCommand::SetMasterGain { value, .. } if *value == ceiling)
        ));
    }

    /// A negative amplitude is a phase inversion, never a level, so it refuses
    /// the batch by name instead of reaching the engine as a fader position.
    /// Zero is a level — the fader pulled all the way down — and must apply.
    #[test]
    fn set_master_gain_refuses_a_negative_gain_and_applies_a_zero_one() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/fader_parity.json")).unwrap();
        let negative = batch(json!([
            { "kind": "set-master-gain", "gain": fixture["illegal"] }
        ]));
        let mut registry = GraphRegistry::default();
        let refused = map_unbound_batch(&negative, &mut registry, &sample_pool(), 48_000.0)
            .expect_err("a negative gain must refuse");
        assert_eq!(refused, "commands[0]: set-master-gain: gain is negative");

        let silent = batch(json!([
            { "kind": "set-master-gain", "gain": 0.0 }
        ]));
        let mut registry = GraphRegistry::default();
        let mapped = map_unbound_batch(&silent, &mut registry, &sample_pool(), 48_000.0)
            .expect("a fader pulled to silence is a level, not a refusal");
        assert!(mapped
            .ops
            .iter()
            .any(|op| matches!(op, GraphCommand::SetMasterGain { value, .. } if *value == 0.0)));
    }

    #[test]
    fn a_bus_routed_at_a_track_maps_onto_a_bus_to_track_edge() {
        let batch = batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
              "devices": [], "honorMuted": true, "contributesAudio": true },
            { "kind": "create-bus-strip", "busId": "b1", "name": "B", "state": strip_state(1.0),
              "devices": [], "honorMuted": true, "contributesAudio": true },
            { "kind": "set-track-output", "trackId": "b1", "target": { "kind": "track", "trackId": "t1" } }
        ]));

        let mut registry = GraphRegistry::default();
        let mapped = map_unbound_batch(&batch, &mut registry, &sample_pool(), 48_000.0)
            .expect("bus->track must map");

        // Node ids are allocated in creation order: the track is 1, the bus is 2.
        assert!(mapped
            .ops
            .iter()
            .any(|op| matches!(op, GraphCommand::SetBusOutput(2, RouteTarget::Track(1)))));
    }

    /// The strip-peak wiring keys off native track ids, so the map from a
    /// native id back to the strip id the app knows has to name every track
    /// strip the registry holds and nothing else — a bus has no meter of its
    /// own to key.
    #[test]
    fn track_strip_ids_names_every_track_strip_and_no_bus() {
        let batch = batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
              "devices": [], "honorMuted": true, "contributesAudio": true },
            { "kind": "create-bus-strip", "busId": "b1", "name": "B", "state": strip_state(1.0),
              "devices": [], "honorMuted": true, "contributesAudio": true }
        ]));

        let mut registry = GraphRegistry::default();
        map_unbound_batch(&batch, &mut registry, &sample_pool(), 48_000.0)
            .expect("a track strip and a bus strip must both map");

        // Node ids are allocated in creation order: the track is 1, the bus is 2.
        let track_strip_ids = registry.track_strip_ids();
        assert_eq!(track_strip_ids.get(&1), Some(&"t1"));
        assert_eq!(
            track_strip_ids.len(),
            1,
            "the bus's native id must not appear in a map keyed for track meters"
        );
    }

    #[test]
    fn a_bus_strip_maps_mute_pan_and_solo_gate() {
        let batch = batch(json!([{
            "kind": "create-bus-strip",
            "busId": "b1",
            "name": "Reverb",
            "state": { "gain": 0.9, "pan": -25, "muted": true, "soloGated": true, "vcaMultiplier": 1 },
            "devices": [],
            "honorMuted": true,
            "contributesAudio": true
        }]));

        let mapped = map_unbound_batch(
            &batch,
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a bus strip holds mute, pan, and solo");
        assert!(mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddBus(bus) if bus.id() == 1 && bus.is_muted() && bus.is_solo_gated()
        )));
        assert!(!mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::SetBusMute(..) | GraphCommand::SetBusSoloGate(..)
        )));
        assert!(mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AutomateParam {
                target: AutomationTarget::BusPan(1),
                write: AutomationWrite::Replace(event),
            } if event.value == -0.5
        )));
    }

    #[test]
    fn a_bus_parameter_write_maps_mute_pan_and_solo_gate() {
        let batch = batch(json!([
            {
                "kind": "create-bus-strip", "busId": "b1", "name": "Reverb",
                "state": strip_state(0.9), "devices": [], "honorMuted": true,
                "contributesAudio": true
            },
            { "kind": "write-parameter",
              "target": { "kind": "track-mute-gate", "trackId": "b1" },
              "write": { "shape": "step", "value": 0, "time": 0 } },
            { "kind": "write-parameter",
              "target": { "kind": "track-solo-gate", "trackId": "b1" },
              "write": { "shape": "step", "value": 0, "time": 0 } },
            { "kind": "write-parameter",
              "target": { "kind": "track-pan", "trackId": "b1" },
              "write": { "shape": "step", "value": 25, "time": 0 } }
        ]));

        let mapped = map_unbound_batch(
            &batch,
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a bus accepts mute, pan, and solo writes");
        assert!(mapped
            .ops
            .iter()
            .any(|op| matches!(op, GraphCommand::SetBusMute(1, true))));
        assert!(mapped
            .ops
            .iter()
            .any(|op| matches!(op, GraphCommand::SetBusSoloGate(1, true))));
        assert!(mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AutomateParam {
                target: AutomationTarget::BusPan(1),
                ..
            }
        )));
    }

    #[test]
    fn one_bad_command_refuses_the_whole_batch_and_leaves_the_registry_untouched() {
        let batch = batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
              "devices": [], "honorMuted": true, "contributesAudio": true },
            { "kind": "set-track-output", "trackId": "missing", "target": { "kind": "master" } }
        ]));

        let registry = GraphRegistry::default();
        let mut working = registry.clone();
        let refusal = map_unbound_batch(&batch, &mut working, &sample_pool(), 48_000.0)
            .expect_err("an unknown strip must refuse the batch");

        assert!(refusal.contains("commands[1]"));
        assert!(refusal.contains("unknown strip 'missing'"));
        // The working clone is discarded on refusal; the committed registry
        // never saw the valid half of the batch.
        assert!(registry.strips.is_empty());
    }

    #[test]
    fn a_stretched_clip_maps_to_its_playback_rate() {
        // 48 kHz material on a 48 kHz engine: the rate conversion factor is 1,
        // so the mapped `playback_rate` is exactly the user's varispeed rate —
        // the same thing an `AudioBufferSourceNode` does on the Web Audio legs.
        let stretched = batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
              "devices": [], "honorMuted": true, "contributesAudio": true },
            { "kind": "schedule-clip", "playback": {
                "trackId": "t1", "source": { "sourceId": "source-a" },
                "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 1,
                "playbackRate": 1.5, "gain": 1, "fade": { "microFadeSeconds": 0 } } }
        ]));
        let mapped = map_unbound_batch(
            &stretched,
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a varispeed clip must map, not refuse");
        assert!(mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddClip(_, clip) if clip.playback().playback_rate == 1.5
        )));
    }

    fn clip_with_pass_scope(scope: Option<&str>) -> Value {
        let mut playback = json!({
            "trackId": "t1", "source": { "sourceId": "source-a" },
            "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 1,
            "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 } });
        if let Some(scope) = scope {
            playback["passScope"] = json!(scope);
        }
        json!({ "schemaVersion": 1, "commands": [
            { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
              "devices": [], "honorMuted": true, "contributesAudio": true },
            { "kind": "schedule-clip", "playback": playback }
        ] })
    }

    fn mapped_pass_scope(scope: Option<&str>) -> ClipPassScope {
        let payload = parse_batch(clip_with_pass_scope(scope))
            .unwrap_or_else(|refusal| panic!("pass scope {scope:?} must decode: {refusal}"));
        let mapped = map_unbound_batch(
            &payload,
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a scoped clip must map");
        mapped
            .ops
            .iter()
            .find_map(|op| match op {
                GraphCommand::AddClip(_, clip) => Some(clip.pass_scope()),
                _ => None,
            })
            .expect("the batch must add its clip")
    }

    #[test]
    fn a_clip_pass_scope_maps_each_value_and_defaults_to_every_pass() {
        let cases = [
            (None, ClipPassScope::EveryPass),
            (Some("every-pass"), ClipPassScope::EveryPass),
            (Some("entry-pass"), ClipPassScope::EntryPass),
            (Some("after-wrap"), ClipPassScope::AfterWrap),
        ];
        for (wire, expected) in cases {
            assert_eq!(mapped_pass_scope(wire), expected, "passScope {wire:?}");
        }
    }

    #[test]
    fn a_null_or_wrong_typed_clip_pass_scope_refuses_the_batch() {
        for raw_scope in [json!(null), json!(123)] {
            let mut value = clip_with_pass_scope(None);
            value["commands"][1]["playback"]["passScope"] = raw_scope.clone();
            let refusal = parse_batch(value)
                .err()
                .unwrap_or_else(|| panic!("passScope {raw_scope} must refuse"));
            assert!(
                refusal.to_string().contains("passScope"),
                "passScope {raw_scope}: {refusal}"
            );
        }
    }

    /// A faded parent playback a second long from 1 s, entering its source
    /// half a second in, with `extra` merged into it.
    fn windowed_clip_batch(extra: Value) -> Value {
        let mut playback = json!({
            "trackId": "t1", "source": { "sourceId": "source-a" },
            "startTime": 1, "sourceOffsetSeconds": 0.25, "durationSeconds": 0.5,
            "playbackRate": 1, "gain": 0.7,
            "fade": { "fadeIn": { "reachesFullAt": 1.1 }, "fadeOut": { "beginsAt": 1.4 },
                      "microFadeSeconds": 0.001 } });
        for (key, value) in extra.as_object().expect("extra fields are an object") {
            playback[key] = value.clone();
        }
        json!({ "schemaVersion": 1, "commands": [
            { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
              "devices": [], "honorMuted": true, "contributesAudio": true },
            { "kind": "schedule-clip", "playback": playback }
        ] })
    }

    fn map_windowed_clip(extra: Value) -> Result<Box<TimelineClip>, String> {
        let payload = parse_batch(windowed_clip_batch(extra))
            .unwrap_or_else(|refusal| panic!("the windowed clip must decode: {refusal}"));
        let mapped = map_unbound_batch(
            &payload,
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )?;
        Ok(mapped
            .ops
            .into_iter()
            .find_map(|op| match op {
                GraphCommand::AddClip(_, clip) => Some(clip),
                _ => None,
            })
            .expect("the batch must add its clip"))
    }

    #[test]
    fn a_windowed_clip_sounds_its_stretch_of_the_parent_with_the_parents_fades() {
        let parent = map_windowed_clip(json!({})).expect("the parent maps");
        let window = json!({ "window": {
            "fromFrame": 3_000, "toFrame": 21_000, "atFrame": 96_123, "sampleRate": 48_000 } });
        let part = map_windowed_clip(window).expect("a valid window maps");

        assert_eq!(
            part.placement(),
            ClipPlacement {
                start_frame: 96_123,
                source_offset_frames: parent.placement().source_offset_frames,
                length_frames: 18_000,
            }
        );
        assert_eq!(
            part.window(),
            ClipWindow {
                parent_offset: 3_000,
                parent_length: parent.placement().length_frames,
                closing_fade_frames: 0,
            }
        );
        // The fades, gain and rate are the parent's, rounded against the
        // parent's own start and end.
        assert_eq!(part.playback(), parent.playback());
        assert_eq!(parent.playback().fade.fade_in_frames, Some(4_800));
        assert_eq!(parent.playback().fade.fade_out_frames, Some(4_800));
        // A playback without a window is the whole parent.
        assert_eq!(
            parent.window(),
            ClipWindow {
                parent_offset: 0,
                parent_length: 24_000,
                closing_fade_frames: 0,
            }
        );
    }

    #[test]
    fn a_window_that_states_a_closing_fade_carries_it_in_frames_beside_the_parents_playback() {
        let parent = map_windowed_clip(json!({})).expect("the parent maps");
        let cut = map_windowed_clip(json!({ "window": {
            "fromFrame": 0, "toFrame": 18_000, "atFrame": 48_000, "sampleRate": 48_000,
            "closingFadeFrames": 144 } }))
        .expect("a window with a closing fade maps");

        assert_eq!(cut.window().closing_fade_frames, 144);
        assert_eq!(cut.placement().length_frames, 18_000);
        assert_eq!(cut.playback(), parent.playback());
    }

    #[test]
    fn a_window_that_is_not_whole_frames_inside_its_parent_is_refused() {
        let window = |from: Value, to: Value, at: Value, rate: Value| json!({ "window": { "fromFrame": from, "toFrame": to, "atFrame": at, "sampleRate": rate } });
        let cases = [
            (
                window(json!(-1), json!(10), json!(0), json!(48_000)),
                "window fromFrame -1 refused",
            ),
            (
                window(json!(0), json!(10.5), json!(0), json!(48_000)),
                "window toFrame 10.5 refused",
            ),
            (
                window(json!(0), json!(10), json!(1e300), json!(48_000)),
                "window atFrame 10000000000000000000000",
            ),
            (
                json!({ "window": { "fromFrame": 0, "toFrame": 10, "atFrame": 0,
                    "sampleRate": 48_000, "closingFadeFrames": 1.5 } }),
                "window closingFadeFrames 1.5 refused",
            ),
            (
                json!({ "window": { "fromFrame": 0, "toFrame": 10, "atFrame": 0,
                    "sampleRate": 48_000, "closingFadeFrames": -1 } }),
                "window closingFadeFrames -1 refused",
            ),
            (
                window(json!(10), json!(10), json!(0), json!(48_000)),
                "window [10, 10) holds no frame",
            ),
            (
                window(json!(20), json!(10), json!(0), json!(48_000)),
                "window [20, 10) holds no frame",
            ),
            (
                window(json!(0), json!(24_001), json!(0), json!(48_000)),
                "window ends at frame 24001, past its parent clip's 24000 frames",
            ),
            (
                window(json!(0), json!(10), json!(0), json!(44_100)),
                "window frames counted at 44100 Hz cannot be placed on an engine running at 48000 Hz",
            ),
        ];
        for (extra, expected) in cases {
            let refusal = map_windowed_clip(extra.clone())
                .err()
                .unwrap_or_else(|| panic!("{extra} must be refused"));
            assert!(refusal.contains(expected), "{extra}: {refusal}");
        }
    }

    #[test]
    fn a_window_frame_past_the_frame_range_is_refused() {
        // JSON numbers cannot carry a non-finite value, so the decoder's own
        // number is checked here directly, beside the frame range's end.
        let parent = ClipPlacement {
            start_frame: 0,
            source_offset_frames: 0,
            length_frames: 5_000,
        };
        for at_frame in [f64::NAN, f64::INFINITY, 18_446_744_073_709_551_616.0] {
            let window = ClipWindowPayload {
                from_frame: 0.0,
                to_frame: 10.0,
                at_frame,
                sample_rate: 48_000.0,
                closing_fade_frames: None,
            };
            assert!(matches!(
                windowed_placement(&window, parent, false, 48_000.0),
                Err(GraphRefusal::ClipWindowFrameInvalid {
                    field: "atFrame",
                    ..
                })
            ));
        }
        // 2^64 - 2048 is the last whole frame a double holds below the range's
        // end: a short window starting there still ends inside the range, a
        // long one does not.
        let near_end = 18_446_744_073_709_549_568.0;
        let window_of = |to_frame: f64| ClipWindowPayload {
            from_frame: 0.0,
            to_frame,
            at_frame: near_end,
            sample_rate: 48_000.0,
            closing_fade_frames: None,
        };
        assert!(windowed_placement(&window_of(10.0), parent, false, 48_000.0).is_ok());
        assert!(matches!(
            windowed_placement(&window_of(4_096.0), parent, false, 48_000.0),
            Err(GraphRefusal::ClipWindowFrameInvalid {
                field: "atFrame",
                ..
            })
        ));
    }

    #[test]
    fn a_windowed_clip_carrying_a_gain_envelope_is_refused() {
        let envelope = json!([{ "timeSec": 1, "gain": 1 }, { "timeSec": 1.5, "gain": 0 }]);
        let refusal = map_windowed_clip(json!({
            "envelope": envelope,
            "window": { "fromFrame": 0, "toFrame": 10, "atFrame": 0, "sampleRate": 48_000 } }))
        .err()
        .expect("a window with an envelope must be refused");
        assert!(refusal.contains("carries a gain envelope"), "{refusal}");
        // Without a window the field is ignored, exactly as before windows.
        assert!(map_windowed_clip(json!({ "envelope": envelope })).is_ok());
    }

    #[test]
    fn split_windowed_clips_through_map_schedule_clip_render_the_unsplit_parent_across_a_loop_wrap()
    {
        // Loop 0.1..0.3 s (4,800..14,400 frames) with 0.05 s (2,400-frame) delay:
        // cutFrame = 7,200 (0.15 s), overhangEndFrame = 16,800 (0.35 s).
        // Parent clip sounds 0.13..0.37 s (6,240..17,760, length 11,520) with a
        // 100 ms fade-in (0.13..0.23 s) spanning cutFrame and an 80 ms fade-out
        // (0.29..0.37 s) spanning loopEnd.
        const SAMPLE_RATE: f32 = 48_000.0;
        const LOOP_START: u64 = 4_800;
        const LOOP_END: u64 = 14_400;
        const LOOP_FRAMES: usize = (LOOP_END - LOOP_START) as usize;
        const CLIP_HEAD: usize = 6_240;
        const CLIP_LEN: usize = 11_520;

        let mut samples = TimelineSamplePool::default();
        let material: Arc<[f32]> = (0..48_000)
            .map(|i| 0.5 * ((i as f32) * 0.013).sin() + 0.000_02 * i as f32)
            .collect::<Vec<_>>()
            .into();
        samples.insert(
            "ramp".to_string(),
            TimelineSample {
                left: Arc::clone(&material),
                right: Arc::clone(&material),
                sample_rate: SAMPLE_RATE,
            },
        );

        let parent_playback = json!({
            "trackId": "t1",
            "source": { "sourceId": "ramp" },
            "startTime": 0.13,
            "sourceOffsetSeconds": 0.05,
            "durationSeconds": 0.24,
            "playbackRate": 1,
            "gain": 0.75,
            "fade": {
                "fadeIn": { "reachesFullAt": 0.23 },
                "fadeOut": { "beginsAt": 0.29 },
                "microFadeSeconds": 0.002
            }
        });

        let render_parent = || -> Vec<f32> {
            let batch = parse_batch(json!({
                "schemaVersion": 1,
                "commands": [
                    { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
                      "devices": [], "honorMuted": true, "contributesAudio": true },
                    { "kind": "schedule-clip", "playback": parent_playback },
                    { "kind": "set-transport", "playing": true, "positionSeconds": 0.13 }
                ]
            }))
            .expect("parent batch decodes");
            let mapped =
                map_unbound_batch(&batch, &mut GraphRegistry::default(), &samples, SAMPLE_RATE)
                    .expect("parent batch maps");
            let mut renderer = OfflineRenderer::new(SAMPLE_RATE, 64);
            send_mapped(&mut renderer, mapped.ops);
            renderer.render(CLIP_LEN).0
        };
        let parent_audio = render_parent();
        assert!(parent_audio.iter().any(|s| s.abs() > 0.1));

        let with_window = |from: u64, to: u64, at: u64, scope: &str| {
            let mut playback = parent_playback.clone();
            playback["window"] = json!({
                "fromFrame": from,
                "toFrame": to,
                "atFrame": at,
                "sampleRate": SAMPLE_RATE
            });
            playback["passScope"] = json!(scope);
            json!({ "kind": "schedule-clip", "playback": playback })
        };

        let split_batch = parse_batch(json!({
            "schemaVersion": 1,
            "commands": [
                { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
                  "devices": [], "honorMuted": true, "contributesAudio": true },
                with_window(0, 960, 6_240, "entry-pass"),
                with_window(960, 11_520, 7_200, "every-pass"),
                with_window(8_160, 10_560, 4_800, "after-wrap"),
                { "kind": "set-transport", "playing": true, "positionSeconds": 0.1 }
            ]
        }))
        .expect("split batch decodes");
        let mapped = map_unbound_batch(
            &split_batch,
            &mut GraphRegistry::default(),
            &samples,
            SAMPLE_RATE,
        )
        .expect("split batch maps");
        let mut renderer = OfflineRenderer::new(SAMPLE_RATE, 64);
        renderer
            .push(GraphCommand::SetLoopRegion(
                daw_engine::transport_map::LoopRegion {
                    enabled: true,
                    start_frame: LOOP_START,
                    end_frame: LOOP_END,
                },
            ))
            .expect("loop region fits");
        send_mapped(&mut renderer, mapped.ops);

        let (entry_pass, _) = renderer.render(LOOP_FRAMES);
        let (wrapped_pass, _) = renderer.render(LOOP_FRAMES);

        let pre_entry = CLIP_HEAD - LOOP_START as usize;
        assert!(entry_pass[..pre_entry].iter().all(|&s| s == 0.0));
        assert_eq!(entry_pass[pre_entry..], parent_audio[..8_160]);
        assert_eq!(wrapped_pass[..2_400], parent_audio[8_160..10_560]);
        assert_eq!(wrapped_pass[2_400..], parent_audio[960..8_160]);
    }

    fn clip_on(track_id: &str) -> Value {
        json!({ "kind": "schedule-clip", "playback": {
            "trackId": track_id, "source": { "sourceId": "source-a" },
            "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 1,
            "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 } } })
    }

    fn added_clip_ids(ops: &[GraphCommand]) -> Vec<usize> {
        ops.iter()
            .filter_map(|op| match op {
                GraphCommand::AddClip(_, clip) => Some(clip.clip_id()),
                _ => None,
            })
            .collect()
    }

    fn removed_clip_ids(ops: &[GraphCommand]) -> Vec<(usize, usize)> {
        ops.iter()
            .filter_map(|op| match op {
                GraphCommand::RemoveClip(track, clip) => Some((*track, *clip)),
                _ => None,
            })
            .collect()
    }

    /// A strip's programme can be re-placed under a running play: the clear
    /// removes exactly the clips earlier batches scheduled on that strip, and
    /// no other strip's, and the clips scheduled after it in the same batch
    /// are the strip's only clips from then on.
    #[test]
    fn clear_clips_removes_the_clips_earlier_batches_scheduled_on_its_strip() {
        let strip = |id: &str| {
            json!({ "kind": "create-track-strip", "trackId": id, "name": id, "state": strip_state(1.0),
                    "devices": [], "honorMuted": true, "contributesAudio": true })
        };
        let mut registry = GraphRegistry::default();
        let first = map_unbound_batch(
            &batch(json!([
                strip("t1"),
                strip("t2"),
                clip_on("t1"),
                clip_on("t1"),
                clip_on("t2")
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("the first programme must map");
        let first_ids = added_clip_ids(&first.ops);
        let t1 = registry.strips["t1"].native_id;

        let resent = map_unbound_batch(
            &batch(json!([{ "kind": "clear-clips", "trackId": "t1" }, clip_on("t1")])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("a clear and a re-send must map");

        assert_eq!(
            removed_clip_ids(&resent.ops),
            vec![(t1, first_ids[0]), (t1, first_ids[1])]
        );
        let replacement = added_clip_ids(&resent.ops);
        assert_eq!(
            registry.strips["t1"]
                .clips
                .iter()
                .map(|clip| clip.id)
                .collect::<Vec<_>>(),
            replacement
        );
        assert_eq!(
            registry.strips["t2"]
                .clips
                .iter()
                .map(|clip| clip.id)
                .collect::<Vec<_>>(),
            vec![first_ids[2]]
        );

        let refusal = map_unbound_batch(
            &batch(json!([{ "kind": "clear-clips", "trackId": "missing" }])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect_err("clearing an unknown strip must refuse");
        assert!(refusal.contains("unknown strip 'missing'"));
    }

    #[test]
    fn an_unknown_clip_pass_scope_refuses_the_batch() {
        for wire in ["entry", "afterWrap", ""] {
            let refusal = parse_batch(clip_with_pass_scope(Some(wire)))
                .err()
                .unwrap_or_else(|| panic!("passScope {wire:?} must refuse"));
            assert!(
                refusal.to_string().contains("unknown variant"),
                "passScope {wire:?}: {refusal}"
            );
        }
    }

    #[test]
    fn a_clip_rate_that_overflows_or_underflows_f32_refuses_as_unrenderable() {
        let clip_batch = |rate: f64| {
            batch(json!([
                { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
                  "devices": [], "honorMuted": true, "contributesAudio": true },
                { "kind": "schedule-clip", "playback": {
                    "trackId": "t1", "source": { "sourceId": "source-a" },
                    "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 1,
                    "playbackRate": rate, "gain": 1, "fade": { "microFadeSeconds": 0 } } }
            ]))
        };

        for (label, rate, engine_sample_rate) in [
            ("f32 overflow", 1e300_f64, 48_000.0_f32),
            ("f32 underflow", 1e-300_f64, 48_000.0_f32),
            ("sample-rate-ratio f32 overflow", 3.0e38_f64, 24_000.0_f32),
        ] {
            let refusal = map_unbound_batch(
                &clip_batch(rate),
                &mut GraphRegistry::default(),
                &sample_pool(),
                engine_sample_rate,
            )
            .expect_err(&format!("{label} must refuse"));
            assert!(
                refusal.contains("effective rate is not renderable"),
                "{label}: {refusal}"
            );
        }

        for valid_rate in [1.5_f64, f32::MAX as f64] {
            let mapped = map_unbound_batch(
                &clip_batch(valid_rate),
                &mut GraphRegistry::default(),
                &sample_pool(),
                48_000.0,
            )
            .unwrap_or_else(|refusal| panic!("valid rate {valid_rate} must map: {refusal}"));
            let playback_rate = mapped
                .ops
                .iter()
                .find_map(|op| match op {
                    GraphCommand::AddClip(_, clip) => Some(clip.playback().playback_rate),
                    _ => None,
                })
                .expect("the batch must add its clip");
            assert!(
                playback_rate.is_finite() && playback_rate > 0.0,
                "valid rate {valid_rate} produced {playback_rate}"
            );
        }
    }

    #[test]
    fn an_unregistered_sample_refuses_by_name() {
        let unknown = batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
              "devices": [], "honorMuted": true, "contributesAudio": true },
            { "kind": "schedule-clip", "playback": {
                "trackId": "t1", "source": { "sourceId": "nowhere" },
                "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 1,
                "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 } } }
        ]));
        let refusal = map_unbound_batch(
            &unknown,
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("an unregistered sample must refuse");
        assert!(refusal.contains("unknown sample 'nowhere'"));
    }

    #[test]
    fn a_non_positive_playback_rate_refuses_by_name() {
        for rate in [0.0, -1.0] {
            let batch = batch(json!([
                { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
                  "devices": [], "honorMuted": true, "contributesAudio": true },
                { "kind": "schedule-clip", "playback": {
                    "trackId": "t1", "source": { "sourceId": "source-a" },
                    "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 1,
                    "playbackRate": rate, "gain": 1, "fade": { "microFadeSeconds": 0 } } }
            ]));
            let refusal = map_unbound_batch(
                &batch,
                &mut GraphRegistry::default(),
                &sample_pool(),
                48_000.0,
            )
            .expect_err(&format!("playbackRate {rate} must refuse"));
            assert!(refusal.contains("playbackRate"));
            assert!(refusal.contains(&rate.to_string()));
        }
    }

    #[test]
    fn a_stretched_clips_length_frames_stays_timeline_measured() {
        // The placement's `length_frames` is how long the clip sounds on the
        // timeline, not how much material it reads — `ClipPlayback::playback_rate`
        // decides that separately. A 2x clip that lasts one timeline second
        // still occupies exactly one second of frames at the engine's rate.
        let stretched = batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
              "devices": [], "honorMuted": true, "contributesAudio": true },
            { "kind": "schedule-clip", "playback": {
                "trackId": "t1", "source": { "sourceId": "source-a" },
                "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 1,
                "playbackRate": 2.0, "gain": 1, "fade": { "microFadeSeconds": 0 } } }
        ]));
        let mapped = map_unbound_batch(
            &stretched,
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a varispeed clip must map");
        assert!(mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddClip(_, clip) if clip.placement().length_frames == 48_000
        )));
    }

    /// A clip whose start and length each round *down* by 0.4 of a frame, so
    /// the end stated as one quantity of seconds rounds one frame past the end
    /// this mapper reconstructs from the two: 0.0113 s and 0.9113 s land on
    /// frames 542 and 43_742 at 48 kHz, while their sum lands on 44_285 rather
    /// than 44_284.
    fn clip_with_fade_out_at(begins_at: f64) -> GraphBatchPayload {
        batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
              "devices": [], "honorMuted": true, "contributesAudio": true },
            { "kind": "schedule-clip", "playback": {
                "trackId": "t1", "source": { "sourceId": "source-a" },
                "startTime": 0.0113, "sourceOffsetSeconds": 0, "durationSeconds": 0.9113,
                "playbackRate": 1, "gain": 1,
                "fade": { "fadeOut": { "beginsAt": begins_at }, "microFadeSeconds": 0 } } }
        ]))
    }

    #[test]
    fn a_fade_out_on_the_clips_own_end_survives_the_rounding_split() {
        let mapped = map_unbound_batch(
            &clip_with_fade_out_at(0.9226),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a fade-out pinned to the clip's own end must map");

        assert!(mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddClip(_, clip) if clip.playback().fade.fade_out_frames == Some(0)
        )));
    }

    #[test]
    fn a_fade_out_two_frames_past_the_clip_end_still_refuses() {
        // 44_286 frames — one frame farther than any rounding split can reach.
        let refusal = map_unbound_batch(
            &clip_with_fade_out_at(44_286.0 / 48_000.0),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a fade-out genuinely past the clip must refuse");

        assert!(refusal.contains("fadeOut begins after the clip ends"));
    }

    #[test]
    fn scheduling_one_sample_many_times_shares_its_material_instead_of_copying_it() {
        // A take becomes many clips through ordinary editing — comp regions,
        // gap fills, loop passes — and a mapper that handed each one its own
        // copy would multiply the take's PCM by the number of edits made to it.
        let clips: Vec<Value> = (0..8)
            .map(|index| {
                json!({ "kind": "schedule-clip", "playback": {
                    "trackId": "t1", "source": { "sourceId": "source-a" },
                    "startTime": index, "sourceOffsetSeconds": 0, "durationSeconds": 0.5,
                    "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 } } })
            })
            .collect();
        let batch = batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
              "devices": [], "honorMuted": true, "contributesAudio": true },
            clips[0], clips[1], clips[2], clips[3], clips[4], clips[5], clips[6], clips[7]
        ]));
        let samples = sample_pool();

        let mapped = map_unbound_batch(&batch, &mut GraphRegistry::default(), &samples, 48_000.0)
            .expect("eight clips over one sample should map");

        let scheduled = mapped
            .ops
            .iter()
            .filter(|op| matches!(op, GraphCommand::AddClip(..)))
            .count();
        assert_eq!(scheduled, 8);
        // The pool's own handle plus one per scheduled clip. A copy would leave
        // the pool holding its material alone.
        let material = samples.get("source-a").unwrap();
        assert_eq!(Arc::strong_count(&material.left), 9);
        assert_eq!(Arc::strong_count(&material.right), 9);
    }

    #[test]
    fn material_at_another_rate_is_rate_converted_not_stretched() {
        let mut samples = TimelineSamplePool::default();
        samples.insert(
            "half-rate".to_string(),
            TimelineSample {
                left: vec![0.5; 24_000].into(),
                right: [].into(),
                sample_rate: 24_000.0,
            },
        );
        let batch = batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
              "devices": [], "honorMuted": true, "contributesAudio": true },
            { "kind": "schedule-clip", "playback": {
                "trackId": "t1", "source": { "sourceId": "half-rate" },
                "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.5,
                "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 } } }
        ]));

        let mapped = map_unbound_batch(&batch, &mut GraphRegistry::default(), &samples, 48_000.0)
            .expect("a rate-converted clip should map");

        // Half-rate material on a 48k engine reads 0.5 source frames per
        // rendered frame at the user's unity rate — pure conversion.
        assert!(mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddClip(_, clip) if clip.playback().playback_rate == 0.5
        )));
    }

    #[test]
    fn a_user_rate_composes_with_the_materials_own_rate_conversion() {
        // 24 kHz material on a 48 kHz engine converts by 0.5; a user rate of
        // 2.0 on top of that composes by multiplication back to unity — the
        // arithmetic itself is observed here, not just that the field is set.
        let mut samples = TimelineSamplePool::default();
        samples.insert(
            "half-rate".to_string(),
            TimelineSample {
                left: vec![0.5; 24_000].into(),
                right: [].into(),
                sample_rate: 24_000.0,
            },
        );
        let batch = batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
              "devices": [], "honorMuted": true, "contributesAudio": true },
            { "kind": "schedule-clip", "playback": {
                "trackId": "t1", "source": { "sourceId": "half-rate" },
                "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.5,
                "playbackRate": 2.0, "gain": 1, "fade": { "microFadeSeconds": 0 } } }
        ]));

        let mapped = map_unbound_batch(&batch, &mut GraphRegistry::default(), &samples, 48_000.0)
            .expect("a composed rate should map");

        assert!(mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddClip(_, clip) if clip.playback().playback_rate == 1.0
        )));
    }

    #[test]
    fn a_smoothed_write_and_an_unmappable_device_refuse_rather_than_degrade() {
        let smoothed = batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
              "devices": [], "honorMuted": true, "contributesAudio": true },
            { "kind": "write-parameter",
              "target": { "kind": "track-fader", "trackId": "t1" },
              "write": { "shape": "smoothed", "value": 0.5, "time": 0, "timeConstantSeconds": 0.01 } }
        ]));
        let refusal = map_unbound_batch(
            &smoothed,
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a smoothed write must refuse");
        assert!(refusal.contains("smoothed-write-unsupported"));

        let alien_device = batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
              "devices": [ { "id": "d1", "type": UNREGISTERED_DEVICE_TYPE, "bypassed": false, "parameterValues": {} } ],
              "honorMuted": true, "contributesAudio": true }
        ]));
        let refusal = map_unbound_batch(
            &alien_device,
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a contributing strip with an unbuildable device must refuse");
        assert!(refusal.contains("no native realisation"));
    }

    #[test]
    fn a_non_contributing_strip_degrades_an_unbuildable_device_and_reports_the_gap() {
        let batch = batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
              "devices": [
                  { "id": "d1", "type": UNREGISTERED_DEVICE_TYPE, "bypassed": false, "parameterValues": {} },
                  { "id": "d2", "type": "knead", "bypassed": false, "parameterValues": {} }
              ],
              "honorMuted": true, "contributesAudio": false }
        ]));

        let mapped = map_unbound_batch(
            &batch,
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a non-contributing strip should build");

        // The report is an observation, not an echo of the request: the
        // degraded device is absent, the built one present.
        assert_eq!(mapped.reports[0].device_ids, vec!["d2".to_string()]);
    }

    /// A chain edit is never silent: `insert-device` and `remove-device`
    /// report the affected strip's realized chain after the whole batch. A
    /// degraded insert (unbuildable device, non-contributing strip) still
    /// produces the observation — the strip reports and the device is
    /// visibly absent — and a removal reports the chain without it.
    #[test]
    fn insert_and_remove_device_report_the_affected_strips_realized_chain() {
        let mut registry = GraphRegistry::default();
        map_unbound_batch(
            &batch(json!([
                { "kind": "create-track-strip", "trackId": "t1", "name": "T",
                  "state": strip_state(1.0),
                  "devices": [ { "id": "d-knead", "type": "knead", "bypassed": false,
                                 "parameterValues": {} } ],
                  "honorMuted": true, "contributesAudio": false }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("the creation batch maps");

        let degraded = map_unbound_batch(
            &batch(json!([
                { "kind": "insert-device", "trackId": "t1", "index": 0,
                  "device": { "id": "d-alien", "type": UNREGISTERED_DEVICE_TYPE, "bypassed": false,
                              "parameterValues": {} } }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("a degraded insert maps");
        assert_eq!(
            degraded.reports,
            vec![StripReportPayload {
                kind: "track",
                id: "t1".to_string(),
                device_ids: vec!["d-knead".to_string()],
                grand_boule_preview_targets: Vec::new(),
            }],
            "the degraded insert must still produce the strip's observation"
        );

        // A built insert lands at its clamped index in the realized order.
        let inserted = map_unbound_batch(
            &batch(json!([
                { "kind": "insert-device", "trackId": "t1", "index": 0,
                  "device": { "id": "d-front", "type": "knead", "bypassed": false,
                              "parameterValues": {} } }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("a buildable insert maps");
        assert_eq!(
            inserted.reports[0].device_ids,
            vec!["d-front".to_string(), "d-knead".to_string()]
        );

        let removed = map_unbound_batch(
            &batch(json!([
                { "kind": "remove-device", "trackId": "t1", "deviceId": "d-knead" }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("the removal maps");
        assert_eq!(
            removed.reports,
            vec![StripReportPayload {
                kind: "track",
                id: "t1".to_string(),
                device_ids: vec!["d-front".to_string()],
                grand_boule_preview_targets: Vec::new(),
            }]
        );
    }

    /// `remove-device` naming a device the registry no longer holds is this
    /// command's desired state, not a fault. Two producers race for the same
    /// chain entry — the live mirror's `remove-device` and the release
    /// `unload_plugin` performs before it retires an instance — so whichever
    /// arrives second finds it gone and must still apply, or an ordinary
    /// plugin delete refuses a whole batch. The strip is still reported,
    /// because the report is what the caller resyncs its chain from. An
    /// unknown strip and a device on a different strip stay refusals: neither
    /// is an already-satisfied removal.
    #[test]
    fn remove_device_is_satisfied_by_a_device_the_registry_no_longer_holds() {
        let mut registry = GraphRegistry::default();
        map_unbound_batch(
            &batch(json!([
                { "kind": "create-track-strip", "trackId": "t1", "name": "T",
                  "state": strip_state(1.0),
                  "devices": [ { "id": "d-front", "type": "knead", "bypassed": false,
                                 "parameterValues": {} } ],
                  "honorMuted": true, "contributesAudio": true },
                { "kind": "create-track-strip", "trackId": "t2", "name": "U",
                  "state": strip_state(1.0),
                  "devices": [ { "id": "d-other", "type": "knead", "bypassed": false,
                                 "parameterValues": {} } ],
                  "honorMuted": true, "contributesAudio": true }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("the creation batch maps");

        let absent = map_unbound_batch(
            &batch(json!([
                { "kind": "remove-device", "trackId": "t1", "deviceId": "d-already-gone" }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("a device the registry no longer holds is already removed");
        assert!(
            absent.ops.is_empty(),
            "there is no entry left to unlink, so the batch carries no op"
        );
        assert_eq!(
            absent.reports,
            vec![StripReportPayload {
                kind: "track",
                id: "t1".to_string(),
                device_ids: vec!["d-front".to_string()],
                grand_boule_preview_targets: Vec::new(),
            }],
            "the strip still reports the chain the caller resyncs from"
        );

        let unknown_strip = map_unbound_batch(
            &batch(json!([
                { "kind": "remove-device", "trackId": "no-such-strip", "deviceId": "d-front" }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a strip this registry never built is still a refusal");
        assert!(
            unknown_strip.contains("unknown strip 'no-such-strip'"),
            "the refusal names the strip, got: {unknown_strip}"
        );

        let wrong_strip = map_unbound_batch(
            &batch(json!([
                { "kind": "remove-device", "trackId": "t1", "deviceId": "d-other" }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a device that exists on another strip is still a refusal");
        assert!(
            wrong_strip.contains("is not on strip 't1'"),
            "the refusal names the strip it was addressed to, got: {wrong_strip}"
        );
    }

    /// The release an unload owes before it retires an instance: every chain
    /// entry naming that engine plugin leaves the graph, on a track and on a
    /// bus alike, and the op is the released form rather than the retiring one
    /// — the retirement this precedes is `RemovePlugin`'s.
    #[test]
    fn releasing_an_engine_plugin_unlinks_its_chain_entry_from_its_strip() {
        let mut registry = GraphRegistry::default();
        map_bound_batch(
            &batch(json!([
                { "kind": "create-track-strip", "trackId": "lead", "name": "Lead",
                  "state": strip_state(0.8),
                  "devices": [
                      { "id": "d-plugin", "name": "Pro-Q", "type": "plugin", "bypassed": false,
                        "parameterValues": {}, "externalPluginId": "com.fabfilter.proq",
                        "externalInstanceId": "inst-track" }
                  ],
                  "honorMuted": true, "contributesAudio": true },
                { "kind": "create-bus-strip", "busId": "verb", "name": "Verb",
                  "state": strip_state(1.0),
                  "devices": [
                      { "id": "d-bus-plugin", "name": "Room", "type": "plugin", "bypassed": false,
                        "parameterValues": {}, "externalPluginId": "com.valhalla.room",
                        "externalInstanceId": "inst-bus" }
                  ],
                  "honorMuted": true, "contributesAudio": true }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &HashMap::from([
                (
                    "inst-track".to_string(),
                    EngineOwnedDevice {
                        engine_plugin_id: 1_007,
                        chain_kind: DeviceKind::Effect,
                    },
                ),
                (
                    "inst-bus".to_string(),
                    EngineOwnedDevice {
                        engine_plugin_id: 1_009,
                        chain_kind: DeviceKind::Effect,
                    },
                ),
            ]),
        )
        .expect("both strips bind their attached instance");
        let bus_native_id = registry.strips["verb"].native_id;

        let track_release = registry.release_engine_plugin(1_007);
        assert!(
            matches!(
                track_release.ops.as_slice(),
                [GraphCommand::RemoveTrackDevice {
                    effect_id: 1_007,
                    ..
                }]
            ),
            "a track chain entry is released, never retired"
        );
        assert_eq!(
            track_release.touched_strip_ids,
            vec!["lead".to_string()],
            "the release must name the strip its chain entry left"
        );
        assert!(
            !registry.devices.contains_key("d-plugin"),
            "the registry no longer holds a device for the released instance"
        );
        assert_eq!(
            registry.strips["lead"].device_ids,
            Vec::<String>::new(),
            "the strip's chain no longer lists the released device"
        );

        let bus_release = registry.release_engine_plugin(1_009);
        assert!(
            matches!(
                bus_release.ops.as_slice(),
                [GraphCommand::RemoveBusDevice { bus_id, effect_id: 1_009 }] if *bus_id == bus_native_id
            ),
            "a bus chain entry is released through the bus op, on its own strip"
        );
        assert_eq!(
            registry.strips["verb"].device_ids,
            Vec::<String>::new(),
            "the bus chain no longer lists the released device"
        );

        assert!(
            registry.release_engine_plugin(1_007).ops.is_empty(),
            "a second release for the same instance has nothing left to unlink"
        );
    }

    /// The whole device budget the timeline admits is reachable through real
    /// batches: 128 track chains of 32 plus 64 bus chains of 32. The budget
    /// was once a flat 128 that four-devices-on-32-tracks exhausted, so the
    /// fill proves the product's own strip rules and the table's timeline term
    /// agree. One batch per strip, its mapped ops dropped: a knead device's
    /// instance is built per batch and freed with it, so the fill's peak is
    /// one strip's worth of engines, not the budget's.
    #[test]
    fn a_project_the_timeline_admits_fills_the_whole_device_budget() {
        let mut registry = GraphRegistry::default();
        let strip_batch = |track: bool, index: usize| {
            let strip = format!("{}{index}", if track { "t" } else { "b" });
            // Each arm states its own chain arithmetic: the budget is exact
            // only while the bus arm fills with MAX_BUS_DEVICES, not with the
            // track constant that happens to equal it today.
            let chain_length = if track {
                MAX_TRACK_DEVICES
            } else {
                MAX_BUS_DEVICES
            };
            let devices: Vec<Value> = (0..chain_length)
                .map(|device| {
                    json!({ "id": format!("d-{strip}-{device}"),
                            "type": "knead", "bypassed": false, "parameterValues": {} })
                })
                .collect();
            if track {
                batch(json!([{
                    "kind": "create-track-strip", "trackId": strip, "name": "T",
                    "state": strip_state(1.0), "devices": devices,
                    "honorMuted": true, "contributesAudio": true
                }]))
            } else {
                batch(json!([{
                    "kind": "create-bus-strip", "busId": strip, "name": "T",
                    "state": strip_state(1.0), "devices": devices,
                    "honorMuted": true, "contributesAudio": true
                }]))
            }
        };

        for track in 0..MAX_TIMELINE_TRACKS {
            map_unbound_batch(
                &strip_batch(true, track),
                &mut registry,
                &sample_pool(),
                48_000.0,
            )
            .expect("a track strip inside the timeline's limits must map");
        }
        for bus in 0..MAX_TIMELINE_BUSES {
            map_unbound_batch(
                &strip_batch(false, bus),
                &mut registry,
                &sample_pool(),
                48_000.0,
            )
            .expect("a bus strip inside the timeline's limits must map");
        }
        assert_eq!(registry.devices.len(), TIMELINE_CHAIN_SLOT_BUDGET);

        // Every strip is full and both strip counts are at their limits, so a
        // further strip is refused by the strip admission rules — the ceiling
        // a user actually reaches, named in its own terms.
        let mut working = registry.clone();
        let refusal = map_unbound_batch(
            &batch(json!([{
                "kind": "create-track-strip", "trackId": "t-overflow", "name": "T",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-overflow", "type": "knead", "bypassed": false,
                               "parameterValues": {} } ],
                "honorMuted": true, "contributesAudio": true
            }])),
            &mut working,
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a strip past the timeline's strip limits must refuse the batch");
        assert!(
            refusal.contains(&MAX_TIMELINE_TRACKS.to_string()) && refusal.contains("tracks"),
            "the refusal must name the strip ceiling it hit, got: {refusal}"
        );
        assert_eq!(registry.devices.len(), TIMELINE_CHAIN_SLOT_BUDGET);
    }

    /// Every native device the project holds — on any track or bus — occupies
    /// one slot of the scheduler's fixed effect table, whose timeline term is
    /// the strip rules' own chain-slot budget. The project-wide bound in
    /// `map_device` is a belt over those per-strip caps: while they hold it is
    /// unreachable, so the registry here is filled to the budget the way a
    /// strip-cap regression would, against a strip that still has chain room —
    /// only the project-wide bound is left to catch this. The engine's own
    /// refusal cannot stand in for it: it is a counter on the audio callback,
    /// so the chain splice that follows would land with no instance behind it
    /// and the batch would report a device the user cannot hear.
    #[test]
    fn a_device_past_the_project_wide_device_ceiling_refuses_the_batch() {
        let mut registry = GraphRegistry::default();
        map_unbound_batch(
            &batch(json!([{
                "kind": "create-track-strip", "trackId": "t1", "name": "T",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-live", "type": "knead", "bypassed": false,
                               "parameterValues": {} } ],
                "honorMuted": true, "contributesAudio": true
            }])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("a strip with chain room must map");
        // Synthetic fill to the budget, as if the per-strip caps had admitted
        // more than the budget holds.
        while registry.devices.len() < TIMELINE_CHAIN_SLOT_BUDGET {
            let index = registry.devices.len();
            registry.devices.insert(
                format!("d-fill-{index}"),
                DeviceEntry {
                    native_effect_id: FIRST_GRAPH_EFFECT_ID + index,
                    strip_id: "t1".to_string(),
                    origin: DeviceOrigin::Builtin(BuiltinEffectType::Knead),
                    scoring_telemetry: None,
                },
            );
        }

        let overflow = batch(json!([
            { "kind": "insert-device", "trackId": "t1", "index": 1,
              "device": { "id": "d-overflow", "type": "knead", "bypassed": false,
                          "parameterValues": {} } }
        ]));
        let mut working = registry.clone();
        let refusal = map_unbound_batch(&overflow, &mut working, &sample_pool(), 48_000.0)
            .expect_err("a device past the project-wide ceiling must refuse the batch");

        assert!(
            refusal.contains(&TIMELINE_CHAIN_SLOT_BUDGET.to_string())
                && refusal.contains("native devices"),
            "the refusal must name the ceiling it hit, got: {refusal}"
        );
    }

    #[test]
    fn an_offline_render_is_deterministic_and_a_clip_through_a_fader_is_audible() {
        let samples = sample_pool();

        let first = render_offline_batch(
            &clip_and_gain_batch(),
            &samples,
            &mut LevainBankStore::default(),
            4_800,
            48_000.0,
        )
        .expect("the render should succeed");
        let second = render_offline_batch(
            &clip_and_gain_batch(),
            &samples,
            &mut LevainBankStore::default(),
            4_800,
            48_000.0,
        )
        .expect("the render should succeed");

        assert_eq!(first, second, "same batch, same frames, same bits");
        assert!(first.iter().any(|sample| *sample != 0.0));
        // 0.5 material through the 0.5 fader the strip state asked for.
        assert_eq!(first[0], 0.25);
        assert_eq!(first[1], 0.25);
    }

    #[test]
    fn a_refused_offline_batch_renders_nothing() {
        let samples = sample_pool();
        let refused = batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(0.5),
              "devices": [], "honorMuted": true, "contributesAudio": true },
            { "kind": "schedule-clip", "playback": {
                "trackId": "t1", "source": { "sourceId": "source-a" },
                "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.1,
                "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 } } },
            { "kind": "set-track-output", "trackId": "missing", "target": { "kind": "master" } }
        ]));

        let refusal = render_offline_batch(
            &refused,
            &samples,
            &mut LevainBankStore::default(),
            4_800,
            48_000.0,
        )
        .expect_err("the whole batch must refuse before any application");
        assert!(refusal.contains("commands[2]"));

        // And the refusal really did precede application: a fresh render of
        // an empty batch over the same pool is silence, bit for bit.
        let silence = render_offline_batch(
            &batch(json!([])),
            &samples,
            &mut LevainBankStore::default(),
            4_800,
            48_000.0,
        )
        .expect("an empty batch renders");
        assert!(silence.iter().all(|sample| *sample == 0.0));
    }

    fn pan_step(track: &str, value: f64, time: f64) -> Value {
        json!({ "kind": "write-parameter",
                "target": { "kind": "track-pan", "trackId": track },
                "write": { "shape": "step", "value": value, "time": time } })
    }

    fn track_strip(track: &str) -> Value {
        json!({ "kind": "create-track-strip", "trackId": track, "name": "T",
                "state": strip_state(1.0), "devices": [],
                "honorMuted": true, "contributesAudio": true })
    }

    fn assert_monitored_graph_closes_capture(release: Value) {
        let (engine, mut driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
        // Drop the command producer before the driver reclaims its ring.
        let state = AppState::default();
        let crumbs = CrumbsState::default();
        *state.engine.lock().unwrap() = Some(engine);
        let render_input = |enabled| json!({ "kind": "set-track-input-monitoring", "trackId": "t1", "enabled": enabled });
        let first = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": [track_strip("t1"), render_input(true)] }),
            &state,
            &crumbs,
        ))
        .unwrap();
        assert_eq!(first["application"], "applied", "{first}");
        assert!(!state
            .engine
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .timeline_input_monitor_ready());

        driver.service_owner_commands();
        let mut input = [0.0; 1024];
        for frame in input.as_chunks_mut::<2>().0 {
            *frame = [0.125, -0.25];
        }
        for _ in 0..4 {
            driver.deliver_input(&input, 2).unwrap();
        }
        let pcm = driver.render_pcm(128).unwrap();
        assert!(pcm
            .as_chunks::<2>()
            .0
            .iter()
            .all(|frame| *frame == [0.125, -0.25]));
        let position =
            block_on_test(crate::commands::engine_transport::engine_transport_position(&state))
                .unwrap();
        assert_eq!(position.input_monitor_ready, Some(true));

        let stopped = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": [release] }),
            &state,
            &crumbs,
        ))
        .unwrap();
        assert_eq!(stopped["application"], "applied", "{stopped}");
        driver.service_owner_commands();
        assert!(matches!(
            driver.deliver_input(&input, 2),
            Err(daw_engine::audio_thread::CaptureFixtureError::InputNotOpen)
        ));
        assert!(driver
            .render_pcm(128)
            .unwrap()
            .iter()
            .all(|sample| *sample == 0.0));
    }

    #[test]
    fn disabling_monitoring_closes_default_capture() {
        assert_monitored_graph_closes_capture(
            json!({ "kind": "set-track-input-monitoring", "trackId": "t1", "enabled": false }),
        );
    }

    #[test]
    fn releasing_track_input_carrier_closes_default_capture() {
        assert_monitored_graph_closes_capture(
            json!({ "kind": "release-track-input-carrier", "trackId": "t1" }),
        );
    }

    /// The RT-side automation queue holds eight pending writes per parameter
    /// and drops the ninth with only a counter. The batch must refuse whole
    /// instead: a ninth step on one parameter names the batch unrenderable.
    #[test]
    fn a_batch_with_nine_step_writes_on_one_parameter_refuses_whole() {
        let mut commands = vec![track_strip("t1")];
        for index in 0..=AUTOMATION_QUEUE_CAPACITY {
            commands.push(pan_step("t1", 0.1, 1.0 + index as f64));
        }
        let refusal = map_unbound_batch(
            &batch(Value::Array(commands)),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("the ninth pending write on one parameter must refuse the batch");

        assert!(
            refusal.contains("automation-queue-capacity"),
            "the refusal must name the queue, got: {refusal}"
        );
        // The command past the capacity is the one named — creation is
        // commands[0], the writes follow.
        assert!(refusal.contains(&format!("commands[{}]", AUTOMATION_QUEUE_CAPACITY + 1)));
    }

    #[test]
    fn a_batch_filling_one_parameters_queue_exactly_maps() {
        let mut commands = vec![track_strip("t1")];
        for index in 0..AUTOMATION_QUEUE_CAPACITY {
            commands.push(pan_step("t1", 0.1, 1.0 + index as f64));
        }

        map_unbound_batch(
            &batch(Value::Array(commands)),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("exactly the queue's capacity must map");
    }

    /// The ledger is per parameter, not per batch: full queues on two strips,
    /// on two parameters of one strip, and on a device queue beside them must
    /// not pool into one count — and the write past the device window must
    /// refuse on its own queue's law.
    #[test]
    fn queue_budgets_do_not_conflate_distinct_parameters_strips_or_devices() {
        let mut commands = vec![
            track_strip("t1"),
            track_strip("t2"),
            json!({ "kind": "insert-device", "trackId": "t1", "index": 0,
                    "device": { "id": "d1", "type": "knead", "bypassed": false,
                                "parameterValues": {} } }),
        ];
        for index in 0..AUTOMATION_QUEUE_CAPACITY {
            let time = 1.0 + index as f64;
            commands.push(pan_step("t1", 0.1, time));
            commands.push(pan_step("t2", 0.1, time));
            // The fader carries the creation write (a replace holding one
            // slot), so capacity minus one steps still fit.
            if index + 1 < AUTOMATION_QUEUE_CAPACITY {
                commands.push(json!({ "kind": "write-parameter",
                    "target": { "kind": "track-fader", "trackId": "t1" },
                    "write": { "shape": "step", "value": 0.5, "time": time } }));
            }
        }
        for index in 0..DEVICE_PARAM_QUEUE_CAPACITY {
            commands.push(json!({ "kind": "write-device-parameter",
                "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d1",
                            "parameterId": "shift_semitones" },
                "write": { "shape": "step", "value": 1.0, "time": 1.0 + index as f64 } }));
        }

        map_unbound_batch(
            &batch(Value::Array(commands.clone())),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("full-but-not-overflowing queues on distinct targets must map");

        commands.push(json!({ "kind": "write-device-parameter",
            "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d1",
                        "parameterId": "shift_semitones" },
            "write": { "shape": "step", "value": 1.0, "time": 99.0 } }));
        let refusal = map_unbound_batch(
            &batch(Value::Array(commands)),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("the pending device write past the window must refuse the batch");
        assert!(refusal.contains("device-param-queue-capacity"));
    }

    /// The queue ledger survives the batch: what one accepted batch leaves
    /// queued on a parameter counts against the next batch's budget — the
    /// engine's queue is one queue, however many batches filled it — and a
    /// locate releases exactly what the engine's own seek law drops.
    #[test]
    fn the_queue_ledger_carries_across_batches_and_a_locate_releases_it() {
        let mut registry = GraphRegistry::default();
        let mut fill = vec![track_strip("t1")];
        for index in 0..AUTOMATION_QUEUE_CAPACITY {
            fill.push(pan_step("t1", 0.1, 1.0 + index as f64));
        }
        map_unbound_batch(
            &batch(Value::Array(fill)),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("filling the queue in one batch maps");

        // The next batch sees the queue the last one filled — modelled
        // against an empty engine it would map, and the engine would drop it
        // render-side with only a counter.
        let mut working = registry.clone();
        let refusal = map_unbound_batch(
            &batch(json!([pan_step("t1", 0.2, 99.0)])),
            &mut working,
            &sample_pool(),
            48_000.0,
        )
        .expect_err("the ninth cross-batch write on one parameter must refuse");
        assert!(
            refusal.contains("automation-queue-capacity"),
            "the refusal must name the queue, got: {refusal}"
        );

        // A locate drops every queued write stamped at or past its target
        // (`RampedParam::cancel_from`); the ledger mirrors it, so the write
        // behind the locate fits again.
        map_unbound_batch(
            &batch(json!([
                { "kind": "set-transport", "playing": true, "positionSeconds": 0.0 },
                pan_step("t1", 0.2, 1.0)
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("the locate releases the ledger for the write behind it");
    }

    fn knead_insert(track: &str, device: &str) -> Value {
        json!({ "kind": "insert-device", "trackId": track, "index": 0,
                "device": { "id": device, "type": "knead", "bypassed": false,
                            "parameterValues": {} } })
    }

    fn device_step(track: &str, device: &str, value: f64, time: f64) -> Value {
        json!({ "kind": "write-device-parameter",
                "target": { "kind": "device-parameter", "trackId": track, "deviceId": device,
                            "parameterId": "shift_semitones" },
                "write": { "shape": "step", "value": value, "time": time } })
    }

    fn device_hold(track: &str, device: &str, parameter: &str, time: f64) -> Value {
        json!({ "kind": "write-device-parameter",
                "target": { "kind": "device-parameter", "trackId": track,
                            "deviceId": device, "parameterId": parameter },
                "write": { "shape": "hold", "time": time } })
    }

    /// Push one mapped batch behind a fence, exactly as
    /// `EngineHandle::send_graph_batch` publishes the live ones — the fence
    /// is what the drain counts, so the ledger's batch numbers only line up
    /// when the test fences too.
    fn send_mapped(renderer: &mut OfflineRenderer, ops: Vec<GraphCommand>) {
        renderer
            .push(GraphCommand::BeginBatch {
                commands: ops.len(),
            })
            .expect("the fence fits");
        for op in ops {
            renderer.push(op).expect("the batch fits");
        }
    }

    /// The full admission cycle of one live batch, driven synchronously:
    /// release what the echo proves landed, map against a working clone,
    /// send behind a fence, commit the clone.
    fn admit_and_send(
        registry: &mut GraphRegistry,
        renderer: &mut OfflineRenderer,
        commands: Value,
        samples: &TimelineSamplePool,
    ) -> Result<(), String> {
        registry.release_landed(renderer.graph_progress());
        let mut working = registry.clone();
        let mapped = map_unbound_batch(&batch(commands), &mut working, samples, 48_000.0)?;
        send_mapped(renderer, mapped.ops);
        *registry = working;
        Ok(())
    }

    #[test]
    fn device_hold_native_ledger_cancels_only_its_parameter_and_rolls_back_refusal() {
        let samples = sample_pool();
        let mut registry = GraphRegistry::default();
        let mut renderer = OfflineRenderer::new(48_000.0, 256);
        let mut fill = vec![track_strip("t1"), knead_insert("t1", "d1")];
        for index in 0..DEVICE_PARAM_QUEUE_CAPACITY {
            fill.push(json!({ "kind": "write-device-parameter",
                "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d1",
                    "parameterId": if index % 2 == 0 { "shift_semitones" } else { "retune_speed_ms" } },
                "write": { "shape": "step", "time": 1.0, "value": 0.25 } }));
        }
        admit_and_send(&mut registry, &mut renderer, Value::Array(fill), &samples).unwrap();
        let hold = device_hold("t1", "d1", "shift_semitones", 1.0);
        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([hold.clone()]),
            &samples,
        )
        .unwrap();
        let effect = registry.devices["d1"].native_effect_id;
        assert_eq!(registry.device_param_pending[&effect].len(), 32);
        assert!(registry.device_param_pending[&effect]
            .iter()
            .all(|stamp| stamp.param == DeviceParamTarget::Builtin(DeviceParam::RetuneSpeedMs)));
        let step = device_step("t1", "d1", 0.6, 1.0);
        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([step.clone()]),
            &samples,
        )
        .unwrap();
        let mut overflow = vec![hold.clone()];
        overflow.extend(std::iter::repeat_n(step.clone(), 33));
        let before = registry.batches_sent;
        assert!(admit_and_send(
            &mut registry,
            &mut renderer,
            Value::Array(overflow),
            &samples
        )
        .unwrap_err()
        .contains("device-param-queue-capacity"));
        assert_eq!(registry.batches_sent, before);
        assert_eq!(registry.device_param_pending[&effect].len(), 33);
        assert!(registry.device_param_pending[&effect]
            .iter()
            .any(|stamp| stamp.param == DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones)));
        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([hold.clone()]),
            &samples,
        )
        .unwrap();
        let b_step = json!({ "kind": "write-device-parameter",
            "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d1",
                        "parameterId": "retune_speed_ms" },
            "write": { "shape": "step", "time": 2.0, "value": 0.25 } });
        admit_and_send(
            &mut registry,
            &mut renderer,
            Value::Array(vec![b_step; 32]),
            &samples,
        )
        .unwrap();
        admit_and_send(&mut registry, &mut renderer, json!([hold]), &samples).unwrap();
        assert_eq!(
            registry.device_param_pending[&effect].len(),
            64,
            "A Hold cannot release B headroom"
        );
        assert!(
            admit_and_send(&mut registry, &mut renderer, json!([step]), &samples)
                .unwrap_err()
                .contains("device-param-queue-capacity")
        );
        assert!(
            serde_json::from_value::<GraphBatchPayload>(json!({ "schemaVersion": 1,
                "commands": [{ "kind": "write-device-parameter",
                    "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d1",
                                "parameterId": "shift_semitones" },
                    "write": { "shape": "ramp-to", "value": 1, "startTime": 0, "landTime": 1 }
                }]
            }))
            .is_err()
        );
    }

    #[test]
    fn live_vca_zero_then_half_replays_raw_gain_once_into_actual_pcm() {
        let samples = sample_pool();
        let mut registry = GraphRegistry::default();
        let mut renderer = OfflineRenderer::new(48_000.0, 128);
        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([
                { "kind": "create-track-strip", "trackId": "t1", "name": "VCA member",
                  "state": { "gain": 3, "pan": 0, "muted": false,
                             "soloGated": false, "vcaMultiplier": 0 },
                  "devices": [], "honorMuted": true, "contributesAudio": true },
                { "kind": "schedule-clip", "playback": {
                    "trackId": "t1", "source": { "sourceId": "source-a" },
                    "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.1,
                    "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
                } },
                { "kind": "set-transport", "playing": true, "positionSeconds": 0,
                  "locate": false }
            ]),
            &samples,
        )
        .unwrap();
        let (zero_left, zero_right) = renderer.render(64);
        assert_eq!(zero_left.len(), 64);
        assert_eq!(zero_right.len(), 64);
        assert!(zero_left
            .iter()
            .chain(&zero_right)
            .all(|value| *value == 0.0));
        let change = json!([
            { "kind": "set-strip-vca-multiplier", "trackId": "t1", "multiplier": 0.5 },
            { "kind": "write-parameter", "target": { "kind": "track-fader", "trackId": "t1" },
              "write": { "shape": "hold", "time": 64.0 / 48_000.0 } },
            { "kind": "write-parameter", "target": { "kind": "track-fader", "trackId": "t1" },
              "write": { "shape": "step", "value": 3, "time": 64.0 / 48_000.0 } }
        ]);
        admit_and_send(&mut registry, &mut renderer, change, &samples).unwrap();
        assert_eq!(registry.strips["t1"].vca_multiplier, 0.5);
        let (half_left, half_right) = renderer.render(64);
        assert_eq!(half_left.len(), 64);
        assert_eq!(half_right.len(), 64);
        assert!(half_left
            .iter()
            .chain(&half_right)
            .all(|value| (*value - 0.75).abs() < 1e-6));
        let before = registry.batches_sent;
        assert!(admit_and_send(
            &mut registry,
            &mut renderer,
            json!([
                { "kind": "set-strip-vca-multiplier", "trackId": "t1", "multiplier": 0.25 },
                { "kind": "write-parameter",
                  "target": { "kind": "track-fader", "trackId": "missing" },
                  "write": { "shape": "step", "value": 1, "time": 0 } }
            ]),
            &samples,
        )
        .is_err());
        assert_eq!(registry.strips["t1"].vca_multiplier, 0.5);
        assert_eq!(registry.batches_sent, before);
    }

    #[test]
    fn live_vca_removed_fader_restores_raw_base_and_recovers_from_zero() {
        for multiplier in [0.0, 1.0] {
            let samples = sample_pool();
            let mut registry = GraphRegistry::default();
            let mut renderer = OfflineRenderer::new(48_000.0, 128);
            admit_and_send(
                &mut registry,
                &mut renderer,
                json!([
                    { "kind": "create-track-strip", "trackId": "t1", "name": "Member",
                      "state": { "gain": 1.5, "pan": 0, "muted": false,
                                 "soloGated": false, "vcaMultiplier": multiplier },
                      "devices": [], "honorMuted": true, "contributesAudio": true },
                    { "kind": "schedule-clip", "playback": {
                        "trackId": "t1", "source": { "sourceId": "source-a" },
                        "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.1,
                        "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
                    } },
                    { "kind": "write-parameter",
                      "target": { "kind": "track-fader", "trackId": "t1" },
                      "write": { "shape": "step", "time": 0, "value": 0.25 } },
                    { "kind": "write-parameter",
                      "target": { "kind": "track-fader", "trackId": "t1" },
                      "write": { "shape": "step", "time": 0.01, "value": 0.8 } },
                    { "kind": "set-transport", "playing": true, "positionSeconds": 0,
                      "locate": false }
                ]),
                &samples,
            )
            .unwrap();
            let automated = (0.125 * multiplier) as f32;
            let (automated_left, automated_right) = renderer.render(64);
            assert_eq!(automated_left.len(), 64);
            assert_eq!(automated_right.len(), 64);
            assert!(automated_left
                .iter()
                .chain(&automated_right)
                .all(|value| (*value - automated).abs() < 1e-6));
            let hold = json!({ "kind": "write-parameter",
                "target": { "kind": "track-fader", "trackId": "t1" },
                "write": { "shape": "hold", "time": 64.0 / 48_000.0 } });
            let replay = json!({ "kind": "write-parameter",
                "target": { "kind": "track-fader", "trackId": "t1" },
                "write": { "shape": "step", "time": 64.0 / 48_000.0, "value": 1.5 } });
            let before = registry.batches_sent;
            assert!(admit_and_send(
                &mut registry,
                &mut renderer,
                json!([
                    hold.clone(), replay.clone(),
                    { "kind": "set-strip-vca-multiplier", "trackId": "missing", "multiplier": 0.5 }
                ]),
                &samples,
            )
            .is_err());
            assert_eq!(registry.batches_sent, before);
            let (rejected_left, rejected_right) = renderer.render(64);
            assert_eq!(rejected_left.len(), 64);
            assert_eq!(rejected_right.len(), 64);
            assert!(rejected_left
                .iter()
                .chain(&rejected_right)
                .all(|value| (*value - automated).abs() < 1e-6));
            admit_and_send(
                &mut registry,
                &mut renderer,
                json!([hold, replay]),
                &samples,
            )
            .unwrap();
            let restored = (0.75 * multiplier) as f32;
            let (restored_left, restored_right) = renderer.render(64);
            assert_eq!(restored_left.len(), 64);
            assert_eq!(restored_right.len(), 64);
            assert!(restored_left
                .iter()
                .chain(&restored_right)
                .all(|value| (*value - restored).abs() < 1e-6));
            admit_and_send(
                &mut registry,
                &mut renderer,
                json!([
                    { "kind": "set-strip-vca-multiplier", "trackId": "t1", "multiplier": 0.5 },
                    { "kind": "write-parameter",
                      "target": { "kind": "track-fader", "trackId": "t1" },
                      "write": { "shape": "hold", "time": 192.0 / 48_000.0 } },
                    { "kind": "write-parameter",
                      "target": { "kind": "track-fader", "trackId": "t1" },
                      "write": { "shape": "step", "time": 192.0 / 48_000.0, "value": 1.5 } }
                ]),
                &samples,
            )
            .unwrap();
            let (final_left, final_right) = renderer.render(512);
            assert_eq!(final_left.len(), 512);
            assert_eq!(final_right.len(), 512);
            assert!(
                final_left
                    .iter()
                    .chain(&final_right)
                    .all(|value| (*value - 0.375).abs() < 1e-6),
                "the removed lane's old .8 Step must not return at frame 480"
            );
        }
    }

    #[test]
    fn device_hold_future_time_and_invalid_identity_preserve_the_whole_batch() {
        let samples = sample_pool();
        let mut registry = GraphRegistry::default();
        let mut renderer = OfflineRenderer::new(48_000.0, 128);
        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([
                track_strip("t1"), knead_insert("t1", "d1"),
                device_step("t1", "d1", 1.0, 0.5),
                device_step("t1", "d1", 2.0, 1.0),
                { "kind": "write-device-parameter",
                  "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d1",
                              "parameterId": "retune_speed_ms" },
                  "write": { "shape": "step", "time": 1, "value": 3 } }
            ]),
            &samples,
        )
        .unwrap();
        let effect = registry.devices["d1"].native_effect_id;
        let hold = device_hold("t1", "d1", "shift_semitones", 0.75);
        for (track, device, parameter, time) in [
            ("wrong", "d1", "shift_semitones", 0.75),
            ("t1", "missing", "shift_semitones", 0.75),
            ("t1", "d1", "unknown", 0.75),
            ("t1", "d1", "shift_semitones", -1.0),
            ("t1", "d1", "shift_semitones", 1e20),
        ] {
            let before = registry.batches_sent;
            assert!(admit_and_send(
                &mut registry,
                &mut renderer,
                json!([hold.clone(), device_hold(track, device, parameter, time)]),
                &samples,
            )
            .is_err());
            assert_eq!(registry.device_param_pending[&effect].len(), 3);
            assert_eq!(registry.batches_sent, before);
        }
        admit_and_send(&mut registry, &mut renderer, json!([hold]), &samples).unwrap();
        let retained = &registry.device_param_pending[&effect];
        assert_eq!(retained.len(), 2);
        assert_eq!(
            retained[0].param,
            DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones)
        );
        assert_eq!(retained[0].at_frame, 24_000);
        assert_eq!(
            retained[1].param,
            DeviceParamTarget::Builtin(DeviceParam::RetuneSpeedMs)
        );
        assert_eq!(retained[1].at_frame, 48_000);
        for multiplier in [-1.0, f64::MAX] {
            assert!(admit_and_send(
                &mut registry,
                &mut renderer,
                json!([{ "kind": "set-strip-vca-multiplier", "trackId": "t1",
                         "multiplier": multiplier }]),
                &samples,
            )
            .is_err());
            assert_eq!(registry.strips["t1"].vca_multiplier, 1.0);
        }
    }

    #[test]
    fn device_hold_resolves_hosted_aliases_to_the_same_u32_queue_identity() {
        let mut registry = registry_holding_a_bound_hosted_plugin();
        let mapped = map_bound_batch(
            &batch(json!([
                { "kind": "write-device-parameter",
                  "target": { "kind": "device-parameter", "trackId": "lead",
                              "deviceId": "d-plugin", "parameterId": "042" },
                  "write": { "shape": "step", "time": 0.5, "value": 0.1 } },
                { "kind": "write-device-parameter",
                  "target": { "kind": "device-parameter", "trackId": "lead",
                              "deviceId": "d-plugin", "parameterId": "42" },
                  "write": { "shape": "step", "time": 1, "value": 0.2 } },
                { "kind": "write-device-parameter",
                  "target": { "kind": "device-parameter", "trackId": "lead",
                              "deviceId": "d-plugin", "parameterId": "43" },
                  "write": { "shape": "step", "time": 1, "value": 0.3 } },
                device_hold("lead", "d-plugin", "42", 0.75)
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached("inst-1", 1_007),
        )
        .unwrap();
        assert!(matches!(
            mapped.ops.last(),
            Some(GraphCommand::HoldDeviceParam {
                effect_id: 1_007,
                param: DeviceParamTarget::Hosted { id: 42 },
                at_frame: 36_000
            })
        ));
        let retained = &registry.device_param_pending[&1_007];
        assert_eq!(retained.len(), 2);
        assert_eq!(retained[0].param, DeviceParamTarget::Hosted { id: 42 });
        assert_eq!(retained[0].at_frame, 24_000);
        assert_eq!(retained[1].param, DeviceParamTarget::Hosted { id: 43 });
        for parameter in ["knead", "4294967296"] {
            assert!(map_bound_batch(
                &batch(json!([device_hold("lead", "d-plugin", parameter, 0.0)])),
                &mut registry.clone(),
                &sample_pool(),
                48_000.0,
                &attached("inst-1", 1_007),
            )
            .is_err());
        }
    }

    #[test]
    fn live_vca_mute_and_solo_steps_preserve_the_prefader_send_distinction() {
        for (gate, expected) in [("track-mute-gate", 0.25f32), ("track-solo-gate", 0.0)] {
            let samples = sample_pool();
            let mut registry = GraphRegistry::default();
            let mut renderer = OfflineRenderer::new(48_000.0, 128);
            admit_and_send(
                &mut registry,
                &mut renderer,
                json!([
                    { "kind": "create-track-strip", "trackId": "t1", "name": "Source",
                      "state": strip_state(0.0), "devices": [], "honorMuted": true,
                      "contributesAudio": true },
                    { "kind": "create-bus-strip", "busId": "cue", "name": "Cue",
                      "state": strip_state(1.0), "devices": [], "honorMuted": true,
                      "contributesAudio": false },
                    { "kind": "add-send", "trackId": "t1", "busId": "cue",
                      "tap": "pre-fader", "level": 0.5 },
                    { "kind": "schedule-clip", "playback": {
                        "trackId": "t1", "source": { "sourceId": "source-a" },
                        "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 1,
                        "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
                    } },
                    { "kind": "set-strip-vca-multiplier", "trackId": "t1", "multiplier": 0.5 },
                    { "kind": "write-parameter",
                      "target": { "kind": "track-fader", "trackId": "t1" },
                      "write": { "shape": "step", "time": 0, "value": 0 } },
                    { "kind": "write-parameter", "target": { "kind": gate, "trackId": "t1" },
                      "write": { "shape": "step", "time": 0, "value": 0 } },
                    { "kind": "set-transport", "playing": true, "positionSeconds": 0,
                      "locate": false }
                ]),
                &samples,
            )
            .unwrap();
            let (edge_left, edge_right) = renderer.render(128);
            assert_eq!(edge_left.len(), 128);
            assert_eq!(edge_right.len(), 128);
            assert_eq!(
                edge_left[0], 0.25,
                "{gate} retains the old level at the edge"
            );
            assert_eq!(
                edge_right[0], 0.25,
                "{gate} retains the old level at the edge"
            );
            for (index, (left, right)) in edge_left.iter().zip(&edge_right).enumerate() {
                let edge_expected = if gate == "track-solo-gate" {
                    // The solo gate precedes the cue tap and follows the existing
                    // 5 ms one-pole, using the old level before each advance.
                    (0.25 * (-(index as f64) / (48_000.0 * 0.005)).exp()) as f32
                } else {
                    0.25
                };
                assert!(
                    (*left - edge_expected).abs() < 1e-6,
                    "{gate} left cue edge at frame {index}"
                );
                assert!(
                    (*right - edge_expected).abs() < 1e-6,
                    "{gate} right cue edge at frame {index}"
                );
            }
            // 4,096 frames exceed 17 time constants and the gate's snap bound.
            // The one-second source remains active for closure and restoration.
            let (settling_left, settling_right) = renderer.render(4_096 - 128);
            assert_eq!(settling_left.len(), 4_096 - 128);
            assert_eq!(settling_right.len(), 4_096 - 128);
            let (closed_left, closed_right) = renderer.render(128);
            assert_eq!(closed_left.len(), 128);
            assert_eq!(closed_right.len(), 128);
            assert!(
                closed_left
                    .iter()
                    .chain(&closed_right)
                    .all(|value| *value == expected),
                "{gate} settled cue PCM while the source is active"
            );
            admit_and_send(
                &mut registry,
                &mut renderer,
                json!([
                    { "kind": "write-parameter", "target": { "kind": gate, "trackId": "t1" },
                      "write": { "shape": "step", "time": 4_224.0 / 48_000.0, "value": 1 } }
                ]),
                &samples,
            )
            .unwrap();
            let (opening_left, opening_right) = renderer.render(4_096);
            assert_eq!(opening_left.len(), 4_096);
            assert_eq!(opening_right.len(), 4_096);
            assert_eq!(
                opening_left[0], expected,
                "{gate} reopening keeps the closed edge"
            );
            assert_eq!(
                opening_right[0], expected,
                "{gate} reopening keeps the closed edge"
            );
            let (restored_left, restored_right) = renderer.render(128);
            assert_eq!(restored_left.len(), 128);
            assert_eq!(restored_right.len(), 128);
            assert!(
                restored_left
                    .iter()
                    .chain(&restored_right)
                    .all(|value| *value == 0.25),
                "{gate} restores the cue before the source ends"
            );
            assert_eq!(
                renderer.timeline_diagnostics(),
                TimelineRtDiagnosticsSnapshot::default()
            );
        }
    }

    /// Debt 1+2's discriminating case: more sequential single-write batches
    /// than either fixed queue holds, against one device parameter and one
    /// automation parameter, with the engine draining between batches. Every
    /// batch admits, because the progress echo releases what landed — under
    /// the old monotonic ledger the first device write past the window refused
    /// for the life of the session.
    #[test]
    fn landed_writes_release_the_ledger_for_later_batches() {
        let samples = sample_pool();
        let mut registry = GraphRegistry::default();
        let mut renderer = OfflineRenderer::new(48_000.0, 64);

        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([
                track_strip("t1"),
                knead_insert("t1", "d1"),
                { "kind": "set-transport", "playing": true, "positionSeconds": 0.0 },
            ]),
            &samples,
        )
        .expect("the setup batch maps");
        renderer.render(512);

        for round in 0..=(DEVICE_PARAM_QUEUE_CAPACITY + AUTOMATION_QUEUE_CAPACITY) {
            admit_and_send(
                &mut registry,
                &mut renderer,
                json!([
                    device_step("t1", "d1", round as f64, 0.0),
                    pan_step("t1", 0.1, 0.0),
                ]),
                &samples,
            )
            .unwrap_or_else(|reason| {
                panic!("write round {round} must admit once earlier writes landed: {reason}")
            });
            renderer.render(512);
        }

        // Everything sent has landed and the last echo covers it: the ledger
        // drains to empty, not merely below capacity.
        registry.release_landed(renderer.graph_progress());
        assert!(registry.device_param_pending.is_empty());
        assert!(registry.automation_pending.is_empty());
    }

    /// The release law's other half: the ledger subtracts nothing the echo
    /// has not proven. A stale echo (taken before the writes rendered)
    /// releases nothing and the next write refuses; the fresh echo then
    /// frees the window. A landed batch whose stamp is still ahead of the
    /// playhead stays charged too — both halves of the proof are required.
    #[test]
    fn the_ledger_never_releases_ahead_of_the_echo() {
        let samples = sample_pool();
        let mut registry = GraphRegistry::default();
        // The largest batch this test sends is a full device-parameter window
        // behind its batch fence, and `OfflineRenderer::render` drains the ring
        // before that batch is pushed — so the strip setup ahead of it has
        // already left. A literal would silently cap the batch the moment the
        // window grows, and the test would then fail on the ring rather than on
        // the ledger it is about.
        let mut renderer = OfflineRenderer::new(48_000.0, DEVICE_PARAM_QUEUE_CAPACITY + 1);

        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([
                track_strip("t1"),
                knead_insert("t1", "d1"),
                { "kind": "set-transport", "playing": true, "positionSeconds": 0.0 },
            ]),
            &samples,
        )
        .expect("the setup batch maps");
        renderer.render(512);
        // The echo the fill batch will lag behind: batch 1 applied, one
        // block rendered.
        let stale = renderer.graph_progress();

        let fill: Vec<Value> = (0..DEVICE_PARAM_QUEUE_CAPACITY)
            .map(|index| device_step("t1", "d1", index as f64, 0.0))
            .collect();
        admit_and_send(&mut registry, &mut renderer, Value::Array(fill), &samples)
            .expect("filling the window exactly maps");

        // The fill batch is sent but its echo has not arrived: releasing
        // against the stale snapshot must free nothing — its stamps sit at
        // frame 0, behind the stale playhead, so only the batch horizon
        // stands between this ledger and an under-refusal.
        registry.release_landed(stale);
        let mut working = registry.clone();
        let refusal = map_unbound_batch(
            &batch(json!([device_step("t1", "d1", 9.0, 0.0)])),
            &mut working,
            &samples,
            48_000.0,
        )
        .expect_err("a write past the unproven window must refuse");
        assert!(refusal.contains("device-param-queue-capacity"));

        // The engine drains the fill; the fresh echo proves it landed.
        renderer.render(512);
        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([device_step("t1", "d1", 9.0, 0.0)]),
            &samples,
        )
        .expect("the write admits once the echo proves the window landed");
        renderer.render(512);

        // A write stamped ahead of the playhead is applied but not landed:
        // its batch is behind the echoed horizon, its stamp is not, so it
        // stays charged.
        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([device_step("t1", "d1", 10.0, 100.0)]),
            &samples,
        )
        .expect("a future-stamped write admits into a freed window");
        renderer.render(512);
        registry.release_landed(renderer.graph_progress());
        let pending: usize = registry.device_param_pending.values().map(Vec::len).sum();
        assert_eq!(
            pending, 1,
            "the unreached future stamp must stay charged after every landed one released"
        );
    }

    /// The release proof's boundary, pinned on the frame it turns on. Both
    /// other ledger tests stamp far from the playhead, so the `<` in
    /// [`GraphRegistry::release_landed`] could be `<=` and go unnoticed — and
    /// `<=` under-releases by exactly one block: a write stamped at the echoed
    /// playhead is due in the block that has not run yet, so it still occupies
    /// its engine slot, and freeing its ledger slot would let a later batch
    /// overflow the queue the engine drops render-side with only a counter.
    #[test]
    fn a_stamp_at_the_echoed_playhead_stays_charged_until_the_next_block() {
        const BLOCK: u64 = 512;
        let samples = sample_pool();
        let mut registry = GraphRegistry::default();
        let mut renderer = OfflineRenderer::new(48_000.0, 64);

        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([
                track_strip("t1"),
                knead_insert("t1", "d1"),
                { "kind": "set-transport", "playing": true, "positionSeconds": 0.0 },
            ]),
            &samples,
        )
        .expect("the setup batch maps");
        renderer.render(BLOCK as usize);

        // Stamped at the frame the *next* render will leave the playhead on,
        // so the echo that proves this batch applied echoes a playhead equal
        // to the stamp — the one frame the two predicates disagree about.
        let boundary = BLOCK * 2;
        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([device_step("t1", "d1", 1.0, boundary as f64 / 48_000.0)]),
            &samples,
        )
        .expect("the boundary write admits");
        renderer.render(BLOCK as usize);

        let progress = renderer.graph_progress();
        assert_eq!(
            progress.playhead_frame, boundary,
            "the echo must land exactly on the stamp for this test to discriminate"
        );
        registry.release_landed(progress);
        let charged: usize = registry.device_param_pending.values().map(Vec::len).sum();
        assert_eq!(
            charged, 1,
            "a stamp at the echoed playhead is due in the block that has not run: it stays charged"
        );

        // One more block carries the playhead past the stamp — the engine pops
        // it, and only now may the ledger.
        renderer.render(BLOCK as usize);
        registry.release_landed(renderer.graph_progress());
        assert!(
            registry.device_param_pending.is_empty(),
            "the stamp releases once the echoed playhead is strictly past it"
        );
    }

    /// A loop region two render blocks long, so a pass is exactly two blocks
    /// and its seam falls on a block boundary.
    const LOOP_END_FRAME: u64 = 1_024;

    /// Install the region as a loose command, the way `engine_transport_set_maps`
    /// does: the loop is not part of a graph batch, so it must not advance the
    /// fence horizon the ledger numbers against.
    fn install_loop(renderer: &mut OfflineRenderer) {
        renderer
            .push(GraphCommand::SetLoopRegion(
                daw_engine::transport_map::LoopRegion {
                    enabled: true,
                    start_frame: 0,
                    end_frame: LOOP_END_FRAME,
                },
            ))
            .expect("the loose loop command fits");
    }

    /// The release proof's loop half. A stamp inside the loop region is
    /// consumed on every pass, but the echoed playhead is pinned below the
    /// region's end forever, so the playhead proof alone charges that stamp for
    /// the life of the session — the starvation that makes a looping session's
    /// parameter edits refuse. The seam proves what the playhead cannot, and
    /// only a *whole* pass does: one seam after the stamp is known queued ends
    /// the pass it arrived in, which says nothing about a stamp the playhead
    /// was already past.
    ///
    /// Both of the proof's bounds are strict, and the region's own end is where
    /// that matters: the closing pass walks *to* `last_wrap_frame` without
    /// rendering it, so a stamp sitting exactly there is one the engine has
    /// never popped and never will while the region holds. It stays charged
    /// forever, and that is the correct answer — the ledger over-refuses rather
    /// than freeing a slot the engine still owes.
    #[test]
    fn a_stamp_a_whole_loop_pass_walked_past_releases_on_the_seam() {
        const STAMP: u64 = 768;
        let samples = sample_pool();
        let mut registry = GraphRegistry::default();
        let mut renderer = OfflineRenderer::new(48_000.0, 64);
        install_loop(&mut renderer);

        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([
                track_strip("t1"),
                { "kind": "set-transport", "playing": true, "positionSeconds": 0.0 },
            ]),
            &samples,
        )
        .expect("the setup batch maps");
        renderer.render(512);

        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([
                pan_step("t1", 0.1, STAMP as f64 / 48_000.0),
                pan_step("t1", 0.2, LOOP_END_FRAME as f64 / 48_000.0),
            ]),
            &samples,
        )
        .expect("the writes admit");

        // The block that drains it is the one that closes the seam, so the
        // engine walks past the stamp and reports a playhead below it.
        renderer.render(512);
        let closed = renderer.graph_progress();
        assert_eq!(closed.loop_wraps, 1);
        assert!(
            closed.playhead_frame < STAMP,
            "the pinned playhead is what makes this stamp unprovable without the seam"
        );

        let charged = |registry: &GraphRegistry| -> usize {
            registry.automation_pending.values().map(Vec::len).sum()
        };

        registry.release_landed(closed);
        assert_eq!(
            charged(&registry),
            2,
            "the first echo proving the batch drained only anchors the seam count"
        );

        renderer.render(LOOP_END_FRAME as usize);
        assert_eq!(renderer.graph_progress().loop_wraps, 2);
        registry.release_landed(renderer.graph_progress());
        assert_eq!(
            charged(&registry),
            2,
            "one seam after the anchor only ends the pass the stamp arrived in"
        );

        renderer.render(LOOP_END_FRAME as usize);
        let walked = renderer.graph_progress();
        assert_eq!(walked.loop_wraps, 3);
        assert_eq!(
            walked.last_wrap_frame, LOOP_END_FRAME,
            "the pass walked to the region's end, so a stamp there is the boundary case"
        );
        registry.release_landed(walked);
        let left: Vec<u64> = registry
            .automation_pending
            .values()
            .flatten()
            .map(|stamp| stamp.at_frame)
            .collect();
        assert_eq!(
            left,
            vec![LOOP_END_FRAME],
            "a whole pass ran with both stamps queued, but it only popped the one below its walk"
        );
    }

    /// The number a batch reports is the number its own writes were charged
    /// against, and it counts *every* fence this process publishes — including
    /// the transport maps install, which sends its own batch from
    /// `commands::engine_transport` rather than through `map_batch`. A caller
    /// compares it against the engine's `batches_applied`, which numbers
    /// fences without caring who sent them, so a fence this counter skipped
    /// would leave every later batch numbered below the count it is held
    /// against.
    #[test]
    fn a_batchs_reported_number_is_the_one_its_writes_were_charged_against() {
        let samples = sample_pool();
        let mut registry = GraphRegistry::default();
        let mut renderer = OfflineRenderer::new(48_000.0, 64);

        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([
                track_strip("t1"),
                { "kind": "set-transport", "playing": true, "positionSeconds": 0.0 },
            ]),
            &samples,
        )
        .expect("the setup batch maps");
        assert_eq!(registry.batches_sent, 1);

        // The maps install's fence, published outside `map_batch`.
        let maps_batch = registry.record_fenced_batch();
        assert_eq!(maps_batch, 2);

        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([pan_step("t1", 0.1, 1.0)]),
            &samples,
        )
        .expect("the write admits");

        assert_eq!(
            registry.batches_sent, 3,
            "the write's batch is numbered after the maps fence, not over it"
        );
        let charged: Vec<u64> = registry
            .automation_pending
            .values()
            .flatten()
            .map(|stamp| stamp.admitted_batch)
            .collect();
        assert_eq!(
            charged,
            vec![registry.batches_sent],
            "the reported number and the ledger's stamps are one number"
        );
    }

    /// An engine restart replaces the ring the ledger is kept against, so the
    /// ledger and the fence count go with it — while the allocators and the
    /// revision, which are about this registry's own history rather than any
    /// engine's, keep counting. Reusing a node or effect id the engine has not
    /// finished with is what `take_topology_down` already refuses to risk, and
    /// a restart does not change that: `AddTrack` answers a colliding id by
    /// silently retiring the track it was handed.
    ///
    /// Mutation: drop the `batches_sent = 0` line — this goes red, because the
    /// stamps the next batch writes would be numbered from a count the
    /// replacing engine's echo never reaches.
    #[test]
    fn an_engine_restart_clears_the_ledger_and_keeps_the_allocators() {
        let samples = sample_pool();
        let mut registry = GraphRegistry::default();
        let mut renderer = OfflineRenderer::new(48_000.0, 64);

        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([
                track_strip("t1"),
                track_strip("t2"),
                pan_step("t1", 0.1, 1.0)
            ]),
            &samples,
        )
        .expect("the setup batch maps");
        registry.record_fenced_batch();
        registry.record_fenced_batch();
        registry.runtime_revision = 7;
        registry.next_node_id = 9;
        registry.next_effect_id = FIRST_GRAPH_EFFECT_ID + 2;
        assert_eq!(registry.batches_sent, 3);
        assert_eq!(registry.strips.len(), 2);
        assert!(
            !registry.automation_pending.is_empty(),
            "the setup must leave a stamp charged, or the clear below proves nothing"
        );

        registry.reset_for_engine_restart();

        assert!(registry.strips.is_empty());
        assert!(registry.devices.is_empty());
        assert_eq!(registry.track_count, 0);
        assert_eq!(registry.bus_count, 0);
        assert!(registry.automation_pending.is_empty());
        assert!(registry.device_param_pending.is_empty());
        assert_eq!(
            registry.batches_sent, 0,
            "the replacing engine drains its own fences from zero"
        );
        assert_eq!(
            registry.allocator_state(),
            (9, FIRST_GRAPH_EFFECT_ID + 2, 7),
            "the allocators and the revision are this registry's history, not the engine's"
        );
    }

    /// How many fences a drain would meet on this ring, leaving it empty for
    /// the next batch. `GraphCommand` carries no `Debug`, so the ring is
    /// counted rather than printed.
    fn drain_counting_fences(commands: &mut rtrb::Consumer<GraphCommand>) -> usize {
        let mut fences = 0;
        while let Ok(command) = commands.pop() {
            if matches!(command, GraphCommand::BeginBatch { .. }) {
                fences += 1;
            }
        }
        fences
    }

    /// The number an applied batch reports is the fence it actually published
    /// on the engine's ring, taken from the ledger that stamped its writes.
    /// The three have to be one number: the caller holds the report against the
    /// engine's `batches_applied`, which counts drained fences, and releases
    /// the ledger's stamps by the same count. A report drawn from anywhere else
    /// — the revision, the previous count — would let a poll taken before this
    /// batch drained pass for one taken after it, which is exactly the reading
    /// the live automation writer refuses to act on.
    #[test]
    fn an_applied_batch_reports_the_fence_it_published() {
        let state = AppState::default();
        let (engine, mut command_rx, _retired_adoption_rx) =
            daw_engine::engine_handle_for_command_capture(64).unwrap();
        // Filling the slot first is what makes this a capture engine: the
        // lazy bootstrap in `apply_graph_commands` starts one only into an
        // empty slot, so it reuses this handle rather than opening a device.
        *state.engine.lock().expect("the engine slot is free") = Some(engine);

        let first = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": [track_strip("t1"), pan_step("t1", 0.1, 1.0)] }),
            &state,
            &CrumbsState::default(),
        ))
        .expect("the batch resolves to a result");
        assert_eq!(first["application"], "applied");
        let reported = first["admittedBatch"]
            .as_u64()
            .expect("an applied batch names the fence it published");
        assert_eq!(
            drain_counting_fences(&mut command_rx),
            1,
            "one fence reached the engine, and the report is about that fence"
        );

        {
            let registry = state.graph.lock().expect("the registry is readable");
            assert_eq!(
                reported, registry.batches_sent,
                "the reported number is the ledger's own count of fences sent"
            );
            let charged: Vec<u64> = registry
                .automation_pending
                .values()
                .flatten()
                .map(|stamp| stamp.admitted_batch)
                .collect();
            assert!(
                !charged.is_empty(),
                "the batch carried writes, so the ledger holds stamps for them"
            );
            assert_eq!(
                charged,
                vec![reported; charged.len()],
                "every write is released against the number the caller was told"
            );
        }

        let second = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": [pan_step("t1", 0.2, 2.0)] }),
            &state,
            &CrumbsState::default(),
        ))
        .expect("the second batch resolves to a result");
        assert_eq!(second["application"], "applied");
        assert_eq!(
            second["admittedBatch"].as_u64(),
            Some(reported + 1),
            "each applied batch reports the next fence, never the one before it"
        );
        assert_eq!(drain_counting_fences(&mut command_rx), 1);
    }

    #[test]
    fn grand_boule_preview_targets_the_admitted_effect_across_same_id_replacement() {
        let state = AppState::default();
        let crumbs = CrumbsState::default();
        let (engine, mut command_rx, _adoption) =
            daw_engine::engine_handle_for_command_capture(128).unwrap();
        *state.engine.lock().unwrap() = Some(engine);
        let apply = |commands| {
            block_on_test(apply_graph_commands(
                json!({ "schemaVersion": 1, "commands": commands }),
                &state,
                &crumbs,
            ))
            .unwrap()
        };
        let topology = strip_with_device("piano", "grand-boule", json!({}));
        let first = apply(topology.clone());
        assert_eq!(first["application"], "applied");
        let first_target = &first["reports"][0]["grandBoulePreviewTargets"][0];
        assert_eq!(first_target["deviceId"], "piano");
        let first_generation = first_target["generation"].as_str().unwrap();
        let mut first_ops = Vec::new();
        while let Ok(op) = command_rx.pop() {
            first_ops.push(op);
        }
        let first_effect = registered_effect_ids(&first_ops)[0];
        drop(first_ops);

        let with_insert = apply(json!([{
            "kind": "insert-device", "trackId": "t1", "index": 1,
            "device": { "id": "limiter", "type": "crust" }
        }]));
        assert_eq!(with_insert["application"], "applied");
        assert_eq!(
            with_insert["reports"][0]["grandBoulePreviewTargets"],
            json!([first_target])
        );
        while command_rx.pop().is_ok() {}

        let attack = |generation: &str| {
            json!({
                "kind": "start-grand-boule-preview", "trackId": "t1", "deviceId": "piano",
                "generation": generation, "strikeId": 9, "note": 60, "velocity": 0.375
            })
        };
        let release = |generation: &str| {
            json!({
                "kind": "release-grand-boule-preview", "trackId": "t1", "deviceId": "piano",
                "generation": generation, "strikeId": 9
            })
        };
        let remove = json!({ "kind": "remove-device", "trackId": "t1", "deviceId": "piano" });
        let result = apply(json!([attack(first_generation), remove]));
        assert_eq!(result["acceptance"], "rejected");
        assert!(
            command_rx.pop().is_err(),
            "the target must survive its own batch"
        );

        let result = apply(json!([attack(first_generation)]));
        assert_eq!(result["application"], "applied");
        assert!(matches!(
            command_rx.pop(),
            Ok(GraphCommand::BeginBatch { commands: 1 })
        ));
        assert!(matches!(
            command_rx.pop(),
            Ok(GraphCommand::SendGrandBoulePreview(
                id, GrandBoulePreviewEvent::Attack { strike_id, note: 60, velocity }
            )) if id == first_effect && strike_id.get() == 9 && velocity == 0.375
        ));

        let replacement = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "replaceTopology": true, "commands": topology }),
            &state,
            &crumbs,
        ))
        .unwrap();
        assert_eq!(replacement["application"], "applied");
        let target = &replacement["reports"][0]["grandBoulePreviewTargets"][0];
        assert_eq!(target["deviceId"], "piano");
        let generation = target["generation"].as_str().unwrap();
        assert_ne!(generation, first_generation);
        let mut replacement_ops = Vec::new();
        while let Ok(op) = command_rx.pop() {
            replacement_ops.push(op);
        }
        let effect = registered_effect_ids(&replacement_ops)[0];
        assert_ne!(effect, first_effect);
        drop(replacement_ops);

        let result = apply(json!([attack(generation)]));
        assert_eq!(result["application"], "applied");
        assert!(matches!(
            command_rx.pop(),
            Ok(GraphCommand::BeginBatch { commands: 1 })
        ));
        assert!(matches!(
            command_rx.pop(),
            Ok(GraphCommand::SendGrandBoulePreview(
                id, GrandBoulePreviewEvent::Attack { strike_id, note: 60, velocity }
            )) if id == effect && strike_id.get() == 9 && velocity == 0.375
        ));

        let result = apply(json!([release(first_generation)]));
        assert_eq!(result["acceptance"], "rejected");
        assert_eq!(
            result["reason"],
            "Grand Boule preview target generation is stale"
        );
        assert!(
            command_rx.pop().is_err(),
            "an old release must not reach the replacement"
        );

        let result = apply(json!([release(generation)]));
        assert_eq!(result["application"], "applied");
        assert!(matches!(
            command_rx.pop(),
            Ok(GraphCommand::BeginBatch { commands: 1 })
        ));
        assert!(matches!(
            command_rx.pop(),
            Ok(GraphCommand::SendGrandBoulePreview(
                id, GrandBoulePreviewEvent::Release { strike_id }
            )) if id == effect && strike_id.get() == 9
        ));
        assert!(command_rx.pop().is_err());
    }

    #[test]
    fn grand_boule_preview_refuses_wrong_addresses_invalid_strikes_and_offline_commands() {
        let state = AppState::default();
        let crumbs = CrumbsState::default();
        let (engine, mut command_rx, _adoption) =
            daw_engine::engine_handle_for_command_capture(128).unwrap();
        *state.engine.lock().unwrap() = Some(engine);
        let apply = |commands| {
            block_on_test(apply_graph_commands(
                json!({ "schemaVersion": 1, "commands": commands }),
                &state,
                &crumbs,
            ))
            .unwrap()
        };
        let mut topology = strip_with_device("piano", "grand-boule", json!({}));
        topology[0]["devices"]
            .as_array_mut()
            .unwrap()
            .push(json!({ "id": "synth", "type": "fermenter" }));
        topology.as_array_mut().unwrap().push(track_strip("t2"));
        let created = apply(topology.clone());
        assert_eq!(created["application"], "applied");
        let targets = created["reports"][0]["grandBoulePreviewTargets"]
            .as_array()
            .unwrap();
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0]["deviceId"], "piano");
        assert!(created["reports"][1]
            .get("grandBoulePreviewTargets")
            .is_none());
        let generation = targets[0]["generation"].as_str().unwrap();
        while command_rx.pop().is_ok() {}

        let attack = json!({
            "kind": "start-grand-boule-preview", "trackId": "t1", "deviceId": "piano",
            "generation": generation, "strikeId": 9, "note": 60, "velocity": 0.375
        });
        for (field, invalid) in [
            ("trackId", json!("t2")),
            ("deviceId", json!("synth")),
            ("strikeId", json!(0)),
            ("strikeId", json!(u64::from(u32::MAX) + 1)),
            ("note", json!(20)),
            ("note", json!(109)),
            ("velocity", json!(0)),
            ("velocity", json!(1.000000001)),
            ("velocity", Value::Null),
        ] {
            let mut invalid_attack = attack.clone();
            invalid_attack[field] = invalid;
            let result = apply(json!([invalid_attack]));
            assert_eq!(
                result["acceptance"], "rejected",
                "accepted {invalid_attack}"
            );
            assert!(
                command_rx.pop().is_err(),
                "rejected {field} reached the engine"
            );
        }

        let offline = block_on_test(map_graph_batch(
            json!([]),
            json!({ "schemaVersion": 1, "commands": topology }),
            48_000.0,
            None,
            &state,
        ))
        .unwrap();
        assert_eq!(offline["application"], "applied");
        assert!(offline["reports"][0]
            .get("grandBoulePreviewTargets")
            .is_none());
        let rejected = block_on_test(map_graph_batch(
            topology.clone(),
            json!({ "schemaVersion": 1, "commands": [attack] }),
            48_000.0,
            None,
            &state,
        ))
        .unwrap();
        assert_eq!(rejected["acceptance"], "rejected");
        assert_eq!(rejected["reason"], "Grand Boule preview is live-only");

        topology.as_array_mut().unwrap().push(attack.clone());
        let mut hosted = HostedInstances::offline(&state).unwrap();
        let refused = map_offline_batch(
            &batch(topology),
            &TimelineSamplePool::default(),
            &mut LevainBankStore::default(),
            48_000.0,
            &mut hosted,
        );
        assert!(matches!(refused, Err(GraphRefusal::PreviewLiveOnly)));
        assert!(
            matches!(refused, Err(reason) if reason.to_string() == "Grand Boule preview is live-only")
        );
        assert!(command_rx.pop().is_err());

        let empty = AppState::default();
        let result = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": [attack] }),
            &empty,
            &crumbs,
        ))
        .unwrap();
        assert_eq!(result["acceptance"], "rejected");
        assert_eq!(
            result["reason"],
            "Grand Boule preview target is not on the requested strip"
        );
        assert!(empty.engine.lock().unwrap().is_none());
    }

    #[test]
    fn grinder_model_wire2_uses_actual_network_and_wire1_cannot_silently_drop_it() {
        use daw_dsp::grinder::engine::GrinderEngine;
        const FRAMES: usize = 4096;
        let state = AppState::default();
        let (engine, mut command_rx, _adoption) =
            daw_engine::engine_handle_for_command_capture(128).unwrap();
        let engine_id = engine.instance_id();
        *state.engine.lock().unwrap() = Some(engine);
        let material: Vec<f32> = (0..FRAMES)
            .map(|frame| (frame as f32 * 0.017).sin() * 0.1)
            .collect();
        let pcm = material
            .iter()
            .flat_map(|sample| sample.to_le_bytes())
            .collect();
        block_on_test(register_timeline_sample(
            "nam-material".into(),
            48_000.0,
            1,
            pcm,
            &state,
        ))
        .unwrap();
        let first = r#"{"architecture":"Linear","config":{"receptive_field":1,"bias":false},"weights":[0.5]}"#;
        let second = r#"{"architecture":"Linear","config":{"receptive_field":1,"bias":false},"weights":[-0.25]}"#;
        let mut commands = strip_with_device("d-nam", "grinder", json!({"engineMode":1}));
        commands[0]["devices"][0]["grinderModel"] =
            json!({"requestId":"initial", "modelJson":first});
        commands.as_array_mut().unwrap().push(json!({"kind":"schedule-clip", "playback": {"trackId":"t1", "source":{"sourceId":"nam-material"}, "startTime":0, "sourceOffsetSeconds":0, "durationSeconds":FRAMES as f64 / 48_000.0, "playbackRate":1, "gain":1, "fade":{"microFadeSeconds":0}}}));
        commands
            .as_array_mut()
            .unwrap()
            .push(json!({"kind":"set-transport", "playing":true, "positionSeconds":0}));
        let refused = block_on_test(apply_graph_commands(
            json!({"schemaVersion":1,"commands":commands}),
            &state,
            &CrumbsState::default(),
        ))
        .unwrap();
        assert_eq!(refused["acceptance"], "rejected");
        assert!(command_rx.pop().is_err());
        let accepted = block_on_test(apply_graph_commands(
            json!({"schemaVersion":2,"commands":commands}),
            &state,
            &CrumbsState::default(),
        ))
        .unwrap();
        assert_eq!(accepted["application"], "applied");
        assert_eq!(accepted["engineId"], engine_id.to_string());
        assert_eq!(accepted["grinderModels"][0]["requestId"], "initial");
        assert!(
            state
                .graph
                .lock()
                .unwrap()
                .native_grinder_readback(engine_id)
                .is_empty(),
            "queued JSON cannot claim callback activation"
        );

        // Consume the actual public live command path with the very scheduler
        // the stream drives, without opening a hardware device. This does not
        // open the separately gated product offline NAM/export door.
        let mut renderer = OfflineRenderer::new(48_000.0, 128);
        let mut effect_id = None;
        while let Ok(command) = command_rx.pop() {
            if let GraphCommand::AddDetachedEffect(id, PluginCore::Grinder(body), _) = &command {
                assert!(body.has_native_model());
                effect_id = Some(*id);
            }
            renderer.push(command).unwrap();
        }
        assert!(
            effect_id.is_some(),
            "real map must prepare the existing GrinderBody"
        );
        let (actual, _) = renderer.render(FRAMES);
        let mut reference = GrinderEngine::new(48_000.0);
        reference.set_param("engineMode", 1.0);
        reference.load_neural_model(first).unwrap();
        let mut expected = material.clone();
        let mut right = material.clone();
        for (left, right) in expected.chunks_mut(128).zip(right.chunks_mut(128)) {
            reference.process_block(left, right);
        }
        assert!(actual.iter().any(|sample| sample.abs() > 1e-5));
        assert!(actual
            .iter()
            .zip(&expected)
            .all(|(a, b)| (a - b).abs() < 1e-6));
        assert_eq!(
            renderer.graph_progress().batches_applied,
            accepted["admittedBatch"].as_u64().unwrap()
        );
        assert_eq!(
            state
                .graph
                .lock()
                .unwrap()
                .native_grinder_readback(engine_id)
                .len(),
            1
        );

        let invalid = block_on_test(apply_graph_commands(
            json!({"schemaVersion":2,"commands":[
                {"kind":"set-grinder-model", "trackId":"t1", "deviceId":"d-nam", "requestId":"invalid", "modelJson":"{", "values":{"outputGain":-24.0}}
            ]}),
            &state,
            &CrumbsState::default(),
        ))
        .unwrap();
        assert_eq!(invalid["acceptance"], "rejected");
        assert!(
            command_rx.pop().is_err(),
            "a refused model leaves the command ring untouched"
        );

        let superseded = block_on_test(apply_graph_commands(
            json!({"schemaVersion":2,"commands":[
                {"kind":"set-grinder-model", "trackId":"t1", "deviceId":"d-nam", "requestId":"superseded", "modelJson":null, "values":{"outputGain":-18.0}}
            ]}),
            &state,
            &CrumbsState::default(),
        ))
        .unwrap();
        assert_eq!(superseded["application"], "applied");

        let replaced = block_on_test(apply_graph_commands(json!({"schemaVersion":2,"commands":[
            {"kind":"set-grinder-model", "trackId":"t1", "deviceId":"d-nam", "requestId":"replacement", "modelJson":second, "values":{"engineMode":1.0,"neuralEnabled":0.0,"neuralPlacement":1.0}},
            {"kind":"set-transport", "playing":true, "positionSeconds":0}
        ]}), &state, &CrumbsState::default())).unwrap();
        assert_eq!(replaced["application"], "applied");
        assert_ne!(
            replaced["grinderModels"][0]["contentHash"],
            accepted["grinderModels"][0]["contentHash"]
        );
        assert_eq!(
            replaced["grinderModels"][0]["targetGeneration"],
            effect_id.unwrap().to_string()
        );
        let mut updates = Vec::new();
        while let Ok(command) = command_rx.pop() {
            match &command {
                GraphCommand::SetGrinderModel {
                    effect_id: target,
                    update,
                } => {
                    assert_eq!(Some(*target), effect_id);
                    updates.push((update.admission.model.is_some(), update.parameters.to_vec()));
                }
                GraphCommand::SetParam(..) => panic!("a model update emitted a numeric prefix"),
                GraphCommand::AddDetachedEffect(..) => {
                    panic!("a rolling replacement rebuilt the amp")
                }
                _ => {}
            }
            renderer.push(command).unwrap();
        }
        let param = |name| DeviceParam::BuiltinNamed(BuiltinParamName::parse(name).unwrap());
        assert_eq!(
            updates,
            [
                (false, vec![(param("outputGain"), -18.0)]),
                (
                    true,
                    vec![
                        (param("neuralEnabled"), 0.0),
                        (param("engineMode"), 1.0),
                        (param("neuralPlacement"), 1.0),
                    ]
                ),
            ]
        );
        let (replacement, _) = renderer.render(FRAMES);
        reference.set_param("neuralEnabled", 0.0);
        reference.set_param("engineMode", 1.0);
        reference.set_param("neuralPlacement", 1.0);
        reference.load_neural_model(second).unwrap();
        let mut expected_replacement = material.clone();
        let mut right = material;
        for (left, right) in expected_replacement
            .chunks_mut(128)
            .zip(right.chunks_mut(128))
        {
            reference.process_block(left, right);
        }
        assert!(
            replacement
                .iter()
                .zip(&expected_replacement)
                .all(|(a, b)| (a - b).abs() < 1e-6),
            "an obsolete request's output gain leaked into the replacement PCM"
        );
        assert!(
            replacement
                .iter()
                .zip(&actual)
                .any(|(a, b)| (a - b).abs() > 1e-3),
            "different full models collapsed to the same native sound"
        );
        let readback = state
            .graph
            .lock()
            .unwrap()
            .native_grinder_readback(engine_id);
        assert_eq!(readback[0].request_id, "replacement");
        assert_eq!(
            renderer.graph_progress().batches_applied,
            replaced["admittedBatch"].as_u64().unwrap()
        );
        assert!(block_on_test(render_graph_offline(
            json!({"schemaVersion":2,"commands":commands}),
            64,
            48_000.0,
            None,
            None,
            &NoWindowHost,
            &state
        ))
        .is_err());
        native_preparation_revalidates_exact_timeline_lease();
    }

    #[test]
    fn grinder_model_preset_bounds_validates_and_orders_the_maximum_capture() {
        let mut values: serde_json::Map<String, Value> = GRINDER_PRESET_PARAMETERS
            .iter()
            .map(|name| (name.to_string(), json!(0.0)))
            .collect();
        for layer in 0..10 {
            for index in 0..3 {
                values.insert(
                    format!("neuralCustomConvWeight{layer}_{index}"),
                    json!(0.25),
                );
            }
        }
        for position in ["pre", "post"] {
            for (pedal, controls) in [
                (
                    "Compressor",
                    &[
                        "Enabled",
                        "Threshold",
                        "Ratio",
                        "Attack",
                        "Release",
                        "Order",
                    ][..],
                ),
                (
                    "Overdrive",
                    &["Enabled", "Drive", "Tone", "Level", "Order"][..],
                ),
                (
                    "Distortion",
                    &["Enabled", "Drive", "Tone", "Level", "Order"][..],
                ),
                ("Fuzz", &["Enabled", "Fuzz", "Tone", "Level", "Order"][..]),
            ] {
                for control in controls {
                    values.insert(format!("{position}{pedal}{control}"), json!(0.0));
                }
            }
        }
        for mic in 1..=2 {
            for control in ["Enabled", "PositionX", "PositionY", "Distance", "Gain"] {
                values.insert(format!("mic{mic}{control}"), json!(0.0));
            }
        }
        assert_eq!(values.len(), 148);
        values.remove("transformerDrive");
        values.remove("neuralModelSlot");
        values.remove("bypass");
        values.insert("engineMode".into(), json!(1.0));
        values.insert("neuralCustomTier".into(), json!(3.0));

        let mut command = json!({
            "kind": "set-grinder-model", "trackId": "t1", "deviceId": "d-grinder",
            "requestId": "restore", "modelJson": null, "values": values,
            "resetParameterIds": ["transformerDrive", "gateAttack"]
        });
        let map = |command: &Value| {
            let mut registry =
                registry_with_builtin_device("t1", "d-grinder", BuiltinEffectType::Grinder);
            let batch = parse_batch(json!({"schemaVersion": 2, "commands": [command]})).unwrap();
            map_immediate(&batch, &mut registry)
        };
        let mapped = map(&command).unwrap();
        let [GraphCommand::SetGrinderModel { effect_id, update }] = mapped.ops.as_slice() else {
            panic!("the preset must be emitted as one command on the existing Grinder");
        };
        assert_eq!(*effect_id, IMMEDIATE_PARAM_EFFECT_ID);
        assert_eq!(update.parameters.len(), 145);
        assert_eq!(
            update.reset_parameter_ids.as_ref(),
            [BuiltinParamName::parse("transformerDrive").unwrap()]
        );
        let names: Vec<&str> = update
            .parameters
            .iter()
            .map(|(param, _)| addressed_parameter_name(param).unwrap())
            .collect();
        assert_eq!(names[0], "neuralEnabled");
        let position = |name: &str| {
            names
                .iter()
                .position(|candidate| *candidate == name)
                .unwrap()
        };
        assert!(position("neuralTier") < position("neuralCustomTier"));
        assert!(position("neuralCustomTier") < position("neuralModelMode"));

        command["values"]["neuralCustomConvWeight10_0"] = json!(0.5);
        assert!(map(&command)
            .err()
            .unwrap()
            .contains("unknown Grinder preset parameter"));
        command["values"]
            .as_object_mut()
            .unwrap()
            .remove("neuralCustomConvWeight10_0");
        command["values"]["engineMode"] = json!(1e300);
        assert!(map(&command).err().unwrap().contains("at engine precision"));
        command["values"]["engineMode"] = json!(1.0);
        command["resetParameterIds"] = json!(["transformerDrive", "transformerDrive"]);
        assert!(map(&command)
            .err()
            .unwrap()
            .contains("unique supported parameters"));
        command.as_object_mut().unwrap().remove("resetParameterIds");
        assert!(map(&command).err().unwrap().contains("ceiling of 128"));
    }

    /// The honesty slice (#3635): an `EngineHandle` can outlive its output
    /// stream. A stalled render callback leaves `state.engine` still holding
    /// `Some`, so a batch reaching this engine must be refused before the
    /// dormant-crumbs attach runs and before anything is mapped or pushed —
    /// otherwise the attach would take the dormant instance's fence onto a
    /// ring nobody is left to drain, and hand it a slot the stream will never
    /// render through.
    /// Mutation: move the `engine.is_rendering()` guard back below
    /// `crumbs::attach_dormant_crumbs` in `apply_graph_commands` — this goes
    /// red because the attach's fence would land and the instance's slot
    /// would read `Attached` instead of `Dormant`.
    #[test]
    fn a_batch_for_a_stalled_engine_is_refused_before_anything_is_pushed() {
        let state = AppState::default();
        let (engine, mut command_rx, _retired_adoption_rx) =
            daw_engine::engine_handle_for_command_capture(64).unwrap();
        engine.mark_render_stalled(Some(
            daw_engine::engine_events::StreamErrorKind::DeviceChanged,
        ));
        *state.engine.lock().expect("the engine slot is free") = Some(engine);

        let crumbs = CrumbsState::default();
        crumbs
            .instances
            .lock()
            .expect("crumbs state lock should be available")
            .insert(
                "instance-1".to_string(),
                crumbs::CrumbsInstanceData {
                    samples: HashMap::new(),
                    metering: Arc::new(daw_dsp::crumbs::engine::CrumbsMetering::default()),
                    engine_slot: crumbs::CrumbsEngineSlot::Dormant(
                        crumbs::DormantCrumbsWrites::default(),
                    ),
                    next_sample_id: 1,
                    pending_mirror: Vec::new(),
                },
            );

        let result = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": [track_strip("t1")] }),
            &state,
            &crumbs,
        ))
        .expect("a refusal resolves to a result");

        assert_eq!(result["acceptance"], "rejected");
        let reason = result["reason"]
            .as_str()
            .expect("a rejection names a reason");
        assert!(
            reason.starts_with("engine-not-rendering:"),
            "unexpected reason: {reason}"
        );
        assert!(
            reason.contains("DeviceChanged"),
            "the refusal should name the fault the stream last reported: {reason}"
        );
        assert_eq!(
            drain_counting_fences(&mut command_rx),
            0,
            "a stalled engine's ring must never receive this batch's fence"
        );

        let instances = crumbs
            .instances
            .lock()
            .expect("crumbs state lock should be available");
        let instance = instances
            .get("instance-1")
            .expect("the dormant instance should still own its map entry");
        assert!(
            matches!(instance.engine_slot, crumbs::CrumbsEngineSlot::Dormant(_)),
            "a refused batch must not attach the dormant instance to a stalled engine"
        );
    }

    /// Issue #2265: the engine starts here, on the first batch, so this is the
    /// only moment an instance created before it ran can take its slot. The
    /// batch that starts the engine attaches it — the panel's sampler becomes
    /// audible and recordable on the first play rather than staying dead for
    /// the session — and the batch's own application is unaffected.
    #[test]
    fn the_first_batch_attaches_dormant_crumbs() {
        use crate::host::native_bridge::CrumbsPluginSlot;

        let state = AppState::default();
        let crumbs = CrumbsState::default();
        block_on_test(crumbs::create_crumbs(
            "before-first-play".to_string(),
            &crumbs,
            &state,
        ))
        .expect("a create before the engine runs holds a dormant instance");

        // Filling the slot first is what makes this a capture engine, exactly
        // as the lazy bootstrap's own tests do: the batch reuses this handle
        // rather than opening a device.
        let (engine, mut command_rx, _retired_adoption_rx) =
            daw_engine::engine_handle_for_command_capture(64).unwrap();
        *state.engine.lock().expect("the engine slot is free") = Some(engine);

        let result = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": [track_strip("t1")] }),
            &state,
            &crumbs,
        ))
        .expect("the batch resolves to a result");
        assert_eq!(
            result["application"], "applied",
            "attaching the sampler is not the batch's business to fail over"
        );

        let mut crumbs_slots = 0;
        while let Ok(command) = command_rx.pop() {
            if let GraphCommand::AddHostedPlugin(_, plugin, _) = command {
                if plugin.as_any().downcast_ref::<CrumbsPluginSlot>().is_some() {
                    crumbs_slots += 1;
                }
            }
        }
        assert_eq!(
            crumbs_slots, 1,
            "the batch that started the engine published the dormant instance's slot onto it"
        );
    }

    /// Issue #3807 (regression): the attach that installs a dormant crumbs
    /// slot publishes its own fence, ahead of the batch that triggered it in
    /// the same call — the two fences land on the ring attach-first, batch
    /// second. The batch's own fence must therefore be numbered one past the
    /// attach's, not on top of it. Before the fix, the attach never called
    /// `record_fenced_batch`, so this batch's fence collided with the
    /// attach's un-numbered one and reported 1 instead of 2.
    #[test]
    fn a_crumbs_attach_fence_counts_toward_the_batch_it_precedes() {
        let state = AppState::default();
        let crumbs = CrumbsState::default();
        block_on_test(crumbs::create_crumbs(
            "before-first-play-fence-count".to_string(),
            &crumbs,
            &state,
        ))
        .expect("a create before the engine runs holds a dormant instance");

        // Filling the slot first is what makes this a capture engine, exactly
        // as the lazy bootstrap's own tests do: the batch reuses this handle
        // rather than opening a device.
        let (engine, _command_rx, _retired_adoption_rx) =
            daw_engine::engine_handle_for_command_capture(64).unwrap();
        *state.engine.lock().expect("the engine slot is free") = Some(engine);

        let result = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": [track_strip("t1")] }),
            &state,
            &crumbs,
        ))
        .expect("the batch resolves to a result");

        assert_eq!(
            result["admittedBatch"].as_u64(),
            Some(2),
            "the dormant crumbs attach fences the ring once before this batch's own fence"
        );
        assert_eq!(
            state
                .graph
                .lock()
                .expect("the registry is readable")
                .fenced_batches(),
            2,
            "the registry's own counter must agree with the reported fence"
        );
    }

    /// A dormant hosted-plugin record, parked exactly as a load with no engine
    /// parks one.
    ///
    /// The instance id has to be unique across the tests that call this: the
    /// per-instance lifecycle gates are process-global, keyed by id, and two
    /// tests sharing one id contend for the same gate however separate their
    /// `AppState`s are.
    fn park_dormant_plugin(state: &AppState, instance_id: &str) {
        let wrapper = daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(
            "Dormant Fixture",
            vec![],
            false,
        );
        state.plugins.lock().expect("plugins lock").insert(
            instance_id.to_string(),
            crate::state::PluginInstanceData::dormant_fixture(wrapper.into()),
        );
    }

    /// A dormant record whose runtime never activated — a plugin whose
    /// `activate` failed at load, parked all the same.
    ///
    /// Its refusal lands *inside* the registration, past the ergonomic ceiling
    /// check and past the removal from the command-owned store, which is the
    /// only route to the re-parking branch.
    fn park_unactivated_dormant_plugin(state: &AppState, instance_id: &str) {
        let mut wrapper = daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(
            "Unactivated Fixture",
            vec![],
            false,
        );
        wrapper.deactivate_engine_owned_command_fixture();
        state.plugins.lock().expect("plugins lock").insert(
            instance_id.to_string(),
            crate::state::PluginInstanceData::dormant_fixture(wrapper.into()),
        );
    }

    /// Leave the session with no room for another engine-owned instance, so the
    /// next attach is refused by the session ceiling rather than by anything
    /// about the instance itself.
    fn fill_hosted_plugin_reserve(state: &AppState) {
        let mut engine_plugins = state.engine_plugins.lock().expect("engine_plugins lock");
        for slot in 0..daw_engine::scheduler::HOSTED_PLUGIN_RESERVE {
            let runtime: daw_plugin_host::HostedRuntime =
                daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(
                    "Filler",
                    vec![],
                    false,
                )
                .into();
            let parameter_events = daw_plugin_host::AudioPlugin::parameter_event_queue(&runtime);
            engine_plugins.insert(
                format!("filler-{slot}"),
                crate::state::EnginePluginInstanceData {
                    engine_plugin_id: slot,
                    runtime: std::sync::Arc::new(
                        crate::host::native_bridge::SharedHostedPlugin::new(runtime),
                    ),
                    name: "Filler".to_string(),
                    parameters: Vec::new(),
                    has_gui: false,
                    chain_kind: DeviceKind::Effect,
                    parameter_events,
                    load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
                },
            );
        }
    }

    /// The same moment as the crumbs slot above, for a hosted plugin. A plugin
    /// loaded before the first Play is parked command-side with no engine
    /// plugin id, and nothing used to move it out again: the relay answered
    /// "No engine plugin for instance" for the rest of the session and the
    /// device passed silence. The caller is told, because its own load reported
    /// no engine and no later event corrects that.
    #[test]
    fn the_first_batch_attaches_dormant_plugins_and_reports_them() {
        let _gate_serial = serialize_against_exclusive_gate_holds();
        let state = AppState::default();
        park_dormant_plugin(&state, "attached-on-first-play");

        let (engine, _command_rx, _retired_adoption_rx) =
            daw_engine::engine_handle_for_command_capture(64).unwrap();
        *state.engine.lock().expect("the engine slot is free") = Some(engine);

        let result = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": [track_strip("t1")] }),
            &state,
            &CrumbsState::default(),
        ))
        .expect("the batch resolves to a result");

        assert_eq!(
            result["application"], "applied",
            "attaching the plugin is not the batch's business to fail over"
        );
        assert!(
            state.plugins.lock().expect("plugins lock").is_empty(),
            "an attached instance leaves the command-owned store"
        );
        assert!(
            state
                .engine_plugins
                .lock()
                .expect("engine_plugins lock")
                .contains_key("attached-on-first-play"),
            "the batch that started the engine handed it the dormant instance"
        );
        let attached = result["attachedPlugins"]
            .as_array()
            .expect("an applied batch always carries the list");
        assert_eq!(attached.len(), 1, "got: {attached:?}");
        assert_eq!(attached[0]["instanceId"], "attached-on-first-play");
        assert_eq!(
            attached[0].as_object().expect("an object").len(),
            1,
            "the instance id is the whole payload: {:?}",
            attached[0]
        );
    }

    /// The lag the binding lookup is read with, made visible.
    ///
    /// A plugin loaded before the first Play is attached by that batch, but the
    /// attach runs *after* the fence — only an applied payload can report one —
    /// so the lookup this batch mapped against did not hold the instance yet and
    /// its device degrades. The next batch binds it. This is the whole of the
    /// cost, and the producer resends its topology on every play, so a device
    /// that missed here is spliced one play later rather than never.
    #[test]
    fn a_plugin_attached_by_a_batch_binds_on_the_next_one() {
        let _gate_serial = serialize_against_exclusive_gate_holds();
        let state = AppState::default();
        park_dormant_plugin(&state, "bound-on-the-second-batch");

        let (engine, _command_rx, _retired_adoption_rx) =
            daw_engine::engine_handle_for_command_capture(64).unwrap();
        *state.engine.lock().expect("the engine slot is free") = Some(engine);

        // A silent strip, so the unbound first batch degrades the device rather
        // than refusing the batch that is about to attach the instance.
        let topology = || {
            json!({ "schemaVersion": 1, "replaceTopology": true, "commands": [{
                "kind": "create-track-strip",
                "trackId": "lead",
                "name": "Lead",
                "state": strip_state(1.0),
                "devices": [
                    { "id": "d-plugin", "name": "Pro-Q", "type": "plugin", "bypassed": false,
                      "parameterValues": {},
                      "externalPluginId": "com.fabfilter.proq",
                      "externalInstanceId": "bound-on-the-second-batch" }
                ],
                "honorMuted": true,
                "contributesAudio": false
            }] })
        };

        let first = block_on_test(apply_graph_commands(
            topology(),
            &state,
            &CrumbsState::default(),
        ))
        .expect("the batch resolves to a result");
        assert_eq!(first["application"], "applied");
        assert_eq!(
            first["reports"][0]["deviceIds"],
            json!([]),
            "the instance was not engine-owned yet when this batch was mapped"
        );
        assert_eq!(
            first["attachedPlugins"][0]["instanceId"], "bound-on-the-second-batch",
            "and this is the batch that attached it"
        );

        let second = block_on_test(apply_graph_commands(
            topology(),
            &state,
            &CrumbsState::default(),
        ))
        .expect("the second batch resolves to a result");
        assert_eq!(second["application"], "applied");
        assert_eq!(
            second["reports"][0]["deviceIds"],
            json!(["d-plugin"]),
            "the next batch reads the instance and splices it into the chain"
        );
    }

    /// A refusal is the instance's to carry, never the batch's. The instance
    /// stays dormant with its runtime intact — the next batch tries again — and
    /// the caller is told that nothing was attached rather than told a plugin
    /// is processing audio when it is not.
    #[test]
    fn a_refused_attach_leaves_the_instance_dormant_and_the_batch_applied() {
        let _gate_serial = serialize_against_exclusive_gate_holds();
        let state = AppState::default();
        fill_hosted_plugin_reserve(&state);
        park_dormant_plugin(&state, "refused-on-first-play");

        let (engine, _command_rx, _retired_adoption_rx) =
            daw_engine::engine_handle_for_command_capture(64).unwrap();
        *state.engine.lock().expect("the engine slot is free") = Some(engine);

        let result = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": [track_strip("t1")] }),
            &state,
            &CrumbsState::default(),
        ))
        .expect("the batch resolves to a result");

        assert_eq!(
            result["application"], "applied",
            "a refused attach must not fail the batch"
        );
        assert_eq!(
            result["attachedPlugins"],
            json!([]),
            "nothing was attached, and the caller must not be told otherwise"
        );
        assert!(
            state
                .plugins
                .lock()
                .expect("plugins lock")
                .contains_key("refused-on-first-play"),
            "a refused instance stays dormant, runtime and all, for the next batch"
        );
    }

    /// A batch the engine never took must not take a plugin either. The attach
    /// hands the instance to the engine and removes it from the command-owned
    /// store, and only an applied result carries `attachedPlugins` — so an
    /// attach that ran before the batch was decided would leave a rejected
    /// caller with a plugin that is engine-owned and rendering here, still
    /// pending and degraded there, and absent from every later batch's answer.
    #[test]
    fn a_rejected_batch_leaves_a_dormant_plugin_for_the_next_one() {
        let _gate_serial = serialize_against_exclusive_gate_holds();
        let state = AppState::default();
        park_dormant_plugin(&state, "attached-after-a-refused-batch");

        let (engine, _command_rx, _retired_adoption_rx) =
            daw_engine::engine_handle_for_command_capture(64).unwrap();
        *state.engine.lock().expect("the engine slot is free") = Some(engine);

        // Refused by the mapping, with the engine already running: the batch
        // names a track no strip ever created.
        let rejected = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": [
                { "kind": "set-track-output", "trackId": "missing",
                  "target": { "kind": "master" } }
            ] }),
            &state,
            &CrumbsState::default(),
        ))
        .expect("a refusal resolves to a result");

        assert_eq!(rejected["acceptance"], "rejected");
        assert!(
            rejected.get("attachedPlugins").is_none(),
            "only an applied batch answers about attachments: {rejected:?}"
        );
        assert!(
            state
                .plugins
                .lock()
                .expect("plugins lock")
                .contains_key("attached-after-a-refused-batch"),
            "a batch that applied nothing must leave the instance dormant"
        );
        assert!(
            !state
                .engine_plugins
                .lock()
                .expect("engine_plugins lock")
                .contains_key("attached-after-a-refused-batch"),
            "and must not have handed it to the engine on the way"
        );

        let applied = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": [track_strip("t1")] }),
            &state,
            &CrumbsState::default(),
        ))
        .expect("the batch resolves to a result");

        assert_eq!(applied["application"], "applied");
        let attached = applied["attachedPlugins"]
            .as_array()
            .expect("an applied batch always carries the list");
        assert_eq!(attached.len(), 1, "got: {attached:?}");
        assert_eq!(attached[0]["instanceId"], "attached-after-a-refused-batch");
        assert!(
            state.plugins.lock().expect("plugins lock").is_empty(),
            "the batch that applied is the one that took the instance"
        );
    }

    /// A batch big enough to resize the command ring must still leave room for
    /// the attach it is about to make.
    ///
    /// `send_graph_batch` provisions exactly fence plus body and then fills every
    /// slot, so on a ring it sized the following single push is refused as
    /// "queue full" whatever it is. In production that is the 256-slot boot ring
    /// and a project of some sixty tracks on its first Play; here the ring is
    /// small and the batch modest, because the arithmetic that breaks is
    /// `capacity == needed`, not the size either of them happens to be. The
    /// plugin this whole path exists to unmute would go silent on exactly the
    /// sessions large enough to notice.
    #[test]
    fn a_batch_that_fills_the_command_ring_still_attaches_its_dormant_plugin() {
        let _gate_serial = serialize_against_exclusive_gate_holds();
        let state = AppState::default();
        park_dormant_plugin(&state, "attached-behind-a-full-batch");

        // Smaller than the batch below, so that batch is the one that sizes the
        // ring it then fills.
        let (engine, _command_rx, _retired_adoption_rx) =
            daw_engine::engine_handle_for_command_capture(8).unwrap();
        *state.engine.lock().expect("the engine slot is free") = Some(engine);

        let commands: Vec<Value> = (0..64)
            .map(|index| track_strip(&format!("t{index}")))
            .collect();
        let result = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": commands }),
            &state,
            &CrumbsState::default(),
        ))
        .expect("the batch resolves to a result");

        assert_eq!(result["application"], "applied", "got: {result:?}");
        let attached = result["attachedPlugins"]
            .as_array()
            .expect("an applied batch always carries the list");
        assert_eq!(
            attached.len(),
            1,
            "the ring the batch sized must have held a slot for the attach: {attached:?}"
        );
        assert_eq!(attached[0]["instanceId"], "attached-behind-a-full-batch");
        assert!(
            state
                .engine_plugins
                .lock()
                .expect("engine_plugins lock")
                .contains_key("attached-behind-a-full-batch"),
            "and the engine must actually hold it"
        );
    }

    /// A batch with nothing parked reserves nothing, and so publishes onto the
    /// ring it was handed rather than onto a replacement.
    ///
    /// The reservation is the attach's, and a session with no dormant instance
    /// has no attach to make. Reserving a fixed population instead would make
    /// every start sequence provision a new channel — `startNativeLiveGraphSession`
    /// sends its topology and its roll back to back, so that is two allocations,
    /// two fence swaps and two audio-thread adoptions per Play, under the engine
    /// and graph locks, for plugins that are not there. The consumer this test
    /// holds is the one the engine was built with: a provisioned batch lands on
    /// its replacement and this one drains nothing.
    #[test]
    fn a_batch_with_nothing_parked_publishes_onto_the_ring_it_was_given() {
        let state = AppState::default();
        let (engine, mut command_rx, _retired_adoption_rx) =
            daw_engine::engine_handle_for_command_capture(64).unwrap();
        *state.engine.lock().expect("the engine slot is free") = Some(engine);

        let commands: Vec<Value> = (0..8)
            .map(|index| track_strip(&format!("t{index}")))
            .collect();
        let sent = commands.len();
        let result = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": commands }),
            &state,
            &CrumbsState::default(),
        ))
        .expect("the batch resolves to a result");

        assert_eq!(result["application"], "applied", "got: {result:?}");
        assert!(
            state.plugins.lock().expect("plugins lock").is_empty(),
            "the reservation under test is the one a session with no dormant \
             instance makes"
        );

        let mut drained = 0;
        let mut fences = 0;
        while let Ok(command) = command_rx.pop() {
            drained += 1;
            if matches!(command, GraphCommand::BeginBatch { .. }) {
                fences += 1;
            }
        }
        assert_eq!(
            fences, 1,
            "the fence must reach the ring the engine was built with"
        );
        assert!(
            drained > sent,
            "and the batch's own commands with it: {drained} drained behind one \
             fence, for {sent} commands sent"
        );
    }

    /// The refusal that arrives after the instance has left the command-owned
    /// store. The runtime comes back out of the registration and the instance is
    /// parked again, so the next batch tries it once more — the alternative is
    /// an instance that exists in neither map, with a device in the rack and
    /// nothing behind it.
    ///
    /// Distinct from the ceiling refusal above, which is decided before the
    /// removal and never reaches this branch at all.
    #[test]
    fn an_instance_refused_after_it_leaves_the_store_is_parked_again() {
        let _gate_serial = serialize_against_exclusive_gate_holds();
        let state = AppState::default();
        park_unactivated_dormant_plugin(&state, "reparked-on-first-play");

        let (engine, _command_rx, _retired_adoption_rx) =
            daw_engine::engine_handle_for_command_capture(64).unwrap();
        *state.engine.lock().expect("the engine slot is free") = Some(engine);

        let result = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": [track_strip("t1")] }),
            &state,
            &CrumbsState::default(),
        ))
        .expect("the batch resolves to a result");

        assert_eq!(
            result["application"], "applied",
            "a refused attach must not fail the batch"
        );
        assert_eq!(
            result["attachedPlugins"],
            json!([]),
            "nothing was attached, and the caller must not be told otherwise"
        );
        assert!(
            state
                .plugins
                .lock()
                .expect("plugins lock")
                .contains_key("reparked-on-first-play"),
            "the instance is parked again, runtime and all, for the next batch"
        );
        assert!(
            !state
                .engine_plugins
                .lock()
                .expect("engine_plugins lock")
                .contains_key("reparked-on-first-play"),
            "and the engine holds no record of the registration it refused"
        );
    }

    /// Debt 3, refusal ordering: a batch that lost its revision race rejects
    /// with the contract's semantics — refused before the graph changed —
    /// and before the lazy bootstrap, so a lost batch never starts an
    /// engine. A correlation this side cannot read refuses the same way.
    #[test]
    fn a_stale_or_unreadable_correlation_rejects_before_the_engine_bootstraps() {
        let state = AppState::default();
        let stale = json!({ "schemaVersion": 1,
            "correlation": { "appRevision": 5, "projectRevision": "p1" },
            "commands": [] });

        let result = block_on_test(apply_graph_commands(stale, &state, &CrumbsState::default()))
            .expect("a stale correlation resolves to a result, not a throw");
        assert_eq!(result["acceptance"], "rejected");
        assert_eq!(result["application"], "not-applied");
        let reason = result["reason"]
            .as_str()
            .expect("the reason names the race");
        assert!(reason.contains("correlation-stale"), "got: {reason}");
        assert!(reason.contains("revision 5"), "got: {reason}");

        let malformed = json!({ "schemaVersion": 1,
            "correlation": { "appRevision": "not-a-revision" },
            "commands": [] });
        let result = block_on_test(apply_graph_commands(
            malformed,
            &state,
            &CrumbsState::default(),
        ))
        .expect("an unreadable correlation resolves to a result");
        assert_eq!(result["acceptance"], "rejected");
        assert!(result["reason"]
            .as_str()
            .expect("the reason names the parse")
            .contains("correlation-malformed"));

        // Both refusals preceded the lazy bootstrap: no engine was started
        // for a batch that could not apply.
        assert!(state.engine.lock().expect("engine lock").is_none());
    }

    /// The correlation contract's other two legs: a claim matching the live
    /// revision passes, and an absent correlation means "not correlated" —
    /// no validation, exactly what the uncorrelated offline bounce sends.
    #[test]
    fn a_current_correlation_passes_and_an_absent_one_skips_validation() {
        assert!(validate_correlation(None, 7).is_ok());
        let current = json!({ "appRevision": 7, "projectRevision": "p1" });
        assert!(validate_correlation(Some(&current), 7).is_ok());
        let stale = json!({ "appRevision": 7, "projectRevision": "p1" });
        let reason = validate_correlation(Some(&stale), 8).expect_err("a passed-by claim refuses");
        assert!(
            reason.to_string().contains("correlation-stale"),
            "got: {reason}"
        );
    }

    /// Debt 4's report wire: `map_graph_batch` answers the incoming batch's
    /// touched-strip reports against the graph the prior commands built —
    /// with nothing rendered and no `runtimeRevision`, which the TS backend
    /// owns.
    #[test]
    fn map_graph_batch_reports_the_incoming_batches_touched_strips() {
        let state = AppState::default();
        let prior = json!([track_strip("t1"), knead_insert("t1", "d1")]);
        let incoming = json!({ "schemaVersion": 1,
            "correlation": { "appRevision": 3, "projectRevision": "p1" },
            "commands": [
                { "kind": "insert-device", "trackId": "t1", "index": 1,
                  "device": { "id": "d2", "type": "knead", "bypassed": false,
                              "parameterValues": {} } },
                track_strip("t2"),
            ] });

        let result = block_on_test(map_graph_batch(prior, incoming, 48_000.0, None, &state))
            .expect("a mappable batch resolves");

        assert_eq!(result["acceptance"], "accepted");
        assert_eq!(result["application"], "applied");
        // No runtime ran, so no runtime revision may be claimed.
        assert!(result.get("runtimeRevision").is_none());
        // And no fence was published, so there is no batch number for a
        // transport reading to be held against either.
        assert!(result.get("admittedBatch").is_none());
        // The correlation is echoed, not validated: a mapping races nothing.
        assert_eq!(result["correlation"]["appRevision"], 3);
        // Reports cover exactly the strips the *incoming* batch touched —
        // and t1's chain is the realized one the prior built plus this
        // batch's insert, which only the carried registry can know.
        assert_eq!(
            result["reports"],
            json!([
                { "kind": "track", "id": "t1", "deviceIds": ["d1", "d2"] },
                { "kind": "track", "id": "t2", "deviceIds": [] },
            ])
        );
    }

    /// The two failure vocabularies of the mapping wire: an incoming batch
    /// that cannot map is the contract's `rejected` result naming its own
    /// command indices; a prior sequence that no longer replays is a
    /// transport error — those commands were accepted once, so blaming the
    /// incoming batch would name the wrong commands.
    #[test]
    fn map_graph_batch_rejects_the_incoming_batch_and_faults_a_broken_prior() {
        let state = AppState::default();

        let result = block_on_test(map_graph_batch(
            json!([track_strip("t1")]),
            json!({ "schemaVersion": 1, "commands": [
                { "kind": "set-track-output", "trackId": "missing",
                  "target": { "kind": "master" } }
            ] }),
            48_000.0,
            None,
            &state,
        ))
        .expect("a refusal resolves to a result");
        assert_eq!(result["acceptance"], "rejected");
        assert!(result["reason"]
            .as_str()
            .expect("the reason names the command")
            .contains("commands[0]"));

        let fault = block_on_test(map_graph_batch(
            json!([track_strip("t1"), track_strip("t1")]),
            json!({ "schemaVersion": 1, "commands": [] }),
            48_000.0,
            None,
            &state,
        ))
        .expect_err("a prior that no longer maps is a transport fault");
        // Leading, not merely present: the TS consumer keys its rethrow off
        // the prefix, so the marker has to open the message.
        assert!(
            fault.starts_with("previously applied commands no longer map"),
            "got: {fault}"
        );
    }

    fn session_key(session_id: &str, revision: u64) -> Option<Value> {
        Some(json!({ "sessionId": session_id, "revision": revision }))
    }

    fn fader_step(track_id: &str) -> Value {
        json!({ "kind": "write-parameter",
                "target": { "kind": "track-fader", "trackId": track_id },
                "write": { "shape": "step", "value": 0.5, "time": 0.25 } })
    }

    fn batch_of(commands: Value) -> Value {
        json!({ "schemaVersion": 1, "commands": commands })
    }

    /// The mapping session's reason to exist (#2225): the second apply names
    /// the session with an **empty** prior, and still maps against the strip
    /// the first apply built — only the kept registry can know it. Without
    /// the session (revert the resume path) this refuses "unknown strip".
    #[test]
    fn a_mapping_session_resumes_the_prior_graph_without_resending_it() {
        let state = AppState::default();

        let first = block_on_test(map_graph_batch(
            json!([]),
            batch_of(json!([track_strip("t1")])),
            48_000.0,
            session_key("s1", 0),
            &state,
        ))
        .expect("establishing apply resolves");
        assert_eq!(first["acceptance"], "accepted");

        let second = block_on_test(map_graph_batch(
            json!([]),
            batch_of(json!([fader_step("t1")])),
            48_000.0,
            session_key("s1", 1),
            &state,
        ))
        .expect("resumed apply resolves");
        // The acceptance is the discriminating fact: a fader write on "t1"
        // maps only against a registry that still holds the first apply's
        // strip, so without the resume this is `rejected: unknown strip`.
        assert_eq!(second["acceptance"], "accepted", "got: {second}");
        assert_eq!(second["application"], "applied");
    }

    /// Whole-or-nothing across the session: a rejected batch advances
    /// nothing, so the next apply resumes at the same revision — and an apply
    /// claiming the rejected batch's revision faults instead of resuming a
    /// history that was never committed.
    #[test]
    fn a_rejected_batch_does_not_advance_the_mapping_session() {
        let state = AppState::default();

        block_on_test(map_graph_batch(
            json!([]),
            batch_of(json!([track_strip("t1")])),
            48_000.0,
            session_key("s1", 0),
            &state,
        ))
        .expect("establishing apply resolves");

        let refused = block_on_test(map_graph_batch(
            json!([]),
            batch_of(json!([fader_step("missing")])),
            48_000.0,
            session_key("s1", 1),
            &state,
        ))
        .expect("a refusal resolves to a result");
        assert_eq!(refused["acceptance"], "rejected");

        let fault = block_on_test(map_graph_batch(
            json!([]),
            batch_of(json!([fader_step("t1")])),
            48_000.0,
            session_key("s1", 2),
            &state,
        ))
        .expect_err("a revision the session never reached is not resumable");
        assert!(fault.starts_with("mapping session unknown"), "got: {fault}");

        let resumed = block_on_test(map_graph_batch(
            json!([]),
            batch_of(json!([fader_step("t1")])),
            48_000.0,
            session_key("s1", 1),
            &state,
        ))
        .expect("the committed revision still resumes");
        assert_eq!(resumed["acceptance"], "accepted");
    }

    /// The recovery leg the TS backend drives on a session fault: an unknown
    /// session with a nonzero revision faults with the seam's prefix, and the
    /// retry carrying the full prior at that revision re-establishes it —
    /// after which the empty-prior resume works again.
    #[test]
    fn an_evicted_session_faults_and_a_full_prior_reestablishes_it() {
        let state = AppState::default();

        let fault = block_on_test(map_graph_batch(
            json!([]),
            batch_of(json!([fader_step("t1")])),
            48_000.0,
            session_key("s1", 1),
            &state,
        ))
        .expect_err("an unheld session at a nonzero revision faults");
        assert!(fault.starts_with("mapping session unknown"), "got: {fault}");

        let reestablished = block_on_test(map_graph_batch(
            json!([track_strip("t1")]),
            batch_of(json!([fader_step("t1")])),
            48_000.0,
            session_key("s1", 1),
            &state,
        ))
        .expect("a full prior at the stated revision re-establishes");
        assert_eq!(reestablished["acceptance"], "accepted");

        let resumed = block_on_test(map_graph_batch(
            json!([]),
            batch_of(json!([fader_step("t1")])),
            48_000.0,
            session_key("s1", 2),
            &state,
        ))
        .expect("the re-established session resumes without a prior");
        assert_eq!(resumed["acceptance"], "accepted");
    }

    /// The cap is the boundedness claim: sessions past
    /// [`MAX_MAPPING_SESSIONS`] evict least-recently-used, and the evicted
    /// caller lands on the recoverable fault, never on silent growth.
    #[test]
    fn mapping_sessions_evict_least_recently_used_past_the_cap() {
        let state = AppState::default();

        for index in 0..=MAX_MAPPING_SESSIONS {
            block_on_test(map_graph_batch(
                json!([]),
                batch_of(json!([track_strip("t1")])),
                48_000.0,
                session_key(&format!("s{index}"), 0),
                &state,
            ))
            .expect("establishing apply resolves");
        }

        let fault = block_on_test(map_graph_batch(
            json!([]),
            batch_of(json!([fader_step("t1")])),
            48_000.0,
            session_key("s0", 1),
            &state,
        ))
        .expect_err("the least-recently-used session was evicted");
        assert!(fault.starts_with("mapping session unknown"), "got: {fault}");

        let survivor = block_on_test(map_graph_batch(
            json!([]),
            batch_of(json!([fader_step("t1")])),
            48_000.0,
            session_key(&format!("s{MAX_MAPPING_SESSIONS}"), 1),
            &state,
        ))
        .expect("the most recent session survives the cap");
        assert_eq!(survivor["acceptance"], "accepted");
    }

    /// Stateless callers are untouched: no `session` (or an explicit null) is
    /// exactly the pre-session behaviour, and a session key that does not
    /// deserialize is a named transport error rather than a silent stateless
    /// fallback.
    #[test]
    fn an_absent_or_null_session_stays_stateless_and_a_malformed_one_errors() {
        let state = AppState::default();

        let with_null = block_on_test(map_graph_batch(
            json!([track_strip("t1")]),
            batch_of(json!([fader_step("t1")])),
            48_000.0,
            Some(Value::Null),
            &state,
        ))
        .expect("a null session maps statelessly");
        assert_eq!(with_null["acceptance"], "accepted");

        let malformed = block_on_test(map_graph_batch(
            json!([]),
            batch_of(json!([])),
            48_000.0,
            Some(json!({ "sessionId": 7 })),
            &state,
        ))
        .expect_err("a malformed session key errors by name");
        assert!(
            malformed.contains("Invalid mapping session key"),
            "got: {malformed}"
        );
    }

    /// A payload that does not deserialize resolves to the contract's
    /// `rejected` result — one failure vocabulary, not a thrown transport
    /// error beside it. `index: -1` is the likeliest live trigger: the
    /// contract's `number` admits what `u32` refuses.
    #[test]
    fn a_batch_that_fails_to_parse_resolves_rejected_rather_than_throwing() {
        let state = AppState::default();
        let malformed = json!({ "schemaVersion": 1, "commands": [
            { "kind": "insert-device", "trackId": "t1", "index": -1,
              "device": { "id": "d1", "type": "knead", "bypassed": false,
                          "parameterValues": {} } }
        ]});

        let result = block_on_test(apply_graph_commands(
            malformed,
            &state,
            &CrumbsState::default(),
        ))
        .expect("a parse failure must resolve to a result, not throw");

        assert_eq!(result["acceptance"], "rejected");
        assert_eq!(result["application"], "not-applied");
        assert!(result["reason"]
            .as_str()
            .expect("the reason is the serde message")
            .contains("Invalid graph command batch"));
        // Refused before the lazy bootstrap: a batch that cannot be read must
        // not start an engine.
        assert!(state.engine.lock().expect("engine lock").is_none());
    }

    #[test]
    fn register_timeline_sample_decodes_interleaved_stereo_and_refuses_ragged_bytes() {
        let state = AppState::default();
        let mut pcm = Vec::new();
        for frame in [[0.1f32, -0.1f32], [0.2, -0.2]] {
            pcm.extend_from_slice(&frame[0].to_le_bytes());
            pcm.extend_from_slice(&frame[1].to_le_bytes());
        }

        let ack = block_on_test(register_timeline_sample(
            "s1".to_string(),
            48_000.0,
            2,
            pcm,
            &state,
        ))
        .expect("a well-formed sample registers");
        assert_eq!(ack, serde_json::json!({ "frames": 2 }));

        let samples = state.timeline_samples.lock().expect("sample lock");
        let sample = samples.get("s1").expect("the sample is registered");
        assert_eq!(*sample.left, [0.1, 0.2]);
        assert_eq!(*sample.right, [-0.1, -0.2]);
        drop(samples);

        let refused = block_on_test(register_timeline_sample(
            "s2".to_string(),
            48_000.0,
            2,
            vec![0u8; 6],
            &state,
        ));
        assert!(refused.is_err(), "ragged bytes must refuse");
    }

    /// The pool refuses what a schedule could never honour: zero frames (the
    /// contract forbids rendering a real source as silence) and material past
    /// the per-channel registration ceiling. The ceiling is arithmetic on the
    /// payload length, so proving it needs no quarter-gigabyte buffer.
    #[test]
    fn a_zero_frame_sample_and_one_past_the_ceiling_refuse_registration() {
        let state = AppState::default();
        let refused = block_on_test(register_timeline_sample(
            "s0".to_string(),
            48_000.0,
            2,
            Vec::new(),
            &state,
        ))
        .expect_err("zero frames must refuse");
        assert!(refused.contains("zero frames"), "got: {refused}");
        assert!(state
            .timeline_samples
            .lock()
            .expect("sample lock")
            .is_empty());

        assert!(pcm_frame_count(MAX_OFFLINE_RENDER_FRAMES * 4, 1).is_ok());
        assert!(pcm_frame_count(MAX_OFFLINE_RENDER_FRAMES * 8, 2).is_ok());
        let over = pcm_frame_count((MAX_OFFLINE_RENDER_FRAMES + 1) * 4, 1)
            .expect_err("a frame past the ceiling must refuse");
        assert!(over.to_string().contains("ceiling"), "got: {over}");
        assert!(pcm_frame_count((MAX_OFFLINE_RENDER_FRAMES + 1) * 8, 2).is_err());
    }

    #[test]
    fn timeline_sample_pool_evicts_least_recently_registered_when_over_budget() {
        let mut pool = TimelineSamplePool::new(128);
        let make_sample = || TimelineSample {
            left: vec![0.0; 8].into(),
            right: vec![0.0; 8].into(),
            sample_rate: 48_000.0,
        }; // 16 * 4 = 64 bytes

        assert_eq!(make_sample().byte_len(), 64);

        pool.insert("s1".to_string(), make_sample());
        assert_eq!(pool.len(), 1);
        assert_eq!(pool.total_bytes(), 64);
        assert!(pool.contains_key("s1"));

        pool.insert("s2".to_string(), make_sample());
        assert_eq!(pool.len(), 2);
        assert_eq!(pool.total_bytes(), 128);
        assert!(pool.contains_key("s1"));
        assert!(pool.contains_key("s2"));

        pool.insert("s3".to_string(), make_sample());
        assert_eq!(pool.len(), 2);
        assert_eq!(pool.total_bytes(), 128);
        assert!(!pool.contains_key("s1"));
        assert!(pool.contains_key("s2"));
        assert!(pool.contains_key("s3"));

        // Re-register s2 to refresh touched counter
        pool.insert("s2".to_string(), make_sample());
        assert_eq!(pool.len(), 2);
        assert_eq!(pool.total_bytes(), 128);

        pool.insert("s4".to_string(), make_sample());
        assert_eq!(pool.len(), 2);
        assert_eq!(pool.total_bytes(), 128);
        assert!(!pool.contains_key("s3"));
        assert!(pool.contains_key("s2"));
        assert!(pool.contains_key("s4"));

        assert!(pool.total_bytes() <= pool.max_bytes());
    }

    #[test]
    fn register_timeline_sample_respects_pool_budget_and_evicts_oldest_pcm() {
        let state = AppState::default();
        state.timeline_samples.lock().unwrap().set_max_bytes(32);

        // 2 frames stereo = 2 * 2 * 4 = 16 bytes per sample
        let pcm_16_bytes = vec![0u8; 16];

        block_on_test(register_timeline_sample(
            "s1".to_string(),
            48_000.0,
            2,
            pcm_16_bytes.clone(),
            &state,
        ))
        .expect("s1 registers");

        block_on_test(register_timeline_sample(
            "s2".to_string(),
            48_000.0,
            2,
            pcm_16_bytes.clone(),
            &state,
        ))
        .expect("s2 registers");

        {
            let samples = state.timeline_samples.lock().unwrap();
            assert_eq!(samples.len(), 2);
            assert_eq!(samples.total_bytes(), 32);
            assert!(samples.contains_key("s1"));
            assert!(samples.contains_key("s2"));
        }

        block_on_test(register_timeline_sample(
            "s3".to_string(),
            48_000.0,
            2,
            pcm_16_bytes,
            &state,
        ))
        .expect("s3 registers");

        {
            let samples = state.timeline_samples.lock().unwrap();
            assert_eq!(samples.len(), 2);
            assert_eq!(samples.total_bytes(), 32);
            assert!(!samples.contains_key("s1"), "s1 was evicted as oldest");
            assert!(samples.contains_key("s2"));
            assert!(samples.contains_key("s3"));
            assert!(samples.total_bytes() <= samples.max_bytes());
        }
    }

    #[test]
    fn timeline_sample_pool_re_registration_replaces_and_updates_accounting() {
        let mut pool = TimelineSamplePool::new(256);
        let sample_16 = TimelineSample {
            left: vec![0.0; 2].into(),
            right: vec![0.0; 2].into(),
            sample_rate: 48_000.0,
        }; // 4 * 4 = 16 bytes
        let sample_64 = TimelineSample {
            left: vec![0.0; 8].into(),
            right: vec![0.0; 8].into(),
            sample_rate: 48_000.0,
        }; // 16 * 4 = 64 bytes

        assert_eq!(sample_16.byte_len(), 16);
        assert_eq!(sample_64.byte_len(), 64);

        pool.insert("s1".to_string(), sample_16);
        assert_eq!(pool.len(), 1);
        assert_eq!(pool.total_bytes(), 16);

        // Re-register s1 with 64 bytes
        pool.insert("s1".to_string(), sample_64);
        assert_eq!(pool.len(), 1);
        assert_eq!(pool.total_bytes(), 64);

        // Re-register s1 with 16 bytes
        pool.insert(
            "s1".to_string(),
            TimelineSample {
                left: vec![0.0; 2].into(),
                right: vec![0.0; 2].into(),
                sample_rate: 48_000.0,
            },
        );
        assert_eq!(pool.len(), 1);
        assert_eq!(pool.total_bytes(), 16);

        // Remove s1
        let removed = pool.remove("s1");
        assert!(removed.is_some());
        assert_eq!(pool.len(), 0);
        assert_eq!(
            pool.total_bytes(),
            16,
            "the returned reader still owns the PCM"
        );
        drop(removed);
        assert_eq!(pool.total_bytes(), 0);
    }

    #[test]
    fn timeline_sample_pool_oversized_sample_retains_newest() {
        let mut pool = TimelineSamplePool::new(64);
        let sample_16 = TimelineSample {
            left: vec![0.0; 2].into(),
            right: vec![0.0; 2].into(),
            sample_rate: 48_000.0,
        }; // 16 bytes
        let sample_128 = TimelineSample {
            left: vec![0.0; 16].into(),
            right: vec![0.0; 16].into(),
            sample_rate: 48_000.0,
        }; // 128 bytes (larger than max_bytes = 64)

        // Empty pool: oversized sample is retained
        pool.insert(
            "oversized_empty".to_string(),
            TimelineSample {
                left: vec![0.0; 16].into(),
                right: vec![0.0; 16].into(),
                sample_rate: 48_000.0,
            },
        );
        assert_eq!(pool.len(), 1);
        assert_eq!(pool.total_bytes(), 128);
        assert!(pool.contains_key("oversized_empty"));

        pool.clear();
        assert_eq!(pool.len(), 0);
        assert_eq!(pool.total_bytes(), 0);

        // Multi-entry pool: oversized sample evicts prior entries and is retained
        pool.insert("s1".to_string(), sample_16);
        pool.insert(
            "s2".to_string(),
            TimelineSample {
                left: vec![0.0; 2].into(),
                right: vec![0.0; 2].into(),
                sample_rate: 48_000.0,
            },
        );
        assert_eq!(pool.len(), 2);
        assert_eq!(pool.total_bytes(), 32);

        pool.insert("oversized_multi".to_string(), sample_128);
        assert_eq!(pool.len(), 1);
        assert_eq!(pool.total_bytes(), 128);
        assert!(!pool.contains_key("s1"));
        assert!(!pool.contains_key("s2"));
        assert!(pool.contains_key("oversized_multi"));
    }

    #[test]
    fn timeline_sample_pool_lowering_max_bytes_evicts_oldest_samples() {
        let mut pool = TimelineSamplePool::new(256);
        let make_sample = || TimelineSample {
            left: vec![0.0; 8].into(),
            right: vec![0.0; 8].into(),
            sample_rate: 48_000.0,
        }; // 16 * 4 = 64 bytes

        assert_eq!(make_sample().byte_len(), 64);

        pool.insert("s1".to_string(), make_sample());
        pool.insert("s2".to_string(), make_sample());
        pool.insert("s3".to_string(), make_sample());

        assert!(pool.contains_key("s1"));
        assert!(pool.contains_key("s2"));
        assert!(pool.contains_key("s3"));
        assert_eq!(pool.len(), 3);
        assert_eq!(pool.total_bytes(), 192);

        pool.set_max_bytes(128);
        assert_eq!(pool.max_bytes(), 128);
        assert_eq!(pool.len(), 2);
        assert_eq!(pool.total_bytes(), 128);
        assert!(!pool.contains_key("s1"));
        assert!(pool.contains_key("s2"));
        assert!(pool.contains_key("s3"));

        pool.set_max_bytes(64);
        assert_eq!(pool.max_bytes(), 64);
        assert_eq!(pool.len(), 1);
        assert_eq!(pool.total_bytes(), 64);
        assert!(!pool.contains_key("s1"));
        assert!(!pool.contains_key("s2"));
        assert!(pool.contains_key("s3"));

        pool.set_max_bytes(0);
        assert_eq!(pool.max_bytes(), 0);
        assert!(pool.is_empty());
        assert_eq!(pool.len(), 0);
        assert_eq!(pool.total_bytes(), 0);
        assert!(!pool.contains_key("s3"));
    }

    /// The wire result is a hand-maintained mirror of `AudioGraphApplyResult`;
    /// pin its spellings the way `engine_diagnostics` pins its own payload.
    #[test]
    fn the_result_payload_serializes_with_the_contract_spellings() {
        let rejected = serde_json::to_string(&GraphApplyResultPayload::rejected(
            "engine-not-running: no device".to_string(),
        ))
        .expect("rejected serializes");
        assert_eq!(
            rejected,
            r#"{"acceptance":"rejected","application":"not-applied","reason":"engine-not-running: no device"}"#
        );

        // `attachedCrumbs` follows the attach pass rather than the outcome,
        // so a refusal past the pass carries it and a refusal before the pass
        // (the one above) does not. Empty says the pass ran and took nothing.
        let refused_past_the_attach = serde_json::to_string(
            &GraphApplyResultPayload::rejected(
                "previously applied commands no longer map".to_string(),
            )
            .reporting_attached_crumbs(vec!["d-crumbs".to_string()]),
        )
        .expect("a refusal past the attach serializes");
        assert_eq!(
            refused_past_the_attach,
            concat!(
                r#"{"acceptance":"rejected","application":"not-applied","#,
                r#""reason":"previously applied commands no longer map","#,
                r#""attachedCrumbs":[{"instanceId":"d-crumbs"}]}"#
            )
        );

        let took_nothing = serde_json::to_string(
            &GraphApplyResultPayload::rejected("engine-not-running: no device".to_string())
                .reporting_attached_crumbs(Vec::new()),
        )
        .expect("an empty report serializes");
        assert_eq!(
            took_nothing,
            concat!(
                r#"{"acceptance":"rejected","application":"not-applied","#,
                r#""reason":"engine-not-running: no device","attachedCrumbs":[]}"#
            )
        );

        let applied = serde_json::to_string(
            &GraphApplyResultPayload::applied(
                None,
                3,
                5,
                vec![StripReportPayload {
                    kind: "track",
                    id: "t1".to_string(),
                    device_ids: vec!["d1".to_string()],
                    grand_boule_preview_targets: Vec::new(),
                }],
                vec![AttachedPluginPayload {
                    instance_id: "i1".to_string(),
                }],
            )
            .reporting_attached_crumbs(vec!["d-crumbs".to_string()]),
        )
        .expect("applied serializes");
        assert_eq!(
            applied,
            concat!(
                r#"{"acceptance":"accepted","application":"applied","runtimeRevision":3,"#,
                r#""admittedBatch":5,"reports":[{"kind":"track","id":"t1","deviceIds":["d1"]}],"#,
                r#""attachedPlugins":[{"instanceId":"i1"}],"#,
                r#""attachedCrumbs":[{"instanceId":"d-crumbs"}]}"#
            )
        );

        // A mapped result is `applied` with no `runtimeRevision` at all —
        // the TS backend must never read a revision out of a mapping.
        let mapped = serde_json::to_string(&GraphApplyResultPayload::mapped(
            Some(json!({ "appRevision": 1, "projectRevision": "p1" })),
            vec![StripReportPayload {
                kind: "track",
                id: "t1".to_string(),
                device_ids: vec!["d1".to_string()],
                grand_boule_preview_targets: Vec::new(),
            }],
        ))
        .expect("mapped serializes");
        assert_eq!(
            mapped,
            concat!(
                r#"{"acceptance":"accepted","application":"applied","#,
                r#""correlation":{"appRevision":1,"projectRevision":"p1"},"#,
                r#""reports":[{"kind":"track","id":"t1","deviceIds":["d1"]}]}"#
            )
        );

        let needs_reconcile = serde_json::to_string(&GraphApplyResultPayload::needs_reconcile(
            "the engine refused command 2 of 3".to_string(),
            Some(json!({ "documentRevision": 9 })),
            7,
            vec![StripReportPayload {
                kind: "track",
                id: "t1".to_string(),
                device_ids: Vec::new(),
                grand_boule_preview_targets: Vec::new(),
            }],
        ))
        .expect("needs-reconcile serializes");
        assert_eq!(
            needs_reconcile,
            concat!(
                r#"{"acceptance":"accepted","application":"needs-reconcile","#,
                r#""reason":"the engine refused command 2 of 3","#,
                r#""compensation":"not-attempted","correlation":{"documentRevision":9},"#,
                r#""runtimeRevision":7,"reports":[{"kind":"track","id":"t1","deviceIds":[]}]}"#
            )
        );

        let stalled_past_the_attach = serde_json::to_string(
            &GraphApplyResultPayload::needs_reconcile(
                "the engine refused command 2 of 3".to_string(),
                None,
                7,
                Vec::new(),
            )
            .reporting_attached_crumbs(vec!["d-crumbs".to_string()]),
        )
        .expect("needs-reconcile past the attach serializes");
        assert_eq!(
            stalled_past_the_attach,
            concat!(
                r#"{"acceptance":"accepted","application":"needs-reconcile","#,
                r#""reason":"the engine refused command 2 of 3","#,
                r#""compensation":"not-attempted","runtimeRevision":7,"reports":[],"#,
                r#""attachedCrumbs":[{"instanceId":"d-crumbs"}]}"#
            )
        );
    }

    #[test]
    fn write_device_parameter_resolves_every_known_device_param_and_refuses_unknown() {
        let mut registry = GraphRegistry::default();
        let track_id = "t1".to_string();
        let device_id = "d1".to_string();
        registry.strips.insert(
            track_id.clone(),
            StripEntry {
                native_id: 1,
                kind: StripKind::Track,
                vca_multiplier: 1.0,
                contributes_audio: true,
                device_ids: vec![device_id.clone()],
                clips: Arc::new(Vec::new()),
                send_bus_ids: Vec::new(),
                output: StripOutput::Master,
            },
        );
        registry.devices.insert(
            device_id.clone(),
            DeviceEntry {
                native_effect_id: 1,
                strip_id: track_id.clone(),
                origin: DeviceOrigin::Builtin(BuiltinEffectType::Knead),
                scoring_telemetry: None,
            },
        );

        let samples = TimelineSamplePool::default();

        // 1. Every known name from DeviceParam must resolve
        for param_name in ["shift_semitones", "retune_speed_ms", "formant_preserve"] {
            let batch = GraphBatchPayload {
                schema_version: 1,
                timeline_lease: None,
                correlation: None,
                replace_topology: false,
                commands: vec![GraphCommandPayload::WriteDeviceParameter {
                    target: DeviceParameterTargetPayload::DeviceParameter {
                        track_id: track_id.clone(),
                        device_id: device_id.clone(),
                        parameter_id: param_name.to_string(),
                    },
                    write: DeviceParameterWritePayload::Step {
                        value: 1.0,
                        time: 0.0,
                    },
                }],
            };
            let mut reg_clone = registry.clone();
            let res = map_unbound_batch(&batch, &mut reg_clone, &samples, 48000.0);
            assert!(
                res.is_ok(),
                "WriteDeviceParameter must accept known param '{param_name}': {:?}",
                res.err()
            );
            let mapped = res.unwrap();
            assert_eq!(mapped.ops.len(), 1);
        }

        // 2. Unknown param must be refused
        let unknown_batch = GraphBatchPayload {
            schema_version: 1,
            timeline_lease: None,
            correlation: None,
            replace_topology: false,
            commands: vec![GraphCommandPayload::WriteDeviceParameter {
                target: DeviceParameterTargetPayload::DeviceParameter {
                    track_id: track_id.clone(),
                    device_id: device_id.clone(),
                    parameter_id: "unknown_param".to_string(),
                },
                write: DeviceParameterWritePayload::Step {
                    value: 1.0,
                    time: 0.0,
                },
            }],
        };
        let mut reg_clone = registry.clone();
        let res = map_unbound_batch(&unknown_batch, &mut reg_clone, &samples, 48000.0);
        assert!(
            res.is_err(),
            "WriteDeviceParameter must refuse unknown parameter"
        );
        assert!(
            res.unwrap_err().contains("has no native address"),
            "refusal must mention missing native address"
        );
    }

    /// A `write-device-parameter` aimed at a fermenter carries the
    /// instrument's own parameter name, and a key shaped unlike one refuses
    /// under the same reason every unaddressable parameter refuses under.
    ///
    /// The stamp's address is decided by what the device is: the same key at a
    /// knead would be refused as a name knead does not map, and here it is the
    /// instrument's whole vocabulary that the shape check stands in for.
    #[test]
    fn write_device_parameter_at_a_fermenter_carries_the_instruments_own_name() {
        let track_id = "t1".to_string();
        let device_id = "d-ferm".to_string();
        let mut registry = GraphRegistry::default();
        registry.strips.insert(
            track_id.clone(),
            StripEntry {
                native_id: 1,
                kind: StripKind::Track,
                vca_multiplier: 1.0,
                contributes_audio: true,
                device_ids: vec![device_id.clone()],
                clips: Arc::new(Vec::new()),
                send_bus_ids: Vec::new(),
                output: StripOutput::Master,
            },
        );
        registry.devices.insert(
            device_id.clone(),
            DeviceEntry {
                native_effect_id: 1,
                strip_id: track_id.clone(),
                origin: DeviceOrigin::Builtin(BuiltinEffectType::Fermenter),
                scoring_telemetry: None,
            },
        );
        let samples = TimelineSamplePool::default();

        let write_batch = |parameter_id: &str| GraphBatchPayload {
            schema_version: 1,
            timeline_lease: None,
            correlation: None,
            replace_topology: false,
            commands: vec![GraphCommandPayload::WriteDeviceParameter {
                target: DeviceParameterTargetPayload::DeviceParameter {
                    track_id: track_id.clone(),
                    device_id: device_id.clone(),
                    parameter_id: parameter_id.to_string(),
                },
                write: DeviceParameterWritePayload::Step {
                    value: 0.2,
                    time: 0.0,
                },
            }],
        };

        let mapped = map_unbound_batch(
            &write_batch("cutoff"),
            &mut registry.clone(),
            &samples,
            48_000.0,
        )
        .expect("one of the instrument's own names is a fermenter parameter address");

        let cutoff = BuiltinParamName::parse("cutoff").expect("'cutoff' is a well-shaped name");
        let addressed: Vec<DeviceParamTarget> = mapped
            .ops
            .iter()
            .filter_map(|op| match op {
                GraphCommand::AutomateDeviceParam { param, .. } => Some(*param),
                _ => None,
            })
            .collect();
        assert_eq!(
            addressed,
            vec![DeviceParamTarget::Builtin(DeviceParam::BuiltinNamed(
                cutoff
            ))],
            "the stamp must carry the instrument's own name"
        );

        let refusal = map_unbound_batch(
            &write_batch("cut-off"),
            &mut registry.clone(),
            &samples,
            48_000.0,
        )
        .expect_err("a key shaped unlike one of the instrument's names must refuse");
        assert!(
            refusal.contains("has no native address"),
            "refusal must mention missing native address, got: {refusal}"
        );
    }

    /// A `write-device-parameter` aimed at a grand boule carries the piano's
    /// own parameter name, and a key shaped unlike one of those names refuses
    /// under the same reason every unaddressable parameter refuses under.
    ///
    /// Shape admits the ASCII identifier vocabulary a built-in might spell its
    /// parameters in, camelCase included, so a camelCase spelling of a
    /// snake_case name is no longer refused by shape: it parses, addresses a
    /// name the piano does not have, and the piano answers by doing nothing at
    /// all, exactly as it does under the web worklet — the renderer's own
    /// descriptor tables are what keep a panel or an automation lane's
    /// camelCase id translated to the name the piano actually has. Only a key
    /// no built-in's vocabulary could ever spell, a hyphen here, is refused by
    /// shape.
    #[test]
    fn write_device_parameter_at_a_grand_boule_carries_the_instruments_own_name() {
        let track_id = "t1".to_string();
        let device_id = "d-gb".to_string();
        let mut registry = GraphRegistry::default();
        registry.strips.insert(
            track_id.clone(),
            StripEntry {
                native_id: 1,
                kind: StripKind::Track,
                vca_multiplier: 1.0,
                contributes_audio: true,
                device_ids: vec![device_id.clone()],
                clips: Arc::new(Vec::new()),
                send_bus_ids: Vec::new(),
                output: StripOutput::Master,
            },
        );
        registry.devices.insert(
            device_id.clone(),
            DeviceEntry {
                native_effect_id: 1,
                strip_id: track_id.clone(),
                origin: DeviceOrigin::Builtin(BuiltinEffectType::GrandBoule),
                scoring_telemetry: None,
            },
        );
        let samples = TimelineSamplePool::default();

        let write_batch = |parameter_id: &str| GraphBatchPayload {
            schema_version: 1,
            timeline_lease: None,
            correlation: None,
            replace_topology: false,
            commands: vec![GraphCommandPayload::WriteDeviceParameter {
                target: DeviceParameterTargetPayload::DeviceParameter {
                    track_id: track_id.clone(),
                    device_id: device_id.clone(),
                    parameter_id: parameter_id.to_string(),
                },
                write: DeviceParameterWritePayload::Step {
                    value: 0.2,
                    time: 0.0,
                },
            }],
        };

        let mapped = map_unbound_batch(
            &write_batch("master_gain"),
            &mut registry.clone(),
            &samples,
            48_000.0,
        )
        .expect("one of the instrument's own names is a parameter address");

        let master_gain =
            BuiltinParamName::parse("master_gain").expect("'master_gain' is a well-shaped name");
        let addressed: Vec<DeviceParamTarget> = mapped
            .ops
            .iter()
            .filter_map(|op| match op {
                GraphCommand::AutomateDeviceParam { param, .. } => Some(*param),
                _ => None,
            })
            .collect();
        assert_eq!(
            addressed,
            vec![DeviceParamTarget::Builtin(DeviceParam::BuiltinNamed(
                master_gain
            ))],
            "the stamp must carry the instrument's own name"
        );

        let refusal = map_unbound_batch(
            &write_batch("master-gain"),
            &mut registry.clone(),
            &samples,
            48_000.0,
        )
        .expect_err("a hyphen is not a character of any built-in's vocabulary");
        assert!(
            refusal.contains("master-gain") && refusal.contains("has no native address"),
            "the refusal must name the key it read, got: {refusal}"
        );
    }

    // ── Immediate device parameters ────────────────────────────

    /// The effect id every built-in device below is registered under.
    const IMMEDIATE_PARAM_EFFECT_ID: usize = 7;

    /// A registry holding one contributing track strip carrying one built-in.
    fn registry_with_builtin_device(
        track_id: &str,
        device_id: &str,
        builtin: BuiltinEffectType,
    ) -> GraphRegistry {
        let mut registry = GraphRegistry::default();
        registry.strips.insert(
            track_id.to_string(),
            StripEntry {
                native_id: 1,
                kind: StripKind::Track,
                vca_multiplier: 1.0,
                contributes_audio: true,
                device_ids: vec![device_id.to_string()],
                clips: Arc::new(Vec::new()),
                send_bus_ids: Vec::new(),
                output: StripOutput::Master,
            },
        );
        registry.devices.insert(
            device_id.to_string(),
            DeviceEntry {
                native_effect_id: IMMEDIATE_PARAM_EFFECT_ID,
                strip_id: track_id.to_string(),
                origin: DeviceOrigin::Builtin(builtin),
                scoring_telemetry: None,
            },
        );
        registry
    }

    /// One `set-device-parameters` batch, deserialized from the wire spelling
    /// so each call draws a fresh `HashMap` for `values`.
    fn set_device_parameters_batch(
        track_id: &str,
        device_id: &str,
        values: Value,
    ) -> GraphBatchPayload {
        batch(json!([
            { "kind": "set-device-parameters", "trackId": track_id, "deviceId": device_id,
              "values": values }
        ]))
    }

    /// One batch carrying several `set-device-parameters` records, each
    /// aimed at `device_id` on `track_id` — the shape a batch-wide ceiling
    /// has to see across records rather than within one.
    fn set_device_parameters_records_batch(
        track_id: &str,
        device_id: &str,
        records: Vec<Value>,
    ) -> GraphBatchPayload {
        let commands: Vec<Value> = records
            .into_iter()
            .map(|values| {
                json!({ "kind": "set-device-parameters", "trackId": track_id,
                        "deviceId": device_id, "values": values })
            })
            .collect();
        batch(Value::Array(commands))
    }

    /// A record of `count` distinct well-shaped fermenter keys, each named so
    /// records from different calls never collide.
    fn fermenter_keys_record(prefix: &str, count: usize) -> Value {
        let values: serde_json::Map<String, Value> = (0..count)
            .map(|index| (format!("{prefix}_{index:03}"), json!(index as f64 / 1000.0)))
            .collect();
        Value::Object(values)
    }

    /// Every immediate device-parameter write a mapping emitted, in order.
    fn immediate_writes(ops: &[GraphCommand]) -> Vec<(usize, DeviceParam, f32)> {
        ops.iter()
            .filter_map(|op| match op {
                GraphCommand::SetParam(effect_id, param, value) => {
                    Some((*effect_id, *param, *value))
                }
                _ => None,
            })
            .collect()
    }

    fn fermenter_write(key: &str, value: f32) -> (usize, DeviceParam, f32) {
        let name = BuiltinParamName::parse(key).expect("the fixture keys are well-shaped names");
        (
            IMMEDIATE_PARAM_EFFECT_ID,
            DeviceParam::BuiltinNamed(name),
            value,
        )
    }

    /// Mirrors [`fermenter_write`] for the gluten fixtures below — the wrapper
    /// is the same for any built-in that answers to [`BuiltinParamName`], but
    /// naming it after the fermenter in a gluten test would misname what it
    /// asserts.
    fn gluten_write(key: &str, value: f32) -> (usize, DeviceParam, f32) {
        let name = BuiltinParamName::parse(key).expect("the fixture keys are well-shaped names");
        (
            IMMEDIATE_PARAM_EFFECT_ID,
            DeviceParam::BuiltinNamed(name),
            value,
        )
    }

    /// Mirrors [`gluten_write`] for the crust fixtures below, for the reason
    /// given there: the wrapper is the same for any built-in that answers to
    /// [`BuiltinParamName`], and a crust spec asserting through a wrapper
    /// named after another device would misname what it asserts.
    fn crust_write(key: &str, value: f32) -> (usize, DeviceParam, f32) {
        let name = BuiltinParamName::parse(key).expect("the fixture keys are well-shaped names");
        (
            IMMEDIATE_PARAM_EFFECT_ID,
            DeviceParam::BuiltinNamed(name),
            value,
        )
    }

    /// Mirrors [`crust_write`] for the grinder fixtures below, for the reason
    /// given there: the wrapper is the same for any built-in that answers to
    /// [`BuiltinParamName`], and a grinder spec asserting through a wrapper
    /// named after another device would misname what it asserts.
    fn grinder_write(key: &str, value: f32) -> (usize, DeviceParam, f32) {
        let name = BuiltinParamName::parse(key).expect("the fixture keys are well-shaped names");
        (
            IMMEDIATE_PARAM_EFFECT_ID,
            DeviceParam::BuiltinNamed(name),
            value,
        )
    }

    fn map_immediate(
        batch: &GraphBatchPayload,
        registry: &mut GraphRegistry,
    ) -> Result<MappedBatch, String> {
        map_unbound_batch(batch, registry, &sample_pool(), 48_000.0)
    }

    /// A patch load crosses as immediate writes: one `SetParam` per entry,
    /// applied on the next callback drain, and nothing parked in the device's
    /// stamp queue.
    ///
    /// The queue is why this command exists at all. It holds
    /// `DEVICE_PARAM_QUEUE_CAPACITY` pending stamps for the whole device, and a
    /// fermenter patch is an order of magnitude more keys than that, reloaded
    /// on every frame of a morph — so a patch expressed as stamped writes
    /// refuses itself.
    #[test]
    fn set_device_parameters_at_a_fermenter_emits_one_immediate_set_param_per_entry() {
        let mut registry =
            registry_with_builtin_device("t1", "d-ferm", BuiltinEffectType::Fermenter);

        let mapped = map_immediate(
            &set_device_parameters_batch(
                "t1",
                "d-ferm",
                json!({ "cutoff": 0.3, "resonance": 0.6 }),
            ),
            &mut registry,
        )
        .expect("a fermenter answers to its own names");

        assert_eq!(
            immediate_writes(&mapped.ops),
            vec![
                fermenter_write("cutoff", 0.3),
                fermenter_write("resonance", 0.6),
            ],
            "every entry must reach the engine as an immediate write at this device"
        );
        assert!(
            !mapped
                .ops
                .iter()
                .any(|op| matches!(op, GraphCommand::AutomateDeviceParam { .. })),
            "an immediate write must not be stamped into the device's parameter queue"
        );
    }

    /// `active_layer` selects the layer every write behind it lands on, so a
    /// batch carrying it emits it first whatever order the wire record draws,
    /// and the rest follow in one fixed order.
    ///
    /// The second record is what separates the two laws. Every name the
    /// instrument actually has sorts after `active_layer`, so on the first
    /// record name order alone would put the selection in front by accident; a
    /// well-shaped name that sorts before it — which the wire admits, and which
    /// the instrument answers by doing nothing — is only led by the selection if
    /// the routing law is applied.
    #[test]
    fn set_device_parameters_routes_a_fermenter_batch_through_active_layer_first() {
        /// Fresh draws of the same record. A `HashMap` seeds its iteration
        /// order per instance, so a mapper emitting in arrival order would pass
        /// a share of its runs.
        const DRAWS: usize = 16;

        let records = [
            (
                json!({ "cutoff": 0.3, "active_layer": 1, "num_layers": 2 }),
                vec![
                    fermenter_write("active_layer", 1.0),
                    fermenter_write("cutoff", 0.3),
                    fermenter_write("num_layers", 2.0),
                ],
            ),
            (
                json!({ "absent_from_the_vocabulary": 0.1, "active_layer": 1, "cutoff": 0.3 }),
                vec![
                    fermenter_write("active_layer", 1.0),
                    fermenter_write("absent_from_the_vocabulary", 0.1),
                    fermenter_write("cutoff", 0.3),
                ],
            ),
        ];

        for (record, expected) in records {
            for draw in 0..DRAWS {
                let mut registry =
                    registry_with_builtin_device("t1", "d-ferm", BuiltinEffectType::Fermenter);
                let mapped = map_immediate(
                    &set_device_parameters_batch("t1", "d-ferm", record.clone()),
                    &mut registry,
                )
                .expect("a fermenter answers to its own names");

                assert_eq!(
                    immediate_writes(&mapped.ops),
                    expected,
                    "draw {draw}: the layer selection must lead, and the rest must follow in one \
                     fixed order"
                );
            }
        }
    }

    /// A gluten batch routes `style`, `topology` and `amount` first, in that
    /// order — `style` leads because the engine's style write also selects
    /// the style's own topology, so the explicit `topology` behind it wins
    /// (#4709) — whatever order the wire record draws — the same law
    /// [`set_device_parameters_routes_a_fermenter_batch_through_active_layer_first`]
    /// proves for the fermenter's own routing key, applied to gluten's three
    /// macros instead of one.
    #[test]
    fn set_device_parameters_routes_a_gluten_batch_macros_first() {
        /// Fresh draws of the same record. A `HashMap` seeds its iteration
        /// order per instance, so a mapper emitting in arrival order would pass
        /// a share of its runs.
        const DRAWS: usize = 16;

        let record = json!({
            "threshold": -18.0,
            "amount": 50.0,
            "style": 0.0,
            "topology": 0.0,
            "ratio": 4.0
        });
        let expected = vec![
            gluten_write("style", 0.0),
            gluten_write("topology", 0.0),
            gluten_write("amount", 50.0),
            gluten_write("ratio", 4.0),
            gluten_write("threshold", -18.0),
        ];

        for draw in 0..DRAWS {
            let mut registry =
                registry_with_builtin_device("t1", "d-glu", BuiltinEffectType::Gluten);
            let mapped = map_immediate(
                &set_device_parameters_batch("t1", "d-glu", record.clone()),
                &mut registry,
            )
            .expect("a gluten answers to its own names");

            assert_eq!(
                immediate_writes(&mapped.ops),
                expected,
                "draw {draw}: the macros must lead in precedence order, and the rest must \
                 follow in name order"
            );
        }
    }

    /// A crust batch routes `style` first, whatever order the wire record
    /// draws — the same law
    /// [`set_device_parameters_routes_a_fermenter_batch_through_active_layer_first`]
    /// proves for the fermenter's own routing key, applied to the one name
    /// that aliases another of crust's.
    ///
    /// `style` and `algorithm` both write the limiter's single algorithm
    /// slot, so `style` leading is what leaves `algorithm` — the exact pick —
    /// to land last of the two.
    #[test]
    fn set_device_parameters_routes_a_crust_batch_style_first() {
        /// Fresh draws of the same record. A `HashMap` seeds its iteration
        /// order per instance, so a mapper emitting in arrival order would pass
        /// a share of its runs.
        const DRAWS: usize = 16;

        let record = json!({
            "algorithm": 5.0,
            "style": 2.0,
            "ceiling": -6.0,
            "gain": 12.0
        });
        let expected = vec![
            crust_write("style", 2.0),
            crust_write("algorithm", 5.0),
            crust_write("ceiling", -6.0),
            crust_write("gain", 12.0),
        ];

        for draw in 0..DRAWS {
            let mut registry =
                registry_with_builtin_device("t1", "d-cru", BuiltinEffectType::Crust);
            let mapped = map_immediate(
                &set_device_parameters_batch("t1", "d-cru", record.clone()),
                &mut registry,
            )
            .expect("a crust answers to its own names");

            assert_eq!(
                immediate_writes(&mapped.ops),
                expected,
                "draw {draw}: `style` must lead, and the rest must follow in name order"
            );
        }
    }

    /// A grinder batch routes `neuralEnabled` first, whatever order the wire
    /// record draws — the same law
    /// [`set_device_parameters_routes_a_crust_batch_style_first`] proves for
    /// crust's aliasing pair, applied to grinder's: `neuralEnabled` and
    /// `engineMode` both write the amp's single engine-mode slot, so
    /// `neuralEnabled` leading is what leaves `engineMode` — the exact pick —
    /// to land last of the two.
    #[test]
    fn set_device_parameters_routes_a_grinder_batch_neural_enabled_first() {
        /// Fresh draws of the same record. A `HashMap` seeds its iteration
        /// order per instance, so a mapper emitting in arrival order would pass
        /// a share of its runs.
        const DRAWS: usize = 16;

        let record = json!({
            "engineMode": 1.0,
            "neuralEnabled": 0.0,
            "gain": 8.0,
            "cabEnabled": 1.0
        });
        let expected = vec![
            grinder_write("neuralEnabled", 0.0),
            grinder_write("cabEnabled", 1.0),
            grinder_write("engineMode", 1.0),
            grinder_write("gain", 8.0),
        ];

        for draw in 0..DRAWS {
            let mut registry =
                registry_with_builtin_device("t1", "d-gri", BuiltinEffectType::Grinder);
            let mapped = map_immediate(
                &set_device_parameters_batch("t1", "d-gri", record.clone()),
                &mut registry,
            )
            .expect("a grinder answers to its own names");

            assert_eq!(
                immediate_writes(&mapped.ops),
                expected,
                "draw {draw}: `neuralEnabled` must lead, and the rest must follow in name order"
            );
        }
    }

    /// An externally hosted plugin's parameters are the plugin's own, resolved
    /// by the plugin over the plugin host's control path. Mapping one through a
    /// built-in vocabulary would address a parameter that vocabulary cannot
    /// name, so the batch is refused by device.
    #[test]
    fn set_device_parameters_at_a_hosted_plugin_is_refused() {
        let mut registry = registry_with_hosted_device("t1", "d-plugin");

        let refusal = map_immediate(
            &set_device_parameters_batch("t1", "d-plugin", json!({ "cutoff": 0.3 })),
            &mut registry,
        )
        .expect_err("a hosted plugin takes its parameters on the plugin host's path");

        assert!(
            refusal.contains("d-plugin") && refusal.contains("plugin host"),
            "the refusal must name the device and the path its parameters take, got: {refusal}"
        );
    }

    /// A key with no native address refuses the whole batch, naming the device
    /// and the key: a mapper that skipped what it could not resolve would
    /// report a patch applied while the values the producer sent went
    /// nowhere.
    ///
    /// The two devices refuse for different reasons. Knead answers a closed
    /// set of names the engine owns, and a camelCase descriptor id is not one
    /// of them — that refusal holds whichever case the key is spelled in.
    /// A fermenter answers its own names by shape alone, camelCase included,
    /// so a camelCase descriptor id like `filterCutoff` now parses and is the
    /// instrument silently doing nothing rather than a refusal here; only a
    /// key no built-in's vocabulary could ever spell, a hyphen, still refuses
    /// a fermenter by shape.
    #[test]
    fn set_device_parameters_naming_no_parameter_of_the_device_refuses_naming_device_and_key() {
        let unmappable = [
            (BuiltinEffectType::Fermenter, "filter-cutoff"),
            (BuiltinEffectType::Knead, "shiftSemitones"),
        ];

        for (builtin, key) in unmappable {
            let mut registry = registry_with_builtin_device("t1", "d-1", builtin);
            let refusal = map_immediate(
                &set_device_parameters_batch("t1", "d-1", json!({ key: 0.5 })),
                &mut registry,
            )
            .expect_err("a key with no native address must refuse the batch");

            assert!(
                refusal.contains("d-1") && refusal.contains(key),
                "the refusal must name the device and the key, got: {refusal}"
            );
        }
    }

    /// The same two address refusals every device-addressed command makes: a
    /// device the registry does not hold, and one held on a different strip
    /// than the batch claims.
    #[test]
    fn set_device_parameters_at_a_device_on_another_strip_is_refused() {
        let mut registry =
            registry_with_builtin_device("t1", "d-ferm", BuiltinEffectType::Fermenter);

        let unknown = map_immediate(
            &set_device_parameters_batch("t1", "d-missing", json!({ "cutoff": 0.3 })),
            &mut registry.clone(),
        )
        .expect_err("a device the registry does not hold must refuse the batch");
        assert!(
            unknown.contains("unknown device 'd-missing'"),
            "the refusal must name the device it could not resolve, got: {unknown}"
        );

        let wrong_strip = map_immediate(
            &set_device_parameters_batch("t2", "d-ferm", json!({ "cutoff": 0.3 })),
            &mut registry,
        )
        .expect_err("a device held on another strip must refuse the batch");
        assert!(
            wrong_strip.contains("is not on strip 't2'"),
            "the refusal must name the strip the batch claimed, got: {wrong_strip}"
        );
    }

    /// A record of exactly `MAX_IMMEDIATE_DEVICE_PARAMETERS` distinct
    /// well-shaped keys is the largest honest patch, and it must map to
    /// exactly that many immediate writes rather than being refused early.
    #[test]
    fn set_device_parameters_at_the_ceiling_is_accepted() {
        let mut registry =
            registry_with_builtin_device("t1", "d-ferm", BuiltinEffectType::Fermenter);

        let values = fermenter_keys_record("param", MAX_IMMEDIATE_DEVICE_PARAMETERS);

        let mapped = map_immediate(
            &set_device_parameters_batch("t1", "d-ferm", values),
            &mut registry,
        )
        .expect("a record at the ceiling must be accepted");

        assert_eq!(
            immediate_writes(&mapped.ops).len(),
            MAX_IMMEDIATE_DEVICE_PARAMETERS,
            "a record at the ceiling must map to exactly that many immediate writes"
        );
    }

    /// One key past the ceiling refuses the whole record before any key is
    /// resolved. One of the keys is shaped unlike a fermenter parameter name
    /// and would sort before the well-shaped keys, so it would be the first
    /// key `immediate_device_parameters` resolved and would fail with the
    /// name refusal instead — proving the ceiling is charged first, the
    /// refusal here must be the ceiling's own message naming the count and
    /// the ceiling, not that name refusal.
    #[test]
    fn set_device_parameters_past_the_ceiling_is_refused_naming_count_and_ceiling() {
        let mut registry =
            registry_with_builtin_device("t1", "d-ferm", BuiltinEffectType::Fermenter);

        let Value::Object(mut values) =
            fermenter_keys_record("param", MAX_IMMEDIATE_DEVICE_PARAMETERS)
        else {
            panic!("fermenter_keys_record must build a JSON object");
        };
        values.insert("filterCutoff".to_string(), json!(0.5));
        assert_eq!(values.len(), MAX_IMMEDIATE_DEVICE_PARAMETERS + 1);

        let refusal = map_immediate(
            &set_device_parameters_batch("t1", "d-ferm", Value::Object(values)),
            &mut registry,
        )
        .expect_err("a record past the ceiling must be refused");

        assert!(
            refusal.contains(&format!(
                "record carries {} parameters, past the ceiling of \
                 {MAX_IMMEDIATE_DEVICE_PARAMETERS}",
                MAX_IMMEDIATE_DEVICE_PARAMETERS + 1
            )),
            "refusal must name the count and the ceiling, got: {refusal}"
        );
        assert!(
            !refusal.contains("filterCutoff")
                && !refusal.contains("is not an instrument parameter"),
            "the ceiling must be charged before any key is resolved, got: {refusal}"
        );
    }

    /// A per-record ceiling alone does not bound a batch of many records: a
    /// batch of `MAX_TRACK_DEVICES` records, each at the per-record ceiling,
    /// is the largest honest batch — one full patch write to every device
    /// slot of one strip in one animation frame — and must map to exactly
    /// `MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH` immediate writes rather
    /// than being refused early.
    #[test]
    fn set_device_parameters_records_at_the_batch_ceiling_are_accepted() {
        let mut registry =
            registry_with_builtin_device("t1", "d-ferm", BuiltinEffectType::Fermenter);

        let records: Vec<Value> = (0..MAX_TRACK_DEVICES)
            .map(|record_index| {
                fermenter_keys_record(&format!("r{record_index}"), MAX_IMMEDIATE_DEVICE_PARAMETERS)
            })
            .collect();

        let mapped = map_immediate(
            &set_device_parameters_records_batch("t1", "d-ferm", records),
            &mut registry,
        )
        .expect("a batch at the batch ceiling must be accepted");

        assert_eq!(
            immediate_writes(&mapped.ops).len(),
            MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH,
            "a batch at the batch ceiling must map to exactly that many immediate writes"
        );
    }

    /// One key past the batch ceiling refuses the whole batch before any of
    /// the offending record's keys are resolved. The extra record's one key
    /// is shaped unlike a fermenter parameter name, so if the batch charge
    /// ran after key resolution the refusal would instead name that key —
    /// proving the batch charge precedes parsing, the refusal here must be
    /// the batch ceiling's own message naming the running count and the
    /// batch ceiling, not the name refusal.
    #[test]
    fn set_device_parameters_records_past_the_batch_ceiling_are_refused_naming_count_and_ceiling() {
        let mut registry =
            registry_with_builtin_device("t1", "d-ferm", BuiltinEffectType::Fermenter);

        let mut records: Vec<Value> = (0..MAX_TRACK_DEVICES)
            .map(|record_index| {
                fermenter_keys_record(&format!("r{record_index}"), MAX_IMMEDIATE_DEVICE_PARAMETERS)
            })
            .collect();
        records.push(json!({ "filterCutoff": 0.5 }));

        let refusal = map_immediate(
            &set_device_parameters_records_batch("t1", "d-ferm", records),
            &mut registry,
        )
        .expect_err("a batch past the batch ceiling must be refused");

        assert!(
            refusal.contains(&format!(
                "batch carries {} immediate parameters, past the ceiling of \
                 {MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH}",
                MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH + 1
            )),
            "refusal must name the running count and the batch ceiling, got: {refusal}"
        );
        assert!(
            !refusal.contains("filterCutoff")
                && !refusal.contains("is not an instrument parameter"),
            "the batch charge must precede parsing, got: {refusal}"
        );
    }

    // ── Device bypass ──────────────────────────────────────────────────────

    /// One `set-device-bypass` batch, deserialized from the wire spelling.
    fn set_device_bypass_batch(
        track_id: &str,
        device_id: &str,
        bypassed: bool,
    ) -> GraphBatchPayload {
        batch(json!([
            { "kind": "set-device-bypass", "trackId": track_id, "deviceId": device_id,
              "bypassed": bypassed }
        ]))
    }

    /// Every bypass write a mapping emitted, in order.
    fn bypass_writes(ops: &[GraphCommand]) -> Vec<(usize, bool)> {
        ops.iter()
            .filter_map(|op| match op {
                GraphCommand::SetBypass(effect_id, bypassed) => Some((*effect_id, *bypassed)),
                _ => None,
            })
            .collect()
    }

    /// A mid-roll bypass crosses as one chain-level write at this device,
    /// applied on the next callback drain — the op the scheduler already
    /// answers, aimed at the chain slot the device is spliced into, in both
    /// directions.
    #[test]
    fn set_device_bypass_at_a_builtin_emits_one_set_bypass_for_the_device() {
        for (bypassed, direction) in [(true, "into bypass"), (false, "out of it")] {
            let mut registry =
                registry_with_builtin_device("t1", "d-knead", BuiltinEffectType::Knead);

            let mapped = map_immediate(
                &set_device_bypass_batch("t1", "d-knead", bypassed),
                &mut registry,
            )
            .expect("a built-in the registry holds takes a bypass write");

            assert_eq!(
                bypass_writes(&mapped.ops),
                vec![(IMMEDIATE_PARAM_EFFECT_ID, bypassed)],
                "the toggle must reach the engine as one chain-level write {direction}"
            );
            assert_eq!(
                mapped.ops.len(),
                1,
                "a bypass is one op: no parameter write travels with it"
            );
        }
    }

    /// A hosted plugin's own bypass state is written by the plugin host's
    /// ordered control path; a second live writer on the graph ring would race
    /// that order, so the command is refused by device.
    #[test]
    fn set_device_bypass_at_a_hosted_plugin_is_refused() {
        let mut registry = registry_with_hosted_device("t1", "d-plugin");

        let refusal = map_immediate(
            &set_device_bypass_batch("t1", "d-plugin", true),
            &mut registry,
        )
        .expect_err("a hosted plugin takes its bypass on the plugin host's path");

        assert!(
            refusal.contains("d-plugin") && refusal.contains("plugin host"),
            "the refusal must name the device and the path its bypass takes, got: {refusal}"
        );
    }

    /// The same two address refusals every device-addressed command makes: a
    /// device the registry does not hold, and one held on a different strip
    /// than the batch claims.
    #[test]
    fn set_device_bypass_at_a_device_on_another_strip_is_refused() {
        let mut registry = registry_with_builtin_device("t1", "d-knead", BuiltinEffectType::Knead);

        let unknown = map_immediate(
            &set_device_bypass_batch("t1", "d-missing", true),
            &mut registry.clone(),
        )
        .expect_err("a device the registry does not hold must refuse the batch");
        assert!(
            unknown.contains("unknown device 'd-missing'"),
            "the refusal must name the device it could not resolve, got: {unknown}"
        );

        let wrong_strip = map_immediate(
            &set_device_bypass_batch("t2", "d-knead", true),
            &mut registry,
        )
        .expect_err("a device held on another strip must refuse the batch");
        assert!(
            wrong_strip.contains("is not on strip 't2'"),
            "the refusal must name the strip the batch claimed, got: {wrong_strip}"
        );
    }

    // ── Scheduled MIDI ─────────────────────────────────────────────────────

    /// The engine plugin id the hosted device below is registered under.
    const MIDI_DEVICE_EFFECT_ID: usize = 42;

    /// A registry holding one track strip carrying one hosted device.
    fn registry_with_hosted_device(track_id: &str, device_id: &str) -> GraphRegistry {
        let mut registry = GraphRegistry::default();
        registry.strips.insert(
            track_id.to_string(),
            StripEntry {
                native_id: 1,
                kind: StripKind::Track,
                vca_multiplier: 1.0,
                contributes_audio: true,
                device_ids: vec![device_id.to_string()],
                clips: Arc::new(Vec::new()),
                send_bus_ids: Vec::new(),
                output: StripOutput::Master,
            },
        );
        registry.devices.insert(
            device_id.to_string(),
            DeviceEntry {
                native_effect_id: MIDI_DEVICE_EFFECT_ID,
                strip_id: track_id.to_string(),
                origin: DeviceOrigin::Hosted,
                scoring_telemetry: None,
            },
        );
        registry
    }

    fn midi_batch(commands: Value) -> GraphBatchPayload {
        serde_json::from_value(json!({ "schemaVersion": 1, "commands": commands }))
            .expect("the MIDI batch should deserialize")
    }

    /// The project seed the fixtures below schedule with. It is the seed of
    /// the `0xdecafbad` rows in the cross-runtime corpus
    /// ([`a_scheduled_chance_note_is_decided_as_the_web_carrier_decides_it`]),
    /// so a fixture note and a pinned decision speak of the same project.
    const MIDI_PROBABILITY_SEED: u32 = 0xdeca_fbad;

    fn schedule_midi_batch(track_id: &str, device_id: &str, notes: Value) -> GraphBatchPayload {
        midi_batch(json!([{
            "kind": "schedule-midi",
            "trackId": track_id,
            "deviceId": device_id,
            "probabilitySeed": MIDI_PROBABILITY_SEED,
            "notes": notes,
        }]))
    }

    /// One note, spelled the way a producer spells the mandatory half of one.
    fn note_at(time: f64, note: u8, channel: u8) -> Value {
        json!({
            "time": time,
            "note": note,
            "velocity": 100,
            "channel": channel,
            "isNoteOn": true,
        })
    }

    #[test]
    fn schedule_midi_maps_seconds_to_frames_on_the_devices_engine_plugin() {
        let mut registry = registry_with_hosted_device("t1", "d1");
        let samples = TimelineSamplePool::default();
        // Written out of frame order: the producer's order is not the store's,
        // and the store refuses a batch that arrives unordered.
        let batch = schedule_midi_batch(
            "t1",
            "d1",
            json!([
                { "time": 0.5, "note": 64, "velocity": 100, "channel": 3, "isNoteOn": false },
                note_at(0.25, 60, 1),
            ]),
        );

        let mapped = map_unbound_batch(&batch, &mut registry, &samples, 48_000.0)
            .expect("a schedule-midi on a registered hosted device maps");

        assert_eq!(mapped.ops.len(), 1);
        let GraphCommand::ScheduleMidiNotes { plugin_id, notes } = &mapped.ops[0] else {
            panic!("schedule-midi must map onto ScheduleMidiNotes");
        };
        assert_eq!(*plugin_id, MIDI_DEVICE_EFFECT_ID);
        let frames: Vec<u64> = notes.iter().map(|note| note.at_frame).collect();
        assert_eq!(frames, vec![12_000, 24_000]);

        assert_eq!(notes[0].event.note, 60);
        assert_eq!(notes[0].event.channel, 1);
        assert!(notes[0].event.is_note_on);
        assert_eq!(notes[1].event.note, 64);
        assert_eq!(notes[1].event.channel, 3);
        assert!(!notes[1].event.is_note_on);

        for note in notes.iter() {
            assert_eq!(
                note.event.frame_offset, 0,
                "delivery stamps the offset; the store carries zero"
            );
            assert_eq!(
                note.event.probability_cutoff, PROBABILITY_CUTOFF_RANGE,
                "an unstated probability always plays"
            );
            assert_eq!(
                note.event.project_probability_seed, MIDI_PROBABILITY_SEED,
                "the command's project seed is stamped on every note it maps"
            );
        }
    }

    /// A stated articulation reaches the note the store holds, and a note that
    /// states none carries none.
    ///
    /// Both halves are claims. A mapper that dropped the field would leave
    /// every articulated clip note sounding on whatever articulation its
    /// instrument happened to stand on; one that filled an absence with a
    /// default would pin every other note to articulation 0, which is a sound
    /// of its own rather than the absence the wire means.
    #[test]
    fn schedule_midi_carries_a_stated_articulation_and_nothing_for_an_unstated_one() {
        /// `pizzicato` in the project's own articulation table.
        const ARTICULATION: u16 = 10;

        let mut registry = registry_with_hosted_device("t1", "d1");
        let samples = TimelineSamplePool::default();
        let batch = schedule_midi_batch(
            "t1",
            "d1",
            json!([
                {
                    "time": 0.0, "note": 60, "velocity": 100, "channel": 0, "isNoteOn": true,
                    "articulationId": ARTICULATION,
                },
                note_at(0.25, 62, 0),
            ]),
        );

        let mapped = map_unbound_batch(&batch, &mut registry, &samples, 48_000.0)
            .expect("a schedule-midi on a registered hosted device maps");
        let GraphCommand::ScheduleMidiNotes { notes, .. } = &mapped.ops[0] else {
            panic!("schedule-midi must map onto ScheduleMidiNotes");
        };

        assert_eq!(
            notes[0].event.articulation_id,
            Some(ARTICULATION),
            "the stated articulation must reach the stored note"
        );
        assert_eq!(
            notes[1].event.articulation_id, None,
            "a note stating no articulation must carry none, not a default"
        );
    }

    /// The web carrier's twin is `matches the fixed cross-runtime tuple corpus`
    /// in `src/modules/MIDI/useCases/__tests__/shouldPlayMidiEvent.spec.ts`, and
    /// `daw_engine::midi_fx`'s `matches_the_cross_runtime_tuple_corpus` holds
    /// the same rows as bare rolls. The pair below is that corpus's
    /// `0xdecafbad` pair, which differs in the event identity alone.
    ///
    /// Here the tuple travels the wire instead of being called directly: the
    /// seed, the two hashes and the occurrence reach the store through
    /// `schedule-midi`, and the stated chance becomes the cutoff — so a note
    /// this command schedules sounds exactly when `shouldPlayMidiEvent` says
    /// the same note sounds in the browser.
    #[test]
    fn a_scheduled_chance_note_is_decided_as_the_web_carrier_decides_it() {
        use daw_engine::midi_fx::{deterministic_probability_roll, hash_probability_id};

        let samples = TimelineSamplePool::default();

        for (event_id, corpus_roll, web_carrier_plays_it) in [
            ("event-alpha", 283_418_835_u32, true),
            ("event-beta", 3_377_534_636_u32, false),
        ] {
            let mut registry = registry_with_hosted_device("t1", "d1");
            let batch = schedule_midi_batch(
                "t1",
                "d1",
                json!([{
                    "time": 0.0,
                    "note": 60,
                    "velocity": 100,
                    "channel": 0,
                    "isNoteOn": true,
                    "probability": 0.5,
                    "clipIdHash": hash_probability_id("clip-1"),
                    "eventIdHash": hash_probability_id(event_id),
                    "absoluteOccurrenceIndex": 0,
                }]),
            );

            let mapped = map_unbound_batch(&batch, &mut registry, &samples, 48_000.0)
                .expect("a chance note on a registered hosted device maps");
            let GraphCommand::ScheduleMidiNotes { notes, .. } = &mapped.ops[0] else {
                panic!("schedule-midi must map onto ScheduleMidiNotes");
            };
            let event = &notes[0].event;

            let roll = deterministic_probability_roll(
                event.project_probability_seed,
                event.clip_id_hash,
                event.event_id_hash,
                event.absolute_occurrence_index,
            );
            assert_eq!(
                roll, corpus_roll,
                "the mapped note must roll the corpus stream for {event_id}"
            );
            assert_eq!(
                u64::from(roll) < event.probability_cutoff,
                web_carrier_plays_it,
                "the wire must decide {event_id} as the web carrier decides it"
            );
        }
    }

    /// A stated chance is a `0..=1` fraction on the wire and a percentage to
    /// the shared converter, which is the only spelling a MIDI FX chain knows.
    #[test]
    fn schedule_midi_maps_a_stated_probability_onto_the_shared_cutoff() {
        let samples = TimelineSamplePool::default();
        let chance_note = |probability: Value| -> Value {
            json!([{
                "time": 0.0, "note": 60, "velocity": 100, "channel": 0,
                "isNoteOn": true, "probability": probability,
            }])
        };

        let mut registry = registry_with_hosted_device("t1", "d1");
        let batch = schedule_midi_batch("t1", "d1", chance_note(json!(0.5)));
        let mapped = map_unbound_batch(&batch, &mut registry, &samples, 48_000.0)
            .expect("a stated chance maps");
        let GraphCommand::ScheduleMidiNotes { notes, .. } = &mapped.ops[0] else {
            panic!("schedule-midi must map onto ScheduleMidiNotes");
        };
        assert_eq!(
            notes[0].event.probability_cutoff,
            probability_percent_to_cutoff(50.0),
            "half a chance is fifty percent to the shared converter"
        );

        for outside in [1.5_f64, -0.1_f64] {
            let mut registry = registry_with_hosted_device("t1", "d1");
            let batch = schedule_midi_batch("t1", "d1", chance_note(json!(outside)));

            let refusal = map_unbound_batch(&batch, &mut registry, &samples, 48_000.0)
                .expect_err("a chance outside the fraction is refused");

            assert!(
                refusal.contains(&format!(
                    "schedule-midi: probability {outside} is outside 0..=1"
                )),
                "refusal must name the chance it read: {refusal}"
            );
        }
    }

    /// A built-in device is registered the way the topology fixtures register a
    /// Knead — through the `create-track-strip` that carries it — which is what
    /// puts it in the registry as a device the engine does not own, and so
    /// holding no note store.
    #[test]
    fn schedule_midi_refuses_a_device_holding_no_note_store() {
        let samples = sample_pool();
        let mut registry = GraphRegistry::default();
        map_unbound_batch(
            &batch(json!([{
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Lead",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-knead", "type": "knead", "bypassed": false,
                               "parameterValues": {} } ],
                "honorMuted": true,
                "contributesAudio": true
            }])),
            &mut registry,
            &samples,
            48_000.0,
        )
        .expect("a strip carrying a built-in maps");

        // Both commands refuse whole, which is this module's law: an `Err` is
        // the absence of a `MappedBatch`, so no op reached the engine and the
        // working registry clone the mapper was handed is discarded with it.
        let mut working = registry.clone();
        let refusal = map_unbound_batch(
            &schedule_midi_batch("t1", "d-knead", json!([note_at(0.0, 60, 0)])),
            &mut working,
            &samples,
            48_000.0,
        )
        .expect_err("a built-in has no note store to schedule into");
        assert!(
            refusal.contains("schedule-midi: device 'd-knead' holds no note store"),
            "refusal must name the device holding no note store: {refusal}"
        );

        let mut working = registry.clone();
        let refusal = map_unbound_batch(
            &midi_batch(json!([{
                "kind": "clear-midi",
                "trackId": "t1",
                "deviceId": "d-knead",
                "fromTime": 0.0,
                "toTime": Value::Null,
            }])),
            &mut working,
            &samples,
            48_000.0,
        )
        .expect_err("a built-in has no note store to clear");
        assert!(
            refusal.contains("clear-midi: device 'd-knead' holds no note store"),
            "refusal must name the device holding no note store: {refusal}"
        );
    }

    #[test]
    fn schedule_midi_refuses_a_note_the_store_cannot_address() {
        let samples = TimelineSamplePool::default();

        for (notes, expected) in [
            (
                json!([note_at(0.0, 60, 16)]),
                "channel 16 has no address in the note store",
            ),
            (
                json!([note_at(0.0, 128, 0)]),
                "note 128 has no address in the note store",
            ),
        ] {
            let mut registry = registry_with_hosted_device("t1", "d1");
            let batch = schedule_midi_batch("t1", "d1", notes);

            let refusal = map_unbound_batch(&batch, &mut registry, &samples, 48_000.0)
                .expect_err("a note the store cannot address is refused");

            assert!(
                refusal.contains(expected),
                "refusal must name the address: {refusal}"
            );
        }
    }

    #[test]
    fn schedule_midi_refuses_more_notes_than_the_store_holds() {
        let samples = TimelineSamplePool::default();
        let notes = |count: usize| -> Value {
            Value::Array(
                (0..count)
                    .map(|index| note_at(index as f64 / 48_000.0, 60, 0))
                    .collect(),
            )
        };

        let mut registry = registry_with_hosted_device("t1", "d1");
        let full = schedule_midi_batch("t1", "d1", notes(MIDI_NOTE_STORE_CAPACITY));
        let mapped = map_unbound_batch(&full, &mut registry, &samples, 48_000.0)
            .expect("a batch of exactly the store's capacity fits");
        assert_eq!(mapped.ops.len(), 1);

        let mut registry = registry_with_hosted_device("t1", "d1");
        let over = schedule_midi_batch("t1", "d1", notes(MIDI_NOTE_STORE_CAPACITY + 1));
        let refusal = map_unbound_batch(&over, &mut registry, &samples, 48_000.0)
            .expect_err("one note past the store's capacity is refused");
        assert!(
            refusal.contains(&format!(
                "past the store's ceiling of {MIDI_NOTE_STORE_CAPACITY}"
            )),
            "refusal must name the ceiling: {refusal}"
        );
    }

    #[test]
    fn schedule_midi_refuses_a_device_on_another_strip() {
        let mut registry = registry_with_hosted_device("t1", "d1");
        registry.strips.insert(
            "t2".to_string(),
            StripEntry {
                native_id: 2,
                kind: StripKind::Track,
                vca_multiplier: 1.0,
                contributes_audio: true,
                device_ids: Vec::new(),
                clips: Arc::new(Vec::new()),
                send_bus_ids: Vec::new(),
                output: StripOutput::Master,
            },
        );
        let samples = TimelineSamplePool::default();
        let batch = schedule_midi_batch("t2", "d1", json!([note_at(0.0, 60, 0)]));

        let refusal = map_unbound_batch(&batch, &mut registry, &samples, 48_000.0)
            .expect_err("a device held on another strip is refused");

        assert!(
            refusal.contains("schedule-midi: device 'd1' is not on strip 't2'"),
            "refusal must name the strip the device is not on: {refusal}"
        );
    }

    // ── Live MIDI ──────────────────────────────────────────────────────────

    /// One `send-midi-note` batch, spelled the way a producer spells one.
    fn send_midi_note_batch(
        track_id: &str,
        device_id: &str,
        note: u8,
        velocity: u8,
        channel: i16,
        is_note_on: bool,
    ) -> GraphBatchPayload {
        midi_batch(json!([{
            "kind": "send-midi-note",
            "trackId": track_id,
            "deviceId": device_id,
            "note": note,
            "velocity": velocity,
            "channel": channel,
            "isNoteOn": is_note_on,
        }]))
    }

    /// The one op a `send-midi-note` batch maps to, or a panic naming what it
    /// mapped to instead.
    fn only_note_op(ops: &[GraphCommand]) -> (usize, MidiNoteEvent) {
        assert_eq!(ops.len(), 1, "a live note is one op and nothing else");
        match &ops[0] {
            GraphCommand::SendMidiNote(plugin_id, event) => (*plugin_id, *event),
            _ => panic!("a live note must map onto SendMidiNote"),
        }
    }

    /// A live note reaches the engine as an immediate note op at the device's
    /// own plugin id, carrying the values the live path has always written:
    /// the always-plays cutoff, no arrangement identity, and no frame offset,
    /// because a key struck on a keyboard names no timeline position.
    #[test]
    fn send_midi_note_at_a_hosted_instrument_emits_one_immediate_note_op() {
        let mut registry = registry_with_hosted_device("t1", "d1");
        let batch = send_midi_note_batch("t1", "d1", 60, 100, 5, true);

        let mapped = map_unbound_batch(
            &batch,
            &mut registry,
            &TimelineSamplePool::default(),
            48_000.0,
        )
        .expect("a live note at a registered hosted device maps");

        let (plugin_id, event) = only_note_op(&mapped.ops);
        assert_eq!(plugin_id, MIDI_DEVICE_EFFECT_ID);
        assert_eq!(event.note, 60);
        assert_eq!(event.velocity, 100);
        assert_eq!(event.channel, 5);
        assert!(event.is_note_on);
        assert_eq!(event.frame_offset, 0);
        assert_eq!(event.probability_cutoff, PROBABILITY_CUTOFF_RANGE);
        assert_eq!(event.project_probability_seed, 0);
        assert_eq!(event.clip_id_hash, 0);
        assert_eq!(event.event_id_hash, 0);
        assert_eq!(event.absolute_occurrence_index, 0);
    }

    /// A built-in that sounds notes takes a live note on the same terms: the
    /// fermenter is registered holding a note store, which is what the mapping
    /// reads, and it is the one built-in a musician can play from a keyboard.
    #[test]
    fn send_midi_note_at_a_fermenter_emits_one_immediate_note_op() {
        let mut registry =
            registry_with_builtin_device("t1", "d-ferm", BuiltinEffectType::Fermenter);
        let batch = send_midi_note_batch("t1", "d-ferm", 48, 0, 0, false);

        let mapped = map_unbound_batch(
            &batch,
            &mut registry,
            &TimelineSamplePool::default(),
            48_000.0,
        )
        .expect("a live note at a built-in instrument maps");

        let (plugin_id, event) = only_note_op(&mapped.ops);
        assert_eq!(plugin_id, IMMEDIATE_PARAM_EFFECT_ID);
        assert_eq!(event.note, 48);
        assert_eq!(event.velocity, 0);
        assert_eq!(event.channel, 0);
        assert!(!event.is_note_on, "the release travels as itself");
        assert_eq!(event.frame_offset, 0);
        assert_eq!(event.probability_cutoff, PROBABILITY_CUTOFF_RANGE);
    }

    /// A built-in effect sounds no notes and is registered with no store, so a
    /// live note aimed at one names a device that could never voice it.
    #[test]
    fn send_midi_note_at_a_knead_is_refused_holding_no_note_store() {
        let mut registry = registry_with_builtin_device("t1", "d-knead", BuiltinEffectType::Knead);
        let batch = send_midi_note_batch("t1", "d-knead", 60, 100, 0, true);

        let refusal = map_unbound_batch(
            &batch,
            &mut registry,
            &TimelineSamplePool::default(),
            48_000.0,
        )
        .expect_err("a built-in effect has no note store to sound a note through");

        assert!(
            refusal.contains("send-midi-note: device 'd-knead' holds no note store"),
            "refusal must name the device holding no note store: {refusal}"
        );
    }

    /// A live note names the strip its device is on, and a producer that lost
    /// track of which strip that is is told rather than played on the wrong one.
    #[test]
    fn send_midi_note_at_a_device_on_another_strip_is_refused() {
        let mut registry = registry_with_hosted_device("t1", "d1");
        registry.strips.insert(
            "t2".to_string(),
            StripEntry {
                native_id: 2,
                kind: StripKind::Track,
                vca_multiplier: 1.0,
                contributes_audio: true,
                device_ids: Vec::new(),
                clips: Arc::new(Vec::new()),
                send_bus_ids: Vec::new(),
                output: StripOutput::Master,
            },
        );
        let batch = send_midi_note_batch("t2", "d1", 60, 100, 0, true);

        let refusal = map_unbound_batch(
            &batch,
            &mut registry,
            &TimelineSamplePool::default(),
            48_000.0,
        )
        .expect_err("a device held on another strip is refused");

        assert!(
            refusal.contains("send-midi-note: device 'd1' is not on strip 't2'"),
            "refusal must name the strip the device is not on: {refusal}"
        );
    }

    /// A live note past MIDI's own range is refused control-side, naming the
    /// field and the value. The engine could only answer such a note as a count
    /// on the audio thread, and an unaddressable one is never tracked as
    /// sounding — so nothing would ever release the key it pressed.
    ///
    /// The top of every range maps first, because it is what tells a bound from
    /// an off-by-one: a check that refused `>=` its own maximum would refuse
    /// the loudest note on the highest key of the last channel, and no refusal
    /// drawn from past that range would ever say so.
    #[test]
    fn send_midi_note_past_the_midi_range_is_refused_naming_field_and_value() {
        let mut registry = registry_with_hosted_device("t1", "d1");
        let mapped = map_unbound_batch(
            &send_midi_note_batch("t1", "d1", 127, 127, 15, true),
            &mut registry,
            &TimelineSamplePool::default(),
            48_000.0,
        )
        .expect("the top of MIDI's own range is inside it");

        let (_, event) = only_note_op(&mapped.ops);
        assert_eq!(event.note, 127, "note 127 is a key, not an overflow");
        assert_eq!(
            event.velocity, 127,
            "velocity 127 is full scale, not past it"
        );
        assert_eq!(
            event.channel, 15,
            "channel 15 is the sixteenth, not past it"
        );

        for (note, velocity, expected) in [
            (
                128,
                100,
                "send-midi-note: note 128 has no address in the note store",
            ),
            (60, 128, "send-midi-note: velocity 128 is outside 0..=127"),
        ] {
            let mut registry = registry_with_hosted_device("t1", "d1");
            let batch = send_midi_note_batch("t1", "d1", note, velocity, 0, true);

            let refusal = map_unbound_batch(
                &batch,
                &mut registry,
                &TimelineSamplePool::default(),
                48_000.0,
            )
            .expect_err("a note past MIDI's range is refused");

            assert!(
                refusal.contains(expected),
                "refusal must name the field and the value: {refusal}"
            );
        }
    }

    /// One `send-midi-control` batch, spelled the way a producer spells one.
    fn send_midi_control_batch(
        track_id: &str,
        device_id: &str,
        controller: u8,
        value: u8,
        channel: i16,
    ) -> GraphBatchPayload {
        midi_batch(json!([{
            "kind": "send-midi-control",
            "trackId": track_id,
            "deviceId": device_id,
            "controller": controller,
            "value": value,
            "channel": channel,
        }]))
    }

    /// The one op a `send-midi-control` batch maps to, or a panic naming what
    /// it mapped to instead.
    fn only_control_op(ops: &[GraphCommand]) -> (usize, MidiControlEvent) {
        assert_eq!(ops.len(), 1, "a live controller is one op and nothing else");
        match &ops[0] {
            GraphCommand::SendMidiControl(plugin_id, event) => (*plugin_id, *event),
            _ => panic!("a live controller must map onto SendMidiControl"),
        }
    }

    /// A pedal reaches the engine as an immediate controller op at the device's
    /// own plugin id, carrying the raw 7-bit value the wire wrote: the
    /// instrument's own body divides a damper position by full scale, so a
    /// mapping that normalized here would arrive at a fraction of a fraction.
    #[test]
    fn send_midi_control_at_a_hosted_instrument_emits_one_immediate_control_op() {
        let mut registry = registry_with_hosted_device("t1", "d1");
        let batch = send_midi_control_batch("t1", "d1", 64, 96, 5);

        let mapped = map_unbound_batch(
            &batch,
            &mut registry,
            &TimelineSamplePool::default(),
            48_000.0,
        )
        .expect("a live controller at a registered hosted device maps");

        let (plugin_id, event) = only_control_op(&mapped.ops);
        assert_eq!(plugin_id, MIDI_DEVICE_EFFECT_ID);
        assert_eq!(event.controller, 64);
        assert_eq!(event.value, 96);
        assert_eq!(event.channel, 5);
    }

    /// A controller past MIDI's own range is refused control-side, naming the
    /// command, the field and the value.
    ///
    /// The top of every range maps first, for the reason
    /// [`send_midi_note_past_the_midi_range_is_refused_naming_field_and_value`]
    /// states: a check written `>=` its own maximum would refuse a damper
    /// pressed to the floor on the last channel, and no refusal taken from past
    /// the range could tell that apart from a correct bound.
    #[test]
    fn send_midi_control_past_the_midi_range_is_refused_naming_field_and_value() {
        let mut registry = registry_with_hosted_device("t1", "d1");
        let mapped = map_unbound_batch(
            &send_midi_control_batch("t1", "d1", 127, 127, 15),
            &mut registry,
            &TimelineSamplePool::default(),
            48_000.0,
        )
        .expect("the top of MIDI's own range is inside it");

        let (_, event) = only_control_op(&mapped.ops);
        assert_eq!(
            event.controller, 127,
            "controller 127 is a controller, not an overflow"
        );
        assert_eq!(event.value, 127, "value 127 is full scale, not past it");
        assert_eq!(
            event.channel, 15,
            "channel 15 is the sixteenth, not past it"
        );

        for (controller, value, channel, expected) in [
            (
                128,
                100,
                0,
                "send-midi-control: controller 128 is outside 0..=127",
            ),
            (
                64,
                128,
                0,
                "send-midi-control: value 128 is outside 0..=127",
            ),
            (
                64,
                100,
                16,
                "send-midi-control: channel 16 has no address in the note store",
            ),
            (
                64,
                100,
                -1,
                "send-midi-control: channel -1 has no address in the note store",
            ),
        ] {
            let mut registry = registry_with_hosted_device("t1", "d1");
            let batch = send_midi_control_batch("t1", "d1", controller, value, channel);

            let refusal = map_unbound_batch(
                &batch,
                &mut registry,
                &TimelineSamplePool::default(),
                48_000.0,
            )
            .expect_err("a controller past MIDI's range is refused");

            assert!(
                refusal.contains(expected),
                "refusal must name the command, the field and the value: {refusal}"
            );
        }
    }

    /// A controller aimed at a device the registry cannot voice notes through
    /// is refused exactly where a live note aimed at one is: both resolve their
    /// device through `midi_device_plugin_id`, so a controller must never reach
    /// an instrument a note could not.
    ///
    /// Both refusals it can draw, because they sit on different lines of that
    /// resolution: a device the registry has never heard of, and one it holds
    /// with no note store.
    #[test]
    fn send_midi_control_at_an_unknown_device_is_refused() {
        for (device_id, expected) in [
            ("d-nobody", "send-midi-control: unknown device 'd-nobody'"),
            (
                "d-knead",
                "send-midi-control: device 'd-knead' holds no note store",
            ),
        ] {
            let mut registry =
                registry_with_builtin_device("t1", "d-knead", BuiltinEffectType::Knead);
            let batch = send_midi_control_batch("t1", device_id, 64, 127, 0);

            let refusal = map_unbound_batch(
                &batch,
                &mut registry,
                &TimelineSamplePool::default(),
                48_000.0,
            )
            .expect_err("a controller at a device that voices no notes is refused");

            assert!(
                refusal.contains(expected),
                "refusal must name the command and the device: {refusal}"
            );
        }
    }

    #[test]
    fn clear_midi_maps_a_half_open_window_and_an_open_end() {
        let samples = TimelineSamplePool::default();
        let clear = |from: Value, to: Value| -> GraphBatchPayload {
            midi_batch(json!([{
                "kind": "clear-midi",
                "trackId": "t1",
                "deviceId": "d1",
                "fromTime": from,
                "toTime": to,
            }]))
        };

        let mut registry = registry_with_hosted_device("t1", "d1");
        let mapped = map_unbound_batch(
            &clear(json!(1.0), json!(2.0)),
            &mut registry,
            &samples,
            48_000.0,
        )
        .expect("a bounded window maps");
        let GraphCommand::ClearMidiNotes {
            plugin_id,
            from_frame,
            to_frame,
        } = &mapped.ops[0]
        else {
            panic!("clear-midi must map onto ClearMidiNotes");
        };
        assert_eq!(*plugin_id, MIDI_DEVICE_EFFECT_ID);
        assert_eq!((*from_frame, *to_frame), (48_000, 96_000));

        let mut registry = registry_with_hosted_device("t1", "d1");
        let mapped = map_unbound_batch(
            &clear(json!(1.0), Value::Null),
            &mut registry,
            &samples,
            48_000.0,
        )
        .expect("an absent end maps");
        let GraphCommand::ClearMidiNotes { to_frame, .. } = &mapped.ops[0] else {
            panic!("clear-midi must map onto ClearMidiNotes");
        };
        assert_eq!(*to_frame, u64::MAX, "an absent end is the end of the store");

        // A stated `null` and an omitted key are one meaning: serde reads a
        // missing `Option` field as `None` on its own, so both spellings reach
        // the same arm. What this case pins is the wire's acceptance of the
        // shorter one — a producer that never writes the field at all is the
        // ordinary way to say "to the end of the store", and a later
        // tightening that made the field required would break it here rather
        // than against a producer.
        let mut registry = registry_with_hosted_device("t1", "d1");
        let mapped = map_unbound_batch(
            &midi_batch(json!([{
                "kind": "clear-midi",
                "trackId": "t1",
                "deviceId": "d1",
                "fromTime": 1.0,
            }])),
            &mut registry,
            &samples,
            48_000.0,
        )
        .expect("a command that omits the end maps");
        let GraphCommand::ClearMidiNotes { to_frame, .. } = &mapped.ops[0] else {
            panic!("clear-midi must map onto ClearMidiNotes");
        };
        assert_eq!(
            *to_frame,
            u64::MAX,
            "an omitted end is the end of the store, exactly as a null one is"
        );

        let mut registry = registry_with_hosted_device("t1", "d1");
        let refusal = map_unbound_batch(
            &clear(json!(2.0), json!(1.0)),
            &mut registry,
            &samples,
            48_000.0,
        )
        .expect_err("a window that ends before it starts is refused");
        assert!(
            refusal.contains("clear-midi: window 96000..48000 ends before it starts"),
            "refusal must name the window: {refusal}"
        );
    }

    // ── The live producer's batch, against the real mapper ─────────────────

    fn replacing_batch(commands: Value) -> GraphBatchPayload {
        serde_json::from_value(
            json!({ "schemaVersion": 1, "replaceTopology": true, "commands": commands }),
        )
        .expect("the test batch should deserialize")
    }

    /// What `projectLiveGraphTopology` builds for a session holding one soloed
    /// track — carrying a hosted plugin and a built-in — one send bus, and one
    /// track the solo is gating.
    ///
    /// The routes are the ones a default session really produces, not the
    /// simplest ones that map: every added track's stored output is the master
    /// track, so an ordinary track — and a bus — routes at that *track* strip
    /// and runs through its device chain.
    fn live_topology_commands() -> Value {
        json!([
            {
                "kind": "create-track-strip",
                "trackId": "master",
                "name": "Master",
                "state": { "gain": 0.8, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": false
            },
            {
                "kind": "create-track-strip",
                "trackId": "lead",
                "name": "Lead",
                "state": { "gain": 0.8, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 },
                "devices": [
                    { "id": "d-plugin", "name": "Pro-Q", "type": "plugin", "bypassed": false,
                      "parameterValues": {},
                      "externalPluginId": "com.fabfilter.proq", "externalInstanceId": "inst-1" },
                    { "id": "d-knead", "name": "Knead", "type": "knead", "bypassed": false,
                      "parameterValues": {} }
                ],
                "honorMuted": true,
                "contributesAudio": false
            },
            {
                "kind": "create-track-strip",
                "trackId": "gated",
                "name": "Pads",
                "state": { "gain": 0.7, "pan": 10, "muted": false, "soloGated": true, "vcaMultiplier": 1 },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": false
            },
            {
                "kind": "create-bus-strip",
                "busId": "verb",
                "name": "Reverb",
                "state": { "gain": 0.9, "pan": -10, "muted": false, "soloGated": true, "vcaMultiplier": 1 },
                "devices": [
                    { "id": "d-bus-plugin", "name": "Valhalla", "type": "plugin", "bypassed": false,
                      "parameterValues": {},
                      "externalPluginId": "com.valhalla.room", "externalInstanceId": "inst-2" },
                    { "id": "d-bus-knead", "name": "Knead", "type": "knead", "bypassed": false,
                      "parameterValues": {} }
                ],
                "honorMuted": true,
                "contributesAudio": false
            },
            { "kind": "set-track-output", "trackId": "master", "target": { "kind": "master" } },
            { "kind": "set-track-output", "trackId": "lead", "target": { "kind": "track", "trackId": "master" } },
            { "kind": "set-track-output", "trackId": "gated", "target": { "kind": "track", "trackId": "master" } },
            { "kind": "set-track-output", "trackId": "verb", "target": { "kind": "track", "trackId": "master" } },
            { "kind": "add-send", "trackId": "lead", "busId": "verb", "tap": "post-fader", "level": 0.4 },
            { "kind": "set-transport", "playing": true, "positionSeconds": 0 }
        ])
    }

    /// The acceptance the live producer needs and could not get from its own
    /// output shape: the batch a play gesture sends must map, and the batch the
    /// *next* play sends must map against the registry the first one left.
    ///
    /// Two shapes are guarded structurally here, and each was reachable from an
    /// ordinary session: a hosted plugin anywhere in a chain, and simply
    /// pressing play twice. A bus that is itself solo-gated is ordinary too —
    /// the producer now sends that gate, and the mapper must take it. The
    /// fixture below reflects what the producer emits.
    #[test]
    fn a_live_topology_batch_maps_and_maps_again_over_itself() {
        let samples = sample_pool();
        let mut registry = GraphRegistry::default();

        let first = map_unbound_batch(
            &replacing_batch(live_topology_commands()),
            &mut registry,
            &samples,
            48_000.0,
        )
        .expect("the first play's topology should map");
        assert_eq!(
            first
                .reports
                .iter()
                .map(|report| report.id.as_str())
                .collect::<Vec<_>>(),
            vec!["master", "lead", "gated", "verb"],
            "every strip the batch created owes a report"
        );
        // The hosted plugins degraded; the built-ins are the realized devices.
        assert_eq!(first.reports[1].device_ids, vec!["d-knead".to_string()]);
        assert_eq!(first.reports[3].device_ids, vec!["d-bus-knead".to_string()]);

        let second = map_unbound_batch(
            &replacing_batch(live_topology_commands()),
            &mut registry,
            &samples,
            48_000.0,
        )
        .expect("a second play must not collide with the first play's strips");
        assert!(
            second
                .ops
                .iter()
                .any(|op| matches!(op, GraphCommand::RemoveTrack(_))),
            "a replacing batch tears the previous topology down"
        );
        assert_eq!(registry.track_count, 3);
        assert_eq!(registry.bus_count, 1);
    }

    /// The same producer batch once the engine holds both plugins: it must map,
    /// map again over itself, and this time realise the plugins in their chains
    /// beside the built-ins — on a track and on a bus, because the two splice
    /// through different engine commands.
    #[test]
    fn a_live_topology_batch_with_attached_plugins_binds_them_and_maps_again_over_itself() {
        let samples = sample_pool();
        let lookup = HashMap::from([
            (
                "inst-1".to_string(),
                EngineOwnedDevice {
                    engine_plugin_id: 1_007,
                    chain_kind: DeviceKind::Effect,
                },
            ),
            (
                "inst-2".to_string(),
                EngineOwnedDevice {
                    engine_plugin_id: 1_008,
                    chain_kind: DeviceKind::Effect,
                },
            ),
        ]);
        let mut registry = GraphRegistry::default();

        let first = map_bound_batch(
            &replacing_batch(live_topology_commands()),
            &mut registry,
            &samples,
            48_000.0,
            &lookup,
        )
        .expect("the first play's topology should map");
        assert_eq!(
            first.reports[1].device_ids,
            vec!["d-plugin".to_string(), "d-knead".to_string()]
        );
        assert_eq!(
            first.reports[3].device_ids,
            vec!["d-bus-plugin".to_string(), "d-bus-knead".to_string()]
        );
        assert!(first.ops.iter().any(
            |op| matches!(op, GraphCommand::InsertTrackDevice { entry, .. }
                if entry.effect_id == 1_007)
        ));
        assert!(first.ops.iter().any(
            |op| matches!(op, GraphCommand::InsertBusDevice { entry, .. }
                if entry.effect_id == 1_008)
        ));

        let second = map_bound_batch(
            &replacing_batch(live_topology_commands()),
            &mut registry,
            &samples,
            48_000.0,
            &lookup,
        )
        .expect("a second play must not collide with the first play's strips");
        // The teardown released both instances rather than retiring them, so
        // the second play binds the very same ids again.
        assert!(second.ops.iter().any(|op| matches!(
            op,
            GraphCommand::RemoveTrackDevice {
                effect_id: 1_007,
                ..
            }
        )));
        assert_eq!(
            second.reports[1].device_ids,
            vec!["d-plugin".to_string(), "d-knead".to_string()]
        );
        assert_eq!(registry.track_count, 3);
        assert_eq!(registry.bus_count, 1);
    }

    /// Assert one teardown arm: the strip holding a retired device is removed
    /// only after that retirement.
    ///
    /// Per strip, not across the whole teardown: a strip carrying no device is
    /// removed before another strip's devices are retired, and reading the first
    /// index of each kind would call that an ordering violation.
    fn assert_device_retired_before_its_strip(
        teardown: &[GraphCommand],
        retired_device_strip: impl Fn(&GraphCommand) -> Option<usize>,
        removes_strip: impl Fn(&GraphCommand, usize) -> bool,
        arm: &str,
    ) {
        let (retire_index, holder) = teardown
            .iter()
            .enumerate()
            .find_map(|(index, op)| retired_device_strip(op).map(|strip| (index, strip)))
            .unwrap_or_else(|| panic!("the {arm}'s built device must be retired"));
        let remove_index = teardown
            .iter()
            .position(|op| removes_strip(op, holder))
            .unwrap_or_else(|| panic!("the {arm} strip that held it must be removed"));
        assert!(
            retire_index < remove_index,
            "a {arm} device is retired while its strip still holds it, not after"
        );
    }

    /// A replaced topology must not strand what it built: an effect whose strip
    /// is removed without it stays registered in the scheduler's shared table,
    /// detached, for the rest of the process.
    #[test]
    fn replacing_a_topology_retires_each_chain_device_before_its_strip() {
        let samples = sample_pool();
        let mut registry = GraphRegistry::default();
        map_unbound_batch(
            &replacing_batch(live_topology_commands()),
            &mut registry,
            &samples,
            48_000.0,
        )
        .expect("the first play's topology should map");

        let teardown = registry.take_topology_down();

        // Both arms, because they are separate code: a bus device mistyped onto
        // the track command would leak an effect-table slot per bus device per
        // play with the track assertion still green.
        assert_device_retired_before_its_strip(
            &teardown,
            |op| match op {
                GraphCommand::RemoveTrackDeviceRetired { track_id, .. } => Some(*track_id),
                _ => None,
            },
            |op, strip| matches!(op, GraphCommand::RemoveTrack(id) if *id == strip),
            "track",
        );
        assert_device_retired_before_its_strip(
            &teardown,
            |op| match op {
                GraphCommand::RemoveBusDeviceRetired { bus_id, .. } => Some(*bus_id),
                _ => None,
            },
            |op, strip| matches!(op, GraphCommand::RemoveBus(id) if *id == strip),
            "bus",
        );
        assert_eq!(registry.track_count, 0);
        assert_eq!(registry.bus_count, 0);
        assert!(registry.devices.is_empty());
    }

    /// Two buses, the first sending into the second — a reverb return feeding
    /// a parallel compressor — then whatever `tail` adds.
    fn bus_into_bus_batch(tail: Value) -> GraphBatchPayload {
        let mut commands = json!([
            {
                "kind": "create-bus-strip", "busId": "verb", "name": "Reverb",
                "state": strip_state(0.9), "devices": [], "honorMuted": false,
                "contributesAudio": false
            },
            {
                "kind": "create-bus-strip", "busId": "squash", "name": "Parallel",
                "state": strip_state(0.9), "devices": [], "honorMuted": false,
                "contributesAudio": false
            },
            { "kind": "add-send", "trackId": "verb", "busId": "squash",
              "tap": "pre-fader", "level": 0.5 }
        ]);
        let commands_list = commands.as_array_mut().expect("a command list");
        commands_list.extend(tail.as_array().expect("a command list").iter().cloned());
        batch(commands)
    }

    /// Bus into bus is ordinary practice, and the engine's bus strip carries
    /// send taps, so the mapper admits a send whose source is a bus — and its
    /// level automation and its removal — onto the bus-source engine commands
    /// rather than the track ones, whose ids name another namespace.
    #[test]
    fn a_send_whose_source_is_a_bus_maps_onto_the_bus_send_commands() {
        let mut registry = GraphRegistry::default();
        let mapped = map_unbound_batch(
            &bus_into_bus_batch(json!([
                { "kind": "write-parameter",
                  "target": { "kind": "track-send-level", "trackId": "verb", "busId": "squash" },
                  "write": { "shape": "step", "value": 0.25, "time": 1.0 } },
                { "kind": "remove-send", "trackId": "verb", "busId": "squash" }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("a bus sends into a bus natively");

        let verb = registry.strips["verb"].native_id;
        let squash = registry.strips["squash"].native_id;
        assert!(mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddBusSend {
                source_bus_id,
                bus_id,
                tap: daw_engine::timeline::SendTap::PreFader,
                level,
                ..
            } if *source_bus_id == verb && *bus_id == squash && *level == 0.5
        )));
        assert!(mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AutomateParam {
                target: AutomationTarget::BusSendLevel { source_bus_id, bus_id },
                ..
            } if *source_bus_id == verb && *bus_id == squash
        )));
        assert!(mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::RemoveBusSend { source_bus_id, bus_id }
                if *source_bus_id == verb && *bus_id == squash
        )));
        assert!(
            !mapped.ops.iter().any(|op| matches!(
                op,
                GraphCommand::AddSend { .. } | GraphCommand::RemoveSend { .. }
            )),
            "a bus id never travels on a track send command"
        );
    }

    /// A bus send that closes a loop refuses the batch here, on the walk the
    /// mapper runs for a track's — through the other bus's send, and through
    /// its output.
    #[test]
    fn a_bus_send_that_closes_a_cycle_refuses_the_batch() {
        for (closing, label) in [
            (
                json!({ "kind": "add-send", "trackId": "squash", "busId": "verb",
                        "tap": "post-fader", "level": 0.5 }),
                "a send back",
            ),
            (
                json!({ "kind": "set-track-output", "trackId": "squash",
                        "target": { "kind": "bus", "busId": "verb" } }),
                "an output back",
            ),
        ] {
            let refusal = map_unbound_batch(
                &bus_into_bus_batch(json!([closing])),
                &mut GraphRegistry::default(),
                &sample_pool(),
                48_000.0,
            )
            .expect_err(label);
            assert!(
                refusal.contains("closes a cycle"),
                "{label}: the refusal names the loop, got: {refusal}"
            );
        }

        // And the send itself refuses when the return path came first.
        let refusal = map_unbound_batch(
            &batch(json!([
                {
                    "kind": "create-bus-strip", "busId": "verb", "name": "Reverb",
                    "state": strip_state(0.9), "devices": [], "honorMuted": false,
                    "contributesAudio": false
                },
                {
                    "kind": "create-bus-strip", "busId": "squash", "name": "Parallel",
                    "state": strip_state(0.9), "devices": [], "honorMuted": false,
                    "contributesAudio": false
                },
                { "kind": "set-track-output", "trackId": "squash",
                  "target": { "kind": "bus", "busId": "verb" } },
                { "kind": "add-send", "trackId": "verb", "busId": "squash",
                  "tap": "pre-fader", "level": 0.5 }
            ])),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a send into a bus that already feeds the source");
        assert!(refusal.contains("add-send: routing 'verb' there closes a cycle"));
    }

    /// The whole native path, mapper to rendered output: a track feeding bus A
    /// with A's fader down, so all the master can carry is what A's send
    /// delivered through bus B — the send level at a pre-fader tap, nothing at
    /// a post-fader one.
    #[test]
    fn a_bus_send_reaches_the_rendered_mix_through_the_bus_it_lands_on() {
        for (tap, expected) in [("pre-fader", 0.5f32 * 0.5), ("post-fader", 0.0)] {
            let rendered = render_offline_batch(
                &batch(json!([
                    {
                        "kind": "create-track-strip", "trackId": "t1", "name": "Source",
                        "state": strip_state(1.0), "devices": [], "honorMuted": true,
                        "contributesAudio": true
                    },
                    {
                        "kind": "create-bus-strip", "busId": "a", "name": "A",
                        "state": strip_state(0.0), "devices": [], "honorMuted": true,
                        "contributesAudio": false
                    },
                    {
                        "kind": "create-bus-strip", "busId": "b", "name": "B",
                        "state": strip_state(1.0), "devices": [], "honorMuted": true,
                        "contributesAudio": false
                    },
                    { "kind": "set-track-output", "trackId": "t1",
                      "target": { "kind": "bus", "busId": "a" } },
                    { "kind": "add-send", "trackId": "a", "busId": "b",
                      "tap": tap, "level": 0.5 },
                    { "kind": "schedule-clip",
                      "playback": {
                          "trackId": "t1",
                          "source": { "sourceId": "source-a" },
                          "startTime": 0.0,
                          "sourceOffsetSeconds": 0.0,
                          "durationSeconds": 0.5,
                          "playbackRate": 1,
                          "gain": 1.0,
                          "fade": { "microFadeSeconds": 0.005 }
                      } }
                ])),
                &sample_pool(),
                &mut LevainBankStore::default(),
                1_024,
                48_000.0,
            )
            .expect("a bus-to-bus send renders natively");

            // Interleaved frames 512 onward: past the clip's 240-frame
            // anti-click fade, where nothing is still moving.
            let settled = &rendered[1_024..2_048];
            assert!(
                settled
                    .iter()
                    .all(|sample| (sample - expected).abs() < 1e-6),
                "{tap}: every sample is bus B's copy of the send, expected {expected}, \
                 got {:?}",
                &settled[..4]
            );
        }
    }

    #[test]
    fn an_initially_muted_dry_bus_is_silent_from_the_first_offline_frame() {
        const FRAMES: usize = 4_096;
        const RATE: f32 = 48_000.0;
        const SOURCE: [f32; 2] = [0.5, -0.25];
        const SEND_LEVEL: f32 = 0.501_187_2;

        let mut samples = TimelineSamplePool::default();
        samples.insert(
            "source-a".to_string(),
            TimelineSample {
                left: vec![SOURCE[0]; FRAMES].into(),
                right: vec![SOURCE[1]; FRAMES].into(),
                sample_rate: RATE,
            },
        );
        let render = |dry_muted: bool, send_level: f32| {
            render_offline_batch(
                &batch(json!([
                    {
                        "kind": "create-track-strip", "trackId": "source", "name": "Source",
                        "state": strip_state(1.0), "devices": [], "honorMuted": true,
                        "contributesAudio": true
                    },
                    {
                        "kind": "create-bus-strip", "busId": "witness", "name": "Witness Bus",
                        "state": strip_state(0.5), "devices": [], "honorMuted": true,
                        "contributesAudio": true
                    },
                    {
                        "kind": "create-bus-strip", "busId": "dry", "name": "Dry Sink",
                        "state": { "gain": 1.0, "pan": 0, "muted": dry_muted,
                                   "soloGated": false, "vcaMultiplier": 1 },
                        "devices": [], "honorMuted": true, "contributesAudio": !dry_muted
                    },
                    {
                        "kind": "create-bus-strip", "busId": "return", "name": "Witness Return",
                        "state": strip_state(1.0), "devices": [], "honorMuted": true,
                        "contributesAudio": true
                    },
                    { "kind": "set-track-output", "trackId": "source",
                      "target": { "kind": "bus", "busId": "witness" } },
                    { "kind": "set-track-output", "trackId": "witness",
                      "target": { "kind": "bus", "busId": "dry" } },
                    { "kind": "add-send", "trackId": "witness", "busId": "return",
                      "tap": "post-fader", "level": send_level },
                    { "kind": "schedule-clip",
                      "playback": {
                          "trackId": "source", "source": { "sourceId": "source-a" },
                          "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.1,
                          "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
                      } }
                ])),
                &samples,
                &mut LevainBankStore::default(),
                FRAMES,
                RATE,
            )
            .unwrap()
        };

        let dry = render(false, 0.0);
        let dry_frame = SOURCE.map(|sample| sample * 0.5);
        assert_eq!(dry, dry_frame.repeat(FRAMES), "dry-only positive control");

        let zero = render(true, 0.0);
        let (zero_frames, remainder) = zero.as_chunks::<2>();
        assert!(remainder.is_empty());
        assert_eq!(zero_frames.len(), FRAMES);
        let has_nonzero_bits = |frame: &[f32; 2]| frame.iter().any(|sample| sample.to_bits() != 0);
        let first_nonzero = zero_frames.iter().position(has_nonzero_bits);
        let settled_silence = zero_frames
            .iter()
            .rposition(has_nonzero_bits)
            .map(|frame| frame + 1);
        assert!(
            first_nonzero.is_none(),
            "zero return leaked from frame {first_nonzero:?} until frame {settled_silence:?} (exclusive); first stereo frame {:?}",
            zero_frames[0]
        );

        let restored = render(true, SEND_LEVEL);
        assert_eq!(
            restored,
            dry_frame.map(|sample| sample * SEND_LEVEL).repeat(FRAMES),
            "restored post-fader return must be the only audible path"
        );
    }

    #[test]
    fn an_initially_muted_strip_distinguishes_replacement_from_rolling_changes() {
        for muted_strip in ["source", "dry"] {
            let saved_state = |strip_id: &str| {
                let mut state = strip_state(1.0);
                state["muted"] = json!(strip_id == muted_strip);
                state
            };
            let topology = |honor_muted: bool| {
                json!([
                    { "kind": "create-track-strip", "trackId": "source", "name": "Source",
                      "state": saved_state("source"), "devices": [], "honorMuted": honor_muted,
                      "contributesAudio": true },
                    { "kind": "create-bus-strip", "busId": "dry", "name": "Dry Sink",
                      "state": saved_state("dry"), "devices": [], "honorMuted": honor_muted,
                      "contributesAudio": true },
                    { "kind": "set-track-output", "trackId": "source",
                      "target": { "kind": "bus", "busId": "dry" } },
                    { "kind": "schedule-clip", "playback": {
                        "trackId": "source", "source": { "sourceId": "source-a" },
                        "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 1,
                        "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
                    } },
                    { "kind": "set-transport", "playing": true, "positionSeconds": 0,
                      "locate": false }
                ])
            };
            let mute_write = |level: f64| {
                json!([{ "kind": "write-parameter",
                         "target": { "kind": "track-mute-gate", "trackId": muted_strip },
                         "write": { "shape": "step", "time": 0, "value": level } }])
            };

            let samples = sample_pool();
            let mut registry = GraphRegistry::default();
            let mut renderer = OfflineRenderer::new(48_000.0, 128);
            admit_and_send(&mut registry, &mut renderer, topology(false), &samples).unwrap();
            assert_eq!(
                renderer.render(2),
                (vec![0.5; 2], vec![0.5; 2]),
                "{muted_strip}: ignoring saved mute leaves the source audible from frame zero"
            );

            admit_and_send(&mut registry, &mut renderer, mute_write(0.0), &samples).unwrap();
            let (closing, closing_right) = renderer.render(2);
            assert_eq!(closing, closing_right);
            assert_eq!(
                closing[0], 0.5,
                "{muted_strip}: the mute edge holds its level"
            );
            assert!(closing[1] > 0.0 && closing[1] < closing[0]);

            admit_and_send(
                &mut registry,
                &mut renderer,
                json!([{ "kind": "create-bus-strip", "busId": "idle", "name": "Idle",
                         "state": strip_state(1.0), "devices": [], "honorMuted": true,
                         "contributesAudio": false }]),
                &samples,
            )
            .unwrap();
            let (preserved, preserved_right) = renderer.render(2);
            assert_eq!(preserved, preserved_right);
            assert!(
                preserved[0] < closing[1] && preserved[1] < preserved[0] && preserved[1] > 0.0,
                "{muted_strip}: adding another strip preserves the in-flight mute"
            );

            admit_and_send(&mut registry, &mut renderer, mute_write(1.0), &samples).unwrap();
            let (reopening, reopening_right) = renderer.render(2);
            assert_eq!(reopening, reopening_right);
            assert!(
                reopening[0] > 0.0
                    && reopening[0] < preserved[1]
                    && reopening[1] > reopening[0]
                    && reopening[1] < 0.5,
                "{muted_strip}: reopening reverses from the current level"
            );
            renderer.render(4_096);
            assert_eq!(renderer.render(2), (vec![0.5; 2], vec![0.5; 2]));

            let replacement = map_unbound_batch(
                &replacing_batch(topology(true)),
                &mut registry,
                &samples,
                48_000.0,
            )
            .unwrap();
            send_mapped(&mut renderer, replacement.ops);
            let (replaced, replaced_right) = renderer.render(2);
            assert!(
                replaced.iter().chain(&replaced_right).all(|sample| sample.to_bits() == 0),
                "{muted_strip}: the new strip starts at exact silence, got {replaced:?} / {replaced_right:?}"
            );

            admit_and_send(&mut registry, &mut renderer, mute_write(1.0), &samples).unwrap();
            let (released, released_right) = renderer.render(2);
            assert_eq!(released, released_right);
            assert_eq!(released[0].to_bits(), 0);
            assert!(
                released[1] > 0.0 && released[1] < 0.5,
                "{muted_strip}: the replacement is sounding when its initial mute glides open"
            );
            assert_eq!(
                renderer.timeline_diagnostics(),
                TimelineRtDiagnosticsSnapshot::default()
            );
        }
    }

    /// One strip carrying one hosted plugin device, parameterised on the two
    /// things the binding law turns on.
    fn hosted_plugin_strip(contributes_audio: bool, bypassed: bool) -> Value {
        json!([{
            "kind": "create-track-strip",
            "trackId": "lead",
            "name": "Lead",
            "state": strip_state(0.8),
            "devices": [
                { "id": "d-plugin", "name": "Pro-Q", "type": "plugin", "bypassed": bypassed,
                  "parameterValues": {},
                  "externalPluginId": "com.fabfilter.proq", "externalInstanceId": "inst-1" }
            ],
            "honorMuted": true,
            "contributesAudio": contributes_audio
        }])
    }

    /// The bus-strip counterpart of `hosted_plugin_strip`: one bus carrying
    /// one hosted plugin device, so the create-bus-strip `ChainEntry` site
    /// gets the same coverage the create-track-strip site already has.
    fn hosted_plugin_bus_strip(contributes_audio: bool) -> Value {
        json!([{
            "kind": "create-bus-strip",
            "busId": "verb",
            "name": "Reverb",
            "state": strip_state(0.9),
            "devices": [
                { "id": "d-bus-plugin", "name": "Valhalla", "type": "plugin", "bypassed": false,
                  "parameterValues": {},
                  "externalPluginId": "com.valhalla.room", "externalInstanceId": "inst-2" }
            ],
            "honorMuted": true,
            "contributesAudio": contributes_audio
        }])
    }

    /// One attached hosted plugin instance, at the engine plugin id the load
    /// reserved for it, splicing as a plain effect — the category every
    /// existing binding test is about.
    fn attached(instance_id: &str, engine_plugin_id: usize) -> HashMap<String, EngineOwnedDevice> {
        attached_as(instance_id, engine_plugin_id, DeviceKind::Effect)
    }

    /// The same attachment, at a chosen chain-splice kind — for the tests that
    /// are specifically about an instrument binding as a generator.
    fn attached_as(
        instance_id: &str,
        engine_plugin_id: usize,
        chain_kind: DeviceKind,
    ) -> HashMap<String, EngineOwnedDevice> {
        HashMap::from([(
            instance_id.to_string(),
            EngineOwnedDevice {
                engine_plugin_id,
                chain_kind,
            },
        )])
    }

    fn inserted_effect_ids(ops: &[GraphCommand]) -> Vec<usize> {
        ops.iter()
            .filter_map(|op| match op {
                GraphCommand::InsertTrackDevice { entry, .. }
                | GraphCommand::InsertBusDevice { entry, .. } => Some(entry.effect_id),
                _ => None,
            })
            .collect()
    }

    fn inserted_chain_kinds(ops: &[GraphCommand]) -> Vec<DeviceKind> {
        ops.iter()
            .filter_map(|op| match op {
                GraphCommand::InsertTrackDevice { entry, .. }
                | GraphCommand::InsertBusDevice { entry, .. } => Some(entry.kind),
                _ => None,
            })
            .collect()
    }

    /// An attached instance whose registry entry carries `Generator` — an
    /// instrument, scanned as such — splices in as one: the pushed
    /// `InsertTrackDevice`'s `ChainEntry.kind` must be `Generator`, or the
    /// clip it shares a strip with is what the splice replaces.
    #[test]
    fn an_engine_owned_instrument_inserts_as_a_generator() {
        let mapped = map_bound_batch(
            &batch(hosted_plugin_strip(true, false)),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
            &attached_as("inst-1", 1_007, DeviceKind::Generator),
        )
        .expect("an attached instrument binds on a sounding strip");

        assert_eq!(
            inserted_chain_kinds(&mapped.ops),
            vec![DeviceKind::Generator]
        );
    }

    /// The same binding with a registry entry carrying `Effect` must splice as
    /// `Effect`, the way it always has — the two categories share `map_device`
    /// and must not become indistinguishable from each other by way of a
    /// dropped kind.
    #[test]
    fn an_engine_owned_effect_inserts_as_an_effect() {
        let mapped = map_bound_batch(
            &batch(hosted_plugin_strip(true, false)),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
            &attached_as("inst-1", 1_007, DeviceKind::Effect),
        )
        .expect("an attached effect binds on a sounding strip");

        assert_eq!(inserted_chain_kinds(&mapped.ops), vec![DeviceKind::Effect]);
    }

    /// The create-bus-strip `ChainEntry` site (`map_command`'s `CreateBusStrip`
    /// arm) is a second, distinct call to `insert_device_op` from the
    /// create-track-strip one above — an attached instrument bound there must
    /// splice as `Generator` too, or a bus-hosted synth silently loses its
    /// category the moment it lands on a bus instead of a track.
    #[test]
    fn an_engine_owned_instrument_on_a_bus_inserts_as_a_generator() {
        let mapped = map_bound_batch(
            &batch(hosted_plugin_bus_strip(true)),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
            &attached_as("inst-2", 1_007, DeviceKind::Generator),
        )
        .expect("an attached instrument binds on a sounding bus");

        assert_eq!(
            inserted_chain_kinds(&mapped.ops),
            vec![DeviceKind::Generator]
        );
    }

    /// The insert-device `ChainEntry` site (`map_command`'s `InsertDevice`
    /// arm) is the third, and the only one that splices onto a strip already
    /// built rather than one under construction — an attached instrument
    /// bound there must splice as `Generator` too.
    #[test]
    fn an_engine_owned_instrument_inserted_onto_a_built_strip_splices_as_a_generator() {
        let mut registry = GraphRegistry::default();
        map_unbound_batch(
            &batch(json!([track_strip("t1")])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("an empty strip should map");

        let mapped = map_bound_batch(
            &batch(json!([
                { "kind": "insert-device", "trackId": "t1", "index": 0,
                  "device": { "id": "d-plugin", "name": "Pro-Q", "type": "plugin",
                              "bypassed": false, "parameterValues": {},
                              "externalPluginId": "com.fabfilter.proq",
                              "externalInstanceId": "inst-1" } }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached_as("inst-1", 1_007, DeviceKind::Generator),
        )
        .expect("an attached instrument binds via insert-device onto a built strip");

        assert_eq!(
            inserted_chain_kinds(&mapped.ops),
            vec![DeviceKind::Generator]
        );
    }

    /// An instance the engine does not hold cannot be spliced, so the device
    /// falls back on the degradation law: silent strips omit it, sounding ones
    /// refuse — there the missing device is a missing sound. The refusal names
    /// the instance, because "which plugin" is the only actionable part of it.
    #[test]
    fn a_hosted_plugin_the_engine_does_not_hold_degrades_silently_and_refuses_audibly() {
        let samples = sample_pool();

        let degraded = map_unbound_batch(
            &batch(hosted_plugin_strip(false, false)),
            &mut GraphRegistry::default(),
            &samples,
            48_000.0,
        )
        .expect("a strip that contributes no audio degrades what it cannot bind");
        assert_eq!(degraded.reports[0].device_ids, Vec::<String>::new());

        let refusal = map_unbound_batch(
            &batch(hosted_plugin_strip(true, false)),
            &mut GraphRegistry::default(),
            &samples,
            48_000.0,
        )
        .expect_err("a strip that contributes audio must refuse a device it cannot bind");
        assert!(
            refusal.contains("d-plugin")
                && refusal.contains("inst-1")
                && refusal.contains("not attached to the engine"),
            "the refusal names the device, the instance, and why, got: {refusal}"
        );
    }

    /// The binding itself. The device takes the instance's own engine plugin id
    /// — nothing is allocated and nothing is registered — and the strip splice
    /// names that id.
    #[test]
    fn a_hosted_plugin_the_engine_holds_is_spliced_onto_a_sounding_strip_by_its_own_id() {
        let mut registry = GraphRegistry::default();
        let mapped = map_bound_batch(
            &batch(hosted_plugin_strip(true, false)),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached("inst-1", 1_007),
        )
        .expect("an attached instance binds on a sounding strip");

        assert_eq!(mapped.reports[0].device_ids, vec!["d-plugin".to_string()]);
        assert_eq!(inserted_effect_ids(&mapped.ops), vec![1_007]);
        assert!(
            !mapped
                .ops
                .iter()
                .any(|op| matches!(op, GraphCommand::AddDetachedEffect(..))),
            "an engine-owned plugin is borrowed, never registered a second time"
        );
        assert!(
            !mapped
                .ops
                .iter()
                .any(|op| matches!(op, GraphCommand::SetParam(..))),
            "an external plugin's parameters travel on its own control path"
        );
        // The registry never allocated for it, so the next built device takes
        // the first graph effect id.
        assert_eq!(registry.next_effect_id, FIRST_GRAPH_EFFECT_ID);
    }

    /// An external plugin's parameter names are its own vocabulary, so the
    /// mapper must not hold them against `DeviceParam::from_name` the way it
    /// holds a built-in's — which would refuse the whole batch for a plugin
    /// whose knobs simply are not knead's.
    #[test]
    fn an_engine_owned_devices_parameter_names_are_not_held_against_the_builtin_vocabulary() {
        let strip = json!([{
            "kind": "create-track-strip",
            "trackId": "lead",
            "name": "Lead",
            "state": strip_state(0.8),
            "devices": [
                { "id": "d-plugin", "name": "Pro-Q", "type": "plugin", "bypassed": false,
                  "parameterValues": { "Band 1 Freq": 440.0, "Output Level": -3.0 },
                  "externalPluginId": "com.fabfilter.proq", "externalInstanceId": "inst-1" }
            ],
            "honorMuted": true,
            "contributesAudio": true
        }]);

        let mapped = map_bound_batch(
            &batch(strip),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
            &attached("inst-1", 1_007),
        )
        .expect("a plugin's own parameter names must not refuse the batch");
        assert!(!mapped
            .ops
            .iter()
            .any(|op| matches!(op, GraphCommand::SetParam(..))));
    }

    /// Bypass is graph state and does reach the engine: it is the one thing on
    /// an engine-owned device the chain owns, because the chain is what skips
    /// the instance.
    #[test]
    fn a_bypassed_engine_owned_device_carries_its_bypass_to_the_engine() {
        let mapped = map_bound_batch(
            &batch(hosted_plugin_strip(true, true)),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
            &attached("inst-1", 1_007),
        )
        .expect("a bypassed hosted plugin binds like any other");
        assert!(
            mapped
                .ops
                .iter()
                .any(|op| matches!(op, GraphCommand::SetBypass(1_007, true))),
            "the bypass must reach the effect the chain runs"
        );
    }

    /// A hosted plugin leaves a chain by being released, never retired: the
    /// instance belongs to the load that created it, and `unload_plugin` is
    /// what frees it. Retiring it here would take the effect out from under a
    /// panel, an editor and a parameter path all still holding the instance.
    #[test]
    fn removing_an_engine_owned_device_releases_the_effect_instead_of_retiring_it() {
        let mut registry = GraphRegistry::default();
        map_bound_batch(
            &batch(hosted_plugin_strip(true, false)),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached("inst-1", 1_007),
        )
        .expect("the strip binds");

        let removed = map_bound_batch(
            &batch(json!([
                { "kind": "remove-device", "trackId": "lead", "deviceId": "d-plugin" }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached("inst-1", 1_007),
        )
        .expect("the removal maps");

        assert_eq!(
            removed
                .ops
                .iter()
                .filter(|op| matches!(
                    op,
                    GraphCommand::RemoveTrackDevice {
                        effect_id: 1_007,
                        ..
                    }
                ))
                .count(),
            1
        );
        assert!(
            !removed
                .ops
                .iter()
                .any(|op| matches!(op, GraphCommand::RemoveTrackDeviceRetired { .. })),
            "retiring an engine-owned effect would free a live plugin instance"
        );
        assert_eq!(removed.reports[0].device_ids, Vec::<String>::new());
    }

    /// The same law on the teardown path: a replacing batch tears every strip
    /// down, and an engine-owned device on one of them is released rather than
    /// retired — every play sends a replacing batch, so this is the ordinary
    /// route, not an edge.
    #[test]
    fn a_replacing_batch_releases_engine_owned_devices_and_retires_the_rest() {
        let lookup = attached("inst-1", 1_007);
        let mut registry = GraphRegistry::default();
        map_bound_batch(
            &batch(json!([{
                "kind": "create-track-strip",
                "trackId": "lead",
                "name": "Lead",
                "state": strip_state(0.8),
                "devices": [
                    { "id": "d-plugin", "name": "Pro-Q", "type": "plugin", "bypassed": false,
                      "parameterValues": {},
                      "externalPluginId": "com.fabfilter.proq", "externalInstanceId": "inst-1" },
                    { "id": "d-knead", "name": "Knead", "type": "knead", "bypassed": false,
                      "parameterValues": {} }
                ],
                "honorMuted": true,
                "contributesAudio": true
            }])),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &lookup,
        )
        .expect("the strip binds");

        let replaced = map_bound_batch(
            &replacing_batch(json!([])),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &lookup,
        )
        .expect("a replacing batch maps");

        assert!(replaced.ops.iter().any(|op| matches!(
            op,
            GraphCommand::RemoveTrackDevice {
                effect_id: 1_007,
                ..
            }
        )));
        assert!(
            replaced
                .ops
                .iter()
                .any(|op| matches!(op, GraphCommand::RemoveTrackDeviceRetired { .. })),
            "a device this registry built is still retired with its removal"
        );
    }

    // ── A Crumbs device splices its engine-owned instance ────────────────

    /// The engine plugin id the fixture's Crumbs instance was registered
    /// under. It is deliberately outside the graph's own allocation: the
    /// splice borrows the engine's id, so the registry must never mint one
    /// beside it.
    const CRUMBS_PLUGIN_ID: usize = 41;

    /// One strip carrying one Crumbs device, parameterised on the two things
    /// the splice turns on and on the parameter names the panel writes.
    ///
    /// The device carries no external ids at all — a Crumbs runtime is created
    /// by `crumbs_create`, not loaded by the plugin host — which is exactly
    /// what parts this arm from the hosted-plugin one.
    fn crumbs_strip(contributes_audio: bool, bypassed: bool, parameter_values: Value) -> Value {
        json!([{
            "kind": "create-track-strip",
            "trackId": "pads",
            "name": "Pads",
            "state": strip_state(0.8),
            "devices": [
                { "id": "d-crumbs", "name": "Crumbs", "type": "builtin-crumbs",
                  "bypassed": bypassed, "parameterValues": parameter_values }
            ],
            "honorMuted": true,
            "contributesAudio": contributes_audio
        }])
    }

    /// The lookup `apply_graph_commands` reads out of `CrumbsState`: the
    /// device's own id against the engine plugin id its instance holds. The
    /// instance id *is* the device id, so there is no second name to map.
    fn attached_crumbs_lookup() -> HashMap<String, usize> {
        HashMap::from([("d-crumbs".to_string(), CRUMBS_PLUGIN_ID)])
    }

    /// The splice itself. The device takes the instance's own engine plugin id
    /// — nothing is registered and nothing is allocated — and it joins the
    /// chain as a generator, because a sampler feeds its strip rather than
    /// processing it.
    ///
    /// Before this, `register_crumbs_slot` homed the instance on the master
    /// insert chain, so the pads sounded outside the track's fader, pan, mute,
    /// inserts and sends.
    #[test]
    fn a_crumbs_device_splices_the_attached_instance_as_a_strip_generator() {
        let mut registry = GraphRegistry::default();
        let mapped = map_crumbs_batch(
            &batch(crumbs_strip(true, false, json!({}))),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached_crumbs_lookup(),
        )
        .expect("an attached Crumbs instance splices onto a sounding strip");

        assert_eq!(mapped.reports[0].device_ids, vec!["d-crumbs".to_string()]);
        assert_eq!(inserted_effect_ids(&mapped.ops), vec![CRUMBS_PLUGIN_ID]);
        assert_eq!(
            inserted_chain_kinds(&mapped.ops),
            vec![DeviceKind::Generator],
            "spliced as an effect the sampler would process the strip instead of feeding it"
        );
        assert!(
            !mapped.ops.iter().any(|op| matches!(
                op,
                GraphCommand::AddPlugin(..)
                    | GraphCommand::AddHostedPlugin(..)
                    | GraphCommand::AddDetachedEffect(..)
            )),
            "the instance is borrowed, never registered a second time"
        );
        let entry = registry
            .devices
            .get("d-crumbs")
            .expect("the splice registers the device");
        assert_eq!(entry.origin, DeviceOrigin::Crumbs);
        assert!(
            entry.builtin().is_none(),
            "the entry has to read engine-owned, or the release, stamped-write and \
             parameter-vocabulary laws all fall to the built-in side"
        );
        // The registry never allocated for it, so the next built device still
        // takes the first graph effect id.
        assert_eq!(registry.next_effect_id, FIRST_GRAPH_EFFECT_ID);
    }

    /// A Crumbs device whose instance the engine does not hold takes the
    /// degradation law every unbound device takes: a strip the mix is short of
    /// refuses the batch whole, a silent one drops the device and reports the
    /// gap.
    ///
    /// The reason names the device and says what is missing, because a caller
    /// that reads "no native realisation" would go looking for a body the
    /// engine does have.
    #[test]
    fn a_crumbs_device_with_no_attached_instance_refuses_a_contributing_strip_and_degrades_a_silent_one(
    ) {
        const UNATTACHED: &str = "device 'd-crumbs' is a Crumbs sampler whose native instance is \
                                  not attached to the engine";

        let refusal = map_crumbs_batch(
            &batch(crumbs_strip(true, false, json!({}))),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
            &HashMap::new(),
        )
        .expect_err("a sounding strip is short of the sampler, so the batch refuses whole");
        assert!(
            refusal.contains(UNATTACHED),
            "the refusal must name the device and what is missing, got: {refusal}"
        );

        let mut registry = GraphRegistry::default();
        let degraded = map_crumbs_batch(
            &batch(crumbs_strip(false, false, json!({}))),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &HashMap::new(),
        )
        .expect("a silent strip degrades the sampler rather than refusing the batch");
        assert_eq!(
            degraded.reports[0].device_ids,
            Vec::<String>::new(),
            "the report is an observation: the degraded device is visibly absent"
        );
        assert!(inserted_effect_ids(&degraded.ops).is_empty());
        assert!(!registry.devices.contains_key("d-crumbs"));
    }

    /// And a strip the mix does not carry omits the sampler even when the
    /// engine does hold its instance.
    ///
    /// `contributesAudio: false` is the renderer saying this strip stays on Web
    /// Audio — it holds something the native side cannot build, and the strip is
    /// mapped only to keep the routing graph faithful. Spliced here, one pad hit
    /// would sound in both engines at once: the pad IPC is unconditional, the
    /// web twin is ungated for a strip the native side does not carry, and
    /// nothing past the mapper reads a strip's contributes flag. The instance
    /// keeps running detached, draining its rings, and the strip's report says
    /// the device is absent — the same omission the unattached miss takes.
    #[test]
    fn a_crumbs_device_on_a_strip_the_mix_does_not_carry_is_omitted_rather_than_spliced() {
        let mut registry = GraphRegistry::default();
        let mapped = map_crumbs_batch(
            &batch(crumbs_strip(false, false, json!({}))),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached_crumbs_lookup(),
        )
        .expect("a silent strip maps; it just carries no sampler");

        assert_eq!(
            mapped.reports[0].device_ids,
            Vec::<String>::new(),
            "the report is an observation: the omitted device is visibly absent"
        );
        assert!(
            inserted_effect_ids(&mapped.ops).is_empty(),
            "nothing may splice the instance into a chain the mix never renders"
        );
        assert!(
            bypass_writes(&mapped.ops).is_empty(),
            "and no write may address it at that id either"
        );
        assert!(
            !registry.devices.contains_key("d-crumbs"),
            "an omitted device charges no chain slot"
        );
    }

    /// A spliced Crumbs device is a MIDI sink, because the registration that
    /// homed it carried a note store unconditionally — so both MIDI commands
    /// address the instance's own plugin id rather than refusing for want of a
    /// store.
    #[test]
    fn a_spliced_crumbs_device_takes_schedule_midi_and_a_live_note() {
        let mut registry = GraphRegistry::default();
        map_crumbs_batch(
            &batch(crumbs_strip(true, false, json!({}))),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached_crumbs_lookup(),
        )
        .expect("the strip splices the sampler");

        let scheduled = map_crumbs_batch(
            &schedule_midi_batch("pads", "d-crumbs", json!([note_at(0.25, 60, 1)])),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached_crumbs_lookup(),
        )
        .expect("a spliced sampler holds a note store, so scheduling at it maps");
        let GraphCommand::ScheduleMidiNotes { plugin_id, notes } = &scheduled.ops[0] else {
            panic!("schedule-midi must map onto ScheduleMidiNotes");
        };
        assert_eq!(*plugin_id, CRUMBS_PLUGIN_ID);
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].event.note, 60);

        let live = map_crumbs_batch(
            &send_midi_note_batch("pads", "d-crumbs", 60, 100, 0, true),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached_crumbs_lookup(),
        )
        .expect("a live note at a spliced sampler maps");
        let (plugin_id, event) = only_note_op(&live.ops);
        assert_eq!(plugin_id, CRUMBS_PLUGIN_ID);
        assert_eq!(event.note, 60);
        assert!(event.is_note_on);
    }

    /// Crumbs parameter names are the sampler's own vocabulary and travel over
    /// `set_crumbs_param`, so a batch naming one must map rather than refuse —
    /// holding them against `DeviceParam::from_name` would decline every batch
    /// a Crumbs panel writes into.
    #[test]
    fn a_spliced_crumbs_parameter_write_is_not_a_refusal() {
        let mapped = map_crumbs_batch(
            &batch(crumbs_strip(
                true,
                false,
                json!({ "grainSize": 0.2, "spray": 0.75, "pitch": -12.0 }),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
            &attached_crumbs_lookup(),
        )
        .expect("a Crumbs parameter name must not be held against the built-in vocabulary");
        assert!(
            !mapped
                .ops
                .iter()
                .any(|op| matches!(op, GraphCommand::SetParam(CRUMBS_PLUGIN_ID, ..))),
            "the graph carries the sampler's place in the chain and its bypass, never its \
             parameters: those travel over set_crumbs_param"
        );
    }

    /// Bypass is the one graph-owned thing on a spliced sampler, because the
    /// chain is what skips the instance.
    #[test]
    fn a_bypassed_crumbs_device_carries_its_bypass_to_the_engine() {
        let mapped = map_crumbs_batch(
            &batch(crumbs_strip(true, true, json!({}))),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
            &attached_crumbs_lookup(),
        )
        .expect("a bypassed Crumbs device splices like any other");
        assert!(
            mapped
                .ops
                .iter()
                .any(|op| matches!(op, GraphCommand::SetBypass(CRUMBS_PLUGIN_ID, true))),
            "the bypass must reach the effect the chain runs"
        );
    }

    /// And the splice writes the flag even when it is off, because the
    /// instance is not rebuilt with the strip.
    ///
    /// A built-in body is constructed by the batch that splices it, so an
    /// omitted `SetBypass` truthfully says "not bypassed". The sampler's slot
    /// is long-lived: it survives every teardown and rebuild still holding
    /// whatever the last splice set. Silence here would leave a rebuilt strip
    /// mute with its panel showing the device live, and no later write would
    /// correct it — a bypass is a chain-level write, so a toggle performed
    /// while the strip is not carried never reaches the engine.
    #[test]
    fn a_crumbs_splice_writes_its_bypass_in_both_directions() {
        let mut registry = GraphRegistry::default();
        let bypassed = map_crumbs_batch(
            &batch(crumbs_strip(true, true, json!({}))),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached_crumbs_lookup(),
        )
        .expect("a bypassed Crumbs device splices like any other");
        assert_eq!(
            bypass_writes(&bypassed.ops),
            vec![(CRUMBS_PLUGIN_ID, true)],
            "the splice carries the bypass the device was built with"
        );

        // Re-spliced un-bypassed onto the strip it was taken off: the device
        // record is new, the engine slot is the one it always was.
        let respliced = map_crumbs_batch(
            &batch(json!([
                { "kind": "remove-device", "trackId": "pads", "deviceId": "d-crumbs" },
                { "kind": "insert-device", "trackId": "pads", "index": 0,
                  "device": { "id": "d-crumbs", "name": "Crumbs", "type": "builtin-crumbs",
                              "bypassed": false, "parameterValues": {} } }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached_crumbs_lookup(),
        )
        .expect("the device is spliced back onto the strip");
        assert_eq!(
            bypass_writes(&respliced.ops),
            vec![(CRUMBS_PLUGIN_ID, false)],
            "the splice must clear the bypass the engine slot is still holding"
        );

        // And the same for the whole-graph rebuild a repair performs: the
        // mapper's registry starts empty, the engine's slot does not.
        let rebuilt = map_crumbs_batch(
            &batch(crumbs_strip(true, false, json!({}))),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
            &attached_crumbs_lookup(),
        )
        .expect("a repair rebuilds the strip from the project");
        assert_eq!(
            bypass_writes(&rebuilt.ops),
            vec![(CRUMBS_PLUGIN_ID, false)],
            "a rebuilt strip must not inherit a bypass no device record carries"
        );
    }

    /// A mid-roll bypass reaches a spliced sampler, in both directions.
    ///
    /// The chain is the only writer of a Crumbs device's bypass:
    /// `set_crumbs_param` carries the sampler's parameters and nothing else, so
    /// there is no ordered control path for this write to race — the reason
    /// a hosted plugin is refused here does not hold for the sampler. Refused,
    /// the panel's bypass button would go dead the moment the device was on a
    /// strip.
    #[test]
    fn a_spliced_crumbs_device_takes_a_live_bypass() {
        for (bypassed, direction) in [(true, "into bypass"), (false, "out of it")] {
            let mut registry = GraphRegistry::default();
            map_crumbs_batch(
                &batch(crumbs_strip(true, false, json!({}))),
                &mut registry,
                &sample_pool(),
                48_000.0,
                &attached_crumbs_lookup(),
            )
            .expect("the strip splices the sampler");

            let mapped = map_crumbs_batch(
                &set_device_bypass_batch("pads", "d-crumbs", bypassed),
                &mut registry,
                &sample_pool(),
                48_000.0,
                &attached_crumbs_lookup(),
            )
            .expect("a spliced sampler takes a bypass write");

            assert_eq!(
                bypass_writes(&mapped.ops),
                vec![(CRUMBS_PLUGIN_ID, bypassed)],
                "the toggle must reach the engine as one chain-level write {direction}, at the \
                 instance's own plugin id"
            );
            assert_eq!(
                mapped.ops.len(),
                1,
                "a bypass is one op: no parameter write travels with it"
            );
        }
    }

    /// Taking the device off the strip releases the instance and retires
    /// nothing: the runtime belongs to the `crumbs_create` that made it, and a
    /// panel, a sample and an armed take are all still holding it. Retiring it
    /// here would free the sampler out from under all three.
    #[test]
    fn removing_a_spliced_crumbs_device_releases_it_without_retiring_the_instance() {
        let mut registry = GraphRegistry::default();
        map_crumbs_batch(
            &batch(crumbs_strip(true, false, json!({}))),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached_crumbs_lookup(),
        )
        .expect("the strip splices the sampler");

        let removed = map_crumbs_batch(
            &batch(json!([
                { "kind": "remove-device", "trackId": "pads", "deviceId": "d-crumbs" }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached_crumbs_lookup(),
        )
        .expect("the removal maps");

        assert_eq!(
            removed
                .ops
                .iter()
                .filter(|op| matches!(
                    op,
                    GraphCommand::RemoveTrackDevice {
                        effect_id: CRUMBS_PLUGIN_ID,
                        ..
                    }
                ))
                .count(),
            1,
            "the device leaves its chain by being released"
        );
        assert!(
            !removed
                .ops
                .iter()
                .any(|op| matches!(op, GraphCommand::RemoveTrackDeviceRetired { .. })),
            "retiring the effect would free a live Crumbs runtime"
        );
        assert!(
            !removed
                .ops
                .iter()
                .any(|op| matches!(op, GraphCommand::RemovePlugin(..))),
            "only destroy_crumbs removes the instance from the engine"
        );
        assert_eq!(removed.reports[0].device_ids, Vec::<String>::new());
    }

    /// An instance this very batch took over binds in this very batch.
    ///
    /// The attach runs ahead of the lookup `map_batch` is handed, so the
    /// sampler a musician created before the engine started is audible on the
    /// first batch that starts it — rather than silent for one batch and then
    /// spliced by the next. The applied payload names the instance, which is
    /// what corrects the `attached: false` its create reported.
    #[test]
    fn a_dormant_crumbs_instance_binds_in_the_batch_that_attaches_it() {
        use crate::host::native_bridge::CrumbsPluginSlot;

        let state = AppState::default();
        let crumbs = CrumbsState::default();
        block_on_test(crumbs::create_crumbs(
            "d-crumbs".to_string(),
            &crumbs,
            &state,
        ))
        .expect("a create before the engine runs holds a dormant instance");

        let (engine, mut command_rx, _retired_adoption_rx) =
            daw_engine::engine_handle_for_command_capture(256).unwrap();
        *state.engine.lock().expect("the engine slot is free") = Some(engine);

        let result = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": crumbs_strip(true, false, json!({})) }),
            &state,
            &crumbs,
        ))
        .expect("the batch resolves to a result");

        assert_eq!(
            result["application"], "applied",
            "the sounding strip would have refused had the sampler still been unattached"
        );
        assert_eq!(
            result["attachedCrumbs"],
            json!([{ "instanceId": "d-crumbs" }]),
            "the batch reports the instance it took over"
        );

        let mut attached_plugin_id = None;
        let mut spliced = Vec::new();
        while let Ok(command) = command_rx.pop() {
            match command {
                GraphCommand::AddHostedPlugin(id, plugin, _) => {
                    if plugin.as_any().downcast_ref::<CrumbsPluginSlot>().is_some() {
                        attached_plugin_id = Some(id);
                    }
                }
                GraphCommand::InsertTrackDevice { entry, .. } => spliced.push(entry),
                _ => {}
            }
        }

        let attached_plugin_id = attached_plugin_id.expect("the batch attached the dormant slot");
        assert_eq!(spliced.len(), 1, "the strip holds exactly the one device");
        assert_eq!(
            spliced[0].effect_id, attached_plugin_id,
            "the splice borrows the very id the attach registered in this same batch"
        );
        assert_eq!(spliced[0].kind, DeviceKind::Generator);
    }

    /// And a call that refuses its batch after the attach still reports it.
    ///
    /// The attach has to precede `map_batch` for the binding above, so by the
    /// time a mapping refusal is decided the instance is engine-owned and out
    /// of the dormant set: no later batch will ever name it, `create_crumbs`
    /// already answered `attached: false`, and no event follows. Silence here
    /// would leave the caller refusing its own Crumbs strip for the engine's
    /// whole life.
    #[test]
    fn a_batch_refused_after_a_dormant_crumbs_attach_still_reports_the_attach() {
        let state = AppState::default();
        let crumbs = CrumbsState::default();
        block_on_test(crumbs::create_crumbs(
            "d-crumbs".to_string(),
            &crumbs,
            &state,
        ))
        .expect("a create before the engine runs holds a dormant instance");

        let (engine, _command_rx, _retired_adoption_rx) =
            daw_engine::engine_handle_for_command_capture(256).unwrap();
        *state.engine.lock().expect("the engine slot is free") = Some(engine);

        // Refused by the mapping, which runs after the attach: the batch names
        // a track no strip ever created.
        let rejected = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": [
                { "kind": "set-track-output", "trackId": "missing",
                  "target": { "kind": "master" } }
            ] }),
            &state,
            &crumbs,
        ))
        .expect("a refusal resolves to a result");

        assert_eq!(rejected["acceptance"], "rejected");
        assert_eq!(
            rejected["attachedCrumbs"],
            json!([{ "instanceId": "d-crumbs" }]),
            "the refusal names the instance it attached on the way: {rejected:?}"
        );
        assert!(
            !crumbs::attached_crumbs_instances(&crumbs).is_empty(),
            "and the instance really is attached, so no later batch would report it"
        );
    }

    /// And every batch names the instances it finds the engine already
    /// holding, not just the ones its own pass attached.
    ///
    /// A graph repair rebuilds the topology without releasing the engine, and
    /// empties its own mirror on the way
    /// (`src/modules/Transport/useCases/repairRuntimeGraphFromProject.ts`). No
    /// attach can correct that: every slot is already `Attached`, so the pass
    /// finds nothing to take. Reporting only the pass would leave the mirror
    /// empty for the rest of the session, with every Crumbs strip falling back
    /// to Web Audio on every later play.
    #[test]
    fn a_batch_that_splices_an_instance_it_finds_attached_reports_it_again() {
        let state = AppState::default();
        let crumbs = CrumbsState::default();
        block_on_test(crumbs::create_crumbs(
            "d-crumbs".to_string(),
            &crumbs,
            &state,
        ))
        .expect("a create before the engine runs holds a dormant instance");

        let (engine, _command_rx, _retired_adoption_rx) =
            daw_engine::engine_handle_for_command_capture(256).unwrap();
        *state.engine.lock().expect("the engine slot is free") = Some(engine);

        let attaching = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": crumbs_strip(true, false, json!({})) }),
            &state,
            &crumbs,
        ))
        .expect("the batch resolves to a result");
        assert_eq!(attaching["application"], "applied");
        assert_eq!(
            attaching["attachedCrumbs"],
            json!([{ "instanceId": "d-crumbs" }]),
            "the batch that attached it names it"
        );

        // The rebuild a repair performs: the whole topology replaced, over an
        // engine that was never released and an instance that is still
        // `Attached`.
        let rebuilding = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "replaceTopology": true,
                    "commands": crumbs_strip(true, false, json!({})) }),
            &state,
            &crumbs,
        ))
        .expect("the rebuild resolves to a result");

        assert_eq!(rebuilding["application"], "applied");
        assert_eq!(
            rebuilding["attachedCrumbs"],
            json!([{ "instanceId": "d-crumbs" }]),
            "the rebuild attached nothing, so only what it found can refill the mirror: \
             {rebuilding:?}"
        );
    }

    /// And a strip the mix does not carry still names the instance the engine
    /// holds.
    ///
    /// This is the pair of rules the repair refill actually runs on, because
    /// every strip in a rebuild that follows a repair can be non-contributing:
    /// the device is left off the chain (nothing may sound it twice) *and* the
    /// instance is named all the same (nothing else will refill the caller's
    /// mirror). Recording the hit only for a device that reaches the chain, or
    /// omitting the strip before the lookup runs, would leave the report empty
    /// exactly when it is the only thing that can answer.
    #[test]
    fn a_strip_the_mix_does_not_carry_still_names_the_instance_the_engine_holds() {
        use crate::host::native_bridge::CrumbsPluginSlot;

        let state = AppState::default();
        let crumbs = CrumbsState::default();
        block_on_test(crumbs::create_crumbs(
            "d-crumbs".to_string(),
            &crumbs,
            &state,
        ))
        .expect("a create before the engine runs holds a dormant instance");

        let (engine, mut command_rx, _retired_adoption_rx) =
            daw_engine::engine_handle_for_command_capture(256).unwrap();
        *state.engine.lock().expect("the engine slot is free") = Some(engine);

        let attaching = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": crumbs_strip(true, false, json!({})) }),
            &state,
            &crumbs,
        ))
        .expect("the batch resolves to a result");
        assert_eq!(attaching["application"], "applied");

        let mut attached_plugin_id = None;
        while let Ok(command) = command_rx.pop() {
            if let GraphCommand::AddHostedPlugin(id, plugin, _) = command {
                if plugin.as_any().downcast_ref::<CrumbsPluginSlot>().is_some() {
                    attached_plugin_id = Some(id);
                }
            }
        }
        let attached_plugin_id = attached_plugin_id.expect("the first batch attached the instance");

        // The rebuild, with the strip left on Web Audio: the instance is
        // `Attached` and no pass can attach it again.
        let rebuilt = block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "replaceTopology": true,
                    "commands": crumbs_strip(false, false, json!({})) }),
            &state,
            &crumbs,
        ))
        .expect("the rebuild resolves to a result");

        assert_eq!(rebuilt["application"], "applied");
        assert_eq!(
            rebuilt["reports"][0]["deviceIds"],
            json!([]),
            "a strip the mix does not carry reports the sampler as absent: {rebuilt:?}"
        );
        assert_eq!(
            rebuilt["attachedCrumbs"],
            json!([{ "instanceId": "d-crumbs" }]),
            "and names it all the same, because nothing else refills the mirror: {rebuilt:?}"
        );

        let mut spliced = Vec::new();
        let mut bypasses = Vec::new();
        while let Ok(command) = command_rx.pop() {
            match command {
                GraphCommand::InsertTrackDevice { entry, .. } => spliced.push(entry.effect_id),
                GraphCommand::SetBypass(effect_id, bypassed) => {
                    bypasses.push((effect_id, bypassed))
                }
                _ => {}
            }
        }
        assert!(
            !spliced.contains(&attached_plugin_id),
            "the omitted device must reach no chain: {spliced:?}"
        );
        assert!(
            !bypasses.iter().any(|(id, _)| *id == attached_plugin_id),
            "and no write may address it at that id either: {bypasses:?}"
        );
    }

    /// A state whose engine holds one hosted instance, as a load records it.
    fn state_attaching(instance_id: &str, engine_plugin_id: usize, kind: DeviceKind) -> AppState {
        let state = AppState::default();
        let runtime: daw_plugin_host::HostedRuntime =
            daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(
                "Pro-Q Fixture",
                vec![],
                false,
            )
            .into();
        state.engine_plugins.lock().unwrap().insert(
            instance_id.to_string(),
            crate::state::EnginePluginInstanceData {
                engine_plugin_id,
                runtime: Arc::new(crate::host::native_bridge::SharedHostedPlugin::new(runtime)),
                name: "Pro-Q Fixture".to_string(),
                parameters: Vec::new(),
                has_gui: false,
                chain_kind: kind,
                parameter_events: None,
                load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
            },
        );
        state
    }

    fn map_offline_against(
        batch: &GraphBatchPayload,
        state: &AppState,
    ) -> Result<(Vec<GraphCommand>, Vec<BoundHostedInstance>), String> {
        let mut hosted = HostedInstances::offline(state).map_err(|refusal| refusal.to_string())?;
        let ops = map_offline_batch(
            batch,
            &sample_pool(),
            &mut LevainBankStore::default(),
            48_000.0,
            &mut hosted,
        )
        .map_err(|refusal| refusal.to_string())?;
        Ok((ops, hosted.bound()))
    }

    struct HardClipPlugin;

    impl daw_engine::plugin_slot::NativePlugin for HardClipPlugin {
        fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], frames: usize) {
            for sample in left[..frames].iter_mut().chain(&mut right[..frames]) {
                *sample = sample.clamp(-0.45, 0.45);
            }
        }

        fn name(&self) -> &str {
            "Hard Clip Fixture"
        }

        fn as_any(&self) -> &dyn std::any::Any {
            self
        }

        fn as_any_mut(&mut self) -> &mut dyn std::any::Any {
            self
        }
    }

    #[derive(Default)]
    struct RunningHostedEffect {
        processed_frames: usize,
    }

    impl daw_engine::plugin_slot::NativePlugin for RunningHostedEffect {
        fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], frames: usize) {
            for frame in 0..frames {
                let phase = self.processed_frames as f32;
                left[frame] += (phase + 17.0) / 8192.0;
                right[frame] -= (phase * 3.0 + 7.0) / 8192.0;
                self.processed_frames += 1;
            }
        }

        fn name(&self) -> &str {
            "Running Hosted Effect Fixture"
        }

        fn as_any(&self) -> &dyn std::any::Any {
            self
        }

        fn as_any_mut(&mut self) -> &mut dyn std::any::Any {
            self
        }
    }

    #[test]
    fn an_initially_solo_gated_hosted_track_is_silent_while_native_play_parks() {
        const RATE: f32 = 48_000.0;
        const FRAMES: usize = 8;
        const HOSTED_ID: usize = 1_007;

        let render = |solo_gated: bool| {
            let mut renderer = OfflineRenderer::new(RATE, 128);
            renderer
                .push(GraphCommand::AddHostedPlugin(
                    HOSTED_ID,
                    Box::new(RunningHostedEffect::default()),
                    MidiNoteStore::new(),
                ))
                .unwrap();
            let mut setup = hosted_plugin_strip(true, false);
            setup[0]["state"] = strip_state(1.0);
            setup[0]["state"]["soloGated"] = json!(solo_gated);
            let commands = setup.as_array_mut().unwrap();
            commands.splice(
                0..0,
                [
                    json!({ "kind": "set-monitor-shadow", "shadowed": false }),
                    json!({ "kind": "set-transport", "playing": false, "positionSeconds": 0 }),
                    json!({ "kind": "set-master-gain", "gain": 1.0 }),
                ],
            );
            commands.extend([
                json!({ "kind": "create-track-strip", "trackId": "master", "name": "Master",
                        "state": strip_state(1.0), "devices": [], "honorMuted": true,
                        "contributesAudio": false }),
                json!({ "kind": "set-track-output", "trackId": "lead",
                        "target": { "kind": "track", "trackId": "master" } }),
                json!({ "kind": "set-track-output", "trackId": "master",
                        "target": { "kind": "master" } }),
            ]);
            let mapped = map_bound_batch(
                &replacing_batch(setup),
                &mut GraphRegistry::default(),
                &TimelineSamplePool::default(),
                RATE,
                &attached("inst-1", HOSTED_ID),
            )
            .expect("the parked Play topology must map with the attached device");
            send_mapped(&mut renderer, mapped.ops);

            let pcm = renderer.render(FRAMES);
            let position = renderer.transport_position();
            assert!(!position.playing, "the first callback must stay parked");
            assert_eq!(position.playhead_frame, 0);
            assert_eq!(
                renderer.timeline_diagnostics(),
                TimelineRtDiagnosticsSnapshot::default()
            );
            pcm
        };

        let (open_left, open_right) = render(false);
        let (gated_left, gated_right) = render(true);
        for frame in 0..FRAMES {
            let phase = frame as f32;
            assert_eq!(
                (open_left[frame], open_right[frame]),
                ((phase + 17.0) / 8192.0, -(phase * 3.0 + 7.0) / 8192.0),
                "the attached device must sound without a clip at frame {frame}"
            );
        }
        for frame in 0..FRAMES {
            assert_eq!(
                (gated_left[frame], gated_right[frame]),
                (0.0, 0.0),
                "the initially gated track must be silent in its first parked callback at frame {frame}"
            );
        }
    }

    #[test]
    fn stock_gain_splices_into_a_rolling_send_return_without_interrupting_the_hosted_effect() {
        // The direct copy stays dry and the send carries half the signal.
        assert_rolling_stock_gain("return", |gain| 1.0 + 0.5 * gain);
    }

    #[test]
    fn stock_gain_splices_into_the_rolling_project_master_without_interrupting_the_hosted_effect() {
        // Both copies pass through the Master rack.
        assert_rolling_stock_gain("master", |gain| 1.5 * gain);
    }

    fn assert_rolling_stock_gain(strip_id: &str, mix_gain: impl Fn(f32) -> f32) {
        const RATE: f32 = 48_000.0;
        const BLOCK: usize = 8;
        const FRAMES: usize = 5 * BLOCK;
        const HOSTED_ID: usize = 1_007;

        let mut samples = TimelineSamplePool::default();
        samples.insert(
            "phase".to_string(),
            TimelineSample {
                left: (1..=FRAMES)
                    .map(|frame| frame as f32 / 8192.0)
                    .collect::<Vec<_>>()
                    .into(),
                right: (0..FRAMES)
                    .map(|frame| -((2 * frame + 1) as f32) / 8192.0)
                    .collect::<Vec<_>>()
                    .into(),
                sample_rate: RATE,
            },
        );
        let mut registry = GraphRegistry::default();
        let mut renderer = OfflineRenderer::new(RATE, 128);
        // Replace only the external plugin at its existing engine registration
        // seam. Mapping and the running scheduler still own its placement.
        renderer
            .push(GraphCommand::AddHostedPlugin(
                HOSTED_ID,
                Box::new(RunningHostedEffect::default()),
                MidiNoteStore::new(),
            ))
            .unwrap();
        let mut setup = hosted_plugin_strip(true, false);
        setup[0]["state"] = strip_state(1.0);
        let commands = setup.as_array_mut().unwrap();
        commands.insert(
            0,
            json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }),
        );
        commands.extend([
            json!({ "kind": "create-track-strip", "trackId": "master", "name": "Master",
                    "state": strip_state(1.0), "devices": [], "honorMuted": true,
                    "contributesAudio": false }),
            json!({ "kind": "create-bus-strip", "busId": "routed", "name": "Routed",
                    "state": strip_state(1.0), "devices": [], "honorMuted": true,
                    "contributesAudio": false }),
            json!({ "kind": "create-bus-strip", "busId": "return", "name": "Return",
                    "state": strip_state(1.0), "devices": [], "honorMuted": true,
                    "contributesAudio": false }),
            json!({ "kind": "set-track-output", "trackId": "lead",
                    "target": { "kind": "bus", "busId": "routed" } }),
            json!({ "kind": "set-track-output", "trackId": "routed",
                    "target": { "kind": "track", "trackId": "master" } }),
            json!({ "kind": "add-send", "trackId": "routed", "busId": "return",
                    "tap": "post-fader", "level": 0.5 }),
            json!({ "kind": "set-track-output", "trackId": "return",
                    "target": { "kind": "track", "trackId": "master" } }),
            json!({ "kind": "set-track-output", "trackId": "master", "target": { "kind": "master" } }),
            json!({ "kind": "schedule-clip", "playback": {
                        "trackId": "lead", "source": { "sourceId": "phase" },
                        "startTime": 0, "sourceOffsetSeconds": 0,
                        "durationSeconds": FRAMES as f64 / f64::from(RATE),
                        "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
                    } }),
        ]);
        let mapped = map_bound_batch(
            &batch(setup),
            &mut registry,
            &samples,
            RATE,
            &attached("inst-1", HOSTED_ID),
        )
        .expect("the clip, attached effect and send route must map before the edit");
        send_mapped(&mut renderer, mapped.ops);

        let stages = [
            ("before", None, 1.0),
            (
                "insert",
                Some(
                    json!({ "kind": "insert-device", "trackId": strip_id, "index": 0,
                    "device": { "id": "gain", "type": "builtin-gain", "bypassed": false,
                                "parameterValues": { "gain_db": 20 } } }),
                ),
                10.0,
            ),
            (
                "bypass",
                Some(json!({ "kind": "set-device-bypass", "trackId": strip_id,
                             "deviceId": "gain", "bypassed": true })),
                1.0,
            ),
            (
                "enable before removing",
                Some(json!({ "kind": "set-device-bypass", "trackId": strip_id,
                             "deviceId": "gain", "bypassed": false })),
                10.0,
            ),
            (
                "remove",
                Some(json!({ "kind": "remove-device", "trackId": strip_id, "deviceId": "gain" })),
                1.0,
            ),
        ];
        for (index, (stage, command, gain)) in stages.into_iter().enumerate() {
            if let Some(command) = command {
                admit_and_send(&mut registry, &mut renderer, json!([command]), &samples)
                    .unwrap_or_else(|reason| panic!("{stage} must map: {reason}"));
            }
            let (left, right) = renderer.render(BLOCK);
            let position = renderer.transport_position();
            assert!(position.playing, "{stage}");
            assert_eq!(
                position.playhead_frame,
                ((index + 1) * BLOCK) as u64,
                "{stage}"
            );
            assert_eq!(renderer.master_summing_depth(), 0, "{stage}");
            let mix = mix_gain(gain);
            for offset in 0..BLOCK {
                let frame = (index * BLOCK + offset) as f32;
                assert_eq!(
                    left[offset],
                    (2.0 * frame + 18.0) / 8192.0 * mix,
                    "{stage} left frame {frame}"
                );
                assert_eq!(
                    right[offset],
                    -(5.0 * frame + 8.0) / 8192.0 * mix,
                    "{stage} right frame {frame}"
                );
            }
        }
        assert_eq!(
            renderer.timeline_diagnostics(),
            TimelineRtDiagnosticsSnapshot::default()
        );
    }

    #[test]
    fn stock_filter_saved_and_rolling_writes_change_pcm_after_an_attached_effect() {
        const RATE: f32 = 48_000.0;
        const BLOCK: usize = 4;
        const HOSTED_ID: usize = 1_007;
        let time = |frame: usize| frame as f64 / f64::from(RATE);

        let mut samples = TimelineSamplePool::default();
        samples.insert(
            "pattern".to_string(),
            TimelineSample {
                left: vec![
                    0.625, 0.0, 0.0, 0.0, 0.25, 0.0, 0.0, 0.0, 0.5, 0.0, 0.0, 0.0, 0.0, 0.25, 0.0,
                    0.0,
                ]
                .into(),
                right: vec![
                    -0.25, 0.125, 0.0, 0.0, 0.0, 0.0, 0.0, -0.25, 0.125, 0.0, 0.0, 0.0, 0.125, 0.0,
                    0.25, 0.0,
                ]
                .into(),
                sample_rate: RATE,
            },
        );
        let mut registry = GraphRegistry::default();
        let mut renderer = OfflineRenderer::new(RATE, 128);
        renderer
            .push(GraphCommand::AddHostedPlugin(
                HOSTED_ID,
                Box::new(HardClipPlugin),
                MidiNoteStore::new(),
            ))
            .unwrap();
        let mut setup = hosted_plugin_strip(true, false);
        setup[0]["state"] = strip_state(1.0);
        setup[0]["devices"].as_array_mut().unwrap().push(json!({
            "id": "filter", "type": "builtin-filter", "bypassed": false,
            "parameterValues": { "cutoff_hz": 6000, "resonance": f64::MAX, "filter_type": 0.5 }
        }));
        setup.as_array_mut().unwrap().extend([
            json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }),
            json!({ "kind": "schedule-clip", "playback": {
                "trackId": "lead", "source": { "sourceId": "pattern" },
                "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": time(4 * BLOCK),
                "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
            } }),
        ]);
        let mapped = map_bound_batch(
            &batch(setup),
            &mut registry,
            &samples,
            RATE,
            &attached("inst-1", HOSTED_ID),
        )
        .expect("the saved Filter and attached effect must map as one rack");
        assert_eq!(mapped.reports[0].device_ids, ["d-plugin", "filter"]);
        send_mapped(&mut renderer, mapped.ops);

        // Independent Web Audio recurrence on the clipped inputs: saved
        // 6 kHz highpass (+20 dB), immediate 16 kHz bandpass (Q=20), then
        // cutoff at frame 9 and resonance at frame 14. Built-in writes land
        // at the head of the render span that reaches the stamp.
        let expected_left = [
            0.370_982_8,
            -0.235_232_41,
            -0.295_972_23,
            -0.185_107_7,
            0.469_910_74,
            -0.282_690_32,
            -0.178_592_58,
            0.445_516_74,
            0.616_634_9,
            0.176_933_18,
            -0.426_852_35,
            -0.587_240_7,
            -0.376_860_3,
            -0.234_499_96,
            -0.279_447_85,
            -0.402_034_37,
        ];
        let expected_right = [
            -0.206_101_55,
            0.233_735_46,
            0.099_086_68,
            0.020_623_103,
            -0.115_073_085,
            0.092_885_46,
            0.019_278_826,
            -0.113_116_86,
            -0.126_532_45,
            -0.010_230_485,
            0.108_506_89,
            0.116_004_31,
            0.191_104_62,
            0.108_330_2,
            0.241_269_81,
            0.112_947_23,
        ];
        let step = |parameter: &str, frame: usize, value: f64| {
            json!({ "kind": "write-device-parameter",
                "target": { "kind": "device-parameter", "trackId": "lead", "deviceId": "filter",
                            "parameterId": parameter },
                "write": { "shape": "step", "time": time(frame), "value": value }
            })
        };
        let stages = [
            None,
            Some(json!([
                {
                    "kind": "set-device-parameters", "trackId": "lead", "deviceId": "filter",
                    "values": { "cutoff_hz": 16_000, "filter_type": 1.5 }
                },
                step("cutoff_hz", 9, 8_000.0),
                step("resonance", 14, -f64::MAX)
            ])),
            None,
            None,
        ];
        for (block, commands) in stages.into_iter().enumerate() {
            if let Some(commands) = commands {
                admit_and_send(&mut registry, &mut renderer, commands, &samples).unwrap();
            }
            let (left, right) = renderer.render(BLOCK);
            assert_eq!(
                renderer.transport_position().playhead_frame,
                ((block + 1) * BLOCK) as u64
            );
            for (offset, (left, right)) in left.into_iter().zip(right).enumerate() {
                let frame = block * BLOCK + offset;
                assert!(
                    (left - expected_left[frame]).abs() < 1e-6,
                    "left frame {frame}: {left}"
                );
                assert!(
                    (right - expected_right[frame]).abs() < 1e-6,
                    "right frame {frame}: {right}"
                );
            }
        }
        assert_eq!(
            renderer.timeline_diagnostics(),
            TimelineRtDiagnosticsSnapshot::default()
        );
        let refusal = admit_and_send(
            &mut registry,
            &mut renderer,
            json!([step("filter_type", 16, 0.0)]),
            &samples,
        )
        .expect_err("Filter Type is not automatable");
        assert!(refusal.contains("filter_type"), "{refusal}");
    }

    #[test]
    fn offline_stock_eq_and_hosted_effect_render_in_rack_order() {
        const HOSTED_ID: usize = 1_007;
        let state = state_attaching("inst-1", HOSTED_ID, DeviceKind::Effect);
        let mut samples = TimelineSamplePool::default();
        samples.insert(
            "impulse".to_string(),
            TimelineSample {
                left: vec![0.5, 0.0].into(),
                right: vec![-0.25, 0.0].into(),
                sample_rate: 48_000.0,
            },
        );
        let render = |eq_first: bool, bypassed: bool| {
            let mut commands = hosted_plugin_strip(true, false);
            commands[0]["state"] = strip_state(1.0);
            commands[0]["devices"].as_array_mut().unwrap().insert(
                usize::from(!eq_first),
                json!({
                    "id": "d-eq", "type": "builtin-eq", "bypassed": bypassed,
                    "parameterValues": { "high_gain": 12 }
                }),
            );
            commands.as_array_mut().unwrap().push(json!({
                "kind": "schedule-clip",
                "playback": {
                    "trackId": "lead",
                    "source": { "sourceId": "impulse" },
                    "startTime": 0,
                    "sourceOffsetSeconds": 0,
                    "durationSeconds": 2.0 / 48_000.0,
                    "playbackRate": 1,
                    "gain": 1,
                    "fade": { "microFadeSeconds": 0 }
                }
            }));
            let mut hosted = HostedInstances::offline(&state).unwrap();
            let mut ops = map_offline_batch(
                &batch(commands),
                &samples,
                &mut LevainBankStore::default(),
                48_000.0,
                &mut hosted,
            )
            .expect("the attached plugin and stock EQ map together");
            assert_eq!(hosted.bound().len(), 1);
            assert_eq!(hosted.bound()[0].engine_plugin_id, HOSTED_ID);

            // Substitute a deterministic nonlinear plugin at the scheduler's
            // existing hosted registration seam, after real offline mapping.
            ops.insert(
                0,
                GraphCommand::AddHostedPlugin(
                    HOSTED_ID,
                    Box::new(HardClipPlugin),
                    MidiNoteStore::new(),
                ),
            );
            render_offline_ops(
                ops,
                2,
                OfflineRenderHead::MasterCompensationTrimmed,
                48_000.0,
                None,
                &InFlightRender::uncancellable(),
            )
            .unwrap()
        };

        let (eq_first_left, eq_first_right) = render(true, false);
        let (hosted_first_left, hosted_first_right) = render(false, false);
        let (bypassed_left, bypassed_right) = render(false, true);

        // First coefficient of an 8 kHz, Q=1 peaking filter with +12 dB gain.
        let a = 10.0_f32.powf(12.0 / 40.0);
        let alpha = (std::f32::consts::TAU * 8_000.0 / 48_000.0).sin() / 2.0;
        let b0 = (1.0 + alpha * a) / (1.0 + alpha / a);
        assert_eq!(eq_first_left[0], 0.45, "the later plugin clips the boost");
        assert!((hosted_first_left[0] - 0.45 * b0).abs() < 1e-6);
        assert!((eq_first_right[0] - -0.25 * b0).abs() < 1e-6);
        assert_eq!(hosted_first_right, eq_first_right);
        assert_eq!(bypassed_left, vec![0.45, 0.0]);
        assert_eq!(bypassed_right, vec![-0.25, 0.0]);
    }

    /// The offline law's refusal side: an instance the engine does not hold
    /// still refuses a sounding strip, by device and instance name.
    #[test]
    fn an_offline_render_refuses_an_unattached_instance_by_name() {
        let Err(unattached) = map_offline_against(
            &batch(hosted_plugin_strip(true, false)),
            &AppState::default(),
        ) else {
            panic!("an instance the engine does not hold has nothing to rebuild");
        };
        assert!(
            unattached.contains("'d-plugin'") && unattached.contains("not attached to the engine"),
            "{unattached}"
        );
    }

    /// An attached hosted instrument is admitted exactly as an effect is: on a
    /// sounding strip it binds under the live instance's engine plugin id as a
    /// generator, and on a silent strip nothing is bound for it.
    #[test]
    fn an_offline_render_binds_an_attached_instrument_on_a_sounding_strip_only() {
        let state = state_attaching("inst-1", 1_007, DeviceKind::Generator);

        let Ok((_, bound)) = map_offline_against(&batch(hosted_plugin_strip(true, false)), &state)
        else {
            panic!("an attached instrument on a sounding strip is admitted");
        };
        assert_eq!(bound.len(), 1);
        assert_eq!(bound[0].engine_plugin_id, 1_007);
        assert_eq!(bound[0].chain_kind, DeviceKind::Generator);

        let Ok((_, silent)) =
            map_offline_against(&batch(hosted_plugin_strip(false, false)), &state)
        else {
            panic!("an instrument on a silent strip is omitted, not refused");
        };
        assert!(silent.is_empty(), "no instance is built for silence");
    }

    /// The offline law's admission side: an attached effect on a sounding
    /// strip is spliced under the live instance's own engine plugin id and
    /// reported bound; the same device on a silent strip is omitted, and
    /// nothing is bound for it, so no instance is built for silence.
    #[test]
    fn an_offline_render_binds_an_attached_effect_on_a_sounding_strip_only() {
        let state = state_attaching("inst-1", 1_007, DeviceKind::Effect);

        let Ok((ops, bound)) =
            map_offline_against(&batch(hosted_plugin_strip(true, false)), &state)
        else {
            panic!("an attached effect on a sounding strip is admitted");
        };
        assert_eq!(inserted_effect_ids(&ops), vec![1_007]);
        assert_eq!(
            bound,
            vec![BoundHostedInstance {
                instance_id: "inst-1".to_string(),
                device_id: "d-plugin".to_string(),
                plugin_name: "Pro-Q Fixture".to_string(),
                engine_plugin_id: 1_007,
                chain_kind: DeviceKind::Effect,
                live_runtime: Arc::downgrade(
                    &state.engine_plugins.lock().unwrap()["inst-1"].runtime
                ),
            }]
        );

        let Ok((ops, bound)) =
            map_offline_against(&batch(hosted_plugin_strip(false, false)), &state)
        else {
            panic!("a silent strip omits the device");
        };
        assert!(inserted_effect_ids(&ops).is_empty());
        assert!(bound.is_empty(), "no instance is built for a silent strip");
    }

    /// One decision for both offline seams: the probe `map_graph_batch`
    /// admits and refuses exactly the hosted devices the render's mapping
    /// does, with the same reason. Mutation: map the probe against an empty
    /// lookup again — the attached rows diverge.
    #[test]
    fn the_offline_probe_admits_and_refuses_exactly_what_the_render_maps() {
        let cases = [
            (hosted_plugin_strip(true, false), AppState::default()),
            (
                hosted_plugin_strip(true, false),
                state_attaching("inst-1", 1_007, DeviceKind::Effect),
            ),
            (
                hosted_plugin_strip(false, false),
                state_attaching("inst-1", 1_007, DeviceKind::Effect),
            ),
            (
                hosted_plugin_strip(true, false),
                state_attaching("inst-1", 1_007, DeviceKind::Generator),
            ),
        ];
        let mut admitted = 0;
        for (commands, state) in cases {
            let render = map_offline_against(&batch(commands.clone()), &state).map(|_| ());
            let probe = block_on_test(map_graph_batch(
                json!([]),
                json!({ "schemaVersion": 1, "commands": commands }),
                48_000.0,
                None,
                &state,
            ))
            .expect("the probe answers");
            let probe = match probe["acceptance"].as_str() {
                Some("accepted") => Ok(()),
                _ => Err(probe["reason"].as_str().unwrap_or_default().to_string()),
            };
            assert_eq!(probe, render, "the probe and the render decide alike");
            admitted += usize::from(probe.is_ok());
        }
        assert_eq!(
            admitted, 3,
            "the attached effect, its silent strip and the attached instrument map"
        );
    }

    /// A strip carrying one bound hosted plugin, ready to be written at.
    fn registry_holding_a_bound_hosted_plugin() -> GraphRegistry {
        let mut registry = GraphRegistry::default();
        map_bound_batch(
            &batch(hosted_plugin_strip(true, false)),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached("inst-1", 1_007),
        )
        .expect("the strip binds");
        registry
    }

    fn hosted_parameter_write(parameter_id: &str) -> GraphBatchPayload {
        batch(json!([{
            "kind": "write-device-parameter",
            "target": { "kind": "device-parameter", "trackId": "lead",
                        "deviceId": "d-plugin", "parameterId": parameter_id },
            "write": { "shape": "step", "value": 0.5, "time": 1.0 }
        }]))
    }

    fn device_param_stamps(ops: &[GraphCommand]) -> Vec<(usize, DeviceParamTarget, f64, u64)> {
        ops.iter()
            .filter_map(|op| match op {
                GraphCommand::AutomateDeviceParam {
                    effect_id,
                    param,
                    value,
                    at_frame,
                } => Some((*effect_id, *param, *value, *at_frame)),
                _ => None,
            })
            .collect()
    }

    /// A hosted plugin's parameters are the plugin's own numeric ids, opaque to
    /// this module — so the mapper carries the id through rather than resolving
    /// it, and charges the same per-device window a built-in's stamp takes. An
    /// uncharged stamp would overrun the engine's fixed queue and be dropped
    /// render-side with nothing but a counter.
    #[test]
    fn a_hosted_parameter_write_maps_to_a_hosted_stamp() {
        let mut registry = registry_holding_a_bound_hosted_plugin();

        let mapped = map_bound_batch(
            &hosted_parameter_write("42"),
            &mut registry,
            &sample_pool(),
            48_000.0,
            &attached("inst-1", 1_007),
        )
        .expect("a hosted plugin parameter is the graph's to stamp");

        assert_eq!(
            device_param_stamps(&mapped.ops),
            vec![(1_007, DeviceParamTarget::Hosted { id: 42 }, 0.5, 48_000)]
        );
        assert_eq!(
            registry.device_param_pending.get(&1_007).map(Vec::len),
            Some(1),
            "the stamp is charged against the device's pending window"
        );
    }

    /// Nothing here can check that the plugin exposes a given id, but it can
    /// check that the string is an id at all. A built-in's name, or a number
    /// past `u32`, would otherwise reach the audio thread as a stamp no plugin
    /// can resolve — a write the producer believes landed and the mix never
    /// heard.
    #[test]
    fn a_hosted_parameter_write_refuses_a_non_numeric_id() {
        for parameter_id in ["shift_semitones", "4294967296"] {
            let mut registry = registry_holding_a_bound_hosted_plugin();

            let refusal = map_bound_batch(
                &hosted_parameter_write(parameter_id),
                &mut registry,
                &sample_pool(),
                48_000.0,
                &attached("inst-1", 1_007),
            )
            .expect_err("a string that is not a parameter id must refuse");

            assert!(
                refusal.contains(parameter_id) && refusal.contains("hosted plugin parameter id"),
                "the refusal names the parameter and what it is not, got: {refusal}"
            );
        }
    }

    /// The built-in keeps its closed vocabulary. A device-parameter write at a
    /// knead device still resolves through `DeviceParam::from_name`, so the
    /// named and addressed paths cannot drift, and it must not fall into the
    /// hosted branch — where `shift_semitones` is only a string that fails to
    /// parse.
    #[test]
    fn a_knead_parameter_write_still_maps_to_the_builtin() {
        let mut registry = GraphRegistry::default();
        map_unbound_batch(
            &batch(json!([{
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Lead",
                "state": strip_state(1.0),
                "devices": [
                    { "id": "d-knead", "name": "Knead", "type": "knead", "bypassed": false,
                      "parameterValues": {} }
                ],
                "honorMuted": true,
                "contributesAudio": true
            }])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("a knead device has a native body");

        let mapped = map_unbound_batch(
            &batch(json!([{
                "kind": "write-device-parameter",
                "target": { "kind": "device-parameter", "trackId": "t1",
                            "deviceId": "d-knead", "parameterId": "shift_semitones" },
                "write": { "shape": "step", "value": 0.5, "time": 1.0 }
            }])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("a knead parameter is written through the graph");

        let stamps = device_param_stamps(&mapped.ops);
        assert_eq!(stamps.len(), 1);
        assert_eq!(
            (stamps[0].1, stamps[0].2, stamps[0].3),
            (
                DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones),
                0.5,
                48_000
            )
        );
    }

    /// The batch sizes rings that live as long as the process, so its length is
    /// bounded by what a project can hold rather than by what a caller sends.
    #[test]
    fn a_batch_past_the_command_ceiling_refuses_whole() {
        let samples = sample_pool();
        let commands: Vec<Value> = (0..=MAX_BATCH_COMMANDS)
            .map(|_| json!({ "kind": "set-transport", "playing": false, "positionSeconds": 0 }))
            .collect();

        let refusal = map_unbound_batch(
            &batch(json!(commands)),
            &mut GraphRegistry::default(),
            &samples,
            48_000.0,
        )
        .expect_err("a batch past the ceiling must refuse");
        assert!(
            refusal.contains("past the ceiling"),
            "the refusal names the ceiling, got: {refusal}"
        );
    }

    /// The ceiling is a ceiling, not a limit one command below it. The refusal
    /// above holds identically whether the guard reads `>` or `>=`, so without
    /// this the bound could silently tighten and reject the largest batch a
    /// full project is entitled to send.
    #[test]
    fn a_batch_exactly_at_the_command_ceiling_maps() {
        let samples = sample_pool();
        let commands: Vec<Value> = (0..MAX_BATCH_COMMANDS)
            .map(|_| json!({ "kind": "set-transport", "playing": false, "positionSeconds": 0 }))
            .collect();

        let mapped = map_unbound_batch(
            &batch(json!(commands)),
            &mut GraphRegistry::default(),
            &samples,
            48_000.0,
        )
        .expect("a batch exactly at the ceiling must map");
        assert!(
            mapped.ops.len() >= MAX_BATCH_COMMANDS,
            "every admitted command owes at least its own op, got {}",
            mapped.ops.len()
        );
    }

    /// A maximal honest batch also carries mixer and device automation — one
    /// queue fill of `write-parameter` / `write-device-parameter` per strip
    /// target — so the ceiling is that product, not topology commands alone.
    #[test]
    fn max_batch_commands_includes_one_automation_fill_per_strip() {
        let topology = 2 + MAX_TRACK_SENDS + MAX_TRACK_DEVICES + MAX_TRACK_CLIPS;
        let automation = (4 + MAX_TRACK_SENDS) * AUTOMATION_QUEUE_CAPACITY
            + MAX_TRACK_DEVICES * DEVICE_PARAM_QUEUE_CAPACITY;
        assert_eq!(
            MAX_BATCH_COMMANDS,
            (MAX_TIMELINE_TRACKS + MAX_TIMELINE_BUSES) * (topology + automation)
        );
    }

    /// Session-replay concatenation packs already-accepted history into one
    /// `GraphBatchPayload`. Each original batch can sit under the ceiling
    /// while the concatenated prior does not — that is a transport fault for
    /// commands the process already took. Chunking the replay under the
    /// per-batch ceiling maps them; raising the ceiling to cover all history
    /// would unbounded-size the process-lifetime rings.
    #[test]
    fn map_graph_batch_replays_a_prior_past_the_command_ceiling() {
        let state = AppState::default();
        let transport = json!({ "kind": "set-transport", "playing": false, "positionSeconds": 0 });
        let strip_id = "t-remainder";
        let mut prior: Vec<Value> = (0..MAX_BATCH_COMMANDS).map(|_| transport.clone()).collect();
        prior.push(track_strip(strip_id));

        let result = block_on_test(map_graph_batch(
            json!(prior),
            json!({ "schemaVersion": 1, "commands": [fader_step(strip_id)] }),
            48_000.0,
            None,
            &state,
        ))
        .expect("a prior one command past the ceiling must still replay");

        assert_eq!(result["acceptance"], "accepted", "got: {result}");
        assert_eq!(result["application"], "applied", "got: {result}");
    }

    /// The engine bootstrap must not run under the engine mutex: it waits on a
    /// device stream, and the quit cascade claims that same mutex on the JS
    /// thread, where waiting stops the force-exit timer from ever firing.
    #[test]
    fn a_slot_is_filled_without_holding_its_lock_across_the_construction() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let slot: Mutex<Option<&'static str>> = Mutex::new(None);
        let free_during_construction = AtomicBool::new(false);

        let filled = start_into_empty_slot(&slot, || -> Result<&'static str, String> {
            // From another thread, because a same-thread `try_lock` against a
            // lock this thread holds has no defined answer. A held lock fails
            // this claim, which is the whole assertion.
            std::thread::scope(|scope| {
                scope.spawn(|| {
                    free_during_construction.store(slot.try_lock().is_ok(), Ordering::SeqCst);
                });
            });
            Ok("engine")
        });

        assert!(filled.is_ok(), "an empty slot should fill");
        assert!(
            free_during_construction.load(Ordering::SeqCst),
            "the slot's lock must be free while its value is being constructed"
        );
        assert_eq!(
            *slot.lock().expect("the slot is not poisoned"),
            Some("engine")
        );
    }

    /// Single boot is a property of the install, not of a caller's own
    /// serialization: a full slot never constructs a second value.
    #[test]
    fn a_full_slot_is_never_constructed_into() {
        let slot: Mutex<Option<&'static str>> = Mutex::new(Some("already running"));

        let filled = start_into_empty_slot(&slot, || -> Result<&'static str, String> {
            panic!("a full slot must not construct a second value")
        });

        assert!(filled.is_ok());
        assert_eq!(
            *slot.lock().expect("the slot is not poisoned"),
            Some("already running")
        );
    }

    /// A contributing strip carrying one device of the named type, spelled the
    /// way a project spells a built-in.
    fn strip_with_device(device_id: &str, device_type: &str, parameter_values: Value) -> Value {
        json!([{
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "Lead",
            "state": strip_state(1.0),
            "devices": [ { "id": device_id, "type": device_type, "bypassed": false,
                           "parameterValues": parameter_values } ],
            "honorMuted": true,
            "contributesAudio": true
        }])
    }

    #[test]
    fn stock_eq_refuses_an_unknown_patch_parameter_naming_the_device() {
        let refusal = map_unbound_batch(
            &batch(strip_with_device(
                "d-eq",
                "builtin-eq",
                json!({ "other_gain": 3 }),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("stock EQ rejects names outside its vocabulary");
        assert!(
            refusal.contains("device 'd-eq' has no stock EQ parameter 'other_gain'"),
            "{refusal}"
        );
    }

    #[test]
    fn stock_delay_and_bitcrusher_refuse_unknown_patch_parameters_naming_the_device() {
        for (device_type, foreign_name) in
            [("builtin-delay", "bits"), ("builtin-bitcrusher", "time_ms")]
        {
            let refusal = map_unbound_batch(
                &batch(strip_with_device(
                    "d-stock",
                    device_type,
                    json!({ (foreign_name): 3 }),
                )),
                &mut GraphRegistry::default(),
                &sample_pool(),
                48_000.0,
            )
            .expect_err("the stock device rejects keys belonging to another device");
            assert!(
                refusal.contains(&format!(
                    "device 'd-stock' has no stock parameter '{foreign_name}'"
                )),
                "{refusal}"
            );
        }
    }

    #[test]
    fn stock_modulation_renders_saved_values_and_a_rolling_depth_write() {
        const RATE: f32 = 48_000.0;
        const BLOCK: usize = 1_200;
        let samples = sample_pool();
        let cases = [
            ("builtin-tremolo", 20, (0.75, 0.75), BLOCK / 2, (0.0, 0.0)),
            ("builtin-autopan", 10, (0.5625, 0.4375), 0, (0.75, 0.25)),
        ];
        for (device_type, rate, first, at, next) in cases {
            let mut commands = strip_with_device(
                "d-mod",
                device_type,
                json!({ "rate_hz": rate, "depth": 0.5, "shape": 1 }),
            );
            commands.as_array_mut().unwrap().extend([
                json!({ "kind": "schedule-clip", "playback": {
                    "trackId": "t1", "source": { "sourceId": "source-a" },
                    "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.1,
                    "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 } } }),
                json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }),
            ]);
            let mut registry = GraphRegistry::default();
            let mut renderer = OfflineRenderer::new(RATE, BLOCK);
            admit_and_send(&mut registry, &mut renderer, commands, &samples).unwrap();
            let (left, right) = renderer.render(BLOCK);
            assert_eq!((left[BLOCK / 2], right[BLOCK / 2]), first, "{device_type}");
            admit_and_send(
                &mut registry,
                &mut renderer,
                json!([{ "kind": "set-device-parameters", "trackId": "t1", "deviceId": "d-mod",
                        "values": { "depth": 1 } }]),
                &samples,
            )
            .unwrap();
            let (left, right) = renderer.render(BLOCK);
            assert!((left[at] - next.0).abs() < 1e-5, "{device_type} left");
            assert!((right[at] - next.1).abs() < 1e-5, "{device_type} right");
            assert!(renderer.transport_position().playing, "{device_type}");
        }
    }

    #[test]
    fn stock_gain_refuses_an_unknown_patch_parameter_naming_the_device() {
        let refusal = map_unbound_batch(
            &batch(strip_with_device(
                "d-gain",
                "builtin-gain",
                json!({ "level": 3 }),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("stock Gain rejects names outside its vocabulary");
        assert!(
            refusal.contains("device 'd-gain' has no stock Gain parameter 'level'"),
            "{refusal}"
        );
    }

    fn solo_return_commands(send_level: f32, solo_gated: bool) -> Value {
        let mut commands = strip_with_device("gain", "builtin-gain", json!({}));
        let return_state = json!({
            "gain": 1, "pan": 50, "muted": false, "soloGated": solo_gated, "vcaMultiplier": 1
        });
        commands.as_array_mut().unwrap().extend([
            json!({ "kind": "create-track-strip", "trackId": "master", "name": "Master",
                "state": strip_state(1.0), "devices": [], "honorMuted": true,
                "contributesAudio": false }),
            json!({ "kind": "create-bus-strip", "busId": "return", "name": "Return",
                "state": return_state, "devices": [], "honorMuted": true,
                "contributesAudio": false }),
            json!({ "kind": "set-track-output", "trackId": "t1",
                "target": { "kind": "track", "trackId": "master" } }),
            json!({ "kind": "set-track-output", "trackId": "return",
                "target": { "kind": "track", "trackId": "master" } }),
            json!({ "kind": "set-track-output", "trackId": "master",
                "target": { "kind": "master" } }),
            json!({ "kind": "add-send", "trackId": "t1", "busId": "return",
                "tap": "post-fader", "level": send_level }),
            json!({ "kind": "schedule-clip", "playback": {
                "trackId": "t1", "source": { "sourceId": "source-a" },
                "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.2,
                "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
            } }),
        ]);
        commands
    }

    #[test]
    fn a_rolling_return_preserves_its_gate_until_its_strip_is_recreated() {
        const RATE: f32 = 48_000.0;
        const SETTLE: usize = 4_096;
        const DRY: (f32, f32) = (0.5, 0.5);
        const OPEN: (f32, f32) = (0.5, 1.0);

        let samples = sample_pool();
        let mut registry = GraphRegistry::default();
        let mut renderer = OfflineRenderer::new(RATE, 128);
        let rebuild = |registry: &mut GraphRegistry, renderer: &mut OfflineRenderer, solo_gated| {
            let mapped = map_unbound_batch(
                &replacing_batch(solo_return_commands(0.5, solo_gated)),
                registry,
                &samples,
                RATE,
            )
            .expect("the replacement return topology must map");
            assert_eq!(
                seek_count(&mapped.ops),
                0,
                "replacing topology never locates"
            );
            send_mapped(renderer, mapped.ops);
            registry.strips["return"].native_id
        };
        let sample = |renderer: &mut OfflineRenderer| {
            let (left, right) = renderer.render(1);
            (left[0], right[0])
        };
        let gate_write = |value| {
            json!([{"kind": "write-parameter",
                "target": {"kind": "track-solo-gate", "trackId": "return"},
                "write": {"shape": "step", "time": 0, "value": value}
            }])
        };

        let first_bus = rebuild(&mut registry, &mut renderer, false);
        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([{"kind": "set-transport", "playing": true, "positionSeconds": 0, "locate": false}]),
            &samples,
        )
        .unwrap();
        assert_eq!(sample(&mut renderer), OPEN);
        admit_and_send(&mut registry, &mut renderer, gate_write(0), &samples).unwrap();
        assert_eq!(sample(&mut renderer), OPEN, "closing holds the old edge");
        let closing = sample(&mut renderer);
        assert_eq!(closing.0, DRY.0);
        assert!(closing.1 > DRY.1 && closing.1 < OPEN.1, "{closing:?}");

        let before_update = renderer.transport_position().playhead_frame;
        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([{"kind": "set-master-gain", "gain": 1.0}]),
            &samples,
        )
        .unwrap();
        assert_eq!(registry.strips["return"].native_id, first_bus);
        let closing_after_update = sample(&mut renderer);
        // The next frame follows the existing 5 ms decay, including across this fence.
        let expected = DRY.1 + (closing.1 - DRY.1) * (-1.0 / (RATE * 0.005)).exp();
        assert_eq!(closing_after_update.0, DRY.0);
        assert!((closing_after_update.1 - expected).abs() < 1e-6);
        assert_eq!(
            renderer.transport_position().playhead_frame,
            before_update + 1
        );
        renderer.render(SETTLE);
        assert_eq!(
            sample(&mut renderer),
            DRY,
            "the closed return settles exactly"
        );

        let before_rebuild = renderer.transport_position().playhead_frame;
        let reopened_bus = rebuild(&mut registry, &mut renderer, false);
        assert_ne!(reopened_bus, first_bus);
        assert_eq!(
            sample(&mut renderer),
            OPEN,
            "a recreated open return sounds immediately"
        );
        let closed_bus = rebuild(&mut registry, &mut renderer, true);
        assert_ne!(closed_bus, reopened_bus);
        let recreated_closed = sample(&mut renderer);
        let position = renderer.transport_position();
        assert!(position.playing);
        assert_eq!(position.playhead_frame, before_rebuild + 2);
        assert_eq!(
            recreated_closed, DRY,
            "the recreated closed return must be dry on its first frame"
        );

        admit_and_send(&mut registry, &mut renderer, gate_write(1), &samples).unwrap();
        assert_eq!(sample(&mut renderer), DRY, "reopening holds the old edge");
        let opening = sample(&mut renderer);
        assert_eq!(opening.0, DRY.0);
        assert!(opening.1 > DRY.1 && opening.1 < OPEN.1, "{opening:?}");
        renderer.render(SETTLE);
        assert_eq!(
            sample(&mut renderer),
            OPEN,
            "the reopened return settles exactly"
        );
        assert_eq!(
            renderer.timeline_diagnostics(),
            TimelineRtDiagnosticsSnapshot::default()
        );
    }

    #[test]
    fn an_initially_solo_gated_return_is_silent_from_engine_frame_zero() {
        use daw_engine::offline::OFFLINE_BLOCK_FRAMES;
        use daw_engine::timeline::SendTap;

        const RATE: f32 = 48_000.0;
        const FRAMES: usize = 16 * OFFLINE_BLOCK_FRAMES;
        let samples = sample_pool();

        let render = |name: &str, send_level: f32, solo_gated: bool| {
            let ops = map_offline_batch(
                &batch(solo_return_commands(send_level, solo_gated)),
                &samples,
                &mut LevainBankStore::default(),
                RATE,
                &mut HostedInstances::default(),
            )
            .unwrap_or_else(|refusal| panic!("{name} must map offline: {refusal}"));
            let bus = ops
                .iter()
                .find_map(|op| match op {
                    GraphCommand::AddBus(bus) => Some(bus),
                    _ => None,
                })
                .expect("the return must be created");
            let mapped_gate = ops
                .iter()
                .rev()
                .find_map(|op| match op {
                    GraphCommand::SetBusSoloGate(id, gated) if *id == bus.id() => Some(*gated),
                    _ => None,
                })
                .unwrap_or_else(|| bus.is_solo_gated());
            assert_eq!(
                mapped_gate, solo_gated,
                "{name} must map the requested solo gate"
            );
            assert!(
                ops.iter().any(|op| matches!(
                    op,
                    GraphCommand::AddSend { bus_id, tap: SendTap::PostFader, level, .. }
                        if *bus_id == bus.id() && *level == send_level
                )),
                "{name} must map the matched post-fader send"
            );

            let (left, right) = render_offline_ops(
                ops,
                FRAMES,
                OfflineRenderHead::EngineFrameZero,
                RATE,
                None,
                &InFlightRender::uncancellable(),
            )
            .unwrap_or_else(|refusal| panic!("{name} must render offline: {refusal}"));
            assert_eq!((left.len(), right.len()), (FRAMES, FRAMES), "{name}");
            (left, right)
        };

        let (dry_left, dry_right) = render("dry control", 0.0, true);
        let (gated_left, gated_right) = render("gated return", 0.5, true);
        let (safe_left, safe_right) = render("Solo Safe return", 0.5, false);

        for frame in 0..FRAMES {
            let dry = (dry_left[frame], dry_right[frame]);
            let solo_safe = (safe_left[frame], safe_right[frame]);
            assert_eq!(dry, (0.5, 0.5), "dry must sound at frame {frame}");
            // At hard right, the panner sums both send channels on the right.
            // Its f32 cosine retains rounding error on the left at pi/2.
            assert!(
                (solo_safe.0 - dry.0).abs() <= f32::EPSILON && solo_safe.1 == 1.0,
                "Solo Safe return must add 0.5 on the right at frame {frame}: {solo_safe:?}"
            );
        }
        for frame in 0..FRAMES {
            let dry = (dry_left[frame], dry_right[frame]);
            let gated = (gated_left[frame], gated_right[frame]);
            // A fully closed return adds exact zero to the unchanged dry path.
            assert_eq!(
                gated, dry,
                "solo-gated return must match dry at frame {frame}"
            );
        }
    }

    #[test]
    fn stock_gain_applies_default_saved_immediate_and_stamped_db_values_offline() {
        use daw_engine::offline::OFFLINE_BLOCK_FRAMES;

        const RATE: f32 = 48_000.0;
        let after_stamp = OFFLINE_BLOCK_FRAMES + 2;
        let ceiling = 0.5 * 10.0_f32.powf(24.0 / 20.0);
        let cases = [
            ("unity default", json!({}), None, 0.5, 0.5),
            (
                "saved ceiling",
                json!({ "gain_db": f64::MAX }),
                None,
                ceiling,
                ceiling,
            ),
            (
                "immediate floor",
                json!({}),
                Some(
                    json!({ "kind": "set-device-parameters", "trackId": "t1", "deviceId": "d-gain",
                             "values": { "gain_db": -f64::MAX } }),
                ),
                0.0005,
                0.0005,
            ),
            (
                "stamped ceiling at the next render block",
                json!({ "gain_db": -20 }),
                Some(json!({ "kind": "write-device-parameter",
                    "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d-gain",
                                "parameterId": "gain_db" },
                    "write": { "shape": "step", "time": OFFLINE_BLOCK_FRAMES as f64 / f64::from(RATE),
                               "value": f64::MAX }
                })),
                0.05,
                ceiling,
            ),
        ];
        let samples = sample_pool();
        for (route, patch, write, first_block, next_block) in cases {
            let mut commands = strip_with_device("d-gain", "builtin-gain", patch);
            let commands_list = commands.as_array_mut().unwrap();
            commands_list.extend(write);
            commands_list.push(json!({
                "kind": "schedule-clip",
                "playback": {
                    "trackId": "t1", "source": { "sourceId": "source-a" },
                    "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.1,
                    "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
                }
            }));
            let ops = map_offline_batch(
                &batch(commands),
                &samples,
                &mut LevainBankStore::default(),
                RATE,
                &mut HostedInstances::default(),
            )
            .unwrap_or_else(|refusal| panic!("{route} must map offline: {refusal}"));
            let (left, right) = render_offline_ops(
                ops,
                after_stamp,
                OfflineRenderHead::EngineFrameZero,
                RATE,
                None,
                &InFlightRender::uncancellable(),
            )
            .unwrap();
            assert_eq!(left, right, "{route}");
            assert_eq!(left.len(), after_stamp, "{route}");
            for (frame, sample) in left.into_iter().enumerate() {
                let expected = if frame < OFFLINE_BLOCK_FRAMES {
                    first_block
                } else {
                    next_block
                };
                assert!(
                    (sample - expected).abs() < 1e-6,
                    "{route} frame {frame}: {sample} != {expected}"
                );
            }
        }
    }

    #[test]
    fn stock_eq_clamps_saved_immediate_and_stamped_values_before_narrowing() {
        let value = f64::MAX;
        let cases = [
            ("saved patch", json!({ "high_gain": value }), None),
            (
                "immediate write",
                json!({}),
                Some(json!({
                    "kind": "set-device-parameters", "trackId": "t1", "deviceId": "d-eq",
                    "values": { "high_gain": value }
                })),
            ),
            (
                "stamped write",
                json!({}),
                Some(json!({
                    "kind": "write-device-parameter",
                    "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d-eq",
                                "parameterId": "high_gain" },
                    "write": { "shape": "step", "time": 0, "value": value }
                })),
            ),
        ];
        // The descriptor ceiling (+24 dB) applied to the first sample at 8 kHz.
        let a = 10.0_f32.powf(24.0 / 40.0);
        let alpha = (std::f32::consts::TAU * 8_000.0 / 48_000.0).sin() / 2.0;
        let expected = 0.5 * (1.0 + alpha * a) / (1.0 + alpha / a);
        for (route, patch, write) in cases {
            let mut commands = strip_with_device("d-eq", "builtin-eq", patch);
            let commands_list = commands.as_array_mut().unwrap();
            commands_list.extend(write);
            commands_list.push(json!({
                "kind": "schedule-clip",
                "playback": {
                    "trackId": "t1", "source": { "sourceId": "source-a" },
                    "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.1,
                    "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
                }
            }));
            let mapped = map_unbound_batch(
                &batch(commands),
                &mut GraphRegistry::default(),
                &sample_pool(),
                48_000.0,
            )
            .unwrap();
            let (left, right) = render_offline_ops(
                mapped.ops,
                1,
                OfflineRenderHead::EngineFrameZero,
                48_000.0,
                None,
                &InFlightRender::uncancellable(),
            )
            .unwrap();
            assert!((left[0] - expected).abs() < 1e-6, "{route}: {left:?}");
            assert_eq!(left, right, "{route}");
        }
    }

    /// The effect ids a mapping registered a body under, in the order it
    /// registered them. `GraphCommand` carries no `Debug`, so the ids are what
    /// a spec compares two mappings by.
    fn registered_effect_ids(ops: &[GraphCommand]) -> Vec<usize> {
        ops.iter()
            .filter_map(|op| match op {
                GraphCommand::AddDetachedEffect(effect_id, _, _) => Some(*effect_id),
                _ => None,
            })
            .collect()
    }

    fn builtin_param_writes(ops: &[GraphCommand]) -> Vec<(DeviceParam, f32)> {
        ops.iter()
            .filter_map(|op| match op {
                GraphCommand::SetParam(_, param, value) => Some((*param, *value)),
                _ => None,
            })
            .collect()
    }

    /// A fermenter device is registered as a built-in instrument: it carries a
    /// note store of its own, and it splices onto the chain as a `Generator`.
    ///
    /// Both halves are what make it an instrument rather than an insert. A
    /// registration with no store leaves a device nothing can ever be
    /// scheduled at, and an `Effect` splice runs the instrument over the
    /// strip's signal in place instead of summing its output into the chain.
    #[test]
    fn a_fermenter_device_registers_holding_a_note_store_and_splices_as_a_generator() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device("d-ferm", "fermenter", json!({}))),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a fermenter device has a native body");

        assert!(
            mapped.ops.iter().any(|op| matches!(
                op,
                GraphCommand::AddDetachedEffect(_, PluginCore::Fermenter(_), Some(_))
            )),
            "the fermenter is not registered as a built-in body holding a note store"
        );
        assert_eq!(
            inserted_chain_kinds(&mapped.ops),
            vec![DeviceKind::Generator],
            "an instrument spliced as an effect processes the strip instead of feeding it"
        );
    }

    /// A grand-boule device is registered as a built-in instrument on the same
    /// two counts as the fermenter above: it carries a note store of its own,
    /// and it splices onto the chain as a `Generator`.
    ///
    /// Both halves follow from `BuiltinEffectType::sounds_notes`, which is the
    /// one registry either decision reads, so a piano registered as an insert
    /// is a piano nothing can be scheduled at *and* one that processes the
    /// strip's signal instead of feeding it.
    #[test]
    fn a_grand_boule_device_registers_holding_a_note_store_and_splices_as_a_generator() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device("d-gb", "grand-boule", json!({}))),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a grand-boule device has a native body");

        assert!(
            mapped.ops.iter().any(|op| matches!(
                op,
                GraphCommand::AddDetachedEffect(_, PluginCore::GrandBoule(_), Some(_))
            )),
            "the grand boule is not registered as a built-in body holding a note store"
        );
        assert_eq!(
            inserted_chain_kinds(&mapped.ops),
            vec![DeviceKind::Generator],
            "an instrument spliced as an effect processes the strip instead of feeding it"
        );
    }

    /// A device type the engine can build nothing for refuses a contributing
    /// strip, and the refusal names both the device and the type it read.
    ///
    /// A strip that contributes audio is one the mix is short of if a device
    /// goes missing from it, so the batch refuses whole rather than degrading.
    /// The reason has to name the device and its type or the caller cannot
    /// tell which of a chain's devices the engine could not build.
    #[test]
    fn an_unbuildable_device_type_refuses_a_contributing_strip_naming_the_device_and_type() {
        let refusal = map_unbound_batch(
            &batch(strip_with_device(
                "d-unbuildable",
                UNREGISTERED_DEVICE_TYPE,
                json!({}),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a type with no native body must refuse a contributing strip");

        assert!(
            refusal.contains("d-unbuildable") && refusal.contains(UNREGISTERED_DEVICE_TYPE),
            "the refusal must name the device and the type it read, got: {refusal}"
        );
    }

    /// A Levain naming no bank at all refuses a contributing strip, and the
    /// refusal names the device.
    ///
    /// The engine has a Levain body (`PluginCore::Levain`), so this is not the
    /// unrecognised-type refusal above: the type resolves, and what stops the
    /// splice is that a sampler needs a bank and this device names none. A body
    /// built without one would render silence, so the mapper refuses rather
    /// than splicing a mute device onto a strip the mix needs.
    ///
    /// The reason has to name the device, or a project with several samplers
    /// reads as one unlocatable refusal.
    #[test]
    fn a_levain_device_without_a_bank_key_is_refused_naming_the_device() {
        let refusal = map_unbound_batch(
            &batch(strip_with_device("d-levain", "levain", json!({}))),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a sampler naming no bank must refuse a contributing strip");

        assert!(
            refusal.contains("d-levain") && refusal.contains("sample bank"),
            "the refusal must name the device and the bank it is missing, got: {refusal}"
        );
    }

    /// A Levain naming a bank this process does not hold refuses, and the
    /// refusal names the bank.
    ///
    /// The key is what the renderer staged its material under, so naming it
    /// back is the whole of what makes an unregistered bank diagnosable: the
    /// alternative is a project that refuses without saying which of its
    /// instruments never arrived.
    #[test]
    fn a_levain_device_naming_an_unknown_bank_is_refused_naming_the_bank() {
        let refusal = map_unbound_batch(
            &batch(json!([{
                "kind": "create-track-strip", "trackId": "t1", "name": "Lead",
                "state": strip_state(1.0),
                "devices": [{
                    "id": "d-levain", "type": "levain", "bypassed": false,
                    "parameterValues": {}, "sampleBankKey": "strings@1"
                }],
                "honorMuted": true, "contributesAudio": true
            }])),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a sampler naming a bank nothing registered must refuse");

        assert!(
            refusal.contains("d-levain") && refusal.contains("strings@1"),
            "the refusal must name the device and the bank it could not find, got: {refusal}"
        );
    }

    /// A Levain naming a committed bank builds, and the strip reports it.
    ///
    /// The end of the seam this slice opens: the bank crosses through the three
    /// command bodies, the mapper resolves the device's `sampleBankKey` against
    /// the store they filled, and the device appears in the realized chain. A
    /// build that refused anywhere along that path would leave the device out
    /// of the report under the degradation law, so the report is what the
    /// claim rests on.
    #[test]
    fn a_levain_device_naming_a_committed_bank_builds_its_strip() {
        const BANK: &str = "strings@1";
        let state = AppState::default();
        block_on_test(crate::commands::levain::begin_levain_bank(
            BANK.to_string(),
            "strings".to_string(),
            &state,
        ))
        .expect("the bank opens");
        block_on_test(crate::commands::levain::register_levain_sample(
            BANK.to_string(),
            "a3.wav".to_string(),
            48_000.0,
            1,
            vec![0u8; 4 * 4_800],
            &state,
        ))
        .expect("the bank takes its sample");
        block_on_test(crate::commands::levain::commit_levain_bank(
            BANK.to_string(),
            json!({
                "zones": [{
                    "sampleId": "a3.wav", "articulationId": 0, "rootNote": 69,
                    "loKey": 0, "hiKey": 127, "loVel": 0, "hiVel": 127,
                    "rrPos": 0, "rrLen": 1, "micId": 0, "isRelease": false,
                    "loopMode": "none", "loopStart": 0, "loopEnd": 0, "loopCrossfade": 0,
                    "gainDb": 0.0, "attack": 0.0, "decay": 0.0, "sustain": 1.0, "release": 0.05
                }],
                "legatoTransitions": [],
                "numArticulations": 1,
                "numMics": 1
            }),
            &state,
        ))
        .expect("the bank commits");

        let mut banks = state.levain_banks.lock().expect("the bank lock opens");
        let mapped = map_batch(
            &batch(json!([{
                "kind": "create-track-strip", "trackId": "t1", "name": "Lead",
                "state": strip_state(1.0),
                "devices": [{
                    "id": "d-levain", "type": "levain", "bypassed": false,
                    "parameterValues": { "master_gain": 0.5 },
                    "sampleBankKey": BANK
                }],
                "honorMuted": true, "contributesAudio": true
            }])),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
            &mut HostedInstances::default(),
            &mut AttachedCrumbs::default(),
            &mut banks,
        )
        .expect("a sampler naming a committed bank must build");

        assert_eq!(
            mapped.reports[0].device_ids,
            vec!["d-levain".to_string()],
            "the sampler must be in the realized chain, not degraded out of it"
        );
    }

    /// Interleaved f32 LE bytes of a mono 440 Hz tone, so a bank built from it
    /// is audible rather than a committed run of zeros.
    fn levain_tone_pcm(frames: usize, rate: f32) -> Vec<u8> {
        (0..frames)
            .flat_map(|frame| {
                let phase = std::f32::consts::TAU * 440.0 * (frame as f32) / rate;
                ((phase.sin() * 0.5).to_le_bytes()).to_vec()
            })
            .collect()
    }

    /// A state holding one committed single-zone Levain bank under `bank_key`,
    /// staged through the three command bodies exactly as the renderer stages
    /// one.
    fn state_holding_a_committed_levain_bank(bank_key: &str, rate: f32) -> AppState {
        let state = AppState::default();
        block_on_test(crate::commands::levain::begin_levain_bank(
            bank_key.to_string(),
            "strings".to_string(),
            &state,
        ))
        .expect("the bank opens");
        block_on_test(crate::commands::levain::register_levain_sample(
            bank_key.to_string(),
            "a3.wav".to_string(),
            f64::from(rate),
            1,
            levain_tone_pcm(4_800, rate),
            &state,
        ))
        .expect("the bank takes its sample");
        block_on_test(crate::commands::levain::commit_levain_bank(
            bank_key.to_string(),
            json!({
                "zones": [{
                    "sampleId": "a3.wav", "articulationId": 0, "rootNote": 69,
                    "loKey": 0, "hiKey": 127, "loVel": 0, "hiVel": 127,
                    "rrPos": 0, "rrLen": 1, "micId": 0, "isRelease": false,
                    "loopMode": "none", "loopStart": 0, "loopEnd": 0, "loopCrossfade": 0,
                    "gainDb": 0.0, "attack": 0.0, "decay": 0.0, "sustain": 1.0, "release": 0.05
                }],
                "legatoTransitions": [],
                "numArticulations": 1,
                "numMics": 1
            }),
            &state,
        ))
        .expect("the bank commits");
        state
    }

    /// An offline render maps a Levain against the bank store this process
    /// holds, not an empty one.
    ///
    /// The offline seam and the mapping seam run in the same process over the
    /// same state, so a bank the renderer staged and committed is one both must
    /// see. While the offline seam substituted an empty store, the mapping
    /// probe reported a device naming that bank as built and the render of the
    /// identical batch refused it as unregistered: same process, same batch,
    /// two answers, and an export that dropped the instrument the probe had
    /// just admitted.
    #[test]
    fn an_offline_levain_render_maps_against_the_process_bank_store() {
        const SAMPLE_RATE: f32 = 48_000.0;
        const FRAMES: usize = 1_440;
        const BANK: &str = "strings@1";

        let state = state_holding_a_committed_levain_bank(BANK, SAMPLE_RATE);
        let sounding = midi_batch(json!([
            {
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Lead",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-levain", "type": "levain", "bypassed": false,
                               "parameterValues": {}, "sampleBankKey": BANK } ],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "schedule-midi",
                "trackId": "t1",
                "deviceId": "d-levain",
                "probabilitySeed": MIDI_PROBABILITY_SEED,
                "notes": [ note_at(0.0, 69, 0) ],
            }
        ]));

        // `GraphCommand` carries no `Debug`, so the refusal is taken by
        // pattern rather than `expect_err`.
        let Err(refusal) = map_offline_batch(
            &sounding,
            &sample_pool(),
            &mut LevainBankStore::default(),
            SAMPLE_RATE,
            &mut HostedInstances::default(),
        ) else {
            panic!("a store holding no bank must refuse the device");
        };
        let refusal = refusal.to_string();
        assert!(
            refusal.contains("d-levain") && refusal.contains(BANK),
            "the refusal must name the device and the bank it could not find, got: {refusal}"
        );

        let mut banks = state.levain_banks.lock().expect("the bank lock opens");
        assert!(
            map_offline_batch(
                &sounding,
                &sample_pool(),
                &mut banks,
                SAMPLE_RATE,
                &mut HostedInstances::default()
            )
            .is_ok(),
            "the committed bank this process holds must build the device"
        );

        let rendered =
            render_offline_batch(&sounding, &sample_pool(), &mut banks, FRAMES, SAMPLE_RATE)
                .expect("the batch renders offline against the process store");
        assert!(
            rendered.iter().any(|sample| sample.abs() > 0.001),
            "the render against the committed bank is silent, so the sampler sounded nothing"
        );
    }

    /// A Levain on a silent strip drops out of the chain instead of refusing
    /// the batch.
    ///
    /// The degradation law is what keeps a project loadable while its hosting
    /// is unfinished: a strip nothing listens to is not short of anything when
    /// a device goes missing from it, so the batch builds and the strip reports
    /// the chain it really realized. Without this a single saved Levain on a
    /// muted track would refuse the whole graph batch.
    #[test]
    fn a_levain_on_a_silent_strip_degrades_out_of_the_realized_chain() {
        let mapped = map_unbound_batch(
            &batch(json!([
                { "kind": "create-track-strip", "trackId": "t1", "name": "T",
                  "state": strip_state(1.0),
                  "devices": [
                      { "id": "d-levain", "type": "levain", "bypassed": false,
                        "parameterValues": {} },
                      { "id": "d-knead", "type": "knead", "bypassed": false,
                        "parameterValues": {} }
                  ],
                  "honorMuted": true, "contributesAudio": false }
            ])),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a silent strip carrying a bankless sampler must still build");

        assert_eq!(
            mapped.reports[0].device_ids,
            vec!["d-knead".to_string()],
            "the sampler must be visibly absent from the realized chain, not silently spliced in"
        );
    }

    /// A fermenter on a contributing strip, handed one note at the top of the
    /// render, built with `parameter_values` as its patch.
    ///
    /// The mapper's own oracle for a patch: what the patch did to the instance
    /// is audible here, or the patch never reached it.
    fn render_patched_fermenter(parameter_values: Value) -> Vec<f32> {
        const SAMPLE_RATE: f32 = 48_000.0;
        const FRAMES: usize = 1_440;

        render_offline_batch(
            &midi_batch(json!([
                {
                    "kind": "create-track-strip",
                    "trackId": "t1",
                    "name": "Lead",
                    "state": strip_state(1.0),
                    "devices": [ { "id": "d-ferm", "type": "fermenter", "bypassed": false,
                                   "parameterValues": parameter_values } ],
                    "honorMuted": true,
                    "contributesAudio": true
                },
                {
                    "kind": "schedule-midi",
                    "trackId": "t1",
                    "deviceId": "d-ferm",
                    "probabilitySeed": MIDI_PROBABILITY_SEED,
                    "notes": [ note_at(0.0, 60, 0) ],
                }
            ])),
            &sample_pool(),
            &mut LevainBankStore::default(),
            FRAMES,
            SAMPLE_RATE,
        )
        .expect("a fermenter renders offline")
    }

    /// A fermenter's patch is written into the instance on the mapping thread
    /// and no `SetParam` command carries any of it.
    ///
    /// A patch is dozens of the instrument's own parameters per strip and the
    /// command ring is finite, so a patch sent as commands would spend the
    /// ring on one device. The render is what says the patch was applied
    /// rather than merely not sent: `cutoff` is the filter cutoff, so a patch
    /// that reached nothing renders the samples an unpatched instrument does.
    #[test]
    fn a_fermenter_patch_is_applied_control_side_and_carries_no_set_param_op() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device(
                "d-ferm",
                "fermenter",
                json!({ "cutoff": 0.2 }),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("one of the instrument's own names is a fermenter parameter address");

        assert!(
            builtin_param_writes(&mapped.ops).is_empty(),
            "the fermenter's patch was sent over the command ring: {:?}",
            builtin_param_writes(&mapped.ops)
        );
        assert_ne!(
            render_patched_fermenter(json!({ "cutoff": 0.2 })),
            render_patched_fermenter(json!({})),
            "the patch never reached the instance the mapper built"
        );
    }

    /// A grand boule on a contributing strip, handed one note at the top of
    /// the render, built with `parameter_values` as its patch.
    ///
    /// The keys are the instrument's own snake_case names because that is what
    /// reaches the wire: the renderer translates the `masterGain`-style
    /// descriptor ids a panel authors before it sends a chain, so by the time a
    /// device record is mapped here the vocabulary is already the
    /// instrument's.
    fn render_patched_grand_boule(parameter_values: Value) -> Vec<f32> {
        const SAMPLE_RATE: f32 = 48_000.0;
        const FRAMES: usize = 1_440;

        render_offline_batch(
            &midi_batch(json!([
                {
                    "kind": "create-track-strip",
                    "trackId": "t1",
                    "name": "Piano",
                    "state": strip_state(1.0),
                    "devices": [ { "id": "d-gb", "type": "grand-boule", "bypassed": false,
                                   "parameterValues": parameter_values } ],
                    "honorMuted": true,
                    "contributesAudio": true
                },
                {
                    "kind": "schedule-midi",
                    "trackId": "t1",
                    "deviceId": "d-gb",
                    "probabilitySeed": MIDI_PROBABILITY_SEED,
                    "notes": [ note_at(0.0, 60, 0) ],
                }
            ])),
            &sample_pool(),
            &mut LevainBankStore::default(),
            FRAMES,
            SAMPLE_RATE,
        )
        .expect("a grand boule renders offline")
    }

    /// A grand boule's patch is written into the instance on the mapping
    /// thread and no `SetParam` command carries any of it.
    ///
    /// The same law the fermenter is held to above, and for the same reason: a
    /// patch is dozens of the instrument's own parameters per strip and the
    /// command ring is finite. The render is what says the patch was applied
    /// rather than merely not sent — `master_gain` scales the instrument's
    /// output, so a patch that reached nothing renders the samples an
    /// unpatched piano does.
    #[test]
    fn a_grand_boule_patch_is_applied_control_side_and_carries_no_set_param_op() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device(
                "d-gb",
                "grand-boule",
                json!({ "master_gain": 0.2 }),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("one of the instrument's own names is a parameter address");

        assert!(
            builtin_param_writes(&mapped.ops).is_empty(),
            "the grand boule's patch was sent over the command ring: {:?}",
            builtin_param_writes(&mapped.ops)
        );
        let patched = render_patched_grand_boule(json!({ "master_gain": 0.2 }));
        assert!(
            patched.iter().any(|sample| *sample != 0.0),
            "the patched render is silent, so the inequality below proves nothing"
        );
        assert_ne!(
            patched,
            render_patched_grand_boule(json!({})),
            "the patch never reached the instance the mapper built"
        );
    }

    /// A patch's per-layer writes reach the layer the patch selects, however
    /// the layer-management keys arrive in the record.
    ///
    /// `parameterValues` is a `HashMap`, so its order is arbitrary and the
    /// mapper cannot choose it. The patch widens the instrument to two layers
    /// and then selects the third, which is outside the rendered set: every
    /// layer is built identically, so a cutoff written to one rendered layer
    /// or another sums to the same signal and no ordering could be observed —
    /// selected outside it, the cutoff is inaudible when it is routed and
    /// audible when it lands on layer 0 instead.
    #[test]
    fn a_fermenter_patch_routes_its_writes_to_the_layer_it_selects() {
        /// Draws of the three-key patch. A `HashMap` seeds its iteration order
        /// per instance, so a single draw would read the layer-management keys
        /// before `cutoff` only some of the time — and a mapper that applied
        /// the patch in arrival order would pass a share of its runs.
        const DRAWS: usize = 16;

        let selection_only = render_patched_fermenter(json!({
            "num_layers": 2, "active_layer": 2
        }));
        let cutoff_on_a_rendered_layer =
            render_patched_fermenter(json!({ "num_layers": 2, "cutoff": 0.2 }));

        assert_ne!(
            cutoff_on_a_rendered_layer, selection_only,
            "the cutoff is inaudible even on a layer that renders, so the agreement below \
             proves nothing"
        );
        for draw in 0..DRAWS {
            assert_eq!(
                render_patched_fermenter(json!({
                    "num_layers": 2, "active_layer": 2, "cutoff": 0.2
                })),
                selection_only,
                "draw {draw}: the patch wrote the cutoff to a different layer from the one it \
                 selects"
            );
        }
    }

    /// A parameter key the body cannot map degrades a non-contributing strip
    /// exactly as a device with no native body does: the device is omitted,
    /// and the rest of the strip maps as though it had never been sent.
    ///
    /// The two vocabularies refuse on different grounds — the fermenter's by
    /// shape, knead's against the closed set the engine names — and both are
    /// reachable from what a project really ships: a corrupt or truncated key
    /// carries a character no built-in's vocabulary spells, and a camelCase
    /// descriptor id can still land verbatim on the one built-in that answers
    /// a closed vocabulary of its own snake_case names. A refusal here would
    /// take down a whole live session over a strip that contributes no audio
    /// at all.
    #[test]
    fn an_unmappable_parameter_on_a_non_contributing_strip_omits_the_device_like_a_missing_body() {
        let silent_strip = |devices: Value| {
            batch(json!([
                { "kind": "create-track-strip", "trackId": "t1", "name": "T",
                  "state": strip_state(1.0), "devices": devices,
                  "honorMuted": true, "contributesAudio": false }
            ]))
        };
        let map = |devices: Value| {
            map_unbound_batch(
                &silent_strip(devices),
                &mut GraphRegistry::default(),
                &sample_pool(),
                48_000.0,
            )
            .expect("a non-contributing strip maps")
        };
        let kept = json!({ "id": "d-keep", "type": "knead", "bypassed": false,
                           "parameterValues": {} });

        let without_the_device = map(json!([kept]));

        for unmappable in [
            json!({ "id": "d-ferm", "type": "fermenter", "bypassed": false,
                    "parameterValues": { "filter-cutoff": 0.5 } }),
            json!({ "id": "d-knead", "type": "knead", "bypassed": false,
                    "parameterValues": { "shiftSemitones": 3.0 } }),
        ] {
            let degraded = map(json!([unmappable, kept]));

            assert_eq!(
                degraded.reports[0].device_ids, without_the_device.reports[0].device_ids,
                "the strip reports a device the mapper could not write to"
            );
            assert_eq!(
                registered_effect_ids(&degraded.ops),
                registered_effect_ids(&without_the_device.ops),
                "the omitted device still registered a body, or took an effect id from the \
                 device that follows it"
            );
            assert!(
                builtin_param_writes(&degraded.ops).is_empty(),
                "the omitted device still carried a parameter write"
            );
        }
    }

    /// A key shaped unlike one of the instrument's own parameter names refuses
    /// a contributing strip — the fixture's `contributesAudio` is `true` —
    /// naming the device and the key.
    ///
    /// The instrument answers a name it does not know by doing nothing at all,
    /// so a key that was never one of its names would otherwise be a write the
    /// producer believes landed and the mix never heard. Shape is the whole of
    /// the refusal the engine can make without keeping a copy of a table
    /// `daw-dsp` is free to extend: `cut-off` carries a hyphen, which is not a
    /// character of any built-in's vocabulary, and a key past the wire's
    /// buffer would be truncated into a different word.
    #[test]
    fn a_fermenter_parameter_key_shaped_unlike_a_name_refuses_naming_the_device_and_key() {
        let too_long = "a".repeat(daw_engine::timeline::BUILTIN_PARAM_NAME_CAPACITY + 1);

        for key in ["cut-off", too_long.as_str()] {
            let refusal = map_unbound_batch(
                &batch(strip_with_device(
                    "d-ferm",
                    "fermenter",
                    json!({ key.to_string(): 0.5 }),
                )),
                &mut GraphRegistry::default(),
                &sample_pool(),
                48_000.0,
            )
            .expect_err("a key shaped unlike one of the instrument's names must refuse");

            assert!(
                refusal.contains(key) && refusal.contains("d-ferm"),
                "the refusal must name the key and the device, got: {refusal}"
            );
        }
    }

    /// `schedule-midi` reaches a fermenter, which holds a note store, and still
    /// refuses a knead, which holds none.
    ///
    /// The note sink is the built-in's own property — whether it sounds notes —
    /// not whether the engine owns the device. Reading it off ownership alone
    /// would refuse every built-in instrument the mapper builds.
    #[test]
    fn schedule_midi_maps_at_a_fermenter_and_still_refuses_a_knead() {
        let samples = sample_pool();
        let mut registry = GraphRegistry::default();
        map_unbound_batch(
            &batch(json!([{
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Lead",
                "state": strip_state(1.0),
                "devices": [
                    { "id": "d-ferm", "type": "fermenter", "bypassed": false,
                      "parameterValues": {} },
                    { "id": "d-knead", "type": "knead", "bypassed": false,
                      "parameterValues": {} }
                ],
                "honorMuted": true,
                "contributesAudio": true
            }])),
            &mut registry,
            &samples,
            48_000.0,
        )
        .expect("a strip carrying both built-ins maps");

        let mut working = registry.clone();
        let mapped = map_unbound_batch(
            &schedule_midi_batch("t1", "d-ferm", json!([note_at(0.0, 60, 0)])),
            &mut working,
            &samples,
            48_000.0,
        )
        .expect("a fermenter holds a note store to schedule into");
        assert!(
            mapped
                .ops
                .iter()
                .any(|op| matches!(op, GraphCommand::ScheduleMidiNotes { .. })),
            "the schedule never reached the engine as a note command"
        );

        let mut working = registry.clone();
        let refusal = map_unbound_batch(
            &schedule_midi_batch("t1", "d-knead", json!([note_at(0.0, 60, 0)])),
            &mut working,
            &samples,
            48_000.0,
        )
        .expect_err("a knead has no note store to schedule into");
        assert!(
            refusal.contains("schedule-midi: device 'd-knead' holds no note store"),
            "refusal must name the device holding no note store: {refusal}"
        );
    }

    /// An offline render of a fermenter sounds the note it was handed, on the
    /// frame that note was scheduled for.
    ///
    /// This is the whole slice end to end on the mapper's own oracle: the
    /// device is built, spliced as a generator, handed a store, given a note in
    /// seconds, and the returned PCM is silent until the frame that note
    /// converts to and carries signal after it.
    #[test]
    fn an_offline_fermenter_render_sounds_from_the_frame_its_note_was_scheduled_for() {
        const SAMPLE_RATE: f32 = 48_000.0;
        const ONSET_SECONDS: f64 = 0.01;
        const ONSET_FRAME: usize = 480;
        const FRAMES: usize = 1_440;

        let rendered = render_offline_batch(
            &midi_batch(json!([
                {
                    "kind": "create-track-strip",
                    "trackId": "t1",
                    "name": "Lead",
                    "state": strip_state(1.0),
                    "devices": [ { "id": "d-ferm", "type": "fermenter", "bypassed": false,
                                   "parameterValues": {} } ],
                    "honorMuted": true,
                    "contributesAudio": true
                },
                {
                    "kind": "schedule-midi",
                    "trackId": "t1",
                    "deviceId": "d-ferm",
                    "probabilitySeed": MIDI_PROBABILITY_SEED,
                    "notes": [ note_at(ONSET_SECONDS, 60, 0) ],
                }
            ])),
            &sample_pool(),
            &mut LevainBankStore::default(),
            FRAMES,
            SAMPLE_RATE,
        )
        .expect("a fermenter renders offline");

        // Interleaved stereo, so a frame is a pair.
        assert!(
            rendered[..ONSET_FRAME * 2]
                .iter()
                .all(|sample| *sample == 0.0),
            "the render carried signal before the note was scheduled for"
        );
        assert!(
            rendered[ONSET_FRAME * 2..]
                .iter()
                .any(|sample| *sample != 0.0),
            "the note never sounded in the offline render"
        );
    }

    /// An offline render holds the whole arrangement at once, so a built-in
    /// instrument's store is sized from the notes the batch sends it: two
    /// batches that together pass the live store's reserve print whole, where
    /// a store built at the live reserve would refuse the second on the render
    /// thread and the render would be refused for the rests it would carry.
    #[test]
    fn an_offline_render_sizes_a_builtins_note_store_from_the_notes_it_is_sent() {
        const SAMPLE_RATE: f32 = 48_000.0;
        // Five frames apart: no block holds more than its event buffer does.
        let filling: Vec<Value> = (0..3 * MIDI_NOTE_STORE_CAPACITY)
            .map(|index| note_at((480 + 5 * index) as f64 / f64::from(SAMPLE_RATE), 60, 0))
            .collect();
        let commands = |second: Value| {
            json!([
                {
                    "kind": "create-track-strip",
                    "trackId": "t1",
                    "name": "Lead",
                    "state": strip_state(1.0),
                    "devices": [ { "id": "d-ferm", "type": "fermenter", "bypassed": false,
                                   "parameterValues": {} } ],
                    "honorMuted": true,
                    "contributesAudio": true
                },
                { "kind": "schedule-midi", "trackId": "t1", "deviceId": "d-ferm",
                  "probabilitySeed": MIDI_PROBABILITY_SEED, "notes": filling },
                second,
            ])
        };
        let second_batch = |notes: Value| {
            json!({ "kind": "schedule-midi", "trackId": "t1", "deviceId": "d-ferm",
                    "probabilitySeed": MIDI_PROBABILITY_SEED, "notes": notes })
        };
        let render = |second: Value| {
            render_offline_batch(
                &midi_batch(commands(second)),
                &sample_pool(),
                &mut LevainBankStore::default(),
                40_000,
                SAMPLE_RATE,
            )
        };

        render(second_batch(json!([note_at(0.005, 62, 0)])))
            .expect("a store sized from both batches takes the second");
    }

    /// The offline ceiling is the one an offline mapping refuses by: more
    /// events than the live store holds map, one past the offline ceiling is
    /// refused by name.
    #[test]
    fn an_offline_mapping_refuses_a_batch_past_the_offline_note_ceiling() {
        let map = |count: usize| {
            let notes: Vec<Value> = (0..count)
                .map(|index| note_at(index as f64 / 48_000.0, 60, 0))
                .collect();
            let commands = json!([
                {
                    "kind": "create-track-strip",
                    "trackId": "t1",
                    "name": "Lead",
                    "state": strip_state(1.0),
                    "devices": [ { "id": "d-ferm", "type": "fermenter", "bypassed": false,
                                   "parameterValues": {} } ],
                    "honorMuted": true,
                    "contributesAudio": true
                },
                { "kind": "schedule-midi", "trackId": "t1", "deviceId": "d-ferm",
                  "probabilitySeed": MIDI_PROBABILITY_SEED, "notes": notes },
            ]);
            map_offline_batch(
                &midi_batch(commands),
                &sample_pool(),
                &mut LevainBankStore::default(),
                48_000.0,
                &mut HostedInstances::default(),
            )
            .map(|ops| ops.len())
            .map_err(|refusal| refusal.to_string())
        };

        map(MIDI_NOTE_STORE_CAPACITY + 1).expect("past the live reserve, within the offline one");
        map(OFFLINE_NOTE_EVENT_CEILING).expect("exactly the offline ceiling fits");
        let refusal = map(OFFLINE_NOTE_EVENT_CEILING + 1)
            .expect_err("one event past the offline ceiling is refused");
        assert!(
            refusal.contains(&format!(
                "past the store's ceiling of {OFFLINE_NOTE_EVENT_CEILING}"
            )),
            "{refusal}"
        );
    }

    /// The probe refuses what the render refuses: note events at one device
    /// across the replayed prior and the incoming batch share one render store,
    /// so each part under the ceiling can still pass it together.
    #[test]
    fn map_graph_batch_counts_note_events_across_the_prior_and_the_batch() {
        const PRIOR_EVENTS: usize = OFFLINE_NOTE_EVENT_CEILING / 2;
        let schedule = |count: usize, first_index: usize| {
            let notes: Vec<Value> = (first_index..first_index + count)
                .map(|index| note_at(index as f64 / 48_000.0, 60, 0))
                .collect();
            json!({ "kind": "schedule-midi", "trackId": "t1", "deviceId": "d-ferm",
                    "probabilitySeed": MIDI_PROBABILITY_SEED, "notes": notes })
        };
        let strip = json!({
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "Lead",
            "state": strip_state(1.0),
            "devices": [ { "id": "d-ferm", "type": "fermenter", "bypassed": false,
                           "parameterValues": {} } ],
            "honorMuted": true,
            "contributesAudio": true
        });
        let probe = |batch_events: usize| {
            let state = AppState::default();
            block_on_test(map_graph_batch(
                json!([strip.clone(), schedule(PRIOR_EVENTS, 0)]),
                json!({ "schemaVersion": 1,
                        "commands": [schedule(batch_events, PRIOR_EVENTS)] }),
                48_000.0,
                None,
                &state,
            ))
            .expect("a refusal resolves to a result")
        };

        let at_ceiling = probe(OFFLINE_NOTE_EVENT_CEILING - PRIOR_EVENTS);
        assert_eq!(at_ceiling["acceptance"], "accepted", "{at_ceiling}");

        let over = probe(OFFLINE_NOTE_EVENT_CEILING - PRIOR_EVENTS + 1);
        assert_eq!(over["acceptance"], "rejected", "{over}");
        // The refusal one batch holding every event gets from the render
        let single = map_offline_batch(
            &midi_batch(json!([
                strip.clone(),
                schedule(OFFLINE_NOTE_EVENT_CEILING + 1, 0)
            ])),
            &sample_pool(),
            &mut LevainBankStore::default(),
            48_000.0,
            &mut HostedInstances::default(),
        )
        .map(|ops| ops.len())
        .expect_err("one batch past the offline ceiling is refused")
        .to_string();
        // (it also names the command it indexes, which a total has none to name).
        assert!(
            single.ends_with(
                over["reason"]
                    .as_str()
                    .expect("a rejection names its reason")
            ),
            "probe: {over}; render: {single}"
        );
    }

    /// A resumed mapping session carries the note events its earlier batches
    /// scheduled, so the probe refuses a total past the ceiling exactly as a
    /// fresh replay of the same history does, and accepts one at the ceiling.
    #[test]
    fn a_resumed_mapping_session_counts_the_note_events_its_earlier_batches_scheduled() {
        const FIRST_EVENTS: usize = OFFLINE_NOTE_EVENT_CEILING / 2;
        let schedule = |count: usize, first_index: usize| {
            let notes: Vec<Value> = (first_index..first_index + count)
                .map(|index| note_at(index as f64 / 48_000.0, 60, 0))
                .collect();
            json!({ "kind": "schedule-midi", "trackId": "t1", "deviceId": "d-ferm",
                    "probabilitySeed": MIDI_PROBABILITY_SEED, "notes": notes })
        };
        let strip = json!({
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "Lead",
            "state": strip_state(1.0),
            "devices": [ { "id": "d-ferm", "type": "fermenter", "bypassed": false,
                           "parameterValues": {} } ],
            "honorMuted": true,
            "contributesAudio": true
        });
        let resumed_probe = |second_events: usize| {
            let state = AppState::default();
            let first = block_on_test(map_graph_batch(
                json!([]),
                batch_of(json!([strip.clone(), schedule(FIRST_EVENTS, 0)])),
                48_000.0,
                session_key("s1", 0),
                &state,
            ))
            .expect("establishing apply resolves");
            assert_eq!(first["acceptance"], "accepted", "{first}");
            block_on_test(map_graph_batch(
                json!([]),
                batch_of(json!([schedule(second_events, FIRST_EVENTS)])),
                48_000.0,
                session_key("s1", 2),
                &state,
            ))
            .expect("a refusal resolves to a result")
        };
        let fresh_probe = |second_events: usize| {
            let state = AppState::default();
            block_on_test(map_graph_batch(
                json!([strip.clone(), schedule(FIRST_EVENTS, 0)]),
                batch_of(json!([schedule(second_events, FIRST_EVENTS)])),
                48_000.0,
                None,
                &state,
            ))
            .expect("a refusal resolves to a result")
        };

        let at_ceiling = resumed_probe(OFFLINE_NOTE_EVENT_CEILING - FIRST_EVENTS);
        assert_eq!(at_ceiling["acceptance"], "accepted", "{at_ceiling}");

        let over = resumed_probe(OFFLINE_NOTE_EVENT_CEILING - FIRST_EVENTS + 1);
        assert_eq!(over["acceptance"], "rejected", "{over}");
        let fresh = fresh_probe(OFFLINE_NOTE_EVENT_CEILING - FIRST_EVENTS + 1);
        assert_eq!(fresh["acceptance"], "rejected", "{fresh}");
        assert_eq!(
            over["reason"], fresh["reason"],
            "resumed: {over}; fresh: {fresh}"
        );
    }

    /// More notes at one frame than a block's event buffer holds: the buffer
    /// refuses the rest, and a print without them is not the batch.
    #[test]
    fn an_offline_render_refuses_notes_past_the_blocks_event_buffer() {
        const SAMPLE_RATE: f32 = 48_000.0;
        let chord: Vec<Value> = (0..200u32)
            .map(|index| note_at(0.01, (index % 128) as u8, (index / 128) as u8))
            .collect();

        let refusal = render_offline_batch(
            &midi_batch(json!([
                {
                    "kind": "create-track-strip",
                    "trackId": "t1",
                    "name": "Lead",
                    "state": strip_state(1.0),
                    "devices": [ { "id": "d-ferm", "type": "fermenter", "bypassed": false,
                                   "parameterValues": {} } ],
                    "honorMuted": true,
                    "contributesAudio": true
                },
                { "kind": "schedule-midi", "trackId": "t1", "deviceId": "d-ferm",
                  "probabilitySeed": MIDI_PROBABILITY_SEED, "notes": chord },
            ])),
            &sample_pool(),
            &mut LevainBankStore::default(),
            1_440,
            SAMPLE_RATE,
        )
        .expect_err("the block's event buffer cannot hold the chord");

        assert!(
            refusal.starts_with("offline-render-dropped-midi:")
                && refusal.contains("note-store batch refusals: 0, event-buffer overflows: ")
                && !refusal.contains("event-buffer overflows: 0"),
            "{refusal}"
        );
    }

    /// A gluten device is registered as an insert: no note store, and an
    /// `Effect` splice.
    ///
    /// Both halves follow from `BuiltinEffectType::sounds_notes`, which is the
    /// one registry either decision reads. A store on a compressor would be a
    /// sink nothing can ever schedule at, and a `Generator` splice would sum
    /// the compressor's output into the strip beside the signal it was meant
    /// to replace.
    #[test]
    fn a_gluten_device_registers_as_an_effect_without_a_note_store() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device("d-glu", "gluten", json!({}))),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a gluten device has a native body");

        assert!(
            mapped.ops.iter().any(|op| matches!(
                op,
                GraphCommand::AddDetachedEffect(_, PluginCore::Gluten(_), None)
            )),
            "the gluten is not registered as a built-in body holding no note store"
        );
        assert_eq!(
            inserted_chain_kinds(&mapped.ops),
            vec![DeviceKind::Effect],
            "an insert spliced as a generator feeds the strip instead of processing it"
        );
    }

    /// A scoring device is registered as an insert too: no note store, and an
    /// `Effect` splice.
    ///
    /// A tuner listens and hands the block on unchanged, so `sounds_notes` is
    /// false for it and both decisions follow from that one registry. A store
    /// would be a sink nothing could ever schedule at, and a `Generator`
    /// splice would sum the analyser's pass-through into the strip alongside
    /// the very signal it passed through — the tuner would double the
    /// programme it was inserted to listen to.
    #[test]
    fn a_scoring_device_registers_as_an_effect_without_a_note_store() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device("d-tuner", "native-scoring", json!({}))),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a scoring device has a native body");

        assert!(
            mapped.ops.iter().any(|op| matches!(
                op,
                GraphCommand::AddDetachedEffect(_, PluginCore::Scoring(_), None)
            )),
            "the tuner is not registered as a built-in body holding no note store"
        );
        assert_eq!(
            inserted_chain_kinds(&mapped.ops),
            vec![DeviceKind::Effect],
            "an insert spliced as a generator feeds the strip instead of processing it"
        );
    }

    /// The registry keeps a reading handle for every scoring device it maps,
    /// and for no other device.
    ///
    /// This is the seam the transport poll reads. Without an entry the panel
    /// has nowhere to read a detection from at all, and an entry for a body
    /// that publishes nothing would report a tuner on a strip that carries
    /// none. A freshly mapped device reads inactive because its body has not
    /// rendered a block yet: what the map carries is what the audio thread
    /// last published, never a value the mapper supplied for it.
    #[test]
    fn the_registry_holds_a_reading_handle_for_each_scoring_device_and_no_other() {
        let mut registry = GraphRegistry::default();
        map_unbound_batch(
            &batch(strip_with_device("d-tuner", "native-scoring", json!({}))),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("a scoring device has a native body");

        let readings = registry.scoring_readings();
        let reading = readings
            .get("d-tuner")
            .expect("the mapped scoring device must hold a reading handle");
        assert!(
            !reading.active,
            "a body that has not rendered a block reported a detection"
        );

        let mut gluten_only = GraphRegistry::default();
        map_unbound_batch(
            &batch(strip_with_device("d-glu", "gluten", json!({}))),
            &mut gluten_only,
            &sample_pool(),
            48_000.0,
        )
        .expect("a gluten device has a native body");

        assert!(
            gluten_only.scoring_readings().is_empty(),
            "a strip carrying no tuner published readings: {:?}",
            gluten_only.scoring_readings()
        );
    }

    /// A contributing strip carrying one built-in device over `material`,
    /// rendered offline, built with `parameter_values` as its patch.
    ///
    /// The mapper's own oracle for a patch: what the patch did to the instance
    /// is audible here, or the patch never reached it. The material is the
    /// caller's because what makes a patch audible differs by body — a
    /// compressor separates two thresholds on a sustained level, while a
    /// limiter's envelope only shows where the level moves.
    fn render_builtin_clip(
        device_type: &str,
        device_id: &str,
        parameter_values: Value,
        material: Vec<f32>,
    ) -> Vec<f32> {
        const SAMPLE_RATE: f32 = 48_000.0;
        const FRAMES: usize = 4_800;

        let mut samples = TimelineSamplePool::default();
        samples.insert(
            "source-a".to_string(),
            TimelineSample {
                left: material.clone().into(),
                right: material.into(),
                sample_rate: SAMPLE_RATE,
            },
        );

        render_offline_batch(
            &batch(json!([
                {
                    "kind": "create-track-strip",
                    "trackId": "t1",
                    "name": "Bus",
                    "state": strip_state(1.0),
                    "devices": [ { "id": device_id, "type": device_type, "bypassed": false,
                                   "parameterValues": parameter_values } ],
                    "honorMuted": true,
                    "contributesAudio": true
                },
                {
                    "kind": "schedule-clip",
                    "playback": {
                        "trackId": "t1",
                        "source": { "sourceId": "source-a" },
                        "startTime": 0,
                        "sourceOffsetSeconds": 0,
                        "durationSeconds": 0.1,
                        "playbackRate": 1,
                        "gain": 1,
                        "fade": { "microFadeSeconds": 0 }
                    }
                }
            ])),
            &samples,
            &mut LevainBankStore::default(),
            FRAMES,
            SAMPLE_RATE,
        )
        .expect("a built-in body renders offline")
    }

    /// [`render_builtin_clip`] for a gluten, over material hot enough to sit
    /// above any threshold the patch names — a compressor handed a signal
    /// under its threshold renders its input whatever it is set to.
    fn render_gluten_clip(parameter_values: Value) -> Vec<f32> {
        render_builtin_clip("gluten", "d-glu", parameter_values, vec![0.9; 48_000])
    }

    /// The loudest sample in the second half of a render.
    ///
    /// A compressor's or limiter's gain reduction is not instantaneous — it
    /// opens at the clip's own level and settles over its attack (and, for a
    /// compressor, its release) — so the loudest sample of a whole render is
    /// the onset, which every patch shares. The window after the envelope has
    /// settled is where two thresholds, or two ceilings, are two different
    /// levels.
    fn settled_peak(rendered: &[f32]) -> f32 {
        rendered[rendered.len() / 2..]
            .iter()
            .fold(0.0_f32, |peak, sample| peak.max(sample.abs()))
    }

    /// A gluten's patch is written into the instance on the mapping thread and
    /// no `SetParam` command carries any of it.
    ///
    /// The same law the instruments are held to above, and for the same
    /// reason: a patch is some forty-five of the compressor's own parameters
    /// per strip and the command ring is finite. The render is what says the
    /// patch was applied rather than merely not sent — a lower threshold at a
    /// higher ratio is more gain reduction, so a patch that reached nothing
    /// settles at the level an unpatched compressor settles at.
    #[test]
    fn a_gluten_patch_is_applied_control_side_and_carries_no_set_param_op() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device(
                "d-glu",
                "gluten",
                json!({ "threshold": -40.0, "ratio": 8.0 }),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("one of the compressor's own names is a gluten parameter address");

        assert!(
            builtin_param_writes(&mapped.ops).is_empty(),
            "the gluten's patch was sent over the command ring: {:?}",
            builtin_param_writes(&mapped.ops)
        );

        let unpatched = settled_peak(&render_gluten_clip(json!({})));
        let patched = settled_peak(&render_gluten_clip(
            json!({ "threshold": -40.0, "ratio": 8.0 }),
        ));

        assert!(
            unpatched > 0.0,
            "the unpatched render settles at silence, so the comparison below proves nothing"
        );
        assert!(
            patched < unpatched,
            "the patch never reached the instance the mapper built: it settles at {patched} \
             where an unpatched compressor settles at {unpatched}"
        );
    }

    /// A gluten's `amount` macro lands before the names it rewrites, even
    /// though the record it travels in crosses as a `HashMap` with no order
    /// of its own.
    ///
    /// `amount` writes `threshold` and `ratio` on every topology, so a
    /// record naming all three settles wherever the explicit `threshold` and
    /// `ratio` land it, not wherever `amount`'s own macro computation would —
    /// which is what proves the record reached
    /// [`BuiltinEffectType::patch_precedence`]'s route rather than being
    /// applied in whatever order the map drew it in. The decisive probe for
    /// the ordering law itself is the scheduler's own parity spec
    /// (`a_hosted_gluten_renders_the_worklet_samples_for_the_same_material`);
    /// this only proves the control-side route reaches it.
    #[test]
    fn a_gluten_macro_lands_before_the_names_it_rewrites() {
        const TOLERANCE: f32 = 1e-6;

        let with_explicit_override = settled_peak(&render_gluten_clip(
            json!({ "amount": 100.0, "threshold": -18.0, "ratio": 4.0 }),
        ));
        let explicit_alone = settled_peak(&render_gluten_clip(
            json!({ "threshold": -18.0, "ratio": 4.0 }),
        ));
        let macro_alone = settled_peak(&render_gluten_clip(json!({ "amount": 100.0 })));

        assert!(
            (with_explicit_override - explicit_alone).abs() <= TOLERANCE,
            "the explicit threshold/ratio did not win over the macro: {with_explicit_override} \
             vs {explicit_alone}"
        );
        assert!(
            (with_explicit_override - macro_alone).abs() > TOLERANCE,
            "the macro alone settles at the same level as the explicit override, so this spec \
             cannot tell the two orders apart"
        );
    }

    /// A gluten patch builds one compressor whatever order the record draws,
    /// even for a pair `BuiltinEffectType::patch_precedence` names nothing
    /// about.
    ///
    /// `vca_character` and `vca_type` both write the VCA's own `vca_k2`
    /// (`vca.rs:159-169`), and neither is one of `GLUTEN_MACRO_KEYS`'s three
    /// names, so the precedence law has no say in which of the two lands
    /// last. `resolved_param_writes` reads the record in name order
    /// regardless, which is why every draw below renders the same samples,
    /// and why the render matches `vca_type`'s preset rather than
    /// `vca_character`'s own value: `vca_character` sorts before
    /// `vca_type`, so the type preset is the one applied last, exactly as
    /// `GlutenDescriptor.ts` orders the pair and the web host applies it.
    #[test]
    fn a_gluten_patch_builds_one_compressor_whatever_order_the_record_draws() {
        const TOLERANCE: f32 = 1e-6;
        /// Fresh draws of the same record. A `HashMap` seeds its iteration
        /// order per instance, so a mapper emitting in arrival order would
        /// pass a share of its runs.
        const DRAWS: usize = 16;

        let record = json!({
            "vca_character": 0.02,
            "vca_type": 0.0,
            "threshold": -30.0,
            "ratio": 8.0
        });

        let first = settled_peak(&render_gluten_clip(record.clone()));
        for draw in 0..DRAWS {
            let peak = settled_peak(&render_gluten_clip(record.clone()));
            assert_eq!(
                peak, first,
                "draw {draw}: the same record rendered a different peak"
            );
        }

        let type_alone = settled_peak(&render_gluten_clip(
            json!({ "vca_type": 0.0, "threshold": -30.0, "ratio": 8.0 }),
        ));
        let character_alone = settled_peak(&render_gluten_clip(
            json!({ "vca_character": 0.02, "threshold": -30.0, "ratio": 8.0 }),
        ));

        assert!(
            (first - type_alone).abs() <= TOLERANCE,
            "the type preset did not win over the character value: {first} vs {type_alone}"
        );
        assert!(
            (first - character_alone).abs() > TOLERANCE,
            "the character value alone settles at the same level as the type preset, so this \
             spec cannot tell the two orders apart: {first} vs {character_alone}"
        );
    }

    /// An ill-shaped key refuses a contributing strip — the fixture's
    /// `contributesAudio` is `true` — naming the device and the key.
    ///
    /// Shape refuses only characters no built-in spells; a camelCase
    /// descriptor id reaching a snake_case engine is now that engine's silent
    /// no-op, as the carrier's doc always said and as the web worklet does,
    /// and the renderer's per-body tables plus `descriptorEngineParamWeld.spec.ts`
    /// are what keep the translation right.
    #[test]
    fn an_ill_shaped_gluten_key_is_refused_by_shape() {
        let refusal = map_unbound_batch(
            &batch(strip_with_device(
                "d-glu",
                "gluten",
                json!({ "auto-makeup": 1 }),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a key shaped unlike one of the compressor's names must refuse");

        assert!(
            refusal.contains("auto-makeup") && refusal.contains("d-glu"),
            "the refusal must name the key and the device, got: {refusal}"
        );
    }

    /// A crust device is registered as an insert: no note store, and an
    /// `Effect` splice.
    ///
    /// Both halves follow from `BuiltinEffectType::sounds_notes`, which is the
    /// one registry either decision reads. A store on a limiter would be a
    /// sink nothing can ever schedule at, and a `Generator` splice would sum
    /// the limiter's output into the strip beside the signal it was meant to
    /// replace.
    #[test]
    fn a_crust_device_registers_as_an_effect_without_a_note_store() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device("d-cru", "crust", json!({}))),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a crust device has a native body");

        assert!(
            mapped.ops.iter().any(|op| matches!(
                op,
                GraphCommand::AddDetachedEffect(_, PluginCore::Crust(_), None)
            )),
            "the crust is not registered as a built-in body holding no note store"
        );
        assert_eq!(
            inserted_chain_kinds(&mapped.ops),
            vec![DeviceKind::Effect],
            "an insert spliced as a generator feeds the strip instead of processing it"
        );
    }

    /// [`render_builtin_clip`] for a crust over sustained material 12 dB of
    /// input gain puts far above any ceiling the patches below name — a
    /// limiter handed a signal under its ceiling renders its input whatever it
    /// is set to.
    fn render_crust_clip(parameter_values: Value) -> Vec<f32> {
        render_builtin_clip("crust", "d-cru", parameter_values, vec![0.9; 48_000])
    }

    /// Material that is far over the ceiling for the first half of the clip
    /// and far under it for the second.
    ///
    /// A limiter on a sustained level settles at its ceiling whatever its
    /// envelope, so two algorithms render the same samples there. The step is
    /// what makes the envelope observable: the gain has to travel back to
    /// unity across the quiet half, and how long that takes is the algorithm.
    fn crust_step_material() -> Vec<f32> {
        (0..48_000)
            .map(|frame| if frame < 2_400 { 0.9 } else { 0.05 })
            .collect()
    }

    /// The largest absolute difference between two renders of the same length.
    fn max_abs_difference(left: &[f32], right: &[f32]) -> f32 {
        assert_eq!(left.len(), right.len(), "two renders of different lengths");
        left.iter()
            .zip(right)
            .map(|(a, b)| (a - b).abs())
            .fold(0.0_f32, f32::max)
    }

    /// A crust's patch is written into the instance on the mapping thread and
    /// no `SetParam` command carries any of it.
    ///
    /// The same law the instruments are held to above, and for the same
    /// reason: a patch is some thirty of the limiter's own parameters per
    /// strip and the command ring is finite. The render is what says the patch
    /// was applied rather than merely not sent — the ceiling is the level
    /// everything settles at, so two ceilings over the same material are two
    /// settled levels, and a patch that reached nothing would give one.
    #[test]
    fn a_crust_patch_is_applied_control_side_and_carries_no_set_param_op() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device(
                "d-cru",
                "crust",
                json!({ "gain": 12.0, "ceiling": -18.0 }),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("one of the limiter's own names is a crust parameter address");

        assert!(
            builtin_param_writes(&mapped.ops).is_empty(),
            "the crust's patch was sent over the command ring: {:?}",
            builtin_param_writes(&mapped.ops)
        );

        let high_ceiling =
            settled_peak(&render_crust_clip(json!({ "gain": 12.0, "ceiling": -0.3 })));
        let low_ceiling = settled_peak(&render_crust_clip(
            json!({ "gain": 12.0, "ceiling": -18.0 }),
        ));

        assert!(
            high_ceiling > 0.0,
            "the higher-ceiling render settles at silence, so the comparison below proves nothing"
        );
        assert!(
            low_ceiling < high_ceiling,
            "the ceiling in the patch never reached the instance the mapper built: it settles \
             at {low_ceiling} where the higher ceiling settles at {high_ceiling}"
        );
    }

    /// A crust patch builds one limiter whatever order the record draws, for
    /// the pair the precedence law exists to order.
    ///
    /// `style` and `algorithm` both write the limiter's one algorithm slot —
    /// `style` through `Algorithm::from_style_index` and `algorithm` through
    /// `Algorithm::from_index` (`crates/daw-dsp/src/crust/params.rs`) — so a
    /// record carrying both settles on whichever landed last.
    /// `BuiltinEffectType::patch_precedence` puts `style` first, so the render
    /// is `algorithm`'s: style 2 is `Wall` and algorithm 5 is `Bus`, and the
    /// two release over 12 ms and 260 ms respectively, which is what the
    /// quiet half of [`crust_step_material`] is long enough to show.
    ///
    /// The oracle is the whole render rather than a settled peak: both
    /// algorithms hold the same ceiling over the hot half, and it is the
    /// journey back to unity over the quiet half that separates them.
    #[test]
    fn a_crust_patch_builds_one_limiter_whatever_order_the_record_draws() {
        const TOLERANCE: f32 = 1e-6;
        /// Fresh draws of the same record. A `HashMap` seeds its iteration
        /// order per instance, so a mapper emitting in arrival order would
        /// pass a share of its runs.
        const DRAWS: usize = 16;

        fn render(parameter_values: Value) -> Vec<f32> {
            render_builtin_clip("crust", "d-cru", parameter_values, crust_step_material())
        }

        let record = json!({
            "gain": 12.0,
            "ceiling": -6.0,
            "style": 2.0,
            "algorithm": 5.0
        });

        let first = render(record.clone());
        for draw in 0..DRAWS {
            assert_eq!(
                max_abs_difference(&render(record.clone()), &first),
                0.0,
                "draw {draw}: the same record rendered different samples"
            );
        }

        let algorithm_alone = render(json!({ "gain": 12.0, "ceiling": -6.0, "algorithm": 5.0 }));
        let style_alone = render(json!({ "gain": 12.0, "ceiling": -6.0, "style": 2.0 }));

        assert!(
            max_abs_difference(&first, &algorithm_alone) <= TOLERANCE,
            "the exact algorithm did not win over the style that aliases it (largest \
             difference {})",
            max_abs_difference(&first, &algorithm_alone)
        );
        assert!(
            max_abs_difference(&first, &style_alone) > TOLERANCE,
            "the style alone renders the same samples as the algorithm, so this spec cannot \
             tell the two orders apart"
        );
    }

    /// A grinder device is registered as an insert: no note store, and an
    /// `Effect` splice.
    ///
    /// The same law [`a_crust_device_registers_as_an_effect_without_a_note_store`]
    /// proves for the limiter, applied to the amp: `BuiltinEffectType::sounds_notes`
    /// is the one registry either decision reads, and a guitar amp sounds
    /// nothing of its own.
    #[test]
    fn a_grinder_device_registers_as_an_effect_without_a_note_store() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device("d-gri", "grinder", json!({}))),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a grinder device has a native body");

        assert!(
            mapped.ops.iter().any(|op| matches!(
                op,
                GraphCommand::AddDetachedEffect(_, PluginCore::Grinder(_), None)
            )),
            "the grinder is not registered as a built-in body holding no note store"
        );
        assert_eq!(
            inserted_chain_kinds(&mapped.ops),
            vec![DeviceKind::Effect],
            "an insert spliced as a generator feeds the strip instead of processing it"
        );
    }

    /// [`render_builtin_clip`] for a grinder over a sustained input — an amp
    /// waveshapes and filters whatever level it is handed, so a constant
    /// input is enough to separate two patches by more than measurement
    /// noise, the same fixture shape the gluten and crust clips above use.
    fn render_grinder_clip(parameter_values: Value) -> Vec<f32> {
        render_builtin_clip("grinder", "d-gri", parameter_values, vec![0.9; 48_000])
    }

    /// A grinder's patch is written into the instance on the mapping thread
    /// and no `SetParam` command carries any of it.
    ///
    /// The same law the instruments and crust are held to above, and for the
    /// same reason: the command ring is finite. The render is what says the
    /// patch was applied rather than merely not sent — an amp on a step is
    /// not a limiter, so the oracle is the largest sample-by-sample
    /// difference between two whole renders rather than a settled peak: a
    /// waveshaper's output tracks its input on every sample, it does not
    /// converge to a level.
    #[test]
    fn a_grinder_patch_is_applied_control_side_and_carries_no_set_param_op() {
        const TOLERANCE: f32 = 1e-6;

        let mapped = map_unbound_batch(
            &batch(strip_with_device(
                "d-gri",
                "grinder",
                json!({ "gain": 8.0, "cabEnabled": 0.0 }),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("one of the amp's own names is a grinder parameter address");

        assert!(
            builtin_param_writes(&mapped.ops).is_empty(),
            "the grinder's patch was sent over the command ring: {:?}",
            builtin_param_writes(&mapped.ops)
        );

        let low_gain = render_grinder_clip(json!({ "gain": 0.0, "cabEnabled": 0.0 }));
        let high_gain = render_grinder_clip(json!({ "gain": 24.0, "cabEnabled": 0.0 }));

        assert!(
            high_gain.iter().any(|&sample| sample.abs() > 0.0),
            "the high-gain render is silence, so the comparison below proves nothing"
        );
        assert!(
            max_abs_difference(&low_gain, &high_gain) > TOLERANCE,
            "the gain in the patch never reached the instance the mapper built (largest \
             difference {})",
            max_abs_difference(&low_gain, &high_gain)
        );
    }

    /// A grinder patch builds one amp whatever order the record draws, for
    /// the pair the precedence law exists to order.
    ///
    /// `neuralEnabled` and `engineMode` both write the amp's single
    /// engine-mode slot — `neuralEnabled` through a boolean Circuit/Hybrid
    /// choice and `engineMode` through `EngineMode::from_index`
    /// (`crates/daw-dsp/src/grinder/neural.rs`) — so a record carrying both
    /// settles on whichever landed last. `BuiltinEffectType::patch_precedence`
    /// puts `neuralEnabled` first, so the render is `engineMode`'s: index 1
    /// is Capture, which replaces the circuit preamp and tone stack outright,
    /// and is audible against Circuit on any material — no neural model is
    /// loaded, so Capture's own output is silence, the starkest difference
    /// the two modes can render.
    #[test]
    fn a_grinder_patch_builds_one_amp_whatever_order_the_record_draws() {
        const TOLERANCE: f32 = 1e-6;
        /// Fresh draws of the same record. A `HashMap` seeds its iteration
        /// order per instance, so a mapper emitting in arrival order would
        /// pass a share of its runs.
        const DRAWS: usize = 16;

        fn render(parameter_values: Value) -> Vec<f32> {
            render_grinder_clip(parameter_values)
        }

        let record = json!({
            "neuralEnabled": 0.0,
            "engineMode": 1.0,
            "cabEnabled": 0.0
        });

        let first = render(record.clone());
        for draw in 0..DRAWS {
            assert_eq!(
                max_abs_difference(&render(record.clone()), &first),
                0.0,
                "draw {draw}: the same record rendered different samples"
            );
        }

        let engine_mode_alone = render(json!({ "engineMode": 1.0, "cabEnabled": 0.0 }));
        let neural_enabled_alone = render(json!({ "neuralEnabled": 0.0, "cabEnabled": 0.0 }));

        assert!(
            max_abs_difference(&first, &engine_mode_alone) <= TOLERANCE,
            "the exact engine mode did not win over the simplification that aliases it \
             (largest difference {})",
            max_abs_difference(&first, &engine_mode_alone)
        );
        assert!(
            max_abs_difference(&first, &neural_enabled_alone) > TOLERANCE,
            "neuralEnabled alone renders the same samples as engineMode, so this spec cannot \
             tell the two orders apart"
        );
    }

    /// A camelCase key is a grinder's own spelling, not a foreign case a
    /// shape check must translate — it is admitted exactly like any
    /// well-shaped name, whether the engine has it as a fixed automatable
    /// slot (`inputGain`) or as one of the dynamically named neural
    /// convolution weights (`neuralCustomConvWeight3_2`,
    /// `crates/daw-dsp/src/grinder/neural.rs`).
    #[test]
    fn a_camel_case_grinder_key_is_admitted_by_shape() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device(
                "d-gri",
                "grinder",
                json!({ "inputGain": 3.0, "neuralCustomConvWeight3_2": 0.1 }),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("grinder's own vocabulary is spelled in camelCase");

        assert!(
            builtin_param_writes(&mapped.ops).is_empty(),
            "a grinder patch is applied control-side, not over the command ring: {:?}",
            builtin_param_writes(&mapped.ops)
        );
    }

    /// A bacteria device is registered as an insert: no note store, and an
    /// `Effect` splice.
    ///
    /// The same law [`a_crust_device_registers_as_an_effect_without_a_note_store`]
    /// proves for the limiter, applied to the multi-effect:
    /// `BuiltinEffectType::sounds_notes` is the one registry either decision
    /// reads, and a creative multi-effect sounds nothing of its own.
    #[test]
    fn a_bacteria_device_registers_as_an_effect_without_a_note_store() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device("d-bac", "bacteria", json!({}))),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a bacteria device has a native body");

        assert!(
            mapped.ops.iter().any(|op| matches!(
                op,
                GraphCommand::AddDetachedEffect(_, PluginCore::Bacteria(_), None)
            )),
            "the bacteria is not registered as a built-in body holding no note store"
        );
        assert_eq!(
            inserted_chain_kinds(&mapped.ops),
            vec![DeviceKind::Effect],
            "an insert spliced as a generator feeds the strip instead of processing it"
        );
    }

    /// [`render_builtin_clip`] for a bacteria over a 2 kHz tone.
    ///
    /// A tone rather than the sustained step the amp and the limiter are fed:
    /// the patch below separates two low-pass corners, and a corner is
    /// inaudible on a step — a low-pass passes DC whatever its cutoff is, so
    /// both renders would come out identical and the spec would report a patch
    /// that never landed as one that did. 2 kHz sits well above the 200 Hz
    /// corner and well below the 18 kHz one, so one render is rolled off and
    /// the other is not.
    fn render_bacteria_clip(parameter_values: Value) -> Vec<f32> {
        const RATE: f32 = 48_000.0;
        let material: Vec<f32> = (0..48_000)
            .map(|frame| {
                let t = frame as f32 / RATE;
                0.5 * (2.0 * std::f32::consts::PI * 2_000.0 * t).sin()
            })
            .collect();

        render_builtin_clip("bacteria", "d-bac", parameter_values, material)
    }

    /// A bacteria's patch is written into the instance on the mapping thread
    /// and no `SetParam` command carries any of it.
    ///
    /// The same law the instruments, crust and grinder are held to above, and
    /// for the same reason: the command ring is finite, and a multi-effect's
    /// record is its globals plus six bands' worth of band-prefixed names. It
    /// carries one more reason of its own — one of the engine's names allocates
    /// when it lands, and this thread is the only one allowed to run it
    /// (`BACTERIA_CONTROL_THREAD_ONLY`, `crates/daw-engine/src/scheduler.rs`).
    ///
    /// The render is what says the patch was applied rather than merely not
    /// sent, and the oracle is the largest sample-by-sample difference between
    /// two whole renders: a filter's output tracks its input on every sample,
    /// it does not converge to a level.
    #[test]
    fn a_bacteria_patch_is_applied_control_side_and_carries_no_set_param_op() {
        const TOLERANCE: f32 = 1e-6;

        let mapped = map_unbound_batch(
            &batch(strip_with_device(
                "d-bac",
                "bacteria",
                json!({ "band0_filterEnabled": 1.0, "band0_filterCutoff": 200.0 }),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("one of the multi-effect's own names is a bacteria parameter address");

        assert!(
            builtin_param_writes(&mapped.ops).is_empty(),
            "the bacteria's patch was sent over the command ring: {:?}",
            builtin_param_writes(&mapped.ops)
        );

        let low_corner = render_bacteria_clip(
            json!({ "band0_filterEnabled": 1.0, "band0_filterCutoff": 200.0 }),
        );
        let high_corner = render_bacteria_clip(
            json!({ "band0_filterEnabled": 1.0, "band0_filterCutoff": 18000.0 }),
        );

        assert!(
            high_corner.iter().any(|&sample| sample.abs() > 0.0),
            "the open-corner render is silence, so the comparison below proves nothing"
        );
        assert!(
            max_abs_difference(&low_corner, &high_corner) > TOLERANCE,
            "the filter corner in the patch never reached the instance the mapper built \
             (largest difference {})",
            max_abs_difference(&low_corner, &high_corner)
        );
    }

    // ── Modulation-assignment table (#4685 slice 2) ─────────────────────────

    /// [`render_builtin_clip`] for a bacteria device that also carries a
    /// modulation-assignment table at construction, which that helper's
    /// device literal has no slot for.
    fn render_bacteria_clip_with_mod_assignments(
        parameter_values: Value,
        mod_assignments: Value,
    ) -> Vec<f32> {
        const RATE: f32 = 48_000.0;
        const FRAMES: usize = 4_800;
        let material: Vec<f32> = (0..48_000)
            .map(|frame| {
                let t = frame as f32 / RATE;
                0.5 * (2.0 * std::f32::consts::PI * 2_000.0 * t).sin()
            })
            .collect();
        let mut samples = TimelineSamplePool::default();
        samples.insert(
            "source-a".to_string(),
            TimelineSample {
                left: material.clone().into(),
                right: material.into(),
                sample_rate: RATE,
            },
        );

        render_offline_batch(
            &batch(json!([
                {
                    "kind": "create-track-strip",
                    "trackId": "t1",
                    "name": "Bus",
                    "state": strip_state(1.0),
                    "devices": [ { "id": "d-bac", "type": "bacteria", "bypassed": false,
                                   "parameterValues": parameter_values,
                                   "modAssignments": mod_assignments } ],
                    "honorMuted": true,
                    "contributesAudio": true
                },
                {
                    "kind": "schedule-clip",
                    "playback": {
                        "trackId": "t1",
                        "source": { "sourceId": "source-a" },
                        "startTime": 0,
                        "sourceOffsetSeconds": 0,
                        "durationSeconds": 0.1,
                        "playbackRate": 1,
                        "gain": 1,
                        "fade": { "microFadeSeconds": 0 }
                    }
                }
            ])),
            &samples,
            &mut LevainBankStore::default(),
            FRAMES,
            RATE,
        )
        .expect("a bacteria body carrying mod assignments renders offline")
    }

    /// A bacteria device's `modAssignments` at construction reaches the same
    /// instance `PluginCore::bacteria_with_patch` builds, and the row it
    /// carries is audible: the mapper's own door for the table is
    /// [`DevicePayload::mod_assignments`], not a `SetParam` command, so a
    /// device registering the right body proves nothing about whether the
    /// row was actually applied — only a render comparison does.
    #[test]
    fn a_bacteria_device_with_one_mod_assignment_row_maps_and_the_engine_plays_it() {
        const TOLERANCE: f32 = 1e-6;

        let mapped = map_unbound_batch(
            &batch(json!([{
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Bus",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-bac", "type": "bacteria", "bypassed": false,
                               "parameterValues": json!({}),
                               "modAssignments": [
                                   { "sourceId": 0, "targetParam": 1, "amount": 0.8 }
                               ] } ],
                "honorMuted": true,
                "contributesAudio": true
            }])),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a bacteria device carrying one mod-assignment row maps");

        assert!(
            mapped.ops.iter().any(|op| matches!(
                op,
                GraphCommand::AddDetachedEffect(_, PluginCore::Bacteria(_), _)
            )),
            "the bacteria device did not register a built-in body"
        );

        let with_row = render_bacteria_clip_with_mod_assignments(
            json!({}),
            json!([ { "sourceId": 0, "targetParam": 1, "amount": 0.8 } ]),
        );
        let without_row = render_bacteria_clip_with_mod_assignments(json!({}), json!([]));
        assert!(
            max_abs_difference(&with_row, &without_row) > TOLERANCE,
            "a mod-assignment row present at construction never reached the built body \
             (largest difference {})",
            max_abs_difference(&with_row, &without_row)
        );
    }

    /// `modAssignments` on any device type but bacteria has no engine
    /// vocabulary to apply it against, so the batch refuses whole rather than
    /// silently dropping the field.
    #[test]
    fn mod_assignments_on_a_non_bacteria_device_refuses_naming_the_device() {
        let refusal = map_unbound_batch(
            &batch(json!([{
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Lead",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-glu", "type": "gluten", "bypassed": false,
                               "parameterValues": json!({}),
                               "modAssignments": [
                                   { "sourceId": 0, "targetParam": 1, "amount": 0.5 }
                               ] } ],
                "honorMuted": true,
                "contributesAudio": true
            }])),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("modAssignments on a non-bacteria device must refuse");

        assert!(
            refusal.contains("d-glu") && refusal.contains("modAssignments"),
            "the refusal must name the device and the field, got: {refusal}"
        );
    }

    /// A hosted plugin returns before the builtin-only checks even run, so
    /// the refusal above has to sit ahead of that arm too, not only ahead of
    /// the builtin match: an attached hosted instance must not be allowed to
    /// carry `modAssignments` through untouched.
    #[test]
    fn mod_assignments_on_an_attached_hosted_device_refuses_naming_the_device() {
        let refusal = map_bound_batch(
            &batch(json!([{
                "kind": "create-track-strip",
                "trackId": "lead",
                "name": "Lead",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-plugin", "name": "Pro-Q", "type": "plugin",
                               "bypassed": false, "parameterValues": {},
                               "externalPluginId": "com.fabfilter.proq",
                               "externalInstanceId": "inst-1",
                               "modAssignments": [
                                   { "sourceId": 0, "targetParam": 1, "amount": 0.5 }
                               ] } ],
                "honorMuted": true,
                "contributesAudio": true
            }])),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
            &attached("inst-1", 1_007),
        )
        .expect_err("modAssignments on an attached hosted device must refuse");

        assert!(
            refusal.contains("d-plugin") && refusal.contains("modAssignments"),
            "the refusal must name the device and the field, got: {refusal}"
        );
    }

    /// Crumbs is spliced from its own attached instance and also returns
    /// before the builtin match, so the same refusal must sit ahead of it
    /// too: an attached Crumbs sampler must not be allowed to carry
    /// `modAssignments` through untouched either.
    #[test]
    fn mod_assignments_on_an_attached_crumbs_device_refuses_naming_the_device() {
        let refusal = map_crumbs_batch(
            &batch(json!([{
                "kind": "create-track-strip",
                "trackId": "pads",
                "name": "Pads",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-crumbs", "name": "Crumbs", "type": "builtin-crumbs",
                               "bypassed": false, "parameterValues": json!({}),
                               "modAssignments": [
                                   { "sourceId": 0, "targetParam": 1, "amount": 0.5 }
                               ] } ],
                "honorMuted": true,
                "contributesAudio": true
            }])),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
            &attached_crumbs_lookup(),
        )
        .expect_err("modAssignments on an attached Crumbs device must refuse");

        assert!(
            refusal.contains("d-crumbs") && refusal.contains("modAssignments"),
            "the refusal must name the device and the field, got: {refusal}"
        );
    }

    /// A bacteria device naming more rows than the engine's table holds at
    /// construction refuses whole rather than silently truncating — the same
    /// law [`MAX_BACTERIA_MOD_ASSIGNMENTS`] enforces on the immediate door.
    #[test]
    fn a_bacteria_device_naming_past_the_ceiling_of_mod_assignments_at_construction_refuses() {
        let rows: Vec<Value> = (0..MAX_BACTERIA_MOD_ASSIGNMENTS + 1)
            .map(|index| json!({ "sourceId": 0, "targetParam": 1, "amount": 0.01 * index as f64 }))
            .collect();

        let refusal = map_unbound_batch(
            &batch(json!([{
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Bus",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-bac", "type": "bacteria", "bypassed": false,
                               "parameterValues": json!({}),
                               "modAssignments": rows } ],
                "honorMuted": true,
                "contributesAudio": true
            }])),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a mod-assignments table past the ceiling at construction must refuse");

        assert!(
            refusal.contains("d-bac") && refusal.contains("65"),
            "the refusal must name the device and the count, got: {refusal}"
        );
    }

    /// A bacteria device naming a mod-assignment row whose `source_id`
    /// addresses no engine modulation source refuses whole at construction —
    /// `BacteriaEngine::add_mod_assignment`
    /// (`crates/daw-dsp/src/bacteria/engine.rs`) would otherwise drop just
    /// that row with a bare `return` and silently admit the rest of the
    /// table.
    #[test]
    fn a_bacteria_device_naming_a_mod_assignment_source_id_past_the_ceiling_at_construction_refuses(
    ) {
        let refusal = map_unbound_batch(
            &batch(json!([{
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Bus",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-bac", "type": "bacteria", "bypassed": false,
                               "parameterValues": json!({}),
                               "modAssignments": [
                                   { "sourceId": 0, "targetParam": 1, "amount": 0.5 },
                                   { "sourceId": BACTERIA_MOD_SOURCE_COUNT, "targetParam": 1,
                                     "amount": 0.5 }
                               ] } ],
                "honorMuted": true,
                "contributesAudio": true
            }])),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a sourceId naming no engine source at construction must refuse");

        assert!(
            refusal.contains("d-bac") && refusal.contains("sourceId"),
            "the refusal must name the device and the field, got: {refusal}"
        );
    }

    /// A bacteria device naming a mod-assignment row whose `target_param`
    /// addresses no engine modulation target refuses whole at construction,
    /// for the same reason the `source_id` case above does.
    #[test]
    fn a_bacteria_device_naming_a_mod_assignment_target_param_past_the_ceiling_at_construction_refuses(
    ) {
        let refusal = map_unbound_batch(
            &batch(json!([{
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Bus",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-bac", "type": "bacteria", "bypassed": false,
                               "parameterValues": json!({}),
                               "modAssignments": [
                                   { "sourceId": 0, "targetParam": 1, "amount": 0.5 },
                                   { "sourceId": 0, "targetParam": BACTERIA_MOD_TARGET_COUNT,
                                     "amount": 0.5 }
                               ] } ],
                "honorMuted": true,
                "contributesAudio": true
            }])),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a targetParam naming no engine target at construction must refuse");

        assert!(
            refusal.contains("d-bac") && refusal.contains("targetParam"),
            "the refusal must name the device and the field, got: {refusal}"
        );
    }

    /// JSON syntax has no token for `NaN` or `Infinity` at all, so no wire
    /// batch can ever spell this field non-finite directly that way. A finite
    /// JSON double past `f32`'s range is a different story: it decodes to a
    /// finite `f64` and only becomes an infinite `f32` once serde narrows it
    /// into [`ModAssignmentPayload::amount`], which is exactly the wire path
    /// [`a_bacteria_device_naming_a_mod_assignment_amount_past_f32_range_at_construction_refuses`]
    /// exercises below with a literal `1e39`. This test instead constructs
    /// the `f32::NAN` payload directly — the one non-finite value no JSON
    /// literal can produce — to prove the type-level guard still refuses it.
    #[test]
    fn a_non_finite_mod_assignment_amount_refuses_at_the_type_level() {
        assert!(
            serde_json::from_str::<f32>("1e400").is_err(),
            "fixture: a JSON literal cannot carry a non-finite number at all"
        );

        let device = DevicePayload {
            grinder_model: None,
            id: "d-bac".to_string(),
            name: None,
            device_type: "bacteria".to_string(),
            bypassed: false,
            parameter_values: HashMap::new(),
            external_plugin_id: None,
            external_instance_id: None,
            sample_bank_key: None,
            mod_assignments: Some(vec![ModAssignmentPayload {
                source_id: 0,
                target_param: 1,
                amount: f32::NAN,
            }]),
        };
        let mut ops = Vec::new();
        let refusal = map_device(
            &device,
            &mut GraphRegistry::default(),
            true,
            MapEnv {
                sample_rate: 48_000.0,
                hosted: &mut HostedInstances::default(),
                attached_crumbs: &mut AttachedCrumbs::default(),
                levain_banks: &mut LevainBankStore::default(),
                ops: &mut ops,
            },
        )
        .expect_err("a non-finite mod-assignment amount must refuse");

        assert!(
            matches!(refusal, GraphRefusal::ForDevice { ref device_id, .. } if device_id == "d-bac"),
            "the refusal must name the device, got: {refusal:?}"
        );
        assert_eq!(
            refusal.to_string(),
            "device 'd-bac' modAssignments amount is not a finite number"
        );
    }

    /// A finite JSON double past `f32`'s range reaches this door on the wire:
    /// `1e39` decodes cleanly into [`ModAssignmentPayload::amount`]'s `f64`
    /// intermediate and only becomes `f32::INFINITY` once serde narrows the
    /// field, so this refusal — unlike the type-level one above — is one a
    /// real batch can actually trigger. The shared TypeScript helper
    /// (`resolveMappedBacteriaModAssignments`/`mapBacteriaModAssignments`,
    /// `src/modules/Bacteria/models/BacteriaModulationIds.ts`) is what keeps
    /// a well-behaved caller from ever sending one — refusing the whole table
    /// itself once a scaled amount is not finite as `f32` — so this door's
    /// own refusal is defence in depth for untrusted IPC, not the mechanism a
    /// product caller relies on (#4685 slice 2).
    #[test]
    fn a_bacteria_device_naming_a_mod_assignment_amount_past_f32_range_at_construction_refuses() {
        let refusal = map_unbound_batch(
            &batch(json!([{
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Bus",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-bac", "type": "bacteria", "bypassed": false,
                               "parameterValues": json!({}),
                               "modAssignments": [{ "sourceId": 0, "targetParam": 1, "amount": 1e39 }] } ],
                "honorMuted": true,
                "contributesAudio": true
            }])),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a mod-assignment amount past f32 range must refuse");

        assert!(
            refusal.contains("d-bac") && refusal.contains("finite"),
            "the refusal must name the device and the reason, got: {refusal}"
        );
    }

    /// A registry already holding one mapped bacteria device, for the
    /// immediate `set-device-mod-assignments` door's own tests: those write
    /// against an already-built strip, the same way a live edit reaches an
    /// already-playing session.
    fn registry_with_mapped_bacteria(
        device_id: &str,
        track_id: &str,
        effect_id: usize,
    ) -> GraphRegistry {
        let mut registry = GraphRegistry::default();
        registry.strips.insert(
            track_id.to_string(),
            StripEntry {
                native_id: 1,
                kind: StripKind::Track,
                vca_multiplier: 1.0,
                contributes_audio: true,
                device_ids: vec![device_id.to_string()],
                clips: Arc::new(Vec::new()),
                send_bus_ids: Vec::new(),
                output: StripOutput::Master,
            },
        );
        registry.devices.insert(
            device_id.to_string(),
            DeviceEntry {
                native_effect_id: effect_id,
                strip_id: track_id.to_string(),
                origin: DeviceOrigin::Builtin(BuiltinEffectType::Bacteria),
                scoring_telemetry: None,
            },
        );
        registry
    }

    /// A 2-row `set-device-mod-assignments` write expands into the engine's
    /// own clear-then-re-add, in row order: the table has no per-entry
    /// removal, so every write replaces the whole thing.
    #[test]
    fn set_device_mod_assignments_with_two_rows_expands_into_clear_then_two_adds() {
        let mut registry = registry_with_mapped_bacteria("d-bac", "t1", 7);
        let mapped = map_unbound_batch(
            &batch(json!([
                { "kind": "set-device-mod-assignments", "trackId": "t1", "deviceId": "d-bac",
                  "assignments": [
                      { "sourceId": 0, "targetParam": 1, "amount": 0.5 },
                      { "sourceId": 1, "targetParam": 2, "amount": -0.25 }
                  ] }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("a 2-row mod-assignments write on a mapped bacteria device maps");

        assert!(
            matches!(
                mapped.ops.as_slice(),
                [
                    GraphCommand::ClearModAssignments(7),
                    GraphCommand::AddModAssignment {
                        effect_id: 7,
                        source_id: 0,
                        target_param: 1,
                        ..
                    },
                    GraphCommand::AddModAssignment {
                        effect_id: 7,
                        source_id: 1,
                        target_param: 2,
                        ..
                    },
                ]
            ),
            "a 2-row write must expand into a clear followed by one add per row in order, got \
             {} ops",
            mapped.ops.len()
        );
    }

    /// An empty `set-device-mod-assignments` table clears and adds nothing
    /// back — the door a user's last row removal reaches the engine through.
    #[test]
    fn set_device_mod_assignments_with_an_empty_table_yields_only_the_clear() {
        let mut registry = registry_with_mapped_bacteria("d-bac", "t1", 7);
        let mapped = map_unbound_batch(
            &batch(json!([
                { "kind": "set-device-mod-assignments", "trackId": "t1", "deviceId": "d-bac",
                  "assignments": [] }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("an empty mod-assignments write on a mapped bacteria device maps");

        assert!(
            matches!(
                mapped.ops.as_slice(),
                [GraphCommand::ClearModAssignments(7)]
            ),
            "an empty table must clear and add nothing back, got {} ops",
            mapped.ops.len()
        );
    }

    /// An unknown device refuses by name, exactly as every other immediate
    /// device write does.
    #[test]
    fn set_device_mod_assignments_on_an_unknown_device_refuses() {
        let refusal = map_unbound_batch(
            &batch(json!([
                { "kind": "set-device-mod-assignments", "trackId": "t1", "deviceId": "d-missing",
                  "assignments": [] }
            ])),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("an unknown device must refuse");

        assert!(
            refusal.contains("d-missing"),
            "the refusal must name the device, got: {refusal}"
        );
    }

    /// A device write naming a strip other than the one the device actually
    /// sits on refuses by name, exactly as `set-device-parameters` does.
    #[test]
    fn set_device_mod_assignments_on_the_wrong_strip_refuses() {
        let mut registry = registry_with_mapped_bacteria("d-bac", "t1", 7);
        let refusal = map_unbound_batch(
            &batch(json!([
                { "kind": "set-device-mod-assignments", "trackId": "t-other", "deviceId": "d-bac",
                  "assignments": [] }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a device write naming the wrong strip must refuse");

        assert!(
            refusal.contains("d-bac") && refusal.contains("t-other"),
            "the refusal must name the device and the strip it does not sit on, got: {refusal}"
        );
    }

    /// A non-bacteria built-in has no engine table this door could ever
    /// address, so it refuses by name rather than silently doing nothing.
    #[test]
    fn set_device_mod_assignments_on_a_non_bacteria_builtin_refuses() {
        let mut registry = GraphRegistry::default();
        registry.strips.insert(
            "t1".to_string(),
            StripEntry {
                native_id: 1,
                kind: StripKind::Track,
                vca_multiplier: 1.0,
                contributes_audio: true,
                device_ids: vec!["d-glu".to_string()],
                clips: Arc::new(Vec::new()),
                send_bus_ids: Vec::new(),
                output: StripOutput::Master,
            },
        );
        registry.devices.insert(
            "d-glu".to_string(),
            DeviceEntry {
                native_effect_id: 3,
                strip_id: "t1".to_string(),
                origin: DeviceOrigin::Builtin(BuiltinEffectType::Gluten),
                scoring_telemetry: None,
            },
        );

        let refusal = map_unbound_batch(
            &batch(json!([
                { "kind": "set-device-mod-assignments", "trackId": "t1", "deviceId": "d-glu",
                  "assignments": [] }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a non-bacteria built-in must refuse a mod-assignments write");

        assert!(
            refusal.contains("d-glu") && refusal.contains("not a bacteria"),
            "the refusal must name the device and the reason, got: {refusal}"
        );
    }

    /// A table past the ceiling on the immediate door refuses whole, the same
    /// as it does at construction.
    #[test]
    fn set_device_mod_assignments_past_the_ceiling_refuses() {
        let mut registry = registry_with_mapped_bacteria("d-bac", "t1", 7);
        let rows: Vec<Value> = (0..MAX_BACTERIA_MOD_ASSIGNMENTS + 1)
            .map(|index| json!({ "sourceId": 0, "targetParam": 1, "amount": 0.01 * index as f64 }))
            .collect();

        let refusal = map_unbound_batch(
            &batch(json!([
                { "kind": "set-device-mod-assignments", "trackId": "t1", "deviceId": "d-bac",
                  "assignments": rows }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect_err("65 rows on the immediate door must refuse");

        assert!(
            refusal.contains("65"),
            "the refusal must name the count past the ceiling, got: {refusal}"
        );
    }

    /// A `sourceId` naming no engine modulation source refuses the whole live
    /// door write, the same law the construction-time check enforces —
    /// `BacteriaEngine::add_mod_assignment`
    /// (`crates/daw-dsp/src/bacteria/engine.rs`) would otherwise drop just
    /// that row with a bare `return` and admit the rest of the batch alone.
    #[test]
    fn set_device_mod_assignments_with_a_source_id_naming_no_engine_source_refuses() {
        let mut registry = registry_with_mapped_bacteria("d-bac", "t1", 7);
        let refusal = map_unbound_batch(
            &batch(json!([
                { "kind": "set-device-mod-assignments", "trackId": "t1", "deviceId": "d-bac",
                  "assignments": [
                      { "sourceId": BACTERIA_MOD_SOURCE_COUNT, "targetParam": 1, "amount": 0.5 }
                  ] }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a sourceId naming no engine source on the live door must refuse");

        assert!(
            refusal.contains("sourceId") && refusal.contains("d-bac"),
            "the refusal must name the field and the device, got: {refusal}"
        );
    }

    /// A `targetParam` naming no engine modulation target refuses the whole
    /// live door write, for the same reason the `sourceId` case above does.
    #[test]
    fn set_device_mod_assignments_with_a_target_param_naming_no_engine_target_refuses() {
        let mut registry = registry_with_mapped_bacteria("d-bac", "t1", 7);
        let refusal = map_unbound_batch(
            &batch(json!([
                { "kind": "set-device-mod-assignments", "trackId": "t1", "deviceId": "d-bac",
                  "assignments": [
                      { "sourceId": 0, "targetParam": BACTERIA_MOD_TARGET_COUNT, "amount": 0.5 }
                  ] }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a targetParam naming no engine target on the live door must refuse");

        assert!(
            refusal.contains("targetParam") && refusal.contains("d-bac"),
            "the refusal must name the field and the device, got: {refusal}"
        );
    }

    /// The ids one below each ceiling name the last real engine source and
    /// target, so a row carrying both maps rather than refuses — the
    /// boundary the two refusal tests above approach from the other side.
    #[test]
    fn set_device_mod_assignments_at_the_source_and_target_boundary_is_accepted() {
        let mut registry = registry_with_mapped_bacteria("d-bac", "t1", 7);
        let mapped = map_unbound_batch(
            &batch(json!([
                { "kind": "set-device-mod-assignments", "trackId": "t1", "deviceId": "d-bac",
                  "assignments": [
                      { "sourceId": BACTERIA_MOD_SOURCE_COUNT - 1,
                        "targetParam": BACTERIA_MOD_TARGET_COUNT - 1, "amount": 0.5 }
                  ] }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("a row at the boundary of both ceilings must map");

        assert!(
            matches!(
                mapped.ops.as_slice(),
                [
                    GraphCommand::ClearModAssignments(7),
                    GraphCommand::AddModAssignment {
                        effect_id: 7,
                        source_id,
                        target_param,
                        ..
                    },
                ] if *source_id as usize == BACTERIA_MOD_SOURCE_COUNT - 1
                    && *target_param as usize == BACTERIA_MOD_TARGET_COUNT - 1
            ),
            "a boundary row must map to a clear plus one add carrying those ids, got {} ops",
            mapped.ops.len()
        );
    }

    /// The live door's own mirror of the construction-time refusal
    /// (`a_bacteria_device_naming_a_mod_assignment_amount_past_f32_range_at_construction_refuses`
    /// above): `1e39` decodes cleanly into `ModAssignmentPayload::amount`'s
    /// `f64` intermediate and only becomes `f32::INFINITY` once serde narrows
    /// the field, so an edit landing on a device already mapped must refuse
    /// it exactly as construction does, rather than forwarding an infinite
    /// amount into `GraphCommand::AddModAssignment`.
    #[test]
    fn set_device_mod_assignments_with_an_amount_past_f32_range_refuses() {
        let mut registry = registry_with_mapped_bacteria("d-bac", "t1", 7);
        let refusal = map_unbound_batch(
            &batch(json!([
                { "kind": "set-device-mod-assignments", "trackId": "t1", "deviceId": "d-bac",
                  "assignments": [{ "sourceId": 0, "targetParam": 1, "amount": 1e39 }] }
            ])),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect_err("a mod-assignment amount past f32 range on the live door must refuse");

        assert!(
            refusal.contains("finite"),
            "the refusal must name the reason, got: {refusal}"
        );
    }

    /// A 65th identical modulation-assignment row accepted would change the
    /// engine's accumulated offset for the target every one of these rows
    /// shares (`param_offsets[target] += source * amount`,
    /// `crates/daw-dsp/src/bacteria/engine.rs`), so a render that ends up
    /// bit-identical between a 64-row and a 65-row table proves the real
    /// engine refused the 65th — which is what [`MAX_BACTERIA_MOD_ASSIGNMENTS`]
    /// claims happens, without this crate ever reading `daw_dsp`'s own
    /// (private) ceiling to check the two agree.
    #[test]
    fn a_bacteria_mod_assignment_table_past_the_mirrored_ceiling_is_refused_by_the_engine_too() {
        const RATE: f32 = 48_000.0;
        // LFO1 -> band0 gain; LFO1 free-runs every sample regardless of
        // whatever else the engine is doing, so its contribution never
        // depends on anything but the assignment table itself.
        let row = (0u8, 1u16, 0.9f32);
        let sixty_four: Vec<(u8, u16, f32)> = vec![row; MAX_BACTERIA_MOD_ASSIGNMENTS];
        let mut sixty_five = sixty_four.clone();
        sixty_five.push(row);

        let render = |rows: &[(u8, u16, f32)]| {
            let mut engine = daw_dsp::bacteria::engine::BacteriaEngine::new(RATE);
            for &(source_id, target_param, amount) in rows {
                engine.add_mod_assignment(source_id, target_param, amount);
            }
            let mut left = vec![0.3f32; 256];
            let mut right = vec![0.3f32; 256];
            engine.process_block(&mut left, &mut right);
            (left, right)
        };

        assert_eq!(
            render(&sixty_four),
            render(&sixty_five),
            "a 65th mod-assignment row changed the render, so the engine did not refuse it at \
             this crate's mirrored ceiling of {MAX_BACTERIA_MOD_ASSIGNMENTS}"
        );
    }

    /// Proves [`BACTERIA_MOD_SOURCE_COUNT`] against the real (private) engine
    /// ceiling without reading it, the same way the row-count mirror proof
    /// above does: render A is 64 valid rows filling the table; render B
    /// replaces one interior row with a `source_id` at the mirrored ceiling —
    /// an address `BacteriaEngine::add_mod_assignment` refuses, so the row
    /// after it takes the freed 64th slot and B ends up identical to A;
    /// render C instead uses `source_id` one below the ceiling — an address
    /// the engine accepts, so that row itself consumes the 64th slot and the
    /// row after it is dropped for the table being full, changing the render.
    /// A mirror one too high would make B differ from A (the engine would
    /// have accepted the address B means to test); one too low would make C
    /// match A (the engine would have refused it too).
    #[test]
    fn a_bacteria_mod_assignment_source_id_past_the_mirrored_ceiling_is_refused_by_the_engine_too()
    {
        const RATE: f32 = 48_000.0;
        // LFO1 -> band0 gain; LFO1 free-runs every sample regardless of
        // whatever else the engine is doing, so its contribution never
        // depends on anything but the assignment table itself.
        let valid_row = (0u8, 1u16, 0.9f32);

        let render = |rows: &[(u8, u16, f32)]| {
            let mut engine = daw_dsp::bacteria::engine::BacteriaEngine::new(RATE);
            for &(source_id, target_param, amount) in rows {
                engine.add_mod_assignment(source_id, target_param, amount);
            }
            let mut left = vec![0.3f32; 256];
            let mut right = vec![0.3f32; 256];
            engine.process_block(&mut left, &mut right);
            (left, right)
        };

        let a: Vec<(u8, u16, f32)> = vec![valid_row; 64];

        let mut b: Vec<(u8, u16, f32)> = vec![valid_row; 63];
        b.push((BACTERIA_MOD_SOURCE_COUNT as u8, 1, 0.9));
        b.push(valid_row);

        let mut c: Vec<(u8, u16, f32)> = vec![valid_row; 63];
        c.push((BACTERIA_MOD_SOURCE_COUNT as u8 - 1, 1, 0.0));
        c.push(valid_row);

        assert_eq!(
            render(&a),
            render(&b),
            "the engine accepted a sourceId at the mirrored ceiling of \
             {BACTERIA_MOD_SOURCE_COUNT}, so this crate's mirror is stale"
        );
        assert_ne!(
            render(&a),
            render(&c),
            "the engine refused a sourceId one below the mirrored ceiling of \
             {BACTERIA_MOD_SOURCE_COUNT}, so this crate's mirror is stale"
        );
    }

    /// Proves [`BACTERIA_MOD_TARGET_COUNT`] against the real (private) engine
    /// ceiling, by the same construction
    /// [`a_bacteria_mod_assignment_source_id_past_the_mirrored_ceiling_is_refused_by_the_engine_too`]
    /// uses for `source_id`, varying `target_param` instead.
    #[test]
    fn a_bacteria_mod_assignment_target_param_past_the_mirrored_ceiling_is_refused_by_the_engine_too(
    ) {
        const RATE: f32 = 48_000.0;
        let valid_row = (0u8, 1u16, 0.9f32);

        let render = |rows: &[(u8, u16, f32)]| {
            let mut engine = daw_dsp::bacteria::engine::BacteriaEngine::new(RATE);
            for &(source_id, target_param, amount) in rows {
                engine.add_mod_assignment(source_id, target_param, amount);
            }
            let mut left = vec![0.3f32; 256];
            let mut right = vec![0.3f32; 256];
            engine.process_block(&mut left, &mut right);
            (left, right)
        };

        let a: Vec<(u8, u16, f32)> = vec![valid_row; 64];

        let mut b: Vec<(u8, u16, f32)> = vec![valid_row; 63];
        b.push((0, BACTERIA_MOD_TARGET_COUNT as u16, 0.9));
        b.push(valid_row);

        let mut c: Vec<(u8, u16, f32)> = vec![valid_row; 63];
        c.push((0, BACTERIA_MOD_TARGET_COUNT as u16 - 1, 0.0));
        c.push(valid_row);

        assert_eq!(
            render(&a),
            render(&b),
            "the engine accepted a targetParam at the mirrored ceiling of \
             {BACTERIA_MOD_TARGET_COUNT}, so this crate's mirror is stale"
        );
        assert_ne!(
            render(&a),
            render(&c),
            "the engine refused a targetParam one below the mirrored ceiling of \
             {BACTERIA_MOD_TARGET_COUNT}, so this crate's mirror is stale"
        );
    }

    /// Every latency a batch declares, as `(position, effect id, figure, line
    /// present)`.
    fn latency_declarations(ops: &[GraphCommand]) -> Vec<(usize, usize, usize, bool)> {
        ops.iter()
            .enumerate()
            .filter_map(|(position, op)| match op {
                GraphCommand::SetEffectLatency {
                    effect_id,
                    latency_frames,
                    dry_delay,
                } => Some((position, *effect_id, *latency_frames, dry_delay.is_some())),
                _ => None,
            })
            .collect()
    }

    /// Where a batch registers its bacteria body, and under which id.
    fn bacteria_registration(ops: &[GraphCommand]) -> (usize, usize) {
        ops.iter()
            .enumerate()
            .find_map(|(position, op)| match op {
                GraphCommand::AddDetachedEffect(effect_id, PluginCore::Bacteria(_), _) => {
                    Some((position, *effect_id))
                }
                _ => None,
            })
            .expect("the batch registers a bacteria body")
    }

    /// A bacteria declares the figure its engine reports, against the id the
    /// registration just gave the graph.
    ///
    /// The declaration has to follow the registration: the graph refuses a
    /// latency for an id its effect table does not hold, and the ring applies
    /// commands in the order they are pushed. The spectral stage is what makes
    /// the figure worth reading — a whole 2048-sample overlap-add window
    /// (`crates/daw-dsp/src/bacteria/stft.rs`) over the engine's own
    /// unoversampled default.
    ///
    /// The declaration carries no dry line, and that is read here rather than
    /// left to the engine: a line is read on the bypassed pass alone, where
    /// this body declares 0 and the pass hands the block on untouched, so a
    /// line shipped from the mapper would be fed on every block the body ran
    /// and read on none of them.
    #[test]
    fn a_bacteria_record_declares_the_latency_its_engine_reports() {
        const SPECTRAL_WINDOW: usize = 2_048;

        let mapped = map_unbound_batch(
            &batch(strip_with_device(
                "d-bac",
                "bacteria",
                json!({ "band0_spectralEnabled": 1.0 }),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a bacteria device has a native body");

        let (registration, effect_id) = bacteria_registration(&mapped.ops);
        let declarations = latency_declarations(&mapped.ops);

        assert_eq!(
            declarations.len(),
            1,
            "a bacteria's figure is declared once per registration: {declarations:?}"
        );
        let (position, declared_id, latency_frames, line_present) = declarations[0];
        assert_eq!(
            declared_id, effect_id,
            "the declaration names an id the batch never registered"
        );
        assert!(
            position > registration,
            "the latency is declared at {position}, ahead of the registration at {registration}, \
             so the graph has no effect to hold it against"
        );
        assert_eq!(
            latency_frames, SPECTRAL_WINDOW,
            "the declared figure is not the one the record's engine reports"
        );
        assert!(
            !line_present,
            "the declaration ships a dry line no pass of this body ever reads"
        );
    }

    /// A default record is declared too, at the figure its own engine reports
    /// for that record, and with no line.
    ///
    /// The declaration is unconditional rather than shipped only for a
    /// non-zero figure: a later write engaging a latent stage moves the figure
    /// on the audio thread, and the graph has to have been told which id to
    /// re-read it from. The default engine reports nothing, so the figure read
    /// here is zero — and no line goes with it, because a line is read on the
    /// bypassed pass alone and this body declares 0 there.
    #[test]
    fn a_default_bacteria_record_declares_its_default_figure_with_no_line() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device("d-bac", "bacteria", json!({}))),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a bacteria device has a native body");

        assert_eq!(
            latency_declarations(&mapped.ops)
                .iter()
                .map(|(_, _, latency_frames, line_present)| (*latency_frames, *line_present))
                .collect::<Vec<_>>(),
            vec![(0, false)],
            "a default bacteria is not declared at its default figure without a line"
        );
    }

    /// A bypassed record declares zero, and ships no line.
    ///
    /// A bypassed body delays nothing on either carrier, so declaring its
    /// reported window would hold every route meeting this strip back by a
    /// figure the strip's signal is not waiting for. Nor does a line stand in
    /// the figure's place: the bypassed pass is already the identity for this
    /// body, so a line would be dead weight on the audio thread rather than a
    /// hold. The spectral stage is what makes the zero worth reading — a whole
    /// 2048-sample window the same record declares un-bypassed.
    #[test]
    fn a_bypassed_bacteria_record_declares_zero_and_ships_no_line() {
        let mapped = map_unbound_batch(
            &batch(json!([{
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Lead",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-bac", "type": "bacteria", "bypassed": true,
                               "parameterValues": { "band0_spectralEnabled": 1.0 } } ],
                "honorMuted": true,
                "contributesAudio": true
            }])),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a bacteria device has a native body");

        let bypass_position = mapped
            .ops
            .iter()
            .position(|op| matches!(op, GraphCommand::SetBypass(_, true)))
            .expect("a bypassed record carries its bypass to the engine");
        let declarations = latency_declarations(&mapped.ops);

        assert_eq!(
            declarations
                .iter()
                .map(|(_, _, latency_frames, line_present)| (*latency_frames, *line_present))
                .collect::<Vec<_>>(),
            vec![(0, false)],
            "a bypassed bacteria is not declared at zero without a line"
        );
        assert!(
            declarations[0].0 < bypass_position,
            "the declaration lands at {} behind the bypass at {bypass_position}, so the graph \
             re-aims a figure the bypass has already answered",
            declarations[0].0
        );
    }

    #[test]
    fn proof_registry_refuses_unknown_initial_records_before_graph_publication() {
        let mut registry = GraphRegistry::default();
        let result = map_unbound_batch(
            &batch(strip_with_device(
                "d-proof",
                "proof",
                json!({"unknown_proof":1}),
            )),
            &mut registry,
            &sample_pool(),
            48_000.0,
        );
        assert!(
            result.is_err(),
            "unknown target was admitted as a native Proof patch"
        );
    }

    #[test]
    fn proof_registry_validates_actual_immediate_and_scheduled_command_routes() {
        let mut registry = GraphRegistry::default();
        map_unbound_batch(
            &batch(strip_with_device(
                "d-proof",
                "proof",
                json!({"lim_ceiling":-3}),
            )),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .unwrap();
        for (name, value) in [
            ("eq_band0Xfreq", 400.0),
            ("dither_mode", 3.0),
            ("eq_bypass", 2.0),
            ("dither_mode", 0.25),
            ("input_gain", 1e100),
            ("chain_order_0", 2.5),
        ] {
            let stamped = batch(
                json!([{"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-proof","parameterId":name},"write":{"shape":"step","value":value,"time":0}}]),
            );
            let immediate = batch(
                json!([{"kind":"set-device-parameters","trackId":"t1","deviceId":"d-proof","values":{(name):value}}]),
            );
            assert!(
                map_unbound_batch(&stamped, &mut registry.clone(), &sample_pool(), 48_000.0)
                    .is_err(),
                "scheduled {name}"
            );
            assert!(
                map_unbound_batch(&immediate, &mut registry.clone(), &sample_pool(), 48_000.0)
                    .is_err(),
                "immediate {name}"
            );
        }
        let ignored = batch(
            json!([{"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-proof","parameterId":"target_lufs"},"write":{"shape":"step","value":-14,"time":0}}]),
        );
        let mapped =
            map_unbound_batch(&ignored, &mut registry.clone(), &sample_pool(), 48_000.0).unwrap();
        assert!(!mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AutomateDeviceParam { .. } | GraphCommand::SetParam(..)
        )));
    }

    #[test]
    fn proof_registry_step_and_hold_share_exact_targets_and_queue_cancellation() {
        use daw_engine::timeline::{DeviceParamEvent, DeviceParamQueue};

        let samples = sample_pool();
        let mut registry = GraphRegistry::default();
        map_unbound_batch(
            &batch(strip_with_device("d-proof", "proof", json!({}))),
            &mut registry,
            &samples,
            48_000.0,
        )
        .unwrap();
        let effect_id = registry.devices["d-proof"].native_effect_id;
        let frequency = DeviceParamTarget::Builtin(DeviceParam::BuiltinNamed(
            builtin_named_parameter("eq_band0_freq", "d-proof").unwrap(),
        ));
        let ceiling = DeviceParamTarget::Builtin(DeviceParam::BuiltinNamed(
            builtin_named_parameter("lim_ceiling", "d-proof").unwrap(),
        ));
        let steps = batch(json!([
            {"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-proof","parameterId":"eq_band0_freq"},"write":{"shape":"step","value":400,"time":0.25}},
            {"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-proof","parameterId":"eq_band0_freq"},"write":{"shape":"step","value":800,"time":0.5}},
            {"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-proof","parameterId":"lim_ceiling"},"write":{"shape":"step","value":-6,"time":0.75}}
        ]));
        let mapped = map_unbound_batch(&steps, &mut registry, &samples, 48_000.0).unwrap();
        let writes = mapped
            .ops
            .iter()
            .map(|op| match op {
                GraphCommand::AutomateDeviceParam {
                    effect_id: mapped_effect,
                    param,
                    value,
                    at_frame,
                } => {
                    assert_eq!(*mapped_effect, effect_id);
                    (*param, *value, *at_frame)
                }
                _ => panic!("Proof Step must map to an exact scheduled parameter"),
            })
            .collect::<Vec<_>>();
        assert_eq!(
            writes,
            vec![
                (frequency, 400.0, 12_000),
                (frequency, 800.0, 24_000),
                (ceiling, -6.0, 36_000),
            ]
        );
        let mut engine_queue = DeviceParamQueue::new();
        for (param, value, at_frame) in writes {
            assert!(engine_queue.schedule(DeviceParamEvent {
                param,
                value,
                at_frame,
            }));
        }
        assert_eq!(
            registry.device_param_pending[&effect_id]
                .iter()
                .map(|stamp| (stamp.param, stamp.at_frame))
                .collect::<Vec<_>>(),
            vec![(frequency, 12_000), (frequency, 24_000), (ceiling, 36_000)]
        );

        // Hold carries no value: cancel its tail while retaining earlier
        // frequency and later ceiling, then admit the replacement separately.
        let hold = device_hold("t1", "d-proof", "eq_band0_freq", 0.5);
        let mapped = map_unbound_batch(
            &batch(json!([
                hold,
                {"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-proof","parameterId":"eq_band0_freq"},"write":{"shape":"step","value":1000,"time":0.625}}
            ])),
            &mut registry,
            &samples,
            48_000.0,
        )
        .unwrap();
        assert!(matches!(
            mapped.ops.as_slice(),
            [GraphCommand::HoldDeviceParam { effect_id: held_effect, param: held_param, at_frame: 24_000 },
             GraphCommand::AutomateDeviceParam { effect_id: written_effect, param: written_param, value: 1000.0, at_frame: 30_000 }]
                if *held_effect == effect_id && *written_effect == effect_id
                    && *held_param == frequency && *written_param == frequency
        ));
        for op in &mapped.ops {
            match op {
                GraphCommand::HoldDeviceParam {
                    param, at_frame, ..
                } => {
                    engine_queue.hold(*param, *at_frame);
                }
                GraphCommand::AutomateDeviceParam {
                    param,
                    value,
                    at_frame,
                    ..
                } => {
                    assert!(engine_queue.schedule(DeviceParamEvent {
                        param: *param,
                        value: *value,
                        at_frame: *at_frame,
                    }));
                }
                _ => panic!("expected the mapped Proof Hold or replacement Step"),
            }
        }
        let mut due = Vec::new();
        while let Some(event) = engine_queue.pop_due(36_000) {
            due.push((event.param, event.value, event.at_frame));
        }
        assert_eq!(
            due,
            vec![
                (frequency, 400.0, 12_000),
                (frequency, 1000.0, 30_000),
                (ceiling, -6.0, 36_000),
            ],
            "the mapped Hold must cancel the same tail in the real engine queue"
        );
        let retained = registry.device_param_pending[&effect_id]
            .iter()
            .map(|stamp| (stamp.param, stamp.at_frame))
            .collect::<Vec<_>>();
        assert_eq!(
            retained,
            vec![(frequency, 12_000), (ceiling, 36_000), (frequency, 30_000)]
        );

        for (parameter, time) in [
            ("unknown_proof", 0.5),
            ("eq_band0_freq", -1.0),
            ("eq_band0_freq", 1e20),
        ] {
            let before = registry.batches_sent;
            let refused = batch(json!([
                device_hold("t1", "d-proof", "eq_band0_freq", 0.0),
                device_hold("t1", "d-proof", parameter, time)
            ]));
            assert!(map_unbound_batch(&refused, &mut registry, &samples, 48_000.0).is_err());
            assert_eq!(registry.batches_sent, before);
            assert_eq!(
                registry.device_param_pending[&effect_id]
                    .iter()
                    .map(|stamp| (stamp.param, stamp.at_frame))
                    .collect::<Vec<_>>(),
                retained,
                "a later invalid Hold must not publish the earlier cancellation"
            );
        }
    }

    #[test]
    fn proof_registry_hold_ignores_metadata_and_graph_bypass_but_keeps_runtime_ab() {
        let samples = sample_pool();
        let mut registry = GraphRegistry::default();
        map_unbound_batch(
            &batch(strip_with_device("d-proof", "proof", json!({}))),
            &mut registry,
            &samples,
            48_000.0,
        )
        .unwrap();
        let effect_id = registry.devices["d-proof"].native_effect_id;
        for parameter in ["target_mode", "target_lufs", "bypass"] {
            let mapped = map_unbound_batch(
                &batch(json!([device_hold("t1", "d-proof", parameter, 0.5)])),
                &mut registry,
                &samples,
                48_000.0,
            )
            .unwrap();
            assert!(mapped.ops.is_empty(), "{parameter} has no DSP queue");
            assert!(registry.device_param_pending.is_empty());
        }
        for parameter in ["ab_bypass", "dither_bits"] {
            let mapped = map_unbound_batch(
                &batch(json!([device_hold("t1", "d-proof", parameter, 0.5)])),
                &mut registry,
                &samples,
                48_000.0,
            )
            .unwrap();
            let target = DeviceParamTarget::Builtin(DeviceParam::BuiltinNamed(
                builtin_named_parameter(parameter, "d-proof").unwrap(),
            ));
            assert!(matches!(
                mapped.ops.as_slice(),
                [GraphCommand::HoldDeviceParam { effect_id: held_effect, param, at_frame: 24_000 }]
                    if *held_effect == effect_id && *param == target
            ));
            assert!(
                registry.device_param_pending.is_empty(),
                "Hold charges no slot"
            );
        }
    }

    #[test]
    fn proof_product_wire_clamps_dither_bits_for_records_immediate_and_scheduled_writes() {
        let samples = sample_pool();
        for (raw, expected) in [
            (8.0, 16.0),
            (12.0, 16.0),
            (16.0, 16.0),
            (24.0, 24.0),
            (32.0, 24.0),
        ] {
            let patch = json!({"dither_mode":1,"dither_bits":raw,"dyneq_band0_freq":800});
            let values = serde_json::from_value(patch.clone()).unwrap();
            // map_device uses this exact admission result to build the saved
            // Proof body; inspecting it makes no claim about rendered PCM.
            let record = proof_parameter_writes(&values, true, "d-proof").unwrap();
            let mut registry = GraphRegistry::default();
            let mapped_record = map_unbound_batch(
                &batch(strip_with_device("d-proof", "proof", patch.clone())),
                &mut registry,
                &samples,
                48_000.0,
            )
            .unwrap();
            let effect_id = registry.devices["d-proof"].native_effect_id;
            let immediate = map_unbound_batch(
                &batch(json!([{"kind":"set-device-parameters","trackId":"t1","deviceId":"d-proof","values":patch}])),
                &mut registry.clone(),
                &samples,
                48_000.0,
            )
            .unwrap();
            let scheduled = map_unbound_batch(
                &batch(json!([
                    {"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-proof","parameterId":"dither_bits"},"write":{"shape":"step","value":raw,"time":0.5}},
                    {"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-proof","parameterId":"dyneq_band0_freq"},"write":{"shape":"step","value":800,"time":0.5}}
                ])),
                &mut registry.clone(),
                &samples,
                48_000.0,
            )
            .unwrap();

            assert!(mapped_record.ops.iter().any(|op| matches!(
                op,
                GraphCommand::AddDetachedEffect(id, PluginCore::Proof(_), None) if *id == effect_id
            )));
            assert_eq!(
                record
                    .iter()
                    .map(|(name, value)| (name.as_str().unwrap(), *value))
                    .collect::<Vec<_>>(),
                vec![
                    ("dither_bits", expected),
                    ("dither_mode", 1.0),
                    ("dyneq_band0_freq", 800.0)
                ],
                "saved product wire dither_bits={raw}"
            );
            assert_eq!(immediate.ops.len(), 3);
            for (op, (name, expected_value)) in immediate.ops.iter().zip([
                ("dither_bits", expected),
                ("dither_mode", 1.0),
                ("dyneq_band0_freq", 800.0),
            ]) {
                let parameter =
                    DeviceParam::BuiltinNamed(builtin_named_parameter(name, "d-proof").unwrap());
                assert!(
                    matches!(
                        op,
                        GraphCommand::SetParam(id, param, value)
                            if *id == effect_id && *param == parameter && *value == expected_value
                    ),
                    "immediate product wire {name} for dither_bits={raw}"
                );
            }
            assert_eq!(scheduled.ops.len(), 2);
            for (op, (name, expected_value)) in scheduled.ops.iter().zip([
                ("dither_bits", f64::from(expected)),
                ("dyneq_band0_freq", 800.0),
            ]) {
                let parameter = DeviceParamTarget::Builtin(DeviceParam::BuiltinNamed(
                    builtin_named_parameter(name, "d-proof").unwrap(),
                ));
                assert!(
                    matches!(
                        op,
                        GraphCommand::AutomateDeviceParam { effect_id: id, param, value, at_frame: 24_000 }
                            if *id == effect_id && *param == parameter && *value == expected_value
                    ),
                    "scheduled product wire {name} for dither_bits={raw}"
                );
            }
        }
    }

    #[test]
    fn proof_registry_distinguishes_admitted_metadata_from_applied_targets() {
        let values = serde_json::from_value(
            json!({"target_mode":2,"target_lufs":-6,"bypass":1,"ab_bypass":1}),
        )
        .unwrap();
        let live =
            immediate_device_parameters(BuiltinEffectType::Proof, &values, "d-proof").unwrap();
        assert_eq!(live.len(), 1, "only runtime A/B is a live DSP target");
        assert_eq!(addressed_parameter_name(&live[0].0), Some("ab_bypass"));
        for bad in [
            json!({"eq_band0Xfreq":400}),
            json!({"dither_mode":0.25}),
            json!({"eq_band0_type":1.000000001}),
            json!({"dither_mode":3}),
            json!({"eq_bypass":2}),
            json!({"chain_order_0":1.5}),
            json!({"input_gain":1e100}),
            json!({"chain_order_0":0,"chain_order_1":0,"chain_order_2":2,"chain_order_3":3,"chain_order_4":4}),
        ] {
            let values = serde_json::from_value(bad).unwrap();
            assert!(
                immediate_device_parameters(BuiltinEffectType::Proof, &values, "d-proof").is_err()
            );
        }
        let valid = serde_json::from_value(json!({"input_gain":100,"lim_release":1000})).unwrap();
        let applied =
            immediate_device_parameters(BuiltinEffectType::Proof, &valid, "d-proof").unwrap();
        assert_eq!(
            applied.iter().map(|(_, value)| *value).collect::<Vec<_>>(),
            vec![24.0, 500.0]
        );
    }

    /// A proof device is registered as an insert: no note store, and an
    /// `Effect` splice.
    ///
    /// The same law [`a_crust_device_registers_as_an_effect_without_a_note_store`]
    /// proves for the limiter, applied to the mastering suite:
    /// `BuiltinEffectType::sounds_notes` is the one registry either decision
    /// reads, and a mastering chain sounds nothing of its own.
    #[test]
    fn a_proof_device_registers_as_an_effect_without_a_note_store() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device("d-proof", "proof", json!({}))),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a proof device has a native body");

        assert!(
            mapped.ops.iter().any(|op| matches!(
                op,
                GraphCommand::AddDetachedEffect(_, PluginCore::Proof(_), None)
            )),
            "the proof is not registered as a built-in body holding no note store"
        );
        assert_eq!(
            inserted_chain_kinds(&mapped.ops),
            vec![DeviceKind::Effect],
            "an insert spliced as a generator feeds the strip instead of processing it"
        );
    }

    /// The look-ahead the proof body the batch built reports, in frames.
    fn mapped_proof_latency(ops: &[GraphCommand]) -> u32 {
        ops.iter()
            .find_map(|op| match op {
                GraphCommand::AddDetachedEffect(_, PluginCore::Proof(body), _) => {
                    Some(body.latency_samples())
                }
                _ => None,
            })
            .expect("the batch registers a proof body")
    }

    /// Where a batch registers its proof body, and under which id.
    fn proof_registration(ops: &[GraphCommand]) -> (usize, usize) {
        ops.iter()
            .enumerate()
            .find_map(|(position, op)| match op {
                GraphCommand::AddDetachedEffect(effect_id, PluginCore::Proof(_), _) => {
                    Some((position, *effect_id))
                }
                _ => None,
            })
            .expect("the batch registers a proof body")
    }

    /// A proof's patch is written into the instance on the mapping thread and
    /// no `SetParam` command carries any of it.
    ///
    /// The same law the instruments, crust, grinder and bacteria are held to
    /// above, and for the same reason: the command ring is finite, and a
    /// mastering record is eight EQ bands, four dynamics bands, four exciter
    /// bands, the imager, the limiter and the ditherer. It carries one more
    /// reason of its own — the five `chain_order_{n}` keys, which
    /// `ProofChain::set_param` has no arm for at all, so a saved module order
    /// reaches the device through `ProofBody::load_patch` or not at all.
    ///
    /// The oracle is the figure the registered body itself reports.
    /// `lim_lookahead` at 7.5 ms is 360 frames at this batch's rate, against
    /// the limiter's own 5 ms default of 240, so a record that never reached
    /// the instance reports the default and this fails. That the order keys
    /// travelled in the same record is what the empty `SetParam` list says:
    /// they were admitted by name — one key the mapper refused would have
    /// failed the whole batch — and no command carried them.
    #[test]
    fn a_proof_patch_is_applied_control_side_and_carries_no_set_param_op() {
        const LOOKAHEAD_FRAMES: u32 = 360;

        let mapped = map_unbound_batch(
            &batch(strip_with_device(
                "d-proof",
                "proof",
                json!({
                    "lim_lookahead": 7.5,
                    "lim_ceiling": -6.0,
                    "eq_band0_enabled": 1.0,
                    "chain_order_0": 4.0,
                    "chain_order_1": 0.0,
                    "chain_order_2": 1.0,
                    "chain_order_3": 2.0,
                    "chain_order_4": 3.0
                }),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("the mastering chain's own names are proof parameter addresses");

        assert!(
            builtin_param_writes(&mapped.ops).is_empty(),
            "the proof's patch was sent over the command ring: {:?}",
            builtin_param_writes(&mapped.ops)
        );
        assert_eq!(
            mapped_proof_latency(&mapped.ops),
            LOOKAHEAD_FRAMES,
            "the record's look-ahead never reached the instance the mapper built"
        );
    }

    /// A proof declares the figure its chain reports, against the id the
    /// registration just gave the graph.
    ///
    /// The declaration has to follow the registration: the graph refuses a
    /// latency for an id its effect table does not hold, and the ring applies
    /// commands in the order they are pushed. The look-ahead is what makes the
    /// figure worth reading — 10 ms is the widest the control admits
    /// (`MAX_LOOKAHEAD_MS`, `crates/daw-dsp/src/proof/limiter.rs`) and 480
    /// frames at this rate, against the 240 the limiter's own default reports.
    ///
    /// The declaration carries no dry line, and that is read here rather than
    /// left to the engine: a line is read on the bypassed pass alone, where
    /// this body declares 0 and the pass hands the block on untouched, so a
    /// line shipped from the mapper would be fed on every block the body ran
    /// and read on none of them.
    #[test]
    fn a_proof_record_declares_the_latency_its_engine_reports() {
        const WIDEST_LOOKAHEAD: usize = 480;

        let mapped = map_unbound_batch(
            &batch(strip_with_device(
                "d-proof",
                "proof",
                json!({ "lim_lookahead": 10.0 }),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a proof device has a native body");

        let (registration, effect_id) = proof_registration(&mapped.ops);
        let declarations = latency_declarations(&mapped.ops);

        assert_eq!(
            declarations.len(),
            1,
            "a proof's figure is declared once per registration: {declarations:?}"
        );
        let (position, declared_id, latency_frames, line_present) = declarations[0];
        assert_eq!(
            declared_id, effect_id,
            "the declaration names an id the batch never registered"
        );
        assert!(
            position > registration,
            "the latency is declared at {position}, ahead of the registration at {registration}, \
             so the graph has no effect to hold it against"
        );
        assert_eq!(
            latency_frames, WIDEST_LOOKAHEAD,
            "the declared figure is not the one the record's chain reports"
        );
        assert!(
            !line_present,
            "the declaration ships a dry line no pass of this body ever reads"
        );
    }

    /// A bypassed record declares zero, and ships no line.
    ///
    /// A bypassed body delays nothing on either carrier, so declaring its
    /// reported look-ahead would hold every route meeting this strip back by a
    /// figure the strip's signal is not waiting for. Nor does a line stand in
    /// the figure's place: the bypassed pass is already the identity for this
    /// body, so a line would be dead weight on the audio thread rather than a
    /// hold. The 10 ms look-ahead is what makes the zero worth reading — 480
    /// frames the same record declares un-bypassed.
    #[test]
    fn a_bypassed_proof_record_declares_zero_and_ships_no_line() {
        let mapped = map_unbound_batch(
            &batch(json!([{
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Master",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-proof", "type": "proof", "bypassed": true,
                               "parameterValues": { "lim_lookahead": 10.0 } } ],
                "honorMuted": true,
                "contributesAudio": true
            }])),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a proof device has a native body");

        let bypass_position = mapped
            .ops
            .iter()
            .position(|op| matches!(op, GraphCommand::SetBypass(_, true)))
            .expect("a bypassed record carries its bypass to the engine");
        let declarations = latency_declarations(&mapped.ops);

        assert_eq!(
            declarations
                .iter()
                .map(|(_, _, latency_frames, line_present)| (*latency_frames, *line_present))
                .collect::<Vec<_>>(),
            vec![(0, false)],
            "a bypassed proof is not declared at zero without a line"
        );
        assert!(
            declarations[0].0 < bypass_position,
            "the declaration lands at {} behind the bypass at {bypass_position}, so the graph \
             re-aims a figure the bypass has already answered",
            declarations[0].0
        );
    }

    /// A dutch-oven device is registered as an insert: no note store, and an
    /// `Effect` splice.
    ///
    /// The same law [`a_proof_device_registers_as_an_effect_without_a_note_store`]
    /// proves for the mastering suite, applied to the reverb:
    /// `BuiltinEffectType::sounds_notes` is the one registry either decision
    /// reads, and a reverb sounds the room around what it is handed rather than
    /// material of its own.
    #[test]
    fn a_dutch_oven_device_registers_as_an_effect_without_a_note_store() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device("d-oven", "dutch-oven", json!({}))),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a dutch-oven device has a native body");

        assert!(
            mapped.ops.iter().any(|op| matches!(
                op,
                GraphCommand::AddDetachedEffect(_, PluginCore::DutchOven(_), None)
            )),
            "the dutch oven is not registered as a built-in body holding no note store"
        );
        assert_eq!(
            inserted_chain_kinds(&mapped.ops),
            vec![DeviceKind::Effect],
            "an insert spliced as a generator feeds the strip instead of processing it"
        );
    }

    /// The device type a project spells as a display name resolves to the same
    /// body as the key.
    ///
    /// `builtin_device_type` case-folds before asking the registry, because the
    /// web side spells a body as a display name as often as a key, and this
    /// body is the one whose display name differs from its key by case alone.
    /// Unfolded, the strip would be refused by name and take the whole batch
    /// with it.
    #[test]
    fn a_display_cased_dutch_oven_device_type_still_resolves() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device("d-oven", "Dutch-Oven", json!({}))),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("the mapper folds a display-cased device type onto its key");

        assert!(
            mapped.ops.iter().any(|op| matches!(
                op,
                GraphCommand::AddDetachedEffect(_, PluginCore::DutchOven(_), None)
            )),
            "a display-cased device type registered something other than the reverb"
        );
    }

    /// The figure the dutch-oven body the batch built reports, in frames.
    fn mapped_dutch_oven_latency(ops: &[GraphCommand]) -> u32 {
        ops.iter()
            .find_map(|op| match op {
                GraphCommand::AddDetachedEffect(_, PluginCore::DutchOven(body), _) => {
                    Some(body.latency_samples())
                }
                _ => None,
            })
            .expect("the batch registers a dutch-oven body")
    }

    /// Where a batch registers its dutch-oven body, and under which id.
    fn dutch_oven_registration(ops: &[GraphCommand]) -> (usize, usize) {
        ops.iter()
            .enumerate()
            .find_map(|(position, op)| match op {
                GraphCommand::AddDetachedEffect(effect_id, PluginCore::DutchOven(_), _) => {
                    Some((position, *effect_id))
                }
                _ => None,
            })
            .expect("the batch registers a dutch-oven body")
    }

    /// [`render_builtin_clip`] for a dutch-oven over a sustained tone — a
    /// reverb handed a step or a constant says little about its wet path, while
    /// a tone excites the tank for the whole clip.
    fn render_dutch_oven_clip(parameter_values: Value) -> Vec<f32> {
        let material: Vec<f32> = (0..48_000)
            .map(|frame| 0.5 * (2.0 * std::f32::consts::PI * 220.0 * frame as f32 / 48_000.0).sin())
            .collect();
        render_builtin_clip("dutch-oven", "d-oven", parameter_values, material)
    }

    /// A dutch-oven's patch is written into the instance on the mapping thread
    /// and no `SetParam` command carries any of it.
    ///
    /// The same law the instruments, crust, grinder, bacteria and proof are
    /// held to above, and for the same reason: the command ring is finite, and
    /// a reverb record is the engine selection, the vintage stage, six
    /// decay-rate EQ bands and some twenty of the selected engine's own
    /// parameters.
    ///
    /// The render is what says the patch was applied rather than merely not
    /// sent. `mix` is the one control that decides how much of the tank is
    /// heard at all, so a fully wet render and a fully dry one over the same
    /// tone are two different signals — and a patch that reached nothing would
    /// give one, because the instance opens at neither extreme.
    #[test]
    fn a_dutch_oven_patch_is_applied_control_side_and_carries_no_set_param_op() {
        const TOLERANCE: f32 = 1e-6;

        let mapped = map_unbound_batch(
            &batch(strip_with_device(
                "d-oven",
                "dutch-oven",
                json!({
                    "mix": 1.0,
                    "decay": 0.8,
                    "size": 0.7,
                    "algorithm": 1.0,
                    "fdn_damping_version": 2.0,
                    "decay_eq_3": 2.0
                }),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("the reverb's own names are dutch-oven parameter addresses");

        assert!(
            builtin_param_writes(&mapped.ops).is_empty(),
            "the dutch oven's patch was sent over the command ring: {:?}",
            builtin_param_writes(&mapped.ops)
        );

        let wet = render_dutch_oven_clip(json!({ "mix": 1.0, "decay": 0.8, "size": 0.7 }));
        let dry = render_dutch_oven_clip(json!({ "mix": 0.0, "decay": 0.8, "size": 0.7 }));

        assert!(
            wet.iter().any(|sample| *sample != 0.0),
            "the wet render is silent, so the comparison below proves nothing"
        );
        assert!(
            max_abs_difference(&wet, &dry) > TOLERANCE,
            "the mix in the patch never reached the instance the mapper built (largest \
             difference {})",
            max_abs_difference(&wet, &dry)
        );
    }

    /// A dutch-oven declares the figure its instance reports, against the id the
    /// registration just gave the graph.
    ///
    /// Every engine an `algorithm` write selects is algorithmic and delays
    /// nothing, so that figure is 0 today and the record cannot move it — which
    /// is why the oracle is the body's own reading rather than a literal, and
    /// why this is a declaration rather than a refusal to declare. `Some(0)`
    /// leaves the graph already holding a figure the next write to the body can
    /// move (`ActiveEffect::refresh_declared_latency`), where `None` would leave
    /// it with none at all; the two convolution-backed engines report a
    /// 128-frame head, so the difference is what an impulse-response transport
    /// would need.
    ///
    /// The declaration has to follow the registration: the graph refuses a
    /// latency for an id its effect table does not hold, and the ring applies
    /// commands in the order they are pushed. It carries no dry line, because a
    /// line is read on the bypassed pass alone, where this body declares 0 and
    /// the pass hands the block on untouched.
    #[test]
    fn a_dutch_oven_record_declares_the_latency_its_engine_reports() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device(
                "d-oven",
                "dutch-oven",
                json!({ "mix": 1.0, "algorithm": 1.0 }),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a dutch-oven device has a native body");

        let (registration, effect_id) = dutch_oven_registration(&mapped.ops);
        let reported = mapped_dutch_oven_latency(&mapped.ops);
        let declarations = latency_declarations(&mapped.ops);

        assert_eq!(
            declarations.len(),
            1,
            "a dutch oven's figure is declared once per registration: {declarations:?}"
        );
        let (position, declared_id, latency_frames, line_present) = declarations[0];
        assert_eq!(
            declared_id, effect_id,
            "the declaration names an id the batch never registered"
        );
        assert!(
            position > registration,
            "the latency is declared at {position}, ahead of the registration at {registration}, \
             so the graph has no effect to hold it against"
        );
        assert_eq!(
            latency_frames as u32, reported,
            "the declared figure is not the one the record's instance reports"
        );
        assert!(
            !line_present,
            "the declaration ships a dry line no pass of this body ever reads"
        );
    }

    /// A bypassed record declares zero, and ships no line.
    ///
    /// The figure the mapper sends is already the bypassed one, so the bypass
    /// that follows finds the graph aimed where it wants it. What this pins for
    /// a reverb is the declaration's presence, its place ahead of the bypass and
    /// its absent line rather than a figure the bypass moved: every selectable
    /// engine reports 0, so the un-bypassed record declares 0 too. A body that
    /// stopped declaring under bypass, or that shipped a line with the zero,
    /// fails here; one whose engine ever reported a real delay would need the
    /// bypass branch this mirrors from
    /// [`a_bypassed_proof_record_declares_zero_and_ships_no_line`].
    #[test]
    fn a_bypassed_dutch_oven_record_declares_zero_and_ships_no_line() {
        let mapped = map_unbound_batch(
            &batch(json!([{
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "Lead",
                "state": strip_state(1.0),
                "devices": [ { "id": "d-oven", "type": "dutch-oven", "bypassed": true,
                               "parameterValues": { "mix": 1.0 } } ],
                "honorMuted": true,
                "contributesAudio": true
            }])),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a dutch-oven device has a native body");

        let bypass_position = mapped
            .ops
            .iter()
            .position(|op| matches!(op, GraphCommand::SetBypass(_, true)))
            .expect("a bypassed record carries its bypass to the engine");
        let declarations = latency_declarations(&mapped.ops);

        assert_eq!(
            declarations
                .iter()
                .map(|(_, _, latency_frames, line_present)| (*latency_frames, *line_present))
                .collect::<Vec<_>>(),
            vec![(0, false)],
            "a bypassed dutch oven is not declared at zero without a line"
        );
        assert!(
            declarations[0].0 < bypass_position,
            "the declaration lands at {} behind the bypass at {bypass_position}, so the graph \
             re-aims a figure the bypass has already answered",
            declarations[0].0
        );
    }

    /// A crust declares nothing.
    ///
    /// Its engine reports no latency of its own, and only a body that reports
    /// one has anything to declare: a figure published for a device that
    /// delays nothing would hold every other route on the strip back by it.
    #[test]
    fn a_crust_record_declares_no_latency() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device("d-crust", "crust", json!({}))),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a crust device has a native body");

        assert!(
            latency_declarations(&mapped.ops).is_empty(),
            "the limiter declared a latency: {:?}",
            latency_declarations(&mapped.ops)
        );
    }

    /// A band-prefixed key is a bacteria's own spelling, not an address the
    /// mapper has to decode — it is admitted exactly like any well-shaped
    /// name, and the engine strips the prefix itself
    /// (`BacteriaEngine::apply_param`, `crates/daw-dsp/src/bacteria/engine.rs`).
    ///
    /// `band0_convolutionSeparation` is the longest name this vocabulary can
    /// spell at 27 bytes, 13 under `BUILTIN_PARAM_NAME_CAPACITY`, and
    /// `stepSeqVal_31` is the widest index of the engine's other dynamically
    /// named family — the step sequencer's 32 steps. Both parse, so the
    /// carrier needs no shape change to hold this body's vocabulary.
    ///
    /// There is no precedence-draw spec beside this one, unlike crust's and
    /// grinder's: `BACTERIA_PATCH_PRECEDENCE` is empty because no name in the
    /// vocabulary rewrites another the same record may carry, so there is no
    /// draw order for a spec to tell apart.
    #[test]
    fn a_band_prefixed_bacteria_key_is_admitted_by_shape() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device(
                "d-bac",
                "bacteria",
                json!({ "band0_convolutionSeparation": 0.7, "stepSeqVal_31": 0.25 }),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("bacteria's own vocabulary prefixes a band and indexes a step");

        assert!(
            builtin_param_writes(&mapped.ops).is_empty(),
            "a bacteria patch is applied control-side, not over the command ring: {:?}",
            builtin_param_writes(&mapped.ops)
        );
    }

    /// A toaster device is registered as a built-in instrument: it carries a
    /// note store of its own, and it splices onto the chain as a `Generator`.
    ///
    /// Both halves follow from `BuiltinEffectType::sounds_notes`, which is the
    /// one registry either decision reads. A drum machine sounds its own pads
    /// and processes nothing it is handed, so a registration with no store
    /// leaves a kit nothing can ever be scheduled at, and an `Effect` splice
    /// runs it over the strip's signal in place of summing its pads into the
    /// chain.
    #[test]
    fn a_toaster_device_registers_as_an_instrument_with_a_note_store() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device("d-toaster", "toaster", json!({}))),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("a toaster device has a native body");

        assert!(
            mapped.ops.iter().any(|op| matches!(
                op,
                GraphCommand::AddDetachedEffect(_, PluginCore::Toaster(_), Some(_))
            )),
            "the toaster is not registered as a built-in body holding a note store"
        );
        assert_eq!(
            inserted_chain_kinds(&mapped.ops),
            vec![DeviceKind::Generator],
            "an instrument spliced as an effect processes the strip instead of feeding it"
        );
    }

    /// A toaster on a contributing strip, handed one hit at the top of the
    /// render, built with `parameter_values` as its patch.
    ///
    /// The note is 60, which is the first pad of the machine's high bank
    /// (`toaster_pad_for_note`, `crates/daw-engine/src/scheduler.rs`), so the
    /// hit lands on pad 0 and what the patch did to that pad is audible here —
    /// or the patch never reached the instance the mapper built.
    fn render_patched_toaster(parameter_values: Value) -> Vec<f32> {
        const SAMPLE_RATE: f32 = 48_000.0;
        const FRAMES: usize = 1_440;

        render_offline_batch(
            &midi_batch(json!([
                {
                    "kind": "create-track-strip",
                    "trackId": "t1",
                    "name": "Drums",
                    "state": strip_state(1.0),
                    "devices": [ { "id": "d-toaster", "type": "toaster", "bypassed": false,
                                   "parameterValues": parameter_values } ],
                    "honorMuted": true,
                    "contributesAudio": true
                },
                {
                    "kind": "schedule-midi",
                    "trackId": "t1",
                    "deviceId": "d-toaster",
                    "probabilitySeed": MIDI_PROBABILITY_SEED,
                    "notes": [ note_at(0.0, 60, 0) ],
                }
            ])),
            &sample_pool(),
            &mut LevainBankStore::default(),
            FRAMES,
            SAMPLE_RATE,
        )
        .expect("a toaster renders offline")
    }

    /// A toaster's patch is written into the instance on the mapping thread and
    /// no `SetParam` command carries any of it.
    ///
    /// The same law the other instruments are held to, and for the same reason:
    /// a kit's patch is the machine's own globals plus some twenty parameters
    /// for each of sixteen pads, and the command ring is finite. The render is
    /// what says the patch was applied rather than merely not sent —
    /// `master_gain` scales the machine's output and `pad0_tune` moves the pitch
    /// of the struck pad, so a patch that reached nothing renders the samples an
    /// unpatched kit does.
    #[test]
    fn a_toaster_patch_is_applied_control_side_and_carries_no_set_param_op() {
        let patch = json!({ "master_gain": 0.2, "pad0_tune": 7.0 });
        let mapped = map_unbound_batch(
            &batch(strip_with_device("d-toaster", "toaster", patch.clone())),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("the machine's own names are toaster parameter addresses");

        assert!(
            builtin_param_writes(&mapped.ops).is_empty(),
            "the toaster's patch was sent over the command ring: {:?}",
            builtin_param_writes(&mapped.ops)
        );
        let patched = render_patched_toaster(patch);
        assert!(
            patched.iter().any(|sample| *sample != 0.0),
            "the patched render is silent, so the inequality below proves nothing"
        );
        assert_ne!(
            patched,
            render_patched_toaster(json!({})),
            "the patch never reached the instance the mapper built"
        );
    }

    /// The device type a project spells as a display name resolves to the same
    /// body as the key.
    ///
    /// `builtin_device_type` case-folds before asking the registry, because the
    /// web side spells a body as a display name as often as a key, and this
    /// machine's display name differs from its key by case alone. Unfolded, the
    /// strip would be refused by name and take the whole batch with it.
    #[test]
    fn a_display_cased_toaster_device_type_still_resolves() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device("d-toaster", "Toaster", json!({}))),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect("the mapper folds a display-cased device type onto its key");

        assert!(
            mapped.ops.iter().any(|op| matches!(
                op,
                GraphCommand::AddDetachedEffect(_, PluginCore::Toaster(_), Some(_))
            )),
            "a display-cased device type registered something other than the drum machine"
        );
    }

    #[tokio::test]
    async fn unchanged_dense_live_clip_replacement_sends_only_a_fence() {
        use crate::commands::timeline_sample_lifecycle::{
            register_timeline_material, timeline_sample_lifecycle,
        };
        let state = AppState::default();
        let (engine, mut rx, _retired) =
            daw_engine::engine_handle_for_command_capture(16384).unwrap();
        *state.engine.lock().unwrap() = Some(engine);
        let opened = timeline_sample_lifecycle(json!({"action":"open"}), &state)
            .await
            .unwrap();
        let prepared = timeline_sample_lifecycle(json!({"action":"prepare", "owner":opened["owner"],
            "materials":[{"sourceId":"take", "version":"v1", "frames":4, "channels":1, "sampleRate":48000}]}), &state).await.unwrap();
        let lease = prepared["lease"].as_str().unwrap();
        register_timeline_material(
            lease.into(),
            "take".into(),
            "v1".into(),
            48000.0,
            1,
            vec![0; 16],
            &state,
        )
        .await
        .unwrap();
        let mut initial = Vec::new();
        let mut replacement = Vec::new();
        for track in 0..48 {
            let id = format!("t{track}");
            initial.push(track_strip(&id));
            replacement.push(json!({"kind":"clear-clips", "trackId":id}));
            for index in 0..64 {
                let clip = json!({"kind":"schedule-clip", "playback":{"trackId":id,
                    "source":{"sourceId":"take", "materialVersion":"v1"}, "startTime": index as f64 * 4.0 / 48000.0,
                    "sourceOffsetSeconds":0, "durationSeconds":4.0 / 48000.0, "playbackRate":1,
                    "gain":1, "fade":{"microFadeSeconds":0}}});
                initial.push(clip.clone());
                replacement.push(clip);
            }
        }
        let second_lease = timeline_sample_lifecycle(json!({"action":"prepare", "owner":opened["owner"],
            "materials":[{"sourceId":"take", "version":"v1", "frames":4, "channels":1, "sampleRate":48000}]}), &state).await.unwrap();
        let second_lease = second_lease["lease"].as_str().unwrap();
        let crumbs = CrumbsState::default();
        let first = apply_graph_commands(
            json!({"schemaVersion":1, "timelineLease":lease, "commands":initial}),
            &state,
            &crumbs,
        )
        .await
        .unwrap();
        assert_eq!(first["application"], "applied");
        let mut adds = 0;
        while let Ok(op) = rx.pop() {
            if matches!(op, GraphCommand::AddClip(..)) {
                adds += 1;
            }
        }
        assert_eq!(adds, 3072);
        let (ids, allocator, revision) = {
            let registry = state.graph.lock().unwrap();
            (
                registry
                    .strips
                    .iter()
                    .map(|(id, strip)| {
                        (
                            id.clone(),
                            strip.clips.iter().map(|clip| clip.id).collect::<Vec<_>>(),
                        )
                    })
                    .collect::<HashMap<_, _>>(),
                registry.next_node_id,
                registry.runtime_revision,
            )
        };
        let second = apply_graph_commands(json!({"schemaVersion":1, "timelineLease":second_lease, "commands":replacement.clone()}), &state, &crumbs).await.unwrap();
        assert_eq!(second["application"], "applied");
        assert_eq!(
            second["admittedBatch"].as_u64(),
            first["admittedBatch"].as_u64().map(|n| n + 1)
        );
        let mut fences = 0;
        let mut body = 0;
        while let Ok(op) = rx.pop() {
            if let GraphCommand::BeginBatch { commands } = op {
                fences += 1;
                assert_eq!(commands, 0);
            } else {
                body += 1;
            }
        }
        assert_eq!(fences, 1);
        {
            let registry = state.graph.lock().unwrap();
            assert_eq!(registry.runtime_revision, revision + 1);
            assert_eq!(registry.next_node_id, allocator);
            assert!(registry
                .strips
                .iter()
                .all(|(id, strip)| ids[id]
                    == strip.clips.iter().map(|clip| clip.id).collect::<Vec<_>>()));
            assert_eq!(
                body, 0,
                "unchanged 48 by 64 clip restatement must not replace the callback programme"
            );
        }
        let mut windowed = replacement.clone();
        windowed[1]["playback"]["durationSeconds"] = json!(5.0 / 48000.0);
        windowed[1]["playback"]["window"] =
            json!({"fromFrame": 1, "toFrame": 5, "atFrame": 0, "sampleRate": 48000});
        let mut scoped = replacement.clone();
        scoped[1]["playback"]["passScope"] = json!("after-wrap");
        let mut reordered = replacement.clone();
        reordered.swap(1, 2);
        let newer = timeline_sample_lifecycle(json!({"action":"prepare", "owner":opened["owner"],
            "materials":[{"sourceId":"take", "version":"v2", "frames":4, "channels":1, "sampleRate":48000}]}), &state).await.unwrap();
        let newer_lease = newer["lease"].as_str().unwrap();
        register_timeline_material(
            newer_lease.into(),
            "take".into(),
            "v2".into(),
            48000.0,
            1,
            [0.5f32; 4]
                .iter()
                .flat_map(|sample| sample.to_le_bytes())
                .collect(),
            &state,
        )
        .await
        .unwrap();
        let mut changed_material = replacement.clone();
        for command in &mut changed_material {
            if command["kind"] == "schedule-clip" {
                command["playback"]["source"]["materialVersion"] = json!("v2");
            }
        }
        for (case, (lease, commands)) in [
            (second_lease, windowed),
            (second_lease, scoped),
            (second_lease, reordered),
            (newer_lease, changed_material),
        ]
        .into_iter()
        .enumerate()
        {
            let result = apply_graph_commands(
                json!({"schemaVersion":1, "timelineLease":lease, "commands":commands}),
                &state,
                &crumbs,
            )
            .await
            .unwrap();
            assert_eq!(result["application"], "applied");
            let mut additions = 0;
            while let Ok(op) = rx.pop() {
                if let GraphCommand::AddClip(_, clip) = op {
                    if case == 0 && additions == 0 {
                        assert_eq!(clip.window().parent_offset, 1);
                        assert_eq!(clip.placement().length_frames, 4);
                        assert_eq!(clip.pass_scope(), ClipPassScope::EveryPass);
                    }
                    if case == 1 && additions == 0 {
                        assert_eq!(clip.pass_scope(), ClipPassScope::AfterWrap);
                    }
                    additions += 1;
                }
            }
            assert_eq!(
                additions, 3072,
                "a changed programme must take the full path"
            );
            let restored = apply_graph_commands(json!({"schemaVersion":1, "timelineLease":second_lease, "commands":replacement.clone()}), &state, &crumbs).await.unwrap();
            assert_eq!(restored["application"], "applied");
            while rx.pop().is_ok() {}
        }
        let mut noncanonical = replacement.clone();
        noncanonical.insert(0, json!({"kind":"clear-clips", "trackId":"t0"}));
        let admitted = apply_graph_commands(
            json!({"schemaVersion":1, "timelineLease":second_lease, "commands":noncanonical}),
            &state,
            &crumbs,
        )
        .await
        .unwrap();
        assert_eq!(admitted["application"], "applied");
        assert!(
            matches!(rx.pop(), Ok(GraphCommand::BeginBatch { commands: 6144 })),
            "a repeated strip clear must follow the full path"
        );
        while rx.pop().is_ok() {}
        let refused = apply_graph_commands(
            json!({"schemaVersion":1, "timelineLease":"closed", "commands":replacement}),
            &state,
            &crumbs,
        )
        .await
        .unwrap();
        assert_eq!(refused["acceptance"], "rejected");
        assert!(refused["reason"]
            .as_str()
            .unwrap()
            .contains("lease is closed"));
        assert!(
            rx.pop().is_err(),
            "a refused lease must not publish a fence"
        );
    }

    #[tokio::test]
    async fn native_timeline_residency_fifty_mapped_clips_keep_one_allocation_until_the_real_reader_releases(
    ) {
        use crate::commands::timeline_sample_lifecycle::{
            register_timeline_material, timeline_sample_lifecycle,
        };
        let state = AppState::default();
        state.timeline_samples.lock().unwrap().set_max_bytes(32);
        let opened = timeline_sample_lifecycle(json!({"action": "open"}), &state)
            .await
            .unwrap();
        let owner = opened["owner"].as_str().unwrap();
        let prepared = timeline_sample_lifecycle(json!({"action": "prepare", "owner": owner,
            "materials": [{"sourceId": "take", "version": "v1", "frames": 4, "channels": 2, "sampleRate": 48000}]}), &state).await.unwrap();
        let lease = prepared["lease"].as_str().unwrap();
        let pcm: Vec<u8> = [0.25f32, -0.25]
            .iter()
            .cycle()
            .take(8)
            .flat_map(|v| v.to_le_bytes())
            .collect();
        register_timeline_material(
            lease.into(),
            "take".into(),
            "v1".into(),
            48000.0,
            2,
            pcm,
            &state,
        )
        .await
        .unwrap();
        let mut commands = vec![
            json!({"kind": "create-track-strip", "trackId": "t1", "name": "Take",
            "state": strip_state(1.0), "devices": [], "honorMuted": true, "contributesAudio": true}),
        ];
        for index in 0..50 {
            commands.push(json!({"kind": "schedule-clip", "playback": {"trackId": "t1",
                "source": {"sourceId": "take", "materialVersion": "v1"}, "startTime": f64::from(index * 4) / 48000.0,
                "sourceOffsetSeconds": 0, "durationSeconds": 4.0 / 48000.0, "playbackRate": 1,
                "gain": 1, "fade": {"microFadeSeconds": 0}}}));
        }
        let wire = json!({"schemaVersion": 1, "timelineLease": lease, "commands": commands});
        // Exercise the public production render body before holding a real mapped reader.
        let output = render_graph_offline(
            wire.clone(),
            200,
            48000.0,
            None,
            None,
            &NoWindowHost,
            &state,
        )
        .await
        .unwrap();
        let decoded: Vec<_> = output
            .as_chunks::<4>()
            .0
            .iter()
            .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
            .collect();
        assert!(decoded.iter().all(|value| value.is_finite()));
        assert!(decoded.iter().any(|value| value.abs() > 0.0));
        let batch = parse_batch(wire).unwrap();
        let ops = {
            let samples = state.timeline_samples.lock().unwrap();
            let ops = map_offline_batch(
                &batch,
                &samples,
                &mut LevainBankStore::default(),
                48000.0,
                &mut HostedInstances::default(),
            )
            .unwrap();
            let sample = samples
                .resolve_timeline_sample(Some(lease), "take", Some("v1"))
                .unwrap();
            assert_eq!(Arc::strong_count(&sample.0.left), 51);
            assert_eq!(Arc::strong_count(&sample.0.right), 51);
            assert_eq!(samples.total_bytes(), 32);
            ops
        };
        let waiting =
            timeline_sample_lifecycle(json!({"action": "retire", "owner": owner}), &state)
                .await
                .unwrap();
        assert_eq!(waiting["complete"], false);
        assert_eq!(waiting["remainingReaders"], 1);
        assert_eq!(state.timeline_samples.lock().unwrap().total_bytes(), 32);
        assert!(render_graph_offline(
            json!({"schemaVersion": 1, "timelineLease": lease, "commands": []}),
            1,
            48000.0,
            None,
            None,
            &NoWindowHost,
            &state
        )
        .await
        .is_err());
        let incoming = timeline_sample_lifecycle(json!({"action": "open"}), &state)
            .await
            .unwrap();
        let request = json!({"action": "prepare", "owner": incoming["owner"],
            "materials": [{"sourceId": "next", "version": "v2", "frames": 4, "channels": 2, "sampleRate": 48000}]});
        assert!(timeline_sample_lifecycle(request.clone(), &state)
            .await
            .unwrap_err()
            .contains("budget"));
        // These are the actual mapped clips, consumed by the existing scheduler.
        let (left, right) = render_offline_ops(
            ops,
            200,
            OfflineRenderHead::EngineFrameZero,
            48000.0,
            None,
            &InFlightRender::uncancellable(),
        )
        .unwrap();
        assert!(left.iter().chain(&right).all(|value| value.is_finite()));
        let complete =
            timeline_sample_lifecycle(json!({"action": "retire", "owner": owner}), &state)
                .await
                .unwrap();
        assert_eq!(complete["complete"], true);
        assert_eq!(state.timeline_samples.lock().unwrap().total_bytes(), 0);
        assert!(timeline_sample_lifecycle(request, &state).await.is_ok());
    }

    #[tokio::test]
    async fn native_timeline_residency_eviction_reacquires_and_history_keeps_exact_same_id_versions(
    ) {
        use crate::commands::timeline_sample_lifecycle::{
            register_timeline_material, timeline_sample_lifecycle,
        };
        let state = AppState::default();
        state.timeline_samples.lock().unwrap().set_max_bytes(32);
        let opened = timeline_sample_lifecycle(json!({"action": "open"}), &state)
            .await
            .unwrap();
        let owner = opened["owner"].as_str().unwrap();
        let descriptor = |version: &str| {
            json!({"sourceId": "take", "version": version,
            "frames": 4, "channels": 1, "sampleRate": 48000})
        };
        let old = timeline_sample_lifecycle(
            json!({"action": "prepare", "owner": owner, "materials": [descriptor("v1")]}),
            &state,
        )
        .await
        .unwrap();
        let old_lease = old["lease"].as_str().unwrap();
        register_timeline_material(
            old_lease.into(),
            "take".into(),
            "v1".into(),
            48000.0,
            1,
            [0.25f32; 4].iter().flat_map(|v| v.to_le_bytes()).collect(),
            &state,
        )
        .await
        .unwrap();
        let union = timeline_sample_lifecycle(
            json!({"action": "prepare", "owner": owner,
            "materials": [descriptor("v1"), descriptor("v2")]}),
            &state,
        )
        .await
        .unwrap();
        let lease = union["lease"].as_str().unwrap();
        assert_eq!(union["missing"].as_array().unwrap().len(), 1);
        register_timeline_material(
            lease.into(),
            "take".into(),
            "v2".into(),
            48000.0,
            1,
            [0.75f32; 4].iter().flat_map(|v| v.to_le_bytes()).collect(),
            &state,
        )
        .await
        .unwrap();
        let wire = json!({"schemaVersion": 1, "timelineLease": lease, "commands": [
            {"kind": "create-track-strip", "trackId": "t1", "name": "Take", "state": strip_state(1.0),
                "devices": [], "honorMuted": true, "contributesAudio": true},
            {"kind": "schedule-clip", "playback": {"trackId": "t1", "source": {"sourceId": "take", "materialVersion": "v1"},
                "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 4.0 / 48000.0, "playbackRate": 1, "gain": 1, "fade": {"microFadeSeconds": 0}}},
            {"kind": "schedule-clip", "playback": {"trackId": "t1", "source": {"sourceId": "take", "materialVersion": "v2"},
                "startTime": 4.0 / 48000.0, "sourceOffsetSeconds": 0, "durationSeconds": 4.0 / 48000.0, "playbackRate": 1, "gain": 1, "fade": {"microFadeSeconds": 0}}}
        ]});
        let output = render_graph_offline(wire, 8, 48000.0, None, None, &NoWindowHost, &state)
            .await
            .unwrap();
        let first = f32::from_le_bytes(output[0..4].try_into().unwrap());
        let second = f32::from_le_bytes(output[32..36].try_into().unwrap());
        assert!(first > 0.0);
        assert!((second - first * 3.0).abs() < 0.00001);
        timeline_sample_lifecycle(json!({"action": "release", "lease": old_lease}), &state)
            .await
            .unwrap();
        timeline_sample_lifecycle(json!({"action": "release", "lease": lease}), &state)
            .await
            .unwrap();
        // Both cached rows can now be evicted to admit a complete new working set.
        let replacement = timeline_sample_lifecycle(json!({"action": "prepare", "owner": owner,
            "materials": [{"sourceId": "other", "version": "other", "frames": 8, "channels": 1, "sampleRate": 48000}]}), &state).await.unwrap();
        timeline_sample_lifecycle(
            json!({"action": "release", "lease": replacement["lease"]}),
            &state,
        )
        .await
        .unwrap();
        let reacquired = timeline_sample_lifecycle(
            json!({"action": "prepare", "owner": owner,
            "materials": [descriptor("v1")]}),
            &state,
        )
        .await
        .unwrap();
        assert_eq!(reacquired["missing"].as_array().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn native_timeline_residency_retirement_reclaims_no_engine_strip_capacity_without_booting_audio(
    ) {
        use crate::commands::timeline_sample_lifecycle::timeline_sample_lifecycle;
        let state = AppState::default();
        let opened = timeline_sample_lifecycle(json!({"action": "open"}), &state)
            .await
            .unwrap();
        let owner = opened["owner"].as_str().unwrap();
        let prepared = timeline_sample_lifecycle(
            json!({"action": "prepare", "owner": owner, "materials": []}),
            &state,
        )
        .await
        .unwrap();
        let commands: Vec<_> = (0..MAX_TIMELINE_TRACKS).map(|index| json!({
            "kind": "create-track-strip", "trackId": format!("t{index}"), "name": "Track",
            "state": strip_state(1.0), "devices": [], "honorMuted": true, "contributesAudio": false
        })).collect();
        let batch = parse_batch(
            json!({"schemaVersion": 1, "timelineLease": prepared["lease"], "commands": commands}),
        )
        .unwrap();
        {
            let mut registry = state.graph.lock().unwrap();
            let samples = state.timeline_samples.lock().unwrap();
            let mapped = map_unbound_batch(&batch, &mut registry, &samples, 48000.0).unwrap();
            assert_eq!(registry.track_count, MAX_TIMELINE_TRACKS);
            drop(mapped);
        }
        let retired =
            timeline_sample_lifecycle(json!({"action": "retire", "owner": owner}), &state)
                .await
                .unwrap();
        assert_eq!(retired["complete"], true);
        assert!(state.engine.lock().unwrap().is_none());
        assert_eq!(state.graph.lock().unwrap().track_count, 0);
        let successor = timeline_sample_lifecycle(json!({"action": "open"}), &state)
            .await
            .unwrap();
        let lease = timeline_sample_lifecycle(
            json!({"action": "prepare", "owner": successor["owner"], "materials": []}),
            &state,
        )
        .await
        .unwrap();
        let mut again = batch;
        again.timeline_lease = Some(lease["lease"].as_str().unwrap().into());
        let mut registry = state.graph.lock().unwrap();
        let samples = state.timeline_samples.lock().unwrap();
        assert!(map_unbound_batch(&again, &mut registry, &samples, 48000.0).is_ok());
        assert_eq!(registry.track_count, MAX_TIMELINE_TRACKS);
    }

    #[test]
    fn transient_shaper_serde_mapper_registers_an_effect_and_renders_the_shared_scalar() {
        let mapped = map_unbound_batch(
            &batch(strip_with_device(
                "d-shaper",
                "transient-shaper",
                json!({"attackGain":1.5,"sustainGain":0.25}),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .unwrap();
        assert!(mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddDetachedEffect(_, PluginCore::TransientShaper(_), None)
        )));
        assert_eq!(inserted_chain_kinds(&mapped.ops), vec![DeviceKind::Effect]);
        assert!(builtin_param_writes(&mapped.ops).is_empty());
        let material = vec![0.5; 48_000];
        let unity =
            render_builtin_clip("transient-shaper", "d-shaper", json!({}), material.clone());
        let shaped = render_builtin_clip(
            "transient-shaper",
            "d-shaper",
            json!({"attackGain":1.5,"sustainGain":0.25}),
            material,
        );
        let mut oracle = daw_dsp::toaster::transient::TransientShaper::new(48_000.0);
        oracle.set_attack(1.5);
        oracle.set_sustain(0.25);
        for (dry, frame) in unity
            .as_chunks::<2>()
            .0
            .iter()
            .zip(shaped.as_chunks::<2>().0.iter())
        {
            assert_eq!(dry, &[0.5, 0.5]);
            let expected = oracle.process(0.5);
            assert_eq!(frame, &[expected, expected]);
        }
        assert_ne!(unity, shaped);
    }

    #[test]
    fn transient_shaper_f64_clamps_before_narrowing_on_all_wire_routes() {
        for value in [f64::MAX, -f64::MAX] {
            let expected = if value > 0.0 { 2.0 } else { 0.0 };
            for device_type in ["transient-shaper", "TRANSIENT-SHAPER"] {
                let rendered = render_builtin_clip(
                    device_type,
                    "d-shaper",
                    json!({"attackGain":value,"sustainGain":value}),
                    vec![0.5; 48_000],
                );
                assert!(rendered.iter().all(|sample| *sample == expected * 0.5));
            }
            let values = HashMap::from([("attackGain".to_string(), value)]);
            assert_eq!(
                immediate_device_parameters(
                    BuiltinEffectType::TransientShaper,
                    &values,
                    "d-shaper"
                )
                .unwrap()[0]
                    .1,
                expected
            );
            let mut registry = GraphRegistry::default();
            map_unbound_batch(
                &batch(strip_with_device("d-shaper", "transient-shaper", json!({}))),
                &mut registry,
                &sample_pool(),
                48_000.0,
            )
            .unwrap();
            let mapped = map_unbound_batch(&batch(json!([{
                "kind":"write-device-parameter",
                "target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-shaper","parameterId":"attackGain"},
                "write":{"shape":"step","value":value,"time":0}
            }])), &mut registry, &sample_pool(), 48_000.0).unwrap();
            assert!(mapped.ops.iter().any(|op| matches!(op, GraphCommand::AutomateDeviceParam {value,..} if *value == f64::from(expected))));
        }
        for name in ["_resetEpoch", "unknown", "attack_gain"] {
            assert!(
                builtin_parameter(BuiltinEffectType::TransientShaper, name, "d-shaper").is_err()
            );
            assert!(map_unbound_batch(
                &batch(strip_with_device(
                    "d-shaper",
                    "transient-shaper",
                    json!({(name):1})
                )),
                &mut GraphRegistry::default(),
                &sample_pool(),
                48_000.0
            )
            .is_err());
        }
    }

    #[test]
    fn transient_shaper_serde_immediate_steps_hold_and_bypass_render_actual_audio() {
        let source = sample_pool();
        let mut commands = strip_with_device("d-shaper", "transient-shaper", json!({}))
            .as_array()
            .unwrap()
            .clone();
        commands.extend([
            json!({"kind":"set-device-bypass","trackId":"t1","deviceId":"d-shaper","bypassed":true}),
            json!({"kind":"set-device-parameters","trackId":"t1","deviceId":"d-shaper","values":{"attackGain":1.5,"sustainGain":0.25}}),
            json!({"kind":"set-device-bypass","trackId":"t1","deviceId":"d-shaper","bypassed":false}),
            json!({"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-shaper","parameterId":"attackGain"},"write":{"shape":"step","value":2,"time":700.0/48000.0}}),
            json!({"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-shaper","parameterId":"attackGain"},"write":{"shape":"step","value":0.5,"time":1300.0/48000.0}}),
            json!({"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-shaper","parameterId":"attackGain"},"write":{"shape":"hold","time":1200.0/48000.0}}),
            json!({"kind":"schedule-clip","playback":{"trackId":"t1","source":{"sourceId":"source-a"},"startTime":0,"sourceOffsetSeconds":0,"durationSeconds":0.1,"playbackRate":1,"gain":1,"fade":{"microFadeSeconds":0}}}),
        ]);
        let rendered = render_offline_batch(
            &batch(json!(commands)),
            &source,
            &mut LevainBankStore::default(),
            4800,
            48000.0,
        )
        .unwrap();
        let mut scalar = daw_dsp::toaster::transient::TransientShaper::new(48000.0);
        scalar.set_sustain(0.25);
        for (frame, pair) in rendered.as_chunks::<2>().0.iter().enumerate() {
            scalar.set_attack(if frame < 512 { 1.5 } else { 2.0 });
            let expected = scalar.process(0.5);
            assert_eq!(
                pair,
                &[expected, expected],
                "native offline block-step frame {frame}"
            );
        }
    }
}
