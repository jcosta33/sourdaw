//! A VST3 class that talks back through `process`: the outputs a host must
//! hear from a processor.
//!
//! Every call it reports, in `outputParameterChanges`, a read-only meter (the
//! block's input peak). Whenever the host hands it `Drive` it echoes the value
//! straight back at the `f32` precision it holds it in, as wrapper-generated
//! plugins do — or, above
//! [`DRIVE_CEILING`], reports the ceiling it clamped the value to — and reports
//! the dependent control `Drive` moves (half of the value it kept). For every note it is handed it emits
//! the note an octave up, one frame later, in `outputEvents`. Audio passes
//! through unchanged.
//!
//! Two writes put the host's guards to the test: with `Drive` it also claims an
//! output queue for [`EMPTY_CLAIM_PARAM_ID`] and adds no point to it, and a
//! write to [`REFUSE_PARAM_ID`] makes it report [`REFUSED_REPORT`] for the
//! modulated control, emit its marker and notes, and then fail the call.
//!
//! The controller half holds only what the host tells it, so a test reads
//! through the controller exactly what the host forwarded.

mod process;

use crate::vst3_front::{write_chunk, write_tchar};
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicU8, Ordering};
use std::sync::Mutex;
use vst3::Steinberg::Vst::{
    BusDirection, BusDirections_, BusInfo, BusInfo_::BusFlags_, BusTypes_, CtrlNumber,
    IAudioProcessor, IComponent, IComponentHandler, IComponentHandlerTrait, IComponentTrait,
    IEditController, IEditControllerTrait, IMidiMapping, IMidiMappingTrait, IoMode, MediaType,
    MediaTypes_, ParamID, ParamValue, ParameterInfo, ParameterInfo_::ParameterFlags_,
    RestartFlags_, RoutingInfo, String128, TChar,
};
use vst3::Steinberg::{
    int32, kInvalidArgument, kNotImplemented, kResultFalse, kResultOk, tresult, uint32, FIDString,
    FUnknown, IBStream, IBStreamTrait, IPlugView, IPluginBaseTrait, TBool, TUID,
};
use vst3::{uid, Class, ComPtr, ComRef, ComWrapper};

/// The class id of the emitting class.
pub const VST3_EMITTER_CLASS_ID: TUID = uid(0x5D0A_F0E5, 0x4A7C_4F1B, 0x9C3E_2B61, 0x7E0D_F4C1);
pub(crate) const EMITTER_CLASS_NAME: &str = "Sourdaw Harness Fx Emitter";

/// The control the host writes. Echoed back on every call that carries it.
pub const DRIVE_PARAM_ID: ParamID = 20;
/// The highest `Drive` the processor keeps: a write above it is clamped, and
/// the clamped value is what the processor reports.
pub const DRIVE_CEILING: ParamValue = 0.9;
/// A read-only readout: the block's input peak.
pub const METER_PARAM_ID: ParamID = 21;
/// A control the processor moves itself: half of `Drive`, whenever `Drive`
/// moves.
pub const MODULATED_PARAM_ID: ParamID = 22;
const PARAMS: [ParamID; 3] = [DRIVE_PARAM_ID, METER_PARAM_ID, MODULATED_PARAM_ID];

