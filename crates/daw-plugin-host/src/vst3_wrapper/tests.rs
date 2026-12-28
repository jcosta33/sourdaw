//! The VST3 backend tested against a VST3 plugin written in Rust.
//!
//! No `.vst3` binary is loaded. CI has none, and executing a third-party one
//! there would be exactly the thing the bounded scan worker exists to avoid — so
//! the fake below implements the same COM interfaces a real plugin does, and the
//! wrapper reaches it through the same factory call, the same `initialize`, the
//! same `setupProcessing`, and the same `process`. What is faked is the plugin,
//! not the path to it.

mod midi_controllers;
mod parameter_delivery;

use super::*;
use crate::allocation_counter::allocation_count;
use crate::runtime::HostedRuntime;
use crate::traits::{
    service_change_hint_test_guard, take_pending_process_refusal_signal, PluginHostRequest,
    PROCESS_REFUSAL_HINT_TEST_LOCK,
};
use crate::vst3_bus_layout::permitted_programme_row;
use crate::vst3_host::tuid_from_guid;
use std::ffi::{CStr, CString};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicPtr, AtomicU32, AtomicU64, Ordering};
use std::thread::ThreadId;
use vst3::Steinberg::Vst::IMidiMapping;
use vst3::Steinberg::Vst::{
    BusInfo, BusInfo_::BusFlags_, BusTypes_, IComponentHandler, IComponentHandler2,
    IComponentHandler2Trait, IComponentHandlerTrait, IHostApplication, IHostApplicationTrait,
    IMessage, IMessageTrait, RestartFlags_, RoutingInfo, SpeakerArr, SpeakerArrangement, TChar,
};
use vst3::Steinberg::{
    char16, char8, int16, kNoInterface, kNotImplemented, kResultFalse, kResultTrue, tresult,
    uint32, FIDString, FUnknown, IPlugFrame, IPlugFrameTrait, IPlugView,
    IPlugViewContentScaleSupport, IPlugViewContentScaleSupportTrait, IPlugViewTrait,
    IPluginFactory2Trait, IPluginFactory3, IPluginFactory3Trait, PClassInfo, PClassInfo2,
    PClassInfoW, PFactoryInfo, TBool, ViewRect,
};
use vst3::{uid, ComRef};

const COMBINED_CID: TUID = uid(0x11111111, 0x22222222, 0x33333333, 0x44444444);
const SPLIT_COMPONENT_CID: TUID = uid(0xAAAAAAAA, 0xBBBBBBBB, 0xCCCCCCCC, 0xDDDDDDDD);
const SPLIT_CONTROLLER_CID: TUID = uid(0xAAAAAAAA, 0xBBBBBBBB, 0xCCCCCCCC, 0xEEEEEEEE);
/// A second combined class, differing from `COMBINED_CID` only in what its
/// factory row says it is: an instrument rather than an effect.
const INSTRUMENT_CID: TUID = uid(0x11111111, 0x22222222, 0x33333333, 0x55555555);
const UNKNOWN_CID: TUID = uid(0x00000000, 0x00000000, 0x00000000, 0x0000BEEF);
/// A component with no edit controller, neither its own nor a named class.
const PROCESSOR_ONLY_CID: TUID = uid(0x11111111, 0x22222222, 0x33333333, 0x66666666);

const GAIN_PARAM: ParamID = 0;
const HIDDEN_PARAM: ParamID = 1;
const METER_PARAM: ParamID = 2;

/// A six-channel speaker bitmask, for a plugin that ships wider than the host
/// carries. Any six bits will do: the host reads the speaker count out of an
/// arrangement and nothing else.
const SIX_CHANNELS: SpeakerArrangement = 0b111111;

/// Bus observations reserved per direction, so recording one costs no
/// allocation inside `process`.
const OBSERVED_BUS_CAPACITY: usize = 64;

/// A process mode no host ever stated.
const MODE_NEVER_STATED: int32 = -1;

/// Everything a test can observe about what the host did to the plugin.
#[derive(Default)]
struct FakeState {
    initialize_calls: AtomicI32,
    terminate_calls: AtomicI32,
    setup_calls: AtomicI32,
    set_active_calls: AtomicI32,
    set_processing_calls: AtomicI32,
    process_calls: AtomicI32,
    /// Parameter queues the last block carried, so a test can prove it measured
    /// a busy block rather than an empty one.
    parameter_queues_seen: AtomicI32,
    active: AtomicBool,
    processing: AtomicBool,
    component_connects: AtomicI32,
    controller_connects: AtomicI32,

    /// Normalised gain, as the *processor* believes it. Only a parameter change
    /// arriving inside `ProcessData` moves this, which is what makes it evidence
    /// that the host mediated the write.
    processor_gain: AtomicU64,
    /// Normalised gain, as the *controller* believes it.
    controller_gain: AtomicU64,

    latency: AtomicU32,
    /// The processing tail the plugin declares, in frames.
    tail: AtomicU32,
    event_input_buses: AtomicI32,
    max_block: AtomicI32,
    sample_rate: AtomicU64,
    /// The `processMode` of the last `setupProcessing` and of the last
    /// `ProcessData`. Start at [`MODE_NEVER_STATED`], because `kRealtime` is
    /// zero and a default-initialised field would read as a realtime host.
    setup_process_mode: AtomicI32,
    block_process_mode: AtomicI32,
    saw_process_context: AtomicBool,
    saw_tempo: AtomicU64,

    component_chunk: Mutex<Vec<u8>>,
    controller_chunk: Mutex<Vec<u8>>,
    controller_saw_component_chunk: Mutex<Vec<u8>>,
    /// Every note the plugin was handed, as `(channel, pitch, is_note_on,
    /// sample_offset)`. The offset is recorded because it is the one field a
    /// host can get wrong without the note going missing.
    notes: Mutex<Vec<(i16, i16, bool, int32)>>,
    /// Every point of every parameter queue the plugin was handed, as
    /// `(parameter, sample_offset, value)`, across blocks.
    parameter_points: Mutex<Vec<(ParamID, int32, f64)>>,
    /// The controller assignments this plugin's `IMidiMapping` answers, as
    /// `(channel, controller number, parameter)`.
    midi_assignments: Mutex<Vec<(i16, i16, ParamID)>>,
    handler: Mutex<Option<ComPtr<IComponentHandler>>>,
    /// Whether the controller has stopped declaring the meter read-only.
    meter_writable: AtomicBool,
    /// During the next activation, make the meter writable and raise
    /// `kParamTitlesChanged`.
    retitle_during_activation: AtomicBool,
    /// How many further reads of the parameter list end by making the meter
    /// writable and raising `kParamTitlesChanged`.
    retitles_during_read: AtomicI32,
    /// Reads of the parameter list that reached its last entry.
    controller_reads: AtomicI32,
    /// What the processor reports in every block's `outputParameterChanges`.
    output_reports: Mutex<Vec<(ParamID, f64)>>,

    /// The audio buses the plugin declares, and the arrangement it currently
    /// runs each of them at.
    buses: Mutex<FakeBuses>,
    /// Optional replacement bus list installed inside `setBusArrangements` to
    /// simulate a stateful plugin mutating `getBusCount` / `getBusInfo` after
    /// negotiation (TOCTOU).
    buses_after_arrangements: Mutex<Option<FakeBuses>>,
    /// During the next component activation, silently widen an activated detector.
    widen_detector_during_activation: AtomicBool,
    /// Every `activateBus(kAudio, dir, index, state)` call received from the host.
    audio_bus_activations: Mutex<Vec<(int32, int32, bool)>>,
    /// Return code from `activateBus(kAudio, ...)` (`kResultOk` by default).
    /// Non-`kResultOk` leaves `FakeBus::active` unchanged to simulate a plugin
    /// refusing activation or deactivation.
    activate_bus_result: AtomicI32,
    /// Set by `record_bus_shape` if any active audio bus with `numChannels > 0`
    /// is handed a null or partial `channelBuffers32` table, or a channel
    /// count that differs from its declared width.
    active_null_buffer_violation: AtomicBool,
    /// A plugin that will not change a bus arrangement for anybody.
    refuses_arrangements: AtomicBool,
    /// How many times the host stated an arrangement, so a test can prove it
    /// asked rather than assumed.
    arrangement_requests: AtomicI32,
    /// How many times the host asked the controller for a parameter's text.
    text_requests: AtomicI32,
    /// The exact bus shape the last block was handed, per direction.
    observed_inputs: Mutex<Vec<ObservedBus>>,
    observed_outputs: Mutex<Vec<ObservedBus>>,

    /// A processor that refuses to enter the processing state.
    refuses_processing_start: AtomicBool,
    /// A component that refuses to become active again.
    refuses_activation: AtomicBool,
    /// A component that refuses to stop being active.
    refuses_deactivation: AtomicBool,
    /// A processor that refuses to render the block it was handed, answering a
    /// failure tresult without writing an output buffer.
    refuses_process: AtomicBool,
    /// A value the processor cannot render: a block carrying it is refused.
    fails_on_value: Mutex<Option<f64>>,
    /// How many blocks carried [`Self::fails_on_value`].
    poisoned_calls: AtomicI32,
    /// Edits the plugin's editor makes while a refused `process` call runs.
    edits_during_refused_process: Mutex<Vec<(ParamID, f64)>>,
    /// A processor that refuses the state a project restores into it.
    refuses_set_state: AtomicBool,
    /// A processor that will not report its own state.
    fails_get_state: AtomicBool,

    /// The connection point each half was given, which is the host's proxy.
    component_peer: Mutex<Option<ComPtr<IConnectionPoint>>>,
    /// The host application a plugin allocates its messages from.
    host_application: Mutex<Option<ComPtr<IHostApplication>>>,
    /// Message ids each half received, with the thread that delivered them.
    component_notifications: Mutex<Vec<(String, ThreadId)>>,
    controller_notifications: Mutex<Vec<(String, ThreadId)>>,

    /// The editor this plugin offers, or `None` for a plugin with no editor —
    /// which is what a null `createView` means and the only way VST3 says it.
    editor: Mutex<Option<Arc<FakeEditor>>>,
}

impl FakeState {
    /// The shape most plugins ship: one stereo main bus in each direction.
    fn new() -> Arc<Self> {
        Self::with_buses(
            vec![FakeBus::main(SpeakerArr::kStereo)],
            vec![FakeBus::main(SpeakerArr::kStereo)],
        )
    }

    fn with_buses(inputs: Vec<FakeBus>, outputs: Vec<FakeBus>) -> Arc<Self> {
        let state = Arc::new(Self::default());
        state
            .setup_process_mode
            .store(MODE_NEVER_STATED, Ordering::Release);
        state
            .block_process_mode
            .store(MODE_NEVER_STATED, Ordering::Release);
        state
            .processor_gain
            .store(1.0f64.to_bits(), Ordering::Release);
        state
            .controller_gain
            .store(1.0f64.to_bits(), Ordering::Release);
        state
            .activate_bus_result
            .store(kResultOk, Ordering::Release);
        *state.buses.lock().expect("bus mutex") = FakeBuses { inputs, outputs };
        // Reserved up front so neither the note log nor the bus observation can
        // allocate inside `process`: the allocation test measures the whole
        // call, and a fake that grows a `Vec` there would be indistinguishable
        // from a host that allocates.
        state
            .notes
            .lock()
            .expect("notes mutex")
            .reserve(MAX_MIDI_EVENTS_PER_BLOCK * 4);
        state
            .parameter_points
            .lock()
            .expect("parameter point mutex")
            .reserve(MAX_MIDI_EVENTS_PER_BLOCK * 4);
        state
            .observed_inputs
            .lock()
            .expect("observation mutex")
            .reserve(OBSERVED_BUS_CAPACITY);
        state
            .observed_outputs
            .lock()
            .expect("observation mutex")
            .reserve(OBSERVED_BUS_CAPACITY);
        state
    }

    fn with_event_input() -> Arc<Self> {
        let state = Self::new();
        state.event_input_buses.store(1, Ordering::Release);
        state
    }

    fn observed_inputs(&self) -> Vec<ObservedBus> {
        self.observed_inputs
            .lock()
            .expect("observation mutex")
            .clone()
    }

    fn observed_outputs(&self) -> Vec<ObservedBus> {
        self.observed_outputs
            .lock()
            .expect("observation mutex")
            .clone()
    }

    fn audio_bus_activations(&self) -> Vec<(int32, int32, bool)> {
        self.audio_bus_activations
            .lock()
            .expect("bus activation mutex")
            .clone()
    }

    fn active_buses(&self, direction: int32) -> Vec<bool> {
        self.buses
            .lock()
            .expect("bus mutex")
            .of(direction)
            .iter()
            .map(|bus| bus.active)
            .collect()
    }

    fn controller_notifications(&self) -> Vec<(String, ThreadId)> {
        self.controller_notifications
            .lock()
            .expect("notification mutex")
            .clone()
    }

    /// Remember the host application VST3 hands a plugin in `initialize`, which
    /// is the only place a plugin can get one.
    ///
    /// # Safety
    /// `context` is the pointer the host passed to `initialize`.
    unsafe fn remember_host(&self, context: *mut FUnknown) {
        // SAFETY: per this fn's contract `context` is null or the live host
        // object the host passed to `initialize`; `from_raw` maps null to `None`.
        let Some(context) = (unsafe { ComRef::from_raw(context) }) else {
            return;
        };
        let Some(application) = context.cast::<IHostApplication>() else {
            return;
        };
        *self.host_application.lock().expect("host mutex") = Some(application);
    }

    /// The component telling its controller something, exactly the way a real
    /// one does: a message allocated from the host, handed to the connection
    /// point the host connected it to.
    fn send_from_component(&self, message_id: &str) -> tresult {
        let message = self
            .new_message(message_id)
            .expect("the host allocates a message for the plugin");
        let peer = self.component_peer.lock().expect("peer mutex");
        let peer = peer
            .as_ref()
            .expect("the host connected the component to something");
        // SAFETY: the peer is the host's own proxy, live for the instance's life.
        unsafe { peer.notify(message.as_ptr()) }
    }

    fn new_message(&self, message_id: &str) -> Option<ComPtr<IMessage>> {
        let application = self.host_application.lock().expect("host mutex");
        let application = application.as_ref()?;
        let mut class_id = tuid_from_guid(&IMessage::IID);
        let mut interface_id = tuid_from_guid(&IMessage::IID);
        let mut object: *mut std::ffi::c_void = ptr::null_mut();
        // SAFETY: the application is live, and both ids are valid out-parameters
        // of exactly the declared size.
        let created =
            unsafe { application.createInstance(&mut class_id, &mut interface_id, &mut object) };
        if created != kResultOk {
            return None;
        }
        // SAFETY: on `kResultOk` the host wrote an owned `IMessage` pointer (or
        // null, which `from_raw` maps to `None`) into `object`; ownership moves to the `ComPtr`.
        let message = unsafe { ComPtr::<IMessage>::from_raw(object as *mut IMessage) }?;
        let id = CString::new(message_id).expect("a test id has no null byte");
        // SAFETY: the message is live and the id outlives the call, which copies it.
        unsafe { message.setMessageID(id.as_ptr()) };
        Some(message)
    }

    fn processor_gain(&self) -> f64 {
        f64::from_bits(self.processor_gain.load(Ordering::Acquire))
    }

    fn controller_gain(&self) -> f64 {
        f64::from_bits(self.controller_gain.load(Ordering::Acquire))
    }

    /// The plugin's own editor moving a parameter, which is how a real plugin
    /// tells the host a value changed.
    fn perform_edit_from_editor(&self, value: f64) {
        self.perform_edit_on(GAIN_PARAM, value);
    }

    fn perform_edit_on(&self, param_id: ParamID, value: f64) {
        let handler = self.handler.lock().expect("handler mutex");
        let Some(handler) = handler.as_ref() else {
            panic!("the host never gave the plugin a component handler");
        };
        // SAFETY: the handler is live for as long as the wrapper is.
        unsafe { handler.beginEdit(param_id) };
        // SAFETY: as above; the handler is still held by the locked slot.
        unsafe { handler.performEdit(param_id, value) };
        // SAFETY: as above.
        unsafe { handler.endEdit(param_id) };
    }

    /// The plugin declaring a new latency, the way a real one does.
    fn declare_latency(&self, samples: u32) {
        self.latency.store(samples, Ordering::Release);
        let handler = self.handler.lock().expect("handler mutex");
        let Some(handler) = handler.as_ref() else {
            panic!("the host never gave the plugin a component handler");
        };
        // SAFETY: the handler is live for as long as the wrapper is.
        unsafe {
            handler.restartComponent(RestartFlags_::kLatencyChanged as int32);
        }
    }

    /// The plugin announcing a bus layout change (`kIoChanged`).
    fn request_io_changed(&self) {
        self.request_restart(RestartFlags_::kIoChanged);
    }

    fn request_restart(&self, flags: int32) {
        let handler = self.handler.lock().expect("handler mutex");
        let Some(handler) = handler.as_ref() else {
            panic!("the host never gave the plugin a component handler");
        };
        // SAFETY: the handler is live for as long as the wrapper is.
        unsafe {
            handler.restartComponent(flags);
        }
    }

    /// The plugin's own editor reporting unsaved state, the way a real one
    /// does: `setDirty(true)` on the handler the host handed its controller,
    /// queried for `IComponentHandler2` — the only route VST3 gives it.
    fn mark_own_state_dirty(&self) {
        let handler = self.handler.lock().expect("handler mutex");
        let Some(handler) = handler.as_ref() else {
            panic!("the host never gave the plugin a component handler");
        };
        let Some(handler2) = handler.cast::<IComponentHandler2>() else {
            panic!("the host's handler answers queryInterface for IComponentHandler2");
        };
        // SAFETY: the handler is live for as long as the wrapper is.
        unsafe { handler2.setDirty(1) };
    }
}

// ── The plugin's bus declaration ────────────────────────────────────────

/// One audio bus the fake declares, and the arrangement it runs it at.
#[derive(Clone, Copy)]
struct FakeBus {
    arrangement: SpeakerArrangement,
    /// Override the raw width from `getBusInfo` independently of the arrangement.
    reported_channels: Option<int32>,
    /// `BusInfo::busType` reported by `getBusInfo`.
    bus_type: int32,
    /// `BusInfo::flags` reported by `getBusInfo`.
    flags: uint32,
    /// Return code from `getBusInfo` for this bus (`kResultOk` normally).
    describe_result: tresult,
    /// Return code from `getBusArrangement` for this bus (`kResultOk` normally).
    arrangement_result: tresult,
    /// Current VST3 active state: `kMain` and `kDefaultActive` buses default
    /// active, plain `kAux` buses default inactive, and `activateBus` updates
    /// this bit when it returns `kResultOk`.
    active: bool,
}

impl FakeBus {
    fn main(arrangement: SpeakerArrangement) -> Self {
        Self {
            arrangement,
            reported_channels: None,
            bus_type: BusTypes_::kMain as int32,
            flags: 0,
            describe_result: kResultOk,
            arrangement_result: kResultOk,
            active: true,
        }
    }

    fn aux(arrangement: SpeakerArrangement) -> Self {
        Self {
            arrangement,
            reported_channels: None,
            bus_type: BusTypes_::kAux as int32,
            flags: 0,
            describe_result: kResultOk,
            arrangement_result: kResultOk,
            active: false,
        }
    }

    fn default_active_aux(arrangement: SpeakerArrangement) -> Self {
        Self {
            arrangement,
            reported_channels: None,
            bus_type: BusTypes_::kAux as int32,
            flags: uint32::from_ne_bytes(BusFlags_::kDefaultActive.to_ne_bytes()),
            describe_result: kResultOk,
            arrangement_result: kResultOk,
            active: true,
        }
    }

    fn undescribed(arrangement: SpeakerArrangement) -> Self {
        Self {
            arrangement,
            reported_channels: None,
            bus_type: BusTypes_::kMain as int32,
            flags: 0,
            describe_result: kResultFalse,
            arrangement_result: kResultOk,
            active: true,
        }
    }

    fn undescribed_and_unarranged() -> Self {
        Self {
            arrangement: SpeakerArr::kStereo,
            reported_channels: None,
            bus_type: BusTypes_::kMain as int32,
            flags: 0,
            describe_result: kResultFalse,
            arrangement_result: kResultFalse,
            active: true,
        }
    }

    fn unknown_type(arrangement: SpeakerArrangement, bus_type: int32) -> Self {
        Self {
            arrangement,
            reported_channels: None,
            bus_type,
            flags: 0,
            describe_result: kResultOk,
            arrangement_result: kResultOk,
            active: true,
        }
    }

    fn channels(self) -> int32 {
        self.arrangement.count_ones() as int32
    }
}

#[derive(Default)]
struct FakeBuses {
    inputs: Vec<FakeBus>,
    outputs: Vec<FakeBus>,
}

impl FakeBuses {
    fn of(&self, direction: int32) -> &[FakeBus] {
        if direction == BusDirections_::kInput as int32 {
            &self.inputs
        } else {
            &self.outputs
        }
    }

    fn of_mut(&mut self, direction: int32) -> &mut [FakeBus] {
        if direction == BusDirections_::kInput as int32 {
            &mut self.inputs
        } else {
            &mut self.outputs
        }
    }
}

/// One bus of a `ProcessData`, exactly as the plugin was handed it.
///
/// This is what a real plugin reads before it touches a sample, and it is the
/// only place a host's bus mistake is visible.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ObservedBus {
    channels: int32,
    silence_flags: u64,
    nonnull_slots: Option<usize>,
}

/// A bus the host mapped its own scratch onto.
fn fed(channels: int32) -> ObservedBus {
    ObservedBus {
        channels,
        silence_flags: 0,
        nonnull_slots: Some(channels as usize),
    }
}

/// A bus the host declared and has no signal for.
fn unfed(channels: int32) -> ObservedBus {
    ObservedBus {
        channels,
        silence_flags: silent_channel_flags(channels as usize),
        nonnull_slots: (channels > 0).then_some(0),
    }
}

// ── The fake plugin ─────────────────────────────────────────────────────

/// A processor with no controller at all.
struct FakeProcessorOnly {
    state: Arc<FakeState>,
}

impl Class for FakeProcessorOnly {
    type Interfaces = (IComponent, IAudioProcessor);
}

/// A plugin whose component and controller are one object — the shape most
/// modern VST3 plugins ship.
struct FakeCombined {
    state: Arc<FakeState>,
}

impl Class for FakeCombined {
    type Interfaces = (IComponent, IAudioProcessor, IEditController, IMidiMapping);
}

/// The processor half of a plugin that ships its controller as a separate class.
struct FakeSplitComponent {
    state: Arc<FakeState>,
}

impl Class for FakeSplitComponent {
    type Interfaces = (IComponent, IAudioProcessor, IConnectionPoint);
}

/// The controller half of that same plugin.
struct FakeController {
    state: Arc<FakeState>,
}

impl Class for FakeController {
    type Interfaces = (IEditController, IConnectionPoint);
}

// ── Component behaviour, shared by both shapes ──────────────────────────

fn component_bus_count(state: &FakeState, media: int32, direction: int32) -> int32 {
    if media == MediaTypes_::kAudio as int32 {
        return state.buses.lock().expect("bus mutex").of(direction).len() as int32;
    }
    if media == MediaTypes_::kEvent as int32 && direction == BusDirections_::kInput as int32 {
        return state.event_input_buses.load(Ordering::Acquire);
    }
    0
}

fn audio_bus_at(state: &FakeState, direction: int32, index: int32) -> Option<FakeBus> {
    let index = usize::try_from(index).ok()?;
    state
        .buses
        .lock()
        .expect("bus mutex")
        .of(direction)
        .get(index)
        .copied()
}

/// # Safety
/// `bus` is null or points to a `BusInfo` the caller owns and nothing else
/// accesses for the duration of the call (the host's `getBusInfo` out-parameter).
unsafe fn component_bus_info(
    state: &FakeState,
    media: int32,
    direction: int32,
    index: int32,
    bus: *mut BusInfo,
) -> tresult {
    if media == MediaTypes_::kAudio as int32 {
        let Some(declared) = audio_bus_at(state, direction, index) else {
            return kInvalidArgument;
        };
        if declared.describe_result != kResultOk {
            return declared.describe_result;
        }
        // SAFETY: `bus` meets this fn's contract, which `write_bus_info` shares.
        unsafe {
            write_bus_info(
                bus,
                media,
                direction,
                declared
                    .reported_channels
                    .unwrap_or_else(|| declared.channels()),
                declared.bus_type,
                declared.flags,
            )
        };
        if !bus.is_null() {
            let name = match declared.bus_type {
                kind if kind == BusTypes_::kMain as int32 => "Main",
                kind if kind == BusTypes_::kAux as int32 => "Detector",
                _ => "Unknown",
            };
            // SAFETY: the non-null out-parameter is writable per this fn's contract.
            let name_out = unsafe { &mut (*bus).name };
            for (slot, code_unit) in name_out.iter_mut().zip(name.encode_utf16()) {
                *slot = code_unit;
            }
        }
        return kResultOk;
    }
    if index != 0 || component_bus_count(state, media, direction) == 0 {
        return kInvalidArgument;
    }
    // SAFETY: `bus` meets this fn's contract, which `write_bus_info` shares.
    unsafe { write_bus_info(bus, media, direction, 0, BusTypes_::kMain as int32, 0) };
    kResultOk
}

/// # Safety
/// `bus` is null or points to a writable `BusInfo` no one else accesses during the call.
unsafe fn write_bus_info(
    bus: *mut BusInfo,
    media: int32,
    direction: int32,
    channels: int32,
    bus_type: int32,
    flags: uint32,
) {
    if bus.is_null() {
        return;
    }
    // SAFETY: `bus` is non-null (checked above) and writable per this fn's contract.
    unsafe { (*bus).mediaType = media };
    // SAFETY: as above.
    unsafe { (*bus).direction = direction };
    // SAFETY: as above.
    unsafe { (*bus).channelCount = channels };
    // SAFETY: as above.
    unsafe { (*bus).busType = bus_type };
    // SAFETY: as above.
    unsafe { (*bus).flags = flags };
}

/// The plugin's answer to the arrangement the host states.
///
/// A real plugin either takes the host's width or keeps its own, and
/// `getBusArrangement` afterwards is the only thing that says which happened —
/// so the fake stores what it accepted and reports it back.
///
/// # Safety
/// `inputs` and `outputs` are each null or address at least `num_ins` / `num_outs`
/// readable arrangements, as VST3's `setBusArrangements` requires of the host.
unsafe fn fake_set_bus_arrangements(
    state: &FakeState,
    inputs: *mut SpeakerArrangement,
    num_ins: int32,
    outputs: *mut SpeakerArrangement,
    num_outs: int32,
) -> tresult {
    state.arrangement_requests.fetch_add(1, Ordering::AcqRel);
    let mut buses = state.buses.lock().expect("bus mutex");
    if usize::try_from(num_ins) != Ok(buses.inputs.len())
        || usize::try_from(num_outs) != Ok(buses.outputs.len())
    {
        return kResultFalse;
    }
    let refuses = state.refuses_arrangements.load(Ordering::Acquire);
    if !refuses {
        // SAFETY: the checked input count equals the length of the live array.
        unsafe { accept_arrangements(&mut buses.inputs, inputs) };
        // SAFETY: the checked output count equals the length of the live array.
        unsafe { accept_arrangements(&mut buses.outputs, outputs) };
    }
    if let Some(mutated) = state
        .buses_after_arrangements
        .lock()
        .expect("bus mutation mutex")
        .take()
    {
        *buses = mutated;
    }
    if refuses {
        return kResultFalse;
    }
    kResultOk
}

fn component_activate_bus(
    state: &FakeState,
    media: int32,
    direction: int32,
    index: int32,
    active: u8,
) -> tresult {
    if media != MediaTypes_::kAudio as int32 {
        return kResultOk;
    }
    let active = active != 0;
    state
        .audio_bus_activations
        .lock()
        .expect("bus activation mutex")
        .push((direction, index, active));
    let mut buses = state.buses.lock().expect("bus mutex");
    let Ok(slot) = usize::try_from(index) else {
        return kInvalidArgument;
    };
    let Some(bus) = buses.of_mut(direction).get_mut(slot) else {
        return kInvalidArgument;
    };
    let result = state.activate_bus_result.load(Ordering::Acquire);
    if result != kResultOk {
        return result;
    }
    bus.active = active;
    kResultOk
}

/// # Safety
/// `requested` is null or addresses at least `buses.len()` readable arrangements.
unsafe fn accept_arrangements(buses: &mut [FakeBus], requested: *mut SpeakerArrangement) {
    if requested.is_null() {
        return;
    }
    for (index, bus) in buses.iter_mut().enumerate() {
        // SAFETY: `requested` is non-null and `index < buses.len()`, within the
        // readable range this fn's contract gives it.
        let slot = unsafe { requested.add(index) };
        // SAFETY: `slot` is that in-range, readable element.
        bus.arrangement = unsafe { *slot };
    }
}

/// # Safety
/// `arrangement` is null or points to a writable `SpeakerArrangement`.
unsafe fn fake_get_bus_arrangement(
    state: &FakeState,
    direction: int32,
    index: int32,
    arrangement: *mut SpeakerArrangement,
) -> tresult {
    if arrangement.is_null() {
        return kInvalidArgument;
    }
    let Some(bus) = audio_bus_at(state, direction, index) else {
        return kInvalidArgument;
    };
    if bus.arrangement_result != kResultOk {
        return bus.arrangement_result;
    }
    // SAFETY: `arrangement` is non-null (checked above) and writable per this fn's contract.
    unsafe { *arrangement = bus.arrangement };
    kResultOk
}

