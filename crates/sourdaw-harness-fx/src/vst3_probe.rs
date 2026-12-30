//! Purpose-built VST3 classes that each put one hosting rule to the test
//! through the real module loader.
//!
//! The probes are combined classes (component, audio processor and edit controller
//! in one object) that copy their main input to their main output channel by
//! channel and keep a log of the lifecycle calls a host makes on them, which
//! their state chunk carries back out:
//!
//! * **Mono Copy** declares a mono main input and a mono main output, so what
//!   comes out is exactly what the host fed its one input channel.
//! * **Reconfiguring** starts with a stereo input and a mono output and
//!   changes itself when a host writes one of its trigger parameters, then
//!   asks for a restart the way a plugin's controller does: widening its
//!   output to stereo (`kIoChanged`), moving to a six-channel output no stereo
//!   host can feed (`kIoChanged`), or publishing one more parameter
//!   (`kReloadComponent`). Its output gain, `Level`, is held by the processor
//!   alone, so the output shows which writes reached `process`.
//!
//! * **Detector** has a stereo programme and two mono auxiliary inputs, plus
//!   inactive auxiliary rows (a surround input and two outputs) that must stay
//!   unmapped. Each key contributes to a different output channel at a
//!   different gain.
//!
//! Like the rest of the crate, test-only.

use crate::vst3_front::{write_chunk, write_tchar};
use std::cell::Cell;
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex;
use vst3::Steinberg::Vst::{
    AudioBusBuffers, BusDirection, BusDirections_, BusInfo, BusInfo_::BusFlags_, BusTypes_,
    IAudioProcessor, IAudioProcessorTrait, IComponent, IComponentHandler, IComponentHandlerTrait,
    IComponentTrait, IEditController, IEditControllerTrait, IParamValueQueueTrait,
    IParameterChanges, IParameterChangesTrait, IoMode, MediaType, MediaTypes_, ParamID, ParamValue,
    ParameterInfo, ParameterInfo_::ParameterFlags_, ProcessData, ProcessSetup, RestartFlags_,
    RoutingInfo, SpeakerArr, SpeakerArrangement, String128, SymbolicSampleSizes_, TChar,
};
use vst3::Steinberg::{
    int32, kInvalidArgument, kNotImplemented, kResultFalse, kResultOk, tresult, uint32, FIDString,
    FUnknown, IBStream, IBStreamTrait, IPlugView, IPluginBaseTrait, TBool, TUID,
};
use vst3::{uid, Class, ComPtr, ComRef, ComWrapper};

/// The class id of the mono-in, mono-out copy.
pub const VST3_MONO_COPY_CLASS_ID: TUID = uid(0x5D0A_F0E5, 0x4A7C_4F1B, 0x9C3E_2B61, 0x7E0D_F4B1);
/// The class id of the class that reconfigures itself on a trigger write.
pub const VST3_RECONFIGURING_CLASS_ID: TUID =
    uid(0x5D0A_F0E5, 0x4A7C_4F1B, 0x9C3E_2B61, 0x7E0D_F4B2);
/// The class id of the same reconfiguring class, listed as an instrument.
pub const VST3_RECONFIGURING_INSTRUMENT_CLASS_ID: TUID =
    uid(0x5D0A_F0E5, 0x4A7C_4F1B, 0x9C3E_2B61, 0x7E0D_F4B3);
pub const VST3_DETECTOR_CLASS_ID: TUID = uid(0x5D0A_F0E5, 0x4A7C_4F1B, 0x9C3E_2B61, 0x7E0D_F4B5);
const DETECTOR_CLASS_NAME: &str = "Sourdaw Harness Fx Two Detectors";
const MONO_COPY_CLASS_NAME: &str = "Sourdaw Harness Fx Mono Copy";
const RECONFIGURING_CLASS_NAME: &str = "Sourdaw Harness Fx Reconfiguring";
const RECONFIGURING_INSTRUMENT_CLASS_NAME: &str = "Sourdaw Harness Fx Reconfiguring Instrument";

/// How many classes this module adds to the factory's list.
pub(crate) const PROBE_CLASSES: int32 = 5;

