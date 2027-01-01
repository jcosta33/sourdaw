use super::automation::RampedParam;
use super::clips::TrackClips;
use super::graph::{ChainEntry, RouteTarget, SendTap};
use crate::audio_thread::MAX_CALLBACK_FRAMES;
use crate::meter::PeakHold;
use crate::pdc::{CompensationDelay, MAX_COMPENSATION_FRAMES};

/// Devices one track's chain holds.
pub const MAX_TRACK_DEVICES: usize = 32;
/// Devices one bus's chain holds. A bus is a strip like any other — a send bus
/// that cannot host a reverb defeats the purpose of a send bus — so its chain
/// is built to the same fixed-capacity contract as a track's.
pub const MAX_BUS_DEVICES: usize = 32;
/// Sends one strip holds, a track or a bus alike: a bus sends exactly as a
/// track does, so its send list is built to the same fixed capacity.
pub const MAX_TRACK_SENDS: usize = 16;

/// One send from a strip — a track or a bus — to a bus.
///
/// The bus id is accepted whether or not that bus is live yet, so the order of
/// `AddSend` and `AddBus` in a command batch cannot matter. Whether the send
/// actually found its bus is therefore a render-time fact, latched here so a
/// dead send is diagnosed once rather than once per callback.
#[derive(Debug)]
pub struct StripSend {
    pub(super) bus_id: usize,
    pub(super) tap: SendTap,
    pub(super) level: RampedParam,
    pub(super) solo_gated: bool,
    pub(super) solo_gate: super::GateRamp,
    pub(super) bus_missing: bool,
    /// This send's own plugin delay compensation: the bus it lands on is a
    /// summing point of its own, and a send taps a strip at a different depth
    /// than that strip's output does. Built on the control thread and carried
    /// in by [`crate::scheduler::GraphCommand::AddSend`], because the callback
    /// may neither allocate it nor free it.
    pub(super) delay: Box<CompensationDelay>,
}

impl StripSend {
    pub const fn is_solo_gated(&self) -> bool {
        self.solo_gated
    }
}

/// A stereo slice of the current device capture block.
pub(crate) struct MonitorInput<'a> {
    pub(crate) left: &'a [f32],
    pub(crate) right: &'a [f32],
}

/// Control-only VCA track: carries a post-fader gain multiplier and mute/solo
/// cascade flags for assigned member strips, with no audio buffers, clips,
/// device chain, sends, output routing, PDC delay lines, or meter feed.
#[derive(Clone, Copy, Debug)]
pub struct TimelineVca {
    pub(super) id: usize,
    pub(super) gain: RampedParam,
    pub(super) muted: bool,
    pub(super) soloed: bool,
}

impl TimelineVca {
    pub const fn new(id: usize) -> Self {
        Self::with_state(id, 1.0, false, false)
    }

    pub const fn with_state(id: usize, gain: f32, muted: bool, soloed: bool) -> Self {
        Self {
            id,
            gain: RampedParam::new(gain),
            muted,
            soloed,
        }
    }

    pub const fn id(&self) -> usize {
        self.id
    }

    pub const fn gain(&self) -> &RampedParam {
        &self.gain
    }

    pub const fn is_muted(&self) -> bool {
        self.muted
    }

    pub const fn is_soloed(&self) -> bool {
        self.soloed
    }
}

/// Independent gate states of a newly constructed timeline strip.
#[derive(Default)]
pub struct InitialStripGates {
    pub muted: bool,
    pub solo_gated: bool,
    /// Whether `solo_gated` is the shared planner's resolved gate and must not
    /// be re-derived from the strip's solo, solo-safe or VCA state.
    pub solo_gate_authoritative: bool,
    pub direct_output_muted: bool,
}

