//! The scheduler instance: its owned state, constructors, telemetry publication, accessors and shutdown.

use crate::audio_thread::MAX_CALLBACK_FRAMES;
use crate::hosted_touch::HostedTouchOwners;
use crate::meter::PeakHold;
#[cfg(test)]
use crate::midi::diagnostics::active_midi_rt_diagnostics_channel;
use crate::midi::diagnostics::ActiveMidiRtDiagnostics;
use crate::midi::diagnostics::ActiveMidiRtDiagnosticsSnapshot;
use crate::plugin_slot::TransportState;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::commands::protocol::RetiredGraphObjects;
use crate::scheduler::effects::effect::ActiveEffect;
use crate::scheduler::effects::table::IdSlotIndex;
use crate::scheduler::effects::table::MasterWorkList;
use crate::scheduler::effects::table::SlotWorkSet;
use crate::scheduler::effects::table::CRUMBS_CAPTURE_RESERVE;
use crate::scheduler::effects::table::EFFECT_TABLE_CAPACITY;
#[cfg(test)]
use crate::scheduler::telemetry::graph_progress_channel;
#[cfg(test)]
use crate::scheduler::telemetry::meter_channel;
#[cfg(test)]
use crate::scheduler::telemetry::transport_position_channel;
use crate::scheduler::telemetry::GraphProgressSnapshot;
use crate::scheduler::telemetry::MeterSnapshot;
use crate::scheduler::telemetry::TransportPositionSnapshot;
use crate::scheduler::PEAK_HOLD_RELEASES_PER_SECOND;
#[cfg(test)]
use crate::timeline::timeline_rt_diagnostics_channel;
use crate::timeline::LoopPass;
use crate::timeline::TimelineGraph;
use crate::timeline::TimelineRtDiagnosticsSnapshot;
use crate::transport_map::AuthoredLoopBounds;
use crate::transport_map::LoopRegion;
use crate::transport_map::TransportMaps;
use rtrb::Consumer;
use rtrb::Producer;
use rtrb::PushError;
use triple_buffer::Input;