/// # Safety
/// `stream` is null or a live `IBStream` the host keeps alive for the call.
unsafe fn component_set_state(state: &FakeState, stream: *mut IBStream) -> tresult {
    if state.refuses_set_state.load(Ordering::Acquire) {
        return kResultFalse;
    }
    // SAFETY: `stream` is null or live per this fn's contract; `from_raw` maps null to `None`.
    let Some(stream) = (unsafe { ComRef::from_raw(stream) }) else {
        return kInvalidArgument;
    };
    // SAFETY: `stream` is the live stream just wrapped, valid for the whole call.
    let bytes = unsafe { read_all(stream) };
    *state.component_chunk.lock().expect("chunk mutex") = bytes;
    kResultOk
}

/// # Safety
/// `stream` is null or a live `IBStream` the host keeps alive for the call.
unsafe fn component_get_state(state: &FakeState, stream: *mut IBStream) -> tresult {
    if state.fails_get_state.load(Ordering::Acquire) {
        return kResultFalse;
    }
    // SAFETY: `stream` is null or live per this fn's contract; `from_raw` maps null to `None`.
    let Some(stream) = (unsafe { ComRef::from_raw(stream) }) else {
        return kInvalidArgument;
    };
    // SAFETY: `stream` is the live stream just wrapped, valid for the whole call.
    unsafe { write_all(stream, &state.component_chunk.lock().expect("chunk mutex")) }
}

/// What a half was told, and on which thread — the whole reason a message is
/// routed through the host instead of straight to the peer.
///
/// # Safety
/// `message` is null or a live `IMessage` the host keeps alive for the call.
unsafe fn record_notification(
    log: &Mutex<Vec<(String, ThreadId)>>,
    message: *mut IMessage,
) -> tresult {
    // SAFETY: `message` is null or live per this fn's contract; `from_raw` maps null to `None`.
    let Some(message) = (unsafe { ComRef::from_raw(message) }) else {
        return kInvalidArgument;
    };
    // SAFETY: `message` is live for the call.
    let id = unsafe { message.getMessageID() };
    if id.is_null() {
        return kInvalidArgument;
    }
    // SAFETY: `id` is non-null and, per `IMessage::getMessageID`, a NUL-terminated
    // string owned by the live message, which outlives this call.
    let id = unsafe { CStr::from_ptr(id) };
    log.lock().expect("notification mutex").push((
        id.to_string_lossy().into_owned(),
        std::thread::current().id(),
    ));
    kResultOk
}

/// # Safety
/// `stream` is a live `IBStream` whose `read` is callable on this thread.
unsafe fn read_all(stream: ComRef<'_, IBStream>) -> Vec<u8> {
    let mut collected = Vec::new();
    let mut buffer = [0u8; 64];
    loop {
        let mut read = 0;
        // SAFETY: `stream` is live per this fn's contract; `buffer` is a local array
        // of `buffer.len()` writable bytes and `read` a local out-parameter.
        if unsafe {
            stream.read(
                buffer.as_mut_ptr() as *mut std::ffi::c_void,
                buffer.len() as int32,
                &mut read,
            )
        } != kResultOk
            || read == 0
        {
            return collected;
        }
        collected.extend_from_slice(&buffer[..read as usize]);
    }
}

/// # Safety
/// `stream` is a live `IBStream` whose `write` is callable on this thread.
unsafe fn write_all(stream: ComRef<'_, IBStream>, bytes: &[u8]) -> tresult {
    let mut written = 0;
    // SAFETY: `stream` is live per this fn's contract; `bytes` is a readable
    // slice of `bytes.len()` bytes (the cast to `*mut` is never written through
    // by a stream's `write`) and `written` a local out-parameter.
    unsafe {
        stream.write(
            bytes.as_ptr() as *mut std::ffi::c_void,
            bytes.len() as int32,
            &mut written,
        )
    }
}

/// Whether any point of the input parameter list is `wanted`.
///
/// # Safety
/// `parameters` is null or a list live for the call.
unsafe fn carries_value(parameters: *mut IParameterChanges, wanted: f64) -> bool {
    // SAFETY: null or live, by this function's contract.
    let Some(changes) = (unsafe { ComRef::from_raw(parameters) }) else {
        return false;
    };
    // SAFETY: `changes` is live.
    (0..unsafe { changes.getParameterCount() }).any(|index| {
        // SAFETY: `changes` is live and `index` is below its count.
        let queue = unsafe { changes.getParameterData(index) };
        // SAFETY: null or a queue owned by `changes`.
        let Some(queue) = (unsafe { ComRef::from_raw(queue) }) else {
            return false;
        };
        // SAFETY: `queue` is live.
        (0..unsafe { queue.getPointCount() }).any(|point| {
            let (mut offset, mut value) = (0, 0.0);
            // SAFETY: `queue` is live; both out-parameters are locals.
            let read = unsafe { queue.getPoint(point, &mut offset, &mut value) };
            read == kResultOk && value == wanted
        })
    })
}

/// Apply whatever the host put in `inputParameterChanges`, then scale the block.
///
/// Reading the queue is the point: a host that never fills it leaves the gain at
/// its previous value and every gain assertion in this file fails.
///
/// # Safety
/// `data` is null or points to a `ProcessData` valid for the call, as VST3's
/// `process` requires of the host: nothing else accesses it during the call;
/// its `inputs`/`outputs` hold `numInputs`/`numOutputs` buses, each with
/// `numChannels` channel pointers of `numSamples` floats; `processContext`,
/// `inputParameterChanges` and `inputEvents` are null or live.
unsafe fn fake_process(state: &FakeState, data: *mut ProcessData) -> tresult {
    if data.is_null() {
        return kInvalidArgument;
    }
    state.process_calls.fetch_add(1, Ordering::AcqRel);
    // SAFETY: `data` is non-null (checked above) and, by this fn's contract, the
    // host's live `ProcessData` for this call.
    let process_mode = unsafe { (*data).processMode };
    state
        .block_process_mode
        .store(process_mode, Ordering::Release);
    let poison = *state.fails_on_value.lock().expect("poison");
    // SAFETY: `data` is non-null (checked above) and live for the call.
    let parameters = unsafe { (*data).inputParameterChanges };
    // SAFETY: `inputParameterChanges` is null or live for the call.
    let poisoned = poison.is_some_and(|poison| unsafe { carries_value(parameters, poison) });
    if poisoned {
        state.poisoned_calls.fetch_add(1, Ordering::AcqRel);
    }
    if poisoned || state.refuses_process.load(Ordering::Acquire) {
        // Before touching a buffer: a processor that answers a failure has told
        // the host its output means nothing, and one that wrote first would let
        // a host reading that output pass the test anyway. Parameter reports
        // and editor edits are not buffers, and may still happen.
        // SAFETY: `data` is non-null (checked above).
        let output_changes = unsafe { (*data).outputParameterChanges };
        // SAFETY: `outputParameterChanges` is null or live.
        if let Some(changes) = unsafe { ComRef::from_raw(output_changes) } {
            for &(id, value) in state.output_reports.lock().expect("report mutex").iter() {
                let mut index = 0;
                // SAFETY: `changes` is live; `id` and `index` are locals.
                let queue = unsafe { changes.addParameterData(&id, &mut index) };
                // SAFETY: `queue` is null or a queue owned by `changes`.
                if let Some(queue) = unsafe { ComRef::from_raw(queue) } {
                    // SAFETY: `queue` is live; `index` is a local.
                    unsafe { queue.addPoint(0, value, &mut index) };
                }
            }
        }
        let edits = std::mem::take(&mut *state.edits_during_refused_process.lock().expect("edits"));
        for (param_id, value) in edits {
            state.perform_edit_on(param_id, value);
        }
        return kResultFalse;
    }
    // SAFETY: `data` is non-null (checked above) and valid and unaliased per this fn's contract.
    let data = unsafe { &mut *data };

    // SAFETY: `data.inputs` and `data.numInputs` are the host's matching pair per the contract.
    unsafe {
        record_bus_shape(
            state,
            BusDirections_::kInput as int32,
            &state.observed_inputs,
            data.inputs,
            data.numInputs,
        )
    };
    // SAFETY: `data.outputs` and `data.numOutputs` are the host's matching pair per the contract.
    unsafe {
        record_bus_shape(
            state,
            BusDirections_::kOutput as int32,
            &state.observed_outputs,
            data.outputs,
            data.numOutputs,
        )
    };

    state
        .saw_process_context
        .store(!data.processContext.is_null(), Ordering::Release);
    if !data.processContext.is_null() {
        // SAFETY: `processContext` is non-null (checked above) and live for the call.
        state.saw_tempo.store(
            unsafe { (*data.processContext).tempo }.to_bits(),
            Ordering::Release,
        );
    }

    // SAFETY: `outputParameterChanges` is null or live for the call.
    if let Some(changes) = unsafe { ComRef::from_raw(data.outputParameterChanges) } {
        for &(id, value) in state.output_reports.lock().expect("report mutex").iter() {
            let mut index = 0;
            // SAFETY: `changes` is live; `id` and `index` are locals.
            let queue = unsafe { changes.addParameterData(&id, &mut index) };
            // SAFETY: `queue` is null or a queue owned by `changes`.
            if let Some(queue) = unsafe { ComRef::from_raw(queue) } {
                // SAFETY: `queue` is live; `index` is a local.
                unsafe { queue.addPoint(0, value, &mut index) };
            }
        }
    }

    state.parameter_queues_seen.store(0, Ordering::Release);
    // SAFETY: `inputParameterChanges` is null or live for the call; `from_raw` maps null to `None`.
    if let Some(changes) = unsafe { ComRef::from_raw(data.inputParameterChanges) } {
        // SAFETY: `changes` is live for the call.
        let queue_count = unsafe { changes.getParameterCount() };
        state
            .parameter_queues_seen
            .store(queue_count, Ordering::Release);
        // SAFETY: `changes` is live for the call.
        for index in 0..unsafe { changes.getParameterCount() } {
            // SAFETY: `changes` is live and `index` is below its parameter count.
            let queue_ptr = unsafe { changes.getParameterData(index) };
            // SAFETY: `queue_ptr` is null or a queue owned by `changes`, live for the call.
            let Some(queue) = (unsafe { ComRef::from_raw(queue_ptr) }) else {
                continue;
            };
            // SAFETY: `queue` is live for the call.
            unsafe { midi_controllers::record_parameter_points(state, queue) };
            // SAFETY: `queue` is live for the call.
            if unsafe { queue.getParameterId() } != GAIN_PARAM {
                continue;
            }
            // SAFETY: `queue` is live for the call.
            let points = unsafe { queue.getPointCount() };
            if points == 0 {
                continue;
            }
            let mut offset = 0;
            let mut value = 0.0;
            // SAFETY: `queue` is live, `points - 1` is its last point, and the
            // out-parameters are local.
            if unsafe { queue.getPoint(points - 1, &mut offset, &mut value) } == kResultOk {
                state
                    .processor_gain
                    .store(value.to_bits(), Ordering::Release);
            }
        }
    }

    // SAFETY: `inputEvents` is null or live for the call; `from_raw` maps null to `None`.
    if let Some(events) = unsafe { ComRef::from_raw(data.inputEvents) } {
        let mut notes = state.notes.lock().expect("notes mutex");
        // SAFETY: `events` is live for the call.
        for index in 0..unsafe { events.getEventCount() } {
            // SAFETY: `Event` is a plain-data bindgen struct and union of integers
            // and floats, for which all-zero bytes are a valid value.
            let mut event: Event = unsafe { std::mem::zeroed() };
            // SAFETY: `events` is live, `index` is below its count, and `event` is a local out-parameter.
            if unsafe { events.getEvent(index, &mut event) } != kResultOk {
                continue;
            }
            let is_on = event.r#type == EventTypes_::kNoteOnEvent as u16;
            let note = if is_on {
                // SAFETY: the union holds only plain integers and floats, all
                // initialised (zeroed, then filled by `getEvent`), and the type tag
                // says a note-on was written, so `noteOn` is the active variant.
                unsafe { event.__field0.noteOn }
            } else {
                NoteOnEvent {
                    // SAFETY: every union variant is plain initialised data, so
                    // reading `noteOff` yields a valid value whatever was written.
                    channel: unsafe { event.__field0.noteOff.channel },
                    // SAFETY: as for `channel`.
                    pitch: unsafe { event.__field0.noteOff.pitch },
                    tuning: 0.0,
                    velocity: 0.0,
                    length: 0,
                    noteId: -1,
                }
            };
            notes.push((note.channel, note.pitch, is_on, event.sampleOffset));
        }
    }

    if data.numInputs < 1 || data.numOutputs < 1 || data.inputs.is_null() || data.outputs.is_null()
    {
        return kResultOk;
    }
    let gain = state.processor_gain() as f32;
    let (input_row, output_row) = {
        let declared = state.buses.lock().expect("bus mutex");
        let main_row = |buses: &[FakeBus]| {
            buses
                .iter()
                .position(|bus| bus.bus_type == BusTypes_::kMain as int32)
                .unwrap_or(0)
        };
        (main_row(&declared.inputs), main_row(&declared.outputs))
    };
    if input_row >= data.numInputs as usize || output_row >= data.numOutputs as usize {
        return kResultOk;
    }
    // SAFETY: the input table is non-null and the row is within its host-supplied count.
    let input_bus = unsafe { data.inputs.add(input_row) };
    // SAFETY: the selected row is readable for the duration of this call.
    let input = unsafe { &*input_bus };
    // SAFETY: the output table is non-null and the row is within its host-supplied count.
    let output_bus = unsafe { data.outputs.add(output_row) };
    // SAFETY: the selected row is readable for the duration of this call.
    let output = unsafe { &*output_bus };
    // SAFETY: this fake only accepts `kSample32` (`canProcessSampleSize`), so the
    // host fills the `channelBuffers32` variant; a pointer union read is always initialised.
    let in_buffers = unsafe { input.__field0.channelBuffers32 };
    // SAFETY: as above, for the output bus.
    let out_buffers = unsafe { output.__field0.channelBuffers32 };
    if in_buffers.is_null() || out_buffers.is_null() {
        return kResultOk;
    }
    let channels = input.numChannels.min(output.numChannels).max(0) as usize;
    for channel in 0..channels {
        // SAFETY: `in_buffers` is non-null and `channel < input.numChannels`
        // pointers, so the slot is in range.
        let source_slot = unsafe { in_buffers.add(channel) };
        // SAFETY: the slot is in range and holds an initialised channel pointer.
        let source = unsafe { *source_slot };
        // SAFETY: `out_buffers` is non-null and `channel < output.numChannels`.
        let target_slot = unsafe { out_buffers.add(channel) };
        // SAFETY: the slot is in range and holds an initialised channel pointer.
        let target = unsafe { *target_slot };
        if source.is_null() || target.is_null() {
            continue;
        }
        for sample in 0..data.numSamples as usize {
            // SAFETY: each channel buffer holds `numSamples` floats per the contract.
            let source_sample = unsafe { source.add(sample) };
            // SAFETY: as above, for the output channel.
            let target_sample = unsafe { target.add(sample) };
            // SAFETY: `source_sample` is in range and initialised.
            let scaled = unsafe { *source_sample } * gain;
            // SAFETY: `target_sample` is in range and writable; only raw pointers are
            // used, so an in-place buffer shared with the input creates no aliasing reference.
            unsafe { *target_sample = scaled };
        }
    }
    kResultOk
}

/// Record one direction's bus shape without allocating.
///
/// The vectors were reserved at construction because `process` is measured for
/// allocation, and a fake that grew one here would be indistinguishable from a
/// host that allocated on the audio thread.
///
/// # Safety
/// `buses` is null or addresses `count` readable `AudioBusBuffers`.
unsafe fn record_bus_shape(
    state: &FakeState,
    direction: int32,
    into: &Mutex<Vec<ObservedBus>>,
    buses: *mut AudioBusBuffers,
    count: int32,
) {
    let mut observed = into.lock().expect("observation mutex");
    observed.clear();
    if buses.is_null() {
        return;
    }
    let fake_buses = state.buses.lock().expect("bus mutex");
    let declared = fake_buses.of(direction);
    for index in 0..count.max(0) as usize {
        // SAFETY: `buses` is non-null and `index < count`, in range per this fn's contract.
        let bus_ptr = unsafe { buses.add(index) };
        // SAFETY: that element is readable and not mutated during the call.
        let bus = unsafe { &*bus_ptr };
        // SAFETY: the fake accepts only 32-bit samples.
        let table = unsafe { bus.__field0.channelBuffers32 };
        let declared_bus = declared.get(index);
        let nonnull_slots = if !table.is_null()
            && bus.numChannels > 0
            && declared_bus.is_some_and(|declared_bus| declared_bus.channels() == bus.numChannels)
        {
            // SAFETY: the non-null table has the checked live arrangement width.
            let slots = unsafe { std::slice::from_raw_parts(table, bus.numChannels as usize) };
            Some(slots.iter().filter(|slot| !slot.is_null()).count())
        } else {
            None
        };
        if declared_bus.is_some_and(|declared_bus| declared_bus.active)
            && bus.numChannels > 0
            && nonnull_slots != Some(bus.numChannels as usize)
        {
            state
                .active_null_buffer_violation
                .store(true, Ordering::Release);
        }
        observed.push(ObservedBus {
            channels: bus.numChannels,
            silence_flags: bus.silenceFlags,
            nonnull_slots,
        });
    }
}