/// One track: an input sum, clips, a device chain, a solo gate, sends, a fader,
/// a mute, a panner, and an output.
///
/// The order of the strip is the professional one and the one the app's graph
/// already builds: input and clips, then the device chain, then the solo gate,
/// then the pre-fader send tap, then the fader, then the mute, then the panner,
/// then the post-fader send tap and the output.
///
/// The two silencing gates sit at different points on purpose, and folding them
/// into one flag is the defect this separation exists to prevent. `muted` is
/// post-fader, downstream of the pre-fader send tap, because a pre-fader send
/// is *defined* by tapping ahead of the fader: keeping it alive under mute is
/// exactly what makes a cue or monitor mix usable while the engineer pulls a
/// fader down. Solo-in-place silences every track the engineer is not listening
/// to, and a gate placed where mute sits would leave all of them feeding their
/// pre-fader sends into the return buses — soloing a vocal would still play
/// every other track's reverb tail. So the solo gate closes ahead of both send
/// taps. Held separately from `muted` so the two reasons never overwrite each
/// other: releasing solo restores the tap without clearing a mute the user
/// actually pressed.
///
/// Neither gate steps. Both drive a `GateRamp` — the same ~5 ms one-pole the
/// web engine's `setTargetAtTime(…, 0.005)` gates ride — so toggling either
/// control mid-playback glides to silence or back without a click, on native
/// exactly as on web.
pub struct TimelineTrack {
    pub(super) id: usize,
    pub(super) monitors_input: bool,
    pub(super) owns_source: bool,
    pub(super) input_left: Vec<f32>,
    pub(super) input_right: Vec<f32>,
    pub(super) clips: TrackClips,
    /// The effects that make up this track's device chain, in order.
    pub(super) chain: Vec<ChainEntry>,
    pub(super) sends: Vec<StripSend>,
    pub(super) gain: RampedParam,
    pub(super) pan: RampedParam,
    /// Bypasses the project-wide pan law (stays at the -3 dB baseline), used
    /// by freeze `keepLive` so frozen stems do not bake the target track's pan law.
    pub pan_law_bypassed: bool,
    pub(super) muted: bool,
    pub(super) solo_gated: bool,
    pub(super) soloed: bool,
    pub(super) solo_safe: bool,
    pub(super) solo_gate_authoritative: bool,
    pub(super) direct_output_muted: bool,
    pub(super) vca_id: Option<usize>,
    /// The declicking glides the flags drive, one level each so a mute, a
    /// solo, and a direct-output mute closing together ramp at their own
    /// strip points independently. See [`GateRamp`].
    pub(super) mute_gate: super::GateRamp,
    pub(super) solo_gate: super::GateRamp,
    pub(super) direct_output_gate: super::GateRamp,
    pub(super) output: RouteTarget,
    /// Plugin delay compensation for this track's own clips. Whatever is
    /// routed into this track's input arrives at that input's compensated
    /// depth, while a clip on this track starts at zero, so the clips are the
    /// side that waits.
    ///
    /// Live input already summed into `input_left` is deliberately not held
    /// here. That is the monitoring path, and delaying what a player hears
    /// themselves through is the one alignment a DAW must not make.
    pub(super) source_delay: CompensationDelay,
    /// Plugin delay compensation for this track's own output, applied where
    /// the strip ends and the summing point begins. See
    /// [`TimelineGraph::compensate`].
    pub(super) output_delay: CompensationDelay,
    /// This strip's own peak hold, for [`TimelineGraph::publish_strip_peaks`].
    pub(super) meter: PeakHold,
    /// The loudest sample this strip has metered after fader, mute, pan and
    /// sends and before `output_delay` so far this callback, across every chunk
    /// [`TimelineGraph::render`] has rendered. Reset to zero once
    /// [`TimelineGraph::publish_strip_peaks`] has read it, exactly as the
    /// master's own callback peak spans chunks in `audio_thread.rs`.
    pub(super) callback_peak: f32,
}

impl TimelineTrack {
    /// Build a track on the control thread with every buffer and every
    /// collection already sized, so no command that touches it can allocate on
    /// the audio callback.
    pub fn new(id: usize) -> Box<Self> {
        Self::new_with_initial_gates(id, InitialStripGates::default())
    }

