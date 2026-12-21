use super::automation::{AutomationTarget, AutomationWrite, RampedParam};
use super::clips::{ClipPlacement, ClipPlayback, ClipWindow, TimelineClip, MAX_TRACK_CLIPS};
use super::compensation::{
    ActiveClapAuxReturn, ClapAuxCompensation, ClapAuxReturnRoute, ClapAuxReturnRoutes,
};
use super::diagnostics::{TimelineRtDiagnostics, TimelineRtDiagnosticsSnapshot};
use super::strips::{MasterFader, StripSend, TimelineBus, TimelineTrack};
use crate::audio_thread::MAX_CALLBACK_FRAMES;
use crate::pdc::{CompensationDelay, MAX_COMPENSATION_FRAMES};
use crate::plugin_slot::DetectorBinding;

/// Tracks the graph holds. A command naming a further track is refused and
/// counted, because growing the vector would allocate on the callback.
pub const MAX_TIMELINE_TRACKS: usize = 128;
/// Buses the graph holds, on the same fixed-capacity contract as tracks.
pub const MAX_TIMELINE_BUSES: usize = 64;

/// Nodes a mix-order rebuild visits: every track and every bus.
const MIX_NODE_CAPACITY: usize = MAX_TIMELINE_TRACKS + MAX_TIMELINE_BUSES;

/// Where a track or bus sends its output.
///
/// A target that names no live node falls back to the master sum, the same
/// fallback the app's graph makes, so a track whose bus was deleted keeps
/// being heard instead of disappearing.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RouteTarget {
    Master,
    Bus(usize),
    Track(usize),
}

/// The stereo source channel copied to the detector input.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DetectorSourceChannel {
    Left,
    Right,
}

/// One ordering edge and its already resolved detector binding.
#[derive(Clone, Copy, Debug)]
pub struct DetectorRoute {
    pub source: RouteTarget,
    pub source_channel: DetectorSourceChannel,
    pub target: RouteTarget,
    pub effect_id: usize,
    pub port: DetectorPort,
}

/// The resolved live binding and, for CLAP, the independent offline port ID.
#[derive(Clone, Copy, Debug)]
pub enum DetectorPort {
    Clap {
        port_id: u32,
        layout: u64,
        channel: usize,
    },
    Vst3 {
        token: u64,
    },
}

impl DetectorPort {
    pub(super) fn binding(self) -> DetectorBinding {
        match self {
            Self::Clap {
                layout, channel, ..
            } => DetectorBinding::Clap { layout, channel },
            Self::Vst3 { token } => DetectorBinding::Vst3 { token },
        }
    }
}

impl DetectorRoute {
    pub(super) fn tap(self, left: &[f32], right: &[f32], scratch: &mut [f32]) {
        scratch.copy_from_slice(match self.source_channel {
            DetectorSourceChannel::Left => left,
            DetectorSourceChannel::Right => right,
        });
    }
}

/// Where on the channel strip a send takes its signal.
///
/// The distinction is the whole point of a send: a pre-fader send taps ahead
/// of the fader and the mute, which is what makes a cue or monitor mix keep
/// working while the engineer pulls the fader down.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SendTap {
    PreFader,
    PostFader,
}

/// What one entry of a device chain does to the signal reaching it.
///
/// A strictly serial chain cannot express an instrument: a generator has no
/// audio input, so running it in place over the running signal would discard
/// everything upstream of it. The app's own `rebuildChain` accumulates a
/// generator's output into the chain instead of displacing it — every previous
/// output stays connected and the generator joins them — and that fan-in is
/// what this distinction reproduces.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DeviceKind {
    /// Consumes the signal reaching it and replaces it with what it produced.
    Effect,
    /// Produces signal of its own, which is summed into the chain rather than
    /// replacing it. Whatever follows in the chain therefore processes the sum,
    /// exactly as it does in the app's graph.
    Generator,
}

/// One entry of a device chain: which effect, and how it joins the signal.
///
/// The effects themselves stay in the scheduler's id-addressed table; a chain
/// is the ordering and the splice points.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ChainEntry {
    pub effect_id: usize,
    pub kind: DeviceKind,
}

impl ChainEntry {
    /// The input hold a splice of this entry ships with, built control-side
    /// because the audio thread may neither allocate a line nor free one
    /// (ADR 0020).
    ///
    /// A generator starts at zero on a strip whose input has already waited,
    /// so it is held back to meet what lands there exactly as the strip's own
    /// clips are. An effect transforms a signal that arrived aligned already
    /// and needs no line of its own. The line is sized at the ceiling like
    /// every other, so a recompensation only ever re-aims it.
    pub fn input_hold(&self) -> Option<Box<CompensationDelay>> {
        match self.kind {
            DeviceKind::Effect => None,
            DeviceKind::Generator => {
                Some(Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES)))
            }
        }
    }
}

/// What one removal hands back to the retirement channel, so the audio thread
/// never runs a destructor.
///
/// The boxes are held only so their destructor runs on the control-thread
/// reclaimer, which is why the fields are never read.
pub(crate) enum RetiredTimelineObject {
    Track {
        _track: Box<TimelineTrack>,
    },
    Bus {
        _bus: Box<TimelineBus>,
    },
    Clip {
        _clip: Box<TimelineClip>,
    },
    /// A compensation delay a refused send, a removed send, or a replaced
    /// device latency gave up. Its ring is heap like any other buffer here.
    Delay {
        _delay: Box<CompensationDelay>,
    },
}