/// Writing this above one half widens the output to stereo and asks for
/// `kIoChanged`.
pub const WIDEN_OUTPUT_PARAM_ID: ParamID = 10;
/// Writing this above one half moves the output to six channels — which this
/// class then refuses to narrow — and asks for `kIoChanged`; writing it back
/// below one half returns the output to its width and asks again.
pub const SURROUND_OUTPUT_PARAM_ID: ParamID = 11;
/// Writing this above one half publishes [`ADDED_PARAM_ID`] and asks for
/// `kReloadComponent`.
pub const ADD_PARAMETER_PARAM_ID: ParamID = 12;
/// The parameter a reload publishes.
pub const ADDED_PARAM_ID: ParamID = 13;
/// Writing this above one half asks for `kIoChanged`, and from then on every
/// activation asks for it again from inside `setActive`.
pub const RESTART_FOREVER_PARAM_ID: ParamID = 14;
/// The output gain, held by the processor: it changes only through the
/// parameter changes a `process` call carries, starting at unity.
pub const LEVEL_PARAM_ID: ParamID = 15;
/// Make the detector fixture refuse auxiliary activation.
pub const REFUSE_DETECTOR_PARAM_ID: ParamID = 16;
const TRIGGER_PARAMS: [ParamID; 5] = [
    WIDEN_OUTPUT_PARAM_ID,
    SURROUND_OUTPUT_PARAM_ID,
    ADD_PARAMETER_PARAM_ID,
    RESTART_FOREVER_PARAM_ID,
    LEVEL_PARAM_ID,
];

/// One byte per lifecycle call in the log the state chunk carries.
pub const LOG_DEACTIVATE: u8 = b'd';
pub const LOG_ACTIVATE: u8 = b'a';
pub const LOG_BUS_INFO: u8 = b'i';
pub const LOG_BUS_ARRANGEMENTS: u8 = b'r';
pub const LOG_SETUP_PROCESSING: u8 = b's';
pub const LOG_DETECTOR_ARRANGEMENT_READ: u8 = b'g';
pub const LOG_DETECTOR_A_ACTIVATE: u8 = b'x';
pub const LOG_DETECTOR_B_ACTIVATE: u8 = b'y';

const SURROUND_CHANNELS: usize = 6;

/// The id and name of the probe at `index` in this module's list.
pub(crate) fn class_at(index: int32) -> Option<(TUID, &'static str)> {
    match index {
        0 => Some((VST3_MONO_COPY_CLASS_ID, MONO_COPY_CLASS_NAME)),
        1 => Some((VST3_RECONFIGURING_CLASS_ID, RECONFIGURING_CLASS_NAME)),
        2 => Some((
            VST3_RECONFIGURING_INSTRUMENT_CLASS_ID,
            RECONFIGURING_INSTRUMENT_CLASS_NAME,
        )),
        3 => Some((
            crate::vst3_emitter::VST3_EMITTER_CLASS_ID,
            crate::vst3_emitter::EMITTER_CLASS_NAME,
        )),
        4 => Some((VST3_DETECTOR_CLASS_ID, DETECTOR_CLASS_NAME)),
        _ => None,
    }
}

/// Whether the factory lists `class_id` under the `Instrument` sub-category.
pub(crate) fn is_instrument_class(class_id: &TUID) -> bool {
    *class_id == VST3_RECONFIGURING_INSTRUMENT_CLASS_ID
}

/// A fresh instance of the probe `class_id` names, or `None` for another id.
pub(crate) fn create(class_id: &TUID) -> Option<ComPtr<FUnknown>> {
    if *class_id == crate::vst3_emitter::VST3_EMITTER_CLASS_ID {
        return crate::vst3_emitter::create();
    }
    let detector = *class_id == VST3_DETECTOR_CLASS_ID;
    let (inputs, outputs) = if detector {
        (2, 2)
    } else if *class_id == VST3_MONO_COPY_CLASS_ID {
        (1, 1)
    } else if *class_id == VST3_RECONFIGURING_CLASS_ID
        || *class_id == VST3_RECONFIGURING_INSTRUMENT_CLASS_ID
    {
        (2, 1)
    } else {
        return None;
    };
    ComWrapper::new(Probe::new(inputs, outputs, detector)).to_com_ptr::<FUnknown>()
}

thread_local! {
    // The fixture is a dlopened cdylib. A const marker with no destructor
    // distinguishes threads without scheduling cleanup after the module unloads.
    static THREAD_MARKER: Cell<u8> = const { Cell::new(0) };
}

fn current_thread_marker() -> usize {
    THREAD_MARKER.with(|marker| ptr::from_ref(marker).addr())
}

const DETECTOR_PROGRAMME_ROW: usize = 1;
const KEY_A_ROW: usize = 2;
const KEY_B_ROW: usize = 3;
const SETTER_TRACE_TOKEN: &[u8] = b"sourdaw:vst3:setter-trace:v1";

struct DetectorProbe {
    ui_thread: usize,
    trace_state_setters: AtomicBool,
    active_buses: AtomicUsize,
    component_active: AtomicBool,
    setup_complete: AtomicBool,
    ambiguous: AtomicBool,
    widened_output: AtomicBool,
    refuse: AtomicBool,
}