    /// Build a fresh track with its mute and solo gates at their requested levels.
    pub fn new_with_initial_gates(id: usize, gates: InitialStripGates) -> Box<Self> {
        let InitialStripGates {
            muted,
            solo_gated,
            solo_gate_authoritative,
            direct_output_muted,
        } = gates;
        Box::new(Self {
            id,
            monitors_input: false,
            owns_source: true,
            input_left: vec![0.0; MAX_CALLBACK_FRAMES],
            input_right: vec![0.0; MAX_CALLBACK_FRAMES],
            clips: TrackClips::new(),
            chain: Vec::with_capacity(MAX_TRACK_DEVICES),
            sends: Vec::with_capacity(MAX_TRACK_SENDS),
            gain: RampedParam::new(1.0),
            pan: RampedParam::new(0.0),
            pan_law_bypassed: false,
            muted,
            solo_gated,
            soloed: false,
            solo_safe: false,
            solo_gate_authoritative,
            direct_output_muted,
            vca_id: None,
            mute_gate: GateRamp::settled(muted),
            solo_gate: GateRamp::settled(solo_gated),
            direct_output_gate: GateRamp::settled(direct_output_muted),
            output: RouteTarget::Master,
            source_delay: CompensationDelay::new(MAX_COMPENSATION_FRAMES),
            output_delay: CompensationDelay::new(MAX_COMPENSATION_FRAMES),
            meter: PeakHold::default(),
            callback_peak: 0.0,
        })
    }

    /// Set the settled levels of the declicking mute and solo gates without
    /// mutating the strip's own `muted` or `solo_gated` flags.
    pub fn with_settled_gates(
        mut self: Box<Self>,
        mute_closed: bool,
        solo_closed: bool,
    ) -> Box<Self> {
        self.mute_gate = GateRamp::settled(mute_closed);
        self.solo_gate = GateRamp::settled(solo_closed);
        self
    }

    /// Set the settled levels of the declicking mute and solo gates without
    /// mutating the strip's own `muted`, `solo_gated`, or `soloed` flags.
    pub fn set_settled_gates(&mut self, mute_closed: bool, solo_closed: bool) {
        self.mute_gate = GateRamp::settled(mute_closed);
        self.solo_gate = GateRamp::settled(solo_closed);
    }

    /// Frames this track's own clips are currently held back by, so that they
    /// meet what other strips route into this track's input.
    pub fn source_delay_frames(&self) -> usize {
        self.source_delay.delay()
    }

    /// Frames this track's output is currently held back by, for callers
    /// proving the alignment rather than inferring it from a mix.
    pub fn output_delay_frames(&self) -> usize {
        self.output_delay.delay()
    }

    /// Frames one of this track's sends is currently held back by, or `None`
    /// when no send lands on `bus_id`.
    pub fn send_delay_frames(&self, bus_id: usize) -> Option<usize> {
        self.sends
            .iter()
            .find(|send| send.bus_id == bus_id)
            .map(|send| send.delay.delay())
    }

    pub const fn id(&self) -> usize {
        self.id
    }

    pub const fn output(&self) -> RouteTarget {
        self.output
    }

    pub const fn is_muted(&self) -> bool {
        self.muted
    }

    /// Whether the pre-fader solo gate is closed — that is, whether this track
    /// is one of the tracks being silenced because another one is soloed.
    pub const fn is_solo_gated(&self) -> bool {
        self.solo_gated
    }

    pub const fn is_soloed(&self) -> bool {
        self.soloed
    }

    pub const fn is_solo_safe(&self) -> bool {
        self.solo_safe
    }

    pub const fn is_direct_output_muted(&self) -> bool {
        self.direct_output_muted
    }

    pub const fn vca_id(&self) -> Option<usize> {
        self.vca_id
    }

    pub fn device_chain(&self) -> &[ChainEntry] {
        &self.chain
    }

    pub fn clip_ids(&self) -> impl Iterator<Item = usize> + '_ {
        self.clips.iter().map(|clip| clip.clip_id)
    }

    pub const fn gain(&self) -> &RampedParam {
        &self.gain
    }

    pub const fn pan(&self) -> &RampedParam {
        &self.pan
    }

    pub(super) fn clear_input(&mut self, frames: usize) {
        self.input_left[..frames].fill(0.0);
        self.input_right[..frames].fill(0.0);
    }
}