/// One strip in the render sequence. Tracks and buses share an order so a
/// bus that feeds a track is rendered before that track, and a track that
/// sends into a bus is rendered before that bus.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum MixNode {
    Track(usize),
    Bus(usize),
}

/// The strip a send leaves from, by id. Track ids and bus ids are separate
/// namespaces in the graph, so the kind travels with the id.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum SendSource {
    Track(usize),
    Bus(usize),
}

/// The routed graph.
pub struct TimelineGraph {
    pub(super) tracks: Vec<Box<TimelineTrack>>,
    pub(super) buses: Vec<Box<TimelineBus>>,
    /// Strip indices in render order, sources before destinations. Rebuilt on
    /// the slow path (add/remove/rewire) into a buffer sized on the control
    /// thread, so the callback never allocates to walk the graph.
    pub(super) mix_order: Vec<MixNode>,
    /// Kahn in-degree scratch for a mix-order rebuild. Same capacity contract
    /// as [`Self::mix_order`].
    pub(super) mix_in_degree: Vec<usize>,
    /// Kahn ready-queue scratch for a mix-order rebuild.
    pub(super) mix_ready: Vec<usize>,
    pub(super) detector_route: Option<DetectorRoute>,
    pub(super) clap_aux_returns: [Option<ActiveClapAuxReturn>; 2],
    pub(super) clap_aux_compensation: Option<ClapAuxCompensation>,
    pub(super) detector_scratch: Vec<f32>,
    pub(super) master_gain: RampedParam,
    pub(super) master_fader: MasterFader,
    pub(super) scratch_left: Vec<f32>,
    pub(super) scratch_right: Vec<f32>,
    /// Where a generator writes before it is summed into the chain it sits on.
    /// A generator produces rather than transforms, so it cannot be run in
    /// place over the running signal without discarding it.
    pub(super) generator_left: Vec<f32>,
    pub(super) generator_right: Vec<f32>,
    /// Where a send's tapped copy is delayed before it sums into its bus. A
    /// send taps the strip's running signal, which the strip still needs, so
    /// the compensation cannot run in place over it.
    pub(super) send_left: Vec<f32>,
    pub(super) send_right: Vec<f32>,
    /// Where a track's own clips are rendered before they are held back to
    /// meet the routes summing into that track's input. What those routes
    /// delivered is already in the input and must not be delayed a second
    /// time, so the clips cannot be laid straight over it.
    pub(super) source_left: Vec<f32>,
    pub(super) source_right: Vec<f32>,
    /// The latency each contributor arrives at its summing point with, indexed
    /// as [`Self::mix_order`] indexes strips. Scratch for
    /// [`Self::compensate`], sized on the control thread for the same reason
    /// the mix-order buffers are.
    pub(super) track_arrival: Vec<usize>,
    pub(super) bus_arrival: Vec<usize>,
    /// The deepest arrival each bus has to wait for.
    pub(super) bus_summing_depth: Vec<usize>,
    /// The deepest arrival each track's *input* has to wait for. A track input
    /// is a summing point exactly as a bus is: [`route_sum`] adds a
    /// contributor into it, and the track lays its own clips over that sum
    /// before its chain runs.
    pub(super) track_summing_depth: Vec<usize>,
    /// The latency every route into the master sum is held to, as the latest
    /// compensation pass aimed it: how many frames late the master prints
    /// timeline frame zero.
    pub(super) master_summing_depth: usize,
    pub(super) windowed_clips: usize,
    pub(super) window_playback_epoch: u64,
    pub(super) diagnostics: TimelineRtDiagnostics,
}

impl TimelineGraph {
    pub fn new() -> Self {
        Self {
            tracks: Vec::with_capacity(MAX_TIMELINE_TRACKS),
            buses: Vec::with_capacity(MAX_TIMELINE_BUSES),
            mix_order: Vec::with_capacity(MIX_NODE_CAPACITY),
            mix_in_degree: Vec::with_capacity(MIX_NODE_CAPACITY),
            mix_ready: Vec::with_capacity(MIX_NODE_CAPACITY),
            detector_route: None,
            clap_aux_returns: [None; 2],
            clap_aux_compensation: Some(ClapAuxCompensation::new()),
            detector_scratch: vec![0.0; MAX_CALLBACK_FRAMES],
            master_gain: RampedParam::new(1.0),
            master_fader: MasterFader::new(1.0),
            scratch_left: vec![0.0; MAX_CALLBACK_FRAMES],
            scratch_right: vec![0.0; MAX_CALLBACK_FRAMES],
            generator_left: vec![0.0; MAX_CALLBACK_FRAMES],
            generator_right: vec![0.0; MAX_CALLBACK_FRAMES],
            send_left: vec![0.0; MAX_CALLBACK_FRAMES],
            send_right: vec![0.0; MAX_CALLBACK_FRAMES],
            source_left: vec![0.0; MAX_CALLBACK_FRAMES],
            source_right: vec![0.0; MAX_CALLBACK_FRAMES],
            track_arrival: vec![0; MAX_TIMELINE_TRACKS],
            bus_arrival: vec![0; MAX_TIMELINE_BUSES],
            bus_summing_depth: vec![0; MAX_TIMELINE_BUSES],
            track_summing_depth: vec![0; MAX_TIMELINE_TRACKS],
            master_summing_depth: 0,
            windowed_clips: 0,
            window_playback_epoch: 0,
            diagnostics: TimelineRtDiagnostics::new(),
        }
    }