struct Probe {
    detector: Option<DetectorProbe>,
    /// Main input channels the class declares and runs.
    inputs: usize,
    /// Main output channels the class declares and runs.
    outputs: AtomicUsize,
    /// Whether the class runs only its six-channel output.
    surround: AtomicBool,
    extra_parameter: AtomicBool,
    /// Whether every activation asks for another bus restart.
    restarts_forever: AtomicBool,
    /// `Level` as the processor holds it.
    level: AtomicU64,
    /// Whether the host has this class in the processing state.
    processing: AtomicBool,
    trigger_values: [AtomicU64; TRIGGER_PARAMS.len()],
    handler: AtomicPtr<IComponentHandler>,
    log: Mutex<Vec<u8>>,
}

impl Class for Probe {
    type Interfaces = (IComponent, IAudioProcessor, IEditController);
}

impl Probe {
    fn new(inputs: usize, outputs: usize, detector: bool) -> Self {
        Self {
            detector: detector.then(|| DetectorProbe {
                ui_thread: current_thread_marker(),
                trace_state_setters: AtomicBool::new(false),
                active_buses: AtomicUsize::new(0),
                component_active: AtomicBool::new(false),
                setup_complete: AtomicBool::new(false),
                ambiguous: AtomicBool::new(false),
                widened_output: AtomicBool::new(false),
                refuse: AtomicBool::new(false),
            }),
            inputs,
            outputs: AtomicUsize::new(outputs),
            surround: AtomicBool::new(false),
            extra_parameter: AtomicBool::new(false),
            restarts_forever: AtomicBool::new(false),
            level: AtomicU64::new(1f64.to_bits()),
            processing: AtomicBool::new(false),
            trigger_values: std::array::from_fn(|_| AtomicU64::new(0f64.to_bits())),
            handler: AtomicPtr::new(ptr::null_mut()),
            log: Mutex::new(Vec::new()),
        }
    }

    /// Control path only: every logged call is one VST3 binds to the UI
    /// thread, so the lock never meets `process`.
    fn record(&self, call: u8) {
        self.log
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(call);
    }

    fn detector_on_wrong_thread(&self) -> bool {
        self.detector
            .as_ref()
            .is_some_and(|detector| detector.ui_thread != current_thread_marker())
    }

    unsafe fn arm_setter_trace(&self, state: *mut IBStream) {
        let Some(detector) = &self.detector else {
            return;
        };
        if detector.trace_state_setters.load(Ordering::Relaxed) {
            return;
        }

        // SAFETY: the setter's caller supplies a live stream for this call.
        let Some(stream) = (unsafe { ComRef::from_raw(state) }) else {
            return;
        };
        let mut token = [0u8; SETTER_TRACE_TOKEN.len() + 1];
        let mut read = 0;
        // SAFETY: the stack buffer is writable for its declared length.
        let result =
            unsafe { stream.read(token.as_mut_ptr().cast(), token.len() as int32, &mut read) };
        if result == kResultOk
            && read == SETTER_TRACE_TOKEN.len() as int32
            && &token[..SETTER_TRACE_TOKEN.len()] == SETTER_TRACE_TOKEN
        {
            detector.trace_state_setters.store(true, Ordering::Relaxed);
        }
    }

    fn record_state_setter(&self, operation: u8) {
        let Some(detector) = &self.detector else {
            return;
        };
        if !detector.trace_state_setters.load(Ordering::Relaxed) {
            return;
        }

        let thread = if self.detector_on_wrong_thread() {
            b'w'
        } else {
            b'o'
        };
        self.log
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .extend_from_slice(&[operation, thread]);
    }

    fn audio_bus_count(&self, direction: BusDirection) -> int32 {
        if self.detector.is_none() {
            return 1;
        }
        if direction == BusDirections_::kInput as BusDirection {
            4
        } else {
            3
        }
    }

    fn bus_arrangement(
        &self,
        direction: BusDirection,
        row: usize,
        widened_output: bool,
    ) -> SpeakerArrangement {
        if self.detector.is_none() || row == DETECTOR_PROGRAMME_ROW {
            return arrangement_of(self.channels(direction));
        }
        if direction == BusDirections_::kInput as BusDirection {
            return if row == 0 {
                SpeakerArr::k51
            } else {
                SpeakerArr::kMono
            };
        }
        if row == 0 {
            SpeakerArr::kMono
        } else if widened_output {
            SpeakerArr::k51
        } else {
            SpeakerArr::kStereo
        }
    }

    fn output_channels(&self) -> usize {
        if self.surround.load(Ordering::Relaxed) {
            SURROUND_CHANNELS
        } else {
            self.outputs.load(Ordering::Relaxed)
        }
    }

