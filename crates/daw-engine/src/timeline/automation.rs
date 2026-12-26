use super::diagnostics::TimelineRtDiagnostics;

/// Time-stamped parameter events one parameter holds before its earliest
/// unlanded event is refused.
pub const AUTOMATION_QUEUE_CAPACITY: usize = 8;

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
    /// `TimelineGraph::hold_automation` — so a ramp aimed at a frame the
    /// playhead will now never reach does not keep gliding.
    Hold { at_frame: u64 },
}

/// One entry of a parameter's pending queue.
///
/// A hold has no value, so it cannot be an [`AutomationEvent`]; keeping it in
/// the same stamp-ordered queue is what lets a hold be scheduled ahead of the
/// playhead and still land on the frame it names.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct PendingWrite {
    pub(super) at_frame: u64,
    /// `None` is a hold.
    pub(super) change: Option<AutomationEvent>,
}

impl PendingWrite {
    const IDLE: Self = Self {
        at_frame: 0,
        change: None,
    };
}

#[derive(Clone, Copy, Debug)]
pub(super) struct ActiveRamp {
    pub(super) start_frame: u64,
    pub(super) end_frame: u64,
    pub(super) from: f32,
    pub(super) to: f32,
    pub(super) shape: RampShape,
}

impl ActiveRamp {
    /// The value this ramp holds at `frame`, without consuming it. A frame
    /// outside the span resolves to the endpoint on that side, which is what
    /// Web Audio's ramp methods do with a time outside theirs.
    pub(super) fn value_at(self, frame: u64) -> f32 {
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
    pub(super) value: f32,
    pub(super) active: Option<ActiveRamp>,
    pub(super) pending: [PendingWrite; AUTOMATION_QUEUE_CAPACITY],
    pub(super) pending_len: usize,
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
    pub(super) fn write(&mut self, write: AutomationWrite) -> bool {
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
    pub(super) fn schedule(&mut self, event: AutomationEvent) -> bool {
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
    pub(super) fn cancel_from(&mut self, frame: u64) {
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
    pub(super) fn block_constant(&self, block_start: u64, frames: usize) -> Option<f32> {
        if self.active.is_some() {
            return None;
        }
        if self.pending_len > 0 && self.pending[0].at_frame < block_start + frames as u64 {
            return None;
        }
        Some(self.value)
    }

    /// Advance the parameter to `frame` and return its value there.
    pub(super) fn value_at(&mut self, frame: u64, diagnostics: &mut TimelineRtDiagnostics) -> f32 {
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
    pub(super) events: [DeviceParamEvent; DEVICE_PARAM_QUEUE_CAPACITY],
    pub(super) len: usize,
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
