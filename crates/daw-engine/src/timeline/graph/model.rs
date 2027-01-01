use super::super::automation::RampedParam;
use super::super::clips::TimelineClip;
use super::super::compensation::{ActiveClapAuxReturn, ClapAuxCompensation};
use super::super::diagnostics::{TimelineRtDiagnostics, TimelineRtDiagnosticsSnapshot};
use super::super::pan_law::{PanLaw, PanLawSmoother};
use super::super::strips::{MasterFader, TimelineBus, TimelineTrack, TimelineVca};
use crate::audio_thread::MAX_CALLBACK_FRAMES;
use crate::pdc::{CompensationDelay, MAX_COMPENSATION_FRAMES};
use crate::plugin_slot::DetectorBinding;

/// Tracks the graph holds. A command naming a further track is refused and
/// counted, because growing the vector would allocate on the callback.
pub const MAX_TIMELINE_TRACKS: usize = 128;
/// Buses the graph holds, on the same fixed-capacity contract as tracks.
pub const MAX_TIMELINE_BUSES: usize = 64;
/// VCA control tracks the graph holds, on the same fixed-capacity contract.
pub const MAX_TIMELINE_VCAS: usize = 64;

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
    pub(in crate::timeline) fn binding(self) -> DetectorBinding {
        match self {
            Self::Clap {
                layout, channel, ..
            } => DetectorBinding::Clap { layout, channel },
            Self::Vst3 { token } => DetectorBinding::Vst3 { token },
        }
    }
}