pub struct AudioScheduler {
    pub(in crate::scheduler) hosted_touches: HostedTouchOwners,
    pub(in crate::scheduler) effects: Vec<ActiveEffect>,
    /// Effect id → slot into `effects`, so per-id resolution is O(1) on the
    /// callback. Maintained only by the registration and removal arms; see
    /// [`IdSlotIndex`] for the capacity and allocation contract.
    pub(in crate::scheduler) effect_index: IdSlotIndex,
    /// Slots whose fixed parameter queues are non-empty.
    pub(in crate::scheduler) parameter_work: SlotWorkSet,
    /// Slots that may need detached-MIDI cleanup without walking the table.
    pub(in crate::scheduler) pending_midi_work: SlotWorkSet,
    /// Slots holding note-off candidates a clear recorded during the drain
    /// now applying, emptied by [`Self::settle_stripped_note_offs`] once that
    /// drain finishes.
    pub(in crate::scheduler) stripped_note_work: SlotWorkSet,
    /// The explicit, deterministic order of master insert processing.
    pub(in crate::scheduler) master_work: MasterWorkList,
    /// Slots holding a body that must render every callback although no chain
    /// will run it ([`ActiveEffect::runs_discarded`]) — detached, or held by a
    /// chain with its bypass on. Kept as a set for the same reason the sets
    /// above are: the pass costs nothing on the overwhelming majority of
    /// graphs, which hold no such body at all.
    pub(in crate::scheduler) discard_run_work: SlotWorkSet,
    /// The pair the discard pass renders those bodies into.
    ///
    /// Reserved once at construction at [`MAX_CALLBACK_FRAMES`], which is what
    /// the callback clamps its ask to, so the pass slices rather than grows
    /// inside the deadline. It is its own pair rather than a borrow of the
    /// timeline's generator scratch because that scratch belongs to the render
    /// already in flight when this pass runs.
    pub(in crate::scheduler) discard_scratch_left: Vec<f32>,
    pub(in crate::scheduler) discard_scratch_right: Vec<f32>,
    /// Effect ids the render callback hands captured device audio to.
    ///
    /// Reserved once at [`CRUMBS_CAPTURE_RESERVE`] and never grown: it is
    /// walked and mutated on the callback, so a push past the reserve is
    /// refused and counted rather than allowed to reallocate inside the
    /// deadline. It stays a flat vector rather than an [`IdSlotIndex`] because
    /// delivery walks the whole of it every chunk and the reserve is a
    /// handful of entries — a trie would cost a walk per id to save nothing.
    pub(in crate::scheduler) capture_consumers: Vec<usize>,
    /// Whether the drain changed something the graph's plugin delay
    /// compensation is computed from — a declared latency, a chain's contents,
    /// a strip's existence, or a route. Cleared by the recompute at the end of
    /// the drain, so a batch that touches a hundred strips re-aims the delays
    /// once rather than once per command.
    pub(in crate::scheduler) pdc_dirty: bool,
    pub(in crate::scheduler) timeline: TimelineGraph,
    /// Absolute frame of the next block's first sample. It advances only while
    /// the transport is playing, so a clip start and a parameter stamp mean
    /// the same position however many callbacks ran meanwhile.
    pub(in crate::scheduler) playhead_frames: u64,
    pub(in crate::scheduler) command_rx: Consumer<GraphCommand>,
    pub(in crate::scheduler) retired_tx: Producer<RetiredGraphObjects>,
    pub(in crate::scheduler) pending_retirement: Option<RetiredGraphObjects>,
    /// A consumed [`GraphCommand::BeginBatch`] whose body is not yet fully
    /// visible or whose retirements the ring cannot yet absorb. While this is
    /// set the drain applies nothing, so every block renders the pre-batch
    /// graph until the batch can land whole.
    pub(in crate::scheduler) pending_batch: Option<usize>,
    pub(in crate::scheduler) shutdown_commands: Vec<GraphCommand>,
    pub(in crate::scheduler) retain_command_consumer: bool,
    pub(in crate::scheduler) sample_rate: f32,
    pub(in crate::scheduler) transport: TransportState,
    /// The arrangement's tempo and meter, when a producer has installed them.
    /// `None` leaves the flat scalars on `transport` authoritative, which is
    /// exactly the behaviour every caller had before the maps existed — the
    /// offline renderer included.
    pub(in crate::scheduler) transport_maps: Option<Box<TransportMaps>>,
    pub(in crate::scheduler) loop_region: LoopRegion,
    pub(in crate::scheduler) authored_loop: Option<AuthoredLoopBounds>,
    /// Whether the monitor is shadowed ([`GraphCommand::SetMonitorShadow`]).
    ///
    /// A plain `bool`, not an atomic: it is written by the command drain and
    /// read by the device write, both inside the same callback on the same
    /// thread, so there is no cross-thread read to order. The device write is
    /// the only consumer — nothing in this file branches on it, which is what
    /// keeps a shadowed engine rendering exactly what an audible one renders.
    pub(in crate::scheduler) monitor_shadowed: bool,
    pub(in crate::scheduler) device_resting_enabled: bool,
    /// Loop seams this engine has closed, for
    /// [`TransportPositionSnapshot::loop_wraps`].
    pub(in crate::scheduler) loop_wraps: u64,
    /// The frame the walk had reached when the seam numbered `loop_wraps`
    /// closed, for [`GraphProgressSnapshot::last_wrap_frame`].
    pub(in crate::scheduler) last_wrap_frame: u64,
    /// Whether a seam of the installed loop region has closed since play
    /// start, the last locate or the last change of region, which decides the
    /// clips a pass-scoped placement lets sound. Kept apart from `loop_wraps`,
    /// which counts every seam for the life of the engine. The events that
    /// reset it are tabled above the `loop_pass_scope` tests.
    pub(in crate::scheduler) loop_pass: LoopPass,
    pub(in crate::scheduler) midi_rt_diagnostics: ActiveMidiRtDiagnostics,
    pub(in crate::scheduler) midi_rt_diagnostics_tx: Input<ActiveMidiRtDiagnosticsSnapshot>,
    pub(in crate::scheduler) timeline_rt_diagnostics_tx: Input<TimelineRtDiagnosticsSnapshot>,
    /// Fenced batches applied whole, for [`GraphProgressSnapshot`].
    pub(in crate::scheduler) batches_applied: u64,
    pub(in crate::scheduler) graph_progress_tx: Input<GraphProgressSnapshot>,
    pub(in crate::scheduler) transport_position_tx: Input<TransportPositionSnapshot>,
    /// The master peak currently being held, for [`MeterSnapshot`].
    pub(in crate::scheduler) master_hold: PeakHold,
    /// How long a peak stands before a quieter callback may replace it, in
    /// frames on this engine's own clock.
    pub(in crate::scheduler) peak_hold_frames: u64,
    pub(in crate::scheduler) meter_tx: Input<MeterSnapshot>,
    #[cfg(test)]
    pub(in crate::scheduler) rt_work: RtWorkCounters,
}