/// One bus: an input sum, a device chain, a mute, a panner, a solo gate, a
/// gain, and an output. A bus may feed the master, another bus, or a track —
/// the last of those is how a return reaches the master strip's insert chain,
/// which is the professional convention (Pro Tools aux into the master,
/// Ableton return into Master, Logic aux into Stereo Out).
///
/// The chain is the point of a send bus. A bus without one is a gain and a
/// routing hop, which cannot host the reverb or the delay every send in a mix
/// is sent *to* — so the whole reason to route a send there disappears. It runs
/// on exactly the same splice contract as a track's chain, ahead of the bus
/// fader, and an effect belongs to one chain in the graph whether that chain is
/// on a track or on a bus.
///
/// The strip order is a track's, clips aside: summed input, then the device
/// chain, then the solo gate, then the pre-fader send tap, then the fader,
/// then the mute, then the panner, then the post-fader send tap and the
/// output. A bus sends into another bus exactly as a track does — a reverb
/// return feeding a parallel compressor is ordinary practice — so its taps sit
/// where a track's sit, for the reasons given there. The two gates stay
/// separate for the reason given on [`TimelineTrack`]: they are different
/// reasons to silence, and folding them would make releasing solo clear a mute
/// the user pressed.
pub struct TimelineBus {
    pub(super) id: usize,
    pub(super) input_left: Vec<f32>,
    pub(super) input_right: Vec<f32>,
    pub(super) chain: Vec<ChainEntry>,
    pub(super) sends: Vec<StripSend>,
    pub(super) gain: RampedParam,
    pub(super) pan: RampedParam,
    pub(super) muted: bool,
    pub(super) solo_gated: bool,
    pub(super) soloed: bool,
    pub(super) solo_safe: bool,
    pub(super) solo_gate_authoritative: bool,
    pub(super) direct_output_muted: bool,
    pub(super) vca_id: Option<usize>,
    /// The declicking glides the flags drive, on the same law as a track's.
    /// See [`GateRamp`].
    pub(super) mute_gate: super::GateRamp,
    pub(super) solo_gate: super::GateRamp,
    pub(super) direct_output_gate: super::GateRamp,
    pub(super) output: RouteTarget,
    /// Plugin delay compensation for this bus's own output, on the same law as
    /// a track's: a bus is a contributor to whatever it feeds.
    pub(super) output_delay: CompensationDelay,
}

impl TimelineBus {
    #[cfg(feature = "command-capture-fixture")]
    pub(crate) fn fixture_input(&self, frames: usize) -> (&[f32], &[f32]) {
        (&self.input_left[..frames], &self.input_right[..frames])
    }

    /// Build a bus on the control thread, for the reason given on
    /// [`TimelineTrack::new`].
    pub fn new(id: usize) -> Box<Self> {
        Self::new_with_initial_gates(id, InitialStripGates::default())
    }

    /// Build a fresh bus with its mute and solo gates at their requested levels.
    pub fn new_with_initial_gates(id: usize, gates: InitialStripGates) -> Box<Self> {
        let InitialStripGates {
            muted,
            solo_gated,
            solo_gate_authoritative,
            direct_output_muted,
        } = gates;
        Box::new(Self {
            id,
            input_left: vec![0.0; MAX_CALLBACK_FRAMES],
            input_right: vec![0.0; MAX_CALLBACK_FRAMES],
            chain: Vec::with_capacity(MAX_BUS_DEVICES),
            sends: Vec::with_capacity(MAX_TRACK_SENDS),
            gain: RampedParam::new(1.0),
            pan: RampedParam::new(0.0),
            muted,
            solo_gated,
            soloed: false,
            solo_safe: false,
            solo_gate_authoritative,
            direct_output_muted,
            vca_id: None,
            mute_gate: GateRamp::settled(muted),
            solo_gate: GateRamp::settled(solo_gated),
            direct_output_gate: GateRamp::settled(direct_output_muted),
            output: RouteTarget::Master,
            output_delay: CompensationDelay::new(MAX_COMPENSATION_FRAMES),
        })
    }

    /// Set the settled levels of the declicking mute and solo gates without
    /// mutating the bus's own `muted` or `solo_gated` flags.
    pub fn with_settled_gates(
        mut self: Box<Self>,
        mute_closed: bool,
        solo_closed: bool,
    ) -> Box<Self> {
        self.mute_gate = GateRamp::settled(mute_closed);
        self.solo_gate = GateRamp::settled(solo_closed);
        self
    }

    /// Set the settled levels of the declicking mute and solo gates without
    /// mutating the bus's own `muted`, `solo_gated`, or `soloed` flags.
    pub fn set_settled_gates(&mut self, mute_closed: bool, solo_closed: bool) {
        self.mute_gate = GateRamp::settled(mute_closed);
        self.solo_gate = GateRamp::settled(solo_closed);
    }