    fn channels(&self, direction: BusDirection) -> usize {
        if direction == BusDirections_::kInput as BusDirection {
            self.inputs
        } else {
            self.output_channels()
        }
    }

    /// Reconfigure as `id` names, then ask the host for the restart that
    /// change needs, from the controller as a plugin does.
    fn trigger(&self, id: ParamID) {
        let flag = match id {
            WIDEN_OUTPUT_PARAM_ID => {
                if let Some(detector) = &self.detector {
                    detector.ambiguous.store(true, Ordering::Relaxed);
                }
                self.outputs.store(2, Ordering::Relaxed);
                RestartFlags_::kIoChanged
            }
            SURROUND_OUTPUT_PARAM_ID => {
                self.surround.store(true, Ordering::Relaxed);
                RestartFlags_::kIoChanged
            }
            ADD_PARAMETER_PARAM_ID => {
                self.extra_parameter.store(true, Ordering::Relaxed);
                RestartFlags_::kReloadComponent
            }
            RESTART_FOREVER_PARAM_ID => {
                self.restarts_forever.store(true, Ordering::Relaxed);
                RestartFlags_::kIoChanged
            }
            _ => return,
        };
        self.ask_for_restart(flag);
    }

    /// Undo the reconfiguration `id` names when its value falls back below
    /// one half, and ask for the restart that needs.
    fn release(&self, id: ParamID) {
        if id == WIDEN_OUTPUT_PARAM_ID {
            if let Some(detector) = &self.detector {
                detector.ambiguous.store(false, Ordering::Relaxed);
                self.ask_for_restart(RestartFlags_::kIoChanged);
            }
        }
        if id == SURROUND_OUTPUT_PARAM_ID {
            self.surround.store(false, Ordering::Relaxed);
            self.ask_for_restart(RestartFlags_::kIoChanged);
        }
    }

    /// Adopt the last `Level` the call's parameter changes carry.
    ///
    /// # Safety
    /// `changes` must be the live input list of the current `process` call.
    unsafe fn adopt_level(&self, changes: ComRef<'_, IParameterChanges>) {
        // SAFETY: the list is live for this call.
        let count = unsafe { changes.getParameterCount() };
        for index in 0..count {
            // SAFETY: `index` is below the count the list reported.
            let queue = unsafe { changes.getParameterData(index) };
            // SAFETY: a queue pointer the list just handed out, live for the call.
            let Some(queue) = (unsafe { ComRef::from_raw(queue) }) else {
                continue;
            };
            // SAFETY: a live queue.
            if unsafe { queue.getParameterId() } != LEVEL_PARAM_ID {
                continue;
            }
            // SAFETY: a live queue.
            let points = unsafe { queue.getPointCount() };
            if points <= 0 {
                continue;
            }
            let (mut offset, mut value) = (0, 0.0);
            // SAFETY: `points - 1` is the last point; both out parameters are locals.
            let read = unsafe { queue.getPoint(points - 1, &mut offset, &mut value) };
            if read == kResultOk {
                self.level.store(value.to_bits(), Ordering::Relaxed);
            }
        }
    }

    /// Call the host's `restartComponent`, as a plugin does from its own call.
    fn ask_for_restart(&self, flag: int32) {
        // SAFETY: the host handed this pointer to `setComponentHandler` and
        // keeps the handler alive until it clears it.
        if let Some(handler) = unsafe { ComRef::from_raw(self.handler.load(Ordering::Acquire)) } {
            // SAFETY: a live handler, called from inside one of this plugin's
            // own calls.
            unsafe { handler.restartComponent(flag) };
        }
    }

    fn parameter_ids(&self) -> impl Iterator<Item = ParamID> {
        let extra = self
            .extra_parameter
            .load(Ordering::Relaxed)
            .then_some(ADDED_PARAM_ID);
        TRIGGER_PARAMS
            .into_iter()
            .chain(extra)
            .chain(self.detector.as_ref().map(|_| REFUSE_DETECTOR_PARAM_ID))
    }

    fn trigger_slot(id: ParamID) -> Option<usize> {
        TRIGGER_PARAMS.iter().position(|trigger| *trigger == id)
    }
}

fn is_audio(media: MediaType) -> bool {
    media == MediaTypes_::kAudio as MediaType
}

fn is_direction(direction: BusDirection) -> bool {
    direction == BusDirections_::kInput as BusDirection
        || direction == BusDirections_::kOutput as BusDirection
}

/// The speaker arrangement this class states for a bus of `channels`.
fn arrangement_of(channels: usize) -> SpeakerArrangement {
    match channels {
        1 => SpeakerArr::kMono,
        2 => SpeakerArr::kStereo,
        _ => SpeakerArr::k51,
    }
}