/// An output queue the processor claims on every `Drive` write and never
/// fills. Not a declared parameter: only the host's output list sees it.
pub const EMPTY_CLAIM_PARAM_ID: ParamID = 23;
/// Writing this makes the processor report [`REFUSED_REPORT`], emit the
/// [`DRIVE_MARKER_PITCH`] note and its notes, and then refuse the call, so even
/// an idle flush with no input notes writes a note it then disowns. Not a
/// declared parameter.
pub const REFUSE_PARAM_ID: ParamID = 24;
/// Writing this makes the processor emit, before anything else in the call, a
/// note of each shape a host must refuse — a non-finite velocity, a pitch
/// outside 0..=127, an offset outside the block — and then two well-formed
/// notes of [`WELL_FORMED_PITCH`]: one at [`QUIET_VELOCITY`] on frame 0 and
/// one at full velocity on the block's last frame. Not a declared parameter.
pub const MALFORMED_PARAM_ID: ParamID = 25;
/// A note-on velocity that rounds to MIDI velocity 0.
pub const QUIET_VELOCITY: f32 = 0.001;
/// The pitch of the malformed notes that have a valid one, and of the
/// well-formed note that follows them.
pub const WELL_FORMED_PITCH: i16 = 2;
/// Writing this makes the processor emit [`FLOOD_NOTES`] notes, before
/// anything else in the call. Not a declared parameter.
pub const FLOOD_PARAM_ID: ParamID = 26;
/// More notes than a host should take from one call.
pub const FLOOD_NOTES: usize = 1100;
/// Writing this makes the processor report [`EXTRA_REPORT_COUNT`] further
/// ids, from [`EXTRA_REPORT_BASE_ID`], before anything else in the call. None
/// of them is a declared parameter.
pub const EXTRA_REPORTS_PARAM_ID: ParamID = 27;
/// The first of those ids.
pub const EXTRA_REPORT_BASE_ID: ParamID = 1_000;
/// More ids than one output list should have queues for.
pub const EXTRA_REPORT_COUNT: u32 = 70;
/// Writing this makes the processor end the call reporting 1.5 for `Drive`.
/// Not a declared parameter.
pub const ABOVE_RANGE_PARAM_ID: ParamID = 28;
/// Writing this makes the processor end the call reporting -0.5 for `Drive`.
/// Not a declared parameter.
pub const BELOW_RANGE_PARAM_ID: ParamID = 29;
/// Writing this makes the processor emit one note on each of channels 16, -1,
/// 0 and 15, in that order. Not a declared parameter.
pub const CHANNEL_NOTES_PARAM_ID: ParamID = 30;
/// Writing this to the controller makes the meter writable (from 0.5 up) or
/// read-only again, and raises `kParamTitlesChanged`.
pub const METER_WRITABLE_PARAM_ID: ParamID = 31;
/// Writing this to the controller moves CC1 to [`REMAPPED_PARAM_ID`] (from 0.5
/// up) or back to `Drive`, and raises `kMidiCCAssignmentChanged`.
pub const REMAP_CC1_PARAM_ID: ParamID = 32;
/// Where CC1 goes once remapped: the processor reports a quarter of it for the
/// modulated control. Not a declared parameter.
pub const REMAPPED_PARAM_ID: ParamID = 33;
/// Writing this to the controller (from 0.5 up) makes the saved state one that
/// raises `kIoChanged` when it is restored.
pub const IO_CHANGED_ON_RESTORE_PARAM_ID: ParamID = 34;

/// The component state is two bytes: these flags, then the number of times the
/// instance has been activated.
const STATE_CC1_REMAPPED: u8 = 1;
const STATE_RAISES_IO_CHANGED: u8 = 2;
/// What a refused block reports for [`MODULATED_PARAM_ID`] before failing.
pub const REFUSED_REPORT: ParamValue = 0.25;

/// How far an emitted note sits from the note that caused it.
pub const EMITTED_TRANSPOSE: i16 = 12;
/// How many frames after its cause an emitted note lands.
pub const EMITTED_DELAY_FRAMES: int32 = 1;
/// The pitch of the note-on the processor emits, at frame 0, on every call
/// that writes `Drive` or [`REFUSE_PARAM_ID`], so a call with no input notes
/// still says whether it was handed an output event list.
pub const DRIVE_MARKER_PITCH: i16 = 1;

const MIDI_CHANNELS: int32 = 16;

/// A fresh instance of the emitter.
pub(crate) fn create() -> Option<ComPtr<FUnknown>> {
    ComWrapper::new(Emitter::new()).to_com_ptr::<FUnknown>()
}

struct Emitter {
    /// Each parameter as the controller believes it, in `PARAMS` order.
    controller_values: [AtomicU64; PARAMS.len()],
    meter_writable: AtomicBool,
    /// The parameter CC1 drives.
    cc1_target: AtomicU32,
    io_changed_on_restore: AtomicBool,
    activations: AtomicU8,
    /// The host's handler, for restart requests. `process` never takes it.
    handler: Mutex<Option<ComPtr<IComponentHandler>>>,
}

impl Class for Emitter {
    type Interfaces = (IComponent, IAudioProcessor, IEditController, IMidiMapping);
}