macro_rules! fake_component_impls {
    ($type:ty) => {
        impl IPluginBaseTrait for $type {
            unsafe fn initialize(&self, context: *mut FUnknown) -> tresult {
                self.state.initialize_calls.fetch_add(1, Ordering::AcqRel);
                // SAFETY: `context` is the pointer the host passed to `initialize`, as `remember_host` requires.
                unsafe { self.state.remember_host(context) };
                kResultOk
            }

            unsafe fn terminate(&self) -> tresult {
                self.state.terminate_calls.fetch_add(1, Ordering::AcqRel);
                kResultOk
            }
        }

        impl IComponentTrait for $type {
            unsafe fn getControllerClassId(&self, class_id: *mut TUID) -> tresult {
                // SAFETY: `class_id` is the host's out-parameter from `getControllerClassId`, as the callee requires.
                unsafe { Self::write_controller_class_id(class_id) }
            }

            unsafe fn setIoMode(&self, _mode: int32) -> tresult {
                kResultOk
            }

            unsafe fn getBusCount(&self, r#type: int32, dir: int32) -> int32 {
                component_bus_count(&self.state, r#type, dir)
            }

            unsafe fn getBusInfo(
                &self,
                r#type: int32,
                dir: int32,
                index: int32,
                bus: *mut BusInfo,
            ) -> tresult {
                // SAFETY: `bus` is the host's `getBusInfo` out-parameter: null or writable.
                unsafe { component_bus_info(&self.state, r#type, dir, index, bus) }
            }

            unsafe fn getRoutingInfo(
                &self,
                _in_info: *mut RoutingInfo,
                _out_info: *mut RoutingInfo,
            ) -> tresult {
                kNotImplemented
            }

            unsafe fn activateBus(
                &self,
                r#type: int32,
                dir: int32,
                index: int32,
                state: u8,
            ) -> tresult {
                component_activate_bus(&self.state, r#type, dir, index, state)
            }

            unsafe fn setActive(&self, state: u8) -> tresult {
                self.state.set_active_calls.fetch_add(1, Ordering::AcqRel);
                if state != 0 && self.state.refuses_activation.load(Ordering::Acquire) {
                    return kResultFalse;
                }
                if state == 0 && self.state.refuses_deactivation.load(Ordering::Acquire) {
                    return kResultFalse;
                }
                self.state.active.store(state != 0, Ordering::Release);
                if state != 0
                    && self
                        .state
                        .widen_detector_during_activation
                        .swap(false, Ordering::AcqRel)
                {
                    let mut buses = self.state.buses.lock().expect("bus mutex");
                    let detector = &mut buses.inputs[1];
                    assert!(detector.active);
                    detector.arrangement = SpeakerArr::kStereo;
                }
                if state != 0
                    && self
                        .state
                        .retitle_during_activation
                        .swap(false, Ordering::AcqRel)
                {
                    self.state.meter_writable.store(true, Ordering::Release);
                    self.state
                        .request_restart(RestartFlags_::kParamTitlesChanged);
                }
                kResultOk
            }

            unsafe fn setState(&self, state: *mut IBStream) -> tresult {
                // SAFETY: `state` is the host's stream for this `setState` call: null or live.
                unsafe { component_set_state(&self.state, state) }
            }

            unsafe fn getState(&self, state: *mut IBStream) -> tresult {
                // SAFETY: `state` is the host's stream for this `getState` call: null or live.
                unsafe { component_get_state(&self.state, state) }
            }
        }

        impl IAudioProcessorTrait for $type {
            unsafe fn setBusArrangements(
                &self,
                inputs: *mut u64,
                num_ins: int32,
                outputs: *mut u64,
                num_outs: int32,
            ) -> tresult {
                // SAFETY: VST3's `setBusArrangements` has the host pass arrays of
                // `num_ins` / `num_outs` arrangements, which is this callee's contract.
                unsafe {
                    fake_set_bus_arrangements(&self.state, inputs, num_ins, outputs, num_outs)
                }
            }

            unsafe fn getBusArrangement(&self, dir: int32, index: int32, arr: *mut u64) -> tresult {
                // SAFETY: `arr` is the host's out-parameter for `getBusArrangement`: null or writable.
                unsafe { fake_get_bus_arrangement(&self.state, dir, index, arr) }
            }

            unsafe fn canProcessSampleSize(&self, symbolic_sample_size: int32) -> tresult {
                if symbolic_sample_size == SymbolicSampleSizes_::kSample32 as int32 {
                    kResultOk
                } else {
                    kResultFalse
                }
            }

            unsafe fn getLatencySamples(&self) -> uint32 {
                self.state.latency.load(Ordering::Acquire)
            }

            unsafe fn setupProcessing(&self, setup: *mut ProcessSetup) -> tresult {
                if setup.is_null() {
                    return kInvalidArgument;
                }
                self.state.setup_calls.fetch_add(1, Ordering::AcqRel);
                // SAFETY: `setup` is non-null (checked above) and the host's live `ProcessSetup` for this call.
                let max_block = unsafe { (*setup).maxSamplesPerBlock };
                self.state.max_block.store(max_block, Ordering::Release);
                // SAFETY: as above.
                let sample_rate = unsafe { (*setup).sampleRate };
                self.state
                    .sample_rate
                    .store(sample_rate.to_bits(), Ordering::Release);
                // SAFETY: as above.
                let process_mode = unsafe { (*setup).processMode };
                self.state
                    .setup_process_mode
                    .store(process_mode, Ordering::Release);
                kResultOk
            }

            unsafe fn setProcessing(&self, state: u8) -> tresult {
                self.state
                    .set_processing_calls
                    .fetch_add(1, Ordering::AcqRel);
                if state != 0 && self.state.refuses_processing_start.load(Ordering::Acquire) {
                    return kResultFalse;
                }
                self.state.processing.store(state != 0, Ordering::Release);
                kResultOk
            }

            unsafe fn process(&self, data: *mut ProcessData) -> tresult {
                // SAFETY: `data` is the host's `ProcessData` for this `process` call, which is `fake_process`'s contract.
                unsafe { fake_process(&self.state, data) }
            }

            unsafe fn getTailSamples(&self) -> uint32 {
                self.state.tail.load(Ordering::Acquire)
            }
        }
    };
}

fake_component_impls!(FakeCombined);
fake_component_impls!(FakeSplitComponent);
fake_component_impls!(FakeProcessorOnly);

impl FakeProcessorOnly {
    /// # Safety
    /// `_class_id` is never dereferenced, so any value is sound.
    unsafe fn write_controller_class_id(_class_id: *mut TUID) -> tresult {
        kNotImplemented
    }
}

impl FakeCombined {
    /// A combined class has no separate controller to name.
    ///
    /// # Safety
    /// `_class_id` is never dereferenced, so any value is sound.
    unsafe fn write_controller_class_id(_class_id: *mut TUID) -> tresult {
        kNotImplemented
    }
}

impl FakeSplitComponent {
    /// # Safety
    /// `class_id` is null or points to a writable `TUID`.
    unsafe fn write_controller_class_id(class_id: *mut TUID) -> tresult {
        if class_id.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `class_id` is non-null (checked above) and writable per this fn's contract.
        unsafe { *class_id = SPLIT_CONTROLLER_CID };
        kResultOk
    }
}

// ── Controller behaviour, shared by both shapes ─────────────────────────

fn write_tchar(target: &mut [TChar], value: &str) {
    let mut written = 0;
    for (slot, character) in target.iter_mut().zip(value.encode_utf16()) {
        *slot = character;
        written += 1;
    }
    if written < target.len() {
        target[written] = 0;
    }
}

/// # Safety
/// `info` is null or points to a writable `ParameterInfo` no one else accesses during the call.
unsafe fn controller_parameter_info(index: int32, info: *mut ParameterInfo) -> tresult {
    if info.is_null() {
        return kInvalidArgument;
    }
    let (id, title, flags, step_count) = match index {
        0 => (
            GAIN_PARAM,
            "Gain",
            ParameterFlags_::kCanAutomate | ParameterFlags_::kIsList,
            3,
        ),
        1 => (
            HIDDEN_PARAM,
            "Internal",
            ParameterFlags_::kCanAutomate | ParameterFlags_::kIsHidden,
            0,
        ),
        2 => (
            METER_PARAM,
            "Meter",
            ParameterFlags_::kCanAutomate | ParameterFlags_::kIsReadOnly,
            0,
        ),
        _ => return kInvalidArgument,
    };
    // SAFETY: `info` is non-null (checked above) and writable per this fn's contract.
    unsafe { (*info).id = id };
    // SAFETY: as above.
    unsafe { (*info).stepCount = step_count };
    // SAFETY: as above.
    unsafe { (*info).defaultNormalizedValue = 1.0 };
    // SAFETY: as above.
    unsafe { (*info).unitId = 0 };
    // SAFETY: as above.
    unsafe { (*info).flags = flags };
    // SAFETY: as above; the borrow ends when `write_tchar` returns.
    write_tchar(unsafe { &mut (*info).title }, title);
    // SAFETY: as above.
    write_tchar(unsafe { &mut (*info).shortTitle }, title);
    // SAFETY: as above.
    write_tchar(unsafe { &mut (*info).units }, "dB");
    kResultOk
}

macro_rules! fake_controller_impls {
    ($type:ty) => {
        impl IEditControllerTrait for $type {
            unsafe fn setComponentState(&self, state: *mut IBStream) -> tresult {
                // SAFETY: `state` is the host's stream for this call: null or live; `from_raw` maps null to `None`.
                let Some(stream) = (unsafe { ComRef::from_raw(state) }) else {
                    return kInvalidArgument;
                };
                // SAFETY: `stream` is the live stream just wrapped, valid for the whole call.
                let bytes = unsafe { read_all(stream) };
                *self
                    .state
                    .controller_saw_component_chunk
                    .lock()
                    .expect("chunk mutex") = bytes;
                kResultOk
            }

            unsafe fn setState(&self, state: *mut IBStream) -> tresult {
                // SAFETY: `state` is the host's stream for this call: null or live; `from_raw` maps null to `None`.
                let Some(stream) = (unsafe { ComRef::from_raw(state) }) else {
                    return kInvalidArgument;
                };
                // SAFETY: `stream` is the live stream just wrapped, valid for the whole call.
                let bytes = unsafe { read_all(stream) };
                *self.state.controller_chunk.lock().expect("chunk mutex") = bytes;
                kResultOk
            }

            unsafe fn getState(&self, state: *mut IBStream) -> tresult {
                // SAFETY: `state` is the host's stream for this call: null or live; `from_raw` maps null to `None`.
                let Some(stream) = (unsafe { ComRef::from_raw(state) }) else {
                    return kInvalidArgument;
                };
                // SAFETY: `stream` is the live stream just wrapped, valid for the whole call.
                unsafe {
                    write_all(
                        stream,
                        &self.state.controller_chunk.lock().expect("chunk mutex"),
                    )
                }
            }

            unsafe fn getParameterCount(&self) -> int32 {
                3
            }

            unsafe fn getParameterInfo(
                &self,
                param_index: int32,
                info: *mut ParameterInfo,
            ) -> tresult {
                // SAFETY: `info` is the host's `getParameterInfo` out-parameter: null or writable.
                let result = unsafe { controller_parameter_info(param_index, info) };
                if result == kResultOk && self.state.meter_writable.load(Ordering::Acquire) {
                    // SAFETY: `kResultOk` means `info` is non-null and was just written.
                    unsafe { (*info).flags &= !ParameterFlags_::kIsReadOnly };
                }
                if param_index == 2 {
                    self.state.controller_reads.fetch_add(1, Ordering::AcqRel);
                    if self.state.retitles_during_read.load(Ordering::Acquire) > 0 {
                        self.state
                            .retitles_during_read
                            .fetch_sub(1, Ordering::AcqRel);
                        self.state.meter_writable.store(true, Ordering::Release);
                        self.state
                            .request_restart(RestartFlags_::kParamTitlesChanged);
                    }
                }
                result
            }

            unsafe fn getParamStringByValue(
                &self,
                id: ParamID,
                value_normalized: ParamValue,
                string: *mut [TChar; 128],
            ) -> tresult {
                self.state.text_requests.fetch_add(1, Ordering::AcqRel);
                if string.is_null() {
                    return kResultFalse;
                }
                if id != GAIN_PARAM {
                    // Refuses after writing text, so only the result keeps it from the host.
                    // SAFETY: `string` is non-null (checked above) and the host's writable String128.
                    write_tchar(unsafe { &mut *string }, "Refused");
                    return kResultFalse;
                }
                let text = format!("{value_normalized:.2} dB");
                // SAFETY: `string` is non-null (checked above) and the host's writable String128.
                write_tchar(unsafe { &mut *string }, &text);
                kResultOk
            }

            unsafe fn getParamValueByString(
                &self,
                _id: ParamID,
                _string: *mut TChar,
                _value_normalized: *mut ParamValue,
            ) -> tresult {
                kNotImplemented
            }

            unsafe fn normalizedParamToPlain(
                &self,
                _id: ParamID,
                normalized: ParamValue,
            ) -> ParamValue {
                normalized
            }

            unsafe fn plainParamToNormalized(&self, _id: ParamID, plain: ParamValue) -> ParamValue {
                plain
            }

            unsafe fn getParamNormalized(&self, id: ParamID) -> ParamValue {
                if id == GAIN_PARAM {
                    return self.state.controller_gain();
                }
                0.0
            }

            unsafe fn setParamNormalized(&self, id: ParamID, value: ParamValue) -> tresult {
                if id != GAIN_PARAM {
                    return kInvalidArgument;
                }
                self.state
                    .controller_gain
                    .store(value.to_bits(), Ordering::Release);
                kResultOk
            }

            unsafe fn setComponentHandler(&self, handler: *mut IComponentHandler) -> tresult {
                let mut slot = self.state.handler.lock().expect("handler mutex");
                // SAFETY: `handler` is null or the host's live handler for this call; `from_raw` maps
                // null to `None`, and `to_com_ptr` takes the reference that keeps it alive.
                *slot = unsafe { ComRef::from_raw(handler) }.map(|handler| handler.to_com_ptr());
                kResultOk
            }

            unsafe fn createView(&self, name: FIDString) -> *mut IPlugView {
                let Some(editor) = self.state.editor.lock().expect("editor mutex").clone() else {
                    return ptr::null_mut();
                };
                // SAFETY: `name` is the host's `createView` argument: null or a NUL-terminated string live for the call.
                unsafe { editor.record_create_view(name) };
                new_fake_view(editor)
            }
        }
    };
}

fake_controller_impls!(FakeCombined);
fake_controller_impls!(FakeController);

impl IPluginBaseTrait for FakeController {
    unsafe fn initialize(&self, context: *mut FUnknown) -> tresult {
        self.state.initialize_calls.fetch_add(1, Ordering::AcqRel);
        // SAFETY: `context` is the pointer the host passed to `initialize`, as `remember_host` requires.
        unsafe { self.state.remember_host(context) };
        kResultOk
    }

    unsafe fn terminate(&self) -> tresult {
        self.state.terminate_calls.fetch_add(1, Ordering::AcqRel);
        kResultOk
    }
}

impl IConnectionPointTrait for FakeSplitComponent {
    unsafe fn connect(&self, other: *mut IConnectionPoint) -> tresult {
        // SAFETY: `other` is the host's connection point for this `connect` call: null or live;
        // `from_raw` maps null to `None`.
        let Some(peer) = (unsafe { ComRef::from_raw(other) }) else {
            return kInvalidArgument;
        };
        self.state.component_connects.fetch_add(1, Ordering::AcqRel);
        *self.state.component_peer.lock().expect("peer mutex") = Some(peer.to_com_ptr());
        kResultOk
    }

    unsafe fn disconnect(&self, _other: *mut IConnectionPoint) -> tresult {
        self.state.component_connects.fetch_sub(1, Ordering::AcqRel);
        *self.state.component_peer.lock().expect("peer mutex") = None;
        kResultOk
    }

    unsafe fn notify(&self, message: *mut IMessage) -> tresult {
        // SAFETY: `message` is the host's message for this `notify` call: null or live.
        unsafe { record_notification(&self.state.component_notifications, message) }
    }
}

impl IConnectionPointTrait for FakeController {
    unsafe fn connect(&self, other: *mut IConnectionPoint) -> tresult {
        if other.is_null() {
            return kInvalidArgument;
        }
        self.state
            .controller_connects
            .fetch_add(1, Ordering::AcqRel);
        kResultOk
    }

    unsafe fn disconnect(&self, _other: *mut IConnectionPoint) -> tresult {
        self.state
            .controller_connects
            .fetch_sub(1, Ordering::AcqRel);
        kResultOk
    }

    unsafe fn notify(&self, message: *mut IMessage) -> tresult {
        // SAFETY: `message` is the host's message for this `notify` call: null or live.
        unsafe { record_notification(&self.state.controller_notifications, message) }
    }
}

// ── The fake editor ─────────────────────────────────────────────────────

/// The answer this fake gives when nothing has asked it anything yet.
///
/// `kResultOk` is zero, so a default-initialised result field would read as a
/// host that answered "yes" to a question it was never asked.
const NO_ANSWER: tresult = tresult::MIN;

/// Everything shared between the views one fake plugin creates, and everything
/// a test can observe about what the host did to its editor.
#[derive(Default)]
struct FakeEditor {
    /// Every lifecycle call the host made, in order, and this view's own
    /// release. The order is the contract: `setFrame` before `attached`,
    /// `removed` before the release.
    calls: Mutex<Vec<&'static str>>,
    /// The platform type strings the host named, in the order it named them.
    platform_types: Mutex<Vec<String>>,
    /// The native handle the host attached this view to.
    attached_to: AtomicPtr<std::ffi::c_void>,
    /// The frame the host installed, which is how this editor talks back.
    frame: Mutex<Option<ComPtr<IPlugFrame>>>,
    /// The live view, so this editor can name itself in a `resizeView`.
    view: AtomicPtr<IPlugView>,
    /// The size `getSize` reports.
    size: Mutex<(u32, u32)>,
    /// The rect this editor occupies at a scale of 1, which is what a stated
    /// scale is applied to.
    unscaled_size: Mutex<(u32, u32)>,
    /// An editor that states no size at all, whatever it is asked.
    states_no_size: AtomicBool,
    /// An editor that only knows its size once it can see its parent, which
    /// several real ones are.
    states_size_only_when_attached: AtomicBool,
    /// Whether `attached` has run, which is what the flag above keys off.
    attached_yet: AtomicBool,
    /// The size `onSize` was last told.
    on_size: Mutex<Option<(u32, u32)>>,
    /// Where the rect `onSize` was told sat, which a host that normalises the
    /// plugin's own rect to the origin loses.
    on_size_origin: Mutex<Option<(int32, int32)>>,
    /// An editor that refuses to move to the size it is told.
    refuses_on_size: AtomicBool,
    /// The origin of the rect this editor asks the host for.
    ask_origin: Mutex<(int32, int32)>,
    /// A size this editor asks the host for from inside `attached`, which is
    /// where a real plugin discovers it needs one.
    resize_from_attach: Mutex<Option<(u32, u32)>>,
    /// What the host answered that request with.
    attach_resize_result: AtomicI32,
    /// Whether `resizeView` had already delivered `onSize` by the time it
    /// returned — the whole of what "synchronous, one callstack" means.
    on_size_arrived_before_resize_view_returned: AtomicBool,
    /// The size the host's own window is holding right now.
    host_window_size: Mutex<Option<(u32, u32)>>,
    /// What that window was holding at the instant `onSize` arrived.
    ///
    /// VST3 states the order outright: the host resizes its window, then tells
    /// the view what it granted. A host whose window seam only *queues* the
    /// resize reaches `onSize` with the old size still on the window, and this
    /// is the only field that can tell that apart from a host that applied it.
    host_window_size_at_on_size: Mutex<Option<(u32, u32)>>,
    /// A size this editor asks for again from *inside* `onSize`. Taken rather
    /// than counted, so a host with no re-entrancy guard fails this test instead
    /// of exhausting the stack.
    resize_from_on_size: Mutex<Option<(u32, u32)>>,
    /// What the host answered that nested request with.
    nested_resize_result: AtomicI32,
    /// An editor that cannot be embedded on the platform the host offers.
    refuses_platform: AtomicBool,
    /// An editor the host may not resize.
    fixed_size: AtomicBool,
    /// The size `checkSizeConstraint` rewrites every request into.
    constrained_to: Mutex<Option<(u32, u32)>>,
    /// An editor that refuses every host-initiated size outright.
    refuses_constraints: AtomicBool,
    /// Every scale factor the host stated, in the order it stated them.
    content_scales: Mutex<Vec<f32>>,
    create_view_calls: AtomicI32,
    /// Every thread `createView` ran on, in order — which is what decides
    /// whether the editor-support probe was carried to the thread that owns
    /// editor windows or ran on whoever asked.
    create_view_threads: Mutex<Vec<ThreadId>>,
}

impl FakeEditor {
    fn sized(width: u32, height: u32) -> Arc<Self> {
        let editor = Arc::new(Self {
            nested_resize_result: AtomicI32::new(NO_ANSWER),
            attach_resize_result: AtomicI32::new(NO_ANSWER),
            ..Self::default()
        });
        *editor.size.lock().expect("size mutex") = (width, height);
        *editor.unscaled_size.lock().expect("size mutex") = (width, height);
        editor
    }

    fn record(&self, call: &'static str) {
        self.calls.lock().expect("call log mutex").push(call);
    }

    fn calls(&self) -> Vec<&'static str> {
        self.calls.lock().expect("call log mutex").clone()
    }

    fn call_count(&self) -> usize {
        self.calls.lock().expect("call log mutex").len()
    }

    fn calls_since(&self, index: usize) -> Vec<&'static str> {
        self.calls.lock().expect("call log mutex")[index..].to_vec()
    }

    /// Where a call sits in the log, which is how order is asserted.
    fn position_of(&self, call: &str) -> Option<usize> {
        self.calls().iter().position(|logged| *logged == call)
    }

    fn on_size(&self) -> Option<(u32, u32)> {
        *self.on_size.lock().expect("size mutex")
    }

    fn on_size_origin(&self) -> Option<(int32, int32)> {
        *self.on_size_origin.lock().expect("size mutex")
    }

    /// Whether this editor has a size to state yet.
    fn states_nothing_yet(&self) -> bool {
        if self.states_no_size.load(Ordering::Acquire) {
            return true;
        }
        self.states_size_only_when_attached.load(Ordering::Acquire)
            && !self.attached_yet.load(Ordering::Acquire)
    }

    /// # Safety
    /// `name` is a `FIDString` the host passed, so it is null or a live C string.
    unsafe fn record_create_view(&self, name: FIDString) {
        self.create_view_calls.fetch_add(1, Ordering::AcqRel);
        self.create_view_threads
            .lock()
            .expect("create-view thread log")
            .push(std::thread::current().id());
        if !name.is_null() {
            // SAFETY: `name` is non-null (checked above) and, per this fn's contract, a live C string.
            let name = unsafe { CStr::from_ptr(name) };
            self.platform_types
                .lock()
                .expect("platform type mutex")
                .push(format!("view:{}", name.to_string_lossy()));
        }
    }

    /// # Safety
    /// `value` is a `FIDString` the host passed, so it is null or a live C string.
    unsafe fn record_platform_type(&self, value: FIDString) {
        if value.is_null() {
            return;
        }
        // SAFETY: `value` is non-null (checked above) and, per this fn's contract, a live C string.
        self.platform_types
            .lock()
            .expect("platform type mutex")
            .push(
                unsafe { CStr::from_ptr(value) }
                    .to_string_lossy()
                    .into_owned(),
            );
    }

    fn content_scales(&self) -> Vec<f32> {
        self.content_scales.lock().expect("scale mutex").clone()
    }

    fn create_view_threads(&self) -> Vec<ThreadId> {
        self.create_view_threads
            .lock()
            .expect("create-view thread log")
            .clone()
    }

    fn platform_types(&self) -> Vec<String> {
        self.platform_types
            .lock()
            .expect("platform type mutex")
            .clone()
    }

    /// Ask the host for a different size, the way a plugin does.
    ///
    /// # Safety
    /// Called from inside a host call on this editor's view, so the frame and
    /// the view are both live.
    unsafe fn ask_host_for_size(&self, size: (u32, u32)) -> tresult {
        let frame = self.frame.lock().expect("frame mutex").clone();
        let Some(frame) = frame else {
            return kResultFalse;
        };
        let (left, top) = *self.ask_origin.lock().expect("origin mutex");
        let mut rect = ViewRect {
            left,
            top,
            right: left + size.0 as int32,
            bottom: top + size.1 as int32,
        };
        // SAFETY: `frame` is the host frame this editor holds a reference to, and `view`
        // is this editor's live view (both per this fn's contract); `rect` is local.
        unsafe { frame.resizeView(self.view.load(Ordering::Acquire), &mut rect) }
    }
}

/// One `IPlugView`. Several may exist for one plugin — the host creates and
/// releases one just to find out whether there is an editor at all — so
/// everything observable lives in the shared [`FakeEditor`].
struct FakeView {
    editor: Arc<FakeEditor>,
}

impl Class for FakeView {
    type Interfaces = (IPlugView, IPlugViewContentScaleSupport);
}

/// A view that lays itself out at the density it is told, the way a real one
/// does: its `ViewRect` is physical pixels on the platforms that state a scale,
/// so the same editor occupies twice the rect at twice the scale.
///
/// Not recorded in the shared call log. This interface is only reachable on the
/// platforms whose `ViewRect` is physical, so logging it would make every
/// order-asserting test read differently on Windows and Linux than on macOS.
impl IPlugViewContentScaleSupportTrait for FakeView {
    unsafe fn setContentScaleFactor(&self, scale: f32) -> tresult {
        self.editor
            .content_scales
            .lock()
            .expect("scale mutex")
            .push(scale);
        let (width, height) = *self.editor.unscaled_size.lock().expect("size mutex");
        *self.editor.size.lock().expect("size mutex") = (
            (width as f32 * scale) as u32,
            (height as f32 * scale) as u32,
        );
        kResultOk
    }
}

impl Drop for FakeView {
    fn drop(&mut self) {
        self.editor.record("release");
    }
}

fn new_fake_view(editor: Arc<FakeEditor>) -> *mut IPlugView {
    let Some(view) = ComWrapper::new(FakeView {
        editor: Arc::clone(&editor),
    })
    .to_com_ptr::<IPlugView>() else {
        return ptr::null_mut();
    };
    editor.view.store(view.as_ptr(), Ordering::Release);
    view.into_raw()
}

impl IPlugViewTrait for FakeView {
    unsafe fn isPlatformTypeSupported(&self, r#type: FIDString) -> tresult {
        self.editor.record("isPlatformTypeSupported");
        // SAFETY: `type` is the host's `FIDString` argument: null or a live C string.
        unsafe { self.editor.record_platform_type(r#type) };
        if self.editor.refuses_platform.load(Ordering::Acquire) {
            return kResultFalse;
        }
        kResultTrue
    }

    unsafe fn attached(&self, parent: *mut std::ffi::c_void, r#type: FIDString) -> tresult {
        self.editor.record("attached");
        // SAFETY: `type` is the host's `FIDString` argument: null or a live C string.
        unsafe { self.editor.record_platform_type(r#type) };
        self.editor.attached_to.store(parent, Ordering::Release);
        self.editor.attached_yet.store(true, Ordering::Release);

        let requested = self
            .editor
            .resize_from_attach
            .lock()
            .expect("resize mutex")
            .take();
        if let Some(size) = requested {
            let before = self.editor.call_count();
            // SAFETY: running inside the host's `attached` call on this view, so the
            // frame and view are live.
            let answer = unsafe { self.editor.ask_host_for_size(size) };
            self.editor
                .attach_resize_result
                .store(answer, Ordering::Release);
            // Read at the instant `resizeView` returned: a host that deferred
            // the handshake to a later turn of an event loop has not called
            // `onSize` yet, and this is where that shows.
            let delivered = self.editor.calls_since(before).contains(&"onSize");
            self.editor
                .on_size_arrived_before_resize_view_returned
                .store(delivered, Ordering::Release);
        }
        kResultOk
    }

    unsafe fn removed(&self) -> tresult {
        self.editor.record("removed");
        kResultOk
    }

    unsafe fn onWheel(&self, _distance: f32) -> tresult {
        kNotImplemented
    }

    unsafe fn onKeyDown(&self, _key: char16, _key_code: int16, _modifiers: int16) -> tresult {
        kNotImplemented
    }

    unsafe fn onKeyUp(&self, _key: char16, _key_code: int16, _modifiers: int16) -> tresult {
        kNotImplemented
    }

    unsafe fn getSize(&self, size: *mut ViewRect) -> tresult {
        if size.is_null() {
            return kInvalidArgument;
        }
        let (width, height) = if self.editor.states_nothing_yet() {
            (0, 0)
        } else {
            *self.editor.size.lock().expect("size mutex")
        };
        // SAFETY: `size` is non-null (checked above) and the host's writable out-parameter.
        unsafe {
            *size = ViewRect {
                left: 0,
                top: 0,
                right: width as int32,
                bottom: height as int32,
            }
        };
        kResultOk
    }

    unsafe fn onSize(&self, new_size: *mut ViewRect) -> tresult {
        if new_size.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `new_size` is non-null (checked above) and the host's live rect for this call.
        let right = unsafe { (*new_size).right };
        // SAFETY: as above.
        let left = unsafe { (*new_size).left };
        // SAFETY: as above.
        let bottom = unsafe { (*new_size).bottom };
        // SAFETY: as above.
        let top = unsafe { (*new_size).top };
        let size = ((right - left) as u32, (bottom - top) as u32);
        self.editor.record("onSize");
        *self
            .editor
            .host_window_size_at_on_size
            .lock()
            .expect("window size mutex") = *self
            .editor
            .host_window_size
            .lock()
            .expect("window size mutex");
        // SAFETY: `new_size` is still the host's live rect for this call.
        let origin_left = unsafe { (*new_size).left };
        // SAFETY: as above.
        let origin_top = unsafe { (*new_size).top };
        *self.editor.on_size_origin.lock().expect("size mutex") = Some((origin_left, origin_top));
        if self.editor.refuses_on_size.load(Ordering::Acquire) {
            return kResultFalse;
        }
        *self.editor.size.lock().expect("size mutex") = size;
        *self.editor.on_size.lock().expect("size mutex") = Some(size);

        let nested = self
            .editor
            .resize_from_on_size
            .lock()
            .expect("resize mutex")
            .take();
        if let Some(nested) = nested {
            // SAFETY: running inside the host's `onSize` call on this view, so the
            // frame and view are live.
            let answer = unsafe { self.editor.ask_host_for_size(nested) };
            self.editor
                .nested_resize_result
                .store(answer, Ordering::Release);
        }
        kResultOk
    }

    unsafe fn onFocus(&self, _state: TBool) -> tresult {
        kResultOk
    }

    unsafe fn setFrame(&self, frame: *mut IPlugFrame) -> tresult {
        if frame.is_null() {
            self.editor.record("clearFrame");
            *self.editor.frame.lock().expect("frame mutex") = None;
            return kResultOk;
        }
        self.editor.record("setFrame");
        // SAFETY: `frame` is non-null (checked above) and the host's live frame; `to_com_ptr`
        // takes the reference that keeps it alive.
        *self.editor.frame.lock().expect("frame mutex") =
            unsafe { ComRef::from_raw(frame) }.map(|frame| frame.to_com_ptr());
        kResultOk
    }

    unsafe fn canResize(&self) -> tresult {
        if self.editor.fixed_size.load(Ordering::Acquire) {
            return kResultFalse;
        }
        kResultTrue
    }

    unsafe fn checkSizeConstraint(&self, rect: *mut ViewRect) -> tresult {
        if rect.is_null() {
            return kInvalidArgument;
        }
        self.editor.record("checkSizeConstraint");
        if self.editor.refuses_constraints.load(Ordering::Acquire) {
            return kResultFalse;
        }
        if let Some((width, height)) = *self.editor.constrained_to.lock().expect("size mutex") {
            // SAFETY: `rect` is non-null (checked above) and the host's writable rect for this call.
            unsafe { (*rect).left = 0 };
            // SAFETY: as above.
            unsafe { (*rect).top = 0 };
            // SAFETY: as above.
            unsafe { (*rect).right = width as int32 };
            // SAFETY: as above.
            unsafe { (*rect).bottom = height as int32 };
        }
        kResultTrue
    }
}

// ── The fake factory ────────────────────────────────────────────────────

struct FakeFactory {
    state: Arc<FakeState>,
}

impl Class for FakeFactory {
    type Interfaces = (IPluginFactory3,);
}

/// # Safety
/// `value` is null or points to at least 16 readable bytes (a class id).
unsafe fn tuid_from_fid(value: FIDString) -> Option<TUID> {
    if value.is_null() {
        return None;
    }
    let mut id: TUID = [0; 16];
    // SAFETY: `value` is non-null with 16 readable bytes per this fn's contract, and
    // `id` is a local 16-element array, so the regions are valid and cannot overlap.
    unsafe { ptr::copy_nonoverlapping(value, id.as_mut_ptr(), 16) };
    Some(id)
}

fn same_tuid(left: &TUID, right: &TUID) -> bool {
    left.iter().zip(right.iter()).all(|(a, b)| a == b)
}

impl IPluginFactoryTrait for FakeFactory {
    unsafe fn getFactoryInfo(&self, info: *mut PFactoryInfo) -> tresult {
        if info.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `info` is non-null (checked above) and the host's writable `PFactoryInfo` for this call.
        write_char8(unsafe { &mut (*info).vendor }, "Fake Audio");
        kResultOk
    }

    unsafe fn countClasses(&self) -> int32 {
        4
    }

    unsafe fn getClassInfo(&self, index: int32, info: *mut PClassInfo) -> tresult {
        let Some(entry) = class_entry(index) else {
            return kInvalidArgument;
        };
        if info.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `info` is non-null (checked above) and the host's writable `PClassInfo` for this call.
        unsafe { (*info).cid = entry.cid };
        // SAFETY: as above.
        unsafe { (*info).cardinality = 0x7FFF_FFFF };
        // SAFETY: as above.
        write_char8(unsafe { &mut (*info).category }, entry.category);
        // SAFETY: as above.
        write_char8(unsafe { &mut (*info).name }, entry.name);
        kResultOk
    }

    unsafe fn createInstance(
        &self,
        cid: FIDString,
        _iid: FIDString,
        obj: *mut *mut std::ffi::c_void,
    ) -> tresult {
        // SAFETY: `cid` is the host's class-id argument: null or a pointer to 16 bytes.
        let Some(cid) = (unsafe { tuid_from_fid(cid) }) else {
            return kInvalidArgument;
        };
        if obj.is_null() {
            return kInvalidArgument;
        }
        let state = Arc::clone(&self.state);
        // The instrument class is the same object as the combined one: only its
        // factory row differs, which is exactly what the host reads it for.
        let pointer = if same_tuid(&cid, &COMBINED_CID) || same_tuid(&cid, &INSTRUMENT_CID) {
            ComWrapper::new(FakeCombined { state })
                .to_com_ptr::<IComponent>()
                .map(|component| component.into_raw() as *mut std::ffi::c_void)
        } else if same_tuid(&cid, &SPLIT_COMPONENT_CID) {
            ComWrapper::new(FakeSplitComponent { state })
                .to_com_ptr::<IComponent>()
                .map(|component| component.into_raw() as *mut std::ffi::c_void)
        } else if same_tuid(&cid, &PROCESSOR_ONLY_CID) {
            ComWrapper::new(FakeProcessorOnly { state })
                .to_com_ptr::<IComponent>()
                .map(|component| component.into_raw() as *mut std::ffi::c_void)
        } else if same_tuid(&cid, &SPLIT_CONTROLLER_CID) {
            ComWrapper::new(FakeController { state })
                .to_com_ptr::<IEditController>()
                .map(|controller| controller.into_raw() as *mut std::ffi::c_void)
        } else {
            None
        };
        let Some(pointer) = pointer else {
            return kNoInterface;
        };
        // SAFETY: `obj` is non-null (checked above) and the host's writable out-parameter.
        unsafe { *obj = pointer };
        kResultOk
    }
}

impl IPluginFactory2Trait for FakeFactory {
    unsafe fn getClassInfo2(&self, index: int32, info: *mut PClassInfo2) -> tresult {
        let Some(entry) = class_entry(index) else {
            return kInvalidArgument;
        };
        if info.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `info` is non-null (checked above) and the host's writable `PClassInfo2` for this call.
        unsafe { (*info).cid = entry.cid };
        // SAFETY: as above.
        unsafe { (*info).cardinality = 0x7FFF_FFFF };
        // SAFETY: as above.
        write_char8(unsafe { &mut (*info).category }, entry.category);
        // SAFETY: as above.
        write_char8(unsafe { &mut (*info).name }, entry.name);
        // SAFETY: as above.
        write_char8(unsafe { &mut (*info).vendor }, "Fake Audio");
        // SAFETY: as above.
        write_char8(unsafe { &mut (*info).version }, "3.2.1");
        // SAFETY: as above.
        write_char8(unsafe { &mut (*info).subCategories }, entry.sub_categories);
        kResultOk
    }
}

impl IPluginFactory3Trait for FakeFactory {
    unsafe fn getClassInfoUnicode(&self, _index: int32, _info: *mut PClassInfoW) -> tresult {
        kNotImplemented
    }

    unsafe fn setHostContext(&self, _context: *mut FUnknown) -> tresult {
        kResultOk
    }
}

/// One factory row: the class id, its VST3 category, its name, and the
/// pipe-separated sub-categories `getClassInfo2` publishes for it.
struct ClassEntry {
    cid: TUID,
    category: &'static str,
    name: &'static str,
    sub_categories: &'static str,
}

fn class_entry(index: int32) -> Option<ClassEntry> {
    match index {
        0 => Some(ClassEntry {
            cid: COMBINED_CID,
            category: "Audio Module Class",
            name: "Fake Combined",
            sub_categories: "Fx|Reverb",
        }),
        1 => Some(ClassEntry {
            cid: SPLIT_COMPONENT_CID,
            category: "Audio Module Class",
            name: "Fake Split",
            sub_categories: "Fx|Reverb",
        }),
        2 => Some(ClassEntry {
            cid: SPLIT_CONTROLLER_CID,
            category: "Component Controller Class",
            name: "Fake Split Controller",
            sub_categories: "Fx|Reverb",
        }),
        3 => Some(ClassEntry {
            cid: INSTRUMENT_CID,
            category: "Audio Module Class",
            name: "Fake Instrument",
            sub_categories: "Instrument|Synth",
        }),
        _ => None,
    }
}

fn write_char8(target: &mut [char8], value: &str) {
    let mut written = 0;
    for (slot, byte) in target.iter_mut().zip(value.bytes()) {
        *slot = byte as char8;
        written += 1;
    }
    if written < target.len() {
        target[written] = 0;
    }
}

// ── Harness ─────────────────────────────────────────────────────────────

fn factory_for(state: &Arc<FakeState>) -> ComPtr<IPluginFactory> {
    ComWrapper::new(FakeFactory {
        state: Arc::clone(state),
    })
    .to_com_ptr::<IPluginFactory>()
    .expect("the fake factory implements IPluginFactory")
}

fn instantiate(state: &Arc<FakeState>, class_id: TUID) -> Vst3Instance {
    Vst3Instance::create(
        None,
        &factory_for(state),
        Vst3HostContext::new(),
        &class_id,
        "Fake Plugin",
    )
    .expect("the fake plugin instantiates")
}

fn load(state: &Arc<FakeState>, class_id: TUID) -> Vst3Wrapper {
    try_load(state, class_id).expect("the fake plugin activates")
}

fn try_load(state: &Arc<FakeState>, class_id: TUID) -> Result<Vst3Wrapper, Vst3Error> {
    Vst3Wrapper::activated(instantiate(state, class_id), class_id, 48_000.0)
}

fn load_in_mode(state: &Arc<FakeState>, class_id: TUID, mode: ProcessMode) -> Vst3Wrapper {
    Vst3Wrapper::activated_with_mode(instantiate(state, class_id), class_id, 48_000.0, mode)
        .expect("the fake plugin activates")
}

/// Leave the instance inactive the way a refused reactivation does.
fn switch_off(wrapper: &mut Vst3Wrapper, state: &FakeState) {
    state.refuses_activation.store(true, Ordering::Release);
    wrapper
        .reactivate_for_latency()
        .expect_err("the fake refuses to become active");
    state.refuses_activation.store(false, Ordering::Release);
}

fn switch_on(wrapper: &mut Vst3Wrapper) {
    wrapper
        .reactivate_for_latency()
        .expect("the fake becomes active");
}

/// A plugin that offers the given editor. Without one, `createView` answers
/// null, which is how VST3 says "no editor".
fn state_with_editor(editor: &Arc<FakeEditor>) -> Arc<FakeState> {
    let state = FakeState::new();
    *state.editor.lock().expect("editor mutex") = Some(Arc::clone(editor));
    state
}

/// The `(width, height)` sizes a recording window was told, in order.
type WindowSizes = Arc<Mutex<Vec<(u32, u32)>>>;

/// The host's native-window resizer, recording every size it was told into the
/// editor's own call log so the order of the handshake is observable.
fn recording_window(editor: &Arc<FakeEditor>) -> (EditorWindowResizer, WindowSizes) {
    let sizes = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&sizes);
    let editor = Arc::clone(editor);
    let resize: EditorWindowResizer = Arc::new(move |width, height| {
        editor.record("resizeWindow");
        // Applied before the call returns, which is what the production seam
        // does now: a resizer that only queued the size would leave the old one
        // readable here, and that is what the handshake test observes.
        *editor.host_window_size.lock().expect("window size mutex") = Some((width, height));
        recorded
            .lock()
            .expect("window size mutex")
            .push((width, height));
    });
    (resize, sizes)
}

/// What the engine's output buffer already holds when a block starts — the
/// previous block, which a host that neither writes nor silences leaves
/// sounding.
const STALE_SAMPLE: f32 = -0.5;

/// Render one block into an output bus that already holds the previous block,
/// and answer both channels of what it carries afterwards.
///
/// Separate from [`render`], which zeroes its buffers and is shared by too many
/// tests to change: a test asserting silence against a buffer it zeroed itself
/// cannot tell a host that wrote silence from one that wrote nothing, and VST3
/// zeroes only its own scratch — never the caller's outputs — so "wrote nothing"
/// is the previous block playing again.
fn render_over_stale_output(
    wrapper: &mut Vst3Wrapper,
    level: f32,
    frames: usize,
) -> (Vec<f32>, Vec<f32>) {
    let left = vec![level; frames];
    let right = vec![level; frames];
    let mut out_left = vec![STALE_SAMPLE; frames];
    let mut out_right = vec![STALE_SAMPLE; frames];
    {
        let inputs: [&[f32]; 2] = [&left, &right];
        let mut out_slices: Vec<&mut [f32]> = vec![&mut out_left, &mut out_right];
        wrapper.process(&inputs, &mut out_slices, frames);
    }
    (out_left, out_right)
}

/// Hand the plugin one block of a constant signal and read what came back.
/// One note as the engine hands it over, offset included.
fn host_note(
    note: u8,
    velocity: u8,
    channel: i16,
    is_note_on: bool,
    frame_offset: u32,
) -> HostMidiEvent {
    HostMidiEvent {
        note,
        velocity,
        channel,
        is_note_on,
        frame_offset,
        message: HostMidiMessage::Note,
    }
}

fn render(wrapper: &mut Vst3Wrapper, level: f32, frames: usize) -> Vec<f32> {
    let left = vec![level; frames];
    let right = vec![level; frames];
    let mut out_left = vec![0.0; frames];
    let mut out_right = vec![0.0; frames];
    {
        let inputs: [&[f32]; 2] = [&left, &right];
        let mut out_slices: Vec<&mut [f32]> = vec![&mut out_left, &mut out_right];
        wrapper.process(&inputs, &mut out_slices, frames);
    }
    out_left
}

// ── Lifecycle ───────────────────────────────────────────────────────────

/// A combined class answers `queryInterface` for both halves. Creating the
/// controller class as well would initialise the same object twice, which the
/// format does not permit and a real plugin is entitled to treat as a fault.
#[test]
fn a_combined_class_is_initialised_exactly_once() {
    let state = FakeState::new();
    let _wrapper = load(&state, COMBINED_CID);

    assert_eq!(state.initialize_calls.load(Ordering::Acquire), 1);
}

/// A split plugin talks to itself across its connection points. A host that
/// creates both halves and never joins them leaves every processor-to-editor
/// update on the floor.
#[test]
fn a_split_plugin_has_its_two_halves_connected_in_both_directions() {
    let state = FakeState::new();
    let _wrapper = load(&state, SPLIT_COMPONENT_CID);

    assert_eq!(state.initialize_calls.load(Ordering::Acquire), 2);
    assert_eq!(state.component_connects.load(Ordering::Acquire), 1);
    assert_eq!(state.controller_connects.load(Ordering::Acquire), 1);
}

/// Dropping the wrapper must leave the plugin the way it was found, and in the
/// order VST3 requires: stop processing, deactivate, disconnect, terminate.
#[test]
fn dropping_a_split_plugin_disconnects_and_terminates_both_halves() {
    let state = FakeState::new();
    drop(load(&state, SPLIT_COMPONENT_CID));

    assert!(!state.active.load(Ordering::Acquire), "left active");
    assert!(!state.processing.load(Ordering::Acquire), "left processing");
    assert_eq!(state.component_connects.load(Ordering::Acquire), 0);
    assert_eq!(state.controller_connects.load(Ordering::Acquire), 0);
    assert_eq!(state.terminate_calls.load(Ordering::Acquire), 2);
}

/// `setProcessing` is audio-thread-only in VST3. A loader that calls it has
/// already broken the thread model before the plugin sees its first block, and
/// no amount of exclusive access substitutes for thread affinity.
#[test]
fn the_loader_activates_but_never_enters_the_processing_state() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);

    assert_eq!(state.set_active_calls.load(Ordering::Acquire), 1);
    assert_eq!(state.setup_calls.load(Ordering::Acquire), 1);
    assert_eq!(
        state.set_processing_calls.load(Ordering::Acquire),
        0,
        "the loader entered the processing state off the audio thread"
    );
    assert!(!wrapper.processing_gate().is_processing());

    render(&mut wrapper, 1.0, 8);

    assert_eq!(state.set_processing_calls.load(Ordering::Acquire), 1);
    assert!(wrapper.processing_gate().is_processing());
}

/// The setup the plugin is given must be the one the host actually honours; a
/// larger block than declared is a buffer overrun waiting for a big project.
#[test]
fn the_plugin_is_set_up_with_the_hosts_real_block_and_rate() {
    let state = FakeState::new();
    let _wrapper = load(&state, COMBINED_CID);

    assert_eq!(state.max_block.load(Ordering::Acquire), MAX_BUFFER as int32);
    assert_eq!(
        f64::from_bits(state.sample_rate.load(Ordering::Acquire)),
        48_000.0
    );
}

/// The mode an instance is built in is the one the plugin is set up in and the
/// one every block states; a setup that says offline over blocks that say
/// realtime leaves the plugin on whichever answer it happens to read.
#[test]
fn an_offline_instance_states_offline_to_setup_and_to_every_block() {
    let state = FakeState::new();
    let mut wrapper = load_in_mode(&state, COMBINED_CID, ProcessMode::Offline);
    render(&mut wrapper, 1.0, 8);

    let offline = ProcessModes_::kOffline as int32;
    assert_eq!(state.setup_process_mode.load(Ordering::Acquire), offline);
    assert_eq!(state.block_process_mode.load(Ordering::Acquire), offline);
}

#[test]
fn a_realtime_instance_states_realtime_to_setup_and_to_every_block() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    let realtime = ProcessModes_::kRealtime as int32;
    assert_eq!(state.setup_process_mode.load(Ordering::Acquire), realtime);
    assert_eq!(state.block_process_mode.load(Ordering::Acquire), realtime);
}

/// A latency change re-runs `setupProcessing`, and the re-setup must restate
/// the mode the instance was built in rather than fall back to realtime.
#[test]
fn a_latency_reactivation_restates_the_offline_mode() {
    let state = FakeState::new();
    let mut wrapper = load_in_mode(&state, COMBINED_CID, ProcessMode::Offline);
    state
        .setup_process_mode
        .store(MODE_NEVER_STATED, Ordering::Release);

    wrapper
        .reactivate_for_latency()
        .expect("the fake re-activates");

    assert_eq!(
        state.setup_process_mode.load(Ordering::Acquire),
        ProcessModes_::kOffline as int32
    );
}

/// A block handed to a plugin that is not processing is a block handed to a
/// plugin that has not been told to expect one.
#[test]
fn a_stopped_plugin_passes_the_block_through_untouched() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    wrapper.processing_gate().request_stop();
    wrapper.set_parameter(GAIN_PARAM, 0.0);
    let output = render(&mut wrapper, 0.75, 8);

    assert!(
        output.iter().all(|sample| (*sample - 0.75).abs() < 1e-6),
        "a stopped plugin silenced or altered the block: {output:?}"
    );
}

/// The processor lookup and its use on the audio thread are one borrow, so a
/// wrapper that is active and processing yet holds no processor passes the
/// block through instead of panicking inside the callback. No path reaches
/// that state today; the field is emptied by hand to pin the release-safe
/// answer should the invariant ever break.
#[test]
fn a_processing_wrapper_without_a_processor_passes_the_block_through() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);
    assert!(wrapper.activated);
    assert!(wrapper.processing_gate().is_processing());

    let processor = wrapper.processor.take();
    let (left, right) = render_over_stale_output(&mut wrapper, 0.75, 8);
    wrapper.processor = processor;

    assert!(
        left.iter().chain(&right).all(|sample| *sample == 0.75),
        "a wrapper without a processor must pass the block through: {left:?} {right:?}"
    );
}