    /// A graph that owns nothing, so a live graph can be moved out to the
    /// retirement channel without building a replacement that would have to be
    /// allocated and then freed. Every collection is at capacity already, so a
    /// command reaching a vacated graph is refused and counted rather than
    /// growing one.
    pub(crate) const fn vacated() -> Self {
        Self {
            tracks: Vec::new(),
            buses: Vec::new(),
            mix_order: Vec::new(),
            mix_in_degree: Vec::new(),
            mix_ready: Vec::new(),
            detector_route: None,
            clap_aux_returns: [None; 2],
            clap_aux_compensation: None,
            detector_scratch: Vec::new(),
            master_gain: RampedParam::new(1.0),
            master_fader: MasterFader::new(1.0),
            scratch_left: Vec::new(),
            scratch_right: Vec::new(),
            generator_left: Vec::new(),
            generator_right: Vec::new(),
            send_left: Vec::new(),
            send_right: Vec::new(),
            source_left: Vec::new(),
            source_right: Vec::new(),
            track_arrival: Vec::new(),
            bus_arrival: Vec::new(),
            bus_summing_depth: Vec::new(),
            track_summing_depth: Vec::new(),
            master_summing_depth: 0,
            windowed_clips: 0,
            window_playback_epoch: 0,
            diagnostics: TimelineRtDiagnostics::new(),
        }
    }

    pub const fn diagnostics(&self) -> TimelineRtDiagnosticsSnapshot {
        self.diagnostics.snapshot()
    }

    /// How many frames late the master prints timeline frame zero: the depth
    /// the latest compensation pass held every route into the master sum to.
    /// Unlike [`TimelineRtDiagnosticsSnapshot::pdc_max_arrival_frames`] it is
    /// the master's own depth, never a deeper summing point whose output
    /// reaches no master.
    pub const fn master_summing_depth(&self) -> usize {
        self.master_summing_depth
    }

    /// Count a refused change to a device parameter, whose queue lives on the
    /// effect rather than in the graph.
    pub(crate) fn record_automation_queue_overflow(&mut self) {
        self.diagnostics.record_automation_queue_overflow();
    }

    /// Count a command naming a node that does not exist, for the paths the
    /// scheduler resolves itself.
    pub(crate) fn record_unknown_target(&mut self) {
        self.diagnostics.record_unknown_target();
    }

    /// Count a registration the scheduler's own fixed tables refused, for the
    /// tables that live on the scheduler rather than in the graph.
    pub(crate) fn record_capacity_refusal(&mut self) {
        self.diagnostics.record_capacity_refusal();
    }

    /// Whether the graph holds anything at all. An empty graph is skipped
    /// entirely, so an engine with no timeline renders exactly what it did
    /// before the timeline existed.
    pub fn is_empty(&self) -> bool {
        self.tracks.is_empty() && self.buses.is_empty()
    }

    pub fn track_count(&self) -> usize {
        self.tracks.len()
    }

    pub fn bus_count(&self) -> usize {
        self.buses.len()
    }

    pub fn track(&self, id: usize) -> Option<&TimelineTrack> {
        self.tracks
            .iter()
            .find(|track| track.id == id)
            .map(|track| &**track)
    }

    pub fn bus(&self, id: usize) -> Option<&TimelineBus> {
        self.buses.iter().find(|bus| bus.id == id).map(|bus| &**bus)
    }

    pub const fn master_gain(&self) -> &RampedParam {
        &self.master_gain
    }

    /// The placement a clip currently holds, for callers proving a trim moved
    /// the window rather than the material.
    pub fn clip_placement(&self, track_id: usize, clip_id: usize) -> Option<ClipPlacement> {
        self.track(track_id)?
            .clips
            .iter()
            .find(|clip| clip.clip_id == clip_id)
            .map(|clip| clip.placement)
    }

    /// Take ownership of a track, or hand it straight back when the id is
    /// taken or the graph is full — the caller retires what comes back rather
    /// than dropping it on the callback.
    pub(crate) fn add_track(&mut self, track: Box<TimelineTrack>) -> Option<Box<TimelineTrack>> {
        if self.tracks.iter().any(|existing| existing.id == track.id) {
            self.diagnostics.record_id_collision();
            return Some(track);
        }
        if self.tracks.len() == self.tracks.capacity() {
            self.diagnostics.record_capacity_refusal();
            return Some(track);
        }

        self.tracks.push(track);
        let _ = self.rebuild_mix_order();
        None
    }

    pub(crate) fn remove_track(&mut self, id: usize) -> Option<Box<TimelineTrack>> {
        let Some(index) = self.tracks.iter().position(|track| track.id == id) else {
            self.diagnostics.record_unknown_target();
            return None;
        };

        let track = self.tracks.remove(index);
        self.windowed_clips -= track
            .clips
            .iter()
            .filter(|clip| clip.has_windowed_source())
            .count();
        if self.detector_route.is_some_and(|route| {
            let strip = RouteTarget::Track(id);
            route.source == strip || route.target == strip
        }) {
            self.detector_route = None;
        }
        self.forget_clap_aux_returns(|route| route.source_track_id == id);
        let _ = self.rebuild_mix_order();
        Some(track)
    }

