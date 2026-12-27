//! Hosting one VST3 plugin instance behind the format-neutral seam.
//!
//! Flow: open the module → `IPluginFactory::createInstance` for the class the
//! descriptor names → `IComponent::initialize` → find or create the paired
//! `IEditController` → connect them → `setupProcessing` → `setActive(true)` →
//! `setProcessing(true)` on the processing thread → `IAudioProcessor::process`.
//! The processing thread is the audio thread, or an offline instance's render
//! thread. Two control-path exceptions, each made under the exclusive access
//! seam so no processing thread is inside the plugin: a forced stop before a
//! lifecycle call, and the zero-sample parameter flush of an idle instance,
//! which enters and leaves the processing state around its one `process`.
//!
//! RT-safety: every buffer, parameter queue, bus array and event the processing
//! thread hands the plugin is allocated while activating — including the
//! per-bus storage the negotiated layout sizes — and refilled in place.
//! `process` takes no lock, allocates nothing, and performs no I/O.

use crate::held_host_writes::HeldHostWrites;
use crate::output_notes::{OutputNoteProducer, OutputNoteQueue, OUTPUT_NOTE_CAPACITY};
use crate::parameter_events::PluginParameterEventQueue;
use crate::params::PluginParameter;
use crate::traits::{
    signal_pending_process_refusal, signal_pending_service_change, AudioPlugin, AudioPort,
    AudioPortConnection, AudioPortDirection, AudioPortIdentity, AudioPortLayoutUnavailable,
    AudioPortRole, EditorWindowResizer, HostMidiEvent, HostMidiMessage, HostParameterUpdate,
    HostTransport, HostedDetectorBinding, HostedPluginRuntime, LatencyChangeNotifier, PluginError,
    PluginHostRequestNotifier, ProcessMode, ProcessingGate, ProgrammeBinding, ServiceChange,
    Vst3LiveAudioPortId, DEFAULT_EDITOR_CONTENT_SCALE, MAX_MIDI_EVENTS_PER_BLOCK,
};
use crate::vst3_bus_layout::{
    activate_audio_buses, negotiate_bus_layout, readback_matches, silent_channel_flags,
    validate_process_bus_widths, BusDirection, BusGeometry, BusLayout, BusLayoutError,
    HOST_CHANNELS,
};
use crate::vst3_class_id::{same_class_id, ClassIdError};
use crate::vst3_editor::{
    plugin_offers_an_editor, EditorError, EditorSession, EditorSize, Vst3Editor,
};
use crate::vst3_host::{
    accepted_processor_report, read_string128, MessageTarget, Vst3HostContext, Vst3HostState,
    COMPONENT_RESTART_FLAGS, MAX_PARAMETER_GESTURES,
};
use crate::vst3_midi_mapping::MidiControllerAssignments;
use crate::vst3_module::{ModuleError, Vst3Module};
use crate::vst3_scanner::{category_from_vst3_sub_categories, split_sub_categories};
use std::cell::Cell;
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::{Arc, Mutex, OnceLock};
use vst3::Steinberg::Vst::{
    AudioBusBuffers, BusDirections_, Event, Event_::EventTypes_, Event__type0, IAudioProcessor,
    IAudioProcessorTrait, IComponent, IComponentTrait, IConnectionPoint, IConnectionPointTrait,
    IEditController, IEditControllerTrait, IEventList, IEventListTrait, IMessage, IParamValueQueue,
    IParamValueQueueTrait, IParameterChanges, IParameterChangesTrait, MediaTypes_, NoteOffEvent,
    NoteOnEvent, ParamID, ParamValue, ParameterInfo, ParameterInfo_::ParameterFlags_,
    ProcessContext, ProcessContext_::StatesAndFlags_, ProcessData, ProcessModes_, ProcessSetup,
    RestartFlags_, String128, SymbolicSampleSizes_,
};
use vst3::Steinberg::{
    int32, int64, kInvalidArgument, kNotImplemented, kOutOfMemory, kResultFalse, kResultOk,
    tresult, IBStream, IBStreamTrait, IBStream_::IStreamSeekMode_, IPluginBaseTrait,
    IPluginFactory, IPluginFactory2, IPluginFactory2Trait, IPluginFactoryTrait, TUID,
};
use vst3::{Class, ComPtr, ComRef, ComWrapper, Interface};

pub use crate::vst3_class_id::{format_class_id, parse_class_id};

/// Largest block this host hands a plugin, and the `maxSamplesPerBlock` every
/// instance is set up with. One figure for both wrapper formats, owned by the
/// CLAP wrapper's declaration.
use crate::clap_wrapper::MAX_BUFFER;
/// Channels the seam carries, and therefore the scratch a main bus is mapped
/// onto. The negotiated bus layout decides how many of them a given plugin
/// actually reads or writes.
const CHANNELS: usize = HOST_CHANNELS;
/// Distinct parameters whose value can reach a plugin in one block.
const MAX_PARAMETER_QUEUES: usize = 64;
/// How many deactivate/reactivate/re-query passes one `poll_latency_change`
/// makes before it stops chasing a plugin that re-flags from inside its own
/// activation. Mirrors the CLAP backend's cap for the same reason.
const MAX_LATENCY_REQUERY_PASSES: u32 = 4;
/// How many reactivation cycles one `apply_component_restart` runs before it
/// stops chasing a plugin that asks for another from inside the last one.
/// Bounded for the reason `MAX_LATENCY_REQUERY_PASSES` is.
const MAX_COMPONENT_RESTART_PASSES: u32 = 4;
/// Consecutive blocks in which a refused `setProcessing(1)` is retried before
/// the slot settles on passing audio through.
///
/// A plugin that will not enter the processing state is not going to change its
/// mind on the next buffer, and asking it 47 000 times a minute is a call into
/// third-party code on the audio thread for an answer already given. Bounded
/// for the same reason `MAX_LATENCY_REQUERY_PASSES` is.
const MAX_PROCESSING_START_REFUSALS: u32 = 8;
/// The most bytes a plugin may write into one host state stream.
///
/// `write` is reached from third-party code across the COM boundary and its
/// length argument is the plugin's own, so it is untrusted: with no ceiling a
/// plugin that reports a nonsense length turns a preset save into an
/// out-of-memory abort of the whole application. 256 MiB is orders of magnitude
/// above any real plugin state and still far below what refusing would cost a
/// legitimate one.
const MAX_STREAM_BYTES: usize = 256 * 1024 * 1024;
/// Maximum byte length of a formatted layout-refusal line, keeping the
/// trailing block-handling suffix intact even for oversized plugin names.
pub const MAX_LAYOUT_REFUSAL_LINE_BYTES: usize = 300;

/// Magic and version of the container that carries a VST3 instance's two state
/// chunks as the one opaque blob the seam persists.
const STATE_MAGIC: &[u8; 4] = b"SDV3";
const STATE_VERSION: u16 = 1;
const STATE_HEADER_BYTES: usize = 14;

// ---------------------------------------------------------------------------
// RT-side host objects
// ---------------------------------------------------------------------------

/// The most points one parameter's queue holds in one block. The value is
/// `MAX_PARAMETER_QUEUES + 1 + MAX_MIDI_EVENTS_PER_BLOCK`: 64, one point per
/// slot of the queue table, plus one, plus a whole block of MIDI. The first
/// part must stay at least `sourdaw-native`'s `PENDING_PARAMETER_CAPACITY`
/// (64) plus one editor gesture, so no point of one parameter's ramp the engine
/// admitted is cut here. No cross-crate check ties the two; they are kept equal
/// by hand. The block of MIDI is room for a controller the plugin maps onto
/// the same parameter (`IMidiMapping`): every channel message the block
/// carried is a point at its own sample, so a whole block of one controller
/// keeps every step beside that ramp.
///
/// The bound on distinct parameters is different: gestures and host writes
/// share the `MAX_PARAMETER_QUEUES` queue table, so a write to a parameter past
/// it waits for the next block.
///
/// A queue at its bound never refuses: a further point replaces the last, so the
/// queue still ends on the newest value. That is the law for host staging and
/// for a plugin's output list alike, and `addPoint` answers `kResultOk` because
/// the value was recorded as the one the parameter ends the block on; only the
/// plugin's intermediate points are lost, and a block's final value is what
/// `settled` and the echo check read.
const MAX_QUEUE_POINTS: usize = MAX_PARAMETER_QUEUES + 1 + MAX_MIDI_EVENTS_PER_BLOCK;

/// One parameter's points for the coming block, each at the sample offset it
/// applies at, in non-decreasing offset.
///
/// Automation hands one parameter several points inside one block, and VST3
/// carries a sample offset on every point precisely so a host need not split
/// its process call to deliver them. A point staged at an offset the queue
/// already holds replaces that point's value: two values for one sample are one
/// value, the later.
///
/// The points are a fixed array allocated with the queue at activation; staging
/// writes into it in place and never grows it.
struct HostParamValueQueue {
    param_id: Cell<ParamID>,
    points: [Cell<(int32, ParamValue)>; MAX_QUEUE_POINTS],
    count: Cell<usize>,
}

impl Default for HostParamValueQueue {
    fn default() -> Self {
        Self {
            param_id: Cell::new(0),
            points: std::array::from_fn(|_| Cell::new((0, 0.0))),
            count: Cell::new(0),
        }
    }
}

impl HostParamValueQueue {
    /// Insert a point at its sorted position by offset, as Steinberg's own
    /// queue does, or replace the value of the point already at that offset. A
    /// full queue keeps its bound and still ends on the newest value: the point
    /// replaces the last one, at the later of the two offsets so the points
    /// stay in non-decreasing offset. Returns the index the point landed at.
    /// RT-safe.
    fn push(&self, sample_offset: int32, value: ParamValue) -> usize {
        let count = self.count.get();
        if count == MAX_QUEUE_POINTS {
            let last = MAX_QUEUE_POINTS - 1;
            let held_offset = self.points[last].get().0;
            self.points[last].set((sample_offset.max(held_offset), value));
            return last;
        }
        let position = (0..count)
            .find(|&index| self.points[index].get().0 >= sample_offset)
            .unwrap_or(count);
        if position < count && self.points[position].get().0 == sample_offset {
            self.points[position].set((sample_offset, value));
            return position;
        }
        for index in (position..count).rev() {
            self.points[index + 1].set(self.points[index].get());
        }
        self.points[position].set((sample_offset, value));
        self.count.set(count + 1);
        position
    }

    fn points(&self) -> impl Iterator<Item = (int32, ParamValue)> + '_ {
        self.points[..self.count.get()].iter().map(Cell::get)
    }

    /// The value the parameter ends the block on.
    fn last_value(&self) -> Option<ParamValue> {
        self.points().last().map(|(_, value)| value)
    }
}

impl Class for HostParamValueQueue {
    type Interfaces = (IParamValueQueue,);
}

impl IParamValueQueueTrait for HostParamValueQueue {
    unsafe fn getParameterId(&self) -> ParamID {
        self.param_id.get()
    }

    unsafe fn getPointCount(&self) -> int32 {
        self.count.get() as int32
    }

    unsafe fn getPoint(
        &self,
        index: int32,
        sample_offset: *mut int32,
        value: *mut ParamValue,
    ) -> int32 {
        let Ok(index) = usize::try_from(index) else {
            return kInvalidArgument;
        };
        if index >= self.count.get() || sample_offset.is_null() || value.is_null() {
            return kInvalidArgument;
        }
        let (point_offset, point_value) = self.points[index].get();
        // SAFETY: non-null (checked above); `IParamValueQueue::getPoint` gives
        // the plugin's own writable out-parameter, live for this call.
        unsafe { *sample_offset = point_offset };
        // SAFETY: non-null (checked above); the plugin's own out-parameter.
        unsafe { *value = point_value };
        kResultOk
    }

    unsafe fn addPoint(&self, sample_offset: int32, value: ParamValue, index: *mut int32) -> int32 {
        let position = self.push(sample_offset, value);
        if !index.is_null() {
            // SAFETY: non-null (checked above); `addPoint`'s `index` is the
            // plugin's own writable out-parameter, live for this call.
            unsafe { *index = position as int32 };
        }
        kResultOk
    }
}

/// The `inputParameterChanges` list one block hands the plugin.
///
/// The queues are allocated once and reused: `reset` marks them free without
/// dropping anything, so filling this from the audio thread costs no allocation.
struct HostParameterChanges {
    queues: Vec<ComWrapper<HostParamValueQueue>>,
    used: Cell<usize>,
    /// Queues the plugin asked for through `addParameterData` since the last
    /// reset and was refused because every one was taken.
    refused: Cell<u32>,
}

impl HostParameterChanges {
    fn new() -> Self {
        Self {
            queues: (0..MAX_PARAMETER_QUEUES)
                .map(|_| ComWrapper::new(HostParamValueQueue::default()))
                .collect(),
            used: Cell::new(0),
            refused: Cell::new(0),
        }
    }

    /// Release every queue for reuse. RT-safe.
    fn reset(&self) {
        self.used.set(0);
        self.refused.set(0);
    }

    /// Stage one point of a parameter for the coming block, after any already
    /// staged for it — or over the last one, at its own offset. RT-safe;
    /// a full queue ends on the newest value (see `MAX_QUEUE_POINTS`). A
    /// parameter past `MAX_PARAMETER_QUEUES` is not staged, rather than the
    /// table grown on the audio thread, and `false` tells the caller so.
    fn stage(&self, param_id: ParamID, sample_offset: u32, value: ParamValue) -> bool {
        let Some(position) = self.queue_index_for(param_id) else {
            return false;
        };
        let offset = int32::try_from(sample_offset).unwrap_or(int32::MAX);
        self.queues[position].push(offset, value);
        true
    }

    /// The queue already holding this parameter, or a freshly claimed one.
    /// `None` once every queue is spoken for.
    fn queue_index_for(&self, param_id: ParamID) -> Option<usize> {
        let used = self.used.get();
        if let Some(position) = self.queues[..used]
            .iter()
            .position(|queue| queue.param_id.get() == param_id)
        {
            return Some(position);
        }
        if used == self.queues.len() {
            return None;
        }
        let queue = &self.queues[used];
        queue.param_id.set(param_id);
        // A queue claimed by the plugin through `addParameterData` holds no
        // value until it adds a point; one the host stages is filled at once.
        queue.count.set(0);
        self.used.set(used + 1);
        Some(used)
    }

    fn is_empty(&self) -> bool {
        self.used.get() == 0
    }

    /// The value each parameter in the list ends the block on, as
    /// `(parameter, value)`: what the plugin reported in an output list, read
    /// as the state it left the parameter in. A queue the plugin claimed and
    /// never added a point to holds none.
    fn settled(&self) -> impl Iterator<Item = (ParamID, ParamValue)> + '_ {
        self.queues[..self.used.get()]
            .iter()
            .filter_map(|queue| Some((queue.param_id.get(), queue.last_value()?)))
    }

    /// Whether the value the list ends `param_id` on is `value`, at single
    /// precision. RT-safe: a scan of the staged queues' last points.
    ///
    /// A processor that holds its parameters as `f32` — most do — echoes a
    /// host write rounded to that precision, and the echo is still the host's
    /// value, not a move of the plugin's own. What the processor reports is the
    /// state it settled in, so only the value the host's points end on can be
    /// repeated back: an earlier point of a ramp equal to the report is a
    /// coincidence, and the report may be the plugin clamping the later ones.
    fn carries(&self, param_id: ParamID, value: ParamValue) -> bool {
        self.queues[..self.used.get()]
            .iter()
            .filter(|queue| queue.param_id.get() == param_id)
            .filter_map(|queue| queue.last_value())
            .any(|staged_value| staged_value as f32 == value as f32)
    }
}

impl Class for HostParameterChanges {
    type Interfaces = (IParameterChanges,);
}

impl IParameterChangesTrait for HostParameterChanges {
    unsafe fn getParameterCount(&self) -> int32 {
        self.used.get() as int32
    }

    unsafe fn getParameterData(&self, index: int32) -> *mut IParamValueQueue {
        if index < 0 || index as usize >= self.used.get() {
            return ptr::null_mut();
        }
        borrowed_ptr(&self.queues[index as usize])
    }

    unsafe fn addParameterData(
        &self,
        id: *const ParamID,
        index: *mut int32,
    ) -> *mut IParamValueQueue {
        if id.is_null() {
            return ptr::null_mut();
        }
        // SAFETY: non-null (checked above); `addParameterData`'s `id` points at
        // the plugin's `ParamID`, live for this call.
        let Some(position) = self.queue_index_for(unsafe { *id }) else {
            self.refused.set(self.refused.get().saturating_add(1));
            return ptr::null_mut();
        };
        if !index.is_null() {
            // SAFETY: non-null (checked above); the plugin's own writable
            // out-parameter, live for this call.
            unsafe { *index = position as int32 };
        }
        borrowed_ptr(&self.queues[position])
    }
}

/// Borrow the interface pointer of a host object without touching its refcount.
///
/// Every pointer this host puts inside `ProcessData` is borrowed for the length
/// of one `process` call and never retained by the plugin, so handing out an
/// owning pointer would leak a reference per block.
fn borrowed_ptr<C, I>(wrapper: &ComWrapper<C>) -> *mut I
where
    C: Class,
    I: Interface,
{
    wrapper
        .as_com_ref::<I>()
        .map_or(ptr::null_mut(), |reference| reference.as_ptr())
}

/// The `inputEvents` list one block hands the plugin.
struct HostEventList {
    events: Cell<[Event; MAX_MIDI_EVENTS_PER_BLOCK]>,
    count: Cell<usize>,
}

impl HostEventList {
    fn new() -> Self {
        Self {
            events: Cell::new([empty_event(); MAX_MIDI_EVENTS_PER_BLOCK]),
            count: Cell::new(0),
        }
    }

    fn reset(&self) {
        self.count.set(0);
    }

    /// Append one note event. RT-safe.
    ///
    /// The list holds [`MAX_MIDI_EVENTS_PER_BLOCK`], the most the seam hands
    /// over in one call, so the bound never cuts a caller's events: it only
    /// stops a caller breaking that contract from writing past the array.
    fn push(&self, event: Event) {
        let count = self.count.get();
        if count == MAX_MIDI_EVENTS_PER_BLOCK {
            return;
        }
        // SAFETY: `Cell::as_ptr` yields the live array; nothing else aliases it,
        // because only the audio thread touches this list and only between
        // `reset` and the `process` call that reads it.
        unsafe {
            (*self.events.as_ptr())[count] = event;
        }
        self.count.set(count + 1);
    }

    fn is_empty(&self) -> bool {
        self.count.get() == 0
    }
}

impl Class for HostEventList {
    type Interfaces = (IEventList,);
}

impl IEventListTrait for HostEventList {
    unsafe fn getEventCount(&self) -> int32 {
        self.count.get() as int32
    }

    unsafe fn getEvent(&self, index: int32, e: *mut Event) -> int32 {
        if index < 0 || index as usize >= self.count.get() || e.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `Cell::as_ptr` yields the live array and `index` is below the
        // pushed count; nothing writes the list during the `process` reading it.
        let event = unsafe { (*self.events.as_ptr())[index as usize] };
        // SAFETY: non-null (checked above); `getEvent`'s `e` is the plugin's own
        // writable out-parameter, live for this call.
        unsafe { *e = event };
        kResultOk
    }