// ── Parameters ──────────────────────────────────────────────────────────

/// VST3 forbids the controller from writing to the processor. The host mediates:
/// it tells the controller so the editor agrees, and it queues the same value
/// into the next block's `inputParameterChanges`, which is the processor's only
/// route.
#[test]
fn a_host_parameter_write_reaches_both_halves_by_their_own_routes() {
    let state = FakeState::new();
    let mut wrapper = load(&state, SPLIT_COMPONENT_CID);
    render(&mut wrapper, 1.0, 8);

    wrapper.set_parameter(GAIN_PARAM, 0.25);

    assert_eq!(
        state.controller_gain(),
        0.25,
        "the controller was not told, so its editor would show a stale value"
    );
    assert_eq!(
        state.processor_gain(),
        1.0,
        "the processor heard the write outside a block"
    );

    let output = render(&mut wrapper, 1.0, 8);

    assert_eq!(state.processor_gain(), 0.25);
    assert!(output.iter().all(|sample| (*sample - 0.25).abs() < 1e-6));
}

/// A user moving a control in the plugin's own editor is a `performEdit` from
/// the plugin. The processor never hears it unless the host carries it into the
/// next block — which is what makes an editor move audible.
#[test]
fn an_editor_gesture_reaches_the_processor_in_the_next_block() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    state.perform_edit_from_editor(0.5);
    let output = render(&mut wrapper, 1.0, 8);

    assert_eq!(state.processor_gain(), 0.5);
    assert!(output.iter().all(|sample| (*sample - 0.5).abs() < 1e-6));
}

/// A host write is the newer intent, so it must win over a gesture staged for
/// the same parameter in the same block rather than being overwritten by it.
#[test]
fn a_host_write_outranks_an_editor_gesture_in_the_same_block() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    state.perform_edit_from_editor(0.5);
    wrapper.process_with_parameter_updates(
        &[&[1.0; 8], &[1.0; 8]],
        &mut [&mut [0.0; 8], &mut [0.0; 8]],
        8,
        &[HostParameterUpdate {
            param_id: GAIN_PARAM,
            value: 0.125,
            sample_offset: 0,
        }],
    );

    assert_eq!(state.processor_gain(), 0.125);
}

/// Hidden parameters are the plugin's internals. A generic editor that lists
/// them shows the user controls the plugin's own author chose to hide.
#[test]
fn the_parameter_list_omits_hidden_parameters() {
    let state = FakeState::new();
    let wrapper = load(&state, COMBINED_CID);

    let parameters = wrapper.get_parameters();

    assert_eq!(
        parameters.iter().map(|p| p.id).collect::<Vec<_>>(),
        vec![GAIN_PARAM, METER_PARAM]
    );
    assert_eq!(parameters[0].name, "Gain");
    assert_eq!(parameters[0].unit.as_deref(), Some("dB"));
    assert_eq!(parameters[0].min_value, 0.0);
    assert_eq!(parameters[0].max_value, 1.0);
    assert!(parameters[0].is_automatable);
}

/// The live parameter carries the step count and flags, and read-only still
/// folds out of automation. Its text is not read here: enumeration runs under
/// the control gate, and text is one controller callback per parameter.
#[test]
fn the_parameter_list_carries_step_count_and_flags_but_asks_for_no_text() {
    let state = FakeState::new();
    let wrapper = load(&state, COMBINED_CID);
    let requests_before = state.text_requests.load(Ordering::Acquire);

    let parameters = wrapper.get_parameters();

    assert_eq!(
        state.text_requests.load(Ordering::Acquire),
        requests_before,
        "enumeration makes no text callback"
    );
    assert!(parameters
        .iter()
        .all(|parameter| parameter.display_text.is_none()));

    let gain = &parameters[0];
    assert_eq!(gain.step_count, 3);
    assert!(gain.is_list);
    assert!(!gain.is_read_only);

    let meter = &parameters[1];
    assert_eq!(meter.id, METER_PARAM);
    assert_eq!(meter.step_count, 0);
    assert!(!meter.is_list);
    assert!(meter.is_read_only);
    assert!(
        !meter.is_automatable,
        "a read-only parameter is never automatable"
    );
}

#[test]
fn the_text_of_a_value_comes_from_the_controller() {
    let state = FakeState::new();
    let wrapper = load(&state, COMBINED_CID);

    assert_eq!(
        wrapper.parameter_value_text(GAIN_PARAM, 0.25).as_deref(),
        Some("0.25 dB")
    );
    assert_eq!(wrapper.parameter_value_text(METER_PARAM, 0.25), None);
}

/// The runtime owner queues a host write for the audio thread, and the audio
/// thread's queue is not something a separate controller object ever sees. This
/// is the seam that carries the same write to the editor, and a backend that
/// leaves it as the trait's no-op default leaves the plugin's own knob behind.
#[test]
fn a_host_write_shown_to_the_editor_reaches_the_controller() {
    let state = FakeState::new();
    let mut wrapper = load(&state, SPLIT_COMPONENT_CID);

    wrapper.apply_host_parameter_write_to_editor(GAIN_PARAM, 0.25);

    assert_eq!(state.controller_gain(), 0.25);
    assert_eq!(
        state.processor_gain(),
        1.0,
        "the processor heard a write that belongs to the editor's route"
    );
}

/// A non-finite value has no normalised meaning, and handing one to a plugin is
/// how a NaN reaches the output bus.
#[test]
fn a_non_finite_parameter_write_is_refused() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);

    wrapper.set_parameter(GAIN_PARAM, f64::NAN);

    assert_eq!(state.controller_gain(), 1.0);
}

// ── Events ──────────────────────────────────────────────────────────────

/// The plugin's own bus declaration is the answer. An effect with no event input
/// must not be handed notes just because the engine's slot assumes every plugin
/// takes them.
#[test]
fn a_plugin_without_an_event_input_is_never_handed_notes() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    assert!(!wrapper.accepts_midi());

    wrapper.process_with_midi_and_parameters(
        &[&[1.0; 8], &[1.0; 8]],
        &mut [&mut [0.0; 8], &mut [0.0; 8]],
        8,
        &[host_note(60, 100, 0, true, 0)],
        &[],
    );

    assert!(state.notes.lock().expect("notes mutex").is_empty());
}

#[test]
fn a_plugin_with_an_event_input_receives_the_notes_it_is_sent() {
    let state = FakeState::with_event_input();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    assert!(wrapper.accepts_midi());

    wrapper.process_with_midi_and_parameters(
        &[&[1.0; 8], &[1.0; 8]],
        &mut [&mut [0.0; 8], &mut [0.0; 8]],
        8,
        &[
            host_note(60, 100, 1, true, 0),
            host_note(60, 0, 1, false, 0),
        ],
        &[],
    );

    assert_eq!(
        *state.notes.lock().expect("notes mutex"),
        vec![(1, 60, true, 0), (1, 60, false, 0)]
    );
}

/// The host's own stamp reaches the plugin as the event's sample offset, so a
/// note written a third of the way into a block sounds there rather than at the
/// block's head. Without it every note in a block collapses onto frame zero and
/// the timing a producer wrote is lost between the engine and the plugin.
#[test]
fn a_notes_frame_offset_reaches_the_plugin_as_its_sample_offset() {
    let state = FakeState::with_event_input();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 128);

    wrapper.process_with_midi_and_parameters(
        &[&[1.0; 128], &[1.0; 128]],
        &mut [&mut [0.0; 128], &mut [0.0; 128]],
        128,
        &[
            host_note(60, 100, 1, true, 31),
            host_note(60, 0, 1, false, 96),
        ],
        &[],
    );

    assert_eq!(
        *state.notes.lock().expect("notes mutex"),
        vec![(1, 60, true, 31), (1, 60, false, 96)]
    );
}

/// The slot hands a wrapper up to one engine block of events per call and then
/// counts them delivered. Every one of them — the note-offs past the old
/// 64-event cut included — must be in the `inputEvents` list the plugin reads,
/// in order, with its sample offset.
#[test]
fn every_event_of_a_full_engine_block_reaches_the_plugins_event_list() {
    let state = FakeState::with_event_input();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 256);
    let notes: Vec<HostMidiEvent> = (0..MAX_MIDI_EVENTS_PER_BLOCK as u32)
        .map(|index| host_note(index as u8, 100, 1, index % 2 == 0, index))
        .collect();
    assert!(
        !notes[65].is_note_on,
        "the block carries a note-off past index 64"
    );

    wrapper.process_with_midi_and_parameters(
        &[&[1.0; 256], &[1.0; 256]],
        &mut [&mut [0.0; 256], &mut [0.0; 256]],
        256,
        &notes,
        &[],
    );

    let expected: Vec<(i16, i16, bool, int32)> = notes
        .iter()
        .map(|note| {
            (
                note.channel,
                i16::from(note.note),
                note.is_note_on,
                note.frame_offset as int32,
            )
        })
        .collect();
    assert_eq!(*state.notes.lock().expect("notes mutex"), expected);
}

// ── Transport ───────────────────────────────────────────────────────────

/// A null process context is VST3 for "the host has no timeline". Sending a
/// zeroed one instead tells the plugin it is stopped at zero BPM, which is a
/// different and false statement.
#[test]
fn the_transport_is_absent_until_the_host_supplies_one() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);

    render(&mut wrapper, 1.0, 8);
    assert!(!state.saw_process_context.load(Ordering::Acquire));

    wrapper.set_transport(HostTransport {
        tempo: 132.0,
        time_sig_num: 3,
        time_sig_denom: 4,
        is_playing: true,
        song_pos_beats: 8.0,
        song_pos_seconds: 4.0,
    });
    render(&mut wrapper, 1.0, 8);

    assert!(state.saw_process_context.load(Ordering::Acquire));
    assert_eq!(
        f64::from_bits(state.saw_tempo.load(Ordering::Acquire)),
        132.0
    );
}

// ── Latency ─────────────────────────────────────────────────────────────

/// VST3 only defines `getLatencySamples` for a component that is active and set
/// up. A plugin that changed its latency has to be taken through the full cycle
/// first, or the value read is the one it has already abandoned.
#[test]
fn a_latency_change_reactivates_the_plugin_before_the_new_value_is_read() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);
    let setups_before = state.setup_calls.load(Ordering::Acquire);

    state.declare_latency(512);
    let reported = wrapper
        .poll_latency_change()
        .expect("the reactivation succeeds");

    assert_eq!(reported, Some(512));
    assert!(
        state.setup_calls.load(Ordering::Acquire) > setups_before,
        "the plugin was re-read without being re-set-up"
    );
    assert!(state.active.load(Ordering::Acquire), "left deactivated");
    assert_eq!(wrapper.latency_samples(), 512);
}

/// Nothing was flagged, so nothing is re-read: a poll that reactivates on every
/// call would deactivate a plugin mid-session for no reason.
#[test]
fn a_poll_with_no_flag_leaves_the_plugin_alone() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    let setups_before = state.setup_calls.load(Ordering::Acquire);

    assert!(matches!(wrapper.poll_latency_change(), Ok(None)));
    assert_eq!(state.setup_calls.load(Ordering::Acquire), setups_before);
}

/// A latency reported in frames means nothing without the rate it was measured
/// at, and that rate is known here and nowhere upstream.
#[test]
fn latency_converts_to_milliseconds_at_the_activation_rate() {
    let state = FakeState::new();
    state.latency.store(480, Ordering::Release);
    let wrapper = load(&state, COMBINED_CID);

    assert!((wrapper.latency_ms() - 10.0).abs() < 1e-9);
}

// ── Tail ────────────────────────────────────────────────────────────────

/// The plugin's own answer, asked through `IAudioProcessor::getTailSamples`. A
/// host that never asks reports every reverb as having no tail at all.
#[test]
fn the_declared_tail_is_read_from_the_processor() {
    let state = FakeState::new();
    state.tail.store(96_000, Ordering::Release);
    let wrapper = load(&state, COMBINED_CID);

    assert_eq!(wrapper.tail_samples(), 96_000);
}

/// `kNoTail` is zero, and it is what a plugin that adds nothing after its input
/// reports. Pinned so the absent case cannot drift into a sentinel.
#[test]
fn a_plugin_declaring_no_tail_reports_zero() {
    let state = FakeState::new();
    let wrapper = load(&state, COMBINED_CID);

    assert_eq!(wrapper.tail_samples(), 0);
}

/// VST3 carries no tail-changed callback, so nothing is ever pending on this
/// backend — the host asks, the plugin answers, and there is no flag between
/// them to consume.
#[test]
fn a_vst3_plugin_never_has_a_tail_change_pending() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);

    assert_eq!(wrapper.take_tail_change(), None);
}

// ── Process refusal ─────────────────────────────────────────────────────

/// A processor answering anything but `kResultOk` wrote no output the host may
/// use, so the block passes through and the failure is latched. Latching alone
/// is not enough: the flag lives on the wrapper and nothing reads it on its own,
/// so the audio thread also raises the process-wide hint the recurring control
/// visit wakes on. Without that hint the refusal is recorded where no one looks.
#[test]
fn a_refused_block_latches_and_wakes_the_control_path() {
    let _guard = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    state.refuses_process.store(true, Ordering::Release);
    take_pending_process_refusal_signal();

    let rendered = render(&mut wrapper, 0.5, 64);

    assert_eq!(
        state.process_calls.load(Ordering::Acquire),
        1,
        "the block reached the processor, so its answer is what was read"
    );
    assert_eq!(
        rendered[0], 0.5,
        "a refused block passes dry rather than the scratch the plugin never wrote"
    );
    assert!(
        wrapper.process_refused,
        "the refusal is recorded for the control path to report"
    );
    assert!(
        take_pending_process_refusal_signal(),
        "the refusal wakes the control path, which is the only thread that may report it"
    );
}

/// The other leg of DG-003. This class differs from the effect above only in the
/// sub-categories its factory row publishes, so what changes the answer is the
/// plugin's own declaration and nothing else. A synth with audio routed into it
/// would otherwise emit that routed signal at unity out of a voice slot on
/// refusal — and the CLAP build of the same synth already falls silent.
#[test]
fn a_refused_instrument_falls_silent_rather_than_passing_what_was_routed_into_it() {
    let _guard = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = FakeState::new();
    let mut wrapper = load(&state, INSTRUMENT_CID);
    state.refuses_process.store(true, Ordering::Release);
    take_pending_process_refusal_signal();

    let (left, right) = render_over_stale_output(&mut wrapper, 0.5, 64);

    assert_eq!(
        state.process_calls.load(Ordering::Acquire),
        1,
        "the block reached the processor, so its answer is what was read"
    );
    assert_eq!(
        (left[0], right[0]),
        (0.0, 0.0),
        "a failed instrument has no dry signal to pass, so its slot is silent \
         — neither the routed signal nor the previous block may reach the bus"
    );
    assert!(wrapper.process_refused);
    assert!(take_pending_process_refusal_signal());
}

/// The no-dry-input shape the sub-categories miss: a generator classed as an
/// effect — a test-tone declaring `Fx|Generator` — has no main input bus, so its
/// own declaration says it consumes no audio. Passing dry on refusal would emit
/// the routed node signal at unity out of a slot that takes none, and DG-003
/// puts an effect without a valid dry input at zero alongside the instruments.
#[test]
fn a_refused_effect_declaring_no_input_bus_falls_silent_rather_than_passing_dry() {
    let _guard = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = FakeState::with_buses(Vec::new(), vec![FakeBus::main(SpeakerArr::kStereo)]);
    let mut wrapper = load(&state, COMBINED_CID);

    // One accepted block first, so the negotiated layout is observed rather than
    // assumed: the host handed this plugin no input bus because the plugin
    // declared none.
    render(&mut wrapper, 0.5, 64);
    assert!(
        state.observed_inputs().is_empty(),
        "the plugin declared no audio input bus, so it was handed none"
    );

    state.refuses_process.store(true, Ordering::Release);
    take_pending_process_refusal_signal();

    let (left, right) = render_over_stale_output(&mut wrapper, 0.5, 64);

    assert_eq!(
        (left[0], right[0]),
        (0.0, 0.0),
        "a generator has no dry input to pass, so its refused slot is silent \
         — neither the routed signal nor the previous block may reach the bus"
    );
    assert!(wrapper.process_refused);
    assert!(take_pending_process_refusal_signal());
}

// ── State ───────────────────────────────────────────────────────────────

/// Both chunks must survive a save and load. Keeping only the component's would
/// silently drop every editor-side setting; concatenating them without a
/// boundary would make neither recoverable.
#[test]
fn both_state_chunks_round_trip_through_the_seams_single_blob() {
    let source = FakeState::new();
    *source.component_chunk.lock().expect("chunk mutex") = b"processor-state".to_vec();
    *source.controller_chunk.lock().expect("chunk mutex") = b"editor-state".to_vec();
    let saved = load(&source, SPLIT_COMPONENT_CID)
        .get_state()
        .expect("the fake reports its state");

    let restored = FakeState::new();
    let mut wrapper = load(&restored, SPLIT_COMPONENT_CID);
    wrapper.set_state(&saved).expect("the blob is this host's");

    assert_eq!(
        *restored.component_chunk.lock().expect("chunk mutex"),
        b"processor-state".to_vec()
    );
    assert_eq!(
        *restored.controller_chunk.lock().expect("chunk mutex"),
        b"editor-state".to_vec()
    );
    assert_eq!(
        *restored
            .controller_saw_component_chunk
            .lock()
            .expect("chunk mutex"),
        b"processor-state".to_vec(),
        "the controller was never shown the processor state, so its editor \
         would open on the values of the previous session"
    );
}

/// A write queued before a load is older than the state that replaced it.
/// Delivering it in the next block would revert its parameter to the value the
/// load just overwrote.
#[test]
fn a_host_write_queued_before_a_state_load_does_not_reach_the_next_block() {
    let state = FakeState::new();
    let mut wrapper = load(&state, SPLIT_COMPONENT_CID);
    render(&mut wrapper, 1.0, 8);
    wrapper.set_parameter(GAIN_PARAM, 0.25);

    wrapper
        .set_state(&encode_state(b"processor-state", b""))
        .expect("the processor takes the chunk");
    render(&mut wrapper, 1.0, 8);

    assert_eq!(
        state.processor_gain(),
        1.0,
        "a write made before the load reached the processor after it"
    );
}

/// A refused load left the processor on its previous state, so the write made
/// for that state is still owed to it.
#[test]
fn a_host_write_queued_before_a_refused_state_load_still_reaches_the_next_block() {
    let state = FakeState::new();
    let mut wrapper = load(&state, SPLIT_COMPONENT_CID);
    render(&mut wrapper, 1.0, 8);
    wrapper.set_parameter(GAIN_PARAM, 0.25);
    state.refuses_set_state.store(true, Ordering::Release);

    wrapper
        .set_state(&encode_state(b"processor-state", b""))
        .expect_err("the processor refused the chunk");
    render(&mut wrapper, 1.0, 8);

    assert_eq!(state.processor_gain(), 0.25);
}

/// A combined class is one object, so its two `getState` entry points return the
/// same chunk. Storing it twice would double the blob and re-apply it twice on
/// load.
#[test]
fn a_combined_class_contributes_one_chunk_not_two() {
    let state = FakeState::new();
    *state.component_chunk.lock().expect("chunk mutex") = b"everything".to_vec();

    let saved = load(&state, COMBINED_CID)
        .get_state()
        .expect("the fake reports its state");
    let (component, controller) = decode_state(&saved).expect("this host wrote it");

    assert_eq!(component, b"everything".to_vec());
    assert!(controller.is_empty());
}

/// A processor that will not take the saved state has not taken it. Reporting
/// success anyway leaves the project believing a preset loaded that the plugin
/// is not running.
#[test]
fn a_processor_that_refuses_the_saved_state_makes_the_restore_fail() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    state.refuses_set_state.store(true, Ordering::Release);

    let error = wrapper
        .set_state(&encode_state(b"processor-state", b""))
        .expect_err("the processor refused the chunk");

    assert!(
        matches!(
            &error,
            PluginError::Vst3(Vst3Error::ProcessorStateRefused { name }) if name == "Fake Plugin"
        ),
        "{error}"
    );
    assert_eq!(
        error.to_string(),
        "[VST3] 'Fake Plugin' refused the processor state saved in this project"
    );
}

/// A refusal and an empty state are different answers, and only one of them may
/// be written over a project's last good save.
#[test]
fn a_processor_that_will_not_report_its_state_is_an_error_not_an_empty_save() {
    let state = FakeState::new();
    let wrapper = load(&state, COMBINED_CID);
    state.fails_get_state.store(true, Ordering::Release);

    let error = wrapper
        .get_state()
        .expect_err("the processor refused to report");

    assert!(
        matches!(
            error,
            PluginError::Vst3(Vst3Error::ProcessorStateUnreported { .. })
        ),
        "{error}"
    );
    assert_eq!(
        error.to_string(),
        "[VST3] 'Fake Plugin' refused to report its processor state"
    );
}

/// A split plugin's controller boots on its parameter defaults while the
/// component boots on the state it was built with. Nothing else agrees them, so
/// an editor opened without this shows values the processor is not using.
#[test]
fn a_split_controller_is_shown_the_processor_state_it_booted_beside() {
    let state = FakeState::new();
    *state.component_chunk.lock().expect("chunk mutex") = b"booted-processor-state".to_vec();

    let _instance = instantiate(&state, SPLIT_COMPONENT_CID);

    assert_eq!(
        *state
            .controller_saw_component_chunk
            .lock()
            .expect("chunk mutex"),
        b"booted-processor-state".to_vec()
    );
}

#[test]
fn a_blob_this_host_did_not_write_is_refused_by_name() {
    let error = decode_state(b"CLAPnot-a-vst3-state-at-all").expect_err("foreign magic");

    assert!(matches!(error, Vst3Error::StateForeign), "{error}");
    assert_eq!(error.to_string(), "VST3 state was not written by this host");
}

#[test]
fn a_blob_from_a_newer_host_is_refused_rather_than_misread() {
    let mut future = encode_state(b"a", b"b");
    future[4] = 99;

    let error = decode_state(&future).expect_err("an unknown version");

    assert!(
        matches!(error, Vst3Error::StateNewerVersion { version: 99 }),
        "{error}"
    );
    assert_eq!(
        error.to_string(),
        "VST3 state version 99 was written by a newer host and cannot be read"
    );
}

/// A truncated blob whose header still declares the full length would otherwise
/// panic on the slice, turning a corrupt project file into a crash.
#[test]
fn a_blob_shorter_than_its_header_declares_is_refused() {
    let mut truncated = encode_state(b"processor", b"editor");
    truncated.truncate(truncated.len() - 4);

    let error = decode_state(&truncated).expect_err("a short blob");

    assert!(matches!(error, Vst3Error::StateTruncated), "{error}");
    assert_eq!(
        error.to_string(),
        "VST3 state is shorter than its own header declares"
    );
}