    /// Frames this bus's output is currently held back by. See
    /// [`TimelineTrack::output_delay_frames`].
    pub fn output_delay_frames(&self) -> usize {
        self.output_delay.delay()
    }

    /// Frames one of this bus's sends is currently held back by, or `None`
    /// when no send lands on `bus_id`. See [`TimelineTrack::send_delay_frames`].
    pub fn send_delay_frames(&self, bus_id: usize) -> Option<usize> {
        self.sends
            .iter()
            .find(|send| send.bus_id == bus_id)
            .map(|send| send.delay.delay())
    }

    pub const fn id(&self) -> usize {
        self.id
    }

    pub const fn output(&self) -> RouteTarget {
        self.output
    }

    pub fn device_chain(&self) -> &[ChainEntry] {
        &self.chain
    }

    pub const fn gain(&self) -> &RampedParam {
        &self.gain
    }

    pub const fn pan(&self) -> &RampedParam {
        &self.pan
    }

    pub const fn is_muted(&self) -> bool {
        self.muted
    }

    pub const fn is_solo_gated(&self) -> bool {
        self.solo_gated
    }

    pub const fn is_soloed(&self) -> bool {
        self.soloed
    }

    pub const fn is_solo_safe(&self) -> bool {
        self.solo_safe
    }

    pub const fn is_direct_output_muted(&self) -> bool {
        self.direct_output_muted
    }

    pub const fn vca_id(&self) -> Option<usize> {
        self.vca_id
    }

    pub(super) fn clear_input(&mut self, frames: usize) {
        self.input_left[..frames].fill(0.0);
        self.input_right[..frames].fill(0.0);
    }
}

/// Where a pull to silence stops. A one-pole approach only ever covers a
/// fraction of what is left, so a fader pulled to silence would never reach it
/// and would keep multiplying the mix by numbers small enough to cost a
/// denormal on every frame of the rest of the session.
///
/// The epsilon ends approaches to targets near silence, below roughly -25 dB
/// at 48 kHz (the crossover moves with the coefficient): there an `f32` step
/// stays representable past this distance, so the descent runs out of
/// distance before it runs out of step. Everywhere louder the step underflows
/// first, and [`MasterFader::next`] ends the approach on that stall instead.
const MASTER_FADER_SETTLED_EPSILON: f32 = 1e-6;

/// The time constant a mute or a solo gate declicks on, in seconds.
///
/// The web engine's gates — `TrackNode::setMute` and `TrackNode::setSoloGate` —
/// ride `setTargetAtTime(target, now, 0.005)`, and the native gate has to glide
/// on the same curve: a hard step silences at a block boundary with a click
/// the web side does not have (issue #2126).
#[cfg(test)]
pub(super) const GATE_TIME_CONSTANT_SEC: f32 = 0.005;

/// The fraction of the remaining distance one frame covers:
/// `1 - exp(-1 / (GATE_TIME_CONSTANT_SEC * 48_000))`, the per-sample
/// coefficient the Web Audio `setTargetAtTime` recursion runs at the engine's
/// 48 kHz block rate. `f32::exp` is not a `const fn`, so the figure is spelled
/// out and pinned against that formula by a test.
pub(super) const GATE_SMOOTHING: f32 = 0.004_157_998;

/// How close a gliding gate must stand to its target before it snaps onto it.
/// A closed gate has to hold exact silence — the steady state the block fill
/// it replaced guaranteed — and an open one has to return to the untouched
/// path; the snap also keeps the descent out of the denormals.
const GATE_SETTLED_EPSILON: f32 = 1e-6;

/// One declicking gate — a mute or a solo — held as a single level in the
/// strip's own preallocated state, because the glide runs on the audio
/// callback and must not allocate, lock, or block.
///
/// The law is the one `MasterFader` runs and the one the web gate rides:
/// `setTargetAtTime` approaches its target as
/// `target + (start - target) * exp(-t / tau)`, which sampled per frame is
/// `level += (target - level) * GATE_SMOOTHING` — the same recursion at the
/// same time constant, so toggling mute or solo glides on native exactly as it
/// does on web. The frame the toggle lands on is multiplied by the level the
/// gate already held, so the edge carries no step at all, and a reversal
/// mid-glide re-anchors on the level actually reached, the way the web gate
/// re-reads `param.value` before re-arming.
#[derive(Clone, Copy, Debug)]
pub(crate) struct GateRamp {
    pub(super) level: f32,
}