    unsafe fn addEvent(&self, _e: *mut Event) -> int32 {
        // Output events are absorbed: the seam has nowhere to route a plugin's
        // generated MIDI yet, and accepting it silently would claim otherwise.
        kInvalidArgument
    }
}

/// The `outputEvents` list one block hands the plugin.
///
/// Write-only from the plugin's side. The notes it adds are held here, in
/// storage preallocated at construction, until the processor answers: a call it
/// refuses produced no output the host stands behind, so its notes are
/// discarded, and only a successful call's are handed to the instance's
/// wait-free [`OutputNoteQueue`], together with the count of notes staging had
/// no room for. Nothing here allocates.
struct HostOutputEventList {
    staged: Box<[Cell<HostMidiEvent>]>,
    staged_count: Cell<usize>,
    overflowed: Cell<u32>,
    /// Frames in the current call's block; an idle flush has none.
    block_frames: Cell<usize>,
}

impl HostOutputEventList {
    fn new() -> Self {
        Self {
            staged: (0..OUTPUT_NOTE_CAPACITY)
                .map(|_| Cell::new(HostMidiEvent::default()))
                .collect(),
            staged_count: Cell::new(0),
            overflowed: Cell::new(0),
            block_frames: Cell::new(0),
        }
    }

    /// Start a call over a block of `frames`, dropping whatever an earlier
    /// call left uncommitted. **RT-safe.**
    fn begin(&self, frames: usize) {
        self.staged_count.set(0);
        self.overflowed.set(0);
        self.block_frames.set(frames);
    }

    /// Hand this call's notes to the queue, in the order the plugin wrote
    /// them, and count the ones staging could not hold. **RT-safe.** A note
    /// the queue has no room for is counted there.
    fn commit(&self, producer: &mut OutputNoteProducer) {
        for note in &self.staged[..self.staged_count.get()] {
            producer.push(note.get());
        }
        producer.count_dropped(self.overflowed.get());
        self.begin(0);
    }
}

impl Class for HostOutputEventList {
    type Interfaces = (IEventList,);
}

impl IEventListTrait for HostOutputEventList {
    unsafe fn getEventCount(&self) -> int32 {
        0
    }

    unsafe fn getEvent(&self, _index: int32, _e: *mut Event) -> int32 {
        kInvalidArgument
    }

    /// Capture a note the plugin produced. Any other event type is accepted
    /// and not kept: the seam carries notes, and refusing the rest would tell
    /// the plugin its output failed. A malformed note is refused and not
    /// kept. A note staging has no room for is refused, and counted as dropped
    /// if the call succeeds.
    unsafe fn addEvent(&self, e: *mut Event) -> int32 {
        if e.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: non-null (checked above); `addEvent`'s `e` points at the
        // plugin's event, live for this call.
        let event = unsafe { &*e };
        let note = match output_event(event, self.block_frames.get()) {
            OutputEvent::Note(note) => note,
            OutputEvent::Malformed => return kInvalidArgument,
            OutputEvent::Other => return kResultOk,
        };
        let count = self.staged_count.get();
        let Some(slot) = self.staged.get(count) else {
            self.overflowed.set(self.overflowed.get().saturating_add(1));
            return kResultFalse;
        };
        slot.set(note);
        self.staged_count.set(count + 1);
        kResultOk
    }
}

/// The channels a MIDI note can be on.
const NOTE_CHANNELS: std::ops::RangeInclusive<i16> = 0..=15;

/// What one output event is to the note capture.
enum OutputEvent {
    Note(HostMidiEvent),
    /// A note the host cannot stand behind: its pitch is not a MIDI note, its
    /// channel is not a MIDI channel, its velocity is not finite, or its offset
    /// lies outside the call's block.
    Malformed,
    /// Any event type other than a note.
    Other,
}

/// Read one output event of a call over a block of `block_frames`.
///
/// An idle flush has no frames, so its only valid offset is 0.
fn output_event(event: &Event, block_frames: usize) -> OutputEvent {
    let (pitch, velocity, channel, is_note_on) = if event.r#type == EventTypes_::kNoteOnEvent as u16
    {
        // SAFETY: the type tag names the `noteOn` arm of the payload union.
        let on = unsafe { event.__field0.noteOn };
        (on.pitch, on.velocity, on.channel, true)
    } else if event.r#type == EventTypes_::kNoteOffEvent as u16 {
        // SAFETY: the type tag names the `noteOff` arm of the payload union.
        let off = unsafe { event.__field0.noteOff };
        (off.pitch, off.velocity, off.channel, false)
    } else {
        return OutputEvent::Other;
    };
    let Some(note) = u8::try_from(pitch).ok().filter(|note| *note <= 127) else {
        return OutputEvent::Malformed;
    };
    let Some(frame_offset) = offset_within(event.sampleOffset, block_frames) else {
        return OutputEvent::Malformed;
    };
    if !NOTE_CHANNELS.contains(&channel) || !velocity.is_finite() {
        return OutputEvent::Malformed;
    }
    OutputEvent::Note(HostMidiEvent {
        note,
        velocity: midi_velocity(velocity, is_note_on),
        channel,
        is_note_on,
        frame_offset,
        message: HostMidiMessage::Note,
    })
}

/// `offset` as a frame of a block of `block_frames`, or `None` when it falls
/// outside it. A block of no frames admits offset 0 alone.
fn offset_within(offset: int32, block_frames: usize) -> Option<u32> {
    let frame = u32::try_from(offset).ok()?;
    (usize::try_from(frame).ok()? < block_frames.max(1)).then_some(frame)
}

/// A normalised VST3 velocity as a MIDI velocity, the inverse of
/// [`note_event`]'s `velocity / 127`.
///
/// A note-on keeps a velocity of at least 1: MIDI reads a velocity-0 note-on
/// as a release, so a quiet note-on must not round to one.
fn midi_velocity(velocity: f32, is_note_on: bool) -> u8 {
    let midi = (velocity.clamp(0.0, 1.0) * 127.0).round() as u8;
    if is_note_on {
        midi.max(1)
    } else {
        midi
    }
}

fn empty_event() -> Event {
    // SAFETY: `Event` is a plain `repr(C)` POD whose payload is a union; zero is
    // a valid bit pattern for every arm.
    unsafe { std::mem::zeroed() }
}

/// Build the VST3 event for one host note.
///
/// `sampleOffset` carries the event's `frame_offset`, which is what sounds a
/// note on the sample it was written on rather than at the head of whichever
/// block carried it.
fn note_event(source: HostMidiEvent) -> Event {
    let mut event = empty_event();
    event.busIndex = 0;
    event.sampleOffset = source.frame_offset as i32;
    event.ppqPosition = 0.0;
    event.flags = 0;
    let normalised_velocity = f32::from(source.velocity) / 127.0;
    if source.is_note_on {
        event.r#type = EventTypes_::kNoteOnEvent as u16;
        event.__field0 = Event__type0 {
            noteOn: NoteOnEvent {
                channel: source.channel,
                pitch: i16::from(source.note),
                tuning: 0.0,
                velocity: normalised_velocity,
                length: 0,
                noteId: -1,
            },
        };
        return event;
    }
    event.r#type = EventTypes_::kNoteOffEvent as u16;
    event.__field0 = Event__type0 {
        noteOff: NoteOffEvent {
            channel: source.channel,
            pitch: i16::from(source.note),
            velocity: normalised_velocity,
            noteId: -1,
            tuning: 0.0,
        },
    };
    event
}

// ---------------------------------------------------------------------------
// Control-side stream
// ---------------------------------------------------------------------------

/// An `IBStream` over an in-memory buffer, for reading and writing plugin state.
///
/// Control path only — state transfer never happens on the audio thread — so a
/// mutex here costs nothing and removes every question about which thread the
/// plugin calls back from.
///
/// Every argument these methods take is a plugin's, arriving across the COM
/// boundary where a Rust panic is undefined behaviour rather than an unwind. So
/// no method here indexes, adds or allocates on an unchecked plugin-supplied
/// value: an out-of-range position reads nothing, and an impossible length is
/// refused with a result code the plugin is required to handle.
#[derive(Default)]
pub struct HostStream {
    inner: Mutex<StreamCursor>,
}

#[derive(Default)]
struct StreamCursor {
    bytes: Vec<u8>,
    position: usize,
}

impl HostStream {
    pub fn empty() -> Self {
        Self::default()
    }

    pub fn over(bytes: &[u8]) -> Self {
        Self {
            inner: Mutex::new(StreamCursor {
                bytes: bytes.to_vec(),
                position: 0,
            }),
        }
    }

    /// A copy of everything written so far. Reading through a borrow rather than
    /// consuming the stream, because the plugin may still hold a reference to it
    /// when the host wants the bytes.
    pub fn snapshot(&self) -> Vec<u8> {
        self.inner
            .lock()
            .map(|cursor| cursor.bytes.clone())
            .unwrap_or_default()
    }
}

impl Class for HostStream {
    type Interfaces = (IBStream,);
}

impl IBStreamTrait for HostStream {
    unsafe fn read(
        &self,
        buffer: *mut std::ffi::c_void,
        num_bytes: int32,
        num_bytes_read: *mut int32,
    ) -> int32 {
        if buffer.is_null() || num_bytes < 0 {
            return kInvalidArgument;
        }
        let Ok(mut cursor) = self.inner.lock() else {
            return kInvalidArgument;
        };
        // Past the end reads nothing. Slicing first would index out of range,
        // and a panic here unwinds into the plugin's frame.
        let Some(remaining) = cursor.bytes.get(cursor.position..) else {
            if !num_bytes_read.is_null() {
                // SAFETY: non-null (checked); `IBStream::read`'s out-parameter
                // is the plugin's writable `int32`, live for this call.
                unsafe { *num_bytes_read = 0 };
            }
            return kResultOk;
        };
        let count = remaining.len().min(num_bytes as usize);
        // SAFETY: `IBStream::read` gives a non-null (checked) plugin buffer of at
        // least `num_bytes` bytes; `count` is at most that and at most what
        // `remaining` holds, and the plugin's buffer cannot alias this `Vec`.
        unsafe { ptr::copy_nonoverlapping(remaining.as_ptr(), buffer as *mut u8, count) };
        cursor.position += count;
        if !num_bytes_read.is_null() {
            // SAFETY: non-null (checked); the plugin's own writable out-parameter.
            unsafe { *num_bytes_read = count as int32 };
        }
        kResultOk
    }

    unsafe fn write(
        &self,
        buffer: *mut std::ffi::c_void,
        num_bytes: int32,
        num_bytes_written: *mut int32,
    ) -> int32 {
        if buffer.is_null() || num_bytes < 0 {
            return kInvalidArgument;
        }
        let Ok(mut cursor) = self.inner.lock() else {
            return kInvalidArgument;
        };
        let count = num_bytes as usize;
        // An unchecked `position + count` wraps in release, which turns the
        // `resize` below into a no-op and the copy into a heap overflow.
        let Some(end) = cursor.position.checked_add(count) else {
            return kOutOfMemory;
        };
        if end > MAX_STREAM_BYTES {
            return kOutOfMemory;
        }
        if cursor.bytes.len() < end {
            cursor.bytes.resize(end, 0);
        }
        let start = cursor.position;
        // SAFETY: `IBStream::write` gives a non-null (checked) plugin buffer of
        // `num_bytes` readable bytes; the destination was resized to at least
        // `start + count` above, and the plugin's buffer cannot alias this `Vec`.
        unsafe {
            ptr::copy_nonoverlapping(
                buffer as *const u8,
                cursor.bytes[start..].as_mut_ptr(),
                count,
            )
        };
        cursor.position = end;
        if !num_bytes_written.is_null() {
            // SAFETY: non-null (checked); the plugin's own writable out-parameter.
            unsafe { *num_bytes_written = count as int32 };
        }
        kResultOk
    }

    unsafe fn seek(&self, pos: int64, mode: int32, result: *mut int64) -> int32 {
        let Ok(mut cursor) = self.inner.lock() else {
            return kInvalidArgument;
        };
        let origin = match mode {
            mode if mode == IStreamSeekMode_::kIBSeekSet as int32 => 0,
            mode if mode == IStreamSeekMode_::kIBSeekCur as int32 => cursor.position as i64,
            mode if mode == IStreamSeekMode_::kIBSeekEnd as int32 => cursor.bytes.len() as i64,
            _ => return kInvalidArgument,
        };
        let target = origin.saturating_add(pos);
        if target < 0 {
            return kInvalidArgument;
        }
        // Clamped to the end, as the SDK's own `MemoryStream` clamps: a cursor
        // parked past the buffer is a read or a write addressed at memory this
        // stream never has.
        let clamped = (target as u64).min(cursor.bytes.len() as u64) as usize;
        cursor.position = clamped;
        if !result.is_null() {
            // SAFETY: non-null (checked); `seek`'s `result` is the plugin's own
            // writable out-parameter, live for this call.
            unsafe { *result = clamped as int64 };
        }
        kResultOk
    }

    unsafe fn tell(&self, pos: *mut int64) -> int32 {
        let Ok(cursor) = self.inner.lock() else {
            return kInvalidArgument;
        };
        if !pos.is_null() {
            // SAFETY: non-null (checked); `tell`'s `pos` is the plugin's own
            // writable out-parameter, live for this call.
            unsafe { *pos = cursor.position as int64 };
        }
        kResultOk
    }
}

// ---------------------------------------------------------------------------
// Two-chunk state container
// ---------------------------------------------------------------------------

/// Pack a VST3 instance's component and controller chunks into the single
/// opaque blob the seam stores.
///
/// VST3 splits state in two on purpose: the processor's chunk is what the audio
/// engine needs, and the controller's is editor-side presentation the processor
/// must never be handed. Concatenating them without a boundary would make one
/// unrecoverable, and storing only the component chunk would silently lose every
/// editor-only setting on reload — so the container is versioned from the first
/// release rather than after the first migration.
pub fn encode_state(component: &[u8], controller: &[u8]) -> Vec<u8> {
    let mut encoded = Vec::with_capacity(STATE_HEADER_BYTES + component.len() + controller.len());
    encoded.extend_from_slice(STATE_MAGIC);
    encoded.extend_from_slice(&STATE_VERSION.to_le_bytes());
    encoded.extend_from_slice(&(component.len() as u32).to_le_bytes());
    encoded.extend_from_slice(&(controller.len() as u32).to_le_bytes());
    encoded.extend_from_slice(component);
    encoded.extend_from_slice(controller);
    encoded
}

/// Why a VST3 instance could not be opened, activated, saved, restored, or
/// driven through its editor.
///
/// Every variant is built on the control path. The process path reports a
/// refusal through flags and never builds one of these.
#[derive(Debug)]
pub enum Vst3Error {
    /// The stored blob is shorter than its header.
    StateTooShort,
    /// The stored blob does not carry this host's magic.
    StateForeign,
    /// The stored blob was written by a newer state version.
    StateNewerVersion {
        version: u16,
    },
    /// The header's lengths overflow.
    StateImpossibleLength,
    /// The blob is shorter than its header declares.
    StateTruncated,
    /// The descriptor id is not a class id.
    ClassId(ClassIdError),
    /// The bundle's module could not be opened.
    Module(ModuleError),
    /// The bundle's factory lists no class with the descriptor's id.
    ClassNotImplemented {
        bundle: PathBuf,
        descriptor_id: String,
    },
    /// `initialize` refused the host context.
    InitializeRefused {
        name: String,
    },
    /// `createInstance` refused the component.
    FactoryRefusedComponent {
        name: String,
    },
    /// `createInstance` succeeded with no component.
    NoComponent {
        name: String,
    },
    /// `createInstance` refused the controller.
    FactoryRefusedController {
        name: String,
    },
    /// `createInstance` succeeded with no controller.
    NoController {
        name: String,
    },
    /// The component exposes no `IAudioProcessor`.
    NoAudioProcessor {
        name: String,
    },
    /// No bus layout the host can feed was agreed.
    BusLayout(BusLayoutError),
    DeactivationRefused {
        name: String,
    },
    DetectorSetupRefused {
        name: String,
    },
    /// `setupProcessing` refused the host's setup.
    ProcessingSetupRefused {
        name: String,
    },
    /// `setActive(1)` refused.
    ActivateRefused {
        name: String,
    },
    /// An editor is already open on this instance.
    EditorAlreadyOpen {
        name: String,
    },
    /// The instance has no edit controller.
    NoEditController {
        name: String,
    },
    /// The editor refused to open, re-scale or resize.
    Editor(EditorError),
    /// A host-initiated editor operation found no open editor.
    NoOpenEditor {
        name: String,
    },
    /// `setupProcessing` refused after a latency change.
    LatencyResetupRefused {
        name: String,
    },
    /// `setActive(1)` refused after a latency change.
    LatencyReactivationRefused {
        name: String,
    },
    /// The component would not write its state.
    ProcessorStateUnreported {
        name: String,
    },
    /// The component refused the stored state.
    ProcessorStateRefused {
        name: String,
    },
}

impl std::fmt::Display for Vst3Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::StateTooShort => f.write_str("VST3 state is too short to carry its own header"),
            Self::StateForeign => f.write_str("VST3 state was not written by this host"),
            Self::StateNewerVersion { version } => write!(
                f,
                "VST3 state version {version} was written by a newer host and cannot be read"
            ),
            Self::StateImpossibleLength => {
                f.write_str("VST3 state declares more bytes than can exist")
            }
            Self::StateTruncated => {
                f.write_str("VST3 state is shorter than its own header declares")
            }
            Self::ClassId(error) => write!(f, "{error}"),
            Self::Module(error) => write!(f, "{error}"),
            Self::ClassNotImplemented {
                bundle,
                descriptor_id,
            } => write!(
                f,
                "[VST3] '{}' does not implement class {descriptor_id}; its own factory lists no \
                 such class",
                bundle.display()
            ),
            Self::InitializeRefused { name } => write!(f, "[VST3] '{name}' refused to initialize"),
            Self::FactoryRefusedComponent { name } => {
                write!(f, "[VST3] factory refused to create '{name}'")
            }
            Self::NoComponent { name } => {
                write!(f, "[VST3] factory returned no component for '{name}'")
            }
            Self::FactoryRefusedController { name } => {
                write!(f, "[VST3] factory refused the controller of '{name}'")
            }
            Self::NoController { name } => {
                write!(f, "[VST3] factory returned no controller for '{name}'")
            }
            Self::NoAudioProcessor { name } => {
                write!(f, "[VST3] '{name}' exposes no audio processor")
            }
            Self::BusLayout(error) => write!(f, "{error}"),
            Self::DeactivationRefused { name } => {
                write!(f, "[VST3] '{name}' refused component deactivation")
            }
            Self::DetectorSetupRefused { name } => {
                write!(
                    f,
                    "[VST3] '{name}' refused the selected detector activation or changed its layout"
                )
            }
            Self::ProcessingSetupRefused { name } => {
                write!(f, "[VST3] '{name}' refused the host's processing setup")
            }
            Self::ActivateRefused { name } => write!(f, "[VST3] '{name}' refused to activate"),
            Self::EditorAlreadyOpen { name } => {
                write!(f, "[VST3] '{name}' already has an open editor")
            }
            Self::NoEditController { name } => write!(
                f,
                "[VST3] '{name}' has no edit controller, and so no editor"
            ),
            Self::Editor(error) => write!(f, "{error}"),
            Self::NoOpenEditor { name } => {
                write!(f, "[VST3] '{name}' has no open editor to address")
            }
            Self::LatencyResetupRefused { name } => {
                write!(f, "[VST3] '{name}' refused re-setup after a latency change")
            }
            Self::LatencyReactivationRefused { name } => write!(
                f,
                "[VST3] '{name}' refused reactivation after a latency change"
            ),
            Self::ProcessorStateUnreported { name } => {
                write!(f, "[VST3] '{name}' refused to report its processor state")
            }
            Self::ProcessorStateRefused { name } => write!(
                f,
                "[VST3] '{name}' refused the processor state saved in this project"
            ),
        }
    }
}