#[test]
fn an_empty_blob_is_refused_rather_than_read_as_two_empty_chunks() {
    assert!(decode_state(&[]).is_err());
    assert!(decode_state(b"SDV3").is_err());
}

// ── Service changes ─────────────────────────────────────────────────────

/// A start the host asks for again after a recovery and a stop is not a
/// refusal until a block has tried it, though the earlier refusal still counts
/// for an offline print.
#[test]
fn a_restart_after_a_recovered_refusal_is_not_out_of_service_before_its_first_block() {
    let _service = service_change_hint_test_guard();
    let state = FakeState::new();
    state
        .refuses_processing_start
        .store(true, Ordering::Release);
    let mut wrapper = load(&state, COMBINED_CID);

    render(&mut wrapper, 0.0, 64);
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));
    state
        .refuses_processing_start
        .store(false, Ordering::Release);
    render(&mut wrapper, 0.0, 64);
    assert_eq!(
        wrapper.take_service_change(),
        Some(ServiceChange::BackInService)
    );
    wrapper.processing_gate().request_stop();
    render(&mut wrapper, 0.0, 64);
    wrapper.processing_gate().request_start();

    assert_eq!(
        wrapper.take_service_change(),
        None,
        "no block has tried the new start"
    );
    assert!(wrapper.has_passed_a_block_unprocessed());

    state
        .refuses_processing_start
        .store(true, Ordering::Release);
    render(&mut wrapper, 0.0, 64);
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));
}

/// A check made while a refused plugin is stopped retracts the refusal, so a
/// refusal of the next start is news again.
#[test]
fn a_refusal_after_a_check_during_the_stop_is_published_again() {
    let _service = service_change_hint_test_guard();
    let state = FakeState::new();
    state
        .refuses_processing_start
        .store(true, Ordering::Release);
    let mut wrapper = load(&state, COMBINED_CID);

    render(&mut wrapper, 0.0, 64);
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));
    wrapper.processing_gate().request_stop();
    assert_eq!(
        wrapper.take_service_change(),
        Some(ServiceChange::BackInService)
    );
    wrapper.processing_gate().request_start();
    crate::traits::take_pending_service_change_signal();
    render(&mut wrapper, 0.0, 64);

    assert!(
        crate::traits::take_pending_service_change_signal(),
        "the second refusal raises the service hint"
    );
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));
}

// ── Plugin-initiated host requests ──────────────────────────────────────

/// #2913: the engine installs the wake on the runtime it is about to own, and
/// the watcher drains the flag through [`AudioPlugin::take_state_dirty`]. No
/// test observed that chain at the wrapper level, so any hop back at its
/// pre-fix form — the runtime arm answering `false`, the wrapper installing
/// nothing, the flag never drained — left a plugin's own edit recorded where
/// nothing ever carried it to the project's dirty mark, and
/// close-without-save lost it. This drives the whole route against a real COM
/// plugin: install through the runtime the way the engine's loader does,
/// raise through the handler the fake controller actually holds, and observe
/// the ask and its flag exactly once.
#[test]
fn a_set_dirty_crosses_the_runtime_wake_installation_and_is_consumed_once() {
    let state = FakeState::new();
    let mut runtime = HostedRuntime::Vst3(load(&state, COMBINED_CID));

    let requests: Arc<Mutex<Vec<PluginHostRequest>>> = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&requests);
    assert!(
        runtime.set_plugin_host_request_notifier(Box::new(move |request| {
            recorded.lock().expect("request log").push(request);
        })),
        "the runtime accepts the wake the engine's loader installs on it"
    );

    state.mark_own_state_dirty();

    assert_eq!(
        requests.lock().expect("request log").as_slice(),
        [PluginHostRequest::StateDirty],
        "the wake installed through the runtime is the one the handler fires"
    );
    assert!(AudioPlugin::take_state_dirty(&mut runtime));
    assert!(
        !AudioPlugin::take_state_dirty(&mut runtime),
        "one edit marks the project dirty once, not on every later control-path visit"
    );
}

// ── Identity ────────────────────────────────────────────────────────────

/// The scan publishes this spelling and a project stores it, so parsing and
/// formatting must be inverses or a saved plugin never loads again.
#[test]
fn a_class_id_round_trips_through_the_spelling_projects_store() {
    let spelling = "1122334455667788AABBCCDDEEFF0011";

    let parsed = parse_class_id(spelling).expect("32 hex characters");

    assert_eq!(format_class_id(&parsed), spelling);
}

#[test]
fn a_lowercase_class_id_parses_to_the_same_identity() {
    assert_eq!(
        parse_class_id("aabbccddeeff00112233445566778899").expect("hex is case insensitive"),
        parse_class_id("AABBCCDDEEFF00112233445566778899").expect("hex is case insensitive")
    );
}

/// Anything that is not a class id must be refused before it reaches a factory,
/// where the bytes would be read as some other class entirely.
#[test]
fn a_malformed_class_id_is_refused_rather_than_padded() {
    assert!(parse_class_id("").is_err());
    assert!(parse_class_id("1122").is_err());
    assert!(parse_class_id("com.example.plugin").is_err());
    assert!(parse_class_id("zz22334455667788AABBCCDDEEFF0011").is_err());
}

/// A bundle's `moduleinfo.json` is an unsigned side-car file, so a class id read
/// out of one may name a class the binary beside it does not implement — or one
/// that belongs to somebody else's plugin. The factory is the only authority,
/// and it is asked before anything is instantiated.
#[test]
fn a_class_the_bundles_own_factory_does_not_list_is_not_declared() {
    let state = FakeState::new();
    let factory = factory_for(&state);

    assert!(factory_declares_class(&factory, &COMBINED_CID));
    assert!(factory_declares_class(&factory, &SPLIT_COMPONENT_CID));
    assert!(
        !factory_declares_class(&factory, &UNKNOWN_CID),
        "a class id the factory never lists was accepted as this bundle's own"
    );
}

/// The identity the wrapper reports is the one it was created from — a saved
/// project reloads by this string.
#[test]
fn the_wrapper_reports_the_class_it_was_created_from() {
    let state = FakeState::new();
    let wrapper = load(&state, COMBINED_CID);

    assert_eq!(
        wrapper.descriptor_id(),
        format_class_id(&COMBINED_CID).as_str()
    );
    assert_eq!(wrapper.get_name(), "Fake Plugin");
}

// ── Bus geometry ────────────────────────────────────────────────────────

/// The ordinary case, pinned so the shapes below read as differences from it:
/// one stereo bus in each direction, both fed by the host's own scratch.
#[test]
fn a_stereo_effect_is_handed_one_fed_stereo_bus_in_each_direction() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);

    render(&mut wrapper, 1.0, 8);

    assert_eq!(state.observed_inputs(), vec![fed(2)]);
    assert_eq!(state.observed_outputs(), vec![fed(2)]);
}

/// A plugin whose main output is mono must be told it has one output channel.
/// Claiming two while it only ever writes one is how a host reads a channel the
/// plugin never touched and calls the result audio.
#[test]
fn a_mono_output_plugin_is_handed_exactly_one_output_channel() {
    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![FakeBus::main(SpeakerArr::kMono)],
    );
    let mut wrapper = load(&state, COMBINED_CID);

    let output = render(&mut wrapper, 1.0, 8);

    assert_eq!(state.observed_inputs(), vec![fed(2)]);
    assert_eq!(state.observed_outputs(), vec![fed(1)]);
    assert!(
        output.iter().all(|sample| (*sample - 1.0).abs() < 1e-6),
        "the accepted mono channel never reached the host's pair: {output:?}"
    );
}

/// An instrument declares no audio input bus at all. Handing it one anyway
/// states a bus its own declaration denies, and `numInputs` is what a plugin
/// loops over.
#[test]
fn an_instrument_with_no_audio_input_is_handed_no_input_bus() {
    let state = FakeState::with_buses(Vec::new(), vec![FakeBus::main(SpeakerArr::kStereo)]);
    let mut wrapper = load(&state, COMBINED_CID);

    render(&mut wrapper, 1.0, 8);

    assert!(
        state.observed_inputs().is_empty(),
        "an instrument was handed an audio input bus it never declared"
    );
    assert_eq!(state.observed_outputs(), vec![fed(2)]);
}

/// Every bus the plugin declared has to be passed, or the plugin indexes past
/// the end of the host's own array. The sidechain this host has no signal for is
/// passed empty and flagged silent — a null buffer without the flag is an
/// invitation to read it.
#[test]
fn a_sidechain_bus_is_declared_to_the_plugin_and_flagged_silent() {
    use crate::traits::{
        AudioPortConnection, AudioPortDirection, AudioPortIdentity, AudioPortRole,
        AudioPortUnavailable,
    };

    let mut control_voltage = FakeBus::aux(SpeakerArr::kMono);
    control_voltage.flags = BusFlags_::kIsControlVoltage as uint32;
    let state = FakeState::with_buses(
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kMono),
        ],
        vec![FakeBus::main(SpeakerArr::kStereo), control_voltage],
    );
    let mut wrapper = load(&state, COMBINED_CID);

    let ports = wrapper
        .audio_ports()
        .expect("the activated component answers");
    let summary: Vec<_> = ports
        .iter()
        .take(3)
        .map(|port| {
            let identity = port.availability.as_ref().expect("usable VST3 port");
            assert!(matches!(identity, AudioPortIdentity::Vst3Live(_)));
            (
                port.direction,
                port.role.unwrap(),
                port.channels.unwrap(),
                port.connection,
            )
        })
        .collect();
    use AudioPortConnection::{Disconnected, Programme};
    use AudioPortDirection::{Input, Output};
    use AudioPortRole::{Auxiliary, Main};
    assert_eq!(
        summary,
        [
            (Input, Main, 2, Programme),
            (Input, Auxiliary, 1, Disconnected),
            (Output, Main, 2, Programme),
        ]
    );
    assert_eq!(ports[1].name.as_deref(), Some("Detector"));
    assert_ne!(
        ports[0].availability.as_ref().unwrap(),
        ports[1].availability.as_ref().unwrap(),
    );
    assert_eq!(ports.len(), 4);
    assert_eq!(
        ports[3].availability,
        Err(AudioPortUnavailable::UnsupportedLayout)
    );

    render(&mut wrapper, 1.0, 8);

    assert_eq!(state.observed_inputs(), vec![fed(2), unfed(1)]);
    assert_eq!(state.observed_outputs(), vec![fed(2), unfed(1)]);
}

#[test]
fn a_nonfirst_vst3_programme_binding_delivers_distinct_pcm() {
    use crate::traits::AudioPortConnection::{Disconnected, Programme};

    let state = FakeState::with_buses(
        vec![
            FakeBus::aux(SpeakerArr::kMono),
            FakeBus::main(SpeakerArr::kStereo),
        ],
        vec![
            FakeBus::aux(SpeakerArr::kMono),
            FakeBus::main(SpeakerArr::kStereo),
        ],
    );
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_parameter(GAIN_PARAM, 0.5);
    let left = [0.75, 0.0, -0.5, 0.0];
    let right = [-0.25, 0.5, 0.0, -0.75];
    let mut out_left = [STALE_SAMPLE; 4];
    let mut out_right = [STALE_SAMPLE; 4];
    wrapper.process(
        &[&left, &right],
        &mut [&mut out_left, &mut out_right],
        left.len(),
    );

    assert_eq!(out_left, [0.375, 0.0, -0.25, 0.0], "programme return L");
    assert_eq!(out_right, [-0.125, 0.25, 0.0, -0.375], "programme return R");
    assert_eq!(state.observed_inputs(), vec![unfed(1), fed(2)]);
    assert_eq!(state.observed_outputs(), vec![unfed(1), fed(2)]);
    assert!(!state.active_null_buffer_violation.load(Ordering::Acquire));

    let ports = wrapper.audio_ports().expect("stable active ports");
    assert_eq!(
        ports.iter().map(|port| port.connection).collect::<Vec<_>>(),
        [Disconnected, Programme, Disconnected, Programme],
    );
    assert!(ports.iter().all(|port| port.availability.is_ok()));
}

#[test]
fn an_unreadable_vst3_programme_descriptor_retains_legacy_pcm() {
    use crate::traits::{AudioPortConnection::LegacyProgramme, AudioPortUnavailable};

    let state = FakeState::with_buses(
        vec![FakeBus::undescribed(SpeakerArr::kStereo)],
        vec![FakeBus::undescribed(SpeakerArr::kStereo)],
    );
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_parameter(GAIN_PARAM, 0.5);
    assert_eq!(render(&mut wrapper, -0.75, 4), [-0.375; 4]);
    assert_eq!(state.observed_inputs(), vec![fed(2)]);
    assert_eq!(state.observed_outputs(), vec![fed(2)]);

    let ports = wrapper
        .audio_ports()
        .expect("layout count remains readable");
    assert_eq!(ports.len(), 2);
    for port in ports {
        assert_eq!(
            port.availability,
            Err(AudioPortUnavailable::UnreadableMetadata)
        );
        assert_eq!(port.connection, LegacyProgramme);
    }
}

/// Stating the host's own width on the main pair is the whole reason
/// `setBusArrangements` is called: a surround-capable plugin left on its
/// shipped default runs a bus the engine's slots cannot fill.
#[test]
fn a_surround_capable_plugin_that_accepts_stereo_runs_stereo() {
    let state = FakeState::with_buses(
        vec![FakeBus::main(SIX_CHANNELS)],
        vec![FakeBus::main(SIX_CHANNELS)],
    );
    let mut wrapper = load(&state, COMBINED_CID);

    let ports = wrapper.audio_ports().expect("negotiated main ports");
    assert_eq!(ports.len(), 2);
    for port in ports {
        assert_eq!(
            port.channels,
            Some(2),
            "the six-channel declaration negotiated stereo"
        );
        assert!(port.availability.is_ok());
    }
    render(&mut wrapper, 1.0, 8);

    assert!(
        state.arrangement_requests.load(Ordering::Acquire) > 0,
        "the host never stated an arrangement, so the plugin kept its own"
    );
    assert_eq!(state.observed_inputs(), vec![fed(2)]);
    assert_eq!(state.observed_outputs(), vec![fed(2)]);
}

/// A plugin that will not leave its surround main bus has nowhere for the host's
/// two channels to go. Refusing it at load is the only honest outcome: handing
/// it two pointers while telling it six channels is a read into memory this host
/// never allocated.
#[test]
fn a_plugin_that_refuses_every_arrangement_the_host_can_feed_is_refused_at_load() {
    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![FakeBus::main(SIX_CHANNELS)],
    );
    state.refuses_arrangements.store(true, Ordering::Release);

    let error = try_load(&state, COMBINED_CID)
        .err()
        .expect("six output channels cannot be fed");

    assert!(
        matches!(
            &error,
            Vst3Error::BusLayout(BusLayoutError::UnfeedableMainBus { name, channels: 6, .. })
                if name == "Fake Plugin"
        ),
        "{error}"
    );
    assert_eq!(
        error.to_string(),
        "[VST3] 'Fake Plugin' refused every main audio bus arrangement this host can feed: \
         its main output bus runs 6 channels, and the host carries mono or stereo"
    );
    assert!(
        state.arrangement_requests.load(Ordering::Acquire) > 0,
        "the host refused the plugin without ever offering it a width"
    );
}

/// A plugin that declares a second `kMain` bus wider than the host's stereo
/// scratch must keep only its first `kMain` bus as main: the second bus stays
/// unmapped and flagged silent, even when the plugin refuses arrangement changes,
/// so the audio thread never points a 6-channel bus at the 2-pointer stack array.
#[test]
fn a_second_surround_main_bus_is_unfed_and_flagged_silent() {
    for refuses_arrangements in [true, false] {
        let state = FakeState::with_buses(
            vec![
                FakeBus::main(SpeakerArr::kStereo),
                FakeBus::main(SIX_CHANNELS),
            ],
            vec![
                FakeBus::main(SpeakerArr::kStereo),
                FakeBus::main(SIX_CHANNELS),
            ],
        );
        state
            .refuses_arrangements
            .store(refuses_arrangements, Ordering::Release);
        let mut wrapper = load(&state, COMBINED_CID);

        render(&mut wrapper, 1.0, 8);

        assert_eq!(
            wrapper.bus_layout.inputs,
            vec![
                BusGeometry {
                    channels: 2,
                    is_main: true,
                    default_active: true,
                    channels_known: true,
                },
                BusGeometry {
                    channels: 6,
                    is_main: false,
                    default_active: true,
                    channels_known: true,
                },
            ],
            "refuses_arrangements={refuses_arrangements}"
        );
        assert_eq!(
            wrapper.bus_layout.outputs,
            vec![
                BusGeometry {
                    channels: 2,
                    is_main: true,
                    default_active: true,
                    channels_known: true,
                },
                BusGeometry {
                    channels: 6,
                    is_main: false,
                    default_active: true,
                    channels_known: true,
                },
            ],
            "refuses_arrangements={refuses_arrangements}"
        );
        assert_eq!(
            state.observed_inputs(),
            vec![fed(2), unfed(6)],
            "refuses_arrangements={refuses_arrangements}"
        );
        assert_eq!(
            state.observed_outputs(),
            vec![fed(2), unfed(6)],
            "refuses_arrangements={refuses_arrangements}"
        );
        assert_eq!(
            state.active_buses(BusDirections_::kInput as int32),
            vec![true, false],
            "refuses_arrangements={refuses_arrangements}"
        );
        assert_eq!(
            state.active_buses(BusDirections_::kOutput as int32),
            vec![true, false],
            "refuses_arrangements={refuses_arrangements}"
        );
        assert_eq!(
            state.audio_bus_activations(),
            vec![
                (BusDirections_::kInput as int32, 0, true),
                (BusDirections_::kInput as int32, 1, false),
                (BusDirections_::kOutput as int32, 0, true),
                (BusDirections_::kOutput as int32, 1, false),
            ],
            "refuses_arrangements={refuses_arrangements}"
        );
        assert!(
            !state.active_null_buffer_violation.load(Ordering::Acquire),
            "an active bus with channels > 0 received a null channelBuffers32 pointer \
             (refuses_arrangements={refuses_arrangements})"
        );
    }
}

/// A plugin that declares two stereo `kMain` output buses gets the host's output
/// scratch only on bus zero; bus one is explicitly deactivated so a compliant
/// plugin with `kDefaultActive` outputs never writes through a null pointer or
/// aliases the main output scratch.
#[test]
fn a_second_stereo_main_output_bus_does_not_alias_output_scratch() {
    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ],
    );
    let mut wrapper = load(&state, COMBINED_CID);

    render(&mut wrapper, 1.0, 8);

    assert_eq!(
        wrapper.bus_layout.outputs,
        vec![
            BusGeometry {
                channels: 2,
                is_main: true,
                default_active: true,
                channels_known: true,
            },
            BusGeometry {
                channels: 2,
                is_main: false,
                default_active: true,
                channels_known: true,
            },
        ]
    );
    assert_eq!(state.observed_inputs(), vec![fed(2)]);
    assert_eq!(state.observed_outputs(), vec![fed(2), unfed(2)]);
    assert_eq!(
        state.active_buses(BusDirections_::kOutput as int32),
        vec![true, false]
    );
    assert_eq!(
        state.audio_bus_activations(),
        vec![
            (BusDirections_::kInput as int32, 0, true),
            (BusDirections_::kOutput as int32, 0, true),
            (BusDirections_::kOutput as int32, 1, false),
        ]
    );
    assert!(
        !state.active_null_buffer_violation.load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );
}

#[test]
fn detector_activation_rejects_a_descriptor_changed_by_set_active() {
    let state = FakeState::with_buses(
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kMono),
        ],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    let mut wrapper = load(&state, COMBINED_CID);
    let Ok(AudioPortIdentity::Vst3Live(original)) =
        wrapper.audio_ports().expect("settled layout")[1].availability
    else {
        panic!("the original mono auxiliary input has a live identity");
    };

    state
        .widen_detector_during_activation
        .store(true, Ordering::Release);
    let result = wrapper.prepare_detector_input(original);
    assert!(matches!(
        result,
        Err(Vst3Error::DetectorSetupRefused { .. })
    ));
    let inputs = state.active_buses(BusDirections_::kInput as int32);
    assert_eq!(inputs, [true, false], "recovery preserves programme only");
    assert!(wrapper.is_activated());
    assert_eq!(
        wrapper.audio_ports().expect("renegotiated layout")[1].channels,
        Some(2)
    );
    assert!(wrapper.prepare_detector_input(original).unwrap().is_none());
    assert_eq!(render(&mut wrapper, 0.25, 8), vec![0.25; 8]);
    assert!(!state.active_null_buffer_violation.load(Ordering::Acquire));
}

/// Bus activation must drive `activateBus` strictly from the frozen `BusLayout`
/// negotiated by `negotiate_bus_layout`. A component that only reorders its
/// descriptors in `setBusArrangements` makes the changed descriptions
/// unavailable while activation still follows the frozen mapping.
#[test]
fn audio_bus_activation_follows_the_frozen_layout_when_bus_info_changes_after_negotiation() {
    let state = FakeState::with_buses(
        vec![
            FakeBus::aux(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ],
        vec![
            FakeBus::aux(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ],
    );
    let reordered = vec![
        FakeBus::main(SpeakerArr::kStereo),
        FakeBus::aux(SpeakerArr::kStereo),
    ];
    *state
        .buses_after_arrangements
        .lock()
        .expect("bus mutation mutex") = Some(FakeBuses {
        inputs: reordered.clone(),
        outputs: reordered,
    });
    let mut wrapper = load(&state, COMBINED_CID);

    assert_eq!(
        wrapper.audio_ports(),
        Err(AudioPortLayoutUnavailable::ChangedDuringNegotiation {
            legacy_programme: crate::traits::LegacyProgramme {
                input_channels: 2,
                output_channels: 2,
            },
        }),
    );
    render(&mut wrapper, 1.0, 8);

    let expected_frozen = vec![
        BusGeometry {
            channels: 2,
            is_main: false,
            default_active: false,
            channels_known: true,
        },
        BusGeometry {
            channels: 2,
            is_main: true,
            default_active: true,
            channels_known: true,
        },
    ];
    assert_eq!(wrapper.bus_layout.inputs, expected_frozen);
    assert_eq!(wrapper.bus_layout.outputs, expected_frozen);
    assert_eq!(
        state.audio_bus_activations(),
        vec![
            (BusDirections_::kInput as int32, 0, false),
            (BusDirections_::kInput as int32, 1, true),
            (BusDirections_::kOutput as int32, 0, false),
            (BusDirections_::kOutput as int32, 1, true),
        ]
    );
    assert_eq!(state.observed_inputs(), vec![unfed(2), fed(2)]);
    assert_eq!(state.observed_outputs(), vec![unfed(2), fed(2)]);
    assert!(
        !state.active_null_buffer_violation.load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );
}

/// `setBusArrangements` may change the component's audio bus count, not only
/// reorder its rows. The host froze its row table from the declared count
/// before the call, so a changed count would leave ProcessData short of the
/// buses the component now reports, or activation calling `activateBus` on
/// rows the component no longer has. Load refuses before any activation or
/// processing setup, whether or not the plugin accepted the arrangements.
#[test]
fn audio_bus_count_changes_after_arrangement_negotiation_are_refused() {
    let main = || vec![FakeBus::main(SpeakerArr::kStereo)];
    let main_and_aux = || {
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kMono),
        ]
    };
    let reordered_two = || {
        vec![
            FakeBus::aux(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ]
    };
    let reordered_three = || {
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ]
    };
    let cases = [
        (
            "outputs grow 1 to 2",
            main(),
            main(),
            main(),
            main_and_aux(),
            BusDirection::Output,
            1,
            2,
        ),
        (
            "outputs shrink 2 to 1",
            main(),
            main_and_aux(),
            main(),
            main(),
            BusDirection::Output,
            2,
            1,
        ),
        (
            "inputs grow 1 to 2",
            main(),
            main(),
            main_and_aux(),
            main(),
            BusDirection::Input,
            1,
            2,
        ),
        (
            "inputs shrink 2 to 1",
            main_and_aux(),
            main(),
            main(),
            main(),
            BusDirection::Input,
            2,
            1,
        ),
        (
            "both directions grow 2 to 3",
            reordered_two(),
            reordered_two(),
            reordered_three(),
            reordered_three(),
            BusDirection::Input,
            2,
            3,
        ),
    ];

    for refuses_arrangements in [false, true] {
        for (
            label,
            inputs,
            outputs,
            settled_inputs,
            settled_outputs,
            direction,
            declared,
            settled,
        ) in &cases
        {
            let state = FakeState::with_buses(inputs.clone(), outputs.clone());
            state
                .refuses_arrangements
                .store(refuses_arrangements, Ordering::Release);
            *state
                .buses_after_arrangements
                .lock()
                .expect("bus mutation mutex") = Some(FakeBuses {
                inputs: settled_inputs.clone(),
                outputs: settled_outputs.clone(),
            });

            let error = try_load(&state, COMBINED_CID).err().unwrap_or_else(|| {
                panic!(
                    "{label} (refuses_arrangements={refuses_arrangements}): \
                     load must refuse a changed bus count"
                )
            });
            assert!(
                matches!(
                    &error,
                    Vst3Error::BusLayout(BusLayoutError::ChangedAudioBusCount {
                        name,
                        direction: got_direction,
                        declared: got_declared,
                        settled: got_settled,
                    }) if name == "Fake Plugin"
                        && got_direction == direction
                        && got_declared == declared
                        && got_settled == settled
                ),
                "{label} (refuses_arrangements={refuses_arrangements}): \
                 unexpected error: {error}"
            );
            assert!(
                state.audio_bus_activations().is_empty(),
                "{label} (refuses_arrangements={refuses_arrangements}): \
                 activateBus must not run after a count change"
            );
            assert_eq!(
                state.setup_calls.load(Ordering::Acquire),
                0,
                "{label} (refuses_arrangements={refuses_arrangements})"
            );
            assert_eq!(
                state.set_active_calls.load(Ordering::Acquire),
                0,
                "{label} (refuses_arrangements={refuses_arrangements})"
            );
        }
    }
}

/// When a secondary bus starts active by default — either because the plugin
/// marked it `kMain` or set `kDefaultActive` on a `kAux` bus — and refuses
/// `activateBus(..., 0)`, loading must fail before activation rather than
/// handing an active output bus a null `channelBuffers32` pointer on the audio
/// thread.
#[test]
fn a_default_active_secondary_bus_that_refuses_deactivation_is_refused_at_load() {
    let cases = [
        (
            "multi-kMain kResultFalse",
            FakeBus::main(SpeakerArr::kStereo),
            kResultFalse,
        ),
        (
            "multi-kMain kNotImplemented",
            FakeBus::main(SpeakerArr::kStereo),
            kNotImplemented,
        ),
        (
            "default-active kAux kResultFalse",
            FakeBus::default_active_aux(SpeakerArr::kStereo),
            kResultFalse,
        ),
    ];

    for (label, secondary_output, refusal) in cases {
        let state = FakeState::with_buses(
            vec![FakeBus::main(SpeakerArr::kStereo)],
            vec![FakeBus::main(SpeakerArr::kStereo), secondary_output],
        );
        state.activate_bus_result.store(refusal, Ordering::Release);

        let error = try_load(&state, COMBINED_CID)
            .err()
            .unwrap_or_else(|| panic!("{label}: plugin should be refused at load"));
        assert!(
            matches!(
                &error,
                Vst3Error::BusLayout(BusLayoutError::UnstoppableSecondaryBus {
                    name,
                    direction: BusDirection::Output,
                    bus_index: 1,
                    channels: 2,
                }) if name == "Fake Plugin"
            ),
            "{label}: unexpected error: {error}"
        );
        assert_eq!(
            state.set_active_calls.load(Ordering::Acquire),
            0,
            "{label}: component.setActive(1) must not run after bus deactivation refusal (err={error})"
        );
    }
}

/// Plugins with an already-inactive `kAux` sidechain whose `activateBus`
/// returns `kNotImplemented` must still load and render cleanly without
/// regressing.
#[test]
fn an_inactive_aux_bus_still_loads_when_activate_bus_returns_not_implemented() {
    let state = FakeState::with_buses(
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kMono),
        ],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    state
        .activate_bus_result
        .store(kNotImplemented, Ordering::Release);

    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    assert_eq!(state.observed_inputs(), vec![fed(2), unfed(1)]);
    assert_eq!(state.observed_outputs(), vec![fed(2)]);
    assert!(
        !state.active_null_buffer_violation.load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );
}

