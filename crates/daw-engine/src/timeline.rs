//! Routed timeline graph for the native engine: tracks with device chains,
//! pre- and post-fader sends, buses, a master sum, sample-accurate clip
//! playback, and time-stamped parameter ramps.
//!
//! Everything here runs on the audio callback, so every structure that owns
//! heap memory is built on the control thread and moved in through a
//! [`crate::scheduler::GraphCommand`]. The graph itself never allocates: each
//! collection is created with a fixed capacity, and a command that would push
//! past that capacity is refused and counted rather than reallocating inside
//! the callback. Removal hands ownership back over the scheduler's retirement
//! channel (ADR 0020), so nothing is freed here either.

use std::ops::Range;
use std::sync::Arc;

use crate::audio_thread::MAX_CALLBACK_FRAMES;
use crate::meter::PeakHold;
use crate::pdc::{CompensationDelay, MAX_COMPENSATION_FRAMES};
use crate::playback_windows::{PlaybackWindowReader, PlaybackWindowSource};
use crate::plugin_slot::{ClapAuxOutput, ClapAuxOutputs, DetectorBinding, DetectorInput};
use crate::scheduler::StripPeak;
use triple_buffer::{Input, Output};

/// Tracks the graph holds. A command naming a further track is refused and
/// counted, because growing the vector would allocate on the callback.
pub const MAX_TIMELINE_TRACKS: usize = 128;
/// Buses the graph holds, on the same fixed-capacity contract as tracks.
pub const MAX_TIMELINE_BUSES: usize = 64;
/// VCA control tracks the graph holds, on the same fixed-capacity contract.
pub const MAX_TIMELINE_VCAS: usize = 64;
/// Devices one track's chain holds.
pub const MAX_TRACK_DEVICES: usize = 32;
/// Devices one bus's chain holds. A bus is a strip like any other — a send bus
/// that cannot host a reverb defeats the purpose of a send bus — so its chain
/// is built to the same fixed-capacity contract as a track's.
pub const MAX_BUS_DEVICES: usize = 32;
/// Sends one strip holds, a track or a bus alike: a bus sends exactly as a
/// track does, so its send list is built to the same fixed capacity.
pub const MAX_TRACK_SENDS: usize = 16;
/// Clips one track holds.
pub const MAX_TRACK_CLIPS: usize = 1024;
/// Time-stamped parameter events one parameter holds before its earliest
/// unlanded event is refused.
pub const AUTOMATION_QUEUE_CAPACITY: usize = 8;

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
    fn binding(self) -> DetectorBinding {
        match self {
            Self::Clap {
                layout, channel, ..
            } => DetectorBinding::Clap { layout, channel },
            Self::Vst3 { token } => DetectorBinding::Vst3 { token },
        }
    }
}

impl DetectorRoute {
    fn tap(self, left: &[f32], right: &[f32], scratch: &mut [f32]) {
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

/// How a time-stamped parameter change travels from its current value to its
/// target.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RampShape {
    /// Take the target at the stamped frame.
    Step,
    /// Move linearly across the ramp's span.
    Linear,
    /// Move at a constant ratio across the ramp's span — the shape a fader or
    /// a filter cutoff wants. Undefined through or across zero, so a ramp with
    /// a non-positive endpoint falls back to [`RampShape::Linear`], the same
    /// constraint Web Audio's `exponentialRampToValueAtTime` states.
    Exponential,
}

/// A parameter a time-stamped change can address.
///
/// Deliberately an enum of fixed-size addresses rather than a name: a command
/// carrying a `String` would have its allocation freed on the audio thread
/// when the command is consumed.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum AutomationTarget {
    TrackGain(usize),
    TrackPan(usize),
    TrackSendLevel {
        track_id: usize,
        bus_id: usize,
    },
    BusGain(usize),
    BusPan(usize),
    /// The level of a send from the bus `source_bus_id` into the bus `bus_id`.
    /// Its own variant rather than a reuse of `TrackSendLevel`, because track
    /// ids and bus ids are separate namespaces in the graph.
    BusSendLevel {
        source_bus_id: usize,
        bus_id: usize,
    },
    VcaGain(usize),
    MasterGain,
}

/// Bytes a [`BuiltinParamName`] holds. The longest name any built-in body
/// spells today is well inside it, and the buffer is sized for those
/// vocabularies to grow without the wire changing shape.
///
/// Levain's own vocabulary is the one that presses closest to it:
/// `LevainEngine::set_param` (`crates/daw-dsp/src/levain/engine.rs`) owns
/// `legato_portamento_velocity_threshold`, 36 bytes — four bytes of headroom
/// under this ceiling. Grinder's dynamic `neuralCustomConvWeight{layer}_{idx}`
/// family (`neural.rs`'s `parse_custom_conv_weight_param`, fed by
/// `grinderProcessor.ts`'s `MAX_NEURAL_CONV_LAYERS` of 10 layers and a 3-wide
/// weight index) tops out at `neuralCustomConvWeight9_2`, 25 bytes, well under
/// both.
pub const BUILTIN_PARAM_NAME_CAPACITY: usize = 40;

/// One built-in body's own parameter name, carried inline.
///
/// Named rather than numbered because a modelled instrument's patch is a flat
/// record of the instrument's own names, spelled as its `set_param` takes
/// them, and its discrete selectors — the engine, the waveform, the modes,
/// layer management, the temperament — are not in the automation table an
/// ordinal addresses at all. Fixed-size and inline for the reason given on
/// [`AutomationTarget`]: a command carrying a `String` would have its
/// allocation freed on the audio thread. Matching a name on that thread is
/// comparisons alone, so the write itself is real-time safe.
///
/// The type is body-neutral by construction and not by coincidence: the shape
/// rule below is the only thing the engine knows about any of these names, so
/// one carrier serves every built-in that answers to its own vocabulary rather
/// than to the engine's. Most built-ins spell that vocabulary in snake_case;
/// Grinder spells its own in camelCase, and the shape admits both, because the
/// carrier does not know which vocabulary a given name belongs to and has no
/// business preferring one spelling over the other.
///
/// Shape is the only refusal available here. The instrument owns its
/// vocabulary and answers a name it does not know by doing nothing at all —
/// exactly as the web worklet does — and naming its parameters here would be a
/// second copy of a table `daw-dsp` is free to extend. So [`Self::parse`]
/// refuses what was never one of those names, and a well-shaped name the
/// instrument happens not to have is the instrument's own silent no-op, on
/// both runtimes alike.
///
/// The buffer is carried by value everywhere the address travels, and that is
/// what it costs: [`DeviceParam`] is 42 bytes rather than the 8 an ordinal
/// took, a [`DeviceParamEvent`] 64 rather than 24, and the
/// [`DeviceParamQueue`] each scheduler effect holds inline 4.0 KiB rather than
/// 1.5 KiB — roughly 15 MiB more preallocated across a scheduler's whole
/// effect table. That is a one-off cost at construction, paid for a wire that
/// never has to enumerate a vocabulary `daw-dsp` owns.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct BuiltinParamName {
    bytes: [u8; BUILTIN_PARAM_NAME_CAPACITY],
    len: u8,
}

impl BuiltinParamName {
    /// The name `name` spells, or `None` when it is not shaped like one of the
    /// instrument's names.
    ///
    /// `const` so a caller can pin a name at compile time; the loop is written
    /// out rather than iterated because a `const fn` has no iterators.
    pub const fn parse(name: &str) -> Option<Self> {
        let source = name.as_bytes();
        if source.is_empty() || source.len() > BUILTIN_PARAM_NAME_CAPACITY {
            return None;
        }
        let mut bytes = [0u8; BUILTIN_PARAM_NAME_CAPACITY];
        let mut index = 0;
        while index < source.len() {
            if !is_builtin_name_byte(source[index]) {
                return None;
            }
            bytes[index] = source[index];
            index += 1;
        }
        Some(Self {
            bytes,
            len: source.len() as u8,
        })
    }

    /// The name, spelled as the instrument's own `set_param` takes it, or
    /// `None` when the carrier does not hold a name.
    ///
    /// [`Self::parse`] admits ASCII bytes alone and so never builds a carrier
    /// that answers `None`; the view is fallible only because the type cannot
    /// carry that proof without `unsafe`. A caller refuses a `None` exactly as
    /// it refuses a name no body answers to.
    pub fn as_str(&self) -> Option<&str> {
        let bytes = self.bytes.get(..usize::from(self.len))?;
        std::str::from_utf8(bytes).ok()
    }
}

/// Whether `byte` belongs to the ASCII identifier vocabulary a built-in
/// spells its parameters in — snake_case for most, camelCase for Grinder —
/// the carrier does not know which.
const fn is_builtin_name_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// A parameter of a built-in device, addressed without an owned name for the
/// reason given on [`AutomationTarget`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DeviceParam {
    ShiftSemitones,
    RetuneSpeedMs,
    FormantPreserve,
    /// One of a built-in body's own parameters, under the name that body
    /// spells it with, for the reason on [`BuiltinParamName`].
    BuiltinNamed(BuiltinParamName),
}

impl DeviceParam {
    /// The `SetParam` name this parameter corresponds to, so the named and the
    /// addressed paths cannot drift into meaning different things.
    ///
    /// `None` for an address with no name of the engine's to drift from: a
    /// built-in body's parameter arrives in that body's own vocabulary, which
    /// the engine does not name, and [`Self::from_name`] is the inverse of the
    /// engine's own named vocabulary alone.
    pub const fn name(self) -> Option<&'static str> {
        match self {
            Self::ShiftSemitones => Some("shift_semitones"),
            Self::RetuneSpeedMs => Some("retune_speed_ms"),
            Self::FormantPreserve => Some("formant_preserve"),
            Self::BuiltinNamed(_) => None,
        }
    }

    /// Resolve a `SetParam` name onto its address — the inverse of
    /// [`Self::name`]. `None` refuses the name control-side: the scheduler's
    /// named command no longer exists, so a name with no address cannot cross
    /// the ring to be counted as unmapped after the fact.
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "shift_semitones" => Some(Self::ShiftSemitones),
            "retune_speed_ms" => Some(Self::RetuneSpeedMs),
            "formant_preserve" => Some(Self::FormantPreserve),
            _ => None,
        }
    }
}

/// The body a time-stamped device-parameter change is addressed at.
///
/// A built-in's parameters are a closed set the engine itself names, so they
/// travel as a [`DeviceParam`] address and the named and the addressed paths
/// cannot drift into meaning different things. A hosted plugin's parameters
/// are the plugin's own `u32` ids: opaque to the engine, resolved by the
/// plugin when it processes the block, and impossible to enumerate here. The
/// two are separate variants rather than one id space so a stamp aimed at the
/// wrong kind of body is a mismatch the audio thread counts rather than a
/// number it silently misreads.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum DeviceParamTarget {
    Builtin(DeviceParam),
    Hosted { id: u32 },
}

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

    fn record_capacity_refusal(&mut self) {
        self.snapshot.capacity_refusals = self.snapshot.capacity_refusals.saturating_add(1);
    }

    fn record_id_collision(&mut self) {
        self.snapshot.id_collisions = self.snapshot.id_collisions.saturating_add(1);
    }

    fn record_unknown_target(&mut self) {
        self.snapshot.unknown_targets = self.snapshot.unknown_targets.saturating_add(1);
    }

    fn record_automation_queue_overflow(&mut self) {
        self.snapshot.automation_queue_overflows =
            self.snapshot.automation_queue_overflows.saturating_add(1);
    }

    fn record_routing_cycle_refused(&mut self) {
        self.snapshot.routing_cycles_refused =
            self.snapshot.routing_cycles_refused.saturating_add(1);
    }

    fn record_exponential_ramp_fallback(&mut self) {
        self.snapshot.exponential_ramp_fallbacks =
            self.snapshot.exponential_ramp_fallbacks.saturating_add(1);
    }

    fn record_unresolved_send_bus(&mut self) {
        self.snapshot.unresolved_send_buses = self.snapshot.unresolved_send_buses.saturating_add(1);
    }

    fn record_invalid_clip_playback(&mut self) {
        self.snapshot.invalid_clip_playbacks =
            self.snapshot.invalid_clip_playbacks.saturating_add(1);
    }

    /// State the route lines and dry lines this pass found the ceiling had cut
    /// short. Stated rather than accumulated, so the figure falls again once
    /// the declaration that raised it is gone.
    fn state_pdc_clamped_routes(&mut self, lines: usize) {
        self.snapshot.pdc_clamped_routes = lines as u64;
    }

    fn state_pdc_max_arrival(&mut self, frames: usize) {
        self.snapshot.pdc_max_arrival_frames = frames as u64;
    }
}

/// One time-stamped parameter change, waiting for the playhead to reach it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AutomationEvent {
    /// Absolute timeline frame at which the change begins.
    pub at_frame: u64,
    /// Frames the ramp spans. Zero lands the target at `at_frame`.
    pub duration_frames: u32,
    pub value: f32,
    pub shape: RampShape,
}

/// How a change joins whatever the parameter already has scheduled.
///
/// The two halves of the app's write path need different laws, and a queue that
/// only appends can serve one of them. An automation lane replaying a recorded
/// curve pushes a window of stamped changes that must all be heard, in order.
/// An interactive move — a dragged fader, a lane being written — re-issues a
/// fresh ramp on every scheduler tick and means each one to *supersede* the
/// last: appended, those pile up until the fixed queue refuses, and the
/// parameter is then stranded on a target the user has long since dragged past.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum AutomationWrite {
    /// Land this change in timeline order alongside everything else queued.
    /// The form an automation lane replaying its curve uses.
    Append(AutomationEvent),
    /// Drop every queued change that is stale at this change's start, then
    /// land this change — the cancel-and-replace primitive, and the native
    /// form of the app's `cancelScheduledValues` + `setValueAtTime` +
    /// `linearRampToValueAtTime` tick.
    ///
    /// The cancel is `cancelScheduledValues(startTime)` by Web Audio's own
    /// stamp law — see `RampedParam::cancel_stale` — and deliberately not
    /// "drop everything". Live the two are the same set: every queued change
    /// sits ahead of the playhead a replacing tick writes at, so a replacing
    /// stream still always finds a free slot and an interactive drag can
    /// write on every tick forever without the audio thread growing anything.
    /// Offline they are not the same set: a whole batch queues before frame
    /// zero and a strip's creation state is itself a queued write, so a law
    /// that dropped the whole queue would erase the state a later ramp was
    /// supposed to glide *from*.
    ///
    /// The ramp re-anchors at the value the parameter holds at its own start
    /// frame, so each tick continues the trajectory instead of compounding onto
    /// the target the previous tick aimed at.
    Replace(AutomationEvent),
    /// Hold the parameter wherever it is at `at_frame` and drop what was
    /// queued to land at or after it, by the same stamp law as `Replace`.
    /// Carries no value by construction: a hold that named one would be
    /// a write, and would jump.
    ///
    /// This is the per-parameter form. The engine applies the same law to every
    /// mixer parameter at once when the transport stops — see
    /// [`TimelineGraph::hold_automation`] — so a ramp aimed at a frame the
    /// playhead will now never reach does not keep gliding.
    Hold { at_frame: u64 },
}

/// One entry of a parameter's pending queue.
///
/// A hold has no value, so it cannot be an [`AutomationEvent`]; keeping it in
/// the same stamp-ordered queue is what lets a hold be scheduled ahead of the
/// playhead and still land on the frame it names.
#[derive(Clone, Copy, Debug, PartialEq)]
struct PendingWrite {
    at_frame: u64,
    /// `None` is a hold.
    change: Option<AutomationEvent>,
}

impl PendingWrite {
    const IDLE: Self = Self {
        at_frame: 0,
        change: None,
    };
}

#[derive(Clone, Copy, Debug)]
struct ActiveRamp {
    start_frame: u64,
    end_frame: u64,
    from: f32,
    to: f32,
    shape: RampShape,
}

impl ActiveRamp {
    /// The value this ramp holds at `frame`, without consuming it. A frame
    /// outside the span resolves to the endpoint on that side, which is what
    /// Web Audio's ramp methods do with a time outside theirs.
    fn value_at(self, frame: u64) -> f32 {
        if frame >= self.end_frame {
            return self.to;
        }
        if frame <= self.start_frame {
            return self.from;
        }

        let span = (self.end_frame - self.start_frame) as f32;
        let progress = (frame - self.start_frame) as f32 / span;
        match self.shape {
            RampShape::Exponential => self.from * (self.to / self.from).powf(progress),
            RampShape::Linear | RampShape::Step => self.from + (self.to - self.from) * progress,
        }
    }
}

/// A parameter whose value is a function of the timeline frame.
///
/// The stamp on an event is authoritative, not the block it arrived in: a
/// change stamped at frame `F` takes effect at frame `F` whichever block
/// carries it, so the same command stream over the same transport renders the
/// same audio every time. A stamp the playhead has already passed resolves to
/// the ramp's end state, which is what Web Audio's ramp methods do with an end
/// time in the past.
#[derive(Clone, Copy, Debug)]
pub struct RampedParam {
    value: f32,
    active: Option<ActiveRamp>,
    pending: [PendingWrite; AUTOMATION_QUEUE_CAPACITY],
    pending_len: usize,
}

impl RampedParam {
    pub const fn new(value: f32) -> Self {
        Self {
            value,
            active: None,
            pending: [PendingWrite::IDLE; AUTOMATION_QUEUE_CAPACITY],
            pending_len: 0,
        }
    }

    /// The value the parameter currently holds, without advancing it.
    pub const fn value(&self) -> f32 {
        self.value
    }

    /// Apply one write. Returns `false` when the queue had no room for it; the
    /// caller counts the refusal.
    fn write(&mut self, write: AutomationWrite) -> bool {
        match write {
            AutomationWrite::Append(event) => self.schedule(event),
            AutomationWrite::Replace(event) => {
                self.cancel_stale(event.at_frame);
                self.schedule(event)
            }
            AutomationWrite::Hold { at_frame } => {
                self.cancel_stale(at_frame);
                self.enqueue(PendingWrite {
                    at_frame,
                    change: None,
                })
            }
        }
    }

    /// Queue a change, keeping the queue ordered by stamp so an event that
    /// arrives out of order still lands in timeline order. Returns `false`
    /// when the queue is full; the caller counts the refusal.
    fn schedule(&mut self, event: AutomationEvent) -> bool {
        self.enqueue(PendingWrite {
            at_frame: event.at_frame,
            change: Some(event),
        })
    }

    fn enqueue(&mut self, write: PendingWrite) -> bool {
        if self.pending_len == AUTOMATION_QUEUE_CAPACITY {
            return false;
        }

        let mut index = self.pending_len;
        while index > 0 && self.pending[index - 1].at_frame > write.at_frame {
            self.pending[index] = self.pending[index - 1];
            index -= 1;
        }
        self.pending[index] = write;
        self.pending_len += 1;
        true
    }

    /// Drop every queued change whose **event time** — the frame a ramp lands
    /// on, the frame a step or hold names — sits at or after `frame`. This is
    /// Web Audio's `cancelScheduledValues(t)` stamp law, the one the app's
    /// cancel-and-replace write is defined against: a ramp still gliding at
    /// `frame` is stale even though it started earlier, while a change that
    /// has fully landed by then is history and stays. Keeping the landed
    /// history is load-bearing when a whole window is queued at once — an
    /// offline render maps its entire batch before frame zero, and a strip's
    /// creation state is itself a queued write a replacing ramp must glide
    /// *from*, not erase.
    ///
    /// The active ramp is deliberately untouched: a replacing ramp anchors on
    /// it (`begin`) and a hold freezes through it, which is how both continue
    /// the trajectory instead of jumping.
    fn cancel_stale(&mut self, frame: u64) {
        let mut kept = 0;
        for index in 0..self.pending_len {
            let write = self.pending[index];
            let lands_at = match write.change {
                // A Step lands instantly at its stamp in `begin`, whatever
                // duration it carries, so it is stamped here the same way.
                Some(event) if event.shape == RampShape::Step => event.at_frame,
                Some(event) => event
                    .at_frame
                    .saturating_add(u64::from(event.duration_frames)),
                None => write.at_frame,
            };
            if lands_at < frame {
                self.pending[kept] = write;
                kept += 1;
            }
        }
        self.pending_len = kept;
    }

    /// Drop every queued change stamped at or after `frame` and stop a ramp
    /// that would still be moving there, keeping the value the parameter
    /// currently holds. Nothing jumps.
    ///
    /// This is the engine-driven half of the cancel story — transport stop and
    /// locate — and it is deliberately immediate rather than queued, because a
    /// stop must not depend on a free queue slot to take effect.
    ///
    /// Seek and replay. The graph holds no automation curve: it holds a window
    /// of stamped changes the control thread pushed ahead of the playhead, and
    /// the queue is consumed as the playhead passes each one. A locate
    /// invalidates that window in both directions — forward, because the window
    /// describes frames now behind; backward, because the frames ahead were
    /// already consumed and cannot be replayed from here. So the engine drops
    /// what the locate made stale and holds its level, and the control thread,
    /// which owns the curve, re-issues the window for the new position. A
    /// forward locate keeps the changes stamped *before* the target on purpose:
    /// they land on the next block and put the parameter on the curve where the
    /// playhead now stands, rather than leaving it where the user left it.
    fn cancel_from(&mut self, frame: u64) {
        while self.pending_len > 0 && self.pending[self.pending_len - 1].at_frame >= frame {
            self.pending_len -= 1;
        }
        if let Some(ramp) = self.active {
            if ramp.end_frame > frame {
                self.active = None;
            }
        }
    }

    /// The single value this parameter holds for a whole block, or `None` when
    /// the block has to be walked frame by frame. A settled parameter is the
    /// common case, and resolving it once keeps a static pan from running a
    /// sine and a cosine per sample.
    fn block_constant(&self, block_start: u64, frames: usize) -> Option<f32> {
        if self.active.is_some() {
            return None;
        }
        if self.pending_len > 0 && self.pending[0].at_frame < block_start + frames as u64 {
            return None;
        }
        Some(self.value)
    }

    /// Advance the parameter to `frame` and return its value there.
    fn value_at(&mut self, frame: u64, diagnostics: &mut TimelineRtDiagnostics) -> f32 {
        while self.pending_len > 0 && self.pending[0].at_frame <= frame {
            let write = self.pending[0];
            self.pending.copy_within(1..self.pending_len, 0);
            self.pending_len -= 1;
            match write.change {
                Some(event) => self.begin(event, diagnostics),
                None => {
                    // A hold freezes the trajectory at the frame it names, not
                    // at the frame the block happened to reach it on.
                    self.value = self.value_at_frame(write.at_frame);
                    self.active = None;
                }
            }
        }

        if let Some(ramp) = self.active {
            self.value = ramp.value_at(frame);
            if frame >= ramp.end_frame {
                self.active = None;
            }
        }

        self.value
    }

    /// The value the parameter holds at `frame` without consuming anything,
    /// for the two places that have to re-anchor on a trajectory rather than
    /// advance it.
    fn value_at_frame(&self, frame: u64) -> f32 {
        match self.active {
            Some(ramp) => ramp.value_at(frame),
            None => self.value,
        }
    }

    fn begin(&mut self, event: AutomationEvent, diagnostics: &mut TimelineRtDiagnostics) {
        if event.duration_frames == 0 || event.shape == RampShape::Step {
            self.value = event.value;
            self.active = None;
            return;
        }

        // Anchored at the value the parameter holds on the ramp's own start
        // frame, so a ramp that replaces one already in flight continues from
        // where the signal actually is instead of from the block boundary the
        // command happened to arrive on.
        let from = self.value_at_frame(event.at_frame);
        let mut shape = event.shape;
        if shape == RampShape::Exponential && (from <= 0.0 || event.value <= 0.0) {
            diagnostics.record_exponential_ramp_fallback();
            shape = RampShape::Linear;
        }

        self.active = Some(ActiveRamp {
            start_frame: event.at_frame,
            end_frame: event.at_frame + u64::from(event.duration_frames),
            from,
            to: event.value,
            shape,
        });
    }
}

/// Time-stamped device-parameter changes one effect holds before its earliest
/// unlanded change is refused.
///
/// The window is per *effect*, not per parameter, and a hosted plugin exposes
/// as many parameters as it likes — so one plugin with a batch writing several
/// automation lanes at once spends the window several times over, and the batch
/// refuses whole. It is sized at what one process call of a hosted body can
/// take: such a body accepts a bounded number of parameter writes per call, and
/// a window wider than that would only move the refusal off the batch — which
/// refuses whole and can be resent — onto the body, which drops the excess with
/// nothing left to retry.
pub const DEVICE_PARAM_QUEUE_CAPACITY: usize = 64;

/// One time-stamped change to a device parameter.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DeviceParamEvent {
    pub param: DeviceParamTarget,
    /// The value the parameter takes. `f64` because a hosted plugin parameter
    /// is `f64` on the CLAP and VST3 wire, so an `f32` round trip here would
    /// move the value the plugin displays. A built-in narrows it at apply.
    pub value: f64,
    /// Absolute timeline frame at which the change takes effect. It is taken
    /// by the first span that reaches the stamp. A hosted plugin is handed it
    /// at the sample inside that span that renders the frame — both formats
    /// carry a per-event offset for exactly this — so several stamps for one
    /// parameter inside one span reach the plugin as the points of one ramp,
    /// in stamp order. A built-in owns its own parameter smoothing and holds
    /// no per-sample event list, so it applies the change at the span's head.
    pub at_frame: u64,
}

impl DeviceParamEvent {
    const SETTLED: Self = Self {
        param: DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones),
        value: 0.0,
        at_frame: 0,
    };
}

/// A fixed-capacity, stamp-ordered queue of device-parameter changes, held
/// inline on the effect so queuing one allocates nothing.
#[derive(Clone, Copy, Debug)]
pub struct DeviceParamQueue {
    events: [DeviceParamEvent; DEVICE_PARAM_QUEUE_CAPACITY],
    len: usize,
}

impl Default for DeviceParamQueue {
    fn default() -> Self {
        Self::new()
    }
}

impl DeviceParamQueue {
    pub const fn new() -> Self {
        Self {
            events: [DeviceParamEvent::SETTLED; DEVICE_PARAM_QUEUE_CAPACITY],
            len: 0,
        }
    }

    pub const fn len(&self) -> usize {
        self.len
    }

    pub const fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Cancel only this parameter's old tail. A control operation consumes no
    /// event slot and never invents a value at the cancellation boundary.
    pub fn hold(&mut self, param: DeviceParamTarget, at_frame: u64) {
        let mut retained = 0;
        for index in 0..self.len {
            let event = self.events[index];
            if event.param == param && event.at_frame >= at_frame {
                continue;
            }
            self.events[retained] = event;
            retained += 1;
        }
        self.len = retained;
    }

    /// Queue a change in stamp order. Returns `false` when the queue is full;
    /// the caller counts the refusal.
    pub fn schedule(&mut self, event: DeviceParamEvent) -> bool {
        if self.len == DEVICE_PARAM_QUEUE_CAPACITY {
            return false;
        }

        let mut index = self.len;
        while index > 0 && self.events[index - 1].at_frame > event.at_frame {
            self.events[index] = self.events[index - 1];
            index -= 1;
        }
        self.events[index] = event;
        self.len += 1;
        true
    }

    /// Take the earliest change whose stamp the block has reached.
    pub fn pop_due(&mut self, frame: u64) -> Option<DeviceParamEvent> {
        if self.len == 0 || self.events[0].at_frame > frame {
            return None;
        }

        let event = self.events[0];
        self.events.copy_within(1..self.len, 0);
        self.len -= 1;
        Some(event)
    }
}

/// Where a clip's rendered span sits on the timeline and which part of its
/// source material that span plays.
///
/// Trimming moves the offsets; it never touches the source material, so a trim
/// is undone by restoring the placement.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct ClipPlacement {
    /// Timeline frame at which the clip's first rendered sample sounds.
    pub start_frame: u64,
    /// Frames skipped at the head of the source material.
    pub source_offset_frames: u64,
    /// Frames rendered from the source. A span reaching past the end of the
    /// material renders silence there rather than wrapping or stopping short.
    pub length_frames: u64,
}

/// Where the playhead stands among the passes an active loop makes: on the
/// pass the transport entered on, or on a pass a loop wrap began.
///
/// Play start and a locate begin an entry pass; only a wrap ends it. Nothing
/// outside an active loop ever wraps, so a session that does not loop renders
/// every clip on its entry pass.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum LoopPass {
    #[default]
    Entry,
    AfterWrap,
}

/// Which passes round an active loop a clip sounds on.
///
/// A latency-compensated strip plays its material late by its hold, so near
/// a loop seam one piece of material belongs to only some passes: what the
/// hold pushes past the loop end lands at the loop start of every pass that
/// follows a wrap, and what it pulls in from before the loop start sounds
/// only on the pass the transport entered on. The producer splits a clip by
/// that law and states the scope of each part; the engine only honours it.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum ClipPassScope {
    #[default]
    EveryPass,
    EntryPass,
    AfterWrap,
}

impl ClipPassScope {
    pub const fn sounds_on(self, pass: LoopPass) -> bool {
        matches!(
            (self, pass),
            (Self::EveryPass, _)
                | (Self::EntryPass, LoopPass::Entry)
                | (Self::AfterWrap, LoopPass::AfterWrap)
        )
    }
}

/// How a clip's level enters and leaves.
///
/// A clip **always** fades, even when the user asked for no fade: a span that
/// begins or ends on a non-zero sample steps the output, and a step is a click.
/// `micro_fade_frames` is that anti-click floor, and it is also the shortest a
/// user's own fade is allowed to be — the same law the app's clip scheduler
/// applies, so a clip does not click on one backend and not on the other.
///
/// Either side may be suppressed. A span that continues an unbroken sound — the
/// second and later iterations of a loop, a region entered part-way — must not
/// re-fade at the seam, because that is an audible dip rather than an
/// anti-click, and `None` is how a caller says so.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct ClipFade {
    /// Frames the user's own fade in spans, or `None` to suppress the head
    /// fade entirely. `Some(0)` is "no fade of the user's own", which still
    /// gets the anti-click floor.
    pub fade_in_frames: Option<u32>,
    /// The same, for the tail.
    pub fade_out_frames: Option<u32>,
    /// The anti-click floor, applied whether or not the user asked for a fade.
    pub micro_fade_frames: u32,
}

impl ClipFade {
    /// No fade at either edge and no floor — the shape a caller uses for a span
    /// that continues a sound on both sides.
    pub const NONE: Self = Self {
        fade_in_frames: None,
        fade_out_frames: None,
        micro_fade_frames: 0,
    };

    /// Both edges faded at the anti-click floor and nothing more, which is what
    /// an ordinary clip with no authored fade sounds like.
    pub const fn anti_click(micro_fade_frames: u32) -> Self {
        Self {
            fade_in_frames: Some(0),
            fade_out_frames: Some(0),
            micro_fade_frames,
        }
    }

    /// Frames the head fade actually spans over a clip `length_frames` long.
    ///
    /// A user fade is never shorter than the anti-click floor and never eats
    /// more than half the audible span, so a fade authored longer than the clip
    /// cannot swallow it or collide with the tail fade.
    fn head_frames(self, length_frames: u64) -> u64 {
        Self::resolve(self.fade_in_frames, self.micro_fade_frames, length_frames)
    }

    fn tail_frames(self, length_frames: u64) -> u64 {
        Self::resolve(self.fade_out_frames, self.micro_fade_frames, length_frames)
    }

    fn resolve(authored: Option<u32>, micro_fade_frames: u32, length_frames: u64) -> u64 {
        let Some(authored) = authored else {
            return 0;
        };
        u64::from(authored.max(micro_fade_frames)).min(length_frames / 2)
    }
}