impl std::error::Error for Vst3Error {}

impl From<ClassIdError> for Vst3Error {
    fn from(error: ClassIdError) -> Self {
        Self::ClassId(error)
    }
}

impl From<ModuleError> for Vst3Error {
    fn from(error: ModuleError) -> Self {
        Self::Module(error)
    }
}

impl From<BusLayoutError> for Vst3Error {
    fn from(error: BusLayoutError) -> Self {
        Self::BusLayout(error)
    }
}

impl From<EditorError> for Vst3Error {
    fn from(error: EditorError) -> Self {
        Self::Editor(error)
    }
}

/// Split a stored blob back into the two chunks, refusing anything this host did
/// not write.
pub fn decode_state(encoded: &[u8]) -> Result<(Vec<u8>, Vec<u8>), Vst3Error> {
    if encoded.len() < STATE_HEADER_BYTES {
        return Err(Vst3Error::StateTooShort);
    }
    if &encoded[..4] != STATE_MAGIC {
        return Err(Vst3Error::StateForeign);
    }
    let version = u16::from_le_bytes([encoded[4], encoded[5]]);
    if version != STATE_VERSION {
        return Err(Vst3Error::StateNewerVersion { version });
    }
    let component_len =
        u32::from_le_bytes([encoded[6], encoded[7], encoded[8], encoded[9]]) as usize;
    let controller_len =
        u32::from_le_bytes([encoded[10], encoded[11], encoded[12], encoded[13]]) as usize;
    let expected = STATE_HEADER_BYTES
        .checked_add(component_len)
        .and_then(|total| total.checked_add(controller_len))
        .ok_or(Vst3Error::StateImpossibleLength)?;
    if encoded.len() < expected {
        return Err(Vst3Error::StateTruncated);
    }
    let component_end = STATE_HEADER_BYTES + component_len;
    Ok((
        encoded[STATE_HEADER_BYTES..component_end].to_vec(),
        encoded[component_end..component_end + controller_len].to_vec(),
    ))
}

// ---------------------------------------------------------------------------
// Host-owned connection proxies
// ---------------------------------------------------------------------------

/// The host object one half of a split plugin is connected to.
///
/// VST3 delivers an `IMessage` by calling `notify` on the peer's connection
/// point, which runs the peer's code on whichever thread raised the message. A
/// processor reporting a meter level from inside `process` would therefore run
/// controller code on the audio thread. The host takes that decision instead:
/// every message is parked here with the half it is bound for, and the control
/// path delivers it.
struct Vst3ConnectionProxy {
    state: Arc<Vst3HostState>,
    /// The half a message arriving here is bound for — the *peer* of whichever
    /// half was handed this proxy.
    peer: MessageTarget,
}

impl Class for Vst3ConnectionProxy {
    type Interfaces = (IConnectionPoint,);
}

impl IConnectionPointTrait for Vst3ConnectionProxy {
    /// The host connected both ends itself, so a plugin connecting back tells
    /// this proxy nothing it does not already hold.
    unsafe fn connect(&self, other: *mut IConnectionPoint) -> tresult {
        if other.is_null() {
            return kInvalidArgument;
        }
        kResultOk
    }

    unsafe fn disconnect(&self, _other: *mut IConnectionPoint) -> tresult {
        kResultOk
    }

    unsafe fn notify(&self, message: *mut IMessage) -> tresult {
        // SAFETY: `IConnectionPoint::notify` passes null, which `from_raw` maps to
        // `None`, or a message the plugin keeps alive for this call; it is
        // retained before the call returns.
        let Some(message) = (unsafe { ComRef::from_raw(message) }) else {
            return kInvalidArgument;
        };
        if self.state.defer_message(self.peer, message.to_com_ptr()) {
            return kResultOk;
        }
        // The deferral buffer is full. Reported rather than swallowed: a half
        // that believes it told the other something it never did is a bug with
        // no symptom of its own.
        kResultFalse
    }
}

/// The pair of proxies one split plugin is wired through.
struct ConnectionProxyPair {
    /// Handed to the component; anything arriving is bound for the controller.
    for_component: ComPtr<IConnectionPoint>,
    /// Handed to the controller; anything arriving is bound for the component.
    for_controller: ComPtr<IConnectionPoint>,
}

impl ConnectionProxyPair {
    fn new(state: Arc<Vst3HostState>) -> Option<Self> {
        Some(Self {
            for_component: ComWrapper::new(Vst3ConnectionProxy {
                state: Arc::clone(&state),
                peer: MessageTarget::Controller,
            })
            .to_com_ptr()?,
            for_controller: ComWrapper::new(Vst3ConnectionProxy {
                state,
                peer: MessageTarget::Component,
            })
            .to_com_ptr()?,
        })
    }
}

// ---------------------------------------------------------------------------
// An instantiated, unactivated plugin
// ---------------------------------------------------------------------------

/// One VST3 plugin's component and edit controller, created, initialised and
/// wired together — and nothing more.
///
/// Kept apart from [`Vst3Wrapper`] because instantiation and activation are two
/// different questions with two different callers. The scanner wants a plugin it
/// can interrogate and throw away, and activating one to read its parameter list
/// would make it allocate its processing buffers for a question about metadata.
///
/// Field order is drop order, and it is load-bearing: the plugin's own objects
/// are released before the host context they hold a pointer to, and both before
/// the module whose code their vtables live in.
pub struct Vst3Instance {
    /// The controller's connection point, held so it can be disconnected.
    controller_connection: Option<ComPtr<IConnectionPoint>>,
    /// The component's connection point, held so it can be disconnected.
    component_connection: Option<ComPtr<IConnectionPoint>>,
    /// `IEditController`, when the plugin has one. A combined class answers with
    /// the same object as `component`.
    controller: Option<ComPtr<IEditController>>,
    component: ComPtr<IComponent>,
    /// Whether `controller` is the same object as `component`. A combined class
    /// is initialised and terminated once, not twice.
    controller_is_component: bool,
    /// The host objects the plugin's two halves are connected to instead of to
    /// each other. Declared after the plugin's own objects so they are released
    /// only once nothing can call back into them.
    proxies: Option<ConnectionProxyPair>,
    host: Vst3HostContext,
    /// Kept alive for the instance's whole life. `None` only for a factory built
    /// in-process by a test.
    _module: Option<Arc<Vst3Module>>,
    name: String,
    /// Whether the factory calls this class an instrument. Read once here,
    /// because the factory is only in hand while the instance is being created
    /// and the audio thread may not walk a class list.
    is_instrument: bool,
}

// SAFETY: the fields are COM pointers this struct owns (released in `Drop`),
// the host context and the module `Arc`. VST3 binds lifecycle calls to the
// host's main thread, which this type does not enforce: it holds because the
// embedding host constructs and drops every instance on its UI thread and
// otherwise reaches it only through its owner's exclusive access seam.
unsafe impl Send for Vst3Instance {}
// SAFETY: `&self` methods call into the plugin (`accepts_midi`, the state and
// connection calls), so shared access from two threads at once is not sound
// from this type alone. It holds because its only holders — a `Vst3Wrapper`
// behind the embedding host's access seam, or the scanner on its own thread —
// never share one across threads concurrently.
unsafe impl Sync for Vst3Instance {}

impl Vst3Instance {
    /// Open a bundle and instantiate the class the descriptor names, without
    /// activating it.
    ///
    /// `descriptor_id` is the class CID as 32 hex characters, which is what the
    /// scanner publishes and what a saved project stores.
    pub fn open(bundle_path: &Path, descriptor_id: &str) -> Result<Self, Vst3Error> {
        let class_id = parse_class_id(descriptor_id)?;
        let host = Vst3HostContext::new();
        let module = Vst3Module::open(bundle_path)?;

        // The factory is the only authority on which classes a bundle carries.
        // A bundle's `moduleinfo.json` is an unsigned side-car file, so a CID
        // read from it may name a class this binary does not implement — or one
        // that belongs to somebody else's plugin, which is how an early-ranked
        // copy evicts the genuine registration of the plugin it names.
        if !factory_declares_class(module.factory(), &class_id) {
            return Err(Vst3Error::ClassNotImplemented {
                bundle: bundle_path.to_path_buf(),
                descriptor_id: descriptor_id.to_string(),
            });
        }

        let name = class_name(module.factory(), &class_id)
            .unwrap_or_else(|| bundle_name(bundle_path).to_string());
        let factory = module.factory().clone();
        Self::create(Some(module), &factory, host, &class_id, &name)
    }

    /// Instantiate against an already-obtained factory.
    ///
    /// Separate from [`Vst3Instance::open`] so the whole instantiation path is
    /// reachable from a test with an in-process factory — no `.vst3` binary,
    /// which CI does not have and must not execute.
    pub fn create(
        module: Option<Arc<Vst3Module>>,
        factory: &ComPtr<IPluginFactory>,
        host: Vst3HostContext,
        class_id: &TUID,
        name: &str,
    ) -> Result<Self, Vst3Error> {
        let component = create_component(factory, class_id, name)?;

        // SAFETY: `component` was just created by the factory and has not been
        // initialised. A failed `initialize` is released without `terminate` —
        // the plugin never reached the state `terminate` undoes.
        unsafe {
            if component.initialize(host.as_unknown()) != kResultOk {
                return Err(Vst3Error::InitializeRefused {
                    name: name.to_string(),
                });
            }
        }

        let mut instance = Self {
            controller_connection: None,
            component_connection: None,
            controller: None,
            component,
            controller_is_component: false,
            proxies: None,
            host,
            _module: module,
            name: name.to_string(),
            is_instrument: class_is_instrument(factory, class_id),
        };
        instance.attach_controller(factory);
        Ok(instance)
    }

    pub fn component(&self) -> &ComPtr<IComponent> {
        &self.component
    }

    pub fn controller(&self) -> Option<&ComPtr<IEditController>> {
        self.controller.as_ref()
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    /// Whether the factory calls this class an instrument, as read at creation.
    pub fn is_instrument(&self) -> bool {
        self.is_instrument
    }

    /// Whether the plugin declares an event input bus.
    ///
    /// The only honest answer to "does this accept MIDI": VST3 states it in the
    /// plugin's own bus declaration, so nothing here has to assume.
    pub fn accepts_midi(&self) -> bool {
        // SAFETY: the component is live and initialised.
        unsafe {
            self.component.getBusCount(
                MediaTypes_::kEvent as int32,
                BusDirections_::kInput as int32,
            ) > 0
        }
    }

    /// Find the plugin's edit controller and wire it to the component.
    ///
    /// A combined class answers `queryInterface` for `IEditController` on the
    /// component itself; only when it does not does the paired controller class
    /// get created, initialised and connected. Asking the component first is the
    /// order the SDK's own host uses, and it is what keeps a combined class from
    /// being initialised twice — which a plugin is entitled to treat as a fault.
    ///
    /// A plugin with no controller is legal: it has no parameters and no editor,
    /// so failing to find one is not an error.
    fn attach_controller(&mut self, factory: &ComPtr<IPluginFactory>) {
        if let Some(controller) = self.component.cast::<IEditController>() {
            self.controller_is_component = true;
            self.controller = Some(controller);
            self.set_component_handler();
            return;
        }

        let Some(controller_class) = self.controller_class_id() else {
            return;
        };
        let Ok(controller) = create_controller(factory, &controller_class, &self.name) else {
            return;
        };

        // SAFETY: freshly created, not yet initialised. On refusal it is dropped
        // without `terminate`, which it never earned.
        unsafe {
            if controller.initialize(self.host.as_unknown()) != kResultOk {
                return;
            }
        }

        self.controller = Some(controller);
        self.set_component_handler();
        self.connect_component_and_controller();
        self.show_controller_the_processor_state();
    }

    /// Hand the controller the processor's current state, once, at
    /// instantiation.
    ///
    /// The SDK's own host does this immediately after connecting the two halves,
    /// and for a split plugin it is the only thing that agrees them: the
    /// controller boots on its parameter defaults, while the component boots on
    /// whatever state it restored or was built with. Skipping it opens the
    /// editor on values the processor is not using.
    ///
    /// A combined class already is the component, so there is nothing to carry
    /// across and asking it to read its own state back is work with no effect.
    fn show_controller_the_processor_state(&self) {
        if self.controller_is_component {
            return;
        }
        let Some(controller) = &self.controller else {
            return;
        };
        // SAFETY: control path only; both objects are live and initialised.
        let Some(processor_state) = read_chunk(|stream| unsafe { self.component.getState(stream) })
        else {
            return;
        };
        // SAFETY: control path only; the controller is live and initialised, and
        // `stream` is the host stream `write_chunk` keeps alive for the call.
        write_chunk(&processor_state, |stream| unsafe {
            controller.setComponentState(stream)
        });
    }

    fn controller_class_id(&self) -> Option<TUID> {
        let mut class_id: TUID = [0; 16];
        // SAFETY: `component` is live and initialised; `class_id` is a valid out
        // parameter of exactly the declared size.
        let result = unsafe { self.component.getControllerClassId(&mut class_id) };
        (result == kResultOk).then_some(class_id)
    }

    fn set_component_handler(&self) {
        let Some(controller) = &self.controller else {
            return;
        };
        // SAFETY: the handler is owned by `self.host`, which outlives every
        // plugin object in field order, and the pointer is borrowed rather than
        // owned so the plugin's own retain governs its lifetime.
        unsafe {
            controller.setComponentHandler(self.host.component_handler());
        }
    }

    /// Put the host between the component's and the controller's connection
    /// points.
    ///
    /// A split plugin talks to itself across this pair, and a plugin whose
    /// halves are never connected loses every processor-to-editor update — the
    /// classic symptom being an editor whose meters never move. Connecting them
    /// to *each other* is the other failure: `notify` then runs the peer's code
    /// on whichever thread raised the message, and a processor that reports a
    /// meter level from inside `process` would run controller code on the audio
    /// thread.
    ///
    /// So each half is connected to a host object that owns the delivery
    /// decision instead, which is what the SDK's own connection proxy exists
    /// for. Every message is parked and handed on by
    /// [`Vst3Wrapper::deliver_deferred_messages`]: the host cannot tell which
    /// thread a plugin called from, and parking costs one control-path hop
    /// where guessing costs the audio thread.
    fn connect_component_and_controller(&mut self) {
        let Some(controller) = &self.controller else {
            return;
        };
        let (Some(component_point), Some(controller_point)) = (
            self.component.cast::<IConnectionPoint>(),
            controller.cast::<IConnectionPoint>(),
        ) else {
            return;
        };
        let Some(proxies) = ConnectionProxyPair::new(Arc::clone(&self.host.state)) else {
            return;
        };

        // SAFETY: `component_point` is a live reference on the component this
        // instance owns, and the proxy outlives it (field order).
        unsafe { component_point.connect(proxies.for_component.as_ptr()) };
        // SAFETY: `controller_point` is a live reference on the controller this
        // instance owns, and the proxy outlives it (field order).
        unsafe { controller_point.connect(proxies.for_controller.as_ptr()) };
        self.component_connection = Some(component_point);
        self.controller_connection = Some(controller_point);
        self.proxies = Some(proxies);
    }
}

impl Drop for Vst3Instance {
    fn drop(&mut self) {
        // The order below is the reverse of construction, which is what VST3
        // requires; every object is live until the fields drop after this body.
        if let Some(proxies) = &self.proxies {
            if let Some(component_point) = self.component_connection.as_ref() {
                // SAFETY: the component's connection point is retained by this
                // field, and the proxy it was connected to is still alive.
                unsafe { component_point.disconnect(proxies.for_component.as_ptr()) };
            }
            if let Some(controller_point) = self.controller_connection.as_ref() {
                // SAFETY: the controller's connection point is retained by this
                // field, and the proxy it was connected to is still alive.
                unsafe { controller_point.disconnect(proxies.for_controller.as_ptr()) };
            }
        }

        if let Some(controller) = &self.controller {
            // SAFETY: the controller is retained by this field; null is how VST3
            // clears the handler so the plugin stops calling back into it.
            unsafe { controller.setComponentHandler(ptr::null_mut()) };
            if !self.controller_is_component {
                // SAFETY: a separate controller is initialised only once, in
                // `attach_controller`, and this is its one matching `terminate`.
                unsafe { controller.terminate() };
            }
        }
        // SAFETY: `create` stores the component only after `initialize`
        // succeeded, and this is its one matching `terminate`.
        unsafe { self.component.terminate() };
    }
}

// ---------------------------------------------------------------------------
// The wrapper
// ---------------------------------------------------------------------------

/// An activated choice, with the previous configuration held until graph
/// publication accepts it. Bus rows never leave the format wrapper.
pub struct PreparedVst3Detector {
    identity: Vst3LiveAudioPortId,
    rollback: Option<DetectorConfiguration>,
}

impl PreparedVst3Detector {
    pub fn identity(&self) -> Vst3LiveAudioPortId {
        self.identity
    }
}

struct DetectorConfiguration {
    row: Option<usize>,
    latency: u32,
}

/// A loaded, activated VST3 plugin, in the vocabulary the seam speaks.
///
/// Field order is drop order: the wrapper's own `Drop` leaves the processing and
/// active states before `instance` releases the plugin.
pub struct Vst3Wrapper {
    /// The open editor, if one is. First field because it holds objects the
    /// plugin's controller created, and those must be released before `instance`
    /// terminates the plugin that owns them.
    editor: Option<Vst3Editor>,
    processor: Option<ComPtr<IAudioProcessor>>,
    instance: Vst3Instance,

    /// Whether the plugin offers an editor, as answered once by its own
    /// `createView`. Cached because that answer costs a real view creation and
    /// the question is asked on every editor open, every capability report and
    /// every close.
    has_editor: OnceLock<bool>,
    /// How the host resizes the window an editor is drawn into, once it has told
    /// the backend. Held here rather than in the editor because it is installed
    /// before the editor exists.
    editor_window: Option<EditorWindowResizer>,
    /// The display scale the host window an editor will be parented into runs
    /// at, as the shell measured it. Held here for the same reason the resizer
    /// is: it is stated before the editor exists.
    editor_scale: f64,

    descriptor_id: String,
    sample_rate: f64,
    /// The `ProcessModes_` value this instance was built with, stated in every
    /// `setupProcessing` and every `ProcessData`. Held as the format's own
    /// value so a block reads a field rather than converting one.
    process_mode: int32,
    activated: bool,
    accepts_midi: bool,
    processing: Arc<ProcessingGate>,