impl Emitter {
    fn new() -> Self {
        Self {
            controller_values: std::array::from_fn(|_| AtomicU64::new(0f64.to_bits())),
            meter_writable: AtomicBool::new(false),
            cc1_target: AtomicU32::new(DRIVE_PARAM_ID),
            io_changed_on_restore: AtomicBool::new(false),
            activations: AtomicU8::new(0),
            handler: Mutex::new(None),
        }
    }

    fn restart(&self, flags: int32) {
        let handler = self.handler.lock().ok().and_then(|handler| handler.clone());
        if let Some(handler) = handler {
            // SAFETY: the host's own handler, retained since `setComponentHandler`.
            unsafe { handler.restartComponent(flags) };
        }
    }

    fn slot(id: ParamID) -> Option<usize> {
        PARAMS.iter().position(|param| *param == id)
    }
}

fn is_direction(direction: BusDirection) -> bool {
    direction == BusDirections_::kInput as BusDirection
        || direction == BusDirections_::kOutput as BusDirection
}

/// `value` as a processor that stores its parameters in `f32` gives it back.
pub fn held_as_f32(value: ParamValue) -> ParamValue {
    f64::from(value as f32)
}

impl IPluginBaseTrait for Emitter {
    unsafe fn initialize(&self, _context: *mut FUnknown) -> tresult {
        kResultOk
    }

    unsafe fn terminate(&self) -> tresult {
        kResultOk
    }
}

impl IComponentTrait for Emitter {
    unsafe fn getControllerClassId(&self, _class_id: *mut TUID) -> tresult {
        kNotImplemented
    }

    unsafe fn setIoMode(&self, _mode: IoMode) -> tresult {
        kResultOk
    }

    /// One stereo audio bus and one event bus each way.
    unsafe fn getBusCount(&self, _media: MediaType, direction: BusDirection) -> int32 {
        if is_direction(direction) {
            1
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
        if !is_direction(direction) || index != 0 || bus.is_null() {
            return kInvalidArgument;
        }
        let audio = media == MediaTypes_::kAudio as MediaType;
        if !audio && media != MediaTypes_::kEvent as MediaType {
            return kInvalidArgument;
        }
        // SAFETY: `bus` is a valid out parameter.
        let bus = unsafe { &mut *bus };
        bus.mediaType = media;
        bus.direction = direction;
        bus.channelCount = if audio { 2 } else { MIDI_CHANNELS };
        write_tchar(&mut bus.name, if audio { "Main" } else { "Notes" });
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
        _media: MediaType,
        _direction: BusDirection,
        _index: int32,
        _state: TBool,
    ) -> tresult {
        kResultOk
    }

    unsafe fn setActive(&self, state: TBool) -> tresult {
        if state != 0 {
            self.activations.fetch_add(1, Ordering::Relaxed);
        }
        kResultOk
    }

    /// Restores the flags byte and raises the restarts it names, as a plugin
    /// does when a loaded state changes its mapping or its buses.
    unsafe fn setState(&self, state: *mut IBStream) -> tresult {
        // SAFETY: the host passes a live stream for this call, or null.
        let Some(stream) = (unsafe { ComRef::from_raw(state) }) else {
            return kInvalidArgument;
        };
        let mut flags = 0u8;
        let mut read = 0;
        // SAFETY: `flags` is one writable byte and `read` a local.
        let result = unsafe { stream.read(ptr::from_mut(&mut flags).cast(), 1, &mut read) };
        if result != kResultOk || read != 1 {
            return kResultOk;
        }
        if flags & STATE_CC1_REMAPPED != 0 {
            self.cc1_target.store(REMAPPED_PARAM_ID, Ordering::Relaxed);
            self.restart(RestartFlags_::kMidiCCAssignmentChanged);
        }
        if flags & STATE_RAISES_IO_CHANGED != 0 {
            self.restart(RestartFlags_::kIoChanged);
        }
        kResultOk
    }

    unsafe fn getState(&self, state: *mut IBStream) -> tresult {
        let mut flags = 0;
        if self.cc1_target.load(Ordering::Relaxed) == REMAPPED_PARAM_ID {
            flags |= STATE_CC1_REMAPPED;
        }
        if self.io_changed_on_restore.load(Ordering::Relaxed) {
            flags |= STATE_RAISES_IO_CHANGED;
        }
        let chunk = [flags, self.activations.load(Ordering::Relaxed)];
        // SAFETY: the host passes a live stream for this call.
        unsafe { write_chunk(state, &chunk) }
    }
}

impl IEditControllerTrait for Emitter {
    unsafe fn setComponentState(&self, _state: *mut IBStream) -> tresult {
        kResultOk
    }