impl IPluginBaseTrait for Probe {
    unsafe fn initialize(&self, _context: *mut FUnknown) -> tresult {
        kResultOk
    }

    unsafe fn terminate(&self) -> tresult {
        kResultOk
    }
}

impl IComponentTrait for Probe {
    unsafe fn getControllerClassId(&self, _class_id: *mut TUID) -> tresult {
        kNotImplemented
    }

    unsafe fn setIoMode(&self, _mode: IoMode) -> tresult {
        kResultOk
    }

    unsafe fn getBusCount(&self, media: MediaType, direction: BusDirection) -> int32 {
        if is_audio(media) && is_direction(direction) {
            self.audio_bus_count(direction)
        } else {
            0
        }
    }

    unsafe fn getBusInfo(
        &self,
        media: MediaType,
        direction: BusDirection,
        index: int32,
        bus: *mut BusInfo,
    ) -> tresult {
        if !is_audio(media)
            || !is_direction(direction)
            || !(0..self.audio_bus_count(direction)).contains(&index)
            || bus.is_null()
            || self.detector_on_wrong_thread()
        {
            return kInvalidArgument;
        }
        self.record(LOG_BUS_INFO);
        // SAFETY: `bus` is a valid out parameter.
        let bus = unsafe { &mut *bus };
        bus.mediaType = media;
        bus.direction = direction;
        let widened_output = self
            .detector
            .as_ref()
            .is_some_and(|detector| detector.ambiguous.load(Ordering::Relaxed));
        bus.channelCount = self
            .bus_arrangement(direction, index as usize, widened_output)
            .count_ones() as int32;
        if let Some(detector) = &self.detector {
            let name = match (
                direction == BusDirections_::kInput as BusDirection,
                index as usize,
            ) {
                (_, DETECTOR_PROGRAMME_ROW) => "Main",
                (true, KEY_A_ROW) => "Key A",
                (true, KEY_B_ROW) if !detector.ambiguous.load(Ordering::Relaxed) => "Key B",
                (true, KEY_B_ROW) => "Key A",
                (true, _) => "Inactive Surround Input",
                (false, 0) => "Inactive Mono Output",
                (false, _) => "Inactive Widening Output",
            };
            if index as usize != DETECTOR_PROGRAMME_ROW {
                write_tchar(&mut bus.name, name);
                bus.busType = BusTypes_::kAux as int32;
                bus.flags = 0;
                return kResultOk;
            }
        }
        write_tchar(&mut bus.name, "Main");
        bus.busType = BusTypes_::kMain as int32;
        bus.flags = BusFlags_::kDefaultActive as uint32;
        kResultOk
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
        media: MediaType,
        direction: BusDirection,
        index: int32,
        state: TBool,
    ) -> tresult {
        let Some(detector) = &self.detector else {
            return kResultOk;
        };
        if self.detector_on_wrong_thread() || detector.component_active.load(Ordering::Relaxed) {
            return kResultFalse;
        }
        if !is_audio(media) || index as usize == DETECTOR_PROGRAMME_ROW {
            return kResultOk;
        }
        let row = index as usize;
        if direction != BusDirections_::kInput as BusDirection
            || !matches!(row, KEY_A_ROW | KEY_B_ROW)
        {
            return if state == 0 {
                kResultOk
            } else {
                kInvalidArgument
            };
        }
        if state == 0 {
            detector
                .active_buses
                .fetch_and(!(1 << index), Ordering::Relaxed);
            return kResultOk;
        }
        self.record(if row == KEY_A_ROW {
            LOG_DETECTOR_A_ACTIVATE
        } else {
            LOG_DETECTOR_B_ACTIVATE
        });
        if !detector.setup_complete.load(Ordering::Relaxed)
            || detector.refuse.load(Ordering::Relaxed)
        {
            return kResultFalse;
        }
        detector
            .active_buses
            .fetch_or(1 << index, Ordering::Relaxed);
        kResultOk
    }

    unsafe fn setActive(&self, state: TBool) -> tresult {
        if self.detector_on_wrong_thread() {
            return kResultFalse;
        }
        if let Some(detector) = &self.detector {
            if state != 0 {
                detector.widened_output.store(
                    detector.ambiguous.load(Ordering::Relaxed),
                    Ordering::Relaxed,
                );
            }
            detector
                .component_active
                .store(state != 0, Ordering::Relaxed);
        }
        self.record(if state != 0 {
            LOG_ACTIVATE
        } else {
            LOG_DEACTIVATE
        });
        if state != 0 && self.restarts_forever.load(Ordering::Relaxed) {
            self.ask_for_restart(RestartFlags_::kIoChanged);
        }
        kResultOk
    }