    /// Preallocated audio scratch. The plugin is handed pointers into these.
    input_scratch: Box<[[f32; MAX_BUFFER]; CHANNELS]>,
    output_scratch: Box<[[f32; MAX_BUFFER]; CHANNELS]>,
    parameter_changes: ComWrapper<HostParameterChanges>,
    event_list: ComWrapper<HostEventList>,
    /// The `outputParameterChanges` list: what the processor reports back.
    output_parameter_changes: ComWrapper<HostParameterChanges>,
    output_events: ComWrapper<HostOutputEventList>,
    output_note_producer: OutputNoteProducer,
    /// The notes the plugin produced, for the control path to drain.
    output_notes: Arc<OutputNoteQueue>,
    /// The plugin's read-only parameters — meters and readouts — in ascending
    /// order, so a block can tell a readout from a value without asking the
    /// controller. Read at construction, on a component reload, and after
    /// `kParamTitlesChanged` or `kMidiCCAssignmentChanged`.
    read_only_parameters: Vec<ParamID>,
    process_context: Box<ProcessContext>,
    has_transport: bool,
    /// Scratch the audio thread drains editor gestures into, so draining costs
    /// no allocation.
    gesture_scratch: Box<[HostParameterUpdate; MAX_PARAMETER_QUEUES]>,
    /// The writes of failed `process` calls, waiting for a call to succeed.
    /// Apart from the gesture queue, which holds what no block has carried:
    /// whatever waits there for one of these parameters is newer.
    failed_writes: HeldHostWrites,
    /// The parameters the staged block resends from `failed_writes`;
    /// `resent_count` are live.
    resent: Box<[ParamID; MAX_PARAMETER_GESTURES]>,
    resent_count: usize,
    /// Which parameter each MIDI controller, the pitch wheel and channel
    /// pressure drive, as the plugin's `IMidiMapping` answered on the control
    /// path, read whenever `read_only_parameters` is.
    midi_controller_assignments: MidiControllerAssignments,
    /// The block's mapped channel messages, `(parameter, offset, value)`,
    /// waiting for the parameter list to be staged; `midi_parameter_count`
    /// are live.
    midi_parameter_scratch: Box<[(ParamID, u32, ParamValue); MAX_MIDI_EVENTS_PER_BLOCK]>,
    midi_parameter_count: usize,

    /// The audio buses this instance runs with, agreed at activation.
    bus_layout: BusLayout,
    input_programme: Option<ProgrammeBinding>,
    detector: Option<(usize, Vst3LiveAudioPortId)>,
    detector_scratch: Box<[f32; MAX_BUFFER]>,
    output_programme: Option<ProgrammeBinding>,
    audio_ports: Result<Vec<AudioPort>, AudioPortLayoutUnavailable>,
    /// Bitmasks of audio buses previously activated by this host (`1u64 << index`),
    /// preserved across `setActive(0)` restarts and mid-pass errors because VST3
    /// `setActive(0)` does not reset per-bus activation state.
    active_input_buses: u64,
    active_output_buses: u64,
    input_bus_buffers: ProcessBusBuffers,
    output_bus_buffers: ProcessBusBuffers,
    /// Consecutive blocks in which the plugin has refused to start processing.
    processing_start_refusals: u32,
    /// The gate's start request those refusals answered. A later one is a new
    /// episode with a fresh retry budget. Audio thread plain write.
    refused_start_request: u32,
    /// Whether the plugin has refused a `process` call. Raised by the audio
    /// thread, which may not allocate or take the I/O lock, and read by the
    /// control path, which is the only thread that may report it.
    process_refused: bool,
    /// Whether a block passed through untouched because the plugin was not in
    /// the processing state while the host wanted it there — its start was
    /// refused. A requested stop is not this. Raised by the audio thread, read
    /// by the control path, like the process-failure latch above. The block is
    /// still passed through: only a caller that needs every block processed
    /// (an offline print) refuses on it. Never cleared: it records that a block
    /// was passed, not that a refusal stands now.
    processing_start_refused: bool,
    /// Whether a block has found a refusal that still stands, which raised the
    /// service hint once. Cleared when the start succeeds, or when a block or a
    /// service check finds the host no longer wants processing: the block raises
    /// the hint so the control path retracts the refusal, and the check is that
    /// retraction. The control path reads it to say whether the slot is out of
    /// service now. A plain bool: the service check holds the wrapper
    /// exclusively, so no block runs beside it.
    start_refusal_signalled: bool,
    /// Whether that refusal has already been reported. A plugin that refuses
    /// every block would otherwise print once per control visit for the rest of
    /// the session.
    process_refusal_reported: bool,
    /// Whether lost parameter edits have already been reported.
    dropped_edits_reported: bool,
    /// Whether lost processor reports have already been reported.
    dropped_reports_reported: bool,
    /// The restart flags this host does not act on, as last reported. Held so a
    /// flag word that stops growing stops printing.
    reported_restart_flags: int32,
    /// Why the instance is out of service after a component restart left it
    /// with buses this host cannot route. While set the instance is inactive
    /// and every block is handled as for a failed slot, never processed with
    /// the geometry it had before the restart.
    layout_refusal: Option<String>,
    /// Whether that refusal has already been reported.
    layout_refusal_reported: bool,
    /// The out-of-service reason this wrapper last answered `take_service_change`
    /// with, so a state it already published is not published again.
    published_out_of_service: Option<String>,
    /// Whether the factory calls this class an instrument. Copied off the
    /// instance at activation so the audio thread reads a plain bool.
    is_instrument: bool,
}

// SAFETY: beyond the `Vst3Instance` it owns, the fields are COM pointers, boxed
// scratch and host objects built on `Cell`s, all owned here. The type does not
// pin itself to a thread; it holds because the embedding host constructs and
// drops it on its UI thread and reaches it otherwise only through its exclusive
// access seam (`SharedHostedPlugin` in `sourdaw-native`).
unsafe impl Send for Vst3Wrapper {}
// SAFETY: `&self` methods call into the plugin (`get_parameters`, `get_state`,
// `deliver_deferred_messages`, `latency_samples`, `tail_samples`) and the event
// and parameter lists are `Cell`-based, so shared access from two threads at
// once is not sound from this type alone. It holds because the embedding host's
// access seam serialises every reference, shared or exclusive, to one holder.
unsafe impl Sync for Vst3Wrapper {}

impl Vst3Wrapper {
    /// Load a bundle, instantiate the class the descriptor names, and activate
    /// it at the given sample rate.
    pub fn new(
        bundle_path: &Path,
        descriptor_id: &str,
        sample_rate: f64,
    ) -> Result<Self, Vst3Error> {
        Self::new_with_mode(
            bundle_path,
            descriptor_id,
            sample_rate,
            ProcessMode::Realtime,
        )
    }

    /// [`Vst3Wrapper::new`], with the process mode the plugin is set up in and
    /// told on every block.
    pub fn new_with_mode(
        bundle_path: &Path,
        descriptor_id: &str,
        sample_rate: f64,
        mode: ProcessMode,
    ) -> Result<Self, Vst3Error> {
        let instance = Vst3Instance::open(bundle_path, descriptor_id)?;
        Self::activated_with_mode(instance, parse_class_id(descriptor_id)?, sample_rate, mode)
    }

    /// Activate an already-instantiated plugin. Separate so a test can build the
    /// instance from an in-process factory.
    pub fn activated(
        instance: Vst3Instance,
        class_id: TUID,
        sample_rate: f64,
    ) -> Result<Self, Vst3Error> {
        Self::activated_with_mode(instance, class_id, sample_rate, ProcessMode::Realtime)
    }

    /// [`Vst3Wrapper::activated`], in the given process mode.
    pub fn activated_with_mode(
        instance: Vst3Instance,
        class_id: TUID,
        sample_rate: f64,
        mode: ProcessMode,
    ) -> Result<Self, Vst3Error> {
        let (output_note_producer, output_notes) = OutputNoteQueue::default_channel();
        let mut wrapper = Self {
            editor: None,
            processor: None,
            accepts_midi: instance.accepts_midi(),
            is_instrument: instance.is_instrument(),
            instance,
            has_editor: OnceLock::new(),
            editor_window: None,
            editor_scale: DEFAULT_EDITOR_CONTENT_SCALE,
            descriptor_id: format_class_id(&class_id),
            sample_rate,
            process_mode: vst3_process_mode(mode),
            activated: false,
            processing: Arc::new(ProcessingGate::default()),
            input_scratch: Box::new([[0.0; MAX_BUFFER]; CHANNELS]),
            output_scratch: Box::new([[0.0; MAX_BUFFER]; CHANNELS]),
            parameter_changes: ComWrapper::new(HostParameterChanges::new()),
            event_list: ComWrapper::new(HostEventList::new()),
            output_parameter_changes: ComWrapper::new(HostParameterChanges::new()),
            output_events: ComWrapper::new(HostOutputEventList::new()),
            output_note_producer,
            output_notes,
            read_only_parameters: Vec::new(),
            process_context: Box::new(empty_process_context(sample_rate)),
            has_transport: false,
            gesture_scratch: Box::new([HostParameterUpdate::default(); MAX_PARAMETER_QUEUES]),
            failed_writes: HeldHostWrites::new(MAX_PARAMETER_GESTURES),
            resent: Box::new([0; MAX_PARAMETER_GESTURES]),
            resent_count: 0,
            midi_controller_assignments: MidiControllerAssignments::none(),
            midi_parameter_scratch: Box::new([(0, 0, 0.0); MAX_MIDI_EVENTS_PER_BLOCK]),
            midi_parameter_count: 0,
            bus_layout: BusLayout::default(),
            input_programme: None,
            detector: None,
            detector_scratch: Box::new([0.0; MAX_BUFFER]),
            output_programme: None,
            audio_ports: Err(AudioPortLayoutUnavailable::Inactive),
            active_input_buses: 0,
            active_output_buses: 0,
            input_bus_buffers: ProcessBusBuffers::default(),
            output_bus_buffers: ProcessBusBuffers::default(),
            processing_start_refusals: 0,
            refused_start_request: 0,
            process_refused: false,
            processing_start_refused: false,
            start_refusal_signalled: false,
            process_refusal_reported: false,
            dropped_edits_reported: false,
            dropped_reports_reported: false,
            reported_restart_flags: 0,
            layout_refusal: None,
            layout_refusal_reported: false,
            published_out_of_service: None,
        };
        wrapper.read_controller_caches();
        wrapper.activate()?;
        // A plugin may ask for a re-read while activating, before the wake
        // that would carry it is installed.
        wrapper.re_read_controller();
        Ok(wrapper)
    }

    /// Read what the wrapper keeps from the controller: the read-only
    /// parameters and the MIDI controller assignments. **Control path, on the
    /// UI thread**, which VST3 binds the controller to.
    fn read_controller_caches(&mut self) {
        self.read_only_parameters = self
            .instance
            .controller()
            .map(read_only_parameter_ids)
            .unwrap_or_default();
        self.midi_controller_assignments = self.instance.controller().map_or_else(
            MidiControllerAssignments::none,
            MidiControllerAssignments::read,
        );
    }

    /// Find the component's audio processor and bring the component up on it.
    /// Entering the processing state is left to the processing thread — the
    /// audio thread, or an offline instance's render thread — which is the only
    /// thread that enters it once blocks flow.
    fn activate(&mut self) -> Result<(), Vst3Error> {
        let Some(processor) = self.instance.component().cast::<IAudioProcessor>() else {
            return Err(Vst3Error::NoAudioProcessor {
                name: self.instance.name().to_string(),
            });
        };
        // SAFETY: `activate` runs once, from `activated`, on an instance that
        // `Vst3Instance::create` initialised and never activated; `processor` is
        // that component's own audio processor.
        unsafe { self.configure_and_activate(&processor) }?;
        self.processor = Some(processor);
        Ok(())
    }

    /// Negotiate buses, activate them, declare the processing setup, and make
    /// the component active — the whole of what an inactive component needs
    /// before blocks, and the order VST3 defines it in.
    ///
    /// # Safety
    /// The component must be initialised and inactive, `processor` must be its
    /// own audio processor, and the caller must hold exclusive access, so no
    /// `process` runs concurrently.
    unsafe fn configure_and_activate(
        &mut self,
        processor: &ComPtr<IAudioProcessor>,
    ) -> Result<(), Vst3Error> {
        let component = self.instance.component();

        // Before activation, because `setBusArrangements` is only defined
        // while the component is inactive — and after it, every block's
        // shape is fixed by what the plugin agreed to here.
        // SAFETY: this fn's contract makes the component initialised and
        // inactive and `processor` its own audio processor.
        let negotiated = unsafe {
            negotiate_bus_layout(
                component,
                processor,
                &mut self.active_input_buses,
                &mut self.active_output_buses,
                self.instance.name(),
            )
        }?;
        let bus_layout = negotiated.geometry;

        // SAFETY: the component is initialised and still inactive, the only
        // state in which bus activation is defined, and `bus_layout` was just
        // negotiated from this component.
        unsafe {
            activate_audio_buses(
                component,
                BusDirection::Input,
                &bus_layout.inputs,
                negotiated.input_programme,
                &mut self.active_input_buses,
                self.instance.name(),
            )
        }?;
        // SAFETY: as above; the component is initialised and inactive.
        unsafe {
            activate_audio_buses(
                component,
                BusDirection::Output,
                &bus_layout.outputs,
                negotiated.output_programme,
                &mut self.active_output_buses,
                self.instance.name(),
            )
        }?;
        validate_process_bus_widths(&bus_layout, self.instance.name())?;
        if self.accepts_midi {
            // SAFETY: as above; the component is initialised and inactive.
            unsafe { activate_first_event_bus(component) };
        }

        let mut setup = self.process_setup();
        // SAFETY: the component is initialised and inactive, the state
        // `setupProcessing` requires; `setup` is a live local read during the call.
        if unsafe { processor.setupProcessing(&mut setup) } != kResultOk {
            return Err(Vst3Error::ProcessingSetupRefused {
                name: self.instance.name().to_string(),
            });
        }

        // SAFETY: the component is initialised, set up and inactive; the caller's
        // exclusive access keeps any `process` from running concurrently.
        if unsafe { component.setActive(1) } != kResultOk {
            return Err(Vst3Error::ActivateRefused {
                name: self.instance.name().to_string(),
            });
        }

        // Every geometry-dependent allocation happens here, on the control
        // path: a block reads the bus count out of these arrays rather than out
        // of the plugin, and growing them would be an allocation on the audio
        // thread.
        self.input_bus_buffers = ProcessBusBuffers::new(&bus_layout.inputs);
        self.output_bus_buffers = ProcessBusBuffers::new(&bus_layout.outputs);
        self.bus_layout = bus_layout;
        self.detector = None;
        self.input_programme = negotiated.input_programme;
        self.output_programme = negotiated.output_programme;
        self.audio_ports = negotiated.ports;
        self.activated = true;
        self.processing_start_refusals = 0;
        // The first audio block enters the processing state, on the thread VST3
        // requires for it.
        self.processing.request_start();
        Ok(())
    }

    fn process_setup(&self) -> ProcessSetup {
        ProcessSetup {
            processMode: self.process_mode,
            symbolicSampleSize: SymbolicSampleSizes_::kSample32 as int32,
            maxSamplesPerBlock: MAX_BUFFER as int32,
            sampleRate: self.sample_rate,
        }
    }

    /// Whether the plugin has flagged a latency change not yet polled. Reads
    /// the host's flag only; the plugin is not called.
    pub fn has_pending_latency_change(&self) -> bool {
        self.instance.host.state.is_latency_dirty()
    }

    /// The per-instance host state the plugin's callbacks write into.
    pub fn host_state(&self) -> Arc<Vst3HostState> {
        Arc::clone(&self.instance.host.state)
    }

    /// The queue this plugin's own editor edits land in. Clone it to drain
    /// without holding the wrapper.
    pub fn parameter_event_queue(&self) -> Arc<PluginParameterEventQueue> {
        self.instance.host.state.parameter_event_queue()
    }

    /// Install the wake fired when this plugin flags a latency change. First
    /// install wins, so the wake cannot be hijacked mid-life.
    pub fn set_latency_change_notifier(&self, notifier: LatencyChangeNotifier) -> bool {
        self.instance.host.state.set_latency_notifier(notifier)
    }

    /// Install the wake fired for every plugin-initiated ask this host answers
    /// off the calling thread — today, the `IComponentHandler2::setDirty`
    /// report that an edit the plugin made itself is unsaved. First install
    /// wins; a second call reports `false`.
    pub fn set_plugin_host_request_notifier(&self, notifier: PluginHostRequestNotifier) -> bool {
        self.instance.host.state.set_request_notifier(notifier)
    }

    // ── Editor ──────────────────────────────────────────────────────────

    /// Whether this plugin offers an editor.
    ///
    /// `createView` is the only question VST3 has, and asking it creates a real
    /// view — so the answer is cached and the probe runs once per instance. The
    /// first ask runs on whatever thread made it, which makes the first ask the
    /// caller's to place: the load path is that first ask, and it carries the
    /// question to the shell's UI thread (`editor_support_on_ui_thread` in
    /// `sourdaw-native`) before any window exists, so every later capability
    /// read — the engine record's own flag, `is_plugin_gui_supported`, the open
    /// path's pre-check — answers from this cache and creates no view at all.
    pub fn has_editor(&self) -> bool {
        *self.has_editor.get_or_init(|| {
            self.instance
                .controller()
                .is_some_and(plugin_offers_an_editor)
        })
    }

    /// Create the plugin's editor and attach it to the native window `parent`
    /// names, returning the size the host window has to be.
    ///
    /// Crate-internal, and that is what makes it safe to call: the one caller is
    /// [`AudioPlugin::open_gui`], and `parent` is the handle the desktop shell
    /// produced for this platform's editor window and keeps alive until the
    /// editor is closed. That is the whole of what [`Vst3Editor::open`] asks of
    /// its caller, so this function discharges the contract rather than passing
    /// it on to a trait that models the same handle as safe for every backend.
    pub(crate) fn open_editor(&mut self, parent: *mut c_void) -> Result<EditorSize, Vst3Error> {
        if self.editor.is_some() {
            return Err(Vst3Error::EditorAlreadyOpen {
                name: self.instance.name().to_string(),
            });
        }
        let controller = self
            .instance
            .controller()
            .ok_or_else(|| Vst3Error::NoEditController {
                name: self.instance.name().to_string(),
            })?;

        // SAFETY: `parent` reaches here only from `AudioPlugin::open_gui`, whose
        // argument is the live native window handle the shell created for this
        // editor and destroys only after the editor is closed, and the control
        // claim is what serialises this call against the rest of the instance.
        let editor = unsafe {
            Vst3Editor::open(
                controller,
                parent,
                self.instance.name(),
                EditorSession::current(),
                self.editor_window.clone(),
                self.editor_scale,
            )
        }?;
        let size = editor.size();
        self.editor = Some(editor);
        Ok(size)
    }

    /// Detach and release the editor. A plugin with none open has nothing to do.
    pub fn close_editor(&mut self) {
        self.editor = None;
    }

    /// The open editor, for a host-initiated resize or a size read.
    pub fn editor(&self) -> Option<&Vst3Editor> {
        self.editor.as_ref()
    }