/// A secondary output bus whose `getBusInfo` fails or reports an unknown
/// `busType`, while `getBusArrangement` still reports `channels > 0`, must fail
/// closed as default-active: if `activateBus(..., 0)` refuses deactivation,
/// loading fails with `UnstoppableSecondaryBus` before `setActive(1)`; if
/// deactivation succeeds, bus 1 is deactivated and loading succeeds cleanly.
#[test]
fn an_undescribed_or_unknown_type_secondary_bus_fails_closed_on_deactivation() {
    use crate::traits::AudioPortUnavailable;

    let cases = [
        (
            "getBusInfo fails",
            FakeBus::undescribed(SpeakerArr::kStereo),
            AudioPortUnavailable::UnreadableMetadata,
        ),
        (
            "unknown busType",
            FakeBus::unknown_type(SpeakerArr::kStereo, 99),
            AudioPortUnavailable::UnsupportedLayout,
        ),
    ];

    for (label, secondary_output, reason) in cases {
        let refusing = FakeState::with_buses(
            vec![FakeBus::main(SpeakerArr::kStereo)],
            vec![FakeBus::main(SpeakerArr::kStereo), secondary_output],
        );
        refusing
            .activate_bus_result
            .store(kResultFalse, Ordering::Release);

        let error = try_load(&refusing, COMBINED_CID)
            .err()
            .unwrap_or_else(|| panic!("{label}: refusing deactivation should refuse load"));
        assert!(
            matches!(
                &error,
                Vst3Error::BusLayout(BusLayoutError::UnstoppableSecondaryBus {
                    name,
                    direction: BusDirection::Output,
                    bus_index: 1,
                    channels: 2,
                }) if name == "Fake Plugin"
            ),
            "{label}: unexpected error: {error}"
        );
        assert_eq!(
            refusing.set_active_calls.load(Ordering::Acquire),
            0,
            "{label}: component.setActive(1) must not run after bus deactivation refusal"
        );

        let accepting = FakeState::with_buses(
            vec![FakeBus::main(SpeakerArr::kStereo)],
            vec![FakeBus::main(SpeakerArr::kStereo), secondary_output],
        );
        let mut wrapper = load(&accepting, COMBINED_CID);
        let ports = wrapper
            .audio_ports()
            .expect("the component's other ports were readable");
        assert_eq!(ports.len(), 3);
        assert_eq!(ports[2].channels, Some(2));
        assert_eq!(ports[2].availability, Err(reason), "{label}");
        render(&mut wrapper, 1.0, 8);

        assert_eq!(
            accepting.audio_bus_activations(),
            vec![
                (BusDirections_::kInput as int32, 0, true),
                (BusDirections_::kOutput as int32, 0, true),
                (BusDirections_::kOutput as int32, 1, false),
            ],
            "{label}: bus 1 must be explicitly deactivated"
        );
        assert_eq!(
            accepting.active_buses(BusDirections_::kOutput as int32),
            vec![true, false],
            "{label}"
        );
        assert_eq!(accepting.observed_outputs(), vec![fed(2), unfed(2)]);
        assert!(
            !accepting
                .active_null_buffer_violation
                .load(Ordering::Acquire),
            "{label}: an active bus with channels > 0 received a null channelBuffers32 pointer"
        );
    }
}

/// VST3 `setActive(0)` does not reset per-bus activation state. If output bus 0
/// was activated as `kMain` on initial load and a subsequent `kIoChanged` swaps
/// outputs to `[kAux(stereo, flags=0), kMain(stereo)]`, refusing to deactivate
/// bus 0 must fail `apply_component_restart()` with `UnstoppableSecondaryBus`
/// and leave the wrapper inactive rather than running `process` with an active
/// null bus.
#[test]
fn a_previously_activated_bus_that_becomes_aux_after_io_changed_must_deactivate() {
    let _service = service_change_hint_test_guard();
    use crate::traits::{AudioPortConnection, AudioPortDirection, AudioPortLayoutUnavailable};
    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    // After `kIoChanged`, bus 0 becomes `kAux` with `flags = 0`, yet stays
    // active from the initial `activateBus(Output, 0, 1)`.
    let mut still_active_aux = FakeBus::aux(SpeakerArr::kStereo);
    still_active_aux.active = true;
    state.buses.lock().expect("bus mutex").outputs =
        vec![still_active_aux, FakeBus::main(SpeakerArr::kStereo)];
    state
        .activate_bus_result
        .store(kResultFalse, Ordering::Release);
    state.request_io_changed();

    let error = wrapper
        .apply_component_restart()
        .expect_err("refusing to deactivate previously activated bus 0 must fail restart");
    assert!(
        matches!(
            &error,
            Vst3Error::BusLayout(BusLayoutError::UnstoppableSecondaryBus {
                name,
                direction: BusDirection::Output,
                bus_index: 0,
                channels: 2,
            }) if name == "Fake Plugin"
        ),
        "unexpected error: {error}"
    );
    assert!(
        !wrapper.activated,
        "wrapper must stay inactive after restart refusal"
    );
    assert_eq!(
        wrapper.audio_ports(),
        Err(AudioPortLayoutUnavailable::Inactive)
    );
    render(&mut wrapper, 1.0, 8);
    assert!(
        !state.active_null_buffer_violation.load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );

    // Positive control: when deactivation succeeds, restart adopts bus 1 cleanly.
    let ok_state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    let mut ok_wrapper = load(&ok_state, COMBINED_CID);
    let original_output = ok_wrapper
        .audio_ports()
        .unwrap()
        .iter()
        .find(|port| port.direction == AudioPortDirection::Output)
        .unwrap()
        .availability
        .as_ref()
        .unwrap()
        .clone();
    render(&mut ok_wrapper, 1.0, 8);

    ok_state.buses.lock().expect("bus mutex").outputs =
        vec![still_active_aux, FakeBus::main(SpeakerArr::kStereo)];
    ok_state.request_io_changed();

    assert_eq!(ok_wrapper.apply_component_restart().ok(), Some(true));
    assert!(ok_wrapper.activated);
    let output_ports: Vec<_> = ok_wrapper
        .audio_ports()
        .unwrap()
        .iter()
        .filter(|port| port.direction == AudioPortDirection::Output)
        .collect();
    assert!(output_ports
        .iter()
        .all(|port| port.availability.as_ref().unwrap() != &original_output));
    assert_eq!(
        output_ports[0].connection,
        AudioPortConnection::Disconnected
    );
    assert_eq!(output_ports[1].connection, AudioPortConnection::Programme);
    render(&mut ok_wrapper, 1.0, 8);
    assert_eq!(
        ok_state.active_buses(BusDirections_::kOutput as int32),
        vec![false, true]
    );
    assert_eq!(ok_state.observed_outputs(), vec![unfed(2), fed(2)]);
    assert!(
        !ok_state
            .active_null_buffer_violation
            .load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );
}

/// Oversized multi-byte plugin names must not make a layout refusal line
/// unbounded, and normal-length names must pass through intact. Both
/// `take_service_change` and `take_layout_refusal_report` share the bound and
/// preserve the trailing block-handling suffix on valid UTF-8 boundaries.
#[test]
fn a_layout_refusal_with_an_oversized_plugin_name_is_bounded() {
    let trigger_unstoppable_bus_refusal = |plugin_name: &str| {
        let state = FakeState::with_buses(
            vec![FakeBus::main(SpeakerArr::kStereo)],
            vec![FakeBus::main(SpeakerArr::kStereo)],
        );
        let instance = Vst3Instance::create(
            None,
            &factory_for(&state),
            Vst3HostContext::new(),
            &COMBINED_CID,
            plugin_name,
        )
        .expect("the fake plugin instantiates");
        let mut wrapper = Vst3Wrapper::activated(instance, COMBINED_CID, 48_000.0)
            .expect("the fake plugin activates");
        render(&mut wrapper, 1.0, 8);

        let mut still_active_aux = FakeBus::aux(SpeakerArr::kStereo);
        still_active_aux.active = true;
        state.buses.lock().expect("bus mutex").outputs =
            vec![still_active_aux, FakeBus::main(SpeakerArr::kStereo)];
        state
            .activate_bus_result
            .store(kResultFalse, Ordering::Release);
        state.request_io_changed();

        wrapper
            .apply_component_restart()
            .expect_err("refusing to deactivate previously activated bus 0 must fail restart");
        wrapper
    };

    let oversized_name = "é".repeat(300);
    let mut oversized_wrapper = trigger_unstoppable_bus_refusal(&oversized_name);
    let expected_suffix = "; its blocks pass through unprocessed";

    match oversized_wrapper.take_service_change() {
        Some(crate::traits::ServiceChange::OutOfService { reason }) => {
            assert!(
                reason.len() <= MAX_LAYOUT_REFUSAL_LINE_BYTES,
                "service change reason length {} exceeds {}",
                reason.len(),
                MAX_LAYOUT_REFUSAL_LINE_BYTES
            );
            assert!(
                reason.ends_with(expected_suffix),
                "service change reason lost its suffix: {reason}"
            );
            assert!(
                reason.contains("..."),
                "oversized service change reason was not truncated with ellipsis: {reason}"
            );
        }
        other => panic!("expected OutOfService, got {other:?}"),
    }

    let report = oversized_wrapper
        .take_layout_refusal_report()
        .expect("expected a layout refusal report");
    assert!(
        report.len() <= MAX_LAYOUT_REFUSAL_LINE_BYTES,
        "layout refusal report length {} exceeds {}",
        report.len(),
        MAX_LAYOUT_REFUSAL_LINE_BYTES
    );
    assert!(
        report.ends_with(expected_suffix),
        "layout refusal report lost its suffix: {report}"
    );
    assert!(
        report.contains("..."),
        "oversized layout refusal report was not truncated with ellipsis: {report}"
    );

    let mut normal_wrapper = trigger_unstoppable_bus_refusal("Fake Plugin");
    match normal_wrapper.take_service_change() {
        Some(crate::traits::ServiceChange::OutOfService { reason }) => {
            assert!(
                !reason.contains("..."),
                "normal-length name should not be truncated: {reason}"
            );
            assert!(
                reason.contains("Fake Plugin"),
                "normal-length name should be preserved: {reason}"
            );
            assert!(
                reason.ends_with(expected_suffix),
                "normal-length reason should keep its suffix: {reason}"
            );
        }
        other => panic!("expected OutOfService for normal plugin, got {other:?}"),
    }
}

/// When a secondary bus fails BOTH `getBusInfo` and `getBusArrangement`, its
/// channel width is unknown (not confirmed empty), so refusing
/// `activateBus(..., 0)` must still fail closed with `UnstoppableSecondaryBus`
/// before `setActive(1)`, while confirmed zero-channel buses remain accepted.
#[test]
fn a_secondary_bus_failing_both_bus_info_and_arrangement_fails_closed_on_deactivation() {
    let refusing = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::undescribed_and_unarranged(),
        ],
    );
    refusing
        .activate_bus_result
        .store(kResultFalse, Ordering::Release);

    let error = try_load(&refusing, COMBINED_CID)
        .err()
        .expect("unknown-width secondary bus refusing deactivation must refuse load");
    assert!(
        matches!(
            &error,
            Vst3Error::BusLayout(BusLayoutError::UnstoppableSecondaryBus {
                name,
                direction: BusDirection::Output,
                bus_index: 1,
                channels: 0,
            }) if name == "Fake Plugin"
        ),
        "unexpected error: {error}"
    );
    assert_eq!(
        refusing.set_active_calls.load(Ordering::Acquire),
        0,
        "component.setActive(1) must not run after bus deactivation refusal"
    );

    // Successful deactivation still cannot supply the missing ABI width.
    let accepting = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::undescribed_and_unarranged(),
        ],
    );
    let error = try_load(&accepting, COMBINED_CID)
        .err()
        .expect("a deactivated row still requires a known width");
    assert!(matches!(
        error,
        Vst3Error::BusLayout(BusLayoutError::UnknownAudioBusWidth {
            direction: BusDirection::Output,
            bus_index: 1,
            ..
        })
    ));
    assert_eq!(accepting.setup_calls.load(Ordering::Acquire), 0);
    assert_eq!(accepting.set_active_calls.load(Ordering::Acquire), 0);
    assert_eq!(
        accepting.audio_bus_activations(),
        vec![
            (BusDirections_::kInput as int32, 0, true),
            (BusDirections_::kOutput as int32, 0, true),
            (BusDirections_::kOutput as int32, 1, false),
        ]
    );
    assert_eq!(
        accepting.active_buses(BusDirections_::kOutput as int32),
        vec![true, false]
    );

    // Confirmed 0-channel secondary bus still loads when activateBus returns kNotImplemented.
    let confirmed_empty = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kEmpty),
        ],
    );
    confirmed_empty
        .activate_bus_result
        .store(kNotImplemented, Ordering::Release);
    let mut empty_wrapper = load(&confirmed_empty, COMBINED_CID);
    render(&mut empty_wrapper, 1.0, 8);
    assert_eq!(confirmed_empty.observed_outputs(), vec![fed(2), unfed(0)]);
}

#[test]
fn fallback_bus_width_is_read_after_arrangement_negotiation() {
    let buses = |aux| {
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus {
                arrangement_result: kNotImplemented,
                ..FakeBus::aux(aux)
            },
        ]
    };
    let state = FakeState::with_buses(buses(SIX_CHANNELS), buses(SpeakerArr::kMono));
    state.refuses_arrangements.store(true, Ordering::Release);
    *state
        .buses_after_arrangements
        .lock()
        .expect("bus mutation mutex") = Some(FakeBuses {
        inputs: buses(SpeakerArr::kMono),
        outputs: buses(SIX_CHANNELS),
    });

    let mut wrapper = load(&state, COMBINED_CID);
    {
        let settled = state.buses.lock().expect("bus mutex");
        assert_eq!(settled.inputs[1].channels(), 1);
        assert_eq!(settled.outputs[1].channels(), 6);
    }
    render(&mut wrapper, 0.25, 8);
    assert_eq!(state.observed_outputs(), [fed(2), unfed(6)]);
    assert_eq!(state.observed_inputs(), [fed(2), unfed(1)]);
}

#[test]
fn a_pre_negotiation_width_cannot_replace_missing_settled_metadata() {
    let inputs = vec![FakeBus::main(SpeakerArr::kStereo)];
    let main = FakeBus::main(SpeakerArr::kStereo);
    let aux = FakeBus {
        arrangement_result: kNotImplemented,
        ..FakeBus::aux(SpeakerArr::kMono)
    };
    let state = FakeState::with_buses(inputs.clone(), vec![main, aux]);
    state.refuses_arrangements.store(true, Ordering::Release);
    *state
        .buses_after_arrangements
        .lock()
        .expect("bus mutation mutex") = Some(FakeBuses {
        inputs,
        outputs: vec![
            main,
            FakeBus {
                describe_result: kNotImplemented,
                ..aux
            },
        ],
    });

    let error = try_load(&state, COMBINED_CID)
        .err()
        .expect("the settled bus must report a width");
    assert!(matches!(
        error,
        Vst3Error::BusLayout(BusLayoutError::UnknownAudioBusWidth {
            direction: BusDirection::Output,
            bus_index: 1,
            ..
        })
    ));
    assert_eq!(state.setup_calls.load(Ordering::Acquire), 0);
    assert_eq!(state.set_active_calls.load(Ordering::Acquire), 0);
}

#[test]
fn inactive_bus_width_uses_the_accepted_arrangement_or_a_bounded_raw_count() {
    for (raw, arrangement, arrangement_result, expected) in [
        (64, SpeakerArrangement::MAX, kResultFalse, 64),
        (65, SIX_CHANNELS, kResultOk, 6),
    ] {
        let state = FakeState::with_buses(
            vec![FakeBus::main(SpeakerArr::kStereo)],
            vec![
                FakeBus::main(SpeakerArr::kStereo),
                FakeBus {
                    reported_channels: Some(raw),
                    arrangement_result,
                    ..FakeBus::aux(arrangement)
                },
            ],
        );
        state.refuses_arrangements.store(true, Ordering::Release);
        let mut wrapper = load(&state, COMBINED_CID);
        render(&mut wrapper, 0.25, 8);
        let observed = state.observed_outputs();
        assert_eq!(observed, vec![fed(2), unfed(expected)]);
        if expected == 64 {
            assert_eq!(observed[1].silence_flags, u64::MAX);
        }
    }

    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus {
                reported_channels: Some(65),
                arrangement_result: kResultFalse,
                ..FakeBus::aux(SpeakerArrangement::MAX)
            },
        ],
    );
    let error = try_load(&state, COMBINED_CID)
        .err()
        .expect("the host cannot describe a 65-channel inactive row");
    assert!(matches!(
        error,
        Vst3Error::BusLayout(BusLayoutError::UnrepresentableAudioBusWidth {
            direction: BusDirection::Output,
            bus_index: 1,
            channels: 65,
            ..
        })
    ));
    assert_eq!(state.setup_calls.load(Ordering::Acquire), 0);
    assert_eq!(state.set_active_calls.load(Ordering::Acquire), 0);
}

#[test]
fn an_audio_bus_count_above_64_is_refused_before_processing_setup() {
    let outputs = |count| {
        let mut buses = vec![FakeBus::aux(SpeakerArr::kMono); count];
        buses[0] = FakeBus::main(SpeakerArr::kStereo);
        buses
    };
    let state = FakeState::with_buses(vec![FakeBus::main(SpeakerArr::kStereo)], outputs(64));
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 0.25, 8);
    let observed = state.observed_outputs();
    assert_eq!(observed.len(), 64);
    assert_eq!(observed[0], fed(2));
    assert!(observed[1..].iter().all(|row| *row == unfed(1)));

    let too_many = FakeState::with_buses(vec![FakeBus::main(SpeakerArr::kStereo)], outputs(65));
    let changed = FakeState::with_buses(vec![FakeBus::main(SpeakerArr::kStereo)], outputs(64));
    *changed
        .buses_after_arrangements
        .lock()
        .expect("bus mutation mutex") = Some(FakeBuses {
        inputs: vec![FakeBus::main(SpeakerArr::kStereo)],
        outputs: outputs(65),
    });
    for state in [too_many, changed] {
        let error = try_load(&state, COMBINED_CID)
            .err()
            .expect("the host must refuse instead of truncating to 64 rows");
        assert!(matches!(
            error,
            Vst3Error::BusLayout(BusLayoutError::InvalidAudioBusCount {
                direction: BusDirection::Output,
                count: 65,
                ..
            })
        ));
        assert_eq!(state.setup_calls.load(Ordering::Acquire), 0);
        assert_eq!(state.set_active_calls.load(Ordering::Acquire), 0);
    }
}

/// A confirmed 0-channel `kMain` secondary output bus whose deactivation
/// returns `kNotImplemented` is tolerated while empty, yet remains active in
/// the plugin. If a subsequent `kIoChanged` widens it to a 2-channel `kAux`
/// (`flags = 0`) while still active, `apply_component_restart()` must require
/// deactivation and refuse if `activateBus(..., 0)` fails.
#[test]
fn a_zero_channel_default_active_bus_that_widens_to_aux_on_io_changed_must_deactivate() {
    let _service = service_change_hint_test_guard();
    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kEmpty),
        ],
    );
    state
        .activate_bus_result
        .store(kNotImplemented, Ordering::Release);
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    // Bus 1 was never deactivated (`active: true`) and widens to stereo `kAux` (`flags = 0`).
    let mut widened_still_active_aux = FakeBus::aux(SpeakerArr::kStereo);
    widened_still_active_aux.active = true;
    state.buses.lock().expect("bus mutex").outputs =
        vec![FakeBus::main(SpeakerArr::kStereo), widened_still_active_aux];
    state.request_io_changed();

    let error = wrapper
        .apply_component_restart()
        .expect_err("widened previously default-active bus 1 refusing deactivation must fail");
    assert!(
        matches!(
            &error,
            Vst3Error::BusLayout(BusLayoutError::UnstoppableSecondaryBus {
                name,
                direction: BusDirection::Output,
                bus_index: 1,
                channels: 2,
            }) if name == "Fake Plugin"
        ),
        "unexpected error: {error}"
    );
    assert!(
        !wrapper.activated,
        "wrapper must stay inactive after restart refusal"
    );
    render(&mut wrapper, 1.0, 8);
    assert!(
        !state.active_null_buffer_violation.load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );

    // Positive control: once deactivation returns kResultOk, restart succeeds cleanly.
    state
        .activate_bus_result
        .store(kResultOk, Ordering::Release);
    state.request_io_changed();
    assert_eq!(wrapper.apply_component_restart().ok(), Some(true));
    assert!(wrapper.activated);
    render(&mut wrapper, 1.0, 8);
    assert_eq!(
        state.active_buses(BusDirections_::kOutput as int32),
        vec![true, false]
    );
    assert_eq!(state.observed_outputs(), vec![fed(2), unfed(2)]);
    assert!(
        !state.active_null_buffer_violation.load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );
}

/// When an earlier error aborts a `kIoChanged` pass before output bus 1 is
/// deactivated — either `UnfeedableMainBus` during negotiation or
/// `UnstoppableSecondaryBus` on an input bus — output bus 1's `default_active`
/// bit must already be recorded so a follow-up `kIoChanged` relabeling that
/// still-active bus to `kAux` (`flags = 0`) still requires deactivation.
#[test]
fn a_default_active_bus_skipped_by_an_earlier_restart_error_still_requires_deactivation() {
    let _service = service_change_hint_test_guard();
    // Subcase 1: `UnfeedableMainBus` on input aborts before `activate_audio_buses` runs.
    let unfeedable_case = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    let mut wrapper = load(&unfeedable_case, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    {
        let mut buses = unfeedable_case.buses.lock().expect("bus mutex");
        buses.inputs = vec![FakeBus::main(SIX_CHANNELS)];
        buses.outputs = vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ];
    }
    unfeedable_case
        .refuses_arrangements
        .store(true, Ordering::Release);
    unfeedable_case.request_io_changed();
    assert!(matches!(
        wrapper.apply_component_restart(),
        Err(Vst3Error::BusLayout(BusLayoutError::UnfeedableMainBus {
            direction: BusDirection::Input,
            channels: 6,
            ..
        }))
    ));
    assert!(!wrapper.activated);

    // Follow-up `kIoChanged`: input returns to stereo; still-active output bus 1
    // is relabeled `kAux` (`flags = 0`) and refuses deactivation.
    let mut still_active_aux = FakeBus::aux(SpeakerArr::kStereo);
    still_active_aux.active = true;
    {
        let mut buses = unfeedable_case.buses.lock().expect("bus mutex");
        buses.inputs = vec![FakeBus::main(SpeakerArr::kStereo)];
        buses.outputs = vec![FakeBus::main(SpeakerArr::kStereo), still_active_aux];
    }
    unfeedable_case
        .refuses_arrangements
        .store(false, Ordering::Release);
    unfeedable_case
        .activate_bus_result
        .store(kResultFalse, Ordering::Release);
    unfeedable_case.request_io_changed();

    let error = wrapper
        .apply_component_restart()
        .expect_err("output bus 1 from aborted negotiation pass must still require deactivation");
    assert!(
        matches!(
            &error,
            Vst3Error::BusLayout(BusLayoutError::UnstoppableSecondaryBus {
                name,
                direction: BusDirection::Output,
                bus_index: 1,
                channels: 2,
            }) if name == "Fake Plugin"
        ),
        "unexpected error: {error}"
    );
    assert!(!wrapper.activated);
    render(&mut wrapper, 1.0, 8);
    assert!(
        !unfeedable_case
            .active_null_buffer_violation
            .load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );

    // Subcase 2: `UnstoppableSecondaryBus` on input bus 1 aborts before output
    // `activate_audio_buses` runs, while output bus 1 was `default_active`.
    let input_abort_case = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    let mut wrapper = load(&input_abort_case, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    {
        let mut buses = input_abort_case.buses.lock().expect("bus mutex");
        buses.inputs = vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ];
        buses.outputs = vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ];
    }
    input_abort_case
        .activate_bus_result
        .store(kResultFalse, Ordering::Release);
    input_abort_case.request_io_changed();
    assert!(matches!(
        wrapper.apply_component_restart(),
        Err(Vst3Error::BusLayout(
            BusLayoutError::UnstoppableSecondaryBus {
                direction: BusDirection::Input,
                bus_index: 1,
                channels: 2,
                ..
            }
        ))
    ));
    assert!(!wrapper.activated);

    // Follow-up `kIoChanged`: input drops bus 1, output relabels still-active
    // bus 1 to `kAux` (`flags = 0`) and still refuses deactivation.
    {
        let mut buses = input_abort_case.buses.lock().expect("bus mutex");
        buses.inputs = vec![FakeBus::main(SpeakerArr::kStereo)];
        buses.outputs = vec![FakeBus::main(SpeakerArr::kStereo), still_active_aux];
    }
    input_abort_case.request_io_changed();

    let error = wrapper
        .apply_component_restart()
        .expect_err("output bus 1 skipped by input-bus refusal must still require deactivation");
    assert!(
        matches!(
            &error,
            Vst3Error::BusLayout(BusLayoutError::UnstoppableSecondaryBus {
                name,
                direction: BusDirection::Output,
                bus_index: 1,
                channels: 2,
            }) if name == "Fake Plugin"
        ),
        "unexpected error: {error}"
    );
    assert!(!wrapper.activated);
    render(&mut wrapper, 1.0, 8);
    assert!(
        !input_abort_case
            .active_null_buffer_violation
            .load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );
}

/// A `ChangedAudioBusCount` refusal returns before the settled rows can be
/// described, but every row the settled counts report may already be active.
/// Seed all of them so a follow-up `kIoChanged` that relabels a still-active
/// row `kAux` (`flags = 0`) still requires deactivation rather than processing
/// it with the inactive null-slot table.
#[test]
fn a_changed_bus_count_refusal_still_requires_deactivation_of_a_settled_bus() {
    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    // The first `kIoChanged` pass grows outputs 1 -> 2 inside
    // `setBusArrangements`, so the settled count is refused.
    *state
        .buses_after_arrangements
        .lock()
        .expect("bus mutation mutex") = Some(FakeBuses {
        inputs: vec![FakeBus::main(SpeakerArr::kStereo)],
        outputs: vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ],
    });
    state.request_io_changed();
    let error = wrapper
        .apply_component_restart()
        .expect_err("a changed output bus count must refuse the restart");
    assert!(
        matches!(
            &error,
            Vst3Error::BusLayout(BusLayoutError::ChangedAudioBusCount {
                direction: BusDirection::Output,
                declared: 1,
                settled: 2,
                ..
            })
        ),
        "unexpected error: {error}"
    );
    assert!(!wrapper.activated);

    // Follow-up `kIoChanged`: both outputs are declared again, and the
    // still-active output bus 1 is relabeled `kAux` (`flags = 0`) and refuses
    // deactivation.
    let mut still_active_aux = FakeBus::aux(SpeakerArr::kStereo);
    still_active_aux.active = true;
    {
        let mut buses = state.buses.lock().expect("bus mutex");
        buses.inputs = vec![FakeBus::main(SpeakerArr::kStereo)];
        buses.outputs = vec![FakeBus::main(SpeakerArr::kStereo), still_active_aux];
    }
    *state
        .buses_after_arrangements
        .lock()
        .expect("bus mutation mutex") = None;
    state
        .activate_bus_result
        .store(kResultFalse, Ordering::Release);
    state.request_io_changed();

    let error = wrapper
        .apply_component_restart()
        .expect_err("the settled active output bus 1 must still require deactivation");
    assert!(
        matches!(
            &error,
            Vst3Error::BusLayout(BusLayoutError::UnstoppableSecondaryBus {
                name,
                direction: BusDirection::Output,
                bus_index: 1,
                channels: 2,
            }) if name == "Fake Plugin"
        ),
        "unexpected error: {error}"
    );
    assert!(!wrapper.activated);
    render(&mut wrapper, 1.0, 8);
    assert!(
        !state.active_null_buffer_violation.load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );
}

/// An `InvalidAudioBusCount` refusal returns before any settled rows can be
/// described, so all 64 row bits in both directions must be seeded
/// conservatively. A follow-up `kIoChanged` that relabels a still-active row
/// `kAux` (`flags = 0`) must still require deactivation rather than processing
/// it with the inactive null-slot table.
#[test]
fn an_invalid_audio_bus_count_refusal_still_requires_deactivation_of_a_settled_bus() {
    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);

    // The first `kIoChanged` pass grows outputs 1 -> 65 inside
    // `setBusArrangements`, which is outside the host's supported bus count.
    let mut grown_outputs = vec![FakeBus::aux(SpeakerArr::kMono); 65];
    grown_outputs[0] = FakeBus::main(SpeakerArr::kStereo);
    *state
        .buses_after_arrangements
        .lock()
        .expect("bus mutation mutex") = Some(FakeBuses {
        inputs: vec![FakeBus::main(SpeakerArr::kStereo)],
        outputs: grown_outputs,
    });
    state.request_io_changed();
    let error = wrapper
        .apply_component_restart()
        .expect_err("an output bus count above 64 must refuse the restart");
    assert!(
        matches!(
            &error,
            Vst3Error::BusLayout(BusLayoutError::InvalidAudioBusCount {
                direction: BusDirection::Output,
                count: 65,
                ..
            })
        ),
        "unexpected error: {error}"
    );
    assert!(!wrapper.activated);

    // Follow-up `kIoChanged`: both outputs are declared again, and the
    // still-active output bus 1 is relabeled `kAux` (`flags = 0`) and refuses
    // deactivation.
    let mut still_active_aux = FakeBus::aux(SpeakerArr::kStereo);
    still_active_aux.active = true;
    {
        let mut buses = state.buses.lock().expect("bus mutex");
        buses.inputs = vec![FakeBus::main(SpeakerArr::kStereo)];
        buses.outputs = vec![FakeBus::main(SpeakerArr::kStereo), still_active_aux];
    }
    *state
        .buses_after_arrangements
        .lock()
        .expect("bus mutation mutex") = None;
    state
        .activate_bus_result
        .store(kResultFalse, Ordering::Release);
    state.request_io_changed();

    let error = wrapper
        .apply_component_restart()
        .expect_err("the settled active output bus 1 must still require deactivation");
    assert!(
        matches!(
            &error,
            Vst3Error::BusLayout(BusLayoutError::UnstoppableSecondaryBus {
                name,
                direction: BusDirection::Output,
                bus_index: 1,
                channels: 2,
            }) if name == "Fake Plugin"
        ),
        "unexpected error: {error}"
    );
    assert!(!wrapper.activated);
    render(&mut wrapper, 1.0, 8);
    assert!(
        !state.active_null_buffer_violation.load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );
}

/// Once a secondary bus is explicitly deactivated with `kResultOk`, its bit in
/// `active_output_buses` must be cleared so a later `kIoChanged` that turns it
/// into an inactive `kAux` (`flags = 0`) whose `activateBus` returns
/// `kNotImplemented` still restarts cleanly instead of refusing as if the bus
/// were still active.
#[test]
fn a_deactivated_secondary_bus_that_becomes_inactive_aux_on_io_changed_stays_accepted() {
    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kStereo),
        ],
    );
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);
    assert_eq!(
        state.active_buses(BusDirections_::kOutput as int32),
        vec![true, false]
    );

    state.buses.lock().expect("bus mutex").outputs = vec![
        FakeBus::main(SpeakerArr::kStereo),
        FakeBus::aux(SpeakerArr::kStereo),
    ];
    state
        .activate_bus_result
        .store(kNotImplemented, Ordering::Release);
    state.request_io_changed();

    assert_eq!(wrapper.apply_component_restart().ok(), Some(true));
    assert!(wrapper.activated);
    render(&mut wrapper, 1.0, 8);
    assert_eq!(state.observed_outputs(), vec![fed(2), unfed(2)]);
    assert!(
        !state.active_null_buffer_violation.load(Ordering::Acquire),
        "an active bus with channels > 0 received a null channelBuffers32 pointer"
    );
}

