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
//! [`GraphCommand`](daw_engine::scheduler::GraphCommand)s against a working clone of the [`GraphRegistry`] — the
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
//! pinned playhead never can ([`proven_popped`](ledger::proven_popped)). The other is the per-pass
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
//!
//! ## Owner map
//!
//! The facade below is declarations and the exact public re-exports only. Each
//! owner owns one invariant:
//!
//! - The protocol mirror owns command and payload types, serialization and
//!   limits.
//! - Control-side graph state owns id spaces, entries, topology teardown,
//!   restart reset, reports, readbacks and detector/CLAP-aux routes.
//! - Cross-batch queue admission owns accounting and release proofs.
//! - Native device interpretation owns realization, built-in bodies, parameter
//!   vocabularies, Grinder models, hosted borrows and chain operations.
//! - Batch admission is the single pipeline: `map_command` dispatches to domain
//!   handlers and mutates only its working registry clone.
//! - The mapping seam with replay sessions owns non-realtime mapping.
//! - Engine application owns the request, bootstrap, attach, preparation and
//!   publication stages through `apply_live_batch`. Several owners lock
//!   `AppState`, engine, sample or plugin state at their edges, so no single
//!   owner is the only locker.
//! - The deterministic non-realtime render uses the same mapper.
//! - Decoded timeline material is registered for rendering.

#[cfg(test)]
mod tests;

mod detector;
mod device;
mod ledger;
mod live;
mod mapping;
mod offline;
mod probe;
mod registry;
mod samples;
mod values;
mod wire;

pub(crate) use device::hosted::BoundHostedInstance;
pub use live::apply::apply_graph_commands;
#[cfg(test)]
pub(crate) use live::bootstrap::start_engine_if_needed_with;
pub use offline::render_graph_offline;
#[allow(unused_imports)]
// Preserved crate-visible API; current consumers are tests.
pub(crate) use offline::session::begin_graph_offline_with;
pub use offline::session::{begin_graph_offline, next_graph_offline_section};
#[allow(unused_imports)]
// Preserved crate-visible API; current consumers are tests.
pub(crate) use offline::{render_graph_offline_with, OfflineRenderHead, OfflineRenderRequest};
pub use probe::map_graph_batch;
pub use probe::sessions::GraphMappingSessions;
pub use registry::state::GraphRegistry;
pub use samples::register_timeline_sample;
pub use wire::batch::GraphCommandPayload;
pub use wire::clips::{
    ClipFadePayload, ClipPassScopePayload, ClipPlaybackPayload, ClipSourcePayload,
    ClipWindowPayload, FadeInPayload, FadeOutPayload,
};
pub use wire::envelope::{GraphBatchPayload, LoopContinuityPayload};
pub use wire::midi::{
    MidiChannelEventPayload, MidiChannelMessagePayload, MidiNotePayload, ScheduledMidiPayload,
};
pub use wire::parameters::{
    DeviceParameterTargetPayload, DeviceParameterWritePayload, ParameterWritePayload,
    RouteTargetPayload, SendTapPayload, StripParameterTargetPayload,
};
pub use wire::preview::GrandBoulePreviewAddress;
pub use wire::result::{
    AttachedCrumbsPayload, AttachedPluginPayload, GrandBoulePreviewTargetPayload,
    GraphApplyResultPayload, GraphCapabilitiesPayload, GrinderModelReceipt, StripReportPayload,
};
pub use wire::strips::{
    ClapAuxSourcePayload, ClapDetectorTargetPayload, DetectorChannelPayload, DevicePayload,
    GrinderModelPayload, LiveHoldPayload, ModAssignmentPayload, ReleaseLiveHoldsPayload,
    StripStatePayload, Vst3AuxSourcePayload, Vst3DetectorTargetPayload,
};

pub(crate) use offline::OFFLINE_RENDER_SAMPLE_RATES;
#[allow(unused_imports)]
// Preserved crate-visible API; current consumers are tests.
pub(crate) use offline::OFFLINE_SECTION_FRAMES;
pub(crate) use registry::reports::live_strip_reports;
pub(crate) use samples::pcm_frame_count;
pub(crate) use values::{finite, seconds_to_frames};

pub(super) use device::grinder::MAX_GRINDER_PRESET_PARAMETERS;
pub(super) use device::params::{
    BACTERIA_MOD_SOURCE_COUNT, BACTERIA_MOD_TARGET_COUNT, MAX_BACTERIA_MOD_ASSIGNMENTS,
};
#[cfg(test)]
pub(super) use live::apply::apply_live_batch;
pub(super) use offline::{MAX_OFFLINE_RENDER_FRAMES, OFFLINE_RENDER_HEAD_PAST_CEILING};
pub(super) use probe::{GRAND_BOULE_PREVIEW_LIVE_ONLY, TRANSPORT_MAPS_LIVE_ONLY};
pub(super) use wire::envelope::MAX_BATCH_COMMANDS;
pub(super) use wire::midi::{MAX_MIDI_CONTROLLER, MAX_MIDI_CONTROLLER_VALUE, MAX_MIDI_VELOCITY};
pub(super) use wire::parameters::{
    MAX_IMMEDIATE_DEVICE_PARAMETERS, MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH,
};