    /// The open editor, or why there is nothing to address.
    ///
    /// Every host-initiated editor operation starts here, and names the plugin
    /// in its refusal: the caller reaches this from a window event, where "no
    /// editor" is a report about one instance among several.
    fn open_editor_or_refuse(&self) -> Result<&Vst3Editor, Vst3Error> {
        self.editor.as_ref().ok_or_else(|| Vst3Error::NoOpenEditor {
            name: self.instance.name().to_string(),
        })
    }

    /// The class CID this instance was created from, as the scanner spells it.
    pub fn descriptor_id(&self) -> &str {
        &self.descriptor_id
    }

    /// The rate this instance was activated at.
    pub fn sample_rate(&self) -> f64 {
        self.sample_rate
    }

    /// Deliver messages the plugin's halves sent each other through the host.
    ///
    /// VST3 routes an `IMessage` from one connection point to the other, and a
    /// plugin may send one from its processor — where re-entering the peer
    /// directly would run plugin code on the audio thread. The host's own
    /// connection proxies park every message instead; this hands them on, and
    /// the control path calls it wherever it already visits the plugin.
    pub fn deliver_deferred_messages(&self) {
        for pending in self.instance.host.state.take_deferred_messages() {
            let point = match pending.target {
                MessageTarget::Component => self.instance.component_connection.as_ref(),
                MessageTarget::Controller => self.instance.controller_connection.as_ref(),
            };
            let Some(point) = point else {
                continue;
            };
            // SAFETY: the connection point is live for as long as this wrapper
            // is, and the message is owned by `pending` for this call.
            unsafe {
                point.notify(pending.message.as_ptr());
            }
        }
    }

    /// Record a refused process call, and wake the control path the first time.
    ///
    /// Audio thread. One release store, and only on the first refusal: a plugin
    /// refusing every block latches once and then costs one bool test.
    fn latch_process_refusal(&mut self) {
        if self.process_refused {
            return;
        }
        self.process_refused = true;
        signal_pending_process_refusal();
    }

    /// Say out loud what the audio thread and the plugin's callbacks recorded.
    ///
    /// The audio thread cannot report anything itself — it may not allocate or
    /// take the I/O lock — so what it saw is left as a flag for the control path
    /// to read. The restart flags this host does not act on are named for the
    /// same reason: a behaviour difference nobody prints has no evidence of
    /// itself. Both are latched, so a plugin that misbehaves on every block still
    /// produces one line.
    fn report_plugin_observations(&mut self) {
        if self.process_refused && !self.process_refusal_reported {
            self.process_refusal_reported = true;
            eprintln!(
                "[VST3] '{}' refused a process call; blocks pass through it unprocessed",
                self.instance.name()
            );
        }

        self.report_dropped_values();

        if let Some(report) = self.take_layout_refusal_report() {
            eprintln!("{report}");
        }

        let unhandled = self.instance.host.state.unhandled_restart_flags();
        if unhandled != self.reported_restart_flags {
            self.reported_restart_flags = unhandled;
            eprintln!(
                "[VST3] '{}' asked for restart flags this host does not act on: {unhandled:#010x}",
                self.instance.name()
            );
        }
    }

    /// Say how many parameter values were lost. Apart from the other
    /// observations because `Drop` says these too: an offline instance gets no
    /// reporting visit.
    fn report_dropped_values(&mut self) {
        for report in self.take_dropped_value_reports() {
            eprintln!("{report}");
        }
    }

    /// The lines saying how many writes and processor reports were refused,
    /// each kind the first time it is asked after its first loss. **Control
    /// path only.**
    fn take_dropped_value_reports(&mut self) -> Vec<String> {
        let mut reports = Vec::new();
        let edits = self.instance.host.state.dropped_parameter_edits();
        if edits != 0 && !self.dropped_edits_reported {
            self.dropped_edits_reported = true;
            reports.push(format!(
                "[VST3] '{}': {edits} parameter edits so far were never taken by its processor",
                self.instance.name()
            ));
        }

        let lost = self.instance.host.state.dropped_controller_updates();
        if lost != 0 && !self.dropped_reports_reported {
            self.dropped_reports_reported = true;
            reports.push(format!(
                "[VST3] '{}': {lost} processor reports so far never reached the plugin's editor",
                self.instance.name()
            ));
        }
        reports
    }

    /// Leave the processing state from a thread that is not the audio thread.
    ///
    /// Only correct when no further block will arrive: VST3 requires
    /// `setProcessing(false)` before `setActive(false)`, and a slot already out
    /// of the graph has no audio thread left to do it. Counted so the deviation
    /// stays visible.
    pub fn force_stop_processing_off_audio_thread(&mut self) {
        self.processing.request_stop();
        if !self.processing.is_processing() {
            return;
        }
        if let Some(processor) = &self.processor {
            // SAFETY: the processor is live and active.
            unsafe {
                processor.setProcessing(0);
            }
        }
        self.processing.mark_stopped();
        self.processing.count_off_audio_thread_stop();
    }

    /// Run the deactivate/reactivate cycle a latency change requires, and report
    /// the latency the plugin declares afterwards.
    ///
    /// VST3 defines `getLatencySamples` as meaningful only while the component
    /// is active and set up, and a plugin that changed its latency has to be
    /// taken through `setActive(false)`/`setupProcessing`/`setActive(true)`
    /// before the new value is the one it will actually use. Reading before the
    /// cycle reports the latency of a configuration the plugin has abandoned.
    ///
    /// Control path only: the caller holds the exclusive control claim, so the
    /// audio thread cannot run concurrently — which is also why the stop here
    /// uses the counted off-audio-thread route.
    pub fn reactivate_for_latency(&mut self) -> Result<u32, Vst3Error> {
        // An instance a component restart took out of service holds a layout
        // the host refused; only a restart that routes can bring it back.
        if self.layout_refusal.is_some() {
            return Ok(0);
        }
        if self.detector.is_some() {
            // Refresh the layout and deactivate the auxiliary bus before the
            // next activation. The prior graph token must remain silent
            // until the caller explicitly selects an endpoint again.
            self.restart_component(0)?;
            return Ok(self.latency_samples());
        }

        let Some(processor) = self.processor.clone() else {
            return Ok(0);
        };
        if self.activated {
            self.force_stop_processing_off_audio_thread();
        }

        if self.activated {
            // SAFETY: exclusive control access (`&mut self`, caller's claim);
            // the component is live and active, and processing was stopped above.
            unsafe { self.instance.component().setActive(0) };
            self.activated = false;
        }

        let mut setup = self.process_setup();
        // SAFETY: exclusive control access; the component is initialised and
        // inactive, the state `setupProcessing` requires; `setup` is a live local.
        if unsafe { processor.setupProcessing(&mut setup) } != kResultOk {
            return Err(Vst3Error::LatencyResetupRefused {
                name: self.instance.name().to_string(),
            });
        }

        // SAFETY: exclusive control access; the component is initialised, set up
        // and inactive.
        if unsafe { self.instance.component().setActive(1) } != kResultOk {
            return Err(Vst3Error::LatencyReactivationRefused {
                name: self.instance.name().to_string(),
            });
        }

        self.activated = true;
        self.processing.request_start();
        Ok(self.latency_samples())
    }

    /// Activate one already negotiated mono auxiliary input. The caller holds
    /// exclusive control on the host UI thread and has reserved graph admission.
    pub(crate) fn prepare_detector_input(
        &mut self,
        identity: Vst3LiveAudioPortId,
    ) -> Result<Option<PreparedVst3Detector>, Vst3Error> {
        let Some(row) = self.detector_candidate(identity) else {
            return Ok(None);
        };
        if self.has_detector_input(identity) {
            return Ok(Some(PreparedVst3Detector {
                identity,
                rollback: None,
            }));
        }

        let Some(processor) = self.processor.clone() else {
            return Ok(None);
        };
        let previous = DetectorConfiguration {
            row: self.detector.map(|(row, _)| row),
            latency: self.latency_samples(),
        };
        self.deactivate_component()?;
        if !self.detector_readback_matches(&processor)
            || previous
                .row
                .is_some_and(|row| !self.set_detector_bus_active(row, false))
            || !self.set_detector_bus_active(row, true)
            || !self.enable_detector_configuration(&processor, previous.latency)
        {
            self.restore_detector_configuration(&processor, row, previous)?;
            return Err(Vst3Error::DetectorSetupRefused {
                name: self.instance.name().to_string(),
            });
        }

        let identity = Vst3LiveAudioPortId::new();
        self.publish_detector_geometry(Some((row, identity)));
        Ok(Some(PreparedVst3Detector {
            identity,
            rollback: Some(previous),
        }))
    }

    pub(crate) fn discard_detector_input(
        &mut self,
        preparation: PreparedVst3Detector,
    ) -> Result<(), Vst3Error> {
        let Some(previous) = preparation.rollback else {
            return Ok(());
        };
        let Some((row, active)) = self.detector else {
            return Ok(());
        };
        if active != preparation.identity {
            return Ok(());
        }
        let Some(processor) = self.processor.clone() else {
            return Ok(());
        };
        self.restore_detector_configuration(&processor, row, previous)
    }

    fn deactivate_component(&mut self) -> Result<(), Vst3Error> {
        if !self.activated {
            return Ok(());
        }
        self.force_stop_processing_off_audio_thread();
        // SAFETY: exclusive UI-thread access, after stopping processing.
        if unsafe { self.instance.component().setActive(0) } != kResultOk {
            self.processing.request_start();
            return Err(Vst3Error::DeactivationRefused {
                name: self.instance.name().to_string(),
            });
        }
        self.activated = false;
        Ok(())
    }

    fn enable_detector_configuration(
        &mut self,
        processor: &ComPtr<IAudioProcessor>,
        expected_latency: u32,
    ) -> bool {
        if !self.detector_readback_matches(processor) {
            return false;
        }
        // SAFETY: the component is inactive, the processing setup is unchanged,
        // and the bus geometry agrees with the final inactive readback.
        if unsafe { self.instance.component().setActive(1) } != kResultOk {
            return false;
        }
        self.activated = true;
        self.detector_readback_matches(processor) && self.latency_samples() == expected_latency
    }

    fn restore_detector_configuration(
        &mut self,
        processor: &ComPtr<IAudioProcessor>,
        attempted: usize,
        previous: DetectorConfiguration,
    ) -> Result<(), Vst3Error> {
        if let Err(reason) = self.deactivate_component() {
            self.report_layout_refusal(&reason);
            return Err(reason);
        }
        if self.detector_readback_matches(processor)
            && self.set_detector_bus_active(attempted, false)
            && previous
                .row
                .is_none_or(|row| self.set_detector_bus_active(row, true))
            && self.enable_detector_configuration(processor, previous.latency)
        {
            self.publish_detector_geometry(
                previous.row.map(|row| (row, Vst3LiveAudioPortId::new())),
            );
            Ok(())
        } else {
            // The component no longer attests to its old layout. Renegotiate
            // programme and leave all aux inputs disconnected.
            self.restart_component(0)
        }
    }

    fn publish_detector_geometry(&mut self, detector: Option<(usize, Vst3LiveAudioPortId)>) {
        if let Ok(ports) = &mut self.audio_ports {
            for (index, port) in ports.iter_mut().enumerate() {
                if let Some((_, token)) = detector.filter(|(row, _)| *row == index) {
                    port.availability = Ok(AudioPortIdentity::Vst3Live(token));
                    port.connection = AudioPortConnection::Detector;
                    continue;
                }
                if matches!(port.availability, Ok(AudioPortIdentity::Vst3Live(_))) {
                    port.availability = Ok(AudioPortIdentity::Vst3Live(Vst3LiveAudioPortId::new()));
                }
                if port.connection == AudioPortConnection::Detector {
                    port.connection = AudioPortConnection::Disconnected;
                }
            }
        }
        self.detector = detector;
        self.processing_start_refusals = 0;
        self.processing.request_start();
    }

    pub(crate) fn has_detector_input(&self, identity: Vst3LiveAudioPortId) -> bool {
        self.activated
            && self.layout_refusal.is_none()
            && !self.instance.host.state.component_restart_pending()
            && self.detector.is_some_and(|(_, active)| active == identity)
    }

    fn detector_candidate(&self, identity: Vst3LiveAudioPortId) -> Option<usize> {
        if !self.activated
            || self.is_instrument
            || self.layout_refusal.is_some()
            || self.process_mode != ProcessModes_::kRealtime as int32
            || self.instance.host.state.component_restart_pending()
            || !self
                .input_programme
                .is_some_and(|binding| binding.channels == 2)
            || !self
                .output_programme
                .is_some_and(|binding| binding.channels == 2)
        {
            return None;
        }
        let ports = self.audio_ports.as_ref().ok()?;
        let inputs = &ports[..self.bus_layout.inputs.len()];
        let binding = ProgrammeBinding::resolve(
            AudioPortDirection::Input,
            inputs,
            &AudioPortIdentity::Vst3Live(identity),
        )?;
        let port = &inputs[binding.row];
        let name = port.name.as_deref().filter(|name| !name.is_empty())?;
        if binding.channels != 1
            || port.role != Some(AudioPortRole::Auxiliary)
            || self.bus_layout.inputs[binding.row].is_main
            || inputs
                .iter()
                .enumerate()
                .any(|(row, other)| row != binding.row && other.name.as_deref() == Some(name))
        {
            return None;
        }
        Some(binding.row)
    }

    fn detector_readback_matches(&self, processor: &ComPtr<IAudioProcessor>) -> bool {
        let Ok(ports) = &self.audio_ports else {
            return false;
        };
        // SAFETY: only called from exclusive UI-thread activation control.
        (unsafe {
            readback_matches(
                self.instance.component(),
                processor,
                &self.bus_layout,
                ports,
            )
        }) && !self.instance.host.state.component_restart_pending()
    }

    fn set_detector_bus_active(&mut self, row: usize, active: bool) -> bool {
        let mask = 1u64 << row;
        if active {
            // Remember even a refused activation until deactivation confirms it.
            self.active_input_buses |= mask;
        }
        // SAFETY: only called while inactive and with exclusive UI-thread
        // control, using an input row from the previously verified layout.
        if unsafe {
            self.instance.component().activateBus(
                MediaTypes_::kAudio as int32,
                BusDirections_::kInput as int32,
                row as int32,
                u8::from(active),
            )
        } != kResultOk
        {
            return false;
        }
        if !active {
            self.active_input_buses &= !mask;
        }
        true
    }

    /// Run the reactivation cycles the plugin asked for with `kIoChanged` or
    /// `kReloadComponent`, then any re-read of the controller it asked for with
    /// `kParamTitlesChanged` or `kMidiCCAssignmentChanged`, and report whether
    /// a reactivation ran. The re-read deactivates nothing, and runs when a
    /// reactivation failed too.
    ///
    /// Each cycle stops processing, deactivates, re-reads and re-negotiates the
    /// buses, sets processing up again and reactivates — the deactivate,
    /// re-read, reactivate answer VST3 asks of a host for both flags. A reload
    /// also asks for the parameter list to be read again, because the plugin
    /// may have changed what it publishes.
    ///
    /// **Control path, on the host's UI thread**: every call in the cycle is
    /// one VST3 binds to that thread. The caller holds the exclusive claim, so
    /// the audio thread cannot run a block concurrently, which is also why the
    /// stop uses the counted off-audio-thread route.
    ///
    /// A layout the host cannot route leaves the instance inactive and its
    /// slot out of service, with the reason latched for the control path to
    /// report; the cycle answers with that reason.
    pub fn apply_component_restart(&mut self) -> Result<bool, Vst3Error> {
        let reactivated = self.run_reactivation_passes();
        self.re_read_controller();
        reactivated
    }

    /// Read the controller again if a title or controller-map change is
    /// waiting, leaving any bus change or reload waiting. **Control path, on
    /// the UI thread.**
    pub fn re_read_controller(&mut self) {
        for _ in 0..MAX_COMPONENT_RESTART_PASSES {
            // Taken before the read, so a flag raised during it is read again.
            if !self.instance.host.state.take_pending_re_read() {
                return;
            }
            self.read_controller_caches();
        }
        if self.instance.host.state.take_pending_re_read() {
            eprintln!(
                "[VST3] '{}' asked for another controller re-read on all {} passes; \
                 keeping what the last read answered and dropping the request",
                self.instance.name(),
                MAX_COMPONENT_RESTART_PASSES
            );
        }
    }

    fn run_reactivation_passes(&mut self) -> Result<bool, Vst3Error> {
        let mut restarted = false;
        for _ in 0..MAX_COMPONENT_RESTART_PASSES {
            let flags = self.instance.host.state.take_component_restart();
            if flags & COMPONENT_RESTART_FLAGS == 0 {
                return Ok(restarted);
            }
            self.restart_component(flags)?;
            restarted = true;
        }
        if self.instance.host.state.take_component_restart() != 0 {
            eprintln!(
                "[VST3] '{}' asked for another component restart on all {} passes; \
                 keeping the layout the last pass agreed and dropping the request",
                self.instance.name(),
                MAX_COMPONENT_RESTART_PASSES
            );
        }
        Ok(restarted)
    }

    /// One deactivate/re-read/reactivate cycle. See
    /// [`Self::apply_component_restart`].
    fn restart_component(&mut self, flags: int32) -> Result<(), Vst3Error> {
        let Some(processor) = self.processor.clone() else {
            return Ok(());
        };

        if let Err(reason) = self.deactivate_component() {
            self.report_layout_refusal(&reason);
            return Err(reason);
        }

        // SAFETY: the component is initialised and was just made inactive (or
        // already was), `processor` is its own, and `&mut self` is the caller's
        // exclusive claim.
        if let Err(reason) = unsafe { self.configure_and_activate(&processor) } {
            self.report_layout_refusal(&reason);
            return Err(reason);
        }
        if self.layout_refusal.take().is_some() {
            signal_pending_service_change();
        }

        if flags & RestartFlags_::kReloadComponent != 0 {
            self.read_controller_caches();
            self.instance.host.state.request_parameters_rescan();
        }
        Ok(())
    }

    fn report_layout_refusal(&mut self, reason: &Vst3Error) {
        self.layout_refusal = Some(reason.to_string());
        self.layout_refusal_reported = false;
        self.processing.request_stop();
        signal_pending_process_refusal();
        signal_pending_service_change();
    }

    /// Answer a block the plugin must not be handed, the way ADR 0021 DG-003
    /// decides for a failed slot: only an effect with a valid dry input passes
    /// it, because muting a crashed EQ takes the track with it.
    ///
    /// Two shapes have no valid dry input to pass. An instrument, which the
    /// factory's sub-categories name — a synth fed routed audio would otherwise
    /// emit that signal at unity out of a voice slot. And any plugin declaring
    /// no main input bus, a generator such as a test-tone, whose own bus
    /// declaration says it consumes no audio and so has none to hand back.
    ///
    /// The CLAP backend splits on the same two, for the same reasons.
    fn pass_failed_block(&self, inputs: &[&[f32]], outputs: &mut [&mut [f32]], num_samples: usize) {
        if self.fails_silent() {
            Self::silence_outputs(outputs, num_samples);
        } else {
            Self::pass_through(inputs, outputs, num_samples);
        }
    }