impl GateRamp {
    pub(super) const fn settled(engaged: bool) -> Self {
        Self {
            level: if engaged { 0.0 } else { 1.0 },
        }
    }

    /// Carry one block across the gate. `engaged` is the strip's mute or solo
    /// flag, read beside the level so a toggle applied in the command drain
    /// begins its glide on this block's first frame without a step.
    pub(super) fn run(&mut self, engaged: bool, left: &mut [f32], right: &mut [f32]) {
        let target = if engaged { 0.0 } else { 1.0 };
        if self.level == target {
            if engaged {
                // Settled shut: the gate holds the block at the exact silence
                // the step it replaced guaranteed.
                left.fill(0.0);
                right.fill(0.0);
            }
            // Settled open: the untouched path, bit for bit.
            return;
        }

        for index in 0..left.len() {
            left[index] *= self.level;
            right[index] *= self.level;
            let advanced = self.level + (target - self.level) * GATE_SMOOTHING;
            self.level =
                if advanced == self.level || (target - advanced).abs() < GATE_SETTLED_EPSILON {
                    target
                } else {
                    advanced
                };
        }
    }
}

/// The master fader: a level the mix approaches sample by sample, holding no
/// timeline coordinate of its own.
///
/// A fader gesture names no frame. It says where the hand left the fader, not
/// what the arrangement does to the master at frame `F`, so it is not
/// automation and is not carried as a stamped ramp on
/// [`AutomationTarget::MasterGain`]: a stamped ramp answers to the seek, hold
/// and loop-wrap laws that govern the lane, and a wrap re-renders frames below
/// the ramp's start, where a ramp resolves to the value it started from. The
/// mix would step at the seam and play the whole next pass at the level the
/// gesture moved away from. An approach has no start frame to be below.
///
/// The law is the one `setTargetAtTime` applies on the Web Audio fader the same
/// gesture moves, so the two carriers of one mix arrive at one level together.
#[derive(Clone, Copy, Debug)]
pub(crate) struct MasterFader {
    pub(super) value: f32,
    pub(super) target: f32,
    /// The fraction of the distance left that one sample covers.
    pub(super) smoothing: f32,
}

impl MasterFader {
    pub(super) const fn new(value: f32) -> Self {
        Self {
            value,
            target: value,
            smoothing: 1.0,
        }
    }

    /// Aim at `target`, from wherever the fader currently stands.
    pub(super) fn set_target(&mut self, target: f32, smoothing: f32) {
        self.target = target;
        self.smoothing = smoothing;
    }

    /// Whether the fader holds one level for as long as nothing re-aims it.
    pub(super) const fn settled(&self) -> bool {
        self.value == self.target
    }

    /// The level for one sample, advancing the approach by that sample. A
    /// sample is multiplied by the level the fader stood at when it arrived, so
    /// the first sample after a gesture still carries the level the sample
    /// before it did and nothing steps.
    ///
    /// The approach ends for either of two reasons, and both are needed to
    /// reach [`Self::settled`] from anywhere in the audible range. Close to
    /// silence the distance left falls under
    /// [`MASTER_FADER_SETTLED_EPSILON`] first, which is what keeps a pull to
    /// silence out of the denormals. Everywhere else the increment underflows
    /// before that: one step covers a coefficient's worth of what is left, and
    /// that lands below half an ULP of `value` while roughly `1e-4` dB of
    /// distance remains — inaudible, but enough that a fader which never
    /// settled would leave the block-constant path in
    /// `apply_master_fader` unreachable for the rest of the session.
    /// A step that cannot move the value is that end, so it settles there.
    pub(super) fn next(&mut self) -> f32 {
        let level = self.value;
        let advanced = self.value + (self.target - self.value) * self.smoothing;
        let stalled = advanced == self.value;
        let within_epsilon = (self.target - advanced).abs() < MASTER_FADER_SETTLED_EPSILON;
        self.value = if stalled || within_epsilon {
            self.target
        } else {
            advanced
        };
        level
    }
}
