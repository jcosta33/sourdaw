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

mod component;
mod edit_controller;
mod processor;

use std::cell::Cell;
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex;
use vst3::Steinberg::Vst::{
    BusDirection, BusDirections_, IAudioProcessor, IComponent, IComponentHandler,
    IComponentHandlerTrait, IEditController, IParamValueQueueTrait, IParameterChanges,
    IParameterChangesTrait, MediaType, MediaTypes_, ParamID, RestartFlags_, SpeakerArr,
    SpeakerArrangement,
};
use vst3::Steinberg::{
    int32, kResultOk, tresult, FUnknown, IBStream, IBStreamTrait, IPluginBaseTrait, TUID,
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
pub(crate) const PROBE_CLASSES: int32 = 7;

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
        5 => Some((
            crate::vst3_aux::VST3_AUX_INSTRUMENT_CLASS_ID,
            crate::vst3_aux::AUX_INSTRUMENT_CLASS_NAME,
        )),
        6 => Some((
            crate::vst3_aux::VST3_AUX_REORDERED_CLASS_ID,
            crate::vst3_aux::AUX_REORDERED_CLASS_NAME,
        )),
        _ => None,
    }
}

/// Whether the factory lists `class_id` under the `Instrument` sub-category.
pub(crate) fn is_instrument_class(class_id: &TUID) -> bool {
    *class_id == VST3_RECONFIGURING_INSTRUMENT_CLASS_ID
        || crate::vst3_aux::is_aux_instrument_class(class_id)
}

/// A fresh instance of the probe `class_id` names, or `None` for another id.
pub(crate) fn create(class_id: &TUID) -> Option<ComPtr<FUnknown>> {
    if *class_id == crate::vst3_emitter::VST3_EMITTER_CLASS_ID {
        return crate::vst3_emitter::create();
    }
    if let Some(aux) = crate::vst3_aux::create(class_id) {
        return Some(aux);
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