/// How one clip sounds: its level, its edges, and how fast it reads its source.
///
/// Bundled rather than passed as loose arguments because the three travel
/// together through every command that installs or re-states a clip's playback,
/// and because the app's own clip command carries exactly these alongside the
/// placement.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ClipPlayback {
    /// The clip's own level, as a linear amplitude.
    pub gain: f32,
    pub fade: ClipFade,
    /// Source frames consumed per rendered frame. `1.0` reads the material
    /// untouched; anything else is varispeed — the rate and the pitch move
    /// together, which is what the app's `playbackRate` means and what an
    /// `AudioBufferSourceNode` does.
    ///
    /// The placement's `length_frames` is always measured on the timeline, not
    /// on the material: a clip that sounds for two seconds sounds for two
    /// seconds whatever its rate, and the rate decides how much material those
    /// two seconds consume.
    ///
    /// Pitch-preserving time stretch is **not** this field and is not
    /// implemented here. It is a different transform — it needs a phase vocoder
    /// or a granular stage with state of its own, which is a device, not a clip
    /// attribute — and pretending this field delivered it would silently
    /// transpose every stretched clip. A rate that is not positive and finite
    /// is refused rather than rounded to unity.
    pub playback_rate: f32,
}

impl ClipPlayback {
    /// A clip that plays its material untouched at `gain`, fading only enough
    /// not to click.
    pub const fn anti_click(gain: f32, micro_fade_frames: u32) -> Self {
        Self {
            gain,
            fade: ClipFade::anti_click(micro_fade_frames),
            playback_rate: 1.0,
        }
    }

    /// A clip that neither fades nor resamples — the shape for a caller that is
    /// asserting on the material itself.
    pub const fn at_gain(gain: f32) -> Self {
        Self {
            gain,
            fade: ClipFade::NONE,
            playback_rate: 1.0,
        }
    }

    /// Whether the renderer can read this playback at all. A rate of zero or
    /// less has no meaning as "source frames per rendered frame", and a
    /// non-finite one indexes nothing.
    fn is_renderable(self) -> bool {
        self.playback_rate.is_finite() && self.playback_rate > 0.0
    }
}

/// One audio clip on a track, *referencing* its source material.
///
/// Resident channels are shared because one take becomes many clips: loop
/// passes, comp regions and gap fills each reference the same PCM. A
/// windowed clip carries its dedicated bounded reader endpoint instead.
///
/// Nothing on the audio thread ever drops one. A removed clip — and a track
/// removed with its clips inside it — leaves through the retirement ring as a
/// [`RetiredTimelineObject`], and the reclaimer thread runs the destructor, so
/// the reference count is released off the callback like every other
/// deallocation the graph does.
pub struct TimelineClip {
    clip_id: usize,
    material: ClipMaterial,
    placement: ClipPlacement,
    playback: ClipPlayback,
    pass_scope: ClipPassScope,
    window: ClipWindow,
}

enum ClipMaterial {
    Resident {
        left: Arc<[f32]>,
        /// Empty for a mono source, which is played to both outputs.
        right: Arc<[f32]>,
    },
    Windowed(Box<PlaybackWindowSource>),
}

/// Which stretch of a longer parent clip this clip sounds.
///
/// A producer that cuts a clip (`src/modules/AudioEngine`: at a loop seam,
/// `splitPlaybackAtLoopSeam`, or at the region end of an export) sends each
/// part as a window onto the whole parent, so the fade, the source read and the
/// gain are evaluated at the part's position inside the parent rather than as a
/// clip of their own: a fade that spans a cut keeps its slope across it, and
/// the parts together sound exactly the frames the parent would. The
/// placement's `source_offset_frames` is the parent's, and its `length_frames`
/// is the window's own.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ClipWindow {
    /// Frames from the parent's first frame to the window's first frame.
    pub parent_offset: u64,
    /// The parent clip's whole length, which its fades are resolved against.
    pub parent_length: u64,
    /// Frames at the window's end over which its level also ramps linearly to
    /// zero, on top of the parent's fades, so a cut that nothing continues does
    /// not click. Held to the window's length; `0` for a cut that continues.
    pub closing_fade_frames: u64,
}

impl TimelineClip {
    /// Build a clip on the control thread over material the caller already
    /// holds. `right` may be empty for mono material.
    pub fn new(
        clip_id: usize,
        left: Arc<[f32]>,
        right: Arc<[f32]>,
        placement: ClipPlacement,
        playback: ClipPlayback,
    ) -> Box<Self> {
        Box::new(Self {
            clip_id,
            material: ClipMaterial::Resident { left, right },
            placement,
            playback,
            pass_scope: ClipPassScope::EveryPass,
            window: ClipWindow {
                parent_offset: 0,
                parent_length: placement.length_frames,
                closing_fade_frames: 0,
            },
        })
    }

    /// Build a clip whose stereo PCM arrives in bounded native-rate windows.
    /// The off-callback reader is exclusive to this immutable source revision.
    /// Windowed playback admits unity rate, with PCM at the scheduler's rate.
    pub fn new_windowed(
        clip_id: usize,
        placement: ClipPlacement,
        playback: ClipPlayback,
        source_revision: u64,
        source_frames: u64,
    ) -> Option<(Box<Self>, PlaybackWindowReader)> {
        if playback.playback_rate != 1.0 {
            return None;
        }
        let (source, reader) = PlaybackWindowSource::new(source_revision, source_frames);
        let clip = Box::new(Self {
            clip_id,
            material: ClipMaterial::Windowed(source),
            placement,
            playback,
            pass_scope: ClipPassScope::EveryPass,
            window: ClipWindow {
                parent_offset: 0,
                parent_length: placement.length_frames,
                closing_fade_frames: 0,
            },
        });
        Some((clip, reader))
    }

    fn has_windowed_source(&self) -> bool {
        matches!(self.material, ClipMaterial::Windowed(_))
    }

    /// The same clip, sounding only on the loop passes `scope` names.
    pub fn with_pass_scope(mut self: Box<Self>, scope: ClipPassScope) -> Box<Self> {
        self.pass_scope = scope;
        self
    }

    /// The same clip as a window onto a parent `window.parent_length` frames
    /// long, or `None` when the window would reach past the parent's end.
    pub fn with_window(mut self: Box<Self>, window: ClipWindow) -> Option<Box<Self>> {
        let window_end = window
            .parent_offset
            .checked_add(self.placement.length_frames)?;
        if window_end > window.parent_length {
            return None;
        }
        self.window = window;
        Some(self)
    }

    pub const fn window(&self) -> ClipWindow {
        self.window
    }

    pub const fn clip_id(&self) -> usize {
        self.clip_id
    }

    pub const fn placement(&self) -> ClipPlacement {
        self.placement
    }

    pub const fn playback(&self) -> ClipPlayback {
        self.playback
    }

    pub const fn pass_scope(&self) -> ClipPassScope {
        self.pass_scope
    }

    fn intersection(&self, block_start: u64, frames: usize) -> Range<u64> {
        let clip_start = self.placement.start_frame;
        let clip_end = clip_start.saturating_add(self.placement.length_frames);
        let block_end = block_start.saturating_add(frames as u64);
        clip_start.max(block_start)..clip_end.min(block_end)
    }

    fn render_on_span(
        &mut self,
        block_start: u64,
        frames: usize,
        pass: LoopPass,
        playback_epoch: u64,
        left: &mut [f32],
        right: &mut [f32],
    ) {
        if !self.pass_scope.sounds_on(pass) {
            self.idle_windows(playback_epoch);
            return;
        }
        if self.has_windowed_source() {
            self.render_windowed(block_start, frames, playback_epoch, left, right);
        } else {
            self.render_into(block_start, frames, left, right);
        }
    }

    /// Ask for this span and the next possible render span. A window can be
    /// used from the middle when the playhead advances before it arrives.
    fn prepare_windows(&mut self, active: &Range<u64>, playback_epoch: u64) {
        let ClipMaterial::Windowed(source) = &mut self.material else {
            return;
        };
        let demand = if active.is_empty() {
            None
        } else {
            let start = self.placement.start_frame;
            let source_start = self
                .placement
                .source_offset_frames
                .saturating_add(self.window.parent_offset);
            let first = source_start.saturating_add(active.start - start);
            let lookahead_end = active
                .end
                .saturating_add(MAX_CALLBACK_FRAMES as u64)
                .min(start.saturating_add(self.placement.length_frames));
            let last = source_start.saturating_add(lookahead_end - start - 1);
            (first < source.length()).then(|| (first, last.min(source.length() - 1)))
        };
        source.prepare(playback_epoch, demand);
    }

    fn idle_windows(&mut self, playback_epoch: u64) {
        if let ClipMaterial::Windowed(source) = &mut self.material {
            source.prepare(playback_epoch, None);
            source.count_gap(false);
            source.publish();
        }
    }

    fn render_windowed(
        &mut self,
        block_start: u64,
        frames: usize,
        playback_epoch: u64,
        left: &mut [f32],
        right: &mut [f32],
    ) {
        let active = self.intersection(block_start, frames);
        self.prepare_windows(&active, playback_epoch);
        let ClipMaterial::Windowed(source) = &mut self.material else {
            return;
        };

        if active.is_empty() || active.start > block_start {
            source.count_gap(false);
        }
        let active_end = active.end;
        let parent_length = self.window.parent_length;
        let window_length = self.placement.length_frames;
        let closing = self.window.closing_fade_frames;
        let head = self.playback.fade.head_frames(parent_length);
        let tail = self.playback.fade.tail_frames(parent_length);
        for frame in active {
            let position = frame - self.placement.start_frame;
            let offset = self.window.parent_offset + position;
            let source_frame = self.placement.source_offset_frames.saturating_add(offset);
            if source_frame >= source.length() {
                source.count_gap(false);
                break;
            }
            let sample = source.sample(source_frame);
            source.count_gap(sample.is_none());
            if let Some([sample_left, sample_right]) = sample {
                let level = self.playback.gain
                    * clip_fade_envelope(offset, parent_length, head, tail)
                    * window_closing_envelope(position, window_length, closing);
                let out = (frame - block_start) as usize;
                left[out] += sample_left * level;
                right[out] += sample_right * level;
            }
        }
        if active_end < block_start.saturating_add(frames as u64) {
            source.count_gap(false);
        }
        source.publish();
    }

    fn prime_windows(&mut self, block_start: u64, frames: usize, pass: LoopPass, epoch: u64) {
        if self.has_windowed_source() && self.pass_scope.sounds_on(pass) {
            self.prepare_windows(&self.intersection(block_start, frames), epoch);
            if let ClipMaterial::Windowed(source) = &mut self.material {
                source.publish();
            }
        }
    }

    /// Sum the part of this clip that falls inside `[block_start, block_start +
    /// frames)` into the track's signal, sample for sample.
    fn render_into(&self, block_start: u64, frames: usize, left: &mut [f32], right: &mut [f32]) {
        let ClipMaterial::Resident {
            left: material_left,
            right: material_right,
        } = &self.material
        else {
            return;
        };
        let start = self.placement.start_frame;
        let active = self.intersection(block_start, frames);
        if active.is_empty() {
            return;
        }
        let window = self.window;
        let head = self.playback.fade.head_frames(window.parent_length);
        let tail = self.playback.fade.tail_frames(window.parent_length);
        let unity_rate = self.playback.playback_rate == 1.0;

        for frame in active {
            // Fades and the source read are the parent's: a window is a stretch
            // of the parent clip, never a clip of its own.
            let position = frame - start;
            let parent_offset = window.parent_offset + position;
            // Unity keeps whole-sample indexing rather than interpolating a
            // fraction that is exactly zero: an unresampled clip must reach the
            // mix bit for bit, and interpolation through `f64` would not
            // promise that.
            let Some((sample_left, sample_right)) = (if unity_rate {
                Self::sample_at(
                    material_left,
                    material_right,
                    self.placement.source_offset_frames + parent_offset,
                )
            } else {
                self.resampled_at(parent_offset, material_left, material_right)
            }) else {
                // Material shorter than the placement plays out and leaves the
                // rest of the span silent. The read position only grows, so
                // nothing after this frame can be in range either.
                return;
            };

            let level = self.playback.gain
                * clip_fade_envelope(parent_offset, window.parent_length, head, tail)
                * window_closing_envelope(
                    position,
                    self.placement.length_frames,
                    window.closing_fade_frames,
                );
            let out = (frame - block_start) as usize;
            left[out] += sample_left * level;
            right[out] += sample_right * level;
        }
    }

    /// The frame of material at a whole source index, or `None` past its end.
    fn sample_at(left: &[f32], right: &[f32], source_index: u64) -> Option<(f32, f32)> {
        let source_index = usize::try_from(source_index).ok()?;
        let &sample_left = left.get(source_index)?;
        let sample_right = right.get(source_index).copied().unwrap_or(sample_left);
        Some((sample_left, sample_right))
    }

    /// The frame of material `offset` rendered frames into the clip at a rate
    /// other than unity, linearly interpolated between the two source frames it
    /// falls between.
    ///
    /// Linear interpolation is the deliberate floor, not the intent: it is
    /// exact at unity (which never reaches here), monotonic, allocation-free
    /// and stateless, and its error is a gentle high-frequency roll-off rather
    /// than the aliasing a nearest-neighbour read produces. A resampler with a
    /// longer kernel belongs behind the same call and changes nothing about
    /// this contract.
    fn resampled_at(&self, offset: u64, left: &[f32], right: &[f32]) -> Option<(f32, f32)> {
        let position = self.placement.source_offset_frames as f64
            + offset as f64 * f64::from(self.playback.playback_rate);
        let base = position.floor();
        let index = if base >= 0.0 {
            base as u64
        } else {
            return None;
        };
        let fraction = (position - base) as f32;

        let (left_base, right_base) = Self::sample_at(left, right, index)?;
        // The last frame of the material has no successor to interpolate
        // toward; holding it is the only reading that does not invent one.
        let (left_next, right_next) =
            Self::sample_at(left, right, index + 1).unwrap_or((left_base, right_base));

        Some((
            left_base + (left_next - left_base) * fraction,
            right_base + (right_next - right_base) * fraction,
        ))
    }
}

/// The clip's own fade envelope at `offset` rendered frames into a clip
/// `length` frames long, with `head` and `tail` already resolved against that
/// length.
///
/// Linear on both edges, reaching full level exactly `head` frames in and zero
/// exactly at the end, so the first rendered frame of a faded head and the
/// frame after a faded tail are both silent — which is the whole point.
#[inline]
fn clip_fade_envelope(offset: u64, length: u64, head: u64, tail: u64) -> f32 {
    let mut envelope = 1.0;
    if head > 0 && offset < head {
        envelope *= offset as f32 / head as f32;
    }
    if tail > 0 && offset >= length - tail {
        envelope *= (length - offset) as f32 / tail as f32;
    }
    envelope
}

/// The close a cut window puts on its own last frames: full until `closing`
/// frames remain before its end, then linear towards zero there. `position` is
/// inside the window.
#[inline]
fn window_closing_envelope(position: u64, window_length: u64, closing: u64) -> f32 {
    let closing = closing.min(window_length);
    let remaining = window_length - position;
    if remaining >= closing {
        return 1.0;
    }
    remaining as f32 / closing as f32
}

/// One send from a strip — a track or a bus — to a bus.
///
/// The bus id is accepted whether or not that bus is live yet, so the order of
/// `AddSend` and `AddBus` in a command batch cannot matter. Whether the send
/// actually found its bus is therefore a render-time fact, latched here so a
/// dead send is diagnosed once rather than once per callback.
#[derive(Debug)]
pub struct StripSend {
    bus_id: usize,
    tap: SendTap,
    level: RampedParam,
    bus_missing: bool,
    /// This send's own plugin delay compensation: the bus it lands on is a
    /// summing point of its own, and a send taps a strip at a different depth
    /// than that strip's output does. Built on the control thread and carried
    /// in by [`crate::scheduler::GraphCommand::AddSend`], because the callback
    /// may neither allocate it nor free it.
    delay: Box<CompensationDelay>,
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
    id: usize,
    gain: RampedParam,
    muted: bool,
    soloed: bool,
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
}

const CLIP_SLOT_NONE: u16 = u16::MAX;
const CLIP_INDEX_CAPACITY: usize = MAX_TRACK_CLIPS * 2;
const CLIP_INDEX_MASK: usize = CLIP_INDEX_CAPACITY - 1;

const _: () = {
    assert!(MAX_TRACK_CLIPS < CLIP_SLOT_NONE as usize);
    assert!(CLIP_INDEX_CAPACITY.is_power_of_two());
    assert!(CLIP_INDEX_CAPACITY > MAX_TRACK_CLIPS);
};

#[inline]
fn clip_id_bucket(clip_id: usize) -> usize {
    let mut x = clip_id as u64;
    x ^= x >> 30;
    x = x.wrapping_mul(0xbf58_476d_1ce4_e5b9);
    x ^= x >> 27;
    x = x.wrapping_mul(0x94d0_49bb_1331_11eb);
    x ^= x >> 31;
    (x as usize) & CLIP_INDEX_MASK
}

struct ClipSlot {
    clip: Option<Box<TimelineClip>>,
    prev: u16,
    next: u16,
}

impl ClipSlot {
    const EMPTY: Self = Self {
        clip: None,
        prev: CLIP_SLOT_NONE,
        next: CLIP_SLOT_NONE,
    };
}

#[derive(Clone, Copy)]
struct ClipIndexEntry {
    clip_id: usize,
    slot: u16,
}

impl ClipIndexEntry {
    const EMPTY: Self = Self {
        clip_id: 0,
        slot: CLIP_SLOT_NONE,
    };
}

enum InsertClipError {
    DuplicateId,
    Full,
}

/// Fixed-capacity, insertion-ordered clip container with O(1) lookup, insert,
/// and tombstone-free removal for arbitrary clip IDs.
///
/// Storage is allocated once on the control thread: `slots` holds an intrusive
/// doubly-linked list in insertion order plus an intrusive free list (reusing
/// `next`), while `index` is a boxed open-addressed slice at load factor <= 0.5
/// that cannot grow on the audio thread.
struct TrackClips {
    slots: Vec<ClipSlot>,
    index: Box<[ClipIndexEntry]>,
    head: u16,
    tail: u16,
    free_head: u16,
    len: usize,
    #[cfg(test)]
    probe_steps: usize,
}

impl TrackClips {
    fn new() -> Self {
        Self {
            slots: Vec::with_capacity(MAX_TRACK_CLIPS),
            index: vec![ClipIndexEntry::EMPTY; CLIP_INDEX_CAPACITY].into_boxed_slice(),
            head: CLIP_SLOT_NONE,
            tail: CLIP_SLOT_NONE,
            free_head: CLIP_SLOT_NONE,
            len: 0,
            #[cfg(test)]
            probe_steps: 0,
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.len
    }

    #[cfg(test)]
    fn is_empty(&self) -> bool {
        self.len == 0
    }

    #[cfg(test)]
    fn front(&self) -> Option<&TimelineClip> {
        if self.head == CLIP_SLOT_NONE {
            return None;
        }
        self.slots[self.head as usize].clip.as_deref()
    }

    fn find_slot(&self, clip_id: usize) -> Option<u16> {
        let mut bucket = clip_id_bucket(clip_id);
        loop {
            let entry = self.index[bucket];
            if entry.slot == CLIP_SLOT_NONE {
                return None;
            }
            if entry.clip_id == clip_id {
                return Some(entry.slot);
            }
            bucket = (bucket + 1) & CLIP_INDEX_MASK;
        }
    }

    fn get(&self, clip_id: usize) -> Option<&TimelineClip> {
        let slot = self.find_slot(clip_id)?;
        self.slots[slot as usize].clip.as_deref()
    }

    fn get_mut(&mut self, clip_id: usize) -> Option<&mut TimelineClip> {
        let mut bucket = clip_id_bucket(clip_id);
        let slot = loop {
            #[cfg(test)]
            {
                self.probe_steps += 1;
            }
            let entry = self.index[bucket];
            if entry.slot == CLIP_SLOT_NONE {
                return None;
            }
            if entry.clip_id == clip_id {
                break entry.slot;
            }
            bucket = (bucket + 1) & CLIP_INDEX_MASK;
        };
        self.slots[slot as usize].clip.as_deref_mut()
    }

    fn insert(
        &mut self,
        clip: Box<TimelineClip>,
    ) -> Result<(), (InsertClipError, Box<TimelineClip>)> {
        let clip_id = clip.clip_id;
        let mut bucket = clip_id_bucket(clip_id);
        loop {
            #[cfg(test)]
            {
                self.probe_steps += 1;
            }
            let entry = self.index[bucket];
            if entry.slot == CLIP_SLOT_NONE {
                break;
            }
            if entry.clip_id == clip_id {
                return Err((InsertClipError::DuplicateId, clip));
            }
            bucket = (bucket + 1) & CLIP_INDEX_MASK;
        }

        if self.len == MAX_TRACK_CLIPS {
            return Err((InsertClipError::Full, clip));
        }

        let slot_index = if self.free_head != CLIP_SLOT_NONE {
            let index = self.free_head;
            let slot = &mut self.slots[index as usize];
            debug_assert!(slot.clip.is_none());
            self.free_head = slot.next;
            index
        } else {
            debug_assert!(self.slots.len() < self.slots.capacity());
            let index = self.slots.len() as u16;
            self.slots.push(ClipSlot::EMPTY);
            index
        };

        let old_tail = self.tail;
        let slot = &mut self.slots[slot_index as usize];
        slot.clip = Some(clip);
        slot.prev = old_tail;
        slot.next = CLIP_SLOT_NONE;
        if old_tail != CLIP_SLOT_NONE {
            self.slots[old_tail as usize].next = slot_index;
        } else {
            self.head = slot_index;
        }
        self.tail = slot_index;

        self.index[bucket] = ClipIndexEntry {
            clip_id,
            slot: slot_index,
        };
        self.len += 1;
        Ok(())
    }

    fn remove(&mut self, clip_id: usize) -> Option<Box<TimelineClip>> {
        let mut bucket = clip_id_bucket(clip_id);
        let slot_index = loop {
            #[cfg(test)]
            {
                self.probe_steps += 1;
            }
            let entry = self.index[bucket];
            if entry.slot == CLIP_SLOT_NONE {
                return None;
            }
            if entry.clip_id == clip_id {
                break entry.slot;
            }
            bucket = (bucket + 1) & CLIP_INDEX_MASK;
        };

        // Tombstone-free backward-shift deletion keeps probe chains short under
        // sustained arbitrary add/remove churn.
        let mut hole = bucket;
        let mut scan = (hole + 1) & CLIP_INDEX_MASK;
        loop {
            #[cfg(test)]
            {
                self.probe_steps += 1;
            }
            let entry = self.index[scan];
            if entry.slot == CLIP_SLOT_NONE {
                self.index[hole] = ClipIndexEntry::EMPTY;
                break;
            }
            let home = clip_id_bucket(entry.clip_id);
            let dist_hole = hole.wrapping_sub(home) & CLIP_INDEX_MASK;
            let dist_scan = scan.wrapping_sub(home) & CLIP_INDEX_MASK;
            if dist_hole < dist_scan {
                self.index[hole] = entry;
                hole = scan;
            }
            scan = (scan + 1) & CLIP_INDEX_MASK;
        }

        let (clip, prev, next) = {
            let slot = &mut self.slots[slot_index as usize];
            (slot.clip.take(), slot.prev, slot.next)
        };
        if prev != CLIP_SLOT_NONE {
            self.slots[prev as usize].next = next;
        } else {
            self.head = next;
        }
        if next != CLIP_SLOT_NONE {
            self.slots[next as usize].prev = prev;
        } else {
            self.tail = prev;
        }

        let slot = &mut self.slots[slot_index as usize];
        slot.prev = CLIP_SLOT_NONE;
        slot.next = self.free_head;
        self.free_head = slot_index;
        self.len -= 1;
        clip
    }

    fn iter(&self) -> TrackClipsIter<'_> {
        TrackClipsIter {
            slots: &self.slots,
            current: self.head,
        }
    }

    fn for_each_mut(&mut self, mut visit: impl FnMut(&mut TimelineClip)) {
        let mut current = self.head;
        while current != CLIP_SLOT_NONE {
            let slot = &mut self.slots[current as usize];
            let next = slot.next;
            if let Some(clip) = slot.clip.as_deref_mut() {
                visit(clip);
            }
            current = next;
        }
    }

    #[cfg(test)]
    fn reset_probe_steps(&mut self) {
        self.probe_steps = 0;
    }

    #[cfg(test)]
    const fn probe_steps(&self) -> usize {
        self.probe_steps
    }
}

struct TrackClipsIter<'a> {
    slots: &'a [ClipSlot],
    current: u16,
}

impl<'a> Iterator for TrackClipsIter<'a> {
    type Item = &'a TimelineClip;

    fn next(&mut self) -> Option<Self::Item> {
        if self.current == CLIP_SLOT_NONE {
            return None;
        }
        let slot = &self.slots[self.current as usize];
        self.current = slot.next;
        slot.clip.as_deref()
    }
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
/// Neither gate steps. Both drive a [`GateRamp`] — the same ~5 ms one-pole the
/// web engine's `setTargetAtTime(…, 0.005)` gates ride — so toggling either
/// control mid-playback glides to silence or back without a click, on native
/// exactly as on web.
pub struct TimelineTrack {
    id: usize,
    monitors_input: bool,
    owns_source: bool,
    input_left: Vec<f32>,
    input_right: Vec<f32>,
    clips: TrackClips,
    /// The effects that make up this track's device chain, in order.
    chain: Vec<ChainEntry>,
    sends: Vec<StripSend>,
    gain: RampedParam,
    pan: RampedParam,
    muted: bool,
    solo_gated: bool,
    soloed: bool,
    solo_safe: bool,
    vca_id: Option<usize>,
    /// The declicking glides the two flags drive, one level each so a mute
    /// and a solo closing together ramp at their own strip points
    /// independently. See [`GateRamp`].
    mute_gate: GateRamp,
    solo_gate: GateRamp,
    output: RouteTarget,
    /// Plugin delay compensation for this track's own clips. Whatever is
    /// routed into this track's input arrives at that input's compensated
    /// depth, while a clip on this track starts at zero, so the clips are the
    /// side that waits.
    ///
    /// Live input already summed into `input_left` is deliberately not held
    /// here. That is the monitoring path, and delaying what a player hears
    /// themselves through is the one alignment a DAW must not make.
    source_delay: CompensationDelay,
    /// Plugin delay compensation for this track's own output, applied where
    /// the strip ends and the summing point begins. See
    /// [`TimelineGraph::compensate`].
    output_delay: CompensationDelay,
    /// This strip's own peak hold, for [`TimelineGraph::publish_strip_peaks`].
    meter: PeakHold,
    /// The loudest sample this strip has metered after fader, mute, pan and
    /// sends and before `output_delay` so far this callback, across every chunk
    /// [`TimelineGraph::render`] has rendered. Reset to zero once
    /// [`TimelineGraph::publish_strip_peaks`] has read it, exactly as the
    /// master's own callback peak spans chunks in `audio_thread.rs`.
    callback_peak: f32,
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
        let InitialStripGates { muted, solo_gated } = gates;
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
            muted,
            solo_gated,
            soloed: false,
            solo_safe: false,
            vca_id: None,
            mute_gate: GateRamp::settled(muted),
            solo_gate: GateRamp::settled(solo_gated),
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

    fn clear_input(&mut self, frames: usize) {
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
    id: usize,
    input_left: Vec<f32>,
    input_right: Vec<f32>,
    chain: Vec<ChainEntry>,
    sends: Vec<StripSend>,
    gain: RampedParam,
    pan: RampedParam,
    muted: bool,
    solo_gated: bool,
    soloed: bool,
    solo_safe: bool,
    vca_id: Option<usize>,
    /// The declicking glides the two flags drive, on the same law as a
    /// track's. See [`GateRamp`].
    mute_gate: GateRamp,
    solo_gate: GateRamp,
    output: RouteTarget,
    /// Plugin delay compensation for this bus's own output, on the same law as
    /// a track's: a bus is a contributor to whatever it feeds.
    output_delay: CompensationDelay,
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
        let InitialStripGates { muted, solo_gated } = gates;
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
            vca_id: None,
            mute_gate: GateRamp::settled(muted),
            solo_gate: GateRamp::settled(solo_gated),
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

    pub const fn vca_id(&self) -> Option<usize> {
        self.vca_id
    }

    fn clear_input(&mut self, frames: usize) {
        self.input_left[..frames].fill(0.0);
        self.input_right[..frames].fill(0.0);
    }
}

/// One auxiliary edge, pre-resolved against the exact activated source layout.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ClapAuxReturnRoute {
    pub source_track_id: usize,
    pub source_effect_id: usize,
    pub bus_id: usize,
    pub port_id: u32,
    pub layout: u64,
    pub channels: [usize; 2],
}

impl ClapAuxReturnRoute {
    pub const fn shares_instrument_with(self, other: Self) -> bool {
        self.source_track_id == other.source_track_id
            && self.source_effect_id == other.source_effect_id
            && self.layout == other.layout
    }

    pub const fn has_distinct_destination_and_port(self, other: Self) -> bool {
        self.bus_id != other.bus_id && self.port_id != other.port_id
    }
}

pub type ClapAuxReturnRoutes = [Option<ClapAuxReturnRoute>; 2];

#[derive(Clone, Copy)]
struct ActiveClapAuxReturn {
    route: ClapAuxReturnRoute,
    latency_supported: bool,
    activation_invalidated: bool,
}

/// One reserved hold for a CLAP return that needs to meet a later Bus input.
struct ClapAuxCompensation {
    route: Option<ClapAuxReturnRoute>,
    delay: CompensationDelay,
}

impl ClapAuxCompensation {
    fn new() -> Self {
        Self {
            route: None,
            delay: CompensationDelay::new(MAX_COMPENSATION_FRAMES),
        }
    }

    fn reset(&mut self) {
        self.route = None;
        // Forget the valid history. The next nonzero aim clears its read span.
        self.delay.set_delay(0);
        self.delay.restart_from_silence();
    }

    fn aim(&mut self, delayed: Option<(ClapAuxReturnRoute, usize)>) {
        let Some((route, depth)) = delayed else {
            if self.route.is_some() {
                self.reset();
            }
            return;
        };
        if self.route != Some(route) {
            self.reset();
            self.route = Some(route);
        }
        self.delay.set_delay(depth);
    }