    unsafe fn setState(&self, state: *mut IBStream) -> tresult {
        // SAFETY: the host supplies a live stream for this setter.
        unsafe { self.arm_setter_trace(state) };
        self.record_state_setter(b'C');
        kResultOk
    }

    /// The lifecycle log, one byte per call.
    unsafe fn getState(&self, state: *mut IBStream) -> tresult {
        let log = self
            .log
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        // SAFETY: the host passes a live stream for this call.
        unsafe { write_chunk(state, &log) }
    }
}

impl IAudioProcessorTrait for Probe {
    /// Accepts exactly the widths the class declares, as a plugin with fixed
    /// buses does.
    unsafe fn setBusArrangements(
        &self,
        inputs: *mut SpeakerArrangement,
        num_ins: int32,
        outputs: *mut SpeakerArrangement,
        num_outs: int32,
    ) -> tresult {
        self.record(LOG_BUS_ARRANGEMENTS);
        let input_direction = BusDirections_::kInput as BusDirection;
        let output_direction = BusDirections_::kOutput as BusDirection;
        if num_ins != self.audio_bus_count(input_direction)
            || num_outs != self.audio_bus_count(output_direction)
            || inputs.is_null()
            || outputs.is_null()
            || self.detector_on_wrong_thread()
        {
            return kResultFalse;
        }
        let widened_output = self
            .detector
            .as_ref()
            .is_some_and(|detector| detector.ambiguous.load(Ordering::Relaxed));
        // SAFETY: the non-null pointers cover the counts validated above.
        let inputs = unsafe { std::slice::from_raw_parts(inputs, num_ins as usize) };
        // SAFETY: likewise for outputs.
        let outputs = unsafe { std::slice::from_raw_parts(outputs, num_outs as usize) };
        for (direction, buses) in [(input_direction, inputs), (output_direction, outputs)] {
            if buses.iter().copied().enumerate().any(|(row, arrangement)| {
                arrangement != self.bus_arrangement(direction, row, widened_output)
            }) {
                return kResultFalse;
            }
        }
        kResultOk
    }

    unsafe fn getBusArrangement(
        &self,
        direction: BusDirection,
        index: int32,
        arrangement: *mut SpeakerArrangement,
    ) -> tresult {
        if !is_direction(direction)
            || !(0..self.audio_bus_count(direction)).contains(&index)
            || arrangement.is_null()
            || self.detector_on_wrong_thread()
        {
            return kInvalidArgument;
        }
        if self.detector.is_some() {
            self.record(LOG_DETECTOR_ARRANGEMENT_READ);
        }
        let widened_output = self
            .detector
            .as_ref()
            .is_some_and(|detector| detector.ambiguous.load(Ordering::Relaxed));
        // SAFETY: `arrangement` is a valid out parameter.
        unsafe { *arrangement = self.bus_arrangement(direction, index as usize, widened_output) };
        kResultOk
    }

    unsafe fn canProcessSampleSize(&self, symbolic_sample_size: int32) -> tresult {
        if symbolic_sample_size == SymbolicSampleSizes_::kSample32 as int32 {
            kResultOk
        } else {
            kResultFalse
        }
    }

    unsafe fn getLatencySamples(&self) -> uint32 {
        0
    }

    unsafe fn setupProcessing(&self, setup: *mut ProcessSetup) -> tresult {
        if setup.is_null() || self.detector_on_wrong_thread() {
            return kInvalidArgument;
        }
        self.record(LOG_SETUP_PROCESSING);
        if let Some(detector) = &self.detector {
            detector.setup_complete.store(true, Ordering::Relaxed);
        }
        kResultOk
    }

    /// A start while already processing is a host leaving the state behind,
    /// which VST3 does not allow, so it is refused: a host that forgot a
    /// `setProcessing(0)` hears this class pass its next blocks through.
    unsafe fn setProcessing(&self, state: TBool) -> tresult {
        if state == 0 {
            self.processing.store(false, Ordering::Relaxed);
            return kResultOk;
        }
        if self.processing.swap(true, Ordering::Relaxed) {
            return kResultFalse;
        }
        kResultOk
    }