/// Calling `activate_audio_buses` directly without a prior `negotiate_bus_layout`
/// pass must still seed every `default_active` bus bit into `previously_active`
/// up front, including a tolerated 0-channel bus and any `default_active` bus
/// appearing after an early deactivation refusal.
#[test]
fn activate_audio_buses_seeds_default_active_bits_without_prior_negotiation() {
    let state = FakeState::with_buses(
        vec![FakeBus::main(SpeakerArr::kStereo)],
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::main(SpeakerArr::kEmpty),
            FakeBus::main(SpeakerArr::kStereo),
        ],
    );
    state
        .activate_bus_result
        .store(kNotImplemented, Ordering::Release);
    let component = ComWrapper::new(FakeCombined {
        state: Arc::clone(&state),
    })
    .to_com_ptr::<IComponent>()
    .expect("IComponent");

    let tolerated_empty_secondary = [
        BusGeometry {
            channels: 2,
            is_main: true,
            default_active: true,
            channels_known: true,
        },
        BusGeometry {
            channels: 0,
            is_main: false,
            default_active: true,
            channels_known: true,
        },
    ];
    let mut active_mask = 0u64;
    // SAFETY: `component` is a live inactive fake component and `buses` matches its layout.
    let result = unsafe {
        activate_audio_buses(
            &component,
            BusDirection::Output,
            &tolerated_empty_secondary,
            permitted_programme_row(&tolerated_empty_secondary).map(ProgrammeBinding::legacy),
            &mut active_mask,
            "Fake Plugin",
        )
    };
    assert!(result.is_ok(), "unexpected error: {result:?}");
    assert_eq!(
        active_mask, 0b11,
        "default-active bus 1 must stay seeded when deactivation returns kNotImplemented"
    );

    let early_refusal_before_bus_2 = [
        BusGeometry {
            channels: 2,
            is_main: true,
            default_active: true,
            channels_known: true,
        },
        BusGeometry {
            channels: 2,
            is_main: false,
            default_active: true,
            channels_known: true,
        },
        BusGeometry {
            channels: 2,
            is_main: false,
            default_active: true,
            channels_known: true,
        },
    ];
    let mut active_mask = 0u64;
    // SAFETY: `component` is a live inactive fake component and `buses` matches its layout.
    let error = unsafe {
        activate_audio_buses(
            &component,
            BusDirection::Output,
            &early_refusal_before_bus_2,
            permitted_programme_row(&early_refusal_before_bus_2).map(ProgrammeBinding::legacy),
            &mut active_mask,
            "Fake Plugin",
        )
    }
    .expect_err("bus 1 refusal must return UnstoppableSecondaryBus");
    assert!(
        matches!(
            &error,
            BusLayoutError::UnstoppableSecondaryBus {
                direction: BusDirection::Output,
                bus_index: 1,
                channels: 2,
                ..
            }
        ),
        "unexpected error: {error}"
    );
    assert_eq!(
        active_mask, 0b111,
        "default-active bus 2 must be seeded before bus 1 returns early"
    );
}

/// Even if a forged `BusGeometry` slice violates the single-main or
/// `HOST_CHANNELS` invariant, `point_buses_at_scratch` never hands `scratch`
/// to a second main bus or to any bus wider than `HOST_CHANNELS`.
#[test]
fn point_buses_at_scratch_guards_against_duplicate_and_oversized_main_buses() {
    let mut ch0 = [0.0f32; 4];
    let mut ch1 = [0.0f32; 4];
    let mut scratch_ptrs = [ch0.as_mut_ptr(), ch1.as_mut_ptr()];
    let scratch = scratch_ptrs.as_mut_ptr();

    // Duplicate 2-channel main buses: only bus 0 gets scratch.
    let dup_stereo = [
        BusGeometry {
            channels: 2,
            is_main: true,
            default_active: true,
            channels_known: true,
        },
        BusGeometry {
            channels: 2,
            is_main: true,
            default_active: true,
            channels_known: true,
        },
    ];
    let mut buffers = ProcessBusBuffers::new(&dup_stereo);
    // SAFETY: `scratch` addresses `HOST_CHANNELS` live channel pointers.
    unsafe {
        point_buses_at_scratch(
            &mut buffers,
            permitted_programme_row(&dup_stereo).map(ProgrammeBinding::legacy),
            scratch,
        )
    };
    assert_eq!(buffers.descriptors[0].numChannels, 2);
    assert_eq!(buffers.descriptors[0].silenceFlags, 0);
    // SAFETY: reading the pointer union field written by `point_buses_at_scratch`.
    let programme = unsafe { buffers.descriptors[0].__field0.channelBuffers32 };
    assert_eq!(programme, scratch);
    assert_eq!(buffers.descriptors[1].numChannels, 2);
    assert_eq!(buffers.descriptors[1].silenceFlags, silent_channel_flags(2));
    assert_inactive_table(&buffers.descriptors[1]);

    // 2-channel main followed by 6-channel main: bus 1 gets a six-slot inactive table.
    let stereo_then_surround = [
        BusGeometry {
            channels: 2,
            is_main: true,
            default_active: true,
            channels_known: true,
        },
        BusGeometry {
            channels: 6,
            is_main: true,
            default_active: true,
            channels_known: true,
        },
    ];
    let mut buffers = ProcessBusBuffers::new(&stereo_then_surround);
    // SAFETY: `scratch` addresses `HOST_CHANNELS` live channel pointers.
    unsafe {
        point_buses_at_scratch(
            &mut buffers,
            permitted_programme_row(&stereo_then_surround).map(ProgrammeBinding::legacy),
            scratch,
        )
    };
    assert_eq!(buffers.descriptors[0].silenceFlags, 0);
    // SAFETY: reading the pointer union field written by `point_buses_at_scratch`.
    let programme = unsafe { buffers.descriptors[0].__field0.channelBuffers32 };
    assert_eq!(programme, scratch);
    assert_eq!(buffers.descriptors[1].numChannels, 6);
    assert_eq!(buffers.descriptors[1].silenceFlags, silent_channel_flags(6));
    assert_inactive_table(&buffers.descriptors[1]);

    // Oversized main bus (6 channels) followed by a duplicate 2-channel main bus:
    // neither receives scratch.
    let oversized_then_stereo = [
        BusGeometry {
            channels: 6,
            is_main: true,
            default_active: true,
            channels_known: true,
        },
        BusGeometry {
            channels: 2,
            is_main: true,
            default_active: true,
            channels_known: true,
        },
    ];
    let mut buffers = ProcessBusBuffers::new(&oversized_then_stereo);
    // SAFETY: `scratch` addresses `HOST_CHANNELS` live channel pointers.
    unsafe {
        point_buses_at_scratch(
            &mut buffers,
            permitted_programme_row(&oversized_then_stereo).map(ProgrammeBinding::legacy),
            scratch,
        )
    };
    assert_eq!(buffers.descriptors[0].numChannels, 6);
    assert_eq!(buffers.descriptors[0].silenceFlags, silent_channel_flags(6));
    assert_inactive_table(&buffers.descriptors[0]);
    assert_eq!(buffers.descriptors[1].numChannels, 2);
    assert_eq!(buffers.descriptors[1].silenceFlags, silent_channel_flags(2));
    assert_inactive_table(&buffers.descriptors[1]);
    // SAFETY: the descriptor contains an initialized 32-bit table pointer.
    let first = unsafe { buffers.descriptors[0].__field0.channelBuffers32 };
    // SAFETY: the second descriptor also contains an initialized 32-bit table pointer.
    let second = unsafe { buffers.descriptors[1].__field0.channelBuffers32 };
    assert_ne!(first, second);

    // Exact boundary above HOST_CHANNELS (HOST_CHANNELS + 1 = 3): refused and
    // given an inactive table without using the 2-pointer scratch array.
    let one_over_host = [BusGeometry {
        channels: HOST_CHANNELS + 1,
        is_main: true,
        default_active: true,
        channels_known: true,
    }];
    let mut buffers = ProcessBusBuffers::new(&one_over_host);
    // SAFETY: `scratch` addresses `HOST_CHANNELS` live channel pointers.
    unsafe {
        point_buses_at_scratch(
            &mut buffers,
            permitted_programme_row(&one_over_host).map(ProgrammeBinding::legacy),
            scratch,
        )
    };
    assert_eq!(
        buffers.descriptors[0].numChannels,
        (HOST_CHANNELS + 1) as int32
    );
    assert_eq!(
        buffers.descriptors[0].silenceFlags,
        silent_channel_flags(HOST_CHANNELS + 1)
    );
    assert_inactive_table(&buffers.descriptors[0]);
}

fn assert_inactive_table(bus: &AudioBusBuffers) {
    // SAFETY: these descriptors were filled by point_buses_at_scratch.
    let table = unsafe { bus.__field0.channelBuffers32 };
    assert!(!table.is_null());
    // SAFETY: the non-null table was allocated for the descriptor's confirmed width.
    let slots = unsafe { std::slice::from_raw_parts(table, bus.numChannels as usize) };
    assert!(slots.iter().all(|slot| slot.is_null()));
}

// ── Host stream ─────────────────────────────────────────────────────────

/// Every argument these take crosses the COM boundary from a plugin, where a
/// Rust panic is undefined behaviour rather than an unwind.
///
/// # Safety
/// Nothing beyond `HostStream::write`'s own contract, which `bytes` and the local
/// out-parameter below meet; the signature is `unsafe` only because it wraps that call.
unsafe fn write_bytes(stream: &HostStream, bytes: &[u8]) -> tresult {
    let mut written = 0;
    // SAFETY: `bytes` is a readable slice of `bytes.len()` bytes (`write` only
    // reads through the `*mut` cast) and `written` a live local out-parameter.
    unsafe {
        stream.write(
            bytes.as_ptr() as *mut std::ffi::c_void,
            bytes.len() as int32,
            &mut written,
        )
    }
}

/// A plugin may seek anywhere. Parking the cursor where it asked turns the next
/// write into a resize to whatever number it named.
#[test]
fn a_seek_past_the_end_parks_the_cursor_at_the_end() {
    let stream = HostStream::over(b"1234");
    let mut landed = -1;

    // SAFETY: `landed` is a live local out-parameter.
    let sought = unsafe {
        stream.seek(
            1_000_000,
            IStreamSeekMode_::kIBSeekSet as int32,
            &mut landed,
        )
    };
    // SAFETY: `write_bytes` passes a valid slice and a local out-parameter.
    let written = unsafe { write_bytes(&stream, b"56") };

    assert_eq!(sought, kResultOk);
    assert_eq!(landed, 4, "the cursor was left past the end of the buffer");
    assert_eq!(written, kResultOk);
    assert_eq!(stream.snapshot(), b"123456".to_vec());
}

/// Reading at the end answers "no bytes" rather than slicing from a position the
/// buffer does not have.
#[test]
fn a_read_at_the_end_of_the_stream_returns_no_bytes() {
    let stream = HostStream::over(b"1234");
    let mut landed = -1;
    // SAFETY: `landed` is a live local out-parameter.
    unsafe { stream.seek(0, IStreamSeekMode_::kIBSeekEnd as int32, &mut landed) };

    let mut buffer = [0u8; 8];
    let mut read = -1;
    // SAFETY: `buffer` is a local array of `buffer.len()` writable bytes and `read` a live local.
    let result = unsafe {
        stream.read(
            buffer.as_mut_ptr() as *mut std::ffi::c_void,
            buffer.len() as int32,
            &mut read,
        )
    };

    assert_eq!(result, kResultOk);
    assert_eq!(read, 0);
}

/// `kIBSeekEnd` plus an offset is arithmetic on a plugin-supplied number. Left
/// unsaturated it overflows, and an overflow panic in a debug build unwinds into
/// the plugin's frame.
#[test]
fn a_seek_from_the_end_by_a_huge_offset_does_not_overflow() {
    let stream = HostStream::over(b"1234");
    let mut landed = -1;

    // SAFETY: `landed` is a live local out-parameter.
    let sought = unsafe {
        stream.seek(
            int64::MAX,
            IStreamSeekMode_::kIBSeekEnd as int32,
            &mut landed,
        )
    };
    // SAFETY: `write_bytes` passes a valid slice and a local out-parameter.
    let written = unsafe { write_bytes(&stream, b"5") };

    assert_eq!(sought, kResultOk);
    assert_eq!(landed, 4);
    assert_eq!(written, kResultOk);
    assert_eq!(stream.snapshot(), b"12345".to_vec());
}

/// A length no host has memory for comes back as a result code the plugin is
/// required to handle, rather than being attempted as an allocation.
#[test]
fn a_write_larger_than_the_stream_ceiling_is_refused() {
    let stream = HostStream::empty();
    let byte = [0u8; 1];
    let mut written = -1;

    // SAFETY: `byte` is a readable local; the stream refuses `int32::MAX` bytes
    // before reading any of them, so the claimed length is never dereferenced.
    let result = unsafe {
        stream.write(
            byte.as_ptr() as *mut std::ffi::c_void,
            int32::MAX,
            &mut written,
        )
    };

    assert_eq!(result, kOutOfMemory);
    assert!(
        stream.snapshot().is_empty(),
        "the stream grew for a write it refused"
    );
}

/// Null pointers, negative lengths, unknown seek modes and a seek before the
/// start all arrive from the plugin's side of a COM call. Every one of them must
/// come back as a result code.
#[test]
fn no_stream_call_panics_on_an_argument_a_plugin_supplied() {
    let stream = HostStream::over(b"1234");
    let mut byte = [0u8; 1];
    let scratch = byte.as_mut_ptr() as *mut std::ffi::c_void;

    // SAFETY: this is the abuse the methods exist to survive: a null buffer is
    // refused before any access, and a null out-parameter is skipped.
    let result = unsafe { stream.read(ptr::null_mut(), 1, ptr::null_mut()) };
    assert_eq!(result, kInvalidArgument);
    // SAFETY: a negative length is refused before the buffer or out-parameter is touched.
    let result = unsafe { stream.read(scratch, -1, ptr::null_mut()) };
    assert_eq!(result, kInvalidArgument);
    // SAFETY: a null buffer is refused before any access.
    let result = unsafe { stream.write(ptr::null_mut(), 1, ptr::null_mut()) };
    assert_eq!(result, kInvalidArgument);
    // SAFETY: a negative length is refused before the buffer or out-parameter is touched.
    let result = unsafe { stream.write(scratch, -1, ptr::null_mut()) };
    assert_eq!(result, kInvalidArgument);
    // SAFETY: a seek before the start is refused; the null out-parameter is never written.
    let result = unsafe { stream.seek(-1, IStreamSeekMode_::kIBSeekSet as int32, ptr::null_mut()) };
    assert_eq!(result, kInvalidArgument);
    // SAFETY: a seek before the start is refused; the null out-parameter is never written.
    let result = unsafe {
        stream.seek(
            int64::MIN,
            IStreamSeekMode_::kIBSeekCur as int32,
            ptr::null_mut(),
        )
    };
    assert_eq!(result, kInvalidArgument);
    // SAFETY: an unknown seek mode is refused; the null out-parameter is never written.
    let result = unsafe { stream.seek(0, 99, ptr::null_mut()) };
    assert_eq!(result, kInvalidArgument);
    // SAFETY: `tell` skips a null out-parameter.
    let result = unsafe { stream.tell(ptr::null_mut()) };
    assert_eq!(result, kResultOk);
    assert_eq!(stream.snapshot(), b"1234".to_vec());
}

// ── Connection-point messages ───────────────────────────────────────────

/// A component reports to its controller from whatever thread it happens to be
/// on. Delivering that straight to the peer runs controller code there — the
/// classic case being a meter level raised inside `process`, which would run the
/// editor on the audio thread. The host parks it and hands it over itself.
#[test]
fn a_message_raised_off_the_control_path_is_delivered_on_it() {
    let state = FakeState::new();
    let wrapper = load(&state, SPLIT_COMPONENT_CID);

    let sender = Arc::clone(&state);
    let raising_thread = std::thread::spawn(move || {
        assert_eq!(sender.send_from_component("sourdaw.meter"), kResultOk);
        std::thread::current().id()
    })
    .join()
    .expect("the raising thread finished");

    assert!(
        state.controller_notifications().is_empty(),
        "the controller ran on the thread that raised the message"
    );

    wrapper.deliver_deferred_messages();

    let delivered = state.controller_notifications();
    assert_eq!(delivered.len(), 1);
    assert_eq!(delivered[0].0, "sourdaw.meter");
    assert_ne!(
        delivered[0].1, raising_thread,
        "the message was delivered on the thread that raised it"
    );
    assert_eq!(delivered[0].1, std::thread::current().id());

    wrapper.deliver_deferred_messages();

    assert_eq!(
        state.controller_notifications().len(),
        1,
        "a delivered message was left in the queue and delivered again"
    );
}

// ── Editor ──────────────────────────────────────────────────────────────

/// The join order is a contract. A view attached with no frame has nowhere to
/// send the resize it performs while laying itself out, and a view released
/// while still attached leaves the plugin's own child window parented to a host
/// window that is about to be destroyed.
#[test]
fn the_host_frames_a_view_before_attaching_it_and_detaches_it_before_releasing_it() {
    let editor = FakeEditor::sized(800, 600);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    let window_handle = 0x1234_usize as *mut std::ffi::c_void;

    let size = wrapper
        .open_gui(window_handle)
        .expect("the fake editor opens");

    assert_eq!(size, (800, 600));
    assert_eq!(
        editor.attached_to.load(Ordering::Acquire),
        window_handle,
        "the view must be attached to the handle the host was given"
    );
    let calls = editor.calls();
    let framed = editor
        .position_of("setFrame")
        .expect("the host must give the view a frame");
    let attached = editor
        .position_of("attached")
        .expect("the host must attach the view");
    assert!(
        framed < attached,
        "setFrame must precede attached, got: {calls:?}"
    );
    assert!(
        editor.position_of("release").is_none(),
        "the view must still be alive while the editor is open, got: {calls:?}"
    );

    wrapper.close_gui();

    let calls = editor.calls();
    let removed = editor
        .position_of("removed")
        .expect("the host must detach the view");
    let cleared = editor
        .position_of("clearFrame")
        .expect("the host must take its frame back off the view");
    let released = editor
        .position_of("release")
        .expect("the host must release the view");
    assert!(
        removed < cleared && cleared < released,
        "close must run removed, then clear the frame, then release, got: {calls:?}"
    );
}

/// The platform strings are not interchangeable: attaching with the wrong one
/// hands the plugin a window of a kind it cannot draw into. The view is asked
/// for by the editor view type, which is the only one a host wants.
#[test]
fn the_host_asks_for_an_editor_view_and_names_this_platforms_window_kind() {
    let editor = FakeEditor::sized(800, 600);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);

    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    let platform_type = if cfg!(target_os = "macos") {
        "NSView"
    } else if cfg!(target_os = "windows") {
        "HWND"
    } else {
        "X11EmbedWindowID"
    };
    let named = editor.platform_types();
    assert!(
        named.contains(&"view:editor".to_string()),
        "the host must create the editor view, got: {named:?}"
    );
    assert!(
        named.iter().filter(|value| *value == platform_type).count() == 2,
        "the host must ask about and attach with {platform_type}, got: {named:?}"
    );
}

/// A view that cannot be embedded on this platform must not be attached to a
/// window of a kind it does not understand — and the host must say so rather
/// than report an editor that never appears.
#[test]
fn a_view_that_refuses_this_platform_is_not_attached() {
    let editor = FakeEditor::sized(800, 600);
    editor.refuses_platform.store(true, Ordering::Release);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);

    let refusal = wrapper
        .open_gui(ptr::null_mut())
        .expect_err("an unsupported platform must refuse");

    assert!(
        matches!(
            refusal,
            PluginError::Vst3(Vst3Error::Editor(
                EditorError::PlatformTypeUnsupported { .. }
            ))
        ),
        "got: {refusal}"
    );
    assert_eq!(
        refusal.to_string(),
        "[VST3] 'Fake Plugin' has an editor, but not one this platform can embed"
    );
    assert!(
        editor.position_of("attached").is_none(),
        "a refused platform must not be attached, got: {:?}",
        editor.calls()
    );
}

/// The whole of VST3's resize contract: the plugin asks, the host resizes its
/// window, the host tells the view what it granted, and only then does the ask
/// return. A host that defers any of it leaves the plugin drawing at the old
/// size inside a window that already changed.
///
/// The nested ask is the other half. A plugin is entitled to ask again from
/// inside `onSize`, and a host that answers it recurses until the stack runs
/// out — so the second ask is refused rather than served.
///
/// The window is part of the contract, not scenery: this drives the same
/// [`EditorWindowResizer`] seam the shell's window implements, and asserts what
/// that window was holding at the instant the view was told its size. A host
/// that granted a size its window had not taken yet fails here.
#[test]
fn a_plugins_resize_completes_on_one_callstack_and_a_nested_one_is_refused() {
    let editor = FakeEditor::sized(800, 600);
    *editor.resize_from_attach.lock().expect("resize mutex") = Some((1024, 768));
    *editor.resize_from_on_size.lock().expect("resize mutex") = Some((1200, 900));
    let (window, window_sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);

    let size = wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    assert!(
        editor
            .on_size_arrived_before_resize_view_returned
            .load(Ordering::Acquire),
        "onSize must have arrived before resizeView returned, got: {:?}",
        editor.calls()
    );
    assert_eq!(
        editor.calls(),
        [
            "isPlatformTypeSupported",
            "setFrame",
            "resizeWindow",
            "attached",
            "resizeWindow",
            "onSize",
        ],
        "the host must resize its own window before it tells the view the granted size"
    );
    assert_eq!(
        *window_sizes.lock().expect("window size mutex"),
        [(800, 600), (1024, 768)]
    );
    assert_eq!(
        editor.on_size(),
        Some((1024, 768)),
        "the view must be told the size the host granted"
    );
    assert_eq!(
        *editor
            .host_window_size_at_on_size
            .lock()
            .expect("window size mutex"),
        Some((1024, 768)),
        "the host window must already hold the granted size when the view is told it"
    );
    assert_eq!(
        editor.attach_resize_result.load(Ordering::Acquire),
        kResultTrue,
        "a granted resize must be reported as granted"
    );
    assert_eq!(
        editor.nested_resize_result.load(Ordering::Acquire),
        kResultFalse,
        "a resize asked for from inside onSize must be refused, not served"
    );
    assert_eq!(
        wrapper
            .editor()
            .expect("the editor is open")
            .frame_state()
            .refused_nested_resizes(),
        1
    );
    assert_eq!(
        size,
        (1024, 768),
        "the size the host reports must be the one the handshake landed on"
    );
}

/// A null `createView` is the only way VST3 says "this plugin has no editor".
/// A host that reports one anyway opens an empty window over nothing.
#[test]
fn a_plugin_whose_create_view_answers_null_has_no_editor_and_refuses_to_open_one() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);

    assert!(!wrapper.has_gui());

    let refusal = wrapper
        .open_gui(ptr::null_mut())
        .expect_err("a plugin with no editor must refuse to open one");
    assert!(
        matches!(
            refusal,
            PluginError::Vst3(Vst3Error::Editor(EditorError::NoEditor { .. }))
        ),
        "got: {refusal}"
    );
    assert_eq!(refusal.to_string(), "[VST3] 'Fake Plugin' offers no editor");
}

/// The other side of the same question: a plugin that does answer with a view
/// has an editor, and the host must not need anything but `createView` to find
/// out.
#[test]
fn a_plugin_that_answers_create_view_with_a_view_has_an_editor() {
    let editor = FakeEditor::sized(800, 600);
    let state = state_with_editor(&editor);
    let wrapper = load(&state, COMBINED_CID);

    assert!(wrapper.has_gui());
    assert!(
        editor.create_view_calls.load(Ordering::Acquire) >= 1,
        "the answer must come from the plugin's own createView"
    );

    // Asked twice, created once: the probe is a real view creation, so repeating
    // it on every capability read would churn plugin resources for an answer
    // that cannot change.
    assert!(wrapper.has_gui());
    assert_eq!(editor.create_view_calls.load(Ordering::Acquire), 1);
}

/// The support probe answers synchronously, on whatever thread asked it: the
/// backend owns no thread of its own, by the same contract as every other
/// editor call — the loader carries the ask to the shell's UI thread
/// (`editor_support_on_ui_thread` in the native load path), and a backend that
/// deferred the ask or re-threaded it internally would break that carry's
/// synchronous answer. Asked from a thread that is not this one, because the
/// load path asks from a worker.
#[test]
fn the_editor_support_probe_answers_on_the_thread_that_asked() {
    let asking = std::thread::spawn(move || {
        let editor = FakeEditor::sized(800, 600);
        let state = state_with_editor(&editor);
        let wrapper = load(&state, COMBINED_CID);
        let offered = wrapper.has_gui();
        (
            offered,
            std::thread::current().id(),
            editor.create_view_threads(),
        )
    });
    let (offered, asking_thread, asked_on) = asking.join().expect("the asking thread must finish");

    assert!(
        offered,
        "a plugin that answers createView with a view offers an editor"
    );
    assert_eq!(
        asked_on,
        vec![asking_thread],
        "createView must run once, synchronously, on the thread that asked"
    );
    assert_ne!(
        asking_thread,
        std::thread::current().id(),
        "the asking thread must not be this one, or this test proves nothing"
    );
}