    pub(crate) fn add_bus(&mut self, bus: Box<TimelineBus>) -> Option<Box<TimelineBus>> {
        if self.buses.iter().any(|existing| existing.id == bus.id) {
            self.diagnostics.record_id_collision();
            return Some(bus);
        }
        if self.buses.len() == self.buses.capacity() {
            self.diagnostics.record_capacity_refusal();
            return Some(bus);
        }

        self.buses.push(bus);
        let _ = self.rebuild_mix_order();
        None
    }

    pub(crate) fn remove_bus(&mut self, id: usize) -> Option<Box<TimelineBus>> {
        let Some(index) = self.buses.iter().position(|bus| bus.id == id) else {
            self.diagnostics.record_unknown_target();
            return None;
        };

        let bus = self.buses.remove(index);
        if self.detector_route.is_some_and(|route| {
            let strip = RouteTarget::Bus(id);
            route.source == strip || route.target == strip
        }) {
            self.detector_route = None;
        }
        self.forget_clap_aux_returns(|route| route.bus_id == id);
        let _ = self.rebuild_mix_order();
        Some(bus)
    }

    fn forget_clap_aux_returns(
        &mut self,
        mut removed: impl FnMut(ClapAuxReturnRoute) -> bool,
    ) -> bool {
        let mut changed = false;
        for state in &mut self.clap_aux_returns {
            if state.is_some_and(|active| removed(active.route)) {
                *state = None;
                changed = true;
            }
        }
        if changed {
            self.reset_detached_clap_aux_compensation();
        }
        changed
    }

    fn reset_detached_clap_aux_compensation(&mut self) {
        let Some(compensation) = &mut self.clap_aux_compensation else {
            return;
        };
        if compensation.route.is_some_and(|route| {
            !self
                .clap_aux_returns
                .iter()
                .flatten()
                .any(|state| state.route == route)
        }) {
            compensation.reset();
        }
    }

    pub(crate) fn clear_clap_aux_return_for_effect(&mut self, effect_id: usize) {
        if self.forget_clap_aux_returns(|route| route.source_effect_id == effect_id) {
            let _ = self.rebuild_mix_order();
        }
    }

    pub(crate) fn set_clap_aux_returns(&mut self, routes: ClapAuxReturnRoutes) {
        if let [Some(first), Some(second)] = routes {
            if !first.shares_instrument_with(second)
                || !first.has_distinct_destination_and_port(second)
            {
                self.diagnostics.record_id_collision();
                return;
            }
        }
        for route in routes.into_iter().flatten() {
            let source = self.strip_chain(RouteTarget::Track(route.source_track_id));
            let bus = self.strip_chain(RouteTarget::Bus(route.bus_id));
            if bus.is_none()
                || !source.is_some_and(|chain| {
                    chain.iter().any(|entry| {
                        entry.effect_id == route.source_effect_id
                            && entry.kind == DeviceKind::Generator
                    })
                })
            {
                self.diagnostics.record_unknown_target();
                return;
            }
        }

        let previous = self.clap_aux_returns;
        self.clap_aux_returns = routes.map(|route| {
            route.map(|route| {
                previous
                    .into_iter()
                    .flatten()
                    .find(|active| active.route == route)
                    .unwrap_or(ActiveClapAuxReturn {
                        route,
                        latency_supported: false,
                        activation_invalidated: false,
                    })
            })
        });
        if !self.rebuild_mix_order() {
            self.clap_aux_returns = previous;
            self.diagnostics.record_routing_cycle_refused();
            let _ = self.rebuild_mix_order();
        }
        self.reset_detached_clap_aux_compensation();
    }

    pub(crate) fn clear_detector_for_effect(&mut self, effect_id: usize) {
        if self
            .detector_route
            .is_some_and(|route| route.effect_id == effect_id)
        {
            self.set_detector_route(None);
        }
    }

    pub(crate) fn set_detector_route(&mut self, route: Option<DetectorRoute>) {
        if let Some(route) = route {
            if self.detector_route.is_some() {
                self.diagnostics.record_id_collision();
                return;
            }
            let source = self.strip_chain(route.source);
            let target = self
                .strip_chain(route.target)
                .and_then(|chain| chain.first());
            if !source.is_some_and(<[_]>::is_empty)
                || !target.is_some_and(|entry| {
                    entry.effect_id == route.effect_id && entry.kind == DeviceKind::Effect
                })
            {
                self.diagnostics.record_unknown_target();
                return;
            }
        }
        let previous = std::mem::replace(&mut self.detector_route, route);
        if !self.rebuild_mix_order() {
            self.detector_route = previous;
            self.diagnostics.record_routing_cycle_refused();
            let _ = self.rebuild_mix_order();
        }
    }

    fn strip_chain(&self, target: RouteTarget) -> Option<&[ChainEntry]> {
        match target {
            RouteTarget::Master => None,
            RouteTarget::Track(id) => self
                .tracks
                .iter()
                .find(|track| track.id == id)
                .map(|track| track.chain.as_slice()),
            RouteTarget::Bus(id) => self
                .buses
                .iter()
                .find(|bus| bus.id == id)
                .map(|bus| bus.chain.as_slice()),
        }
    }