impl DetectorRoute {
    pub(in crate::timeline) fn tap(self, left: &[f32], right: &[f32], scratch: &mut [f32]) {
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
pub(in crate::timeline) enum MixNode {
    Track(usize),
    Bus(usize),
}

/// The strip a send leaves from, by id. Track ids and bus ids are separate
/// namespaces in the graph, so the kind travels with the id.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(in crate::timeline) enum SendSource {
    Track(usize),
    Bus(usize),
}

/// The routed graph.
pub struct TimelineGraph {
    pub(in crate::timeline) tracks: Vec<Box<TimelineTrack>>,
    pub(in crate::timeline) buses: Vec<Box<TimelineBus>>,
    pub(in crate::timeline) vcas: Vec<TimelineVca>,
    /// Strip indices in render order, sources before destinations. Rebuilt on
    /// the slow path (add/remove/rewire) into a buffer sized on the control
    /// thread, so the callback never allocates to walk the graph.
    pub(in crate::timeline) mix_order: Vec<MixNode>,
    /// Kahn in-degree scratch for a mix-order rebuild. Same capacity contract
    /// as [`Self::mix_order`].
    pub(in crate::timeline) mix_in_degree: Vec<usize>,
    /// Kahn ready-queue scratch for a mix-order rebuild.
    pub(in crate::timeline) mix_ready: Vec<usize>,
    pub(in crate::timeline) detector_route: Option<DetectorRoute>,
    pub(in crate::timeline) clap_aux_returns: [Option<ActiveClapAuxReturn>; 2],
    pub(in crate::timeline) clap_aux_compensation: Option<ClapAuxCompensation>,
    pub(in crate::timeline) detector_scratch: Vec<f32>,
    pub(in crate::timeline) master_gain: RampedParam,
    pub(in crate::timeline) master_fader: MasterFader,
    pub(in crate::timeline) pan_law: PanLawSmoother,
    pub(in crate::timeline) pan_law_delta_scratch: Vec<f32>,
    pub(in crate::timeline) scratch_left: Vec<f32>,
    pub(in crate::timeline) scratch_right: Vec<f32>,
    /// Where a generator writes before it is summed into the chain it sits on.
    /// A generator produces rather than transforms, so it cannot be run in
    /// place over the running signal without discarding it.
    pub(in crate::timeline) generator_left: Vec<f32>,
    pub(in crate::timeline) generator_right: Vec<f32>,
    /// Where a send's tapped copy is delayed before it sums into its bus. A
    /// send taps the strip's running signal, which the strip still needs, so
    /// the compensation cannot run in place over it.
    pub(in crate::timeline) send_left: Vec<f32>,
    pub(in crate::timeline) send_right: Vec<f32>,
    /// Where a track's own clips are rendered before they are held back to
    /// meet the routes summing into that track's input. What those routes
    /// delivered is already in the input and must not be delayed a second
    /// time, so the clips cannot be laid straight over it.
    pub(in crate::timeline) source_left: Vec<f32>,
    pub(in crate::timeline) source_right: Vec<f32>,
    /// The latency each contributor arrives at its summing point with, indexed
    /// as [`Self::mix_order`] indexes strips. Scratch for
    /// [`Self::compensate`], sized on the control thread for the same reason
    /// the mix-order buffers are.
    pub(in crate::timeline) track_arrival: Vec<usize>,
    pub(in crate::timeline) bus_arrival: Vec<usize>,
    /// The deepest arrival each bus has to wait for.
    pub(in crate::timeline) bus_summing_depth: Vec<usize>,
    /// The deepest arrival each track's *input* has to wait for. A track input
    /// is a summing point exactly as a bus is: [`route_sum`] adds a
    /// contributor into it, and the track lays its own clips over that sum
    /// before its chain runs.
    pub(in crate::timeline) track_summing_depth: Vec<usize>,
    /// The latency every route into the master sum is held to, as the latest
    /// compensation pass aimed it: how many frames late the master prints
    /// timeline frame zero.
    pub(in crate::timeline) master_summing_depth: usize,
    pub(in crate::timeline) windowed_clips: usize,
    pub(in crate::timeline) window_playback_epoch: u64,
    pub(in crate::timeline) diagnostics: TimelineRtDiagnostics,
}

impl TimelineGraph {
    pub fn new() -> Self {
        Self {
            tracks: Vec::with_capacity(MAX_TIMELINE_TRACKS),
            buses: Vec::with_capacity(MAX_TIMELINE_BUSES),
            vcas: Vec::with_capacity(MAX_TIMELINE_VCAS),
            mix_order: Vec::with_capacity(MIX_NODE_CAPACITY),
            mix_in_degree: Vec::with_capacity(MIX_NODE_CAPACITY),
            mix_ready: Vec::with_capacity(MIX_NODE_CAPACITY),
            detector_route: None,
            clap_aux_returns: [None; 2],
            clap_aux_compensation: Some(ClapAuxCompensation::new()),
            detector_scratch: vec![0.0; MAX_CALLBACK_FRAMES],
            master_gain: RampedParam::new(1.0),
            master_fader: MasterFader::new(1.0),
            pan_law: PanLawSmoother::new(PanLaw::Minus3Db.center_delta_db()),
            pan_law_delta_scratch: vec![0.0; MAX_CALLBACK_FRAMES],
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
            vcas: Vec::new(),
            mix_order: Vec::new(),
            mix_in_degree: Vec::new(),
            mix_ready: Vec::new(),
            detector_route: None,
            clap_aux_returns: [None; 2],
            clap_aux_compensation: None,
            detector_scratch: Vec::new(),
            master_gain: RampedParam::new(1.0),
            master_fader: MasterFader::new(1.0),
            pan_law: PanLawSmoother::new(PanLaw::Minus3Db.center_delta_db()),
            pan_law_delta_scratch: Vec::new(),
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

    pub fn vca_count(&self) -> usize {
        self.vcas.len()
    }

    pub fn vca(&self, id: usize) -> Option<&TimelineVca> {
        self.vcas.iter().find(|vca| vca.id == id)
    }

    fn any_solo_active(&self) -> bool {
        any_solo_active(&self.tracks, &self.buses, &self.vcas)
    }

    pub fn track_effective_muted(&self, id: usize) -> Option<bool> {
        let track = self.track(id)?;
        Some(track.muted || vca_is_muted(track.vca_id, &self.vcas))
    }

    pub fn track_effective_soloed(&self, id: usize) -> Option<bool> {
        let track = self.track(id)?;
        Some(strip_is_effectively_soloed(
            track.soloed,
            track.vca_id,
            &self.vcas,
        ))
    }

    pub fn track_effective_solo_gated(&self, id: usize) -> Option<bool> {
        let track = self.track(id)?;
        Some(strip_is_solo_gated(
            track.solo_safe,
            track.solo_gated,
            track.solo_gate_authoritative,
            track.soloed,
            track.vca_id,
            track.output,
            self.any_solo_active(),
            &self.tracks,
            &self.buses,
            &self.vcas,
        ))
    }

    pub fn bus_effective_muted(&self, id: usize) -> Option<bool> {
        let bus = self.bus(id)?;
        Some(bus.muted || vca_is_muted(bus.vca_id, &self.vcas))
    }

    pub fn bus_effective_soloed(&self, id: usize) -> Option<bool> {
        let bus = self.bus(id)?;
        Some(strip_is_effectively_soloed(
            bus.soloed, bus.vca_id, &self.vcas,
        ))
    }

    pub fn bus_effective_solo_gated(&self, id: usize) -> Option<bool> {
        let bus = self.bus(id)?;
        Some(strip_is_solo_gated(
            bus.solo_safe,
            bus.solo_gated,
            bus.solo_gate_authoritative,
            bus.soloed,
            bus.vca_id,
            bus.output,
            self.any_solo_active(),
            &self.tracks,
            &self.buses,
            &self.vcas,
        ))
    }

    pub const fn master_gain(&self) -> &RampedParam {
        &self.master_gain
    }
}

impl Default for TimelineGraph {
    fn default() -> Self {
        Self::new()
    }
}

#[inline]
pub(super) fn visit_route_target(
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

pub(in crate::timeline) fn any_solo_active(
    tracks: &[Box<TimelineTrack>],
    buses: &[Box<TimelineBus>],
    vcas: &[TimelineVca],
) -> bool {
    vcas.iter().any(|vca| vca.soloed)
        || tracks.iter().any(|track| track.soloed)
        || buses.iter().any(|bus| bus.soloed)
}

fn vca_is_muted(vca_id: Option<usize>, vcas: &[TimelineVca]) -> bool {
    vca_id.is_some_and(|id| vcas.iter().any(|vca| vca.id == id && vca.muted))
}

fn strip_is_effectively_soloed(
    strip_soloed: bool,
    vca_id: Option<usize>,
    vcas: &[TimelineVca],
) -> bool {
    strip_soloed || vca_id.is_some_and(|id| vcas.iter().any(|vca| vca.id == id && vca.soloed))
}

fn routed_to_effectively_soloed(
    mut target: RouteTarget,
    tracks: &[Box<TimelineTrack>],
    buses: &[Box<TimelineBus>],
    vcas: &[TimelineVca],
) -> bool {
    for _ in 0..MIX_NODE_CAPACITY {
        match target {
            RouteTarget::Master => return false,
            RouteTarget::Track(id) => {
                let Some(track) = tracks.iter().find(|track| track.id == id) else {
                    return false;
                };
                if strip_is_effectively_soloed(track.soloed, track.vca_id, vcas) {
                    return true;
                }
                target = track.output;
            }
            RouteTarget::Bus(id) => {
                let Some(bus) = buses.iter().find(|bus| bus.id == id) else {
                    return false;
                };
                if strip_is_effectively_soloed(bus.soloed, bus.vca_id, vcas) {
                    return true;
                }
                target = bus.output;
            }
        }
    }
    false
}

/// Compute whether a strip's pre-fader solo gate should close.
///
/// `explicit_solo_gated` (`SetTrackSoloGate` / `SetBusSoloGate`) is the explicit
/// external gate override (used for disabled strips even when `solo_safe` is true,
/// per the shared solo planner's disabled-strip rule, and for legacy external SIP gating). When
/// `solo_gate_authoritative` is set, that override is the shared planner's
/// complete answer and is used as-is, including when it opens a strip under an
/// active solo. Otherwise `solo_safe` protects against native/VCA solo cascades.
#[allow(clippy::too_many_arguments)]
pub(in crate::timeline) fn strip_is_solo_gated(
    solo_safe: bool,
    explicit_solo_gated: bool,
    solo_gate_authoritative: bool,
    strip_soloed: bool,
    vca_id: Option<usize>,
    output: RouteTarget,
    any_solo: bool,
    tracks: &[Box<TimelineTrack>],
    buses: &[Box<TimelineBus>],
    vcas: &[TimelineVca],
) -> bool {
    if solo_gate_authoritative {
        return explicit_solo_gated;
    }
    if explicit_solo_gated {
        return true;
    }
    if solo_safe {
        return false;
    }
    if !any_solo {
        return false;
    }
    !strip_is_effectively_soloed(strip_soloed, vca_id, vcas)
        && !routed_to_effectively_soloed(output, tracks, buses, vcas)
}