/// The host does not get to pick the size. `checkSizeConstraint` is where the
/// view rewrites a request into one it will actually run at, and a host that
/// applies its own number instead leaves the editor drawing outside its window.
#[test]
fn a_host_initiated_resize_lands_on_the_size_the_view_constrained_it_to() {
    let editor = FakeEditor::sized(800, 600);
    *editor.constrained_to.lock().expect("size mutex") = Some((640, 480));
    let (window, window_sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    let granted = wrapper
        .editor()
        .expect("the editor is open")
        .request_size(EditorSize {
            width: 1000,
            height: 900,
        })
        .expect("a resizable editor must accept a constrained size");

    assert_eq!(
        granted,
        EditorSize {
            width: 640,
            height: 480
        },
        "the host must land on the size checkSizeConstraint wrote, not the one it asked for"
    );
    assert_eq!(
        editor.on_size(),
        Some((640, 480)),
        "the view must be told the constrained size"
    );
    assert_eq!(
        window_sizes.lock().expect("window size mutex").last(),
        Some(&(640, 480)),
        "the host window must end up at the constrained size too"
    );
}

/// `canResize` is the plugin's answer to whether the question may be asked at
/// all. Asking anyway, or forcing the size past a refusal, is how a fixed-layout
/// editor ends up clipped.
#[test]
fn a_fixed_size_editor_is_never_asked_to_change_size() {
    let editor = FakeEditor::sized(800, 600);
    editor.fixed_size.store(true, Ordering::Release);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    let refusal = wrapper
        .editor()
        .expect("the editor is open")
        .request_size(EditorSize {
            width: 1000,
            height: 900,
        })
        .expect_err("a fixed-size editor must refuse");

    assert_eq!(refusal, EditorError::FixedSize);
    assert_eq!(refusal.to_string(), "[VST3] this editor is a fixed size");
    assert!(
        editor.position_of("checkSizeConstraint").is_none(),
        "a fixed-size editor must not be asked to constrain a size, got: {:?}",
        editor.calls()
    );
    assert_eq!(
        editor.on_size(),
        None,
        "a refused resize must not move the view"
    );
}

/// A view may refuse a size outright rather than constrain it. The host stops
/// there: telling it to move anyway is a size it said it will not run at.
#[test]
fn a_size_the_view_refuses_outright_stops_the_host_resize() {
    let editor = FakeEditor::sized(800, 600);
    editor.refuses_constraints.store(true, Ordering::Release);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    let refusal = wrapper
        .editor()
        .expect("the editor is open")
        .request_size(EditorSize {
            width: 1000,
            height: 900,
        })
        .expect_err("a refused size must not be applied");

    assert_eq!(refusal, EditorError::SizeRefused);
    assert_eq!(
        refusal.to_string(),
        "[VST3] this editor refused the requested size"
    );
    assert!(
        editor.position_of("checkSizeConstraint").is_some(),
        "the host must have asked before giving up, got: {:?}",
        editor.calls()
    );
    assert_eq!(editor.on_size(), None);
}

/// The shell drags the window; the format seam is the only route from there to
/// the plugin. A resize that stops at the wrapper leaves the editor drawing at
/// the size it opened inside a window the user just made a different shape.
#[test]
fn a_host_window_resize_crosses_the_format_seam_and_lands_on_the_constrained_size() {
    let editor = FakeEditor::sized(800, 600);
    *editor.constrained_to.lock().expect("size mutex") = Some((640, 480));
    let (window, window_sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    let granted = wrapper
        .request_editor_size(1000, 900)
        .expect("a resizable editor must accept a constrained size");

    assert_eq!(
        granted,
        (640, 480),
        "the seam must report the size checkSizeConstraint wrote, which is the one the window snaps to"
    );
    assert!(
        editor.position_of("checkSizeConstraint").is_some(),
        "the request must have been put to the view, got: {:?}",
        editor.calls()
    );
    assert_eq!(
        window_sizes.lock().expect("window size mutex").last(),
        Some(&(640, 480)),
        "the host window must end up at the size the plugin granted"
    );
}

/// The window's own resizability follows this answer, so it is read before a
/// user can drag anything. A wrapper that answers for itself either freezes a
/// resizable editor's window or offers a drag a fixed-layout editor will refuse.
#[test]
fn the_seam_answers_resizability_from_the_open_editors_own_can_resize() {
    let editor = FakeEditor::sized(800, 600);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);

    assert!(
        !wrapper.editor_can_resize(),
        "a plugin whose editor is not open has no size to accept"
    );
    let refusal = wrapper
        .request_editor_size(1000, 900)
        .expect_err("a closed editor cannot be resized");
    assert!(
        matches!(refusal, PluginError::Vst3(Vst3Error::NoOpenEditor { .. })),
        "got: {refusal}"
    );
    assert_eq!(
        refusal.to_string(),
        "[VST3] 'Fake Plugin' has no open editor to address"
    );

    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");
    assert!(wrapper.editor_can_resize());

    editor.fixed_size.store(true, Ordering::Release);
    assert!(
        !wrapper.editor_can_resize(),
        "the answer must be the view's, read when it is asked"
    );
}

/// A window dragged to a display of a different density has to tell the editor,
/// and then find out what the editor became: the rect is worth a different
/// number of window units at the new scale. Restating one without the other
/// leaves the editor drawing at one density in a window sized for another.
#[test]
fn a_display_scale_change_restates_the_scale_and_renegotiates_the_size() {
    let editor = FakeEditor::sized(800, 600);
    let (window, window_sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");
    let opened = editor.call_count();

    let granted = wrapper
        .apply_editor_content_scale(2.0)
        .expect("an open editor must accept the scale of the display it moved to");

    // macOS states its `ViewRect` in the same logical points the window seam
    // sizes in, so nothing is restated there and the rect does not change.
    // Windows and X11 state physical pixels: the same editor occupies twice the
    // rect, and is worth the same number of window units.
    let view_units = if crate::vst3_editor::platform_states_content_scale() {
        2
    } else {
        1
    };
    assert_eq!(
        editor.content_scales().last(),
        (view_units == 2).then_some(&2.0),
        "only a platform whose view rect is physical is told a scale"
    );
    assert_eq!(
        editor.on_size(),
        Some((800 * view_units, 600 * view_units)),
        "the view must be renegotiated into the rect it occupies at the new scale"
    );
    assert!(
        editor.calls_since(opened).contains(&"checkSizeConstraint"),
        "the size must be put back to the view, got: {:?}",
        editor.calls_since(opened)
    );
    assert_eq!(
        granted,
        (800, 600),
        "the window keeps the units it had: it is the density inside them that changed"
    );
    assert_eq!(
        window_sizes.lock().expect("window size mutex").last(),
        Some(&granted),
        "the window must be moved to the size the seam reported"
    );
}

/// A view is told the rectangle it asked for. A host that normalises the ask to
/// the origin hands back a rect the plugin did not write, and a view that placed
/// itself away from the origin lays out against a position it never chose.
#[test]
fn the_view_is_told_the_rect_it_asked_for_rather_than_one_moved_to_the_origin() {
    let editor = FakeEditor::sized(800, 600);
    *editor.ask_origin.lock().expect("origin mutex") = (20, 30);
    *editor.resize_from_attach.lock().expect("resize mutex") = Some((1024, 768));
    let (window, _sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);

    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    assert_eq!(
        editor.on_size_origin(),
        Some((20, 30)),
        "the origin the plugin wrote must survive the handshake"
    );
    assert_eq!(editor.on_size(), Some((1024, 768)));
}

/// A view may refuse the size it just asked for. The host has already moved its
/// window by then, and leaving it there strands the editor inside a window of a
/// shape it rejected — so the window and the recorded size both go back.
#[test]
fn a_view_that_refuses_the_size_it_asked_for_leaves_the_window_where_it_was() {
    let editor = FakeEditor::sized(800, 600);
    *editor.resize_from_attach.lock().expect("resize mutex") = Some((1024, 768));
    editor.refuses_on_size.store(true, Ordering::Release);
    let (window, window_sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);

    let size = wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    assert_eq!(
        editor.attach_resize_result.load(Ordering::Acquire),
        kResultFalse,
        "a resize the view refused must be reported as refused"
    );
    assert_eq!(
        *window_sizes.lock().expect("window size mutex"),
        [(800, 600), (1024, 768), (800, 600)],
        "the window must be put back to the size the view is still at"
    );
    assert_eq!(
        size,
        (800, 600),
        "the host must not report a size the view refused"
    );
    assert_eq!(
        wrapper.editor().expect("the editor is open").size().width,
        800
    );
}

/// The host's own resize is the same handshake in the same order: the window
/// moves first, and only then is the view told to move into it. A view told to
/// move first lays itself out against the window it is still in.
#[test]
fn a_host_initiated_resize_moves_the_window_before_it_tells_the_view() {
    let editor = FakeEditor::sized(800, 600);
    *editor.constrained_to.lock().expect("size mutex") = Some((640, 480));
    let (window, _sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    let opened = editor.call_count();
    wrapper
        .editor()
        .expect("the editor is open")
        .request_size(EditorSize {
            width: 1000,
            height: 900,
        })
        .expect("a resizable editor must accept a constrained size");

    assert_eq!(
        editor.calls_since(opened),
        ["checkSizeConstraint", "resizeWindow", "onSize"],
        "the host must resize its own window before it tells the view to move"
    );
}

/// The same refusal on the host's side of the handshake: a view that will not
/// move leaves the host holding a window it changed for nothing.
#[test]
fn a_host_initiated_resize_the_view_refuses_puts_the_window_back() {
    let editor = FakeEditor::sized(800, 600);
    *editor.constrained_to.lock().expect("size mutex") = Some((640, 480));
    editor.refuses_on_size.store(true, Ordering::Release);
    let (window, window_sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    let opened = editor.call_count();
    let refusal = wrapper
        .editor()
        .expect("the editor is open")
        .request_size(EditorSize {
            width: 1000,
            height: 900,
        })
        .expect_err("a view that refuses to move must fail the resize");

    assert_eq!(refusal, EditorError::ConstrainedSizeRefused);
    assert_eq!(
        refusal.to_string(),
        "[VST3] this editor refused to move to the constrained size"
    );
    assert_eq!(
        editor.calls_since(opened),
        [
            "checkSizeConstraint",
            "resizeWindow",
            "onSize",
            "resizeWindow"
        ],
        "the window must be put back after the view refuses"
    );
    assert_eq!(
        window_sizes.lock().expect("window size mutex").last(),
        Some(&(800, 600))
    );
    assert_eq!(
        wrapper.editor().expect("the editor is open").size(),
        EditorSize {
            width: 800,
            height: 600
        },
        "a refused resize must leave the recorded size where it was"
    );
}

/// Plugins exist that only know their editor's size once they can see a parent.
/// Refusing them outright on the pre-attach read is refusing an editor that
/// works; the host attaches and asks again instead.
#[test]
fn a_view_that_states_its_size_only_once_attached_still_opens() {
    let editor = FakeEditor::sized(800, 600);
    editor
        .states_size_only_when_attached
        .store(true, Ordering::Release);
    let (window, window_sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);

    let size = wrapper
        .open_gui(ptr::null_mut())
        .expect("a view that sizes itself after the attach must still open");

    assert_eq!(
        size,
        (800, 600),
        "the size read after the attach is the one the host reports"
    );
    assert!(
        window_sizes.lock().expect("window size mutex").is_empty(),
        "with no size to state yet there is no pre-attach resize to make, and the \
         caller sizes the window from the size the open reported"
    );
    assert!(
        editor.position_of("attached").is_some(),
        "the host must attach before it can ask again, got: {:?}",
        editor.calls()
    );
}

/// A view that never states a size cannot be shown in any window, so the open
/// fails — but it is attached by then, and a view released while attached leaves
/// the plugin's child window parented to a window that is about to go away.
#[test]
fn a_view_that_never_states_a_size_is_detached_before_the_open_fails() {
    let editor = FakeEditor::sized(800, 600);
    editor.states_no_size.store(true, Ordering::Release);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);

    let refusal = wrapper
        .open_gui(ptr::null_mut())
        .expect_err("an editor with no size must refuse to open");

    assert!(
        matches!(
            refusal,
            PluginError::Vst3(Vst3Error::Editor(EditorError::NoStatedSize { .. }))
        ),
        "got: {refusal}"
    );
    assert_eq!(
        refusal.to_string(),
        "[VST3] 'Fake Plugin' would not state a size for its editor"
    );
    let calls = editor.calls();
    let attached = editor
        .position_of("attached")
        .expect("the host must have attached before it could ask again");
    let removed = editor
        .position_of("removed")
        .expect("an attached view must be detached before it is released");
    let released = editor
        .position_of("release")
        .expect("the host must release the view");
    assert!(
        attached < removed && removed < released,
        "the failed open must detach before it releases, got: {calls:?}"
    );
}

/// A closed editor's frame must stop answering for its view. A `resizeView`
/// already in flight on another thread would otherwise be served through a view
/// the close has released — and `setFrame(null)` alone does not stop it, because
/// a plugin may hold the frame past it.
#[test]
fn a_resize_arriving_after_the_editor_closed_is_refused_rather_than_answered() {
    let editor = FakeEditor::sized(800, 600);
    let (window, window_sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    let frame = editor
        .frame
        .lock()
        .expect("frame mutex")
        .clone()
        .expect("the host must install a frame");
    // Retained so the view outlives the editor that owned it: the question is
    // what the host answers, and a released view could not be asked at all.
    // SAFETY: the view is live and owned by the open editor at this point.
    let view = unsafe { ComRef::from_raw(editor.view.load(Ordering::Acquire)) }
        .expect("the fake plugin created a view")
        .to_com_ptr();

    wrapper.close_gui();

    let mut rect = ViewRect {
        left: 0,
        top: 0,
        right: 1024,
        bottom: 768,
    };
    // SAFETY: the frame and the view are both retained by this test.
    let answer = unsafe { frame.resizeView(view.as_ptr(), &mut rect) };

    assert_eq!(
        answer, kInvalidArgument,
        "a frame whose editor is gone must not answer for it"
    );
    assert_eq!(
        editor.on_size(),
        None,
        "no onSize may reach a view the host has released"
    );
    assert_eq!(
        *window_sizes.lock().expect("window size mutex"),
        [(800, 600)],
        "a refused resize must not move the host window"
    );
}

/// A Wayland session has no X11 window id to embed into, and the format's own
/// Wayland route runs through host objects this host does not implement. The
/// refusal has to name them, and it has to come before the plugin is put to the
/// trouble of building a view.
#[test]
fn a_wayland_session_refuses_before_the_plugin_is_asked_for_a_view() {
    let editor = FakeEditor::sized(800, 600);
    let state = state_with_editor(&editor);
    let wrapper = load(&state, COMBINED_CID);
    let controller = wrapper
        .instance
        .controller()
        .expect("the fake plugin has a controller")
        .clone();

    // SAFETY: the null handle is never read — this call is refused for the
    // session it names before the plugin is asked for a view at all.
    let Err(refusal) = (unsafe {
        Vst3Editor::open(
            &controller,
            ptr::null_mut(),
            "Fake Plugin",
            EditorSession::WaylandWithoutXServer,
            None,
            DEFAULT_EDITOR_CONTENT_SCALE,
        )
    }) else {
        panic!("a Wayland session must be refused");
    };

    assert!(
        matches!(refusal, EditorError::SessionRefused { .. }),
        "got: {refusal}"
    );
    let text = refusal.to_string();
    assert!(
        text.contains("IWaylandHost") && text.contains("IWaylandFrame"),
        "the refusal must name the host interfaces that are missing, got: {text}"
    );
    assert_eq!(
        text,
        "[VST3] this is a Wayland session with no X server behind it, and Sourdaw's editor \
         host implements neither IWaylandHost nor IWaylandFrame, so a VST3 editor cannot be \
         embedded ('Fake Plugin')"
    );
    assert_eq!(
        editor.create_view_calls.load(Ordering::Acquire),
        0,
        "the refusal must come before the plugin is asked for a view"
    );
}

/// A run loop is the one host interface whose availability is a platform fact.
/// On Linux an editor cannot run without one; everywhere else the platform's own
/// loop already runs it, and advertising one would invite a plugin onto a path
/// this host has no reason to serve.
#[test]
fn only_linux_offers_a_plugin_editor_a_run_loop() {
    let editor = FakeEditor::sized(800, 600);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    let frame = editor
        .frame
        .lock()
        .expect("frame mutex")
        .clone()
        .expect("the host must install a frame");

    assert_eq!(
        frame.cast::<vst3::Steinberg::Linux::IRunLoop>().is_some(),
        cfg!(target_os = "linux"),
        "a run loop is offered on Linux and nowhere else"
    );
}

/// On Linux the editor's own animation runs on host timers. A registered timer
/// that never fires is an editor that never redraws.
#[cfg(target_os = "linux")]
#[test]
fn a_timer_registered_through_the_frame_fires_until_it_is_unregistered() {
    use vst3::Steinberg::Linux::{IRunLoop, IRunLoopTrait, ITimerHandler, ITimerHandlerTrait};

    #[derive(Default)]
    struct CountingTimer {
        wakes: AtomicU32,
    }

    impl Class for CountingTimer {
        type Interfaces = (ITimerHandler,);
    }

    impl ITimerHandlerTrait for CountingTimer {
        unsafe fn onTimer(&self) {
            self.wakes.fetch_add(1, Ordering::AcqRel);
        }
    }

    let editor = FakeEditor::sized(800, 600);
    let state = state_with_editor(&editor);

    // Drop order: the handler must outlive the run-loop registration owned by
    // `wrapper`, because a panic unwinds locals in reverse declaration order
    // while a sibling test may still be pumping the global registry —
    // dropping the handler first would free it while still registered.
    let timer = ComWrapper::new(CountingTimer::default());
    let raw = timer
        .as_com_ref::<ITimerHandler>()
        .expect("the fake timer implements ITimerHandler")
        .as_ptr();

    let mut wrapper = load(&state, COMBINED_CID);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");
    let run_loop = editor
        .frame
        .lock()
        .expect("frame mutex")
        .clone()
        .expect("the host must install a frame")
        .cast::<IRunLoop>()
        .expect("a Linux editor must be able to get a run loop from its frame");

    // SAFETY: `raw` borrows a live handler this test owns.
    assert_eq!(unsafe { run_loop.registerTimer(raw, 1) }, kResultOk);

    assert!(
        wait_until(|| timer.wakes.load(Ordering::Acquire) > 0),
        "a registered timer must be serviced while the editor is open"
    );

    // SAFETY: the same live handler.
    assert_eq!(unsafe { run_loop.unregisterTimer(raw) }, kResultOk);
    pump_for(std::time::Duration::from_millis(100));
    let settled = timer.wakes.load(Ordering::Acquire);
    pump_for(std::time::Duration::from_millis(100));

    assert_eq!(
        timer.wakes.load(Ordering::Acquire),
        settled,
        "an unregistered timer must stop firing"
    );
}

/// The descriptor is the editor's own connection to the display server. A
/// handler that is not called when it becomes readable is an editor that never
/// processes an event.
#[cfg(target_os = "linux")]
#[test]
fn an_event_handler_registered_through_the_frame_is_called_on_descriptor_readiness() {
    use vst3::Steinberg::Linux::{
        FileDescriptor, IEventHandler, IEventHandlerTrait, IRunLoop, IRunLoopTrait,
    };

    #[derive(Default)]
    struct DrainingEventHandler {
        wakes: AtomicU32,
    }

    impl Class for DrainingEventHandler {
        type Interfaces = (IEventHandler,);
    }

    impl IEventHandlerTrait for DrainingEventHandler {
        unsafe fn onFDIsSet(&self, fd: FileDescriptor) {
            // Drained, as a real editor drains its connection: leaving the byte
            // there would keep the descriptor readable and spin the service.
            let mut byte = 0u8;
            // SAFETY: `fd` is the descriptor the host reports readable, which this
            // test keeps open until after unregistering; `byte` is a local one-byte buffer.
            unsafe { libc::read(fd, std::ptr::addr_of_mut!(byte).cast(), 1) };
            self.wakes.fetch_add(1, Ordering::AcqRel);
        }
    }

    let editor = FakeEditor::sized(800, 600);
    let state = state_with_editor(&editor);

    // Drop order: the handler must outlive the run-loop registration owned by
    // `wrapper`, because a panic unwinds locals in reverse declaration order
    // while a sibling test may still be pumping the global registry —
    // dropping the handler first would free it while still registered.
    let handler = ComWrapper::new(DrainingEventHandler::default());
    let raw = handler
        .as_com_ref::<IEventHandler>()
        .expect("the fake handler implements IEventHandler")
        .as_ptr();

    let mut wrapper = load(&state, COMBINED_CID);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");
    let run_loop = editor
        .frame
        .lock()
        .expect("frame mutex")
        .clone()
        .expect("the host must install a frame")
        .cast::<IRunLoop>()
        .expect("a Linux editor must be able to get a run loop from its frame");

    let mut ends: [libc::c_int; 2] = [0; 2];
    // SAFETY: `ends` is a live two-element array, which is what `pipe` takes.
    assert_eq!(unsafe { libc::pipe(ends.as_mut_ptr()) }, 0);
    let (read_end, write_end) = (ends[0], ends[1]);

    // SAFETY: `raw` borrows a live handler this test owns.
    let registered = unsafe { run_loop.registerEventHandler(raw, read_end) };
    assert_eq!(registered, kResultOk);

    assert!(
        !wait_briefly(|| handler.wakes.load(Ordering::Acquire) > 0),
        "nothing is readable yet, so a handler called here was called on registration"
    );

    // SAFETY: one byte from a live buffer onto an open descriptor.
    let written = unsafe { libc::write(write_end, b"x".as_ptr().cast(), 1) };
    assert_eq!(written, 1);
    assert!(
        wait_until(|| handler.wakes.load(Ordering::Acquire) > 0),
        "a readable descriptor must reach its handler"
    );

    // SAFETY: `raw` still borrows the live handler `handler` owns, registered above.
    let unregistered = unsafe { run_loop.unregisterEventHandler(raw) };
    assert_eq!(unregistered, kResultOk);
    // SAFETY: `write_end` is the pipe's write descriptor this test opened and
    // has not closed; nothing uses it after this.
    unsafe { libc::close(write_end) };
    // SAFETY: `read_end` is the pipe's read descriptor this test opened, no
    // longer registered with the run loop; nothing uses it after this.
    unsafe { libc::close(read_end) };
}

/// Poll for a condition rather than sleeping a fixed time. Nothing services
/// the editor run-loop registry in this process on its own: production gets
/// its pump from Electron's main loop calling `service_editor_run_loops`, and
/// here the test drives that same call itself, standing in for Electron.
#[cfg(target_os = "linux")]
fn wait_until(mut condition: impl FnMut() -> bool) -> bool {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while std::time::Instant::now() < deadline {
        crate::vst3_run_loop::service_editor_run_loops();
        if condition() {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    condition()
}

/// Long enough for a wrongly-eager service to have fired, short enough not to
/// dominate the suite. Pumps the same way `wait_until` does, so a handler
/// that should not fire yet is given every chance to fire wrongly.
#[cfg(target_os = "linux")]
fn wait_briefly(mut condition: impl FnMut() -> bool) -> bool {
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(100);
    while std::time::Instant::now() < deadline {
        crate::vst3_run_loop::service_editor_run_loops();
        if condition() {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    condition()
}

/// Pumps the editor run-loop registry for roughly `duration`, the way
/// `wait_until` and `wait_briefly` do, without waiting on any condition.
/// Used to prove that pumping after an `unregister*` call does not wake a
/// handler that is no longer registered.
#[cfg(target_os = "linux")]
fn pump_for(duration: std::time::Duration) {
    let deadline = std::time::Instant::now() + duration;
    while std::time::Instant::now() < deadline {
        crate::vst3_run_loop::service_editor_run_loops();
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
}

// ── RT-path allocation ──────────────────────────────────────────────────

/// The audio path must not allocate. The queues, the event list, the scratch
/// buffers and the process context are all built during load; a block that
/// grows any of them would allocate on the audio thread.
///
/// Observed rather than asserted by inspection: the counting allocator below
/// records every allocation this thread makes, and the assertion is over the
/// difference across one `process` call.
#[test]
fn a_render_block_performs_no_heap_allocation() {
    let state = FakeState::with_event_input();
    let mut wrapper = load(&state, COMBINED_CID);
    // The first block enters the processing state; measure a steady-state one.
    render(&mut wrapper, 1.0, 128);

    let inputs_left = vec![0.5f32; 128];
    let inputs_right = vec![0.5f32; 128];
    let mut out_left = vec![0.0f32; 128];
    let mut out_right = vec![0.0f32; 128];
    let updates = [HostParameterUpdate {
        param_id: GAIN_PARAM,
        value: 0.5,
        sample_offset: 0,
    }];
    let notes = [host_note(60, 100, 0, true, 0)];

    // A block that carries a full gesture queue rather than a token one: the
    // drain sorts what it collected, and a sort only reaches its allocating
    // path once the slice is long enough. Measuring a one-gesture block would
    // report zero and prove nothing about a busy one.
    for param_id in 0..MAX_PARAMETER_QUEUES as ParamID {
        state.perform_edit_on(param_id, 1.0);
    }

    let inputs: [&[f32]; 2] = [&inputs_left, &inputs_right];
    let mut outputs: Vec<&mut [f32]> = vec![&mut out_left, &mut out_right];

    let before = allocation_count();
    wrapper.process_with_midi_and_parameters(&inputs, &mut outputs, 128, &notes, &updates);
    let after = allocation_count();

    assert_eq!(
        state.parameter_queues_seen.load(Ordering::Acquire),
        MAX_PARAMETER_QUEUES as int32,
        "the measured block was not the busy one this test means to measure"
    );
    assert_eq!(
        after - before,
        0,
        "the render path allocated {} times",
        after - before
    );
}

/// Every point the host stages for one parameter is a point the plugin reads,
/// at its own offset and in order, and a value staged at an offset the queue
/// already holds replaces that point's value. Only the value the points end on can be
/// an echo of the host's own write, so `carries` matches that one and nothing else.
#[test]
fn a_parameter_queue_hands_the_plugin_every_staged_point_at_its_offset() {
    let changes = HostParameterChanges::new();
    changes.stage(5, 0, 0.1);
    changes.stage(5, 0, 0.3);
    changes.stage(5, 10, 0.2);
    changes.stage(5, 200, 0.8);
    changes.stage(9, 100, 0.5);

    let read = |index: usize| {
        let queue = &changes.queues[index];
        // SAFETY: the list and its queues are this test's own live host objects.
        let point_count = unsafe { queue.getPointCount() };
        let points: Vec<(int32, ParamValue)> = (0..point_count)
            .map(|point| {
                let (mut offset, mut value) = (-1, -1.0);
                // SAFETY: as above.
                let result = unsafe { queue.getPoint(point, &mut offset, &mut value) };
                assert_eq!(result, kResultOk);
                (offset, value)
            })
            .collect();
        // SAFETY: as above.
        (unsafe { queue.getParameterId() }, points)
    };

    // SAFETY: as above.
    assert_eq!(unsafe { changes.getParameterCount() }, 2);
    assert_eq!(read(0), (5, vec![(0, 0.3), (10, 0.2), (200, 0.8)]));
    assert_eq!(read(1), (9, vec![(100, 0.5)]));
    assert!(
        changes.carries(5, 0.8),
        "the final value is the host's echo"
    );
    assert!(
        !changes.carries(5, 0.2) && !changes.carries(5, 0.3),
        "an intermediate point is not the value the block ends on"
    );
    assert!(!changes.carries(5, 0.1), "a replaced value is not staged");
    assert!(
        !changes.carries(9, 0.2),
        "a point of another parameter is not an echo"
    );
}

fn read_queue_points(queue: &ComWrapper<HostParamValueQueue>) -> Vec<(int32, ParamValue)> {
    // SAFETY: the queue is this test's own live host object.
    let point_count = unsafe { queue.getPointCount() };
    (0..point_count)
        .map(|point| {
            let (mut offset, mut value) = (-1, -1.0);
            // SAFETY: as above.
            let result = unsafe { queue.getPoint(point, &mut offset, &mut value) };
            assert_eq!(result, kResultOk);
            (offset, value)
        })
        .collect()
}

/// A point staged at an offset the queue already holds replaces that point's
/// value wherever it sits: the third stage lands on offset 50, which is not the
/// last point, so the 100-sample point keeps its place and value.
#[test]
fn a_point_at_a_held_offset_replaces_that_point_wherever_it_sits() {
    let changes = HostParameterChanges::new();
    changes.stage(5, 50, 0.1);
    changes.stage(5, 100, 0.2);
    changes.stage(5, 50, 0.3);

    assert_eq!(
        read_queue_points(&changes.queues[0]),
        vec![(50, 0.3), (100, 0.2)]
    );
}

/// A queue filled to its bound hands the plugin every point, in order, at its
/// own offset: the bound is the engine's admitted depth, not a cut below it.
#[test]
fn a_queue_filled_to_its_bound_hands_the_plugin_every_point_in_order() {
    // The engine's 64-deep pending queue (all one parameter's ramp) plus the
    // staged editor gesture; a literal so lowering the bound cannot shrink the test.
    const ENGINE_DEPTH_AND_GESTURE: usize = 65;
    let changes = HostParameterChanges::new();
    for point in 0..ENGINE_DEPTH_AND_GESTURE {
        changes.stage(3, point as u32 * 2, point as f64 / 100.0);
    }

    let expected: Vec<(int32, ParamValue)> = (0..ENGINE_DEPTH_AND_GESTURE)
        .map(|point| (point as int32 * 2, point as f64 / 100.0))
        .collect();
    assert_eq!(read_queue_points(&changes.queues[0]), expected);
}

/// Past the bound the count stays and the queue ends on the newest value, for
/// the host's own staging as for a plugin's output points.
#[test]
fn a_full_queue_keeps_its_count_and_ends_on_the_newest_value() {
    let changes = HostParameterChanges::new();
    for point in 0..MAX_QUEUE_POINTS + 5 {
        changes.stage(3, point as u32, point as f64 / 1000.0);
    }

    let points = read_queue_points(&changes.queues[0]);
    assert_eq!(points.len(), MAX_QUEUE_POINTS);
    let newest = (MAX_QUEUE_POINTS + 4) as f64 / 1000.0;
    assert_eq!(changes.queues[0].last_value(), Some(newest));
    assert!(changes.carries(3, newest));
    assert!(points.windows(2).all(|pair| pair[0].0 <= pair[1].0));
}

/// A full queue ends on the newest value whatever offset the new point names,
/// including one an earlier middle point already holds.
/// Mutation: test the equal-offset replacement before the full-queue law — the
/// middle point takes 99.0 and the queue ends on its old last value.
#[test]
fn a_full_queue_given_a_point_at_a_middle_offset_still_ends_on_it() {
    let changes = HostParameterChanges::new();
    for point in 0..MAX_QUEUE_POINTS {
        changes.stage(3, point as u32 * 2, point as f64);
    }
    assert_eq!(
        changes.queues[0].last_value(),
        Some((MAX_QUEUE_POINTS - 1) as f64)
    );

    changes.stage(3, 4, 99.0);

    let points = read_queue_points(&changes.queues[0]);
    assert_eq!(points.len(), MAX_QUEUE_POINTS);
    assert_eq!(changes.queues[0].last_value(), Some(99.0));
    assert!(points.windows(2).all(|pair| pair[0].0 <= pair[1].0));
}

/// A plugin may add its points out of offset order; the queue keeps them
/// sorted, as Steinberg's own does, so the value the block settles on is the
/// one at the highest offset, not the last one added.
/// Mutation: append instead of inserting at the sorted position — it settles
/// on 0.2.
#[test]
fn an_output_point_added_below_the_last_offset_is_sorted_into_place() {
    let output = HostParameterChanges::new();
    let id: ParamID = 7;
    let mut index = -1;
    // SAFETY: the list is this test's own live host object; `id` and `index`
    // outlive the call.
    let queue = unsafe { output.addParameterData(&id, &mut index) };
    assert!(!queue.is_null());

    let mut position = -1;
    // SAFETY: the queue is the live one `addParameterData` returned.
    unsafe { output.queues[0].addPoint(300, 0.9, &mut position) };
    assert_eq!(position, 0);
    // SAFETY: as above.
    unsafe { output.queues[0].addPoint(100, 0.2, &mut position) };
    assert_eq!(
        position, 0,
        "the earlier point lands ahead of the later one"
    );

    assert_eq!(
        read_queue_points(&output.queues[0]),
        vec![(100, 0.2), (300, 0.9)]
    );
    assert_eq!(output.settled().collect::<Vec<_>>(), vec![(7, 0.9)]);
}

/// A plugin reporting one parameter at more offsets than the queue holds is
/// settled on the last value it reported, as before the queue was bounded.
#[test]
fn an_output_queue_filled_past_its_bound_settles_on_the_newest_value() {
    let output = HostParameterChanges::new();
    let id: ParamID = 7;
    let mut index = -1;
    // SAFETY: the list is this test's own live host object; `id` and `index`
    // outlive the call.
    let queue = unsafe { output.addParameterData(&id, &mut index) };
    assert!(!queue.is_null());

    for offset in 0..(MAX_QUEUE_POINTS as int32 + 6) {
        let mut position = -1;
        // SAFETY: the queue is the live one `addParameterData` returned.
        let result =
            unsafe { output.queues[0].addPoint(offset, offset as f64 / 1000.0, &mut position) };
        assert_eq!(result, kResultOk, "point {offset} was refused");
    }

    let newest = (MAX_QUEUE_POINTS + 5) as f64 / 1000.0;
    assert_eq!(output.settled().collect::<Vec<_>>(), vec![(7, newest)]);
}

/// The plugin clamps the ramp's last point to a value an earlier point already
/// carried. What it reports is its own correction, not the host's echo.
#[test]
fn a_report_equal_to_an_earlier_point_but_not_the_last_is_not_an_echo() {
    let changes = HostParameterChanges::new();
    changes.stage(5, 0, 1.0);
    changes.stage(5, 200, 1.2);

    assert!(!changes.carries(5, 1.0));
    assert!(changes.carries(5, 1.2));
}
