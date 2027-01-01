use triple_buffer::{Input, Output};

/// Counters for every timeline command the graph refused, published off the
/// audio thread through a [`triple_buffer`] exactly as the MIDI counters are.
///
/// A refusal is never silent: the graph cannot grow a collection on the
/// callback, so the alternative to a counted refusal is an allocation inside
/// the audio deadline.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct TimelineRtDiagnosticsSnapshot {
    /// A track, bus, clip, send, or device-chain entry that would have pushed
    /// its collection past the fixed capacity it was built with, or an
    /// effect, audio bridge, or MIDI FX chain slot the scheduler's own fixed
    /// tables refused for the same reason.
    pub capacity_refusals: u64,
    /// An add command naming an id another live node already holds.
    pub id_collisions: u64,
    /// A command naming a track, bus, clip, or send that does not exist.
    pub unknown_targets: u64,
    /// A time-stamped change refused because the parameter's event queue was
    /// full. The parameter keeps the trajectory it already had.
    pub automation_queue_overflows: u64,
    /// A routing change refused because it would have fed a node's output back
    /// into itself. The node keeps its previous output.
    pub routing_cycles_refused: u64,
    /// Retained at zero. Bus → track is a live edge; the former refusal
    /// counter stays on the snapshot so a reader that matches the whole
    /// struct does not see a shape change.
    pub invalid_bus_routings: u64,
    /// An exponential ramp requested through or across zero, run as a linear
    /// ramp instead.
    pub exponential_ramp_fallbacks: u64,
    /// A send that rendered with no live bus to land on, because the bus was
    /// removed or never added. Counted once each time a send goes dead rather
    /// than once per block, so the number is a count of events an engineer can
    /// act on and not of callbacks.
    pub unresolved_send_buses: u64,
    /// A clip playback refused because its rate was not positive and finite,
    /// or because windowed PCM was asked to play at a non-unity rate. The
    /// clip keeps the playback it already had.
    pub invalid_clip_playbacks: u64,
    /// How many delay lines the latest compensation pass could not aim where
    /// it wanted to, because more hold was asked for than
    /// [`crate::pdc::MAX_COMPENSATION_FRAMES`] holds. Route lines and dry
    /// lines both count: a route the ceiling cut short still sounds, but it
    /// sounds early, and a device declaring past the ceiling runs a dry line
    /// cut short even on a strip whose every route aligns exactly — its
    /// bypass then moves the strip. Only this number says either happened.
    ///
    /// A state rather than an event, like [`Self::pdc_max_arrival_frames`]:
    /// restated by every pass, so it falls back to zero once the device that
    /// asked for too much is gone. A lifetime sum would keep reporting a
    /// misalignment the graph no longer has, and would climb on every
    /// unrelated recompute while it lasted.
    pub pdc_clamped_routes: u64,
    /// The largest latency any contributor currently declares on its way to a
    /// summing point — the figure every other contributor is delayed up to.
    ///
    /// A state rather than an event: restated by each compensation pass, so it
    /// falls again when the device that raised it is removed, and it reports
    /// what the graph declared rather than what the ceiling allowed.
    pub pdc_max_arrival_frames: u64,
}

pub(crate) struct TimelineRtDiagnosticsReader {
    output: Output<TimelineRtDiagnosticsSnapshot>,
}

pub(crate) fn timeline_rt_diagnostics_channel() -> (
    Input<TimelineRtDiagnosticsSnapshot>,
    TimelineRtDiagnosticsReader,
) {
    let (input, output) = triple_buffer::triple_buffer(&TimelineRtDiagnosticsSnapshot::default());
    (input, TimelineRtDiagnosticsReader { output })
}

impl TimelineRtDiagnosticsReader {
    pub(crate) fn snapshot(&mut self) -> TimelineRtDiagnosticsSnapshot {
        *self.output.read()
    }
}

#[derive(Default)]
pub struct TimelineRtDiagnostics {
    snapshot: TimelineRtDiagnosticsSnapshot,
}

impl TimelineRtDiagnostics {
    pub const fn new() -> Self {
        Self {
            snapshot: TimelineRtDiagnosticsSnapshot {
                capacity_refusals: 0,
                id_collisions: 0,
                unknown_targets: 0,
                automation_queue_overflows: 0,
                routing_cycles_refused: 0,
                invalid_bus_routings: 0,
                exponential_ramp_fallbacks: 0,
                unresolved_send_buses: 0,
                invalid_clip_playbacks: 0,
                pdc_clamped_routes: 0,
                pdc_max_arrival_frames: 0,
            },
        }
    }

    pub const fn snapshot(&self) -> TimelineRtDiagnosticsSnapshot {
        self.snapshot
    }

    pub(super) fn record_capacity_refusal(&mut self) {
        self.snapshot.capacity_refusals = self.snapshot.capacity_refusals.saturating_add(1);
    }

    pub(super) fn record_id_collision(&mut self) {
        self.snapshot.id_collisions = self.snapshot.id_collisions.saturating_add(1);
    }

    pub(super) fn record_unknown_target(&mut self) {
        self.snapshot.unknown_targets = self.snapshot.unknown_targets.saturating_add(1);
    }

    pub(super) fn record_automation_queue_overflow(&mut self) {
        self.snapshot.automation_queue_overflows =
            self.snapshot.automation_queue_overflows.saturating_add(1);
    }

    pub(super) fn record_routing_cycle_refused(&mut self) {
        self.snapshot.routing_cycles_refused =
            self.snapshot.routing_cycles_refused.saturating_add(1);
    }

    pub(super) fn record_exponential_ramp_fallback(&mut self) {
        self.snapshot.exponential_ramp_fallbacks =
            self.snapshot.exponential_ramp_fallbacks.saturating_add(1);
    }

    pub(super) fn record_unresolved_send_bus(&mut self) {
        self.snapshot.unresolved_send_buses = self.snapshot.unresolved_send_buses.saturating_add(1);
    }

    pub(super) fn record_invalid_clip_playback(&mut self) {
        self.snapshot.invalid_clip_playbacks =
            self.snapshot.invalid_clip_playbacks.saturating_add(1);
    }

    /// State the route lines and dry lines this pass found the ceiling had cut
    /// short. Stated rather than accumulated, so the figure falls again once
    /// the declaration that raised it is gone.
    pub(super) fn state_pdc_clamped_routes(&mut self, lines: usize) {
        self.snapshot.pdc_clamped_routes = lines as u64;
    }

    pub(super) fn state_pdc_max_arrival(&mut self, frames: usize) {
        self.snapshot.pdc_max_arrival_frames = frames as u64;
    }
}