    /// Whether a failed slot is silenced rather than passed dry: see
    /// [`Self::pass_failed_block`].
    fn fails_silent(&self) -> bool {
        self.is_instrument || self.input_programme.is_none()
    }

    /// The line saying this slot is out of service for a layout the host
    /// refused, the first time it is asked after the refusal; `None` once it
    /// has been taken, or while no refusal stands. **Control path only.**
    pub fn take_layout_refusal_report(&mut self) -> Option<String> {
        if self.layout_refusal_reported {
            return None;
        }
        let report = self.layout_refusal_line()?;
        self.layout_refusal_reported = true;
        Some(report)
    }

    /// The line naming the layout the host refused and what happens to the
    /// slot's blocks, while a refusal stands.
    fn layout_refusal_line(&self) -> Option<String> {
        let reason = self.layout_refusal.as_ref()?;
        let suffix = format!("; {}", self.unserved_block_handling());
        let reason_budget = MAX_LAYOUT_REFUSAL_LINE_BYTES.saturating_sub(suffix.len());
        Some(format!(
            "{}{suffix}",
            truncate_utf8_with_ellipsis(reason, reason_budget)
        ))
    }

    /// What a slot out of service does with its blocks.
    fn unserved_block_handling(&self) -> &'static str {
        if self.fails_silent() {
            "its blocks are silenced"
        } else {
            "its blocks pass through unprocessed"
        }
    }

    /// The reason this slot is out of service now, or `None` while it is
    /// served. A refused layout outranks a refused start.
    fn out_of_service_reason(&self) -> Option<String> {
        if let Some(line) = self.layout_refusal_line() {
            return Some(line);
        }
        // A found refusal is current only while the plugin is still not in the
        // processing state.
        let refused_now = self.start_refusal_signalled && !self.processing.is_processing();
        // The refused-start path hands the engine's input back for every
        // plugin, instrument or not (`pass_through`).
        refused_now.then(|| crate::traits::PROCESSING_START_REFUSED_REASON.to_string())
    }

    /// Hand the plugin the parameter writes waiting for it, with no audio, while
    /// nothing else will. **Control path only.**
    ///
    /// A processor learns a host write only from a block's
    /// `inputParameterChanges`, and an instance no engine is running receives
    /// no block — so a plugin whose controller defers to its processor (one
    /// that refuses `setParamNormalized` and reads its values back from the
    /// processor) would hold the old value, report it, and save it, for as long
    /// as the instance stays out of the engine. VST3 defines the host's answer:
    /// a `process` call with no audio buses, which exists to flush parameters.
    ///
    /// Only while the instance is active and not in the processing state, which
    /// with the caller's exclusive access means no processing thread is inside
    /// or about to enter the plugin. The writes are read without being taken
    /// and cleared only once the plugin has processed them, so a plugin that
    /// refuses the flush keeps them queued for its first real block, and an
    /// editor edit made meanwhile is never replaced by the older value.
    fn flush_parameters_while_idle(&mut self) {
        if !self.activated || self.processing.is_processing() {
            return;
        }
        let Some(processor) = self.processor.clone() else {
            return;
        };

        self.parameter_changes.reset();
        let peeked = self
            .instance
            .host
            .state
            .peek_parameter_edits(self.gesture_scratch.as_mut_slice());
        if peeked == 0 {
            return;
        }
        // A peek holds no more parameters than the table has queues, so every
        // write it read is staged.
        for update in &self.gesture_scratch[..peeked] {
            self.parameter_changes
                .stage(update.param_id, 0, update.value);
        }

        // SAFETY: exclusive control access, the claim every control-path
        // lifecycle call is made under; the component is active and not
        // processing, so no processing thread is inside the plugin.
        if !entered_processing(unsafe { processor.setProcessing(1) }) {
            self.parameter_changes.reset();
            return;
        }

        self.output_parameter_changes.reset();
        self.output_events.begin(0);
        let mut data = flush_process_data(
            self.process_mode,
            borrowed_ptr::<_, IParameterChanges>(&self.parameter_changes),
            borrowed_ptr::<_, IParameterChanges>(&self.output_parameter_changes),
            borrowed_ptr::<_, IEventList>(&self.output_events),
        );
        // SAFETY: exclusive control access inside the processing state just
        // entered; `data` names no audio bus, and its parameter list is this
        // wrapper's own, live for the call.
        let flushed = unsafe { processor.process(&mut data) } == kResultOk;
        // SAFETY: as for the `setProcessing(1)` above.
        unsafe { processor.setProcessing(0) };

        if flushed {
            self.discard_failed_writes_reported_over();
            self.forward_processor_output();
            self.output_events.commit(&mut self.output_note_producer);
            self.instance
                .host
                .state
                .settle_parameter_edits(&self.gesture_scratch[..peeked]);
            // What the flush delivered is newer than a failed call's write.
            for update in &self.gesture_scratch[..peeked] {
                self.failed_writes.discard(update.param_id);
            }
        }
        self.parameter_changes.reset();
    }

    /// Carry what the processor reported in this call's
    /// `outputParameterChanges` to the controller and the host's observers.
    /// **RT-safe**: the audio thread runs it after every block.
    ///
    /// The value the host handed the processor for a parameter in this same
    /// call, reported back unchanged, is the processor repeating what it was
    /// told — automation played back, a knob the user is turning in the
    /// editor, a host write — and is dropped: forwarded, it would come back as
    /// a plugin-made edit and mark the project dirty on every automation point
    /// played. Any other value passes, including a correction of the one it was
    /// handed: unlike a CLAP event, the input list holds the value the host
    /// wrote, so an echo can be told from a clamp.
    ///
    /// A component with no controller declares no parameter, so its reports
    /// have no reader: none is forwarded and none counted as lost.
    fn forward_processor_output(&mut self) {
        if self.instance.controller().is_none() {
            self.output_parameter_changes.reset();
            return;
        }
        self.instance
            .host
            .state
            .add_dropped_controller_updates(self.output_parameter_changes.refused.get());
        for (param_id, reported) in self.output_parameter_changes.settled() {
            let Some(value) = self.own_report(param_id, reported) else {
                continue;
            };
            let observed = self.read_only_parameters.binary_search(&param_id).is_err();
            self.instance
                .host
                .record_processor_output(param_id, value, observed);
        }
        self.output_parameter_changes.reset();
    }

    /// The value a report of `reported` moves `param_id` to, or `None` when it
    /// is unusable or only repeats what this call handed the processor.
    fn own_report(&self, param_id: ParamID, reported: ParamValue) -> Option<ParamValue> {
        let value = accepted_processor_report(reported)?;
        // The host's own value in either form: a write past the range repeated
        // as it was, or a report past the range against a write at its edge.
        let repeated = self.parameter_changes.carries(param_id, reported)
            || self.parameter_changes.carries(param_id, value);
        (!repeated).then_some(value)
    }

    /// Let go of each failed call's write whose parameter a successful call
    /// reported a value for. **RT-safe.**
    fn discard_failed_writes_reported_over(&mut self) {
        for (param_id, reported) in self.output_parameter_changes.settled() {
            if accepted_processor_report(reported).is_some() {
                self.failed_writes.discard(param_id);
            }
        }
    }

    /// Settle the writes of a block the processor failed: a resend has had its
    /// second attempt and is counted as lost, and each other parameter's last
    /// value waits for a success. What the processor reported in that call
    /// decides nothing. **RT-safe.**
    fn keep_failed_writes(&mut self, parameter_updates: &[HostParameterUpdate]) {
        let resent = &self.resent[..self.resent_count];
        let mut lost = resent.len() as u32;
        let mapped = &self.midi_parameter_scratch[..self.midi_parameter_count];
        for (param_id, value) in self.parameter_changes.settled() {
            // A newer value of the block's own beside a resend gets its own
            // attempts.
            let written_by_the_block = parameter_updates
                .iter()
                .any(|update| update.param_id == param_id)
                || mapped.iter().any(|&(mapped_id, ..)| mapped_id == param_id);
            if (written_by_the_block || !resent.contains(&param_id))
                && !self.failed_writes.hold(param_id, value, true)
            {
                lost += 1;
            }
        }
        self.instance.host.state.add_dropped_parameter_edits(lost);
    }

    /// The notes this instance's plugin produced, for the control path to
    /// drain. Routing them is not this backend's concern; each keeps the frame
    /// offset the plugin gave it inside its block.
    pub fn output_note_queue(&self) -> Arc<OutputNoteQueue> {
        Arc::clone(&self.output_notes)
    }

    /// Queue the engine's writes and the block's mapped controller values for a
    /// block the plugin is not handed, so they land on the first block that
    /// reaches the processor. They go in as host writes, which take precedence
    /// over a gesture for the same parameter exactly as they would have inside
    /// the block. They are late by then, so they land at the head of that
    /// block, each parameter on the last value its points reached.
    ///
    /// Each is newer than a failed call's waiting write, which is let go even
    /// when the queue has no room for the newer one.
    ///
    /// RT-safe: the queue coalesces into preallocated slots without a lock.
    fn hold_block_parameter_writes(&mut self, parameter_updates: &[HostParameterUpdate]) {
        for update in parameter_updates {
            self.instance
                .host
                .state
                .queue_host_parameter_write(update.param_id, update.value);
            self.failed_writes.discard(update.param_id);
        }
        for index in 0..self.midi_parameter_count {
            let (param_id, offset, value) = self.midi_parameter_scratch[index];
            self.hold_mapped_value(parameter_updates, param_id, offset, value);
        }
    }

    /// Queue a mapped controller's value for a later block, unless a host write
    /// to the same parameter later in this block than the controller's message
    /// is the newer value and keeps the slot. **RT-safe.**
    fn hold_mapped_value(
        &mut self,
        parameter_updates: &[HostParameterUpdate],
        param_id: ParamID,
        offset: u32,
        value: f64,
    ) {
        let superseded = parameter_updates
            .iter()
            .any(|update| update.param_id == param_id && update.sample_offset > offset);
        if !superseded {
            self.instance
                .host
                .state
                .queue_host_parameter_write(param_id, value);
            self.failed_writes.discard(param_id);
        }
    }

    /// Write silence over the engine's bus, for a block whose output the plugin
    /// did not produce.
    fn silence_outputs(outputs: &mut [&mut [f32]], num_samples: usize) {
        for out in outputs.iter_mut() {
            let len = num_samples.min(out.len());
            out[..len].fill(0.0);
        }
    }

    /// Copy the block straight through, for every case where the plugin must not
    /// be handed it.
    fn pass_through(inputs: &[&[f32]], outputs: &mut [&mut [f32]], num_samples: usize) {
        for (channel, out) in outputs.iter_mut().enumerate() {
            if channel >= inputs.len() {
                continue;
            }
            let len = num_samples.min(inputs[channel].len()).min(out.len());
            out[..len].copy_from_slice(&inputs[channel][..len]);
        }
    }

    /// Stage every parameter write the coming block should carry: first the
    /// edits the plugin's own editor made and the failed calls' writes, at the
    /// block's head, then the host's, each at its own sample offset — so a
    /// value the app just wrote at the head wins over a stale gesture for the
    /// same parameter, and an automation ramp keeps every point.
    ///
    /// A failed call's write goes only once a call has succeeded, and only
    /// while nothing newer for its parameter waits or writes at the head.
    ///
    /// A write the table has no queue for is held for the next block, at its
    /// head.
    ///
    /// RT-safe: drains into preallocated scratch and writes into preallocated
    /// queues and slots.
    fn stage_parameter_updates(&mut self, parameter_updates: &[HostParameterUpdate]) {
        self.parameter_changes.reset();

        // The gesture queue goes first, into an empty table no smaller than
        // it, so everything waiting there is handed to the plugin in this
        // block. A failed call's write takes a queue that is left, or waits.
        let drained = self
            .instance
            .host
            .state
            .drain_parameter_edits(self.gesture_scratch.as_mut_slice());
        for update in &self.gesture_scratch[..drained] {
            self.parameter_changes
                .stage(update.param_id, 0, update.value);
            self.failed_writes.discard(update.param_id);
        }

        let mapped = &self.midi_parameter_scratch[..self.midi_parameter_count];
        self.failed_writes.discard_superseded(parameter_updates);
        for &(param_id, offset, _) in mapped {
            if offset == 0 {
                self.failed_writes.discard(param_id);
            }
        }
        self.resent_count = 0;
        self.failed_writes.release(|write, _| {
            let staged = self.parameter_changes.stage(write.param_id, 0, write.value);
            if staged {
                self.resent[self.resent_count] = write.param_id;
                self.resent_count += 1;
            }
            staged
        });
        // What did not fit is older than the block's own write of it.
        self.failed_writes
            .discard_overridden_by_block(parameter_updates);
        for &(param_id, ..) in mapped {
            self.failed_writes.discard(param_id);
        }

        for update in parameter_updates {
            if !self
                .parameter_changes
                .stage(update.param_id, update.sample_offset, update.value)
            {
                self.instance
                    .host
                    .state
                    .queue_host_parameter_write(update.param_id, update.value);
            }
        }
        // After the host's own writes, each at its sample: a controller the
        // block carried moves its parameter from the value the host set, and
        // on a sample both wrote the controller's value is the one that stands.
        for index in 0..self.midi_parameter_count {
            let (param_id, offset, value) = self.midi_parameter_scratch[index];
            if !self.parameter_changes.stage(param_id, offset, value) {
                self.hold_mapped_value(parameter_updates, param_id, offset, value);
            }
        }
    }

    /// Stage a block's MIDI: keys into the event list, and every channel
    /// message the plugin maps onto a parameter into the scratch
    /// [`Self::stage_parameter_updates`] adds after the host's writes. A
    /// message the plugin maps to nothing is one it declined. **RT-safe.**
    fn stage_midi(&mut self, midi_events: &[HostMidiEvent]) {
        self.event_list.reset();
        self.midi_parameter_count = 0;
        if !self.accepts_midi {
            // A plugin with no event input bus must not be handed events. This
            // is the point at which VST3 declines to inherit the "every plugin
            // accepts MIDI" answer the engine's slot gives for CLAP.
            return;
        }
        for event in midi_events {
            if event.message == HostMidiMessage::Note {
                self.event_list.push(note_event(*event));
                continue;
            }
            let Some((param_id, value)) = self.midi_controller_assignments.parameter_change(event)
            else {
                continue;
            };
            let Some(slot) = self
                .midi_parameter_scratch
                .get_mut(self.midi_parameter_count)
            else {
                continue;
            };
            *slot = (param_id, event.frame_offset, value);
            self.midi_parameter_count += 1;
        }
    }

    /// Hand one block to the plugin. **Audio thread only.**
    ///
    /// RT-safe: no allocation, no lock, no I/O. Everything it hands the plugin
    /// was allocated in `from_factory` and is refilled in place.
    ///
    /// The waiting parameter writes are taken only once the block is known to
    /// reach the plugin: a block it is not handed leaves the editor's gestures
    /// queued and queues the engine's writes behind them, so nothing is lost
    /// and nothing older is put back over a newer edit.
    ///
    /// A block the plugin is handed and fails keeps each parameter's last value
    /// in `failed_writes`: it leads the block after the next successful call,
    /// once. Nothing the processor produced in the failed call is used, its
    /// notes are not redelivered, and the failure is latched.
    fn process_block(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        parameter_updates: &[HostParameterUpdate],
        detector: Option<(HostedDetectorBinding, &[f32])>,
    ) {
        if self.layout_refusal.is_some() || !self.activated {
            self.hold_block_parameter_writes(parameter_updates);
            if self.layout_refusal.is_some() {
                self.pass_failed_block(inputs, outputs, num_samples);
            } else {
                Self::pass_through(inputs, outputs, num_samples);
            }
            return;
        }

        // The audio thread is the only thread VST3 allows to enter or leave the
        // processing state, so this is where the control thread's intent lands.
        self.sync_processing_state();

        if !self.processing.is_processing() {
            if !self.processing.wants_processing() {
                if self.start_refusal_signalled {
                    // The host stopped what the plugin refused to start: the
                    // control path retracts the out-of-service line.
                    self.start_refusal_signalled = false;
                    signal_pending_service_change();
                }
            } else if !self.start_refusal_signalled {
                self.start_refusal_signalled = true;
                self.processing_start_refused = true;
                signal_pending_service_change();
            }
            self.hold_block_parameter_writes(parameter_updates);
            Self::pass_through(inputs, outputs, num_samples);
            return;
        }

        // An active instance always holds its processor: activation needs it.
        self.stage_parameter_updates(parameter_updates);

        // Borrowed, not cloned: cloning would put an `AddRef`/`Release` pair —
        // vendor code, and an atomic each — on every block. Bound once here so
        // the check and the `process` call below share one borrow, leaving no
        // second lookup that could panic on the audio thread.
        let Some(processor) = self.processor.as_ref() else {
            Self::pass_through(inputs, outputs, num_samples);
            return;
        };

        let samples = num_samples.min(MAX_BUFFER);
        let fed_channels = self.input_programme.map_or(0, |binding| binding.channels);
        let taken_channels = self.output_programme.map_or(0, |binding| binding.channels);

        fill_input_scratch(&mut self.input_scratch, inputs, fed_channels, samples);
        self.output_scratch[0][..samples].fill(0.0);
        self.output_scratch[1][..samples].fill(0.0);

        // Every pointer below addresses this wrapper's own preallocated storage
        // and is valid for the duration of the `process` call, which is the only
        // span VST3 lets a plugin read them for. The bus arrays were sized at
        // activation from the layout the plugin agreed to, so nothing here
        // allocates and nothing indexes past what the plugin declared.
        let mut in_ptrs: [*mut f32; CHANNELS] = [
            self.input_scratch[0].as_mut_ptr(),
            self.input_scratch[1].as_mut_ptr(),
        ];
        let mut out_ptrs: [*mut f32; CHANNELS] = [
            self.output_scratch[0].as_mut_ptr(),
            self.output_scratch[1].as_mut_ptr(),
        ];

        // SAFETY: `in_ptrs` holds `HOST_CHANNELS` pointers into this wrapper's
        // boxed input scratch, and both the array and the scratch outlive the
        // `process` call below in this same scope.
        unsafe {
            point_buses_at_scratch(
                &mut self.input_bus_buffers,
                self.input_programme,
                in_ptrs.as_mut_ptr(),
            )
        };
        let mut detector_ptr = self.detector_scratch.as_mut_ptr();
        if let Some((row, identity)) = self.detector {
            let buffer = &mut self.input_bus_buffers.descriptors[row];
            let destination = &mut self.detector_scratch[..samples];
            match detector {
                Some((HostedDetectorBinding::Vst3(token), source))
                    if token == identity.token()
                        && !self.instance.host.state.component_restart_pending()
                        && source.len() >= samples =>
                {
                    destination.copy_from_slice(&source[..samples]);
                    buffer.silenceFlags = 0;
                }
                _ => destination.fill(0.0),
            }
            buffer.__field0.channelBuffers32 = &mut detector_ptr;
        }
        // SAFETY: as above, for `out_ptrs` and the boxed output scratch.
        unsafe {
            point_buses_at_scratch(
                &mut self.output_bus_buffers,
                self.output_programme,
                out_ptrs.as_mut_ptr(),
            )
        };

        self.output_parameter_changes.reset();
        self.output_events.begin(samples);
        let refused = {
            let mut data = ProcessData {
                processMode: self.process_mode,
                symbolicSampleSize: SymbolicSampleSizes_::kSample32 as int32,
                numSamples: samples as int32,
                numInputs: self.input_bus_buffers.descriptors.len() as int32,
                numOutputs: self.output_bus_buffers.descriptors.len() as int32,
                inputs: first_bus_pointer(&mut self.input_bus_buffers.descriptors),
                outputs: first_bus_pointer(&mut self.output_bus_buffers.descriptors),
                inputParameterChanges: if self.parameter_changes.is_empty() {
                    ptr::null_mut()
                } else {
                    borrowed_ptr::<_, IParameterChanges>(&self.parameter_changes)
                },
                outputParameterChanges: borrowed_ptr::<_, IParameterChanges>(
                    &self.output_parameter_changes,
                ),
                inputEvents: if self.event_list.is_empty() {
                    ptr::null_mut()
                } else {
                    borrowed_ptr::<_, IEventList>(&self.event_list)
                },
                outputEvents: borrowed_ptr::<_, IEventList>(&self.output_events),
                // A null context tells the plugin the host has no timeline, so
                // it is only replaced once that stops being true.
                processContext: if self.has_transport {
                    self.process_context.as_mut() as *mut ProcessContext
                } else {
                    ptr::null_mut()
                },
            };

            // SAFETY: the thread that runs this instance's blocks (the audio thread,
            // or the render thread of an offline instance), inside the processing
            // state the gate just confirmed; `processor` is retained by `self.processor`, and every
            // pointer in `data` addresses storage that outlives this call.
            unsafe { processor.process(&mut data) != kResultOk }
        };

        self.failed_writes.finish_call(!refused);
        if refused {
            // A refused block's output reaches nobody: its audio, notes and
            // reports are all dropped.
            self.keep_failed_writes(parameter_updates);
            self.pass_failed_block(inputs, outputs, num_samples);
            self.latch_process_refusal();
            return;
        }

        self.output_events.commit(&mut self.output_note_producer);
        self.discard_failed_writes_reported_over();
        self.forward_processor_output();

        if taken_channels == 0 {
            // No audio output bus at all — an analyzer taps the signal and
            // produces none of its own, so the block continues past it.
            Self::pass_through(inputs, outputs, num_samples);
            return;
        }

        // A main output bus narrower than the host's pair is fanned across it,
        // which is what a mono plugin in a stereo slot sounds like everywhere
        // else. Scratch above the accepted width was never written by the
        // plugin, so it must not reach the output.
        for (channel, out) in outputs.iter_mut().enumerate() {
            let source = channel.min(taken_channels - 1);
            let len = samples.min(out.len());
            out[..len].copy_from_slice(&self.output_scratch[source][..len]);
        }
    }
}