#[cfg(test)]
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(in crate::scheduler) struct RtWorkCounters {
    pub(in crate::scheduler) parameter_table_visits: usize,
    pub(in crate::scheduler) master_table_visits: usize,
    pub(in crate::scheduler) pending_midi_work_visits: usize,
}
impl AudioScheduler {
    #[cfg(test)]
    pub(crate) fn new(
        command_rx: Consumer<GraphCommand>,
        retired_tx: Producer<RetiredGraphObjects>,
        sample_rate: f32,
    ) -> Self {
        let (diagnostics_tx, _diagnostics_reader) = active_midi_rt_diagnostics_channel();
        Self::with_midi_rt_diagnostics(command_rx, retired_tx, sample_rate, diagnostics_tx)
    }

    #[cfg(test)]
    pub(crate) fn with_midi_rt_diagnostics(
        command_rx: Consumer<GraphCommand>,
        retired_tx: Producer<RetiredGraphObjects>,
        sample_rate: f32,
        midi_rt_diagnostics_tx: Input<ActiveMidiRtDiagnosticsSnapshot>,
    ) -> Self {
        let (timeline_diagnostics_tx, _timeline_diagnostics_reader) =
            timeline_rt_diagnostics_channel();
        let (graph_progress_tx, _graph_progress_reader) = graph_progress_channel();
        let (transport_position_tx, _transport_position_reader) = transport_position_channel();
        let (meter_tx, _meter_reader) = meter_channel();
        Self::with_rt_diagnostics(
            command_rx,
            retired_tx,
            sample_rate,
            midi_rt_diagnostics_tx,
            timeline_diagnostics_tx,
            graph_progress_tx,
            transport_position_tx,
            meter_tx,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn with_rt_diagnostics(
        command_rx: Consumer<GraphCommand>,
        retired_tx: Producer<RetiredGraphObjects>,
        sample_rate: f32,
        midi_rt_diagnostics_tx: Input<ActiveMidiRtDiagnosticsSnapshot>,
        timeline_rt_diagnostics_tx: Input<TimelineRtDiagnosticsSnapshot>,
        graph_progress_tx: Input<GraphProgressSnapshot>,
        transport_position_tx: Input<TransportPositionSnapshot>,
        meter_tx: Input<MeterSnapshot>,
    ) -> Self {
        let command_queue_capacity = command_rx.buffer().capacity();
        Self {
            hosted_touches: HostedTouchOwners::new(),
            effects: Vec::with_capacity(EFFECT_TABLE_CAPACITY),
            effect_index: IdSlotIndex::reserved(EFFECT_TABLE_CAPACITY),
            parameter_work: SlotWorkSet::reserved(EFFECT_TABLE_CAPACITY),
            pending_midi_work: SlotWorkSet::reserved(EFFECT_TABLE_CAPACITY),
            stripped_note_work: SlotWorkSet::reserved(EFFECT_TABLE_CAPACITY),
            master_work: MasterWorkList::reserved(EFFECT_TABLE_CAPACITY),
            discard_run_work: SlotWorkSet::reserved(EFFECT_TABLE_CAPACITY),
            discard_scratch_left: vec![0.0; MAX_CALLBACK_FRAMES],
            discard_scratch_right: vec![0.0; MAX_CALLBACK_FRAMES],
            capture_consumers: Vec::with_capacity(CRUMBS_CAPTURE_RESERVE),
            pdc_dirty: false,
            timeline: TimelineGraph::new(),
            playhead_frames: 0,
            command_rx,
            retired_tx,
            pending_retirement: None,
            pending_batch: None,
            // Sized for the boot ring; a swap can grow the live ring, so the
            // drop-time drain re-reserves from the live ring's capacity.
            shutdown_commands: Vec::with_capacity(command_queue_capacity),
            retain_command_consumer: !cfg!(test),
            sample_rate,
            transport: TransportState::default(),
            transport_maps: None,
            loop_region: LoopRegion::default(),
            authored_loop: None,
            // Audible until a session says otherwise. The gate is a mode a
            // caller opts into, so an engine nobody told behaves exactly as
            // every engine did before the gate existed; a live session that
            // wants silence sends the command inside the same fenced batch as
            // its topology, which is applied before any block that could hold
            // that session's programme.
            monitor_shadowed: false,
            device_resting_enabled: true,
            loop_wraps: 0,
            last_wrap_frame: 0,
            loop_pass: LoopPass::Entry,
            midi_rt_diagnostics: ActiveMidiRtDiagnostics::new(),
            midi_rt_diagnostics_tx,
            timeline_rt_diagnostics_tx,
            batches_applied: 0,
            graph_progress_tx,
            transport_position_tx,
            master_hold: PeakHold::default(),
            // Derived from the rate the stream actually opened at, so the hold
            // lasts the same wall-clock span on a 44.1 kHz device as on a
            // 96 kHz one.
            peak_hold_frames: (sample_rate / PEAK_HOLD_RELEASES_PER_SECOND) as u64,
            meter_tx,
            #[cfg(test)]
            rt_work: RtWorkCounters::default(),
        }
    }
}

impl AudioScheduler {
    #[inline]
    pub(crate) fn publish_midi_rt_diagnostics(&mut self) {
        self.midi_rt_diagnostics_tx
            .write(self.midi_rt_diagnostics.snapshot());
    }

    #[inline]
    pub(crate) fn publish_timeline_rt_diagnostics(&mut self) {
        self.timeline_rt_diagnostics_tx
            .write(self.timeline.diagnostics());
    }

    /// The MIDI refusal counters, read directly by same-thread drivers: the
    /// offline renderer has no callback to publish them through
    /// [`Self::publish_midi_rt_diagnostics`], and this thread is the render
    /// thread.
    pub const fn midi_rt_diagnostics(&self) -> ActiveMidiRtDiagnosticsSnapshot {
        self.midi_rt_diagnostics.snapshot()
    }

    /// The progress echo, read directly by same-thread drivers (the offline
    /// renderer, tests). The live path publishes the same value through
    /// [`Self::publish_graph_progress`] at the end of each callback.
    pub const fn graph_progress(&self) -> GraphProgressSnapshot {
        GraphProgressSnapshot {
            batches_applied: self.batches_applied,
            playhead_frame: self.playhead_frames,
            loop_wraps: self.loop_wraps,
            last_wrap_frame: self.last_wrap_frame,
        }
    }

    /// Whether the device write must be silenced this callback
    /// ([`GraphCommand::SetMonitorShadow`]).
    #[inline]
    pub(crate) const fn monitor_shadowed(&self) -> bool {
        self.monitor_shadowed
    }

    #[inline]
    pub(crate) fn publish_graph_progress(&mut self) {
        let snapshot = self.graph_progress();
        self.graph_progress_tx.write(snapshot);
    }

    /// Where the transport stands, read directly by same-thread drivers (the
    /// offline renderer, tests). The live path publishes the same value
    /// through [`Self::publish_transport_position`] at the end of each
    /// callback.
    pub const fn transport_position(&self) -> TransportPositionSnapshot {
        TransportPositionSnapshot {
            playing: self.transport.is_playing,
            playhead_frame: self.playhead_frames,
            loop_region: self.loop_region,
            authored_loop: self.authored_loop,
            loop_wraps: self.loop_wraps,
            batches_applied: self.batches_applied,
            clap_aux_return_readiness: self.timeline.clap_aux_return_readiness(),
            tempo: self.transport.tempo,
            time_sig_num: self.transport.time_sig_num,
            time_sig_denom: self.transport.time_sig_denom,
            capture_clock: None,
        }
    }

    pub(crate) fn publish_transport_position(
        &mut self,
        capture_clock: Option<crate::CaptureClockSnapshot>,
    ) {
        let mut snapshot = self.transport_position();
        snapshot.capture_clock = capture_clock;
        self.transport_position_tx.write(snapshot);
    }

    /// Hold this callback's device peak and every track's own strip peak,
    /// and publish what is being held.
    ///
    /// A meter is polled at UI rate and fed at callback rate, so most peaks
    /// are never seen by the reader that samples between them. The hold is
    /// what makes the published number the loudest thing that actually
    /// happened rather than whichever block the poll happened to land on: a
    /// peak stands until something louder arrives or the window expires, and a
    /// quieter callback inside the window advances the window rather than the
    /// level. `>=` rather than `>` restarts the window on a repeated peak, so
    /// steady material holds at its own level instead of decaying under it.
    /// Every strip is held the same way, against the same window, so a
    /// strip's meter and the master's fall on the same schedule.
    #[inline]
    pub(crate) fn publish_meters(&mut self, callback_peak: f32, frames: u64) {
        let master_peak = self
            .master_hold
            .hold(callback_peak, frames, self.peak_hold_frames);
        let mut snapshot = MeterSnapshot {
            master_peak,
            ..Default::default()
        };
        snapshot.strip_count =
            self.timeline
                .publish_strip_peaks(frames, self.peak_hold_frames, &mut snapshot.strips);
        self.meter_tx.write(snapshot);
    }
}

impl AudioScheduler {
    /// The routed graph, for callers proving what a command did to it.
    pub fn timeline(&self) -> &TimelineGraph {
        &self.timeline
    }

    /// How many slots the shared effect table actually holds.
    ///
    /// The control side's ledger claims to be a count of exactly this
    /// ([`crate::EngineHandle::registered_effect_count`]), and a test that
    /// never compares the two watches the model agree with itself.
    #[cfg(test)]
    pub(crate) fn effect_table_len(&self) -> usize {
        self.effects.len()
    }

    /// The ids currently on the input bus.
    ///
    /// The control side keeps a ledger claiming to hold exactly these
    /// ([`crate::EngineHandle`]), and it is a ledger of ids rather than a
    /// count, so only a comparison of the two sets can catch a classification
    /// that moves one and not the other.
    #[cfg(test)]
    pub(crate) fn capture_consumers(&self) -> &[usize] {
        &self.capture_consumers
    }

    #[cfg(test)]
    pub(in crate::scheduler) fn reset_rt_work_counters(&mut self) {
        self.rt_work = RtWorkCounters::default();
    }

    #[cfg(test)]
    pub(in crate::scheduler) fn rt_work_counters(&self) -> RtWorkCounters {
        self.rt_work
    }

    /// Absolute frame of the next block's first sample.
    pub const fn playhead_frames(&self) -> u64 {
        self.playhead_frames
    }

    #[cfg(test)]
    pub fn set_device_resting_enabled(&mut self, enabled: bool) {
        self.device_resting_enabled = enabled;
    }
}
impl Drop for AudioScheduler {
    fn drop(&mut self) {
        // Drop runs once the stream's last callback has returned, never
        // inside one: where the stream is dropped on CoreAudio, and on the
        // stream's own thread after its buffer loop exits on WASAPI and ALSA.
        // So this reserve may allocate: a ring swap can have grown the live
        // ring past the boot capacity `shutdown_commands` was preallocated
        // with, and the drain below must hold a full ring.
        let live_ring_capacity = self.command_rx.buffer().capacity();
        self.shutdown_commands.reserve(live_ring_capacity);
        while let Ok(command) = self.command_rx.pop() {
            self.shutdown_commands.push(command);
        }
        // The live consumer leaves with the shutdown retirement; the scheduler
        // keeps an empty stand-in for its own fields to drop. Building it
        // allocates one `Arc`, teardown work for the reason given above.
        let (_, vacant_rx) = rtrb::RingBuffer::new(0);
        let command_rx = std::mem::replace(&mut self.command_rx, vacant_rx);
        let command_rx = self.retain_command_consumer.then_some(command_rx);
        let retired = RetiredGraphObjects::shutdown(
            self.pending_retirement.take(),
            std::mem::take(&mut self.effects),
            std::mem::replace(&mut self.timeline, TimelineGraph::vacated()),
            std::mem::take(&mut self.shutdown_commands),
            command_rx,
        );
        if let Err(PushError::Full(retired)) = self.retired_tx.push(retired) {
            debug_assert!(false, "reserved shutdown retirement slot was unavailable");
            std::mem::forget(retired);
        }
    }
}