    unsafe fn setState(&self, _state: *mut IBStream) -> tresult {
        kResultOk
    }

    unsafe fn getState(&self, _state: *mut IBStream) -> tresult {
        kResultOk
    }

    unsafe fn getParameterCount(&self) -> int32 {
        PARAMS.len() as int32
    }

    unsafe fn getParameterInfo(&self, index: int32, info: *mut ParameterInfo) -> tresult {
        let Some(id) = usize::try_from(index)
            .ok()
            .and_then(|index| PARAMS.get(index).copied())
        else {
            return kInvalidArgument;
        };
        if info.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `info` is a valid out parameter.
        let info = unsafe { &mut *info };
        info.id = id;
        let meter_flags = if self.meter_writable.load(Ordering::Relaxed) {
            ParameterFlags_::kCanAutomate
        } else {
            ParameterFlags_::kIsReadOnly
        };
        let (title, flags) = match id {
            METER_PARAM_ID => ("Meter", meter_flags),
            MODULATED_PARAM_ID => ("Modulated", ParameterFlags_::kCanAutomate),
            _ => ("Drive", ParameterFlags_::kCanAutomate),
        };
        write_tchar(&mut info.title, title);
        write_tchar(&mut info.shortTitle, title);
        write_tchar(&mut info.units, "");
        info.stepCount = 0;
        info.defaultNormalizedValue = 0.0;
        info.unitId = 0;
        info.flags = flags as int32;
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
        Self::slot(id).map_or(0.0, |slot| {
            f64::from_bits(self.controller_values[slot].load(Ordering::Relaxed))
        })
    }

    unsafe fn setParamNormalized(&self, id: ParamID, value: ParamValue) -> tresult {
        if id == METER_WRITABLE_PARAM_ID {
            self.meter_writable.store(value >= 0.5, Ordering::Relaxed);
            self.restart(RestartFlags_::kParamTitlesChanged);
            return kResultOk;
        }
        if id == REMAP_CC1_PARAM_ID {
            let target = if value >= 0.5 {
                REMAPPED_PARAM_ID
            } else {
                DRIVE_PARAM_ID
            };
            self.cc1_target.store(target, Ordering::Relaxed);
            self.restart(RestartFlags_::kMidiCCAssignmentChanged);
            return kResultOk;
        }
        if id == IO_CHANGED_ON_RESTORE_PARAM_ID {
            self.io_changed_on_restore
                .store(value >= 0.5, Ordering::Relaxed);
            return kResultOk;
        }
        let Some(slot) = Self::slot(id) else {
            return kInvalidArgument;
        };
        self.controller_values[slot].store(value.to_bits(), Ordering::Relaxed);
        kResultOk
    }

    unsafe fn setComponentHandler(&self, handler: *mut IComponentHandler) -> tresult {
        let Ok(mut held) = self.handler.lock() else {
            return kResultFalse;
        };
        // SAFETY: null or the host's live handler; `to_com_ptr` takes the
        // reference that keeps it alive.
        *held = unsafe { ComRef::from_raw(handler) }.map(|handler| handler.to_com_ptr());
        kResultOk
    }

    unsafe fn createView(&self, _name: FIDString) -> *mut IPlugView {
        ptr::null_mut()
    }
}

impl IMidiMappingTrait for Emitter {
    unsafe fn getMidiControllerAssignment(
        &self,
        bus_index: int32,
        channel: i16,
        number: CtrlNumber,
        id: *mut ParamID,
    ) -> tresult {
        if bus_index != 0 || channel != 0 || number != 1 || id.is_null() {
            return kResultFalse;
        }
        // SAFETY: non-null (checked above); the host's own out-parameter.
        unsafe { *id = self.cc1_target.load(Ordering::Relaxed) };
        kResultOk
    }
}