    pub(crate) fn set_track_output(&mut self, id: usize, target: RouteTarget) {
        let Some(index) = self.tracks.iter().position(|track| track.id == id) else {
            self.diagnostics.record_unknown_target();
            return;
        };

        let previous = self.tracks[index].output;
        self.tracks[index].output = target;
        if !self.rebuild_mix_order() {
            self.tracks[index].output = previous;
            self.diagnostics.record_routing_cycle_refused();
            let _ = self.rebuild_mix_order();
        }
    }

    pub(crate) fn set_bus_output(&mut self, id: usize, target: RouteTarget) {
        let Some(index) = self.buses.iter().position(|bus| bus.id == id) else {
            self.diagnostics.record_unknown_target();
            return;
        };

        let previous = self.buses[index].output;
        self.buses[index].output = target;
        if !self.rebuild_mix_order() {
            self.buses[index].output = previous;
            self.diagnostics.record_routing_cycle_refused();
            let _ = self.rebuild_mix_order();
        }
    }

    pub(crate) fn set_track_input_monitoring(&mut self, id: usize, enabled: bool) {
        let Some(track) = self.track_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        track.monitors_input = enabled;
    }

    pub(crate) fn release_track_input_carrier(&mut self, id: usize) {
        let Some(track) = self.track_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        track.monitors_input = false;
        track.owns_source = false;
    }

    pub(crate) fn set_track_mute(&mut self, id: usize, muted: bool) {
        let Some(track) = self.track_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        track.muted = muted;
    }

    /// Open or close a track's pre-fader solo gate. Independent of the mute for
    /// the reason given on [`TimelineTrack`].
    pub(crate) fn set_track_solo_gate(&mut self, id: usize, gated: bool) {
        let Some(track) = self.track_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        track.solo_gated = gated;
    }

    pub(crate) fn set_bus_mute(&mut self, id: usize, muted: bool) {
        let Some(bus) = self.bus_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        bus.muted = muted;
    }

    /// Open or close a bus's pre-fader solo gate, on the same contract as
    /// [`TimelineGraph::set_track_solo_gate`].
    pub(crate) fn set_bus_solo_gate(&mut self, id: usize, gated: bool) {
        let Some(bus) = self.bus_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        bus.solo_gated = gated;
    }

    /// Whether any chain in the graph — on a track or on a bus — already holds
    /// this effect.
    ///
    /// An effect belongs to exactly one chain. One instance spliced into two
    /// would run its state over two unrelated streams interleaved, and the
    /// effect's single-valued placement could only ever name one of the two
    /// claimants, so the second claim is refused wherever it comes from.
    fn effect_is_claimed(&self, effect_id: usize) -> bool {
        let claims = |chain: &[ChainEntry]| chain.iter().any(|entry| entry.effect_id == effect_id);
        self.tracks.iter().any(|track| claims(&track.chain))
            || self.buses.iter().any(|bus| claims(&bus.chain))
    }

    /// Returns whether the chain took the effect, so the caller only claims an
    /// effect the chain accepted.
    pub(crate) fn insert_track_device(
        &mut self,
        track_id: usize,
        entry: ChainEntry,
        index: usize,
    ) -> bool {
        let Some(target) = self.tracks.iter().position(|track| track.id == track_id) else {
            self.diagnostics.record_unknown_target();
            return false;
        };
        if self.effect_is_claimed(entry.effect_id) {
            self.diagnostics.record_id_collision();
            return false;
        }

        let track = &mut self.tracks[target];
        if track.chain.len() == track.chain.capacity() {
            self.diagnostics.record_capacity_refusal();
            return false;
        }

        track.chain.insert(index.min(track.chain.len()), entry);
        true
    }

    pub(crate) fn remove_track_device(&mut self, track_id: usize, effect_id: usize) -> bool {
        let Some(track) = self.tracks.iter_mut().find(|track| track.id == track_id) else {
            self.diagnostics.record_unknown_target();
            return false;
        };
        let Some(index) = track
            .chain
            .iter()
            .position(|entry| entry.effect_id == effect_id)
        else {
            self.diagnostics.record_unknown_target();
            return false;
        };

        track.chain.remove(index);
        self.clear_detector_for_effect(effect_id);
        true
    }

    /// Splice an effect into a bus's chain, on the same contract as
    /// [`TimelineGraph::insert_track_device`] — including the single-claim
    /// rule, which spans tracks and buses alike.
    pub(crate) fn insert_bus_device(
        &mut self,
        bus_id: usize,
        entry: ChainEntry,
        index: usize,
    ) -> bool {
        let Some(target) = self.buses.iter().position(|bus| bus.id == bus_id) else {
            self.diagnostics.record_unknown_target();
            return false;
        };
        if self.effect_is_claimed(entry.effect_id) {
            self.diagnostics.record_id_collision();
            return false;
        }

        let bus = &mut self.buses[target];
        if bus.chain.len() == bus.chain.capacity() {
            self.diagnostics.record_capacity_refusal();
            return false;
        }

        bus.chain.insert(index.min(bus.chain.len()), entry);
        true
    }

    pub(crate) fn remove_bus_device(&mut self, bus_id: usize, effect_id: usize) -> bool {
        let Some(bus) = self.buses.iter_mut().find(|bus| bus.id == bus_id) else {
            self.diagnostics.record_unknown_target();
            return false;
        };
        let Some(index) = bus
            .chain
            .iter()
            .position(|entry| entry.effect_id == effect_id)
        else {
            self.diagnostics.record_unknown_target();
            return false;
        };

        bus.chain.remove(index);
        self.clear_detector_for_effect(effect_id);
        true
    }