    /// Copy each input channel, scaled by `Level`, to the output channel of the
    /// same index, and silence any output channel past the input's width.
    /// Allocation- and lock-free.
    unsafe fn process(&self, data: *mut ProcessData) -> tresult {
        if data.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: the host passes a live `ProcessData` for this call.
        let data = unsafe { &*data };
        // SAFETY: the input list is live for this call, or null.
        if let Some(changes) = unsafe { ComRef::from_raw(data.inputParameterChanges) } {
            // SAFETY: the current call's live input list.
            unsafe { self.adopt_level(changes) };
        }
        if data.numSamples <= 0 {
            return kResultOk;
        }
        let programme_row = if let Some(detector) = &self.detector {
            // SAFETY: the process call supplies the declared bus arrays.
            if !unsafe { self.detector_bus_tables_valid(data, detector) } {
                return kResultFalse;
            }
            DETECTOR_PROGRAMME_ROW
        } else {
            if data.numOutputs < 1 || data.outputs.is_null() {
                return kResultOk;
            }
            0
        };
        let level = f64::from_bits(self.level.load(Ordering::Relaxed)) as f32;
        // SAFETY: the output bus array has the validated programme row.
        let output = unsafe { data.outputs.add(programme_row) };
        // SAFETY: the programme descriptor is live for this call.
        let output = unsafe { &*output };
        // SAFETY: reading the union's 32-bit arm, the only size this class accepts.
        let out_table = unsafe { output.__field0.channelBuffers32 };
        if out_table.is_null() {
            return kResultOk;
        }
        let (in_table, in_width) = if data.numInputs < 1 || data.inputs.is_null() {
            (ptr::null_mut(), 0)
        } else {
            // SAFETY: the input bus array has the validated programme row.
            let input = unsafe { data.inputs.add(programme_row) };
            // SAFETY: the programme descriptor is live for this call.
            let input = unsafe { &*input };
            // SAFETY: as above, for the input bus.
            let table = unsafe { input.__field0.channelBuffers32 };
            (table, input.numChannels.max(0) as usize)
        };
        let frames = data.numSamples as usize;
        for channel in 0..output.numChannels.max(0) as usize {
            // SAFETY: `channel < numChannels`, inside the output channel table.
            let slot = unsafe { out_table.add(channel) };
            // SAFETY: `slot` points at an initialised entry of that table.
            let target = unsafe { *slot };
            if target.is_null() {
                continue;
            }
            // SAFETY: the host's channel buffer holds `numSamples` frames.
            let target = unsafe { std::slice::from_raw_parts_mut(target, frames) };
            let source = if in_table.is_null() || channel >= in_width {
                ptr::null_mut()
            } else {
                // SAFETY: `channel < in_width`, inside the input channel table.
                let slot = unsafe { in_table.add(channel) };
                // SAFETY: `slot` points at an initialised entry of that table.
                unsafe { *slot }
            };
            if source.is_null() {
                target.fill(0.0);
                continue;
            }
            // SAFETY: the host's channel buffer holds `numSamples` frames.
            let source = unsafe { std::slice::from_raw_parts(source, frames) };
            for (out, sample) in target.iter_mut().zip(source) {
                *out = sample * level;
            }
            if let Some(detector) = &self.detector {
                let row = KEY_A_ROW + channel;
                if detector.active_buses.load(Ordering::Relaxed) & (1 << row) != 0 {
                    // SAFETY: the validated input array includes this detector row.
                    let bus = unsafe { data.inputs.add(row) };
                    // SAFETY: the detector descriptor is live for this call.
                    let bus = unsafe { &*bus };
                    // SAFETY: this fixture accepts only 32-bit samples.
                    let table = unsafe { bus.__field0.channelBuffers32 };
                    // SAFETY: the mono table was validated before sample access.
                    let source = unsafe { *table };
                    // SAFETY: the active scratch covers the current block.
                    let samples = unsafe { std::slice::from_raw_parts(source, frames) };
                    let tag = if row == KEY_A_ROW { 2.0 } else { 4.0 };
                    for (out, sample) in target.iter_mut().zip(samples) {
                        *out += sample * tag;
                    }
                }
            }
        }
        kResultOk
    }

    unsafe fn getTailSamples(&self) -> uint32 {
        0
    }
}