impl Drop for Vst3Wrapper {
    /// Leave the processing and active states here, before `instance` drops and
    /// terminates the plugin. VST3 requires that order, and a component
    /// terminated while still active is a plugin asked to tear down state it
    /// believes is in use.
    fn drop(&mut self) {
        // Before anything else: the editor is detached and released while the
        // plugin that created its view is still initialised.
        self.close_editor();
        self.force_stop_processing_off_audio_thread();
        // An offline print has no block after its last one, and an inactive or
        // layout-refused instance has no block left to take a value, so what
        // still waits is lost.
        if self.process_mode == ProcessModes_::kOffline as int32
            || !self.activated
            || self.layout_refusal.is_some()
        {
            let state = &self.instance.host.state;
            let counted_before = state.dropped_parameter_edits();
            // An edit waiting beside a failed write of its parameter is one
            // loss, not two.
            let edits = state.peek_parameter_edits(self.gesture_scratch.as_mut_slice());
            for update in &self.gesture_scratch[..edits] {
                self.failed_writes.discard(update.param_id);
            }
            let failed = u32::try_from(self.failed_writes.len()).unwrap_or(u32::MAX);
            state.add_dropped_parameter_edits(failed);
            state.drop_waiting_parameter_edits();
            // An earlier loss line does not include these, so the total is
            // said again.
            if state.dropped_parameter_edits() != counted_before {
                self.dropped_edits_reported = false;
            }
        }
        self.report_dropped_values();

        if !self.activated {
            return;
        }
        // SAFETY: the component is live and active until this call.
        unsafe {
            self.instance.component().setActive(0);
        }
        self.activated = false;
    }
}

impl AudioPlugin for Vst3Wrapper {
    fn process(&mut self, inputs: &[&[f32]], outputs: &mut [&mut [f32]], num_samples: usize) {
        self.stage_midi(&[]);
        self.process_block(inputs, outputs, num_samples, &[], None);
    }

    /// Write a parameter the way VST3 requires a host to: the controller is told
    /// so its editor and its value formatting agree, and the same write is queued
    /// for the processor, which never hears from the controller directly.
    fn set_parameter(&mut self, param_id: u32, value: f64) {
        if !value.is_finite() {
            return;
        }
        let clamped = value.clamp(0.0, 1.0);
        if let Some(controller) = self.instance.controller() {
            // SAFETY: control path only; the controller is live.
            unsafe {
                controller.setParamNormalized(param_id, clamped);
            }
        }
        self.instance
            .host
            .state
            .queue_host_parameter_write(param_id, clamped);
        // Newer than any value a failed call left waiting.
        self.failed_writes.discard(param_id);
        self.flush_parameters_while_idle();
    }

    /// The controller's parameter list, and the control-path visit the rest of
    /// this backend's deferred work rides on.
    ///
    /// The plugin's halves talk through host-owned proxies that park every
    /// message, so something on the control path has to hand them on. This is
    /// the call the runtime owner already makes there, and doing it here is what
    /// keeps the deferral from being a queue nobody drains.
    ///
    /// It is also what `kParamValuesChanged` and `kParamTitlesChanged` were
    /// asking for — a re-read of the whole list — so those flags are cleared
    /// here, by the call that satisfies them.
    fn get_parameters(&self) -> Vec<PluginParameter> {
        self.deliver_deferred_messages();
        self.instance.host.state.take_parameter_values_dirty();
        self.instance.host.state.take_parameter_titles_dirty();
        self.instance
            .controller()
            .map(read_parameters)
            .unwrap_or_default()
    }

    fn parameter_value_text(&self, param_id: u32, value: f64) -> Option<String> {
        self.instance
            .controller()
            .and_then(|controller| read_parameter_text(controller, param_id, value))
    }

    /// Both chunks, or the plugin's refusal.
    ///
    /// A component that could not produce its state has not produced *empty*
    /// state, and a container built out of that refusal looks exactly like a
    /// valid save — which then overwrites the last good one in the project file.
    /// The controller's own chunk stays tolerant: `getState` answering
    /// `kNotImplemented` is ordinary for a controller with nothing to persist.
    fn get_state(&self) -> Result<Vec<u8>, PluginError> {
        let component = read_chunk(|stream| {
            // SAFETY: control path only; the component is live.
            unsafe { self.instance.component().getState(stream) }
        })
        .ok_or_else(|| Vst3Error::ProcessorStateUnreported {
            name: self.instance.name().to_string(),
        })?;

        let controller = self
            .instance
            .controller()
            .filter(|_| !self.instance.controller_is_component)
            .and_then(|controller| {
                read_chunk(|stream| {
                    // SAFETY: control path only; the controller is live.
                    unsafe { controller.getState(stream) }
                })
            })
            .unwrap_or_default();
        Ok(encode_state(&component, &controller))
    }

    /// Restore both chunks in the order VST3 requires: the processor first, then
    /// the controller's *view* of that same processor state, then the
    /// controller's own editor state. Skipping `setComponentState` leaves an
    /// editor showing the values of the session before the load.
    ///
    /// The component's answer decides the result: a processor that refused the
    /// saved state is running on something else, and reporting success would
    /// tell the project it reloaded when it did not. The controller's two
    /// entry points stay tolerant, because `kNotImplemented` is the ordinary
    /// answer from a combined class that already took the same bytes.
    ///
    /// Once the processor has taken the state, every parameter write still
    /// waiting for a block predates it and is dropped; a refused load keeps
    /// them, because the processor is still running on what they were for.
    fn set_state(&mut self, state: &[u8]) -> Result<(), PluginError> {
        let (component, controller_chunk) = decode_state(state)?;

        let restored = write_chunk(&component, |stream| {
            // SAFETY: control path only; the component is live.
            unsafe { self.instance.component().setState(stream) }
        });
        if restored != kResultOk {
            return Err(Vst3Error::ProcessorStateRefused {
                name: self.instance.name().to_string(),
            }
            .into());
        }
        self.instance.host.state.discard_parameter_edits();
        self.failed_writes.clear();

        let Some(controller) = self.instance.controller() else {
            return Ok(());
        };

        write_chunk(&component, |stream| {
            // SAFETY: control path only; the controller is live.
            unsafe { controller.setComponentState(stream) }
        });

        if !controller_chunk.is_empty() {
            write_chunk(&controller_chunk, |stream| {
                // SAFETY: control path only; the controller is live.
                unsafe { controller.setState(stream) }
            });
        }

        Ok(())
    }

    fn get_name(&self) -> &str {
        self.instance.name()
    }

    /// The plugin's own event bus declaration, not an assumption. A VST3 effect
    /// with no event input must not be handed note events.
    fn accepts_midi(&self) -> bool {
        self.accepts_midi
    }

    fn has_gui(&self) -> bool {
        self.has_editor()
    }

    fn open_gui(&mut self, handle_ptr: *mut c_void) -> Result<(u32, u32), PluginError> {
        let size = self.open_editor(handle_ptr)?;
        Ok((size.width, size.height))
    }

    fn close_gui(&mut self) {
        self.close_editor();
    }

    fn set_editor_window_resizer(&mut self, resize: EditorWindowResizer) {
        self.editor_window = Some(resize);
    }

    fn set_editor_content_scale(&mut self, scale: f64) {
        self.editor_scale = scale;
    }

    fn editor_can_resize(&self) -> bool {
        self.editor.as_ref().is_some_and(Vst3Editor::can_resize)
    }

    fn request_editor_size(&mut self, width: u32, height: u32) -> Result<(u32, u32), PluginError> {
        let granted = self
            .open_editor_or_refuse()?
            .request_size(EditorSize { width, height })
            .map_err(Vst3Error::from)?;
        Ok((granted.width, granted.height))
    }

    /// The stated scale is kept as well as applied: an editor closed and
    /// reopened on the display it was moved to must open at the scale it is on,
    /// not at the one it was created under.
    fn apply_editor_content_scale(&mut self, scale: f64) -> Result<(u32, u32), PluginError> {
        self.editor_scale = scale;
        let granted = self
            .open_editor_or_refuse()?
            .apply_content_scale(scale)
            .map_err(Vst3Error::from)?;
        Ok((granted.width, granted.height))
    }

    /// Read and clear the "plugin state changed" signal its editor raised
    /// through `IComponentHandler2::setDirty`. The control path turns it into
    /// the project-level dirty mark.
    fn take_state_dirty(&mut self) -> bool {
        self.instance.host.state.take_state_dirty()
    }

    /// Hand the controller what the processor reported since the last visit.
    ///
    /// VST3 keeps the processor and the controller apart, so a meter or a
    /// value the processor's own modulation moved reaches the editor only
    /// through the host; this is the control-path half of
    /// [`Vst3HostState::record_processor_output`], answered on the same hint
    /// and the same drain tick a CLAP flush request is.
    fn flush_parameters_off_audio_thread(&mut self) -> bool {
        let Some(controller) = self.instance.controller() else {
            return false;
        };
        let mut updates = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];
        let drained = self
            .instance
            .host
            .state
            .drain_controller_updates(&mut updates);
        for update in &updates[..drained] {
            // SAFETY: control path, under the caller's exclusive access; the
            // controller is live and the id is one the processor reported.
            unsafe { controller.setParamNormalized(update.param_id, update.value) };
        }
        drained > 0
    }

    fn take_parameters_rescan(&mut self) -> bool {
        self.instance.host.state.take_parameters_rescan()
    }

    fn parameter_event_queue(&self) -> Option<Arc<PluginParameterEventQueue>> {
        Some(Vst3Wrapper::parameter_event_queue(self))
    }
}

impl HostedPluginRuntime for Vst3Wrapper {
    fn is_activated(&self) -> bool {
        self.activated
    }

    fn audio_ports(&self) -> Result<&[AudioPort], AudioPortLayoutUnavailable> {
        if self.activated && self.layout_refusal.is_none() {
            self.audio_ports.as_deref().map_err(|reason| *reason)
        } else {
            Err(AudioPortLayoutUnavailable::Inactive)
        }
    }

    fn processing_gate(&self) -> Arc<ProcessingGate> {
        Arc::clone(&self.processing)
    }

    /// **Audio thread only.** The processing thread is where the engine's
    /// intent to start or stop lands; the control path enters the processing
    /// state only around an idle flush (see the module note).
    ///
    /// A plugin that keeps refusing to start is asked a bounded number of times
    /// and then left alone. Retrying on every block spends an unbounded number of
    /// vendor calls on the audio thread for an answer that has not changed, and
    /// the block passes through either way. The bound is per start request: a
    /// stop and a later start — a cancelled unload, a recovery, a latency
    /// re-setup — ask again, even when no block ran between them.
    fn sync_processing_state(&mut self) {
        let wants = self.processing.wants_processing();
        if wants == self.processing.is_processing() {
            return;
        }

        let Some(processor) = &self.processor else {
            return;
        };

        if !wants {
            // SAFETY: the processor is live and the component is active.
            unsafe { processor.setProcessing(0) };
            self.processing.mark_stopped();
            self.processing_start_refusals = 0;
            return;
        }

        let start_request = self.processing.start_request();
        if start_request != self.refused_start_request {
            self.refused_start_request = start_request;
            self.processing_start_refusals = 0;
        }
        if self.processing_start_refusals >= MAX_PROCESSING_START_REFUSALS {
            return;
        }

        // SAFETY: the processor is live and the component is active.
        if entered_processing(unsafe { processor.setProcessing(1) }) {
            self.processing.mark_started();
            self.processing_start_refusals = 0;
            if self.start_refusal_signalled {
                // A refused start has now succeeded: the slot is served again.
                self.start_refusal_signalled = false;
                signal_pending_service_change();
            }
            return;
        }
        self.processing_start_refusals += 1;
    }

    /// Show the plugin's editor a value the host wrote. Control path only.
    ///
    /// Only `setParamNormalized`: the processor is already being told through the
    /// audio thread's own parameter queue, and recording this as a plugin-side
    /// gesture would send the host's own write back around a second time.
    fn apply_host_parameter_write_to_editor(&mut self, param_id: u32, value: f64) {
        if !value.is_finite() {
            return;
        }
        let Some(controller) = self.instance.controller() else {
            return;
        };
        // SAFETY: control path only; the controller is live.
        unsafe {
            controller.setParamNormalized(param_id, value.clamp(0.0, 1.0));
        }
    }

    fn set_transport(&mut self, transport: HostTransport) {
        fill_process_context(&mut self.process_context, transport, self.sample_rate);
        self.has_transport = true;
    }

    fn process_with_parameter_updates(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        parameter_updates: &[HostParameterUpdate],
    ) {
        self.stage_midi(&[]);
        self.process_block(inputs, outputs, num_samples, parameter_updates, None);
    }

    fn process_with_midi_and_parameters(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        midi_events: &[HostMidiEvent],
        parameter_updates: &[HostParameterUpdate],
    ) {
        self.stage_midi(midi_events);
        self.process_block(inputs, outputs, num_samples, parameter_updates, None);
    }

    fn process_with_detector(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        midi_events: &[HostMidiEvent],
        parameter_updates: &[HostParameterUpdate],
        detector: Option<(HostedDetectorBinding, &[f32])>,
    ) {
        self.stage_midi(midi_events);
        self.process_block(inputs, outputs, num_samples, parameter_updates, detector);
    }

    fn poll_latency_change(&mut self) -> Result<Option<u32>, PluginError> {
        self.report_plugin_observations();
        self.deliver_deferred_messages();

        if !self.instance.host.state.take_latency_dirty() {
            return Ok(None);
        }

        let mut latency = self.reactivate_for_latency()?;

        // A flag raised *during* that cycle is ambiguous — the plugin may have
        // re-flagged from inside its own activation, or an independent
        // `restartComponent` may have landed — and only a further cycle can
        // report the latency of the second case. Re-querying wastes a cycle;
        // clearing blindly loses a change silently and for a long time.
        for _ in 1..MAX_LATENCY_REQUERY_PASSES {
            if !self.instance.host.state.take_latency_dirty() {
                return Ok(Some(latency));
            }
            latency = self.reactivate_for_latency()?;
        }

        if self.instance.host.state.take_latency_dirty() {
            eprintln!(
                "[VST3] '{}' re-flagged a latency change on all {} re-query passes; \
                 reporting the last value read and dropping the flag",
                self.instance.name(),
                MAX_LATENCY_REQUERY_PASSES
            );
        }
        Ok(Some(latency))
    }

    fn latency_ms(&self) -> f64 {
        if self.sample_rate <= 0.0 {
            return 0.0;
        }
        f64::from(self.latency_samples()) / self.sample_rate * 1000.0
    }

    fn latency_samples(&self) -> u32 {
        if !self.activated {
            return 0;
        }
        let Some(processor) = &self.processor else {
            return 0;
        };
        // SAFETY: control path only; the component is active, which is the only
        // state in which VST3 defines this value.
        unsafe { processor.getLatencySamples() }
    }

    fn tail_samples(&self) -> u32 {
        let Some(processor) = &self.processor else {
            return 0;
        };
        // SAFETY: control path only; the processor is live. Unlike
        // `getLatencySamples`, VST3 places no activation precondition on this
        // one, so it is not gated on `activated`.
        unsafe { processor.getTailSamples() }
    }

    fn apply_component_restart(&mut self) -> Result<bool, PluginError> {
        Ok(Vst3Wrapper::apply_component_restart(self)?)
    }

    fn re_read_controller(&mut self) {
        Vst3Wrapper::re_read_controller(self)
    }

    fn controller_re_read_pending(&self) -> bool {
        self.instance.host.state.re_read_is_pending()
    }

    fn report_plugin_observations(&mut self) {
        Vst3Wrapper::report_plugin_observations(self)
    }

    fn has_failed_a_process_call(&self) -> bool {
        self.process_refused
    }

    /// A slot out of service on a refused layout passes its blocks through
    /// unprocessed exactly as a refused start does.
    fn has_passed_a_block_unprocessed(&self) -> bool {
        self.processing_start_refused || self.layout_refusal.is_some()
    }

    fn take_service_change(&mut self) -> Option<ServiceChange> {
        // A requested stop is not a refusal, and ends the one found before it.
        if !self.processing.wants_processing() {
            self.start_refusal_signalled = false;
        }
        let current = self.out_of_service_reason();
        let change = ServiceChange::between(&self.published_out_of_service, &current)?;
        self.published_out_of_service = current;
        Some(change)
    }
}

// ---------------------------------------------------------------------------
// Free helpers
// ---------------------------------------------------------------------------

/// The bundle's own name, for a plugin whose factory lists no name for the class.
fn bundle_name(bundle_path: &Path) -> &str {
    bundle_path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("VST3 Plugin")
}