    /// Take ownership of a send's compensation delay, or hand it straight back
    /// when the send is refused — the caller retires what comes back rather
    /// than dropping it on the callback.
    pub(crate) fn add_send(
        &mut self,
        track_id: usize,
        bus_id: usize,
        tap: SendTap,
        level: f32,
        delay: Box<CompensationDelay>,
    ) -> Option<Box<CompensationDelay>> {
        self.add_strip_send(SendSource::Track(track_id), bus_id, tap, level, delay)
    }

    /// Add a send from one bus into another, on the contract
    /// [`TimelineGraph::add_send`] gives a track's — including the cycle
    /// refusal, which sees bus sends and track sends as the same kind of edge.
    pub(crate) fn add_bus_send(
        &mut self,
        source_bus_id: usize,
        bus_id: usize,
        tap: SendTap,
        level: f32,
        delay: Box<CompensationDelay>,
    ) -> Option<Box<CompensationDelay>> {
        self.add_strip_send(SendSource::Bus(source_bus_id), bus_id, tap, level, delay)
    }

    fn add_strip_send(
        &mut self,
        source: SendSource,
        bus_id: usize,
        tap: SendTap,
        level: f32,
        delay: Box<CompensationDelay>,
    ) -> Option<Box<CompensationDelay>> {
        let Some(sends) = self.sends_mut(source) else {
            self.diagnostics.record_unknown_target();
            return Some(delay);
        };
        if sends.iter().any(|send| send.bus_id == bus_id) {
            self.diagnostics.record_id_collision();
            return Some(delay);
        }
        if sends.len() == sends.capacity() {
            self.diagnostics.record_capacity_refusal();
            return Some(delay);
        }

        sends.push(StripSend {
            bus_id,
            tap,
            level: RampedParam::new(level),
            bus_missing: false,
            delay,
        });
        if self.rebuild_mix_order() {
            return None;
        }

        let refused = self
            .sends_mut(source)
            .and_then(Vec::pop)
            .map(|send| send.delay);
        self.diagnostics.record_routing_cycle_refused();
        let _ = self.rebuild_mix_order();
        refused
    }

    /// Take a send out of a track and hand its compensation delay back for
    /// retirement.
    pub(crate) fn remove_send(
        &mut self,
        track_id: usize,
        bus_id: usize,
    ) -> Option<Box<CompensationDelay>> {
        self.remove_strip_send(SendSource::Track(track_id), bus_id)
    }

    /// Take a send out of a bus, on the contract
    /// [`TimelineGraph::remove_send`] gives a track's.
    pub(crate) fn remove_bus_send(
        &mut self,
        source_bus_id: usize,
        bus_id: usize,
    ) -> Option<Box<CompensationDelay>> {
        self.remove_strip_send(SendSource::Bus(source_bus_id), bus_id)
    }

    fn remove_strip_send(
        &mut self,
        source: SendSource,
        bus_id: usize,
    ) -> Option<Box<CompensationDelay>> {
        let Some(sends) = self.sends_mut(source) else {
            self.diagnostics.record_unknown_target();
            return None;
        };
        let Some(index) = sends.iter().position(|send| send.bus_id == bus_id) else {
            self.diagnostics.record_unknown_target();
            return None;
        };

        let removed = sends.remove(index);
        let _ = self.rebuild_mix_order();
        Some(removed.delay)
    }

    fn sends_mut(&mut self, source: SendSource) -> Option<&mut Vec<StripSend>> {
        match source {
            SendSource::Track(id) => self.track_mut(id).map(|track| &mut track.sends),
            SendSource::Bus(id) => self.bus_mut(id).map(|bus| &mut bus.sends),
        }
    }

    /// The tap a send takes its signal from, for callers proving the strip
    /// order rather than inferring it from a mix.
    pub fn send_tap(&self, track_id: usize, bus_id: usize) -> Option<SendTap> {
        self.track(track_id)?
            .sends
            .iter()
            .find(|send| send.bus_id == bus_id)
            .map(|send| send.tap)
    }

    /// The tap a bus's send takes its signal from. See [`Self::send_tap`].
    pub fn bus_send_tap(&self, source_bus_id: usize, bus_id: usize) -> Option<SendTap> {
        self.bus(source_bus_id)?
            .sends
            .iter()
            .find(|send| send.bus_id == bus_id)
            .map(|send| send.tap)
    }

    pub(crate) fn add_clip(
        &mut self,
        track_id: usize,
        clip: Box<TimelineClip>,
    ) -> Option<Box<TimelineClip>> {
        if !clip.playback.is_renderable() {
            self.diagnostics.record_invalid_clip_playback();
            return Some(clip);
        }
        let Some(track) = self.tracks.iter_mut().find(|track| track.id == track_id) else {
            self.diagnostics.record_unknown_target();
            return Some(clip);
        };
        if track
            .max_seen_clip_id
            .is_some_and(|bound| clip.clip_id <= bound)
            && track
                .clips
                .iter()
                .any(|existing| existing.clip_id == clip.clip_id)
        {
            self.diagnostics.record_id_collision();
            return Some(clip);
        }
        if track.clips.len() == MAX_TRACK_CLIPS {
            self.diagnostics.record_capacity_refusal();
            return Some(clip);
        }

        self.windowed_clips += usize::from(clip.has_windowed_source());
        track.max_seen_clip_id = Some(
            track
                .max_seen_clip_id
                .map_or(clip.clip_id, |bound| bound.max(clip.clip_id)),
        );
        track.clips.push_back(clip);
        None
    }