impl Probe {
    /// Check the ABI shape before reading any samples. A missing table is a
    /// process refusal even on an inactive row, where the slots must be null.
    ///
    /// # Safety
    /// Non-null bus arrays and channel tables must cover the widths declared
    /// by the current process call.
    unsafe fn detector_bus_tables_valid(
        &self,
        data: &ProcessData,
        detector: &DetectorProbe,
    ) -> bool {
        let active_keys = detector.active_buses.load(Ordering::Relaxed);
        let widened_output = detector.widened_output.load(Ordering::Relaxed);
        for (direction, rows, count, active) in [
            (
                BusDirections_::kInput as BusDirection,
                data.inputs,
                data.numInputs,
                active_keys,
            ),
            (
                BusDirections_::kOutput as BusDirection,
                data.outputs,
                data.numOutputs,
                0,
            ),
        ] {
            if count != self.audio_bus_count(direction) || rows.is_null() {
                return false;
            }
            // SAFETY: the non-null bus array covers the validated row count.
            let rows: &[AudioBusBuffers] =
                unsafe { std::slice::from_raw_parts(rows, count as usize) };
            for (row, bus) in rows.iter().enumerate() {
                let width = self
                    .bus_arrangement(direction, row, widened_output)
                    .count_ones();
                if bus.numChannels != width as int32 {
                    return false;
                }
                // SAFETY: this fixture accepts only 32-bit samples.
                let table = unsafe { bus.__field0.channelBuffers32 };
                if table.is_null() {
                    return false;
                }
                // SAFETY: the table is non-null and the declared width matches the arrangement.
                let slots = unsafe { std::slice::from_raw_parts(table, width as usize) };
                let active = row == DETECTOR_PROGRAMME_ROW || active & (1 << row) != 0;
                if active {
                    if slots.iter().any(|slot| slot.is_null()) {
                        return false;
                    }
                } else if bus.silenceFlags != (1 << width) - 1
                    || slots.iter().any(|slot| !slot.is_null())
                {
                    return false;
                }
            }
        }
        true
    }
}

impl IEditControllerTrait for Probe {
    unsafe fn setComponentState(&self, _state: *mut IBStream) -> tresult {
        self.record_state_setter(b'V');
        kResultOk
    }

    unsafe fn setState(&self, _state: *mut IBStream) -> tresult {
        self.record_state_setter(b'E');
        kResultOk
    }

    unsafe fn getState(&self, _state: *mut IBStream) -> tresult {
        kResultOk
    }

    unsafe fn getParameterCount(&self) -> int32 {
        self.parameter_ids().count() as int32
    }

    unsafe fn getParameterInfo(&self, index: int32, info: *mut ParameterInfo) -> tresult {
        let Some(id) = usize::try_from(index)
            .ok()
            .and_then(|index| self.parameter_ids().nth(index))
        else {
            return kInvalidArgument;
        };
        if info.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `info` is a valid out parameter.
        let info = unsafe { &mut *info };
        info.id = id;
        let title = match id {
            ADDED_PARAM_ID => "Added",
            LEVEL_PARAM_ID => "Level",
            _ => "Trigger",
        };
        write_tchar(&mut info.title, title);
        write_tchar(&mut info.shortTitle, title);
        write_tchar(&mut info.units, "");
        info.stepCount = 0;
        info.defaultNormalizedValue = 0.0;
        info.unitId = 0;
        info.flags = ParameterFlags_::kCanAutomate as int32;
        kResultOk
    }

    unsafe fn getParamStringByValue(
        &self,
        _id: ParamID,
        _value_normalized: ParamValue,
        _string: *mut String128,
    ) -> tresult {
        kNotImplemented
    }

    unsafe fn getParamValueByString(
        &self,
        _id: ParamID,
        _string: *mut TChar,
        _value_normalized: *mut ParamValue,
    ) -> tresult {
        kNotImplemented
    }

    unsafe fn normalizedParamToPlain(&self, _id: ParamID, normalized: ParamValue) -> ParamValue {
        normalized
    }

    unsafe fn plainParamToNormalized(&self, _id: ParamID, plain: ParamValue) -> ParamValue {
        plain
    }

    unsafe fn getParamNormalized(&self, id: ParamID) -> ParamValue {
        Self::trigger_slot(id).map_or(0.0, |slot| {
            f64::from_bits(self.trigger_values[slot].load(Ordering::Relaxed))
        })
    }

    /// A trigger fires when its value crosses above one half.
    unsafe fn setParamNormalized(&self, id: ParamID, value: ParamValue) -> tresult {
        if id == REFUSE_DETECTOR_PARAM_ID {
            let Some(detector) = &self.detector else {
                return kInvalidArgument;
            };
            detector.refuse.store(value > 0.5, Ordering::Relaxed);
            return kResultOk;
        }
        let Some(slot) = Self::trigger_slot(id) else {
            return if id == ADDED_PARAM_ID && self.extra_parameter.load(Ordering::Relaxed) {
                kResultOk
            } else {
                kInvalidArgument
            };
        };
        let previous =
            f64::from_bits(self.trigger_values[slot].swap(value.to_bits(), Ordering::Relaxed));
        if previous <= 0.5 && value > 0.5 {
            self.trigger(id);
        } else if previous > 0.5 && value <= 0.5 {
            self.release(id);
        }
        kResultOk
    }

    unsafe fn setComponentHandler(&self, handler: *mut IComponentHandler) -> tresult {
        self.handler.store(handler, Ordering::Release);
        kResultOk
    }

    unsafe fn createView(&self, _name: FIDString) -> *mut IPlugView {
        ptr::null_mut()
    }
}