/// The ids of every parameter the controller marks read-only, hidden or not,
/// in ascending order: the readouts a processor reports and nobody edits.
fn read_only_parameter_ids(controller: &ComPtr<IEditController>) -> Vec<ParamID> {
    // SAFETY: live, initialised controller.
    let count = unsafe { controller.getParameterCount() };
    let mut ids: Vec<ParamID> = (0..count)
        .filter_map(|index| {
            // SAFETY: `ParameterInfo` is a plain C struct of integers, floats and
            // UTF-16 arrays, for which all-zero bytes are a valid value.
            let mut info: ParameterInfo = unsafe { std::mem::zeroed() };
            // SAFETY: live, initialised controller; `info` is a local the plugin
            // writes for the call's duration only.
            if unsafe { controller.getParameterInfo(index, &mut info) } != kResultOk {
                return None;
            }
            (info.flags & ParameterFlags_::kIsReadOnly != 0).then_some(info.id)
        })
        .collect();
    ids.sort_unstable();
    ids
}

/// Read a controller's parameter list in the seam's vocabulary.
///
/// VST3 parameters are always normalised to 0..1, so the range reported here is
/// the format's own rather than a rescaling this host invented. Hidden
/// parameters are omitted: the format marks them as not for a user to see, and a
/// generic editor that shows them is showing the plugin's internals.
///
/// Free function because the scanner reads the same list from an instance it
/// never activates.
pub fn read_parameters(controller: &ComPtr<IEditController>) -> Vec<PluginParameter> {
    // SAFETY: control path only; the `ComPtr` holds a reference on a live,
    // initialised controller.
    let count = unsafe { controller.getParameterCount() };
    (0..count)
        .filter_map(|index| {
            // SAFETY: `ParameterInfo` is a plain C struct of integers, floats and
            // UTF-16 arrays, for which all-zero bytes are a valid value.
            let mut info: ParameterInfo = unsafe { std::mem::zeroed() };
            // SAFETY: live, initialised controller; `info` is a local the plugin
            // writes for the call's duration only.
            if unsafe { controller.getParameterInfo(index, &mut info) } != kResultOk {
                return None;
            }
            if info.flags & ParameterFlags_::kIsHidden != 0 {
                return None;
            }
            // SAFETY: live, initialised controller; `info.id` is an id the
            // controller itself just reported.
            let value = unsafe { controller.getParamNormalized(info.id) };
            Some(PluginParameter {
                id: info.id,
                name: read_string128(&info.title),
                value,
                default_value: info.defaultNormalizedValue,
                min_value: 0.0,
                max_value: 1.0,
                unit: non_empty(read_string128(&info.units)),
                is_automatable: info.flags & ParameterFlags_::kCanAutomate != 0
                    && info.flags & ParameterFlags_::kIsReadOnly == 0,
                // Text is a controller callback per parameter; the caller asks
                // for it through `read_parameter_text`, outside whatever gate
                // holds this enumeration.
                display_text: None,
                step_count: info.stepCount.max(0) as u32,
                is_list: info.flags & ParameterFlags_::kIsList != 0,
                is_read_only: info.flags & ParameterFlags_::kIsReadOnly != 0,
            })
        })
        .collect()
}

/// The controller's own text for a normalised value of one parameter, or
/// `None` when it refuses or answers an empty string.
pub fn read_parameter_text(
    controller: &ComPtr<IEditController>,
    id: ParamID,
    value: ParamValue,
) -> Option<String> {
    let mut text: String128 = [0; 128];
    // SAFETY: control path only; live, initialised controller, and `text` is a
    // local the plugin writes for the call's duration only.
    let result = unsafe { controller.getParamStringByValue(id, value, &mut text) };
    if result != kResultOk {
        return None;
    }
    non_empty(read_string128(&text))
}

/// The name the factory gives a class, when it lists one with this CID.
pub fn class_name(factory: &ComPtr<IPluginFactory>, class_id: &TUID) -> Option<String> {
    // SAFETY: the `ComPtr` holds a reference on a live factory.
    let count = unsafe { factory.countClasses() };
    for index in 0..count {
        // SAFETY: `PClassInfo` is a plain C struct of byte arrays and an
        // integer, for which all-zero bytes are a valid value.
        let mut info: vst3::Steinberg::PClassInfo = unsafe { std::mem::zeroed() };
        // SAFETY: live factory; `info` is a local the plugin writes for the
        // call's duration only.
        if unsafe { factory.getClassInfo(index, &mut info) } != kResultOk {
            continue;
        }
        if same_class_id(&info.cid, class_id) {
            return non_empty(read_char8(&info.name));
        }
    }
    None
}

/// Whether the factory calls this class an instrument.
///
/// Read from `getClassInfo2`, which is where VST3 keeps sub-categories, and
/// mapped by the same function the scanner categorises with — so the browser and
/// the audio path cannot disagree about what a plugin is. A factory too old to
/// answer `IPluginFactory2`, or one listing no sub-categories, is not an
/// instrument: the same default the scanner falls back to.
pub fn class_is_instrument(factory: &ComPtr<IPluginFactory>, class_id: &TUID) -> bool {
    let Some(factory2) = factory.cast::<IPluginFactory2>() else {
        return false;
    };
    // SAFETY: `factory2` is a live reference `queryInterface` just returned.
    let count = unsafe { factory2.countClasses() };
    for index in 0..count {
        // SAFETY: `PClassInfo2` is a plain C struct of byte arrays and integers,
        // for which all-zero bytes are a valid value.
        let mut info: vst3::Steinberg::PClassInfo2 = unsafe { std::mem::zeroed() };
        // SAFETY: live factory; `info` is a local the plugin writes for the
        // call's duration only.
        if unsafe { factory2.getClassInfo2(index, &mut info) } != kResultOk {
            continue;
        }
        if !same_class_id(&info.cid, class_id) {
            continue;
        }
        let sub_categories = split_sub_categories(&read_char8(&info.subCategories));
        return category_from_vst3_sub_categories(&sub_categories) == "instrument";
    }
    false
}

/// Whether the factory itself lists this class.
///
/// Separate from `class_name`, which answers `None` for a class the factory does
/// list under an empty name. The two questions only look alike: a bundle whose
/// `moduleinfo.json` advertises a CID its factory does not implement is either
/// stale metadata or a file describing someone else's plugin, and asking such a
/// factory to instantiate that CID is handing untrusted bytes to a loader.
pub fn factory_declares_class(factory: &ComPtr<IPluginFactory>, class_id: &TUID) -> bool {
    // SAFETY: the `ComPtr` holds a reference on a live factory.
    let count = unsafe { factory.countClasses() };
    (0..count).any(|index| {
        // SAFETY: `PClassInfo` is a plain C struct of byte arrays and an
        // integer, for which all-zero bytes are a valid value.
        let mut info: vst3::Steinberg::PClassInfo = unsafe { std::mem::zeroed() };
        // SAFETY: live factory; `info` is a local the plugin writes for the
        // call's duration only.
        (unsafe { factory.getClassInfo(index, &mut info) }) == kResultOk
            && same_class_id(&info.cid, class_id)
    })
}

fn create_component(
    factory: &ComPtr<IPluginFactory>,
    class_id: &TUID,
    name: &str,
) -> Result<ComPtr<IComponent>, Vst3Error> {
    let mut object: *mut std::ffi::c_void = ptr::null_mut();
    let iid = crate::vst3_host::tuid_from_guid(&IComponent::IID);
    // SAFETY: the `ComPtr` holds a reference on a live factory; `class_id` and
    // `iid` are live 16-byte locals, and `object` is a live out-parameter.
    if unsafe { factory.createInstance(class_id.as_ptr(), iid.as_ptr(), &mut object) } != kResultOk
    {
        return Err(Vst3Error::FactoryRefusedComponent {
            name: name.to_string(),
        });
    }
    // SAFETY: a successful `createInstance` for `IComponent::IID` leaves in
    // `object` null or an owned `IComponent` reference, adopted here exactly once.
    unsafe { ComPtr::from_raw(object as *mut IComponent) }.ok_or_else(|| Vst3Error::NoComponent {
        name: name.to_string(),
    })
}

fn create_controller(
    factory: &ComPtr<IPluginFactory>,
    class_id: &TUID,
    name: &str,
) -> Result<ComPtr<IEditController>, Vst3Error> {
    let mut object: *mut std::ffi::c_void = ptr::null_mut();
    let iid = crate::vst3_host::tuid_from_guid(&IEditController::IID);
    // SAFETY: the `ComPtr` holds a reference on a live factory; `class_id` and
    // `iid` are live 16-byte locals, and `object` is a live out-parameter.
    if unsafe { factory.createInstance(class_id.as_ptr(), iid.as_ptr(), &mut object) } != kResultOk
    {
        return Err(Vst3Error::FactoryRefusedController {
            name: name.to_string(),
        });
    }
    // SAFETY: a successful `createInstance` for `IEditController::IID` leaves in
    // `object` null or an owned `IEditController` reference, adopted here once.
    unsafe { ComPtr::from_raw(object as *mut IEditController) }.ok_or_else(|| {
        Vst3Error::NoController {
            name: name.to_string(),
        }
    })
}

/// Activate event bus zero, when the component has one. Bus zero is the main bus
/// by VST3 convention, and a component with no event input is not an error.
///
/// # Safety
/// `component` must be initialised and inactive.
unsafe fn activate_first_event_bus(component: &ComPtr<IComponent>) {
    let media = MediaTypes_::kEvent as int32;
    let direction = BusDirections_::kInput as int32;
    // SAFETY: the `ComPtr` holds a reference on a live component, initialised
    // by this fn's contract.
    if unsafe { component.getBusCount(media, direction) } <= 0 {
        return;
    }
    // SAFETY: the component is initialised and inactive (this fn's contract), as
    // `activateBus` requires, and bus zero exists per the count just read.
    unsafe { component.activateBus(media, direction, 0, 1) };
}

/// Whether a `setProcessing(true)` answer means the plugin is processing.
///
/// `kNotImplemented` is the SDK's own default — `AudioEffect::setProcessing`
/// answers it — so a plugin that never overrode the call is telling the host it
/// has nothing to do on the transition, not refusing it. Reading it as a
/// refusal leaves every such plugin passing audio through unprocessed.
fn entered_processing(result: tresult) -> bool {
    result == kResultOk || result == kNotImplemented
}

/// The `ProcessData` of a parameter flush: no audio buses and no input events,
/// the host's parameter list in and the output lists the processor answers on. VST3 defines a `process` call with `numInputs` and
/// `numOutputs` zeroed as the host's way to deliver parameter changes without
/// audio.
fn flush_process_data(
    process_mode: int32,
    parameters: *mut IParameterChanges,
    output_parameters: *mut IParameterChanges,
    output_events: *mut IEventList,
) -> ProcessData {
    ProcessData {
        processMode: process_mode,
        symbolicSampleSize: SymbolicSampleSizes_::kSample32 as int32,
        numSamples: 0,
        numInputs: 0,
        numOutputs: 0,
        inputs: ptr::null_mut(),
        outputs: ptr::null_mut(),
        inputParameterChanges: parameters,
        outputParameterChanges: output_parameters,
        inputEvents: ptr::null_mut(),
        outputEvents: output_events,
        processContext: ptr::null_mut(),
    }
}

/// Copy the engine's channels into the main input bus's scratch for one block.
///
/// A main input narrower than the engine's pair hears the pair's average, which
/// is the stereo-to-mono downmix the Web Audio channel rules state for a mono
/// destination (`0.5 * (L + R)`) and what a mono-input plugin on a stereo
/// channel hears in an established DAW. Feeding it channel 0 alone would leave
/// anything panned right unheard. The average keeps a centred source at unity,
/// where an equal-power sum would raise it by 3 dB. The narrower output side
/// fans the other way (`process_block`), so a mono plugin on a stereo slot
/// takes the middle and returns to it.
///
/// RT-safe: plain loops over preallocated scratch.
fn fill_input_scratch(
    scratch: &mut [[f32; MAX_BUFFER]; CHANNELS],
    inputs: &[&[f32]],
    fed_channels: usize,
    samples: usize,
) {
    if let ([left, right, ..], 1) = (inputs, fed_channels) {
        let len = left.len().min(right.len()).min(samples);
        let downmix = scratch[0][..len]
            .iter_mut()
            .zip(left[..len].iter().zip(&right[..len]));
        for (sample, (left, right)) in downmix {
            *sample = 0.5 * (left + right);
        }
        scratch[0][len..samples].fill(0.0);
        scratch[1][..samples].fill(0.0);
        return;
    }

    for (channel, destination) in scratch.iter_mut().enumerate() {
        let source = inputs.get(channel).filter(|_| channel < fed_channels);
        let len = source.map_or(0, |source| source.len().min(samples));
        if let Some(source) = source {
            destination[..len].copy_from_slice(&source[..len]);
        }
        destination[len..samples].fill(0.0);
    }
}

/// One ABI row and a disjoint channel table per bus, allocated from the agreed
/// geometry during activation. Active rows borrow their real scratch instead.
#[derive(Default)]
struct ProcessBusBuffers {
    descriptors: Vec<AudioBusBuffers>,
    inactive_tables: Vec<Box<[*mut f32]>>,
}

impl ProcessBusBuffers {
    fn new(geometry: &[BusGeometry]) -> Self {
        let (descriptors, inactive_tables) = geometry
            .iter()
            .map(|bus| {
                // SAFETY: AudioBusBuffers is plain C data whose union member is a
                // pointer; all-zero means no channels and no buffers.
                let descriptor = unsafe { std::mem::zeroed::<AudioBusBuffers>() };
                let table = vec![ptr::null_mut(); bus.channels].into_boxed_slice();
                (descriptor, table)
            })
            .unzip();
        Self {
            descriptors,
            inactive_tables,
        }
    }
}

/// Restore the descriptors in place. A declared
/// nonempty inactive bus has a table of null sample pointers, with every
/// channel flagged silent. The programme row receives its real scratch.
///
/// # Safety
/// `scratch` must address at least `HOST_CHANNELS` valid channel pointers that
/// outlive the process call. `programme`, when present, must be the active ABI
/// row for this geometry with a width at most `HOST_CHANNELS`.
unsafe fn point_buses_at_scratch(
    buffers: &mut ProcessBusBuffers,
    programme: Option<ProgrammeBinding>,
    scratch: *mut *mut f32,
) {
    for (buffer, table) in buffers
        .descriptors
        .iter_mut()
        .zip(&mut buffers.inactive_tables)
    {
        buffer.numChannels = table.len() as int32;
        buffer.silenceFlags = silent_channel_flags(table.len());
        buffer.__field0.channelBuffers32 = if table.is_empty() {
            ptr::null_mut()
        } else {
            table.as_mut_ptr()
        };
    }
    if let Some(binding) = programme {
        let buffer = &mut buffers.descriptors[binding.row];
        buffer.numChannels = binding.channels as int32;
        buffer.silenceFlags = 0;
        buffer.__field0.channelBuffers32 = scratch;
    }
}

/// The pointer VST3 reads a bus array from: the first element, or null when the
/// plugin declared no bus in that direction. An empty `Vec`'s `as_mut_ptr` is a
/// dangling non-null address, and handing that to a plugin alongside a zero count
/// invites it to be dereferenced anyway.
fn first_bus_pointer(buffers: &mut [AudioBusBuffers]) -> *mut AudioBusBuffers {
    if buffers.is_empty() {
        return ptr::null_mut();
    }
    buffers.as_mut_ptr()
}

/// The bytes the plugin wrote, or `None` when it refused to write any.
///
/// The distinction is the whole point: a refusal and an empty chunk are different
/// answers, and only the caller knows whether this particular refusal is fatal.
fn read_chunk(read: impl FnOnce(*mut IBStream) -> int32) -> Option<Vec<u8>> {
    let stream = ComWrapper::new(HostStream::empty());
    if read(borrowed_ptr::<_, IBStream>(&stream)) != kResultOk {
        return None;
    }
    Some(stream.snapshot())
}

/// Hand the plugin a stream over `bytes` and return its verdict on them.
fn write_chunk(bytes: &[u8], write: impl FnOnce(*mut IBStream) -> int32) -> int32 {
    let stream = ComWrapper::new(HostStream::over(bytes));
    write(borrowed_ptr::<_, IBStream>(&stream))
}

fn read_char8(value: &[std::ffi::c_char]) -> String {
    let bytes: Vec<u8> = value
        .iter()
        .take_while(|byte| **byte != 0)
        .map(|byte| *byte as u8)
        .collect();
    String::from_utf8_lossy(&bytes).into_owned()
}

fn non_empty(value: String) -> Option<String> {
    (!value.trim().is_empty()).then_some(value)
}

fn vst3_process_mode(mode: ProcessMode) -> int32 {
    match mode {
        ProcessMode::Realtime => ProcessModes_::kRealtime as int32,
        ProcessMode::Offline => ProcessModes_::kOffline as int32,
    }
}

fn empty_process_context(sample_rate: f64) -> ProcessContext {
    // SAFETY: `ProcessContext` is plain `repr(C)` data; zero is a valid value
    // for every field, and `state` zero means "nothing below is valid".
    let mut context: ProcessContext = unsafe { std::mem::zeroed() };
    context.sampleRate = sample_rate;
    context
}

/// Refill the preallocated process context in place from the host timeline.
///
/// The `state` flags say which fields carry meaning, so a plugin does not read
/// an unset field as a real value — a zero tempo is the difference between "no
/// timeline" and "stopped at zero BPM".
fn fill_process_context(target: &mut ProcessContext, source: HostTransport, sample_rate: f64) {
    let mut state = StatesAndFlags_::kTempoValid
        | StatesAndFlags_::kTimeSigValid
        | StatesAndFlags_::kProjectTimeMusicValid;
    if source.is_playing {
        state |= StatesAndFlags_::kPlaying;
    }

    // The flag constants are `c_int` on Windows and `c_uint` elsewhere, while
    // the field is always `u32`; reinterpreting the bytes is the same bits.
    target.state = u32::from_ne_bytes(state.to_ne_bytes());
    target.sampleRate = sample_rate;
    target.projectTimeSamples = (source.song_pos_seconds * sample_rate) as i64;
    target.projectTimeMusic = source.song_pos_beats;
    target.tempo = source.tempo;
    target.timeSigNumerator = int32::from(source.time_sig_num);
    target.timeSigDenominator = int32::from(source.time_sig_denom);
    // Bar position, cycle and SMPTE are not modelled by the host yet; their
    // flags are deliberately absent above so these read as unknown rather than
    // as a loop from bar zero to bar zero.
    target.barPositionMusic = 0.0;
    target.cycleStartMusic = 0.0;
    target.cycleEndMusic = 0.0;
}

/// Truncates `text` to at most `max_bytes` UTF-8 bytes, appending `"..."` when
/// shortened so the caller stays within its byte budget without splitting a
/// character.
fn truncate_utf8_with_ellipsis(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    if max_bytes < 3 {
        let mut end = max_bytes;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        return text[..end].to_string();
    }
    let mut end = max_bytes - 3;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let mut truncated = String::with_capacity(end + 3);
    truncated.push_str(&text[..end]);
    truncated.push_str("...");
    truncated
}

#[cfg(test)]
mod tests;