    fn sum_into_bus(
        &mut self,
        route: ClapAuxReturnRoute,
        returns: &[Option<ActiveClapAuxReturn>; 2],
        buses: &mut [Box<TimelineBus>],
        left: &mut [f32],
        right: &mut [f32],
    ) {
        // The wrapper can invalidate the activation in this span. Drop its
        // buffered samples too, before any of them reach the Bus.
        if !returns
            .iter()
            .flatten()
            .any(|state| state.route == route && !state.activation_invalidated)
        {
            self.reset();
            return;
        }
        let frames = left.len();
        self.delay.run(left, right, frames);
        if let Some(bus) = buses.iter_mut().find(|bus| bus.id == route.bus_id) {
            sum_into(&mut bus.input_left[..frames], left);
            sum_into(&mut bus.input_right[..frames], right);
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClapAuxReturnReadiness {
    Ready,
    NeedsLatencyAlignment,
    ActivationInvalidated,
}

const fn clap_aux_readiness(
    state: Option<ActiveClapAuxReturn>,
) -> Option<(usize, ClapAuxReturnReadiness)> {
    let Some(state) = state else {
        return None;
    };
    let readiness = if state.activation_invalidated {
        ClapAuxReturnReadiness::ActivationInvalidated
    } else if state.latency_supported {
        ClapAuxReturnReadiness::Ready
    } else {
        ClapAuxReturnReadiness::NeedsLatencyAlignment
    };
    Some((state.route.bus_id, readiness))
}

pub(crate) struct GeneratorMix<'a> {
    pub scratch_left: &'a mut [f32],
    pub scratch_right: &'a mut [f32],
    pub left: &'a mut [f32],
    pub right: &'a mut [f32],
}

/// What a track's device chain is run through.
///
/// The effects live in the scheduler's id-addressed table alongside their
/// bridges and their MIDI state, so the graph asks for one to be run rather
/// than owning it.
pub(crate) trait DeviceChain {
    /// Run one effect over the chain signal, which it transforms in place.
    fn run_device(
        &mut self,
        effect_id: usize,
        left: &mut [f32],
        right: &mut [f32],
        frames: usize,
        detector: Option<DetectorInput<'_>>,
    );

    /// Run one generator: it produces its own material into the cleared
    /// scratch pair the caller sums in, and holds the chain signal passing
    /// through it by whatever latency it declares.
    ///
    /// A generator is handed both pairs because it stands on both sides of the
    /// fan-in. An instrument declaring latency emits its events that many
    /// frames late, so everything else on the strip has to leave the device
    /// that late too — otherwise the strip's own clips would arrive ahead of
    /// the figure the chain declares and ahead of every sibling held to meet
    /// it. Running the generator over `left` / `right` instead would erase
    /// that signal, which is why the two passes are separate rather than one.
    fn run_generator(
        &mut self,
        effect_id: usize,
        mix: GeneratorMix<'_>,
        frames: usize,
        auxiliary: ClapAuxOutputs<'_>,
    );
}

/// What one compensation pass asks of the same device table.
///
/// The topology walk belongs to the graph and the devices belong to the
/// scheduler, so the pass borrows the table for the length of one walk exactly
/// as [`DeviceChain`] borrows it for the length of one render. It is one
/// borrow rather than two callbacks because a pass both reads a declared
/// latency and re-aims a generator's line: two closures over one table cannot
/// hold the shared and the exclusive borrow at once.
pub(crate) trait CompensationDevices {
    /// What one device declares, bypassed or not: the pass reads the figure
    /// the slot holds and never the bypass beside it. A hosted plugin's figure
    /// stands through bypass, so an A/B never moves the mix. A body that
    /// declares its own figure may have moved it on the bypass itself
    /// (`ActiveEffect::refresh_declared_latency`), and the slot already holds
    /// the moved figure by the time this pass reads it.
    fn device_latency(&self, effect_id: usize) -> usize;

    /// Aim one generator's input hold at `depth`, and answer whether the
    /// ceiling cut that hold short.
    fn aim_generator(&mut self, effect_id: usize, depth: usize) -> bool;

    /// What a whole chain declares — the figure a strip's output arrives at.
    ///
    /// Every entry counts, generators included: a latent instrument holds the
    /// signal passing through it exactly as a latent effect does, so the
    /// strip's material really does leave the chain that late.
    fn chain_latency(&self, chain: &[ChainEntry]) -> usize {
        chain
            .iter()
            .map(|entry| self.device_latency(entry.effect_id))
            .sum()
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
enum MixNode {
    Track(usize),
    Bus(usize),
}

/// The strip a send leaves from, by id. Track ids and bus ids are separate
/// namespaces in the graph, so the kind travels with the id.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum SendSource {
    Track(usize),
    Bus(usize),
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
const GATE_TIME_CONSTANT_SEC: f32 = 0.005;

/// The fraction of the remaining distance one frame covers:
/// `1 - exp(-1 / (GATE_TIME_CONSTANT_SEC * 48_000))`, the per-sample
/// coefficient the Web Audio `setTargetAtTime` recursion runs at the engine's
/// 48 kHz block rate. `f32::exp` is not a `const fn`, so the figure is spelled
/// out and pinned against that formula by a test.
const GATE_SMOOTHING: f32 = 0.004_157_998;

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
    level: f32,
}

impl GateRamp {
    const fn settled(engaged: bool) -> Self {
        Self {
            level: if engaged { 0.0 } else { 1.0 },
        }
    }

    /// Carry one block across the gate. `engaged` is the strip's mute or solo
    /// flag, read beside the level so a toggle applied in the command drain
    /// begins its glide on this block's first frame without a step.
    fn run(&mut self, engaged: bool, left: &mut [f32], right: &mut [f32]) {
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
    value: f32,
    target: f32,
    /// The fraction of the distance left that one sample covers.
    smoothing: f32,
}

impl MasterFader {
    const fn new(value: f32) -> Self {
        Self {
            value,
            target: value,
            smoothing: 1.0,
        }
    }

    /// Aim at `target`, from wherever the fader currently stands.
    fn set_target(&mut self, target: f32, smoothing: f32) {
        self.target = target;
        self.smoothing = smoothing;
    }

    /// Whether the fader holds one level for as long as nothing re-aims it.
    const fn settled(&self) -> bool {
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
    fn next(&mut self) -> f32 {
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

/// The routed graph.
pub struct TimelineGraph {
    tracks: Vec<Box<TimelineTrack>>,
    buses: Vec<Box<TimelineBus>>,
    vcas: Vec<TimelineVca>,
    /// Strip indices in render order, sources before destinations. Rebuilt on
    /// the slow path (add/remove/rewire) into a buffer sized on the control
    /// thread, so the callback never allocates to walk the graph.
    mix_order: Vec<MixNode>,
    /// Kahn in-degree scratch for a mix-order rebuild. Same capacity contract
    /// as [`Self::mix_order`].
    mix_in_degree: Vec<usize>,
    /// Kahn ready-queue scratch for a mix-order rebuild.
    mix_ready: Vec<usize>,
    detector_route: Option<DetectorRoute>,
    clap_aux_returns: [Option<ActiveClapAuxReturn>; 2],
    clap_aux_compensation: Option<ClapAuxCompensation>,
    detector_scratch: Vec<f32>,
    master_gain: RampedParam,
    master_fader: MasterFader,
    scratch_left: Vec<f32>,
    scratch_right: Vec<f32>,
    /// Where a generator writes before it is summed into the chain it sits on.
    /// A generator produces rather than transforms, so it cannot be run in
    /// place over the running signal without discarding it.
    generator_left: Vec<f32>,
    generator_right: Vec<f32>,
    /// Where a send's tapped copy is delayed before it sums into its bus. A
    /// send taps the strip's running signal, which the strip still needs, so
    /// the compensation cannot run in place over it.
    send_left: Vec<f32>,
    send_right: Vec<f32>,
    /// Where a track's own clips are rendered before they are held back to
    /// meet the routes summing into that track's input. What those routes
    /// delivered is already in the input and must not be delayed a second
    /// time, so the clips cannot be laid straight over it.
    source_left: Vec<f32>,
    source_right: Vec<f32>,
    /// The latency each contributor arrives at its summing point with, indexed
    /// as [`Self::mix_order`] indexes strips. Scratch for
    /// [`Self::compensate`], sized on the control thread for the same reason
    /// the mix-order buffers are.
    track_arrival: Vec<usize>,
    bus_arrival: Vec<usize>,
    /// The deepest arrival each bus has to wait for.
    bus_summing_depth: Vec<usize>,
    /// The deepest arrival each track's *input* has to wait for. A track input
    /// is a summing point exactly as a bus is: [`route_sum`] adds a
    /// contributor into it, and the track lays its own clips over that sum
    /// before its chain runs.
    track_summing_depth: Vec<usize>,
    /// The latency every route into the master sum is held to, as the latest
    /// compensation pass aimed it: how many frames late the master prints
    /// timeline frame zero.
    master_summing_depth: usize,
    windowed_clips: usize,
    window_playback_epoch: u64,
    diagnostics: TimelineRtDiagnostics,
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

    pub fn vca_count(&self) -> usize {
        self.vcas.len()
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

    /// The placement a clip currently holds, for callers proving a trim moved
    /// the window rather than the material.
    pub fn clip_placement(&self, track_id: usize, clip_id: usize) -> Option<ClipPlacement> {
        self.track(track_id)?
            .clips
            .get(clip_id)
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

    pub(crate) fn add_vca(&mut self, vca: TimelineVca) {
        if !vca.gain.value().is_finite() || vca.gain.value() < 0.0 {
            return;
        }
        if self.vcas.iter().any(|existing| existing.id == vca.id) {
            self.diagnostics.record_id_collision();
            return;
        }
        if self.vcas.len() == self.vcas.capacity() {
            self.diagnostics.record_capacity_refusal();
            return;
        }
        self.vcas.push(vca);
    }

    pub(crate) fn remove_vca(&mut self, id: usize) {
        let Some(index) = self.vcas.iter().position(|vca| vca.id == id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        self.vcas.remove(index);
        for track in self.tracks.iter_mut() {
            if track.vca_id == Some(id) {
                track.vca_id = None;
            }
        }
        for bus in self.buses.iter_mut() {
            if bus.vca_id == Some(id) {
                bus.vca_id = None;
            }
        }
    }

    /// Set immediate VCA gain and clear any active or pending `VcaGain` automation.
    pub(crate) fn set_vca_gain(&mut self, id: usize, gain: f32) {
        if !gain.is_finite() || gain < 0.0 {
            return;
        }
        let Some(vca) = self.vca_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        vca.gain = RampedParam::new(gain);
    }

    pub(crate) fn set_vca_mute(&mut self, id: usize, muted: bool) {
        let Some(vca) = self.vca_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        vca.muted = muted;
    }

    pub(crate) fn set_vca_solo(&mut self, id: usize, soloed: bool) {
        let Some(vca) = self.vca_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        vca.soloed = soloed;
    }

    pub(crate) fn set_track_vca(&mut self, track_id: usize, vca_id: Option<usize>) {
        if let Some(id) = vca_id {
            if !self.vcas.iter().any(|vca| vca.id == id) {
                self.diagnostics.record_unknown_target();
                return;
            }
        }
        let Some(track) = self.track_mut(track_id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        track.vca_id = vca_id;
    }

    pub(crate) fn set_bus_vca(&mut self, bus_id: usize, vca_id: Option<usize>) {
        if let Some(id) = vca_id {
            if !self.vcas.iter().any(|vca| vca.id == id) {
                self.diagnostics.record_unknown_target();
                return;
            }
        }
        let Some(bus) = self.bus_mut(bus_id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        bus.vca_id = vca_id;
    }

    pub(crate) fn set_track_solo(&mut self, id: usize, soloed: bool) {
        let Some(track) = self.track_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        track.soloed = soloed;
    }

    pub(crate) fn set_track_solo_safe(&mut self, id: usize, solo_safe: bool) {
        let Some(track) = self.track_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        track.solo_safe = solo_safe;
    }

    pub(crate) fn set_bus_solo(&mut self, id: usize, soloed: bool) {
        let Some(bus) = self.bus_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        bus.soloed = soloed;
    }

    pub(crate) fn set_bus_solo_safe(&mut self, id: usize, solo_safe: bool) {
        let Some(bus) = self.bus_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        bus.solo_safe = solo_safe;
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
        let is_windowed = clip.has_windowed_source();
        match track.clips.insert(clip) {
            Ok(()) => {
                self.windowed_clips += usize::from(is_windowed);
                None
            }
            Err((InsertClipError::DuplicateId, clip)) => {
                self.diagnostics.record_id_collision();
                Some(clip)
            }
            Err((InsertClipError::Full, clip)) => {
                self.diagnostics.record_capacity_refusal();
                Some(clip)
            }
        }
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
        let Some(clip) = track.clips.remove(clip_id) else {
            self.diagnostics.record_unknown_target();
            return None;
        };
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
        let Some(clip) = track.clips.get_mut(clip_id) else {
            self.diagnostics.record_unknown_target();
            return;
        };

        clip.placement = placement;
        // A placed clip is whole again: a window onto a parent of another
        // length would resolve its fades against the wrong span.
        clip.window = ClipWindow {
            parent_offset: 0,
            parent_length: placement.length_frames,
            closing_fade_frames: 0,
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
        let Some(clip) = track.clips.get_mut(clip_id) else {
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
            .get(clip_id)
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
            AutomationTarget::VcaGain(id) => self.vca_mut(id).map(|vca| &mut vca.gain),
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
        for vca in self.vcas.iter_mut() {
            visit(&mut vca.gain);
        }
    }

    fn track_mut(&mut self, id: usize) -> Option<&mut TimelineTrack> {
        self.tracks
            .iter_mut()
            .find(|track| track.id == id)
            .map(|track| &mut **track)
    }

    fn bus_mut(&mut self, id: usize) -> Option<&mut TimelineBus> {
        self.buses
            .iter_mut()
            .find(|bus| bus.id == id)
            .map(|bus| &mut **bus)
    }

    fn vca_mut(&mut self, id: usize) -> Option<&mut TimelineVca> {
        self.vcas.iter_mut().find(|vca| vca.id == id)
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

    /// Re-aim every route's compensation delay so that each summing point
    /// receives every contributor at the same latency.
    ///
    /// `devices` answers what one strip's device chain declares and aims the
    /// generators on it; the effects themselves live on the scheduler, so the
    /// graph asks rather than owning either. Bypassed devices count towards a
    /// chain's latency, because a bypassed device keeps its latency — see
    /// [`TimelineTrack`]'s strip order for why a change that shifted alignment
    /// would click.
    ///
    /// `clamped_devices` is the other half of the clamp count this pass
    /// reports: how many devices declare more latency than the ceiling holds,
    /// and so run a dry line cut short. The graph cannot see a declared figure
    /// — only what a chain sums to — and a lone latent strip clamps no route
    /// at all, so a count taken from the route lines alone would report a
    /// perfectly aligned graph while every bypass toggle shifted that strip.
    /// It is a figure handed in rather than one this pass accumulates, so the
    /// total is restated by each pass instead of latched.
    ///
    /// A strip counts once in that total however many of its input's lines the
    /// ceiling cut short: what the count names is a summing point the graph
    /// could not align, and one strip's input is one such point whether its
    /// clips, its generators, or both were held short of it.
    ///
    /// The walk is [`Self::mix_order`], which puts every contributor ahead of
    /// what it feeds, so one pass settles every summing point's depth — a
    /// bus's input, a track's input, the master sum — and a second aims the
    /// delays at it. O(strips + sends + devices), and nothing here allocates:
    /// every buffer it touches was sized on the control thread.
    pub(crate) fn compensate(
        &mut self,
        clamped_devices: usize,
        devices: &mut impl CompensationDevices,
    ) {
        let Self {
            tracks,
            buses,
            mix_order,
            clap_aux_returns,
            clap_aux_compensation,
            track_arrival,
            bus_arrival,
            bus_summing_depth,
            track_summing_depth,
            master_summing_depth,
            diagnostics,
            ..
        } = self;

        let track_count = tracks.len();
        let bus_count = buses.len();
        track_arrival[..track_count].fill(0);
        bus_arrival[..bus_count].fill(0);
        bus_summing_depth[..bus_count].fill(0);
        track_summing_depth[..track_count].fill(0);

        let mut master_depth = 0;
        for node in mix_order.iter() {
            let (arrival, output) = match *node {
                MixNode::Track(index) => {
                    // Everything routed into this track's input has already
                    // been visited, so its own chain starts from the deepest of
                    // them — the law a bus follows, because a track fed by
                    // other strips is the same kind of summing point.
                    let arrival =
                        track_summing_depth[index] + devices.chain_latency(&tracks[index].chain);
                    track_arrival[index] = arrival;
                    for send in &tracks[index].sends {
                        if let Some(bus) = buses.iter().position(|bus| bus.id == send.bus_id) {
                            bus_summing_depth[bus] = bus_summing_depth[bus].max(arrival);
                        }
                    }
                    (arrival, tracks[index].output)
                }
                MixNode::Bus(index) => {
                    let arrival =
                        bus_summing_depth[index] + devices.chain_latency(&buses[index].chain);
                    bus_arrival[index] = arrival;
                    // A bus's send taps its strip where a track's does, after
                    // the chain, so it lands at the arrival the bus's own
                    // output has. The bus it lands on is later in the mix
                    // order, so its depth is still open here.
                    for send in &buses[index].sends {
                        if let Some(bus) = buses.iter().position(|bus| bus.id == send.bus_id) {
                            bus_summing_depth[bus] = bus_summing_depth[bus].max(arrival);
                        }
                    }
                    (arrival, buses[index].output)
                }
            };
            match summing_point(output, tracks, buses) {
                SummingPoint::Master => master_depth = master_depth.max(arrival),
                SummingPoint::Bus(index) => {
                    bus_summing_depth[index] = bus_summing_depth[index].max(arrival);
                }
                SummingPoint::TrackInput(index) => {
                    track_summing_depth[index] = track_summing_depth[index].max(arrival);
                }
            }
        }

        let mut clamped = clamped_devices;
        for index in 0..track_count {
            let arrival = track_arrival[index];
            let monitors_input = tracks[index].monitors_input;
            for send in tracks[index].sends.iter_mut() {
                let hold = if monitors_input {
                    0
                } else {
                    buses
                        .iter()
                        .position(|bus| bus.id == send.bus_id)
                        .map_or(0, |bus| bus_summing_depth[bus].saturating_sub(arrival))
                };
                clamped += usize::from(send.delay.set_delay(hold));
            }

            // This track's own clips start at zero, so they wait the whole
            // depth of what arrives at its input. An instrument on its chain
            // waits that depth plus the latency the chain declares ahead of
            // it, because its material joins where the signal already took
            // that latency. One summing point, so one clamp however many of
            // its lines the ceiling cut short.
            let depth = track_summing_depth[index];
            let mut input_clamped = tracks[index].source_delay.set_delay(depth);
            input_clamped |= aim_chain_generators(&tracks[index].chain, depth, devices);
            clamped += usize::from(input_clamped);

            let output = tracks[index].output;
            let hold = if monitors_input {
                0
            } else {
                hold_for(
                    output,
                    arrival,
                    tracks,
                    buses,
                    bus_summing_depth,
                    track_summing_depth,
                    master_depth,
                )
            };
            clamped += usize::from(tracks[index].output_delay.set_delay(hold));
        }
        for index in 0..bus_count {
            let arrival = bus_arrival[index];
            // Indexed rather than iterated: the bus a send lands on is looked
            // up among the very buses this send's own strip belongs to.
            for send_index in 0..buses[index].sends.len() {
                let destination = buses[index].sends[send_index].bus_id;
                let hold = buses
                    .iter()
                    .position(|bus| bus.id == destination)
                    .map_or(0, |bus| bus_summing_depth[bus].saturating_sub(arrival));
                clamped += usize::from(buses[index].sends[send_index].delay.set_delay(hold));
            }

            // A bus has no clips, so its input hold is the generators on its
            // chain and nothing else — an instrument on a bus is the same
            // contributor a track's is: its input depth plus the latency the
            // chain declares ahead of it.
            let depth = bus_summing_depth[index];
            clamped += usize::from(aim_chain_generators(&buses[index].chain, depth, devices));

            let output = buses[index].output;
            let hold = hold_for(
                output,
                arrival,
                tracks,
                buses,
                bus_summing_depth,
                track_summing_depth,
                master_depth,
            );
            clamped += usize::from(buses[index].output_delay.set_delay(hold));
        }

        let current_delayed_route = clap_aux_compensation.as_ref().and_then(|hold| hold.route);
        let mut delayed = None;
        for state in clap_aux_returns.iter_mut().flatten() {
            let route = state.route;
            state.latency_supported = false;
            let Some(track_index) = tracks
                .iter()
                .position(|track| track.id == route.source_track_id)
            else {
                continue;
            };
            let Some(bus_index) = buses.iter().position(|bus| bus.id == route.bus_id) else {
                continue;
            };
            let chain = &tracks[track_index].chain;
            let Some(generator_index) = chain
                .iter()
                .position(|entry| entry.effect_id == route.source_effect_id)
            else {
                continue;
            };
            // Only arrivals up to and including the tap matter. Latency on
            // an insert downstream of the tap is handled by the usual mix.
            let source_at_zero = track_summing_depth[track_index] == 0
                && chain[..=generator_index]
                    .iter()
                    .all(|entry| devices.device_latency(entry.effect_id) == 0);
            if !source_at_zero || state.activation_invalidated {
                continue;
            }
            let depth = bus_summing_depth[bus_index];
            if depth == 0 {
                state.latency_supported = true;
            } else if depth <= MAX_COMPENSATION_FRAMES
                && (delayed.is_none() || current_delayed_route == Some(route))
            {
                // Keep the already compensated return if another Bus needs
                // the sole hold too. Either zero-depth return still runs direct.
                delayed = Some((route, depth));
            }
        }
        if let Some(compensation) = clap_aux_compensation {
            compensation.aim(delayed);
            for state in clap_aux_returns.iter_mut().flatten() {
                state.latency_supported |= compensation.route == Some(state.route);
            }
        }

        *master_summing_depth = master_depth;
        diagnostics.state_pdc_clamped_routes(clamped);
        diagnostics.state_pdc_max_arrival(
            bus_summing_depth[..bus_count]
                .iter()
                .chain(track_summing_depth[..track_count].iter())
                .copied()
                .fold(master_depth, usize::max),
        );
    }

    pub(crate) const fn clap_aux_return_readiness(
        &self,
    ) -> [Option<(usize, ClapAuxReturnReadiness)>; 2] {
        let [first, second] = self.clap_aux_returns;
        [clap_aux_readiness(first), clap_aux_readiness(second)]
    }

    /// Fence outstanding source requests at a scheduler discontinuity.
    pub(crate) fn advance_window_playback_epoch(&mut self) {
        self.window_playback_epoch = self.window_playback_epoch.wrapping_add(1);
    }

    /// A seam at the end of a render span can be serviced before the next
    /// callback even though this callback has no samples after the seam.
    pub(crate) fn prime_windowed_clips(&mut self, block_start: u64, frames: usize, pass: LoopPass) {
        if self.windowed_clips != 0 {
            for track in self.tracks.iter_mut().filter(|track| track.owns_source) {
                track.clips.for_each_mut(|clip| {
                    clip.prime_windows(block_start, frames, pass, self.window_playback_epoch);
                });
            }
        }
    }

    /// Render one block of the timeline, summing the master output into
    /// `master_left` / `master_right`.
    ///
    /// `block_start` is the absolute timeline frame of the block's first
    /// sample, which is what makes clip starts and parameter stamps land on
    /// the sample they name rather than at a block boundary.
    ///
    /// `render_clips` is false while the transport is not playing. The
    /// playhead stands still then, so a clip under it would re-render the same
    /// span every callback — a buffer-length loop, and one its pre-fader sends
    /// would keep pumping into the buses. Every other stage still runs on a
    /// stopped transport: the device chains, the sends, the buses and the
    /// master sum drain the tails of what was already sounding, which is what
    /// a stopped transport does in any DAW.
    ///
    /// `pass` is the loop pass the block belongs to; a clip scoped to other
    /// passes ([`ClipPassScope`]) stays silent in it.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn render_on_pass(
        &mut self,
        block_start: u64,
        frames: usize,
        clip_pass: Option<LoopPass>,
        monitor: Option<MonitorInput<'_>>,
        devices: &mut impl DeviceChain,
        master_left: &mut [f32],
        master_right: &mut [f32],
    ) {
        if clip_pass.is_none() && self.windowed_clips != 0 {
            for track in &mut self.tracks {
                track.clips.for_each_mut(|clip| {
                    clip.idle_windows(self.window_playback_epoch);
                });
            }
        }
        let Self {
            tracks,
            buses,
            vcas,
            mix_order,
            detector_route,
            clap_aux_returns,
            clap_aux_compensation,
            detector_scratch,
            scratch_left,
            scratch_right,
            generator_left,
            generator_right,
            send_left,
            send_right,
            source_left,
            source_right,
            window_playback_epoch,
            diagnostics,
            ..
        } = self;

        let detector_scratch = if detector_route.is_some() {
            &mut detector_scratch[..frames]
        } else {
            &mut []
        };
        detector_scratch.fill(0.0);

        for track in tracks.iter_mut() {
            if let Some(input) = monitor.as_ref().filter(|_| track.monitors_input) {
                track.input_left[..frames].copy_from_slice(input.left);
                track.input_right[..frames].copy_from_slice(input.right);
            } else {
                track.clear_input(frames);
            }
        }
        for bus in buses.iter_mut() {
            bus.clear_input(frames);
        }

        let any_solo = any_solo_active(tracks, buses, vcas);

        for node in mix_order.iter() {
            match *node {
                MixNode::Track(index) => {
                    let left = &mut scratch_left[..frames];
                    let right = &mut scratch_right[..frames];

                    {
                        let track = &mut tracks[index];
                        left.copy_from_slice(&track.input_left[..frames]);
                        right.copy_from_slice(&track.input_right[..frames]);
                        if track.owns_source {
                            render_track_source(
                                track,
                                block_start,
                                frames,
                                clip_pass,
                                *window_playback_epoch,
                                left,
                                right,
                                &mut source_left[..frames],
                                &mut source_right[..frames],
                            );
                        }
                    }

                    let track_id = tracks[index].id;
                    let target = RouteTarget::Track(track_id);
                    let delayed = clap_aux_compensation.as_mut().and_then(|hold| {
                        hold.route
                            .filter(|route| route.source_track_id == track_id)
                            .map(|route| (hold, route))
                    });
                    // The track's send taps use this pair only after the device chain.
                    let scratch = delayed.as_ref().map(|(_, route)| {
                        let left = &mut send_left[..frames];
                        let right = &mut send_right[..frames];
                        left.fill(0.0);
                        right.fill(0.0);
                        ClapAuxScratch {
                            bus_id: route.bus_id,
                            left,
                            right,
                        }
                    });
                    let auxiliary =
                        clap_aux_destinations(clap_aux_returns, buses, track_id, frames, scratch);
                    run_device_chain(
                        &tracks[index].chain,
                        devices,
                        frames,
                        GeneratorMix {
                            scratch_left: &mut generator_left[..frames],
                            scratch_right: &mut generator_right[..frames],
                            left,
                            right,
                        },
                        detector_route
                            .filter(|route| route.target == target)
                            .map(|route| (route, &*detector_scratch)),
                        auxiliary,
                    );
                    if let Some((hold, route)) = delayed {
                        hold.sum_into_bus(
                            route,
                            clap_aux_returns,
                            buses,
                            &mut send_left[..frames],
                            &mut send_right[..frames],
                        );
                    }

                    let solo_engaged = strip_is_solo_gated(
                        tracks[index].solo_safe,
                        tracks[index].solo_gated,
                        tracks[index].soloed,
                        tracks[index].vca_id,
                        tracks[index].output,
                        any_solo,
                        tracks,
                        buses,
                        vcas,
                    );
                    let vca_state = vca_render_state(tracks[index].vca_id, vcas);
                    {
                        let track = &mut tracks[index];
                        // Solo-in-place, ahead of both send taps. Placed with the mute
                        // instead, every track the engineer is not listening to would
                        // go on feeding its pre-fader send into the return buses. See
                        // `TimelineTrack`. The gate declicks rather than stepping:
                        // the send sees the glide, exactly as the web engine's
                        // `preFaderTap` does.
                        track.solo_gate.run(solo_engaged, left, right);
                        run_sends(
                            &mut track.sends,
                            SendTap::PreFader,
                            buses,
                            block_start,
                            frames,
                            left,
                            right,
                            &mut send_left[..frames],
                            &mut send_right[..frames],
                            diagnostics,
                        );
                        apply_gain(
                            &mut track.gain,
                            block_start,
                            frames,
                            left,
                            right,
                            diagnostics,
                        );
                        if let Some((vca_gain, _)) = vca_state {
                            apply_vca_gain(vca_gain, block_start, frames, left, right);
                        }
                        let effective_muted =
                            track.muted || vca_state.is_some_and(|(_, vca_muted)| vca_muted);
                        track.mute_gate.run(effective_muted, left, right);
                        apply_pan(
                            &mut track.pan,
                            block_start,
                            frames,
                            left,
                            right,
                            diagnostics,
                        );
                        run_sends(
                            &mut track.sends,
                            SendTap::PostFader,
                            buses,
                            block_start,
                            frames,
                            left,
                            right,
                            &mut send_left[..frames],
                            &mut send_right[..frames],
                            diagnostics,
                        );
                        // Last on the strip, after the post-fader tap: the
                        // sends carry their own compensation, and only what
                        // leaves for the summing point is held back here.
                        //
                        // Run on every block this strip renders, whether or
                        // not it holds: nothing above skips the line — mute
                        // and solo hand it silence or the glide toward it,
                        // never nothing — so the ring keeps pace with the
                        // strip.
                        if let Some(route) = detector_route.filter(|route| route.source == target) {
                            route.tap(left, right, detector_scratch);
                        }
                        // Meter the strip before its output route delay so the
                        // track meter matches the Web Audio tap point while the
                        // master meter continues reading after all route delays.
                        // Folded into this callback's running peak rather than
                        // replacing it, because a callback can render this track
                        // over several chunks.
                        track.callback_peak = track.callback_peak.max(pair_peak(left, right));
                        track.output_delay.run(left, right, frames);
                    }

                    route_sum(
                        tracks[index].output,
                        tracks,
                        buses,
                        frames,
                        left,
                        right,
                        master_left,
                        master_right,
                    );
                }
                MixNode::Bus(index) => {
                    let left = &mut scratch_left[..frames];
                    let right = &mut scratch_right[..frames];

                    {
                        let bus = &mut buses[index];
                        left.copy_from_slice(&bus.input_left[..frames]);
                        right.copy_from_slice(&bus.input_right[..frames]);
                    }

                    // The bus's inserts run over its summed input and ahead of its
                    // fader, which is where a track's chain sits on its own strip.
                    let target = RouteTarget::Bus(buses[index].id);
                    run_device_chain(
                        &buses[index].chain,
                        devices,
                        frames,
                        GeneratorMix {
                            scratch_left: &mut generator_left[..frames],
                            scratch_right: &mut generator_right[..frames],
                            left,
                            right,
                        },
                        detector_route
                            .filter(|route| route.target == target)
                            .map(|route| (route, &*detector_scratch)),
                        None,
                    );

                    // Solo-in-place, ahead of both send taps, matching the
                    // track law. The gate declicks like a track's.
                    let solo_engaged = strip_is_solo_gated(
                        buses[index].solo_safe,
                        buses[index].solo_gated,
                        buses[index].soloed,
                        buses[index].vca_id,
                        buses[index].output,
                        any_solo,
                        tracks,
                        buses,
                        vcas,
                    );
                    let vca_state = vca_render_state(buses[index].vca_id, vcas);
                    buses[index].solo_gate.run(solo_engaged, left, right);

                    // The sends land on other buses in this same slice, so
                    // they are held apart from it while they run. Taking a
                    // `Vec` leaves an empty one in its place and putting it
                    // back frees nothing, so the swap neither allocates nor
                    // deallocates on the callback.
                    let mut sends = std::mem::take(&mut buses[index].sends);
                    run_sends(
                        &mut sends,
                        SendTap::PreFader,
                        buses,
                        block_start,
                        frames,
                        left,
                        right,
                        &mut send_left[..frames],
                        &mut send_right[..frames],
                        diagnostics,
                    );
                    {
                        let bus = &mut buses[index];
                        apply_gain(&mut bus.gain, block_start, frames, left, right, diagnostics);
                        if let Some((vca_gain, _)) = vca_state {
                            apply_vca_gain(vca_gain, block_start, frames, left, right);
                        }
                        let effective_muted =
                            bus.muted || vca_state.is_some_and(|(_, vca_muted)| vca_muted);
                        bus.mute_gate.run(effective_muted, left, right);
                        apply_pan(&mut bus.pan, block_start, frames, left, right, diagnostics);
                    }
                    run_sends(
                        &mut sends,
                        SendTap::PostFader,
                        buses,
                        block_start,
                        frames,
                        left,
                        right,
                        &mut send_left[..frames],
                        &mut send_right[..frames],
                        diagnostics,
                    );
                    buses[index].sends = sends;

                    // Run on every block this bus renders, for the reason a
                    // track's output line is: mute and solo hand the line
                    // silence or the glide toward it, never nothing, so
                    // nothing above skips the line.
                    if let Some(route) = detector_route.filter(|route| route.source == target) {
                        route.tap(left, right, detector_scratch);
                    }
                    buses[index].output_delay.run(left, right, frames);

                    route_sum(
                        buses[index].output,
                        tracks,
                        buses,
                        frames,
                        left,
                        right,
                        master_left,
                        master_right,
                    );
                }
            }
        }

        if frames > 0 {
            for vca in vcas.iter_mut() {
                if vca.gain.block_constant(block_start, frames).is_none() {
                    for index in 0..frames {
                        let _ = vca.gain.value_at(block_start + index as u64, diagnostics);
                    }
                }
            }
        }
    }

    /// A block on the entry pass, which is every block of a session that
    /// does not loop.
    #[cfg(test)]
    pub(crate) fn render(
        &mut self,
        block_start: u64,
        frames: usize,
        render_clips: bool,
        devices: &mut impl DeviceChain,
        master_left: &mut [f32],
        master_right: &mut [f32],
    ) {
        self.render_on_pass(
            block_start,
            frames,
            render_clips.then_some(LoopPass::Entry),
            None,
            devices,
            master_left,
            master_right,
        );
    }

    /// Aim the master fader at a new level, which it approaches from wherever
    /// it stands. Nothing here is stamped, so nothing the transport does to the
    /// playhead reaches it.
    pub(crate) fn set_master_fader_target(&mut self, target: f32, smoothing: f32) {
        self.master_fader.set_target(target, smoothing);
    }

    /// Apply the master stage, the last stage of the strip, after the master
    /// insert chain has run: the automation lane's gain, then the fader over
    /// it. The two are separate levels on one signal — the arrangement's master
    /// curve, and where the hand left the fader — so they multiply.
    pub(crate) fn apply_master_gain(
        &mut self,
        block_start: u64,
        frames: usize,
        left: &mut [f32],
        right: &mut [f32],
    ) {
        apply_gain(
            &mut self.master_gain,
            block_start,
            frames,
            &mut left[..frames],
            &mut right[..frames],
            &mut self.diagnostics,
        );
        apply_master_fader(
            &mut self.master_fader,
            frames,
            &mut left[..frames],
            &mut right[..frames],
        );
    }

    /// Hold and publish every track's own strip peak, in the tracks'
    /// registration order, and hand back how many `out` now holds.
    ///
    /// That order carries no meaning of its own: it walks `self.tracks`
    /// rather than `mix_order`, so a caller looks a strip up by its
    /// `track_id` rather than by position.
    ///
    /// Each track accumulated its own callback peak across every chunk
    /// [`Self::render`] rendered this callback (see [`TimelineTrack`]'s
    /// `callback_peak`), exactly as the master's callback peak spans chunks
    /// in `audio_thread.rs`. That accumulator is reset here, once per
    /// callback, so the next callback starts from silence rather than
    /// carrying a stale peak forward.
    pub(crate) fn publish_strip_peaks(
        &mut self,
        frames: u64,
        hold_frames: u64,
        out: &mut [StripPeak; MAX_TIMELINE_TRACKS],
    ) -> usize {
        let mut count = 0;
        for track in self.tracks.iter_mut() {
            let peak = track.meter.hold(track.callback_peak, frames, hold_frames);
            track.callback_peak = 0.0;
            out[count] = StripPeak {
                track_id: track.id,
                peak,
            };
            count += 1;
        }
        count
    }
}

impl Default for TimelineGraph {
    fn default() -> Self {
        Self::new()
    }
}

/// Multiply the master fader into one span.
///
/// A settled fader is one number for the whole span, which is the common case:
/// the fader only moves while a hand is on it. A moving one is walked sample by
/// sample and takes no frame, because where it stands is a function of how many
/// samples it has passed rather than of the position those samples play at.
fn apply_master_fader(fader: &mut MasterFader, frames: usize, left: &mut [f32], right: &mut [f32]) {
    if fader.settled() {
        let level = fader.value;
        if level == 1.0 {
            return;
        }
        for index in 0..frames {
            left[index] *= level;
            right[index] *= level;
        }
        return;
    }

    for index in 0..frames {
        let level = fader.next();
        left[index] *= level;
        right[index] *= level;
    }
}

/// The loudest sample either channel of a rendered pair holds.
///
/// Runs inside the audio deadline: one fold over slices the caller already
/// borrowed, no allocation and no branch on data. The same shape as
/// `audio_thread.rs`'s `block_peak`, kept separate because that one folds one
/// interleaved device buffer and this one folds a still-split stereo pair.
fn pair_peak(left: &[f32], right: &[f32]) -> f32 {
    let left_peak = left
        .iter()
        .fold(0.0f32, |peak, sample| peak.max(sample.abs()));
    right
        .iter()
        .fold(left_peak, |peak, sample| peak.max(sample.abs()))
}

/// Lay a track's own clips over what other strips have already summed into its
/// input.
///
/// A route landing on this track's input arrives at that input's compensated
/// depth, while a clip on this track starts at zero, so the clips are held back
/// to meet it. They are staged apart from the input for exactly that reason:
/// what the input carries is aligned already, and running the hold over the
/// pair would delay every contributor a second time — and with them the live
/// input monitored through this track, which is the one signal that must not
/// wait.
///
/// The staging happens on every block, at zero hold and with no clip to render
/// alike, because the line is written on every block this strip renders: a
/// source line skipped while it holds nothing would freeze, and the next hold
/// it is aimed at would replay the passage it froze in.
#[allow(clippy::too_many_arguments)]
fn render_track_source(
    track: &mut TimelineTrack,
    block_start: u64,
    frames: usize,
    clip_pass: Option<LoopPass>,
    window_playback_epoch: u64,
    left: &mut [f32],
    right: &mut [f32],
    source_left: &mut [f32],
    source_right: &mut [f32],
) {
    // Staged over silence, and staged even on a stopped transport: the line
    // has to keep running for the material still inside it to come out, which
    // is what the rest of the strip does with its tails.
    source_left.fill(0.0);
    source_right.fill(0.0);
    if let Some(pass) = clip_pass {
        track.clips.for_each_mut(|clip| {
            clip.render_on_span(
                block_start,
                frames,
                pass,
                window_playback_epoch,
                source_left,
                source_right,
            );
        });
    }
    track.source_delay.run(source_left, source_right, frames);
    sum_into(left, source_left);
    sum_into(right, source_right);
}

struct ClapAuxScratch<'a> {
    bus_id: usize,
    left: &'a mut [f32],
    right: &'a mut [f32],
}

fn clap_aux_destinations<'a>(
    returns: &'a mut [Option<ActiveClapAuxReturn>; 2],
    buses: &'a mut [Box<TimelineBus>],
    track_id: usize,
    frames: usize,
    mut scratch: Option<ClapAuxScratch<'a>>,
) -> Option<(usize, ClapAuxOutputs<'a>)> {
    let mut pending = returns.each_mut().map(|state| {
        state.as_mut().filter(|state| {
            state.route.source_track_id == track_id && !state.activation_invalidated
        })
    });
    let effect_id = pending.iter().flatten().next()?.route.source_effect_id;
    let mut outputs = [None, None];
    // Each Bus appears once in this traversal, so the output slices cannot alias.
    for bus in buses {
        if let Some(index) = pending.iter().position(|state| {
            state
                .as_ref()
                .is_some_and(|state| state.route.bus_id == bus.id)
        }) {
            if let Some(state) = pending[index].take() {
                let (left, right) = match scratch.take_if(|scratch| scratch.bus_id == bus.id) {
                    Some(scratch) => (scratch.left, scratch.right),
                    None => (
                        &mut bus.input_left[..frames],
                        &mut bus.input_right[..frames],
                    ),
                };
                outputs[index] = Some(ClapAuxOutput {
                    layout: state.route.layout,
                    channels: state.route.channels,
                    mix_enabled: state.latency_supported,
                    activation_invalidated: &mut state.activation_invalidated,
                    left,
                    right,
                });
            }
        }
    }
    Some((effect_id, outputs))
}

/// Run one strip's device chain over the signal in `left` / `right`.
///
/// An effect transforms the signal in place. A generator has no audio input, so
/// it is run over a cleared scratch pair and summed in: the signal reaching the
/// chain at that point survives, and everything after the generator processes
/// the sum. That is the fan-in the app's `rebuildChain` builds — every previous
/// output stays connected and the generator's output joins them — and it is the
/// only way a chain can hold an instrument without the instrument erasing
/// whatever the strip already carried.
///
/// A generator is handed the chain signal too, because a latent instrument
/// delays what passes through it: its events come out as late as it declares,
/// so the strip's own material has to leave the device that late as well. That
/// is what makes the summed declared latency of a chain the arrival its strip
/// really has.
fn run_device_chain(
    chain: &[ChainEntry],
    devices: &mut impl DeviceChain,
    frames: usize,
    GeneratorMix {
        scratch_left,
        scratch_right,
        left,
        right,
    }: GeneratorMix<'_>,
    detector: Option<(DetectorRoute, &[f32])>,
    mut auxiliary: Option<(usize, ClapAuxOutputs<'_>)>,
) {
    for entry in chain {
        match entry.kind {
            DeviceKind::Effect => {
                let detector = detector
                    .filter(|(route, _)| route.effect_id == entry.effect_id)
                    .map(|(route, samples)| DetectorInput {
                        binding: route.port.binding(),
                        samples,
                    });
                devices.run_device(entry.effect_id, left, right, frames, detector);
            }
            DeviceKind::Generator => {
                scratch_left.fill(0.0);
                scratch_right.fill(0.0);
                let auxiliary = if auxiliary
                    .as_ref()
                    .is_some_and(|(effect_id, _)| *effect_id == entry.effect_id)
                {
                    auxiliary
                        .take()
                        .map(|(_, output)| output)
                        .unwrap_or_default()
                } else {
                    [None, None]
                };
                devices.run_generator(
                    entry.effect_id,
                    GeneratorMix {
                        scratch_left: &mut *scratch_left,
                        scratch_right: &mut *scratch_right,
                        left: &mut *left,
                        right: &mut *right,
                    },
                    frames,
                    auxiliary,
                );
                sum_into(left, scratch_left);
                sum_into(right, scratch_right);
            }
        }
    }
}

/// Aim every generator on one chain at the input its strip sums at, and answer
/// whether the ceiling cut any of those holds short.
///
/// [`run_device_chain`] sums a generator's material at that generator's own
/// index, so what it joins there has already taken the latency every effect
/// ahead of it declares. The hold is therefore that prefix on top of the
/// input's depth: aimed at the depth alone, an instrument spliced behind a
/// latent device would lead the routed-in material it was placed to meet by
/// exactly the latency standing in front of it. Every entry ahead contributes,
/// generators included — a latent instrument holds the signal passing through
/// it like any other device, so one standing in front of another puts its
/// declared latency between that one and the strip's input.
fn aim_chain_generators(
    chain: &[ChainEntry],
    depth: usize,
    devices: &mut impl CompensationDevices,
) -> bool {
    let mut clamped = false;
    let mut prefix = 0;
    for entry in chain {
        if entry.kind == DeviceKind::Generator {
            clamped |= devices.aim_generator(entry.effect_id, depth + prefix);
        }
        prefix += devices.device_latency(entry.effect_id);
    }
    clamped
}

/// Where one route's audio is summed with everything else arriving there.
enum SummingPoint {
    Master,
    /// The named bus's input, by index.
    Bus(usize),
    /// The named track's input, by index. A track fed by other strips is a
    /// group, and its input sums exactly as a bus's does; the track's own clips
    /// are held back to meet what lands there.
    TrackInput(usize),
}

/// Resolve a route target the way [`route_sum`] resolves it, so compensation
/// is computed for the point the audio actually lands on: a target naming no
/// live node falls back to the master sum there, and must fall back here too.
fn summing_point(
    target: RouteTarget,
    tracks: &[Box<TimelineTrack>],
    buses: &[Box<TimelineBus>],
) -> SummingPoint {
    match target {
        RouteTarget::Master => SummingPoint::Master,
        RouteTarget::Track(id) => tracks
            .iter()
            .position(|track| track.id == id)
            .map_or(SummingPoint::Master, SummingPoint::TrackInput),
        RouteTarget::Bus(id) => buses
            .iter()
            .position(|bus| bus.id == id)
            .map_or(SummingPoint::Master, SummingPoint::Bus),
    }
}

/// Frames a contributor arriving at `arrival` must be held back so it meets
/// the rest of `target`'s sources.
#[allow(clippy::too_many_arguments)]
fn hold_for(
    target: RouteTarget,
    arrival: usize,
    tracks: &[Box<TimelineTrack>],
    buses: &[Box<TimelineBus>],
    bus_summing_depth: &[usize],
    track_summing_depth: &[usize],
    master_depth: usize,
) -> usize {
    match summing_point(target, tracks, buses) {
        SummingPoint::Master => master_depth.saturating_sub(arrival),
        SummingPoint::Bus(index) => bus_summing_depth[index].saturating_sub(arrival),
        SummingPoint::TrackInput(index) => track_summing_depth[index].saturating_sub(arrival),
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

#[allow(clippy::too_many_arguments)]
fn route_sum(
    target: RouteTarget,
    tracks: &mut [Box<TimelineTrack>],
    buses: &mut [Box<TimelineBus>],
    frames: usize,
    left: &[f32],
    right: &[f32],
    master_left: &mut [f32],
    master_right: &mut [f32],
) {
    match target {
        RouteTarget::Track(target_id) => {
            match tracks.iter_mut().find(|track| track.id == target_id) {
                Some(destination) => {
                    sum_into(&mut destination.input_left[..frames], left);
                    sum_into(&mut destination.input_right[..frames], right);
                }
                None => {
                    sum_into(&mut master_left[..frames], left);
                    sum_into(&mut master_right[..frames], right);
                }
            }
        }
        RouteTarget::Bus(target_id) => match buses.iter_mut().find(|bus| bus.id == target_id) {
            Some(destination) => {
                sum_into(&mut destination.input_left[..frames], left);
                sum_into(&mut destination.input_right[..frames], right);
            }
            None => {
                sum_into(&mut master_left[..frames], left);
                sum_into(&mut master_right[..frames], right);
            }
        },
        RouteTarget::Master => {
            sum_into(&mut master_left[..frames], left);
            sum_into(&mut master_right[..frames], right);
        }
    }
}

fn sum_into(destination: &mut [f32], source: &[f32]) {
    for (out, sample) in destination.iter_mut().zip(source.iter()) {
        *out += *sample;
    }
}

/// Sum one strip's sends at `tap` into the buses they land on.
///
/// `send_left` / `send_right` are the graph's scratch pair: a send that carries
/// compensation delays its own copy of the tapped signal, which the strip still
/// needs unchanged for everything downstream of the tap.
#[allow(clippy::too_many_arguments)]
fn run_sends(
    sends: &mut [StripSend],
    tap: SendTap,
    buses: &mut [Box<TimelineBus>],
    block_start: u64,
    frames: usize,
    left: &[f32],
    right: &[f32],
    send_left: &mut [f32],
    send_right: &mut [f32],
    diagnostics: &mut TimelineRtDiagnostics,
) {
    for send in sends.iter_mut() {
        if send.tap != tap {
            continue;
        }

        // Ahead of every reason this send might contribute nothing this block:
        // a bus that was removed or never added, and a level that leaves zero,
        // both `continue` below. The line has to see every frame of the tap or
        // its content stops matching the time it is asked for, and the send
        // would then read audio from whenever it last ran.
        //
        // The copy into the scratch pair is unconditional, because the line
        // runs in place and the strip still needs the tapped block unchanged
        // for everything downstream of the tap. Copying only while the send
        // holds would put a second branch on the hold here, beside the one
        // `run` already owns; one block copy per send is what keeps that
        // decision in a single place.
        send_left.copy_from_slice(&left[..frames]);
        send_right.copy_from_slice(&right[..frames]);
        send.delay.run(send_left, send_right, frames);
        let (left, right) = (&send_left[..frames], &send_right[..frames]);

        let Some(bus) = buses.iter_mut().find(|bus| bus.id == send.bus_id) else {
            // A send is the one command whose target is resolved at render
            // time, so a bus that was removed or never added can only be
            // reported from here. Latching it counts the send going dead once
            // instead of once every callback for as long as it stays dead.
            if !send.bus_missing {
                send.bus_missing = true;
                diagnostics.record_unresolved_send_bus();
            }
            continue;
        };
        send.bus_missing = false;

        if let Some(level) = send.level.block_constant(block_start, frames) {
            if level == 0.0 {
                continue;
            }
            for index in 0..frames {
                bus.input_left[index] += left[index] * level;
                bus.input_right[index] += right[index] * level;
            }
            continue;
        }

        for index in 0..frames {
            let level = send.level.value_at(block_start + index as u64, diagnostics);
            bus.input_left[index] += left[index] * level;
            bus.input_right[index] += right[index] * level;
        }
    }
}

fn apply_gain(
    gain: &mut RampedParam,
    block_start: u64,
    frames: usize,
    left: &mut [f32],
    right: &mut [f32],
    diagnostics: &mut TimelineRtDiagnostics,
) {
    if let Some(value) = gain.block_constant(block_start, frames) {
        if value == 1.0 {
            return;
        }
        for index in 0..frames {
            left[index] *= value;
            right[index] *= value;
        }
        return;
    }

    for index in 0..frames {
        let value = gain.value_at(block_start + index as u64, diagnostics);
        left[index] *= value;
        right[index] *= value;
    }
}

fn any_solo_active(
    tracks: &[Box<TimelineTrack>],
    buses: &[Box<TimelineBus>],
    vcas: &[TimelineVca],
) -> bool {
    vcas.iter().any(|vca| vca.soloed)
        || tracks.iter().any(|track| track.soloed)
        || buses.iter().any(|bus| bus.soloed)
}

fn vca_render_state(vca_id: Option<usize>, vcas: &[TimelineVca]) -> Option<(&RampedParam, bool)> {
    let id = vca_id?;
    let vca = vcas.iter().find(|vca| vca.id == id)?;
    Some((&vca.gain, vca.muted))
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
/// per `applySoloLogic.ts`, and for legacy external SIP gating), while `solo_safe`
/// protects against native/VCA solo cascades.
#[allow(clippy::too_many_arguments)]
fn strip_is_solo_gated(
    solo_safe: bool,
    explicit_solo_gated: bool,
    strip_soloed: bool,
    vca_id: Option<usize>,
    output: RouteTarget,
    any_solo: bool,
    tracks: &[Box<TimelineTrack>],
    buses: &[Box<TimelineBus>],
    vcas: &[TimelineVca],
) -> bool {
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

fn apply_vca_gain(
    gain: &RampedParam,
    block_start: u64,
    frames: usize,
    left: &mut [f32],
    right: &mut [f32],
) {
    if let Some(value) = gain.block_constant(block_start, frames) {
        if value == 1.0 {
            return;
        }
        for index in 0..frames {
            left[index] *= value;
            right[index] *= value;
        }
        return;
    }

    let mut ramping = *gain;
    let mut scratch_diagnostics = TimelineRtDiagnostics::new();
    for index in 0..frames {
        let value = ramping.value_at(block_start + index as u64, &mut scratch_diagnostics);
        left[index] *= value;
        right[index] *= value;
    }
}

fn apply_pan(
    pan: &mut RampedParam,
    block_start: u64,
    frames: usize,
    left: &mut [f32],
    right: &mut [f32],
    diagnostics: &mut TimelineRtDiagnostics,
) {
    if let Some(value) = pan.block_constant(block_start, frames) {
        if value == 0.0 {
            return;
        }
        let gains = stereo_pan_gains(value);
        for index in 0..frames {
            let (out_left, out_right) = pan_frame(gains, left[index], right[index]);
            left[index] = out_left;
            right[index] = out_right;
        }
        return;
    }

    for index in 0..frames {
        let value = pan.value_at(block_start + index as u64, diagnostics);
        let gains = stereo_pan_gains(value);
        let (out_left, out_right) = pan_frame(gains, left[index], right[index]);
        left[index] = out_left;
        right[index] = out_right;
    }
}

/// The stereo panning rule of Web Audio's `StereoPannerNode` for a stereo
/// input, which is the law the app's own strip already pans by: one side is
/// folded into the other along a quarter-sine curve, so a hard pan keeps the
/// far channel's material rather than discarding it.
///
/// A centred pan is an exact identity. The general formula would multiply the
/// opposite channel by `cos(pi/2)`, which is not exactly zero in `f32`, and a
/// default pan must not colour a mix at all.
#[inline]
fn stereo_pan_gains(pan: f32) -> (f32, f32, f32, f32) {
    let pan = pan.clamp(-1.0, 1.0);
    if pan == 0.0 {
        return (1.0, 0.0, 0.0, 1.0);
    }

    if pan < 0.0 {
        let angle = (pan + 1.0) * std::f32::consts::FRAC_PI_2;
        (1.0, angle.cos(), 0.0, angle.sin())
    } else {
        let angle = pan * std::f32::consts::FRAC_PI_2;
        (angle.cos(), 0.0, angle.sin(), 1.0)
    }
}

#[inline]
fn pan_frame(gains: (f32, f32, f32, f32), left: f32, right: f32) -> (f32, f32) {
    let (left_from_left, left_from_right, right_from_left, right_from_right) = gains;
    (
        left * left_from_left + right * left_from_right,
        left * right_from_left + right * right_from_right,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A graph with no devices to run, for the render paths that are about
    /// routing rather than about what a chain does to the signal.
    struct NoDevices;

    impl DeviceChain for NoDevices {
        fn run_device(
            &mut self,
            _effect_id: usize,
            _left: &mut [f32],
            _right: &mut [f32],
            _frames: usize,
            _detector: Option<DetectorInput<'_>>,
        ) {
        }

        fn run_generator(
            &mut self,
            _effect_id: usize,
            _mix: GeneratorMix<'_>,
            _frames: usize,
            _auxiliary: ClapAuxOutputs<'_>,
        ) {
        }
    }

    #[test]
    fn a_vacated_graph_can_render_without_detector_scratch() {
        let mut graph = TimelineGraph::vacated();
        let mut left = [0.25; 4];
        let mut right = [-0.5; 4];
        graph.render(0, 4, false, &mut NoDevices, &mut left, &mut right);
        assert_eq!(left, [0.25; 4]);
        assert_eq!(right, [-0.5; 4]);
    }

    /// Runs one scaling effect and one generator that emits a constant,
    /// addressed by id, so a chain's arithmetic is readable from the mix.
    struct TestDevices {
        scaler_id: usize,
        factor: f32,
        generator_id: usize,
        emits: f32,
    }

    impl DeviceChain for TestDevices {
        fn run_device(
            &mut self,
            effect_id: usize,
            left: &mut [f32],
            right: &mut [f32],
            frames: usize,
            _detector: Option<DetectorInput<'_>>,
        ) {
            if effect_id != self.scaler_id {
                return;
            }
            for index in 0..frames {
                left[index] *= self.factor;
                right[index] *= self.factor;
            }
        }

        fn run_generator(
            &mut self,
            effect_id: usize,
            GeneratorMix {
                scratch_left,
                scratch_right,
                ..
            }: GeneratorMix<'_>,
            frames: usize,
            _auxiliary: ClapAuxOutputs<'_>,
        ) {
            if effect_id != self.generator_id {
                return;
            }
            // A generator ignores whatever reached it and emits its own
            // material, which is exactly why running one in place would
            // erase the strip's signal. These fixtures declare no latency,
            // so nothing here holds the signal passing through.
            for index in 0..frames {
                scratch_left[index] = self.emits;
                scratch_right[index] = self.emits;
            }
        }
    }

    const CUT_PARENT_FRAMES: u64 = 800;
    /// Drawn fades of 400 frames at each end of an 800-frame parent.
    const DRAWN_FADES: ClipFade = ClipFade {
        fade_in_frames: Some(400),
        fade_out_frames: Some(400),
        micro_fade_frames: 0,
    };

    /// The frames a window of a constant parent prints, past its own end.
    fn print_window(
        fade: ClipFade,
        parent_offset: u64,
        window_length: u64,
        closing_fade_frames: u64,
    ) -> Vec<f32> {
        let clip = TimelineClip::new(
            9,
            vec![0.5; CUT_PARENT_FRAMES as usize].into(),
            [].into(),
            placement(0, 0, window_length),
            ClipPlayback {
                gain: 1.0,
                fade,
                playback_rate: 1.0,
            },
        )
        .with_window(ClipWindow {
            parent_offset,
            parent_length: CUT_PARENT_FRAMES,
            closing_fade_frames,
        })
        .expect("the window sits inside its parent");
        let mut left = vec![0.0; CUT_PARENT_FRAMES as usize];
        let mut right = vec![0.0; CUT_PARENT_FRAMES as usize];
        clip.render_into(0, CUT_PARENT_FRAMES as usize, &mut left, &mut right);
        assert_eq!(left, right);
        left
    }

    /// `cut` sounds `parent`'s frames until the last `closing` of its
    /// `length`, ramps them to zero over those, and is silent after.
    fn assert_closes(cut: &[f32], parent: &[f32], length: usize, closing: usize) {
        let ramp_start = length - closing;
        assert_eq!(cut[..ramp_start], parent[..ramp_start]);
        for frame in ramp_start..length {
            let expected = parent[frame] * (length - frame) as f32 / closing as f32;
            assert!(
                (cut[frame] - expected).abs() < 1e-7,
                "frame {frame}: {} against {expected}",
                cut[frame]
            );
        }
        assert!(cut[length..].iter().all(|sample| *sample == 0.0));
    }

    #[test]
    fn a_closing_fade_leaves_the_drawn_fades_of_the_parent_until_it_begins() {
        let parent = print_window(DRAWN_FADES, 0, CUT_PARENT_FRAMES, 0);
        assert_eq!((parent[200], parent[400], parent[600]), (0.25, 0.5, 0.25));
        // Inside the drawn fade-out, inside the drawn fade-in, and late in
        // the fade-out.
        for length in [600, 300, 700] {
            let cut = print_window(DRAWN_FADES, 0, length as u64, 144);
            assert_closes(&cut, &parent, length, 144);
            assert!(cut[length - 1] < 0.005, "{length}: {}", cut[length - 1]);
        }
    }

    #[test]
    fn a_closing_fade_closes_a_clip_with_no_fades_of_its_own() {
        let parent = print_window(ClipFade::NONE, 0, CUT_PARENT_FRAMES, 0);

        let cut = print_window(ClipFade::NONE, 0, 600, 144);

        assert_eq!(cut[455], 0.5);
        assert_closes(&cut, &parent, 600, 144);
    }

    #[test]
    fn a_closing_fade_longer_than_its_window_is_held_to_the_window() {
        let parent = print_window(ClipFade::NONE, 0, CUT_PARENT_FRAMES, 0);

        let cut = print_window(ClipFade::NONE, 0, 96, 144);

        assert_eq!(cut[0], 0.5);
        assert_closes(&cut, &parent, 96, 96);
    }

    #[test]
    fn a_closing_fade_ends_at_the_windows_end_wherever_the_window_starts_in_its_parent() {
        let cut = print_window(ClipFade::NONE, 100, 500, 50);

        assert_eq!(cut[449], 0.5);
        assert_eq!(cut[475], 0.25);
        assert_eq!(cut[500], 0.0);
    }

    #[test]
    fn a_window_without_a_closing_fade_sounds_the_parents_frames_unchanged() {
        let parent = print_window(DRAWN_FADES, 0, CUT_PARENT_FRAMES, 0);

        let cut = print_window(DRAWN_FADES, 0, 600, 0);

        assert_eq!(cut[..600], parent[..600]);
        assert!(cut[600..].iter().all(|sample| *sample == 0.0));
    }

    fn placement(start_frame: u64, source_offset_frames: u64, length_frames: u64) -> ClipPlacement {
        ClipPlacement {
            start_frame,
            source_offset_frames,
            length_frames,
        }
    }

    fn ramp(at_frame: u64, duration_frames: u32, value: f32, shape: RampShape) -> AutomationEvent {
        AutomationEvent {
            at_frame,
            duration_frames,
            value,
            shape,
        }
    }

    fn effect(effect_id: usize) -> ChainEntry {
        ChainEntry {
            effect_id,
            kind: DeviceKind::Effect,
        }
    }

    fn generator(effect_id: usize) -> ChainEntry {
        ChainEntry {
            effect_id,
            kind: DeviceKind::Generator,
        }
    }

    fn chain_ids(chain: &[ChainEntry]) -> Vec<usize> {
        chain.iter().map(|entry| entry.effect_id).collect()
    }

    /// Walk a parameter frame by frame the way `apply_gain` does, so the
    /// values asserted are the ones a block would multiply by.
    fn walk(
        param: &mut RampedParam,
        frames: u64,
        diagnostics: &mut TimelineRtDiagnostics,
    ) -> Vec<f32> {
        (0..frames)
            .map(|frame| param.value_at(frame, diagnostics))
            .collect()
    }

    #[test]
    fn a_linear_ramp_interpolates_frame_by_frame_between_its_endpoints() {
        let mut diagnostics = TimelineRtDiagnostics::new();
        let mut param = RampedParam::new(1.0);
        param.schedule(ramp(0, 4, 0.0, RampShape::Linear));

        assert_eq!(
            walk(&mut param, 6, &mut diagnostics),
            vec![1.0, 0.75, 0.5, 0.25, 0.0, 0.0]
        );
    }

    #[test]
    fn an_exponential_ramp_moves_at_a_constant_ratio_between_its_endpoints() {
        let mut diagnostics = TimelineRtDiagnostics::new();
        let mut param = RampedParam::new(1.0);
        param.schedule(ramp(0, 4, 0.25, RampShape::Exponential));

        // 1.0 -> 0.25 is two halvings, so the ramp's midpoint is the geometric
        // mean 0.5 rather than the arithmetic 0.625 a linear ramp would land
        // on. That difference is the whole reason a fader wants this shape.
        let values = walk(&mut param, 5, &mut diagnostics);
        let expected = [1.0, 0.25_f32.powf(0.25), 0.5, 0.25_f32.powf(0.75), 0.25];
        for (index, (value, want)) in values.iter().zip(expected.iter()).enumerate() {
            assert!(
                (value - want).abs() < 1e-6,
                "frame {index}: {value} should be {want}"
            );
        }
        assert!((values[2] - 0.5).abs() < 1e-6);
        assert_eq!(diagnostics.snapshot().exponential_ramp_fallbacks, 0);
    }

    #[test]
    fn an_exponential_ramp_onto_zero_falls_back_to_linear_and_says_so() {
        let mut diagnostics = TimelineRtDiagnostics::new();
        let mut param = RampedParam::new(1.0);
        param.schedule(ramp(0, 4, 0.0, RampShape::Exponential));

        // A constant-ratio ramp cannot reach zero. Running it anyway produces
        // NaN, so the parameter runs the linear ramp and records the
        // substitution rather than emitting a silent fault into the mix.
        assert_eq!(
            walk(&mut param, 4, &mut diagnostics),
            vec![1.0, 0.75, 0.5, 0.25]
        );
        assert_eq!(diagnostics.snapshot().exponential_ramp_fallbacks, 1);
    }

    #[test]
    fn a_stamp_the_playhead_has_already_passed_resolves_to_the_ramps_end_state() {
        let mut diagnostics = TimelineRtDiagnostics::new();
        let mut param = RampedParam::new(1.0);
        param.schedule(ramp(10, 4, 0.5, RampShape::Linear));

        assert_eq!(param.value_at(100, &mut diagnostics), 0.5);
    }

    #[test]
    fn events_land_in_timeline_order_however_they_arrive() {
        let mut diagnostics = TimelineRtDiagnostics::new();
        let mut param = RampedParam::new(0.0);
        // Queued newest-stamp-first: the stamp is authoritative, not the
        // arrival order, or the same command stream would render differently
        // depending on how the control thread batched it.
        param.schedule(ramp(4, 0, 0.75, RampShape::Step));
        param.schedule(ramp(2, 0, 0.5, RampShape::Step));

        assert_eq!(
            walk(&mut param, 6, &mut diagnostics),
            vec![0.0, 0.0, 0.5, 0.5, 0.75, 0.75]
        );
    }

    #[test]
    fn a_pending_step_is_history_at_its_stamp_whatever_duration_it_carries() {
        let mut diagnostics = TimelineRtDiagnostics::new();
        let mut param = RampedParam::new(0.0);
        // No producer stamps a duration onto a Step today, but `begin` lands
        // one instantly at its stamp regardless — so the cancel law must read
        // its landing the same way, or a replacing write would erase landed
        // history it should glide from.
        param.write(AutomationWrite::Append(ramp(2, 8, 0.5, RampShape::Step)));
        param.write(AutomationWrite::Replace(ramp(6, 0, 1.0, RampShape::Step)));

        assert_eq!(
            walk(&mut param, 8, &mut diagnostics),
            vec![0.0, 0.0, 0.5, 0.5, 0.5, 0.5, 1.0, 1.0]
        );
    }

    #[test]
    fn a_settled_parameter_resolves_once_for_the_whole_block_and_a_ramped_one_does_not() {
        let mut param = RampedParam::new(0.5);
        assert_eq!(param.block_constant(0, 8), Some(0.5));

        param.schedule(ramp(4, 0, 1.0, RampShape::Step));
        assert_eq!(param.block_constant(0, 8), None);
        // The stamp falls beyond this block, so the block is still constant.
        assert_eq!(param.block_constant(0, 4), Some(0.5));
    }

    #[test]
    fn a_parameter_queue_past_its_capacity_refuses_the_newest_event() {
        let mut param = RampedParam::new(1.0);
        for index in 0..AUTOMATION_QUEUE_CAPACITY {
            assert!(param.schedule(ramp(index as u64, 0, 0.5, RampShape::Step)));
        }

        // Growing the queue would have called the allocator inside the audio
        // deadline. A refusal the caller counts is the alternative.
        assert!(!param.schedule(ramp(100, 0, 0.5, RampShape::Step)));
    }

    #[test]
    fn a_refused_automation_event_is_counted_rather_than_grown() {
        let mut graph = TimelineGraph::new();
        assert!(graph.add_track(TimelineTrack::new(1)).is_none());
        for index in 0..=AUTOMATION_QUEUE_CAPACITY {
            graph.automate(
                AutomationTarget::TrackGain(1),
                AutomationWrite::Append(ramp(1_000 + index as u64, 0, 0.5, RampShape::Step)),
            );
        }

        assert_eq!(graph.diagnostics().automation_queue_overflows, 1);
    }

    /// `from_name` is the inverse of `name`, so the named boundary the control
    /// side resolves through and the addressed command the audio thread
    /// applies cannot drift into meaning different things.
    #[test]
    fn device_param_from_name_is_the_inverse_of_name() {
        for param in [
            DeviceParam::ShiftSemitones,
            DeviceParam::RetuneSpeedMs,
            DeviceParam::FormantPreserve,
        ] {
            let name = param.name().expect("a named built-in parameter has a name");
            assert_eq!(DeviceParam::from_name(name), Some(param));
        }
        assert_eq!(DeviceParam::from_name("not_a_real_param"), None);
        let cutoff =
            BuiltinParamName::parse("cutoff").expect("'cutoff' is shaped like a parameter name");
        assert_eq!(
            DeviceParam::BuiltinNamed(cutoff).name(),
            None,
            "a built-in body's parameter carries that body's own name, not one of the engine's"
        );
    }

    /// A parameter name survives the wire unchanged: what the mapper parsed is
    /// what the instrument's own `set_param` is handed.
    ///
    /// The name is copied into a fixed buffer, so a length or an offset off by
    /// one reads back as a different word — or as one with the buffer's zero
    /// padding still on it.
    #[test]
    fn a_builtin_param_name_reads_back_as_the_name_it_was_parsed_from() {
        let parsed = BuiltinParamName::parse("cutoff").expect("'cutoff' is a well-shaped name");

        assert_eq!(parsed.as_str(), Some("cutoff"));
    }

    /// The inline name keeps a parameter address inside the size
    /// [`BuiltinParamName`] documents.
    ///
    /// The address sits in every slot of the [`DeviceParamQueue`] each effect
    /// holds inline, so a byte here is multiplied by the queue's capacity and
    /// again by the whole effect table. Widening it is a megabyte-scale
    /// decision, and the documented figure has to move with it.
    #[test]
    fn builtin_param_name_keeps_device_param_within_its_stated_size() {
        let size = std::mem::size_of::<DeviceParam>();

        assert_eq!(
            size, 42,
            "a device parameter address is {size} bytes, not the 42 documented on \
             `BuiltinParamName` — move that figure, the `DeviceParamEvent` and per-queue \
             byte counts, and the per-scheduler total with it"
        );
    }

    /// A name exactly as long as the buffer parses.
    ///
    /// The capacity is the wire's whole allowance for a built-in body's
    /// vocabulary to grow, so a bound written as `>=` rather than `>` would
    /// refuse the longest name that still fits.
    #[test]
    fn a_builtin_param_name_filling_the_buffer_parses() {
        let longest = "a".repeat(BUILTIN_PARAM_NAME_CAPACITY);

        let parsed = BuiltinParamName::parse(&longest)
            .expect("a name the length of the buffer fits the buffer");

        assert_eq!(parsed.as_str(), Some(longest.as_str()));
    }

    /// A key that was never shaped like any built-in's name is refused by
    /// shape.
    ///
    /// The instrument answers a name it does not know by doing nothing, so a
    /// misspelled key would otherwise be a parameter write the producer
    /// believes landed and the mix never heard. Shape is the whole of the
    /// refusal the engine can make without keeping a copy of the instrument's
    /// table, and each row here is a different way to miss every built-in's
    /// vocabulary — snake_case and camelCase alike, since the shape admits
    /// both.
    #[test]
    fn a_key_shaped_unlike_a_builtin_param_name_is_refused() {
        let too_long = "a".repeat(BUILTIN_PARAM_NAME_CAPACITY + 1);

        assert_eq!(
            BuiltinParamName::parse(""),
            None,
            "the empty key names no parameter"
        );
        assert_eq!(
            BuiltinParamName::parse("cut off"),
            None,
            "a space is not a character of any built-in's vocabulary"
        );
        assert_eq!(
            BuiltinParamName::parse("cut-off"),
            None,
            "a hyphen is not a character of any built-in's vocabulary"
        );
        assert_eq!(
            BuiltinParamName::parse(&too_long),
            None,
            "a name past the buffer would be truncated into a different word"
        );
    }

    /// A camelCase name — Grinder's own spelling — parses exactly like a
    /// snake_case one, and the dynamic `neuralCustomConvWeight{layer}_{idx}`
    /// family the capacity doc cites round-trips at its longest.
    ///
    /// Shape admits both spellings because the carrier does not know which
    /// vocabulary a name belongs to; it is the instrument's own `set_param`,
    /// not this parser, that decides whether a camelCase key means anything.
    #[test]
    fn a_camel_case_builtin_param_name_parses() {
        let longest_dynamic = BuiltinParamName::parse("neuralCustomConvWeight3_2")
            .expect("a well-shaped camelCase name parses");
        assert_eq!(longest_dynamic.as_str(), Some("neuralCustomConvWeight3_2"));

        let round_tripped =
            BuiltinParamName::parse("inputGain").expect("a well-shaped camelCase name parses");
        assert_eq!(round_tripped.as_str(), Some("inputGain"));
    }

    #[test]
    fn device_parameter_events_pop_in_stamp_order_once_the_block_reaches_them() {
        let mut queue = DeviceParamQueue::new();
        assert!(queue.is_empty());
        assert!(queue.schedule(DeviceParamEvent {
            param: DeviceParamTarget::Builtin(DeviceParam::RetuneSpeedMs),
            value: 20.0,
            at_frame: 8,
        }));
        assert!(queue.schedule(DeviceParamEvent {
            param: DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones),
            value: 5.0,
            at_frame: 4,
        }));
        assert_eq!(queue.len(), 2);

        // Nothing is due before the earliest stamp, and the earliest comes out
        // first whichever order the two arrived in.
        assert_eq!(queue.pop_due(3), None);
        assert_eq!(
            queue.pop_due(4).map(|event| (event.param, event.value)),
            Some((DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones), 5.0))
        );
        assert_eq!(queue.pop_due(4), None);
        assert_eq!(
            queue.pop_due(9).map(|event| (event.param, event.value)),
            Some((DeviceParamTarget::Builtin(DeviceParam::RetuneSpeedMs), 20.0))
        );
        assert!(queue.is_empty());
    }

    #[test]
    fn a_device_parameter_queue_past_its_capacity_refuses_rather_than_growing() {
        let mut queue = DeviceParamQueue::new();
        for index in 0..DEVICE_PARAM_QUEUE_CAPACITY {
            assert!(queue.schedule(DeviceParamEvent {
                param: DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones),
                value: 1.0,
                at_frame: index as u64,
            }));
        }

        assert!(!queue.schedule(DeviceParamEvent {
            param: DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones),
            value: 1.0,
            at_frame: 100,
        }));
        assert_eq!(queue.len(), DEVICE_PARAM_QUEUE_CAPACITY);
    }

    #[test]
    fn device_hold_compacts_only_the_old_canonical_tail_without_a_slot_or_value() {
        let a = DeviceParamTarget::Hosted { id: 4 };
        let b = DeviceParamTarget::Hosted { id: 7 };
        let mut queue = DeviceParamQueue::new();
        queue.hold(a, 0);
        assert!(queue.is_empty());
        for index in 0..DEVICE_PARAM_QUEUE_CAPACITY {
            assert!(queue.schedule(DeviceParamEvent {
                param: if index % 2 == 0 { a } else { b },
                at_frame: index as u64 / 2,
                value: index as f64 + 0.123_456_789_012_345,
            }));
        }
        queue.hold(a, 1);
        queue.hold(a, 1);
        assert_eq!(queue.len(), 33);
        assert!(queue.schedule(DeviceParamEvent {
            param: a,
            at_frame: 1,
            value: 0.75,
        }));
        let mut actual = Vec::new();
        while let Some(event) = queue.pop_due(u64::MAX) {
            actual.push((event.param, event.at_frame, event.value));
        }
        assert_eq!(actual[0], (a, 0, 0.123_456_789_012_345));
        assert_eq!(actual[1], (b, 0, 1.123_456_789_012_345));
        assert_eq!(actual[2], (b, 1, 3.123_456_789_012_345));
        assert_eq!(actual[3], (a, 1, 0.75));
        assert!(actual[4..].iter().all(|event| event.0 == b));
        assert!(queue.schedule(DeviceParamEvent {
            param: b,
            at_frame: 0,
            value: 0.4,
        }));
        assert!(queue.schedule(DeviceParamEvent {
            param: a,
            at_frame: 0,
            value: 0.5,
        }));
        queue.hold(b, 0);
        let retained = queue.pop_due(u64::MAX).unwrap();
        assert_eq!((retained.param, retained.value), (a, 0.5));
        assert!(queue.is_empty());
    }

    #[test]
    fn a_trimmed_clip_renders_the_window_its_placement_names_and_keeps_its_material() {
        let material: Arc<[f32]> = [0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0].into();
        let mut clip = TimelineClip::new(
            9,
            material,
            [].into(),
            placement(0, 2, 3),
            ClipPlayback::at_gain(1.0),
        );
        let mut left = vec![0.0; 4];
        let mut right = vec![0.0; 4];
        clip.render_into(0, 4, &mut left, &mut right);
        assert_eq!(left, vec![2.0, 3.0, 4.0, 0.0]);

        // Retrimming moves the window only. A destructive trim would have
        // consumed or rewritten the material and could not produce the later
        // samples afterwards.
        clip.placement = placement(0, 5, 3);
        left.fill(0.0);
        right.fill(0.0);
        clip.render_into(0, 4, &mut left, &mut right);
        assert_eq!(left, vec![5.0, 6.0, 7.0, 0.0]);
        assert_eq!(right, left);
    }

    #[test]
    fn a_placement_reaching_past_its_material_renders_silence_rather_than_stale_samples() {
        let clip = TimelineClip::new(
            9,
            vec![1.0, 1.0].into(),
            [].into(),
            placement(0, 0, 6),
            ClipPlayback::at_gain(1.0),
        );
        let mut left = vec![0.0; 6];
        let mut right = vec![0.0; 6];
        clip.render_into(0, 6, &mut left, &mut right);

        assert_eq!(left, vec![1.0, 1.0, 0.0, 0.0, 0.0, 0.0]);
    }

    #[test]
    fn a_clip_sums_into_the_span_it_names_and_leaves_the_rest_of_the_block_alone() {
        let clip = TimelineClip::new(
            9,
            vec![1.0; 8].into(),
            [].into(),
            placement(3, 0, 2),
            ClipPlayback::at_gain(0.5),
        );
        let mut left = vec![0.0; 8];
        let mut right = vec![0.0; 8];
        clip.render_into(0, 8, &mut left, &mut right);
        assert_eq!(left, vec![0.0, 0.0, 0.0, 0.5, 0.5, 0.0, 0.0, 0.0]);

        // A block the clip's span does not reach is untouched.
        let mut later_left = vec![0.0; 8];
        let mut later_right = vec![0.0; 8];
        clip.render_into(8, 8, &mut later_left, &mut later_right);
        assert_eq!(later_left, vec![0.0; 8]);
        assert_eq!(later_right, vec![0.0; 8]);
    }

    #[test]
    fn an_effect_one_chain_already_claims_is_refused_by_every_other_chain() {
        let mut graph = TimelineGraph::new();
        assert!(graph.add_track(TimelineTrack::new(1)).is_none());
        assert!(graph.add_track(TimelineTrack::new(2)).is_none());
        assert!(graph.add_bus(TimelineBus::new(50)).is_none());
        assert!(graph.insert_track_device(1, effect(7), 0));

        // One instance on two chains would run its state over two unrelated
        // streams interleaved, and the effect's placement could only name one
        // of the strips that hold it. A bus chain is a chain like any other, so
        // it is bound by the same rule and not by a second one.
        assert!(!graph.insert_track_device(2, effect(7), 0));
        assert!(!graph.insert_track_device(1, effect(7), 0));
        assert!(!graph.insert_bus_device(50, effect(7), 0));
        assert_eq!(graph.diagnostics().id_collisions, 3);
        assert_eq!(
            graph.track(1).map(|track| chain_ids(track.device_chain())),
            Some(vec![7])
        );
        assert_eq!(
            graph.track(2).map(|track| chain_ids(track.device_chain())),
            Some(Vec::new())
        );
        assert_eq!(
            graph.bus(50).map(|bus| chain_ids(bus.device_chain())),
            Some(Vec::new())
        );

        // Freed by the strip that holds it, the effect is available again —
        // including to a bus.
        assert!(graph.remove_track_device(1, 7));
        assert!(graph.insert_bus_device(50, effect(7), 0));
        assert!(!graph.insert_track_device(2, effect(7), 0));
    }

    #[test]
    fn a_send_whose_bus_is_gone_is_counted_once_and_leaves_the_track_alone() {
        let mut graph = TimelineGraph::new();
        assert!(graph.add_track(TimelineTrack::new(1)).is_none());
        assert!(graph.add_bus(TimelineBus::new(50)).is_none());
        assert!(graph
            .add_clip(
                1,
                TimelineClip::new(
                    9,
                    vec![1.0; 8].into(),
                    [].into(),
                    placement(0, 0, 8),
                    ClipPlayback::at_gain(1.0)
                )
            )
            .is_none());
        assert!(graph
            .add_send(1, 50, SendTap::PostFader, 1.0, uncompensated())
            .is_none());

        let mut left = vec![0.0; 4];
        let mut right = vec![0.0; 4];
        graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(left, vec![2.0; 4], "the track's output plus its send");
        assert_eq!(graph.diagnostics().unresolved_send_buses, 0);

        // The send now names a bus that is gone. Every other command in this
        // file diagnoses a target it cannot resolve; a send resolves its
        // target at render time, so this is the only place it can be seen.
        drop(graph.remove_bus(50));
        left.fill(0.0);
        right.fill(0.0);
        graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(left, vec![1.0; 4], "the track itself is unaffected");
        assert_eq!(graph.diagnostics().unresolved_send_buses, 1);

        // A send that stays dead is one event, not one per callback.
        left.fill(0.0);
        right.fill(0.0);
        graph.render(4, 4, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(left, vec![1.0; 4]);
        assert_eq!(graph.diagnostics().unresolved_send_buses, 1);

        // Restoring the bus makes the send live again, and losing it a second
        // time is a second event.
        assert!(graph.add_bus(TimelineBus::new(50)).is_none());
        left.fill(0.0);
        right.fill(0.0);
        graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(left, vec![2.0; 4]);
        assert_eq!(graph.diagnostics().unresolved_send_buses, 1);

        drop(graph.remove_bus(50));
        left.fill(0.0);
        right.fill(0.0);
        graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(graph.diagnostics().unresolved_send_buses, 2);
    }

    /// The delay line every send is built with control-side, at rest. A graph
    /// that never runs `compensate` leaves it at zero delay, so a send built
    /// with one taps its source exactly as it did before compensation existed.
    fn uncompensated() -> Box<CompensationDelay> {
        Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES))
    }

    /// A track carrying one mono clip of a constant value, with no fade of any
    /// kind so the arithmetic under test is the only thing shaping the mix.
    fn graph_with_constant_clip(track_id: usize, value: f32, frames: u64) -> TimelineGraph {
        let mut graph = TimelineGraph::new();
        assert!(graph.add_track(TimelineTrack::new(track_id)).is_none());
        assert!(graph
            .add_clip(
                track_id,
                TimelineClip::new(
                    9,
                    vec![value; frames as usize].into(),
                    [].into(),
                    placement(0, 0, frames),
                    ClipPlayback::at_gain(1.0),
                )
            )
            .is_none());
        graph
    }

    /// A clip long enough to keep sounding while a gate glides, settles, and
    /// reverses across several whole callbacks, so no assertion reads a clip
    /// that has run out underneath it.
    const GATE_PROBE_FRAMES: u64 = 40_960;

    /// A block a gate probe renders, comfortably inside the callback ceiling.
    const GATE_PROBE_BLOCK: usize = 4_096;

    /// The per-frame coefficient the gate glides by, recomputed from the law
    /// the web engine's 5 ms `setTargetAtTime` names at 48 kHz — the figure
    /// [`GATE_SMOOTHING`] spells out, because `exp` is not a `const fn`.
    fn gate_smoothing() -> f32 {
        1.0 - (-1.0f32 / (GATE_TIME_CONSTANT_SEC * 48_000.0)).exp()
    }

    /// The level a gate gliding down from open stands at `frames` frames in,
    /// the web curve `exp(-t / tau)` sampled per frame.
    fn gate_closed_after(frames: usize) -> f32 {
        (1.0 - gate_smoothing()).powi(frames as i32)
    }

    /// Render `blocks` whole blocks from `block_start`, clearing the master
    /// buffers between them as the callback would, and leave the last block
    /// in the buffers.
    fn render_blocks(
        graph: &mut TimelineGraph,
        block_start: u64,
        block_frames: usize,
        blocks: usize,
        left: &mut [f32],
        right: &mut [f32],
    ) {
        let mut start = block_start;
        for _ in 0..blocks {
            left.fill(0.0);
            right.fill(0.0);
            graph.render(start, block_frames, true, &mut NoDevices, left, right);
            start += block_frames as u64;
        }
    }

    #[test]
    fn the_solo_gate_closes_ahead_of_the_send_taps_and_the_mute_deliberately_does_not() {
        let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
        assert!(graph.add_bus(TimelineBus::new(50)).is_none());
        assert!(graph
            .add_send(1, 50, SendTap::PreFader, 1.0, uncompensated())
            .is_none());

        let mut left = vec![0.0; 4];
        let mut right = vec![0.0; 4];
        graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(left, vec![2.0; 4], "the track's output plus its cue send");

        // Mute is post-fader by design: the cue send keeps feeding its bus
        // while the engineer pulls the fader down, which is the whole reason
        // a pre-fader send exists. The mute declicks, so the seam frame
        // still carries the level the gate stood at and the send keeps its
        // whole copy of it; what the track owes the master glides away.
        graph.set_track_mute(1, true);
        left.fill(0.0);
        right.fill(0.0);
        graph.render(4, 4, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(left[0], 2.0, "the mute edge must not step");
        assert!(
            (left[1] - (1.0 + gate_closed_after(1))).abs() < 1e-6,
            "the track's own arm glides to silence while the send stays whole"
        );
        let mut settled_left = vec![0.0; GATE_PROBE_BLOCK];
        let mut settled_right = vec![0.0; GATE_PROBE_BLOCK];
        render_blocks(
            &mut graph,
            8,
            GATE_PROBE_BLOCK,
            2,
            &mut settled_left,
            &mut settled_right,
        );
        assert_eq!(
            settled_left,
            vec![1.0; GATE_PROBE_BLOCK],
            "the muted track still feeds its bus"
        );

        // Solo-in-place has to silence the track *and* its sends, so soloing
        // one track does not go on playing every other track's reverb tail.
        // A gate folded into the mute would leave the send standing at 1.0.
        graph.set_track_mute(1, false);
        graph.set_track_solo_gate(1, true);
        assert!(graph.track(1).expect("the track").is_solo_gated());
        render_blocks(
            &mut graph,
            8 + 2 * GATE_PROBE_BLOCK as u64,
            GATE_PROBE_BLOCK,
            2,
            &mut settled_left,
            &mut settled_right,
        );
        assert_eq!(
            settled_left,
            vec![0.0; GATE_PROBE_BLOCK],
            "a solo-gated track feeds nothing"
        );

        // The two reasons are independent: releasing solo restores the tap
        // without clearing a mute the user pressed. Both glides settle, so
        // what is left is exactly the bus the reopened send feeds.
        graph.set_track_mute(1, true);
        graph.set_track_solo_gate(1, false);
        render_blocks(
            &mut graph,
            8 + 4 * GATE_PROBE_BLOCK as u64,
            GATE_PROBE_BLOCK,
            2,
            &mut settled_left,
            &mut settled_right,
        );
        assert_eq!(
            settled_left,
            vec![1.0; GATE_PROBE_BLOCK],
            "the released send feeds its bus and the mute holds the track"
        );
        assert!(graph.track(1).expect("the track").is_muted());
    }

    #[test]
    fn bus_strip_mute_silences_the_sends_that_feed_it() {
        let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
        assert!(graph.add_bus(TimelineBus::new(50)).is_none());
        assert!(graph
            .add_send(1, 50, SendTap::PostFader, 1.0, uncompensated())
            .is_none());

        let mut left = vec![0.0; 4];
        let mut right = vec![0.0; 4];
        graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(left, vec![2.0; 4], "the track's output plus its send");

        graph.set_bus_mute(50, true);
        assert!(graph.bus(50).expect("the bus").is_muted());
        left.fill(0.0);
        right.fill(0.0);
        graph.render(4, 4, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(left[0], 2.0, "the mute edge must not step");
        assert!(
            (left[1] - (1.0 + gate_closed_after(1))).abs() < 1e-6,
            "the bus's arm glides to silence while the track stays whole"
        );
        let mut settled_left = vec![0.0; GATE_PROBE_BLOCK];
        let mut settled_right = vec![0.0; GATE_PROBE_BLOCK];
        render_blocks(
            &mut graph,
            8,
            GATE_PROBE_BLOCK,
            2,
            &mut settled_left,
            &mut settled_right,
        );
        assert_eq!(
            settled_left,
            vec![1.0; GATE_PROBE_BLOCK],
            "the muted bus contributes exact silence"
        );
    }

    #[test]
    fn bus_strip_pan_folds_stereo_like_a_track() {
        let mut graph = TimelineGraph::new();
        assert!(graph.add_track(TimelineTrack::new(1)).is_none());
        assert!(graph
            .add_clip(
                1,
                TimelineClip::new(
                    9,
                    vec![1.0; 4].into(),
                    vec![0.0; 4].into(),
                    placement(0, 0, 4),
                    ClipPlayback::at_gain(1.0),
                )
            )
            .is_none());
        assert!(graph.add_bus(TimelineBus::new(50)).is_none());
        graph.set_track_output(1, RouteTarget::Bus(50));

        let mut left = vec![0.0; 4];
        let mut right = vec![0.0; 4];
        graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(left, vec![1.0; 4], "a centred bus is an identity");
        assert_eq!(right, vec![0.0; 4]);

        graph.automate(
            AutomationTarget::BusPan(50),
            AutomationWrite::Append(AutomationEvent {
                at_frame: 0,
                duration_frames: 0,
                value: 1.0,
                shape: RampShape::Step,
            }),
        );
        left.fill(0.0);
        right.fill(0.0);
        graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
        assert!(left.iter().all(|sample| sample.abs() < 1e-6), "{left:?}");
        assert_eq!(
            right,
            vec![1.0; 4],
            "hard right folds the left into the right"
        );
    }

    /// The reference level the Web Audio strip matches (#4686): a mono source
    /// plays to both outputs, then the stereo-input law folds it, so a centred
    /// mono clip is unity in each ear rather than 3.01 dB down.
    #[test]
    fn a_mono_clip_plays_dual_mono_through_the_stereo_pan_law() {
        let mut graph = graph_with_constant_clip(1, 1.0, 4);
        let mut left = vec![0.0; 4];
        let mut right = vec![0.0; 4];
        graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(left, vec![1.0; 4]);
        assert_eq!(right, vec![1.0; 4]);

        graph.automate(
            AutomationTarget::TrackPan(1),
            AutomationWrite::Append(AutomationEvent {
                at_frame: 0,
                duration_frames: 0,
                value: 0.5,
                shape: RampShape::Step,
            }),
        );
        left.fill(0.0);
        right.fill(0.0);
        graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
        let angle = 0.5 * std::f32::consts::FRAC_PI_2;
        for frame in 0..4 {
            assert!((left[frame] - angle.cos()).abs() < 1e-6, "{left:?}");
            assert!(
                (right[frame] - (1.0 + angle.sin())).abs() < 1e-6,
                "{right:?}"
            );
        }
    }

    #[test]
    fn bus_strip_solo_gate_silences_like_a_track() {
        let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
        assert!(graph.add_bus(TimelineBus::new(50)).is_none());
        assert!(graph
            .add_send(1, 50, SendTap::PostFader, 1.0, uncompensated())
            .is_none());

        graph.set_bus_solo_gate(50, true);
        assert!(graph.bus(50).expect("the bus").is_solo_gated());
        let mut left = vec![0.0; 4];
        let mut right = vec![0.0; 4];
        graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(left[0], 2.0, "the solo edge must not step");
        assert!(
            (left[1] - (1.0 + gate_closed_after(1))).abs() < 1e-6,
            "the bus's arm glides to silence while the track stays whole"
        );
        let mut settled_left = vec![0.0; GATE_PROBE_BLOCK];
        let mut settled_right = vec![0.0; GATE_PROBE_BLOCK];
        render_blocks(
            &mut graph,
            4,
            GATE_PROBE_BLOCK,
            2,
            &mut settled_left,
            &mut settled_right,
        );
        assert_eq!(
            settled_left,
            vec![1.0; GATE_PROBE_BLOCK],
            "a solo-gated bus contributes exact silence"
        );

        graph.set_bus_mute(50, true);
        graph.set_bus_solo_gate(50, false);
        // The solo glide reopens while the mute glide closes; settled, what
        // holds the bus is the mute the user pressed.
        render_blocks(
            &mut graph,
            4 + 2 * GATE_PROBE_BLOCK as u64,
            GATE_PROBE_BLOCK,
            2,
            &mut settled_left,
            &mut settled_right,
        );
        assert_eq!(
            settled_left,
            vec![1.0; GATE_PROBE_BLOCK],
            "releasing solo leaves a mute the user pressed"
        );
        assert!(graph.bus(50).expect("the bus").is_muted());
    }

    /// The spelled-out [`GATE_SMOOTHING`] figure stays the per-frame
    /// coefficient the web engine's `setTargetAtTime(…, 0.005)` recursion runs
    /// at the engine's 48 kHz block rate, so a native gate and the web gate
    /// beside it glide on one curve.
    #[test]
    fn the_gate_coefficient_is_the_one_pole_the_web_time_constant_names() {
        let expected = gate_smoothing();
        assert!(
            // The runtime figure carries its own `exp` rounding, so the pin
            // sits an order above an ulp and far below anything audible.
            (GATE_SMOOTHING - expected).abs() < 1e-7,
            "GATE_SMOOTHING is {GATE_SMOOTHING}, but the 5 ms one-pole at 48 kHz is {expected}"
        );
    }

    /// The mute edge is a glide, not a step: the frame the toggle lands on
    /// still carries the level the gate stood at, then the descent follows
    /// the web curve sample for sample, standing at 1/e one 5 ms time
    /// constant in. A block-boundary fill fails this on its first frame.
    #[test]
    fn a_closing_mute_gate_glides_instead_of_stepping() {
        let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
        let mut left = vec![0.0; 512];
        let mut right = vec![0.0; 512];
        graph.render(0, 512, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(left, vec![1.0; 512], "the open gate is the untouched strip");

        graph.set_track_mute(1, true);
        left.fill(0.0);
        right.fill(0.0);
        graph.render(512, 512, true, &mut NoDevices, &mut left, &mut right);

        assert_eq!(left[0], 1.0, "the mute edge must not step");
        for (index, sample) in left.iter().enumerate() {
            let expected = gate_closed_after(index);
            assert!(
                (sample - expected).abs() < 1e-4,
                "frame {index} stands at {sample}, the 5 ms one-pole at {expected}"
            );
        }
        assert!(
            left.windows(2).all(|pair| pair[0] > pair[1]),
            "the descent is monotonic"
        );
        let tau_frame = (GATE_TIME_CONSTANT_SEC * 48_000.0) as usize;
        assert!(
            (left[tau_frame] - 1.0 / std::f32::consts::E).abs() < 1e-3,
            "one time constant in the gate stands at {}, not 1/e",
            left[tau_frame]
        );
    }

    /// The reopen edge glides back out of silence the same way, and settles
    /// exactly open again — the untouched path the strip was on before the
    /// toggle, not one multiplied by an asymptote that never arrived.
    #[test]
    fn a_reopening_mute_gate_glides_back_without_a_step() {
        let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
        let mut left = vec![0.0; 512];
        let mut right = vec![0.0; 512];

        graph.set_track_mute(1, true);
        render_blocks(&mut graph, 0, 512, 16, &mut left, &mut right);
        assert_eq!(left, vec![0.0; 512], "the settled gate is exact silence");

        graph.set_track_mute(1, false);
        left.fill(0.0);
        right.fill(0.0);
        graph.render(8_192, 512, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(left[0], 0.0, "the reopen edge must not step out of silence");
        for (index, sample) in left.iter().enumerate() {
            let expected = 1.0 - gate_closed_after(index);
            assert!(
                (sample - expected).abs() < 1e-4,
                "frame {index} stands at {sample}, the 5 ms one-pole at {expected}"
            );
        }

        render_blocks(&mut graph, 8_704, 512, 16, &mut left, &mut right);
        assert_eq!(
            left,
            vec![1.0; 512],
            "the settled-open gate is the untouched path again"
        );
    }

    /// The solo gate rides the same curve at its own point on the strip, so
    /// soloing glides instead of stepping and settles exactly silent.
    #[test]
    fn a_closing_solo_gate_glides_like_the_mute() {
        let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
        let mut left = vec![0.0; 512];
        let mut right = vec![0.0; 512];
        graph.render(0, 512, true, &mut NoDevices, &mut left, &mut right);

        graph.set_track_solo_gate(1, true);
        left.fill(0.0);
        right.fill(0.0);
        graph.render(512, 512, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(left[0], 1.0, "the solo edge must not step");
        for (index, sample) in left.iter().take(8).enumerate() {
            let expected = gate_closed_after(index);
            assert!(
                (sample - expected).abs() < 1e-4,
                "frame {index} stands at {sample}, the 5 ms one-pole at {expected}"
            );
        }
        render_blocks(&mut graph, 1_024, 512, 16, &mut left, &mut right);
        assert_eq!(left, vec![0.0; 512], "the settled gate is exact silence");
    }

    /// A gate left shut holds exact silence — the steady state the block fill
    /// it replaced guaranteed — rather than an asymptote that never lands.
    /// The snap is what makes that true, so the assertion reads frames far
    /// past the ~70 ms the 5 ms time constant needs to get within epsilon.
    #[test]
    fn a_settled_shut_gate_holds_exact_silence() {
        let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
        let mut left = vec![0.0; 512];
        let mut right = vec![0.0; 512];

        graph.set_track_mute(1, true);
        graph.set_track_solo_gate(1, true);
        graph.render(0, 512, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(left[0], 1.0, "even two closing gates start from no step");
        render_blocks(&mut graph, 512, 512, 16, &mut left, &mut right);
        assert_eq!(left, vec![0.0; 512], "exact silence, no residual");
        assert_eq!(right, vec![0.0; 512], "exact silence, no residual");
    }

    /// A strip whose gates are never toggled passes its clip through
    /// unchanged: the settled-open gate is not a multiply at all, so the
    /// un-gated path stays bit-identical to the strip without one.
    #[test]
    fn an_untouched_gate_leaves_the_strip_bit_identical() {
        const FRAMES: usize = 64;
        let content: Vec<f32> = (0..FRAMES)
            .map(|index| index as f32 * 0.031_25 - 1.0)
            .collect();
        let side: Vec<f32> = (0..FRAMES)
            .map(|index| 1.0 - index as f32 * 0.031_25)
            .collect();
        let mut graph = TimelineGraph::new();
        assert!(graph.add_track(TimelineTrack::new(1)).is_none());
        assert!(graph
            .add_clip(
                1,
                TimelineClip::new(
                    9,
                    content.clone().into(),
                    side.clone().into(),
                    placement(0, 0, FRAMES as u64),
                    ClipPlayback::at_gain(1.0),
                )
            )
            .is_none());

        let mut left = vec![0.0; FRAMES];
        let mut right = vec![0.0; FRAMES];
        graph.render(0, FRAMES, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(left, content, "the open gate never touched the samples");
        assert_eq!(right, side, "the open gate never touched the samples");
    }

    /// The glide runs on the audio callback, so the block a toggle lands on
    /// renders under the crate's allocation guard: the ramp is the two levels
    /// the strip already owns, and nothing along the seam path may grow.
    #[cfg(debug_assertions)]
    #[test]
    fn the_gate_glide_renders_without_allocating() {
        use assert_no_alloc::assert_no_alloc;

        let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
        assert!(graph.add_bus(TimelineBus::new(50)).is_none());
        // Through the bus, so all four gates sit on the rendered path.
        graph.set_track_output(1, RouteTarget::Bus(50));
        let mut left = vec![0.0; 512];
        let mut right = vec![0.0; 512];
        graph.render(0, 512, true, &mut NoDevices, &mut left, &mut right);

        graph.set_track_mute(1, true);
        assert_no_alloc(|| {
            graph.render(512, 512, true, &mut NoDevices, &mut left, &mut right);
        });
        // A reversal mid-glide renders the same way.
        graph.set_track_mute(1, false);
        graph.set_track_solo_gate(1, true);
        assert_no_alloc(|| {
            graph.render(1_024, 512, true, &mut NoDevices, &mut left, &mut right);
        });
        graph.set_track_solo_gate(1, false);
        graph.set_bus_mute(50, true);
        assert_no_alloc(|| {
            graph.render(1_536, 512, true, &mut NoDevices, &mut left, &mut right);
        });
        graph.set_bus_mute(50, false);
        graph.set_bus_solo_gate(50, true);
        assert_no_alloc(|| {
            graph.render(2_048, 512, true, &mut NoDevices, &mut left, &mut right);
        });
    }

    #[test]
    fn a_send_bus_runs_its_own_insert_chain_over_what_reaches_it() {
        let mut graph = graph_with_constant_clip(1, 1.0, 4);
        assert!(graph.add_bus(TimelineBus::new(50)).is_none());
        assert!(graph
            .add_send(1, 50, SendTap::PostFader, 1.0, uncompensated())
            .is_none());
        let mut devices = TestDevices {
            scaler_id: 7,
            factor: 0.5,
            generator_id: usize::MAX,
            emits: 0.0,
        };

        // A bus with no insert is a gain and a routing hop: the send arrives at
        // the master untouched, and there is nowhere to put the reverb the send
        // was routed there for.
        let mut left = vec![0.0; 4];
        let mut right = vec![0.0; 4];
        graph.render(0, 4, true, &mut devices, &mut left, &mut right);
        assert_eq!(left, vec![2.0; 4]);

        assert!(graph.insert_bus_device(50, effect(7), 0));
        assert_eq!(
            graph.bus(50).map(|bus| chain_ids(bus.device_chain())),
            Some(vec![7])
        );
        left.fill(0.0);
        right.fill(0.0);
        graph.render(0, 4, true, &mut devices, &mut left, &mut right);
        assert_eq!(
            left,
            vec![1.5; 4],
            "the track's own output plus a send the bus's insert halved"
        );

        // And the splice is reversible without unloading the effect.
        assert!(graph.remove_bus_device(50, 7));
        left.fill(0.0);
        right.fill(0.0);
        graph.render(0, 4, true, &mut devices, &mut left, &mut right);
        assert_eq!(left, vec![2.0; 4]);
    }

    /// A track of constant `1.0` feeding bus A (50), which sends into bus B
    /// (51) at `tap` and `level`. Both buses reach the master.
    ///
    /// B is added ahead of A, so the graph's insertion order would render B
    /// first: only the send edge in the mix order puts A ahead of it, which is
    /// what lets B hear A's send in the block A renders it.
    fn bus_sending_graph(tap: SendTap, level: f32) -> TimelineGraph {
        let mut graph = graph_with_constant_clip(1, 1.0, GATE_PROBE_FRAMES);
        assert!(graph.add_bus(TimelineBus::new(51)).is_none());
        assert!(graph.add_bus(TimelineBus::new(50)).is_none());
        graph.set_track_output(1, RouteTarget::Bus(50));
        assert!(graph
            .add_bus_send(50, 51, tap, level, uncompensated())
            .is_none());
        graph
    }

    /// Pull a bus fader to silence from the head of the timeline.
    fn pull_bus_fader_down(graph: &mut TimelineGraph, bus_id: usize) {
        graph.automate(
            AutomationTarget::BusGain(bus_id),
            AutomationWrite::Append(ramp(0, 0, 0.0, RampShape::Step)),
        );
    }

    #[test]
    fn a_bus_sends_into_another_bus_from_the_tap_it_names_in_the_same_block() {
        for (tap, with_fader_down) in [(SendTap::PreFader, 0.5), (SendTap::PostFader, 0.0)] {
            let mut graph = bus_sending_graph(tap, 0.5);
            assert_eq!(graph.bus_send_tap(50, 51), Some(tap));

            let mut left = vec![0.0; 4];
            let mut right = vec![0.0; 4];
            graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
            assert_eq!(
                left,
                vec![1.5; 4],
                "{tap:?}: bus A's own output plus its send through bus B, from the first block"
            );

            // With A's fader down only what B received is left in the mix: a
            // pre-fader send taps ahead of the fader and keeps its level, a
            // post-fader one follows the fader to silence.
            pull_bus_fader_down(&mut graph, 50);
            left.fill(0.0);
            right.fill(0.0);
            graph.render(4, 4, true, &mut NoDevices, &mut left, &mut right);
            assert_eq!(
                left,
                vec![with_fader_down; 4],
                "{tap:?} with A's fader down"
            );
            assert_eq!(right, vec![with_fader_down; 4]);
        }
    }

    /// A bus's taps sit where a track's do: the pre-fader send survives the
    /// bus's mute, and the solo gate closes ahead of it. See
    /// `the_solo_gate_closes_ahead_of_the_send_taps_and_the_mute_deliberately_does_not`.
    #[test]
    fn a_bus_send_meets_the_mute_and_the_solo_gate_where_a_tracks_does() {
        let mut graph = bus_sending_graph(SendTap::PreFader, 0.5);
        let mut left = vec![0.0; GATE_PROBE_BLOCK];
        let mut right = vec![0.0; GATE_PROBE_BLOCK];

        graph.set_bus_mute(50, true);
        render_blocks(&mut graph, 0, GATE_PROBE_BLOCK, 2, &mut left, &mut right);
        assert_eq!(
            left,
            vec![0.5; GATE_PROBE_BLOCK],
            "the muted bus still feeds its pre-fader send"
        );

        graph.set_bus_mute(50, false);
        graph.set_bus_solo_gate(50, true);
        render_blocks(
            &mut graph,
            2 * GATE_PROBE_BLOCK as u64,
            GATE_PROBE_BLOCK,
            2,
            &mut left,
            &mut right,
        );
        assert_eq!(
            left,
            vec![0.0; GATE_PROBE_BLOCK],
            "a solo-gated bus feeds nothing, its sends included"
        );
    }

    /// A post-fader send taps after the mute, so a muted bus feeds nothing
    /// through it — the other half of the pre-fader row above.
    #[test]
    fn a_muted_bus_feeds_nothing_through_its_post_fader_send() {
        let mut graph = bus_sending_graph(SendTap::PostFader, 0.5);
        let mut left = vec![0.0; GATE_PROBE_BLOCK];
        let mut right = vec![0.0; GATE_PROBE_BLOCK];

        graph.set_bus_mute(50, true);
        render_blocks(&mut graph, 0, GATE_PROBE_BLOCK, 2, &mut left, &mut right);
        assert_eq!(
            left,
            vec![0.0; GATE_PROBE_BLOCK],
            "the muted bus and its post-fader send are both silent"
        );
        assert_eq!(right, vec![0.0; GATE_PROBE_BLOCK]);
    }

    /// A post-fader send taps after the panner, on a bus exactly as on a
    /// track: what it carries is the panned pair, not the centred one.
    #[test]
    fn a_post_fader_send_carries_its_strips_pan_from_a_bus_as_from_a_track() {
        const PAN: f32 = 0.5;
        const LEVEL: f32 = 0.5;
        let pan_to = |target: AutomationTarget| {
            (
                target,
                AutomationWrite::Append(ramp(0, 0, PAN, RampShape::Step)),
            )
        };
        // The strip's own panned output plus a copy of it at the send level:
        // a send tapped ahead of the panner would add an unpanned copy instead.
        let (panned_left, panned_right) = pan_frame(stereo_pan_gains(PAN), 1.0, 1.0);
        let expected_left = panned_left * (1.0 + LEVEL);
        let expected_right = panned_right * (1.0 + LEVEL);

        let mut from_bus = bus_sending_graph(SendTap::PostFader, LEVEL);
        let (target, write) = pan_to(AutomationTarget::BusPan(50));
        from_bus.automate(target, write);

        let mut from_track = graph_with_constant_clip(1, 1.0, 4);
        assert!(from_track.add_bus(TimelineBus::new(51)).is_none());
        assert!(from_track
            .add_send(1, 51, SendTap::PostFader, LEVEL, uncompensated())
            .is_none());
        let (target, write) = pan_to(AutomationTarget::TrackPan(1));
        from_track.automate(target, write);

        for (graph, source) in [(&mut from_bus, "bus"), (&mut from_track, "track")] {
            let mut left = vec![0.0; 4];
            let mut right = vec![0.0; 4];
            graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
            for frame in 0..4 {
                assert!(
                    (left[frame] - expected_left).abs() < 1e-6
                        && (right[frame] - expected_right).abs() < 1e-6,
                    "{source}: expected ({expected_left}, {expected_right}), got ({}, {})",
                    left[frame],
                    right[frame]
                );
            }
        }
    }

    /// A bus send's level is a mixer parameter like any other, so a locate
    /// keeps the change the playhead passed and drops the window beyond it,
    /// and a stop holds it where it stands. See
    /// `a_locate_drops_the_window_beyond_it_and_keeps_what_the_playhead_passed`.
    #[test]
    fn a_bus_send_level_takes_the_locate_and_the_stop_laws() {
        let mut diagnostics = TimelineRtDiagnostics::new();
        let target = AutomationTarget::BusSendLevel {
            source_bus_id: 50,
            bus_id: 51,
        };
        let send_level = |graph: &mut TimelineGraph| -> RampedParam {
            graph
                .bus_mut(50)
                .expect("bus A")
                .sends
                .iter()
                .find(|send| send.bus_id == 51)
                .expect("the send into bus B")
                .level
        };

        let mut located = bus_sending_graph(SendTap::PreFader, 1.0);
        located.automate(
            target,
            AutomationWrite::Append(ramp(4, 0, 0.5, RampShape::Step)),
        );
        located.automate(
            target,
            AutomationWrite::Append(ramp(12, 0, 0.25, RampShape::Step)),
        );
        located.seek(8);
        let mut level = send_level(&mut located);
        assert_eq!(level.value_at(8, &mut diagnostics), 0.5);
        assert_eq!(level.value_at(100, &mut diagnostics), 0.5);

        // The stop law `a_graph_transport_stop_drops_the_automation_window_the_stop_made_stale`
        // pins for a fader: a change stamped past the stop must not fire later.
        let mut stopped = bus_sending_graph(SendTap::PreFader, 1.0);
        stopped.automate(
            target,
            AutomationWrite::Append(ramp(8, 0, 0.25, RampShape::Step)),
        );
        stopped.hold_automation(4);
        let mut level = send_level(&mut stopped);
        assert_eq!(level.value_at(4, &mut diagnostics), 1.0);
        assert_eq!(
            level.value_at(100, &mut diagnostics),
            1.0,
            "a stop drops the send change stamped past it"
        );
    }

    #[test]
    fn a_bus_send_follows_its_level_automation() {
        let mut graph = bus_sending_graph(SendTap::PreFader, 1.0);
        // A's own output out of the way, so every sample is B's: the send.
        pull_bus_fader_down(&mut graph, 50);
        let target = AutomationTarget::BusSendLevel {
            source_bus_id: 50,
            bus_id: 51,
        };
        graph.automate(
            target,
            AutomationWrite::Append(ramp(0, 0, 0.25, RampShape::Step)),
        );
        graph.automate(
            target,
            AutomationWrite::Append(ramp(4, 4, 0.75, RampShape::Linear)),
        );

        let mut left = vec![0.0; 8];
        let mut right = vec![0.0; 8];
        graph.render(0, 8, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(
            left,
            vec![0.25, 0.25, 0.25, 0.25, 0.25, 0.375, 0.5, 0.625],
            "bus B carries the send at the level its lane writes, frame by frame"
        );
        left.fill(0.0);
        right.fill(0.0);
        graph.render(8, 8, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(left, vec![0.75; 8], "and holds where the ramp landed");
        assert_eq!(graph.diagnostics().unknown_targets, 0);
    }

    #[test]
    fn a_bus_send_that_would_close_a_cycle_is_refused_and_counted() {
        let mut graph = bus_sending_graph(SendTap::PostFader, 0.5);

        // B back into A by a send, B back into A by its output, and A into
        // itself: each closes a loop over the A → B send.
        assert!(graph
            .add_bus_send(51, 50, SendTap::PostFader, 0.5, uncompensated())
            .is_some());
        assert_eq!(graph.bus_send_tap(51, 50), None);
        graph.set_bus_output(51, RouteTarget::Bus(50));
        assert_eq!(graph.bus(51).expect("bus B").output(), RouteTarget::Master);
        assert!(graph
            .add_bus_send(50, 50, SendTap::PostFader, 0.5, uncompensated())
            .is_some());
        assert_eq!(graph.diagnostics().routing_cycles_refused, 3);

        // The refusals left the acyclic mix exactly as it was.
        let mut left = vec![0.0; 4];
        let mut right = vec![0.0; 4];
        graph.render(0, 4, true, &mut NoDevices, &mut left, &mut right);
        assert_eq!(left, vec![1.5; 4]);

        // And the other way round: B already feeding A by its output refuses
        // a send from A into B.
        let mut routed = graph_with_constant_clip(1, 1.0, 4);
        assert!(routed.add_bus(TimelineBus::new(50)).is_none());
        assert!(routed.add_bus(TimelineBus::new(51)).is_none());
        routed.set_bus_output(51, RouteTarget::Bus(50));
        assert!(routed
            .add_bus_send(50, 51, SendTap::PreFader, 0.5, uncompensated())
            .is_some());
        assert_eq!(routed.diagnostics().routing_cycles_refused, 1);
    }

    /// Both taps of a bus send, with a ramp moving its level, render on the
    /// callback without touching the heap: the sends are held apart from the
    /// bus slice for the pass and put back, which must neither allocate nor
    /// free.
    #[cfg(debug_assertions)]
    #[test]
    fn a_bus_send_renders_without_allocating() {
        use assert_no_alloc::assert_no_alloc;

        let mut graph = bus_sending_graph(SendTap::PreFader, 0.5);
        assert!(graph.add_bus(TimelineBus::new(52)).is_none());
        assert!(graph
            .add_bus_send(50, 52, SendTap::PostFader, 0.5, uncompensated())
            .is_none());
        graph.automate(
            AutomationTarget::BusSendLevel {
                source_bus_id: 50,
                bus_id: 51,
            },
            AutomationWrite::Append(ramp(512, 256, 1.0, RampShape::Linear)),
        );
        let mut left = vec![0.0; 512];
        let mut right = vec![0.0; 512];
        graph.render(0, 512, true, &mut NoDevices, &mut left, &mut right);

        assert_no_alloc(|| {
            graph.render(512, 512, true, &mut NoDevices, &mut left, &mut right);
        });
        assert_eq!(
            graph.bus_send_tap(50, 52),
            Some(SendTap::PostFader),
            "the sends are back on their bus after the pass"
        );
    }

    /// A generator's own material leaves its strip through the strip's fader,
    /// its sends and its mute — the whole reason a sampler belongs on a track
    /// chain rather than on the master insert chain.
    ///
    /// The track carries no clip, so every sample asserted here is the
    /// generator's. Homed on the master chain instead, the same material would
    /// arrive past all three: the fader would not scale it, the send would not
    /// carry it, and the mute would not silence it.
    #[test]
    fn a_hosted_generator_is_summed_through_its_strips_fader_and_mute() {
        const FRAMES: usize = 4;

        let mut graph = TimelineGraph::new();
        assert!(graph.add_track(TimelineTrack::new(1)).is_none());
        assert!(graph.insert_track_device(1, generator(11), 0));
        // No scaler on this chain: `usize::MAX` is an id no entry carries, so
        // `run_device` is a no-op and the only material is the generator's.
        let mut devices = TestDevices {
            scaler_id: usize::MAX,
            factor: 1.0,
            generator_id: 11,
            emits: 0.5,
        };

        let mut left = vec![0.0; FRAMES];
        let mut right = vec![0.0; FRAMES];
        graph.render(0, FRAMES, true, &mut devices, &mut left, &mut right);
        assert_eq!(
            left,
            vec![0.5; FRAMES],
            "at unity the generator's own material reaches the mix whole"
        );

        // The fader scales it, because the chain runs ahead of the gain.
        graph.automate(
            AutomationTarget::TrackGain(1),
            AutomationWrite::Append(ramp(0, 0, 0.25, RampShape::Step)),
        );
        left.fill(0.0);
        right.fill(0.0);
        graph.render(0, FRAMES, true, &mut devices, &mut left, &mut right);
        assert_eq!(
            left,
            vec![0.125; FRAMES],
            "the strip's fader has to scale the generator like anything else on the chain"
        );
        assert_eq!(right, vec![0.125; FRAMES]);

        // A post-fader send carries that same faded material to a bus.
        assert!(graph.add_bus(TimelineBus::new(50)).is_none());
        assert!(graph
            .add_send(1, 50, SendTap::PostFader, 1.0, uncompensated())
            .is_none());
        left.fill(0.0);
        right.fill(0.0);
        graph.render(0, FRAMES, true, &mut devices, &mut left, &mut right);
        assert_eq!(
            left,
            vec![0.25; FRAMES],
            "the track's faded generator output plus the same material through its send"
        );

        // And the mute silences it. The gate glides rather than stepping, so
        // the assertion is taken once it has settled.
        graph.set_track_mute(1, true);
        let mut settled_left = vec![0.0; GATE_PROBE_BLOCK];
        let mut settled_right = vec![0.0; GATE_PROBE_BLOCK];
        let mut start = FRAMES as u64;
        for _ in 0..2 {
            settled_left.fill(0.0);
            settled_right.fill(0.0);
            graph.render(
                start,
                GATE_PROBE_BLOCK,
                true,
                &mut devices,
                &mut settled_left,
                &mut settled_right,
            );
            start += GATE_PROBE_BLOCK as u64;
        }
        assert_eq!(
            settled_left,
            vec![0.0; GATE_PROBE_BLOCK],
            "a muted strip contributes exact silence, its generator included"
        );
        assert_eq!(settled_right, vec![0.0; GATE_PROBE_BLOCK]);
    }

    #[test]
    fn a_generator_joins_the_chain_and_what_follows_it_processes_the_sum() {
        let mut graph = graph_with_constant_clip(1, 1.0, 4);
        assert!(graph.insert_track_device(1, generator(11), 0));
        assert!(graph.insert_track_device(1, effect(7), 1));
        let mut devices = TestDevices {
            scaler_id: 7,
            factor: 0.5,
            generator_id: 11,
            emits: 0.5,
        };

        // The generator accumulates into the chain rather than displacing it,
        // and the effect behind it sees the sum: (1.0 + 0.5) * 0.5. Run in
        // place, as a strictly serial chain must, the generator would have
        // erased the clip and left 0.5 * 0.5.
        let mut left = vec![0.0; 4];
        let mut right = vec![0.0; 4];
        graph.render(0, 4, true, &mut devices, &mut left, &mut right);
        assert_eq!(left, vec![0.75; 4]);
        assert_eq!(right, vec![0.75; 4]);
    }

    #[test]
    fn a_clip_fades_both_edges_at_the_anti_click_floor_it_was_given() {
        let mut clip = TimelineClip::new(
            9,
            vec![1.0; 8].into(),
            [].into(),
            placement(0, 0, 8),
            ClipPlayback::anti_click(1.0, 2),
        );
        let mut left = vec![0.0; 8];
        let mut right = vec![0.0; 8];
        clip.render_into(0, 8, &mut left, &mut right);

        // Starting and stopping on a full-scale sample steps the output, and a
        // step is a click. Without the floor every one of these would be 1.0.
        assert_eq!(left, vec![0.0, 0.5, 1.0, 1.0, 1.0, 1.0, 1.0, 0.5]);
        assert_eq!(right, left);

        // A user's own fade replaces the floor when it is longer, and is held
        // to the floor when it is shorter.
        clip.playback.fade = ClipFade {
            fade_in_frames: Some(4),
            fade_out_frames: Some(1),
            micro_fade_frames: 2,
        };
        left.fill(0.0);
        right.fill(0.0);
        clip.render_into(0, 8, &mut left, &mut right);
        assert_eq!(left, vec![0.0, 0.25, 0.5, 0.75, 1.0, 1.0, 1.0, 0.5]);

        // And a fade authored longer than the clip cannot swallow it: neither
        // edge takes more than half the audible span.
        clip.playback.fade = ClipFade {
            fade_in_frames: Some(100),
            fade_out_frames: Some(100),
            micro_fade_frames: 2,
        };
        left.fill(0.0);
        right.fill(0.0);
        clip.render_into(0, 8, &mut left, &mut right);
        assert_eq!(left, vec![0.0, 0.25, 0.5, 0.75, 1.0, 0.75, 0.5, 0.25]);
    }

    /// A parent clip as `map_schedule_clip` builds it from one playback, with
    /// the parts a loop seam cuts it into as windows onto it (#7610).
    struct WindowedParent {
        material: Arc<[f32]>,
        start_frame: u64,
        source_offset_frames: u64,
        length_frames: u64,
        playback: ClipPlayback,
    }

    impl WindowedParent {
        fn whole(&self) -> Box<TimelineClip> {
            TimelineClip::new(
                1,
                Arc::clone(&self.material),
                [].into(),
                placement(
                    self.start_frame,
                    self.source_offset_frames,
                    self.length_frames,
                ),
                self.playback,
            )
        }

        /// The parent's frames `[from, to)`, sounding from `at_frame`.
        fn window(&self, from: u64, to: u64, at_frame: u64) -> Box<TimelineClip> {
            TimelineClip::new(
                2,
                Arc::clone(&self.material),
                [].into(),
                placement(at_frame, self.source_offset_frames, to - from),
                self.playback,
            )
            .with_window(ClipWindow {
                parent_offset: from,
                parent_length: self.length_frames,
                closing_fade_frames: 0,
            })
            .expect("the window lies inside its parent")
        }
    }

    /// Every clip rendered across `frames` timeline frames, in uneven blocks
    /// so a window edge falls inside a block as well as on one.
    fn render_clips(clips: &[Box<TimelineClip>], frames: usize) -> Vec<f32> {
        let mut left = vec![0.0; frames];
        let mut right = vec![0.0; frames];
        let mut block_start = 0;
        while block_start < frames {
            let block = 37.min(frames - block_start);
            for clip in clips {
                clip.render_into(
                    block_start as u64,
                    block,
                    &mut left[block_start..block_start + block],
                    &mut right[block_start..block_start + block],
                );
            }
            block_start += block;
        }
        left
    }

    /// A ramp a resampler reads between frames, so a carried phase or a
    /// restarted read shows in every sample after the cut.
    fn ramp_material(frames: usize) -> Arc<[f32]> {
        (0..frames)
            .map(|index| 0.5 * ((index as f32) * 0.013).sin() + 0.000_02 * index as f32)
            .collect::<Vec<_>>()
            .into()
    }

    fn faded_parent(playback_rate: f32) -> WindowedParent {
        WindowedParent {
            material: ramp_material(4_000),
            start_frame: 50,
            source_offset_frames: 120,
            length_frames: 1_000,
            playback: ClipPlayback {
                gain: 0.63,
                // Both fades are longer than the entry part a cut at frame 150
                // leaves the head with.
                fade: ClipFade {
                    fade_in_frames: Some(300),
                    fade_out_frames: Some(320),
                    micro_fade_frames: 8,
                },
                playback_rate,
            },
        }
    }

    #[test]
    fn windows_cut_in_place_render_exactly_the_parent_clip_at_every_cut() {
        // Unity, and 1.37 on a 44.1 kHz source in a 48 kHz engine, which the
        // mapper composes into one source rate.
        let rates = [1.0, (1.37 * (44_100.0 / 48_000.0)) as f32];
        // Inside the fade in, mid-body, and inside the fade out.
        let cuts = [150, 500, 850];
        for rate in rates {
            let parent = faded_parent(rate);
            let frames = 1_100;
            let expected = render_clips(&[parent.whole()], frames);
            assert!(expected.iter().any(|sample| sample.abs() > 0.1));
            for cut in cuts {
                let parts = [
                    parent.window(0, cut, parent.start_frame),
                    parent.window(cut, 1_000, parent.start_frame + cut),
                ];
                assert_eq!(
                    render_clips(&parts, frames),
                    expected,
                    "rate {rate}, cut at parent frame {cut}"
                );
            }
            // All three cuts at once: the parts of a clip the seam cuts more
            // than once still sum to the parent.
            let parts = [
                parent.window(0, 150, parent.start_frame),
                parent.window(150, 500, parent.start_frame + 150),
                parent.window(500, 850, parent.start_frame + 500),
                parent.window(850, 1_000, parent.start_frame + 850),
            ];
            assert_eq!(render_clips(&parts, frames), expected, "rate {rate}");
        }
    }

    #[test]
    fn a_wrapped_window_renders_the_parents_frames_moved_to_where_it_sounds() {
        // 100 ms of fade out at 48 kHz, and a 20 ms tail inside it that a
        // seam wraps to the loop start: the tail keeps the fade's level where
        // the parent had it rather than restarting near full level.
        let parent = WindowedParent {
            material: ramp_material(30_000),
            start_frame: 4_000,
            source_offset_frames: 300,
            length_frames: 24_000,
            playback: ClipPlayback {
                gain: 0.8,
                fade: ClipFade {
                    fade_in_frames: Some(0),
                    fade_out_frames: Some(4_800),
                    micro_fade_frames: 96,
                },
                playback_rate: (44_100.0 / 48_000.0) as f32,
            },
        };
        let (from, to, at_frame) = (23_040, 24_000, 1_000);
        let whole = render_clips(&[parent.whole()], 30_000);
        let wrapped = render_clips(&[parent.window(from, to, at_frame)], 30_000);

        let heard = (parent.start_frame + from) as usize..(parent.start_frame + to) as usize;
        let moved = at_frame as usize..(at_frame + to - from) as usize;
        assert_eq!(wrapped[moved.clone()], whole[heard]);
        assert!(wrapped[moved.clone()].iter().any(|&sample| sample != 0.0));
        assert!(wrapped[..moved.start].iter().all(|&sample| sample == 0.0));
        assert!(wrapped[moved.end..].iter().all(|&sample| sample == 0.0));
    }

    #[test]
    fn a_window_reaching_past_its_parent_is_refused() {
        let parent = faded_parent(1.0);
        let clip = TimelineClip::new(
            2,
            Arc::clone(&parent.material),
            [].into(),
            placement(0, 0, 200),
            parent.playback,
        );
        assert!(clip
            .with_window(ClipWindow {
                parent_offset: 801,
                parent_length: 1_000,
                closing_fade_frames: 0,
            })
            .is_none());
    }

    #[test]
    fn a_suppressed_edge_does_not_re_fade_a_sound_that_is_already_running() {
        // The second iteration of a loop continues the first without a break.
        // Fading in there is an audible dip, not an anti-click, so the caller
        // suppresses that edge and the renderer must honour it.
        let clip = TimelineClip::new(
            9,
            vec![1.0; 8].into(),
            [].into(),
            placement(0, 0, 8),
            ClipPlayback {
                gain: 1.0,
                fade: ClipFade {
                    fade_in_frames: None,
                    fade_out_frames: Some(0),
                    micro_fade_frames: 2,
                },
                playback_rate: 1.0,
            },
        );
        let mut left = vec![0.0; 8];
        let mut right = vec![0.0; 8];
        clip.render_into(0, 8, &mut left, &mut right);

        assert_eq!(left, vec![1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 0.5]);
    }

    #[test]
    fn a_clip_rate_reads_its_material_faster_or_slower_across_the_span_it_names() {
        let material: Arc<[f32]> = [0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0].into();
        let mut clip = TimelineClip::new(
            9,
            material,
            [].into(),
            placement(0, 0, 4),
            ClipPlayback {
                gain: 1.0,
                fade: ClipFade::NONE,
                playback_rate: 2.0,
            },
        );
        let mut left = vec![0.0; 4];
        let mut right = vec![0.0; 4];
        clip.render_into(0, 4, &mut left, &mut right);

        // The placement's length is timeline frames, not source frames: four
        // frames sound, and the rate decides how much material they consume.
        assert_eq!(left, vec![0.0, 2.0, 4.0, 6.0]);

        // Below unity the read lands between frames and is interpolated.
        clip.playback.playback_rate = 0.5;
        left.fill(0.0);
        right.fill(0.0);
        clip.render_into(0, 4, &mut left, &mut right);
        assert_eq!(left, vec![0.0, 0.5, 1.0, 1.5]);

        // Unity is the untouched read, bit for bit.
        clip.playback.playback_rate = 1.0;
        left.fill(0.0);
        right.fill(0.0);
        clip.render_into(0, 4, &mut left, &mut right);
        assert_eq!(left, vec![0.0, 1.0, 2.0, 3.0]);
    }

    #[test]
    fn a_clip_playback_the_renderer_cannot_read_is_refused_rather_than_guessed() {
        let mut graph = TimelineGraph::new();
        assert!(graph.add_track(TimelineTrack::new(1)).is_none());

        // Zero source frames per rendered frame has no reading, and rounding it
        // to unity would play the material at a rate nobody asked for.
        let stalled = ClipPlayback {
            gain: 1.0,
            fade: ClipFade::NONE,
            playback_rate: 0.0,
        };
        assert!(graph
            .add_clip(
                1,
                TimelineClip::new(
                    9,
                    vec![1.0; 4].into(),
                    [].into(),
                    placement(0, 0, 4),
                    stalled
                )
            )
            .is_some());
        assert_eq!(graph.diagnostics().invalid_clip_playbacks, 1);
        assert_eq!(graph.track(1).map(|track| track.clips.len()), Some(0));

        assert!(graph
            .add_clip(
                1,
                TimelineClip::new(
                    9,
                    vec![1.0; 4].into(),
                    [].into(),
                    placement(0, 0, 4),
                    ClipPlayback::at_gain(1.0)
                )
            )
            .is_none());
        graph.set_clip_playback(
            1,
            9,
            ClipPlayback {
                gain: 1.0,
                fade: ClipFade::NONE,
                playback_rate: f32::NAN,
            },
        );
        assert_eq!(graph.diagnostics().invalid_clip_playbacks, 2);
        assert_eq!(
            graph
                .clip_playback(1, 9)
                .map(|playback| playback.playback_rate),
            Some(1.0),
            "the clip keeps the playback it already had"
        );
    }

    #[test]
    fn a_replacing_write_supersedes_the_queue_and_an_appending_one_fills_it() {
        let mut diagnostics = TimelineRtDiagnostics::new();
        let mut replaced = RampedParam::new(0.0);
        let mut appended = RampedParam::new(0.0);

        // Twenty ticks of a dragged fader, each meaning to supersede the last.
        for tick in 0..20u64 {
            let event = ramp(tick, 4, tick as f32, RampShape::Linear);
            assert!(
                replaced.write(AutomationWrite::Replace(event)),
                "tick {tick} of a replacing stream must always find a slot"
            );
            // The same stream appended runs out of queue in eight ticks, which
            // is the failure this primitive exists to remove.
            assert_eq!(
                appended.write(AutomationWrite::Append(event)),
                tick < AUTOMATION_QUEUE_CAPACITY as u64
            );
        }

        // The replacing stream lands on the target the user actually dragged
        // to. The appending one is stranded on the eighth tick's target,
        // however long the drag went on.
        assert_eq!(replaced.value_at(100, &mut diagnostics), 19.0);
        assert_eq!(appended.value_at(100, &mut diagnostics), 7.0);
    }

    #[test]
    fn a_replacing_ramp_continues_the_trajectory_instead_of_compounding_onto_it() {
        let mut diagnostics = TimelineRtDiagnostics::new();
        let mut param = RampedParam::new(1.0);
        param.write(AutomationWrite::Replace(ramp(0, 8, 0.0, RampShape::Linear)));
        assert_eq!(param.value_at(2, &mut diagnostics), 0.75);

        // A second tick, aimed at 1.0 four frames out. It has to start from
        // where the parameter actually is at frame 4 — mid-glide at 0.5 — not
        // from the 0.0 the first ramp was still aiming at.
        param.write(AutomationWrite::Replace(ramp(4, 4, 1.0, RampShape::Linear)));
        assert_eq!(param.value_at(4, &mut diagnostics), 0.5);
        assert_eq!(param.value_at(6, &mut diagnostics), 0.75);
        assert_eq!(param.value_at(8, &mut diagnostics), 1.0);
    }

    #[test]
    fn a_replacing_ramp_keeps_a_change_that_lands_before_it_starts() {
        // The offline shape: the whole window queues before the playhead
        // moves, and the strip's creation state is itself a queued step at
        // frame 0. A ramp replacing at frame 8 must glide *from* that state,
        // not erase it — Web Audio's `cancelScheduledValues(startTime)` drops
        // events by the frame they land on, and frame 0 is history at 8.
        let mut diagnostics = TimelineRtDiagnostics::new();
        let mut param = RampedParam::new(1.0);
        param.write(AutomationWrite::Append(ramp(0, 0, 0.5, RampShape::Step)));
        param.write(AutomationWrite::Replace(ramp(8, 8, 1.0, RampShape::Linear)));

        // Erasing the step would leave both of these flat at the 1.0 the
        // parameter was constructed with.
        assert_eq!(param.value_at(0, &mut diagnostics), 0.5);
        assert_eq!(param.value_at(12, &mut diagnostics), 0.75);
        assert_eq!(param.value_at(16, &mut diagnostics), 1.0);
    }

    #[test]
    fn a_replacing_ramp_drops_a_pending_ramp_still_gliding_across_its_start() {
        // The earlier ramp starts before the replacement but lands after it:
        // stale by the stamp law even though its start frame is earlier, and
        // gone whole rather than truncated — nothing glides toward 0.0 first.
        let mut diagnostics = TimelineRtDiagnostics::new();
        let mut param = RampedParam::new(0.75);
        param.write(AutomationWrite::Append(ramp(4, 8, 0.0, RampShape::Linear)));
        param.write(AutomationWrite::Replace(ramp(
            8,
            4,
            0.25,
            RampShape::Linear,
        )));

        assert_eq!(param.value_at(6, &mut diagnostics), 0.75);
        assert_eq!(param.value_at(10, &mut diagnostics), 0.5);
        assert_eq!(param.value_at(12, &mut diagnostics), 0.25);
    }

    #[test]
    fn a_hold_keeps_a_change_that_landed_before_the_frame_it_names() {
        let mut diagnostics = TimelineRtDiagnostics::new();
        let mut param = RampedParam::new(1.0);
        param.write(AutomationWrite::Append(ramp(0, 0, 0.5, RampShape::Step)));
        param.write(AutomationWrite::Append(ramp(8, 0, 0.9, RampShape::Step)));
        param.write(AutomationWrite::Hold { at_frame: 4 });

        // The step at 0 is history and lands; the step at 8 was aimed past
        // the hold and dies with it.
        assert_eq!(param.value_at(100, &mut diagnostics), 0.5);
    }

    #[test]
    fn a_hold_freezes_the_parameter_on_the_frame_it_names_and_drops_what_was_queued() {
        let mut diagnostics = TimelineRtDiagnostics::new();
        let mut param = RampedParam::new(1.0);
        param.write(AutomationWrite::Append(ramp(0, 8, 0.0, RampShape::Linear)));
        param.write(AutomationWrite::Append(ramp(8, 0, 0.9, RampShape::Step)));
        assert_eq!(param.value_at(2, &mut diagnostics), 0.75);

        param.write(AutomationWrite::Hold { at_frame: 4 });

        // Frozen on frame 4, not on the frame the block happened to reach the
        // hold on, and holding rather than jumping.
        assert_eq!(param.value_at(3, &mut diagnostics), 0.625);
        assert_eq!(param.value_at(4, &mut diagnostics), 0.5);
        assert_eq!(param.value_at(5, &mut diagnostics), 0.5);
        // The change stamped behind the hold went with it: it was aimed at a
        // trajectory the hold ended.
        assert_eq!(param.value_at(100, &mut diagnostics), 0.5);
    }

    #[test]
    fn a_locate_drops_the_window_beyond_it_and_keeps_what_the_playhead_passed() {
        let mut diagnostics = TimelineRtDiagnostics::new();
        let mut graph = TimelineGraph::new();
        assert!(graph.add_track(TimelineTrack::new(1)).is_none());
        graph.automate(
            AutomationTarget::TrackGain(1),
            AutomationWrite::Append(ramp(4, 0, 0.5, RampShape::Step)),
        );
        graph.automate(
            AutomationTarget::TrackGain(1),
            AutomationWrite::Append(ramp(12, 0, 0.25, RampShape::Step)),
        );

        graph.seek(8);

        // The change the locate skipped over still lands, which is what puts
        // the fader on the curve where the playhead now stands. The change
        // beyond the locate is gone: it belongs to a window the control thread
        // pushed for the old position and will re-issue for the new one.
        let gain = &mut graph.track_mut(1).expect("the track").gain;
        assert_eq!(gain.value_at(8, &mut diagnostics), 0.5);
        assert_eq!(gain.value_at(100, &mut diagnostics), 0.5);
    }

    #[test]
    fn a_locate_drops_a_change_stamped_exactly_on_its_frame() {
        // The boundary is the law the control thread orders itself around: a
        // write stamped on the locate frame belongs to the stale window and
        // dies with it, so the window pushed *after* the locate is the only
        // thing that can land there. Pinned separately because the straddling
        // test above cannot tell `>=` from `>`.
        let mut diagnostics = TimelineRtDiagnostics::new();
        let mut graph = TimelineGraph::new();
        assert!(graph.add_track(TimelineTrack::new(1)).is_none());
        graph.automate(
            AutomationTarget::TrackGain(1),
            AutomationWrite::Append(ramp(8, 0, 0.25, RampShape::Step)),
        );

        graph.seek(8);

        let gain = &mut graph.track_mut(1).expect("the track").gain;
        assert_eq!(gain.value_at(8, &mut diagnostics), 1.0);
        assert_eq!(gain.value_at(100, &mut diagnostics), 1.0);
    }
}

#[cfg(test)]
mod ordered_clip_tests {
    use super::*;

    fn clip(id: usize, value: f32) -> Box<TimelineClip> {
        TimelineClip::new(
            id,
            vec![value; 4].into(),
            [].into(),
            ClipPlacement {
                start_frame: 0,
                source_offset_frames: 0,
                length_frames: 4,
            },
            ClipPlayback::at_gain(1.0),
        )
    }

    #[test]
    fn wrapped_clip_order_and_id_reuse_keep_collision_and_capacity_precedence() {
        let mut graph = TimelineGraph::new();
        assert!(graph.add_track(TimelineTrack::new(1)).is_none());
        for id in 0..MAX_TRACK_CLIPS {
            assert!(graph.add_clip(1, clip(id, 0.0)).is_none());
        }
        assert!(graph.add_clip(1, clip(0, 0.0)).is_some());
        assert!(graph.add_clip(1, clip(MAX_TRACK_CLIPS, 0.0)).is_some());
        assert_eq!(graph.diagnostics().id_collisions, 1);
        assert_eq!(graph.diagnostics().capacity_refusals, 1);
        for id in 0..MAX_TRACK_CLIPS - 2 {
            assert!(graph.remove_clip(1, id).is_some());
        }
        for id in MAX_TRACK_CLIPS..(2 * MAX_TRACK_CLIPS - 2) {
            assert!(graph.add_clip(1, clip(id, 0.0)).is_none());
        }
        let track = graph.track(1).unwrap();
        assert_eq!(track.clips.slots.len(), MAX_TRACK_CLIPS);
        assert_eq!(track.clips.slots.capacity(), MAX_TRACK_CLIPS);
        assert_eq!(
            track.clips.iter().map(|c| c.clip_id).collect::<Vec<_>>(),
            (MAX_TRACK_CLIPS - 2..2 * MAX_TRACK_CLIPS - 2).collect::<Vec<_>>()
        );
        assert!(graph.remove_clip(1, MAX_TRACK_CLIPS + 4).is_some());
        assert!(graph.add_clip(1, clip(3, 0.0)).is_none());
        assert!(graph.add_clip(1, clip(3, 0.0)).is_some());
        assert!(graph.remove_clip(1, 3).is_some());
        assert!(graph.remove_clip(1, usize::MAX).is_none());
        while let Some(id) = graph.track(1).unwrap().clips.front().map(|c| c.clip_id) {
            assert!(graph.remove_clip(1, id).is_some());
        }
        assert!(graph.track(1).unwrap().clips.is_empty());
        assert!(graph.add_clip(1, clip(0, 1.0)).is_none());
        assert_eq!(
            graph.track(1).unwrap().clip_ids().collect::<Vec<_>>(),
            vec![0]
        );
        assert!(graph.add_clip(999, clip(1, 0.0)).is_some());
        let mut invalid = clip(2, 0.0);
        invalid.playback.playback_rate = 0.0;
        assert!(graph.add_clip(1, invalid).is_some());
        assert_eq!(graph.diagnostics().unknown_targets, 2);
        assert_eq!(graph.diagnostics().invalid_clip_playbacks, 1);
    }

    #[test]
    fn reverse_and_arbitrary_clip_batches_keep_linear_probes_and_exact_order() {
        let orders: [(&str, Vec<usize>, Vec<usize>); 3] = [
            (
                "reverse",
                (0..MAX_TRACK_CLIPS).rev().collect(),
                (0..MAX_TRACK_CLIPS).rev().collect(),
            ),
            (
                "middle_out",
                (0..MAX_TRACK_CLIPS).rev().collect(),
                (0..MAX_TRACK_CLIPS / 2)
                    .flat_map(|offset| {
                        let mid = MAX_TRACK_CLIPS / 2;
                        [mid - 1 - offset, mid + offset]
                    })
                    .collect(),
            ),
            (
                "interleaved",
                (0..MAX_TRACK_CLIPS)
                    .filter(|id| id % 2 == 1)
                    .rev()
                    .chain((0..MAX_TRACK_CLIPS).filter(|id| id % 2 == 0))
                    .collect(),
                (0..MAX_TRACK_CLIPS)
                    .filter(|id| id % 2 == 0)
                    .rev()
                    .chain((0..MAX_TRACK_CLIPS).filter(|id| id % 2 == 1))
                    .collect(),
            ),
        ];

        for (name, add_order, remove_order) in orders {
            let mut graph = TimelineGraph::new();
            assert!(graph.add_track(TimelineTrack::new(1)).is_none());
            graph.track_mut(1).unwrap().clips.reset_probe_steps();

            for &id in &add_order {
                assert!(graph.add_clip(1, clip(id, 0.0)).is_none());
            }
            let track = graph.track(1).unwrap();
            let add_probes = track.clips.probe_steps();
            assert!(
                add_probes <= 8 * MAX_TRACK_CLIPS,
                "{name} add probes exceeded linear bound: {add_probes}"
            );
            assert_eq!(track.clips.slots.len(), MAX_TRACK_CLIPS);
            assert_eq!(track.clips.slots.capacity(), MAX_TRACK_CLIPS);
            assert_eq!(track.clip_ids().collect::<Vec<_>>(), add_order);

            graph.track_mut(1).unwrap().clips.reset_probe_steps();
            for &id in &remove_order {
                assert!(graph.remove_clip(1, id).is_some());
            }
            let track = graph.track(1).unwrap();
            let remove_probes = track.clips.probe_steps();
            assert!(
                remove_probes <= 8 * MAX_TRACK_CLIPS,
                "{name} remove probes exceeded linear bound: {remove_probes}"
            );
            assert!(track.clips.is_empty());
            assert_eq!(track.clips.slots.len(), MAX_TRACK_CLIPS);
            assert_eq!(track.clips.slots.capacity(), MAX_TRACK_CLIPS);
        }
    }

    #[test]
    fn strided_and_edge_clip_ids_stay_bounded_and_addressable() {
        let mut graph = TimelineGraph::new();
        assert!(graph.add_track(TimelineTrack::new(1)).is_none());

        let mut ids: Vec<usize> = (0..MAX_TRACK_CLIPS - 4)
            .map(|k| k * CLIP_INDEX_CAPACITY)
            .collect();
        ids.extend([1, usize::MAX, 1 << (usize::BITS - 1), usize::MAX - 1]);
        assert_eq!(ids.len(), MAX_TRACK_CLIPS);

        graph.track_mut(1).unwrap().clips.reset_probe_steps();
        for &id in &ids {
            assert!(graph.add_clip(1, clip(id, 0.5)).is_none());
        }
        let add_probes = graph.track(1).unwrap().clips.probe_steps();
        assert!(
            add_probes <= 8 * MAX_TRACK_CLIPS,
            "strided/edge add probes exceeded linear bound: {add_probes}"
        );

        let moved = ClipPlacement {
            start_frame: 128,
            source_offset_frames: 4,
            length_frames: 32,
        };
        let tuned = ClipPlayback::at_gain(0.25);
        graph.track_mut(1).unwrap().clips.reset_probe_steps();
        for &id in &[
            0,
            1,
            usize::MAX,
            1 << (usize::BITS - 1),
            17 * CLIP_INDEX_CAPACITY,
        ] {
            graph.set_clip_placement(1, id, moved);
            graph.set_clip_playback(1, id, tuned);
            assert_eq!(graph.clip_placement(1, id), Some(moved));
            assert_eq!(graph.clip_playback(1, id), Some(tuned));
        }
        let edit_probes = graph.track(1).unwrap().clips.probe_steps();
        assert!(
            edit_probes <= 8 * 10,
            "edge edit probes exceeded bound: {edit_probes}"
        );

        graph.track_mut(1).unwrap().clips.reset_probe_steps();
        for &id in ids.iter().rev() {
            assert!(graph.remove_clip(1, id).is_some());
        }
        let remove_probes = graph.track(1).unwrap().clips.probe_steps();
        assert!(
            remove_probes <= 8 * MAX_TRACK_CLIPS,
            "strided/edge remove probes exceeded linear bound: {remove_probes}"
        );
        assert!(graph.track(1).unwrap().clips.is_empty());
    }

    #[test]
    fn repeated_churn_without_tombstones_stays_bounded() {
        let mut graph = TimelineGraph::new();
        assert!(graph.add_track(TimelineTrack::new(1)).is_none());

        let mut live: Vec<usize> = (0..MAX_TRACK_CLIPS).collect();
        for &id in &live {
            assert!(graph.add_clip(1, clip(id, 0.0)).is_none());
        }
        let mut next_id = MAX_TRACK_CLIPS;

        for round in 0..10usize {
            let mut removed = Vec::with_capacity(MAX_TRACK_CLIPS / 2);
            let mut kept = Vec::with_capacity(MAX_TRACK_CLIPS / 2);
            for (pos, &id) in live.iter().enumerate() {
                if pos % 2 == round % 2 {
                    removed.push(id);
                } else {
                    kept.push(id);
                }
            }

            let mut added = Vec::with_capacity(removed.len());
            for _ in 0..removed.len() {
                added.push(next_id);
                next_id += 1;
            }

            graph.track_mut(1).unwrap().clips.reset_probe_steps();
            for &id in removed.iter().rev() {
                assert!(graph.remove_clip(1, id).is_some());
            }
            for &id in &added {
                assert!(graph.add_clip(1, clip(id, 0.0)).is_none());
            }

            kept.extend_from_slice(&added);
            live = kept;

            let track = graph.track(1).unwrap();
            let round_probes = track.clips.probe_steps();
            assert!(
                round_probes <= 8 * MAX_TRACK_CLIPS,
                "round {round} probes exceeded linear bound: {round_probes}"
            );
            assert_eq!(track.clips.slots.len(), MAX_TRACK_CLIPS);
            assert_eq!(track.clips.slots.capacity(), MAX_TRACK_CLIPS);
            assert_eq!(track.clip_ids().collect::<Vec<_>>(), live);
            for &id in &removed {
                assert!(track.clips.get(id).is_none());
            }
            for &id in &live {
                assert!(track.clips.get(id).is_some());
            }
        }
    }

    #[test]
    fn backward_shift_wrap_around_preserves_cluster_lookups() {
        fn find_ids_for_bucket(
            target_bucket: usize,
            count: usize,
            start: &mut usize,
        ) -> Vec<usize> {
            let mut found = Vec::with_capacity(count);
            while found.len() < count {
                let candidate = *start;
                *start += 1;
                if clip_id_bucket(candidate) == target_bucket {
                    found.push(candidate);
                }
            }
            found
        }

        let mut search = 0usize;
        let b_m2 = find_ids_for_bucket(CLIP_INDEX_CAPACITY - 2, 2, &mut search);
        let b_m1 = find_ids_for_bucket(CLIP_INDEX_CAPACITY - 1, 2, &mut search);
        let b_0 = find_ids_for_bucket(0, 2, &mut search);
        let b_1 = find_ids_for_bucket(1, 1, &mut search);

        // Insert order forces a contiguous cluster spanning
        // [CAP - 2, CAP - 1, 0, 1, 2, 3, 4], with b_m2[1]/b_m1[1] displaced past
        // the wrap boundary while b_0[0] sits at its home bucket after the wrap.
        let ordered = [b_m2[0], b_m2[1], b_m1[0], b_m1[1], b_0[0], b_0[1], b_1[0]];
        let deletions_to_test = [
            // Start of wrapped cluster
            vec![ordered[0]],
            // Slot right before wrap boundary
            vec![ordered[1]],
            // Slot right after wrap boundary
            vec![ordered[2]],
            // Middle and end combinations
            vec![ordered[0], ordered[3]],
            vec![ordered[1], ordered[4], ordered[6]],
            vec![ordered[6], ordered[2], ordered[0]],
        ];

        for remove_list in deletions_to_test {
            let mut graph = TimelineGraph::new();
            assert!(graph.add_track(TimelineTrack::new(1)).is_none());
            for &id in &ordered {
                assert!(graph.add_clip(1, clip(id, 0.0)).is_none());
            }

            let mut expected = ordered.to_vec();
            for id in remove_list {
                assert!(graph.remove_clip(1, id).is_some());
                expected.retain(|&live| live != id);
                assert!(graph.remove_clip(1, id).is_none());
            }

            assert_eq!(
                graph.track(1).unwrap().clip_ids().collect::<Vec<_>>(),
                expected
            );
            for &id in &expected {
                assert_eq!(
                    graph.track(1).unwrap().clips.get(id).map(|c| c.clip_id),
                    Some(id)
                );
                assert!(graph.add_clip(1, clip(id, 0.0)).is_some());
            }
            assert_eq!(graph.diagnostics().id_collisions, expected.len() as u64);
        }
    }

    #[cfg(debug_assertions)]
    #[test]
    fn fenced_large_arbitrary_clip_batch_renders_in_insertion_order_and_retires_all() {
        use crate::plugin_slot::TransportState;
        use crate::scheduler::{AudioScheduler, GraphCommand};

        let (mut tx, rx) = rtrb::RingBuffer::new(MAX_TRACK_CLIPS + 8);
        let (retired_tx, mut retired_rx) = rtrb::RingBuffer::new(MAX_TRACK_CLIPS + 9);
        let mut scheduler = AudioScheduler::new(rx, retired_tx, 48_000.0);

        tx.push(GraphCommand::BeginBatch { commands: 1 }).unwrap();
        tx.push(GraphCommand::AddTrack(TimelineTrack::new(1)))
            .unwrap();
        assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());

        // Insert 1,024 clips in reverse order; the three non-zero clips sum to
        // 1.0 ONLY in insertion order (1e20 + -1e20 + 1.0 == 1.0).
        let id_pos_huge = 900;
        let id_neg_huge = 500;
        let id_unit = 123;
        tx.push(GraphCommand::BeginBatch {
            commands: MAX_TRACK_CLIPS + 1,
        })
        .unwrap();
        for id in (0..MAX_TRACK_CLIPS).rev() {
            let sample = if id == id_pos_huge {
                1.0e20
            } else if id == id_neg_huge {
                -1.0e20
            } else if id == id_unit {
                1.0
            } else {
                0.0
            };
            tx.push(GraphCommand::AddClip(1, clip(id, sample))).unwrap();
        }
        tx.push(GraphCommand::SetTransport(TransportState {
            is_playing: true,
            ..TransportState::default()
        }))
        .unwrap();
        assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());

        // Initial reverse-order insertion yields [1e20, -1e20, 1.0] -> 1.0.
        let mut left = [0.0; 4];
        let mut right = [0.0; 4];
        assert_no_alloc::assert_no_alloc(|| scheduler.process_block(&mut left, &mut right, 4));
        assert_eq!(left, [1.0; 4]);
        assert_eq!(right, [1.0; 4]);

        // Verify duplicate and over-capacity rejections both retire without
        // audio-thread drops.
        tx.push(GraphCommand::BeginBatch { commands: 2 }).unwrap();
        tx.push(GraphCommand::AddClip(1, clip(id_unit, 0.0)))
            .unwrap();
        tx.push(GraphCommand::AddClip(1, clip(MAX_TRACK_CLIPS + 7, 0.0)))
            .unwrap();
        assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
        assert_eq!(scheduler.timeline().diagnostics().id_collisions, 1);
        assert_eq!(scheduler.timeline().diagnostics().capacity_refusals, 1);
        for _ in 0..2 {
            assert!(retired_rx.pop().is_ok());
        }
        assert!(retired_rx.pop().is_err());

        // Remove and re-insert around the overlapping clips to prove slot reuse
        // preserves exact insertion-order FP mixing, and edit an arbitrary ID.
        let edited_placement = ClipPlacement {
            start_frame: 64,
            source_offset_frames: 2,
            length_frames: 16,
        };
        let edited_playback = ClipPlayback::at_gain(0.25);
        tx.push(GraphCommand::BeginBatch { commands: 5 }).unwrap();
        tx.push(GraphCommand::RemoveClip(1, id_neg_huge)).unwrap();
        tx.push(GraphCommand::AddClip(1, clip(id_neg_huge, -1.0e20)))
            .unwrap();
        tx.push(GraphCommand::SetClipPlacement(1, 0, edited_placement))
            .unwrap();
        tx.push(GraphCommand::SetClipPlayback(1, 0, edited_playback))
            .unwrap();
        tx.push(GraphCommand::SeekFrames(0)).unwrap();
        assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
        assert_eq!(
            scheduler.timeline().clip_placement(1, 0),
            Some(edited_placement)
        );
        assert_eq!(
            scheduler.timeline().clip_playback(1, 0),
            Some(edited_playback)
        );
        // Now order is [1e20, 1.0, -1e20] which rounds to 0.0!
        let mut left = [0.0; 4];
        let mut right = [0.0; 4];
        assert_no_alloc::assert_no_alloc(|| scheduler.process_block(&mut left, &mut right, 4));
        assert_eq!(left, [0.0; 4]);
        assert_eq!(right, [0.0; 4]);
        assert!(retired_rx.pop().is_ok());
        assert!(retired_rx.pop().is_err());

        // Remove id_unit and re-append at tail so order is [1e20, -1e20, 1.0] -> 1.0.
        tx.push(GraphCommand::BeginBatch { commands: 3 }).unwrap();
        tx.push(GraphCommand::RemoveClip(1, id_unit)).unwrap();
        tx.push(GraphCommand::AddClip(1, clip(id_unit, 1.0)))
            .unwrap();
        tx.push(GraphCommand::SeekFrames(0)).unwrap();
        assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
        let mut left = [0.0; 4];
        let mut right = [0.0; 4];
        assert_no_alloc::assert_no_alloc(|| scheduler.process_block(&mut left, &mut right, 4));
        assert_eq!(left, [1.0; 4]);
        assert_eq!(right, [1.0; 4]);
        assert!(retired_rx.pop().is_ok());
        assert!(retired_rx.pop().is_err());

        // Remove all 1,024 clips in arbitrary non-head order (back, middle, and
        // front of the insertion list) and verify all retire.
        tx.push(GraphCommand::BeginBatch {
            commands: MAX_TRACK_CLIPS,
        })
        .unwrap();
        let remove_order = (0..MAX_TRACK_CLIPS)
            .filter(|id| id % 2 == 0)
            .chain((0..MAX_TRACK_CLIPS).filter(|id| id % 2 == 1).rev());
        for id in remove_order {
            tx.push(GraphCommand::RemoveClip(1, id)).unwrap();
        }
        assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
        assert!(scheduler.timeline().track(1).unwrap().clips.is_empty());
        for _ in 0..MAX_TRACK_CLIPS {
            assert!(retired_rx.pop().is_ok());
        }
        assert!(retired_rx.pop().is_err());
    }

    #[cfg(debug_assertions)]
    #[test]
    fn fenced_clip_removal_defers_under_retirement_backpressure() {
        use crate::scheduler::{AudioScheduler, GraphCommand};

        let (mut tx, rx) = rtrb::RingBuffer::new(16);
        let (retired_tx, mut retired_rx) = rtrb::RingBuffer::new(17);
        let mut scheduler = AudioScheduler::new(rx, retired_tx, 48_000.0);

        tx.push(GraphCommand::BeginBatch { commands: 5 }).unwrap();
        tx.push(GraphCommand::AddTrack(TimelineTrack::new(1)))
            .unwrap();
        for id in [40, 10, 30, 20] {
            tx.push(GraphCommand::AddClip(1, clip(id, 0.5))).unwrap();
        }
        assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());

        // Fill the retirement ring so fewer than 5 slots remain free (batch of 4
        // needs retired_tx.slots() > 4).
        for id in 100..113 {
            tx.push(GraphCommand::AddClip(1, clip(id, 0.0))).unwrap();
            assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
            tx.push(GraphCommand::RemoveClip(1, id)).unwrap();
            assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
        }
        assert_eq!(retired_rx.slots(), 13);

        tx.push(GraphCommand::BeginBatch { commands: 4 }).unwrap();
        for id in [40, 20, 30, 10] {
            tx.push(GraphCommand::RemoveClip(1, id)).unwrap();
        }
        assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
        assert_eq!(
            scheduler
                .timeline()
                .track(1)
                .unwrap()
                .clip_ids()
                .collect::<Vec<_>>(),
            vec![40, 10, 30, 20],
            "entire removal batch must defer when retirement ring lacks headroom"
        );

        for _ in 0..13 {
            assert!(retired_rx.pop().is_ok());
        }
        assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
        assert!(scheduler.timeline().track(1).unwrap().clips.is_empty());
        for _ in 0..4 {
            assert!(retired_rx.pop().is_ok());
        }
        assert!(retired_rx.pop().is_err());
    }

    #[cfg(debug_assertions)]
    #[test]
    fn remove_track_with_windowed_clips_clears_count_and_retires_without_alloc() {
        use crate::scheduler::{AudioScheduler, GraphCommand};

        let (mut tx, rx) = rtrb::RingBuffer::new(8);
        let (retired_tx, mut retired_rx) = rtrb::RingBuffer::new(9);
        let mut scheduler = AudioScheduler::new(rx, retired_tx, 48_000.0);

        let (windowed, _reader) = TimelineClip::new_windowed(
            77,
            ClipPlacement {
                start_frame: 0,
                source_offset_frames: 0,
                length_frames: 64,
            },
            ClipPlayback::at_gain(1.0),
            1,
            64,
        )
        .unwrap();

        tx.push(GraphCommand::BeginBatch { commands: 2 }).unwrap();
        tx.push(GraphCommand::AddTrack(TimelineTrack::new(1)))
            .unwrap();
        tx.push(GraphCommand::AddClip(1, windowed)).unwrap();
        assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
        assert_eq!(scheduler.timeline().windowed_clips, 1);

        tx.push(GraphCommand::BeginBatch { commands: 1 }).unwrap();
        tx.push(GraphCommand::RemoveTrack(1)).unwrap();
        assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
        assert_eq!(scheduler.timeline().windowed_clips, 0);
        assert!(retired_rx.pop().is_ok());
        assert!(retired_rx.pop().is_err());
    }
}

#[cfg(test)]
mod vca_tests {
    use super::*;

    struct NoDevices;

    impl DeviceChain for NoDevices {
        fn run_device(
            &mut self,
            _effect_id: usize,
            _left: &mut [f32],
            _right: &mut [f32],
            _frames: usize,
            _detector: Option<DetectorInput<'_>>,
        ) {
        }

        fn run_generator(
            &mut self,
            _effect_id: usize,
            _mix: GeneratorMix<'_>,
            _frames: usize,
            _auxiliary: ClapAuxOutputs<'_>,
        ) {
        }
    }

    struct FixedLatencyDevices {
        latency: usize,
    }

    impl CompensationDevices for FixedLatencyDevices {
        fn device_latency(&self, _effect_id: usize) -> usize {
            self.latency
        }

        fn aim_generator(&mut self, _effect_id: usize, _depth: usize) -> bool {
            false
        }
    }

    fn constant_clip(clip_id: usize, sample: f32, length_frames: u64) -> Box<TimelineClip> {
        TimelineClip::new(
            clip_id,
            vec![sample; length_frames as usize].into(),
            vec![sample; length_frames as usize].into(),
            ClipPlacement {
                start_frame: 0,
                source_offset_frames: 0,
                length_frames,
            },
            ClipPlayback::at_gain(1.0),
        )
    }

    fn zero_delay() -> Box<CompensationDelay> {
        Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES))
    }

    fn render_block(
        graph: &mut TimelineGraph,
        block_start: u64,
        frames: usize,
    ) -> (Vec<f32>, Vec<f32>) {
        let mut left = vec![0.0; frames];
        let mut right = vec![0.0; frames];
        graph.render(
            block_start,
            frames,
            true,
            &mut NoDevices,
            &mut left,
            &mut right,
        );
        (left, right)
    }

    fn render_until_gates_settle(
        graph: &mut TimelineGraph,
        start_frame: &mut u64,
        frames: usize,
    ) -> (Vec<f32>, Vec<f32>) {
        // Gate time constant is 5 ms (~240 frames at 48 kHz); 4096 frames is
        // well past GATE_SETTLED_EPSILON.
        let mut last = (Vec::new(), Vec::new());
        let mut rendered = 0usize;
        while rendered < 4096 {
            last = render_block(graph, *start_frame, frames);
            *start_frame += frames as u64;
            rendered += frames;
        }
        last
    }

    #[test]
    fn vca_no_audio_path() {
        // A VCA-only graph owns no audio path and publishes no strip meter.
        let mut vca_only = TimelineGraph::new();
        vca_only.add_vca(TimelineVca::new(100));
        assert_eq!(vca_only.vca_count(), 1);
        assert!(vca_only.is_empty());
        let mut peaks = [StripPeak {
            track_id: 0,
            peak: 0.0,
        }; MAX_TIMELINE_TRACKS];
        assert_eq!(vca_only.publish_strip_peaks(64, 64, &mut peaks), 0);

        // Baseline graph without any VCA.
        let sample_vals: Vec<f32> = (0..64).map(|i| (i as f32 + 1.0) * 0.013_7).collect();
        let build_base = || {
            let mut graph = TimelineGraph::new();
            assert!(graph.add_track(TimelineTrack::new(1)).is_none());
            assert!(graph.add_bus(TimelineBus::new(10)).is_none());
            assert!(graph
                .add_clip(
                    1,
                    TimelineClip::new(
                        1,
                        sample_vals.clone().into(),
                        sample_vals.iter().map(|s| -*s).collect::<Vec<_>>().into(),
                        ClipPlacement {
                            start_frame: 0,
                            source_offset_frames: 0,
                            length_frames: 64,
                        },
                        ClipPlayback::at_gain(1.0),
                    ),
                )
                .is_none());
            assert!(graph
                .add_send(1, 10, SendTap::PostFader, 0.5, zero_delay())
                .is_none());
            graph.automate(
                AutomationTarget::TrackGain(1),
                AutomationWrite::Append(AutomationEvent {
                    at_frame: 0,
                    duration_frames: 0,
                    value: 0.75,
                    shape: RampShape::Step,
                }),
            );
            graph.automate(
                AutomationTarget::TrackPan(1),
                AutomationWrite::Append(AutomationEvent {
                    at_frame: 0,
                    duration_frames: 0,
                    value: 0.35,
                    shape: RampShape::Step,
                }),
            );
            assert!(graph.insert_track_device(
                1,
                ChainEntry {
                    effect_id: 7,
                    kind: DeviceKind::Effect,
                },
                0,
            ));
            graph.compensate(0, &mut FixedLatencyDevices { latency: 12 });
            graph
        };

        let mut baseline = build_base();
        let (base_l, base_r) = render_block(&mut baseline, 0, 64);
        let base_depth = baseline.master_summing_depth();
        let base_track_delay = baseline.track(1).unwrap().output_delay_frames();
        let base_bus_delay = baseline.bus(10).unwrap().output_delay_frames();

        // Graph with an unassigned unity VCA: bit-identical and identical PDC.
        let mut with_unassigned = build_base();
        with_unassigned.add_vca(TimelineVca::new(100));
        with_unassigned.compensate(0, &mut FixedLatencyDevices { latency: 12 });
        let (unassigned_l, unassigned_r) = render_block(&mut with_unassigned, 0, 64);
        assert_eq!(with_unassigned.master_summing_depth(), base_depth);
        assert_eq!(
            with_unassigned.track(1).unwrap().output_delay_frames(),
            base_track_delay
        );
        assert_eq!(
            with_unassigned.bus(10).unwrap().output_delay_frames(),
            base_bus_delay
        );
        for i in 0..64 {
            assert_eq!(unassigned_l[i].to_bits(), base_l[i].to_bits());
            assert_eq!(unassigned_r[i].to_bits(), base_r[i].to_bits());
        }

        // Graph with unity VCA assigned to both track and bus: still bit-identical
        // and only track 1 appears in strip peaks (VCAs have no meter feed).
        let mut with_assigned = build_base();
        with_assigned.add_vca(TimelineVca::new(100));
        with_assigned.set_track_vca(1, Some(100));
        with_assigned.set_bus_vca(10, Some(100));
        with_assigned.compensate(0, &mut FixedLatencyDevices { latency: 12 });
        let (assigned_l, assigned_r) = render_block(&mut with_assigned, 0, 64);
        assert_eq!(with_assigned.master_summing_depth(), base_depth);
        assert_eq!(with_assigned.publish_strip_peaks(64, 64, &mut peaks), 1);
        assert_eq!(peaks[0].track_id, 1);
        for i in 0..64 {
            assert_eq!(assigned_l[i].to_bits(), base_l[i].to_bits());
            assert_eq!(assigned_r[i].to_bits(), base_r[i].to_bits());
        }
    }

    #[test]
    fn vca_post_fader_send_scaling() {
        // Build an isolated probe graph where Track 1 (base fader 0.5, clip 1.0)
        // feeds direct output (via Bus 30), a pre-fader send (Bus 10), and a
        // post-fader send (Bus 20). Muting two of the three buses at a time
        // measures each path independently with zero algebraic aliasing.
        let build_track_probe = |vca_gain: f32, active_bus: usize| {
            let mut graph = TimelineGraph::new();
            assert!(graph.add_track(TimelineTrack::new(1)).is_none());
            assert!(graph.add_bus(TimelineBus::new(10)).is_none()); // pre-fader
            assert!(graph.add_bus(TimelineBus::new(20)).is_none()); // post-fader
            assert!(graph.add_bus(TimelineBus::new(30)).is_none()); // direct output
            assert!(graph.add_clip(1, constant_clip(1, 1.0, 256)).is_none());
            graph.set_track_output(1, RouteTarget::Bus(30));
            assert!(graph
                .add_send(1, 10, SendTap::PreFader, 1.0, zero_delay())
                .is_none());
            assert!(graph
                .add_send(1, 20, SendTap::PostFader, 1.0, zero_delay())
                .is_none());
            graph.automate(
                AutomationTarget::TrackGain(1),
                AutomationWrite::Append(AutomationEvent {
                    at_frame: 0,
                    duration_frames: 0,
                    value: 0.5,
                    shape: RampShape::Step,
                }),
            );
            graph.add_vca(TimelineVca::with_state(100, vca_gain, false, false));
            graph.set_track_vca(1, Some(100));
            for bus_id in [10, 20, 30] {
                if bus_id != active_bus {
                    graph.set_bus_mute(bus_id, true);
                    graph.bus_mut(bus_id).unwrap().mute_gate = GateRamp::settled(true);
                }
            }
            graph
        };

        // At VCA = 0.5: pre-fader = 1.0 (untouched), post-fader = 0.25, direct = 0.25.
        for (bus_id, expected) in [(10, 1.0), (20, 0.25), (30, 0.25)] {
            let mut g = build_track_probe(0.5, bus_id);
            let (left, _) = render_block(&mut g, 0, 16);
            assert!(
                (left[0] - expected).abs() < 1e-6,
                "bus {bus_id} at VCA 0.5: expected {expected}, got {}",
                left[0]
            );
            // Member track's own base fader must remain untouched at 0.5.
            assert_eq!(g.track(1).unwrap().gain().value(), 0.5);

            // Dynamic VCA gain update to 0.0: pre-fader stays 1.0, post-fader & direct -> 0.0.
            g.set_vca_gain(100, 0.0);
            let expected_zero = if bus_id == 10 { 1.0 } else { 0.0 };
            let (left_zero, _) = render_block(&mut g, 16, 16);
            assert!(
                (left_zero[0] - expected_zero).abs() < 1e-6,
                "bus {bus_id} at VCA 0.0: expected {expected_zero}, got {}",
                left_zero[0]
            );
            assert_eq!(g.track(1).unwrap().gain().value(), 0.5);
        }

        // Sample-accurate VCA gain ramp across two member tracks isolated by L/R:
        // Track 1 feeds Left only (1.0, 0.0), Track 2 feeds Right only (0.0, 0.5).
        let mut ramp_graph = TimelineGraph::new();
        assert!(ramp_graph.add_track(TimelineTrack::new(1)).is_none());
        assert!(ramp_graph.add_track(TimelineTrack::new(2)).is_none());
        assert!(ramp_graph
            .add_clip(
                1,
                TimelineClip::new(
                    1,
                    vec![1.0; 64].into(),
                    vec![0.0; 64].into(),
                    ClipPlacement {
                        start_frame: 0,
                        source_offset_frames: 0,
                        length_frames: 64,
                    },
                    ClipPlayback::at_gain(1.0),
                ),
            )
            .is_none());
        assert!(ramp_graph
            .add_clip(
                2,
                TimelineClip::new(
                    2,
                    vec![0.0; 64].into(),
                    vec![0.5; 64].into(),
                    ClipPlacement {
                        start_frame: 0,
                        source_offset_frames: 0,
                        length_frames: 64,
                    },
                    ClipPlayback::at_gain(1.0),
                ),
            )
            .is_none());
        ramp_graph.add_vca(TimelineVca::with_state(100, 0.0, false, false));
        ramp_graph.set_track_vca(1, Some(100));
        ramp_graph.set_track_vca(2, Some(100));
        ramp_graph.automate(
            AutomationTarget::VcaGain(100),
            AutomationWrite::Append(AutomationEvent {
                at_frame: 0,
                duration_frames: 8,
                value: 1.0,
                shape: RampShape::Linear,
            }),
        );
        let (left, right) = render_block(&mut ramp_graph, 0, 16);
        for frame in 0..=8 {
            let expected_l = frame as f32 / 8.0;
            let expected_r = 0.5 * (frame as f32 / 8.0);
            assert!(
                (left[frame] - expected_l).abs() < 1e-5,
                "L frame {frame}: expected {expected_l}, got {}",
                left[frame]
            );
            assert!(
                (right[frame] - expected_r).abs() < 1e-5,
                "R frame {frame}: expected {expected_r}, got {}",
                right[frame]
            );
        }
        assert!((left[12] - 1.0).abs() < 1e-5);
        assert!((right[12] - 0.5).abs() < 1e-5);

        // Hold / seek cancels pending VCA automation cleanly.
        ramp_graph.automate(
            AutomationTarget::VcaGain(100),
            AutomationWrite::Append(AutomationEvent {
                at_frame: 32,
                duration_frames: 0,
                value: 0.25,
                shape: RampShape::Step,
            }),
        );
        ramp_graph.hold_automation(20);
        let (left, right) = render_block(&mut ramp_graph, 32, 8);
        assert!((left[0] - 1.0).abs() < 1e-5);
        assert!((right[0] - 0.5).abs() < 1e-5);

        // Bus VCA assignment: isolate Bus 10 direct (via Bus 40), Bus 20 pre-fader,
        // and Bus 30 post-fader independently.
        for (active_bus, expected) in [(20, 1.0), (30, 0.25), (40, 0.25)] {
            let mut bus_graph = TimelineGraph::new();
            assert!(bus_graph.add_track(TimelineTrack::new(1)).is_none());
            assert!(bus_graph.add_bus(TimelineBus::new(10)).is_none());
            assert!(bus_graph.add_bus(TimelineBus::new(20)).is_none()); // pre-fader from bus 10
            assert!(bus_graph.add_bus(TimelineBus::new(30)).is_none()); // post-fader from bus 10
            assert!(bus_graph.add_bus(TimelineBus::new(40)).is_none()); // direct output of bus 10
            assert!(bus_graph.add_clip(1, constant_clip(1, 1.0, 64)).is_none());
            bus_graph.set_track_output(1, RouteTarget::Bus(10));
            bus_graph.set_bus_output(10, RouteTarget::Bus(40));
            assert!(bus_graph
                .add_bus_send(10, 20, SendTap::PreFader, 1.0, zero_delay())
                .is_none());
            assert!(bus_graph
                .add_bus_send(10, 30, SendTap::PostFader, 1.0, zero_delay())
                .is_none());
            bus_graph.add_vca(TimelineVca::with_state(200, 0.25, false, false));
            bus_graph.set_bus_vca(10, Some(200));
            for bus_id in [20, 30, 40] {
                if bus_id != active_bus {
                    bus_graph.set_bus_mute(bus_id, true);
                    bus_graph.bus_mut(bus_id).unwrap().mute_gate = GateRamp::settled(true);
                }
            }
            let (left, _) = render_block(&mut bus_graph, 0, 16);
            assert!(
                (left[0] - expected).abs() < 1e-6,
                "bus VCA probe {active_bus}: expected {expected}, got {}",
                left[0]
            );
        }
    }

    #[test]
    fn vca_mute_cascade_without_mutating_member_flag_and_unassign_restores_immediately() {
        // Isolate direct, pre-fader, and post-fader during VCA mute.
        for (active_bus, expected_muted) in [(10, 1.0), (20, 0.0), (30, 0.0)] {
            let mut probe = TimelineGraph::new();
            assert!(probe.add_track(TimelineTrack::new(1)).is_none());
            assert!(probe.add_bus(TimelineBus::new(10)).is_none()); // pre-fader
            assert!(probe.add_bus(TimelineBus::new(20)).is_none()); // post-fader
            assert!(probe.add_bus(TimelineBus::new(30)).is_none()); // direct
            assert!(probe.add_clip(1, constant_clip(1, 1.0, 8192)).is_none());
            probe.set_track_output(1, RouteTarget::Bus(30));
            assert!(probe
                .add_send(1, 10, SendTap::PreFader, 1.0, zero_delay())
                .is_none());
            assert!(probe
                .add_send(1, 20, SendTap::PostFader, 1.0, zero_delay())
                .is_none());
            probe.add_vca(TimelineVca::with_state(100, 1.0, true, false));
            probe.set_track_vca(1, Some(100));
            for bus_id in [10, 20, 30] {
                if bus_id != active_bus {
                    probe.set_bus_mute(bus_id, true);
                    probe.bus_mut(bus_id).unwrap().mute_gate = GateRamp::settled(true);
                }
            }
            let mut f = 0u64;
            let (left, _) = render_until_gates_settle(&mut probe, &mut f, 128);
            assert!(
                (left[127] - expected_muted).abs() < 1e-6,
                "muted VCA probe bus {active_bus}: expected {expected_muted}, got {}",
                left[127]
            );
        }

        // Track 1 (Left-only 1.0, unmuted) and Track 2 (Right-only 0.5, individually muted)
        // share VCA 100 so Track 1 and Track 2 are isolated on separate channels.
        let mut graph = TimelineGraph::new();
        assert!(graph.add_track(TimelineTrack::new(1)).is_none());
        assert!(graph.add_track(TimelineTrack::new(2)).is_none());
        assert!(graph.add_bus(TimelineBus::new(10)).is_none()); // pre-fader
        assert!(graph.add_bus(TimelineBus::new(20)).is_none()); // post-fader
        assert!(graph
            .add_clip(
                1,
                TimelineClip::new(
                    1,
                    vec![1.0; 32_768].into(),
                    vec![0.0; 32_768].into(),
                    ClipPlacement {
                        start_frame: 0,
                        source_offset_frames: 0,
                        length_frames: 32_768,
                    },
                    ClipPlayback::at_gain(1.0),
                ),
            )
            .is_none());
        assert!(graph
            .add_clip(
                2,
                TimelineClip::new(
                    2,
                    vec![0.0; 32_768].into(),
                    vec![0.5; 32_768].into(),
                    ClipPlacement {
                        start_frame: 0,
                        source_offset_frames: 0,
                        length_frames: 32_768,
                    },
                    ClipPlayback::at_gain(1.0),
                ),
            )
            .is_none());
        assert!(graph
            .add_send(1, 10, SendTap::PreFader, 1.0, zero_delay())
            .is_none());
        assert!(graph
            .add_send(1, 20, SendTap::PostFader, 1.0, zero_delay())
            .is_none());

        graph.add_vca(TimelineVca::new(100));
        graph.set_track_vca(1, Some(100));
        graph.set_track_vca(2, Some(100));
        graph.set_track_mute(2, true);

        let mut frame = 0u64;
        graph.set_vca_mute(100, true);
        assert!(!graph.track(1).unwrap().is_muted());
        assert_eq!(graph.track_effective_muted(1), Some(true));
        assert!(graph.track(2).unwrap().is_muted());
        assert_eq!(graph.track_effective_muted(2), Some(true));

        let (left, right) = render_until_gates_settle(&mut graph, &mut frame, 128);
        assert!((left[127] - 1.0).abs() < 1e-6, "got {}", left[127]);
        assert!((right[127] - 0.0).abs() < 1e-6, "got {}", right[127]);

        // Un-assigning track 1 while VCA is still muted restores effective mute
        // immediately: sample 0 holds pre-unassign level (no click step), sample 1
        // already rises above it, and after settling full level (3.0) is restored.
        graph.set_track_vca(1, None);
        assert!(!graph.track(1).unwrap().is_muted());
        assert_eq!(graph.track_effective_muted(1), Some(false));
        let (immediate_l, _) = render_block(&mut graph, frame, 128);
        frame += 128;
        assert!(
            (immediate_l[0] - 1.0).abs() < 1e-6,
            "sample 0 must hold pre-unassign level with no step discontinuity, got {}",
            immediate_l[0]
        );
        assert!(
            immediate_l[1] > immediate_l[0],
            "sample 1 must begin opening immediately, got {} vs {}",
            immediate_l[1],
            immediate_l[0]
        );
        let (settled_l, _) = render_until_gates_settle(&mut graph, &mut frame, 128);
        assert!(
            (settled_l[127] - 3.0).abs() < 1e-6,
            "got {}",
            settled_l[127]
        );

        // Individual mute on track 2 is preserved in both flag AND rendered audio
        // when VCA mute turns off.
        graph.set_vca_mute(100, false);
        assert!(graph.track(2).unwrap().is_muted());
        assert_eq!(graph.track_effective_muted(2), Some(true));
        let (_, right_after_unmute) = render_until_gates_settle(&mut graph, &mut frame, 128);
        assert!(
            (right_after_unmute[127] - 0.0).abs() < 1e-6,
            "individually muted track 2 must stay silent in audio after VCA unmute, got {}",
            right_after_unmute[127]
        );

        // Removing a muted VCA clears assignment and restores unmuted members.
        graph.set_track_vca(1, Some(100));
        graph.set_vca_mute(100, true);
        let _ = render_until_gates_settle(&mut graph, &mut frame, 128);
        graph.remove_vca(100);
        assert_eq!(graph.track(1).unwrap().vca_id(), None);
        assert_eq!(graph.track_effective_muted(1), Some(false));
        let (after_remove, _) = render_until_gates_settle(&mut graph, &mut frame, 128);
        assert!(
            (after_remove[127] - 3.0).abs() < 1e-6,
            "got {}",
            after_remove[127]
        );

        // TimelineBus VCA mute cascade + unassign restore.
        let mut bus_graph = TimelineGraph::new();
        assert!(bus_graph.add_track(TimelineTrack::new(1)).is_none());
        assert!(bus_graph.add_bus(TimelineBus::new(10)).is_none());
        assert!(bus_graph
            .add_clip(1, constant_clip(1, 0.75, 16_384))
            .is_none());
        bus_graph.set_track_output(1, RouteTarget::Bus(10));
        bus_graph.add_vca(TimelineVca::with_state(200, 1.0, true, false));
        bus_graph.set_bus_vca(10, Some(200));
        assert!(!bus_graph.bus(10).unwrap().is_muted());
        assert_eq!(bus_graph.bus_effective_muted(10), Some(true));
        let mut bf = 0u64;
        let (bus_muted, _) = render_until_gates_settle(&mut bus_graph, &mut bf, 128);
        assert!((bus_muted[127] - 0.0).abs() < 1e-6);

        bus_graph.set_bus_vca(10, None);
        assert_eq!(bus_graph.bus_effective_muted(10), Some(false));
        let (bus_restored, _) = render_until_gates_settle(&mut bus_graph, &mut bf, 128);
        assert!((bus_restored[127] - 0.75).abs() < 1e-6);
    }

    #[test]
    fn vca_solo_cascade_without_mutating_member_flag_and_respects_solo_safe() {
        let mut graph = TimelineGraph::new();
        assert!(graph.add_track(TimelineTrack::new(1)).is_none()); // VCA member
        assert!(graph.add_track(TimelineTrack::new(2)).is_none()); // non-member
        assert!(graph.add_track(TimelineTrack::new(3)).is_none()); // solo-safe non-member
        assert!(graph.add_track(TimelineTrack::new(4)).is_none()); // individually soloed member
        assert!(graph.add_bus(TimelineBus::new(10)).is_none()); // solo-safe return bus
        assert!(graph.add_bus(TimelineBus::new(11)).is_none()); // non-solo-safe bus
                                                                // Distinct powers of two so every combination has a unique sum:
                                                                // T1 = 1.0, T1->B10 = 1.0, T2 = 0.5, T2->B10 = 0.5, T3 = 0.25, T4 = 0.125, T5->B11 = 0.0625.
        assert!(graph.add_track(TimelineTrack::new(5)).is_none());
        assert!(graph.add_clip(1, constant_clip(1, 1.0, 32_768)).is_none());
        assert!(graph.add_clip(2, constant_clip(2, 0.5, 32_768)).is_none());
        assert!(graph.add_clip(3, constant_clip(3, 0.25, 32_768)).is_none());
        assert!(graph.add_clip(4, constant_clip(4, 0.125, 32_768)).is_none());
        assert!(graph
            .add_clip(5, constant_clip(5, 0.0625, 32_768))
            .is_none());
        graph.set_track_output(5, RouteTarget::Bus(11));
        assert!(graph
            .add_send(2, 10, SendTap::PreFader, 1.0, zero_delay())
            .is_none());
        assert!(graph
            .add_send(1, 10, SendTap::PreFader, 1.0, zero_delay())
            .is_none());

        graph.add_vca(TimelineVca::new(100));
        graph.set_track_vca(1, Some(100));
        graph.set_track_vca(4, Some(100));
        graph.set_track_solo_safe(3, true);
        graph.set_bus_solo_safe(10, true);
        graph.set_vca_solo(100, true);

        // 1 & 2: Member flags NOT mutated; non-solo-safe Bus 11 is solo-gated.
        assert!(!graph.track(1).unwrap().is_soloed());
        assert_eq!(graph.track_effective_soloed(1), Some(true));
        assert_eq!(graph.track_effective_solo_gated(1), Some(false));
        assert_eq!(graph.track_effective_solo_gated(2), Some(true));
        assert_eq!(graph.track_effective_solo_gated(3), Some(false));
        assert_eq!(graph.bus_effective_solo_gated(10), Some(false));
        assert_eq!(graph.bus_effective_solo_gated(11), Some(true));

        let mut frame = 0u64;
        let (left, _) = render_until_gates_settle(&mut graph, &mut frame, 128);
        // T1 (1.0) + B10 from T1 (1.0) + T3 solo-safe (0.25) + T4 (0.125) = 2.375.
        // T2 (0.5), T2->B10 (0.5), and non-solo-safe B11 (0.0625) are silenced.
        assert!((left[127] - 2.375).abs() < 1e-5, "got {}", left[127]);

        // 3: explicit_solo_gated == true overrides solo_safe == true at audio level.
        graph.set_track_solo_gate(3, true);
        assert_eq!(graph.track_effective_solo_gated(3), Some(true));
        let (left_override, _) = render_until_gates_settle(&mut graph, &mut frame, 128);
        assert!(
            (left_override[127] - 2.125).abs() < 1e-5,
            "explicit_solo_gated must override solo_safe, got {}",
            left_override[127]
        );
        graph.set_track_solo_gate(3, false);

        // 4: Pre-existing member solo survives VCA solo off at audio level.
        graph.set_track_solo(4, true);
        graph.set_vca_solo(100, false);
        assert!(graph.track(4).unwrap().is_soloed());
        assert_eq!(graph.track_effective_solo_gated(1), Some(true));
        let (left_t4_only, _) = render_until_gates_settle(&mut graph, &mut frame, 128);
        // T3 solo-safe (0.25) + T4 individually soloed (0.125) = 0.375.
        assert!(
            (left_t4_only[127] - 0.375).abs() < 1e-5,
            "got {}",
            left_t4_only[127]
        );

        // 5: Un-assigning a member from a soloed VCA silences it at audio level.
        graph.set_track_solo(4, false);
        graph.set_vca_solo(100, true);
        let _ = render_until_gates_settle(&mut graph, &mut frame, 128);
        graph.set_track_vca(1, None);
        assert_eq!(graph.track_effective_solo_gated(1), Some(true));
        let (left_unassigned, _) = render_until_gates_settle(&mut graph, &mut frame, 128);
        // Only T3 solo-safe (0.25) + T4 (0.125) = 0.375 remain audible.
        assert!(
            (left_unassigned[127] - 0.375).abs() < 1e-5,
            "got {}",
            left_unassigned[127]
        );

        // 6: Empty soloed VCA silences non-solo-safe strips at audio level.
        let mut empty_vca = TimelineGraph::new();
        assert!(empty_vca.add_track(TimelineTrack::new(1)).is_none());
        assert!(empty_vca
            .add_clip(1, constant_clip(1, 0.75, 8192))
            .is_none());
        empty_vca.add_vca(TimelineVca::with_state(100, 1.0, false, true));
        let mut ef = 0u64;
        let (empty_l, _) = render_until_gates_settle(&mut empty_vca, &mut ef, 128);
        assert!(
            (empty_l[127] - 0.0).abs() < 1e-6,
            "empty soloed VCA must silence non-solo-safe strips, got {}",
            empty_l[127]
        );

        // 7: Soloed VCA + muted member keeps pre-fader send alive while silencing direct + post-fader.
        let mut solo_muted = TimelineGraph::new();
        assert!(solo_muted.add_track(TimelineTrack::new(1)).is_none());
        assert!(solo_muted.add_bus(TimelineBus::new(10)).is_none()); // pre-fader, solo-safe
        assert!(solo_muted.add_bus(TimelineBus::new(20)).is_none()); // post-fader, solo-safe
        assert!(solo_muted
            .add_clip(1, constant_clip(1, 0.5, 8192))
            .is_none());
        assert!(solo_muted
            .add_send(1, 10, SendTap::PreFader, 1.0, zero_delay())
            .is_none());
        assert!(solo_muted
            .add_send(1, 20, SendTap::PostFader, 1.0, zero_delay())
            .is_none());
        solo_muted.set_bus_solo_safe(10, true);
        solo_muted.set_bus_solo_safe(20, true);
        solo_muted.add_vca(TimelineVca::with_state(100, 1.0, false, true));
        solo_muted.set_track_vca(1, Some(100));
        solo_muted.set_track_mute(1, true);
        let mut smf = 0u64;
        let (sm_l, _) = render_until_gates_settle(&mut solo_muted, &mut smf, 128);
        // Only pre-fader bus 10 (0.5) sounds; direct and post-fader bus 20 are muted.
        assert!((sm_l[127] - 0.5).abs() < 1e-6, "got {}", sm_l[127]);

        // 8: Track routed to a VCA-soloed bus stays audible at audio level.
        let mut route_graph = TimelineGraph::new();
        assert!(route_graph.add_track(TimelineTrack::new(1)).is_none());
        assert!(route_graph.add_bus(TimelineBus::new(10)).is_none());
        assert!(route_graph
            .add_clip(1, constant_clip(1, 0.6, 8192))
            .is_none());
        route_graph.set_track_output(1, RouteTarget::Bus(10));
        route_graph.add_vca(TimelineVca::with_state(100, 1.0, false, true));
        route_graph.set_bus_vca(10, Some(100));
        assert_eq!(route_graph.bus_effective_soloed(10), Some(true));
        assert_eq!(route_graph.track_effective_solo_gated(1), Some(false));
        let mut rf = 0u64;
        let (route_l, _) = render_until_gates_settle(&mut route_graph, &mut rf, 128);
        assert!(
            (route_l[127] - 0.6).abs() < 1e-6,
            "track feeding VCA-soloed bus must remain audible, got {}",
            route_l[127]
        );
    }

    #[test]
    fn vca_diagnostics_and_refusals() {
        let mut graph = TimelineGraph::new();
        // Invalid initial gain ignored without inserting.
        graph.add_vca(TimelineVca::with_state(999, -0.5, false, false));
        graph.add_vca(TimelineVca::with_state(998, f32::NAN, false, false));
        assert_eq!(graph.vca_count(), 0);

        for id in 0..MAX_TIMELINE_VCAS {
            graph.add_vca(TimelineVca::new(id));
        }
        assert_eq!(graph.vca_count(), MAX_TIMELINE_VCAS);

        // Duplicate id and capacity overflow.
        graph.add_vca(TimelineVca::new(0));
        graph.add_vca(TimelineVca::new(MAX_TIMELINE_VCAS));
        assert_eq!(graph.diagnostics().id_collisions, 1);
        assert_eq!(graph.diagnostics().capacity_refusals, 1);

        // Non-finite / negative set_vca_gain leaves state intact.
        graph.set_vca_gain(0, 0.5);
        graph.set_vca_gain(0, -1.0);
        graph.set_vca_gain(0, f32::INFINITY);
        assert_eq!(graph.vca(0).unwrap().gain().value(), 0.5);

        // Unknown targets counted cleanly.
        let missing = MAX_TIMELINE_VCAS + 10;
        graph.remove_vca(missing);
        graph.set_vca_gain(missing, 1.0);
        graph.set_vca_mute(missing, true);
        graph.set_vca_solo(missing, true);
        graph.set_track_vca(missing, Some(0));
        graph.set_bus_vca(missing, Some(0));
        graph.set_track_solo(missing, true);
        graph.set_track_solo_safe(missing, true);
        graph.set_bus_solo(missing, true);
        graph.set_bus_solo_safe(missing, true);
        assert_eq!(graph.diagnostics().unknown_targets, 10);
    }
}