    pub(crate) fn remove_clip(
        &mut self,
        track_id: usize,
        clip_id: usize,
    ) -> Option<Box<TimelineClip>> {
        let Some(track) = self.tracks.iter_mut().find(|track| track.id == track_id) else {
            self.diagnostics.record_unknown_target();
            return None;
        };
        let clip = if track
            .clips
            .front()
            .is_some_and(|clip| clip.clip_id == clip_id)
        {
            track.clips.pop_front()
        } else {
            let Some(index) = track.clips.iter().position(|clip| clip.clip_id == clip_id) else {
                self.diagnostics.record_unknown_target();
                return None;
            };
            track.clips.remove(index)
        }?;
        if track.clips.is_empty() {
            track.max_seen_clip_id = None;
        }
        self.windowed_clips -= usize::from(clip.has_windowed_source());
        Some(clip)
    }

    /// Move or trim a clip. The source material is untouched: only the window
    /// onto it changes, so the edit is undone by restoring the placement.
    pub(crate) fn set_clip_placement(
        &mut self,
        track_id: usize,
        clip_id: usize,
        placement: ClipPlacement,
    ) {
        let Some(track) = self.tracks.iter_mut().find(|track| track.id == track_id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        let Some(clip) = track.clips.iter_mut().find(|clip| clip.clip_id == clip_id) else {
            self.diagnostics.record_unknown_target();
            return;
        };

        clip.placement = placement;
        // A placed clip is whole again: a window onto a parent of another
        // length would resolve its fades against the wrong span.
        clip.window = ClipWindow {
            parent_offset: 0,
            parent_length: placement.length_frames,
        };
    }

    /// Re-state a clip's level, its fades and its rate. Non-destructive in the
    /// same way a trim is: the source material is untouched, so restoring the
    /// playback restores the edit.
    pub(crate) fn set_clip_playback(
        &mut self,
        track_id: usize,
        clip_id: usize,
        playback: ClipPlayback,
    ) {
        if !playback.is_renderable() {
            self.diagnostics.record_invalid_clip_playback();
            return;
        }
        let Some(track) = self.tracks.iter_mut().find(|track| track.id == track_id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        let Some(clip) = track.clips.iter_mut().find(|clip| clip.clip_id == clip_id) else {
            self.diagnostics.record_unknown_target();
            return;
        };

        if clip.has_windowed_source() && playback.playback_rate != 1.0 {
            self.diagnostics.record_invalid_clip_playback();
            return;
        }
        clip.playback = playback;
    }

    /// The playback a clip currently holds, for callers proving an edit
    /// re-stated the envelope rather than the material.
    pub fn clip_playback(&self, track_id: usize, clip_id: usize) -> Option<ClipPlayback> {
        self.track(track_id)?
            .clips
            .iter()
            .find(|clip| clip.clip_id == clip_id)
            .map(|clip| clip.playback)
    }

    pub(crate) fn automate(&mut self, target: AutomationTarget, write: AutomationWrite) {
        let param = match target {
            AutomationTarget::MasterGain => Some(&mut self.master_gain),
            AutomationTarget::TrackGain(id) => self.track_mut(id).map(|track| &mut track.gain),
            AutomationTarget::TrackPan(id) => self.track_mut(id).map(|track| &mut track.pan),
            AutomationTarget::BusGain(id) => self.bus_mut(id).map(|bus| &mut bus.gain),
            AutomationTarget::BusPan(id) => self.bus_mut(id).map(|bus| &mut bus.pan),
            AutomationTarget::TrackSendLevel { track_id, bus_id } => self
                .sends_mut(SendSource::Track(track_id))
                .and_then(|sends| sends.iter_mut().find(|send| send.bus_id == bus_id))
                .map(|send| &mut send.level),
            AutomationTarget::BusSendLevel {
                source_bus_id,
                bus_id,
            } => self
                .sends_mut(SendSource::Bus(source_bus_id))
                .and_then(|sends| sends.iter_mut().find(|send| send.bus_id == bus_id))
                .map(|send| &mut send.level),
        };

        let Some(param) = param else {
            self.diagnostics.record_unknown_target();
            return;
        };

        if !param.write(write) {
            self.diagnostics.record_automation_queue_overflow();
        }
    }

    /// Hold every mixer parameter wherever it is and drop what each of them has
    /// queued — the transport-stop law.
    ///
    /// A ramp aimed at a frame the playhead is about to stop short of would
    /// otherwise keep gliding after playback ended, because the stamp on it is
    /// a timeline frame and the timeline no longer advances. Holding is the
    /// only answer that does not jump: the parameters keep the values the last
    /// rendered frame left them on.
    pub(crate) fn hold_automation(&mut self, at_frame: u64) {
        self.for_each_param(|param| param.cancel_from(at_frame));
    }

    /// Drop what a locate made stale on every mixer parameter. See
    /// [`RampedParam::cancel_from`] for the seek-and-replay law this half
    /// implements and for what the control thread owns.
    pub(crate) fn seek(&mut self, frame: u64) {
        self.for_each_param(|param| param.cancel_from(frame));
    }

    /// Visit every parameter the graph itself owns, in a fixed order, without
    /// allocating: the two graph-wide automation laws apply to all of them and
    /// neither may miss one.
    fn for_each_param(&mut self, mut visit: impl FnMut(&mut RampedParam)) {
        visit(&mut self.master_gain);
        for track in self.tracks.iter_mut() {
            visit(&mut track.gain);
            visit(&mut track.pan);
            for send in track.sends.iter_mut() {
                visit(&mut send.level);
            }
        }
        for bus in self.buses.iter_mut() {
            visit(&mut bus.gain);
            visit(&mut bus.pan);
            for send in bus.sends.iter_mut() {
                visit(&mut send.level);
            }
        }
    }

    pub(super) fn track_mut(&mut self, id: usize) -> Option<&mut TimelineTrack> {
        self.tracks
            .iter_mut()
            .find(|track| track.id == id)
            .map(|track| &mut **track)
    }

    pub(super) fn bus_mut(&mut self, id: usize) -> Option<&mut TimelineBus> {
        self.buses
            .iter_mut()
            .find(|bus| bus.id == id)
            .map(|bus| &mut **bus)
    }

    /// Rebuild the shared render order. Returns `false` when the routing graph
    /// contains a cycle — output edges and send edges both count, because a
    /// send into a bus that feeds this track is the same loop as routing the
    /// output there. The ready queue is FIFO and sources are enqueued in
    /// insertion order (tracks, then buses), so an acyclic graph without a
    /// bus → track edge keeps the previous two-phase sequence. A bus → track
    /// edge breaks that guarantee: the destination strip must still accept
    /// input when the bus renders, which an insertion-ordered tracks-then-buses
    /// walk cannot provide because every track has already run its chain.
    fn rebuild_mix_order(&mut self) -> bool {
        let mut order = std::mem::take(&mut self.mix_order);
        let mut in_degree = std::mem::take(&mut self.mix_in_degree);
        let mut ready = std::mem::take(&mut self.mix_ready);
        order.clear();
        in_degree.clear();
        ready.clear();

        let track_count = self.tracks.len();
        let count = track_count + self.buses.len();
        in_degree.resize(count, 0);

        for node in 0..count {
            self.for_each_successor(node, track_count, |dest| {
                in_degree[dest] += 1;
            });
        }
        for (node, &degree) in in_degree.iter().enumerate().take(count) {
            if degree == 0 {
                ready.push(node);
            }
        }

        let mut head = 0usize;
        while head < ready.len() {
            let node = ready[head];
            head += 1;
            order.push(if node < track_count {
                MixNode::Track(node)
            } else {
                MixNode::Bus(node - track_count)
            });
            self.for_each_successor(node, track_count, |dest| {
                in_degree[dest] -= 1;
                if in_degree[dest] == 0 {
                    ready.push(dest);
                }
            });
        }

        let acyclic = order.len() == count;
        self.mix_order = order;
        self.mix_in_degree = in_degree;
        self.mix_ready = ready;
        acyclic
    }

    /// Every strip `node` feeds: its output, each bus one of its sends lands on,
    /// and the strip receiving its detector signal. A bus's sends are edges
    /// exactly as a track's are, so a send
    /// from a bus into a bus that already feeds it is refused as a cycle by the
    /// same walk, and the bus it lands on is ordered after it.
    fn for_each_successor(&self, node: usize, track_count: usize, mut visit: impl FnMut(usize)) {
        let (strip, output, sends) = if node < track_count {
            let track = &self.tracks[node];
            (RouteTarget::Track(track.id), track.output, &track.sends)
        } else {
            let bus = &self.buses[node - track_count];
            (RouteTarget::Bus(bus.id), bus.output, &bus.sends)
        };
        if let Some(route) = self.detector_route.filter(|route| strip == route.source) {
            visit_route_target(
                route.target,
                &self.tracks,
                &self.buses,
                track_count,
                &mut visit,
            );
        }
        for route in self
            .clap_aux_returns
            .iter()
            .flatten()
            .map(|state| state.route)
            .filter(|route| strip == RouteTarget::Track(route.source_track_id))
        {
            visit_route_target(
                RouteTarget::Bus(route.bus_id),
                &self.tracks,
                &self.buses,
                track_count,
                &mut visit,
            );
        }
        visit_route_target(output, &self.tracks, &self.buses, track_count, &mut visit);
        for send in sends {
            visit_route_target(
                RouteTarget::Bus(send.bus_id),
                &self.tracks,
                &self.buses,
                track_count,
                &mut visit,
            );
        }
    }
}

impl Default for TimelineGraph {
    fn default() -> Self {
        Self::new()
    }
}

#[inline]
fn visit_route_target(
    target: RouteTarget,
    tracks: &[Box<TimelineTrack>],
    buses: &[Box<TimelineBus>],
    track_count: usize,
    visit: &mut impl FnMut(usize),
) {
    match target {
        RouteTarget::Master => {}
        RouteTarget::Track(id) => {
            if let Some(index) = tracks.iter().position(|track| track.id == id) {
                visit(index);
            }
        }
        RouteTarget::Bus(id) => {
            if let Some(index) = buses.iter().position(|bus| bus.id == id) {
                visit(track_count + index);
            }
        }
    }
}
